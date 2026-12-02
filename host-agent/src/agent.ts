/**
 * The agent: register once, then heartbeat, read the job feed and converge, until stopped
 * (`docs/marketplace.md` §6, §7).
 *
 * ## The loops
 *
 *   - heartbeat, every `heartbeat_seconds` (15): the machine's whole actual state;
 *   - jobs, a long-poll on the feed: every response is converged, whether or not the
 *     version moved, so a container that died or a rule that drifted is noticed within one
 *     poll;
 *   - watchdog, every 5 s: cut off from the platform for 60 s, every WATT container is
 *     paused; for 30 minutes, every one is removed (§7.8 step 5);
 *   - isolation, every minute: the firewall rules are checked and repaired, and while
 *     they cannot be, nothing starts and every container is paused.
 *
 * Work on one job — the start pipeline, a removal — runs as its own task, so one GPU's
 * five-second check never holds another GPU's acceptance past its deadline. Tasks are keyed
 * by job, so a job never has two at once.
 *
 * ## Sequence numbers
 *
 * One `POST` at a time (§7.1), each carrying a `seq` saved before it is sent. A retry is a
 * new request with a fresh `seq`. A `409 host_seq_stale` carries the platform's last
 * accepted number, which the agent adopts and continues from: a lost or restored state file
 * resynchronises rather than being refused for ever. What makes a repeated report harmless
 * is the job's state on the platform, not the counter: an event its state no longer allows
 * is `409 conflict`, which the pipelines read as an answer.
 */

import { createHash } from 'node:crypto';

import { TransportError, type ApiClient, type ApiReply } from './api.ts';
import { checkName, runCheck } from './checks.ts';
import type { AgentConfig } from './config.ts';
import {
  AGENT_ORPHAN_AFTER_MS,
  AGENT_PAUSE_AFTER_MS,
  AGENT_VERSION,
  CUDA_VERSION_TTL_MS,
  EVENT_ATTEMPTS,
  HEARTBEAT_SECONDS,
  HEARTBEAT_SECONDS_MAX,
  HEARTBEAT_SECONDS_MIN,
  ISOLATION_RECHECK_MS,
  JOBS_WAIT_SECONDS,
  LONG_POLL_TIMEOUT_MS,
  MAX_GPUS,
  MIN_GPU_TOOLKIT_VERSION,
  REQUIREMENTS_RETRY_MS,
  RESPONSE_TIMEOUT_MS,
  RETRY_FIRST_MS,
  RETRY_MAX_MS,
  WATCHDOG_INTERVAL_MS,
} from './constants.ts';
import {
  containerName,
  EngineError,
  imagePresent,
  listContainers,
  pauseContainer,
  pullImage,
  removeContainer,
  runFailureOf,
  startContainer,
  unpauseContainer,
  type Container,
} from './engine.ts';
import type { Runner } from './exec.ts';
import { egressKbit, ensureIsolation, isolationIntact, IsolationError, shapeEgress } from './firewall.ts';
import { allowedImage, type AllowedImage } from './image.ts';
import {
  diskFreeGb,
  engineFacts,
  osFacts,
  queryComputeApps,
  queryCudaVersion,
  queryGpus,
  queryHardwareFaults,
  ramGb,
  selectGpus,
  type EngineFacts,
  type GpuInfo,
  type OsFacts,
  type SystemFacts,
} from './inventory.ts';
import { newLocalJob, planConvergence, type LocalJob, type RemovalReason } from './jobs.ts';
import { clean, type Logger } from './log.ts';
import { StateStore } from './state.ts';
import {
  errorOf,
  feedOf,
  heartbeatReplyOf,
  JOB_ID,
  jobStateOf,
  registeredOf,
  type Feed,
  type MachineFacts,
  type RefusedSpec,
  type Registered,
  type RunSpec,
} from './validate.ts';

export type AgentOptions = {
  readonly config: AgentConfig;
  readonly token: string;
  readonly stateDir: string;
  readonly run: Runner;
  readonly system: SystemFacts;
  /** The images this release may run. The CLI passes `ALLOWED_IMAGES` and nothing else. */
  readonly images: readonly AllowedImage[];
  readonly api: ApiClient;
  readonly log: Logger;
  /** Wall-clock milliseconds. Used for the cut-off rule and for logs, never to bill anything. */
  readonly now?: () => number;
  /** Waits between retries. Tests make it instant. */
  readonly sleep?: (ms: number) => Promise<void>;
};

export type Inventory = {
  readonly os: OsFacts;
  readonly engine: EngineFacts;
  readonly driverVersion: string;
  readonly cudaVersion: string;
  readonly vcpus: number;
  readonly ramGb: number;
  readonly diskFreeGb: number;
  readonly gpus: readonly GpuInfo[];
  readonly processes: ReadonlyMap<string, number>;
};

export type RegisterOutcome =
  | { readonly kind: 'registered'; readonly created: boolean; readonly registered: Registered }
  | { readonly kind: 'unchanged' }
  | {
      readonly kind: 'refused';
      readonly status: number;
      readonly code: string;
      readonly message: string;
      readonly details: Record<string, unknown> | null;
    }
  | { readonly kind: 'unreachable'; readonly message: string };

export type HeartbeatOutcome =
  | { readonly kind: 'ok'; readonly jobsVersion: number; readonly machineState: string }
  | { readonly kind: 'unregistered' }
  | { readonly kind: 'skipped'; readonly why: string }
  | { readonly kind: 'refused'; readonly status: number; readonly code: string }
  | { readonly kind: 'unreachable' };

const BOOT_ID = /^[0-9A-Za-z-]{8,64}$/;

/**
 * The platform's answers that mean it no longer accepts this machine at all: its token
 * revoked or unknown, or the host or the machine suspended. None is a transient failure,
 * and under each the platform counts none of this machine's heartbeats, so nothing it runs
 * can be billed from then on.
 */
const REFUSED_FOR_GOOD = new Set(['host_token_revoked', 'host_token_invalid', 'host_suspended']);

function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const difference = (left[i] ?? 0) - (right[i] ?? 0);
    if (difference !== 0) return difference < 0 ? -1 : 1;
  }
  return 0;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class Agent {
  readonly config: AgentConfig;
  readonly store: StateStore;
  readonly local = new Map<string, LocalJob>();
  private readonly token: string;
  private readonly run: Runner;
  private readonly system: SystemFacts;
  private readonly images: readonly AllowedImage[];
  private readonly api: ApiClient;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly sleeper: ((ms: number) => Promise<void>) | null;

  private readonly tasks = new Map<string, Promise<void>>();
  /** Names of the check containers this process is running right now. */
  private readonly checks = new Set<string>();
  private readonly imagesPresent = new Set<string>();
  private readonly pulling = new Set<string>();
  private readonly warned = new Set<string>();
  private presentGpus = new Set<string>();
  private faults = new Map<string, number>();
  private bootId = '';
  private engine: EngineFacts | null = null;
  private capacity = { vcpus: 0, ramGb: 0, diskGb: 0 };
  private knownVersion = 0;
  private heartbeatSeconds = HEARTBEAT_SECONDS;
  private jobsWaitSeconds = JOBS_WAIT_SECONDS;
  private serverOffsetMs = 0;
  private cuda: { readonly value: string; readonly atMs: number } | null = null;
  private lastDriverVersion = '0';
  private needsRegistration = false;
  /** The next poll asks for the feed at once rather than waiting on a change. */
  private pollNow = false;
  private lastWakeMs = 0;
  private isolationBroken = false;
  /** Cut off from the platform: `paused` after 60 s, `removed` after 30 minutes. */
  cutOff: 'paused' | 'removed' | null = null;
  private readonly startedAtMs: number;
  private postChain: Promise<unknown> = Promise.resolve();
  private reshapeChain: Promise<unknown> = Promise.resolve();
  private pollAbort: AbortController | null = null;
  private signal: AbortSignal | null = null;

  constructor(options: AgentOptions) {
    this.config = options.config;
    this.token = options.token;
    this.run = options.run;
    this.system = options.system;
    this.images = options.images;
    this.api = options.api;
    this.log = options.log;
    this.now = options.now ?? Date.now;
    this.sleeper = options.sleep ?? null;
    this.store = new StateStore(options.stateDir);
    this.startedAtMs = this.now();
  }

  /* ------------------------------------------------------------------ preparing */

  /**
   * Reads the boot id and the engine's facts, and with `isolation` installs the firewall
   * rules: a machine whose isolation cannot be put in place does not serve.
   */
  async prepare(options: { readonly isolation: boolean }): Promise<void> {
    const bootId = this.system.bootId();
    if (!BOOT_ID.test(bootId)) throw new Error('cannot read the kernel boot id');
    this.bootId = bootId;
    this.engine = await engineFacts(this.run, this.system);
    if (options.isolation) await ensureIsolation(this.run, this.system, this.config.publicIpv4);
    await this.refreshImages();
  }

  /** What this machine is, for registration. */
  async inventory(): Promise<Inventory> {
    const engine = this.engine ?? (await engineFacts(this.run, this.system));
    this.engine = engine;
    const all = await this.readGpus();
    if (all === null) throw new Error('the GPU driver does not answer: nvidia-smi failed');
    const gpus = selectGpus(all, this.config.gpus).slice(0, MAX_GPUS);
    if (gpus.length === 0) throw new Error('no GPU to list: nvidia-smi shows none the configuration selects');
    const apps = (await queryComputeApps(this.run)) ?? new Map<string, number[]>();
    const cuda = await queryCudaVersion(this.run);
    if (cuda !== null) this.cuda = { value: cuda, atMs: this.now() };
    const processes = new Map(gpus.map((gpu) => [gpu.uuid, apps.get(gpu.uuid)?.length ?? 0]));
    return {
      os: osFacts(this.system),
      engine,
      driverVersion: gpus[0]?.driverVersion ?? '0',
      cudaVersion: cuda ?? '0.0',
      vcpus: this.system.vcpus(),
      ramGb: ramGb(this.system),
      diskFreeGb: diskFreeGb(this.system, engine.rootDir),
      gpus,
      processes,
    };
  }

  registrationBody(inventory: Inventory): Record<string, unknown> {
    return {
      agent_version: AGENT_VERSION,
      label: this.config.label,
      public_ipv4: this.config.publicIpv4,
      ssh_port_first: this.config.sshPortFirst,
      ssh_port_last: this.config.sshPortLast,
      os: { arch: inventory.os.arch, kernel: inventory.os.kernel, cgroup_version: inventory.os.cgroupVersion },
      engine: {
        version: inventory.engine.version,
        gpu_runtime: inventory.engine.gpuRuntime,
        gpu_toolkit_version: inventory.engine.gpuToolkitVersion,
        storage_quota: inventory.engine.storageQuota,
        live_restore: inventory.engine.liveRestore,
        userns_remap: inventory.engine.usernsRemap,
      },
      driver: { version: inventory.driverVersion, cuda_version: inventory.cudaVersion },
      vcpus: inventory.vcpus,
      ram_gb: inventory.ramGb,
      disk_free_gb: inventory.diskFreeGb,
      reserve_vcpus: this.config.reserveVcpus,
      reserve_ram_gb: this.config.reserveRamGb,
      gpus: inventory.gpus.map((gpu) => ({
        index: gpu.index,
        gpu_uuid: gpu.uuid,
        model_name: gpu.name,
        memory_bytes: gpu.memoryBytes,
        pci_bus_id: gpu.pciBusId,
        mig_enabled: gpu.migEnabled,
        processes_count: inventory.processes.get(gpu.uuid) ?? 0,
      })),
    };
  }

  /**
   * A digest of everything a registration says that is not counted afresh in every
   * heartbeat (free disk, processes), and of the token: a new token must register.
   */
  private registrationHash(body: Record<string, unknown>): string {
    const stable = { ...body, disk_free_gb: null, gpus: (body['gpus'] as Record<string, unknown>[]).map((gpu) => ({ ...gpu, processes_count: null })) };
    return createHash('sha256')
      .update(JSON.stringify(stable))
      .update(createHash('sha256').update(this.token).digest('hex'))
      .digest('hex');
  }

  private setCapacity(inventory: Inventory): void {
    this.capacity = {
      vcpus: Math.max(0, inventory.vcpus - this.config.reserveVcpus),
      ramGb: Math.max(0, inventory.ramGb - this.config.reserveRamGb),
      diskGb: inventory.diskFreeGb,
    };
  }

  /* ---------------------------------------------------------------- registering */

  /**
   * `POST /v1/host/agent/register` (§7.3), unless the machine is registered with exactly
   * this inventory already and `force` is not set.
   */
  async register(options: { readonly force?: boolean } = {}): Promise<RegisterOutcome> {
    const inventory = await this.inventory();
    this.setCapacity(inventory);
    const body = this.registrationBody(inventory);
    const hash = this.registrationHash(body);
    const state = this.store.state;
    if (options.force !== true && state.machineId !== null && state.registeredHash === hash) {
      this.log.info('registration unchanged', { machine: state.machineId });
      return { kind: 'unchanged' };
    }
    let reply: ApiReply;
    try {
      reply = await this.post('/v1/host/agent/register', body);
    } catch (error: unknown) {
      const message = messageOf(error);
      this.store.update({ lastError: `register: ${message}` });
      this.log.warn('could not reach the platform to register', { error: message });
      return { kind: 'unreachable', message };
    }
    if (reply.status === 200 || reply.status === 201) {
      const reported = new Set(inventory.gpus.map((gpu) => gpu.uuid));
      const registered = registeredOf(reply.body, reported);
      if (registered === null) {
        this.log.error('the platform answered the registration with something this agent cannot read');
        return { kind: 'refused', status: reply.status, code: 'unreadable_reply', message: '', details: null };
      }
      this.store.update({
        machineId: registered.machineId,
        acceptedGpus: registered.accepted.map((gpu) => gpu.gpuUuid),
        registeredHash: hash,
        machineState: registered.state,
        lastError: null,
      });
      this.applyIntervals(registered.heartbeatSeconds, registered.jobsWaitSeconds);
      this.noteMinimumVersion(registered.minAgentVersion);
      this.log.info(reply.status === 201 ? 'machine registered' : 'registration updated', {
        machine: registered.machineId,
        state: registered.state,
        accepted: registered.accepted.length,
        refused: registered.refused.length,
      });
      for (const gpu of registered.accepted) this.log.info('GPU listed', { gpu: gpu.gpuUuid, class: gpu.machineClass });
      for (const gpu of registered.refused) this.log.warn('GPU not listed', { gpu: gpu.gpuUuid, reason: gpu.reason });
      this.ensureImage(registered.imageRef);
      return { kind: 'registered', created: reply.status === 201, registered };
    }
    const error = errorOf(reply.body);
    const code = error?.code ?? `http_${String(reply.status)}`;
    this.store.update({ lastError: `register: ${code}` });
    this.log.error('the platform refused the registration', { status: reply.status, code, message: error?.message ?? '' });
    const unmet = error?.details?.['unmet'];
    if (Array.isArray(unmet)) {
      for (const entry of unmet) {
        const item = (entry ?? {}) as Record<string, unknown>;
        this.log.error('requirement not met', {
          requirement: String(item['requirement'] ?? ''),
          found: String(item['found'] ?? ''),
          required: String(item['required'] ?? ''),
        });
      }
    }
    return { kind: 'refused', status: reply.status, code, message: error?.message ?? '', details: error?.details ?? null };
  }

  private applyIntervals(heartbeatSeconds: number | null, jobsWaitSeconds: number | null): void {
    if (heartbeatSeconds !== null) {
      this.heartbeatSeconds = Math.min(HEARTBEAT_SECONDS_MAX, Math.max(HEARTBEAT_SECONDS_MIN, heartbeatSeconds));
    }
    if (jobsWaitSeconds !== null) this.jobsWaitSeconds = Math.min(JOBS_WAIT_SECONDS, Math.max(0, jobsWaitSeconds));
  }

  private noteMinimumVersion(minimum: string | null): void {
    if (minimum === null || !/^\d{1,4}(\.\d{1,4}){0,2}$/.test(minimum)) return;
    if (compareVersions(AGENT_VERSION, minimum) < 0 && !this.warned.has(`min:${minimum}`)) {
      this.warned.add(`min:${minimum}`);
      this.log.warn('this agent is older than the platform accepts for new rentals: install the current release', {
        version: AGENT_VERSION,
        minimum,
      });
    }
  }

  /* ------------------------------------------------------------------- requests */

  /** One `POST` at a time, each with a fresh `seq`; a stale `seq` resynchronises and is retried. */
  private async post(path: string, fields: Record<string, unknown>): Promise<ApiReply> {
    for (let attempt = 0; ; attempt += 1) {
      const reply = await this.exclusive(() =>
        this.api.post(path, { seq: this.store.nextSeq(), boot_id: this.bootId, ...fields }, { timeoutMs: RESPONSE_TIMEOUT_MS }),
      );
      const error = errorOf(reply.body);
      if (reply.status === 409 && error?.code === 'host_seq_stale' && attempt < 2) {
        const last = error.details?.['last_seq'];
        if (typeof last === 'number') {
          this.log.warn('resynchronising the sequence number with the platform', { last_seq: last });
          this.store.resync(last);
        }
        continue;
      }
      return reply;
    }
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const result = this.postChain.then(work, work);
    this.postChain = result.catch(() => undefined);
    return result;
  }

  /**
   * A job event, retried on a transport failure, a 5xx or a 429 with a fresh `seq` each
   * time. Null when the platform could not be reached at all.
   */
  private async event(jobId: string, fields: Record<string, unknown>): Promise<ApiReply | null> {
    if (!JOB_ID.test(jobId)) throw new Error('not a job id');
    let delay = RETRY_FIRST_MS;
    for (let attempt = 1; attempt <= EVENT_ATTEMPTS; attempt += 1) {
      let wait = delay;
      try {
        const reply = await this.post(`/v1/host/agent/jobs/${jobId}/events`, fields);
        if (reply.status < 500 && reply.status !== 429) {
          if (reply.status !== 200) {
            this.log.debug('event answered', { job: jobId, event: String(fields['event']), status: reply.status, code: errorOf(reply.body)?.code ?? '' });
          }
          return reply;
        }
        const retryAfter = errorOf(reply.body)?.retryAfterSeconds;
        if (retryAfter !== null && retryAfter !== undefined) wait = retryAfter * 1_000;
      } catch (error: unknown) {
        if (!(error instanceof TransportError)) throw error;
        this.store.update({ lastError: `event: ${error.message}` });
      }
      if (this.stopped() || attempt === EVENT_ATTEMPTS) break;
      await this.pause(wait / 2 + Math.random() * (wait / 2));
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
    this.log.warn('could not report a job event', { job: jobId, event: String(fields['event']) });
    return null;
  }

  private pause(ms: number): Promise<void> {
    if (this.sleeper !== null) return this.sleeper(ms);
    return new Promise<void>((resolve) => {
      if (this.stopped()) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        this.signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.signal?.addEventListener('abort', done, { once: true });
    });
  }

  /* ------------------------------------------------------------------ heartbeat */

  private async readGpus(): Promise<GpuInfo[] | null> {
    const first = await queryGpus(this.run);
    if (first !== null) return first;
    await this.pause(1_000);
    return queryGpus(this.run);
  }

  private async cudaVersion(): Promise<string> {
    if (this.cuda !== null && this.now() - this.cuda.atMs < CUDA_VERSION_TTL_MS) return this.cuda.value;
    const value = await queryCudaVersion(this.run);
    if (value !== null) this.cuda = { value, atMs: this.now() };
    return this.cuda?.value ?? '0.0';
  }

  /** The allowlisted images present here, by digest: never any other image of the host's. */
  private async refreshImages(): Promise<string[]> {
    for (const image of this.images) {
      if (await imagePresent(this.run, image)) this.imagesPresent.add(image.digest);
      else this.imagesPresent.delete(image.digest);
    }
    return [...this.imagesPresent].sort();
  }

  /** The heartbeat body (§7.4), or null when the engine cannot be read: silence beats a false report. */
  async heartbeatBody(): Promise<Record<string, unknown> | null> {
    let containers: Container[];
    try {
      containers = await listContainers(this.run);
    } catch (error: unknown) {
      this.log.warn('cannot read the containers; no heartbeat this time', { error: messageOf(error) });
      return null;
    }
    const machineId = this.store.state.machineId;
    const gpus = await this.readGpus();
    const apps = (await queryComputeApps(this.run)) ?? new Map<string, number[]>();
    for (const [uuid, count] of await queryHardwareFaults(this.run)) {
      this.faults.set(uuid, Math.max(count, this.faults.get(uuid) ?? 0));
    }
    this.presentGpus = new Set((gpus ?? []).map((gpu) => gpu.uuid));
    if (gpus?.[0] !== undefined) this.lastDriverVersion = gpus[0].driverVersion;

    /* A check or scrub of this agent's own holds the GPU briefly; it is not "another
     * process on the card" and must not read as one. */
    const ownPids = new Set(
      containers.filter((container) => container.role === 'check' && container.pid !== null).map((container) => container.pid),
    );
    const byUuid = new Map((gpus ?? []).map((gpu) => [gpu.uuid, gpu]));
    const gpuEntries = this.store.state.acceptedGpus.map((uuid) => {
      const seen = byUuid.get(uuid);
      const entry: Record<string, unknown> = {
        gpu_uuid: uuid,
        present: seen !== undefined,
        processes_count: (apps.get(uuid) ?? []).filter((pid) => !ownPids.has(pid)).length,
        hardware_faults_count: this.faults.get(uuid) ?? 0,
      };
      if (seen?.temperatureCelsius !== null && seen?.temperatureCelsius !== undefined && seen.temperatureCelsius <= 200) {
        entry['temperature_celsius'] = seen.temperatureCelsius;
      }
      if (seen?.utilizationPerMille !== null && seen?.utilizationPerMille !== undefined) entry['utilization_per_mille'] = seen.utilizationPerMille;
      if (seen?.memoryUsedBytes !== null && seen?.memoryUsedBytes !== undefined) entry['memory_used_bytes'] = seen.memoryUsedBytes;
      return entry;
    });

    const jobs: Record<string, unknown>[] = [];
    const listed = new Set<string>();
    for (const container of containers) {
      if (container.jobId === null || container.machineId !== machineId || container.role === 'check' || container.role === null) continue;
      listed.add(container.jobId);
      const entry: Record<string, unknown> = { job_id: container.jobId, container_id: container.id };
      switch (container.status) {
        case 'running':
          entry['state'] = 'running';
          break;
        case 'paused':
          /* Paused by this agent — cut off, refused or holding for its firewall — and so
           * serving nobody: never reported as running. The first heartbeat after a cut-off
           * goes out before the container is resumed, and must not be one the platform
           * could count as the rental served. */
          entry['state'] = 'starting';
          break;
        case 'created':
        case 'restarting':
          entry['state'] = 'starting';
          break;
        case 'exited':
        case 'dead':
        case 'removing':
          entry['state'] = 'exited';
          entry['exit_code'] = Math.min(65_535, Math.max(-1, container.exitCode ?? -1));
          entry['oom_killed'] = container.oomKilled;
          break;
      }
      jobs.push(entry);
    }
    for (const job of this.local.values()) {
      if (listed.has(job.jobId)) continue;
      if (job.phase === 'accepting' || job.phase === 'checking' || job.phase === 'starting') {
        if (this.tasks.has(job.jobId)) jobs.push({ job_id: job.jobId, state: 'starting' });
      } else if (job.phase === 'stopping' || job.phase === 'scrubbing') {
        // Until the scrub is done the GPU is not free: the platform must not hand it on.
        jobs.push({ job_id: job.jobId, state: 'exited', exit_code: -1, oom_killed: false });
      }
    }

    return {
      agent_version: AGENT_VERSION,
      driver_version: gpus?.[0]?.driverVersion ?? this.lastDriverVersion,
      cuda_version: await this.cudaVersion(),
      disk_free_gb: diskFreeGb(this.system, this.engine?.rootDir ?? '/var/lib/docker'),
      images_present: await this.refreshImages(),
      gpus: gpuEntries,
      jobs: jobs.slice(0, 64),
    };
  }

  /** `POST /v1/host/agent/heartbeat` (§7.4). */
  async heartbeat(): Promise<HeartbeatOutcome> {
    if (this.store.state.machineId === null) return { kind: 'unregistered' };
    const body = await this.heartbeatBody();
    if (body === null) return { kind: 'skipped', why: 'engine unreadable' };
    let reply: ApiReply;
    try {
      reply = await this.post('/v1/host/agent/heartbeat', body);
    } catch (error: unknown) {
      this.store.update({ lastError: `heartbeat: ${messageOf(error)}` });
      this.log.debug('heartbeat did not reach the platform', { error: messageOf(error) });
      return { kind: 'unreachable' };
    }
    if (reply.status === 200) {
      const parsed = heartbeatReplyOf(reply.body);
      if (parsed === null) {
        this.log.error('the platform answered a heartbeat with something this agent cannot read');
        return { kind: 'refused', status: 200, code: 'unreadable_reply' };
      }
      const previous = this.store.state.machineState;
      this.store.update({ lastHeartbeatOkAtMs: this.now(), machineState: parsed.machineState, lastError: null });
      if (previous !== parsed.machineState) this.log.info('machine state', { state: parsed.machineState });
      if (this.cutOff !== null) {
        this.log.info('back in contact with the platform');
        this.cutOff = null;
        this.wake();
      }
      this.applyIntervals(parsed.heartbeatSeconds, null);
      this.noteMinimumVersion(parsed.minAgentVersion);
      if (parsed.jobsVersion > this.knownVersion) this.wake();
      this.ensureImage(parsed.imageRef);
      return { kind: 'ok', jobsVersion: parsed.jobsVersion, machineState: parsed.machineState };
    }
    const error = errorOf(reply.body);
    const code = error?.code ?? `http_${String(reply.status)}`;
    this.store.update({ lastError: `heartbeat: ${code}` });
    if (code === 'host_machine_unregistered') this.needsRegistration = true;
    if (code === 'host_suspended' && error?.details?.['reason'] === 'token_conflict') {
      this.log.error('two agents are using this host token: the machine is suspended. Rotate the token in the dashboard.');
    } else {
      this.log.warn('the platform refused a heartbeat', { status: reply.status, code });
    }
    if (REFUSED_FOR_GOOD.has(code)) await this.holdRefused(code);
    return { kind: 'refused', status: reply.status, code };
  }

  /**
   * The platform has refused this machine for good (`REFUSED_FOR_GOOD`). It has ended, or
   * within a minute will end, every rental here at its last confirmed second — a revoked
   * token ends them at once — and it counts none of this machine's heartbeats from now on,
   * so a container left running is GPU time nobody is billed for, on the customer's data.
   * Held at once, as a minute's cut-off would hold it (§7.8 step 5): every WATT container
   * paused, none removed. A new token or a lifted suspension takes the machine back, and
   * the first accepted heartbeat and feed after that remove what the platform ended and
   * resume what it still wants; thirty minutes on, the watchdog removes them regardless.
   */
  private async holdRefused(code: string): Promise<void> {
    if (this.cutOff === null) {
      this.log.warn('the platform no longer accepts this machine: pausing every WATT container', { code });
      this.cutOff = 'paused';
    }
    await this.pauseAll();
  }

  /* -------------------------------------------------------------------- images */

  /** Pulls the image the platform names, once, if it is one this release may run. */
  private ensureImage(ref: string | null): void {
    if (ref === null) return;
    const image = allowedImage(ref, this.images);
    if (image === null) {
      if (!this.warned.has(`image:${ref}`)) {
        this.warned.add(`image:${ref}`);
        this.log.warn('the platform names an image this agent release does not run; nothing is pulled', { image: clean(ref, 120) });
      }
      return;
    }
    if (this.imagesPresent.has(image.digest) || this.pulling.has(image.digest)) return;
    this.pulling.add(image.digest);
    this.log.info('pulling the image', { digest: image.digest });
    this.startTask(`pull:${image.digest}`, async () => {
      const result = await pullImage(this.run, image);
      this.pulling.delete(image.digest);
      if (await imagePresent(this.run, image)) {
        this.imagesPresent.add(image.digest);
        this.log.info('image ready', { digest: image.digest });
      } else {
        this.log.error('the image pull failed; it is tried again on the next heartbeat', { timed_out: result.timedOut });
      }
    });
  }

  /* ---------------------------------------------------------------------- jobs */

  private machineFacts(): MachineFacts {
    return {
      gpus: new Set(this.store.state.acceptedGpus),
      sshPortFirst: this.config.sshPortFirst,
      sshPortLast: this.config.sshPortLast,
      vcpus: this.capacity.vcpus,
      ramGb: this.capacity.ramGb,
      diskGb: this.capacity.diskGb,
      images: this.images,
    };
  }

  /** `GET /v1/host/agent/jobs` (§7.5). Null when there is no feed to act on. */
  async pollJobs(waitSeconds: number = this.jobsWaitSeconds): Promise<Feed | null> {
    if (this.store.state.machineId === null) return null;
    const controller = new AbortController();
    this.pollAbort = controller;
    let reply: ApiReply;
    try {
      reply = await this.api.get(
        `/v1/host/agent/jobs?since_version=${String(this.knownVersion)}&wait_seconds=${String(waitSeconds)}`,
        { timeoutMs: LONG_POLL_TIMEOUT_MS, signal: controller.signal },
      );
    } catch (error: unknown) {
      if (!controller.signal.aborted) this.store.update({ lastError: `jobs: ${messageOf(error)}` });
      return null;
    } finally {
      this.pollAbort = null;
    }
    if (reply.status !== 200) {
      const code = errorOf(reply.body)?.code ?? `http_${String(reply.status)}`;
      if (code === 'host_machine_unregistered') this.needsRegistration = true;
      this.log.warn('the platform refused the job feed', { status: reply.status, code });
      if (REFUSED_FOR_GOOD.has(code)) await this.holdRefused(code);
      return null;
    }
    const feed = feedOf(reply.body, this.machineFacts());
    if (feed === null) {
      this.log.error('the job feed is not one this agent can read; nothing in it is acted on');
      return null;
    }
    if (feed.unreadable > 0) this.log.warn('job feed entries ignored: not even their id is readable', { count: feed.unreadable });
    this.knownVersion = feed.jobsVersion;
    return feed;
  }

  private holding(): boolean {
    return this.cutOff !== null || this.isolationBroken;
  }

  private localFor(jobId: string): LocalJob {
    let job = this.local.get(jobId);
    if (job === undefined) {
      job = newLocalJob(jobId);
      this.local.set(jobId, job);
    }
    return job;
  }

  /** Desired state against actual state, once. Work it starts runs on as tasks. */
  async converge(feed: Feed): Promise<void> {
    this.serverOffsetMs = feed.serverTimeMs - this.now();
    const machineId = this.store.state.machineId;
    if (machineId === null) return;
    let containers: Container[];
    try {
      containers = await listContainers(this.run);
    } catch (error: unknown) {
      this.log.warn('cannot read the containers; not converging this time', { error: messageOf(error) });
      return;
    }
    const inFeed = new Set(feed.jobs.map((job) => job.jobId));
    for (const job of feed.jobs) {
      const local = this.local.get(job.jobId);
      if (local !== undefined && this.tasks.has(job.jobId) && job.desired !== 'running') local.cancel = true;
    }
    for (const [jobId] of this.local) {
      if (!inFeed.has(jobId) && !this.tasks.has(jobId) && !containers.some((container) => container.jobId === jobId)) {
        this.local.delete(jobId);
      }
    }
    const busy = new Set<string>([...this.tasks.keys(), ...this.checks]);
    const plan = planConvergence({ feed, containers, local: this.local, busy, machineId, cutOff: this.holding() });

    for (const { container, reason } of plan.remove) {
      this.startTask(container.jobId ?? container.id, () => this.removeJob(container, reason));
    }
    for (const container of plan.unpause) {
      if (await unpauseContainer(this.run, container.id)) this.log.info('container resumed', { job: container.jobId ?? '' });
    }
    for (const { spec, container } of plan.confirmStarted) {
      const local = this.localFor(spec.jobId);
      Object.assign(local, { phase: 'running', gpuUuid: spec.gpuUuid, port: spec.sshPort, containerId: container.id });
      this.startTask(spec.jobId, () => this.confirmStarted(spec, container));
    }
    for (const { jobId, container } of plan.reportExited) this.startTask(jobId, () => this.reportExited(jobId, container));
    const used = this.committed(feed, containers);
    for (const spec of plan.start) {
      if (used.vcpus + spec.limits.vcpus > this.capacity.vcpus || used.ramGb + spec.limits.ramGb > this.capacity.ramGb) {
        this.startTask(spec.jobId, () =>
          this.refuseJob({ jobId: spec.jobId, desired: 'refused', failure: 'start_error', reason: 'the machine has no capacity left for this job' }),
        );
        continue;
      }
      used.vcpus += spec.limits.vcpus;
      used.ramGb += spec.limits.ramGb;
      Object.assign(this.localFor(spec.jobId), { phase: 'accepting', gpuUuid: spec.gpuUuid, port: spec.sshPort, cancel: false });
      this.startTask(spec.jobId, () => this.startJob(spec));
    }
    for (const jobId of plan.reportRemoved) this.startTask(jobId, () => this.reportRemoved(jobId));
    for (const jobId of plan.reportGone) this.startTask(jobId, () => this.reportRemoved(jobId));
    for (const spec of plan.refuse) this.startTask(spec.jobId, () => this.refuseJob(spec));
  }

  private startTask(key: string, work: () => Promise<void>): void {
    if (this.tasks.has(key)) return;
    const task = (async () => {
      try {
        await work();
      } catch (error: unknown) {
        this.log.error('job work failed', { job: key, error: messageOf(error) });
      }
    })().finally(() => {
      this.tasks.delete(key);
      this.wake();
    });
    this.tasks.set(key, task);
  }

  /** Waits until no task is running, or `timeoutMs` passes. */
  async idle(timeoutMs = 600_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.tasks.size > 0 && Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.tasks.values()]),
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
        }),
      ]);
      clearTimeout(timer);
    }
  }

  private platformNow(): number {
    return this.now() + this.serverOffsetMs;
  }

  /**
   * Stops a start pipeline the platform no longer wants or whose deadline has passed — for
   * good — or one that cannot be carried out now because the agent is holding (cut off, or
   * its isolation rules being repaired): that one is tried again from the platform's state
   * on a later pass.
   */
  private abandoned(local: LocalJob, spec: RunSpec): boolean {
    if (local.cancel || this.platformNow() >= spec.runningByMs) {
      local.phase = 'skipped';
      this.log.info('start abandoned', { job: spec.jobId, cancelled: local.cancel });
      return true;
    }
    if (this.holding()) {
      this.local.delete(spec.jobId);
      this.log.info('start held', { job: spec.jobId });
      return true;
    }
    return false;
  }

  /**
   * What the jobs already started or starting here hold of the machine. A platform that
   * hands out more than the machine has (§5's sums) is refused the excess, in feed order,
   * rather than eating into the host's own reserve.
   */
  private committed(feed: Feed, containers: readonly Container[]): { vcpus: number; ramGb: number } {
    const used = { vcpus: 0, ramGb: 0 };
    const withContainer = new Set(containers.map((container) => container.jobId));
    for (const job of feed.jobs) {
      if (job.desired !== 'running') continue;
      const phase = this.local.get(job.jobId)?.phase;
      const active = phase === 'accepting' || phase === 'checking' || phase === 'starting' || phase === 'running';
      if (withContainer.has(job.jobId) || (active && this.tasks.has(job.jobId))) {
        used.vcpus += job.limits.vcpus;
        used.ramGb += job.limits.ramGb;
      }
    }
    return used;
  }

  private async isolationReady(): Promise<boolean> {
    if (await isolationIntact(this.run, this.system, this.config.publicIpv4)) return true;
    try {
      await ensureIsolation(this.run, this.system, this.config.publicIpv4);
    } catch (error: unknown) {
      this.log.error('the isolation rules cannot be put in place', { error: messageOf(error) });
      return false;
    }
    return isolationIntact(this.run, this.system, this.config.publicIpv4);
  }

  private async failJob(jobId: string, failure: string, detail: string): Promise<void> {
    this.log.warn('job refused', { job: jobId, failure, detail });
    await this.event(jobId, { event: 'failed', failure, detail: detail.slice(0, 200) });
  }

  /**
   * The start pipeline: accepted, the pre-rental check, `check_passed`, the container,
   * `started`. Asks the platform before anything else whether the job may still start: only
   * an `assigned` or `accepted` job does (§7.8 step 3).
   */
  private async startJob(spec: RunSpec): Promise<void> {
    const local = this.localFor(spec.jobId);
    const machineId = this.store.state.machineId;
    if (machineId === null) return;
    if (this.platformNow() >= spec.runningByMs) {
      local.phase = 'skipped';
      return;
    }
    if (!this.imagesPresent.has(spec.image.digest) && !(await imagePresent(this.run, spec.image))) {
      if (this.pulling.has(spec.image.digest)) {
        // Not accepted yet: once the pull is done, the next feed starts it.
        this.local.delete(spec.jobId);
        return;
      }
      await this.failJob(spec.jobId, 'image_missing', 'the image is not on this machine');
      local.phase = 'failed';
      return;
    }
    this.imagesPresent.add(spec.image.digest);
    if (this.engine === null || compareVersions(this.engine.gpuToolkitVersion, MIN_GPU_TOOLKIT_VERSION) < 0) {
      await this.failJob(spec.jobId, 'start_error', 'the GPU container toolkit is older than this release allows');
      local.phase = 'failed';
      return;
    }
    if (!this.presentGpus.has(spec.gpuUuid)) {
      const gpus = await this.readGpus();
      this.presentGpus = new Set((gpus ?? []).map((gpu) => gpu.uuid));
      if (!this.presentGpus.has(spec.gpuUuid)) {
        await this.failJob(spec.jobId, 'gpu_unavailable', 'the GPU is not visible to the driver');
        local.phase = 'failed';
        return;
      }
    }

    const accepted = await this.event(spec.jobId, { event: 'accepted' });
    if (accepted === null) {
      this.local.delete(spec.jobId);
      return;
    }
    if (accepted.status !== 200) {
      const state = jobStateOf(accepted.body);
      if (accepted.status === 409 && state === 'accepted') {
        // Accepted before a restart: carry on from the check.
      } else if (accepted.status === 409 && state === 'starting') {
        await this.failJob(spec.jobId, 'start_error', 'the agent restarted before this container started');
        local.phase = 'failed';
        return;
      } else if (accepted.status === 409 && state === 'running') {
        // It ran here and its container is gone: never restarted (§7.8 step 4).
        await this.event(spec.jobId, { event: 'removed' });
        local.phase = 'removed';
        return;
      } else {
        local.phase = 'skipped';
        return;
      }
    }
    if (this.abandoned(local, spec)) return;

    local.phase = 'checking';
    const name = checkName();
    this.checks.add(name);
    let check;
    try {
      check = await runCheck(this.run, {
        machineId,
        jobId: spec.jobId,
        gpuUuid: spec.gpuUuid,
        image: spec.image,
        nonce: spec.checkNonce,
        name,
      });
    } finally {
      this.checks.delete(name);
    }
    if (!check.ok) {
      this.log.warn('pre-rental check failed', { job: spec.jobId, reason: check.reason });
      await this.event(spec.jobId, { event: 'check_failed', detail: check.reason });
      local.phase = 'failed';
      return;
    }
    const passed = await this.event(spec.jobId, {
      event: 'check_passed',
      check: {
        nonce: spec.checkNonce,
        gpu_uuid: spec.gpuUuid,
        memory_bytes: check.memoryBytes,
        scrubbed_bytes: check.scrubbedBytes,
        elapsed_ms: check.elapsedMs,
      },
    });
    if (passed === null || passed.status !== 200) {
      local.phase = 'skipped';
      return;
    }
    if (this.abandoned(local, spec)) return;
    if (!(await this.isolationReady())) {
      await this.failJob(spec.jobId, 'start_error', 'the isolation rules could not be put in place');
      local.phase = 'failed';
      return;
    }

    local.phase = 'starting';
    let containerId: string;
    try {
      containerId = await startContainer(this.run, spec, machineId);
    } catch (error: unknown) {
      const failure = error instanceof EngineError ? runFailureOf(error.result.stderr) : 'start_error';
      await this.run('docker', ['rm', '-f', '-v', containerName(spec.jobId)], { timeoutMs: 60_000 });
      await this.failJob(spec.jobId, failure, 'the container engine could not start the container');
      local.phase = 'failed';
      return;
    }
    local.containerId = containerId;
    await this.reshape();
    const started = await this.event(spec.jobId, { event: 'started', container_id: containerId, ssh_port: spec.sshPort });
    local.phase = 'running';
    local.startedConfirmed = started !== null && (started.status === 200 || started.status === 409);
    this.log.info('container started', {
      job: spec.jobId,
      kind: spec.kind,
      access: `${this.config.publicIpv4}:${String(spec.sshPort)}`,
      accepted: started?.status === 200,
    });
  }

  /** A running container whose `started` the platform may not have heard (a restart in between). */
  private async confirmStarted(spec: RunSpec, container: Container): Promise<void> {
    const local = this.localFor(spec.jobId);
    const reply = await this.event(spec.jobId, { event: 'started', container_id: container.id, ssh_port: spec.sshPort });
    local.startedConfirmed = reply !== null && (reply.status === 200 || reply.status === 409);
  }

  private async reportExited(jobId: string, container: Container): Promise<void> {
    const local = this.localFor(jobId);
    const reply = await this.event(jobId, {
      event: 'exited',
      exit_code: Math.min(65_535, Math.max(-1, container.exitCode ?? -1)),
      oom_killed: container.oomKilled,
    });
    if (reply !== null) local.exitedReported = true;
    this.log.info('container exited', { job: jobId, exit_code: container.exitCode, oom_killed: container.oomKilled });
  }

  private async reportRemoved(jobId: string): Promise<void> {
    const local = this.localFor(jobId);
    const reply = await this.event(jobId, { event: 'removed' });
    if (reply !== null) local.phase = 'removed';
  }

  private async refuseJob(spec: RefusedSpec): Promise<void> {
    const local = this.localFor(spec.jobId);
    await this.failJob(spec.jobId, spec.failure, spec.reason);
    local.phase = 'failed';
  }

  /**
   * Stop, remove, scrub, report (§8.2). Only an ordered removal is reported: a container of
   * a job the platform does not list, or of another machine, is simply taken away.
   */
  private async removeJob(container: Container, reason: RemovalReason, report = true): Promise<void> {
    const local = container.jobId === null ? null : this.localFor(container.jobId);
    if (local !== null) local.phase = 'stopping';
    this.log.info('removing container', { job: container.jobId ?? '', reason });
    try {
      await removeContainer(this.run, container.id);
    } catch (error: unknown) {
      this.log.error('could not remove a container; tried again on the next pass', { job: container.jobId ?? '', error: messageOf(error) });
      if (local !== null) this.local.delete(local.jobId);
      return;
    }
    if (container.role !== 'check') {
      if (local !== null) local.phase = 'scrubbing';
      await this.scrub(container.gpuUuid, container.jobId);
    }
    await this.reshape();
    if (local === null) return;
    if (reason !== 'ordered') {
      this.local.delete(local.jobId);
      return;
    }
    /* Reported if it can be. If it cannot, the heartbeat no longer lists the job, which
     * tells the platform the same thing. */
    if (report && (await this.event(local.jobId, { event: 'removed' })) !== null) {
      this.log.info('container removed', { job: local.jobId });
    }
    local.phase = 'removed';
  }

  /** Zeroes the GPU's allocatable memory after a container that used it is gone (§9.3). */
  private async scrub(gpuUuid: string | null, jobId: string | null): Promise<void> {
    const machineId = this.store.state.machineId;
    if (gpuUuid === null || machineId === null || !this.store.state.acceptedGpus.includes(gpuUuid)) return;
    const image = this.images.find((candidate) => this.imagesPresent.has(candidate.digest));
    if (image === undefined) {
      this.log.warn('no image to scrub the GPU with', { gpu: gpuUuid });
      return;
    }
    /* Never under another container: the scrub takes every byte the card has free, and a
     * rental still on it would have its own allocations fail. */
    try {
      const sharing = (await listContainers(this.run)).some(
        (container) => container.gpuUuid === gpuUuid && container.role !== 'check' && container.status !== 'exited' && container.status !== 'dead',
      );
      if (sharing) {
        this.log.warn('GPU not scrubbed: another container is on it', { gpu: gpuUuid });
        return;
      }
    } catch {
      return;
    }
    const name = checkName();
    this.checks.add(name);
    try {
      const result = await runCheck(this.run, { machineId, jobId, gpuUuid, image, name });
      if (result.ok) this.log.info('GPU memory scrubbed', { gpu: gpuUuid, scrubbed_bytes: result.scrubbedBytes });
      else this.log.warn('GPU scrub failed', { gpu: gpuUuid, reason: result.reason });
    } finally {
      this.checks.delete(name);
    }
  }

  /** The egress limits, rebuilt for the containers running now. One rebuild at a time. */
  private reshape(): Promise<void> {
    const next = this.reshapeChain.then(async () => {
      const machineId = this.store.state.machineId;
      let containers: Container[];
      try {
        containers = await listContainers(this.run);
      } catch {
        return;
      }
      const addresses = containers
        .filter((container) => container.machineId === machineId && container.role !== 'check' && container.status === 'running')
        .map((container) => container.ip)
        .filter((ip): ip is string => ip !== null);
      const kbit = egressKbit(this.config.uplinkMbps, Math.max(1, this.store.state.acceptedGpus.length));
      if (!(await shapeEgress(this.run, addresses, kbit))) this.log.warn('could not apply the egress limits');
    });
    this.reshapeChain = next.catch(() => undefined);
    return next;
  }

  /* ------------------------------------------------------------------ watchdog */

  /**
   * §7.8 step 5. Cut off from the platform for 60 s, every WATT container is paused: the
   * platform has ended those rentals, and a container that keeps running is GPU time nobody
   * is billed for — which a customer could otherwise buy by flooding the uplink until the
   * heartbeats stop. Cut off for 30 minutes, every one is removed regardless.
   */
  async watchdog(): Promise<void> {
    if (this.store.state.machineId === null) return;
    const last = this.store.state.lastHeartbeatOkAtMs ?? this.startedAtMs;
    const elapsed = this.now() - last;
    if (elapsed < AGENT_PAUSE_AFTER_MS) return;
    let containers: Container[];
    try {
      containers = await listContainers(this.run);
    } catch {
      return;
    }
    const ours = containers.filter((container) => container.role === 'rental' || container.role === 'verification');
    if (elapsed >= AGENT_ORPHAN_AFTER_MS) {
      if (this.cutOff !== 'removed') this.log.warn('cut off from the platform for 30 minutes: removing every WATT container');
      this.cutOff = 'removed';
      for (const container of ours) {
        if (container.jobId !== null) {
          const local = this.localFor(container.jobId);
          local.cancel = true;
        }
        this.startTask(container.jobId ?? container.id, () => this.removeJob(container, 'unknown', false));
      }
      return;
    }
    if (this.cutOff === null) this.log.warn('no heartbeat accepted for 60 s: pausing every WATT container');
    this.cutOff = 'paused';
    for (const container of ours) {
      if (container.status === 'running' && (await pauseContainer(this.run, container.id))) {
        this.log.info('container paused', { job: container.jobId ?? '' });
      }
    }
  }

  /** Pauses every running WATT container. */
  private async pauseAll(): Promise<void> {
    try {
      for (const container of await listContainers(this.run)) {
        if ((container.role === 'rental' || container.role === 'verification') && container.status === 'running') {
          if (await pauseContainer(this.run, container.id)) this.log.info('container paused', { job: container.jobId ?? '' });
        }
      }
    } catch {
      // The engine does not answer; nothing more can be done from here.
    }
  }

  /** The isolation rules, checked and repaired. While they cannot be, everything is held. */
  async checkIsolation(): Promise<void> {
    if (await isolationIntact(this.run, this.system, this.config.publicIpv4, { thorough: true })) {
      if (this.isolationBroken) this.log.info('isolation rules restored');
      this.isolationBroken = false;
      return;
    }
    this.log.warn('isolation rules were changed outside the agent; putting them back');
    if (await this.isolationReady()) {
      this.isolationBroken = false;
      return;
    }
    this.isolationBroken = true;
    await this.pauseAll();
  }

  /* ---------------------------------------------------------------------- run */

  private stopped(): boolean {
    return this.signal !== null && this.signal.aborted;
  }

  /** The job loop reads a fresh feed now rather than at the end of its long-poll. */
  private wake(): void {
    this.pollNow = true;
    this.pollAbort?.abort();
  }

  private async every(intervalMs: number, work: () => Promise<void>): Promise<void> {
    while (!this.stopped()) {
      try {
        await work();
      } catch (error: unknown) {
        this.log.error('periodic work failed', { error: messageOf(error) });
      }
      await this.pause(intervalMs);
    }
  }

  private async heartbeatLoop(): Promise<void> {
    while (!this.stopped()) {
      const began = this.now();
      try {
        if (this.needsRegistration) {
          const outcome = await this.register({ force: true });
          if (outcome.kind === 'registered') this.needsRegistration = false;
        }
        await this.heartbeat();
      } catch (error: unknown) {
        this.log.error('heartbeat failed', { error: messageOf(error) });
      }
      await this.pause(Math.max(0, this.heartbeatSeconds * 1_000 - (this.now() - began)));
    }
  }

  private async jobsLoop(): Promise<void> {
    let delay = RETRY_FIRST_MS;
    while (!this.stopped()) {
      try {
        let wait = this.jobsWaitSeconds;
        if (this.pollNow) {
          // At most one immediate read every two seconds, however often work finishes.
          await this.pause(Math.max(0, this.lastWakeMs + 2_000 - this.now()));
          this.lastWakeMs = this.now();
          this.pollNow = false;
          wait = 0;
        }
        const feed = await this.pollJobs(wait);
        if (this.stopped()) break;
        if (feed === null) {
          if (this.pollNow) continue;
          await this.pause(delay / 2 + Math.random() * (delay / 2));
          delay = Math.min(delay * 2, RETRY_MAX_MS);
          continue;
        }
        delay = RETRY_FIRST_MS;
        await this.converge(feed);
      } catch (error: unknown) {
        this.log.error('job loop failed', { error: messageOf(error) });
        await this.pause(delay);
      }
    }
  }

  /**
   * The service: install the isolation rules, register (retrying for as long as it takes),
   * then heartbeat, follow the job feed and watch for a cut-off until `signal` aborts.
   * Containers are left running on exit: a restart of the agent must not end a rental.
   */
  async runUntil(signal: AbortSignal): Promise<void> {
    this.signal = signal;
    signal.addEventListener('abort', () => this.pollAbort?.abort(), { once: true });
    try {
      await this.prepare({ isolation: true });
    } catch (error: unknown) {
      if (error instanceof IsolationError) await this.pauseAll();
      throw error;
    }
    this.log.info('agent starting', { version: AGENT_VERSION, api: this.config.apiUrl, machine: this.store.state.machineId });
    const watchdog = this.every(WATCHDOG_INTERVAL_MS, () => this.watchdog());

    let delay = RETRY_FIRST_MS;
    while (!signal.aborted) {
      const outcome = await this.register().catch((error: unknown): RegisterOutcome => {
        this.log.error('cannot take the machine inventory', { error: messageOf(error) });
        return { kind: 'unreachable', message: messageOf(error) };
      });
      if (outcome.kind === 'registered' || outcome.kind === 'unchanged') break;
      if (outcome.kind === 'refused' && outcome.code === 'host_machine_busy' && this.store.state.machineId !== null) {
        this.log.warn('the inventory changed while jobs are open; carrying on with the registered one. Drain the machine to register the change.');
        break;
      }
      const slow = outcome.kind === 'refused' && outcome.status < 500 && outcome.status !== 429;
      await this.pause(slow ? REQUIREMENTS_RETRY_MS : delay / 2 + Math.random() * (delay / 2));
      delay = Math.min(delay * 2, RETRY_MAX_MS);
    }
    await Promise.all([
      watchdog,
      this.heartbeatLoop(),
      this.jobsLoop(),
      this.every(ISOLATION_RECHECK_MS, () => this.checkIsolation()),
    ]);
    await this.idle(20_000);
    this.api.close();
    this.log.info('agent stopped; containers are left as they are');
  }
}
