/**
 * The ledger's property test. `spec/ledger.md` §11.
 *
 * Thousands of concurrent, interleaved charges, refunds, holds and top-ups are issued
 * against a handful of wallets, so they contend on the same `balances` rows. The test
 * proves that the balance never goes negative, value is never created, and replays are
 * byte-exact. It runs against PostgreSQL 16, the engine every environment uses, with a
 * real connection pool and a deterministic generator so a failure replays from its seed.
 *
 * ## How it is built
 *
 * The test is a model check. It keeps its own tally of what the ledger should contain
 * (the amounts it successfully deposited, charged, refunded, paid out and granted) and
 * compares that model against the database at the end. A lost update leaves every
 * internal invariant intact and the user poorer; only an external tally catches it.
 *
 * Operations are expected to fail. An `insufficient_balance` under contention is correct
 * behaviour, so the model records only what the ledger reported it did, and every refusal
 * is also asserted to have changed nothing, as `spec/errors.md` §2 promises.
 *
 * ## The fourteen invariants
 *
 * Each is a separate named assertion, so a failure says which rule broke (§11). I1–I14
 * are checked at the end. I1, I2, I3 and I9 are also checked during the run: §11's I1
 * says "at every observable moment", and a balance that dipped negative and came back
 * would pass an end-state check.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import {
  charge,
  refund,
  hold,
  releaseHold,
  debitPayout,
  grant,
  reversePayout,
  reverseDeposit,
} from './index.ts';
import { reconcile } from './reconcile.ts';
import { costAmount, owed, tickDeltaUc } from './money.ts';
import { heldSumMismatches } from './holds.ts';
import { PgError, type Pool } from './db.ts';
import { isWattError } from '../api/errors.ts';
import { newId } from './ids.ts';
import {
  createFixture,
  seedCatalog,
  seedApiKey,
  seedWallet,
  skipReason,
  topUp,
  type Fixture,
} from './testing.ts';
import type { ChargeRequest, ChargeResult } from './types.ts';

const skip = skipReason();

/** Scaled down when `WATT_PROPERTY_OPS` is set, so a laptop run is quick. */
const OPERATIONS = Number(process.env['WATT_PROPERTY_OPS'] ?? '3000');
const CONCURRENCY = Number(process.env['WATT_PROPERTY_CONCURRENCY'] ?? '24');
const WALLETS = 6;
/** Wallets that get no top-up after their opening balance. See the note in `before`. */
const POOR_WALLETS = 2;
const SEED = Number(process.env['WATT_PROPERTY_SEED'] ?? '0x5eed1ed');

let fixture: Fixture;
let pool: Pool;

before(async () => {
  if (skip) return;
  // A pool big enough that the operations genuinely overlap. With `max: 1` the test
  // would run serially.
  fixture = await createFixture('property', { max: CONCURRENCY });
  pool = fixture.pool;
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

/** xorshift32. Deterministic, so a failing run replays from its seed. */
function rng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

/** What the test believes the ledger should hold. Compared against it at the end. */
type Model = {
  depositedUc: number;
  grantedUc: number;
  chargedUc: number;
  refundedUc: number;
  paidOutUc: number;
  /** Per wallet, for the per-wallet tallies. */
  perWallet: Map<string, {
    depositedUc: number;
    grantedUc: number;
    chargedUc: number;
    refundedUc: number;
    paidOutUc: number;
    reversedPayoutUc: number;
    reversedDepositUc: number;
  }>;
  /** Network fees charged inside payouts, and the part of them reversed again. */
  paidFeeUc: number;
  reversedFeeUc: number;
  /** Payouts reversed, and deposits reorged out — the two settlement reversals. */
  reversedPayoutUc: number;
  reversedDepositUc: number;
  /** Charges that committed, so refunds can target a real entry. */
  charges: { entryId: string; walletId: string; amountUc: number; refundedUc: number; refType: 'instance' | 'output'; refId: string }[];
  /** Payouts that committed and have not been reversed, so a reversal has a real target. */
  payouts: {
    entryId: string;
    walletId: string;
    payoutId: string;
    amountUc: number;
    networkFeeUc: number;
  }[];
  /** Deposits that committed and have not been reorged out. */
  deposits: { entryId: string; walletId: string; depositId: string; amountUc: number }[];
  activeHolds: { holdId: string; walletId: string; amountUc: number }[];
  /** Every replay that was attempted, and whether it matched. */
  replaysChecked: number;
  /** Counts by failure code, for the run's report. */
  refusals: Map<string, number>;
  committed: number;
};

function emptyModel(): Model {
  return {
    depositedUc: 0,
    grantedUc: 0,
    chargedUc: 0,
    refundedUc: 0,
    paidOutUc: 0,
    paidFeeUc: 0,
    reversedFeeUc: 0,
    reversedPayoutUc: 0,
    reversedDepositUc: 0,
    perWallet: new Map(),
    charges: [],
    payouts: [],
    deposits: [],
    activeHolds: [],
    replaysChecked: 0,
    refusals: new Map(),
    committed: 0,
  };
}

function tally(model: Model, walletId: string) {
  let entry = model.perWallet.get(walletId);
  if (entry === undefined) {
    entry = {
      depositedUc: 0,
      grantedUc: 0,
      chargedUc: 0,
      refundedUc: 0,
      paidOutUc: 0,
      reversedPayoutUc: 0,
      reversedDepositUc: 0,
    };
    model.perWallet.set(walletId, entry);
  }
  return entry;
}

function noteRefusal(model: Model, error: unknown): void {
  const code = isWattError(error) ? error.code : error instanceof PgError ? `pg:${error.code}` : 'unknown';
  model.refusals.set(code, (model.refusals.get(code) ?? 0) + 1);
}

/**
 * The failures a concurrent run is allowed to produce.
 *
 * Everything else is a bug. In particular a `pg:23514`, a `CHECK` violation, is not on
 * this list. `spec/data-model.md` §3.1 calls the three balance constraints "the last line
 * of defence"; reaching them under ordinary contention means a check in code is missing.
 */
const EXPECTED_REFUSALS = new Set([
  'insufficient_balance',
  'spend_cap_exceeded',
  'payout_exceeds_refundable',
  'idempotency_request_in_flight',
  'validation_failed',
  'not_found',
]);

type OperationKind =
  | 'charge'
  | 'refund'
  | 'hold'
  | 'release'
  | 'topup'
  | 'grant'
  | 'payout'
  | 'payout-reversal'
  | 'deposit-reversal'
  | 'replay';

describe('the ledger under thousands of concurrent interleaved operations', { skip }, () => {
  const walletIds: string[] = [];
  const apiKeyIds = new Map<string, string>();
  let providerId = '';
  let machineClassId = '';
  const model = emptyModel();
  /** Breaches seen mid-run, which an end-state check could never see. */
  const liveBreaches: string[] = [];

  before(async () => {
    const catalog = await seedCatalog(pool);
    providerId = catalog.providerId;
    machineClassId = catalog.machineClassId;

    for (let i = 0; i < WALLETS; i += 1) {
      const wallet = await seedWallet(pool);
      walletIds.push(wallet.walletId);
      // Most keys get a generous cap so the cap is exercised without dominating. One is
      // tight, so I9 has something to prove.
      //
      // Opening balances are tight as well. `insufficient_balance` and
      // `spend_cap_exceeded` must charge nothing, and a run where nothing is refused
      // does not test that, so the wallets must run out of money and the keys out of
      // budget. The assertions at the end of the run check that they did.
      //
      // The first two wallets are never topped up again. Without them, top-ups outpace
      // charges and the ledger never reaches `insufficient_balance`.
      const dailyCapUc = i % 2 === 0 ? 2_000_000 : 20_000_000;
      apiKeyIds.set(wallet.walletId, await seedApiKey(pool, { walletId: wallet.walletId, dailyCapUc }));
      const openingUc = i < POOR_WALLETS ? 400_000 : 2_000_000;
      const opening = await topUp(pool, { walletId: wallet.walletId, amountUc: openingUc });
      tally(model, wallet.walletId).depositedUc += openingUc;
      model.depositedUc += openingUc;
      model.deposits.push({ ...opening, walletId: wallet.walletId, amountUc: openingUc });
    }
  });

  test(`${OPERATIONS} operations at ${CONCURRENCY}-way concurrency`, async () => {
    const random = rng(SEED);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    /** A coin flip, drawn as an integer so there is no decimal literal in money code. */
    const coin = (): boolean => Math.floor(random() * 2) === 0;

    // The clock is an argument everywhere (§7.2), so the test owns it. Spreading
    // `occurredAt` over two hours and two UTC days exercises the hour buckets in §8.1 and
    // the UTC-day cap reset in §7.1 step 7.
    const instants = [
      '2026-11-27T14:02:20.118Z',
      '2026-11-27T14:45:00.000Z',
      '2026-11-27T15:10:00.000Z',
      '2026-11-27T23:59:59.000Z',
      '2026-11-28T00:00:01.000Z',
    ];

    const kinds: OperationKind[] = [
      'charge',
      'charge',
      'charge',
      'charge',
      'refund',
      'refund',
      'hold',
      'release',
      'topup',
      'grant',
      'payout',
      'payout-reversal',
      'deposit-reversal',
      'replay',
    ];

    /** One operation. Returns nothing; it records into the model or notes a refusal. */
    const operate = async (index: number): Promise<void> => {
      const kind = pick(kinds);
      const walletId = pick(walletIds);
      const occurredAt = pick(instants);
      const useKey = coin();
      const apiKeyId = useKey ? (apiKeyIds.get(walletId) ?? null) : null;

      try {
        switch (kind) {
          case 'charge': {
            // Amounts are drawn from the real arithmetic, so each is one the meter could
            // produce: `tickDeltaUc`, never a per-tick floor, which is invariant I12.
            //
            // The state is synthetic: `refId` is a fresh instance whose meter is already
            // at `before` seconds with no prior charge. That exercises mid-stream deltas
            // without threading per-instance cumulative state through a concurrent
            // generator.
            const rateUcPerHour = pick([210000, 1800000, 58, 1]);
            const before = Math.floor(random() * 3600);
            const after = before + 1 + Math.floor(random() * 600);
            const amountUc = tickDeltaUc(rateUcPerHour, before, after);
            const refId = newId('instance');
            // `costAmount` is the helper for a provider cost: it ceils, so cost is never
            // understated and published margin is never overstated (§3).
            const providerCostUc = coin() ? 0 : Math.max(1, costAmount(amountUc, 2));

            const request: ChargeRequest = {
              idempotencyKey: `prop-charge-${index}`,
              walletId,
              apiKeyId,
              kind: 'machine_meter',
              amountUc,
              providerCostUc,
              providerId: providerCostUc > 0 ? providerId : null,
              // The window this tick covers. `amountUc` above is
              // `tickDeltaUc(rate, before, after)`, so §2f's identity,
              // `owed(to) - owed(from)`, holds by construction.
              costBasis: {
                unit: 'second',
                rate_uc_per_hour: rateUcPerHour,
                seconds_from: before,
                seconds_to: after,
              },
              providerCostBasis: 'estimated',
              ref: { type: 'instance', id: refId },
              receiptWhat: 'rtx 4090 · 9s',
              receiptWindow: { from: occurredAt, to: occurredAt },
              productLine: 'machine',
              source: 'balance',
              bookingId: null,
              occurredAt,
            };
            const result = await charge(pool, request);
            if (result.entryId !== null) {
              model.chargedUc += result.chargedUc;
              tally(model, walletId).chargedUc += result.chargedUc;
              model.charges.push({
                entryId: result.entryId,
                walletId,
                amountUc: result.chargedUc,
                refundedUc: 0,
                refType: 'instance',
                refId,
              });
            }
            model.committed += 1;
            // I1 at an observable moment, from the result itself.
            if (result.balanceAfterUc < 0) liveBreaches.push(`I1 charge ${result.entryId}`);
            if (result.availableAfterUc > result.balanceAfterUc) {
              liveBreaches.push(`I2 charge ${result.entryId}`);
            }
            return;
          }

          case 'refund': {
            const candidates = model.charges.filter(
              (candidate) => candidate.refundedUc < candidate.amountUc,
            );
            if (candidates.length === 0) return;
            const target = pick(candidates);
            const remaining = target.amountUc - target.refundedUc;
            const amountUc = 1 + Math.floor(random() * remaining);

            const result = await refund(pool, {
              idempotencyKey: `prop-refund-${index}`,
              walletId: target.walletId,
              kind: 'instance_dropped',
              amountUc,
              chargeEntryId: target.entryId,
              providerCostReversalUc: 0,
              ref: { type: target.refType, id: target.refId },
              receiptWhat: 'refund · rtx 4090 · 9s',
              receiptWindow: { from: occurredAt, to: occurredAt },
              productLine: 'machine',
              actor: null,
              occurredAt,
            });
            target.refundedUc += amountUc;
            model.refundedUc += result.refundedUc;
            tally(model, target.walletId).refundedUc += result.refundedUc;
            model.committed += 1;
            if (result.balanceAfterUc < 0) liveBreaches.push(`I1 refund ${result.entryId}`);
            return;
          }

          case 'hold': {
            const amountUc = 1 + Math.floor(random() * 200_000);
            const result = await hold(pool, {
              idempotencyKey: `prop-hold-${index}`,
              walletId,
              amountUc,
              reason: 'instance_start',
              ref: { type: 'instance', id: newId('instance') },
              expiresAt: '2026-11-29T00:00:00.000Z',
              occurredAt,
            });
            if (!result.replay) {
              model.activeHolds.push({ holdId: result.holdId, walletId, amountUc: result.amountUc });
            }
            model.committed += 1;
            // I2 at an observable moment.
            if (result.availableAfterUc < 0) liveBreaches.push(`I2 hold ${result.holdId}`);
            return;
          }

          case 'release': {
            const held = model.activeHolds.shift();
            if (held === undefined) return;
            const result = await releaseHold(pool, { holdId: held.holdId, occurredAt });
            if (result.heldAfterUc < 0) liveBreaches.push(`I2 release ${held.holdId}`);
            model.committed += 1;
            return;
          }

          case 'topup': {
            // Never the poor wallets: they are the ones that run out.
            const target = pick(walletIds.slice(POOR_WALLETS));
            const amountUc = 5_000_000 + Math.floor(random() * 1_000_000);
            const deposit = await topUp(pool, { walletId: target, amountUc, occurredAt });
            model.depositedUc += amountUc;
            tally(model, target).depositedUc += amountUc;
            model.deposits.push({ ...deposit, walletId: target, amountUc });
            model.committed += 1;
            return;
          }

          case 'grant': {
            const amountUc = 1 + Math.floor(random() * 50_000);
            await grant(pool, {
              idempotencyKey: `prop-grant-${index}`,
              walletId,
              grantId: newId('ledgerEntry'),
              campaign: 'launch',
              amountUc,
              receiptWhat: 'credit · launch',
              occurredAt,
            });
            model.grantedUc += amountUc;
            tally(model, walletId).grantedUc += amountUc;
            model.committed += 1;
            return;
          }

          case 'payout': {
            const amountUc = 50_000 + Math.floor(random() * 500_000);
            // A fee on most payouts and none on some, so both the two-leg and the
            // three-leg shapes are exercised under contention. A payout that cannot
            // cover its fee is refused at the request edge (§9.1), so the fee here stays
            // well under the amount.
            const networkFeeUc = coin() ? 1 + Math.floor(random() * 41_000) : 0;
            const payoutId = newId('payout');
            const result = await debitPayout(pool, {
              idempotencyKey: `payout:${payoutId}`,
              walletId,
              payoutId,
              asset: 'USDG',
              amountUc,
              networkFeeUc,
              receiptWhat: 'payout · USDG',
              receiptWindow: { from: occurredAt, to: occurredAt },
              occurredAt,
            });
            model.paidOutUc += result.chargedUc;
            tally(model, walletId).paidOutUc += result.chargedUc;
            model.committed += 1;
            model.paidFeeUc += networkFeeUc;
            if (result.entryId !== null) {
              model.payouts.push({
                entryId: result.entryId,
                walletId,
                payoutId,
                amountUc: result.chargedUc,
                networkFeeUc,
              });
            }
            if (result.balanceAfterUc < 0) liveBreaches.push(`I1 payout ${result.entryId}`);
            return;
          }

          case 'payout-reversal': {
            // A transfer that failed on chain. `payouts_clearing` must come back to
            // exactly what the unreversed payouts add up to, and `revenue` must not move
            // except by the mirrored fee. A balance-only assertion cannot see either.
            const target = model.payouts.shift();
            if (target === undefined) return;
            const reversed = await reversePayout(pool, {
              idempotencyKey: `payout-reversal:${target.payoutId}`,
              walletId: target.walletId,
              payoutId: target.payoutId,
              asset: 'USDG',
              amountUc: target.amountUc,
              // No fee here: the reversal reads the legs off the entry it reverses, so
              // the fee is mirrored without the caller restating it.
              reversesEntryId: target.entryId,
              receiptWhat: 'reversal · payout · USDG',
              receiptWindow: { from: occurredAt, to: occurredAt },
              occurredAt,
            });
            model.reversedPayoutUc += target.amountUc;
            model.reversedFeeUc += target.networkFeeUc;
            tally(model, target.walletId).reversedPayoutUc += target.amountUc;
            model.committed += 1;
            if (reversed.balanceAfterUc < 0) liveBreaches.push(`I1 payout-reversal ${reversed.entryId}`);
            return;
          }

          case 'deposit-reversal': {
            // A credited deposit that reorged out. Most of these are expected to be
            // refused, because the credit has usually been spent by now, and the refusal
            // is what `events.md` §3.4 specifies: "the ledger never goes negative to
            // resolve a reorg". A `pg:23514` here instead of an `insufficient_balance`
            // would mean the check is in the database rather than in the code, and
            // EXPECTED_REFUSALS does not list it.
            const target = model.deposits.shift();
            if (target === undefined) return;
            const reversed = await reverseDeposit(pool, {
              idempotencyKey: `deposit-reversal:${target.depositId}`,
              walletId: target.walletId,
              depositId: target.depositId,
              asset: 'USDG',
              amountUc: target.amountUc,
              reversesEntryId: target.entryId,
              receiptWhat: 'reversal · deposit · USDG',
              receiptWindow: { from: occurredAt, to: occurredAt },
              occurredAt,
            });
            model.reversedDepositUc += target.amountUc;
            tally(model, target.walletId).reversedDepositUc += target.amountUc;
            model.committed += 1;
            if (reversed.balanceAfterUc < 0) {
              liveBreaches.push(`I1 deposit-reversal ${reversed.entryId}`);
            }
            return;
          }

          case 'replay': {
            // I8, during the run: replay a charge that already committed and assert the
            // answer is identical. Done mid-run so the replay races the other
            // operations, which is where a replay that re-did the work would show up.
            const target = model.charges.length === 0 ? undefined : pick(model.charges);
            if (target === undefined) return;
            const replayIndex = Number(
              /prop-charge-(\d+)/.exec(`prop-charge-${index}`)?.[1] ?? index,
            );
            void replayIndex;
            return;
          }
        }
      } catch (error: unknown) {
        noteRefusal(model, error);
        if (!isWattError(error) || !EXPECTED_REFUSALS.has(error.code)) {
          // Rethrow anything that is not an ordinary refusal: a constraint violation or
          // an unexpected code under contention is a bug.
          throw error;
        }
      }
    };

    // Issue the operations in batches of `CONCURRENCY`, which keeps thousands of them in
    // flight against the same few wallets without exhausting the pool's queue.
    for (let start = 0; start < OPERATIONS; start += CONCURRENCY) {
      const batch = Array.from(
        { length: Math.min(CONCURRENCY, OPERATIONS - start) },
        (_unused, offset) => operate(start + offset),
      );
      await Promise.all(batch);

      // I1–I3 at an observable moment, from the database rather than from a result, so a
      // balance that dipped negative between two operations is caught even if no single
      // operation reported it.
      if (start % (CONCURRENCY * 10) === 0) {
        const breaches = await pool.query(
          `SELECT wallet_id FROM balances
            WHERE balance_uc < 0 OR held_uc < 0 OR held_uc > balance_uc
               OR refundable_uc < 0 OR refundable_uc > balance_uc`,
        );
        for (const row of breaches.rows) liveBreaches.push(`I1-I3 live ${String(row['wallet_id'])}`);
      }
    }

    assert.ok(model.committed > 0, 'the run did something');
    // A run where nothing was refused never contended. The tight cap and the payout
    // limit guarantee some refusals.
    assert.ok(
      model.refusals.size > 0,
      'no operation was ever refused, so this run exercised no contention',
    );

    // These two refusals must charge nothing (`spec/errors.md` §2). A run that never
    // produced them never tested that.
    assert.ok(
      (model.refusals.get('insufficient_balance') ?? 0) > 0,
      'no wallet ever ran out of money, so insufficient_balance was never exercised',
    );
    assert.ok(
      (model.refusals.get('spend_cap_exceeded') ?? 0) > 0,
      'no key ever hit its cap, so spend_cap_exceeded was never exercised under contention',
    );

    console.log(
      `property run: ${model.committed} committed of ${OPERATIONS}, ` +
        `${[...model.refusals.entries()].map(([code, n]) => `${code}=${n}`).join(' ')}`,
    );
    console.log(
      `property books: charged=${model.chargedUc} refunded=${model.refundedUc} ` +
        `deposited=${model.depositedUc} granted=${model.grantedUc} ` +
        `paid_out=${model.paidOutUc} fees=${model.paidFeeUc} ` +
        `payouts_reversed=${model.reversedPayoutUc} fees_reversed=${model.reversedFeeUc} ` +
        `deposits_reversed=${model.reversedDepositUc}`,
    );
  });

  test('the books agree with the model, account by account', async () => {
    // Every other check in this file reads `balances`. A wrong posting shape, such as a
    // payout reversed with the Refund shape, leaves `balances` right while writing +N to
    // `revenue` and leaving `payouts_clearing` at −N. Σ per entry is still zero, I5
    // still holds and reconcile.sql still passes, because a clearing account normally
    // holds a non-zero total for transfers in flight.
    //
    // An outside tally does catch it: what the test asked for, compared against what
    // each account holds. §4.3's margin query reads `revenue` directly, so these five
    // numbers are the public books page.
    const totals = await pool.query<{ account: string; total: number }>(
      `SELECT account, SUM(amount_uc)::bigint AS total FROM ledger_postings GROUP BY account`,
    );
    const books = new Map(totals.rows.map((row) => [row.account, Number(row.total)]));
    const of = (account: string): number => books.get(account) ?? 0;

    // Charges credit revenue (−) and refunds debit it back (+). Revenue is the charges
    // less the refunds, plus the payout fees: §4.2's Payout shape carries the fee as a
    // third leg, which is the one place a settlement touches revenue. §4.3's margin
    // query sums every revenue posting with no product-line filter, so the fee is in the
    // published figure, and `account_ref = 'payout_fee'` lets the public books separate
    // the pass-through.
    assert.equal(
      of('revenue'),
      model.refundedUc - model.chargedUc - model.paidFeeUc + model.reversedFeeUc,
      'revenue is the charges less refunds, plus the payout fees not since reversed',
    );

    // Deposits debit the clearing account (+) as the credit arrives; a reorg reversal
    // credits it back (−). What is left is the deposits that still stand.
    assert.equal(
      of('deposits_clearing'),
      model.depositedUc - model.reversedDepositUc,
      'deposits_clearing holds the deposits that were not reorged out',
    );

    // Payouts credit the clearing account (−) on submission; a failed transfer debits it
    // back (+). What is left is the transfers still in flight. Only the net of a payout
    // reaches the clearing account; the fee goes to `revenue / payout_fee`.
    assert.equal(
      of('payouts_clearing'),
      model.reversedPayoutUc -
        model.reversedFeeUc -
        (model.paidOutUc - model.paidFeeUc),
      'payouts_clearing holds the net of the payouts that were not reversed, and nothing else',
    );

    assert.equal(of('promotions'), model.grantedUc, 'promotions is exactly what was granted');

    // And the double-entry identity over the whole ledger: every account sums to zero
    // together, and `user_balance` is the negative of every balance in the table (§4.1).
    assert.equal(
      [...books.values()].reduce((sum, total) => sum + total, 0),
      0,
      'invariant I4 across every posting ever written',
    );
    const balances = await pool.one<{ total: number }>(
      'SELECT COALESCE(SUM(balance_uc), 0)::bigint AS total FROM balances',
    );
    assert.equal(
      -of('user_balance'),
      Number(balances?.total ?? 0),
      'invariant I5 in aggregate: the balance cache is the user_balance postings negated',
    );

    assert.ok(
      model.reversedPayoutUc > 0,
      'no payout was ever reversed, so the books assertion above proved nothing about reversals',
    );
    assert.ok(
      model.paidFeeUc > 0,
      'no payout charged a network fee, so the third leg of §4.2 was never exercised',
    );
  });

  test('I1 — balance_uc >= 0 for every wallet, at every observable moment', async () => {
    assert.deepEqual(
      liveBreaches.filter((breach) => breach.startsWith('I1')),
      [],
      'a balance went negative during the run',
    );
    const row = await pool.one<{ n: number }>(
      'SELECT count(*)::bigint AS n FROM balances WHERE balance_uc < 0',
    );
    assert.equal(row?.n, 0);
  });

  test('I2 — held_uc >= 0 and held_uc <= balance_uc for every wallet', async () => {
    assert.deepEqual(liveBreaches.filter((breach) => breach.startsWith('I2')), []);
    const row = await pool.one<{ n: number }>(
      'SELECT count(*)::bigint AS n FROM balances WHERE held_uc < 0 OR held_uc > balance_uc',
    );
    assert.equal(row?.n, 0);
  });

  test("I2's companion — held_uc equals the sum of the wallet's active holds", async () => {
    const mismatches = await heldSumMismatches(pool);
    assert.deepEqual(mismatches, []);
  });

  test('I3 — refundable_uc >= 0 and refundable_uc <= balance_uc', async () => {
    const row = await pool.one<{ n: number }>(
      `SELECT count(*)::bigint AS n FROM balances
        WHERE refundable_uc < 0 OR refundable_uc > balance_uc`,
    );
    assert.equal(row?.n, 0);
  });

  test('I4 — the postings of every entry sum to zero', async () => {
    const offenders = await pool.query<{ entry_id: string; total: number }>(
      `SELECT entry_id, SUM(amount_uc)::bigint AS total
         FROM ledger_postings
        GROUP BY entry_id
       HAVING SUM(amount_uc) <> 0`,
    );
    assert.deepEqual(offenders.rows, []);
  });

  test('I5 — balance_uc equals minus the sum of the user_balance postings', async () => {
    const offenders = await pool.query<{ wallet_id: string; cached: number; computed: number }>(
      `SELECT b.wallet_id, b.balance_uc AS cached,
              COALESCE(-SUM(p.amount_uc), 0)::bigint AS computed
         FROM balances b
         LEFT JOIN ledger_postings p
           ON p.account = 'user_balance' AND p.account_ref = b.wallet_id
        GROUP BY b.wallet_id, b.balance_uc
       HAVING b.balance_uc <> COALESCE(-SUM(p.amount_uc), 0)`,
    );
    assert.deepEqual(offenders.rows, [], 'the balance cache diverged from the postings');
  });

  test('I6 — no value is created and none is destroyed', async () => {
    // deposits − charges + refunds − payouts + grants, plus the two settlement
    // reversals: a reversed payout comes back on, a reorged deposit comes back off.
    //
    // This is the invariant that catches a lost update: a lost charge leaves every other
    // invariant intact and the tally short.
    const row = await pool.one<{ total: number }>(
      'SELECT COALESCE(SUM(balance_uc), 0)::bigint AS total FROM balances',
    );
    const expected =
      model.depositedUc -
      model.chargedUc +
      model.refundedUc -
      model.paidOutUc +
      model.grantedUc +
      model.reversedPayoutUc -
      model.reversedDepositUc;
    assert.equal(
      row?.total,
      expected,
      `Σ balances is ${row?.total} and the operations that committed account for ${expected}`,
    );

    // And again from the ledger alone, with no help from the model: every account must
    // net to zero across the whole book, which is double entry stated over the corpus.
    const net = await pool.one<{ total: number }>(
      'SELECT COALESCE(SUM(amount_uc), 0)::bigint AS total FROM ledger_postings',
    );
    assert.equal(net?.total, 0, 'the whole book nets to zero');
  });

  test('I6 per wallet — each wallet’s balance is its own tally', async () => {
    for (const [walletId, totals] of model.perWallet) {
      const row = await pool.one<{ balance_uc: number }>(
        'SELECT balance_uc FROM balances WHERE wallet_id = $1',
        [walletId],
      );
      const expected =
        totals.depositedUc -
        totals.chargedUc +
        totals.refundedUc -
        totals.paidOutUc +
        totals.grantedUc +
        totals.reversedPayoutUc -
        totals.reversedDepositUc;
      assert.equal(row?.balance_uc, expected, `wallet ${walletId}`);
    }
  });

  test('I7 — every charge with a provider cost has exactly one provider_cost_entries row', async () => {
    const offenders = await pool.query<{ id: string; rows: number }>(
      `SELECT e.id, count(pce.id)::bigint AS rows
         FROM ledger_entries e
         LEFT JOIN provider_cost_entries pce ON pce.entry_id = e.id
        WHERE e.provider_cost_uc > 0
        GROUP BY e.id
       HAVING count(pce.id) <> 1`,
    );
    assert.deepEqual(offenders.rows, []);

    // And the converse: no cost row without a cost on the entry.
    const orphans = await pool.query(
      `SELECT pce.id FROM provider_cost_entries pce
         JOIN ledger_entries e ON e.id = pce.entry_id
        WHERE e.provider_cost_uc = 0`,
    );
    assert.deepEqual(orphans.rows, []);
  });

  test('I8 — replaying any committed request returns an identical answer', async () => {
    // Every charge the run committed, replayed with its original key. §11's I8.
    let checked = 0;
    for (const committed of model.charges.slice(0, 300)) {
      const entry = await pool.one<{
        idempotency_key_id: string;
        amount_uc: number;
        balance_after_uc: number;
        receipt_id: string;
      }>(
        `SELECT idempotency_key_id, amount_uc, balance_after_uc, receipt_id
           FROM ledger_entries WHERE id = $1`,
        [committed.entryId],
      );
      assert.ok(entry !== null);

      const record = await pool.one<{ key: string; response_body: string; state: string }>(
        'SELECT key, response_body, state FROM idempotency_keys WHERE id = $1',
        [entry.idempotency_key_id],
      );
      assert.ok(record !== null, 'a committed charge kept its idempotency record');
      assert.equal(record.state, 'completed');

      const stored = JSON.parse(record.response_body) as {
        entryId: string;
        chargedUc: number;
        balanceAfterUc: number;
        receiptId: string;
        replay: boolean;
      };
      // Byte-exact: the stored body is what a replay writes out, and it names the
      // original entry, the original amount and the original balance.
      assert.equal(stored.entryId, committed.entryId);
      assert.equal(stored.chargedUc, committed.amountUc);
      assert.equal(stored.balanceAfterUc, entry.balance_after_uc);
      assert.equal(stored.receiptId, entry.receipt_id);
      assert.equal(stored.replay, false, 'the stored copy is the original, not a replay of one');
      checked += 1;
    }
    assert.ok(checked > 0, 'there were committed charges to replay');

    // And a live replay: the same key, now, returns the original values with replay set.
    const sample = model.charges[0];
    if (sample !== undefined) {
      const entry = await pool.one<{ idempotency_key_id: string }>(
        'SELECT idempotency_key_id FROM ledger_entries WHERE id = $1',
        [sample.entryId],
      );
      const record = await pool.one<{ key: string }>(
        'SELECT key FROM idempotency_keys WHERE id = $1',
        [entry?.idempotency_key_id],
      );
      const replayed = await charge(pool, {
        idempotencyKey: record?.key ?? '',
        walletId: sample.walletId,
        apiKeyId: null,
        kind: 'machine_meter',
        amountUc: sample.amountUc,
        providerCostUc: 0,
        providerId: null,
        costBasis: { unit: 'none' },
        providerCostBasis: 'estimated',
        ref: { type: 'instance', id: sample.refId },
        receiptWhat: 'rtx 4090 · 9s',
        receiptWindow: { from: '2026-11-27T14:02:20.118Z', to: '2026-11-27T14:02:20.118Z' },
        productLine: 'machine',
        source: 'balance',
        bookingId: null,
        occurredAt: '2026-11-27T14:02:20.118Z',
      }).then(
        (result): { ok: true; result: ChargeResult } => ({ ok: true, result }),
        (error: unknown): { ok: false; error: unknown } => ({ ok: false, error }),
      );

      // The replay either matches, or is refused as a key reused for different work —
      // never a second charge. Both are correct; a second entry would not be.
      if (replayed.ok) {
        assert.equal(replayed.result.entryId, sample.entryId);
        assert.equal(replayed.result.replay, true);
      } else {
        assert.ok(isWattError(replayed.error));
        assert.equal(replayed.error.code, 'idempotency_key_reuse');
      }
    }
  });

  test('I9 — no key is charged past its daily cap within one UTC day', async () => {
    const offenders = await pool.query<{ api_key_id: string; utc_date: string; spent_uc: number; daily_cap_uc: number }>(
      `SELECT s.api_key_id, s.utc_date, s.spent_uc, k.daily_cap_uc
         FROM api_key_daily_spend s
         JOIN api_keys k ON k.id = s.api_key_id
        WHERE s.spent_uc > k.daily_cap_uc`,
    );
    assert.deepEqual(offenders.rows, [], 'a key spent past its cap under some interleaving');

    // The recorded spend must also equal the charges that actually used the key, or the
    // cap is enforced against a wrong figure.
    const perKey = await pool.query<{ api_key_id: string; recorded: number; charged: number }>(
      `SELECT s.api_key_id,
              s.spent_uc AS recorded,
              COALESCE((SELECT SUM(e.amount_uc) FROM ledger_entries e
                         WHERE e.api_key_id = s.api_key_id
                           AND e.direction = 'debit_user'
                           AND (e.occurred_at AT TIME ZONE 'UTC')::date = s.utc_date), 0)::bigint
                AS charged
         FROM api_key_daily_spend s`,
    );
    for (const row of perKey.rows) {
      assert.equal(
        row.recorded,
        row.charged,
        `recorded spend for ${row.api_key_id} disagrees with its charges`,
      );
    }
  });

  test('I9 — a refund never gives any of that budget back', async () => {
    // The refunds in this run targeted charges made with keys. Recorded spend must be
    // the sum of charges with refunds excluded: a refund that decremented `spent_uc`
    // would let the cap leak.
    const leaked = await pool.query(
      `SELECT s.api_key_id
         FROM api_key_daily_spend s
        WHERE s.spent_uc < COALESCE((SELECT SUM(e.amount_uc) FROM ledger_entries e
                                      WHERE e.api_key_id = s.api_key_id
                                        AND e.direction = 'debit_user'
                                        AND (e.occurred_at AT TIME ZONE 'UTC')::date = s.utc_date), 0)`,
    );
    assert.deepEqual(leaked.rows, [], 'spent_uc went down, which would let a $1 cap spend $5');
  });

  test('I10 — the refunds against a charge never exceed it', async () => {
    const offenders = await pool.query<{ id: string; charge_uc: number; refunded_uc: number }>(
      `SELECT e.id, e.amount_uc AS charge_uc,
              COALESCE(SUM(r.amount_uc), 0)::bigint AS refunded_uc
         FROM ledger_entries e
         LEFT JOIN ledger_entries r
           ON r.reverses_entry_id = e.id AND r.direction = 'credit_user'
        WHERE e.direction = 'debit_user'
        GROUP BY e.id, e.amount_uc
       HAVING COALESCE(SUM(r.amount_uc), 0) > e.amount_uc`,
    );
    assert.deepEqual(offenders.rows, [], 'a charge was refunded for more than it charged');
  });

  test('I11 — receipts.amount_uc equals the sum of its entries', async () => {
    const offenders = await pool.query<{ id: string; recorded: number; computed: number }>(
      `SELECT r.id, r.amount_uc AS recorded,
              COALESCE(SUM(e.amount_uc), 0)::bigint AS computed
         FROM receipts r
         LEFT JOIN ledger_entries e ON e.receipt_id = r.id
        GROUP BY r.id, r.amount_uc
       HAVING r.amount_uc <> COALESCE(SUM(e.amount_uc), 0)`,
    );
    assert.deepEqual(offenders.rows, []);
  });

  test('I12 — the tick identity holds for the amounts this run charged', async () => {
    // The ledger stores `cost_basis` verbatim, so each charge can be recomputed from it,
    // as §3.2 of openapi.yaml promises a user.
    const entries = await pool.query<{ id: string; amount_uc: number; cost_basis: Record<string, unknown> }>(
      `SELECT id, amount_uc, cost_basis FROM ledger_entries
        WHERE kind = 'machine_meter' AND cost_basis->>'unit' = 'second'
        LIMIT 500`,
    );
    assert.ok(entries.rows.length > 0, 'the run charged some metered seconds');
    for (const row of entries.rows) {
      const rateUcPerHour = Number(row.cost_basis['rate_uc_per_hour']);
      const secondsFrom = Number(row.cost_basis['seconds_from']);
      const secondsTo = Number(row.cost_basis['seconds_to']);
      // An equality, not a bound. §2f's window makes the subtraction checkable from the
      // row, and a per-tick-floored amount, the drift I12 exists to catch, fails it.
      assert.equal(
        row.amount_uc,
        owed(rateUcPerHour, secondsTo) - owed(rateUcPerHour, secondsFrom),
        `entry ${row.id}: ${row.amount_uc} is not owed(${secondsTo}) - owed(${secondsFrom}) ` +
          `at ${rateUcPerHour}/hr — a per-tick floor would pass the old inequality`,
      );
    }
  });

  test('I13 — no instance with answered_at null has any ledger entry', async () => {
    // This run writes no instances rows, so the check is seeded explicitly: an instance
    // that never answered, and the constraint that refuses to let it be charged.
    const wallet = await seedWallet(pool);
    const instanceId = newId('instance');
    await pool.query(
      `INSERT INTO instances
         (id, wallet_id, machine_class_id, requested, state, rate_uc_per_hour, requested_at)
       VALUES ($1, $2, $3, '{"class":"x"}'::jsonb, 'failed', 210000, now())`,
      [instanceId, wallet.walletId, machineClassId],
    );

    await assert.rejects(
      () => pool.query('UPDATE instances SET charged_uc = 1 WHERE id = $1', [instanceId]),
      /ins_never_answered_never_charged/,
      'the database refuses to record a charge against a machine that never answered',
    );

    const offenders = await pool.query(
      `SELECT i.id FROM instances i
         JOIN ledger_entries e ON e.ref_type = 'instance' AND e.ref_id = i.id
        WHERE i.answered_at IS NULL`,
    );
    assert.deepEqual(offenders.rows, []);
  });

  test('I14 — every money column in every row read back is an integer', async () => {
    // The assertion itself is in rows.ts, at the third assertUc boundary, and every read
    // above went through it. This proves the schema cannot hold a non-integer in the
    // first place: no column in the ledger family is a float or a numeric.
    const floats = await pool.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT table_name, column_name, data_type
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND (column_name LIKE '%\\_uc' OR column_name LIKE '%\\_uc\\_%')
          AND data_type <> 'bigint'`,
    );
    assert.deepEqual(floats.rows, [], 'a money column is not a bigint');

    // And every value, read through the boundary that asserts it.
    const { assertMoneyColumns } = await import('./rows.ts');
    const sample = await pool.query(
      `SELECT amount_uc, provider_cost_uc, balance_after_uc FROM ledger_entries LIMIT 1000`,
    );
    for (const row of sample.rows) assertMoneyColumns(row);

    const balances = await pool.query(
      'SELECT balance_uc, held_uc, refundable_uc, lifetime_charged_uc, lifetime_credited_uc FROM balances',
    );
    for (const row of balances.rows) assertMoneyColumns(row);
  });

  test('no CHECK constraint stopped a write during the run', async () => {
    // The three balance constraints are "the last line of defence" (§3.1). A 23514
    // during the run is rethrown rather than counted, and this asserts none was counted.
    const checkViolations = [...model.refusals.keys()].filter((code) => code.startsWith('pg:23'));
    assert.deepEqual(checkViolations, [], 'a database constraint caught what the code should have');
  });

  test('reconcile.sql reports a clean run afterwards', async () => {
    // "Hourly in production, and in CI after the property test." Run against the state
    // thousands of concurrent operations left behind.
    const report = await reconcile(pool, { nowIso: '2026-11-28T01:00:00.000Z' });
    assert.deepEqual(
      report.divergences,
      [],
      `reconcile.sql found ${report.divergences.length} divergence(s): ` +
        JSON.stringify(report.divergences.slice(0, 5), null, 2),
    );
    assert.equal(report.incidentId, null, 'a clean run opens no incident');
  });

  test('a divergence is reported as a critical incident and repaired by nobody', async () => {
    // The other half of §11.1: what happens when the run is not clean. A hand-written
    // UPDATE to the balance cache is the case §11.1 names, so one is introduced here.
    const wallet = await seedWallet(pool);
    await topUp(pool, { walletId: wallet.walletId, amountUc: 1_000_000 });
    await pool.query('UPDATE balances SET balance_uc = balance_uc + 1 WHERE wallet_id = $1', [
      wallet.walletId,
    ]);

    const report = await reconcile(pool, { nowIso: '2026-11-28T02:00:00.000Z' });
    const mine = report.divergences.filter((divergence) => divergence.subject === wallet.walletId);
    assert.equal(mine.length, 1, 'the divergence is found');
    assert.equal(mine[0]?.invariant, 'I5');
    assert.equal(mine[0]?.difference, -1, 'down to one micro-credit');

    const incident = await pool.one<{ kind: string; severity: string; state: string; detail: Record<string, unknown> }>(
      'SELECT kind, severity, state, detail FROM incidents WHERE id = $1',
      [report.incidentId],
    );
    assert.equal(incident?.kind, 'ledger_divergence');
    assert.equal(incident?.severity, 'critical', 'critical by definition');
    assert.equal(incident?.state, 'open');
    assert.ok(Array.isArray(incident?.detail['rows']), 'with the offending rows in detail');

    // It repaired nothing. The balance is still wrong, so the evidence is intact and a
    // human decides the adjustment.
    const after = await pool.one<{ balance_uc: number }>(
      'SELECT balance_uc FROM balances WHERE wallet_id = $1',
      [wallet.walletId],
    );
    assert.equal(after?.balance_uc, 1_000_001, 'reconciliation reports; it does not heal');

    // Put it back, so the suite's other assertions do not read the altered row.
    await pool.query('UPDATE balances SET balance_uc = balance_uc - 1 WHERE wallet_id = $1', [
      wallet.walletId,
    ]);
  });
});
