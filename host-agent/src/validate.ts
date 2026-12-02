/**
 * Everything the platform sends, read field by field before anything acts on it.
 *
 * D-8 holds the agent to giving even a compromised platform no more than a customer's
 * power. No value from a reply reaches a container engine argument unless it passed a rule
 * here first, and the rules are narrow: identifiers by exact pattern, ports inside the
 * range this host declared, GPUs this machine has and the platform accepted, the image only
 * by an allowlisted digest, keys only as bare key lines of the accepted algorithms, limits
 * inside this machine's capacity. Fields this file does not read, such as `privileged`,
 * `mounts` or `command`, have no code path that reads them.
 */

import { MAX_FEED_JOBS, MAX_KEY_LINE, MAX_PUBLIC_KEYS, PIDS_LIMIT_MAX, SHM_MAX_GB } from './constants.ts';
import { allowedImage, type AllowedImage } from './image.ts';

export const JOB_ID = /^hjb_[0-9A-HJKMNP-TV-Z]{26}$/;
export const MACHINE_ID = /^hmc_[0-9A-HJKMNP-TV-Z]{26}$/;
export const GPU_UUID = /^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const NONCE = /^[0-9a-f]{32}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;
const ERROR_CODE = /^[a-z][a-z0-9_]{2,63}$/;

type Body = Record<string, unknown>;

function objectOf(value: unknown): Body | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Body) : null;
}

function safeInteger(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

function isoMs(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_TIME.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/* --------------------------------------------------------------------------- keys */

/** The algorithms the platform's `ssh_keys` accepts, and therefore the only ones accepted here. */
const KEY_TYPES = new Set(['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ssh-rsa']);

/**
 * A bare `authorized_keys` line — `<type> <base64>` and nothing else — or null.
 *
 * No options (`command="…"`, `from=`, `no-pty`: a line that does something other than let a
 * customer in), no comment (how a customer's name or email would reach a host), no second
 * line, no other algorithm. The base64 must decode to a key blob whose own type string is
 * the declared one, so a line cannot claim one algorithm and carry another.
 */
export function bareKeyLine(line: unknown): string | null {
  if (typeof line !== 'string' || line.length > MAX_KEY_LINE) return null;
  const match = /^([a-z0-9-]{7,32}) ([A-Za-z0-9+/]{16,}={0,2})$/.exec(line);
  if (match === null) return null;
  const type = match[1] ?? '';
  const blob = match[2] ?? '';
  if (!KEY_TYPES.has(type) || blob.length % 4 !== 0) return null;
  const bytes = Buffer.from(blob, 'base64');
  if (bytes.length < 4) return null;
  const length = bytes.readUInt32BE(0);
  if (length !== type.length || bytes.length < 4 + length) return null;
  if (bytes.subarray(4, 4 + length).toString('latin1') !== type) return null;
  return `${type} ${blob}`;
}

/* --------------------------------------------------------------------- errors */

export type ApiErrorBody = {
  readonly code: string;
  readonly message: string;
  readonly details: Body | null;
  readonly retryAfterSeconds: number | null;
};

/** The platform's error envelope (`spec/errors.md` §1), or null when the body is not one. */
export function errorOf(body: unknown): ApiErrorBody | null {
  const error = objectOf(objectOf(body)?.['error']);
  if (error === null) return null;
  const code = error['code'];
  if (typeof code !== 'string' || !ERROR_CODE.test(code)) return null;
  const message = error['message'];
  return {
    code,
    message: typeof message === 'string' ? message.slice(0, 240) : '',
    details: objectOf(error['details']),
    retryAfterSeconds: safeInteger(error['retry_after_seconds'], 0, 3_600),
  };
}

/* ------------------------------------------------------------- registration */

export type Registered = {
  readonly machineId: string;
  readonly state: string;
  readonly accepted: readonly { readonly gpuUuid: string; readonly machineClass: string }[];
  readonly refused: readonly { readonly gpuUuid: string; readonly reason: string }[];
  readonly heartbeatSeconds: number | null;
  readonly jobsWaitSeconds: number | null;
  readonly imageRef: string | null;
  readonly minAgentVersion: string | null;
};

const MACHINE_STATES = new Set(['verifying', 'online', 'offline', 'suspended', 'retired']);

/**
 * `POST /v1/host/agent/register`'s reply. An accepted GPU must be one this agent reported:
 * the platform cannot add a card to this machine by naming it.
 */
export function registeredOf(body: unknown, reported: ReadonlySet<string>): Registered | null {
  const reply = objectOf(body);
  if (reply === null) return null;
  const machineId = reply['machine_id'];
  const state = reply['state'];
  if (typeof machineId !== 'string' || !MACHINE_ID.test(machineId)) return null;
  if (typeof state !== 'string' || !MACHINE_STATES.has(state)) return null;
  const accepted: { gpuUuid: string; machineClass: string }[] = [];
  for (const entry of Array.isArray(reply['accepted_gpus']) ? reply['accepted_gpus'] : []) {
    const gpu = objectOf(entry);
    const uuid = gpu?.['gpu_uuid'];
    const machineClass = gpu?.['machine_class'];
    if (typeof uuid === 'string' && reported.has(uuid) && !accepted.some((seen) => seen.gpuUuid === uuid)) {
      accepted.push({ gpuUuid: uuid, machineClass: typeof machineClass === 'string' ? machineClass.slice(0, 64) : '' });
    }
  }
  const refused: { gpuUuid: string; reason: string }[] = [];
  for (const entry of Array.isArray(reply['refused_gpus']) ? reply['refused_gpus'] : []) {
    const gpu = objectOf(entry);
    const uuid = gpu?.['gpu_uuid'];
    const reason = gpu?.['reason'];
    if (typeof uuid === 'string' && typeof reason === 'string') refused.push({ gpuUuid: uuid.slice(0, 64), reason: reason.slice(0, 64) });
  }
  return {
    machineId,
    state,
    accepted,
    refused,
    heartbeatSeconds: safeInteger(reply['heartbeat_seconds'], 1, 3_600),
    jobsWaitSeconds: safeInteger(reply['jobs_wait_seconds'], 0, 3_600),
    imageRef: imageRefOf(reply['image']),
    minAgentVersion: typeof reply['min_agent_version'] === 'string' ? reply['min_agent_version'].slice(0, 32) : null,
  };
}

function imageRefOf(value: unknown): string | null {
  const ref = objectOf(value)?.['ref'];
  return typeof ref === 'string' && ref.length <= 256 ? ref : null;
}

/* ---------------------------------------------------------------- heartbeat */

export type HeartbeatReply = {
  readonly machineState: string;
  readonly heartbeatSeconds: number | null;
  readonly jobsVersion: number;
  readonly imageRef: string | null;
  readonly minAgentVersion: string | null;
};

export function heartbeatReplyOf(body: unknown): HeartbeatReply | null {
  const reply = objectOf(body);
  if (reply === null) return null;
  const machineState = reply['machine_state'];
  const jobsVersion = safeInteger(reply['jobs_version'], 0, Number.MAX_SAFE_INTEGER);
  if (typeof machineState !== 'string' || !MACHINE_STATES.has(machineState) || jobsVersion === null) return null;
  return {
    machineState,
    heartbeatSeconds: safeInteger(reply['heartbeat_seconds'], 1, 3_600),
    jobsVersion,
    imageRef: imageRefOf(reply['image']),
    minAgentVersion: typeof reply['min_agent_version'] === 'string' ? reply['min_agent_version'].slice(0, 32) : null,
  };
}

/* ---------------------------------------------------------------------- jobs */

export type Limits = {
  readonly vcpus: number;
  readonly ramGb: number;
  readonly diskGb: number;
  readonly shmGb: number;
  readonly pidsCount: number;
};

/** A job the platform wants running, every field of it checked. */
export type RunSpec = {
  readonly jobId: string;
  readonly kind: 'rental' | 'verification';
  readonly desired: 'running';
  readonly gpuUuid: string;
  readonly sshPort: number;
  readonly image: AllowedImage;
  readonly publicKeys: readonly string[];
  readonly limits: Limits;
  readonly checkNonce: string;
  /** The platform's own instants, compared only with the platform's own `server_time`. */
  readonly acceptByMs: number;
  readonly runningByMs: number;
};

export type RemoveSpec = { readonly jobId: string; readonly kind: 'rental' | 'verification'; readonly desired: 'removed' };

/** A job whose id is readable but whose order is not one this agent carries out. */
export type RefusedSpec = {
  readonly jobId: string;
  readonly desired: 'refused';
  /** The `failure` code reported to the platform. */
  readonly failure: 'image_missing' | 'gpu_unavailable' | 'port_in_use' | 'start_error';
  /** Why, in this agent's words. Never text from the reply. */
  readonly reason: string;
};

export type JobSpec = RunSpec | RemoveSpec | RefusedSpec;

export type Feed = {
  readonly serverTimeMs: number;
  readonly jobsVersion: number;
  readonly jobs: readonly JobSpec[];
  /** Entries dropped because not even their id could be read. */
  readonly unreadable: number;
};

/** What this machine is, for judging an order against it. */
export type MachineFacts = {
  /** The GPUs the platform accepted at registration and this machine has. */
  readonly gpus: ReadonlySet<string>;
  readonly sshPortFirst: number;
  readonly sshPortLast: number;
  /** Capacity left for containers: the machine less the host's reserve. */
  readonly vcpus: number;
  readonly ramGb: number;
  readonly diskGb: number;
  readonly images: readonly AllowedImage[];
};

function refuse(jobId: string, failure: RefusedSpec['failure'], reason: string): RefusedSpec {
  return { jobId, desired: 'refused', failure, reason };
}

/** One entry of the feed, judged against this machine. */
export function jobSpecOf(raw: unknown, machine: MachineFacts): JobSpec | null {
  const job = objectOf(raw);
  if (job === null) return null;
  const jobId = job['job_id'];
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) return null;
  const kind = job['kind'];
  if (kind !== 'rental' && kind !== 'verification') return refuse(jobId, 'start_error', 'unknown job kind');
  const desired = job['desired_state'];
  if (desired === 'removed') return { jobId, kind, desired: 'removed' };
  if (desired !== 'running') return refuse(jobId, 'start_error', 'unknown desired state');

  const gpuUuid = job['gpu_uuid'];
  if (typeof gpuUuid !== 'string' || !GPU_UUID.test(gpuUuid) || !machine.gpus.has(gpuUuid)) {
    return refuse(jobId, 'gpu_unavailable', 'not a GPU this machine lists');
  }
  const sshPort = safeInteger(job['ssh_port'], machine.sshPortFirst, machine.sshPortLast);
  if (sshPort === null) return refuse(jobId, 'port_in_use', 'not a port in this machine’s declared range');
  const image = allowedImage(objectOf(job['image'])?.['ref'], machine.images);
  if (image === null) return refuse(jobId, 'image_missing', 'not an image this agent release may run');

  const rawKeys = job['public_keys'];
  if (!Array.isArray(rawKeys) || rawKeys.length === 0 || rawKeys.length > MAX_PUBLIC_KEYS) {
    return refuse(jobId, 'start_error', 'the job carries no usable keys');
  }
  const publicKeys: string[] = [];
  for (const line of rawKeys) {
    const key = bareKeyLine(line);
    if (key === null) return refuse(jobId, 'start_error', 'a key is not a bare key line of an accepted algorithm');
    if (!publicKeys.includes(key)) publicKeys.push(key);
  }

  const limits = objectOf(job['limits']);
  const vcpus = safeInteger(limits?.['vcpus'], 1, machine.vcpus);
  const ramGb = safeInteger(limits?.['ram_gb'], 1, machine.ramGb);
  const diskGb = safeInteger(limits?.['disk_gb'], 1, Math.max(1, machine.diskGb));
  const shmGb = ramGb === null ? null : safeInteger(limits?.['shm_gb'], 0, Math.min(SHM_MAX_GB, ramGb));
  const pidsCount = safeInteger(limits?.['pids_count'], 1, PIDS_LIMIT_MAX);
  if (vcpus === null || ramGb === null || diskGb === null || shmGb === null || pidsCount === null) {
    return refuse(jobId, 'start_error', 'the limits are outside what this machine offers');
  }
  const checkNonce = job['check_nonce'];
  if (typeof checkNonce !== 'string' || !NONCE.test(checkNonce)) return refuse(jobId, 'start_error', 'malformed check nonce');
  const acceptByMs = isoMs(job['accept_by']);
  const runningByMs = isoMs(job['running_by']);
  if (acceptByMs === null || runningByMs === null) return refuse(jobId, 'start_error', 'malformed deadlines');

  return {
    jobId,
    kind,
    desired: 'running',
    gpuUuid,
    sshPort,
    image,
    publicKeys,
    limits: { vcpus, ramGb, diskGb, shmGb, pidsCount },
    checkNonce,
    acceptByMs,
    runningByMs,
  };
}

/**
 * `GET /v1/host/agent/jobs`'s reply. Two running orders for one GPU or one port are not
 * both carried out: the first in the feed is, the second is refused, whatever the platform
 * believes.
 */
export function feedOf(body: unknown, machine: MachineFacts): Feed | null {
  const reply = objectOf(body);
  if (reply === null) return null;
  const serverTimeMs = isoMs(reply['server_time']);
  const jobsVersion = safeInteger(reply['jobs_version'], 0, Number.MAX_SAFE_INTEGER);
  const rawJobs = reply['jobs'];
  if (serverTimeMs === null || jobsVersion === null || !Array.isArray(rawJobs) || rawJobs.length > MAX_FEED_JOBS) return null;
  const jobs: JobSpec[] = [];
  const seen = new Set<string>();
  const gpus = new Set<string>();
  const ports = new Set<number>();
  let unreadable = 0;
  for (const raw of rawJobs) {
    const spec = jobSpecOf(raw, machine);
    if (spec === null || seen.has(spec.jobId)) {
      unreadable += 1;
      continue;
    }
    seen.add(spec.jobId);
    if (spec.desired === 'running') {
      if (gpus.has(spec.gpuUuid)) {
        jobs.push(refuse(spec.jobId, 'gpu_unavailable', 'another job in the feed holds that GPU'));
        continue;
      }
      if (ports.has(spec.sshPort)) {
        jobs.push(refuse(spec.jobId, 'port_in_use', 'another job in the feed holds that port'));
        continue;
      }
      gpus.add(spec.gpuUuid);
      ports.add(spec.sshPort);
    }
    jobs.push(spec);
  }
  return { serverTimeMs, jobsVersion, jobs, unreadable };
}

/* -------------------------------------------------------------------- events */

const JOB_STATES = new Set(['assigned', 'accepted', 'starting', 'running', 'stopping', 'removed', 'failed', 'lost']);

/** The job's state as an event reply or an event's `409 conflict` states it. */
export function jobStateOf(body: unknown): string | null {
  const reply = objectOf(body);
  const direct = reply?.['state'];
  if (typeof direct === 'string' && JOB_STATES.has(direct)) return direct;
  const details = errorOf(body)?.details;
  const state = details?.['state'];
  return typeof state === 'string' && JOB_STATES.has(state) ? state : null;
}
