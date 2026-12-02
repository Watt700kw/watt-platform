/**
 * The host agent's four operations (`docs/marketplace.md` §7): register a machine, send a
 * heartbeat, read the desired jobs, report a job's state.
 *
 * Everything the agent sends is the host's word, and the host has root on the machine. So
 * nothing here bills, pays or orders anything by an instant the agent sends: every time
 * written is the platform's own receipt time. What the agent says decides only what the
 * platform *believes* about a container, and the money never moves on belief alone — the
 * meter bills only seconds a good heartbeat and the platform's own probe confirmed
 * (§11.1).
 *
 * ## The transactions only record
 *
 * A heartbeat or an event can end a job — a container that exited, a GPU that fell off the
 * bus. It marks the job ended and nothing else. Stopping the instance takes the balance
 * and instance locks on other pool connections, and called from inside a transaction that
 * already holds the job's row it would wait on its own caller: a wait PostgreSQL cannot
 * see. The stopper loop stops it after this commits (§10.5).
 */

import { errors } from '../api/errors.ts';
import { PgError, SQLSTATE, transaction, type Queryable } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { int, str, strOrNull, timestampOrNull } from '../ledger/rows.ts';
import {
  HEARTBEAT_GAP_UNCONFIRMED_MS,
  HEARTBEAT_SECONDS,
  IMAGE_DISK_GB,
  JOBS_WAIT_SECONDS,
  MAX_GPUS_PER_MACHINE,
  MAX_MACHINES_PER_HOST,
  MIN_AGENT_VERSION,
  MIN_CUDA_VERSION,
  MIN_ENGINE_MAJOR,
  MIN_GPU_TOOLKIT_VERSION,
  MIN_HOST_RESERVE_RAM_GB,
  MIN_HOST_RESERVE_VCPUS,
  OFFLINE_RECHECK_AFTER_MS,
  PROBER_STALE_MS,
  RECHECK_AFTER_FAILED_CHECK_MS,
} from './constants.ts';
import { proberHealthy, type MarketplaceContext } from './context.ts';
import { openIncident } from './incidents.ts';
import { insertVerificationJob, jobSpec } from './jobs.ts';
import {
  bumpJobsVersion,
  endJob,
  jobById,
  jobRow,
  JOB_COLUMNS,
  lockGpus,
  lockJob,
  lockMachine,
  lockOpenJobs,
  machineRow,
  MACHINE_COLUMNS,
  msOf,
  recordEvent,
  type GpuRow,
  type JobRow,
  type MachineRow,
} from './store.ts';
import { hostSuspended, type AgentCredential } from './tokens.ts';
import {
  AGENT_VERSION_PATTERN,
  agentVersionAtLeast,
  array,
  boolean,
  bodyOf,
  compareVersions,
  integer,
  isPublicIpv4,
  objectOf,
  oneOf,
  optionalInteger,
  optionalString,
  string,
  VERSION_PATTERN,
  type Body,
} from './validate.ts';

/* ------------------------------------------------------------------- the common rules */

const BOOT_ID = /^[0-9A-Za-z-]{8,64}$/;
const GPU_UUID = /^GPU-[0-9A-Za-z-]{4,60}$/;
const JOB_ID = /^hjb_[0-9A-HJKMNP-TV-Z]{26}$/;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;

type Envelope = { readonly seq: number; readonly bootId: string };

function envelopeOf(body: Body): Envelope {
  return {
    seq: integer(body, 'seq', { min: 1, max: Number.MAX_SAFE_INTEGER }),
    bootId: string(body, 'boot_id', { max: 64, pattern: BOOT_ID }),
  };
}

/** What `applySequence` found: an ordinary request, a reboot, or two agents on one token. */
type SequenceOutcome = 'ok' | 'conflict';

/**
 * §7.1's two rules, applied under the machine's lock.
 *
 * `seq` must exceed the last one accepted, or the request is `host_seq_stale` with the
 * figure to resynchronise from. A new `boot_id` is a reboot and replaces the old one; the
 * replaced one arriving again means two agents are using one token.
 */
async function applySequence(tx: Queryable, machine: MachineRow, envelope: Envelope): Promise<SequenceOutcome> {
  if (envelope.seq <= machine.lastSeq) {
    throw errors.host_seq_stale('That sequence number has already been used. Continue from the last one accepted.', {
      details: { last_seq: machine.lastSeq },
    });
  }
  if (envelope.bootId !== machine.bootId && envelope.bootId === machine.priorBootId) return 'conflict';
  await tx.query(
    `UPDATE host_machines
        SET last_seq = $2,
            prior_boot_id = CASE WHEN boot_id <> $3 THEN boot_id ELSE prior_boot_id END,
            boot_id = $3,
            updated_at = now()
      WHERE id = $1`,
    [machine.id, envelope.seq, envelope.bootId],
  );
  return 'ok';
}

/**
 * Two agents on one token: the machine is suspended, its rentals end now, and the host is
 * told to rotate the token. Committed before the request is refused, so the refusal does
 * not roll the suspension back.
 */
async function suspendForConflict(tx: Queryable, machine: MachineRow, walletId: string, nowIso: string): Promise<void> {
  await tx.query(
    `UPDATE host_machines SET state = 'suspended', suspended_reason = 'token_conflict', updated_at = now()
      WHERE id = $1`,
    [machine.id],
  );
  await lockGpus(tx, machine.id);
  for (const job of await lockOpenJobs(tx, machine.id)) {
    await endJob(tx, job, { reason: 'host_lost', atIso: nowIso, ...(job.state === 'running' ? { state: 'lost' as const } : {}) });
  }
  await bumpJobsVersion(tx, machine.id);
  await recordEvent(tx, {
    hostId: machine.hostId,
    machineId: machine.id,
    kind: 'token_conflict',
    occurredAt: nowIso,
    detail: { prior_boot_id: machine.priorBootId, boot_id: machine.bootId },
  });
  await openIncident(tx, {
    kind: 'host_anomaly',
    severity: 'high',
    walletId,
    refType: 'host_machine',
    refId: machine.id,
    detail: { reason: 'token_conflict', machine_id: machine.id },
    openedAt: nowIso,
  });
}

/** Refuses a machine that may not serve. */
function assertServing(machine: MachineRow): void {
  if (machine.state === 'retired') throw hostSuspended('machine_retired');
  if (machine.state === 'suspended') throw hostSuspended(machine.suspendedReason ?? 'suspended');
}

/**
 * How long an agent's transaction waits for a lock before it is refused for now. A host's
 * requests are the host's to time, so none of them waits on a machine's row for longer
 * than the platform's own work ever holds it — on a pool connection every customer needs.
 */
const AGENT_LOCK_TIMEOUT = '3s';

async function boundLockWaits(tx: Queryable): Promise<void> {
  await tx.query(`SET LOCAL lock_timeout = '${AGENT_LOCK_TIMEOUT}'`);
}

function boundMachineId(agent: AgentCredential): string {
  if (agent.machineId === null) {
    throw errors.host_machine_unregistered('This host token has not registered a machine yet. Register first.');
  }
  return agent.machineId;
}

/* ------------------------------------------------------------------------- register */

type ReportedGpu = {
  readonly index: number;
  readonly uuid: string;
  readonly modelName: string;
  readonly memoryBytes: number;
  readonly pciBusId: string;
  readonly migEnabled: boolean;
  readonly processesCount: number;
};

type Registration = Envelope & {
  readonly agentVersion: string;
  readonly label: string;
  readonly publicIpv4: string;
  readonly sshPortFirst: number;
  readonly sshPortLast: number;
  readonly arch: string;
  readonly kernel: string;
  readonly cgroupVersion: number;
  readonly engineVersion: string;
  readonly gpuRuntime: boolean;
  readonly gpuToolkitVersion: string;
  readonly storageQuota: boolean;
  readonly liveRestore: boolean;
  readonly usernsRemap: boolean;
  readonly driverVersion: string;
  readonly cudaVersion: string;
  readonly vcpus: number;
  readonly ramGb: number;
  readonly diskFreeGb: number;
  readonly reserveVcpus: number;
  readonly reserveRamGb: number;
  readonly gpus: readonly ReportedGpu[];
};

function registrationOf(raw: unknown): Registration {
  const body = bodyOf(raw);
  const os = objectOf(body['os'], 'os');
  const engine = objectOf(body['engine'], 'engine');
  const driver = objectOf(body['driver'], 'driver');
  const gpus = array(body, 'gpus', { max: 16 }).map((value, i) => {
    const gpu = objectOf(value, `gpus[${String(i)}]`);
    const path = `gpus[${String(i)}]`;
    return {
      index: integer(gpu, 'index', { min: 0, max: 63 }, path),
      uuid: string(gpu, 'gpu_uuid', { max: 64, pattern: GPU_UUID }, path),
      modelName: string(gpu, 'model_name', { max: 96 }, path),
      memoryBytes: integer(gpu, 'memory_bytes', { min: 1, max: 2 ** 50 }, path),
      pciBusId: string(gpu, 'pci_bus_id', { max: 32, pattern: /^[0-9A-Fa-f:.]{1,32}$/ }, path),
      migEnabled: boolean(gpu, 'mig_enabled', path),
      processesCount: integer(gpu, 'processes_count', { min: 0, max: 100_000 }, path),
    };
  });
  return {
    ...envelopeOf(body),
    agentVersion: string(body, 'agent_version', { max: 32, pattern: AGENT_VERSION_PATTERN }),
    label: optionalString(body, 'label', { max: 64 }) ?? 'machine',
    publicIpv4: string(body, 'public_ipv4', { max: 15, pattern: /^\d{1,3}(\.\d{1,3}){3}$/ }),
    sshPortFirst: integer(body, 'ssh_port_first', { min: 1024, max: 65_535 }),
    sshPortLast: integer(body, 'ssh_port_last', { min: 1024, max: 65_535 }),
    arch: string(os, 'arch', { max: 16 }, 'os'),
    kernel: string(os, 'kernel', { max: 64 }, 'os'),
    cgroupVersion: integer(os, 'cgroup_version', { min: 1, max: 2 }, 'os'),
    engineVersion: string(engine, 'version', { max: 32, pattern: VERSION_PATTERN }, 'engine'),
    gpuRuntime: boolean(engine, 'gpu_runtime', 'engine'),
    gpuToolkitVersion: string(engine, 'gpu_toolkit_version', { max: 32, pattern: VERSION_PATTERN }, 'engine'),
    storageQuota: boolean(engine, 'storage_quota', 'engine'),
    liveRestore: boolean(engine, 'live_restore', 'engine'),
    usernsRemap: boolean(engine, 'userns_remap', 'engine'),
    driverVersion: string(driver, 'version', { max: 32, pattern: VERSION_PATTERN }, 'driver'),
    cudaVersion: string(driver, 'cuda_version', { max: 16, pattern: /^\d{1,3}\.\d{1,3}$/ }, 'driver'),
    vcpus: integer(body, 'vcpus', { min: 1, max: 4_096 }),
    ramGb: integer(body, 'ram_gb', { min: 1, max: 65_536 }),
    diskFreeGb: integer(body, 'disk_free_gb', { min: 0, max: 10_000_000 }),
    reserveVcpus: integer(body, 'reserve_vcpus', { min: 0, max: 4_096 }),
    reserveRamGb: integer(body, 'reserve_ram_gb', { min: 0, max: 65_536 }),
    gpus,
  };
}

type Unmet = { readonly requirement: string; readonly found: string; readonly required: string };

/** §5's machine-level requirements. Every unmet one is reported, not just the first. */
function unmetRequirements(r: Registration): Unmet[] {
  const unmet: Unmet[] = [];
  const need = (ok: boolean, requirement: string, found: string, required: string): void => {
    if (!ok) unmet.push({ requirement, found, required });
  };
  need(r.arch === 'x86_64', 'arch', r.arch, 'x86_64');
  need(r.cgroupVersion === 2, 'cgroup_version', String(r.cgroupVersion), '2');
  need(compareVersions(r.cudaVersion, MIN_CUDA_VERSION) >= 0, 'cuda_version', r.cudaVersion, `>=${MIN_CUDA_VERSION}`);
  need(
    Number(r.engineVersion.split('.')[0]) >= MIN_ENGINE_MAJOR,
    'engine_version',
    r.engineVersion,
    `>=${String(MIN_ENGINE_MAJOR)}`,
  );
  need(r.gpuRuntime, 'gpu_runtime', String(r.gpuRuntime), 'true');
  need(
    compareVersions(r.gpuToolkitVersion, MIN_GPU_TOOLKIT_VERSION) >= 0,
    'gpu_toolkit_version',
    r.gpuToolkitVersion,
    `>=${MIN_GPU_TOOLKIT_VERSION}`,
  );
  need(r.storageQuota, 'storage_quota', String(r.storageQuota), 'true');
  need(r.liveRestore, 'live_restore', String(r.liveRestore), 'true');
  need(isPublicIpv4(r.publicIpv4), 'public_ipv4', r.publicIpv4, 'a public unicast IPv4 address');
  need(r.sshPortLast >= r.sshPortFirst, 'ssh_port_range', `${String(r.sshPortFirst)}-${String(r.sshPortLast)}`, 'first <= last');
  need(
    r.reserveVcpus >= MIN_HOST_RESERVE_VCPUS && r.reserveRamGb >= MIN_HOST_RESERVE_RAM_GB,
    'host_reserve',
    `${String(r.reserveVcpus)} vcpus, ${String(r.reserveRamGb)} GB`,
    `>=${String(MIN_HOST_RESERVE_VCPUS)} vcpus, >=${String(MIN_HOST_RESERVE_RAM_GB)} GB`,
  );
  return unmet;
}

type ClassOf = { readonly id: string; readonly slug: string; readonly vcpus: number; readonly ramGb: number; readonly diskGb: number };

type Mapped = {
  readonly accepted: readonly { readonly gpu: ReportedGpu; readonly modelId: string; readonly cls: ClassOf }[];
  readonly refused: readonly { readonly gpu_uuid: string; readonly reason: string }[];
};

/**
 * Each GPU to a class we sell, by its exact driver-reported model name, and the machine's
 * capacity shared out among the accepted ones in index order (§5). A GPU that already has
 * a job of ours is expected to have processes on it and is not refused for them. A GPU
 * another machine already lists is refused by itself (`listed_elsewhere`) and the rest of
 * the machine registers: a GPU's UUID is the host's word, so the first machine to list one
 * holds it until that machine lets it go or is retired, and the refusal says so rather
 * than failing the whole registration.
 */
async function mapGpus(
  db: Queryable,
  r: Registration,
  withOpenJob: ReadonlySet<string>,
  listedElsewhere: ReadonlySet<string>,
): Promise<Mapped> {
  const names = [...new Set(r.gpus.map((gpu) => gpu.modelName))];
  const models = await db.query(
    `SELECT m.id, m.model_name, m.min_memory_bytes, c.id AS class_id, c.slug, c.vcpus, c.ram_gb, c.disk_gb
       FROM host_gpu_models m JOIN machine_classes c ON c.id = m.machine_class_id
      WHERE m.model_name = ANY($1::text[]) AND m.enabled AND c.state = 'listed'`,
    [names],
  );
  const byName = new Map(models.rows.map((row) => [str(row, 'model_name'), row]));
  const accepted: { gpu: ReportedGpu; modelId: string; cls: ClassOf }[] = [];
  const refused: { gpu_uuid: string; reason: string }[] = [];
  let vcpus = r.vcpus - r.reserveVcpus;
  let ramGb = r.ramGb - r.reserveRamGb;
  let diskGb = r.diskFreeGb - IMAGE_DISK_GB;

  for (const gpu of [...r.gpus].sort((a, b) => a.index - b.index)) {
    const model = byName.get(gpu.modelName);
    const refuse = (reason: string): void => {
      refused.push({ gpu_uuid: gpu.uuid, reason });
    };
    if (listedElsewhere.has(gpu.uuid)) refuse('listed_elsewhere');
    else if (model === undefined) refuse('model_not_sold');
    else if (gpu.memoryBytes < int(model, 'min_memory_bytes')) refuse('memory_below_class');
    else if (gpu.migEnabled) refuse('mig_enabled');
    else if (gpu.processesCount > 0 && !withOpenJob.has(gpu.uuid)) refuse('in_use');
    else if (accepted.length >= MAX_GPUS_PER_MACHINE) refuse('limit_reached');
    else {
      const cls: ClassOf = {
        id: str(model, 'class_id'),
        slug: str(model, 'slug'),
        vcpus: int(model, 'vcpus'),
        ramGb: int(model, 'ram_gb'),
        diskGb: int(model, 'disk_gb'),
      };
      if (cls.vcpus > vcpus || cls.ramGb > ramGb || cls.diskGb > diskGb) refuse('machine_too_small');
      else {
        vcpus -= cls.vcpus;
        ramGb -= cls.ramGb;
        diskGb -= cls.diskGb;
        accepted.push({ gpu, modelId: str(model, 'id'), cls });
      }
    }
  }
  return { accepted, refused };
}

export type AgentReply = { readonly status: number; readonly body: Record<string, unknown> };

/**
 * `POST /v1/host/agent/register` (§7.3). `201` the first time a token binds a machine,
 * `200` after. Nothing is created and the token stays unbound when the machine is refused.
 *
 * `source` is the address the request came from (`sourceAddressOf`). The declared
 * address is the machine's only if the request came from it: otherwise a host with no
 * machine of its own could list a stranger's SSH server as its machine, pass the
 * reachability check on that server's banner, and send customers to it — and hold the
 * address against its real owner. Checked before anything else is looked up, so the
 * refusal is the same whether or not another machine is listed there. It proves what the
 * host's own uplink is, not what answers on the port; the login of §9.2 step 3 is what
 * would prove that.
 */
export async function registerMachine(
  ctx: MarketplaceContext,
  agent: AgentCredential,
  raw: unknown,
  nowIso: string,
  source: string | undefined,
): Promise<AgentReply> {
  const r = registrationOf(raw);
  if (!agentVersionAtLeast(r.agentVersion, MIN_AGENT_VERSION)) {
    throw errors.host_agent_outdated('This agent is older than the platform accepts. Install the current release.', {
      details: { agent_version: r.agentVersion, min_agent_version: MIN_AGENT_VERSION },
    });
  }
  const unmet = unmetRequirements(r);
  if (isPublicIpv4(r.publicIpv4) && source !== r.publicIpv4) {
    unmet.push({
      requirement: 'public_ipv4',
      found: r.publicIpv4,
      required:
        source === undefined
          ? 'the address this machine reaches WATT from, which this request did not show'
          : `the address this machine reaches WATT from: ${source.slice(0, 64)}`,
    });
  }
  if (unmet.length > 0) throw requirementsUnmet(unmet);

  /* GPUs that carry an open job of ours on the machine this token is bound to, so their
   * processes are expected rather than a reason to refuse them. */
  const withOpenJob = new Set<string>();
  if (agent.machineId !== null) {
    const open = await ctx.pool.query(
      `SELECT g.gpu_uuid FROM host_jobs j JOIN host_gpus g ON g.id = j.gpu_id
        WHERE j.machine_id = $1 AND j.removed_at IS NULL`,
      [agent.machineId],
    );
    for (const row of open.rows) withOpenJob.add(str(row, 'gpu_uuid'));
  }
  const mapped = await mapGpus(ctx.pool, r, withOpenJob, await gpusListedElsewhere(ctx.pool, agent, r));
  if (mapped.accepted.length === 0) {
    throw requirementsUnmet([
      {
        requirement: 'gpus',
        found: mapped.refused.map((gpu) => `${gpu.gpu_uuid}: ${gpu.reason}`).join('; ') || 'none reported',
        required: 'at least one GPU of a class WATT sells',
      },
    ]);
  }
  const portsNeeded = mapped.accepted.length + 1;
  if (r.sshPortLast - r.sshPortFirst + 1 < portsNeeded) {
    throw requirementsUnmet([
      {
        requirement: 'ssh_port_range',
        found: String(r.sshPortLast - r.sshPortFirst + 1),
        required: `>=${String(portsNeeded)} ports`,
      },
    ]);
  }

  const outcome = await transaction(ctx.pool, async (tx) => {
    await boundLockWaits(tx);
    const bound = await bindMachine(tx, agent, r, nowIso);
    const machine = bound.machine;
    if (!bound.created) {
      assertServing(machine);
      if ((await applySequence(tx, machine, r)) === 'conflict') {
        await suspendForConflict(tx, machine, agent.walletId, nowIso);
        return { conflict: true as const };
      }
    }
    const result = await applyInventory(tx, ctx, machine, r, mapped, nowIso, bound.created);
    return { conflict: false as const, created: bound.created, ...result };
  }).catch((error: unknown) => {
    /* Another machine listed one of these GPUs between the check above and this insert. */
    if (error instanceof PgError && error.code === SQLSTATE.uniqueViolation && error.constraint === 'host_gpus_uuid') {
      throw errors.conflict('Another machine listed one of these GPUs at the same moment. Register again.', {
        details: { reason: 'gpu_listed_meanwhile' },
      });
    }
    throw error;
  });
  if (outcome.conflict) throw hostSuspended('token_conflict');
  ctx.jobs.notify(outcome.machineId);

  return {
    status: outcome.created ? 201 : 200,
    body: {
      server_time: nowIso,
      machine_id: outcome.machineId,
      state: outcome.state,
      accepted_gpus: outcome.accepted,
      refused_gpus: mapped.refused,
      heartbeat_seconds: HEARTBEAT_SECONDS,
      jobs_wait_seconds: JOBS_WAIT_SECONDS,
      image: ctx.imageRef === null ? null : { ref: ctx.imageRef },
      min_agent_version: MIN_AGENT_VERSION,
    },
  };
}

/**
 * The GPUs of this registration that a machine other than this one already lists: not the
 * token's own machine, not a machine of this host's at this address that the token may
 * take back, and not the machine of the token this one rotates.
 */
async function gpusListedElsewhere(db: Queryable, agent: AgentCredential, r: Registration): Promise<Set<string>> {
  const rows = await db.query(
    `SELECT g.gpu_uuid FROM host_gpus g JOIN host_machines m ON m.id = g.machine_id
      WHERE g.gpu_uuid = ANY($1::text[]) AND g.state <> 'retired'
        AND m.id IS DISTINCT FROM $2
        AND NOT (m.host_id = $3 AND m.public_ipv4 = $4::inet)
        AND m.id IS DISTINCT FROM (SELECT t.machine_id FROM host_tokens t WHERE t.id = $5 AND t.host_id = $3)`,
    [r.gpus.map((gpu) => gpu.uuid), agent.machineId, agent.hostId, r.publicIpv4, agent.rotatesTokenId],
  );
  return new Set(rows.rows.map((row) => str(row, 'gpu_uuid')));
}

function requirementsUnmet(unmet: readonly Unmet[]) {
  return errors.host_requirements_unmet('This machine does not meet the host requirements. Nothing was registered.', {
    details: { unmet: [...unmet] },
  });
}

/**
 * The machine this registration speaks for, locked: the token's own, the machine of the
 * token it rotates, a machine of this host's at this address left without a live token, or
 * a new one. A token is bound on its first use, in this transaction, and never again.
 */
async function bindMachine(
  tx: Queryable,
  agent: AgentCredential,
  r: Registration,
  nowIso: string,
): Promise<{ readonly machine: MachineRow; readonly created: boolean }> {
  if (agent.machineId !== null) {
    const machine = await lockMachine(tx, agent.machineId);
    if (machine === null) throw new Error(`token ${agent.tokenId} is bound to a machine that does not exist`);
    return { machine, created: false };
  }

  /* One first registration of this host's at a time: the count of its machines below, and
   * whether this token is still unbound, are true only under this lock. Without it,
   * concurrent first registrations of one token would each count fewer than the limit and
   * each insert a machine, and fresh tokens could adopt the ones left without a token.
   * `NO KEY UPDATE`,
   * so a row that merely references the host — an event, a job — is never held up by it.
   * Lock order: the host, then its machines (§10.5). */
  await tx.query('SELECT id FROM hosts WHERE id = $1 FOR NO KEY UPDATE', [agent.hostId]);
  const token = await tx.one('SELECT machine_id, revoked_at FROM host_tokens WHERE id = $1', [agent.tokenId]);
  const revokedAt = token === null ? null : timestampOrNull(token, 'revoked_at');
  if (token === null || revokedAt !== null) {
    throw errors.host_token_revoked('This host token has been revoked by its host.', { details: { revoked_at: revokedAt } });
  }
  if (strOrNull(token, 'machine_id') !== null) throw boundMeanwhile();

  let adopt: string | null;
  if (agent.rotatesTokenId !== null) {
    const old = await tx.one('SELECT machine_id FROM host_tokens WHERE id = $1 AND host_id = $2', [
      agent.rotatesTokenId,
      agent.hostId,
    ]);
    adopt = old === null ? null : strOrNull(old, 'machine_id');
  } else {
    /* A machine of this host's at this address with no live token: its token was revoked,
     * and a new one is taking it back. Its address is held until it is retired, so a new
     * machine here would be refused anyway. */
    const orphan = await tx.one(
      `SELECT m.id FROM host_machines m
        WHERE m.host_id = $1 AND m.public_ipv4 = $2::inet AND m.state <> 'retired'
          AND NOT EXISTS (SELECT 1 FROM host_tokens t
                           WHERE t.machine_id = m.id AND t.revoked_at IS NULL)`,
      [agent.hostId, r.publicIpv4],
    );
    adopt = orphan === null ? null : str(orphan, 'id');
  }

  if (adopt !== null) {
    const machine = await lockMachine(tx, adopt);
    if (machine === null) throw new Error(`machine ${adopt} vanished`);
    /* The limit holds for a machine taken back as for a new one: at most
     * `MAX_MACHINES_PER_HOST` of the host's machines can be spoken for by a live token. */
    const served = await tx.one(
      `SELECT count(DISTINCT m.id)::int AS n FROM host_machines m
         JOIN host_tokens t ON t.machine_id = m.id AND t.revoked_at IS NULL
        WHERE m.host_id = $1 AND m.state <> 'retired' AND m.id <> $2`,
      [agent.hostId, machine.id],
    );
    if (served !== null && int(served, 'n') >= MAX_MACHINES_PER_HOST) throw machinesPerHost(int(served, 'n'));
    if (agent.rotatesTokenId !== null) {
      await tx.query(
        `UPDATE host_tokens SET revoked_at = $2, revoked_reason = 'rotated', updated_at = now()
          WHERE id = $1 AND revoked_at IS NULL`,
        [agent.rotatesTokenId, nowIso],
      );
    }
    await bindToken(tx, agent.tokenId, machine.id, nowIso);
    return { machine, created: false };
  }

  const count = await tx.one(
    `SELECT count(*)::int AS n FROM host_machines WHERE host_id = $1 AND state <> 'retired'`,
    [agent.hostId],
  );
  if (count !== null && int(count, 'n') >= MAX_MACHINES_PER_HOST) throw machinesPerHost(int(count, 'n'));
  const held = await tx.one(
    `SELECT id FROM host_machines WHERE public_ipv4 = $1::inet AND state <> 'retired'`,
    [r.publicIpv4],
  );
  if (held !== null) {
    throw errors.conflict('Another machine is already listed at that address.', {
      details: { public_ipv4: r.publicIpv4 },
    });
  }
  const id = newId('hostMachine');
  const row = await tx.one(
    `INSERT INTO host_machines
       (id, host_id, label, public_ipv4, ssh_port_first, ssh_port_last, agent_version, boot_id,
        kernel_version, driver_version, cuda_version, engine_version, gpu_toolkit_version,
        storage_quota, live_restore, userns_remap, vcpus, ram_gb, disk_free_gb, reserve_vcpus,
        reserve_ram_gb, last_seq, registered_at)
     VALUES ($1, $2, $3, $4::inet, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
             $19, $20, $21, $22, $23)
     RETURNING ${MACHINE_COLUMNS}`,
    [
      id,
      agent.hostId,
      r.label,
      r.publicIpv4,
      r.sshPortFirst,
      r.sshPortLast,
      r.agentVersion,
      r.bootId,
      r.kernel,
      r.driverVersion,
      r.cudaVersion,
      r.engineVersion,
      r.gpuToolkitVersion,
      r.storageQuota,
      r.liveRestore,
      r.usernsRemap,
      r.vcpus,
      r.ramGb,
      r.diskFreeGb,
      r.reserveVcpus,
      r.reserveRamGb,
      r.seq,
      nowIso,
    ],
  );
  if (row === null) throw new Error('a host machine vanished after its insert');
  await bindToken(tx, agent.tokenId, id, nowIso);
  return { machine: machineRow(row), created: true };
}

/**
 * Binds the token to the machine, or refuses the whole registration: a machine left
 * behind with no token is one a fresh token could adopt past the limit.
 */
async function bindToken(tx: Queryable, tokenId: string, machineId: string, nowIso: string): Promise<void> {
  const bound = await tx.one(
    `UPDATE host_tokens SET machine_id = $2, bound_at = $3, updated_at = now()
      WHERE id = $1 AND machine_id IS NULL AND revoked_at IS NULL
      RETURNING id`,
    [tokenId, machineId, nowIso],
  );
  if (bound === null) throw boundMeanwhile();
}

function boundMeanwhile() {
  return errors.conflict('Another registration bound this host token to a machine first. Register again.', {
    details: { reason: 'token_bound_meanwhile' },
  });
}

function machinesPerHost(found: number) {
  return requirementsUnmet([
    {
      requirement: 'machines_per_host',
      found: String(found),
      required: `<=${String(MAX_MACHINES_PER_HOST)} listed machines`,
    },
  ]);
}

/**
 * Writes what the agent reported onto the machine and its GPUs, with §7.3's three rules:
 * a changed address, port range or GPU set is refused while a job is open; an accepted
 * change puts the machine back into verification; a GPU no check has seen gets a
 * verification job.
 */
async function applyInventory(
  tx: Queryable,
  ctx: MarketplaceContext,
  machine: MachineRow,
  r: Registration,
  mapped: Mapped,
  nowIso: string,
  created: boolean,
): Promise<{ machineId: string; state: string; accepted: Record<string, unknown>[] }> {
  const gpus = await lockGpus(tx, machine.id);
  const open = await lockOpenJobs(tx, machine.id);

  const acceptedUuids = new Set(mapped.accepted.map((entry) => entry.gpu.uuid));
  const currentUuids = new Set(gpus.map((gpu) => gpu.gpuUuid));
  const gpuSetChanged =
    acceptedUuids.size !== currentUuids.size || [...acceptedUuids].some((uuid) => !currentUuids.has(uuid));
  const placeChanged =
    machine.publicIpv4 !== r.publicIpv4 ||
    machine.sshPortFirst !== r.sshPortFirst ||
    machine.sshPortLast !== r.sshPortLast;
  if (!created && (placeChanged || gpuSetChanged) && open.length > 0) {
    throw errors.host_machine_busy(
      'The address, the port range or the GPUs cannot change while a job is running. Drain the machine first.',
      { details: { job_count: open.length } },
    );
  }
  const reverify = !created && (placeChanged || gpuSetChanged);
  if (placeChanged) {
    const held = await tx.one(
      `SELECT id FROM host_machines WHERE public_ipv4 = $1::inet AND state <> 'retired' AND id <> $2`,
      [r.publicIpv4, machine.id],
    );
    if (held !== null) {
      throw errors.conflict('Another machine is already listed at that address.', {
        details: { public_ipv4: r.publicIpv4 },
      });
    }
  }

  const state = reverify && machine.state !== 'suspended' ? 'verifying' : machine.state;
  await tx.query(
    `UPDATE host_machines
        SET label = $2, public_ipv4 = $3::inet, ssh_port_first = $4, ssh_port_last = $5,
            agent_version = $6, kernel_version = $7, driver_version = $8, cuda_version = $9,
            engine_version = $10, gpu_toolkit_version = $11, storage_quota = $12,
            live_restore = $13, userns_remap = $14, vcpus = $15, ram_gb = $16,
            disk_free_gb = $17, reserve_vcpus = $18, reserve_ram_gb = $19, state = $20,
            verified_at = CASE WHEN $21 THEN NULL ELSE verified_at END,
            updated_at = now()
      WHERE id = $1`,
    [
      machine.id,
      r.label,
      r.publicIpv4,
      r.sshPortFirst,
      r.sshPortLast,
      r.agentVersion,
      r.kernel,
      r.driverVersion,
      r.cudaVersion,
      r.engineVersion,
      r.gpuToolkitVersion,
      r.storageQuota,
      r.liveRestore,
      r.usernsRemap,
      r.vcpus,
      r.ramGb,
      r.diskFreeGb,
      r.reserveVcpus,
      r.reserveRamGb,
      state,
      reverify,
    ],
  );

  const byUuid = new Map(gpus.map((gpu) => [gpu.gpuUuid, gpu]));
  const accepted: Record<string, unknown>[] = [];
  const toVerify: GpuRow[] = [];
  const busyGpus = new Set(open.map((job) => job.gpuId));
  for (const entry of mapped.accepted) {
    const existing = byUuid.get(entry.gpu.uuid);
    let gpuId: string;
    if (existing === undefined) {
      gpuId = newId('hostGpu');
      await tx.query(
        `INSERT INTO host_gpus (id, machine_id, gpu_index, gpu_uuid, model_id, machine_class_id, memory_bytes, pci_bus_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [gpuId, machine.id, entry.gpu.index, entry.gpu.uuid, entry.modelId, entry.cls.id, entry.gpu.memoryBytes, entry.gpu.pciBusId],
      );
    } else {
      gpuId = existing.id;
      const changedCard = existing.modelId !== entry.modelId || existing.memoryBytes !== entry.gpu.memoryBytes;
      await tx.query(
        `UPDATE host_gpus
            SET gpu_index = $2, model_id = $3, machine_class_id = $4, memory_bytes = $5, pci_bus_id = $6,
                state = CASE WHEN $7 AND state <> 'unhealthy' THEN 'unverified' ELSE state END,
                verified_at = CASE WHEN $7 THEN NULL ELSE verified_at END,
                updated_at = now()
          WHERE id = $1`,
        [gpuId, entry.gpu.index, entry.modelId, entry.cls.id, entry.gpu.memoryBytes, entry.gpu.pciBusId, reverify || changedCard],
      );
    }
    accepted.push({ gpu_uuid: entry.gpu.uuid, gpu_id: gpuId, machine_class: entry.cls.slug });
  }
  /* GPUs the machine no longer lists, or no longer qualify, leave the listing. None has an
   * open job: that would have been `host_machine_busy` above. */
  for (const gpu of gpus) {
    if (!acceptedUuids.has(gpu.gpuUuid) && !busyGpus.has(gpu.id)) {
      await tx.query(`UPDATE host_gpus SET state = 'retired', updated_at = now() WHERE id = $1`, [gpu.id]);
    }
  }

  for (const gpu of await lockGpus(tx, machine.id)) {
    if (gpu.state === 'unverified' && !busyGpus.has(gpu.id)) toVerify.push(gpu);
  }
  const created_jobs = await queueVerifications(tx, ctx, machine.id, toVerify, nowIso);
  if (created_jobs > 0 || reverify) await bumpJobsVersion(tx, machine.id);

  await recordEvent(tx, {
    hostId: machine.hostId,
    machineId: machine.id,
    kind: 'machine_registered',
    occurredAt: nowIso,
    detail: {
      created,
      reverify,
      agent_version: r.agentVersion,
      accepted: mapped.accepted.length,
      refused: mapped.refused.length,
    },
  });
  return { machineId: machine.id, state, accepted };
}

/**
 * A verification job for each GPU that needs a check, when the deployment has an image to
 * run it with — except a GPU whose last check failed or ran out of time less than
 * `RECHECK_AFTER_FAILED_CHECK_MS` ago, which waits. The caller holds the machine and its
 * GPUs.
 */
export async function queueVerifications(
  tx: Queryable,
  ctx: MarketplaceContext,
  machineId: string,
  gpus: readonly GpuRow[],
  nowIso: string,
): Promise<number> {
  if (ctx.imageRef === null || gpus.length === 0) return 0;
  const machine = await tx.one(`SELECT ${MACHINE_COLUMNS} FROM host_machines WHERE id = $1`, [machineId]);
  if (machine === null) return 0;
  const cooling = await tx.query(
    `SELECT DISTINCT gpu_id FROM host_checks
      WHERE gpu_id = ANY($1::text[]) AND kind = 'full' AND state IN ('failed','expired') AND completed_at > $2`,
    [gpus.map((gpu) => gpu.id), new Date(msOf(nowIso) - RECHECK_AFTER_FAILED_CHECK_MS).toISOString()],
  );
  const waiting = new Set(cooling.rows.map((row) => str(row, 'gpu_id')));
  let created = 0;
  for (const gpu of gpus) {
    if (waiting.has(gpu.id)) continue;
    const limits = await tx.one('SELECT vcpus, ram_gb, disk_gb FROM machine_classes WHERE id = $1', [gpu.machineClassId]);
    if (limits === null) continue;
    const job = await insertVerificationJob(tx, {
      machine: machineRow(machine),
      gpu,
      imageRef: ctx.imageRef,
      limits: { vcpus: int(limits, 'vcpus'), ramGb: int(limits, 'ram_gb'), diskGb: int(limits, 'disk_gb') },
      nowIso,
    });
    if (job !== null) created += 1;
  }
  return created;
}

/* ------------------------------------------------------------------------ heartbeat */

type ReportedJob = {
  readonly jobId: string;
  readonly state: 'starting' | 'running' | 'exited' | 'removed';
  readonly containerId: string | null;
  readonly exitCode: number | null;
  readonly oomKilled: boolean;
};

type Heartbeat = Envelope & {
  readonly agentVersion: string;
  readonly driverVersion: string;
  readonly cudaVersion: string;
  readonly diskFreeGb: number;
  readonly imagesPresent: readonly string[];
  readonly gpus: ReadonlyMap<
    string,
    { readonly present: boolean; readonly processesCount: number; readonly hardwareFaultsCount: number }
  >;
  readonly jobs: ReadonlyMap<string, ReportedJob>;
};

function heartbeatOf(raw: unknown): Heartbeat {
  const body = bodyOf(raw);
  const images = array(body, 'images_present', { max: 16 }).map((value, i) => {
    if (typeof value !== 'string' || !IMAGE_DIGEST.test(value)) {
      throw errors.validation_failed(`images_present[${String(i)}]: must be sha256:<64 hex>.`, {
        details: {
          fields: [{ path: `images_present[${String(i)}]`, code: 'malformed', message: 'must be sha256:<64 hex>' }],
        },
      });
    }
    return value;
  });
  const gpus = new Map<string, { present: boolean; processesCount: number; hardwareFaultsCount: number }>();
  array(body, 'gpus', { max: 16 }).forEach((value, i) => {
    const path = `gpus[${String(i)}]`;
    const gpu = objectOf(value, path);
    gpus.set(string(gpu, 'gpu_uuid', { max: 64, pattern: GPU_UUID }, path), {
      present: boolean(gpu, 'present', path),
      processesCount: integer(gpu, 'processes_count', { min: 0, max: 100_000 }, path),
      hardwareFaultsCount: integer(gpu, 'hardware_faults_count', { min: 0, max: Number.MAX_SAFE_INTEGER }, path),
    });
    // Read for their type so a host cannot slip a decimal or a string past the edge;
    // nothing here bills on them.
    optionalInteger(gpu, 'temperature_celsius', { min: -100, max: 200 }, path);
    optionalInteger(gpu, 'utilization_per_mille', { min: 0, max: 1_000 }, path);
    optionalInteger(gpu, 'memory_used_bytes', { min: 0, max: 2 ** 50 }, path);
  });
  const jobs = new Map<string, ReportedJob>();
  array(body, 'jobs', { max: 64 }).forEach((value, i) => {
    const path = `jobs[${String(i)}]`;
    const job = objectOf(value, path);
    const jobId = string(job, 'job_id', { max: 30, pattern: JOB_ID }, path);
    jobs.set(jobId, {
      jobId,
      state: oneOf(job, 'state', ['starting', 'running', 'exited', 'removed'] as const, path),
      containerId: optionalString(job, 'container_id', { max: 128 }, path),
      exitCode: optionalInteger(job, 'exit_code', { min: -1, max: 65_535 }, path),
      oomKilled: job['oom_killed'] === true,
    });
  });
  return {
    ...envelopeOf(body),
    agentVersion: string(body, 'agent_version', { max: 32, pattern: AGENT_VERSION_PATTERN }),
    driverVersion: string(body, 'driver_version', { max: 32, pattern: VERSION_PATTERN }),
    cudaVersion: string(body, 'cuda_version', { max: 16, pattern: /^\d{1,3}\.\d{1,3}$/ }),
    diskFreeGb: integer(body, 'disk_free_gb', { min: 0, max: 10_000_000 }),
    imagesPresent: images,
    gpus,
    jobs,
  };
}

/** A rental ended by its container exiting counts against the host only if it was killed. */
function exitedOnItsOwn(job: ReportedJob | undefined): boolean {
  if (job === undefined) return false;
  return job.oomKilled || (job.exitCode !== null && job.exitCode >= 0 && job.exitCode < 128);
}

/**
 * `POST /v1/host/agent/heartbeat` (§7.4). The whole actual state of the machine, applied
 * in one transaction that locks the machine, its GPUs and its jobs, and only records.
 */
export async function heartbeat(
  ctx: MarketplaceContext,
  agent: AgentCredential,
  raw: unknown,
  nowIso: string,
): Promise<AgentReply> {
  const hb = heartbeatOf(raw);
  const machineId = boundMachineId(agent);
  const nowMs = msOf(nowIso);
  const healthyProber = proberHealthy(ctx, nowMs, PROBER_STALE_MS);

  const outcome = await transaction(ctx.pool, async (tx) => {
    await boundLockWaits(tx);
    const machine = await lockMachine(tx, machineId);
    if (machine === null) throw new Error(`token is bound to machine ${machineId}, which does not exist`);
    assertServing(machine);
    if ((await applySequence(tx, machine, hb)) === 'conflict') {
      await suspendForConflict(tx, machine, agent.walletId, nowIso);
      return { conflict: true as const };
    }

    const comingBack = machine.state === 'offline';
    const longAway =
      comingBack && machine.offlineAt !== null && nowMs - msOf(machine.offlineAt) > OFFLINE_RECHECK_AFTER_MS;
    /* After a silence this long nothing was seen of the machine, and its agent has paused
     * its containers: this heartbeat is not good for any job, whatever it says, so the
     * silence is unconfirmed once a good one follows. Measured from the previous accepted
     * heartbeat, on the platform's clock. */
    const afterSilence =
      machine.lastHeartbeatAt !== null && nowMs - msOf(machine.lastHeartbeatAt) >= HEARTBEAT_GAP_UNCONFIRMED_MS;
    const state =
      machine.state === 'offline' || machine.state === 'verifying'
        ? machine.verifiedAt === null || longAway
          ? 'verifying'
          : 'online'
        : machine.state;
    const driverChanged = machine.driverVersion !== hb.driverVersion || machine.cudaVersion !== hb.cudaVersion;
    await tx.query(
      `UPDATE host_machines
          SET last_heartbeat_at = $2, images_present = $3, driver_version = $4, cuda_version = $5,
              disk_free_gb = $6, agent_version = $7, state = $8,
              online_at = CASE WHEN $8 = 'online' AND state <> 'online' THEN $2 ELSE online_at END,
              verified_at = CASE WHEN $9 THEN NULL ELSE verified_at END,
              updated_at = now()
        WHERE id = $1`,
      [
        machine.id,
        nowIso,
        JSON.stringify(hb.imagesPresent),
        hb.driverVersion,
        hb.cudaVersion,
        hb.diskFreeGb,
        hb.agentVersion,
        state,
        longAway,
      ],
    );
    if (comingBack && state === 'online') {
      await recordEvent(tx, { hostId: machine.hostId, machineId: machine.id, kind: 'machine_online', occurredAt: nowIso });
    }

    const gpus = await lockGpus(tx, machine.id);
    const jobs = await lockOpenJobs(tx, machine.id);
    const jobByGpu = new Map(jobs.map((job) => [job.gpuId, job]));
    const badGpus = new Set<string>();
    let changed = false;

    /* GPU health. Only hardware and driver faults count: a customer's own bad kernel
     * raises error classes that are not reported here, so it cannot mark a host's card. */
    for (const gpu of gpus) {
      const seen = hb.gpus.get(gpu.gpuUuid);
      const job = jobByGpu.get(gpu.id);
      let reason: string | null = null;
      if (seen === undefined || !seen.present) reason = 'absent';
      else if (seen.hardwareFaultsCount > gpu.hardwareFaultsCount) reason = 'hardware_fault';
      else if (seen.processesCount > 0 && job === undefined) reason = 'in_use';
      if (seen !== undefined && seen.hardwareFaultsCount !== gpu.hardwareFaultsCount) {
        await tx.query('UPDATE host_gpus SET hardware_faults_count = $2, updated_at = now() WHERE id = $1', [
          gpu.id,
          seen.hardwareFaultsCount,
        ]);
      }
      if (reason !== null) {
        badGpus.add(gpu.id);
        if (gpu.state !== 'unhealthy') {
          await tx.query(
            `UPDATE host_gpus SET state = 'unhealthy', unhealthy_reason = $2, updated_at = now() WHERE id = $1`,
            [gpu.id, reason],
          );
          await recordEvent(tx, {
            hostId: machine.hostId,
            machineId: machine.id,
            gpuId: gpu.id,
            kind: 'gpu_unhealthy',
            occurredAt: nowIso,
            detail: { reason },
          });
        }
        if (job !== undefined && job.kind === 'rental' && job.endedAt === null && reason !== 'in_use') {
          if (await endJob(tx, job, { reason: 'gpu_fault', atIso: nowIso })) {
            changed = true;
            await recordEvent(tx, {
              hostId: machine.hostId,
              machineId: machine.id,
              gpuId: gpu.id,
              jobId: job.id,
              kind: 'rental_dropped',
              occurredAt: nowIso,
              detail: { end_reason: 'gpu_fault', fault: reason },
            });
          }
        }
      } else if (gpu.state === 'unhealthy' && job === undefined) {
        // Healthy again and idle: it earns a fresh check before it serves.
        await tx.query(
          `UPDATE host_gpus SET state = 'unverified', unhealthy_reason = NULL, verified_at = NULL, updated_at = now()
            WHERE id = $1`,
          [gpu.id],
        );
      } else if ((driverChanged || longAway) && gpu.state === 'ready' && job === undefined) {
        // A new driver, or a long absence: what was checked is not what is there now.
        await tx.query(
          `UPDATE host_gpus SET state = 'unverified', verified_at = NULL, updated_at = now() WHERE id = $1`,
          [gpu.id],
        );
      }
    }

    for (const job of jobs) {
      if (await applyJobReport(tx, machine, job, hb.jobs.get(job.id), badGpus, healthyProber && !afterSilence, nowIso)) {
        changed = true;
      }
    }

    const idleUnverified = (await lockGpus(tx, machine.id)).filter(
      (gpu) => gpu.state === 'unverified' && !jobs.some((job) => job.gpuId === gpu.id && job.removedAt === null),
    );
    const queued = await queueVerifications(tx, ctx, machine.id, idleUnverified, nowIso);
    const version = changed || queued > 0 ? await bumpJobsVersion(tx, machine.id) : machine.jobsVersion;
    return { conflict: false as const, state, version };
  });
  if (outcome.conflict) throw hostSuspended('token_conflict');
  ctx.heartbeats.lastAcceptedAtMs = nowMs;
  ctx.jobs.notify(machineId);

  return {
    status: 200,
    body: {
      server_time: nowIso,
      machine_state: outcome.state,
      heartbeat_seconds: HEARTBEAT_SECONDS,
      jobs_version: outcome.version,
      image: ctx.imageRef === null ? null : { ref: ctx.imageRef },
      min_agent_version: MIN_AGENT_VERSION,
    },
  };
}

/**
 * One job against what the heartbeat says about it (§7.4 steps 2 and 3). Returns whether
 * the job's desired state changed, so the agent's feed version moves.
 *
 * `judged` is whether the platform can count this heartbeat good at all: its prober is
 * healthy, and the machine was heard from within `HEARTBEAT_GAP_UNCONFIRMED_MS`.
 */
async function applyJobReport(
  tx: Queryable,
  machine: MachineRow,
  job: JobRow,
  seen: ReportedJob | undefined,
  badGpus: ReadonlySet<string>,
  judged: boolean,
  nowIso: string,
): Promise<boolean> {
  const gone = seen === undefined || seen.state === 'removed';

  // An order to remove, and the container is gone: the GPU and the port are free again.
  if (job.desiredState === 'removed') {
    if (gone) {
      await tx.query(
        `UPDATE host_jobs
            SET removed_at = $2, state = CASE WHEN state IN ('failed','lost') THEN state ELSE 'removed' END,
                updated_at = now()
          WHERE id = $1 AND removed_at IS NULL`,
        [job.id, nowIso],
      );
      return true;
    }
    return false;
  }

  if (job.state !== 'running') return false;

  // A running container the agent no longer has, or one that exited.
  if (gone || seen.state === 'exited') {
    const ended = await endJob(tx, job, { reason: 'container_exited', atIso: nowIso });
    if (ended && job.kind === 'rental') {
      await recordEvent(tx, {
        hostId: machine.hostId,
        machineId: machine.id,
        jobId: job.id,
        kind: exitedOnItsOwn(seen) ? 'rental_completed' : 'rental_dropped',
        occurredAt: nowIso,
        detail: {
          end_reason: 'container_exited',
          exit_code: seen?.exitCode ?? null,
          oom_killed: seen?.oomKilled ?? false,
        },
      });
    }
    return ended;
  }

  /* Good for this job only if the platform saw it served: the container the job started
   * with, on a healthy GPU, answering our probe, with the prober itself trustworthy and the
   * machine not just back from a silence nobody watched. */
  const good =
    seen.state === 'running' &&
    seen.containerId !== null &&
    seen.containerId === job.containerId &&
    !badGpus.has(job.gpuId) &&
    job.probeOkAt !== null &&
    job.probeFailuresCount === 0 &&
    judged;
  if (!good) {
    await tx.query('UPDATE host_jobs SET last_bad_at = $2, updated_at = now() WHERE id = $1', [job.id, nowIso]);
    return false;
  }

  /* §11.1: a gap the platform saw unconfirmed is never billed afterwards. Measured from
   * the last good heartbeat, or before the first one from the first good probe, so the
   * seconds between a failure and its recovery are subtracted for good. */
  const reference = job.lastGoodAt ?? job.probeOkAt;
  const gapMs =
    job.lastBadAt !== null && reference !== null && msOf(job.lastBadAt) > msOf(reference)
      ? Math.max(0, msOf(nowIso) - msOf(reference))
      : 0;
  await tx.query(
    `UPDATE host_jobs SET last_good_at = $2, unconfirmed_ms = unconfirmed_ms + $3, updated_at = now()
      WHERE id = $1`,
    [job.id, nowIso, gapMs],
  );
  return false;
}

/* ----------------------------------------------------------------------------- jobs */

/**
 * `GET /v1/host/agent/jobs` (§7.5): every job that should exist on this machine and every
 * one that should not. Held up to `wait_seconds` until `jobs_version` passes the one the
 * agent has.
 */
export async function jobsFeed(
  ctx: MarketplaceContext,
  agent: AgentCredential,
  query: { readonly sinceVersion: number; readonly waitSeconds: number },
): Promise<AgentReply> {
  const machineId = boundMachineId(agent);
  const deadline = ctx.clock.nowMs() + query.waitSeconds * 1_000;
  for (;;) {
    const machine = await ctx.pool.one(`SELECT ${MACHINE_COLUMNS} FROM host_machines WHERE id = $1`, [machineId]);
    if (machine === null) throw new Error(`no machine ${machineId}`);
    const row = machineRow(machine);
    assertServing(row);
    const left = deadline - ctx.clock.nowMs();
    if (row.jobsVersion > query.sinceVersion || left <= 0) {
      const jobs = await ctx.pool.query(
        `SELECT ${JOB_COLUMNS},
                (SELECT g.gpu_uuid FROM host_gpus g WHERE g.id = host_jobs.gpu_id) AS gpu_uuid
           FROM host_jobs
          WHERE machine_id = $1 AND removed_at IS NULL
          ORDER BY assigned_at, id`,
        [machineId],
      );
      return {
        status: 200,
        body: {
          server_time: ctx.clock.nowIso(),
          jobs_version: row.jobsVersion,
          jobs: jobs.rows.map((raw) => jobSpec(jobRow(raw), str(raw, 'gpu_uuid'))),
        },
      };
    }
    // Woken by a change to this machine's jobs, or every five seconds to look again: a
    // change made by another process does not wake this one.
    await ctx.jobs.wait(machineId, Math.min(left, 5_000));
  }
}

/* --------------------------------------------------------------------------- events */

type JobEvent =
  | { readonly kind: 'accepted' }
  | {
      readonly kind: 'check_passed';
      readonly nonce: string;
      readonly gpuUuid: string;
      readonly memoryBytes: number;
      readonly scrubbedBytes: number;
      readonly elapsedMs: number;
    }
  | { readonly kind: 'check_failed' | 'failed'; readonly failure: string; readonly detail: string | null }
  | { readonly kind: 'started'; readonly containerId: string; readonly sshPort: number }
  | { readonly kind: 'exited'; readonly exitCode: number | null; readonly oomKilled: boolean }
  | { readonly kind: 'removed' };

const FAILURES = ['image_missing', 'check_failed', 'start_error', 'port_in_use', 'gpu_unavailable'] as const;

function eventOf(body: Body): JobEvent {
  const kind = oneOf(body, 'event', ['accepted', 'check_passed', 'check_failed', 'started', 'exited', 'removed', 'failed'] as const);
  switch (kind) {
    case 'accepted':
    case 'removed':
      return { kind };
    case 'check_passed': {
      const check = objectOf(body['check'], 'check');
      return {
        kind,
        nonce: string(check, 'nonce', { max: 32, pattern: /^[0-9a-f]{32}$/ }, 'check'),
        gpuUuid: string(check, 'gpu_uuid', { max: 64, pattern: GPU_UUID }, 'check'),
        memoryBytes: integer(check, 'memory_bytes', { min: 0, max: 2 ** 50 }, 'check'),
        scrubbedBytes: integer(check, 'scrubbed_bytes', { min: 0, max: 2 ** 50 }, 'check'),
        elapsedMs: integer(check, 'elapsed_ms', { min: 0, max: 86_400_000 }, 'check'),
      };
    }
    case 'check_failed':
    case 'failed':
      return {
        kind,
        failure: kind === 'check_failed' ? 'check_failed' : oneOf(body, 'failure', FAILURES),
        detail: optionalString(body, 'detail', { max: 200 }),
      };
    case 'started':
      return {
        kind,
        containerId: string(body, 'container_id', { max: 128, pattern: /^[0-9A-Za-z_.-]{1,128}$/ }),
        sshPort: integer(body, 'ssh_port', { min: 1024, max: 65_535 }),
      };
    case 'exited':
      return {
        kind,
        exitCode: optionalInteger(body, 'exit_code', { min: -1, max: 65_535 }),
        oomKilled: body['oom_killed'] === true,
      };
  }
}

function refuseEvent(job: JobRow, event: string): never {
  throw errors.conflict(`A ${job.state} job cannot report ${event}. Read the jobs again.`, {
    details: { job_id: job.id, state: job.state, desired_state: job.desiredState },
  });
}

/**
 * `POST /v1/host/agent/jobs/{job_id}/events` (§7.6). A job that is not on this machine is
 * `404 not_found`, whether or not it exists elsewhere: a token acts for its own machine.
 */
export async function jobEvent(
  ctx: MarketplaceContext,
  agent: AgentCredential,
  jobId: string,
  raw: unknown,
  nowIso: string,
): Promise<AgentReply> {
  const body = bodyOf(raw);
  const envelope = envelopeOf(body);
  const event = eventOf(body);
  const machineId = boundMachineId(agent);

  const outcome = await transaction(ctx.pool, async (tx) => {
    await boundLockWaits(tx);
    const machine = await lockMachine(tx, machineId);
    if (machine === null) throw new Error(`no machine ${machineId}`);
    assertServing(machine);
    const peek = await jobById(tx, jobId);
    if (peek === null || peek.machineId !== machine.id) throw errors.not_found('No such job on this machine.');
    if ((await applySequence(tx, machine, envelope)) === 'conflict') {
      await suspendForConflict(tx, machine, agent.walletId, nowIso);
      return { conflict: true as const };
    }
    const gpu = await tx.one(`SELECT id, gpu_uuid, state FROM host_gpus WHERE id = $1 FOR UPDATE`, [peek.gpuId]);
    const job = await lockJob(tx, jobId);
    if (job === null || gpu === null) throw errors.not_found('No such job on this machine.');
    const changed = await applyEvent(tx, machine, job, str(gpu, 'gpu_uuid'), event, nowIso);
    if (changed) await bumpJobsVersion(tx, machine.id);
    const after = await jobById(tx, jobId);
    return { conflict: false as const, job: after ?? job };
  });
  if (outcome.conflict) throw hostSuspended('token_conflict');
  ctx.jobs.notify(machineId);
  return {
    status: 200,
    body: { job_id: outcome.job.id, state: outcome.job.state, desired_state: outcome.job.desiredState },
  };
}

/** The transition table of §7.7. Returns whether the desired state changed. */
async function applyEvent(
  tx: Queryable,
  machine: MachineRow,
  job: JobRow,
  gpuUuid: string,
  event: JobEvent,
  nowIso: string,
): Promise<boolean> {
  switch (event.kind) {
    case 'accepted': {
      if (job.state !== 'assigned' || job.desiredState !== 'running') refuseEvent(job, event.kind);
      await tx.query(`UPDATE host_jobs SET state = 'accepted', accepted_at = $2, updated_at = now() WHERE id = $1`, [
        job.id,
        nowIso,
      ]);
      return false;
    }
    case 'check_passed': {
      if (job.state !== 'accepted' || job.desiredState !== 'running') refuseEvent(job, event.kind);
      /* The check must be this job's and on this job's GPU. A nonce from another job, or a
       * check of another card, proves nothing about this one. */
      if (event.nonce !== job.checkNonce || event.gpuUuid !== gpuUuid) {
        throw errors.conflict('That check is not this job’s: its nonce or its GPU differ.', {
          details: { job_id: job.id },
        });
      }
      await tx.query(`UPDATE host_jobs SET state = 'starting', updated_at = now() WHERE id = $1`, [job.id]);
      await tx.query(
        `INSERT INTO host_checks (id, machine_id, gpu_id, job_id, kind, nonce, state, results, issued_at, completed_at)
         VALUES ($1, $2, $3, $4, 'pre_rental', $5, 'passed', $6, $7, $7)
         ON CONFLICT (job_id, kind) DO NOTHING`,
        [
          newId('hostCheck'),
          machine.id,
          job.gpuId,
          job.id,
          job.checkNonce,
          JSON.stringify({
            memory_bytes: event.memoryBytes,
            scrubbed_bytes: event.scrubbedBytes,
            elapsed_ms: event.elapsedMs,
            reported_by: 'agent',
          }),
          nowIso,
        ],
      );
      return false;
    }
    case 'check_failed':
    case 'failed': {
      if (!['assigned', 'accepted', 'starting'].includes(job.state) || job.desiredState !== 'running') {
        refuseEvent(job, event.kind);
      }
      const reason = event.kind === 'check_failed' || event.failure === 'check_failed' ? 'check_failed' : 'start_failed';
      await endJob(tx, job, { reason, atIso: nowIso, state: 'failed' });
      if (reason === 'check_failed' || event.failure === 'gpu_unavailable') {
        await tx.query(
          `UPDATE host_gpus SET state = 'unhealthy', unhealthy_reason = $2, updated_at = now() WHERE id = $1`,
          [job.gpuId, event.failure],
        );
      }
      if (job.kind === 'verification') {
        await tx.query(
          `UPDATE host_checks SET state = 'failed', failure_code = $2, completed_at = $3, updated_at = now()
            WHERE job_id = $1 AND kind = 'full' AND state = 'pending'`,
          [job.id, event.failure, nowIso],
        );
      }
      await recordEvent(tx, {
        hostId: machine.hostId,
        machineId: machine.id,
        gpuId: job.gpuId,
        jobId: job.id,
        kind: job.kind === 'rental' ? 'rental_start_failed' : 'check_failed',
        occurredAt: nowIso,
        detail: { failure: event.failure, detail: event.detail },
      });
      return true;
    }
    case 'started': {
      if (job.state !== 'starting' || job.desiredState !== 'running') refuseEvent(job, event.kind);
      // The port is the platform's: the address a customer is given never comes from here.
      if (event.sshPort !== job.sshPort) {
        throw errors.conflict('That is not the port this job was given.', {
          details: { job_id: job.id, ssh_port: job.sshPort },
        });
      }
      await tx.query(
        `UPDATE host_jobs SET state = 'running', started_at = $2, container_id = $3, updated_at = now() WHERE id = $1`,
        [job.id, nowIso, event.containerId],
      );
      if (job.kind === 'rental') {
        await recordEvent(tx, {
          hostId: machine.hostId,
          machineId: machine.id,
          gpuId: job.gpuId,
          jobId: job.id,
          kind: 'rental_started',
          occurredAt: nowIso,
        });
      }
      return false;
    }
    case 'exited': {
      if (job.state === 'stopping' || job.state === 'failed' || job.state === 'lost') return false;
      if (job.state !== 'running') refuseEvent(job, event.kind);
      const ended = await endJob(tx, job, { reason: 'container_exited', atIso: nowIso });
      if (ended && job.kind === 'rental') {
        const own = event.oomKilled || (event.exitCode !== null && event.exitCode >= 0 && event.exitCode < 128);
        await recordEvent(tx, {
          hostId: machine.hostId,
          machineId: machine.id,
          jobId: job.id,
          kind: own ? 'rental_completed' : 'rental_dropped',
          occurredAt: nowIso,
          detail: { end_reason: 'container_exited', exit_code: event.exitCode, oom_killed: event.oomKilled },
        });
      }
      return ended;
    }
    case 'removed': {
      if (job.desiredState === 'running' && job.state === 'running') {
        // Gone without an order: the container exited, and it is already removed.
        await endJob(tx, job, { reason: 'container_exited', atIso: nowIso });
        if (job.kind === 'rental') {
          await recordEvent(tx, {
            hostId: machine.hostId,
            machineId: machine.id,
            jobId: job.id,
            kind: 'rental_dropped',
            occurredAt: nowIso,
            detail: { end_reason: 'container_exited', removed_without_order: true },
          });
        }
      } else if (job.desiredState === 'running' && job.state !== 'running') {
        refuseEvent(job, event.kind);
      }
      await tx.query(
        `UPDATE host_jobs
            SET removed_at = $2, state = CASE WHEN state IN ('failed','lost') THEN state ELSE 'removed' END,
                updated_at = now()
          WHERE id = $1 AND removed_at IS NULL`,
        [job.id, nowIso],
      );
      return true;
    }
  }
}
