/**
 * The `host_*` tables: their rows, and the reads and writes every part of this module
 * shares.
 *
 * ## One lock order (`docs/marketplace.md` §10.5)
 *
 *     balances → hosts → instances → host_machines → host_gpus → host_jobs
 *
 * Every function here that locks takes exactly one level, so a caller composes them in
 * that order and the order is visible at the call site. A path may skip a level, never go
 * back up one: the meter's tick locks the balance, the instance and then the job; a
 * heartbeat the machine, its GPUs, then its jobs. Neither waits on the other's earlier
 * level, so there is no cycle for two of them to close.
 */

import type { Queryable, Row } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { bool, int, json, str, strOrNull, timestamp, timestampOrNull, uc } from '../ledger/rows.ts';

/* ------------------------------------------------------------------------ hosts */

export type HostState = 'active' | 'suspended' | 'closed';

export type HostRow = {
  readonly id: string;
  readonly walletId: string;
  readonly payeeProviderId: string;
  readonly state: HostState;
  readonly termsVersion: string;
  readonly termsAcceptedAt: string;
  readonly suspendedReason: string | null;
  readonly createdAt: string;
};

const HOST_COLUMNS = `id, wallet_id, payee_provider_id, state, terms_version, terms_accepted_at,
  suspended_reason, created_at`;

function hostRow(row: Row): HostRow {
  return {
    id: str(row, 'id'),
    walletId: str(row, 'wallet_id'),
    payeeProviderId: str(row, 'payee_provider_id'),
    state: str(row, 'state') as HostState,
    termsVersion: str(row, 'terms_version'),
    termsAcceptedAt: timestamp(row, 'terms_accepted_at'),
    suspendedReason: strOrNull(row, 'suspended_reason'),
    createdAt: timestamp(row, 'created_at'),
  };
}

export async function hostOfWallet(db: Queryable, walletId: string): Promise<HostRow | null> {
  const row = await db.one(`SELECT ${HOST_COLUMNS} FROM hosts WHERE wallet_id = $1`, [walletId]);
  return row === null ? null : hostRow(row);
}

export async function hostById(db: Queryable, hostId: string): Promise<HostRow | null> {
  const row = await db.one(`SELECT ${HOST_COLUMNS} FROM hosts WHERE id = $1`, [hostId]);
  return row === null ? null : hostRow(row);
}

/* --------------------------------------------------------------------- machines */

export type MachineState = 'verifying' | 'online' | 'offline' | 'suspended' | 'retired';

export type MachineRow = {
  readonly id: string;
  readonly hostId: string;
  readonly label: string;
  readonly state: MachineState;
  readonly publicIpv4: string;
  readonly sshPortFirst: number;
  readonly sshPortLast: number;
  readonly agentVersion: string;
  readonly bootId: string;
  readonly priorBootId: string | null;
  readonly kernelVersion: string;
  readonly driverVersion: string;
  readonly cudaVersion: string;
  readonly engineVersion: string;
  readonly gpuToolkitVersion: string;
  readonly storageQuota: boolean;
  readonly liveRestore: boolean;
  readonly usernsRemap: boolean;
  readonly vcpus: number;
  readonly ramGb: number;
  readonly diskFreeGb: number;
  readonly reserveVcpus: number;
  readonly reserveRamGb: number;
  readonly imagesPresent: readonly string[];
  readonly lastSeq: number;
  readonly jobsVersion: number;
  readonly lastHeartbeatAt: string | null;
  readonly onlineAt: string | null;
  readonly verifiedAt: string | null;
  readonly drainingAt: string | null;
  readonly offlineAt: string | null;
  readonly suspendedReason: string | null;
  readonly registeredAt: string;
  readonly retiredAt: string | null;
};

export const MACHINE_COLUMNS = `id, host_id, label, state, host(public_ipv4) AS public_ipv4,
  ssh_port_first, ssh_port_last, agent_version, boot_id, prior_boot_id, kernel_version,
  driver_version, cuda_version, engine_version, gpu_toolkit_version, storage_quota,
  live_restore, userns_remap, vcpus, ram_gb, disk_free_gb, reserve_vcpus, reserve_ram_gb,
  images_present, last_seq, jobs_version, last_heartbeat_at, online_at, verified_at,
  draining_at, offline_at, suspended_reason, registered_at, retired_at`;

export function machineRow(row: Row): MachineRow {
  const images = row['images_present'];
  return {
    id: str(row, 'id'),
    hostId: str(row, 'host_id'),
    label: str(row, 'label'),
    state: str(row, 'state') as MachineState,
    publicIpv4: str(row, 'public_ipv4'),
    sshPortFirst: int(row, 'ssh_port_first'),
    sshPortLast: int(row, 'ssh_port_last'),
    agentVersion: str(row, 'agent_version'),
    bootId: str(row, 'boot_id'),
    priorBootId: strOrNull(row, 'prior_boot_id'),
    kernelVersion: str(row, 'kernel_version'),
    driverVersion: str(row, 'driver_version'),
    cudaVersion: str(row, 'cuda_version'),
    engineVersion: str(row, 'engine_version'),
    gpuToolkitVersion: str(row, 'gpu_toolkit_version'),
    storageQuota: bool(row, 'storage_quota'),
    liveRestore: bool(row, 'live_restore'),
    usernsRemap: bool(row, 'userns_remap'),
    vcpus: int(row, 'vcpus'),
    ramGb: int(row, 'ram_gb'),
    diskFreeGb: int(row, 'disk_free_gb'),
    reserveVcpus: int(row, 'reserve_vcpus'),
    reserveRamGb: int(row, 'reserve_ram_gb'),
    imagesPresent: Array.isArray(images) ? images.filter((value): value is string => typeof value === 'string') : [],
    lastSeq: int(row, 'last_seq'),
    jobsVersion: int(row, 'jobs_version'),
    lastHeartbeatAt: timestampOrNull(row, 'last_heartbeat_at'),
    onlineAt: timestampOrNull(row, 'online_at'),
    verifiedAt: timestampOrNull(row, 'verified_at'),
    drainingAt: timestampOrNull(row, 'draining_at'),
    offlineAt: timestampOrNull(row, 'offline_at'),
    suspendedReason: strOrNull(row, 'suspended_reason'),
    registeredAt: timestamp(row, 'registered_at'),
    retiredAt: timestampOrNull(row, 'retired_at'),
  };
}

/** The machine, locked. First of the three `host_*` levels. */
export async function lockMachine(tx: Queryable, machineId: string): Promise<MachineRow | null> {
  const row = await tx.one(`SELECT ${MACHINE_COLUMNS} FROM host_machines WHERE id = $1 FOR UPDATE`, [machineId]);
  return row === null ? null : machineRow(row);
}

export async function machineById(db: Queryable, machineId: string): Promise<MachineRow | null> {
  const row = await db.one(`SELECT ${MACHINE_COLUMNS} FROM host_machines WHERE id = $1`, [machineId]);
  return row === null ? null : machineRow(row);
}

/**
 * Tells the machine's agent its desired state changed: the long-poll answers as soon as
 * `jobs_version` passes what the agent last fetched. The caller holds the machine's row.
 */
export async function bumpJobsVersion(tx: Queryable, machineId: string): Promise<number> {
  const row = await tx.one(
    `UPDATE host_machines SET jobs_version = jobs_version + 1, updated_at = now()
      WHERE id = $1 RETURNING jobs_version`,
    [machineId],
  );
  if (row === null) throw new Error(`no host machine ${machineId}`);
  return int(row, 'jobs_version');
}

/* ------------------------------------------------------------------------- GPUs */

export type GpuState = 'unverified' | 'ready' | 'unhealthy' | 'retired';

export type GpuRow = {
  readonly id: string;
  readonly machineId: string;
  readonly gpuIndex: number;
  readonly gpuUuid: string;
  readonly modelId: string;
  readonly machineClassId: string;
  readonly memoryBytes: number;
  readonly pciBusId: string;
  readonly state: GpuState;
  readonly verifiedAt: string | null;
  readonly unhealthyReason: string | null;
  readonly hardwareFaultsCount: number;
};

const GPU_COLUMNS = `id, machine_id, gpu_index, gpu_uuid, model_id, machine_class_id, memory_bytes,
  pci_bus_id, state, verified_at, unhealthy_reason, hardware_faults_count`;

function gpuRow(row: Row): GpuRow {
  return {
    id: str(row, 'id'),
    machineId: str(row, 'machine_id'),
    gpuIndex: int(row, 'gpu_index'),
    gpuUuid: str(row, 'gpu_uuid'),
    modelId: str(row, 'model_id'),
    machineClassId: str(row, 'machine_class_id'),
    memoryBytes: int(row, 'memory_bytes'),
    pciBusId: str(row, 'pci_bus_id'),
    state: str(row, 'state') as GpuState,
    verifiedAt: timestampOrNull(row, 'verified_at'),
    unhealthyReason: strOrNull(row, 'unhealthy_reason'),
    hardwareFaultsCount: int(row, 'hardware_faults_count'),
  };
}

/** The machine's GPUs that are not retired, locked, by index. Second level. */
export async function lockGpus(tx: Queryable, machineId: string): Promise<GpuRow[]> {
  const result = await tx.query(
    `SELECT ${GPU_COLUMNS} FROM host_gpus
      WHERE machine_id = $1 AND state <> 'retired'
      ORDER BY gpu_index, id
      FOR UPDATE`,
    [machineId],
  );
  return result.rows.map(gpuRow);
}

export async function gpusOf(db: Queryable, machineId: string): Promise<GpuRow[]> {
  const result = await db.query(
    `SELECT ${GPU_COLUMNS} FROM host_gpus WHERE machine_id = $1 AND state <> 'retired' ORDER BY gpu_index, id`,
    [machineId],
  );
  return result.rows.map(gpuRow);
}

/* ------------------------------------------------------------------------- jobs */

export type JobKind = 'rental' | 'verification';
export type JobState =
  | 'assigned'
  | 'accepted'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'removed'
  | 'failed'
  | 'lost';

/** `hj_end_reason_vals`. */
export type JobEndReason =
  | 'instance_stopped'
  | 'host_lost'
  | 'probe_failed'
  | 'container_exited'
  | 'accept_timeout'
  | 'start_timeout'
  | 'check_failed'
  | 'start_failed'
  | 'verification_done'
  | 'unconfirmed'
  | 'gpu_fault';

export type JobRow = {
  readonly id: string;
  readonly kind: JobKind;
  readonly instanceId: string | null;
  readonly hostId: string;
  readonly machineId: string;
  readonly gpuId: string;
  readonly state: JobState;
  readonly desiredState: 'running' | 'removed';
  readonly shareBps: number | null;
  readonly sshPort: number;
  readonly imageRef: string;
  readonly publicKeys: string;
  readonly vcpus: number;
  readonly ramGb: number;
  readonly diskGb: number;
  readonly checkNonce: string;
  readonly containerId: string | null;
  readonly earningBaseUc: number;
  readonly probeFailuresCount: number;
  readonly unconfirmedMs: number;
  readonly assignedAt: string;
  readonly acceptBy: string;
  readonly runningBy: string;
  readonly acceptedAt: string | null;
  readonly startedAt: string | null;
  readonly probeOkAt: string | null;
  readonly lastProbeAt: string | null;
  readonly lastBadAt: string | null;
  readonly lastGoodAt: string | null;
  readonly stopOrderedAt: string | null;
  readonly endedAt: string | null;
  readonly endReason: JobEndReason | null;
  readonly removedAt: string | null;
};

export const JOB_COLUMNS = `id, kind, instance_id, host_id, machine_id, gpu_id, state, desired_state,
  share_bps, ssh_port, image_ref, public_keys, vcpus, ram_gb, disk_gb, check_nonce, container_id,
  earning_base_uc, probe_failures_count, unconfirmed_ms, assigned_at, accept_by, running_by,
  accepted_at, started_at, probe_ok_at, last_probe_at, last_bad_at, last_good_at,
  stop_ordered_at, ended_at, end_reason, removed_at`;

export function jobRow(row: Row): JobRow {
  const share = row['share_bps'];
  return {
    id: str(row, 'id'),
    kind: str(row, 'kind') as JobKind,
    instanceId: strOrNull(row, 'instance_id'),
    hostId: str(row, 'host_id'),
    machineId: str(row, 'machine_id'),
    gpuId: str(row, 'gpu_id'),
    state: str(row, 'state') as JobState,
    desiredState: str(row, 'desired_state') as 'running' | 'removed',
    shareBps: share === null || share === undefined ? null : int(row, 'share_bps'),
    sshPort: int(row, 'ssh_port'),
    imageRef: str(row, 'image_ref'),
    publicKeys: str(row, 'public_keys'),
    vcpus: int(row, 'vcpus'),
    ramGb: int(row, 'ram_gb'),
    diskGb: int(row, 'disk_gb'),
    checkNonce: str(row, 'check_nonce'),
    containerId: strOrNull(row, 'container_id'),
    earningBaseUc: uc(row, 'earning_base_uc'),
    probeFailuresCount: int(row, 'probe_failures_count'),
    unconfirmedMs: int(row, 'unconfirmed_ms'),
    assignedAt: timestamp(row, 'assigned_at'),
    acceptBy: timestamp(row, 'accept_by'),
    runningBy: timestamp(row, 'running_by'),
    acceptedAt: timestampOrNull(row, 'accepted_at'),
    startedAt: timestampOrNull(row, 'started_at'),
    probeOkAt: timestampOrNull(row, 'probe_ok_at'),
    lastProbeAt: timestampOrNull(row, 'last_probe_at'),
    lastBadAt: timestampOrNull(row, 'last_bad_at'),
    lastGoodAt: timestampOrNull(row, 'last_good_at'),
    stopOrderedAt: timestampOrNull(row, 'stop_ordered_at'),
    endedAt: timestampOrNull(row, 'ended_at'),
    endReason: strOrNull(row, 'end_reason') as JobEndReason | null,
    removedAt: timestampOrNull(row, 'removed_at'),
  };
}

/** The machine's jobs that may still have a container, locked. Third level. */
export async function lockOpenJobs(tx: Queryable, machineId: string): Promise<JobRow[]> {
  const result = await tx.query(
    `SELECT ${JOB_COLUMNS} FROM host_jobs WHERE machine_id = $1 AND removed_at IS NULL
      ORDER BY assigned_at, id FOR UPDATE`,
    [machineId],
  );
  return result.rows.map(jobRow);
}

export async function lockJob(tx: Queryable, jobId: string): Promise<JobRow | null> {
  const row = await tx.one(`SELECT ${JOB_COLUMNS} FROM host_jobs WHERE id = $1 FOR UPDATE`, [jobId]);
  return row === null ? null : jobRow(row);
}

export async function jobById(db: Queryable, jobId: string): Promise<JobRow | null> {
  const row = await db.one(`SELECT ${JOB_COLUMNS} FROM host_jobs WHERE id = $1`, [jobId]);
  return row === null ? null : jobRow(row);
}

/**
 * Marks a job ended, once: the first ending wins and later ones change nothing, so a
 * heartbeat and the lost detector racing over one job cannot write two reasons. It only
 * records. Whatever instance the job serves is stopped after the caller commits (§10.5).
 */
export async function endJob(
  tx: Queryable,
  job: JobRow,
  args: { readonly reason: JobEndReason; readonly atIso: string; readonly state?: JobState },
): Promise<boolean> {
  if (job.endedAt !== null) return false;
  const state = args.state ?? nextStateOnEnd(job.state);
  const updated = await tx.one(
    `UPDATE host_jobs
        SET ended_at = $2, end_reason = $3, desired_state = 'removed',
            stop_ordered_at = COALESCE(stop_ordered_at, $2), state = $4, updated_at = now()
      WHERE id = $1 AND ended_at IS NULL
      RETURNING id`,
    [job.id, args.atIso, args.reason, state],
  );
  return updated !== null;
}

/**
 * What an ended job's state becomes: a job that never ran has no container to speak of
 * and is `failed`; one that ran is `stopping` until the agent confirms the container is
 * gone. Either keeps its GPU and port until then (`hj_removed_is_terminal`).
 */
function nextStateOnEnd(state: JobState): JobState {
  switch (state) {
    case 'running':
      return 'stopping';
    case 'stopping':
    case 'removed':
    case 'failed':
    case 'lost':
      return state;
    case 'assigned':
    case 'accepted':
    case 'starting':
      return 'failed';
  }
}

/* ----------------------------------------------------------------------- events */

export type HostEventKind =
  | 'machine_registered'
  | 'machine_online'
  | 'machine_offline'
  | 'machine_drained'
  | 'machine_retired'
  | 'check_passed'
  | 'check_failed'
  | 'rental_started'
  | 'rental_completed'
  | 'rental_dropped'
  | 'rental_start_failed'
  | 'removal_unconfirmed'
  | 'probe_failed'
  | 'token_conflict'
  | 'token_revoked'
  | 'gpu_unhealthy'
  | 'host_suspended'
  | 'host_reinstated'
  | 'dispute_opened'
  | 'dispute_upheld'
  | 'dispute_rejected'
  | 'payout_requested'
  | 'payout_approved'
  | 'payout_paid'
  | 'payout_withdrawn'
  | 'payout_rejected';

/** One row of the reliability record and the audit trail. Append-only, by trigger. */
export async function recordEvent(
  tx: Queryable,
  event: {
    readonly hostId: string;
    readonly kind: HostEventKind;
    readonly occurredAt: string;
    readonly machineId?: string | null;
    readonly gpuId?: string | null;
    readonly jobId?: string | null;
    readonly detail?: Record<string, unknown>;
  },
): Promise<void> {
  await tx.query(
    `INSERT INTO host_events (id, host_id, machine_id, gpu_id, job_id, kind, detail, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      newId('hostEvent'),
      event.hostId,
      event.machineId ?? null,
      event.gpuId ?? null,
      event.jobId ?? null,
      event.kind,
      JSON.stringify(event.detail ?? {}),
      event.occurredAt,
    ],
  );
}

/** `detail` of an event, for the views. */
export function eventDetail(row: Row): Record<string, unknown> {
  return json(row, 'detail');
}

/* ------------------------------------------------------------------------- time */

export function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

export function msOf(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`not an instant: ${iso}`);
  return ms;
}
