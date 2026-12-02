/**
 * Jobs: the containers the platform tells an agent to run (`docs/marketplace.md` §7.5).
 *
 * A job is a customer's rental or a verification of a GPU. It occupies its GPU and its
 * port from the moment it is written until the agent confirms no container exists
 * (`removed_at`), which two unique indexes make a constraint rather than a check. The port
 * is chosen here, from the machine's declared range, never by the agent: no part of the
 * address a customer is given comes from the agent at rental time.
 */

import { generateKeyPairSync, randomBytes } from 'node:crypto';

import type { Queryable } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import {
  CHECK_DEADLINE_MS,
  JOB_ACCEPT_WITHIN_MS,
  JOB_RUNNING_WITHIN_MS,
  PIDS_LIMIT,
  SHM_MAX_GB,
} from './constants.ts';
import { jobRow, JOB_COLUMNS, isoOf, msOf, type GpuRow, type JobRow, type MachineRow } from './store.ts';

/** The algorithms `ssh_keys` accepts, and therefore the only ones a container is given. */
const KEY_TYPES = new Set(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ssh-rsa']);

/**
 * The customer's keys as bare `authorized_keys` lines: type and key, no comment, no
 * options. A comment is how a customer's name or email reaches a host, and an option
 * (`command=`, `from=`) is a line that does something other than let them in; the agent
 * refuses both, so the platform never sends either.
 *
 * @throws when a line is not a key of an accepted type, which `ssh_keys` should already
 *   have made impossible: refused rather than repaired.
 */
export function bareKeyLines(lines: readonly string[]): string[] {
  return lines.map((line) => {
    const parts = line.trim().split(/\s+/);
    const [type, key] = parts;
    if (type === undefined || key === undefined || !KEY_TYPES.has(type) || !/^[A-Za-z0-9+/]+={0,3}$/.test(key)) {
      throw new Error('a customer key is not a bare key of an accepted type; refusing to send it to a host');
    }
    return `${type} ${key}`;
  });
}

/** An ephemeral ed25519 key for a verification container, as an `authorized_keys` line. */
export function ephemeralKeyLine(): string {
  const { publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const raw = Buffer.from(String(jwk.x), 'base64url');
  const type = Buffer.from('ssh-ed25519');
  const frame = (bytes: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  return `ssh-ed25519 ${Buffer.concat([frame(type), frame(raw)]).toString('base64')}`;
}

export function newNonce(): string {
  return randomBytes(16).toString('hex');
}

/**
 * The lowest port in the machine's range that no open job holds, or null when the range
 * is full. The unique index `host_jobs_port_occupied` is what makes it true under a race;
 * this is what makes the common case not a race at all.
 */
export async function freePort(tx: Queryable, machine: MachineRow): Promise<number | null> {
  const taken = await tx.query(
    'SELECT ssh_port FROM host_jobs WHERE machine_id = $1 AND removed_at IS NULL',
    [machine.id],
  );
  const used = new Set(taken.rows.map((row) => Number(row['ssh_port'])));
  for (let port = machine.sshPortFirst; port <= machine.sshPortLast; port += 1) {
    if (!used.has(port)) return port;
  }
  return null;
}

export type NewJob = {
  readonly kind: 'rental' | 'verification';
  readonly instanceId: string | null;
  readonly machine: MachineRow;
  readonly gpu: GpuRow;
  readonly sshPort: number;
  readonly shareBps: number | null;
  readonly imageRef: string;
  readonly publicKeys: readonly string[];
  readonly vcpus: number;
  readonly ramGb: number;
  readonly diskGb: number;
  readonly nowIso: string;
};

/** Writes a job. The caller holds the machine and the GPU, and bumps `jobs_version`. */
export async function insertJob(tx: Queryable, job: NewJob): Promise<JobRow> {
  const nowMs = msOf(job.nowIso);
  const row = await tx.one(
    `INSERT INTO host_jobs
       (id, kind, instance_id, host_id, machine_id, gpu_id, share_bps, ssh_port, image_ref,
        public_keys, vcpus, ram_gb, disk_gb, check_nonce, assigned_at, accept_by, running_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     RETURNING ${JOB_COLUMNS}`,
    [
      newId('hostJob'),
      job.kind,
      job.instanceId,
      job.machine.hostId,
      job.machine.id,
      job.gpu.id,
      job.shareBps,
      job.sshPort,
      job.imageRef,
      job.publicKeys.join('\n'),
      job.vcpus,
      job.ramGb,
      job.diskGb,
      newNonce(),
      job.nowIso,
      isoOf(nowMs + JOB_ACCEPT_WITHIN_MS),
      isoOf(nowMs + (job.kind === 'verification' ? CHECK_DEADLINE_MS : JOB_RUNNING_WITHIN_MS)),
    ],
  );
  if (row === null) throw new Error('a host job vanished after its insert');
  return jobRow(row);
}

/**
 * A verification job on a GPU, with its pending check (§9.2). The caller holds the machine
 * and the GPU. Null when the range has no free port, which the deadlines loop retries.
 */
export async function insertVerificationJob(
  tx: Queryable,
  args: {
    readonly machine: MachineRow;
    readonly gpu: GpuRow;
    readonly imageRef: string;
    readonly limits: { readonly vcpus: number; readonly ramGb: number; readonly diskGb: number };
    readonly nowIso: string;
  },
): Promise<JobRow | null> {
  const port = await freePort(tx, args.machine);
  if (port === null) return null;
  const job = await insertJob(tx, {
    kind: 'verification',
    instanceId: null,
    machine: args.machine,
    gpu: args.gpu,
    sshPort: port,
    shareBps: null,
    imageRef: args.imageRef,
    publicKeys: [ephemeralKeyLine()],
    vcpus: args.limits.vcpus,
    ramGb: args.limits.ramGb,
    diskGb: args.limits.diskGb,
    nowIso: args.nowIso,
  });
  await tx.query(
    `INSERT INTO host_checks (id, machine_id, gpu_id, job_id, kind, nonce, issued_at)
     VALUES ($1, $2, $3, $4, 'full', $5, $6)`,
    [newId('hostCheck'), args.machine.id, args.gpu.id, job.id, job.checkNonce, args.nowIso],
  );
  return job;
}

/** What `GET /v1/host/agent/jobs` says about one job. */
export function jobSpec(job: JobRow, gpuUuid: string): Record<string, unknown> {
  if (job.desiredState === 'removed') {
    return { job_id: job.id, kind: job.kind, desired_state: 'removed' };
  }
  return {
    job_id: job.id,
    kind: job.kind,
    desired_state: 'running',
    gpu_uuid: gpuUuid,
    ssh_port: job.sshPort,
    image: { ref: job.imageRef },
    public_keys: job.publicKeys.split('\n').filter((line) => line !== ''),
    limits: {
      vcpus: job.vcpus,
      ram_gb: job.ramGb,
      disk_gb: job.diskGb,
      shm_gb: Math.min(SHM_MAX_GB, Math.floor(job.ramGb / 2)),
      pids_count: PIDS_LIMIT,
    },
    check_nonce: job.checkNonce,
    accept_by: job.acceptBy,
    running_by: job.runningBy,
  };
}
