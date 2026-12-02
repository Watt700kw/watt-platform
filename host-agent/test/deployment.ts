/**
 * One deployment, end to end, for the story suites (`story.test.ts` and the three
 * `story-*.test.ts` beside it).
 *
 * The API is `createApp` on a fresh database, listening on a loopback port; the host's and
 * the customer's requests reach it through `fetch`. The agent is the real one, built from
 * the two files a host writes, with the fake programs of `fakes/` as the only programs on
 * its `PATH`, and it talks to the API over a link the test can cut. The operator acts
 * through `scripts/host-ops.ts`. Nothing here needs a container engine, a GPU or a network
 * beyond loopback.
 *
 * Three reads of the world are scripted, as in `src/marketplace/testing.ts`: the clock, the
 * sanctions list, and what the prober reaches. The fake engine answers the last: a port
 * answers while a running container publishes it, so a container the agent pauses or
 * removes stops answering when it does.
 *
 * ## One clock
 *
 * Production runs the platform's loops on intervals and the agent's on its own timers. Here
 * the same work runs on one scripted clock, in passes five seconds apart. In each pass the
 * agent does what its loops would have done in those five seconds (the cut-off watchdog, a
 * heartbeat every fifteen, the isolation check every sixty, the job feed converged whenever
 * its long-poll would have answered), and then the platform's job runner does its own: the
 * community loops, the machine lifecycle and the money pass. The calls are the ones
 * production makes, over the same wire; the test decides only when.
 */

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer, request as forward, type ClientRequest } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { join } from 'node:path';

import { Agent, type RegisterOutcome } from '../src/agent.ts';
import { createApiClient, type ApiClient, type ApiReply } from '../src/api.ts';
import { loadConfig, loadToken } from '../src/config.ts';
import { ALLOWED_IMAGES, imageRef, type AllowedImage } from '../src/image.ts';
import { createLogger } from '../src/log.ts';
import { fakeGpu, fakeSystem, makeFakes, type Fakes, type TestSystem } from './harness.ts';
import type { FakeState } from './fakes/world.ts';

import { hostOps } from '../../scripts/host-ops.ts';
import { addressFromPrivateKey, privateKeyFromScalar, signDigest } from '../../src/auth/crypto.ts';
import { eip191Hash } from '../../src/auth/message.ts';
import { newId } from '../../src/ledger/ids.ts';
import type { Dialer } from '../../src/marketplace/context.ts';
import { createWorld, nextPublicIpv4, type World } from '../../src/marketplace/testing.ts';
import { machineClass } from '../../test/harness/catalog.ts';

/** The class the story sells, as the published catalog has it. */
export const CLASS = machineClass('rtx4090-24');
/** What the driver's query tool calls the card a host lists. */
export const GPU_MODEL = 'NVIDIA GeForce RTX 4090';
/** The image of this agent release (D-8), which the deployment must name to be run at all. */
export const IMAGE: AllowedImage = ALLOWED_IMAGES[0] as AllowedImage;
/** An SSH endpoint WATT runs, by which the prober judges itself (§10.3). */
export const CANARY = { host: 'canary.watt.example', port: 22 } as const;

const PASS_MS = 5_000;
const HEARTBEAT_MS = 15_000;
const ISOLATION_MS = 60_000;
/** The long-poll: the feed answers at once on a change, and after this without one. */
const JOBS_WAIT_MS = 25_000;

export type Reply = { readonly status: number; readonly body: unknown };

/** One request the agent made, as the wire saw it. */
export type Sent = {
  readonly method: string;
  readonly path: string;
  /** Null when no HTTP answer came back at all. */
  readonly status: number | null;
  readonly code: string | null;
  readonly atMs: number;
};

/**
 * The host's uplink to WATT: the proxy in front of the API, as the deployment's edge is,
 * appending the address the machine's requests come from to `X-Forwarded-For` — and one
 * the test can cut.
 */
export type Link = {
  readonly url: string;
  /** Every connection drops, and every new one is refused, until `restore`. */
  cut(): void;
  restore(): void;
  close(): Promise<void>;
};

export type Deployment = {
  readonly world: World;
  readonly fakes: Fakes;
  readonly system: TestSystem;
  readonly link: Link;
  /** The API itself, for the host's and the customer's own requests. */
  readonly apiUrl: string;
  /** The machine's public address, as its host declares it. */
  readonly ip: string;
  /** Where the host keeps `agent.json` and the token file, and the agent its state. */
  readonly dir: string;
  readonly sent: Sent[];
  /** Every line the agent wrote to its journal, across restarts. */
  readonly journal: string[];
  /** The agent process, or null while none is running. */
  agent: Agent | null;
  /** That process's HTTP client, closed when it ends. */
  client: ApiClient | null;
  nextHeartbeatAtMs: number;
  nextIsolationAtMs: number;
  /** The feed the agent last converged, when, and whether it was holding then. */
  converged: { version: number; atMs: number; cutOff: string | null };
  close(): Promise<void>;
};

/* ---------------------------------------------------------------------- the link */

/**
 * The link, as an HTTP proxy: each request is passed on to the API on a connection of its
 * own, with `from` appended to `X-Forwarded-For`, which is what the hosting platform's edge
 * does and what a registration is matched against (`docs/marketplace.md` §7.3).
 */
export async function openLink(targetPort: number, from: string): Promise<Link> {
  const sockets = new Set<Socket>();
  const upstream = new Set<ClientRequest>();
  let down = false;
  const server = createServer((inbound, reply) => {
    if (down) {
      inbound.socket.destroy();
      return;
    }
    const prior = inbound.headers['x-forwarded-for'];
    const headers = { ...inbound.headers, 'x-forwarded-for': [prior, from].filter((part) => part !== undefined && part !== '').join(', ') };
    const onward = forward(
      { host: '127.0.0.1', port: targetPort, method: inbound.method, path: inbound.url, headers, agent: false },
      (answer) => {
        reply.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(reply);
      },
    );
    upstream.add(onward);
    onward.on('close', () => upstream.delete(onward));
    onward.on('error', () => inbound.socket.destroy());
    inbound.pipe(onward);
  });
  server.on('connection', (socket: Socket) => {
    if (down) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  const dropAll = (): void => {
    for (const request of upstream) request.destroy();
    upstream.clear();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };
  return {
    url: `http://127.0.0.1:${String(port)}`,
    cut: () => {
      down = true;
      dropAll();
    },
    restore: () => {
      down = false;
    },
    close: () =>
      new Promise<void>((resolve) => {
        down = true;
        dropAll();
        server.close(() => resolve());
      }),
  };
}

/* -------------------------------------------------------------- the deployment */

/**
 * The deployment as a fresh one is: the market closed (D-21), invite-only for hosts and
 * customers (D-20), the agent release's image configured, one canary, the published class
 * in the catalog and no GPU model mapped to it yet. A machine with one card of that model.
 */
export async function deploy(name: string, options: { readonly startAt?: string } = {}): Promise<Deployment> {
  const ip = nextPublicIpv4();
  const fakes = makeFakes({ gpus: [fakeGpu(0, { name: GPU_MODEL })], images: [imageRef(IMAGE)] });
  /* The prober's reach is the fake engine's own answer, read under no lock: the platform's
   * passes run only once every task of the agent's has finished. */
  const dialer: Dialer = (host, port) => {
    if (host === CANARY.host && port === CANARY.port) return Promise.resolve({ ok: true });
    let state: FakeState;
    try {
      state = fakes.read();
    } catch {
      return Promise.resolve({ ok: false, detail: 'unreadable' });
    }
    const published = state.containers.filter(
      (container) => container.publish.includes(`0.0.0.0:${String(port)}:22/tcp`) && container.status !== 'exited',
    );
    if (host === ip && published.some((container) => container.status === 'running')) return Promise.resolve({ ok: true });
    return Promise.resolve({ ok: false, detail: published.length > 0 ? 'timeout' : 'connection refused' });
  };
  const world = await createWorld(name, {
    admission: { hosts: 'allowlist', customers: 'allowlist' },
    canaries: [CANARY],
    imageRef: imageRef(IMAGE),
    dialer,
    marketOpen: false,
    ...(options.startAt === undefined ? {} : { startAt: options.startAt }),
  });
  await world.pool.query(
    `INSERT INTO machine_classes
       (id, slug, display_name, memory_gb, vcpus, ram_gb, disk_gb, rate_uc_per_hour,
        provider_cost_uc_per_hour, state, sort_order, rate_updated_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'listed', $10, $11, $11)`,
    [
      newId('machineClass'),
      CLASS.slug,
      CLASS.display_name,
      CLASS.memory_gb,
      CLASS.vcpus,
      CLASS.ram_gb,
      CLASS.disk_gb,
      CLASS.rate_uc_per_hour,
      CLASS.provider_cost_uc_per_hour,
      CLASS.sort_order,
      world.nowIso(),
    ],
  );
  const port = await world.app.server.listen(0);
  const link = await openLink(port, ip);
  const journal: string[] = [];
  const deployment: Deployment = {
    world,
    fakes,
    system: fakeSystem(fakes.dir),
    link,
    apiUrl: `http://127.0.0.1:${String(port)}`,
    ip,
    dir: fakes.dir,
    sent: [],
    journal,
    agent: null,
    client: null,
    nextHeartbeatAtMs: 0,
    nextIsolationAtMs: 0,
    converged: { version: -1, atMs: 0, cutOff: null },
    close: async () => {
      stopAgent(deployment);
      await link.close();
      fakes.close();
      await world.close();
    },
  };
  return deployment;
}

/* ------------------------------------------------------------- the people */

/** A request to the API over HTTP, as a browser or a script would make it. */
export async function http(
  d: Deployment,
  method: string,
  path: string,
  options: { readonly token?: string; readonly key?: string; readonly body?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.token !== undefined) headers['authorization'] = `Bearer ${options.token}`;
  if (options.key !== undefined) headers['idempotency-key'] = options.key;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${d.apiUrl}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? null : (JSON.parse(text) as unknown) };
}

/** A fresh key for a request whose effect must happen once (`spec/ledger.md` §6.5). */
export function key(label: string): string {
  return `${label}-${newId('request').slice(-20)}`;
}

export type Wallet = { readonly address: string; readonly session: string; readonly walletId: string };

/** A wallet, from a private key the test holds. Test code only: nothing in `src/` signs. */
export function walletKey(seed: number): { readonly privateKey: Uint8Array; readonly address: string } {
  const privateKey = privateKeyFromScalar(BigInt(`0x${seed.toString(16).padStart(8, '0')}${'5a'.repeat(28)}`));
  return { privateKey, address: addressFromPrivateKey(privateKey) };
}

/** Signs in over HTTP: a nonce for the address, the statement signed, a session back. */
export async function signIn(d: Deployment, wallet: ReturnType<typeof walletKey>): Promise<Wallet> {
  const nonce = await http(d, 'POST', '/v1/auth/nonce', { body: { address: wallet.address } });
  assert.equal(nonce.status, 201, JSON.stringify(nonce.body));
  const issued = nonce.body as { nonce: string; statement: string };
  const verified = await http(d, 'POST', '/v1/auth/verify', {
    body: { nonce: issued.nonce, signature: signDigest(wallet.privateKey, eip191Hash(issued.statement)) },
  });
  assert.equal(verified.status, 201, JSON.stringify(verified.body));
  const body = verified.body as { session_token: string; wallet: { id: string } };
  return { address: wallet.address, session: body.session_token, walletId: body.wallet.id };
}

/** The operator's command line, as `node scripts/host-ops.ts …` runs it. Returns what it printed. */
export async function operator(d: Deployment, ...args: string[]): Promise<string[]> {
  const printed: string[] = [];
  const code = await hostOps(args, { pool: d.world.pool, now: () => new Date(d.world.nowMs()), print: (line) => printed.push(line) });
  assert.equal(code, 0, printed.join('\n'));
  return printed;
}

/* --------------------------------------------------------------- the agent */

/**
 * What the host does with the dashboard's install steps: `agent.json` filled in, and the
 * token written where only its owner can read it.
 */
export function installAgent(d: Deployment, token: string): void {
  writeFileSync(
    join(d.dir, 'agent.json'),
    JSON.stringify({
      api_url: d.link.url,
      public_ipv4: d.ip,
      ssh_port_first: 40_000,
      ssh_port_last: 40_015,
      gpus: 'all',
      reserve_vcpus: 2,
      reserve_ram_gb: 8,
      uplink_mbps: 500,
      label: 'rig in the garage',
    }),
  );
  writeFileSync(join(d.dir, 'token'), `${token}\n`, { mode: 0o600 });
}

function errorCode(body: unknown): string | null {
  const error = (body as { error?: { code?: unknown } } | null)?.error;
  return typeof error?.code === 'string' ? error.code : null;
}

/** The agent's own client, with every request it makes written down as the wire saw it. */
function recordingClient(d: Deployment, api: ApiClient): ApiClient {
  const note = async (method: string, path: string, send: () => Promise<ApiReply>): Promise<ApiReply> => {
    try {
      const reply = await send();
      d.sent.push({ method, path, status: reply.status, code: errorCode(reply.body), atMs: d.world.nowMs() });
      return reply;
    } catch (error: unknown) {
      d.sent.push({ method, path, status: null, code: null, atMs: d.world.nowMs() });
      throw error;
    }
  };
  return {
    get: (path, options) => note('GET', path, () => api.get(path, options)),
    post: (path, body, options) => note('POST', path, () => api.post(path, body, options)),
    close: () => api.close(),
  };
}

/**
 * `watt-agent run`, started: the files read as `main.ts` reads them, then what `runUntil`
 * does before its loops — the isolation rules put in place, the watchdog's first look, the
 * registration — and the loops' first turn at once, as they take it.
 */
export async function startAgent(d: Deployment): Promise<RegisterOutcome> {
  assert.equal(d.agent, null, 'one agent per machine');
  const config = loadConfig(join(d.dir, 'agent.json'));
  const token = loadToken(join(d.dir, 'token'));
  const client = recordingClient(d, createApiClient({ baseUrl: config.apiUrl, token }));
  const agent = new Agent({
    config,
    token,
    stateDir: join(d.dir, 'state'),
    run: d.fakes.run,
    system: d.system,
    images: ALLOWED_IMAGES,
    api: client,
    log: createLogger((line) => d.journal.push(line), { debug: true }),
    now: () => d.world.nowMs(),
    sleep: () => Promise.resolve(),
  });
  d.agent = agent;
  d.client = client;
  await agent.prepare({ isolation: true });
  await agent.watchdog();
  const outcome = await agent.register();
  d.nextHeartbeatAtMs = d.world.nowMs();
  d.nextIsolationAtMs = d.world.nowMs();
  d.converged = { version: -1, atMs: 0, cutOff: null };
  await agentTurn(d);
  return outcome;
}

/** The agent process ends: its loops stop, and every container is left as it is. */
export function stopAgent(d: Deployment): void {
  d.client?.close();
  d.client = null;
  d.agent = null;
}

/**
 * The agent's five seconds: the watchdog; a heartbeat when one is due; the isolation check
 * when it is due; and the job feed, converged whenever the long-poll would have answered —
 * at once when the version moved or the agent stopped or started holding, and every 25 s
 * without either.
 */
async function agentTurn(d: Deployment): Promise<void> {
  const agent = d.agent;
  if (agent === null) return;
  const nowMs = d.world.nowMs();
  await agent.watchdog();
  if (nowMs >= d.nextHeartbeatAtMs) {
    await agent.heartbeat();
    d.nextHeartbeatAtMs = nowMs + HEARTBEAT_MS;
  }
  if (nowMs >= d.nextIsolationAtMs) {
    await agent.checkIsolation();
    d.nextIsolationAtMs = nowMs + ISOLATION_MS;
  }
  const feed = await agent.pollJobs(0);
  if (
    feed !== null &&
    (feed.jobsVersion !== d.converged.version || nowMs - d.converged.atMs >= JOBS_WAIT_MS || agent.cutOff !== d.converged.cutOff)
  ) {
    d.converged = { version: feed.jobsVersion, atMs: nowMs, cutOff: agent.cutOff };
    await agent.converge(feed);
  }
  await agent.idle(60_000);
}

/** The platform's job runner, once: the community loops, the machine lifecycle, the money. */
async function platformTurn(d: Deployment): Promise<void> {
  await d.world.app.runMarketplaceJobsOnce();
  await d.world.app.runMachineJobsOnce(d.world.nowIso());
  await d.world.app.runJobsOnce(d.world.nowIso());
}

/** Everything that happens at this instant: the agent's turn, then the platform's. */
export async function pass(d: Deployment): Promise<void> {
  await agentTurn(d);
  await platformTurn(d);
}

/** `ms` of the deployment's life, in passes five seconds apart. */
export async function elapse(d: Deployment, ms: number): Promise<void> {
  assert.equal(ms % PASS_MS, 0, 'time moves in whole passes');
  for (let done = 0; done < ms; done += PASS_MS) {
    d.world.advance(PASS_MS);
    await pass(d);
  }
}

/** Passes until `condition` holds, for at most `limitMs`. */
export async function until(d: Deployment, what: string, condition: () => Promise<boolean>, limitMs = 300_000): Promise<number> {
  const startedMs = d.world.nowMs();
  while (!(await condition())) {
    if (d.world.nowMs() - startedMs >= limitMs) assert.fail(`${what}: not within ${String(limitMs / 1_000)} s`);
    d.world.advance(PASS_MS);
    await pass(d);
  }
  return d.world.nowMs() - startedMs;
}

/** Passes until the next one in which the agent heartbeats, and that one too. */
export async function throughNextHeartbeat(d: Deployment): Promise<number> {
  const due = d.nextHeartbeatAtMs;
  while (d.world.nowMs() < due) {
    d.world.advance(PASS_MS);
    await pass(d);
  }
  return due;
}
