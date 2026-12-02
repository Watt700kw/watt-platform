/**
 * The demo grant: off unless asked for, never in production, once per wallet.
 *
 * Two properties matter most: the grant cannot be repeated by signing in again, and
 * refunding a grant-funded charge does not turn promotional credit into withdrawable
 * credit.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { outputsFixture, seedWallet, skipReason, type Fixture } from '../outputs/testing/fixture.ts';
import { balanceOf } from '../ledger/read.ts';
import { charge, refund } from '../ledger/index.ts';
import { newId } from '../ledger/ids.ts';
import { demoCredit, readDemoCredit } from './demo-credit.ts';

describe('reading the setting', () => {
  test('is off when the variable is absent or empty', () => {
    assert.equal(readDemoCredit({}), null);
    assert.equal(readDemoCredit({ WATT_DEMO_CREDIT_UC: '   ' }), null);
  });

  test('refuses in production and staging, whatever the amount says', () => {
    for (const environment of ['production', 'PROD', 'staging']) {
      const read = readDemoCredit({ WATT_DEMO_CREDIT_UC: '20000', WATT_ENV: environment });
      assert.ok(read !== null && 'problem' in read, `allowed in ${environment}`);
    }
  });

  test('refuses an amount that is not whole micro-credits', () => {
    for (const raw of ['$0.02', '0.02', '2e4', '-5', '0', '20_000']) {
      const read = readDemoCredit({ WATT_DEMO_CREDIT_UC: raw });
      assert.ok(read !== null && 'problem' in read, `accepted ${raw}`);
    }
  });

  test('reads a whole number', () => {
    assert.deepEqual(readDemoCredit({ WATT_DEMO_CREDIT_UC: '20000' }), { amountUc: 20000 });
    assert.deepEqual(readDemoCredit({ WATT_DEMO_CREDIT_UC: '20000', WATT_ENV: 'dev' }), {
      amountUc: 20000,
    });
  });
});

describe('granting it', { skip: skipReason() }, () => {
  let fixture: Fixture;
  before(async () => {
    fixture = await outputsFixture('democredit');
  });
  after(async () => {
    await fixture.close();
  });

  const nowIso = '2026-11-28T09:00:00.000Z';

  test('credits a wallet with no history, and not refundably', async () => {
    const { walletId } = await seedWallet(fixture);
    const credit = demoCredit(fixture.pool, 20000);

    assert.equal(await credit.forNewWallet(walletId, nowIso), 'granted');

    const balance = await balanceOf(fixture.pool, walletId);
    assert.equal(balance.balanceUc, 20000);
    assert.equal(balance.grantedUc, 20000);
    assert.equal(balance.refundableUc, 0, 'a grant is not withdrawable');
  });

  test('does nothing for a wallet that already has history', async () => {
    const { walletId } = await seedWallet(fixture);
    const credit = demoCredit(fixture.pool, 20000);

    assert.equal(await credit.forNewWallet(walletId, nowIso), 'granted');
    assert.equal(await credit.forNewWallet(walletId, nowIso), 'already had history');

    const balance = await balanceOf(fixture.pool, walletId);
    assert.equal(balance.balanceUc, 20000, 'signing in twice must not double the credit');
  });

  /**
   * The key is derived from the wallet, so two sign-ins arriving together cannot both
   * write. The history check cannot catch this on its own: both reads can see an empty
   * ledger before either writes.
   */
  test('two grants racing each other produce one grant', async () => {
    const { walletId } = await seedWallet(fixture);
    const credit = demoCredit(fixture.pool, 20000);

    const outcomes = await Promise.all([
      credit.forNewWallet(walletId, nowIso),
      credit.forNewWallet(walletId, nowIso),
    ]);
    assert.ok(outcomes.includes('granted'), `neither grant ran: ${outcomes.join(', ')}`);

    const balance = await balanceOf(fixture.pool, walletId);
    assert.equal(balance.balanceUc, 20000, `raced to ${balance.balanceUc} uc`);
  });

  test('a refund of a grant-funded charge stays unwithdrawable', async () => {
    const { walletId } = await seedWallet(fixture);
    assert.equal(await demoCredit(fixture.pool, 20000).forNewWallet(walletId, nowIso), 'granted');

    const outputId = newId('output');
    const charged = await charge(fixture.pool, {
      idempotencyKey: `charge-${outputId}`,
      walletId,
      apiKeyId: null,
      kind: 'output',
      amountUc: 3000,
      providerCostUc: 0,
      providerId: null,
      costBasis: { unit: 'output', price_uc_per_unit: 3000, unit_count: 1 },
      providerCostBasis: 'estimated',
      ref: { type: 'output', id: outputId },
      receiptWhat: 'picture · square',
      receiptWindow: { from: nowIso, to: nowIso },
      productLine: 'output',
      source: 'balance',
      bookingId: null,
      occurredAt: nowIso,
    });
    await refund(fixture.pool, {
      idempotencyKey: `refund-${outputId}`,
      walletId,
      kind: 'output_failed',
      amountUc: 3000,
      chargeEntryId: charged.entryId,
      providerCostReversalUc: 0,
      ref: { type: 'output', id: outputId },
      receiptWhat: 'refund · picture · square',
      receiptWindow: { from: nowIso, to: nowIso },
      productLine: 'output',
      actor: null,
      occurredAt: nowIso,
    });

    const balance = await balanceOf(fixture.pool, walletId);
    assert.equal(balance.balanceUc, 20000, 'the refund should restore the balance');
    assert.equal(
      balance.refundableUc,
      0,
      'a refund must not turn promotional credit into withdrawable credit',
    );
  });
});
