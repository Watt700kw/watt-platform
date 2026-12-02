/**
 * The meter, against a real PostgreSQL.
 *
 * There is no mock, for the reason `spec/ledger.md` §5.2 gives: a property test against
 * an engine production does not use proves nothing about production. The constraints the
 * meter depends on (`mt_zero_has_no_entry`, `metering_ticks_seq`,
 * `ins_never_answered_never_charged`, `instances_one_running`) are enforced only by the
 * engine, and several are asserted below by provoking them.
 *
 * `spec/ledger.md` §3.1 requires two of these tests: the three published equalities, and
 * the tick identity `Σ delta_n = owed(S_total)` for any tick cadence, fuzzed over random
 * rates and random tick boundaries.
 *
 * The fuzz is deterministic. It uses a linear congruential generator seeded by a
 * constant, not `Math.random`, which money code may not use (`eslint.config.js`) and
 * which would make a failure impossible to reproduce. The same generator drives the
 * database-level version further down: random tick times against a live instance,
 * checked against the `invariant_12_tick_sum` query of `scripts/reconcile.sql`.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import {
  createFixture,
  eventsOf,
  seedApiKey,
  seedCatalog,
  seedWallet,
  skipReason,
  topUp,
  type Fixture,
} from '../ledger/testing.ts';
import { hold } from '../ledger/index.ts';
import { owed, tickDeltaUc } from '../ledger/money.ts';
import { newId } from '../ledger/ids.ts';
import { machineWhat } from '../receipts/what.ts';
import {
  costDeltaUc,
  listTicks,
  meterIdentityHolds,
  tickAll,
  tickInstance,
  type StopRequest,
} from './metering.ts';

/** The rate on the landing page's hero receipt: `rtx 4090 · 24 gb` at $0.21/hr. */
const HERO_RATE = 210_000;
/** `machine_classes.provider_cost_uc_per_hour` as `seedCatalog` writes it. */
const CLASS_COST_RATE = 146_853;

const ANSWERED = '2026-11-27T14:02:11.004Z';

/* ------------------------------------------------------------ the pure arithmetic */

describe('the meter arithmetic', () => {
  test('§3.1: the three published equalities', () => {
    // Worked from the hero receipt on the landing page, so the implementation and the
    // published prices cannot disagree.
    assert.equal(owed(HERO_RATE, 9), 525);
    assert.equal(owed(HERO_RATE, 3600), 210_000);
    assert.equal(owed(1_800_000, 4324), 2_162_000);
  });

  test('I12: Σ tickDeltaUc === owed, fuzzed over 500 random rates and cadences', () => {
    const random = lcg(0x5eed_1234);
    let widestGap = 0;

    for (let round = 0; round < 500; round += 1) {
      // Rates from one micro-credit an hour to $100/hr. Flooring each tick separately
      // does the most damage at the low end.
      const rate = 1 + random(100_000_000);
      const boundaries = ascending(random, 1 + random(24), 1 + random(40_000));

      assert.ok(
        meterIdentityHolds(rate, boundaries),
        `Σ tickDeltaUc !== owed for rate ${rate} over ${JSON.stringify(boundaries)}`,
      );

      // At least one round must find a cadence where a per-tick floor would have been
      // wrong. Otherwise the test could pass on 500 cases that all divide exactly.
      const naive = boundaries.reduce<{ total: number; previous: number }>(
        (accumulator, boundary) => ({
          total: accumulator.total + owed(rate, boundary - accumulator.previous),
          previous: boundary,
        }),
        { total: 0, previous: 0 },
      );
      const last = boundaries[boundaries.length - 1] ?? 0;
      widestGap = Math.max(widestGap, Math.abs(owed(rate, last) - naive.total));
    }

    assert.ok(
      widestGap > 0,
      'the fuzz never produced a cadence where per-tick flooring differs, so it proves nothing',
    );
  });

  test('a tick delta never runs backwards', () => {
    assert.throws(() => tickDeltaUc(HERO_RATE, 10, 9), /meter never runs backwards/);
    assert.throws(() => costDeltaUc(CLASS_COST_RATE, 10, 9), /meter never runs backwards/);
  });

  test('provider cost ceils where the charge floors, so margin is never overstated', () => {
    // §3: the customer's charge rounds down and provider cost rounds up. One second of
    // the seeded class.
    assert.equal(owed(HERO_RATE, 1), 58);
    assert.equal(costDeltaUc(CLASS_COST_RATE, 0, 1), 41);
    // The cost deltas telescope like the money ones, which keeps
    // `instances.provider_cost_uc` equal to the closed form over any cadence.
    const stepped = costDeltaUc(CLASS_COST_RATE, 0, 7) + costDeltaUc(CLASS_COST_RATE, 7, 19);
    assert.equal(stepped, costDeltaUc(CLASS_COST_RATE, 0, 19));
  });
});

/* ------------------------------------------------------------------ the database */

describe('the meter', { skip: skipReason() }, () => {
  let fixture: Fixture;
  let catalog: { providerId: string; machineClassId: string; modelId: string };

  before(async () => {
    fixture = await createFixture('metering');
    catalog = await seedCatalog(fixture.pool);
  });

  after(async () => {
    await fixture.close();
  });

  /**
   * A funded wallet with one answered machine on it.
   *
   * Each call creates its own wallet, because `instances_one_running` allows a wallet one
   * live machine per slot. A test that wants two machines uses two wallets.
   */
  async function seedMachine(options: {
    balanceUc?: number;
    rateUcPerHour?: number;
    answeredAt?: string | null;
    state?: string;
    withApiKey?: { dailyCapUc: number };
    withProvider?: boolean;
    holdUc?: number;
  } = {}): Promise<{ walletId: string; instanceId: string; apiKeyId: string | null }> {
    const { walletId } = await seedWallet(fixture.pool);
    const balanceUc = options.balanceUc ?? 10_000_000;
    if (balanceUc > 0) {
      await topUp(fixture.pool, { walletId, amountUc: balanceUc, occurredAt: ANSWERED });
    }

    const apiKeyId =
      options.withApiKey === undefined
        ? null
        : await seedApiKey(fixture.pool, {
            walletId,
            dailyCapUc: options.withApiKey.dailyCapUc,
          });

    let holdId: string | null = null;
    if (options.holdUc !== undefined) {
      const placed = await hold(fixture.pool, {
        idempotencyKey: `hold:${newId('hold')}`,
        walletId,
        amountUc: options.holdUc,
        reason: 'instance_start',
        ref: { type: 'instance', id: newId('instance') },
        expiresAt: '2026-11-27T15:02:11.004Z',
        occurredAt: ANSWERED,
      });
      holdId = placed.holdId;
    }

    const instanceId = newId('instance');
    await fixture.pool.query(
      `INSERT INTO instances
         (id, wallet_id, api_key_id, machine_class_id, provider_id, provider_instance_id,
          requested, state, rate_uc_per_hour, hold_id, requested_at, answered_at)
       VALUES ($1, $2, $3, $4, $5, 'prov-1', '{"class":"rtx4090-24"}'::jsonb, $6, $7, $8,
               $9, $10)`,
      [
        instanceId,
        walletId,
        apiKeyId,
        catalog.machineClassId,
        options.withProvider === false ? null : catalog.providerId,
        options.state ?? 'running',
        options.rateUcPerHour ?? HERO_RATE,
        holdId,
        ANSWERED,
        options.answeredAt === undefined ? ANSWERED : options.answeredAt,
      ],
    );
    return { walletId, instanceId, apiKeyId };
  }

  async function instanceRow(instanceId: string): Promise<Record<string, unknown>> {
    const row = await fixture.pool.one('SELECT * FROM instances WHERE id = $1', [instanceId]);
    assert.ok(row !== null);
    return row;
  }

  async function receiptsOf(
    instanceId: string,
  ): Promise<{ hour: string; amountUc: number; state: string; line: Record<string, unknown> }[]> {
    const result = await fixture.pool.query(
      `SELECT hour, amount_uc, provider_cost_uc, entry_count, state, line
         FROM receipts
        WHERE ref_type = 'instance' AND ref_id = $1
        ORDER BY hour`,
      [instanceId],
    );
    return result.rows.map((row) => ({
      hour: row['hour'] as string,
      amountUc: row['amount_uc'] as number,
      state: row['state'] as string,
      line: row['line'] as Record<string, unknown>,
    }));
  }

  async function balanceUcOf(walletId: string): Promise<{ balanceUc: number; heldUc: number }> {
    const row = await fixture.pool.one(
      'SELECT balance_uc, held_uc FROM balances WHERE wallet_id = $1',
      [walletId],
    );
    assert.ok(row !== null);
    return { balanceUc: row['balance_uc'] as number, heldUc: row['held_uc'] as number };
  }

  /* ---------------------------------------------------------------- the happy path */

  test('nine seconds of the hero machine charges 525 uc, once, with the published line', async () => {
    const { walletId, instanceId } = await seedMachine();

    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );

    assert.equal(report.outcome, 'charged');
    assert.equal(report.tickSeq, 1);
    assert.equal(report.cumulativeSeconds, 9);
    assert.equal(report.secondsDelta, 9);
    assert.equal(report.amountUc, 525);
    assert.equal(report.providerCostUc, costDeltaUc(CLASS_COST_RATE, 0, 9));
    assert.ok(report.entryId !== null);
    assert.equal(report.stopRequired, null);

    // The tick row, the entry it points at, and the instance's own figures.
    const ticks = await listTicks(fixture.pool, instanceId);
    assert.equal(ticks.length, 1);
    assert.equal(ticks[0]?.amountUc, 525);
    assert.equal(ticks[0]?.ledgerEntryId, report.entryId);
    assert.equal(ticks[0]?.isFinal, false);

    const instance = await instanceRow(instanceId);
    assert.equal(instance['metered_seconds'], 9);
    assert.equal(instance['charged_uc'], 525);
    assert.equal(instance['last_tick_seq'], 1);

    const entries = await fixture.pool.query(
      `SELECT kind, amount_uc, provider_cost_uc, cost_basis, product_line
         FROM ledger_entries WHERE ref_type = 'instance' AND ref_id = $1`,
      [instanceId],
    );
    assert.equal(entries.rows.length, 1);
    assert.equal(entries.rows[0]?.['kind'], 'machine_meter');
    assert.equal(entries.rows[0]?.['amount_uc'], 525);
    assert.deepEqual(entries.rows[0]?.['cost_basis'], {
      unit: 'second',
      rate_uc_per_hour: HERO_RATE,
      seconds_from: 0,
      seconds_to: 9,
    });

    // The hashed receipt line.
    const receipts = await receiptsOf(instanceId);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.hour, '2026-11-27T14');
    assert.equal(receipts[0]?.amountUc, 525);
    assert.equal(receipts[0]?.line['what'], 'rtx 4090 · 9s');
    assert.equal(receipts[0]?.line['metered_seconds'], 9);
    assert.equal(receipts[0]?.line['from'], ANSWERED);

    const { balanceUc } = await balanceUcOf(walletId);
    assert.equal(balanceUc, 10_000_000 - 525);

    const events = await eventsOf(fixture.pool, walletId);
    const started = events.filter((event) => event.name === 'meter.started');
    assert.equal(started.length, 1);
    assert.equal(started[0]?.payload['rate_uc_per_hour'], HERO_RATE);
    assert.equal(started[0]?.payload['started_at'], ANSWERED);
    assert.equal(started[0]?.refType, 'instance');
  });

  test('a machine polled twice in the same second writes a tick row and no entry', async () => {
    const { walletId, instanceId } = await seedMachine();
    await tickInstance(fixture.pool, { id: instanceId }, { throughAt: '2026-11-27T14:02:20.118Z' });

    // 400 ms later. No whole second has passed, so `owed` has not moved.
    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.518Z' },
    );

    assert.equal(report.outcome, 'zero');
    assert.equal(report.amountUc, 0);
    assert.equal(report.secondsDelta, 0);
    assert.equal(report.entryId, null, 'a zero tick writes no entry — §4.4');
    assert.ok(report.receiptId !== null, 'and still produces a receipt line');

    const ticks = await listTicks(fixture.pool, instanceId);
    assert.equal(ticks.length, 2, '§4.4: the zero tick is recorded');
    assert.equal(ticks[1]?.amountUc, 0);
    assert.equal(
      ticks[1]?.ledgerEntryId,
      null,
      'mt_zero_has_no_entry: a zero tick must not claim an entry',
    );
    assert.equal(ticks[1]?.providerCostUc, 0, '§8.2: no entry, so no provider cost either');

    const entries = await fixture.pool.query(
      `SELECT id FROM ledger_entries WHERE ref_type = 'instance' AND ref_id = $1`,
      [instanceId],
    );
    assert.equal(entries.rows.length, 1, 'still one entry, from the first tick');

    const { balanceUc } = await balanceUcOf(walletId);
    assert.equal(balanceUc, 10_000_000 - 525);
  });

  /* ------------------------------------------------------------- the hour buckets */

  test('§8.1: a machine crossing an hour boundary gets a second receipt, each with its own window', async () => {
    const { instanceId } = await seedMachine();
    const answeredAt = ANSWERED;
    assert.equal(answeredAt, '2026-11-27T14:02:11.004Z');

    // 14:59:55 → 3464 s, 15:00:10 → 3479 s, 15:00:20 → 3489 s. Two of the three land in
    // the second hour. With one tick per hour, a per-tick basis and a per-receipt basis
    // would be identical, so the second entry on one receipt is what distinguishes them.
    const first = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:59:55.004Z' },
    );
    const second = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T15:00:10.004Z' },
    );
    const third = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T15:00:20.004Z' },
    );

    assert.equal(first.cumulativeSeconds, 3464);
    assert.equal(third.cumulativeSeconds, 3489);
    assert.equal(first.amountUc + second.amountUc + third.amountUc, owed(HERO_RATE, 3489));

    const receipts = await receiptsOf(instanceId);
    assert.equal(receipts.length, 2, '§8.1: one receipt per UTC hour, not one per instance');
    assert.equal(receipts[0]?.hour, '2026-11-27T14');
    assert.equal(receipts[1]?.hour, '2026-11-27T15');

    // Each line's own figures. `assertLineArithmetic` would have refused to hash a basis
    // that described one tick rather than the receipt's whole window.
    assert.deepEqual(receipts[0]?.line['basis'], {
      unit: 'second',
      rate_uc_per_hour: HERO_RATE,
      seconds_from: 0,
      seconds_to: 3464,
    });
    assert.equal(receipts[0]?.amountUc, owed(HERO_RATE, 3464));
    assert.equal(receipts[0]?.line['metered_seconds'], 3464);
    assert.equal(receipts[0]?.line['what'], machineWhat('rtx 4090', 3464));
    assert.equal(receipts[0]?.line['what'], 'rtx 4090 · 57m 44s');

    assert.deepEqual(receipts[1]?.line['basis'], {
      unit: 'second',
      rate_uc_per_hour: HERO_RATE,
      seconds_from: 3464,
      seconds_to: 3489,
    });
    assert.equal(receipts[1]?.amountUc, owed(HERO_RATE, 3489) - owed(HERO_RATE, 3464));
    assert.equal(receipts[1]?.line['metered_seconds'], 25);
    assert.equal(receipts[1]?.line['what'], 'rtx 4090 · 25s');
    assert.equal(receipts[1]?.line['from'], '2026-11-27T15:00:00.000Z');

    // §8.2 / I11, from the two lines alone: the receipts partition the rental.
    const total = receipts.reduce((sum, receipt) => sum + receipt.amountUc, 0);
    assert.equal(total, owed(HERO_RATE, 3489));
  });

  /* ------------------------------------------------- the four ways a tick does nothing */

  test('step 1: a machine that is not running is not charged', async () => {
    const { instanceId } = await seedMachine({ state: 'stopping' });
    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );
    assert.equal(report.outcome, 'not_running');
    assert.equal(report.detail, 'stopping');
    assert.equal((await listTicks(fixture.pool, instanceId)).length, 0);
  });

  test('step 2: a machine that never answered has no meter', async () => {
    const { instanceId } = await seedMachine({ answeredAt: null });
    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );
    assert.equal(report.outcome, 'never_answered');
    assert.equal((await listTicks(fixture.pool, instanceId)).length, 0);

    const instance = await instanceRow(instanceId);
    assert.equal(instance['charged_uc'], 0, 'I13: never answered, never charged');
  });

  test('step 1: nothing runs after the final tick, however often it is asked', async () => {
    const { instanceId } = await seedMachine();
    const final = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z', isFinal: true, stopReason: 'user' },
    );
    assert.equal(final.outcome, 'charged');
    assert.equal(final.isFinal, true);

    for (const throughAt of ['2026-11-27T14:02:20.118Z', '2026-11-27T14:09:00.000Z']) {
      const again = await tickInstance(fixture.pool, { id: instanceId }, { throughAt });
      assert.equal(again.outcome, 'already_final');
    }
    assert.equal((await listTicks(fixture.pool, instanceId)).length, 1);
  });

  test('step 5: a tick sequence another writer already took is swallowed, not thrown', async () => {
    const { walletId, instanceId } = await seedMachine();
    const first = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );
    assert.ok(first.receiptId !== null);
    const balanceBefore = await balanceUcOf(walletId);

    // A writer that did not take the instance lock, such as a repair script, lands on
    // tick_seq 2 between this meter's read and its insert. The `metering_ticks_seq`
    // index makes that harmless, and §7.3 step 5 says to swallow it.
    await fixture.pool.query(
      `INSERT INTO metering_ticks
         (id, instance_id, wallet_id, tick_seq, cumulative_seconds, seconds_delta,
          rate_uc_per_hour, amount_uc, receipt_id, through_at)
       VALUES ($1, $2, $3, 2, 9, 0, $4, 0, $5, '2026-11-27T14:02:21.000Z')`,
      [newId('meteringTick'), instanceId, walletId, HERO_RATE, first.receiptId],
    );

    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:30.118Z' },
    );
    assert.equal(report.outcome, 'duplicate');
    assert.equal(report.detail, 'tick_seq_taken');

    // The charge that went with it rolled back, because they share a transaction.
    assert.deepEqual(await balanceUcOf(walletId), balanceBefore);
    const entries = await fixture.pool.query(
      `SELECT id FROM ledger_entries WHERE ref_type = 'instance' AND ref_id = $1`,
      [instanceId],
    );
    assert.equal(entries.rows.length, 1, 'no second entry for the tick that lost the race');
  });

  /* ------------------------------------------------------------- clocks and lateness */

  test('a late poll cannot make the meter run backwards', async () => {
    const { walletId, instanceId } = await seedMachine();
    await tickInstance(fixture.pool, { id: instanceId }, { throughAt: '2026-11-27T14:03:11.004Z' });
    const after = await balanceUcOf(walletId);

    // A poll whose `through_at` is before the last tick's: a late delivery, or a clock
    // that stepped. `tickDeltaUc` would throw on the negative window.
    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:30.000Z' },
    );
    assert.equal(report.outcome, 'zero');
    assert.equal(report.cumulativeSeconds, 60, 'the meter holds its mark');
    assert.deepEqual(await balanceUcOf(walletId), after);

    const instance = await instanceRow(instanceId);
    assert.equal(instance['metered_seconds'], 60);
  });

  /* --------------------------------------------------------------------- the hold */

  test('§10: the start hold is released by the first successful tick, before the charge', async () => {
    // The balance is exactly the hold. With the hold still in place, the first tick's
    // charge would be refused by the balance the hold reserved for this machine.
    const holdUc = 60_000;
    const { walletId, instanceId } = await seedMachine({ balanceUc: holdUc, holdUc });
    assert.deepEqual(await balanceUcOf(walletId), { balanceUc: holdUc, heldUc: holdUc });

    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );

    assert.equal(report.outcome, 'charged', 'a machine is not refused by its own hold');
    assert.equal(report.amountUc, 525);
    assert.deepEqual(await balanceUcOf(walletId), {
      balanceUc: holdUc - 525,
      heldUc: 0,
    });
    assert.equal(
      report.availableAfterUc,
      holdUc - 525,
      'available is read after the release, so a funded machine is not stopped on tick 1',
    );
    assert.equal(report.stopRequired, null);

    const holdRow = await fixture.pool.one(
      'SELECT state FROM holds WHERE wallet_id = $1',
      [walletId],
    );
    assert.equal(holdRow?.['state'], 'released');
  });

  /* ------------------------------------------------------------ running out of money */

  test('§10.1: a wallet that cannot pay the tick is reported for a stop, and nothing is written', async () => {
    // 400 uc buys six seconds at the hero rate. Nine seconds costs 525.
    const { walletId, instanceId } = await seedMachine({ balanceUc: 400 });

    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );

    assert.equal(report.outcome, 'refused');
    assert.equal(report.detail, 'insufficient_balance');
    assert.deepEqual(report.stopRequired, {
      instanceId,
      walletId,
      reason: 'balance_exhausted',
      availableUc: 400,
      occurredAt: '2026-11-27T14:02:20.118Z',
    });

    // A refusal costs nothing (`spec/errors.md` §2), and because the tick shares the
    // charge's transaction, no tick is written either.
    assert.equal((await listTicks(fixture.pool, instanceId)).length, 0);
    assert.deepEqual(await balanceUcOf(walletId), { balanceUc: 400, heldUc: 0 });
    const instance = await instanceRow(instanceId);
    assert.equal(instance['metered_seconds'], 0);
    assert.equal(instance['charged_uc'], 0);
  });

  test('the seconds a refused tick could not charge are billed by the next one, once', async () => {
    const { walletId, instanceId } = await seedMachine({ balanceUc: 400 });
    const refused = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );
    assert.equal(refused.outcome, 'refused');

    await topUp(fixture.pool, { walletId, amountUc: 1_000_000, occurredAt: ANSWERED });
    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:30.118Z' },
    );

    // I12 across the gap: one tick covers the whole window in closed form. No seconds
    // are lost and none are charged twice.
    assert.equal(report.outcome, 'charged');
    assert.equal(report.cumulativeSeconds, 19);
    assert.equal(report.amountUc, owed(HERO_RATE, 19));

    const ticks = await listTicks(fixture.pool, instanceId);
    assert.equal(ticks.length, 1);
    assert.equal(
      ticks.reduce((sum, tick) => sum + tick.amountUc, 0),
      owed(HERO_RATE, 19),
      'invariant_12_tick_sum: Σ amount_uc = floor(rate × metered_seconds / 3600)',
    );
  });

  test('a balance spent down to nothing by a successful tick asks for the stop', async () => {
    // 525 uc exactly: the tick succeeds and leaves available at zero, which is §10.1's
    // stop threshold.
    const { instanceId } = await seedMachine({ balanceUc: 525 });
    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );

    assert.equal(report.outcome, 'charged');
    assert.equal(report.availableAfterUc, 0);
    assert.equal(report.stopRequired?.reason, 'balance_exhausted');
    assert.equal(report.stopRequired?.availableUc, 0);
  });

  test("a key's exhausted spend cap refuses the tick and asks for the machine to be stopped", async () => {
    const { instanceId } = await seedMachine({ withApiKey: { dailyCapUc: 100 } });
    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );
    assert.equal(report.outcome, 'refused');
    assert.equal(report.detail, 'spend_cap_exceeded');
    /* A machine that cannot be billed is stopped; it does not keep running. */
    assert.equal(report.stopRequired?.reason, 'spend_cap_reached');
    assert.equal(report.stopRequired?.instanceId, instanceId);
    assert.equal((await listTicks(fixture.pool, instanceId)).length, 0);
  });

  /* -------------------------------------------------------------------- the final tick */

  test('step 8: the final tick closes the meter and emits meter.stopped with every receipt', async () => {
    const { walletId, instanceId } = await seedMachine();
    await tickInstance(fixture.pool, { id: instanceId }, { throughAt: '2026-11-27T14:59:55.004Z' });

    const final = await tickInstance(
      fixture.pool,
      { id: instanceId },
      {
        throughAt: '2026-11-27T15:00:10.004Z',
        isFinal: true,
        stopReason: 'provider_dropped',
      },
    );
    assert.equal(final.outcome, 'charged');

    const ticks = await listTicks(fixture.pool, instanceId);
    assert.equal(ticks.length, 2);
    assert.equal(ticks[1]?.isFinal, true);

    const instance = await instanceRow(instanceId);
    assert.equal(instance['stopped_at'], '2026-11-27 15:00:10.004+00');
    assert.equal(instance['stop_reason'], 'provider_dropped');
    assert.equal(instance['metered_seconds'], 3479);
    assert.equal(instance['charged_uc'], owed(HERO_RATE, 3479));

    const stopped = (await eventsOf(fixture.pool, walletId)).filter(
      (event) => event.name === 'meter.stopped',
    );
    assert.equal(stopped.length, 1);
    const payload = stopped[0]?.payload ?? {};
    assert.equal(payload['stop_reason'], 'provider_dropped');
    assert.equal(payload['metered_seconds'], 3479);
    assert.equal(payload['charged_uc'], owed(HERO_RATE, 3479));
    assert.equal(payload['tick_count'], 2);
    assert.equal(payload['final_tick_seq'], 2);
    assert.equal(payload['started_at'], ANSWERED);

    // The list is complete, including the receipt the final charge itself created,
    // because the charge and the tick share a transaction.
    const receiptIds = payload['receipt_ids'] as string[];
    const receipts = await fixture.pool.query(
      `SELECT id FROM receipts WHERE ref_type = 'instance' AND ref_id = $1 ORDER BY hour, id`,
      [instanceId],
    );
    assert.equal(receipts.rows.length, 2);
    assert.deepEqual(receiptIds, receipts.rows.map((row) => row['id']));
  });

  test('the final tick uses the final key, so a repeat is one charge', async () => {
    const { instanceId } = await seedMachine();
    const final = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z', isFinal: true, stopReason: 'user' },
    );

    const key = await fixture.pool.one(
      'SELECT key, state FROM idempotency_keys WHERE entry_id = $1',
      [final.entryId],
    );
    assert.equal(key?.['key'], `meter:${instanceId}:final`);
    assert.equal(key?.['state'], 'completed');
  });

  test('a charge made whose tick row was lost never writes a second tick row', async () => {
    // The guard that keeps `Σ metering_ticks.amount_uc` equal to the closed form. The
    // state is staged: the first tick is taken, its tick row is deleted as if lost after
    // the charge committed, and the identical tick is requested again.
    const { instanceId } = await seedMachine();
    const request = {
      throughAt: '2026-11-27T14:02:20.118Z',
      isFinal: true,
      stopReason: 'user',
    } as const;

    const first = await tickInstance(fixture.pool, { id: instanceId }, request);
    assert.equal(first.outcome, 'charged');

    await fixture.pool.query('DELETE FROM metering_ticks WHERE instance_id = $1', [instanceId]);
    await fixture.pool.query(
      `UPDATE instances
          SET metered_seconds = 0, charged_uc = 0, provider_cost_uc = 0, last_tick_seq = 0,
              last_tick_at = NULL, stopped_at = NULL, stop_reason = NULL
        WHERE id = $1`,
      [instanceId],
    );

    const report = await tickInstance(fixture.pool, { id: instanceId }, request);
    assert.equal(report.outcome, 'duplicate');
    assert.equal(report.detail, 'charge_already_made');
    assert.equal(
      (await listTicks(fixture.pool, instanceId)).length,
      0,
      'a second tick row for one charge would double-count it against the closed form',
    );
  });

  /* --------------------------------------------------------------- the provider cost */

  test('the purchased offer overrides the catalog estimate, and a reported figure overrides both', async () => {
    const { instanceId } = await seedMachine();
    await fixture.pool.query(
      `INSERT INTO machine_offers
         (id, machine_class_id, provider_id, provider_sku, region, available,
          available_count, provider_cost_uc_per_hour, observed_at)
       VALUES ($1, $2, $3, 'sku-offer', 'eu-1', true, 2, 120000, now())`,
      [newId('machineOffer'), catalog.machineClassId, catalog.providerId],
    );

    const fromOffer = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );
    assert.equal(fromOffer.providerCostUc, costDeltaUc(120_000, 0, 9));

    // A provider that reports its own total: the tick books the difference against what
    // the instance has already recorded, never a negative.
    const reported = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:30.118Z', providerReportedCostUc: 1_000 },
    );
    assert.equal(reported.providerCostUc, 1_000 - fromOffer.providerCostUc);

    const revised = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:40.118Z', providerReportedCostUc: 1 },
    );
    assert.equal(revised.providerCostUc, 0, 'a revised-down total is clamped, never negative');

    const instance = await instanceRow(instanceId);
    assert.equal(instance['provider_cost_uc'], 1_000);
  });

  test('a machine with no provider books no cost, because charge() refuses a cost without one', async () => {
    const { instanceId } = await seedMachine({ withProvider: false });
    const report = await tickInstance(
      fixture.pool,
      { id: instanceId },
      { throughAt: '2026-11-27T14:02:20.118Z' },
    );
    assert.equal(report.outcome, 'charged');
    assert.equal(report.amountUc, 525);
    assert.equal(report.providerCostUc, 0);
  });

  /* --------------------------------------------------------------------- the job loop */

  /**
   * Parks every machine the earlier tests left running.
   *
   * `tickAll` acts on every running instance, so it sees machines that earlier tests
   * left running and unfunded. Parking them keeps each assertion below about the
   * machines its own test seeded.
   */
  async function parkEverythingRunning(): Promise<void> {
    await fixture.pool.query(
      `UPDATE instances SET state = 'stopped' WHERE state IN ('running', 'starting', 'stopping')`,
    );
  }

  test('tickAll meters every running machine and hands each stop to the lifecycle', async () => {
    await parkEverythingRunning();
    const rich = await seedMachine({ balanceUc: 10_000_000 });
    const poor = await seedMachine({ balanceUc: 400 });
    const stopped = await seedMachine({ state: 'stopped' });

    const stops: StopRequest[] = [];
    const run = await tickAll(fixture.pool, {
      nowIso: '2026-11-27T14:02:20.118Z',
      stop: async (request) => {
        stops.push(request);
      },
    });

    const metered = run.reports.filter((report) => report.outcome === 'charged');
    assert.ok(
      metered.some((report) => report.instanceId === rich.instanceId),
      'the funded machine was metered',
    );
    assert.ok(
      !run.reports.some((report) => report.instanceId === stopped.instanceId),
      'a stopped machine is not even looked at — the query excludes it',
    );

    assert.equal(stops.length, 1);
    assert.equal(stops[0]?.instanceId, poor.instanceId);
    assert.equal(stops[0]?.reason, 'balance_exhausted');
    assert.equal(stops[0]?.walletId, poor.walletId, 'the stopper is told whose wallet it is');
    assert.deepEqual(run.failures, []);
  });

  test('tickAll keeps metering when one machine throws', async () => {
    await parkEverythingRunning();
    const healthy = await seedMachine();
    const broken = await seedMachine();
    // A frozen wallet makes `charge()` throw `wallet_frozen`, which is not one of the two
    // refusals the meter turns into a report. It is a failure, and it must cost one
    // machine's tick rather than the whole pass.
    await fixture.pool.query(
      `UPDATE wallets SET status = 'frozen', frozen_at = now() WHERE id = $1`,
      [broken.walletId],
    );

    const run = await tickAll(fixture.pool, { nowIso: '2026-11-27T14:02:25.118Z' });

    assert.equal(run.failures.length, 1);
    assert.equal(run.failures[0]?.instanceId, broken.instanceId);
    assert.match(run.failures[0]?.error.message ?? '', /frozen/i);
    assert.ok(
      run.reports.some(
        (report) => report.instanceId === healthy.instanceId && report.outcome === 'charged',
      ),
      'the healthy machine was still metered',
    );
  });

  test('a stopper that throws fails one stop, not the pass', async () => {
    await parkEverythingRunning();
    const poor = await seedMachine({ balanceUc: 400 });
    const run = await tickAll(fixture.pool, {
      nowIso: '2026-11-27T14:02:20.118Z',
      stop: async () => {
        throw new Error('the lifecycle is down');
      },
    });
    assert.equal(run.stopsRequested.length, 1);
    assert.equal(run.stopsRequested[0]?.instanceId, poor.instanceId);
    assert.equal(run.failures.length, 1);
    assert.match(run.failures[0]?.error.message ?? '', /lifecycle is down/);
  });

  /* ------------------------------------------------- the identity, against the engine */

  test('I12 holds against the database over a fuzzed cadence, at a rate with fractions', async () => {
    // The rate matters. 1,800,000 uc/hr is exactly 500 uc a second, so flooring each tick
    // separately loses nothing at that rate and a fuzz there could not detect the defect
    // §3.1 warns about. The hero rate, 210,000/3600 = 58.33 uc a second, has a fraction
    // to lose at every boundary.
    for (const rate of [1_800_000, HERO_RATE] as const) {
      const random = lcg(0xc0ffee);
      const { instanceId } = await seedMachine({
        balanceUc: 500_000_000,
        rateUcPerHour: rate,
      });

      // Random gaps in milliseconds, so both sub-second and multi-minute polls occur.
      let atMs = Date.parse(ANSWERED);
      for (let step = 0; step < 40; step += 1) {
        atMs += random(300_000);
        await tickInstance(
          fixture.pool,
          { id: instanceId },
          { throughAt: new Date(atMs).toISOString() },
        );
      }
      await tickInstance(
        fixture.pool,
        { id: instanceId },
        { throughAt: new Date(atMs + 1_000).toISOString(), isFinal: true, stopReason: 'user' },
      );

      const ticks = await listTicks(fixture.pool, instanceId);
      const instance = await instanceRow(instanceId);
      const metered = instance['metered_seconds'] as number;
      assert.ok(metered > 3600, `the fuzz must cross an hour boundary; it reached ${metered}s`);

      // `invariant_12_tick_sum` and `invariant_12_seconds` from `scripts/reconcile.sql`.
      assert.equal(
        ticks.reduce((sum, tick) => sum + tick.amountUc, 0),
        owed(rate, metered),
        `rate ${rate}: Σ metering_ticks.amount_uc = floor(rate × metered_seconds / 3600)`,
      );
      assert.equal(
        ticks.reduce((sum, tick) => sum + tick.secondsDelta, 0),
        metered,
        `rate ${rate}: Σ seconds_delta = instances.metered_seconds`,
      );
      assert.equal(instance['charged_uc'], owed(rate, metered));

      // The receipts partition it, hour by hour, with nothing lost at the boundaries.
      const receipts = await receiptsOf(instanceId);
      assert.ok(receipts.length > 1, 'more than one hour, so more than one receipt');
      assert.equal(
        receipts.reduce((sum, receipt) => sum + receipt.amountUc, 0),
        owed(rate, metered),
        `rate ${rate}: I11 over every receipt — the hour buckets sum to the closed form`,
      );
      // Every tick with money points at an entry, and every zero tick points at none.
      for (const tick of ticks) {
        assert.equal(
          tick.ledgerEntryId === null,
          tick.amountUc === 0,
          `tick ${tick.tickSeq}: mt_zero_has_no_entry, and its converse for a non-zero tick`,
        );
      }
    }
  });
});

/* ---------------------------------------------------------------------- the generator */

/**
 * A linear congruential generator, so the fuzz is reproducible and float-free.
 *
 * `Math.random` is banned in money code (`eslint.config.js`), and a seeded generator
 * lets a failing case be re-run. The constants are from Numerical Recipes, and the
 * arithmetic is integer throughout.
 */
function lcg(seed: number): (bound: number) => number {
  let state = seed >>> 0;
  return (bound: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state % bound;
  };
}

/** `count` strictly ascending boundaries, each a random step above the last. */
function ascending(
  random: (bound: number) => number,
  count: number,
  maxStep: number,
): readonly number[] {
  const boundaries: number[] = [];
  let at = 0;
  for (let index = 0; index < count; index += 1) {
    at += 1 + random(maxStep);
    boundaries.push(at);
  }
  return boundaries;
}
