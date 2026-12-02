/**
 * The container engine, through its CLI, and the container contract
 * (`docs/marketplace.md` §8).
 *
 * `runArgs` is the whole of what a rental container is. Its security flags are constants of
 * this file and not parameters: no mount, no device but the one GPU, no capability beyond
 * the nine `sshd` and a root customer need, no `--privileged`, no host network, PID, IPC or
 * user namespace, no engine socket, no restart, no logs. The platform chooses only the GPU,
 * the port, which compiled-in image digest, the keys and the limits, each checked in
 * `validate.ts` before it gets here.
 */

import { ENGINE_TIMEOUT_MS, PULL_TIMEOUT_MS, RESOLVERS, STOP_GRACE_SECONDS } from './constants.ts';
import type { ExecResult, Runner } from './exec.ts';
import { imageRef, START_SCRIPT, type AllowedImage } from './image.ts';
import type { RunSpec } from './validate.ts';

/** The user-defined bridge every WATT container is on, and its interface on the host. */
export const NETWORK = 'watt';
export const BRIDGE = 'br-watt';

/** The capabilities a container keeps: switching users for `sshd`, and root's ordinary work. */
export const CAPABILITIES = [
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'SETUID',
  'SETGID',
  'KILL',
  'NET_BIND_SERVICE',
  'SYS_CHROOT',
  'AUDIT_WRITE',
] as const;

export const LABEL_JOB = 'watt.job';
export const LABEL_MACHINE = 'watt.machine';
export const LABEL_ROLE = 'watt.role';
export const LABEL_GPU = 'watt.gpu';
export const LABEL_PORT = 'watt.port';

export function containerName(jobId: string): string {
  return `watt-${jobId}`;
}

/**
 * `docker run` for a job, as an argument array (§8.1). Everything after the image is the
 * start script, run by `bash` inside the container: a constant.
 */
export function runArgs(spec: RunSpec, machineId: string): string[] {
  const { limits } = spec;
  const args = [
    'run',
    '--detach',
    /* The image is pulled ahead of any job (§7.4): a rental never waits on a cold pull, and
     * an image that is not here is `image_missing`, not a download. */
    '--pull',
    'never',
    '--name',
    containerName(spec.jobId),
    '--label',
    `${LABEL_JOB}=${spec.jobId}`,
    '--label',
    `${LABEL_MACHINE}=${machineId}`,
    '--label',
    `${LABEL_ROLE}=${spec.kind}`,
    '--label',
    `${LABEL_GPU}=${spec.gpuUuid}`,
    '--label',
    `${LABEL_PORT}=${String(spec.sshPort)}`,
    '--gpus',
    `device=${spec.gpuUuid}`,
    '--network',
    NETWORK,
    '--publish',
    `0.0.0.0:${String(spec.sshPort)}:22/tcp`,
    '--sysctl',
    'net.ipv6.conf.all.disable_ipv6=1',
    '--hostname',
    'watt',
  ];
  for (const resolver of RESOLVERS) args.push('--dns', resolver);
  args.push(
    '--cpus',
    String(limits.vcpus),
    '--memory',
    `${String(limits.ramGb)}g`,
    '--memory-swap',
    `${String(limits.ramGb)}g`,
    '--pids-limit',
    String(limits.pidsCount),
  );
  if (limits.shmGb > 0) args.push('--shm-size', `${String(limits.shmGb)}g`);
  args.push('--storage-opt', `size=${String(limits.diskGb)}G`, '--ulimit', 'nofile=1048576:1048576', '--cap-drop', 'ALL');
  for (const capability of CAPABILITIES) args.push('--cap-add', capability);
  args.push(
    '--security-opt',
    'no-new-privileges',
    '--restart',
    'no',
    '--log-driver',
    'none',
    '--env',
    `PUBLIC_KEY=${spec.publicKeys.join('\n')}`,
    imageRef(spec.image),
    'bash',
    '-c',
    START_SCRIPT,
  );
  return args;
}

/* ------------------------------------------------------------------- containers */

export type ContainerStatus = 'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';

export type Container = {
  readonly id: string;
  readonly name: string;
  readonly jobId: string | null;
  readonly machineId: string | null;
  /** `rental` or `verification` for a job's container, `check` for a check or a scrub. */
  readonly role: string | null;
  readonly gpuUuid: string | null;
  readonly port: number | null;
  readonly status: ContainerStatus;
  readonly exitCode: number | null;
  readonly oomKilled: boolean;
  /** The host pid of the container's first process, while it runs. */
  readonly pid: number | null;
  /** Its address on the WATT bridge, while it runs. */
  readonly ip: string | null;
};

const CONTAINER_ID = /^[0-9a-f]{64}$/;
const STATUSES = new Set<ContainerStatus>(['created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead']);

function labelOf(labels: Record<string, unknown>, key: string, pattern: RegExp): string | null {
  const value = labels[key];
  return typeof value === 'string' && pattern.test(value) ? value : null;
}

/** One entry of `docker inspect`'s output, or null when it is not a container we can read. */
export function containerOf(raw: unknown): Container | null {
  if (raw === null || typeof raw !== 'object') return null;
  const body = raw as Record<string, unknown>;
  const id = body['Id'];
  if (typeof id !== 'string' || !CONTAINER_ID.test(id)) return null;
  const config = (body['Config'] ?? {}) as Record<string, unknown>;
  const labels = (config['Labels'] ?? {}) as Record<string, unknown>;
  const state = (body['State'] ?? {}) as Record<string, unknown>;
  const status = state['Status'];
  if (typeof status !== 'string' || !STATUSES.has(status as ContainerStatus)) return null;
  const networks = ((body['NetworkSettings'] ?? {}) as Record<string, unknown>)['Networks'] as Record<string, unknown> | undefined;
  const ip = ((networks?.[NETWORK] ?? {}) as Record<string, unknown>)['IPAddress'];
  const exitCode = state['ExitCode'];
  const pid = state['Pid'];
  const port = labelOf(labels, LABEL_PORT, /^\d{4,5}$/);
  const name = body['Name'];
  return {
    id,
    name: typeof name === 'string' ? name.replace(/^\//, '').slice(0, 128) : '',
    jobId: labelOf(labels, LABEL_JOB, /^hjb_[0-9A-HJKMNP-TV-Z]{26}$/),
    machineId: labelOf(labels, LABEL_MACHINE, /^hmc_[0-9A-HJKMNP-TV-Z]{26}$/),
    role: labelOf(labels, LABEL_ROLE, /^(rental|verification|check)$/),
    gpuUuid: labelOf(labels, LABEL_GPU, /^GPU-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    port: port === null ? null : Number.parseInt(port, 10),
    status: status as ContainerStatus,
    exitCode: typeof exitCode === 'number' && Number.isSafeInteger(exitCode) ? exitCode : null,
    oomKilled: state['OOMKilled'] === true,
    pid: typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    ip: typeof ip === 'string' && /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : null,
  };
}

export class EngineError extends Error {
  override readonly name = 'EngineError';
  readonly result: ExecResult;
  constructor(message: string, result: ExecResult) {
    super(message);
    this.result = result;
  }
}

/** Every container carrying a WATT machine label, whichever machine: the only ones the agent touches. */
export async function listContainers(run: Runner): Promise<Container[]> {
  const ids = await run('docker', ['ps', '--all', '--no-trunc', '--quiet', '--filter', `label=${LABEL_MACHINE}`], {
    timeoutMs: ENGINE_TIMEOUT_MS,
  });
  if (!ids.ok) throw new EngineError('could not list containers', ids);
  const list = ids.stdout.split('\n').filter((id) => CONTAINER_ID.test(id));
  if (list.length === 0) return [];
  const inspected = await run('docker', ['inspect', '--type', 'container', ...list], { timeoutMs: ENGINE_TIMEOUT_MS });
  /* A container removed between the two calls makes `inspect` exit 1 while still printing
   * the others, so the output is read whatever the status. */
  let raw: unknown;
  try {
    raw = JSON.parse(inspected.stdout === '' ? '[]' : inspected.stdout);
  } catch {
    throw new EngineError('could not read the containers', inspected);
  }
  return (Array.isArray(raw) ? raw : []).map(containerOf).filter((container): container is Container => container !== null);
}

export type RunFailure = 'image_missing' | 'gpu_unavailable' | 'port_in_use' | 'start_error';

/** What a failed `docker run` was, from the engine's own message, as one of the platform's codes. */
export function runFailureOf(stderr: string): RunFailure {
  if (/port is already allocated|address already in use|bind for/i.test(stderr)) return 'port_in_use';
  if (/no such image|pull access denied|manifest unknown|not found: manifest/i.test(stderr)) return 'image_missing';
  if (/nvidia|gpu|cuda|could not select device driver|device error/i.test(stderr)) return 'gpu_unavailable';
  return 'start_error';
}

/** Starts a job's container and returns its id. */
export async function startContainer(run: Runner, spec: RunSpec, machineId: string): Promise<string> {
  const result = await run('docker', runArgs(spec, machineId), { timeoutMs: ENGINE_TIMEOUT_MS });
  const id = result.stdout.trim().split('\n').pop() ?? '';
  if (!result.ok || !CONTAINER_ID.test(id)) throw new EngineError('docker run failed', result);
  return id;
}

/** `docker stop -t 10`, then `docker rm -f -v`: the writable layer and anonymous volumes go too. */
export async function removeContainer(run: Runner, nameOrId: string): Promise<void> {
  await run('docker', ['stop', '-t', String(STOP_GRACE_SECONDS), nameOrId], { timeoutMs: (STOP_GRACE_SECONDS + 20) * 1_000 });
  const removed = await run('docker', ['rm', '-f', '-v', nameOrId], { timeoutMs: ENGINE_TIMEOUT_MS });
  if (!removed.ok && !/no such container/i.test(removed.stderr)) throw new EngineError('docker rm failed', removed);
}

export async function pauseContainer(run: Runner, id: string): Promise<boolean> {
  return (await run('docker', ['pause', id], { timeoutMs: ENGINE_TIMEOUT_MS })).ok;
}

export async function unpauseContainer(run: Runner, id: string): Promise<boolean> {
  return (await run('docker', ['unpause', id], { timeoutMs: ENGINE_TIMEOUT_MS })).ok;
}

/* ------------------------------------------------------------------------- images */

/** Whether the allowlisted image is present, by its digest. */
export async function imagePresent(run: Runner, image: AllowedImage): Promise<boolean> {
  const result = await run('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', imageRef(image)], {
    timeoutMs: ENGINE_TIMEOUT_MS,
  });
  if (!result.ok) return false;
  try {
    const digests = JSON.parse(result.stdout) as unknown;
    return Array.isArray(digests) && digests.some((entry) => typeof entry === 'string' && entry.endsWith(`@${image.digest}`));
  } catch {
    return false;
  }
}

export async function pullImage(run: Runner, image: AllowedImage): Promise<ExecResult> {
  return run('docker', ['pull', '--quiet', imageRef(image)], { timeoutMs: PULL_TIMEOUT_MS, maxBytes: 1024 * 1024 });
}
