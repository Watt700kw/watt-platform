/**
 * What a host does in the dashboard, with a session (`docs/marketplace.md` §4, §14): become
 * a host, create and revoke host tokens, see its machines and drain one for maintenance.
 *
 * ## The payout address is the wallet (D-1)
 *
 * A host is a wallet that signed in. Nothing here takes an address: the host's earnings
 * are paid to the wallet's own address, so a stolen session cannot redirect them. The
 * wallet is screened when it becomes a host with the rules a depositing wallet gets —
 * `blocked` is refused, `flagged` becomes a host and opens an incident — and again, live,
 * before every payout, where `flagged` is refused.
 */

import { errors } from '../api/errors.ts';
import type { SessionCredential } from '../auth/sessions.ts';
import { PgError, SQLSTATE, transaction, type Queryable } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { bool, int, str, strOrNull, timestamp, timestampOrNull } from '../ledger/rows.ts';
import { screenMoneyMovement } from '../payments/sanctions.ts';
import { HOST_TERMS_VERSION, MAX_LIVE_TOKENS_PER_HOST } from './constants.ts';
import type { MarketplaceContext } from './context.ts';
import {
  bumpJobsVersion,
  endJob,
  hostOfWallet,
  lockGpus,
  lockMachine,
  lockOpenJobs,
  MACHINE_COLUMNS,
  machineRow,
  recordEvent,
  type HostRow,
} from './store.ts';
import { hostTokenDigest, hostTokenPrefix, newHostTokenSecret } from './tokens.ts';

/** The host behind a session, or `not_found` for a wallet that is not one. */
export async function requireHost(db: Queryable, walletId: string): Promise<HostRow> {
  const host = await hostOfWallet(db, walletId);
  if (host === null) throw errors.not_found('This wallet is not a host.');
  return host;
}

/** D-20: an invited wallet, or any wallet once hosting is open. */
export async function isInvited(db: Queryable, role: 'host' | 'customer', address: string): Promise<boolean> {
  const row = await db.one(
    `SELECT 1 AS found FROM community_allowlist WHERE role = $1 AND address = $2 AND removed_at IS NULL`,
    [role, address.toLowerCase()],
  );
  return row !== null;
}

/**
 * `POST /v1/host`: the wallet becomes a host. The live screen first, and only then the
 * two rows: the host, and the payee whose `provider_payable` its earnings accrue to.
 */
export async function becomeHost(
  ctx: MarketplaceContext,
  args: { readonly session: SessionCredential; readonly termsVersion: unknown; readonly nowIso: string },
): Promise<HostRow> {
  if (args.termsVersion !== HOST_TERMS_VERSION) {
    throw errors.validation_failed(`terms_version: the current host terms are ${HOST_TERMS_VERSION}.`, {
      details: {
        fields: [
          {
            path: 'terms_version',
            code: args.termsVersion === undefined ? 'required' : 'not_in_enum',
            message: `accept the current host terms, ${HOST_TERMS_VERSION}`,
            allowed: [HOST_TERMS_VERSION],
          },
        ],
      },
    });
  }
  const address = args.session.wallet.address;
  if (ctx.admission.hosts === 'allowlist' && !(await isInvited(ctx.pool, 'host', address))) {
    throw errors.community_invite_required('Hosting is invite-only for now.', { details: { role: 'host' } });
  }
  const existing = await hostOfWallet(ctx.pool, args.session.walletId);
  if (existing !== null) {
    throw errors.conflict('This wallet is already a host.', { details: { host_id: existing.id } });
  }
  if (ctx.screener === null) {
    throw errors.dependency_unavailable('No sanctions list is loaded, so no wallet can be screened to host.');
  }
  /* Inbound rules: blocked is refused, flagged is allowed with an incident, and the screener
   * writes its finding to the wallet either way. */
  await screenMoneyMovement(ctx.screener, { address, walletId: args.session.walletId, action: 'deposit' });

  try {
    return await transaction(ctx.pool, async (tx) => {
      const hostId = newId('host');
      const payeeId = newId('provider');
      await tx.query(
        `INSERT INTO providers (id, slug, display_name, kind, enabled, settlement)
         VALUES ($1, $2, $3, 'compute', false, 'on_chain')`,
        [payeeId, `host-${hostId.slice(4).toLowerCase()}`, `Host ${hostId}`],
      );
      await tx.query(
        `INSERT INTO hosts (id, wallet_id, payee_provider_id, terms_version, terms_accepted_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5, $5)`,
        [hostId, args.session.walletId, payeeId, HOST_TERMS_VERSION, args.nowIso],
      );
      const host = await hostOfWallet(tx, args.session.walletId);
      if (host === null) throw new Error('a host vanished after its insert');
      return host;
    });
  } catch (error: unknown) {
    if (error instanceof PgError && error.code === SQLSTATE.uniqueViolation && error.constraint === 'hosts_wallet') {
      throw errors.conflict('This wallet is already a host.');
    }
    throw error;
  }
}

/* ---------------------------------------------------------------------- tokens */

export type HostTokenView = {
  id: string;
  label: string;
  token_prefix: string;
  machine_id: string | null;
  bound_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

function tokenView(row: Record<string, unknown>): HostTokenView {
  return {
    id: str(row, 'id'),
    label: str(row, 'label'),
    token_prefix: str(row, 'token_prefix'),
    machine_id: strOrNull(row, 'machine_id'),
    bound_at: timestampOrNull(row, 'bound_at'),
    last_used_at: timestampOrNull(row, 'last_used_at'),
    revoked_at: timestampOrNull(row, 'revoked_at'),
    created_at: timestamp(row, 'created_at'),
  };
}

const TOKEN_COLUMNS = 'id, label, token_prefix, machine_id, bound_at, last_used_at, revoked_at, created_at';

/**
 * `POST /v1/host/tokens`: a token, returned once. Only its digest is stored, and the reply
 * the idempotency record keeps has no secret in it, as `POST /v1/keys`.
 */
export async function createHostToken(
  tx: Queryable,
  args: { readonly host: HostRow; readonly label: unknown; readonly sessionId: string; readonly nowIso: string },
): Promise<{ readonly token: HostTokenView; readonly secret: string }> {
  if (args.host.state !== 'active') {
    throw errors.host_suspended('A suspended or closed host cannot create tokens.', {
      details: { reason: args.host.suspendedReason ?? args.host.state, contact: 'contact@watt.locker' },
    });
  }
  const label = args.label === undefined ? 'host agent' : args.label;
  if (typeof label !== 'string' || label.trim() === '' || label.length > 64) {
    throw errors.validation_failed('label: a short name for the machine this token is for, at most 64 characters.', {
      details: { fields: [{ path: 'label', code: 'too_long', message: 'at most 64 characters' }] },
    });
  }
  await tx.query('SELECT id FROM hosts WHERE id = $1 FOR UPDATE', [args.host.id]);
  const live = await tx.one(
    `SELECT count(*)::int AS n FROM host_tokens WHERE host_id = $1 AND revoked_at IS NULL`,
    [args.host.id],
  );
  if (live !== null && int(live, 'n') >= MAX_LIVE_TOKENS_PER_HOST) {
    throw errors.conflict(`A host may hold ${String(MAX_LIVE_TOKENS_PER_HOST)} live tokens. Revoke one first.`, {
      details: { limit: MAX_LIVE_TOKENS_PER_HOST },
    });
  }
  const secret = newHostTokenSecret();
  const row = await tx.one(
    `INSERT INTO host_tokens (id, host_id, label, token_prefix, token_digest, created_by_session_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING ${TOKEN_COLUMNS}`,
    [newId('hostToken'), args.host.id, label.trim(), hostTokenPrefix(secret), hostTokenDigest(secret), args.sessionId, args.nowIso],
  );
  if (row === null) throw new Error('a host token vanished after its insert');
  return { token: tokenView(row), secret };
}

export async function listHostTokens(db: Queryable, host: HostRow): Promise<HostTokenView[]> {
  const result = await db.query(
    `SELECT ${TOKEN_COLUMNS} FROM host_tokens WHERE host_id = $1 ORDER BY created_at DESC, id DESC`,
    [host.id],
  );
  return result.rows.map(tokenView);
}

/**
 * `DELETE /v1/host/tokens/{token_id}`. Idempotent. The machine it was bound to goes offline
 * at once and its rentals end now, billed only for their confirmed seconds; the stopper
 * stops their instances after this commits. A new token registered from the same address
 * takes the machine back.
 */
export async function revokeHostToken(
  ctx: MarketplaceContext,
  args: { readonly host: HostRow; readonly tokenId: string; readonly nowIso: string },
): Promise<void> {
  const peek = await ctx.pool.one('SELECT machine_id, revoked_at FROM host_tokens WHERE id = $1 AND host_id = $2', [
    args.tokenId,
    args.host.id,
  ]);
  if (peek === null) throw errors.not_found('No such host token.');
  if (timestampOrNull(peek, 'revoked_at') !== null) return;
  const machineId = strOrNull(peek, 'machine_id');

  await transaction(ctx.pool, async (tx) => {
    const machine = machineId === null ? null : await lockMachine(tx, machineId);
    const revoked = await tx.one(
      `UPDATE host_tokens SET revoked_at = $3, revoked_reason = 'revoked_by_host', updated_at = now()
        WHERE id = $1 AND host_id = $2 AND revoked_at IS NULL RETURNING id`,
      [args.tokenId, args.host.id, args.nowIso],
    );
    if (revoked === null || machine === null) return;
    if (machine.state === 'online' || machine.state === 'verifying') {
      await tx.query(`UPDATE host_machines SET state = 'offline', offline_at = $2, updated_at = now() WHERE id = $1`, [
        machine.id,
        args.nowIso,
      ]);
    }
    await lockGpus(tx, machine.id);
    for (const job of await lockOpenJobs(tx, machine.id)) {
      const wasRunning = job.state === 'running';
      if (await endJob(tx, job, { reason: 'host_lost', atIso: args.nowIso, ...(wasRunning ? { state: 'lost' as const } : {}) })) {
        if (job.kind === 'rental' && wasRunning) {
          await recordEvent(tx, {
            hostId: args.host.id,
            machineId: machine.id,
            jobId: job.id,
            kind: 'rental_dropped',
            occurredAt: args.nowIso,
            detail: { end_reason: 'host_lost', cause: 'token_revoked' },
          });
        }
      }
    }
    await bumpJobsVersion(tx, machine.id);
    await recordEvent(tx, {
      hostId: args.host.id,
      machineId: machine.id,
      kind: 'token_revoked',
      occurredAt: args.nowIso,
      detail: { token_id: args.tokenId },
    });
  });
}

/* -------------------------------------------------------------------- machines */

/**
 * `GET /v1/host/machines`: each machine with its GPUs, their checks and a reliability
 * summary. The completion figures count only corroborated drops (D-18): a drop on one
 * customer's rentals alone is as likely to be that customer's doing.
 */
export async function listHostMachines(db: Queryable, host: HostRow): Promise<Record<string, unknown>[]> {
  const machines = await db.query(
    `SELECT ${MACHINE_COLUMNS} FROM host_machines WHERE host_id = $1 ORDER BY registered_at, id`,
    [host.id],
  );
  const out: Record<string, unknown>[] = [];
  for (const raw of machines.rows) {
    const machine = machineRow(raw);
    const gpus = await db.query(
      `SELECT g.id, g.gpu_index, g.gpu_uuid, g.state, g.verified_at, g.unhealthy_reason, c.slug,
              EXISTS (SELECT 1 FROM host_jobs j WHERE j.gpu_id = g.id AND j.removed_at IS NULL AND j.kind = 'rental') AS rented
         FROM host_gpus g JOIN machine_classes c ON c.id = g.machine_class_id
        WHERE g.machine_id = $1 AND g.state <> 'retired'
        ORDER BY g.gpu_index`,
      [machine.id],
    );
    const record = await db.one(
      `SELECT count(*) FILTER (WHERE kind = 'rental_completed')::int AS completed,
              count(*) FILTER (WHERE kind = 'rental_dropped')::int AS dropped,
              count(*) FILTER (WHERE kind = 'rental_started')::int AS started
         FROM host_events WHERE machine_id = $1`,
      [machine.id],
    );
    const dropped = await db.one(
      `SELECT count(DISTINCT i.wallet_id)::int AS wallets
         FROM host_events e JOIN host_jobs j ON j.id = e.job_id JOIN instances i ON i.id = j.instance_id
        WHERE e.machine_id = $1 AND e.kind = 'rental_dropped'`,
      [machine.id],
    );
    out.push({
      id: machine.id,
      label: machine.label,
      state: machine.state,
      public_ipv4: machine.publicIpv4,
      ssh_port_first: machine.sshPortFirst,
      ssh_port_last: machine.sshPortLast,
      agent_version: machine.agentVersion,
      driver_version: machine.driverVersion,
      cuda_version: machine.cudaVersion,
      userns_remap: machine.usernsRemap,
      last_heartbeat_at: machine.lastHeartbeatAt,
      verified_at: machine.verifiedAt,
      draining: machine.drainingAt !== null,
      registered_at: machine.registeredAt,
      gpus: gpus.rows.map((gpu) => ({
        id: str(gpu, 'id'),
        index: int(gpu, 'gpu_index'),
        gpu_uuid: str(gpu, 'gpu_uuid'),
        machine_class: str(gpu, 'slug'),
        state: str(gpu, 'state'),
        verified_at: timestampOrNull(gpu, 'verified_at'),
        unhealthy_reason: strOrNull(gpu, 'unhealthy_reason'),
        rented: bool(gpu, 'rented'),
      })),
      reliability: {
        rentals_started_count: record === null ? 0 : int(record, 'started'),
        rentals_completed_count: record === null ? 0 : int(record, 'completed'),
        rentals_dropped_count: record === null ? 0 : int(record, 'dropped'),
        dropped_wallets_count: dropped === null ? 0 : int(dropped, 'wallets'),
      },
    });
  }
  return out;
}

/**
 * `POST /v1/host/machines/{id}/drain` and `…/resume`: no new rentals, or rentals again.
 * Running ones finish normally. Idempotent.
 */
export async function setDraining(
  ctx: MarketplaceContext,
  args: { readonly host: HostRow; readonly machineId: string; readonly draining: boolean; readonly nowIso: string },
): Promise<Record<string, unknown>> {
  const machine = await transaction(ctx.pool, async (tx) => {
    const locked = await lockMachine(tx, args.machineId);
    if (locked === null || locked.hostId !== args.host.id) throw errors.not_found('No such machine.');
    if (args.draining && locked.drainingAt === null) {
      await tx.query('UPDATE host_machines SET draining_at = $2, updated_at = now() WHERE id = $1', [locked.id, args.nowIso]);
      await recordEvent(tx, { hostId: args.host.id, machineId: locked.id, kind: 'machine_drained', occurredAt: args.nowIso });
    } else if (!args.draining && locked.drainingAt !== null) {
      await tx.query('UPDATE host_machines SET draining_at = NULL, updated_at = now() WHERE id = $1', [locked.id]);
    }
    return lockMachine(tx, locked.id);
  });
  if (machine === null) throw errors.not_found('No such machine.');
  return { id: machine.id, state: machine.state, draining: machine.drainingAt !== null };
}

export async function machineCount(db: Queryable, hostId: string): Promise<number> {
  const row = await db.one(`SELECT count(*)::int AS n FROM host_machines WHERE host_id = $1 AND state <> 'retired'`, [hostId]);
  return row === null ? 0 : int(row, 'n');
}
