/**
 * What of a balance is withdrawable, after a settlement that was reversed.
 *
 * `refund()` bounds `refundable_uc` by a ledger sum: deposits in, payouts out. That sum
 * backs the rule that only deposited credit can be withdrawn and that granted credit
 * never leaves (§8.3). The sum has four inputs, because both reversals write the kind
 * `payment_reversal`:
 *
 *   - A payout that failed on chain must be added back. Otherwise the bound sits below
 *     the real figure, and since the clamp is a `Math.min` over the new value rather than
 *     over the increment, one refund of any size drags `refundable_uc` down to it and
 *     the deposit behind the failed payout becomes un-withdrawable.
 *   - A deposit that reorged out must be subtracted. Otherwise the bound sits above the
 *     real figure and a refund of grant-funded credit becomes withdrawable.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFixture, grantCredit, seedWallet, skipReason, topUp, type Fixture } from './testing.ts';
import { balanceOf } from './read.ts';
import { charge, debitPayout, refund, reverseDeposit, reversePayout } from './index.ts';
import { newId } from './ids.ts';

const AT = '2026-11-28T15:00:00.000Z';
const WINDOW = { from: AT, to: AT };

async function spendAndRefund(
  fixture: Fixture,
  walletId: string,
  amountUc: number,
): Promise<void> {
  const outputId = newId('output');
  const charged = await charge(fixture.pool, {
    idempotencyKey: `charge:${outputId}`,
    walletId,
    apiKeyId: null,
    kind: 'output',
    amountUc,
    providerCostUc: 0,
    providerId: null,
    costBasis: { unit: 'output', price_uc_per_unit: amountUc, unit_count: 1 },
    providerCostBasis: 'estimated',
    ref: { type: 'output', id: outputId },
    receiptWhat: 'picture · square',
    receiptWindow: WINDOW,
    productLine: 'output',
    source: 'balance',
    bookingId: null,
    occurredAt: AT,
  });
  await refund(fixture.pool, {
    idempotencyKey: `refund:${outputId}`,
    walletId,
    kind: 'output_failed',
    amountUc,
    chargeEntryId: charged.entryId,
    providerCostReversalUc: 0,
    ref: { type: 'output', id: outputId },
    receiptWhat: 'refund · picture · square',
    receiptWindow: WINDOW,
    productLine: 'output',
    actor: null,
    occurredAt: AT,
  });
}

describe('the deposit-funded bound', { skip: skipReason() }, () => {
  let fixture: Fixture;

  before(async () => {
    fixture = await createFixture('refundbound');
  });
  after(async () => {
    await fixture.close();
  });

  test('a payout that failed on chain does not confiscate the deposit behind it', async () => {
    const { walletId } = await seedWallet(fixture.pool);
    await topUp(fixture.pool, { walletId, amountUc: 10_000_000, occurredAt: AT });

    const payoutId = newId('payout');
    const debited = await debitPayout(fixture.pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 4_000_000,
      receiptWhat: 'payout · USDG',
      receiptWindow: WINDOW,
      occurredAt: AT,
    });

    // The transfer fails on chain, so the money comes back and so does its refundability.
    await reversePayout(fixture.pool, {
      idempotencyKey: `payout-reversal:${payoutId}`,
      walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 4_000_000,
      // `ReversePayoutRequest.reversesEntryId` is a non-null string: the legs are read
      // from the original entry rather than rebuilt. `debitPayout` always returns one.
      reversesEntryId: debited.entryId ?? '',
      receiptWhat: 'payout reversed · USDG',
      receiptWindow: WINDOW,
      occurredAt: AT,
    });

    const before = await balanceOf(fixture.pool, walletId);
    assert.equal(before.refundableUc, 10_000_000, 'the reversal should restore refundability');

    // One small, unrelated refund. It must not touch what is withdrawable.
    await spendAndRefund(fixture, walletId, 3_000);

    const after = await balanceOf(fixture.pool, walletId);
    assert.equal(
      after.refundableUc,
      10_000_000,
      'a $0.003 refund confiscated the whole deposit, which is the defect this file is named for',
    );
  });

  test('a deposit that reorged out leaves nothing withdrawable', async () => {
    const { walletId } = await seedWallet(fixture.pool);
    const deposit = await topUp(fixture.pool, { walletId, amountUc: 5_000_000, occurredAt: AT });
    await grantCredit(fixture.pool, { walletId, amountUc: 3_000_000, occurredAt: AT });

    await reverseDeposit(fixture.pool, {
      idempotencyKey: `deposit-reversal:${deposit.depositId}:of:${deposit.entryId}`,
      walletId,
      depositId: deposit.depositId,
      asset: 'USDG',
      amountUc: 5_000_000,
      reversesEntryId: deposit.entryId,
      receiptWhat: 'deposit reversed · USDG',
      receiptWindow: WINDOW,
      occurredAt: AT,
    });

    // Only the grant is left, and a grant is never withdrawable.
    await spendAndRefund(fixture, walletId, 3_000);

    const after = await balanceOf(fixture.pool, walletId);
    assert.equal(after.balanceUc, 3_000_000, 'the grant should be all that remains');
    assert.equal(
      after.refundableUc,
      0,
      'a refund turned promotional credit into withdrawable credit — the rule this bound exists to enforce',
    );
  });

  test('the ordinary case is unchanged: deposits in, payouts out', async () => {
    const { walletId } = await seedWallet(fixture.pool);
    await topUp(fixture.pool, { walletId, amountUc: 4_000_000, occurredAt: AT });
    await topUp(fixture.pool, { walletId, amountUc: 5_000_000, occurredAt: AT });

    const payoutId = newId('payout');
    await debitPayout(fixture.pool, {
      idempotencyKey: `payout:${payoutId}`,
      walletId,
      payoutId,
      asset: 'USDG',
      amountUc: 3_000_000,
      receiptWhat: 'payout · USDG',
      receiptWindow: WINDOW,
      occurredAt: AT,
    });

    await spendAndRefund(fixture, walletId, 3_000);

    const after = await balanceOf(fixture.pool, walletId);
    assert.equal(after.refundableUc, 6_000_000, '4 + 5 - 3 million, unchanged by the fix');
  });
});

/**
 * The sum keys on `ref_type` because the kind alone cannot say which way a reversal went.
 * Two shapes exist. A third would fall silently into the sum's `ELSE 0`, so this test
 * looks for one.
 */
describe('every payment_reversal is a payout or a deposit', () => {
  test('no third shape has appeared in src/', () => {
    const root = fileURLToPath(new URL('..', import.meta.url));
    const found: string[] = [];

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(path);
          continue;
        }
        if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue;
        const source = readFileSync(path, 'utf8');
        /* An INSERT that writes the kind as a literal, with its ref_type on the same
         * statement. Both existing ones are a single `VALUES` line; one written
         * differently fails the count assertion below rather than slipping past. */
        for (const match of source.matchAll(/'payment_reversal'[^;]*?'(payout|deposit)'/gs)) {
          found.push(`${entry.name}: ${match[1]!}`);
        }
        /* `refund.ts` appears below as the one reader: its `CASE` names both shapes to
         * sign them. Everything else in this list writes one. */
      }
    };
    walk(root);

    assert.deepEqual(
      [...new Set(found)].sort(),
      [
        // the reader: the bound's CASE, which signs each shape
        'refund.ts: deposit',
        'refund.ts: payout',
        // the writers: `reverseDepositInTransaction` and `reversePayoutInTransaction`
        'settlement.ts: deposit',
        'settlement.ts: payout',
      ],
      'a payment_reversal shape was added, moved or removed. The bound in refund.ts signs ' +
        'each shape by its ref_type and silently scores anything else as zero, which is ' +
        `exactly how both defects in this file happened:\n${found.join('\n')}`,
    );
  });
});
