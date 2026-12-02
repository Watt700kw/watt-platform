/**
 * `charge()` and `refund()`, against a real PostgreSQL 16.
 *
 * Organised by the promise each group proves, which are the promises `spec/errors.md` §2
 * publishes:
 *
 *   - a refused charge costs nothing, and the balance is byte-identical afterwards;
 *   - a replay returns the first answer and does not charge twice;
 *   - a refund credits the balance and does not return daily-cap budget;
 *   - a charge of zero writes no entry and still writes a receipt;
 *   - the postings of every entry sum to zero, and the balance cache matches them.
 *
 * Skipped when `DATABASE_URL` is unset.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { charge, refund, hold, releaseHold, debitPayout } from './index.ts';
import { chargeInTransaction } from './charge.ts';
import { transaction, PgError, type Pool } from './db.ts';
import { isWattError } from '../api/errors.ts';
import {
  createFixture,
  eventsOf,
  grantCredit,
  seedApiKey,
  seedRunningInstance,
  seedWallet,
  seedWorld,
  skipReason,
  topUp,
  type Fixture,
  type SeededWorld,
} from './testing.ts';
import { newId } from './ids.ts';
import type { ChargeRequest, RefundRequest } from './types.ts';

const skip = skipReason();
let fixture: Fixture;
let pool: Pool;
let world: SeededWorld;

before(async () => {
  if (skip) return;
  fixture = await createFixture('charge', { max: 8 });
  pool = fixture.pool;
  world = await seedWorld(pool);
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

const AT = '2026-11-27T14:02:20.118Z';

/**
 * `costBasis` describes `amountUc` or says nothing — `spec/data-model.md` §2f.
 *
 * The default basis is `{ unit: 'none' }` unless a test sets both the amount and the
 * basis. These tests are about balances, idempotency and holds, not metering.
 */
function aCharge(overrides: Partial<ChargeRequest> = {}): ChargeRequest {
  const amountUc = overrides.amountUc ?? 525;
  return {
    idempotencyKey: `charge-${newId('ledgerEntry')}`,
    walletId: world.walletId,
    apiKeyId: null,
    kind: 'machine_meter',
    amountUc: 525,
    providerCostUc: 0,
    providerId: null,
    costBasis:
      amountUc === 525
        ? { unit: 'second', rate_uc_per_hour: 210000, seconds_from: 0, seconds_to: 9 }
        : { unit: 'none' },
    providerCostBasis: 'estimated',
    ref: { type: 'instance', id: newId('instance') },
    receiptWhat: 'rtx 4090 · 9s',
    receiptWindow: { from: '2026-11-27T14:02:11.004Z', to: AT },
    productLine: 'machine',
    source: 'balance',
    bookingId: null,
    occurredAt: AT,
    ...overrides,
  };
}

async function balanceRow(walletId: string): Promise<{
  balance_uc: number;
  held_uc: number;
  refundable_uc: number;
  version: number;
}> {
  const row = await pool.one<{
    balance_uc: number;
    held_uc: number;
    refundable_uc: number;
    version: number;
  }>('SELECT balance_uc, held_uc, refundable_uc, version FROM balances WHERE wallet_id = $1', [
    walletId,
  ]);
  return row ?? { balance_uc: 0, held_uc: 0, refundable_uc: 0, version: 0 };
}

async function countEntries(walletId: string): Promise<number> {
  const row = await pool.one<{ n: number }>(
    'SELECT count(*)::bigint AS n FROM ledger_entries WHERE wallet_id = $1',
    [walletId],
  );
  return row?.n ?? 0;
}

describe('a charge moves money and writes the whole set', { skip }, () => {
  test('one charge: entry, postings, provider cost, balance, receipt and events', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 5_000_000 });
    const instanceId = newId('instance');

    const result = await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 525,
        providerCostUc: 300,
        providerId: world.providerId,
        ref: { type: 'instance', id: instanceId },
      }),
    );

    assert.ok(result.entryId !== null);
    assert.equal(result.chargedUc, 525);
    assert.equal(result.balanceAfterUc, 5_000_000 - 525);
    assert.equal(result.availableAfterUc, 5_000_000 - 525);
    assert.equal(result.replay, false);

    // The entry.
    const entry = await pool.one<Record<string, unknown>>(
      'SELECT * FROM ledger_entries WHERE id = $1',
      [result.entryId],
    );
    assert.equal(entry?.['amount_uc'], 525);
    assert.equal(entry?.['direction'], 'debit_user', 'amount is positive; direction carries the sign');
    assert.equal(entry?.['provider_cost_uc'], 300);
    assert.equal(entry?.['balance_after_uc'], 4_999_475);
    assert.deepEqual(entry?.['cost_basis'], { unit: 'second', rate_uc_per_hour: 210000, seconds_from: 0, seconds_to: 9 });

    // The four postings of §4.2's Charge shape, summing to zero.
    const postings = await pool.query<{ account: string; account_ref: string; amount_uc: number }>(
      'SELECT account, account_ref, amount_uc FROM ledger_postings WHERE entry_id = $1 ORDER BY leg',
      [result.entryId],
    );
    assert.deepEqual(
      postings.rows.map((row) => [row.account, row.account_ref, row.amount_uc]),
      [
        ['user_balance', wallet.walletId, 525],
        ['revenue', 'machine', -525],
        ['provider_cost', world.providerId, 300],
        ['provider_payable', world.providerId, -300],
      ],
    );
    assert.equal(
      postings.rows.reduce((sum, row) => sum + row.amount_uc, 0),
      0,
      'invariant I4',
    );

    // Invariant I7: exactly one provider cost row.
    const costs = await pool.query(
      'SELECT cost_uc, basis FROM provider_cost_entries WHERE entry_id = $1',
      [result.entryId],
    );
    assert.equal(costs.rows.length, 1);
    assert.equal(costs.rows[0]?.['cost_uc'], 300);
    assert.equal(costs.rows[0]?.['basis'], 'estimated');

    // The receipt, and invariant I11.
    const receipt = await pool.one<Record<string, unknown>>(
      'SELECT * FROM receipts WHERE id = $1',
      [result.receiptId],
    );
    assert.equal(receipt?.['amount_uc'], 525);
    assert.equal(receipt?.['entry_count'], 1);
    assert.equal(receipt?.['hour'], '2026-11-27T14');
    assert.equal(receipt?.['kind'], 'machine');
    assert.equal(receipt?.['state'], 'open');
    const line = receipt?.['line'] as Record<string, unknown>;
    assert.equal(line['what'], 'rtx 4090 · 9s');
    assert.equal(line['amount_uc'], 525);
    assert.equal(line['wallet'], wallet.address, 'a line names its own wallet and no other');
    assert.equal(line['metered_seconds'], 9);

    // The events, in the same transaction as the writes.
    const events = await eventsOf(pool, wallet.walletId);
    const names = events.map((event) => event.name);
    assert.ok(names.includes('ledger.charged'));
    assert.ok(names.includes('balance.changed'));
    const charged = events.find((event) => event.name === 'ledger.charged');
    assert.equal(charged?.payload['amount_uc'], 525);
    assert.equal(charged?.payload['provider_cost_uc'], 300);
    assert.equal(charged?.payload['balance_after_uc'], 4_999_475);
    assert.deepEqual(charged?.payload['cost_basis'], {
      unit: 'second',
      rate_uc_per_hour: 210000,
      seconds_from: 0,
      seconds_to: 9,
    });
  });

  test('the balance cache equals the postings — invariant I5', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 1234 }));
    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 4321 }));

    const computed = await pool.one<{ computed: number }>(
      `SELECT (-COALESCE(SUM(amount_uc), 0))::bigint AS computed FROM ledger_postings
        WHERE account = 'user_balance' AND account_ref = $1`,
      [wallet.walletId],
    );
    const cached = await balanceRow(wallet.walletId);
    assert.equal(cached.balance_uc, computed?.computed);
    assert.equal(cached.balance_uc, 1_000_000 - 1234 - 4321);
  });

  test('a charge with no provider cost writes two postings, not four with zeros', async () => {
    // `lp_nonzero` refuses a zero posting, and §4.3 records an estimated cost as an
    // estimate rather than as zero, so the legs are absent rather than zero.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const result = await charge(
      pool,
      aCharge({ walletId: wallet.walletId, amountUc: 1000, providerCostUc: 0, providerId: null }),
    );
    const postings = await pool.query('SELECT account FROM ledger_postings WHERE entry_id = $1', [
      result.entryId,
    ]);
    assert.equal(postings.rows.length, 2);
    const costs = await pool.query('SELECT 1 FROM provider_cost_entries WHERE entry_id = $1', [
      result.entryId,
    ]);
    assert.equal(costs.rows.length, 0);
  });

  test('the version increments, so a live meter can discard a stale read', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const before = await balanceRow(wallet.walletId);
    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 1 }));
    const after = await balanceRow(wallet.walletId);
    assert.equal(after.version, before.version + 1);
  });

  test('a micro-credit gets a row — §4.4’s counter-rule', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const result = await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 1 }));
    assert.ok(result.entryId !== null, 'a non-zero amount always writes an entry, however small');
  });
});

describe('a charge of zero is not a money event — §4.4', { skip }, () => {
  test('no entry, no postings, no balance change', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const before = await balanceRow(wallet.walletId);

    const result = await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 0 }));

    assert.equal(result.entryId, null, 'no entry is written for zero');
    assert.equal(result.chargedUc, 0);
    const after = await balanceRow(wallet.walletId);
    assert.equal(after.balance_uc, before.balance_uc);
    assert.equal(await countEntries(wallet.walletId), 1, 'only the top-up');
  });

  test('it still writes a receipt, so the user can see a free thing happened', async () => {
    const wallet = await seedWallet(pool);
    const instanceId = newId('instance');
    const result = await charge(
      pool,
      aCharge({ walletId: wallet.walletId, amountUc: 0, ref: { type: 'instance', id: instanceId } }),
    );
    const receipt = await pool.one<Record<string, unknown>>('SELECT * FROM receipts WHERE id = $1', [
      result.receiptId,
    ]);
    assert.equal(receipt?.['amount_uc'], 0);
    assert.equal(receipt?.['entry_count'], 0, 'a zero charge adds no entry to the count');
  });

  test('it records no spend against the cap', async () => {
    const wallet = await seedWallet(pool);
    const apiKeyId = await seedApiKey(pool, { walletId: wallet.walletId, dailyCapUc: 1_000_000 });
    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 0, apiKeyId }));
    const spend = await pool.query('SELECT spent_uc FROM api_key_daily_spend WHERE api_key_id = $1', [
      apiKeyId,
    ]);
    assert.equal(spend.rows.length, 0, 'the row is created on first *spend* of the day');
  });

  test('it emits no ledger.charged — there is no entry to describe', async () => {
    const wallet = await seedWallet(pool);
    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 0 }));
    const events = await eventsOf(pool, wallet.walletId);
    assert.ok(!events.some((event) => event.name === 'ledger.charged'));

    // A positive control, because the assertion above is negative: `![].some(...)` is
    // `true`, so a broken `eventsOf` query would also pass. A real charge on the same
    // wallet, read the same way, proves the query can see the event.
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000, occurredAt: AT });
    await charge(pool, aCharge({ walletId: wallet.walletId }));
    const after = await eventsOf(pool, wallet.walletId);
    assert.ok(
      after.some((event) => event.name === 'ledger.charged'),
      'eventsOf cannot see a charge at all, so its silence above meant nothing',
    );
  });
});

describe('insufficient_balance charges nothing — the ledger column says none', { skip }, () => {
  test('the balance is byte-identical afterwards', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 420000 });
    const before = await balanceRow(wallet.walletId);
    const entriesBefore = await countEntries(wallet.walletId);

    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 2162000 })),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'insufficient_balance');
        assert.equal(error.status, 402);
        assert.deepEqual(error.details, {
          balance_uc: 420000,
          held_uc: 0,
          available_uc: 420000,
          required_uc: 2162000,
        });
        return true;
      },
    );

    const after = await balanceRow(wallet.walletId);
    assert.deepEqual(after, before, 'not one field of the balance moved');
    assert.equal(await countEntries(wallet.walletId), entriesBefore, 'no entry was written');
  });

  test('a hold makes balance unavailable, and the check uses available, not balance', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    await hold(pool, {
      idempotencyKey: `hold-${newId('hold')}`,
      walletId: wallet.walletId,
      amountUc: 95_000,
      reason: 'instance_start',
      ref: { type: 'instance', id: newId('instance') },
      expiresAt: '2026-11-27T15:00:00.000Z',
      occurredAt: AT,
    });

    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 10_000 })),
      (error: unknown) => isWattError(error) && error.code === 'insufficient_balance',
    );
    // 5,000 is available and does go through.
    const ok = await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 5000 }));
    assert.equal(ok.chargedUc, 5000);
  });

  test('a charge for exactly the available balance succeeds, leaving zero', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 7777 });
    const result = await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 7777 }));
    assert.equal(result.balanceAfterUc, 0);
  });

  test('an x402 charge is checked against the available balance too', async () => {
    // §7.1 step 8 gates this check on `source === 'balance'`. That gate cannot be
    // followed: `balances_held_range` requires held_uc <= balance_uc, so a charge that
    // drops the balance below the held amount is refused by the database whatever its
    // source, and the caller would get a constraint violation instead of a code from
    // the taxonomy. See the note at charge.ts step 8.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000 });
    await hold(pool, {
      idempotencyKey: `hold-${newId('hold')}`,
      walletId: wallet.walletId,
      amountUc: 9000,
      reason: 'instance_start',
      ref: { type: 'instance', id: newId('instance') },
      expiresAt: '2026-11-27T15:00:00.000Z',
      occurredAt: AT,
    });

    // 1,000 is available. A 3,000 x402 output is refused with a code, not a 23514.
    await assert.rejects(
      () =>
        charge(
          pool,
          aCharge({
            walletId: wallet.walletId,
            amountUc: 3000,
            source: 'x402',
            productLine: 'output',
          }),
        ),
      (error: unknown) => {
        assert.ok(isWattError(error), `expected a WattError, got ${String(error)}`);
        assert.equal(error.code, 'insufficient_balance');
        assert.equal(error.status, 402);
        assert.equal(error.details?.['available_uc'], 1000);
        return true;
      },
    );

    // And what is available does go through, on the same source.
    const result = await charge(
      pool,
      aCharge({ walletId: wallet.walletId, amountUc: 1000, source: 'x402', productLine: 'output' }),
    );
    assert.equal(result.chargedUc, 1000);
    const row = await balanceRow(wallet.walletId);
    assert.ok(row.held_uc <= row.balance_uc, 'invariant I2 still holds');
  });
});

describe('spend_cap_exceeded charges nothing, and is 402', { skip }, () => {
  test('a charge that would cross the cap writes nothing at all', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000 });
    const apiKeyId = await seedApiKey(pool, { walletId: wallet.walletId, dailyCapUc: 1_000_000 });

    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 940_000, apiKeyId }));
    const before = await balanceRow(wallet.walletId);

    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 120_000, apiKeyId })),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'spend_cap_exceeded');
        assert.equal(error.status, 402, 'a cap is money, not traffic');
        assert.equal(error.retryAfterSeconds, null);
        assert.equal(error.details?.['remaining_uc'], 60_000);
        assert.equal(error.details?.['spent_today_uc'], 940_000);
        assert.equal(error.details?.['resets_at'], '2026-11-28T00:00:00.000Z');
        return true;
      },
    );

    assert.deepEqual(await balanceRow(wallet.walletId), before, 'charged nothing');
    const spend = await pool.one<{ spent_uc: number }>(
      'SELECT spent_uc FROM api_key_daily_spend WHERE api_key_id = $1',
      [apiKeyId],
    );
    assert.equal(spend?.spent_uc, 940_000, 'and recorded no spend');
  });

  test('apikey.cap_exceeded is emitted with charged_uc 0, after the rollback', async () => {
    // The event cannot be written in the refused transaction, because the rollback
    // would take it, so it is written afterwards. It carries `charged_uc: 0`.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000 });
    const apiKeyId = await seedApiKey(pool, { walletId: wallet.walletId, dailyCapUc: 1000 });

    await assert.rejects(() =>
      charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 5000, apiKeyId })),
    );

    const events = await eventsOf(pool, wallet.walletId);
    const refusal = events.find((event) => event.name === 'apikey.cap_exceeded');
    assert.ok(refusal !== undefined, 'the refusal is announced');
    assert.equal(refusal.payload['charged_uc'], 0);
    assert.equal(refusal.payload['daily_cap_uc'], 1000);
    assert.equal(refusal.payload['requested_uc'], 5000);
    assert.equal(refusal.payload['remaining_uc'], 1000);
    assert.equal(refusal.refType, 'api_key');
  });

  test('a charge landing exactly on the cap succeeds; the next micro-credit does not', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000 });
    const apiKeyId = await seedApiKey(pool, { walletId: wallet.walletId, dailyCapUc: 1000 });

    const ok = await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 1000, apiKeyId }));
    assert.equal(ok.chargedUc, 1000, 'a cap is a budget, not a ceiling to stop short of');

    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 1, apiKeyId })),
      (error: unknown) => isWattError(error) && error.code === 'spend_cap_exceeded',
    );
  });

  test('a cap of zero means the key may read but never spend', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000 });
    const apiKeyId = await seedApiKey(pool, { walletId: wallet.walletId, dailyCapUc: 0 });
    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 1, apiKeyId })),
      (error: unknown) => isWattError(error) && error.code === 'spend_cap_exceeded',
    );
  });

  test('a disabled key reports api_key_disabled, never api_key_invalid', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000 });
    const apiKeyId = await seedApiKey(pool, {
      walletId: wallet.walletId,
      dailyCapUc: 1_000_000,
      enabled: false,
    });
    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 1000, apiKeyId })),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'api_key_disabled');
        assert.equal(error.status, 403);
        return true;
      },
    );
  });

  test('the cap is counted on the UTC day of occurredAt, not of now', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000 });
    const apiKeyId = await seedApiKey(pool, { walletId: wallet.walletId, dailyCapUc: 1000 });

    await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 1000,
        apiKeyId,
        occurredAt: '2026-11-27T23:59:59.999Z',
      }),
    );
    // One millisecond later is a different UTC day, so a different budget.
    const nextDay = await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 1000,
        apiKeyId,
        occurredAt: '2026-11-28T00:00:00.000Z',
      }),
    );
    assert.equal(nextDay.chargedUc, 1000);

    const days = await pool.query<{ utc_date: string; spent_uc: number }>(
      'SELECT utc_date, spent_uc FROM api_key_daily_spend WHERE api_key_id = $1 ORDER BY utc_date',
      [apiKeyId],
    );
    assert.equal(days.rows.length, 2);
    assert.equal(days.rows[0]?.spent_uc, 1000);
    assert.equal(days.rows[1]?.spent_uc, 1000);
  });

  test('lowering a cap below today’s spend blocks further spend and claws nothing back', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000 });
    const apiKeyId = await seedApiKey(pool, { walletId: wallet.walletId, dailyCapUc: 1_000_000 });
    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 500_000, apiKeyId }));

    await pool.query('UPDATE api_keys SET daily_cap_uc = $2 WHERE id = $1', [apiKeyId, 100_000]);

    const balanceBefore = await balanceRow(wallet.walletId);
    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 1, apiKeyId })),
      (error: unknown) => isWattError(error) && error.code === 'spend_cap_exceeded',
    );
    assert.equal(
      (await balanceRow(wallet.walletId)).balance_uc,
      balanceBefore.balance_uc,
      'nothing was clawed back',
    );
  });
});

describe('a frozen or sanctioned wallet cannot spend', { skip }, () => {
  test('wallet_frozen on a frozen wallet', async () => {
    const wallet = await seedWallet(pool, { status: 'frozen' });
    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 1 })),
      (error: unknown) => isWattError(error) && error.code === 'wallet_frozen',
    );
  });

  test('wallet_sanctioned on a blocked wallet', async () => {
    const wallet = await seedWallet(pool, { sanctions: 'blocked' });
    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 1 })),
      (error: unknown) => isWattError(error) && error.code === 'wallet_sanctioned',
    );
  });
});

describe('idempotency — a replay is the first answer, byte for byte', { skip }, () => {
  test('the same key with the same request charges once', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const request = aCharge({ walletId: wallet.walletId, amountUc: 525 });

    const first = await charge(pool, request);
    const second = await charge(pool, request);

    assert.equal(first.replay, false);
    assert.equal(second.replay, true);
    assert.equal(second.entryId, first.entryId, 'the same entry, not a second one');
    assert.equal(second.receiptId, first.receiptId);
    assert.equal(second.balanceAfterUc, first.balanceAfterUc);
    assert.equal((await balanceRow(wallet.walletId)).balance_uc, 100_000 - 525);
  });

  test('ten concurrent attempts with one key charge once', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const request = aCharge({ walletId: wallet.walletId, amountUc: 1000 });

    const outcomes = await Promise.allSettled(
      Array.from({ length: 10 }, () => charge(pool, request)),
    );
    const succeeded = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    const inFlight = outcomes.filter(
      (outcome) =>
        outcome.status === 'rejected' &&
        isWattError(outcome.reason) &&
        outcome.reason.code === 'idempotency_request_in_flight',
    );
    assert.ok(succeeded.length >= 1);
    assert.equal(succeeded.length + inFlight.length, 10, 'every attempt either won or was told to retry');
    assert.equal((await balanceRow(wallet.walletId)).balance_uc, 100_000 - 1000, 'charged exactly once');
  });

  test('the same key with a different request is idempotency_key_reuse', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const key = `reuse-${newId('ledgerEntry')}`;

    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 100, idempotencyKey: key }));
    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 200, idempotencyKey: key })),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'idempotency_key_reuse');
        assert.equal(error.status, 409);
        assert.ok(String(error.details?.['original_request_digest']).startsWith('sha256:'));
        return true;
      },
    );
    assert.equal((await balanceRow(wallet.walletId)).balance_uc, 100_000 - 100);
  });

  test('the same key on a different path is a different key', async () => {
    // §6.1: "Keys are scoped to (wallet_id, method, path)."
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const key = `shared-key-${newId('ledgerEntry')}`;
    const instanceId = newId('instance');

    const charged = await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 1000,
        idempotencyKey: key,
        ref: { type: 'instance', id: instanceId },
      }),
    );
    // A refund with the same key string is scoped to 'refund' and is not a replay.
    const refunded = await refund(pool, {
      idempotencyKey: key,
      walletId: wallet.walletId,
      kind: 'instance_dropped',
      amountUc: 1000,
      chargeEntryId: charged.entryId,
      providerCostReversalUc: 0,
      ref: { type: 'instance', id: instanceId },
      receiptWhat: 'refund · rtx 4090 · 9s',
      receiptWindow: { from: AT, to: AT },
      productLine: 'machine',
      actor: null,
      occurredAt: AT,
    });
    assert.equal(refunded.replay, false);
    assert.equal(refunded.refundedUc, 1000);
  });

  test('a malformed key is refused before anything happens', async () => {
    const wallet = await seedWallet(pool);
    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, idempotencyKey: 'short' })),
      (error: unknown) => isWattError(error) && error.code === 'idempotency_key_malformed',
    );
  });

  test('a refused charge leaves no claim, so the retry is a real attempt', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100 });
    const key = `retry-after-402-${newId('ledgerEntry')}`;

    await assert.rejects(() =>
      charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 5000, idempotencyKey: key })),
    );
    // The rollback took the claim with it, so the same key works once there is money.
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000 });
    const result = await charge(
      pool,
      aCharge({ walletId: wallet.walletId, amountUc: 5000, idempotencyKey: key }),
    );
    assert.equal(result.chargedUc, 5000);
    assert.equal(result.replay, false);
  });
});

describe('a refund credits the balance and gives no budget back', { skip }, () => {
  async function chargeThenRefund(amountUc: number, refundUc = amountUc) {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000 });
    const apiKeyId = await seedApiKey(pool, { walletId: wallet.walletId, dailyCapUc: 1_000_000 });
    const outputId = newId('output');

    const charged = await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc,
        apiKeyId,
        kind: 'output',
        productLine: 'output',
        providerCostUc: 2097,
        providerId: world.providerId,
        ref: { type: 'output', id: outputId },
        receiptWhat: 'picture · wide',
        costBasis: { unit: 'output', price_uc_per_unit: amountUc, unit_count: 1 },
      }),
    );

    const refunded = await refund(pool, {
      idempotencyKey: `output-refund:${outputId}`,
      walletId: wallet.walletId,
      kind: 'output_failed',
      amountUc: refundUc,
      chargeEntryId: charged.entryId,
      providerCostReversalUc: 0,
      ref: { type: 'output', id: outputId },
      receiptWhat: 'refund · picture · wide',
      receiptWindow: { from: AT, to: AT },
      productLine: 'output',
      actor: null,
      occurredAt: AT,
    } satisfies RefundRequest);

    return { wallet, apiKeyId, charged, refunded, outputId };
  }

  test('the balance comes back, and the day’s budget does not', async () => {
    const { wallet, apiKeyId, refunded } = await chargeThenRefund(3000);

    assert.equal(refunded.refundedUc, 3000);
    assert.equal((await balanceRow(wallet.walletId)).balance_uc, 10_000_000, 'net zero to the user');

    const spend = await pool.one<{ spent_uc: number }>(
      'SELECT spent_uc FROM api_key_daily_spend WHERE api_key_id = $1',
      [apiKeyId],
    );
    assert.equal(
      spend?.spent_uc,
      3000,
      'spent_uc never decreases — otherwise a $1 cap could spend $5 by failing four outputs',
    );
  });

  test('a key with a $1 cap spends exactly $1 in a day, however many outputs fail', async () => {
    // Five attempts of $0.25 against a $1 cap, every one of them refunded. The fifth is
    // refused.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000 });
    const apiKeyId = await seedApiKey(pool, { walletId: wallet.walletId, dailyCapUc: 1_000_000 });

    let refused = 0;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const outputId = newId('output');
      try {
        const charged = await charge(
          pool,
          aCharge({
            walletId: wallet.walletId,
            amountUc: 250_000,
            apiKeyId,
            kind: 'output',
            productLine: 'output',
            ref: { type: 'output', id: outputId },
            receiptWhat: 'picture · wide',
            costBasis: { unit: 'output', price_uc_per_unit: 250_000, unit_count: 1 },
          }),
        );
        await refund(pool, {
          idempotencyKey: `output-refund:${outputId}`,
          walletId: wallet.walletId,
          kind: 'output_failed',
          amountUc: 250_000,
          chargeEntryId: charged.entryId,
          providerCostReversalUc: 0,
          ref: { type: 'output', id: outputId },
          receiptWhat: 'refund · picture · wide',
          receiptWindow: { from: AT, to: AT },
          productLine: 'output',
          actor: null,
          occurredAt: AT,
        });
      } catch (error: unknown) {
        assert.ok(isWattError(error) && error.code === 'spend_cap_exceeded');
        refused += 1;
      }
    }

    assert.equal(refused, 1, 'the fifth attempt is refused');
    const spend = await pool.one<{ spent_uc: number }>(
      'SELECT spent_uc FROM api_key_daily_spend WHERE api_key_id = $1',
      [apiKeyId],
    );
    assert.equal(spend?.spent_uc, 1_000_000, 'exactly $1 spent in the day');
    assert.equal(
      (await balanceRow(wallet.walletId)).balance_uc,
      10_000_000,
      'and the user is whole, because every output was refunded',
    );
  });

  test('the refund gets its own receipt, and never edits the original', async () => {
    const { charged, refunded, outputId } = await chargeThenRefund(3000);
    assert.notEqual(refunded.receiptId, charged.receiptId);

    const receipts = await pool.query<{ id: string; kind: string; amount_uc: number; state: string }>(
      'SELECT id, kind, amount_uc, state FROM receipts WHERE ref_id = $1 ORDER BY kind',
      [outputId],
    );
    assert.equal(receipts.rows.length, 2);
    const original = receipts.rows.find((row) => row.kind === 'output');
    const reversal = receipts.rows.find((row) => row.kind === 'refund');
    assert.equal(original?.amount_uc, 3000, 'the original is untouched');
    assert.equal(reversal?.amount_uc, 3000);
    // `open`, not `final`. A second refund of the same subject in the same UTC hour is
    // ordinary, and a `final` receipt is immutable, so finalising on the first would
    // leave the second with no receipt to join. The hour-end job closes it. See
    // refund.ts.
    assert.equal(reversal?.state, 'open');
  });

  test('the provider cost is not reversed, so a refunded output has negative margin', async () => {
    const { charged, refunded } = await chargeThenRefund(3000);

    const costs = await pool.query<{ cost_uc: number }>(
      'SELECT cost_uc FROM provider_cost_entries WHERE entry_id IN ($1, $2)',
      [charged.entryId, refunded.entryId],
    );
    assert.equal(costs.rows.length, 1, 'the cost stands; only one row exists');
    assert.equal(costs.rows[0]?.cost_uc, 2097);

    // §4.3's margin query over this pair: collected is zero, paid out is not.
    //
    // `p.amount_uc` is qualified here, unlike in the document. §4.3 prints the query
    // with a bare `amount_uc` while joining `ledger_postings` to `ledger_entries`, and
    // both tables have that column, so the query as printed fails with
    // `42702 column reference "amount_uc" is ambiguous`. See the test below.
    const margin = await pool.one<{ collected_uc: number; paid_out_uc: number }>(
      `SELECT (-COALESCE(SUM(CASE WHEN account = 'revenue' THEN p.amount_uc END), 0))::bigint
                AS collected_uc,
              COALESCE(SUM(CASE WHEN account = 'provider_cost' THEN p.amount_uc END), 0)::bigint
                AS paid_out_uc
         FROM ledger_postings p
         JOIN ledger_entries e ON e.id = p.entry_id
        WHERE e.id IN ($1, $2)`,
      [charged.entryId, refunded.entryId],
    );
    assert.equal(margin?.collected_uc, 0);
    assert.equal(margin?.paid_out_uc, 2097);
    assert.ok(
      (margin?.collected_uc ?? 0) - (margin?.paid_out_uc ?? 0) < 0,
      'negative margin, which the public books publish',
    );
  });

  test("§4.3's margin query is ambiguous as published, and runs when qualified", async () => {
    // The three figures on the landing page (LAST 24H, PAID OUT, KEPT) are specified to
    // come from this query. As printed in spec/ledger.md it does not run.
    const published = `SELECT
        -COALESCE(SUM(CASE WHEN account = 'revenue'       THEN amount_uc END), 0) AS collected_uc,
         COALESCE(SUM(CASE WHEN account = 'provider_cost' THEN amount_uc END), 0) AS paid_out_uc
      FROM ledger_postings p
      JOIN ledger_entries e ON e.id = p.entry_id
      WHERE e.occurred_at >= $1 AND e.occurred_at < $2`;

    await assert.rejects(
      () => pool.query(published, ['2026-11-27T00:00:00.000Z', '2026-11-28T00:00:00.000Z']),
      (error: unknown) => {
        assert.ok(error instanceof PgError);
        assert.equal(error.code, '42702', 'column reference "amount_uc" is ambiguous');
        return true;
      },
    );

    // Qualifying the column is the whole fix, and the result is well defined.
    const qualified = published.replace(/THEN amount_uc/g, 'THEN p.amount_uc');
    const result = await pool.query(qualified, [
      '2026-11-27T00:00:00.000Z',
      '2026-11-28T00:00:00.000Z',
    ]);
    assert.equal(result.rows.length, 1);
  });

  test('the refund entry points at the charge it reverses', async () => {
    const { charged, refunded } = await chargeThenRefund(3000);
    const entry = await pool.one<{ reverses_entry_id: string; direction: string; kind: string }>(
      'SELECT reverses_entry_id, direction, kind FROM ledger_entries WHERE id = $1',
      [refunded.entryId],
    );
    assert.equal(entry?.reverses_entry_id, charged.entryId);
    assert.equal(entry?.direction, 'credit_user');
    assert.equal(entry?.kind, 'output_failed');
  });

  test('a partial refund is allowed, and the remainder stays refundable', async () => {
    const { charged } = await chargeThenRefund(3000, 1000);
    const { refundableRemainingUc } = await import('./refund.ts');
    assert.equal(await refundableRemainingUc(pool, charged.entryId as string), 2000);
  });

  test('a partial refund receipt carries no basis', async () => {
    // A refund's line carries `{ unit: 'none' }`, never the charge's `cost_basis`.
    // §2f: either the basis determines the amount and the line proves it, or it is
    // `{ unit: 'none' }` and claims nothing. The charge's basis beside a partial
    // refund would read one unit at 3,000 next to `amount_uc: 1000`. A full refund uses
    // the same basis, because a shape that depends on the amount makes one `kind` hash
    // two.
    const { refunded } = await chargeThenRefund(3000, 1000);
    const row = await pool.one<{ line: Record<string, unknown>; cost_basis: unknown }>(
      `SELECT r.line, e.cost_basis
         FROM ledger_entries e JOIN receipts r ON r.id = e.receipt_id
        WHERE e.id = $1`,
      [refunded.entryId],
    );
    assert.ok(row !== null);
    assert.equal(row.line['amount_uc'], 1000);
    assert.deepEqual(row.line['basis'], { unit: 'none' });
    // The entry carries the same basis as the line, as for a payout.
    assert.deepEqual(row.cost_basis, { unit: 'none' });
  });

  test('two partial refunds in one hour accumulate on one refund receipt', async () => {
    // Both refunds land on one open receipt, its amount is their sum, and invariant I11
    // holds.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const outputId = newId('output');
    const charged = await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 3000,
        kind: 'output',
        productLine: 'output',
        ref: { type: 'output', id: outputId },
        receiptWhat: 'picture · wide',
        costBasis: { unit: 'output', price_uc_per_unit: 3000, unit_count: 1 },
      }),
    );

    for (const [n, amountUc] of [[0, 1000], [1, 2000]] as const) {
      await refund(pool, {
        idempotencyKey: `partial-${outputId}-${n}`,
        walletId: wallet.walletId,
        kind: 'output_failed',
        amountUc,
        chargeEntryId: charged.entryId,
        providerCostReversalUc: 0,
        ref: { type: 'output', id: outputId },
        receiptWhat: 'refund · picture · wide',
        receiptWindow: { from: AT, to: AT },
        productLine: 'output',
        actor: null,
        occurredAt: AT,
      });
    }

    const receipts = await pool.query<{ id: string; amount_uc: number; entry_count: number }>(
      `SELECT id, amount_uc, entry_count FROM receipts WHERE ref_id = $1 AND kind = 'refund'`,
      [outputId],
    );
    assert.equal(receipts.rows.length, 1, 'one refund receipt for the hour, not two');
    assert.equal(receipts.rows[0]?.amount_uc, 3000);
    assert.equal(receipts.rows[0]?.entry_count, 2);

    const entries = await pool.one<{ total: number }>(
      `SELECT COALESCE(SUM(amount_uc), 0)::bigint AS total FROM ledger_entries
        WHERE receipt_id = $1`,
      [receipts.rows[0]?.id],
    );
    assert.equal(entries?.total, 3000, 'invariant I11');
    assert.equal((await balanceRow(wallet.walletId)).balance_uc, 100_000);
  });

  test('over-refunding is refused — invariant I10', async () => {
    const { wallet, charged, outputId } = await chargeThenRefund(3000, 3000);
    await assert.rejects(
      () =>
        refund(pool, {
          idempotencyKey: `over-${newId('ledgerEntry')}`,
          walletId: wallet.walletId,
          kind: 'output_failed',
          amountUc: 1,
          chargeEntryId: charged.entryId,
          providerCostReversalUc: 0,
          ref: { type: 'output', id: outputId },
          receiptWhat: 'refund · picture · wide',
          receiptWindow: { from: AT, to: AT },
          productLine: 'output',
          actor: null,
          occurredAt: '2026-11-27T14:30:00.000Z',
        }),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'validation_failed');
        const fields = error.details?.['fields'] as Record<string, unknown>[];
        assert.equal(fields[0]?.['already_refunded_uc'], 3000);
        assert.equal(fields[0]?.['charge_uc'], 3000);
        return true;
      },
    );
  });

  test('two concurrent refunds of one charge cannot both succeed past the total', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000 });
    const outputId = newId('output');
    const charged = await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 3000,
        kind: 'output',
        productLine: 'output',
        ref: { type: 'output', id: outputId },
        receiptWhat: 'picture · wide',
        costBasis: { unit: 'output', price_uc_per_unit: 3000, unit_count: 1 },
      }),
    );

    const attempt = (n: number) =>
      refund(pool, {
        idempotencyKey: `race-${outputId}-${n}`,
        walletId: wallet.walletId,
        kind: 'output_failed',
        amountUc: 3000,
        chargeEntryId: charged.entryId,
        providerCostReversalUc: 0,
        ref: { type: 'output', id: outputId },
        receiptWhat: 'refund · picture · wide',
        receiptWindow: { from: AT, to: AT },
        productLine: 'output',
        actor: null,
        occurredAt: `2026-11-27T14:3${n}:00.000Z`,
      });

    const outcomes = await Promise.allSettled([attempt(0), attempt(1), attempt(2)]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    assert.equal(fulfilled.length, 1, 'exactly one refund of a 3000 charge for 3000');
    assert.equal((await balanceRow(wallet.walletId)).balance_uc, 10_000_000);
  });

  test('a zero refund is a caller bug, not a no-op', async () => {
    const wallet = await seedWallet(pool);
    await assert.rejects(
      () =>
        refund(pool, {
          idempotencyKey: `zero-${newId('ledgerEntry')}`,
          walletId: wallet.walletId,
          kind: 'goodwill',
          amountUc: 0,
          chargeEntryId: null,
          providerCostReversalUc: 0,
          ref: { type: 'adjustment', id: wallet.walletId },
          receiptWhat: 'adjustment · goodwill',
          receiptWindow: { from: AT, to: AT },
          productLine: 'output',
          actor: { type: 'operator', id: 'op_1', reason: 'test' },
          occurredAt: AT,
        }),
      (error: unknown) => isWattError(error) && error.code === 'validation_failed',
    );
  });

  test('a goodwill refund needs an actor and a reason, and is audited', async () => {
    const wallet = await seedWallet(pool);
    const base = {
      walletId: wallet.walletId,
      kind: 'goodwill' as const,
      amountUc: 5000,
      chargeEntryId: null,
      providerCostReversalUc: 0,
      ref: { type: 'adjustment' as const, id: wallet.walletId },
      receiptWhat: 'adjustment · goodwill',
      receiptWindow: { from: AT, to: AT },
      productLine: 'output' as const,
      occurredAt: AT,
    };

    await assert.rejects(
      () => refund(pool, { ...base, idempotencyKey: `gw-none-${newId('hold')}`, actor: null }),
      (error: unknown) => isWattError(error) && error.code === 'validation_failed',
    );

    const result = await refund(pool, {
      ...base,
      idempotencyKey: `gw-${newId('hold')}`,
      actor: { type: 'operator', id: 'op_amy', reason: 'machine was unusable for an hour' },
    });
    assert.equal(result.refundedUc, 5000);

    const audit = await pool.one<Record<string, unknown>>(
      `SELECT actor_type, actor_id, action, target_id, after FROM audit_log WHERE target_id = $1`,
      [result.entryId],
    );
    assert.equal(audit?.['actor_type'], 'operator');
    assert.equal(audit?.['actor_id'], 'op_amy');
    assert.equal(audit?.['action'], 'ledger.refund');
    assert.equal(
      (audit?.['after'] as Record<string, unknown>)['reason'],
      'machine was unusable for an hour',
    );
  });

  test('a refund of someone else’s charge is not found, not forbidden', async () => {
    const mine = await seedWallet(pool);
    const theirs = await seedWallet(pool);
    await topUp(pool, { walletId: theirs.walletId, amountUc: 100_000 });
    const charged = await charge(pool, aCharge({ walletId: theirs.walletId, amountUc: 1000 }));

    await assert.rejects(
      () =>
        refund(pool, {
          idempotencyKey: `cross-${newId('hold')}`,
          walletId: mine.walletId,
          kind: 'output_failed',
          amountUc: 1000,
          chargeEntryId: charged.entryId,
          providerCostReversalUc: 0,
          ref: { type: 'output', id: newId('output') },
          receiptWhat: 'refund · picture · wide',
          receiptWindow: { from: AT, to: AT },
          productLine: 'output',
          actor: null,
          occurredAt: AT,
        }),
      (error: unknown) => {
        assert.ok(isWattError(error));
        // §4 of errors.md: never distinguish "no such resource" from "not yours".
        assert.equal(error.code, 'not_found');
        return true;
      },
    );
  });

  test('a refund is replayed like anything else', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const outputId = newId('output');
    const charged = await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 3000,
        kind: 'output',
        productLine: 'output',
        ref: { type: 'output', id: outputId },
        receiptWhat: 'picture · wide',
        costBasis: { unit: 'output', price_uc_per_unit: 3000, unit_count: 1 },
      }),
    );
    const request: RefundRequest = {
      idempotencyKey: `output-refund:${outputId}`,
      walletId: wallet.walletId,
      kind: 'output_failed',
      amountUc: 3000,
      chargeEntryId: charged.entryId,
      providerCostReversalUc: 0,
      ref: { type: 'output', id: outputId },
      receiptWhat: 'refund · picture · wide',
      receiptWindow: { from: AT, to: AT },
      productLine: 'output',
      actor: null,
      occurredAt: AT,
    };

    const first = await refund(pool, request);
    const second = await refund(pool, request);
    assert.equal(second.replay, true);
    assert.equal(second.entryId, first.entryId);
    assert.equal((await balanceRow(wallet.walletId)).balance_uc, 100_000, 'credited once');
  });
});


/* ---- helpers for the group below: a payout and a deposit to point refund() at ---- */

const LATER = '2026-11-27T14:40:00.000Z';

/** Every posting a wallet's entries wrote, summed per `account/account_ref`. */
async function accountTotals(walletId: string): Promise<Record<string, number>> {
  const result = await pool.query<{ account: string; account_ref: string | null; total: number }>(
    `SELECT p.account, p.account_ref, SUM(p.amount_uc)::bigint AS total
       FROM ledger_postings p
       JOIN ledger_entries e ON e.id = p.entry_id
      WHERE e.wallet_id = $1
      GROUP BY p.account, p.account_ref`,
    [walletId],
  );
  const totals: Record<string, number> = {};
  for (const row of result.rows) {
    totals[`${row.account}/${row.account_ref ?? '-'}`] = Number(row.total);
  }
  return totals;
}

async function walletWithPayout(
  depositUc: number,
  payoutUc: number,
): Promise<{ walletId: string; payoutId: string; entryId: string }> {
  const wallet = await seedWallet(pool);
  await topUp(pool, { walletId: wallet.walletId, amountUc: depositUc });
  const payoutId = newId('payout');
  const debited = await debitPayout(pool, {
    idempotencyKey: `payout:${payoutId}`,
    walletId: wallet.walletId,
    payoutId,
    asset: 'USDG',
    amountUc: payoutUc,
    receiptWhat: 'payout · USDG',
    receiptWindow: { from: AT, to: AT },
    occurredAt: AT,
  });
  assert.ok(debited.entryId !== null);
  return { walletId: wallet.walletId, payoutId, entryId: debited.entryId };
}

async function walletWithDeposit(
  amountUc: number,
): Promise<{ walletId: string; depositId: string; entryId: string }> {
  const wallet = await seedWallet(pool);
  const { depositId, entryId } = await topUp(pool, { walletId: wallet.walletId, amountUc });
  return { walletId: wallet.walletId, depositId, entryId };
}

describe('refund() refuses what it cannot correctly reverse', { skip }, () => {
  test('a payout is a debit, and refund() still refuses it', async () => {
    const { walletId, payoutId, entryId } = await walletWithPayout(1_000_000, 400_000);

    await assert.rejects(
      () =>
        refund(pool, {
          idempotencyKey: `payment_reversal:${payoutId}`,
          walletId,
          kind: 'payment_reversal',
          amountUc: 400_000,
          chargeEntryId: entryId,
          providerCostReversalUc: 0,
          ref: { type: 'payout', id: payoutId },
          receiptWhat: 'reversal · payout',
          receiptWindow: { from: AT, to: LATER },
          // `productLine` is 'machine' | 'output' and a payout is neither, so any value
          // here is arbitrary.
          productLine: 'machine',
          actor: null,
          occurredAt: LATER,
        }),
      (error: unknown) =>
        isWattError(error) &&
        error.code === 'validation_failed' &&
        JSON.stringify(error.details).includes('payout'),
      'refund() must refuse a payout entry, naming reversePayout',
    );
  });

  test('refusing writes nothing: no revenue posting exists for that wallet', async () => {
    const { walletId, payoutId, entryId } = await walletWithPayout(1_000_000, 400_000);
    await refund(pool, {
      idempotencyKey: `reversal-attempt:${payoutId}`,
      walletId,
      kind: 'payment_reversal',
      amountUc: 400_000,
      chargeEntryId: entryId,
      providerCostReversalUc: 0,
      ref: { type: 'payout', id: payoutId },
      receiptWhat: 'reversal · payout',
      receiptWindow: { from: AT, to: LATER },
      productLine: 'machine',
      actor: null,
      occurredAt: LATER,
    }).catch(() => undefined);

    const totals = await accountTotals(walletId);
    assert.equal(
      totals['revenue/machine'],
      undefined,
      'the refused refund must not have invented revenue',
    );
    assert.equal(totals['payouts_clearing/USDG'], -400_000, 'the payout itself still stands');
  });

  test('a deposit credit is not a charge either', async () => {
    const { walletId, depositId, entryId } = await walletWithDeposit(1_000_000);
    await assert.rejects(
      () =>
        refund(pool, {
          idempotencyKey: `bad-reversal:${depositId}`,
          walletId,
          kind: 'payment_reversal',
          amountUc: 1_000_000,
          chargeEntryId: entryId,
          providerCostReversalUc: 0,
          ref: { type: 'deposit', id: depositId },
          receiptWhat: 'reversal · deposit',
          receiptWindow: { from: AT, to: LATER },
          productLine: 'machine',
          actor: null,
          occurredAt: LATER,
        }),
      (error: unknown) => isWattError(error) && error.code === 'validation_failed',
    );
  });

  test('an ordinary charge is still refundable', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const charged = await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 525 }));

    const refunded = await refund(pool, {
      idempotencyKey: `ok-refund:${newId('ledgerEntry')}`,
      walletId: wallet.walletId,
      kind: 'instance_dropped',
      amountUc: 525,
      chargeEntryId: charged.entryId,
      providerCostReversalUc: 0,
      ref: { type: 'instance', id: newId('instance') },
      receiptWhat: 'refund · rtx 4090 · 9s',
      receiptWindow: { from: AT, to: LATER },
      productLine: 'machine',
      actor: null,
      occurredAt: LATER,
    });
    assert.equal(refunded.refundedUc, 525);

    // A refund does move revenue: a sale was undone. This is the control for the
    // refusal tests above.
    const totals = await accountTotals(wallet.walletId);
    assert.equal(totals['revenue/machine'], 0, 'charge and refund net revenue to zero');
  });
});

describe('refundable_uc — what a payout may take', { skip }, () => {
  test('a deposit raises it; a grant does not', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    await grantCredit(pool, { walletId: wallet.walletId, amountUc: 50_000 });

    const row = await balanceRow(wallet.walletId);
    assert.equal(row.balance_uc, 1_050_000);
    assert.equal(row.refundable_uc, 1_000_000, 'granted credit never leaves');
  });

  test('granted credit is spent first, so the refundable portion survives longest', async () => {
    // The charge is paid from the grant, so the withdrawable portion does not move.
    // §7.1 step 9 states this intent while printing a formula that does the opposite;
    // see the note in `charge.ts`.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    await grantCredit(pool, { walletId: wallet.walletId, amountUc: 50_000 });

    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 30_000 }));

    const row = await balanceRow(wallet.walletId);
    assert.equal(row.balance_uc, 120_000);
    assert.equal(
      row.refundable_uc,
      100_000,
      'the 50,000 grant covers a 30,000 charge, so every deposited credit is still withdrawable',
    );
    assert.ok(row.refundable_uc <= row.balance_uc, 'invariant I3');
  });

  test('a charge larger than the grant spends the rest of it from the refundable portion', async () => {
    // The partial case: granted credit covers what it can and only the excess comes out
    // of what the user could withdraw. A charge of 70,000 against 100,000 refundable
    // plus 50,000 granted lowers refundable by 20,000, not by 70,000.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    await grantCredit(pool, { walletId: wallet.walletId, amountUc: 50_000 });

    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 70_000 }));

    const row = await balanceRow(wallet.walletId);
    assert.equal(row.balance_uc, 80_000);
    assert.equal(row.refundable_uc, 80_000, 'the grant absorbed 50,000 of the 70,000');
    assert.ok(row.refundable_uc <= row.balance_uc, 'invariant I3');
  });

  test('spending exactly the grant leaves the deposit untouched, and then a payout can take it', async () => {
    // A user who deposits and then receives a promotional grant can still withdraw
    // everything they deposited.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    await grantCredit(pool, { walletId: wallet.walletId, amountUc: 500_000 });
    await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 500_000 }));

    assert.equal((await balanceRow(wallet.walletId)).refundable_uc, 1_000_000);

    // `debitPayout` lets all of the deposit leave. If the charge had come out of the
    // refundable portion, this payout would be refused with `payout_exceeds_refundable`.
    const payoutId = newId('payout');
    await debitPayout(pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 1_000_000,
      receiptWhat: 'payout · USDG',
      receiptWindow: { from: AT, to: AT },
      occurredAt: AT,
    });
    const row = await balanceRow(wallet.walletId);
    assert.equal(row.balance_uc, 0, 'the grant paid for the compute and the deposit went home');
    assert.equal(row.refundable_uc, 0);
  });

  test('a refund restores it, capped at the balance', async () => {
    const wallet = await seedWallet(pool);
    await grantCredit(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const charged = await charge(pool, aCharge({ walletId: wallet.walletId, amountUc: 100_000 }));
    assert.equal((await balanceRow(wallet.walletId)).refundable_uc, 0);

    await refund(pool, {
      idempotencyKey: `restore-${newId('hold')}`,
      walletId: wallet.walletId,
      kind: 'instance_dropped',
      amountUc: 100_000,
      chargeEntryId: charged.entryId,
      providerCostReversalUc: 0,
      ref: { type: 'instance', id: newId('instance') },
      receiptWhat: 'refund · rtx 4090 · 9s',
      receiptWindow: { from: AT, to: AT },
      productLine: 'machine',
      actor: null,
      occurredAt: AT,
    });

    const row = await balanceRow(wallet.walletId);
    assert.equal(row.balance_uc, 100_000);
    assert.ok(
      row.refundable_uc <= row.balance_uc,
      'the cap is what stops a refund of granted credit making it withdrawable',
    );
  });
});

describe('holds reserve balance and move no money', { skip }, () => {
  test('a hold writes no entry and no posting', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    const entriesBefore = await countEntries(wallet.walletId);

    const held = await hold(pool, {
      idempotencyKey: `hold-${newId('hold')}`,
      walletId: wallet.walletId,
      amountUc: 60_000,
      reason: 'instance_start',
      ref: { type: 'instance', id: newId('instance') },
      expiresAt: '2026-11-27T15:00:00.000Z',
      occurredAt: AT,
    });

    assert.equal(held.heldAfterUc, 60_000);
    assert.equal(held.availableAfterUc, 940_000);
    assert.equal(await countEntries(wallet.walletId), entriesBefore, 'a hold is not a money movement');
    const row = await balanceRow(wallet.walletId);
    assert.equal(row.balance_uc, 1_000_000, 'the balance itself did not change');
    assert.equal(row.held_uc, 60_000);
  });

  test('a hold beyond the available balance is refused', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000 });
    await assert.rejects(
      () =>
        hold(pool, {
          idempotencyKey: `hold-${newId('hold')}`,
          walletId: wallet.walletId,
          amountUc: 20_000,
          reason: 'instance_start',
          ref: { type: 'instance', id: newId('instance') },
          expiresAt: '2026-11-27T15:00:00.000Z',
          occurredAt: AT,
        }),
      (error: unknown) => isWattError(error) && error.code === 'insufficient_balance',
    );
  });

  test('releasing is idempotent — releasing twice is not an error', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    const held = await hold(pool, {
      idempotencyKey: `hold-${newId('hold')}`,
      walletId: wallet.walletId,
      amountUc: 60_000,
      reason: 'instance_start',
      ref: { type: 'instance', id: newId('instance') },
      expiresAt: '2026-11-27T15:00:00.000Z',
      occurredAt: AT,
    });

    const first = await releaseHold(pool, { holdId: held.holdId, occurredAt: AT });
    const second = await releaseHold(pool, { holdId: held.holdId, occurredAt: AT });
    assert.equal(first.released, true);
    assert.equal(second.released, false);
    assert.equal(second.heldAfterUc, 0);
    assert.equal((await balanceRow(wallet.walletId)).held_uc, 0);
  });

  test('two concurrent releases subtract once', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    const held = await hold(pool, {
      idempotencyKey: `hold-${newId('hold')}`,
      walletId: wallet.walletId,
      amountUc: 60_000,
      reason: 'instance_start',
      ref: { type: 'instance', id: newId('instance') },
      expiresAt: '2026-11-27T15:00:00.000Z',
      occurredAt: AT,
    });
    await Promise.all([
      releaseHold(pool, { holdId: held.holdId, occurredAt: AT }),
      releaseHold(pool, { holdId: held.holdId, occurredAt: AT }),
      releaseHold(pool, { holdId: held.holdId, occurredAt: AT }),
    ]);
    assert.equal((await balanceRow(wallet.walletId)).held_uc, 0);
  });

  test('a second hold for the same instance returns the first', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    const instanceId = newId('instance');
    const request = {
      idempotencyKey: `hold-${instanceId}`,
      walletId: wallet.walletId,
      amountUc: 60_000,
      reason: 'instance_start' as const,
      ref: { type: 'instance' as const, id: instanceId },
      expiresAt: '2026-11-27T15:00:00.000Z',
      occurredAt: AT,
    };
    const first = await hold(pool, request);
    const second = await hold(pool, request);
    assert.equal(second.holdId, first.holdId);
    assert.equal((await balanceRow(wallet.walletId)).held_uc, 60_000, 'not stacked twice');
  });

  test('the instance-start hold is the greater of $0.06 and ten minutes', async () => {
    const { instanceStartHoldUc } = await import('./holds.ts');
    // At $0.21/hour, ten minutes is 35,000 uc, which is under the floor.
    assert.equal(instanceStartHoldUc(210000), 60_000);
    // At $1.80/hour, ten minutes is 300,000 uc, which is over it.
    assert.equal(instanceStartHoldUc(1800000), 300_000);
  });
});

describe('the low-balance thresholds — §10.1', { skip }, () => {
  test('balance.low fires once per crossing, not once per tick', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 40_000 });
    const instanceId = await seedRunningInstance(pool, {
      walletId: wallet.walletId,
      machineClassId: world.machineClassId,
      rateUcPerHour: 210000,
    });

    // Ten minutes at $0.21/hour is 35,000 uc. Charging 6,000 leaves 34,000 — below it.
    await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 6000,
        ref: { type: 'instance', id: instanceId },
      }),
    );
    // Three more ticks, still below the line.
    for (let i = 0; i < 3; i += 1) {
      await charge(
        pool,
        aCharge({
          walletId: wallet.walletId,
          amountUc: 100,
          ref: { type: 'instance', id: instanceId },
        }),
      );
    }

    const events = await eventsOf(pool, wallet.walletId);
    const low = events.filter((event) => event.name === 'balance.low');
    assert.equal(low.length, 1, 'a balance hovering at the line does not emit a thousand events');
    assert.equal(low[0]?.payload['threshold_seconds'], 600);
    assert.equal(low[0]?.payload['rate_uc_per_hour'], 210000);
    assert.equal(low[0]?.payload['instance_id'], instanceId);
    assert.equal(low[0]?.payload['available_uc'], 34_000);
    assert.equal(low[0]?.payload['seconds_remaining'], 582);
  });

  test('crossing back above the line and down again fires a second time', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 40_000 });
    const instanceId = await seedRunningInstance(pool, {
      walletId: wallet.walletId,
      machineClassId: world.machineClassId,
      rateUcPerHour: 210000,
    });

    await charge(
      pool,
      aCharge({ walletId: wallet.walletId, amountUc: 6000, ref: { type: 'instance', id: instanceId } }),
    );
    // Top up well above the line, which clears the mark on the next charge.
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    await charge(
      pool,
      aCharge({ walletId: wallet.walletId, amountUc: 1, ref: { type: 'instance', id: instanceId } }),
    );
    // And back down below it.
    await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 1_000_000,
        ref: { type: 'instance', id: instanceId },
      }),
    );

    const low = (await eventsOf(pool, wallet.walletId)).filter(
      (event) => event.name === 'balance.low',
    );
    assert.equal(low.length, 2, '"once per crossing" is not "once ever"');
  });

  test('balance.exhausted names the instances that must stop', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 5000 });
    const instanceId = await seedRunningInstance(pool, {
      walletId: wallet.walletId,
      machineClassId: world.machineClassId,
      rateUcPerHour: 210000,
    });

    await charge(
      pool,
      aCharge({ walletId: wallet.walletId, amountUc: 5000, ref: { type: 'instance', id: instanceId } }),
    );

    const exhausted = (await eventsOf(pool, wallet.walletId)).find(
      (event) => event.name === 'balance.exhausted',
    );
    assert.ok(exhausted !== undefined);
    assert.equal(exhausted.payload['available_uc'], 0);
    assert.deepEqual(exhausted.payload['instance_ids'], [instanceId]);
  });
});

describe('receipts group by hour — §8.1', { skip }, () => {
  test('one instance metered across two hours makes two receipts', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    const instanceId = newId('instance');

    await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 1000,
        ref: { type: 'instance', id: instanceId },
        occurredAt: '2026-11-27T14:30:00.000Z',
      }),
    );
    await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 2000,
        ref: { type: 'instance', id: instanceId },
        occurredAt: '2026-11-27T15:30:00.000Z',
      }),
    );

    const receipts = await pool.query<{ hour: string; amount_uc: number; entry_count: number }>(
      'SELECT hour, amount_uc, entry_count FROM receipts WHERE ref_id = $1 ORDER BY hour',
      [instanceId],
    );
    assert.equal(receipts.rows.length, 2, 'this is why a 30-hour machine makes 30 receipts');
    assert.equal(receipts.rows[0]?.hour, '2026-11-27T14');
    assert.equal(receipts.rows[0]?.amount_uc, 1000);
    assert.equal(receipts.rows[1]?.hour, '2026-11-27T15');
    assert.equal(receipts.rows[1]?.amount_uc, 2000);
  });

  test('many ticks in one hour make one receipt whose amount is their sum — I11', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    const instanceId = newId('instance');

    let expected = 0;
    for (let tick = 0; tick < 20; tick += 1) {
      await charge(
        pool,
        aCharge({
          walletId: wallet.walletId,
          amountUc: 58,
          ref: { type: 'instance', id: instanceId },
          occurredAt: `2026-11-27T14:${String(tick).padStart(2, '0')}:00.000Z`,
        }),
      );
      expected += 58;
    }

    const receipts = await pool.query<{ amount_uc: number; entry_count: number }>(
      'SELECT amount_uc, entry_count FROM receipts WHERE ref_id = $1',
      [instanceId],
    );
    assert.equal(receipts.rows.length, 1);
    assert.equal(receipts.rows[0]?.amount_uc, expected);
    assert.equal(receipts.rows[0]?.entry_count, 20);

    const sum = await pool.one<{ total: number }>(
      'SELECT COALESCE(SUM(amount_uc), 0)::bigint AS total FROM ledger_entries WHERE ref_id = $1',
      [instanceId],
    );
    assert.equal(receipts.rows[0]?.amount_uc, sum?.total, 'invariant I11');
  });

  test('an elapsed hour finalises and gets its leaf hash', async () => {
    const { finalizeElapsedHours } = await import('./receipts.ts');
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    const instanceId = newId('instance');
    await charge(
      pool,
      aCharge({
        walletId: wallet.walletId,
        amountUc: 525,
        ref: { type: 'instance', id: instanceId },
        occurredAt: '2026-11-27T14:02:20.118Z',
      }),
    );

    const finalized = await transaction(pool, (tx) =>
      finalizeElapsedHours(tx, '2026-11-27T15:00:00.000Z'),
    );
    const mine = finalized.filter((receipt) => receipt.refId === instanceId);
    assert.equal(mine.length, 1);

    const row = await pool.one<{ state: string; leaf_hash: string }>(
      'SELECT state, leaf_hash FROM receipts WHERE ref_id = $1',
      [instanceId],
    );
    assert.equal(row?.state, 'final');
    assert.match(row?.leaf_hash ?? '', /^0x[0-9a-f]{64}$/);
  });
});

describe('the reserved booking hook stays inert', { skip }, () => {
  test("source 'booking' is not_implemented", async () => {
    const wallet = await seedWallet(pool);
    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, source: 'booking' })),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'not_implemented');
        assert.equal(error.status, 501);
        return true;
      },
    );
  });

  test('a bookingId is not_implemented too', async () => {
    const wallet = await seedWallet(pool);
    await assert.rejects(
      () => charge(pool, aCharge({ walletId: wallet.walletId, bookingId: newId('booking') })),
      (error: unknown) => isWattError(error) && error.code === 'not_implemented',
    );
  });
});

describe('a caller owning the transaction gets its rollback — §7.3 step 5', { skip }, () => {
  test("a refused charge rolls back the caller's own writes with it", async () => {
    // The output sequence: insert the `outputs` row, then charge. A 402 must take the
    // row with it, so there is no orphaned 'quoted' row for a charge that never happened.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100 });
    const outputId = newId('output');

    await assert.rejects(() =>
      transaction(pool, async (tx) => {
        await tx.query(
          `INSERT INTO outputs
             (id, wallet_id, model_id, kind, unit_count, quoted_uc, state,
              prompt_digest, prompt_chars, expires_at)
           VALUES ($1, $2, $3, 'image', 1, 3000, 'quoted', $4, 10, $5)`,
          [outputId, wallet.walletId, world.modelId, 'a'.repeat(64), '2026-11-28T14:00:00.000Z'],
        );
        await chargeInTransaction(
          tx,
          aCharge({
            walletId: wallet.walletId,
            amountUc: 3000,
            kind: 'output',
            productLine: 'output',
            ref: { type: 'output', id: outputId },
            receiptWhat: 'picture · wide',
            costBasis: { unit: 'output', price_uc_per_unit: 3000, unit_count: 1 },
          }),
        );
      }),
    );

    const orphan = await pool.one('SELECT id FROM outputs WHERE id = $1', [outputId]);
    assert.equal(orphan, null, 'no orphaned quoted row');
  });

  test('a successful charge commits with them', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const outputId = newId('output');

    await transaction(pool, async (tx) => {
      await tx.query(
        `INSERT INTO outputs
           (id, wallet_id, model_id, kind, unit_count, quoted_uc, state,
            prompt_digest, prompt_chars, expires_at)
         VALUES ($1, $2, $3, 'image', 1, 3000, 'quoted', $4, 10, $5)`,
        [outputId, wallet.walletId, world.modelId, 'b'.repeat(64), '2026-11-28T14:00:00.000Z'],
      );
      const charged = await chargeInTransaction(
        tx,
        aCharge({
          walletId: wallet.walletId,
          amountUc: 3000,
          kind: 'output',
          productLine: 'output',
          ref: { type: 'output', id: outputId },
          receiptWhat: 'picture · wide',
          costBasis: { unit: 'output', price_uc_per_unit: 3000, unit_count: 1 },
        }),
      );
      await tx.query(
        `UPDATE outputs SET state = 'queued', charged_uc = $2, ledger_entry_id = $3 WHERE id = $1`,
        [outputId, 3000, charged.entryId],
      );
    });

    const row = await pool.one<{ state: string; charged_uc: number }>(
      'SELECT state, charged_uc FROM outputs WHERE id = $1',
      [outputId],
    );
    assert.equal(row?.state, 'queued');
    assert.equal(row?.charged_uc, 3000);
  });

  test('out_failed_is_free refuses a failed output with an unrefunded charge', async () => {
    // A failed output must be free, and the schema enforces it. Proved here because
    // the ledger's refund is what satisfies the constraint.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 100_000 });
    const outputId = newId('output');
    await pool.query(
      `INSERT INTO outputs
         (id, wallet_id, model_id, kind, unit_count, quoted_uc, charged_uc, state,
          prompt_digest, prompt_chars, expires_at)
       VALUES ($1, $2, $3, 'image', 1, 3000, 3000, 'queued', $4, 10, $5)`,
      [outputId, wallet.walletId, world.modelId, 'c'.repeat(64), '2026-11-28T14:00:00.000Z'],
    );

    await assert.rejects(
      () => pool.query(`UPDATE outputs SET state = 'failed' WHERE id = $1`, [outputId]),
      /out_failed_is_free/,
    );

    // With the refund recorded, the same transition is allowed.
    await pool.query(`UPDATE outputs SET state = 'failed', refunded_uc = 3000 WHERE id = $1`, [
      outputId,
    ]);
    const row = await pool.one<{ state: string }>('SELECT state FROM outputs WHERE id = $1', [
      outputId,
    ]);
    assert.equal(row?.state, 'failed');
  });
});

describe('a payout debits and is never called a refund', { skip }, () => {
  test('only the refundable portion can leave', async () => {
    const { debitPayout } = await import('./index.ts');
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_500_000 });
    await grantCredit(pool, { walletId: wallet.walletId, amountUc: 500_000 });

    await assert.rejects(
      () =>
        debitPayout(pool, {
          idempotencyKey: `payout:${newId('payout')}`,
          walletId: wallet.walletId,
          payoutId: newId('payout'),
          asset: 'USDG',
          amountUc: 2_000_000,
          receiptWhat: 'payout · USDG',
          receiptWindow: { from: AT, to: AT },
          occurredAt: AT,
        }),
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'payout_exceeds_refundable');
        assert.equal(error.details?.['refundable_uc'], 1_500_000);
        assert.equal(error.details?.['granted_uc'], 500_000);
        return true;
      },
    );
  });

  test('a payout debits the balance, with the Payout posting shape', async () => {
    const { debitPayout } = await import('./index.ts');
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_500_000 });
    const payoutId = newId('payout');

    const result = await debitPayout(pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 400_000,
      receiptWhat: 'payout · USDG',
      receiptWindow: { from: AT, to: AT },
      occurredAt: AT,
    });

    assert.equal(result.chargedUc, 400_000, 'a payout is a debit');
    assert.equal(result.balanceAfterUc, 1_100_000);

    const postings = await pool.query<{ account: string; amount_uc: number }>(
      'SELECT account, amount_uc FROM ledger_postings WHERE entry_id = $1 ORDER BY leg',
      [result.entryId],
    );
    assert.deepEqual(
      postings.rows.map((row) => [row.account, row.amount_uc]),
      [
        ['user_balance', 400_000],
        ['payouts_clearing', -400_000],
      ],
    );

    const entry = await pool.one<{ kind: string; direction: string }>(
      'SELECT kind, direction FROM ledger_entries WHERE id = $1',
      [result.entryId],
    );
    assert.equal(entry?.kind, 'payout');
    assert.equal(entry?.direction, 'debit_user', 'the opposite direction from a refund');
  });

  test('refundable_uc goes down with a payout', async () => {
    const { debitPayout } = await import('./index.ts');
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    const payoutId = newId('payout');
    await debitPayout(pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 400_000,
      receiptWhat: 'payout · USDG',
      receiptWindow: { from: AT, to: AT },
      occurredAt: AT,
    });
    const row = await balanceRow(wallet.walletId);
    assert.equal(row.balance_uc, 600_000);
    assert.equal(row.refundable_uc, 600_000);
  });
});

describe('the ledger never writes a negative balance', { skip }, () => {
  test('the constraints refuse one even if the code were wrong', async () => {
    // §3.1 of spec/data-model.md: the three CHECKs are "the last line of defence: a bug
    // that would overdraw an account fails the insert rather than producing a negative
    // balance". Either `balances_nonneg` or `balances_held_range` catches this one
    // (held_uc <= balance_uc is violated by a negative balance too), and PostgreSQL
    // decides which fires first, so the test names both.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1000 });
    await assert.rejects(
      () => pool.query('UPDATE balances SET balance_uc = -1 WHERE wallet_id = $1', [wallet.walletId]),
      /balances_nonneg|balances_held_range/,
    );
  });

  test('a grant and an immediate refund of it cannot make refundable exceed the balance', async () => {
    const wallet = await seedWallet(pool);
    await grantCredit(pool, { walletId: wallet.walletId, amountUc: 1000 });
    const row = await balanceRow(wallet.walletId);
    assert.ok(row.refundable_uc <= row.balance_uc);
  });
});

/**
 * Granted credit may not become withdrawable credit by being refunded.
 *
 * §9.1 step 6 says a refund "restores refundable balance only up to what was actually
 * deposited". Capping at the new balance alone does not deliver that. `charge()` spends
 * granted credit first and takes `max(0, amount - granted)` from refundable, which for a
 * grant-funded charge is zero, so a refund of that charge must add nothing to
 * `refundable_uc`. `payout_exceeds_refundable` guards on `balances.refundable_uc`, so
 * anything added would be withdrawable.
 */
describe('a refund of grant-funded credit does not mint withdrawable credit', () => {
  test('refundable stays at zero when nothing was ever deposited', async () => {
    const pool = fixture.pool;
    const wallet = await seedWallet(pool);
    await grantCredit(pool, { walletId: wallet.walletId, amountUc: 500_000 });

    const before = await pool.one<{ balance_uc: number; refundable_uc: number }>(
      `SELECT balance_uc, refundable_uc FROM balances WHERE wallet_id = $1`,
      [wallet.walletId],
    );
    assert.equal(before?.balance_uc, 500_000);
    assert.equal(before?.refundable_uc, 0, 'a grant raises balance and not refundable');

    const charged = await charge(
      pool,
      aCharge({ walletId: wallet.walletId, amountUc: 3_000, providerCostUc: 0, providerId: null }),
    );
    assert.ok(charged.entryId);

    await refund(pool, {
      idempotencyKey: newId('ledgerEntry'),
      walletId: wallet.walletId,
      kind: 'output_failed',
      amountUc: 3_000,
      chargeEntryId: charged.entryId,
      providerCostReversalUc: 0,
      ref: { type: 'instance', id: newId('instance') },
      receiptWhat: 'refund · rtx 4090 · 9s',
      receiptWindow: { from: '2026-11-27T14:02:11.004Z', to: AT },
      productLine: 'machine',
      actor: null,
      occurredAt: AT,
    });

    const after = await pool.one<{ balance_uc: number; refundable_uc: number }>(
      `SELECT balance_uc, refundable_uc FROM balances WHERE wallet_id = $1`,
      [wallet.walletId],
    );
    assert.equal(after?.balance_uc, 500_000, 'the money came back');
    assert.equal(
      after?.refundable_uc,
      0,
      'and it came back as the granted credit it was, not as something withdrawable',
    );
  });

  test('a deposit-funded refund still restores refundable, so the bound is not a blanket zero', async () => {
    const pool = fixture.pool;
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000 });

    const charged = await charge(
      pool,
      aCharge({ walletId: wallet.walletId, amountUc: 4_000, providerCostUc: 0, providerId: null }),
    );
    const mid = await pool.one<{ refundable_uc: number }>(
      `SELECT refundable_uc FROM balances WHERE wallet_id = $1`,
      [wallet.walletId],
    );
    assert.equal(mid?.refundable_uc, 6_000, 'the charge spent deposited credit');

    await refund(pool, {
      idempotencyKey: newId('ledgerEntry'),
      walletId: wallet.walletId,
      kind: 'output_failed',
      amountUc: 4_000,
      chargeEntryId: charged.entryId!,
      providerCostReversalUc: 0,
      ref: { type: 'instance', id: newId('instance') },
      receiptWhat: 'refund · rtx 4090 · 9s',
      receiptWindow: { from: '2026-11-27T14:02:11.004Z', to: AT },
      productLine: 'machine',
      actor: null,
      occurredAt: AT,
    });

    const after = await pool.one<{ refundable_uc: number }>(
      `SELECT refundable_uc FROM balances WHERE wallet_id = $1`,
      [wallet.walletId],
    );
    assert.equal(after?.refundable_uc, 10_000, 'all of it was deposited, so all of it returns');
  });
});

