/**
 * The instance lifecycle, against a real PostgreSQL 16.
 *
 * Organised by the guarantee each group proves rather than by the function it calls:
 *
 *   - a machine that never answered is never charged, and the database refuses the
 *     alternative;
 *   - every path that does not end in a running machine releases the hold, exactly once;
 *   - the hold is released before the meter charges, because a held balance cannot pay
 *     for its own machine;
 *   - the per-wallet limit on live machines is enforced by the index, not by a count;
 *   - a repeated stop returns the first answer, not a second ending.
 *
 * The provider and the meter are local doubles. `src/compute/ports.ts` is the seam, and
 * the two failure shapes it declares, "answered no" and "did not answer", are what has
 * to be tested. The database is real: every row, CHECK and index comes from the
 * migrations.
 *
 * Skipped when `DATABASE_URL` is unset.
 */

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  advanceInstance,
  checkRunningInstance,
  createInstance,
  customerRefFor,
  DROP_RECHECK_MS,
  MARGIN_FLOOR_BPS,
  maxCostUcPerHour,
  stopInstance,
  START_DEADLINE_MS,
  type ComputeDeps,
  type FinalTickRequest,
  type FinalTickResult,
  type Meter,
} from './instances.ts';
import { LIVE_STATES, MAX_LIVE_SLOTS, OFFER_FRESHNESS_MS, offerScope, pgInstanceStore, pickOffer } from './store.ts';
import {
  MachineProviderUnreachable,
  type AllocationRequest,
  type AllocationResult,
  type MachineProvider,
  type MachineState,
  type MachineStatus,
  type ProviderMachine,
} from './ports.ts';
import { chargeInTransaction } from '../ledger/charge.ts';
import { heldSumMismatches, instanceStartHoldUc } from '../ledger/holds.ts';
import { newId } from '../ledger/ids.ts';
import { transaction, type Pool, type Queryable } from '../ledger/db.ts';
import { isWattError } from '../api/errors.ts';
import {
  createFixture,
  eventsOf,
  seedWallet,
  skipReason,
  topUp,
  type Fixture,
} from '../ledger/testing.ts';

const skip = skipReason();

/** The hero receipt's machine: `rtx 4090 · 24 gb` at `$0.21/hr`. §3.1. */
const RTX_RATE = 210_000;
/** `$1.80/hr`, the `h100` line. Used where the ten-minute hold must exceed the floor. */
const H100_RATE = 1_800_000;

const T0 = '2026-11-27T14:02:04.000Z';
const ANSWERED = '2026-11-27T14:02:11.004Z';
const STOPPED = '2026-11-27T14:02:20.118Z';

let fixture: Fixture;
let pool: Pool;

before(async () => {
  if (skip) return;
  fixture = await createFixture('compute_instances', { max: 8 });
  pool = fixture.pool;
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

/* ------------------------------------------------------------------- the doubles */

/**
 * A provider whose answers a test scripts.
 *
 * It records every call, because several tests assert that a call was not made: a
 * refused start must not allocate twice, and a refused balance must not reach the
 * provider.
 */
class FakeProvider implements MachineProvider {
  /* Set to the seeded provider's slug: offers are sold only from the provider a
   * deployment rents from. */
  slug = 'fake-compute';
  allocateResult: AllocationResult | 'unreachable' = {
    kind: 'allocated',
    providerInstanceId: 'prov-1',
  };
  pollResults: (MachineStatus | 'unreachable')[] = [];
  destroyUnreachable = false;
  readonly allocated: AllocationRequest[] = [];
  readonly polled: string[] = [];
  readonly destroyed: string[] = [];

  async allocate(request: AllocationRequest): Promise<AllocationResult> {
    this.allocated.push(request);
    if (this.allocateResult === 'unreachable') {
      throw new MachineProviderUnreachable(this.slug, 'the region did not answer');
    }
    return this.allocateResult;
  }

  async poll(providerInstanceId: string): Promise<MachineStatus> {
    this.polled.push(providerInstanceId);
    const next = this.pollResults.shift() ?? status('provisioning');
    if (next === 'unreachable') {
      throw new MachineProviderUnreachable(this.slug, 'the API did not answer');
    }
    return next;
  }

  async destroy(providerInstanceId: string): Promise<void> {
    this.destroyed.push(providerInstanceId);
    if (this.destroyUnreachable) {
      throw new MachineProviderUnreachable(this.slug, 'the API did not answer');
    }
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

function status(state: MachineState, access = false): MachineStatus {
  return {
    state,
    access: access ? { host: '203.0.113.7', port: 22, username: 'root' } : null,
    providerCostUc: null,
  };
}

/**
 * A meter that does what the `Meter` port obliges and no more.
 *
 * It charges through `chargeInTransaction` rather than faking a charge, because the
 * stop-path tests must show that the charge lands against `held_uc`. It writes the tick
 * row and marks the instance stopped through the store.
 */
class FakeMeter implements Meter {
  readonly calls: FinalTickRequest[] = [];
  amountUc = 525;

  async finalTickInTransaction(tx: Queryable, request: FinalTickRequest): Promise<FinalTickResult> {
    this.calls.push(request);
    const store = pgInstanceStore(tx);
    const instance = await store.findById(request.instanceId);
    assert.ok(instance !== null, 'the meter was handed an instance that does not exist');
    assert.ok(instance.answeredAt !== null, 'the meter was asked to charge an unanswered machine');

    const tickSeq = instance.lastTickSeq + 1;
    const charged = await chargeInTransaction(tx, {
      idempotencyKey: `meter:${instance.id}:${String(tickSeq)}`,
      walletId: instance.walletId,
      apiKeyId: null,
      kind: 'machine_meter',
      amountUc: this.amountUc,
      providerCostUc: 0,
      providerId: null,
      costBasis: {
        unit: 'second',
        rate_uc_per_hour: instance.rateUcPerHour,
        seconds_from: 0,
        seconds_to: 9,
      },
      providerCostBasis: 'estimated',
      ref: { type: 'instance', id: instance.id },
      receiptWhat: 'rtx 4090 · 9s',
      receiptWindow: { from: instance.answeredAt, to: request.throughAt },
      productLine: 'machine',
      source: 'balance',
      bookingId: null,
      occurredAt: request.throughAt,
    });

    await tx.query(
      `INSERT INTO metering_ticks
         (id, instance_id, wallet_id, tick_seq, cumulative_seconds, seconds_delta,
          rate_uc_per_hour, amount_uc, receipt_id, ledger_entry_id, through_at, is_final)
       VALUES ($1, $2, $3, $4, 9, 9, $5, $6, $7, $8, $9, true)`,
      [
        newId('meteringTick'),
        instance.id,
        instance.walletId,
        tickSeq,
        instance.rateUcPerHour,
        charged.chargedUc,
        charged.receiptId,
        charged.entryId,
        request.throughAt,
      ],
    );
    await store.update(instance.id, {
      meteredSeconds: 9,
      chargedUc: charged.chargedUc,
      lastTickSeq: tickSeq,
      lastTickAt: request.throughAt,
    });
    await store.markStopped({
      instanceId: instance.id,
      stopReason: request.stopReason,
      stoppedAt: request.throughAt,
    });

    return {
      tickSeq,
      meteredSeconds: 9,
      chargedUc: charged.chargedUc,
      providerCostUc: 0,
      receiptIds: [charged.receiptId],
      ledgerEntryId: charged.entryId,
      replay: charged.replay,
    };
  }
}

/** A meter that records the call and writes nothing, for the paths that must not charge. */
class SilentMeter implements Meter {
  readonly calls: FinalTickRequest[] = [];
  async finalTickInTransaction(_tx: Queryable, request: FinalTickRequest): Promise<FinalTickResult> {
    this.calls.push(request);
    return {
      tickSeq: 1,
      meteredSeconds: 0,
      chargedUc: 0,
      providerCostUc: 0,
      receiptIds: [],
      ledgerEntryId: null,
      replay: false,
    };
  }
}

/* ------------------------------------------------------------------- the fixtures */

type World = {
  readonly walletId: string;
  readonly providerId: string;
  readonly rtxClassId: string;
  readonly rtxSlug: string;
  readonly sshKeyId: string;
};

let world: World;
let provider: FakeProvider;
let meter: FakeMeter;
let deps: ComputeDeps;

async function seedProvider(slug: string): Promise<string> {
  const providerId = newId('provider');
  await pool.query(
    `INSERT INTO providers (id, slug, display_name, kind)
     VALUES ($1, $2, 'Fake compute', 'compute')`,
    [providerId, slug],
  );
  return providerId;
}

async function seedClass(args: {
  slug: string;
  memoryGb: number;
  rateUcPerHour: number;
  state?: 'listed' | 'hidden';
}): Promise<string> {
  const id = newId('machineClass');
  await pool.query(
    `INSERT INTO machine_classes
       (id, slug, display_name, memory_gb, vcpus, ram_gb, disk_gb,
        rate_uc_per_hour, provider_cost_uc_per_hour, state, rate_updated_at)
     VALUES ($1, $2, $3, $4, 8, 48, 200, $5, $6, $7, now())`,
    [
      id,
      args.slug,
      args.slug,
      args.memoryGb,
      args.rateUcPerHour,
      // Two thirds of the rate.
      Math.floor((args.rateUcPerHour * 2) / 3),
      args.state ?? 'listed',
    ],
  );
  return id;
}

async function seedOffer(args: {
  machineClassId: string;
  providerId: string;
  sku: string;
  costUcPerHour: number;
  available?: boolean;
  count?: number;
}): Promise<string> {
  const id = newId('machineOffer');
  await pool.query(
    `INSERT INTO machine_offers
       (id, machine_class_id, provider_id, provider_sku, region, available,
        available_count, provider_cost_uc_per_hour, observed_at)
     VALUES ($1, $2, $3, $4, 'eu-west', $5, $6, $7, now())`,
    [
      id,
      args.machineClassId,
      args.providerId,
      args.sku,
      args.available ?? true,
      args.count ?? 4,
      args.costUcPerHour,
    ],
  );
  return id;
}

async function seedSshKey(walletId: string, label = 'laptop'): Promise<string> {
  const id = newId('sshKey');
  await pool.query(
    `INSERT INTO ssh_keys (id, wallet_id, label, algorithm, public_key, fingerprint)
     VALUES ($1, $2, $3, 'ssh-ed25519', $4, $5)`,
    [id, walletId, label, `ssh-ed25519 AAAA${id} ${label}`, `SHA256:${id.slice(-20)}`],
  );
  return id;
}

/** A wallet with credit, one listed class with one offer, and one SSH key. */
beforeEach(async () => {
  if (skip) return;
  const wallet = await seedWallet(pool);
  const providerSlug = `fake-${newId('provider').slice(-8).toLowerCase()}`;
  const providerId = await seedProvider(providerSlug);
  const slug = `rtx4090-${newId('machineClass').slice(-6).toLowerCase()}`;
  const rtxClassId = await seedClass({ slug, memoryGb: 24, rateUcPerHour: RTX_RATE });
  await seedOffer({
    machineClassId: rtxClassId,
    providerId,
    sku: 'gpu-4090',
    costUcPerHour: 146_853,
  });
  const sshKeyId = await seedSshKey(wallet.walletId);
  await topUp(pool, { walletId: wallet.walletId, amountUc: 5_000_000 });

  world = { walletId: wallet.walletId, providerId, rtxClassId, rtxSlug: slug, sshKeyId };
  provider = new FakeProvider();
  provider.slug = providerSlug;
  meter = new FakeMeter();
  deps = { pool, provider, meter };
});

function anAsk(overrides: Partial<Parameters<typeof createInstance>[1]> = {}) {
  return {
    walletId: world.walletId,
    apiKeyId: null,
    selector: { kind: 'class' as const, slug: world.rtxSlug },
    sshKeyIds: [world.sshKeyId],
    nowIso: T0,
    ...overrides,
  };
}

async function balanceOf(walletId: string): Promise<{ balanceUc: number; heldUc: number }> {
  const row = await pool.one('SELECT balance_uc, held_uc FROM balances WHERE wallet_id = $1', [
    walletId,
  ]);
  assert.ok(row !== null);
  return { balanceUc: Number(row['balance_uc']), heldUc: Number(row['held_uc']) };
}

async function holdsOf(walletId: string): Promise<{ state: string; amountUc: number }[]> {
  const result = await pool.query(
    'SELECT state, amount_uc FROM holds WHERE wallet_id = $1 ORDER BY id',
    [walletId],
  );
  return result.rows.map((row) => ({
    state: String(row['state']),
    amountUc: Number(row['amount_uc']),
  }));
}

async function expectWattError(body: () => Promise<unknown>, code: string): Promise<void> {
  await assert.rejects(body, (error: unknown) => {
    assert.ok(isWattError(error), `expected a WattError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
}

/* =========================================================== createInstance */

describe('createInstance', { skip }, () => {
  test('locks the rate, places the hold and asks the provider', async () => {
    const result = await createInstance(deps, anAsk());

    assert.equal(result.instance.state, 'provisioning');
    assert.equal(result.instance.rateUcPerHour, RTX_RATE);
    assert.equal(result.instance.providerInstanceId, 'prov-1');
    assert.equal(result.instance.providerId, world.providerId);
    assert.equal(result.instance.attemptCount, 1);
    assert.equal(result.instance.answeredAt, null, 'nothing has answered yet');
    assert.equal(result.instance.chargedUc, 0);
    assert.equal(result.instance.meteredSeconds, 0);

    // §10's policy: max($0.06, ten minutes).
    assert.equal(result.holdUc, instanceStartHoldUc(RTX_RATE));
    assert.equal(result.holdUc, 60_000);
    assert.deepEqual(await balanceOf(world.walletId), {
      balanceUc: 5_000_000,
      heldUc: 60_000,
    });

    // The request is kept verbatim.
    assert.deepEqual(result.instance.requested, {
      class: world.rtxSlug,
      ssh_key_ids: [world.sshKeyId],
      notebook: false,
    });

    assert.equal(provider.allocated.length, 1);
    assert.equal(provider.allocated[0]?.providerSku, 'gpu-4090');
    assert.equal(provider.allocated[0]?.instanceId, result.instance.id);
    assert.deepEqual(provider.allocated[0]?.publicKeys, [
      `ssh-ed25519 AAAA${world.sshKeyId} laptop`,
    ]);
  });

  test('ten minutes at the rate once the rate clears the floor', async () => {
    const slug = `h100-${newId('machineClass').slice(-6).toLowerCase()}`;
    const classId = await seedClass({ slug, memoryGb: 80, rateUcPerHour: H100_RATE });
    await seedOffer({
      machineClassId: classId,
      providerId: world.providerId,
      sku: 'gpu-h100',
      costUcPerHour: 1_200_000,
    });

    const result = await createInstance(
      deps,
      anAsk({ selector: { kind: 'class', slug } }),
    );

    // owed(1_800_000, 600) = 300_000, which is above the $0.06 floor.
    assert.equal(result.holdUc, 300_000);
    assert.equal((await balanceOf(world.walletId)).heldUc, 300_000);
  });

  test('an insufficient balance holds nothing and allocates nothing', async () => {
    const poor = await seedWallet(pool);
    await seedSshKey(poor.walletId);
    const keyId = (await pool.one('SELECT id FROM ssh_keys WHERE wallet_id = $1', [poor.walletId]))?.[
      'id'
    ] as string;

    await expectWattError(
      () =>
        createInstance(deps, anAsk({ walletId: poor.walletId, sshKeyIds: [keyId] })),
      'insufficient_balance',
    );

    assert.equal(provider.allocated.length, 0, 'the provider must not be asked');
    assert.deepEqual(await holdsOf(poor.walletId), [], 'no hold was placed');
    const rows = await pool.query('SELECT id FROM instances WHERE wallet_id = $1', [poor.walletId]);
    assert.equal(rows.rows.length, 0, 'no instance row was left behind');
  });

  test('a refused allocation releases the hold and fails the instance', async () => {
    provider.allocateResult = { kind: 'refused', reason: 'no capacity in eu-west' };

    await expectWattError(() => createInstance(deps, anAsk()), 'machine_unavailable');

    const row = await pgInstanceStore(pool).findLive(world.walletId);
    assert.equal(row, null, 'a failed start leaves nothing live');

    const instance = (
      await pool.query(
        'SELECT state, stop_reason, answered_at, charged_uc FROM instances WHERE wallet_id = $1',
        [world.walletId],
      )
    ).rows[0];
    assert.equal(instance?.['state'], 'failed');
    assert.equal(instance?.['answered_at'], null);
    assert.equal(Number(instance?.['charged_uc']), 0);

    assert.deepEqual(await holdsOf(world.walletId), [{ state: 'released', amountUc: 60_000 }]);
    assert.equal((await balanceOf(world.walletId)).heldUc, 0);
    assert.deepEqual(await heldSumMismatches(pool), []);
  });

  test('an unreachable provider releases the hold and charges nothing', async () => {
    provider.allocateResult = 'unreachable';

    await expectWattError(() => createInstance(deps, anAsk()), 'provider_unavailable');

    const instance = (
      await pool.query('SELECT state, charged_uc FROM instances WHERE wallet_id = $1', [
        world.walletId,
      ])
    ).rows[0];
    assert.equal(instance?.['state'], 'failed');
    assert.equal(Number(instance?.['charged_uc']), 0);
    assert.equal((await balanceOf(world.walletId)).heldUc, 0);

    const events = await eventsOf(pool, world.walletId);
    const failed = events.find((event) => event.name === 'instance.start_failed');
    assert.ok(failed !== undefined, 'instance.start_failed was not emitted');
    assert.equal(failed.payload['charged_uc'], 0);
  });

  test('one live machine per wallet, and `stopping` counts as live', async () => {
    const first = await createInstance(deps, anAsk());

    await expectWattError(() => createInstance(deps, anAsk()), 'instance_limit_reached');

    // The index covers every live state: `stopping` blocks a new start too, because the
    // first machine's meter has not been closed yet.
    await pgInstanceStore(pool).transition({
      instanceId: first.instance.id,
      from: ['provisioning'],
      patch: { state: 'stopping' },
    });
    await expectWattError(() => createInstance(deps, anAsk()), 'instance_limit_reached');

    // A `failed` instance blocks nothing, so a start that never answered may be retried.
    await pool.query(`UPDATE instances SET state = 'failed' WHERE id = $1`, [first.instance.id]);
    const second = await createInstance(deps, anAsk({ nowIso: '2026-11-27T14:10:00.000Z' }));
    assert.equal(second.instance.state, 'provisioning');
  });

  test('concurrent starts are refused by the index, not the pre-check: one winner', async () => {
    const asks = [0, 1, 2, 3].map(() => createInstance(deps, anAsk()));
    const settled = await Promise.allSettled(asks);

    const won = settled.filter((result) => result.status === 'fulfilled');
    assert.equal(won.length, 1, 'exactly one start may win');
    for (const lost of settled.filter((result) => result.status === 'rejected')) {
      assert.ok(isWattError(lost.reason));
      assert.equal(lost.reason.code, 'instance_limit_reached');
    }

    // The losers left no hold behind, which a `SELECT count(*)` plus an insert would not
    // guarantee.
    assert.equal((await balanceOf(world.walletId)).heldUc, 60_000);
    assert.deepEqual(await heldSumMismatches(pool), []);
  });

  test('a wallet allowed three machines gets three, each in its own slot, and not a fourth', async () => {
    const ask = (minute: number) =>
      anAsk({ liveLimit: 3, nowIso: `2026-11-27T14:0${String(minute)}:00.000Z` });
    const started = [
      await createInstance(deps, ask(1)),
      await createInstance(deps, ask(2)),
      await createInstance(deps, ask(3)),
    ];

    const slots = await pool.query(
      `SELECT live_slot FROM instances WHERE wallet_id = $1 AND state = 'provisioning' ORDER BY requested_at`,
      [world.walletId],
    );
    assert.deepEqual(slots.rows.map((row) => row['live_slot']), [1, 2, 3]);

    await assert.rejects(
      () => createInstance(deps, ask(4)),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'instance_limit_reached');
        assert.equal(error.details?.['limit'], 3);
        assert.match(error.message, /3 machines/);
        return true;
      },
    );

    // Every machine has its own hold, and the refusal left none behind.
    assert.equal((await holdsOf(world.walletId)).length, 3);
    assert.deepEqual(await heldSumMismatches(pool), []);

    // A slot comes back when its machine is over, and the next start takes that one.
    await pool.query(`UPDATE instances SET state = 'stopped' WHERE id = $1`, [started[1]!.instance.id]);
    const again = await createInstance(deps, ask(5));
    const slot = await pool.one(`SELECT live_slot FROM instances WHERE id = $1`, [again.instance.id]);
    assert.equal(slot?.['live_slot'], 2);
  });

  test('the limit applies per request: a wallet with three machines and a limit of one starts no more', async () => {
    await createInstance(deps, anAsk({ liveLimit: 2 }));
    await createInstance(deps, anAsk({ liveLimit: 2, nowIso: '2026-11-27T14:01:00.000Z' }));
    // The wallet no longer holds the tokens: its machines keep running and it starts no more.
    await expectWattError(
      () => createInstance(deps, anAsk({ nowIso: '2026-11-27T14:02:00.000Z' })),
      'instance_limit_reached',
    );
  });

  test('concurrent starts for a wallet allowed two: exactly two win', async () => {
    const asks = Array.from({ length: 6 }, () => createInstance(deps, anAsk({ liveLimit: 2 })));
    const settled = await Promise.allSettled(asks);
    assert.equal(settled.filter((result) => result.status === 'fulfilled').length, 2);
    for (const lost of settled.filter((result) => result.status === 'rejected')) {
      assert.ok(isWattError(lost.reason));
      assert.equal(lost.reason.code, 'instance_limit_reached');
    }
    assert.equal((await holdsOf(world.walletId)).length, 2);
    assert.deepEqual(await heldSumMismatches(pool), []);
  });

  test('no limit is ever more than eight, whatever the caller says', async () => {
    const row = await pool.one(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'ins_live_slot_range'`,
    );
    assert.match(String(row?.['def']), /8/);
    assert.equal(MAX_LIVE_SLOTS, 8);
  });

  test('a key without enough of its cap left for the hold starts nothing', async () => {
    /* 60,000 uc is the hold on this class. A key one micro-credit short is refused before
     * anything is held or asked of the provider; a key with exactly the hold may start. */
    const apiKeyId = newId('apiKey');
    await pool.query(
      `INSERT INTO api_keys (id, wallet_id, label, key_prefix, key_digest, scopes, daily_cap_uc)
       VALUES ($1, $2, 'cap test', $3, $4, 'machines:write', 1000000)`,
      [apiKeyId, world.walletId, `wk_${apiKeyId.slice(-8).toLowerCase()}`, `digest-${apiKeyId}`],
    );
    for (const remaining of [0, 59_999]) {
      await assert.rejects(
        () => createInstance(deps, anAsk({ apiKeyId, keyRemainingUc: remaining })),
        (error: unknown) => {
          assert.ok(isWattError(error));
          assert.equal(error.code, 'spend_cap_exceeded');
          assert.equal(error.details?.['charged_uc'], 0);
          assert.equal(error.details?.['required_uc'], 60_000);
          return true;
        },
      );
    }
    assert.deepEqual(await holdsOf(world.walletId), []);
    assert.equal(provider.allocated.length, 0);

    const started = await createInstance(deps, anAsk({ apiKeyId, keyRemainingUc: 60_000 }));
    assert.equal(started.instance.state, 'provisioning');
  });

  test('`LIVE_STATES` matches the index predicate', async () => {
    const row = await pool.one(
      `SELECT pg_get_expr(i.indpred, i.indrelid) AS predicate
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname = 'instances_one_running'`,
    );
    assert.ok(row !== null, 'instances_one_running is missing');
    const predicate = String(row['predicate']);
    for (const state of LIVE_STATES) {
      assert.ok(predicate.includes(`'${state}'`), `${state} is not in the index predicate`);
    }
    for (const state of ['stopped', 'failed']) {
      assert.ok(!predicate.includes(`'${state}'`), `${state} must not be in the predicate`);
    }
  });

  test('renting with no key is refused before anything is reserved', async () => {
    await expectWattError(() => createInstance(deps, anAsk({ sshKeyIds: [] })), 'ssh_key_required');
    assert.deepEqual(await holdsOf(world.walletId), []);
    assert.equal(provider.allocated.length, 0);
  });

  test("another wallet's key is missing, not forbidden", async () => {
    const stranger = await seedWallet(pool);
    const theirKey = await seedSshKey(stranger.walletId);

    await expectWattError(
      () => createInstance(deps, anAsk({ sshKeyIds: [world.sshKeyId, theirKey] })),
      'not_found',
    );
    assert.deepEqual(await holdsOf(world.walletId), []);
  });

  test('an unknown class is refused, and a hidden one is unknown', async () => {
    await expectWattError(
      () => createInstance(deps, anAsk({ selector: { kind: 'class', slug: 'no-such-gpu' } })),
      'machine_class_unknown',
    );

    const hidden = `hidden-${newId('machineClass').slice(-6).toLowerCase()}`;
    const hiddenId = await seedClass({
      slug: hidden,
      memoryGb: 24,
      rateUcPerHour: RTX_RATE,
      state: 'hidden',
    });
    await seedOffer({
      machineClassId: hiddenId,
      providerId: world.providerId,
      sku: 'gpu-hidden',
      costUcPerHour: 1,
    });
    await expectWattError(
      () => createInstance(deps, anAsk({ selector: { kind: 'class', slug: hidden } })),
      'machine_class_unknown',
    );
  });

  test('a class with no available offer is `machine_unavailable`, and holds nothing', async () => {
    await pool.query('UPDATE machine_offers SET available = false');
    await expectWattError(() => createInstance(deps, anAsk()), 'machine_unavailable');
    assert.deepEqual(await holdsOf(world.walletId), []);
  });

  test('`watt/auto` takes the cheapest class that fits and has an available offer', async () => {
    // Cheaper than the rtx, but too small for a 24 GB floor.
    const small = `t4-${newId('machineClass').slice(-6).toLowerCase()}`;
    const smallId = await seedClass({ slug: small, memoryGb: 16, rateUcPerHour: 40_000 });
    await seedOffer({
      machineClassId: smallId,
      providerId: world.providerId,
      sku: 'gpu-t4',
      costUcPerHour: 20_000,
    });
    // Big enough and cheaper than the rtx, but with no offer. Choosing on the class
    // table alone would pick this and then refuse the rental.
    const phantom = `a6000-${newId('machineClass').slice(-6).toLowerCase()}`;
    const phantomId = await seedClass({ slug: phantom, memoryGb: 48, rateUcPerHour: 100_000 });
    await seedOffer({
      machineClassId: phantomId,
      providerId: world.providerId,
      sku: 'gpu-a6000',
      costUcPerHour: 50_000,
      available: false,
    });

    const result = await createInstance(
      deps,
      anAsk({ selector: { kind: 'auto', minMemoryGb: 24 } }),
    );

    assert.equal(result.machineClass.slug, world.rtxSlug);
    assert.equal(result.instance.rateUcPerHour, RTX_RATE);
    assert.deepEqual(result.instance.requested, {
      auto: true,
      min_memory_gb: 24,
      ssh_key_ids: [world.sshKeyId],
      notebook: false,
    });
  });

  test('`watt/auto` with nothing big enough is `machine_auto_no_fit`', async () => {
    await expectWattError(
      () => createInstance(deps, anAsk({ selector: { kind: 'auto', minMemoryGb: 512 } })),
      'machine_auto_no_fit',
    );
    assert.deepEqual(await holdsOf(world.walletId), []);
  });

  test('the offer chosen is the cheapest by provider cost', async () => {
    await seedOffer({
      machineClassId: world.rtxClassId,
      providerId: world.providerId,
      sku: 'gpu-4090-cheap',
      costUcPerHour: 99_000,
    });

    const chosen = await pickOffer(pool, {
      machineClassId: world.rtxClassId,
      scope: offerScope(T0, provider.slug),
    });
    assert.equal(chosen?.providerSku, 'gpu-4090-cheap');

    const result = await createInstance(deps, anAsk());
    assert.equal(provider.allocated[0]?.providerSku, 'gpu-4090-cheap');
    // The customer's price is untouched by which offer served it.
    assert.equal(result.instance.rateUcPerHour, RTX_RATE);
  });
});

describe('what a rental may be sold from', { skip }, () => {
  /* The public catalog and the rental path apply one sellability rule: an offer that is
   * stale or from another provider is shown as sold out and cannot be rented. */
  test('never an offer from a provider this deployment does not rent from', async () => {
    await pool.query('UPDATE machine_offers SET available = false WHERE machine_class_id = $1', [world.rtxClassId]);
    await seedOffer({
      machineClassId: world.rtxClassId,
      providerId: await seedProvider(`other-${newId('provider').slice(-8).toLowerCase()}`),
      sku: 'somebody-elses-4090',
      costUcPerHour: 1,
    });
    assert.equal(await pickOffer(pool, { machineClassId: world.rtxClassId, scope: offerScope(T0, provider.slug) }), null);
    await expectWattError(() => createInstance(deps, anAsk()), 'machine_unavailable');
    assert.deepEqual(provider.allocated, [], 'a foreign sku reached the provider');
  });

  test('never an offer not observed for ten minutes', async () => {
    await pool.query(
      `UPDATE machine_offers SET observed_at = $2 WHERE machine_class_id = $1`,
      [world.rtxClassId, new Date(Date.parse(T0) - OFFER_FRESHNESS_MS - 1_000).toISOString()],
    );
    assert.equal(await pickOffer(pool, { machineClassId: world.rtxClassId, scope: offerScope(T0, provider.slug) }), null);
    await expectWattError(() => createInstance(deps, anAsk()), 'machine_unavailable');
    assert.deepEqual(provider.allocated, []);
    assert.deepEqual(await holdsOf(world.walletId), [], 'a hold was placed for a machine nobody can sell');
  });

  test('watt/auto skips a class whose only offer is stale, for one that is fresh', async () => {
    await pool.query(
      `UPDATE machine_offers SET observed_at = $2 WHERE machine_class_id = $1`,
      [world.rtxClassId, new Date(Date.parse(T0) - OFFER_FRESHNESS_MS - 1_000).toISOString()],
    );
    const dearer = await seedClass({ slug: `a6000-${newId('machineClass').slice(-6).toLowerCase()}`, memoryGb: 48, rateUcPerHour: RTX_RATE + 1 });
    await seedOffer({ machineClassId: dearer, providerId: world.providerId, sku: 'gpu-a6000', costUcPerHour: 150_000 });
    const result = await createInstance(deps, anAsk({ selector: { kind: 'auto', minMemoryGb: 24 } }));
    assert.equal(provider.allocated[0]?.providerSku, 'gpu-a6000');
    assert.equal(result.instance.rateUcPerHour, RTX_RATE + 1);
  });
});

describe('what the supplier is told about the rental', { skip }, () => {
  const SECRET = 'instances-test-customer-ref-secret';

  test('the most it may cost is the class rate less the margin floor', async () => {
    /* A marketplace host can ask any price. Without a ceiling, a host dearer than the
     * class rate would only be discovered on the bill. */
    await createInstance(deps, anAsk());
    assert.equal(MARGIN_FLOOR_BPS, 1_000, 'the floor is a tenth');
    assert.equal(provider.allocated[0]?.maxCostUcPerHour, 189_000, 'a tenth under $0.21');
  });

  test('the ceiling follows the locked rate, not what the offer last cost', async () => {
    const slug = `h100-${newId('machineClass').slice(-6).toLowerCase()}`;
    const classId = await seedClass({ slug, memoryGb: 80, rateUcPerHour: H100_RATE });
    await seedOffer({ machineClassId: classId, providerId: world.providerId, sku: 'gpu-h100', costUcPerHour: 1_200_000 });
    await createInstance(deps, anAsk({ selector: { kind: 'class', slug } }));
    assert.equal(provider.allocated[0]?.maxCostUcPerHour, 1_620_000);
  });

  test('the ceiling rounds down, preserving the whole margin floor', () => {
    assert.equal(maxCostUcPerHour(96_001), 86_400, '96,001 less a tenth is 86,400.9');
    assert.equal(maxCostUcPerHour(1), 0);
    for (const rate of [1, 9, 10, 11, 96_000, 315_000, 3_650_000, 999_999_999]) {
      const ceiling = maxCostUcPerHour(rate);
      assert.ok(Number.isSafeInteger(ceiling), `${String(rate)}: ${String(ceiling)}`);
      assert.ok((rate - ceiling) * 10_000 >= rate * MARGIN_FLOOR_BPS, `${String(rate)} keeps less than the floor`);
      assert.ok((rate - ceiling - 1) * 10_000 < rate * MARGIN_FLOOR_BPS, `${String(rate)} keeps more than it must`);
    }
  });

  test('the supplier receives an opaque tag for the wallet, never the wallet id', async () => {
    await createInstance({ ...deps, customerRefSecret: SECRET }, anAsk());
    const sent = provider.allocated[0]?.customerRef;
    assert.equal(sent, customerRefFor(world.walletId, SECRET));
    /* 32 hex characters, and nothing that would identify the customer. */
    assert.match(sent ?? '', /^[0-9a-f]{32}$/);
    const address = (await pool.one('SELECT address FROM wallets WHERE id = $1', [world.walletId]))?.['address'];
    for (const identifying of [world.walletId, String(address), String(address).slice(2)]) {
      assert.ok(!(sent ?? '').includes(identifying), `the tag carries ${identifying}`);
    }
    assert.ok(!JSON.stringify(provider.allocated[0]).includes(String(address)), 'the address reached the supplier');
  });

  test('the tag is one per wallet and per deployment secret', () => {
    const one = customerRefFor('wal_01JDPQ7W8Z4X0V9M3K2YT6B5C1', SECRET);
    assert.equal(customerRefFor('wal_01JDPQ7W8Z4X0V9M3K2YT6B5C1', SECRET), one, 'not stable');
    assert.notEqual(customerRefFor('wal_01JDPQ7W8Z4X0V9M3K2YT6B5C2', SECRET), one, 'two wallets share a tag');
    assert.notEqual(customerRefFor('wal_01JDPQ7W8Z4X0V9M3K2YT6B5C1', `${SECRET}-other`), one, 'the secret does not key it');
  });

  test('sends no tag when no secret is configured', async () => {
    await createInstance(deps, anAsk());
    assert.equal(provider.allocated[0]?.customerRef, undefined);
    assert.equal('customerRef' in (provider.allocated[0] ?? {}), false);
  });

  test('a secret too short to key the tag is refused before anything is held', async () => {
    await assert.rejects(createInstance({ ...deps, customerRefSecret: 'short' }, anAsk()), /at least 16 characters/);
    assert.deepEqual(provider.allocated, []);
    assert.deepEqual(await holdsOf(world.walletId), []);
  });
});

/* ========================================================== advanceInstance */

describe('advanceInstance', { skip }, () => {
  test('a machine still provisioning has no meter and no access', async () => {
    const created = await createInstance(deps, anAsk());
    provider.pollResults = [status('provisioning')];

    const advanced = await advanceInstance(deps, {
      instanceId: created.instance.id,
      nowIso: ANSWERED,
    });

    assert.equal(advanced.kind, 'waiting');
    assert.equal(advanced.instance.state, 'provisioning');
    assert.equal(advanced.instance.answeredAt, null);
    assert.equal(advanced.instance.access, null);
  });

  test('running without access is `starting`, and the meter stays at zero', async () => {
    const created = await createInstance(deps, anAsk());
    provider.pollResults = [status('running', false)];

    const advanced = await advanceInstance(deps, {
      instanceId: created.instance.id,
      nowIso: ANSWERED,
    });

    assert.equal(advanced.kind, 'waiting');
    assert.equal(advanced.instance.state, 'starting');
    assert.equal(
      advanced.instance.answeredAt,
      null,
      'a machine the customer cannot reach has not answered',
    );
  });

  test('running with access sets `answered_at`, the access blob and `running`', async () => {
    const created = await createInstance(deps, anAsk());
    provider.pollResults = [status('running', true)];

    const advanced = await advanceInstance(deps, {
      instanceId: created.instance.id,
      nowIso: ANSWERED,
    });

    assert.equal(advanced.kind, 'answered');
    assert.equal(advanced.instance.state, 'running');
    assert.equal(advanced.instance.answeredAt, ANSWERED);
    assert.deepEqual(advanced.instance.access, {
      ssh: { host: '203.0.113.7', port: 22, user: 'root' },
    });

    const answered = (await eventsOf(pool, world.walletId)).find(
      (event) => event.name === 'instance.answered',
    );
    assert.ok(answered !== undefined, 'instance.answered was not emitted');
    assert.equal(answered.payload['rate_uc_per_hour'], RTX_RATE);
    assert.equal(answered.payload['answered_at'], ANSWERED);
    assert.equal(answered.refType, 'instance');
    assert.equal(answered.refId, created.instance.id);

    // The hold is still in place: §10 releases it on the first successful tick, and no
    // tick has run.
    assert.equal((await balanceOf(world.walletId)).heldUc, 60_000);
  });

  test('the hold survives a poll that could not reach the provider', async () => {
    const created = await createInstance(deps, anAsk());
    provider.pollResults = ['unreachable'];

    const advanced = await advanceInstance(deps, {
      instanceId: created.instance.id,
      nowIso: ANSWERED,
    });

    assert.equal(advanced.kind, 'unreachable');
    assert.equal(advanced.instance.state, 'provisioning', 'an unreachable poll changes nothing');
    assert.equal((await balanceOf(world.walletId)).heldUc, 60_000);
    assert.equal(provider.destroyed.length, 0);
  });

  test('a machine that never answers within the deadline is abandoned and nothing is charged', async () => {
    const created = await createInstance(deps, anAsk());
    const late = new Date(Date.parse(T0) + START_DEADLINE_MS + 1).toISOString();
    provider.pollResults = [status('provisioning')];

    const advanced = await advanceInstance(deps, { instanceId: created.instance.id, nowIso: late });

    assert.equal(advanced.kind, 'gave_up');
    assert.equal(advanced.instance.state, 'failed');
    assert.equal(advanced.instance.stopReason, 'never_answered');
    assert.equal(advanced.instance.answeredAt, null);
    assert.equal(advanced.instance.chargedUc, 0);
    assert.equal(advanced.instance.meteredSeconds, 0);

    assert.deepEqual(await holdsOf(world.walletId), [{ state: 'released', amountUc: 60_000 }]);
    assert.equal((await balanceOf(world.walletId)).heldUc, 0);
    assert.deepEqual(provider.destroyed, ['prov-1'], 'the machine must not be leaked');

    const entries = await pool.query('SELECT id FROM ledger_entries WHERE ref_id = $1', [
      created.instance.id,
    ]);
    assert.equal(entries.rows.length, 0, 'invariant I13: no entry for an unanswered machine');
  });

  /**
   * An unreachable provider changes no state. Unless the deadline is checked before the
   * poll, a `provisioning` row would stay in `LIVE_STATES` with its hold, and the hold
   * sweeper's alert (§10) does not cover `provisioning`.
   */
  test('the deadline runs even when the provider cannot be reached', async () => {
    const created = await createInstance(deps, anAsk());
    const late = new Date(Date.parse(T0) + START_DEADLINE_MS).toISOString();
    provider.pollResults = ['unreachable', 'unreachable'];

    const advanced = await advanceInstance(deps, { instanceId: created.instance.id, nowIso: late });

    assert.equal(advanced.kind, 'gave_up');
    assert.equal(advanced.instance.state, 'failed');
    assert.equal(advanced.instance.stopReason, 'never_answered');
    assert.equal((await balanceOf(world.walletId)).heldUc, 0);
    assert.equal(await pgInstanceStore(pool).findLive(world.walletId), null);
  });

  test('a machine that went away before answering is `never_answered`, not dropped', async () => {
    const created = await createInstance(deps, anAsk());
    provider.pollResults = [status('gone')];

    const advanced = await advanceInstance(deps, {
      instanceId: created.instance.id,
      nowIso: ANSWERED,
    });

    assert.equal(advanced.kind, 'gave_up');
    // `provider_dropped` would suggest an `instance_dropped` refund, and a machine that
    // never answered has nothing to refund.
    assert.equal(advanced.instance.stopReason, 'never_answered');
    assert.equal(advanced.instance.chargedUc, 0);
  });

  test('a poll cannot resurrect a machine that has been stopped', async () => {
    const created = await createInstance(deps, anAsk());
    provider.pollResults = [status('running', true), status('running', true)];
    await advanceInstance(deps, { instanceId: created.instance.id, nowIso: ANSWERED });
    await stopInstance(deps, {
      instanceId: created.instance.id,
      walletId: world.walletId,
      reason: 'user',
      nowIso: STOPPED,
    });

    const advanced = await advanceInstance(deps, {
      instanceId: created.instance.id,
      nowIso: '2026-11-27T14:02:30.000Z',
    });

    assert.equal(advanced.kind, 'not_advancing');
    assert.equal(advanced.instance.state, 'stopped');
  });

  test('a machine that does not exist is not found', async () => {
    await expectWattError(
      () => advanceInstance(deps, { instanceId: newId('instance'), nowIso: ANSWERED }),
      'not_found',
    );
  });
});

/* ============================================================= stopInstance */

describe('stopInstance', { skip }, () => {
  async function running(): Promise<string> {
    const created = await createInstance(deps, anAsk());
    provider.pollResults = [status('running', true)];
    const advanced = await advanceInstance(deps, {
      instanceId: created.instance.id,
      nowIso: ANSWERED,
    });
    assert.equal(advanced.kind, 'answered');
    return created.instance.id;
  }

  test('destroys the machine, releases the hold and hands over the final tick', async () => {
    const instanceId = await running();

    const stopped = await stopInstance(deps, {
      instanceId,
      walletId: world.walletId,
      reason: 'user',
      nowIso: STOPPED,
    });

    assert.deepEqual(provider.destroyed, ['prov-1']);
    assert.equal(stopped.providerDestroyed, true);
    assert.equal(stopped.holdReleased, true);
    assert.equal(stopped.replay, false);
    assert.equal(stopped.instance.state, 'stopped');
    assert.equal(stopped.instance.stopReason, 'user');
    assert.equal(stopped.instance.stoppedAt, STOPPED);

    assert.deepEqual(meter.calls, [
      { instanceId, throughAt: STOPPED, stopReason: 'user', providerCostUc: null },
    ]);
    assert.equal(stopped.final?.chargedUc, 525);
    assert.equal(stopped.instance.chargedUc, 525);

    assert.deepEqual(await balanceOf(world.walletId), {
      balanceUc: 5_000_000 - 525,
      heldUc: 0,
    });
    assert.deepEqual(await holdsOf(world.walletId), [{ state: 'released', amountUc: 60_000 }]);
    assert.deepEqual(await heldSumMismatches(pool), []);
  });

  /**
   * `charge()` refuses when the amount exceeds `balance_uc − held_uc`. This wallet has
   * exactly the $0.06 minimum hold, so `available_uc` is zero while the machine runs.
   * The 525 uc final tick lands only because `stopInstance` releases the hold first,
   * inside the same transaction.
   */
  test('a wallet whose whole balance is its own hold still pays its meter', async () => {
    const tight = await seedWallet(pool);
    const keyId = await seedSshKey(tight.walletId);
    await topUp(pool, { walletId: tight.walletId, amountUc: 60_000 });

    const created = await createInstance(
      deps,
      anAsk({ walletId: tight.walletId, sshKeyIds: [keyId] }),
    );
    assert.deepEqual(await balanceOf(tight.walletId), { balanceUc: 60_000, heldUc: 60_000 });

    provider.pollResults = [status('running', true)];
    await advanceInstance(deps, { instanceId: created.instance.id, nowIso: ANSWERED });

    const stopped = await stopInstance(deps, {
      instanceId: created.instance.id,
      walletId: tight.walletId,
      reason: 'user',
      nowIso: STOPPED,
    });

    assert.equal(stopped.final?.chargedUc, 525);
    assert.deepEqual(await balanceOf(tight.walletId), { balanceUc: 59_475, heldUc: 0 });
  });

  /**
   * The same wallet with the two steps in the other order. Charging while the hold is
   * still active is refused, which is what `stopInstance` would do if the release came
   * after the tick.
   */
  test('charging before the hold is released is refused', async () => {
    const tight = await seedWallet(pool);
    const keyId = await seedSshKey(tight.walletId);
    await topUp(pool, { walletId: tight.walletId, amountUc: 60_000 });
    const created = await createInstance(
      deps,
      anAsk({ walletId: tight.walletId, sshKeyIds: [keyId] }),
    );
    provider.pollResults = [status('running', true)];
    await advanceInstance(deps, { instanceId: created.instance.id, nowIso: ANSWERED });

    await assert.rejects(
      () =>
        transaction(pool, (tx) =>
          meter.finalTickInTransaction(tx, {
            instanceId: created.instance.id,
            throughAt: STOPPED,
            stopReason: 'user',
            providerCostUc: null,
          }),
        ),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'insufficient_balance');
        return true;
      },
    );
  });

  test('a repeated stop returns the first answer, not a second ending', async () => {
    const instanceId = await running();
    const first = await stopInstance(deps, {
      instanceId,
      walletId: world.walletId,
      reason: 'user',
      nowIso: STOPPED,
    });

    const again = await stopInstance(deps, {
      instanceId,
      walletId: world.walletId,
      reason: 'user',
      nowIso: '2026-11-27T14:03:00.000Z',
    });

    assert.equal(again.replay, true);
    assert.equal(again.instance.state, 'stopped');
    assert.equal(again.instance.stoppedAt, first.instance.stoppedAt);
    assert.equal(again.instance.chargedUc, 525);
    assert.equal(meter.calls.length, 1, 'the meter must not be asked for a second ending');

    const ticks = await pool.query('SELECT tick_seq FROM metering_ticks WHERE instance_id = $1', [
      instanceId,
    ]);
    assert.equal(ticks.rows.length, 1);
    assert.deepEqual(await heldSumMismatches(pool), [], 'and the hold was released once');
  });

  test('a machine that never answered has no meter to close', async () => {
    const silent = new SilentMeter();
    const created = await createInstance({ ...deps, meter: silent }, anAsk());

    const stopped = await stopInstance(
      { ...deps, meter: silent },
      { instanceId: created.instance.id, walletId: world.walletId, reason: 'user', nowIso: STOPPED },
    );

    assert.equal(silent.calls.length, 0, 'nothing to meter on a machine with no answered_at');
    assert.equal(stopped.final, null);
    assert.equal(stopped.instance.state, 'stopped');
    assert.equal(stopped.instance.chargedUc, 0);
    assert.equal(stopped.holdReleased, true);
    assert.equal((await balanceOf(world.walletId)).heldUc, 0);
  });

  test('an unreachable provider does not keep the meter running', async () => {
    const instanceId = await running();
    provider.destroyUnreachable = true;

    const stopped = await stopInstance(deps, {
      instanceId,
      walletId: world.walletId,
      reason: 'user',
      nowIso: STOPPED,
    });

    // The customer asked to stop, so the meter closes whether or not the provider can be
    // reached, and the caller is told the destroy has to be retried.
    assert.equal(stopped.providerDestroyed, false);
    assert.equal(stopped.instance.state, 'stopped');
    assert.equal(stopped.final?.chargedUc, 525);
    assert.equal((await balanceOf(world.walletId)).heldUc, 0);
  });

  test('a drop the provider caused is recorded as one and handed to the meter', async () => {
    const instanceId = await running();

    const stopped = await stopInstance(deps, {
      instanceId,
      reason: 'provider_dropped',
      nowIso: STOPPED,
      providerCostUc: 300,
    });

    assert.equal(stopped.instance.stopReason, 'provider_dropped');
    assert.equal(meter.calls[0]?.stopReason, 'provider_dropped');
    assert.equal(
      meter.calls[0]?.providerCostUc,
      300,
      'what the provider says it cost reaches the meter',
    );
  });

  test('every stop reason the table permits is accepted', async () => {
    for (const reason of [
      'user',
      'balance_exhausted',
      'provider_dropped',
      'never_answered',
      'terms_violation',
      'operator',
      'expired',
    ] as const) {
      const instanceId = await running();
      const stopped = await stopInstance(deps, { instanceId, reason, nowIso: STOPPED });
      assert.equal(stopped.instance.stopReason, reason);
      provider.destroyed.length = 0;
      meter.calls.length = 0;
    }
  });

  test("a wallet cannot stop somebody else's machine", async () => {
    const instanceId = await running();
    const stranger = await seedWallet(pool);

    await expectWattError(
      () =>
        stopInstance(deps, {
          instanceId,
          walletId: stranger.walletId,
          reason: 'user',
          nowIso: STOPPED,
        }),
      'not_found',
    );
    assert.equal(meter.calls.length, 0);
    assert.deepEqual(provider.destroyed, []);
  });

  test('stopping frees the wallet to rent again', async () => {
    const instanceId = await running();
    await stopInstance(deps, { instanceId, reason: 'user', nowIso: STOPPED });

    const next = await createInstance(deps, anAsk({ nowIso: '2026-11-27T14:05:00.000Z' }));
    assert.equal(next.instance.state, 'provisioning');
  });
});

/* ===================================================== checkRunningInstance */

describe('checkRunningInstance', { skip }, () => {
  /** When the first poll of a check was asked: the instant a drop is stopped at. */
  const SEEN_GONE = '2026-11-27T15:30:00.000Z';

  async function running(): Promise<string> {
    const created = await createInstance(deps, anAsk());
    provider.pollResults = [status('running', true)];
    await advanceInstance(deps, { instanceId: created.instance.id, nowIso: ANSWERED });
    provider.polled.length = 0;
    return created.instance.id;
  }

  const check = (instanceId: string) => checkRunningInstance(deps, { instanceId, nowIso: SEEN_GONE, recheckMs: 0 });

  test('a running machine the provider no longer has is stopped as dropped, and its meter closed', async () => {
    /* The meter charges a running row by the clock, so a machine the supplier deleted
     * would otherwise be billed until the customer noticed. */
    const instanceId = await running();
    provider.pollResults = [status('gone'), status('gone')];

    const checked = await check(instanceId);

    assert.equal(checked.kind, 'dropped');
    const row = await pgInstanceStore(pool).findById(instanceId);
    assert.equal(row?.state, 'stopped');
    assert.equal(row?.stopReason, 'provider_dropped');
    assert.deepEqual(meter.calls, [{ instanceId, throughAt: SEEN_GONE, stopReason: 'provider_dropped', providerCostUc: null }]);
    assert.deepEqual(provider.destroyed, ['prov-1'], 'whatever is left of it at the provider is deleted');
    assert.equal(provider.polled.length, 2);
  });

  test('a machine reported gone once and then present is left running', async () => {
    /* One `gone` answer is not enough to end a working machine. */
    const instanceId = await running();
    provider.pollResults = [status('gone'), status('running', true)];

    assert.equal((await check(instanceId)).kind, 'still_there');
    assert.equal((await pgInstanceStore(pool).findById(instanceId))?.state, 'running');
    assert.deepEqual(meter.calls, []);
    assert.deepEqual(provider.destroyed, []);
  });

  test('an unreachable machine or an unreachable provider is not a drop', async () => {
    const instanceId = await running();
    provider.pollResults = [status('provisioning')];
    assert.equal((await check(instanceId)).kind, 'still_there');
    provider.pollResults = ['unreachable'];
    assert.equal((await check(instanceId)).kind, 'unreachable');
    provider.pollResults = [status('gone'), 'unreachable'];
    assert.equal((await check(instanceId)).kind, 'unreachable');

    assert.equal((await pgInstanceStore(pool).findById(instanceId))?.state, 'running');
    assert.deepEqual(meter.calls, []);
    assert.deepEqual(provider.destroyed, []);
  });

  test('the second poll waits fifteen seconds by default', async () => {
    assert.equal(DROP_RECHECK_MS, 15_000);
    const instanceId = await running();
    const asked: number[] = [];
    const timed: MachineProvider = {
      slug: provider.slug,
      allocate: (request) => provider.allocate(request),
      poll: (id) => {
        asked.push(performance.now());
        return provider.poll(id);
      },
      destroy: (id) => provider.destroy(id),
      list: () => provider.list(),
    };
    provider.pollResults = [status('gone'), status('gone')];
    await checkRunningInstance({ ...deps, provider: timed }, { instanceId, nowIso: SEEN_GONE, recheckMs: 60 });
    assert.ok((asked[1] ?? 0) - (asked[0] ?? 0) >= 55, `the polls were ${String((asked[1] ?? 0) - (asked[0] ?? 0))} ms apart`);
  });

  test("a stop that lands while it waits keeps the customer's reason", async () => {
    const instanceId = await running();
    let polls = 0;
    const racing: MachineProvider = {
      slug: provider.slug,
      allocate: (request) => provider.allocate(request),
      poll: async () => {
        polls += 1;
        if (polls === 2) await stopInstance(deps, { instanceId, reason: 'user', nowIso: STOPPED });
        return status('gone');
      },
      destroy: (id) => provider.destroy(id),
      list: () => provider.list(),
    };

    const checked = await checkRunningInstance({ ...deps, provider: racing }, { instanceId, nowIso: SEEN_GONE, recheckMs: 0 });

    assert.equal(checked.kind, 'not_running');
    assert.equal((await pgInstanceStore(pool).findById(instanceId))?.stopReason, 'user');
    assert.equal(meter.calls.length, 1, 'the meter was closed twice');
  });

  test('a machine still coming up, or finished, is not asked about', async () => {
    const created = await createInstance(deps, anAsk());
    assert.equal((await check(created.instance.id)).kind, 'not_running');
    await stopInstance(deps, { instanceId: created.instance.id, reason: 'user', nowIso: STOPPED });
    assert.equal((await check(created.instance.id)).kind, 'not_running');
    assert.deepEqual(provider.polled, []);
  });

  test('a machine that does not exist is not found', async () => {
    await expectWattError(() => check(newId('instance')), 'not_found');
  });
});

/* ==================================================================== store */

describe('the instance store', { skip }, () => {
  test('refuses a patch field it has no column for', async () => {
    const created = await createInstance(deps, anAsk());
    await assert.rejects(
      () =>
        pgInstanceStore(pool).update(created.instance.id, {
          // An ignored patch key would be a write that did not happen.
          notAColumn: 'x',
        } as never),
      /no column for the patched field "notAColumn"/,
    );
  });

  test('`markStopped` writes the ending once', async () => {
    const created = await createInstance(deps, anAsk());
    const store = pgInstanceStore(pool);

    const first = await store.markStopped({
      instanceId: created.instance.id,
      stopReason: 'operator',
      stoppedAt: STOPPED,
    });
    assert.equal(first?.state, 'stopped');

    const again = await store.markStopped({
      instanceId: created.instance.id,
      stopReason: 'user',
      stoppedAt: '2026-11-27T15:00:00.000Z',
    });
    assert.equal(again, null, 'a second ending changes nothing');

    const row = await store.findById(created.instance.id);
    assert.equal(row?.stopReason, 'operator');
    assert.equal(row?.stoppedAt, STOPPED);
  });

  test('`transition` refuses to move a row that is not in `from`', async () => {
    const created = await createInstance(deps, anAsk());
    const store = pgInstanceStore(pool);

    assert.equal(
      await store.transition({
        instanceId: created.instance.id,
        from: ['running'],
        patch: { state: 'stopping' },
      }),
      null,
    );
    assert.equal((await store.findById(created.instance.id))?.state, 'provisioning');
  });

  test('a wallet lists its own machines, newest first, and no other wallet’s', async () => {
    const created = await createInstance(deps, anAsk());
    await stopInstance(deps, { instanceId: created.instance.id, reason: 'user', nowIso: STOPPED });
    const second = await createInstance(deps, anAsk({ nowIso: '2026-11-27T15:00:00.000Z' }));

    const store = pgInstanceStore(pool);
    const page = await store.listByWallet(world.walletId, { limit: 10 });
    assert.deepEqual(
      page.data.map((row) => row.id),
      [second.instance.id, created.instance.id],
    );
    assert.equal(page.hasMore, false);

    const firstPage = await store.listByWallet(world.walletId, { limit: 1 });
    assert.equal(firstPage.hasMore, true);
    assert.ok(firstPage.nextCursor !== null);
    const nextPage = await store.listByWallet(world.walletId, {
      limit: 1,
      cursor: firstPage.nextCursor,
    });
    assert.deepEqual(
      nextPage.data.map((row) => row.id),
      [created.instance.id],
    );

    const stopped = await store.listByWallet(world.walletId, { state: 'stopped', limit: 10 });
    assert.deepEqual(
      stopped.data.map((row) => row.id),
      [created.instance.id],
    );

    const stranger = await seedWallet(pool);
    assert.deepEqual((await store.listByWallet(stranger.walletId, { limit: 10 })).data, []);
  });

  test('the database refuses metered seconds on a machine that never answered', async () => {
    const created = await createInstance(deps, anAsk());
    await assert.rejects(
      () =>
        pool.query('UPDATE instances SET metered_seconds = 9, charged_uc = 525 WHERE id = $1', [
          created.instance.id,
        ]),
      /ins_never_answered_never_charged/,
      'invariant I13 is the database refusing it, not this module remembering to',
    );
  });
});
