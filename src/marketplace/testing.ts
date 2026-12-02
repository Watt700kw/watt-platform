/**
 * A whole deployment for the community-hosts tests, and the host agent's half of it.
 *
 * Not a mock: `createApp` on a throwaway PostgreSQL database, every request through the
 * real route table, every job pass the one the deployment runs. Three things are scripted,
 * because each is a read of the world a test must be able to choose:
 *
 *   - the clock, so a host can go silent for sixty-one seconds in no time at all;
 *   - the prober's dialer, so "this port answers from outside" is a set membership
 *     rather than a socket, and a test can make a machine unreachable;
 *   - the sanctions list, so a host can be blocked or flagged.
 *
 * `Agent` is the host agent as the platform sees it: a sequence number, a boot id and
 * the four requests. It does only what a test tells it, so a test can make it lie,
 * repeat itself or fall silent: the agent is the host's, and the host is untrusted.
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import { createApp, type App } from '../api/index.ts';
import { digest } from '../auth/sessions.ts';
import { withDatabase } from '../db/pool.ts';
import { Pool } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { int, str, strOrNull, timestampOrNull, uc } from '../ledger/rows.ts';
import { grantCredit, seedWallet, topUp } from '../ledger/testing.ts';
import { ScriptedSanctionsProvider } from '../safety/sanctions/stub-provider.ts';
import { COMMUNITY_NOTICE_VERSION, HOST_TERMS_VERSION } from './constants.ts';
import type { Admission, Dialer } from './context.ts';
import { hostTokenDigest, hostTokenPrefix, newHostTokenSecret } from './tokens.ts';

export const T0 = '2026-12-01T10:00:00.000Z';
export const IMAGE_DIGEST = `sha256:${'ab'.repeat(32)}`;
export const IMAGE_REF = `registry.example/watt-rental@${IMAGE_DIGEST}`;
/** What every agent in these tests reports, so a heartbeat is good unless a test says not. */
export const DRIVER = { version: '550.54.15', cuda_version: '12.4' } as const;
export const GPU_MEMORY_BYTES = 25_769_803_776;

export type Reply = Awaited<ReturnType<App['server']['handle']>>;

export type World = {
  readonly app: App;
  readonly pool: Pool;
  readonly sanctions: ScriptedSanctionsProvider;
  /** `ip:port` pairs the prober reaches. A port not in here does not answer. */
  readonly reachable: Set<string>;
  nowMs(): number;
  nowIso(): string;
  /** Moves the clock forward. */
  advance(ms: number): void;
  close(): Promise<void>;
};

let worlds = 0;

/**
 * A deployment with the community network switched on: its provider enabled, an image
 * configured, and admission open unless the test asks for the allowlist.
 */
export async function createWorld(
  name: string,
  options: {
    readonly admission?: Partial<Admission>;
    readonly startAt?: string;
    /** SSH endpoints WATT runs, which the prober judges itself by. Reachable from the start. */
    readonly canaries?: readonly { readonly host: string; readonly port: number }[];
    /** The image hosts run, by digest. The test image unless a test names a release's own. */
    readonly imageRef?: string;
    /**
     * What the prober reaches, when a test has a better answer than `reachable`: the host
     * agent's end-to-end suite answers from the fake engine's own containers.
     */
    readonly dialer?: Dialer;
    /** False leaves the community provider disabled, as a fresh deployment has it (D-21). */
    readonly marketOpen?: boolean;
  } = {},
): Promise<World> {
  const base = process.env['DATABASE_URL'] ?? '';
  if (base === '') throw new Error('DATABASE_URL is not set');
  worlds += 1;
  const databaseName = `watt_mkt_${name}_${String(process.pid)}_${String(worlds)}`;
  const admin = Pool.fromUrl(base, { max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${databaseName}`);
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }

  let clockMs = Date.parse(options.startAt ?? T0);
  const reachable = new Set<string>();
  for (const canary of options.canaries ?? []) reachable.add(`${canary.host}:${String(canary.port)}`);
  const sanctions = new ScriptedSanctionsProvider();
  const app = await createApp({
    databaseUrl: withDatabase(base, databaseName),
    ipSalt: 'marketplace-test-salt-0001',
    version: 'marketplace-test',
    log: () => {},
    now: () => new Date(clockMs),
    marketplace: {
      imageRef: options.imageRef ?? IMAGE_REF,
      admission: options.admission ?? { hosts: 'open', customers: 'open' },
      sanctions,
      dialer:
        options.dialer ??
        ((host, port) =>
          Promise.resolve(reachable.has(`${host}:${String(port)}`) ? { ok: true } : { ok: false, detail: 'refused' })),
      canaries: options.canaries ?? [],
    },
  });
  // D-21: created disabled, so a deployment opens the market on purpose. These tests do,
  // unless they open it the operator's way.
  if (options.marketOpen !== false) {
    await app.pool.query(`UPDATE providers SET enabled = true WHERE slug = 'community'`);
  }

  return {
    app,
    pool: app.pool,
    sanctions,
    reachable,
    nowMs: () => clockMs,
    nowIso: () => new Date(clockMs).toISOString(),
    advance: (ms) => {
      assert.ok(ms >= 0, 'the clock never runs backwards');
      clockMs += ms;
    },
    close: async () => {
      await app.close();
      const cleanup = Pool.fromUrl(base, { max: 1 });
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${databaseName}`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

/* ---------------------------------------------------------------------- requests */

export function call(
  world: World,
  method: string,
  path: string,
  options: {
    readonly token?: string;
    readonly key?: string;
    readonly body?: unknown;
    /**
     * `X-Forwarded-For` as the API receives it: the deployment's one proxy appends the
     * address the request came from, so the last entry is where it came from.
     */
    readonly forwardedFor?: string;
  } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers['authorization'] = `Bearer ${options.token}`;
  if (options.key !== undefined) headers['idempotency-key'] = options.key;
  if (options.forwardedFor !== undefined) headers['x-forwarded-for'] = options.forwardedFor;
  return world.app.server.handle({
    method,
    path,
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  });
}

/** The error code of a refusal, or the whole body when it is not one. */
export function codeOf(reply: Reply): string {
  const body = reply.body as { error?: { code?: string } } | undefined;
  return body?.error?.code ?? JSON.stringify(reply.body);
}

export function detailsOf(reply: Reply): Record<string, unknown> {
  const body = reply.body as { error?: { details?: Record<string, unknown> | null } } | undefined;
  return body?.error?.details ?? {};
}

/** A key derived from the work, as `spec/ledger.md` §6.5 asks of every caller. */
export function freshKey(label: string): string {
  return `${label}-${newId('request').slice(-20)}`;
}

/* ------------------------------------------------------------------ who is who */

export async function sessionFor(world: World, walletId: string): Promise<string> {
  const token = `st_${newId('session').slice(-26)}`;
  await world.pool.query(
    `INSERT INTO sessions (id, wallet_id, token_digest, issued_at, expires_at) VALUES ($1, $2, $3, $4, $5)`,
    [newId('session'), walletId, digest(token), world.nowIso(), new Date(world.nowMs() + 30 * 86_400_000).toISOString()],
  );
  return token;
}

export type GpuClass = {
  readonly classId: string;
  readonly slug: string;
  /** The exact driver-reported name a GPU of this class is sold by. */
  readonly modelName: string;
  readonly rateUcPerHour: number;
};

/**
 * A class of its own and the GPU model sold as it, so a test's GPUs are the only ones a
 * rental of that class can land on.
 */
export async function seedGpuClass(world: World, options: { readonly rateUcPerHour?: number } = {}): Promise<GpuClass> {
  const classId = newId('machineClass');
  const suffix = classId.slice(-6).toLowerCase();
  const rate = options.rateUcPerHour ?? 210_000;
  await world.pool.query(
    `INSERT INTO machine_classes
       (id, slug, display_name, memory_gb, vcpus, ram_gb, disk_gb, rate_uc_per_hour,
        provider_cost_uc_per_hour, state, sort_order, rate_updated_at, updated_at)
     VALUES ($1, $2, 'test gpu', 24, 8, 48, 200, $3, $4, 'listed', 0, $5, $5)`,
    [classId, `tgpu-${suffix}`, rate, Math.floor((rate * 3) / 4), world.nowIso()],
  );
  const modelName = `TEST GPU ${suffix.toUpperCase()}`;
  await world.pool.query(
    `INSERT INTO host_gpu_models (id, model_name, machine_class_id, min_memory_bytes, bench_max_ms)
     VALUES ($1, $2, $3, 24000000000, 60000)`,
    [newId('hostGpuModel'), modelName, classId],
  );
  return { classId, slug: `tgpu-${suffix}`, modelName, rateUcPerHour: rate };
}

export type HostHandle = {
  readonly walletId: string;
  readonly address: string;
  readonly session: string;
  readonly hostId: string;
  readonly payeeProviderId: string;
  /** The first host token's secret. */
  readonly token: string;
  readonly tokenId: string;
};

/** A wallet that became a host over HTTP, with one token. */
export async function makeHost(world: World): Promise<HostHandle> {
  const wallet = await seedWallet(world.pool);
  const session = await sessionFor(world, wallet.walletId);
  const created = await call(world, 'POST', '/v1/host', {
    token: session,
    key: freshKey('host'),
    body: { terms_version: HOST_TERMS_VERSION },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const hostId = str(created.body as Record<string, unknown>, 'id');
  const token = await newHostToken(world, session);
  const payee = await world.pool.one('SELECT payee_provider_id FROM hosts WHERE id = $1', [hostId]);
  assert.ok(payee !== null);
  return {
    ...wallet,
    session,
    hostId,
    payeeProviderId: str(payee, 'payee_provider_id'),
    token: token.secret,
    tokenId: token.id,
  };
}

/**
 * A host token written straight to the database, as `POST /v1/host/tokens` would write it,
 * for a test that needs many at one instant: the route itself is rate-limited.
 */
export async function seedHostToken(world: World, host: HostHandle): Promise<{ readonly id: string; readonly secret: string }> {
  const secret = newHostTokenSecret();
  const id = newId('hostToken');
  await world.pool.query(
    `INSERT INTO host_tokens (id, host_id, label, token_prefix, token_digest, created_at, updated_at)
     VALUES ($1, $2, 'seeded rig', $3, $4, $5, $5)`,
    [id, host.hostId, hostTokenPrefix(secret), hostTokenDigest(secret), world.nowIso()],
  );
  return { id, secret };
}

export async function newHostToken(world: World, session: string): Promise<{ readonly id: string; readonly secret: string }> {
  const reply = await call(world, 'POST', '/v1/host/tokens', {
    token: session,
    key: freshKey('token'),
    body: { label: 'test rig' },
  });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  const body = reply.body as { token: { id: string }; secret: string };
  return { id: body.token.id, secret: body.secret };
}

export type Customer = {
  readonly walletId: string;
  readonly address: string;
  readonly session: string;
  readonly sshKeyId: string;
};

/** A 4-byte-length-prefixed SSH wire string. */
function sshString(value: string | Buffer): Buffer {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/** A well-formed ed25519 `authorized_keys` line, with a comment a host must never see. */
export function sshKeyLine(seed: number): string {
  const blob = Buffer.concat([sshString('ssh-ed25519'), sshString(Buffer.alloc(32, seed))]);
  return `ssh-ed25519 ${blob.toString('base64')} alice@example.org`;
}

/** A customer with deposited credit, a session and an SSH key. */
export async function makeCustomer(
  world: World,
  options: { readonly depositUc?: number; readonly grantUc?: number } = {},
): Promise<Customer> {
  const wallet = await seedWallet(world.pool);
  if ((options.depositUc ?? 50_000_000) > 0) {
    await topUp(world.pool, { walletId: wallet.walletId, amountUc: options.depositUc ?? 50_000_000, occurredAt: world.nowIso() });
  }
  if (options.grantUc !== undefined) {
    await grantCredit(world.pool, { walletId: wallet.walletId, amountUc: options.grantUc, occurredAt: world.nowIso() });
  }
  const sshKeyId = newId('sshKey');
  await world.pool.query(
    `INSERT INTO ssh_keys (id, wallet_id, label, algorithm, public_key, fingerprint)
     VALUES ($1, $2, 'laptop', 'ssh-ed25519', $3, $4)`,
    [sshKeyId, wallet.walletId, sshKeyLine(7), `SHA256:${sshKeyId.slice(-20)}`],
  );
  return { ...wallet, session: await sessionFor(world, wallet.walletId), sshKeyId };
}

/** `POST /v1/instances` with `hosting: "community"` and the notice acknowledged. */
export function rentCommunity(
  world: World,
  customer: Customer,
  cls: GpuClass,
  extra: Record<string, unknown> = {},
): Promise<Reply> {
  return call(world, 'POST', '/v1/instances', {
    token: customer.session,
    key: freshKey('rent'),
    body: {
      machine_class: cls.slug,
      ssh_key_ids: [customer.sshKeyId],
      hosting: 'community',
      community_notice_version: COMMUNITY_NOTICE_VERSION,
      ...extra,
    },
  });
}

/* ------------------------------------------------------------------- the agent */

export type FeedJob = {
  readonly job_id: string;
  readonly kind: 'rental' | 'verification';
  readonly desired_state: 'running' | 'removed';
  readonly gpu_uuid?: string;
  readonly ssh_port?: number;
  readonly check_nonce?: string;
  readonly public_keys?: readonly string[];
};

export type AgentGpu = { readonly uuid: string; readonly modelName: string };

let addresses = 0;

/** A public unicast address no other agent in this process has. */
export function nextPublicIpv4(): string {
  addresses += 1;
  return `45.${String(10 + Math.floor(addresses / 250))}.${String(addresses % 250)}.${String(1 + (addresses % 200))}`;
}

export function gpuOf(cls: GpuClass): AgentGpu {
  return { uuid: `GPU-${randomBytes(8).toString('hex')}-test`, modelName: cls.modelName };
}

export class Agent {
  seq = 0;
  bootId = `boot-${randomBytes(6).toString('hex')}`;
  /** The address it declares, and by default the one its requests come from. */
  readonly ip: string;
  /** Where its requests come from, when a test makes that another address. */
  from: string;
  /** The containers this agent says it is running, by job. */
  readonly running = new Map<string, string>();
  /** Cumulative hardware faults per GPU, as the driver would count them. */
  readonly faults = new Map<string, number>();
  machineId: string | null = null;
  readonly world: World;
  token: string;
  readonly gpus: readonly AgentGpu[];

  constructor(world: World, token: string, gpus: readonly AgentGpu[], ip?: string) {
    this.world = world;
    this.token = token;
    this.gpus = gpus;
    this.ip = ip ?? nextPublicIpv4();
    this.from = this.ip;
  }

  private send(method: string, path: string, body?: unknown): Promise<Reply> {
    return call(this.world, method, path, {
      token: this.token,
      forwardedFor: this.from,
      ...(body === undefined ? {} : { body }),
    });
  }

  next(): number {
    this.seq += 1;
    return this.seq;
  }

  registration(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      seq: this.next(),
      boot_id: this.bootId,
      agent_version: '0.1.0',
      label: 'test rig',
      public_ipv4: this.ip,
      ssh_port_first: 40000,
      ssh_port_last: 40015,
      os: { arch: 'x86_64', kernel: '6.8.0-test', cgroup_version: 2 },
      engine: {
        version: '27.3.1',
        gpu_runtime: true,
        gpu_toolkit_version: '1.17.8',
        storage_quota: true,
        live_restore: true,
        userns_remap: true,
      },
      driver: { ...DRIVER },
      vcpus: 32,
      ram_gb: 128,
      disk_free_gb: 2000,
      reserve_vcpus: 2,
      reserve_ram_gb: 8,
      gpus: this.gpus.map((gpu, index) => ({
        index,
        gpu_uuid: gpu.uuid,
        model_name: gpu.modelName,
        memory_bytes: GPU_MEMORY_BYTES,
        pci_bus_id: `0000:0${String(index + 1)}:00.0`,
        mig_enabled: false,
        processes_count: 0,
      })),
      ...overrides,
    };
  }

  async register(overrides: Record<string, unknown> = {}): Promise<Reply> {
    const reply = await this.send('POST', '/v1/host/agent/register', this.registration(overrides));
    if (reply.status === 200 || reply.status === 201) {
      this.machineId = str(reply.body as Record<string, unknown>, 'machine_id');
    }
    return reply;
  }

  heartbeatBody(overrides: {
    readonly jobs?: readonly Record<string, unknown>[];
    readonly gpus?: readonly Record<string, unknown>[];
    readonly extra?: Record<string, unknown>;
  } = {}): Record<string, unknown> {
    return {
      seq: this.next(),
      boot_id: this.bootId,
      agent_version: '0.1.0',
      driver_version: DRIVER.version,
      cuda_version: DRIVER.cuda_version,
      disk_free_gb: 2000,
      images_present: [IMAGE_DIGEST],
      gpus:
        overrides.gpus ??
        this.gpus.map((gpu) => ({
          gpu_uuid: gpu.uuid,
          present: true,
          processes_count: 0,
          hardware_faults_count: this.faults.get(gpu.uuid) ?? 0,
        })),
      jobs:
        overrides.jobs ??
        [...this.running].map(([jobId, containerId]) => ({ job_id: jobId, state: 'running', container_id: containerId })),
      ...(overrides.extra ?? {}),
    };
  }

  /** The machine's whole state, as this agent believes it. */
  heartbeat(overrides: Parameters<Agent['heartbeatBody']>[0] = {}): Promise<Reply> {
    return this.send('POST', '/v1/host/agent/heartbeat', this.heartbeatBody(overrides));
  }

  async jobs(): Promise<FeedJob[]> {
    const reply = await this.send('GET', '/v1/host/agent/jobs?since_version=0&wait_seconds=0');
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
    return (reply.body as { jobs: FeedJob[] }).jobs;
  }

  event(jobId: string, body: Record<string, unknown>): Promise<Reply> {
    return this.send('POST', `/v1/host/agent/jobs/${jobId}/events`, { seq: this.next(), boot_id: this.bootId, ...body });
  }

  /** Runs a job the platform asked for, honestly: accepted, its check passed, started. */
  async start(job: FeedJob, containerId = `c-${job.job_id.slice(-8).toLowerCase()}`): Promise<void> {
    const accepted = await this.event(job.job_id, { event: 'accepted' });
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    const checked = await this.event(job.job_id, {
      event: 'check_passed',
      check: {
        nonce: job.check_nonce,
        gpu_uuid: job.gpu_uuid,
        memory_bytes: GPU_MEMORY_BYTES,
        scrubbed_bytes: GPU_MEMORY_BYTES,
        elapsed_ms: 900,
      },
    });
    assert.equal(checked.status, 200, JSON.stringify(checked.body));
    const started = await this.event(job.job_id, { event: 'started', container_id: containerId, ssh_port: job.ssh_port });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    this.running.set(job.job_id, containerId);
    this.world.reachable.add(`${this.ip}:${String(job.ssh_port)}`);
  }

  /** Removes every container the platform no longer wants, as a real agent would. */
  async converge(): Promise<void> {
    for (const job of await this.jobs()) {
      if (job.desired_state === 'removed') this.running.delete(job.job_id);
    }
    const reply = await this.heartbeat();
    assert.equal(reply.status, 200, JSON.stringify(reply.body));
  }
}

/**
 * Registers the agent's machine and takes it through its first check, so its GPUs are
 * ready and allocatable: the check job run honestly, the prober reaching its port, the
 * container removed, and two heartbeats' worth of settling.
 */
export async function bringOnline(world: World, agent: Agent): Promise<string> {
  const registered = await agent.register();
  assert.ok(registered.status === 201 || registered.status === 200, JSON.stringify(registered.body));
  for (const job of await agent.jobs()) {
    if (job.kind === 'verification' && job.desired_state === 'running') await agent.start(job);
  }
  await world.app.runMarketplaceJobsOnce();
  await agent.converge();
  world.advance(16_000);
  await world.app.runMarketplaceJobsOnce();
  const beat = await agent.heartbeat();
  assert.equal(beat.status, 200, JSON.stringify(beat.body));
  assert.ok(agent.machineId !== null);
  const gpus = await world.pool.query(`SELECT state FROM host_gpus WHERE machine_id = $1`, [agent.machineId]);
  assert.ok(gpus.rows.every((row) => str(row, 'state') === 'ready'), 'every GPU passed its first check');
  return agent.machineId;
}

/** The offers the catalog sells from, refreshed from every provider's catalog. */
export async function syncOffers(world: World): Promise<void> {
  await world.app.runMachineJobsOnce(world.nowIso());
}

/**
 * Starts the rental the platform just gave this agent and lets the platform see it: the
 * prober reaches it, and the lifecycle's poll answers the instance. The meter's zero.
 */
export async function startRental(world: World, agent: Agent, instanceId: string): Promise<string> {
  const job = (await agent.jobs()).find(
    (candidate) => candidate.kind === 'rental' && candidate.desired_state === 'running' && !agent.running.has(candidate.job_id),
  );
  assert.ok(job !== undefined, 'the platform gave this agent a rental');
  await agent.start(job);
  await world.app.runMarketplaceJobsOnce();
  await world.app.runMachineJobsOnce(world.nowIso());
  const instance = await instanceOf(world, instanceId);
  assert.equal(instance.state, 'running', JSON.stringify(instance));
  return job.job_id;
}

/** One prober pass, then a heartbeat: what every fifteen seconds of a healthy host looks like. */
export async function beat(world: World, agent: Agent, ms = 15_000): Promise<Reply> {
  world.advance(ms);
  await world.app.runMarketplaceJobsOnce();
  return agent.heartbeat();
}

/* ------------------------------------------------------------------- read-backs */

export type InstanceFacts = {
  readonly state: string;
  readonly answeredAt: string | null;
  readonly meteredSeconds: number;
  readonly chargedUc: number;
  readonly stopReason: string | null;
};

export async function instanceOf(world: World, instanceId: string): Promise<InstanceFacts> {
  const row = await world.pool.one(
    'SELECT state, answered_at, metered_seconds, charged_uc, stop_reason FROM instances WHERE id = $1',
    [instanceId],
  );
  assert.ok(row !== null, `no instance ${instanceId}`);
  return {
    state: str(row, 'state'),
    answeredAt: timestampOrNull(row, 'answered_at'),
    meteredSeconds: int(row, 'metered_seconds'),
    chargedUc: uc(row, 'charged_uc'),
    stopReason: strOrNull(row, 'stop_reason'),
  };
}

export async function jobFacts(world: World, jobId: string): Promise<Record<string, unknown>> {
  const row = await world.pool.one('SELECT * FROM host_jobs WHERE id = $1', [jobId]);
  assert.ok(row !== null, `no job ${jobId}`);
  return row;
}

/** What the ledger says the host earned on one rental: its payee's provider cost. */
export async function hostShareOn(world: World, host: HostHandle, instanceId: string): Promise<number> {
  const row = await world.pool.one(
    `SELECT COALESCE(SUM(cost_uc), 0)::bigint AS total FROM provider_cost_entries
      WHERE provider_id = $1 AND ref_type = 'instance' AND ref_id = $2`,
    [host.payeeProviderId, instanceId],
  );
  return row === null ? 0 : uc(row, 'total');
}

/** Everything accrued to the host's payee, as the ledger's postings say. */
export async function owedTo(world: World, host: HostHandle): Promise<number> {
  const row = await world.pool.one(
    `SELECT -COALESCE(SUM(amount_uc), 0)::bigint AS owed FROM ledger_postings
      WHERE account = 'provider_payable' AND account_ref = $1`,
    [host.payeeProviderId],
  );
  return row === null ? 0 : int(row, 'owed');
}
