/**
 * The settlement reversals, against a real PostgreSQL 16.
 *
 * A wrong reversal shape is invisible to a balance test. A failed $10 payout reversed
 * with the Refund shape would leave:
 *
 *     user_balance              0           the user is made whole
 *     payouts_clearing/USDG    -10000000    for a payout that never happened
 *     revenue/machine          +10000000    income nobody paid
 *
 * The balance is right and Σ per entry is zero, but §4.3's margin query reads `revenue`
 * directly, so `LAST 24H`, `PAID OUT` and `KEPT` on the public books page would each be
 * wrong by the payout amount.
 *
 * Every test here therefore asserts on the postings, not on the balance. `accountTotals`
 * sums `ledger_postings` per `(account, account_ref)` across a wallet's whole history.
 * Two properties are proved:
 *
 *   - the clearing account nets to exactly zero;
 *   - `revenue` is untouched: absent entirely, not merely balanced.
 *
 * That `refund()` refuses a payout entry outright is tested beside the other refund
 * tests, in `charge.test.ts`.
 *
 * Skipped when `DATABASE_URL` is unset.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  charge,
  creditDeposit,
  debitPayout,
  grant,
  hold,
  reverseDeposit,
  reversePayout,
} from './index.ts';
import { depositPostings, payoutPostings, reverseOf } from './postings.ts';
import { type Pool } from './db.ts';
import { isWattError } from '../api/errors.ts';
import {
  createFixture,
  seedWallet,
  seedWorld,
  skipReason,
  topUp,
  type Fixture,
  type SeededWorld,
} from './testing.ts';
import { newId } from './ids.ts';
import { debitEntryId } from '../payments/ledger-port.ts';
import type { ChargeRequest } from './types.ts';

const skip = skipReason();
let fixture: Fixture;
let pool: Pool;
let world: SeededWorld;

before(async () => {
  if (skip) return;
  fixture = await createFixture('settlement', { max: 4 });
  pool = fixture.pool;
  world = await seedWorld(pool);
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

const AT = '2026-11-27T14:02:20.118Z';
const LATER = '2026-11-27T14:40:00.000Z';

/**
 * Every posting a wallet's entries have ever written, summed per account.
 *
 * The key is `account/account_ref`, so `payouts_clearing/USDG` and `revenue/machine` are
 * separate totals. An account missing from the result wrote no posting at all, which is
 * a stronger claim than a total of zero and is what "revenue untouched" means.
 */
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

async function balanceRow(walletId: string): Promise<{
  balance_uc: number;
  held_uc: number;
  refundable_uc: number;
}> {
  const row = await pool.one<{ balance_uc: number; held_uc: number; refundable_uc: number }>(
    'SELECT balance_uc, held_uc, refundable_uc FROM balances WHERE wallet_id = $1',
    [walletId],
  );
  return row ?? { balance_uc: 0, held_uc: 0, refundable_uc: 0 };
}

async function entryOf(entryId: string): Promise<Record<string, unknown>> {
  const row = await pool.one(
    `SELECT kind, direction, amount_uc, product_line, ref_type, ref_id, reverses_entry_id
       FROM ledger_entries WHERE id = $1`,
    [entryId],
  );
  assert.ok(row !== null, 'the entry should exist');
  return row;
}

/** A wallet with `amountUc` deposited, and the deposit's id and entry id. */
async function walletWithDeposit(amountUc: number): Promise<{
  walletId: string;
  depositId: string;
  entryId: string;
}> {
  const wallet = await seedWallet(pool);
  const depositId = newId('deposit');
  const credited = await creditDeposit(pool, {
    idempotencyKey: `deposit:test:${depositId}`,
    walletId: wallet.walletId,
    depositId,
    asset: 'USDG',
    creditedUc: amountUc,
    receiptWhat: 'top-up · USDG',
    receiptWindow: { from: AT, to: AT },
    occurredAt: AT,
  });
  return { walletId: wallet.walletId, depositId, entryId: credited.entryId };
}

/** A wallet that deposited `depositUc` and has a submitted payout of `payoutUc`. */
async function walletWithPayout(
  depositUc: number,
  payoutUc: number,
): Promise<{ walletId: string; payoutId: string; entryId: string }> {
  const wallet = await seedWallet(pool);
  await topUp(pool, { walletId: wallet.walletId, amountUc: depositUc, occurredAt: AT });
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

/* ================================================================== reversePayout */

describe('reversePayout — the clearing account nets to zero, revenue untouched', { skip }, () => {
  test('a failed $10 payout reversed: payouts_clearing is exactly zero', async () => {
    const { walletId, payoutId, entryId } = await walletWithPayout(10_000_000, 10_000_000);
    assert.equal((await accountTotals(walletId))['payouts_clearing/USDG'], -10_000_000);

    const reversed = await reversePayout(pool, {
      idempotencyKey: `payout-reversal:${payoutId}`,
      walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 10_000_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · payout · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    });

    const totals = await accountTotals(walletId);
    assert.equal(
      totals['payouts_clearing/USDG'],
      0,
      'the payout and its reversal must net to exactly zero',
    );
    assert.equal(
      totals['revenue/machine'],
      undefined,
      'this is the posting refund() invented; it must not exist',
    );
    assert.equal(totals['revenue/output'], undefined);
    assert.equal(reversed.balanceAfterUc, 10_000_000, 'the user has their credits back');
  });

  test('the entry is a payment_reversal credit with no product line', async () => {
    const { walletId, payoutId, entryId } = await walletWithPayout(1_000_000, 400_000);
    const reversed = await reversePayout(pool, {
      idempotencyKey: `payout-reversal:${payoutId}`,
      walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 400_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · payout · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    });

    const entry = await entryOf(reversed.entryId);
    assert.equal(entry['kind'], 'payment_reversal');
    assert.equal(entry['direction'], 'credit_user');
    assert.equal(
      entry['product_line'],
      null,
      'a payout has no product line, and the ledger is allowed to say so',
    );
    assert.equal(entry['ref_type'], 'payout');
    assert.equal(entry['reverses_entry_id'], entryId, 'the reversal points at what it reverses');
  });

  test('refundable_uc comes back in full — the payout did not happen', async () => {
    const { walletId, payoutId, entryId } = await walletWithPayout(1_000_000, 400_000);
    assert.equal((await balanceRow(walletId)).refundable_uc, 600_000);

    await reversePayout(pool, {
      idempotencyKey: `payout-reversal:${payoutId}`,
      walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 400_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · payout · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    });

    const row = await balanceRow(walletId);
    assert.equal(row.balance_uc, 1_000_000);
    assert.equal(row.refundable_uc, 1_000_000, 'it was withdrawable before, and still is');
    assert.ok(row.refundable_uc <= row.balance_uc, 'invariant I3');
  });

  test('its receipt is its own, and does not touch the payout’s final receipt', async () => {
    const { walletId, payoutId, entryId } = await walletWithPayout(1_000_000, 400_000);
    const payoutReceipt = await pool.one<{ id: string; state: string; amount_uc: number }>(
      `SELECT id, state, amount_uc FROM receipts
        WHERE wallet_id = $1 AND kind = 'payout' AND ref_id = $2`,
      [walletId, payoutId],
    );
    assert.ok(payoutReceipt !== null);
    assert.equal(payoutReceipt.state, 'final', 'a payout resolves at once');

    const reversed = await reversePayout(pool, {
      idempotencyKey: `payout-reversal:${payoutId}`,
      walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 400_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · payout · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    });

    assert.notEqual(
      reversed.receiptId,
      payoutReceipt.id,
      '§8.2: a reversal attaches to its own receipt, never by mutating a final one',
    );
    const after = await pool.one<{ state: string; amount_uc: number }>(
      'SELECT state, amount_uc FROM receipts WHERE id = $1',
      [payoutReceipt.id],
    );
    assert.deepEqual(after, { state: 'final', amount_uc: 400_000 }, 'the original is untouched');
  });

  test('a replayed reversal reverses once', async () => {
    const { walletId, payoutId, entryId } = await walletWithPayout(1_000_000, 400_000);
    const request = {
      idempotencyKey: `payout-reversal:${payoutId}`,
      walletId,
      payoutId,
      asset: 'USDG' as const,
      amountUc: 400_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · payout · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    };
    const first = await reversePayout(pool, request);
    const second = await reversePayout(pool, request);

    assert.equal(second.replay, true);
    assert.equal(second.entryId, first.entryId);
    assert.equal((await accountTotals(walletId))['payouts_clearing/USDG'], 0);
    assert.equal((await balanceRow(walletId)).balance_uc, 1_000_000, 'credited once, not twice');
  });

  test('reversing the same payout under a second key is refused', async () => {
    const { walletId, payoutId, entryId } = await walletWithPayout(1_000_000, 400_000);
    const base = {
      walletId,
      payoutId,
      asset: 'USDG' as const,
      amountUc: 400_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · payout · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    };
    await reversePayout(pool, { ...base, idempotencyKey: `payout-reversal:${payoutId}` });

    await assert.rejects(
      () => reversePayout(pool, { ...base, idempotencyKey: `payout-reversal:${payoutId}:again` }),
      (error: unknown) =>
        isWattError(error) &&
        error.code === 'validation_failed' &&
        JSON.stringify(error.details).includes('not_unique'),
      'a payout cannot be reversed twice, whatever key is used',
    );
  });

  test('a partial reversal is refused — a transfer settled or it did not', async () => {
    const { walletId, payoutId, entryId } = await walletWithPayout(1_000_000, 400_000);
    await assert.rejects(
      () =>
        reversePayout(pool, {
          idempotencyKey: `payout-reversal:${payoutId}`,
          walletId,
          payoutId,
          asset: 'USDG',
          amountUc: 100_000,
          reversesEntryId: entryId,
          receiptWhat: 'reversal · payout · USDG',
          receiptWindow: { from: AT, to: LATER },
          occurredAt: LATER,
        }),
      (error: unknown) => isWattError(error) && error.code === 'validation_failed',
    );
  });

  test('pointed at a deposit entry instead, it refuses rather than mis-post', async () => {
    const { walletId, depositId, entryId } = await walletWithDeposit(1_000_000);
    await assert.rejects(
      () =>
        reversePayout(pool, {
          idempotencyKey: `payout-reversal:${depositId}`,
          walletId,
          payoutId: newId('payout'),
          asset: 'USDG',
          amountUc: 1_000_000,
          reversesEntryId: entryId,
          receiptWhat: 'reversal · payout · USDG',
          receiptWindow: { from: AT, to: LATER },
          occurredAt: LATER,
        }),
      (error: unknown) =>
        isWattError(error) &&
        error.code === 'validation_failed' &&
        JSON.stringify(error.details).includes('wrong_type'),
    );
  });

  test('another wallet’s payout entry is not found, not forbidden', async () => {
    const mine = await walletWithPayout(1_000_000, 400_000);
    const other = await seedWallet(pool);
    await assert.rejects(
      () =>
        reversePayout(pool, {
          idempotencyKey: `payout-reversal:${mine.payoutId}:x`,
          walletId: other.walletId,
          payoutId: mine.payoutId,
          asset: 'USDG',
          amountUc: 400_000,
          reversesEntryId: mine.entryId,
          receiptWhat: 'reversal · payout · USDG',
          receiptWindow: { from: AT, to: LATER },
          occurredAt: LATER,
        }),
      (error: unknown) => isWattError(error) && error.code === 'not_found',
    );
  });
});

/* ========================================= the network fee leg inside the payout */

describe('a payout charging a network fee leaves nothing behind', { skip }, () => {
  test('the clearing account holds only what actually leaves', async () => {
    // Only the net reaches `payouts_clearing`. If the gross were credited there, the fee
    // would stay in the clearing account after every payout, with Σ still zero and the
    // balance still right, and reconciliation could not see it.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000, occurredAt: AT });
    const payoutId = newId('payout');

    await debitPayout(pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 10_000_000,
      networkFeeUc: 1_000,
      receiptWhat: 'payout · USDG',
      receiptWindow: { from: AT, to: AT },
      occurredAt: AT,
    });

    const totals = await accountTotals(wallet.walletId);
    assert.equal(totals['payouts_clearing/USDG'], -9_999_000, 'only the net is in flight');
    assert.equal(totals['revenue/payout_fee'], -1_000, 'and the fee is accounted for');
    assert.equal(
      totals['payouts_clearing/USDG']! + totals['revenue/payout_fee']!,
      -10_000_000,
      'the two together are exactly what the user was debited — nothing is stranded',
    );
    assert.equal((await balanceRow(wallet.walletId)).balance_uc, 0, 'debited the gross');
  });

  test('the fee is one entry with the payout, not a second one', async () => {
    // One entry, so a crash cannot leave a payout debited net with no fee charged.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000, occurredAt: AT });
    const payoutId = newId('payout');
    const result = await debitPayout(pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 400_000,
      networkFeeUc: 1_500,
      receiptWhat: 'payout · USDG',
      receiptWindow: { from: AT, to: AT },
      occurredAt: AT,
    });

    assert.ok(result.entryId !== null);
    const legs = await pool.query<{ account: string; account_ref: string; amount_uc: number }>(
      'SELECT account, account_ref, amount_uc FROM ledger_postings WHERE entry_id = $1 ORDER BY leg',
      [result.entryId],
    );
    assert.deepEqual(legs.rows, [
      { account: 'user_balance', account_ref: wallet.walletId, amount_uc: 400_000 },
      { account: 'payouts_clearing', account_ref: 'USDG', amount_uc: -398_500 },
      { account: 'revenue', account_ref: 'payout_fee', amount_uc: -1_500 },
    ]);
    assert.equal(
      legs.rows.reduce((sum, row) => sum + row.amount_uc, 0),
      0,
      'invariant I4 across the three legs',
    );
    assert.equal(result.chargedUc, 400_000, 'the user is debited the gross');
  });

  test('no fee means two legs, not a third one holding zero', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000, occurredAt: AT });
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
    const legs = await pool.one<{ n: number }>(
      'SELECT count(*)::bigint AS n FROM ledger_postings WHERE entry_id = $1',
      [result.entryId],
    );
    assert.equal(legs?.n, 2, 'lp_nonzero refuses a zero leg, and a fee of zero is no fee');
    assert.equal(
      (await accountTotals(wallet.walletId))['revenue/payout_fee'],
      undefined,
      'and revenue is untouched by a payout that charged nothing',
    );
  });

  test('reversing it mirrors all three legs, so the fee is not kept', async () => {
    // A reversal that kept the fee would record revenue for a transfer that never
    // happened.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000, occurredAt: AT });
    const payoutId = newId('payout');
    const debited = await debitPayout(pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 10_000_000,
      networkFeeUc: 1_000,
      receiptWhat: 'payout · USDG',
      receiptWindow: { from: AT, to: AT },
      occurredAt: AT,
    });
    assert.ok(debited.entryId !== null);

    await reversePayout(pool, {
      idempotencyKey: `payout-reversal:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 10_000_000,
      reversesEntryId: debited.entryId,
      receiptWhat: 'reversal · payout · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    });

    const totals = await accountTotals(wallet.walletId);
    assert.equal(totals['payouts_clearing/USDG'], 0, 'the clearing account nets to zero');
    assert.equal(totals['revenue/payout_fee'], 0, 'and we did not earn the fee');
    assert.equal(
      (await balanceRow(wallet.walletId)).balance_uc,
      10_000_000,
      'the user is whole for the gross they were debited',
    );
  });

  test('the fee is mirrored without the caller restating it', async () => {
    // The reversal takes no fee argument. The legs are read off the entry being
    // reversed, so a reversal cannot reverse more fee than was posted, an omitted fee
    // cannot leave revenue and the clearing account wrong, and a stale quote cannot
    // credit the user the difference.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000, occurredAt: AT });
    const payoutId = newId('payout');
    const debited = await debitPayout(pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 10_000_000,
      networkFeeUc: 1_000,
      receiptWhat: 'payout · USDG',
      receiptWindow: { from: AT, to: AT },
      occurredAt: AT,
    });

    const reversed = await reversePayout(pool, {
      idempotencyKey: `payout-reversal:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 10_000_000,
      reversesEntryId: debitEntryId(debited),
      receiptWhat: 'reversal · payout · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    });

    // Three legs out, three legs back, read from the entry.
    const legs = await pool.query<{ account: string; account_ref: string; amount_uc: number }>(
      'SELECT account, account_ref, amount_uc FROM ledger_postings WHERE entry_id = $1 ORDER BY leg',
      [reversed.entryId],
    );
    assert.deepEqual(legs.rows, [
      { account: 'user_balance', account_ref: wallet.walletId, amount_uc: -10_000_000 },
      { account: 'payouts_clearing', account_ref: 'USDG', amount_uc: 9_999_000 },
      { account: 'revenue', account_ref: 'payout_fee', amount_uc: 1_000 },
    ]);

    const totals = await accountTotals(wallet.walletId);
    assert.equal(totals['payouts_clearing/USDG'], 0);
    assert.equal(totals['revenue/payout_fee'], 0);
  });

  test('a reversal without the entry it reverses is refused at runtime', async () => {
    // `reversesEntryId` is typed `string`, so TypeScript refuses this call and the cast
    // is deliberate. A JavaScript caller, or a row read back with a null, still reaches
    // this code and must be refused.
    //
    // Without the runtime guard the legs would come back empty and `assertBalanced`
    // would throw an unhelpful error about an entry with no postings.
    const wallet = await seedWallet(pool);
    await assert.rejects(
      () =>
        reversePayout(pool, {
          idempotencyKey: `payout-reversal:${newId('payout')}`,
          walletId: wallet.walletId,
          payoutId: newId('payout'),
          asset: 'USDG',
          amountUc: 400_000,
          reversesEntryId: null as unknown as string,
          receiptWhat: 'reversal · payout · USDG',
          receiptWindow: { from: AT, to: LATER },
          occurredAt: LATER,
        }),
      (error: unknown) =>
        isWattError(error) &&
        error.code === 'validation_failed' &&
        JSON.stringify(error.details).includes('reverses_entry_id'),
    );
  });

  test('a payout that does not cover its fee is refused by name, not by constraint', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000, occurredAt: AT });
    const payoutId = newId('payout');
    await assert.rejects(
      () =>
        debitPayout(pool, {
          idempotencyKey: `payout:${payoutId}`,
          walletId: wallet.walletId,
          payoutId,
          asset: 'USDG',
          amountUc: 3_000,
          networkFeeUc: 41_000,
          receiptWhat: 'payout · USDG',
          receiptWindow: { from: AT, to: AT },
          occurredAt: AT,
        }),
      // §9.1's `payout_below_network_fee` is raised at the request edge. This is the
      // backstop, and it names the rule rather than letting lp_nonzero refuse a zero
      // clearing leg with a 23514.
      /payout_below_network_fee/,
    );
  });
});

/* ================================================================== reverseDeposit */

describe('reverseDeposit — the mirror of a deposit, and it refuses to overdraw', { skip }, () => {
  test('an unspent deposit reorged out: deposits_clearing is exactly zero', async () => {
    const { walletId, depositId, entryId } = await walletWithDeposit(25_000_000);
    assert.equal((await accountTotals(walletId))['deposits_clearing/USDG'], 25_000_000);

    const reversed = await reverseDeposit(pool, {
      idempotencyKey: `deposit-reversal:${depositId}`,
      walletId,
      depositId,
      asset: 'USDG',
      amountUc: 25_000_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · deposit · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    });

    const totals = await accountTotals(walletId);
    assert.equal(totals['deposits_clearing/USDG'], 0, 'the deposit and its reversal net to zero');
    assert.equal(totals['revenue/machine'], undefined, 'a reorg is not a sale being undone');
    assert.equal(totals['revenue/output'], undefined);
    assert.equal(reversed.balanceAfterUc, 0);
    assert.equal((await balanceRow(walletId)).refundable_uc, 0);
  });

  test('the entry is a payment_reversal debit against the deposit', async () => {
    const { walletId, depositId, entryId } = await walletWithDeposit(1_000_000);
    const reversed = await reverseDeposit(pool, {
      idempotencyKey: `deposit-reversal:${depositId}`,
      walletId,
      depositId,
      asset: 'USDG',
      amountUc: 1_000_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · deposit · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    });

    // `ChargeResult.entryId` is nullable only because §4.4 writes no entry for a charge
    // of zero. A reversal is `> 0` by its own validation, so the entry id is present.
    assert.ok(reversed.entryId !== null, 'a positive debit always writes an entry');
    const entry = await entryOf(reversed.entryId);
    assert.equal(entry['kind'], 'payment_reversal');
    assert.equal(entry['direction'], 'debit_user', 'a reorg takes credits off');
    assert.equal(entry['product_line'], null);
    assert.equal(entry['ref_type'], 'deposit');
    assert.equal(entry['reverses_entry_id'], entryId);
  });

  test('a partly spent deposit: the reversal refuses and the balance is byte-identical', async () => {
    const { walletId, depositId, entryId } = await walletWithDeposit(100_000);
    await charge(pool, aCharge({ walletId, amountUc: 60_000 }));
    const before = await balanceRow(walletId);

    await assert.rejects(
      () =>
        reverseDeposit(pool, {
          idempotencyKey: `deposit-reversal:${depositId}`,
          walletId,
          depositId,
          asset: 'USDG',
          amountUc: 100_000,
          reversesEntryId: entryId,
          receiptWhat: 'reversal · deposit · USDG',
          receiptWindow: { from: AT, to: LATER },
          occurredAt: LATER,
        }),
      (error: unknown) => isWattError(error) && error.code === 'insufficient_balance',
      'events.md §3.4: the ledger never goes negative to resolve a reorg',
    );

    assert.deepEqual(
      await balanceRow(walletId),
      before,
      'a refused reversal moves nothing — the rollback is the whole mechanism',
    );
    const totals = await accountTotals(walletId);
    assert.equal(totals['deposits_clearing/USDG'], 100_000, 'the deposit still stands, unreversed');
  });

  test('the refusal opens one payment_anomaly incident, for a human', async () => {
    const { walletId, depositId, entryId } = await walletWithDeposit(100_000);
    await charge(pool, aCharge({ walletId, amountUc: 60_000 }));

    const attempt = {
      walletId,
      depositId,
      asset: 'USDG' as const,
      amountUc: 100_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · deposit · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    };
    await reverseDeposit(pool, {
      ...attempt,
      idempotencyKey: `deposit-reversal:${depositId}`,
    }).catch(() => undefined);

    const incidents = await pool.query<{
      kind: string;
      severity: string;
      state: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT kind, severity, state, detail FROM incidents
        WHERE ref_type = 'deposit' AND ref_id = $1`,
      [depositId],
    );
    assert.equal(incidents.rows.length, 1);
    assert.equal(incidents.rows[0]?.kind, 'payment_anomaly');
    assert.equal(incidents.rows[0]?.state, 'open');
    assert.equal(incidents.rows[0]?.detail['reason'], 'deposit_reversal_would_overdraw');

    // The incident survives because it is written in its own transaction, after the
    // reversal's has rolled back. Written inside it, it would roll back too and the
    // refusal would be silent, which §3.4 forbids.
    await reverseDeposit(pool, {
      ...attempt,
      idempotencyKey: `deposit-reversal:${depositId}:retry`,
    }).catch(() => undefined);
    const again = await pool.one<{ n: number }>(
      `SELECT count(*)::bigint AS n FROM incidents WHERE ref_type = 'deposit' AND ref_id = $1`,
      [depositId],
    );
    assert.equal(again?.n, 1, 'one unreversible reorg is one thing for a human to look at');
  });

  test('held credit is not spendable for a reorg either — the floor is available, not balance', async () => {
    // `events.md` §3.4 names only `balances.balance_uc >= 0`, but `balances_held_range`
    // is `held_uc <= balance_uc`: a reversal that left a hold above the new balance
    // would be refused by the database with a 23514, a 500 rather than the 402 the spec
    // asks for. `spec/errors.md` sets the threshold at `balance_uc − held_uc`.
    const { walletId, depositId, entryId } = await walletWithDeposit(1_000_000);
    await hold(pool, {
      idempotencyKey: `hold-${newId('hold')}`,
      walletId,
      amountUc: 700_000,
      reason: 'instance_start',
      ref: { type: 'instance', id: newId('instance') },
      expiresAt: '2026-11-27T16:00:00.000Z',
      occurredAt: AT,
    });

    await assert.rejects(
      () =>
        reverseDeposit(pool, {
          idempotencyKey: `deposit-reversal:${depositId}`,
          walletId,
          depositId,
          asset: 'USDG',
          amountUc: 1_000_000,
          reversesEntryId: entryId,
          receiptWhat: 'reversal · deposit · USDG',
          receiptWindow: { from: AT, to: LATER },
          occurredAt: LATER,
        }),
      (error: unknown) =>
        isWattError(error) && error.code === 'insufficient_balance' && error.status === 402,
      'a constraint violation here would be a 500 where the spec promises a 402',
    );
    assert.equal((await balanceRow(walletId)).held_uc, 700_000, 'the hold is untouched');
  });

  test('granted credit does not rescue a reorg, and is not clawed back by one', async () => {
    const { walletId, depositId, entryId } = await walletWithDeposit(100_000);
    await grant(pool, {
      idempotencyKey: `grant-${newId('ledgerEntry')}`,
      walletId,
      grantId: newId('ledgerEntry'),
      campaign: 'launch',
      amountUc: 500_000,
      receiptWhat: 'credit · launch',
      occurredAt: AT,
    });
    await charge(pool, aCharge({ walletId, amountUc: 80_000 }));

    // balance 520_000, refundable 20_000. The reversal fits inside the balance only
    // because of the grant, and that is allowed: §3.4's rule is about the balance going
    // negative, not about which credit funds the reversal. The grant must not become
    // withdrawable as a side effect.
    const reversed = await reverseDeposit(pool, {
      idempotencyKey: `deposit-reversal:${depositId}`,
      walletId,
      depositId,
      asset: 'USDG',
      amountUc: 100_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · deposit · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    });

    assert.equal(reversed.balanceAfterUc, 420_000);
    const row = await balanceRow(walletId);
    assert.equal(row.refundable_uc, 0, 'floored at zero, never negative');
    assert.ok(row.refundable_uc <= row.balance_uc, 'invariant I3');
    const totals = await accountTotals(walletId);
    assert.equal(totals['deposits_clearing/USDG'], 0);
    assert.equal(totals['promotions/launch'], 500_000, 'the grant is untouched by the reorg');
  });

  test('a replayed reversal debits once', async () => {
    const { walletId, depositId, entryId } = await walletWithDeposit(1_000_000);
    const request = {
      idempotencyKey: `deposit-reversal:${depositId}`,
      walletId,
      depositId,
      asset: 'USDG' as const,
      amountUc: 1_000_000,
      reversesEntryId: entryId,
      receiptWhat: 'reversal · deposit · USDG',
      receiptWindow: { from: AT, to: LATER },
      occurredAt: LATER,
    };
    const first = await reverseDeposit(pool, request);
    const second = await reverseDeposit(pool, request);

    assert.equal(second.replay, true);
    assert.equal(second.entryId, first.entryId);
    assert.equal((await balanceRow(walletId)).balance_uc, 0);
    assert.equal((await accountTotals(walletId))['deposits_clearing/USDG'], 0);
  });
});

/* ========================================================== the shapes, as arithmetic */

describe('a reversal is one of the five shapes with its signs flipped', () => {
  test('reverseOf negates every leg and still sums to zero', () => {
    const payout = payoutPostings({ walletId: 'wal_x', asset: 'USDG', amountUc: 400_000 });
    const reversal = reverseOf(payout);

    assert.equal(reversal.length, payout.length, 'no leg appears or disappears');
    for (const [index, leg] of reversal.entries()) {
      assert.equal(leg.account, payout[index]?.account);
      assert.equal(leg.accountRef, payout[index]?.accountRef);
      assert.equal(leg.amountUc, -(payout[index]?.amountUc ?? NaN));
    }
    assert.equal(
      [...payout, ...reversal].reduce((sum, leg) => sum + leg.amountUc, 0),
      0,
    );
  });

  test('every account of a reversed pair nets to zero, one by one', () => {
    for (const pair of [
      [...payoutPostings({ walletId: 'wal_x', asset: 'USDG', amountUc: 400_000 })],
      [...depositPostings({ walletId: 'wal_x', asset: 'USDG', creditedUc: 25_000_000 })],
    ]) {
      const totals = new Map<string, number>();
      for (const leg of [...pair, ...reverseOf(pair)]) {
        const key = `${leg.account}/${leg.accountRef}`;
        totals.set(key, (totals.get(key) ?? 0) + leg.amountUc);
      }
      // Both loops below are vacuously true on an empty map, so the shape is asserted
      // non-empty first.
      assert.ok(totals.size >= 2, 'a posting shape with no legs proves nothing');
      for (const [account, total] of totals) {
        assert.equal(total, 0, `${account} must net to zero across a reversed pair`);
      }
      assert.ok(
        ![...totals.keys()].some((key) => key.startsWith('revenue/')),
        'neither shape touches revenue, so neither reversal can',
      );
    }
  });

  test('reversing a reversal is the original — a double negation, not a third shape', () => {
    const payout = payoutPostings({ walletId: 'wal_x', asset: 'USDG', amountUc: 400_000 });
    assert.deepEqual(reverseOf(reverseOf(payout)), payout);
  });
});

/**
 * The payout receipt line carries a `transfer` basis, as `spec/data-model.md` requires.
 *
 * The expected unit is read out of the spec's own per-kind table rather than typed here,
 * so the test follows the document and cannot keep a stale copy of it.
 */
describe('the payout receipt line says what arrived', { skip }, () => {
  /** `kind` → `basis.unit`, parsed from `spec/data-model.md`'s per-kind table. */
  function specBasisUnits(): Map<string, string> {
    const spec = readFileSync(
      join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), 'spec', 'data-model.md'),
      'utf8',
    );
    const units = new Map<string, string>();
    for (const line of spec.split('\n')) {
      // | `payout` | `{ "unit": "transfer", … }` |
      const row = /^\|\s*`(\w+)`\s*\|\s*`\{\s*"unit":\s*"(\w+)"/.exec(line);
      if (row !== null) units.set(row[1]!, row[2]!);
    }
    assert.ok(units.size >= 2, 'the per-kind basis table moved; this parse found nothing');
    return units;
  }

  async function payoutLine(
    walletId: string,
    payoutId: string,
  ): Promise<{ line: Record<string, unknown>; costBasis: unknown }> {
    const receipt = await pool.query(
      `SELECT line FROM receipts WHERE ref_type = 'payout' AND ref_id = $1`,
      [payoutId],
    );
    const entry = await pool.query(
      `SELECT cost_basis FROM ledger_entries WHERE ref_type = 'payout' AND ref_id = $1`,
      [payoutId],
    );
    assert.equal(receipt.rows.length, 1, `one payout receipt for ${walletId}`);
    assert.equal(entry.rows.length, 1);
    return {
      line: receipt.rows[0]!['line'] as Record<string, unknown>,
      costBasis: entry.rows[0]!['cost_basis'],
    };
  }

  test('both figures are on the line, and the subtraction holds', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000, occurredAt: AT });
    const payoutId = newId('payout');
    await debitPayout(pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 50_000,
      networkFeeUc: 41_000,
      receiptWhat: 'payout · USDG',
      receiptWindow: { from: AT, to: AT },
      occurredAt: AT,
    });

    const { line, costBasis } = await payoutLine(wallet.walletId, payoutId);
    const basis = line['basis'] as Record<string, unknown>;

    assert.equal(basis['unit'], specBasisUnits().get('payout'));
    assert.deepEqual(basis, {
      unit: 'transfer',
      asset: 'USDG',
      network_fee_uc: 41_000,
      net_uc: 9_000,
    });
    // 50,000 off the balance, 9,000 arrived, and the figure the user can check against
    // their own wallet is on the line.
    assert.equal(
      basis['net_uc'],
      (line['amount_uc'] as number) - (basis['network_fee_uc'] as number),
      'net_uc must equal amount_uc - network_fee_uc, which is what the verifier checks',
    );
    assert.notEqual(
      basis['net_uc'],
      line['amount_uc'],
      'a fee of 41,000 that leaves net == gross is the defect this replaced',
    );

    // §4 says `cost_basis` lets a user check their own line, so the entry's basis must
    // equal the line's.
    assert.deepEqual(costBasis, basis);

    // The fee does not reach `what`. It is a pass-through, which is also why §2c
    // excludes `payout_fee` from the published margin.
    assert.equal(line['what'], 'payout · USDG');
  });

  test('a zero fee is still a transfer basis, so one kind never hashes two shapes', async () => {
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 10_000_000, occurredAt: AT });
    const payoutId = newId('payout');
    await debitPayout(pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId: wallet.walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 50_000,
      // No `networkFeeUc`. `payoutPostings` omits the fee leg here, because `lp_nonzero`
      // refuses a zero posting, but a basis is not a posting. If the value decided the
      // shape, `kind: 'payout'` would hash two shapes.
      receiptWhat: 'payout · USDG',
      receiptWindow: { from: AT, to: AT },
      occurredAt: AT,
    });

    const { line } = await payoutLine(wallet.walletId, payoutId);
    assert.deepEqual(line['basis'], {
      unit: 'transfer',
      asset: 'USDG',
      network_fee_uc: 0,
      net_uc: 50_000,
    });
  });

  test('a payout reversal is an adjustment with no basis, and reverses the gross', async () => {
    const { walletId, payoutId, entryId } = await walletWithPayout(10_000_000, 400_000);
    await reversePayout(pool, {
      idempotencyKey: `payout-reversal:${payoutId}`,
      walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 400_000,
      reversesEntryId: entryId,
      receiptWhat: 'adjustment · payout failed',
      receiptWindow: { from: AT, to: AT },
      occurredAt: AT,
    });

    const reversal = await pool.query(
      `SELECT line FROM receipts
        WHERE wallet_id = $1 AND kind = 'adjustment' ORDER BY opened_at DESC LIMIT 1`,
      [walletId],
    );
    const line = reversal.rows[0]!['line'] as Record<string, unknown>;
    // A transfer that never happened cost no gas, so there is no fee to describe.
    assert.deepEqual(line['basis'], { unit: 'none' });
    assert.equal(line['amount_uc'], 400_000, 'the gross comes back, not the net');
  });
});
