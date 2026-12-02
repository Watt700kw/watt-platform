/**
 * The ten machine operations, over HTTP, against a real PostgreSQL.
 *
 * Requests go through `createWattServer().handle()` rather than calling the handlers,
 * because these tests are about properties of the response: a status code, a header, a
 * set of keys.
 *
 * ## Three suites of particular importance
 *
 * "nothing about the provider reaches a customer" runs over an instance row with
 * `provider_id`, `provider_instance_id`, `provider_cost_uc` and an `access` blob all
 * set, and asserts that no key or value of any response mentions them. It searches the
 * serialised JSON rather than listing excluded fields, so a column added later is
 * covered without editing the test.
 *
 * "a replay does not start a second machine" sends two `POST /v1/instances` with one
 * `Idempotency-Key`, then counts provider allocations and rows: one of each, and the
 * second response carries the first instance's id.
 *
 * "somebody else's machine is missing, not forbidden" asserts `spec/errors.md` §4 as the
 * identity of two responses rather than as the status of one.
 *
 * ## The stop suite
 *
 * `POST /v1/instances/{id}/stop` calls `stopInstance`, which reaches the meter through
 * `Meter.finalTickInTransaction(tx, …)`. `src/api/jobs.test.ts` drives the real meter
 * (`pgMeter`) through a customer stop, a stop with the start hold still in place, and an
 * out-of-balance stop. Three cases are pinned here: a machine that never answered needs
 * no meter and returns 200; one that answered, with a recording double, returns 200 and
 * passes the meter `stopReason: 'user'` at the request's instant; and one whose meter
 * refuses returns 503 with the machine destroyed and the row left `stopping`.
 */

import { test, describe, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createWattServer, type WattServer } from '../api/http.ts';
import { digest } from '../auth/sessions.ts';
import { newApiKeySecret } from '../auth/keys.ts';
import { Pool, type Queryable } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { createFixture, seedWallet, skipReason, topUp, type Fixture } from '../ledger/testing.ts';
import { operations } from '../../test/harness/contract.ts';
import { buildComputeRoutes, OFFER_FRESHNESS_MS } from './routes.ts';
import { NETWORK_STATS_TTL_MS, forgetNetworkStats } from './network.ts';
import { DEFAULT_TIERS, WATT_TOKEN_ADDRESS, type Standing } from '../token/tiers.ts';
import { computeContext, unconfiguredMeter, type ComputeContext } from './context.ts';
import { instanceAccessView, perSecondDisplay, secondsOfBalanceRemaining } from './views.ts';
import {
  advanceInstance,
  customerRefFor,
  maxCostUcPerHour,
  type FinalTickRequest,
  type FinalTickResult,
  type Meter,
} from './instances.ts';
import {
  MachineProviderUnreachable,
  type AllocationRequest,
  type AllocationResult,
  type MachineProvider,
  type MachineStatus,
  type ProviderMachine,
} from './ports.ts';

const skip = skipReason();

/** The rtx 4090's published rate, so the figures here are the landing page's figures. */
const RTX_RATE = 210_000;

const T0 = '2026-11-27T14:02:04.000Z';
/** Seven seconds later: the hero receipt's `answered_at`. */
const T_ANSWERED = '2026-11-27T14:02:11.004Z';

/* --------------------------------------------------------------- the doubles */

/**
 * A provider that answers from a script and counts what it was asked.
 *
 * A double of the `MachineProvider` port rather than a stub of an HTTP client, so the
 * tests assert about this code and not about a vendor's JSON.
 */
class FakeProvider implements MachineProvider {
  /* The slug of the seeded provider row. Offers are sold only from the provider a
   * deployment rents from, so the double must be that provider. */
  slug = 'fake';
  allocations: AllocationRequest[] = [];
  destroyed: string[] = [];
  status: MachineStatus = { state: 'provisioning', access: null, providerCostUc: null };
  unreachable = false;

  allocate(request: AllocationRequest): Promise<AllocationResult> {
    if (this.unreachable) {
      throw new MachineProviderUnreachable(this.slug, 'scripted outage');
    }
    this.allocations.push(request);
    return Promise.resolve({
      kind: 'allocated',
      providerInstanceId: `fake-${String(this.allocations.length)}`,
    });
  }

  poll(): Promise<MachineStatus> {
    return Promise.resolve(this.status);
  }

  destroy(providerInstanceId: string): Promise<void> {
    this.destroyed.push(providerInstanceId);
    return Promise.resolve();
  }

  /** What the provider says it is holding. Set by a test that exercises the reconciler. */
  listed: ProviderMachine[] = [];
  listUnreachable = false;
  listCalls = 0;

  async list(): Promise<readonly ProviderMachine[]> {
    this.listCalls += 1;
    if (this.listUnreachable) {
      throw new MachineProviderUnreachable(this.slug, 'the API did not answer');
    }
    return this.listed;
  }
}

/**
 * A meter that records the request and writes nothing.
 *
 * `stopInstance` checks after the transaction that the row is `stopped` and writes it
 * itself if the meter did not, so a recorder exercises the whole route except the tick
 * row, which `metering.test.ts` covers. What is asserted here is the request: the
 * instance, the instant and the reason.
 */
class RecordingMeter implements Meter {
  calls: FinalTickRequest[] = [];
  finalTickInTransaction(_tx: Queryable, request: FinalTickRequest): Promise<FinalTickResult> {
    this.calls.push(request);
    return Promise.resolve({
      tickSeq: 1,
      meteredSeconds: 9,
      chargedUc: 525,
      providerCostUc: 0,
      receiptIds: [],
      ledgerEntryId: null,
      replay: false,
    });
  }
}

/* -------------------------------------------------------------- the fixtures */

let fixture: Fixture;
let pool: Pool;
let server: WattServer;
let ctx: ComputeContext;
let provider: FakeProvider;
let meter: RecordingMeter;
let now = T0;

type World = {
  walletId: string;
  sessionToken: string;
  /** A key with every scope these routes ask for. */
  apiKey: string;
  /** A key with `machines:read` only, for the scope refusals. */
  readOnlyKey: string;
  providerId: string;
  rtxClassId: string;
  rtxSlug: string;
  h100Slug: string;
  sshKeyId: string;
  /** The providers' own names for the two machines, which must not reach a customer. */
  skus: string[];
};
let world: World;
/** What the chain says this wallet holds, and every address it was asked about. */
let standing: Standing;
let asked: string[];

before(async () => {
  if (skip) return;
  fixture = await createFixture('compute_routes');
  pool = fixture.pool;
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

async function seedProvider(): Promise<string> {
  const providerId = newId('provider');
  await pool.query(
    `INSERT INTO providers (id, slug, display_name, kind)
     VALUES ($1, $2, 'Fake compute', 'compute')`,
    [providerId, `fake-${providerId.slice(-8).toLowerCase()}`],
  );
  return providerId;
}

async function seedClass(args: {
  slug: string;
  displayName: string;
  memoryGb: number;
  rateUcPerHour: number;
  state?: 'listed' | 'hidden' | 'retired';
}): Promise<string> {
  const id = newId('machineClass');
  await pool.query(
    `INSERT INTO machine_classes
       (id, slug, display_name, memory_gb, vcpus, ram_gb, disk_gb,
        rate_uc_per_hour, provider_cost_uc_per_hour, state, sort_order, rate_updated_at,
        updated_at)
     VALUES ($1, $2, $3, $4, 8, 48, 200, $5, $6, $7, 0, $8, $8)`,
    [
      id,
      args.slug,
      args.displayName,
      args.memoryGb,
      args.rateUcPerHour,
      // Two thirds of the rate. It is on the row so that the suite below can prove it is
      // not on the response.
      Math.floor((args.rateUcPerHour * 2) / 3),
      args.state ?? 'listed',
      T0,
    ],
  );
  return id;
}

/**
 * One offer, with a recognisable SKU.
 *
 * The SKU is the provider's own name for the machine, which must not reach a customer.
 * It is returned so the leak suite can search responses for this exact string.
 */
async function seedOffer(args: {
  machineClassId: string;
  providerId: string;
  costUcPerHour: number;
  observedAt?: string;
  available?: boolean;
}): Promise<string> {
  const id = newId('machineOffer');
  const sku = `secret-sku-${id.slice(-8).toLowerCase()}`;
  await pool.query(
    `INSERT INTO machine_offers
       (id, machine_class_id, provider_id, provider_sku, region, available,
        available_count, provider_cost_uc_per_hour, observed_at)
     VALUES ($1, $2, $3, $4, 'eu-west', $5, 4, $6, $7)`,
    [
      id,
      args.machineClassId,
      args.providerId,
      sku,
      args.available ?? true,
      args.costUcPerHour,
      args.observedAt ?? T0,
    ],
  );
  return sku;
}

/** A 4-byte-length-prefixed SSH wire string. */
function sshString(value: string | Buffer): Buffer {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

/**
 * A well-formed ed25519 `authorized_keys` line, built rather than generated.
 *
 * An ed25519 public key is any 32 bytes as far as the wire format is concerned (RFC 8709
 * §4), so a filled buffer is structurally valid and this test needs no `ssh-keygen`.
 * `keys.test.ts` checks fingerprints against the real tool; this file only needs a line
 * the parser accepts.
 */
function anSshKeyLine(seed: number): string {
  const blob = Buffer.concat([sshString('ssh-ed25519'), sshString(Buffer.alloc(32, seed))]);
  return `ssh-ed25519 ${blob.toString('base64')} test@watt`;
}

async function seedSession(walletId: string): Promise<string> {
  const token = `st_${newId('session').slice(-26)}`;
  await pool.query(
    `INSERT INTO sessions (id, wallet_id, token_digest, issued_at, expires_at)
     VALUES ($1, $2, $3, $4, $5)`,
    [newId('session'), walletId, digest(token), T0, '2026-12-27T14:00:00.000Z'],
  );
  return token;
}

async function seedKey(walletId: string, scopes: readonly string[]): Promise<string> {
  const secret = newApiKeySecret();
  const id = newId('apiKey');
  await pool.query(
    `INSERT INTO api_keys
       (id, wallet_id, label, key_prefix, key_digest, scopes, daily_cap_uc)
     VALUES ($1, $2, 'test key', $3, $4, $5, 1000000)`,
    [id, walletId, `wk_${id.slice(-8).toLowerCase()}`, digest(secret), [...scopes].sort().join(',')],
  );
  return secret;
}

beforeEach(async () => {
  if (skip) return;
  now = T0;
  provider = new FakeProvider();
  meter = new RecordingMeter();

  /* The fixture database is shared by every test in this file, so the previous test's
   * catalog is still present. It is retired rather than truncated: `state = 'listed'` is
   * the predicate every catalog read uses and `available` is the one `watt/auto` and
   * `pickOffer` use, so turning both off hides it from all readers. Nothing is deleted,
   * so an instance seeded by an earlier test can still name its class. */
  await pool.query(`UPDATE machine_classes SET state = 'retired'`);
  await pool.query('UPDATE machine_offers SET available = false');

  const wallet = await seedWallet(pool);
  const providerId = await seedProvider();
  provider.slug = `fake-${providerId.slice(-8).toLowerCase()}`;
  const suffix = newId('machineClass').slice(-6).toLowerCase();
  const rtxSlug = `rtx4090-${suffix}`;
  const h100Slug = `h100-${suffix}`;
  const rtxClassId = await seedClass({
    slug: rtxSlug,
    displayName: 'rtx 4090',
    memoryGb: 24,
    rateUcPerHour: RTX_RATE,
  });
  const h100ClassId = await seedClass({
    slug: h100Slug,
    displayName: 'h100',
    memoryGb: 80,
    rateUcPerHour: 1_800_000,
  });
  const skus = [
    await seedOffer({ machineClassId: rtxClassId, providerId, costUcPerHour: 146_853 }),
    await seedOffer({ machineClassId: h100ClassId, providerId, costUcPerHour: 1_258_741 }),
  ];

  const sshKeyId = newId('sshKey');
  await pool.query(
    `INSERT INTO ssh_keys (id, wallet_id, label, algorithm, public_key, fingerprint)
     VALUES ($1, $2, 'laptop', 'ssh-ed25519', $3, $4)`,
    [sshKeyId, wallet.walletId, anSshKeyLine(1), `SHA256:${sshKeyId.slice(-20)}`],
  );
  await topUp(pool, { walletId: wallet.walletId, amountUc: 5_000_000 });

  world = {
    walletId: wallet.walletId,
    sessionToken: await seedSession(wallet.walletId),
    apiKey: await seedKey(wallet.walletId, [
      'machines:read',
      'machines:write',
      'ssh:read',
      'ssh:write',
    ]),
    readOnlyKey: await seedKey(wallet.walletId, ['machines:read']),
    providerId,
    rtxClassId,
    rtxSlug,
    h100Slug,
    sshKeyId,
    skus,
  };

  standing = { balanceTokens: '0', tier: null, machineLimit: 1, readAt: T0 };
  asked = [];
  ctx = computeContext({
    pool,
    ipSalt: 'compute-routes-test-salt',
    now: () => new Date(now),
    provider,
    meter,
    tiers: {
      tokenAddress: WATT_TOKEN_ADDRESS,
      tiers: DEFAULT_TIERS,
      standingOf: (address) => {
        asked.push(address);
        return Promise.resolve(standing);
      },
    },
  });
  server = createWattServer({ routes: buildComputeRoutes(ctx), now: () => new Date(now), log: () => {} });
});

/* ----------------------------------------------------------------- the client */

type Response = Awaited<ReturnType<WattServer['handle']>>;

function call(
  method: string,
  path: string,
  options: { token?: string; body?: unknown; key?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (options.token !== undefined) headers['authorization'] = `Bearer ${options.token}`;
  if (options.key !== undefined) headers['idempotency-key'] = options.key;
  return server.handle({
    method,
    path,
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  });
}

/** The error code of a refusal, or the whole body when it is not one. */
function codeOf(response: Response): string {
  const body = response.body as { error?: { code?: string } } | undefined;
  return body?.error?.code ?? JSON.stringify(response.body);
}

function session(): { token: string } {
  return { token: world.sessionToken };
}

/** Rents the rtx 4090 and returns the created instance. */
async function rent(
  overrides: Record<string, unknown> = {},
): Promise<{ response: Response; id: string }> {
  const response = await call('POST', '/v1/instances', {
    ...session(),
    key: `rent-${newId('instance')}`,
    body: { machine_class: world.rtxSlug, ssh_key_ids: [world.sshKeyId], ...overrides },
  });
  const body = response.body as { id?: string };
  return { response, id: body.id ?? '' };
}

/** Rents, then polls a provider that reports a reachable machine. The meter's zero. */
async function rentAndAnswer(): Promise<string> {
  const { id } = await rent();
  provider.status = {
    state: 'running',
    access: { host: 'gpu-77.internal', port: 2281, username: 'root' },
    providerCostUc: null,
  };
  now = T_ANSWERED;
  const advanced = await advanceInstance(
    { pool, provider, meter },
    { instanceId: id, nowIso: T_ANSWERED },
  );
  assert.equal(advanced.kind, 'answered', JSON.stringify(advanced));
  return id;
}

/* ===========================================================================
 * 1. The route set is exactly the contract's ten. No database.
 * ======================================================================== */

describe('the route set is exactly the contract', () => {
  /** The ten `operationId`s `spec/openapi.yaml` assigns to machine rental. */
  const MINE = [
    'listMachineClasses',
    'getMachineClass',
    'listInstances',
    'createInstance',
    'getInstance',
    'stopInstance',
    'getInstanceAccess',
    'listSshKeys',
    'createSshKey',
    'deleteSshKey',
    'getNetworkStats',
    'getTokenStanding',
  ] as const;

  function key(method: string, path: string): string {
    return `${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, ':$1')}`;
  }

  function served(): Set<string> {
    // The handlers never run, so the pool is never used, as in
    // `src/api/coverage.test.ts`.
    const unused = Pool.fromUrl('postgresql://unused:unused@127.0.0.1:1/unused', { max: 1 });
    const routes = buildComputeRoutes(
      computeContext({ pool: unused, ipSalt: 'coverage-salt-aaaa', now: () => new Date(T0) }),
    );
    return new Set(routes.map((route) => key(route.method, route.pattern)));
  }

  test('every one of the ten operations has a route', () => {
    const declared = operations().filter((op) =>
      (MINE as readonly string[]).includes(op.operationId),
    );
    assert.equal(declared.length, MINE.length, 'the contract no longer declares all ten');

    const routes = served();
    const missing = declared
      .filter((op) => !routes.has(key(op.method, op.path)))
      .map((op) => `${op.operationId} (${op.method} ${op.path})`);
    assert.deepEqual(missing, [], 'these operations are unserved');
  });

  test('serves nothing the contract does not declare', () => {
    /* The second check of `src/api/coverage.test.ts`, applied to this route set on its
     * own. */
    const declared = new Set(operations().map((op) => key(op.method, op.path)));
    const undeclared = [...served()].filter((route) => !declared.has(route));
    assert.deepEqual(undeclared, [], 'a route serving no operation');
  });

  test('the catalog paths are /v1/machines and /v1/machines/{slug}', () => {
    // Pinned so that the paths match `spec/openapi.yaml`. Any other spelling would be two
    // orphan operations and two undeclared routes.
    const routes = served();
    assert.ok(routes.has('GET /v1/machines'));
    assert.ok(routes.has('GET /v1/machines/:slug'));
    assert.equal(routes.has('GET /v1/machine-classes'), false);
  });
});

/* ===========================================================================
 * 2. The views, which need no server.
 * ======================================================================== */

describe('the per-second display string is the published one', () => {
  /**
   * The six figures from the test harness's catalog fixture, the same file
   * `test/harness/site.ts` compares the landing page against.
   *
   * Read at run time rather than copied, so this cannot pass against figures that have
   * since changed.
   */
  const fixtureClasses = JSON.parse(
    readFileSync(new URL('../../test/harness/fixtures/catalog.json', import.meta.url), 'utf8'),
  ) as { machine_classes: { slug: string; rate_uc_per_hour: number; rate_uc_per_second_display: string }[] };

  test('every class in the catalog fixture', () => {
    assert.ok(fixtureClasses.machine_classes.length >= 6, 'the fixture lost its classes');
    for (const machineClass of fixtureClasses.machine_classes) {
      assert.equal(
        perSecondDisplay(machineClass.rate_uc_per_hour),
        machineClass.rate_uc_per_second_display,
        machineClass.slug,
      );
    }
  });

  test('seven places always, trailing zeroes included', () => {
    // `0.0002` would read as a different price from `0.0002000` on a table whose other
    // rows have seven places, and `site.ts` compares the string.
    assert.equal(perSecondDisplay(720_000), '0.0002000');
    assert.equal(perSecondDisplay(1_800_000), '0.0005000');
  });

  test('truncated, never rounded up: the printed price never exceeds the charge', () => {
    // 199999/3600 = 55.555… uc/s = $0.00005555…, and the seventh place is 5 with more
    // behind it. Rounding would print 0.0000556, a price higher than the charge.
    assert.equal(perSecondDisplay(199_999), '0.0000555');
  });

  test('a rate above a dollar an hour still has an integer part', () => {
    // $3600/hour is a cent a second. Nothing in the catalog is near this, but it
    // exercises `padStart` on a 7-digit fraction.
    assert.equal(perSecondDisplay(3_600_000_000), '1.0000000');
  });
});

describe('the runway quote', () => {
  test('is the same arithmetic charge.ts uses for the low-balance warning', () => {
    // `Math.floor(available * 3600 / rate)`, so the field and the `balance.low` event
    // report the same number.
    assert.equal(secondsOfBalanceRemaining(RTX_RATE, 60_000), 1028);
    assert.equal(Math.floor((60_000 * 3600) / RTX_RATE), 1028);
  });

  test('truncates, so the quote is never longer than the machine can run', () => {
    assert.equal(secondsOfBalanceRemaining(RTX_RATE, 59), 1);
    assert.equal(secondsOfBalanceRemaining(RTX_RATE, 58), 0);
  });
});

describe('the ssh command line', () => {
  test('carries the port even when it is 22', () => {
    const view = instanceAccessView({ ssh: { host: 'h', port: 22, user: 'root' } });
    assert.equal(view.ssh.command, 'ssh -p 22 root@h');
  });

  test('does not disable host key checking', () => {
    const view = instanceAccessView({ ssh: { host: 'gpu-77.internal', port: 2281, user: 'root' } });
    assert.equal(view.ssh.command, 'ssh -p 2281 root@gpu-77.internal');
    assert.doesNotMatch(view.ssh.command, /StrictHostKeyChecking|UserKnownHostsFile/);
  });
});

/* ===========================================================================
 * 3. The catalog.
 * ======================================================================== */

describe('GET /v1/machines', { skip }, () => {
  test('is open, and answers cheapest first', async () => {
    const response = await call('GET', '/v1/machines');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as { data: { slug: string; rate_uc_per_hour: number }[] };
    const rates = body.data.map((row) => row.rate_uc_per_hour);
    assert.deepEqual(rates, [...rates].sort((a, b) => a - b), 'not cheapest first');
    assert.equal(body.data[0]?.slug, world.rtxSlug);
  });

  test('serves every field the contract requires and no provider cost', async () => {
    const response = await call('GET', '/v1/machines');
    const body = response.body as { data: Record<string, unknown>[] };
    const row = body.data.find((entry) => entry['slug'] === world.rtxSlug);
    assert.ok(row !== undefined);
    assert.deepEqual(Object.keys(row).toSorted(), [
      'availability_observed_at',
      'available',
      'community_availability_observed_at',
      'community_available',
      'community_available_count',
      'disk_gb',
      'display_name',
      'memory_gb',
      'ram_gb',
      'rate_uc_per_hour',
      'rate_uc_per_second_display',
      'slug',
      'updated_at',
      'vcpus',
    ]);
    assert.equal(row['rate_uc_per_hour'], RTX_RATE);
    assert.equal(row['rate_uc_per_second_display'], '0.0000583');
    assert.equal(row['available'], true);
    /* Available, so it was observed recently, and the response says when. */
    const observed = Date.parse(String(row['availability_observed_at']));
    assert.ok(Number.isFinite(observed), `availability_observed_at is ${String(row['availability_observed_at'])}`);
  });

  test('an offer not re-observed for ten minutes is not available', async () => {
    /* `MachineClass.available` is computed so that a dead catalog sync shows nothing
     * available rather than selling capacity that is gone. */
    const stale = new Date(Date.parse(T0) - OFFER_FRESHNESS_MS - 1_000).toISOString();
    await pool.query('UPDATE machine_offers SET observed_at = $1', [stale]);

    const response = await call('GET', '/v1/machines');
    const body = response.body as { data: { available: boolean }[] };
    assert.equal(
      body.data.every((row) => row.available === false),
      true,
      'a ten-minute-old observation still counted as capacity',
    );

    const filtered = await call('GET', '/v1/machines?available_only=true');
    assert.deepEqual((filtered.body as { data: unknown[] }).data, []);
  });

  test('min_memory_gb filters, and a non-integer is refused rather than defaulted', async () => {
    const filtered = await call('GET', `/v1/machines?min_memory_gb=48`);
    const slugs = (filtered.body as { data: { slug: string }[] }).data.map((row) => row.slug);
    assert.deepEqual(slugs, [world.h100Slug]);

    const bad = await call('GET', '/v1/machines?min_memory_gb=24.5');
    assert.equal(bad.status, 422);
    assert.equal(codeOf(bad), 'validation_failed');
  });

  test('a hidden or retired class is not in the catalog', async () => {
    await pool.query(`UPDATE machine_classes SET state = 'hidden' WHERE id = $1`, [
      world.rtxClassId,
    ]);
    const slugs = ((await call('GET', '/v1/machines')).body as { data: { slug: string }[] }).data.map(
      (row) => row.slug,
    );
    assert.equal(slugs.includes(world.rtxSlug), false);
  });
});

describe('GET /v1/machines/{slug}', { skip }, () => {
  test('serves one class', async () => {
    const response = await call('GET', `/v1/machines/${world.rtxSlug}`);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal((response.body as { display_name: string }).display_name, 'rtx 4090');
  });

  test('an unknown, hidden or malformed slug gets the same answer', async () => {
    for (const slug of ['h200-141', 'NOT A SLUG', '../../etc/passwd']) {
      const response = await call('GET', `/v1/machines/${encodeURIComponent(slug)}`);
      assert.equal(response.status, 404, `${slug}: ${JSON.stringify(response.body)}`);
      assert.equal(codeOf(response), 'machine_class_unknown', slug);
    }

    await pool.query(`UPDATE machine_classes SET state = 'retired' WHERE id = $1`, [
      world.rtxClassId,
    ]);
    const retired = await call('GET', `/v1/machines/${world.rtxSlug}`);
    assert.equal(codeOf(retired), 'machine_class_unknown', 'a retired class is a tombstone');
  });
});

describe('GET /v1/public/network', { skip }, () => {
  type Stats = {
    machines_running: number;
    machines_started: number;
    seconds_metered: number;
    wallets: number;
    gpu_types: number;
    gpu_types_available: number;
    as_of: string;
  };

  /* The fixture database is shared, so every count is read as a difference. */
  async function stats(): Promise<Stats> {
    forgetNetworkStats(pool);
    const response = await call('GET', '/v1/public/network');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body as Stats;
  }

  test('is open, and serves exactly the fields the contract names', async () => {
    const body = await stats();
    assert.deepEqual(Object.keys(body).toSorted(), [
      'as_of',
      'gpu_types',
      'gpu_types_available',
      'machines_running',
      'machines_started',
      'seconds_metered',
      'wallets',
    ]);
    assert.equal(body.gpu_types, 2);
    assert.equal(body.gpu_types_available, 2);
    assert.equal(body.as_of, T0);
  });

  test('a machine counts once it answers, and not before', async () => {
    const before = await stats();
    const { id } = await rent();
    const requested = await stats();
    assert.equal(requested.machines_started, before.machines_started);
    assert.equal(requested.machines_running, before.machines_running);

    provider.status = {
      state: 'running',
      access: { host: 'gpu-77.internal', port: 2281, username: 'root' },
      providerCostUc: null,
    };
    now = T_ANSWERED;
    await advanceInstance({ pool, provider, meter }, { instanceId: id, nowIso: T_ANSWERED });
    const answered = await stats();
    assert.equal(answered.machines_started, before.machines_started + 1);
    assert.equal(answered.machines_running, before.machines_running + 1);

    await pool.query(`UPDATE instances SET metered_seconds = 90 WHERE id = $1`, [id]);
    assert.equal((await stats()).seconds_metered, answered.seconds_metered + 90);
  });

  test('capacity not observed for ten minutes is not available', async () => {
    const stale = new Date(Date.parse(T0) - OFFER_FRESHNESS_MS - 1_000).toISOString();
    await pool.query('UPDATE machine_offers SET observed_at = $1', [stale]);
    const body = await stats();
    assert.equal(body.gpu_types, 2);
    assert.equal(body.gpu_types_available, 0);
  });

  test('one answer is served for thirty seconds, then read again', async () => {
    const first = await stats();
    await seedWallet(pool);
    const kept = (await call('GET', '/v1/public/network')).body as Stats;
    assert.equal(kept.wallets, first.wallets, 'the snapshot was not kept');

    now = new Date(Date.parse(T0) + NETWORK_STATS_TTL_MS).toISOString();
    const fresh = (await call('GET', '/v1/public/network')).body as Stats;
    assert.equal(fresh.wallets, first.wallets + 1);
    assert.equal(fresh.as_of, now);
  });

  test('carries no amount of money, no wallet and no address', async () => {
    await rentAndAnswer();
    const text = JSON.stringify(await stats());
    assert.equal(/_uc|0x[0-9a-f]{6}|wal_|ins_|internal/.test(text), false, text);
  });
});

describe('GET /v1/token and the machines a tier allows', { skip }, () => {
  const SILVER: Standing = {
    balanceTokens: '750000',
    tier: DEFAULT_TIERS[1]!,
    machineLimit: 3,
    readAt: T0,
  };

  test('needs a credential', async () => {
    const response = await call('GET', '/v1/token');
    assert.equal(response.status, 401);
  });

  test('a wallet with no tokens: no tier, one machine, and the whole table', async () => {
    const response = await call('GET', '/v1/token', session());
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body, {
      enabled: true,
      token: { symbol: 'WATT', address: WATT_TOKEN_ADDRESS, chain_id: 4663 },
      balance_tokens: '0',
      tier: null,
      machine_limit: 1,
      read_at: T0,
      tiers: [
        { name: 'bronze', min_tokens: 100_000, machine_limit: 2 },
        { name: 'silver', min_tokens: 500_000, machine_limit: 3 },
        { name: 'gold', min_tokens: 2_000_000, machine_limit: 5 },
      ],
    });
  });

  test('the balance asked for is the signed-in wallet’s own address', async () => {
    await call('GET', '/v1/token', session());
    const row = await pool.one('SELECT address FROM wallets WHERE id = $1', [world.walletId]);
    assert.deepEqual(asked, [String(row?.['address'])]);
  });

  test('a holder is told its tier, and may start that many machines and no more', async () => {
    standing = SILVER;
    const told = (await call('GET', '/v1/token', session())).body as { tier: string; machine_limit: number };
    assert.equal(told.tier, 'silver');
    assert.equal(told.machine_limit, 3);

    for (const minute of [3, 4, 5]) {
      now = `2026-11-27T14:0${String(minute)}:00.000Z`;
      const { response } = await rent();
      assert.equal(response.status, 201, JSON.stringify(response.body));
    }
    now = '2026-11-27T14:06:00.000Z';
    const fourth = await rent();
    assert.equal(codeOf(fourth.response), 'instance_limit_reached');
    const details = (fourth.response.body as { error: { details: { limit: number; charged_uc: number } } }).error.details;
    assert.equal(details.limit, 3);
    assert.equal(details.charged_uc, 0);
  });

  test('the tier is read when the machine is asked for: a wallet that sold starts no more', async () => {
    standing = SILVER;
    assert.equal((await rent()).response.status, 201);
    standing = { balanceTokens: '0', tier: null, machineLimit: 1, readAt: T0 };
    now = '2026-11-27T14:03:00.000Z';
    assert.equal(codeOf((await rent()).response), 'instance_limit_reached');
    const list = (await call('GET', '/v1/instances', session())).body as { data: { state: string }[] };
    assert.equal(list.data.filter((row) => row.state === 'provisioning').length, 1, 'the machine it had is untouched');
  });

  test('a deployment with no tiers says so, and every wallet has one machine', async () => {
    const plain = createWattServer({
      routes: buildComputeRoutes(
        computeContext({ pool, ipSalt: 'compute-routes-test-salt', now: () => new Date(now), provider, meter }),
      ),
      now: () => new Date(now),
      log: () => {},
    });
    const response = await plain.handle({
      method: 'GET',
      path: '/v1/token',
      headers: { authorization: `Bearer ${world.sessionToken}` },
    });
    assert.deepEqual(response.body, {
      enabled: false,
      token: { symbol: 'WATT', address: WATT_TOKEN_ADDRESS, chain_id: 4663 },
      balance_tokens: null,
      tier: null,
      machine_limit: 1,
      read_at: null,
      tiers: [],
    });
  });
});

/* ===========================================================================
 * 4. Credentials and scopes.
 * ======================================================================== */

describe('who may call what', { skip }, () => {
  test('no credential is 401 on every rental route, and never a 402', async () => {
    /* There is no x402 on machine rental, because a per-second meter has no up-front
     * price to put in a challenge. Unlike `POST /v1/outputs`, the anonymous answer is a
     * plain 401. */
    for (const [method, path] of [
      ['GET', '/v1/instances'],
      ['POST', '/v1/instances'],
      ['GET', '/v1/instances/ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC'],
      ['POST', '/v1/instances/ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC/stop'],
      ['GET', '/v1/instances/ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC/access'],
      ['GET', '/v1/ssh-keys'],
      ['POST', '/v1/ssh-keys'],
      ['DELETE', '/v1/ssh-keys/ssh_01JDPQ7W8Z4X0V9M3K2YT6B5AC'],
    ] as const) {
      const response = await call(method, path, { key: 'anon-key-00000000' });
      assert.equal(response.status, 401, `${method} ${path}: ${JSON.stringify(response.body)}`);
      assert.equal(codeOf(response), 'unauthenticated', `${method} ${path}`);
      assert.equal(response.headers['www-authenticate'], undefined, `${method} ${path}`);
    }
  });

  test('a key is refused for the scope it lacks, and before the idempotency key', async () => {
    /* A replay is served before the handler runs, so a credential that may not do the
     * work must be refused before the claim is looked up. Sending no idempotency key
     * and still receiving the scope refusal shows that order. */
    const response = await call('POST', '/v1/instances', {
      token: world.readOnlyKey,
      body: { machine_class: world.rtxSlug, ssh_key_ids: [world.sshKeyId] },
    });
    assert.equal(response.status, 403, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'api_key_scope_insufficient');
    assert.equal(
      (response.body as { error: { details: { required_scope: string } } }).error.details
        .required_scope,
      'machines:write',
    );
  });

  test('a session needs no scopes at all', async () => {
    const response = await call('GET', '/v1/instances', session());
    assert.equal(response.status, 200, JSON.stringify(response.body));
  });

  test('a key with the scope is accepted like a session', async () => {
    const response = await call('GET', '/v1/instances', { token: world.apiKey });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  });
});

/* ===========================================================================
 * 5. POST /v1/instances.
 * ======================================================================== */

describe('POST /v1/instances', { skip }, () => {
  test('rents a machine and answers 201 with the contract’s shape', async () => {
    const { response, id } = await rent();
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const body = response.body as Record<string, unknown>;
    assert.equal(body['state'], 'provisioning');
    assert.equal(body['machine_class'], world.rtxSlug);
    assert.equal(body['display_name'], 'rtx 4090');
    assert.equal(body['rate_uc_per_hour'], RTX_RATE);
    assert.equal(body['answered_at'], null, 'the meter has not started');
    assert.equal(body['metered_seconds'], 0);
    assert.equal(body['charged_uc'], 0);
    assert.equal(body['attempt_count'], 1);
    assert.match(id, /^ins_/);

    // The provider was asked once, with the customer's key injected at allocation.
    assert.equal(provider.allocations.length, 1);
    assert.deepEqual(provider.allocations[0]?.publicKeys, [anSshKeyLine(1)]);
  });

  test("asks with a price ceiling and the deployment's opaque tag for the wallet", async () => {
    /* The route holds the secret; `createInstance` sends no tag without it. */
    await rent();
    const asked = provider.allocations[0];
    assert.equal(asked?.maxCostUcPerHour, maxCostUcPerHour(RTX_RATE));
    assert.equal(asked?.customerRef, customerRefFor(world.walletId, 'compute-routes-test-salt'));
  });

  test('requires an Idempotency-Key and names the missing header', async () => {
    const response = await server.handle({
      method: 'POST',
      path: '/v1/instances',
      headers: { authorization: `Bearer ${world.sessionToken}` },
      body: { machine_class: world.rtxSlug, ssh_key_ids: [world.sshKeyId] },
    });
    assert.equal(response.status, 400, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'idempotency_key_required');
    assert.equal(provider.allocations.length, 0, 'nothing was allocated');
  });

  test('a replay does not start a second machine', async () => {
    const key = `one-rental-${newId('instance')}`;
    const body = { machine_class: world.rtxSlug, ssh_key_ids: [world.sshKeyId] };

    const first = await call('POST', '/v1/instances', { ...session(), key, body });
    const second = await call('POST', '/v1/instances', { ...session(), key, body });

    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(
      (second.body as { id: string }).id,
      (first.body as { id: string }).id,
      'the replay returned a different machine',
    );
    assert.equal(second.headers['idempotent-replay'], 'true');
    assert.equal(second.raw, first.raw, '§6.4: the stored bytes, not a re-serialisation');

    assert.equal(provider.allocations.length, 1, 'the provider was asked twice');
    const rows = await pool.query('SELECT id FROM instances WHERE wallet_id = $1', [
      world.walletId,
    ]);
    assert.equal(rows.rows.length, 1, 'two rows for one request');
  });

  test('a client that regenerates its key is still refused, by the index', async () => {
    /* §6.1 warns that a key regenerated per retry provides no protection. The partial
     * unique index over the five live states is what stops the second machine. */
    const first = await rent();
    assert.equal(first.response.status, 201);
    const second = await rent();
    assert.equal(second.response.status, 409, JSON.stringify(second.response.body));
    assert.equal(codeOf(second.response), 'instance_limit_reached');
    assert.equal(
      (second.response.body as { error: { details: { charged_uc: number } } }).error.details
        .charged_uc,
      0,
    );
  });

  test('renting with no key named is ssh_key_required, not a generic 422', async () => {
    for (const body of [
      { machine_class: world.rtxSlug },
      { machine_class: world.rtxSlug, ssh_key_ids: [] },
    ]) {
      const response = await call('POST', '/v1/instances', {
        ...session(),
        key: `nokey-${newId('instance')}`,
        body,
      });
      assert.equal(response.status, 422, JSON.stringify(response.body));
      assert.equal(codeOf(response), 'ssh_key_required');
    }
  });

  test('naming a class and asking for auto at once is refused, not resolved', async () => {
    const response = await call('POST', '/v1/instances', {
      ...session(),
      key: `both-${newId('instance')}`,
      body: {
        machine_class: world.h100Slug,
        auto: true,
        min_memory_gb: 24,
        ssh_key_ids: [world.sshKeyId],
      },
    });
    assert.equal(response.status, 422, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'validation_failed');
    assert.equal(provider.allocations.length, 0, 'a machine was rented from an ambiguous ask');
  });

  test('watt/auto takes the cheapest class that fits', async () => {
    const response = await call('POST', '/v1/instances', {
      ...session(),
      key: `auto-${newId('instance')}`,
      body: { auto: true, min_memory_gb: 48, ssh_key_ids: [world.sshKeyId] },
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    assert.equal((response.body as { machine_class: string }).machine_class, world.h100Slug);
  });

  test('somebody else’s ssh key id comes back missing, not forbidden', async () => {
    const stranger = await seedWallet(pool);
    const strangerKeyId = newId('sshKey');
    await pool.query(
      `INSERT INTO ssh_keys (id, wallet_id, label, algorithm, public_key, fingerprint)
       VALUES ($1, $2, 'theirs', 'ssh-ed25519', $3, $4)`,
      [strangerKeyId, stranger.walletId, anSshKeyLine(2), `SHA256:${strangerKeyId.slice(-20)}`],
    );

    const response = await call('POST', '/v1/instances', {
      ...session(),
      key: `theirs-${newId('instance')}`,
      body: { machine_class: world.rtxSlug, ssh_key_ids: [strangerKeyId] },
    });
    assert.equal(response.status, 404, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'not_found');
  });

  test('a frozen wallet may not rent', async () => {
    await pool.query(`UPDATE wallets SET status = 'frozen', frozen_at = $2 WHERE id = $1`, [
      world.walletId,
      T0,
    ]);
    const response = await call('POST', '/v1/instances', {
      ...session(),
      key: `frozen-${newId('instance')}`,
      body: { machine_class: world.rtxSlug, ssh_key_ids: [world.sshKeyId] },
    });
    assert.equal(response.status, 403, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'wallet_frozen');
    assert.equal(provider.allocations.length, 0);
  });

  test('a deployment with no provider configured refuses with 503 and charges nothing', async () => {
    /* `context.ts`'s default. With no provider configured, the answer is that the
     * dependency is missing: not a 404 on an endpoint that exists, and not a 201. */
    const bare = computeContext({
      pool,
      ipSalt: 'compute-routes-test-salt',
      now: () => new Date(now),
      meter,
    });
    const bareServer = createWattServer({
      routes: buildComputeRoutes(bare),
      now: () => new Date(now),
      log: () => {},
    });
    const response = await bareServer.handle({
      method: 'POST',
      path: '/v1/instances',
      headers: {
        authorization: `Bearer ${world.sessionToken}`,
        'idempotency-key': `bare-${newId('instance')}`,
      },
      body: { machine_class: world.rtxSlug, ssh_key_ids: [world.sshKeyId] },
    });
    assert.equal(response.status, 503, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'provider_unavailable');
    assert.equal(
      (response.body as { error: { details: { charged_uc: number } } }).error.details.charged_uc,
      0,
    );
    // The hold was released and the row is terminal, so the wallet may try again at once.
    const held = await pool.one('SELECT held_uc FROM balances WHERE wallet_id = $1', [
      world.walletId,
    ]);
    assert.equal(held?.['held_uc'], 0);
  });
});

/* ===========================================================================
 * 6. The reads, and the provider secret.
 * ======================================================================== */

describe('nothing about the provider reaches a customer', { skip }, () => {
  /**
   * The subject is the serialised response, not a list of fields.
   *
   * Asserting `body.provider_id === undefined` would say nothing about
   * `provider_instance_id`, `provider_cost_uc`, or a column added later. The row below
   * has a provider id, a provider handle, a provider cost and an SKU, and the JSON of
   * every response is searched for those values.
   */
  async function assertNoLeak(response: Response, label: string): Promise<void> {
    const serialised = response.raw;
    for (const secret of [world.providerId, 'fake-1', ...world.skus, '146853', '140000']) {
      assert.equal(
        serialised.includes(secret),
        false,
        `${label} leaked ${secret}: ${serialised}`,
      );
    }
    assert.doesNotMatch(serialised, /provider/i, `${label} mentions a provider`);
  }

  beforeEach(async () => {
    if (skip) return;
    await pool.query(
      `UPDATE instances SET provider_cost_uc = 140000 WHERE wallet_id = $1`,
      [world.walletId],
    );
  });

  test('not from the catalog, which is unauthenticated', async () => {
    await assertNoLeak(await call('GET', '/v1/machines'), 'GET /v1/machines');
    await assertNoLeak(
      await call('GET', `/v1/machines/${world.rtxSlug}`),
      'GET /v1/machines/{slug}',
    );
  });

  test('not from an instance, a list of instances, or its access details', async () => {
    const id = await rentAndAnswer();
    await pool.query('UPDATE instances SET provider_cost_uc = 140000 WHERE id = $1', [id]);

    await assertNoLeak(await call('GET', '/v1/instances', session()), 'GET /v1/instances');
    await assertNoLeak(await call('GET', `/v1/instances/${id}`, session()), 'GET /v1/instances/{id}');
    await assertNoLeak(
      await call('GET', `/v1/instances/${id}/access`, session()),
      'GET /v1/instances/{id}/access',
    );
  });

  test('not from the 201 that created it', async () => {
    const { response } = await rent();
    await assertNoLeak(response, 'POST /v1/instances');
  });
});

describe('GET /v1/instances and GET /v1/instances/{id}', { skip }, () => {
  test('serves exactly the contract’s fields', async () => {
    const id = await rent();
    const response = await call('GET', `/v1/instances/${id.id}`, session());
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(Object.keys(response.body as Record<string, unknown>).toSorted(), [
      'answered_at',
      'attempt_count',
      'charged_uc',
      'display_name',
      'hosting',
      'id',
      'machine_class',
      'metered_seconds',
      'notebook_url',
      'rate_uc_per_hour',
      'requested_at',
      'seconds_of_balance_remaining',
      'state',
      'stop_reason',
      'stopped_at',
    ]);
  });

  test('quotes runway from the spendable balance, not the gross one', async () => {
    const id = await rentAndAnswer();
    const response = await call('GET', `/v1/instances/${id}`, session());
    const body = response.body as { seconds_of_balance_remaining: number };

    const balance = await pool.one(
      'SELECT balance_uc, held_uc FROM balances WHERE wallet_id = $1',
      [world.walletId],
    );
    const availableUc = Number(balance?.['balance_uc']) - Number(balance?.['held_uc']);
    assert.equal(body.seconds_of_balance_remaining, Math.floor((availableUc * 3600) / RTX_RATE));
    assert.ok(
      body.seconds_of_balance_remaining < Math.floor((Number(balance?.['balance_uc']) * 3600) / RTX_RATE),
      'the start hold was counted as spendable',
    );
  });

  test('the list is newest first, filters by state, and refuses a state that is not one', async () => {
    const first = await rent();
    await call('POST', `/v1/instances/${first.id}/stop`, {
      ...session(),
      key: `stop-${first.id}`,
    });
    const second = await rent();

    const listed = await call('GET', '/v1/instances', session());
    const ids = (listed.body as { data: { id: string }[] }).data.map((row) => row.id);
    assert.deepEqual(ids, [second.id, first.id], 'not newest first');
    assert.deepEqual((listed.body as { page: unknown }).page, {
      next_cursor: null,
      has_more: false,
    });

    const running = await call('GET', '/v1/instances?state=provisioning', session());
    assert.deepEqual(
      (running.body as { data: { id: string }[] }).data.map((row) => row.id),
      [second.id],
    );

    const bad = await call('GET', '/v1/instances?state=melting', session());
    assert.equal(bad.status, 422, JSON.stringify(bad.body));
    assert.equal(codeOf(bad), 'validation_failed');
  });

  test('a stopped machine quotes no runway', async () => {
    const { id } = await rent();
    await call('POST', `/v1/instances/${id}/stop`, { ...session(), key: `stop-${id}` });
    const response = await call('GET', `/v1/instances/${id}`, session());
    assert.equal((response.body as { state: string }).state, 'stopped');
    assert.equal((response.body as { seconds_of_balance_remaining: null }).seconds_of_balance_remaining, null);
  });
});

/* ===========================================================================
 * 7. getInstanceAccess — the one that must not leak existence.
 * ======================================================================== */

describe('GET /v1/instances/{id}/access', { skip }, () => {
  test('serves the connection details once the machine has answered', async () => {
    const id = await rentAndAnswer();
    const response = await call('GET', `/v1/instances/${id}/access`, session());
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(response.body, {
      ssh: {
        host: 'gpu-77.internal',
        port: 2281,
        user: 'root',
        command: 'ssh -p 2281 root@gpu-77.internal',
      },
    });
  });

  test('before it answers, it is not ready and says which state it is in', async () => {
    const { id } = await rent();
    const response = await call('GET', `/v1/instances/${id}/access`, session());
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'instance_access_not_ready');
    assert.equal(
      (response.body as { error: { details: { state: string } } }).error.details.state,
      'provisioning',
    );
  });

  test('after it stops, there is nothing to connect to', async () => {
    const id = await rentAndAnswer();
    await call('POST', `/v1/instances/${id}/stop`, { ...session(), key: `stop-${id}` });
    const response = await call('GET', `/v1/instances/${id}/access`, session());
    assert.equal(response.status, 409, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'instance_not_running');
    assert.equal(
      (response.body as { error: { details: { state: string } } }).error.details.state,
      'stopped',
    );
  });

  test('somebody else’s machine answers exactly as one that never existed', async () => {
    /* `spec/errors.md` §4 forbids distinguishing a missing resource from one the caller
     * may not see. The two bodies are compared for identity, because any difference in
     * code, message or `details` would be a leak. The request ids differ, so they are
     * blanked before the comparison. */
    const id = await rentAndAnswer();
    const stranger = await seedWallet(pool);
    const strangerToken = await seedSession(stranger.walletId);

    const theirs = await call('GET', `/v1/instances/${id}/access`, { token: strangerToken });
    const nothing = await call('GET', '/v1/instances/ins_01JDPQ7W8Z4X0V9M3K2YT6ZZZZ/access', {
      token: strangerToken,
    });

    assert.equal(theirs.status, 404, JSON.stringify(theirs.body));
    assert.equal(
      theirs.raw.replace(/req_[0-9A-HJKMNP-TV-Z]{26}/, 'req_x'),
      nothing.raw.replace(/req_[0-9A-HJKMNP-TV-Z]{26}/, 'req_x'),
      'a machine that is not yours is distinguishable from one that does not exist',
    );
  });
});

/* ===========================================================================
 * 8. The stop route.
 * ======================================================================== */

describe('POST /v1/instances/{id}/stop', { skip }, () => {
  test('a machine that never answered needs no meter, and stops', async () => {
    const { id } = await rent();
    const response = await call('POST', `/v1/instances/${id}/stop`, {
      ...session(),
      key: `stop-${id}`,
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    const body = response.body as Record<string, unknown>;
    assert.equal(body['state'], 'stopped');
    assert.equal(body['stop_reason'], 'user');
    assert.equal(body['charged_uc'], 0, 'a machine that never answered is never charged');
    assert.equal(meter.calls.length, 0, 'there was no meter to close');
  });

  test('a repeated stop is 200, not an error', async () => {
    const { id } = await rent();
    const first = await call('POST', `/v1/instances/${id}/stop`, {
      ...session(),
      key: `stop-a-${id}`,
    });
    // A different key, so this exercises the lifecycle's idempotence rather than the claim's.
    const second = await call('POST', `/v1/instances/${id}/stop`, {
      ...session(),
      key: `stop-b-${id}`,
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal((second.body as { state: string }).state, 'stopped');
  });

  test('requires an Idempotency-Key although the stop is idempotent', async () => {
    /* §5.1: stopping a machine writes the final meter tick, which is money, and the key
     * makes two attempts one charge. */
    const { id } = await rent();
    const response = await server.handle({
      method: 'POST',
      path: `/v1/instances/${id}/stop`,
      headers: { authorization: `Bearer ${world.sessionToken}` },
    });
    assert.equal(response.status, 400, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'idempotency_key_required');
  });

  test('a machine that answered hands the meter the reason and the stop instant', async () => {
    const id = await rentAndAnswer();
    now = '2026-11-27T14:02:20.118Z';
    const response = await call('POST', `/v1/instances/${id}/stop`, {
      ...session(),
      key: `stop-${id}`,
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal(meter.calls.length, 1);
    assert.equal(meter.calls[0]?.instanceId, id);
    assert.equal(meter.calls[0]?.throughAt, now, 'the meter must stop when the customer asked');
    assert.equal(
      meter.calls[0]?.stopReason,
      'user',
      'a customer’s own stop must not be labelled as ours',
    );
    assert.deepEqual(provider.destroyed, ['fake-1']);
  });

  test('a customer cannot stop somebody else’s machine', async () => {
    const id = await rentAndAnswer();
    const stranger = await seedWallet(pool);
    const response = await call('POST', `/v1/instances/${id}/stop`, {
      token: await seedSession(stranger.walletId),
      key: `stop-theirs-${id}`,
    });
    assert.equal(response.status, 404, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'not_found');
    assert.equal(meter.calls.length, 0);
  });

  test('a frozen wallet may still turn its meter off', async () => {
    /* This route deliberately does not call `assertMutable`. Refusing a stop because the
     * wallet is frozen would keep billing the customer for an enforcement action. */
    const { id } = await rent();
    await pool.query(`UPDATE wallets SET status = 'frozen', frozen_at = $2 WHERE id = $1`, [
      world.walletId,
      T0,
    ]);
    const response = await call('POST', `/v1/instances/${id}/stop`, {
      ...session(),
      key: `stop-frozen-${id}`,
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.equal((response.body as { state: string }).state, 'stopped');
  });

  test('refuses with 503 when the meter cannot close, and leaves the row resumable', async () => {
    /* A meter that cannot close. `pgMeter` is the default, but the route must fail this
     * way whenever a meter does.
     *
     * The machine is destroyed, the row is `stopping`, and the status is 503, which
     * `isStorable` excludes. The idempotency claim is therefore released, and a retry
     * with a working meter is a real attempt rather than a replayed error. */
    const id = await rentAndAnswer();
    const bare = computeContext({
      pool,
      ipSalt: 'compute-routes-test-salt',
      now: () => new Date(now),
      provider,
      meter: unconfiguredMeter(),
    });
    const bareServer = createWattServer({
      routes: buildComputeRoutes(bare),
      now: () => new Date(now),
      log: () => {},
    });
    const response = await bareServer.handle({
      method: 'POST',
      path: `/v1/instances/${id}/stop`,
      headers: {
        authorization: `Bearer ${world.sessionToken}`,
        'idempotency-key': `bare-stop-${id}`,
      },
    });
    assert.equal(response.status, 503, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'dependency_unavailable');

    const row = await pool.one('SELECT state FROM instances WHERE id = $1', [id]);
    assert.equal(row?.['state'], 'stopping', 'the row must say what is happening');
    assert.deepEqual(provider.destroyed, ['fake-1'], 'the machine itself is off');

    const claim = await pool.one(
      'SELECT count(*)::int AS n FROM idempotency_keys WHERE key = $1',
      [`bare-stop-${id}`],
    );
    assert.equal(claim?.['n'], 0, '§6.3: a 503 is not a result, so nothing is stored');
  });
});

/* ===========================================================================
 * 9. The three SSH key operations.
 * ======================================================================== */

describe('the ssh-keys routes', { skip }, () => {
  test('list, add, and the shape the contract asks for', async () => {
    const listed = await call('GET', '/v1/ssh-keys', session());
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal((listed.body as { data: unknown[] }).data.length, 1, 'the seeded key');

    const created = await call('POST', '/v1/ssh-keys', {
      ...session(),
      key: `addkey-${newId('sshKey')}`,
      body: { label: 'desktop', public_key: anSshKeyLine(7) },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.deepEqual(Object.keys(created.body as Record<string, unknown>).toSorted(), [
      'algorithm',
      'created_at',
      'fingerprint',
      'id',
      'label',
    ]);
    assert.equal(
      'public_key' in (created.body as Record<string, unknown>),
      false,
      'the contract does not return the key material',
    );
    assert.match((created.body as { fingerprint: string }).fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);

    const after = await call('GET', '/v1/ssh-keys', session());
    assert.equal((after.body as { data: unknown[] }).data.length, 2);
  });

  test('the same key twice is a duplicate, not a second row', async () => {
    const line = anSshKeyLine(9);
    const first = await call('POST', '/v1/ssh-keys', {
      ...session(),
      key: `dup-a-${newId('sshKey')}`,
      body: { label: 'one', public_key: line },
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const second = await call('POST', '/v1/ssh-keys', {
      ...session(),
      key: `dup-b-${newId('sshKey')}`,
      body: { label: 'two', public_key: line },
    });
    assert.equal(second.status, 409, JSON.stringify(second.body));
    assert.equal(codeOf(second), 'ssh_key_duplicate');
  });

  test('a pasted private key is refused and never echoed', async () => {
    const response = await call('POST', '/v1/ssh-keys', {
      ...session(),
      key: `priv-${newId('sshKey')}`,
      body: {
        label: 'oops',
        public_key:
          '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----',
      },
    });
    assert.equal(response.status, 422, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'ssh_key_invalid');
    assert.equal(
      response.raw.includes('b3BlbnNzaC1rZXktdjEAAAAA'),
      false,
      'the submission came back in the error',
    );
  });

  test('DELETE is 204, twice, and needs no idempotency key', async () => {
    const first = await call('DELETE', `/v1/ssh-keys/${world.sshKeyId}`, session());
    assert.equal(first.status, 204, JSON.stringify(first.body));
    assert.equal(first.raw, '', 'a 204 carries no body');
    assert.equal(first.headers['content-type'], undefined);

    const second = await call('DELETE', `/v1/ssh-keys/${world.sshKeyId}`, session());
    assert.equal(second.status, 204, 'a retried delete must hear yes');

    const listed = await call('GET', '/v1/ssh-keys', session());
    assert.deepEqual((listed.body as { data: unknown[] }).data, []);
  });

  test('deleting somebody else’s key is not_found, and leaves it alone', async () => {
    const stranger = await seedWallet(pool);
    const response = await call('DELETE', `/v1/ssh-keys/${world.sshKeyId}`, {
      token: await seedSession(stranger.walletId),
    });
    assert.equal(response.status, 404, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'not_found');

    const row = await pool.one('SELECT deleted_at FROM ssh_keys WHERE id = $1', [world.sshKeyId]);
    assert.equal(row?.['deleted_at'], null);
  });

  test('a key needs ssh:write to add one and ssh:read to list them', async () => {
    const listed = await call('GET', '/v1/ssh-keys', { token: world.readOnlyKey });
    assert.equal(listed.status, 403, JSON.stringify(listed.body));
    assert.equal(
      (listed.body as { error: { details: { required_scope: string } } }).error.details
        .required_scope,
      'ssh:read',
    );

    const created = await call('POST', '/v1/ssh-keys', {
      token: world.readOnlyKey,
      key: `scoped-${newId('sshKey')}`,
      body: { label: 'nope', public_key: anSshKeyLine(11) },
    });
    assert.equal(created.status, 403);
    assert.equal(
      (created.body as { error: { details: { required_scope: string } } }).error.details
        .required_scope,
      'ssh:write',
    );
  });
});

/* ===========================================================================
 * 10. Method and path handling, which the router does and these routes rely on.
 * ======================================================================== */

describe('the router’s own answers on these paths', { skip }, () => {
  test('a method the path does not have is 405 with Allow', async () => {
    const response = await call('DELETE', '/v1/instances');
    assert.equal(response.status, 405, JSON.stringify(response.body));
    assert.equal(response.headers['allow'], 'GET, POST');
  });

  test('a path that is not an operation is 404', async () => {
    const response = await call('POST', '/v1/instances/ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC/start');
    assert.equal(response.status, 404, JSON.stringify(response.body));
    assert.equal(codeOf(response), 'not_found');
  });
});
