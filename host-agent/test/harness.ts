/**
 * What the agent's tests stand on: fake executables on a `PATH` of their own, a fake
 * operating system, and a fake platform that answers the four agent operations with the
 * platform's own rules for sequence numbers and job states.
 *
 * The `PATH` holds the fakes and nothing else, so an agent that ran any program but the
 * ones it is meant to — the real `docker` on the test machine included — fails to find it.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Agent } from '../src/agent.ts';
import { createApiClient, type ApiClient } from '../src/api.ts';
import { parseConfig, type AgentConfig } from '../src/config.ts';
import { createRunner, type Runner } from '../src/exec.ts';
import type { AllowedImage } from '../src/image.ts';
import type { SystemFacts } from '../src/inventory.ts';
import { forwardRules, inputRules } from '../src/firewall.ts';
import { memoryLogger, type Logger } from '../src/log.ts';
import { callsPath, statePath, type Call, type FakeContainer, type FakeGpu, type FakeState } from './fakes/world.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const GIB = 1_073_741_824;

export const TEST_IMAGE: AllowedImage = {
  repository: 'registry.example/watt-rental',
  tag: 'test',
  digest: `sha256:${'ab'.repeat(32)}`,
};
export const TEST_IMAGE_REF = `${TEST_IMAGE.repository}@${TEST_IMAGE.digest}`;
export const PUBLIC_IPV4 = '45.10.20.30';
export const BOOT_ID = '6f1c2b3a-2f0e-4f7d-9e55-1d2c3b4a5f60';
export const TOKEN = `wh_${'7'.repeat(32)}`;

/* ------------------------------------------------------------------------- ids, keys */

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let counter = 0;

export function id(prefix: 'hjb' | 'hmc'): string {
  counter += 1;
  let n = counter;
  let tail = '';
  for (let i = 0; i < 26; i += 1) {
    tail = CROCKFORD[n % 32] + tail;
    n = Math.floor(n / 32);
  }
  return `${prefix}_01J${tail.slice(3)}`;
}

export function gpuUuid(n: number): string {
  const hex = n.toString(16).padStart(12, '0');
  return `GPU-5d1f0b1c-2a4d-4e6f-8a9b-${hex}`;
}

function sshString(value: string | Buffer): Buffer {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** A well-formed bare ed25519 `authorized_keys` line. */
export function keyLine(seed: number): string {
  return `ssh-ed25519 ${Buffer.concat([sshString('ssh-ed25519'), sshString(Buffer.alloc(32, seed))]).toString('base64')}`;
}

/* ------------------------------------------------------------------------- the fakes */

export function fakeGpu(n: number, overrides: Partial<FakeGpu> = {}): FakeGpu {
  return {
    index: n,
    uuid: gpuUuid(n + 1),
    name: 'Example GPU 24GB',
    memoryMib: 24_564,
    pci: `00000000:0${String(n + 1)}:00.0`,
    driver: '550.120',
    mig: '[N/A]',
    temperature: 41,
    utilization: 0,
    memoryUsedMib: 1,
    ecc: null,
    remapFailed: false,
    ...overrides,
  };
}

export type Fakes = {
  readonly dir: string;
  readonly bin: string;
  readonly run: Runner;
  read(): FakeState;
  change(edit: (state: FakeState) => void): void;
  calls(tool?: string): Call[];
  /** Every `docker <sub>` call, by subcommand. */
  docker(sub: string): Call[];
  clearCalls(): void;
  close(): void;
};

const TOOLS: Record<string, string> = {
  docker: 'docker.ts',
  'nvidia-smi': 'nvidia-smi.ts',
  'nvidia-ctk': 'nvidia-ctk.ts',
  iptables: 'iptables.ts',
  ip6tables: 'iptables.ts',
  tc: 'tc.ts',
};

export function makeFakes(initial: Partial<FakeState> = {}): Fakes {
  const dir = mkdtempSync(join(tmpdir(), 'watt-agent-fakes-'));
  const bin = join(dir, 'bin');
  const state: FakeState = {
    gpus: [fakeGpu(0)],
    cuda: '12.4',
    smiFails: false,
    apps: [],
    toolkit: '1.17.8',
    info: {
      ServerVersion: '27.3.1',
      Driver: 'overlay2',
      DriverStatus: [['Backing Filesystem', 'xfs'], ['Supports d_type', 'true']],
      DockerRootDir: dir,
      LiveRestoreEnabled: true,
      SecurityOptions: ['name=seccomp,profile=builtin', 'name=cgroupns'],
      Runtimes: { runc: {}, nvidia: {} },
    },
    images: [TEST_IMAGE_REF],
    pullable: [],
    containers: [],
    networks: [],
    runFailure: null,
    check: { mode: 'ok', memoryBytes: 25_757_220_864, scrubbedBytes: 24_696_061_952 },
    iptables: { INPUT: [], FORWARD: [], 'DOCKER-USER': [] },
    ip6tables: { INPUT: [], FORWARD: [] },
    iptablesFails: false,
    next: 0,
    ...initial,
  };
  writeFileSync(statePath(dir), JSON.stringify(state, null, 1));
  writeFileSync(callsPath(dir), '');
  // One shell wrapper per tool, each running its fake with this machine's state directory.
  mkdirSync(bin);
  for (const [tool, file] of Object.entries(TOOLS)) {
    const family = tool === 'ip6tables' ? " 'ip6tables'" : tool === 'iptables' ? " 'iptables'" : '';
    const script = `#!/bin/sh\nexec '${process.execPath}' --no-warnings '${join(HERE, 'fakes', file)}' '${dir}'${family} "$@"\n`;
    writeFileSync(join(bin, tool), script);
    chmodSync(join(bin, tool), 0o755);
  }
  const run = createRunner({ PATH: bin, DOCKER_CONFIG: join(dir, 'engine') });
  const read = (): FakeState => JSON.parse(readFileSync(statePath(dir), 'utf8')) as FakeState;
  const calls = (tool?: string): Call[] =>
    readFileSync(callsPath(dir), 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Call)
      .filter((call) => tool === undefined || call.tool === tool);
  return {
    dir,
    bin,
    run,
    read,
    change: (edit) => {
      const current = read();
      edit(current);
      writeFileSync(statePath(dir), JSON.stringify(current, null, 1));
    },
    calls,
    docker: (sub) => calls('docker').filter((call) => call.args[0] === sub),
    clearCalls: () => writeFileSync(callsPath(dir), ''),
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** A container already on the machine, as the engine would list it. */
export function existingContainer(overrides: Partial<FakeContainer> & { readonly labels: Record<string, string> }): FakeContainer {
  counter += 1;
  return {
    id: (0x5000 + counter).toString(16).padStart(64, 'e'),
    name: `watt-${overrides.labels['watt.job'] ?? 'x'}`,
    status: 'running',
    exitCode: 0,
    oomKilled: false,
    pid: 30_000 + counter,
    ip: `172.30.1.${String(counter % 250)}`,
    image: TEST_IMAGE_REF,
    publish: [],
    args: [],
    ...overrides,
  };
}

export type TestSystem = SystemFacts & { readonly sysctls: Map<string, string> };

export function fakeSystem(dir: string, overrides: Partial<SystemFacts> = {}): TestSystem {
  const sysctls = new Map<string, string>();
  return {
    arch: () => 'x86_64',
    kernel: () => '6.8.0-49-generic',
    cgroupVersion: () => 2,
    vcpus: () => 32,
    ramBytes: () => 128 * GIB,
    diskFreeBytes: () => 1_700 * GIB,
    bootId: () => BOOT_ID,
    mounts: () => [
      { point: '/', type: 'ext4', options: ['rw', 'relatime'] },
      { point: dir, type: 'xfs', options: ['rw', 'relatime', 'prjquota'] },
    ],
    writeSysctl: (key, value) => {
      sysctls.set(key, value);
      return true;
    },
    ipv6: () => true,
    ...overrides,
    sysctls,
  };
}

export function testConfig(apiUrl: string, overrides: Record<string, unknown> = {}): AgentConfig {
  return parseConfig(
    JSON.stringify({
      api_url: apiUrl,
      public_ipv4: PUBLIC_IPV4,
      ssh_port_first: 40_000,
      ssh_port_last: 40_099,
      gpus: 'all',
      reserve_vcpus: 2,
      reserve_ram_gb: 8,
      uplink_mbps: 500,
      label: 'rig in the garage',
      ...overrides,
    }),
  );
}

/* ---------------------------------------------------------------------- the platform */

export type Received = {
  readonly method: string;
  readonly path: string;
  readonly authorization: string | undefined;
  readonly userAgent: string | undefined;
  readonly body: Record<string, unknown> | null;
};

export type PlatformJob = {
  readonly entry: Record<string, unknown>;
  state: string;
  desired: 'running' | 'removed';
  containerId: string | null;
};

type Reply = { readonly status: number; readonly body: unknown };

/**
 * The platform, as far as the agent can tell: the seq rule (a `seq` not above the last
 * accepted one is `409 host_seq_stale` with `details.last_seq`) and the job transitions of
 * `docs/marketplace.md` §7.7, each refusal a `409 conflict` that names the job's state.
 */
export class FakePlatform {
  readonly server: Server;
  url = '';
  readonly received: Received[] = [];
  readonly jobs = new Map<string, PlatformJob>();
  machineId = id('hmc');
  lastSeq = 0;
  jobsVersion = 1;
  imageRef: string | null = TEST_IMAGE_REF;
  serverTime = '2026-12-01T10:00:00.000Z';
  machineState = 'online';
  registered = false;
  /** When set, answers a request before the rules above do. Return null to fall through. */
  intercept: ((request: Received) => Reply | null) | null = null;
  /** The raw job feed to send instead of the jobs above. */
  feed: unknown = null;

  constructor() {
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', () => resolve()));
    const address = this.server.address();
    if (address === null || typeof address === 'string') throw new Error('no address');
    this.url = `http://127.0.0.1:${String(address.port)}`;
    return this;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** A job the platform wants running, in the feed's shape. */
  addJob(overrides: Record<string, unknown> = {}): string {
    const jobId = typeof overrides['job_id'] === 'string' ? overrides['job_id'] : id('hjb');
    this.jobs.set(jobId, {
      entry: {
        job_id: jobId,
        kind: 'rental',
        desired_state: 'running',
        gpu_uuid: gpuUuid(1),
        ssh_port: 40_001,
        image: { ref: TEST_IMAGE_REF },
        public_keys: [keyLine(7)],
        limits: { vcpus: 8, ram_gb: 48, disk_gb: 200, shm_gb: 16, pids_count: 8192 },
        check_nonce: '4f9c2d1e8a7b6c5d4e3f2a1b0c9d8e7f',
        accept_by: '2026-12-01T10:01:00.000Z',
        running_by: '2026-12-01T10:10:00.000Z',
        ...overrides,
      },
      state: 'assigned',
      desired: 'running',
      containerId: null,
    });
    this.jobsVersion += 1;
    return jobId;
  }

  orderRemoval(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job === undefined) throw new Error(`no job ${jobId}`);
    job.desired = 'removed';
    this.jobsVersion += 1;
  }

  events(jobId?: string): Record<string, unknown>[] {
    return this.received
      .filter((request) => request.path.includes('/events') && (jobId === undefined || request.path.includes(jobId)))
      .map((request) => request.body ?? {});
  }

  eventNames(jobId?: string): string[] {
    return this.events(jobId).map((body) => String(body['event']));
  }

  heartbeats(): Record<string, unknown>[] {
    return this.received.filter((request) => request.path === '/v1/host/agent/heartbeat').map((request) => request.body ?? {});
  }

  private feedBody(): Record<string, unknown> {
    const jobs = [...this.jobs.entries()]
      .filter(([, job]) => job.state !== 'removed')
      .map(([jobId, job]) =>
        job.desired === 'removed' ? { job_id: jobId, kind: job.entry['kind'], desired_state: 'removed' } : job.entry,
      );
    return { server_time: this.serverTime, jobs_version: this.jobsVersion, jobs };
  }

  private conflict(job: PlatformJob, jobId: string): Reply {
    return {
      status: 409,
      body: { error: { code: 'conflict', message: 'not now', details: { job_id: jobId, state: job.state, desired_state: job.desired } } },
    };
  }

  private event(jobId: string, body: Record<string, unknown>): Reply {
    const job = this.jobs.get(jobId);
    if (job === undefined || job.state === 'removed') return { status: 404, body: { error: { code: 'not_found', message: 'No such job on this machine.' } } };
    const ok = (): Reply => ({ status: 200, body: { job_id: jobId, state: job.state, desired_state: job.desired } });
    switch (body['event']) {
      case 'accepted':
        if (job.state !== 'assigned' || job.desired !== 'running') return this.conflict(job, jobId);
        job.state = 'accepted';
        return ok();
      case 'check_passed': {
        if (job.state !== 'accepted' || job.desired !== 'running') return this.conflict(job, jobId);
        const check = (body['check'] ?? {}) as Record<string, unknown>;
        if (check['nonce'] !== job.entry['check_nonce'] || check['gpu_uuid'] !== job.entry['gpu_uuid']) return this.conflict(job, jobId);
        job.state = 'starting';
        return ok();
      }
      case 'check_failed':
      case 'failed':
        if (!['assigned', 'accepted', 'starting'].includes(job.state) || job.desired !== 'running') return this.conflict(job, jobId);
        job.state = 'failed';
        job.desired = 'removed';
        this.jobsVersion += 1;
        return ok();
      case 'started':
        if (job.state !== 'starting' || job.desired !== 'running') return this.conflict(job, jobId);
        if (body['ssh_port'] !== job.entry['ssh_port']) return this.conflict(job, jobId);
        job.state = 'running';
        job.containerId = String(body['container_id']);
        return ok();
      case 'exited':
        if (job.state !== 'running') return this.conflict(job, jobId);
        job.state = 'stopping';
        job.desired = 'removed';
        this.jobsVersion += 1;
        return ok();
      case 'removed':
        if (job.desired === 'running' && job.state !== 'running') return this.conflict(job, jobId);
        job.state = 'removed';
        this.jobsVersion += 1;
        return ok();
      default:
        return { status: 422, body: { error: { code: 'validation_failed', message: 'event' } } };
    }
  }

  private route(request: Received): Reply {
    const intercepted = this.intercept?.(request) ?? null;
    if (intercepted !== null) return intercepted;
    if (request.method === 'GET' && request.path.startsWith('/v1/host/agent/jobs')) {
      return { status: 200, body: this.feed ?? this.feedBody() };
    }
    const body = request.body ?? {};
    const seq = body['seq'];
    if (typeof seq !== 'number' || typeof body['boot_id'] !== 'string') {
      return { status: 422, body: { error: { code: 'validation_failed', message: 'seq and boot_id' } } };
    }
    if (seq <= this.lastSeq) {
      return { status: 409, body: { error: { code: 'host_seq_stale', message: 'stale', details: { last_seq: this.lastSeq } } } };
    }
    this.lastSeq = seq;
    if (request.path === '/v1/host/agent/register') {
      const created = !this.registered;
      this.registered = true;
      const gpus = Array.isArray(body['gpus']) ? (body['gpus'] as Record<string, unknown>[]) : [];
      return {
        status: created ? 201 : 200,
        body: {
          server_time: this.serverTime,
          machine_id: this.machineId,
          state: 'verifying',
          accepted_gpus: gpus.map((gpu) => ({ gpu_uuid: gpu['gpu_uuid'], gpu_id: 'hgp_01JE0000000000000000000001', machine_class: 'rtx4090-24' })),
          refused_gpus: [],
          heartbeat_seconds: 15,
          jobs_wait_seconds: 25,
          image: this.imageRef === null ? null : { ref: this.imageRef },
          min_agent_version: '0.1.0',
        },
      };
    }
    if (request.path === '/v1/host/agent/heartbeat') {
      return {
        status: 200,
        body: {
          server_time: this.serverTime,
          machine_state: this.machineState,
          heartbeat_seconds: 15,
          jobs_version: this.jobsVersion,
          image: this.imageRef === null ? null : { ref: this.imageRef },
          min_agent_version: '0.1.0',
        },
      };
    }
    const match = /^\/v1\/host\/agent\/jobs\/([^/]+)\/events$/.exec(request.path);
    if (request.method === 'POST' && match !== null) return this.event(match[1] ?? '', body);
    return { status: 404, body: { error: { code: 'not_found', message: 'No such resource.' } } };
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8');
    let body: Record<string, unknown> | null = null;
    if (text !== '') body = JSON.parse(text) as Record<string, unknown>;
    const received: Received = {
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      authorization: request.headers['authorization'],
      userAgent: request.headers['user-agent'],
      body,
    };
    this.received.push(received);
    const reply = this.route(received);
    const payload = JSON.stringify(reply.body);
    response.writeHead(reply.status, { 'content-type': 'application/json' });
    response.end(payload);
  }
}

/* ------------------------------------------------------------------------- an agent */

export type Rig = {
  readonly fakes: Fakes;
  readonly platform: FakePlatform;
  readonly system: TestSystem;
  readonly stateDir: string;
  readonly log: Logger & { readonly lines: string[] };
  clock: number;
  agent: Agent;
  /** A new agent on the same machine and state directory: what a restart is. */
  restart(): Agent;
  close(): Promise<void>;
};

export async function makeRig(
  options: { readonly fakes?: Partial<FakeState>; readonly config?: Record<string, unknown>; readonly images?: readonly AllowedImage[] } = {},
): Promise<Rig> {
  const fakes = makeFakes(options.fakes ?? {});
  const platform = await new FakePlatform().start();
  const system = fakeSystem(fakes.dir);
  const stateDir = join(fakes.dir, 'state');
  const log = memoryLogger();
  const config = testConfig(platform.url, options.config ?? {});
  const clients: ApiClient[] = [];
  const rig: Rig = {
    fakes,
    platform,
    system,
    stateDir,
    log,
    clock: Date.parse('2026-11-30T12:00:00.000Z'),
    agent: undefined as unknown as Agent,
    restart: () => {
      const api = createApiClient({ baseUrl: platform.url, token: TOKEN });
      clients.push(api);
      rig.agent = new Agent({
        config,
        token: TOKEN,
        stateDir,
        run: fakes.run,
        system,
        images: options.images ?? [TEST_IMAGE],
        api,
        log,
        now: () => rig.clock,
        sleep: () => Promise.resolve(),
      });
      return rig.agent;
    },
    close: async () => {
      for (const client of clients) client.close();
      await platform.close();
      fakes.close();
    },
  };
  rig.restart();
  return rig;
}

/**
 * The fake engine and firewall as the agent leaves them once its isolation rules are in:
 * what `ensureIsolation` installs, written directly, so a test about something else does
 * not pay for thirty firewall calls. The isolation tests install them the real way.
 */
export function isolationInstalled(fakes: Fakes): void {
  fakes.change((state) => {
    state.networks = [
      {
        name: 'watt',
        driver: 'bridge',
        options: { 'com.docker.network.bridge.name': 'br-watt', 'com.docker.network.bridge.enable_icc': 'false' },
        enableIPv6: false,
      },
    ];
    state.iptables['WATT-ISOLATION'] = forwardRules(PUBLIC_IPV4);
    state.iptables['WATT-INPUT'] = inputRules();
    state.iptables['DOCKER-USER'] = [['-i', 'br-watt', '-j', 'WATT-ISOLATION']];
    state.iptables['INPUT'] = [['-i', 'br-watt', '-j', 'WATT-INPUT']];
    state.ip6tables['INPUT'] = [['-i', 'br-watt', '-j', 'DROP']];
    state.ip6tables['FORWARD'] = [['-i', 'br-watt', '-j', 'DROP']];
  });
}

/**
 * Registers and heartbeats once: a machine ready for jobs. `isolation` installs the
 * firewall rules through the agent itself rather than writing them in place.
 */
export async function online(rig: Rig, options: { readonly isolation?: boolean } = {}): Promise<void> {
  if (options.isolation !== true) isolationInstalled(rig.fakes);
  await rig.agent.prepare({ isolation: options.isolation === true });
  const outcome = await rig.agent.register();
  if (outcome.kind !== 'registered' && outcome.kind !== 'unchanged') throw new Error(`registration: ${JSON.stringify(outcome)}`);
  const beat = await rig.agent.heartbeat();
  if (beat.kind !== 'ok') throw new Error(`heartbeat: ${JSON.stringify(beat)}`);
}

/** One pass of the job loop, then every task it started, to the end. */
export async function step(rig: Rig): Promise<void> {
  const feed = await rig.agent.pollJobs(0);
  if (feed === null) throw new Error('no feed');
  await rig.agent.converge(feed);
  await rig.agent.idle(60_000);
}

/** The `docker run` that started a job's container (not a check), as its argument array. */
export function runOf(fakes: Fakes, jobId: string): string[] {
  const call = fakes.docker('run').find((candidate) => candidate.args.includes(`watt-${jobId}`));
  if (call === undefined) throw new Error(`no docker run for ${jobId}`);
  return [...call.args];
}

/** Every value of a repeated flag in an argument array. */
export function flagValues(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  args.forEach((arg, i) => {
    if (arg === flag) values.push(args[i + 1] ?? '');
  });
  return values;
}
