/**
 * The community network as one more `MachineProvider` (`docs/marketplace.md` §10.2).
 *
 * In-process: every method is a query against the `host_*` tables, so it throws
 * `MachineProviderUnreachable` only when the database does. An individual host being down
 * is never "the provider is unreachable" — it is that host's job going `gone`, and the
 * lifecycle already knows what to do with a machine that went.
 *
 * The price is the class rate and the host's share is fixed (D-3, D-4), so the ceiling a
 * supplier is held to (`maxCostUcPerHour`) is ignored here, and so is `customerRef`:
 * nothing about the customer reaches a host but their public keys.
 */

import { PgError, SQLSTATE, transaction, type Queryable } from '../ledger/db.ts';
import { costAmount } from '../ledger/money.ts';
import { newId } from '../ledger/ids.ts';
import { int, str, strOrNull, uc } from '../ledger/rows.ts';
import {
  MachineProviderUnreachable,
  type AllocationRequest,
  type AllocationResult,
  type MachineProvider,
  type MachineState,
  type MachineStatus,
  type ProviderCatalogEntry,
  type ProviderMachine,
} from '../compute/ports.ts';
import {
  ALLOCATION_HEARTBEAT_FRESH_MS,
  CHECK_HARD_LIMIT_MS,
  COMMUNITY_PROVIDER_SLUG,
  HOST_SHARE_BPS,
  MIN_AGENT_VERSION,
  ONLINE_SETTLE_MS,
} from './constants.ts';
import { digestOf, type MarketplaceContext } from './context.ts';
import { bareKeyLines, freePort, insertJob } from './jobs.ts';
import {
  bumpJobsVersion,
  endJob,
  isoOf,
  jobById,
  jobRow,
  JOB_COLUMNS,
  lockJob,
  lockMachine,
  msOf,
  recordEvent,
  type JobRow,
} from './store.ts';
import { agentVersionAtLeast } from './validate.ts';

/** How many free GPUs are tried, in order, before an allocation reports none free. */
const CANDIDATES = 8;

export function communityProvider(ctx: MarketplaceContext): MachineProvider {
  const unreachable = (error: unknown): never => {
    throw new MachineProviderUnreachable(
      COMMUNITY_PROVIDER_SLUG,
      `the community network's tables could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  };

  return {
    slug: COMMUNITY_PROVIDER_SLUG,
    allocate: (request, _signal) => allocate(ctx, request).catch(rethrowUnlessDatabase(unreachable)),
    poll: (jobId, _signal) => poll(ctx, jobId).catch(rethrowUnlessDatabase(unreachable)),
    destroy: (jobId, _signal) => destroy(ctx, jobId).catch(rethrowUnlessDatabase(unreachable)),
    list: (_signal) => list(ctx).catch(rethrowUnlessDatabase(unreachable)),
    catalog: (_signal) => catalog(ctx).catch(rethrowUnlessDatabase(unreachable)),
  };
}

/** A database failure is "could not ask"; anything else is a defect and stays one. */
function rethrowUnlessDatabase(unreachable: (error: unknown) => never) {
  return (error: unknown): never => {
    if (error instanceof PgError || (error instanceof Error && /ECONNREFUSED|connection|timeout/i.test(error.message))) {
      unreachable(error);
    }
    throw error;
  };
}

/* ------------------------------------------------------------------------- allocate */

/**
 * The machines a rental may go to (§10.2), checked again under lock for the one chosen:
 * a ready GPU checked recently enough, on an online machine that is not draining, has
 * heartbeated within 45 s, has been back long enough for two heartbeats, holds the image,
 * runs an agent the platform still allocates to, and belongs to an active host whose
 * wallet is not the customer's (D-16).
 */
function eligible(first: number, excludeWallet: boolean): string {
  const p = (offset: number): string => `$${String(first + offset)}`;
  return `
      g.state = 'ready' AND g.verified_at >= ${p(0)}
  AND m.state = 'online' AND m.draining_at IS NULL
  AND m.last_heartbeat_at >= ${p(1)}
  AND m.online_at IS NOT NULL AND m.online_at <= ${p(2)}
  AND m.images_present ? ${p(3)}
  AND h.state = 'active'
  ${excludeWallet ? `AND h.wallet_id <> ${p(4)}` : ''}
  AND NOT EXISTS (SELECT 1 FROM host_jobs j WHERE j.gpu_id = g.id AND j.removed_at IS NULL)`;
}

/** The three instants and the digest `eligible` compares against, at `nowMs`. */
function eligibleParams(ctx: MarketplaceContext, nowMs: number): unknown[] {
  return [
    isoOf(nowMs - CHECK_HARD_LIMIT_MS),
    isoOf(nowMs - ALLOCATION_HEARTBEAT_FRESH_MS),
    isoOf(nowMs - ONLINE_SETTLE_MS),
    ctx.imageRef === null ? '' : digestOf(ctx.imageRef),
  ];
}

async function allocate(ctx: MarketplaceContext, request: AllocationRequest): Promise<AllocationResult> {
  if (ctx.imageRef === null) {
    return { kind: 'refused', reason: 'this deployment has no community image configured' };
  }
  const nowMs = ctx.clock.nowMs();
  const nowIso = isoOf(nowMs);
  const instance = await ctx.pool.one('SELECT wallet_id FROM instances WHERE id = $1', [request.instanceId]);
  if (instance === null) return { kind: 'refused', reason: 'no such instance' };
  const customerWalletId = str(instance, 'wallet_id');

  let keys: string[];
  try {
    keys = bareKeyLines(request.publicKeys);
  } catch {
    return { kind: 'refused', reason: 'a customer key is not one a host may be given' };
  }
  if (keys.length === 0) return { kind: 'refused', reason: 'a community rental needs the customer’s key' };

  const params = [request.providerSku, ...eligibleParams(ctx, nowMs), customerWalletId];
  /* Candidates without a lock, least recently used machine first, then each locked in the
   * order of §10.5 — its machine, then its GPU — and checked again. Taking the GPU before
   * the machine a heartbeat locks first is how the two would deadlock. */
  const candidates = await ctx.pool.query(
    `SELECT g.id AS gpu_id, g.machine_id, m.agent_version
       FROM host_gpus g
       JOIN host_machines m ON m.id = g.machine_id
       JOIN hosts h ON h.id = m.host_id
       JOIN machine_classes c ON c.id = g.machine_class_id
      WHERE c.slug = $1 AND ${eligible(2, true)}
      ORDER BY (SELECT max(j.ended_at) FROM host_jobs j WHERE j.machine_id = m.id) NULLS FIRST, g.id
      LIMIT ${String(CANDIDATES * 2)}`,
    params,
  );
  const fit = candidates.rows
    .filter((row) => agentVersionAtLeast(str(row, 'agent_version'), MIN_AGENT_VERSION))
    .slice(0, CANDIDATES);

  const cls = await ctx.pool.one('SELECT vcpus, ram_gb, disk_gb FROM machine_classes WHERE slug = $1', [
    request.providerSku,
  ]);
  if (cls === null) return { kind: 'refused', reason: 'no such machine class' };

  for (const candidate of fit) {
    const jobId = await tryCandidate(ctx, {
      gpuId: str(candidate, 'gpu_id'),
      machineId: str(candidate, 'machine_id'),
      params,
      instanceId: request.instanceId,
      keys,
      limits: { vcpus: int(cls, 'vcpus'), ramGb: int(cls, 'ram_gb'), diskGb: int(cls, 'disk_gb') },
      imageRef: ctx.imageRef,
      nowIso,
    });
    if (jobId !== null) {
      ctx.jobs.notify(str(candidate, 'machine_id'));
      return { kind: 'allocated', providerInstanceId: jobId };
    }
  }
  return { kind: 'refused', reason: 'no community GPU of that class is free' };
}

/** One candidate, in its own transaction: locked, re-checked, and the job written. */
async function tryCandidate(
  ctx: MarketplaceContext,
  args: {
    readonly gpuId: string;
    readonly machineId: string;
    readonly params: readonly unknown[];
    readonly instanceId: string;
    readonly keys: readonly string[];
    readonly limits: { readonly vcpus: number; readonly ramGb: number; readonly diskGb: number };
    readonly imageRef: string;
    readonly nowIso: string;
  },
): Promise<string | null> {
  try {
    return await transaction(ctx.pool, async (tx) => {
      const machine = await lockMachine(tx, args.machineId);
      if (machine === null) return null;
      const gpu = await tx.one(
        `SELECT g.id, g.machine_id, g.gpu_index, g.gpu_uuid, g.model_id, g.machine_class_id, g.memory_bytes,
                g.pci_bus_id, g.state, g.verified_at, g.unhealthy_reason, g.hardware_faults_count
           FROM host_gpus g
           JOIN host_machines m ON m.id = g.machine_id
           JOIN hosts h ON h.id = m.host_id
           JOIN machine_classes c ON c.id = g.machine_class_id
          WHERE g.id = $7 AND c.slug = $1 AND ${eligible(2, true)}
          FOR UPDATE OF g`,
        [...args.params, args.gpuId],
      );
      if (gpu === null) return null;
      const port = await freePort(tx, machine);
      if (port === null) return null;
      const job = await insertJob(tx, {
        kind: 'rental',
        instanceId: args.instanceId,
        machine,
        gpu: {
          id: str(gpu, 'id'),
          machineId: str(gpu, 'machine_id'),
          gpuIndex: int(gpu, 'gpu_index'),
          gpuUuid: str(gpu, 'gpu_uuid'),
          modelId: str(gpu, 'model_id'),
          machineClassId: str(gpu, 'machine_class_id'),
          memoryBytes: int(gpu, 'memory_bytes'),
          pciBusId: str(gpu, 'pci_bus_id'),
          state: 'ready',
          verifiedAt: null,
          unhealthyReason: strOrNull(gpu, 'unhealthy_reason'),
          hardwareFaultsCount: int(gpu, 'hardware_faults_count'),
        },
        sshPort: port,
        shareBps: HOST_SHARE_BPS,
        imageRef: args.imageRef,
        publicKeys: args.keys,
        vcpus: args.limits.vcpus,
        ramGb: args.limits.ramGb,
        diskGb: args.limits.diskGb,
        nowIso: args.nowIso,
      });
      await bumpJobsVersion(tx, machine.id);
      return job.id;
    });
  } catch (error: unknown) {
    /* Two allocations raced for one GPU or one port: the unique index chose one, and this
     * one tries the next candidate. Any other refusal is a defect and is not swallowed. */
    if (
      error instanceof PgError &&
      error.code === SQLSTATE.uniqueViolation &&
      (error.constraint === 'host_jobs_gpu_occupied' ||
        error.constraint === 'host_jobs_port_occupied' ||
        error.constraint === 'host_jobs_instance')
    ) {
      return null;
    }
    throw error;
  }
}

/* ----------------------------------------------------------------------------- poll */

/** Where a job is, in the lifecycle's three words (§10.2's table). */
export function machineStateOf(job: JobRow, nowMs: number): MachineState {
  if (job.endedAt !== null || job.desiredState === 'removed') return 'gone';
  if (job.state === 'failed' || job.state === 'lost' || job.state === 'stopping' || job.state === 'removed') {
    return 'gone';
  }
  if (job.state === 'assigned' && nowMs > msOf(job.acceptBy)) return 'gone';
  if (job.state === 'running' && job.probeOkAt !== null) return 'running';
  if (nowMs > msOf(job.runningBy)) return 'gone';
  return 'provisioning';
}

async function poll(ctx: MarketplaceContext, jobId: string): Promise<MachineStatus> {
  const job = await jobById(ctx.pool, jobId);
  if (job === null) return { state: 'gone', access: null, providerCostUc: null };
  const state = machineStateOf(job, ctx.clock.nowMs());
  if (state !== 'running') return { state, access: null, providerCostUc: null };
  const machine = await ctx.pool.one('SELECT host(public_ipv4) AS ip FROM host_machines WHERE id = $1', [
    job.machineId,
  ]);
  if (machine === null) return { state: 'gone', access: null, providerCostUc: null };
  /* Only once the prober's own connection reached the port: the meter's zero is a
   * platform observation, never the agent's word (§7.7). */
  return {
    state: 'running',
    access: { host: str(machine, 'ip'), port: job.sshPort, username: 'root' },
    providerCostUc: null,
  };
}

/* -------------------------------------------------------------------------- destroy */

/**
 * Orders the job removed. Idempotent, and returns once the order is recorded: billing is
 * the meter's business, and the meter has already stopped by the time the lifecycle asks.
 * A job nothing ended yet ends `instance_stopped`; the instance's own `stop_reason` says
 * why. The lost detector and the prober end a job with their own reason before its
 * instance is stopped, and that reason stands.
 *
 * A rental the platform saw served and that ends this way — the customer stopped it, the
 * balance ran out, the operator stopped it — is a rental the host completed, and its
 * machine's record says so (§17.1: neutral to the host). Without the event, a host whose
 * every rental ended normally would read "0 completed" on the dashboard, and a completion
 * rate (D-18) taken from those counts would put every honest host at zero.
 */
async function destroy(ctx: MarketplaceContext, jobId: string): Promise<void> {
  const nowIso = ctx.clock.nowIso();
  const peek = await jobById(ctx.pool, jobId);
  if (peek === null) return;
  await transaction(ctx.pool, async (tx) => {
    const machine = await lockMachine(tx, peek.machineId);
    const job = await lockJob(tx, jobId);
    if (job === null || job.removedAt !== null) return;
    if (job.desiredState === 'removed' && job.endedAt !== null) return;
    const ended = await endJob(tx, job, { reason: 'instance_stopped', atIso: nowIso });
    if (ended && machine !== null && job.kind === 'rental' && job.state === 'running' && job.probeOkAt !== null) {
      await recordEvent(tx, {
        hostId: machine.hostId,
        machineId: machine.id,
        gpuId: job.gpuId,
        jobId: job.id,
        kind: 'rental_completed',
        occurredAt: nowIso,
        detail: { end_reason: 'instance_stopped' },
      });
    }
    await bumpJobsVersion(tx, job.machineId);
  });
  ctx.jobs.notify(peek.machineId);
}

/* ----------------------------------------------------------------------------- list */

/**
 * Every job that may still have a container. A rental is named by its instance, so the
 * reconciler destroys one whose instance is over; a verification is named by nothing, so
 * the reconciler leaves it alone as it does any machine it did not name.
 */
async function list(ctx: MarketplaceContext): Promise<readonly ProviderMachine[]> {
  const result = await ctx.pool.query(
    `SELECT ${JOB_COLUMNS} FROM host_jobs WHERE removed_at IS NULL ORDER BY assigned_at, id`,
  );
  const nowMs = ctx.clock.nowMs();
  return result.rows.map((row) => {
    const job = jobRow(row);
    return {
      providerInstanceId: job.id,
      name: job.kind === 'rental' ? job.instanceId : null,
      state: machineStateOf(job, nowMs),
    };
  });
}

/* -------------------------------------------------------------------------- catalog */

/**
 * One entry per listed class that has community GPUs, with how many are free to rent now.
 * Its cost is the host's share of the class rate, which is what the books call a provider
 * cost; the meter itself computes the share per tick and never reads this figure.
 */
async function catalog(ctx: MarketplaceContext): Promise<readonly ProviderCatalogEntry[]> {
  const nowMs = ctx.clock.nowMs();
  const result = await ctx.pool.query(
    `SELECT c.slug, c.memory_gb, c.rate_uc_per_hour,
            count(*) FILTER (WHERE ${eligible(1, false)})::int AS free_count
       FROM host_gpus g
       JOIN host_machines m ON m.id = g.machine_id
       JOIN hosts h ON h.id = m.host_id
       JOIN machine_classes c ON c.id = g.machine_class_id
      WHERE g.state <> 'retired' AND m.state <> 'retired' AND c.state = 'listed'
      GROUP BY c.slug, c.memory_gb, c.rate_uc_per_hour
      ORDER BY c.slug`,
    eligibleParams(ctx, nowMs),
  );
  return result.rows.map((row) => {
    const free = ctx.imageRef === null ? 0 : int(row, 'free_count');
    return {
      providerSku: str(row, 'slug'),
      memoryGb: int(row, 'memory_gb'),
      costUcPerHour: costAmount(uc(row, 'rate_uc_per_hour') * HOST_SHARE_BPS, 10_000),
      available: free > 0,
      ...(free > 0 ? { availableCount: free } : {}),
    };
  });
}

/* ---------------------------------------------------------------- rows at boot */

/**
 * The `community` provider row and one community offer per listed class, created if they
 * are missing. `ON CONFLICT DO NOTHING`, and created disabled (D-21): a restart never
 * re-enables what the operator switched off, and shipping the code never opens the market.
 */
export async function ensureCommunityRows(db: Queryable, nowIso: string): Promise<string> {
  await db.query(
    `INSERT INTO providers (id, slug, display_name, kind, enabled, settlement)
     VALUES ($1, $2, 'Community hosts', 'compute', false, 'on_chain')
     ON CONFLICT (slug) DO NOTHING`,
    [newId('provider'), COMMUNITY_PROVIDER_SLUG],
  );
  const provider = await db.one('SELECT id FROM providers WHERE slug = $1', [COMMUNITY_PROVIDER_SLUG]);
  if (provider === null) throw new Error('the community provider row could not be created');
  const providerId = str(provider, 'id');
  const classes = await db.query(`SELECT id, slug, rate_uc_per_hour FROM machine_classes WHERE state = 'listed'`);
  for (const row of classes.rows) {
    await db.query(
      `INSERT INTO machine_offers (id, machine_class_id, provider_id, provider_sku, region, available,
                                   available_count, provider_cost_uc_per_hour, observed_at)
       SELECT $1::text, $2::text, $3::text, $4::varchar, NULL, false, 0, $5::bigint, $6::timestamptz
        WHERE NOT EXISTS (SELECT 1 FROM machine_offers WHERE provider_id = $3::text AND provider_sku = $4::varchar)`,
      [
        newId('machineOffer'),
        str(row, 'id'),
        providerId,
        str(row, 'slug'),
        costAmount(uc(row, 'rate_uc_per_hour') * HOST_SHARE_BPS, 10_000),
        nowIso,
      ],
    );
  }
  return providerId;
}
