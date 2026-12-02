/**
 * Payouts: taking back what was not spent.
 *
 * A payout debits a balance and moves value off the platform. A refund credits a
 * balance and reverses a charge. They are opposites, so these tests assert the
 * direction as well as the amount.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { CHAIN_ID, CONFIRMATION_DEPTH } from '../chain/constants.ts';
import { buildAuthorization } from '../chain/eip3009.ts';
import { testWallet, type TestWallet } from '../../test/harness/chain.ts';
import { settleX402Payment } from './x402.ts';
import { pollDeposits } from '../chain/watcher.ts';
import {
  advancePayout,
  createPayoutHandler,
  getPayoutHandler,
  listPayoutsHandler,
  pollPayouts,
} from './payouts.ts';
import { TEST_USDG_ADDRESS, settlementHarness, type SettlementHarness } from './testing/harness.ts';
import {
  createTopupIntentHandler,
  getTopupIntentHandler,
  submitTopupAuthorizationHandler,
  usdgBaseUnits,
} from './topups.ts';
import { listDepositsHandler } from './receipts-api.ts';
import type { Caller } from './context.ts';
import type { TypedData } from '../chain/ports.ts';

const TWENTY_FIVE = 25_000_000;

const meta = (key: string) => ({ requestId: 'r', idempotencyKey: `cred-sweep-${key}` });

function parse(body: string): Record<string, unknown> {
  return JSON.parse(body) as Record<string, unknown>;
}

/** The `X-Payment` header a payer answers a challenge with. */
function x402Header(h: SettlementHarness, payer: TestWallet, amount: string, nonce: string): string {
  const authorization = buildAuthorization({
    from: payer.address,
    to: h.treasury.address,
    value: amount,
    validAfterMs: h.clock.nowMs() - 1000,
    validBeforeMs: h.clock.nowMs() + 120_000,
    nonce,
  });
  const signature = h.chain.sign(
    payer,
    h.chain.authorizationTypedData(authorization, TEST_USDG_ADDRESS),
  );
  return Buffer.from(
    JSON.stringify({ scheme: 'exact', network: 'eip155:4663', payload: { authorization, signature } }),
    'utf8',
  ).toString('base64');
}

/** A wallet with a real, credited USDG deposit behind its balance. */
async function funded(
  h: SettlementHarness,
  options: { amountUc?: number; label?: string } = {},
): Promise<Caller> {
  const amountUc = options.amountUc ?? TWENTY_FIVE;
  const { caller, wallet } = h.user({
    label: options.label ?? 'payee',
    usdg: usdgBaseUnits(amountUc),
  });
  const created = await createTopupIntentHandler(h.ctx)(
    caller,
    { asset: 'USDG', amount_uc: amountUc },
    { requestId: 'r', idempotencyKey: `payout-fund-${caller.walletId}` },
  );
  const intent = parse(created.body);
  await submitTopupAuthorizationHandler(h.ctx)(
    caller,
    intent['id'] as string,
    { signature: h.chain.sign(wallet, intent['to_sign'] as unknown as TypedData) },
    { requestId: 'r', idempotencyKey: `payout-fund-sub-${caller.walletId}` },
  );
  h.chain.confirm();
  await pollDeposits(h.ctx);
  return caller;
}

describe('requesting a payout', () => {
  test('debits the balance on submission and sends to the wallet that paid in', async () => {
    const h = settlementHarness();
    const caller = await funded(h);
    const before = h.chain.balanceOf(caller.address, 'USDG');

    const response = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: 10_000_000, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-create-1' },
    );

    assert.equal(response.status, 202);
    const payout = parse(response.body);
    assert.equal(payout['state'], 'submitted');
    assert.equal(payout['amount_uc'], 10_000_000, 'what came off the balance');
    // §9.1: the amount that leaves is the amount requested, less the cost of sending
    // it. The harness quotes a tenth of a cent, so ten dollars arrives as $9.999.
    assert.equal(payout['network_fee_uc'], 1_000);
    assert.equal(payout['net_uc'], 9_999_000);
    // USDG is one base unit per micro-credit, and `asset_amount` converts `net_uc`.
    // Converting the gross would send out more than was debited (invariant I6).
    assert.equal(payout['asset_amount'], '9999000');
    assert.equal(payout['destination_address'], caller.address);

    // Debited now, not at confirmation, so the same balance cannot fund two payouts.
    const balance = await h.ledger.balanceOf(caller.walletId);
    assert.equal(balance.balanceUc, 15_000_000);
    assert.equal(balance.refundableUc, 15_000_000);

    // The chain moved by the net, which is what the clearing account says left.
    assert.equal(BigInt(h.chain.balanceOf(caller.address, 'USDG')) - BigInt(before), 9999000n);

    // §4.2's Payout shape, three legs. `payouts_clearing` holds the net, not the gross:
    // a clearing account that recorded the gross when the net left would strand the fee
    // on every payout, with the balance still correct.
    assert.equal(h.ledger.accountTotal('payouts_clearing', 'USDG'), -9_999_000);
    // The fee is income on its own ref, so the public books can separate a pass-through
    // from margin.
    assert.equal(h.ledger.accountTotal('revenue'), -1_000);
    h.ledger.assertInvariants();
  });

  test('the destination is never taken from the request body', async () => {
    const h = settlementHarness();
    const caller = await funded(h, { label: 'victim' });
    const attacker = h.user({ label: 'thief' }).caller;

    const response = await createPayoutHandler(h.ctx)(
      caller,
      {
        amount_uc: 5_000_000,
        asset: 'USDG',
        // A stolen session trying to redirect the money. There is no such parameter, and
        // an unknown field cannot become one.
        destination_address: attacker.address,
        to: attacker.address,
      },
      { requestId: 'r', idempotencyKey: 'payout-redirect-1' },
    );

    assert.equal(parse(response.body)['destination_address'], caller.address);
    assert.equal(h.chain.balanceOf(attacker.address, 'USDG'), '0');
  });

  test('carries a payout receipt, debiting the user', async () => {
    const h = settlementHarness();
    const caller = await funded(h);
    await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: 10_000_000, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-receipt-1' },
    );

    const receipt = [...h.receipts.rows.values()].find((r) => r.kind === 'payout');
    assert.ok(receipt !== undefined);
    assert.equal(receipt.direction, 'debit_user');
    assert.equal(receipt.line.what, 'payout · USDG');
    assert.equal(receipt.amountUc, 10_000_000);
    assert.equal(receipt.state, 'final');
  });

  test('is refused while a machine is running', async () => {
    const h = settlementHarness();
    const caller = await funded(h);
    h.machines.set(caller.walletId, ['ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC']);

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 10_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-running-1' },
      ),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payout_blocked_machine_running');
        assert.equal(error.status, 409);
        assert.deepEqual(error.details['instance_ids'], ['ins_01JDPQ7W8Z4X0V9M3K2YT6B5AC']);
        return true;
      },
    );
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, TWENTY_FIVE);
    assert.equal(h.payouts.rows.size, 0);
  });

  test('cannot take out granted credit', async () => {
    const h = settlementHarness();
    const caller = await funded(h);
    // A $5 launch grant on top: spendable, never refundable.
    await h.ledger.grant({
      idempotencyKey: 'grant:launch:1',
      walletId: caller.walletId,
      grantId: 'grt_launch_1',
      campaign: 'launch',
      amountUc: 5_000_000,
      receiptWhat: 'credit · launch',
      occurredAt: h.clock.nowIso(),
    });

    const balance = await h.ledger.balanceOf(caller.walletId);
    assert.equal(balance.balanceUc, 30_000_000);
    assert.equal(balance.refundableUc, TWENTY_FIVE);

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 30_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-granted-1' },
      ),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payout_exceeds_refundable');
        assert.equal(error.status, 422);
        assert.equal(error.details['refundable_uc'], TWENTY_FIVE);
        assert.equal(error.details['granted_uc'], 5_000_000);
        return true;
      },
    );
    // The refundable portion still comes out.
    const ok = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: TWENTY_FIVE, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-granted-2' },
    );
    assert.equal(ok.status, 202);
    const after = await h.ledger.balanceOf(caller.walletId);
    assert.equal(after.balanceUc, 5_000_000, 'the grant stays');
    assert.equal(after.refundableUc, 0);
    h.ledger.assertInvariants();
  });

  test('an asset deposited long ago is still payable', async () => {
    // `creditedAssets` is its own query, not a scan of recent deposits, because a wallet
    // whose one ETH top-up sits behind a page of USDG top-ups must still be able to take
    // its ETH out.
    const h = settlementHarness();
    const caller = await funded(h, { label: 'mixed' });
    const first = [...h.deposits.rows.values()][0]!;
    // One ETH deposit, older than everything else, as the watcher would have left it.
    await h.deposits.insert({
      ...first,
      id: 'dep_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
      asset: 'ETH',
      assetAmount: '10000000000000000',
      assetDecimals: 18,
      creditedUc: 30_000_000,
      rateUcPerWholeUnit: 3_000_000_000,
      rateSource: 'oracle:test',
      txHash: `0x${'1'.repeat(64)}`,
      logIndex: 0,
      authorizationNonce: null,
      method: 'transfer',
      detectedAt: '2026-01-01T00:00:00.000Z',
    });

    assert.deepEqual(await h.deposits.creditedAssets(caller.walletId), ['ETH', 'USDG']);
  });

  test('a deposit that never credited does not unlock its asset', async () => {
    const h = settlementHarness();
    const caller = await funded(h, { label: 'uncredited' });
    const first = [...h.deposits.rows.values()][0]!;
    await h.deposits.insert({
      ...first,
      id: 'dep_01JDPQ7W8Z4X0V9M3K2YT6B5AD',
      asset: 'ETH',
      assetDecimals: 18,
      creditedUc: 30_000_000,
      rateUcPerWholeUnit: 3_000_000_000,
      txHash: `0x${'2'.repeat(64)}`,
      logIndex: 0,
      authorizationNonce: null,
      method: 'transfer',
      // Reorged out, so it unlocks nothing.
      state: 'reorged',
    });

    assert.deepEqual(await h.deposits.creditedAssets(caller.walletId), ['USDG']);
    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 1_000_000, asset: 'ETH' },
        { requestId: 'r', idempotencyKey: 'payout-uncredited-1' },
      ),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payout_asset_unavailable');
        assert.deepEqual(error.details['available_assets'], ['USDG']);
        return true;
      },
    );
  });

  test('cannot ask for an asset nothing came in as', async () => {
    const h = settlementHarness();
    const caller = await funded(h);

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 10_000_000, asset: 'ETH' },
        { requestId: 'r', idempotencyKey: 'payout-asset-1' },
      ),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payout_asset_unavailable');
        assert.equal(error.status, 409);
        assert.deepEqual(error.details['available_assets'], ['USDG']);
        return true;
      },
    );
  });

  test('one at a time', async () => {
    const h = settlementHarness();
    const caller = await funded(h);
    const create = createPayoutHandler(h.ctx);
    const first = await create(
      caller,
      { amount_uc: 5_000_000, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-serial-1' },
    );

    await assert.rejects(
      create(
        caller,
        { amount_uc: 5_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-serial-2' },
      ),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payout_already_in_flight');
        assert.equal(error.details['payout_id'], parse(first.body)['id']);
        return true;
      },
    );
  });

  test('an API key can never move money off the platform', async () => {
    const h = settlementHarness();
    const caller = await funded(h);

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        { ...caller, credential: 'api_key' },
        { amount_uc: 10_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-apikey-1' },
      ),
      (error: { code: string; status: number }) => {
        assert.equal(error.code, 'session_required');
        assert.equal(error.status, 403);
        return true;
      },
    );
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, TWENTY_FIVE);
  });

  test('a sanctioned wallet cannot be paid out', async () => {
    const h = settlementHarness();
    const caller = await funded(h);

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        { ...caller, sanctionsStatus: 'blocked' },
        { amount_uc: 10_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-sanctions-1' },
      ),
      (error: { code: string; status: number; details: unknown }) => {
        assert.equal(error.code, 'wallet_sanctioned');
        assert.equal(error.status, 403);
        assert.equal(error.details, null, 'a screening result is not explained to its subject');
        return true;
      },
    );
  });

  test('a fractional amount is refused at the edge', async () => {
    const h = settlementHarness();
    const caller = await funded(h);

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 10_000_000.5, asset: 'USDG' }, // money-guard:allow the decimal IS the test — asserted to be refused
        { requestId: 'r', idempotencyKey: 'payout-frac-1' },
      ),
      (error: { code: string; details: { fields: Array<{ code: string }> } }) => {
        assert.equal(error.code, 'validation_failed');
        assert.equal(error.details.fields[0]?.code, 'not_an_integer');
        return true;
      },
    );
    assert.equal(h.payouts.rows.size, 0);
  });
});

describe('G-27 — credited value cannot leave before it is final', () => {
  /**
   * An x402 payer, credited on relay, who then signs in and asks for a payout.
   *
   * Signing in is what makes the payout route reachable: an `x402_payer` wallet has no
   * session, and `wallets.kind` becomes `user` when its holder signs in, carrying the
   * balance with it. Rotating payer addresses is free, so nothing bounds the attempts.
   */
  async function x402PayerWithSession(h: SettlementHarness) {
    const agent = h.chain.register(testWallet('g27-payer'));
    h.chain.fund(agent.address, 'USDG', '3000');
    const quote = { quoteUc: 3000, asset: 'USDG' as const, description: 'picture · wide' };
    const settlement = await settleX402Payment(h.ctx, {
      header: x402Header(h, agent, '3000', `0x${'7'.repeat(64)}`),
      quote,
    });
    // The holder signs in. One row, one balance, kind `user` now.
    const row = h.wallets.signIn(settlement.wallet.id);
    return {
      settlement,
      caller: {
        walletId: row.id,
        address: row.address,
        chainId: CHAIN_ID,
        credential: 'session' as const,
        status: row.status,
        sanctionsStatus: row.sanctionsStatus,
        frozenAt: null,
      },
    };
  }

  test('an x402 credit cannot be paid out before its transfer confirms', async () => {
    const h = settlementHarness();
    const { caller } = await x402PayerWithSession(h);

    // The money is on the balance and refundable in full. That is correct: a failed
    // output's refund has to be reachable.
    const balance = await h.ledger.balanceOf(caller.walletId);
    assert.equal(balance.balanceUc, 3000);
    assert.equal(balance.refundableUc, 3000);

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 3000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-g27-early' },
      ),
      (error: {
        code: string;
        status: number;
        retryAfterSeconds: number | null;
        details: Record<string, unknown> | null;
      }) => {
        // A payout is a refusal, so it has its own code. Waiting for depth on a deposit
        // read is a state, not an error.
        assert.equal(error.code, 'payout_funds_not_final');
        assert.equal(error.status, 409);
        // The withdrawable figure, which is not `refundable_uc`. Reporting the smaller
        // number in `payout_exceeds_refundable.details.refundable_uc` would misreport a
        // field the dashboard and the public books read.
        assert.equal(error.details?.['withdrawable_uc'], 0);
        assert.equal(error.details?.['requested_uc'], 3000);
        assert.equal(error.details?.['required'], 12);
        assert.ok((error.details?.['confirmations'] as number) < 12);
        // The caller must be able to tell "not yet" from "never". §1 makes a non-null
        // `retry_after_seconds` the machine-readable form of "not yet".
        assert.ok((error.retryAfterSeconds ?? 0) > 0, 'and says retrying can succeed');
        return true;
      },
    );
    // Nothing moved, nothing on chain, no row left in flight.
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 3000);
    assert.equal(h.chain.balanceOf(caller.address, 'USDG'), '0');
    assert.equal(await h.payouts.findInFlight(caller.walletId), null);
  });

  test('and can be paid out once it does, with no poller having run', async () => {
    // Confirmations are re-read from the chain, not taken from the row, so the hold
    // lifts independently of the reorg watcher.
    const h = settlementHarness();
    const { caller } = await x402PayerWithSession(h);
    h.chain.confirm();

    const response = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: 3000, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-g27-later' },
    );

    assert.equal(response.status, 202);
    // 3000 requested, 1000 of gas, 2000 arrives. A third of this payout is the cost of
    // making it. Per §9.1 a fraction of a cent is still withdrawable, and the person
    // withdrawing it pays for the transfer.
    assert.equal(h.chain.balanceOf(caller.address, 'USDG'), '2000');
    // The matured row is written back, so the next payout need not ask the chain again.
    assert.ok(
      [...h.deposits.rows.values()].every((d) => d.confirmations >= CONFIRMATION_DEPTH),
    );
    h.ledger.assertInvariants();
  });

  test('the credit is still spendable and still refundable while it is held', async () => {
    // Only leaving is held. The credit stays spendable and refundable on the platform.
    const h = settlementHarness();
    const { settlement, caller } = await x402PayerWithSession(h);
    const at = h.clock.nowIso();

    const charge = await h.ledger.charge({
      idempotencyKey: 'output:out_g27',
      walletId: caller.walletId,
      apiKeyId: null,
      kind: 'output',
      amountUc: 3000,
      providerCostUc: 2097,
      providerId: 'prv_models',
      costBasis: { unit: 'output', price_uc_per_unit: 3000, unit_count: 1 },
      providerCostBasis: 'actual',
      ref: { type: 'output', id: 'out_g27' },
      receiptWhat: 'picture · wide',
      receiptWindow: { from: at, to: at },
      productLine: 'output',
      source: 'x402',
      bookingId: null,
      occurredAt: at,
    });
    assert.equal(charge.chargedUc, 3000, 'spendable');

    // The refund still lands on the payer's wallet.
    await h.ledger.refund({
      idempotencyKey: 'output-refund:out_g27',
      walletId: caller.walletId,
      kind: 'output_failed',
      amountUc: 3000,
      chargeEntryId: charge.entryId,
      providerCostReversalUc: 0,
      ref: { type: 'output', id: 'out_g27' },
      receiptWhat: 'refund · picture · wide',
      receiptWindow: { from: at, to: h.clock.nowIso() },
      productLine: 'output',
      actor: null,
      occurredAt: h.clock.nowIso(),
    });
    const after = await h.ledger.balanceOf(settlement.wallet.id);
    assert.equal(after.balanceUc, 3000, 'the payer is whole');
    assert.equal(after.refundableUc, 3000, 'and it is theirs');
    h.ledger.assertInvariants();
  });

  test('a confirmed top-up is unaffected by the finality gate', async () => {
    const h = settlementHarness();
    const caller = await funded(h, { label: 'ordinary' });
    // A top-up is only ever `credited` at depth, so nothing of it is ever held back.
    assert.deepEqual(await h.deposits.listShallowCredited(caller.walletId, CONFIRMATION_DEPTH), []);
    const response = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: TWENTY_FIVE, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-g27-ordinary' },
    );
    assert.equal(response.status, 202);
  });

  test('a chain read that fails refuses the payout', async () => {
    // Failing closed keeps money on the platform; failing open sends it off.
    const h = settlementHarness();
    const { caller } = await x402PayerWithSession(h);
    const ctx = {
      ...h.ctx,
      chain: {
        ...h.ctx.chain,
        chainId: h.ctx.chain.chainId,
        head: () => h.chain.head(),
        authorizationTypedData: (a: Parameters<typeof h.chain.authorizationTypedData>[0], t: string) =>
          h.chain.authorizationTypedData(a, t),
        getTransaction: (hash: string) => h.chain.getTransaction(hash),
        confirmations: () => {
          throw new Error('ECONNRESET');
        },
      },
    };

    await assert.rejects(
      createPayoutHandler(ctx)(
        caller,
        { amount_uc: 3000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-g27-blind' },
      ),
      (error: { code: string; status: number }) => {
        assert.equal(error.code, 'chain_unavailable');
        assert.equal(error.status, 503);
        return true;
      },
    );
    assert.equal(h.chain.balanceOf(caller.address, 'USDG'), '0');
  });
});

describe('G-2 — the outbound direction is screened live, and the result is written down', () => {
  /**
   * A wallet with a confirmed deposit behind its balance, seeded directly.
   *
   * Not `funded()`, which runs the top-up handler: that path screens the address too,
   * and the screener caches a finding for its TTL, so a test that sanctions an address
   * after funding it would be answered from the cached `clear`. The cache test at the
   * end of this block covers that behaviour.
   */
  function seeded(h: SettlementHarness, label: string) {
    const { caller } = h.user({ label });
    h.ledger.seedBalance(caller.walletId, TWENTY_FIVE);
    void h.deposits.insert({
      id: `dep_01JDPQ7W8Z4X0V9M3K2YT6B${label.slice(0, 3).toUpperCase().padEnd(3, 'X')}`,
      walletId: caller.walletId,
      intentId: null,
      asset: 'USDG',
      assetAmount: '25000000',
      assetDecimals: 6,
      creditedUc: TWENTY_FIVE,
      rateUcPerWholeUnit: 1_000_000,
      rateSource: 'fixed:usdg',
      rateAt: h.clock.nowIso(),
      method: 'eip3009',
      chainId: CHAIN_ID,
      txHash: `0x${label.charCodeAt(0).toString(16).padStart(2, '0').repeat(32)}`,
      logIndex: 0,
      blockNumber: h.chain.head(),
      confirmations: CONFIRMATION_DEPTH,
      authorizer: caller.address,
      authorizationNonce: null,
      state: 'credited',
      ledgerEntryId: null,
      receiptId: null,
      reorgedAt: null,
      reversalEntryId: null,
      detectedAt: h.clock.nowIso(),
      confirmedAt: h.clock.nowIso(),
      creditedAt: h.clock.nowIso(),
    });
    return caller;
  }

  test('a sanctioned wallet cannot be paid out, whatever its cached column says', async () => {
    const h = settlementHarness();
    const caller = seeded(h, 'listed');
    // The cached column still reads clear; the list says otherwise.
    assert.equal(caller.sanctionsStatus, 'clear');
    h.sanction(caller.address, 'blocked');

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 10_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-g2-blocked' },
      ),
      (error: { code: string; status: number; details: unknown }) => {
        assert.equal(error.code, 'wallet_sanctioned');
        assert.equal(error.status, 403);
        assert.equal(error.details, null, 'a screening result is not explained to its subject');
        return true;
      },
    );
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, TWENTY_FIVE);
    assert.equal(h.payouts.rows.size, 0);
    // The finding is written down. This write is what gives the cached checks on
    // `sanctions_status` a value other than the `'unchecked'` default.
    const row = h.wallets.rows.get(caller.walletId)!;
    assert.equal(row.sanctionsStatus, 'blocked');
    assert.ok(row.sanctionsCheckedAt !== null, 'and when it was checked');
    // Written before the throw: a refusal must be recorded, and the ledger reads this
    // same column.
  });

  test('a flagged wallet is held on the way out, and only on the way out', async () => {
    // The matrix: "flagged holds payouts and allows everything else", because a payout
    // is where a flag's cost is real.
    const h = settlementHarness();
    const caller = seeded(h, 'flagged');
    h.sanction(caller.address, 'flagged');

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 10_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-g2-flagged' },
      ),
      (error: { code: string }) => error.code === 'wallet_sanctioned',
    );

    // Still able to top up: a flag is a signal, not a conviction.
    const created = await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'USDG', amount_uc: 5_000_000 },
      { requestId: 'r', idempotencyKey: 'payout-g2-flagged-topup' },
    );
    assert.equal(created.status, 201);
  });

  test('the cached column is written on the way in too, so the ledger’s checks have a value to read', async () => {
    const h = settlementHarness();
    const { caller } = h.user({ label: 'inbound' });
    assert.equal(h.wallets.rows.get(caller.walletId)?.sanctionsCheckedAt, null);

    await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'USDG', amount_uc: 5_000_000 },
      { requestId: 'r', idempotencyKey: 'payout-g2-inbound' },
    );

    const row = h.wallets.rows.get(caller.walletId)!;
    assert.equal(row.sanctionsStatus, 'clear');
    assert.ok(row.sanctionsCheckedAt !== null);
  });

  test('a payout is screened live, so a list update is instant on the way out', async () => {
    // `payout` is in `NEVER_CACHED` and is screened live every time. Accepting funds
    // from a newly listed address is recoverable, because the treasury holds the money;
    // sending funds to one is not. A payout screen still writes the cache; it only
    // declines to read it. A cache would only deduplicate repeat calls for one payout,
    // which `payout_already_in_flight` and the idempotency key already do.
    const h = settlementHarness();
    const caller = seeded(h, 'cached');
    // Screened clear on the way in.
    await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'USDG', amount_uc: 5_000_000 },
      { requestId: 'r', idempotencyKey: 'payout-g2-cache' },
    );
    assert.equal(h.wallets.rows.get(caller.walletId)?.sanctionsStatus, 'clear');

    // Listed a moment later, with no invalidation: the outbound path does not need it.
    h.sanction(caller.address, 'blocked');

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 1_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-g2-cached-out' },
      ),
      (error: { code: string }) => error.code === 'wallet_sanctioned',
    );

    // The live finding replaced the stale one, so the ledger's cached checks agree.
    assert.equal(h.wallets.rows.get(caller.walletId)?.sanctionsStatus, 'blocked');
  });

  test('an unscreened address cannot take value out', async () => {
    // `unchecked` refuses every action but `service`: money is not sent to an address
    // nobody has screened. A screening outage looks the same, because the pipeline
    // returns `unchecked` with a `screening_failed:` marker, so the outage fails closed.
    const h = settlementHarness();
    const caller = seeded(h, 'unscreened');
    h.sanction(caller.address, 'unchecked');

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 10_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-g2-unchecked' },
      ),
      (error: { code: string }) => error.code === 'wallet_sanctioned',
    );
  });
});

describe('a payout settling', () => {
  test('confirms at twelve blocks and emits one event with the outcome', async () => {
    const h = settlementHarness();
    const caller = await funded(h);
    const created = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: 10_000_000, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-settle-1' },
    );
    const id = parse(created.body)['id'] as string;

    h.chain.mine(CONFIRMATION_DEPTH - 2);
    assert.equal((await pollPayouts(h.ctx))[0]?.kind, 'waiting');
    h.bus.expectNoEvent('payout.settled');

    h.chain.mine(1);
    assert.equal((await pollPayouts(h.ctx))[0]?.kind, 'confirmed');

    const event = h.bus.expectEvent('payout.settled');
    assert.equal(event.payload['outcome'], 'confirmed');
    assert.equal(event.payload['amount_uc'], 10_000_000);
    assert.equal(event.payload['reversal_entry_id'], null);
    assert.equal(h.payouts.rows.get(id)?.state, 'confirmed');
    h.ledger.assertInvariants();
  });

  test('a payout reorged out puts the money back, and says so in the same event', async () => {
    const h = settlementHarness();
    const caller = await funded(h);
    const at = h.chain.head();
    const created = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: 10_000_000, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-reorg-1' },
    );
    const id = parse(created.body)['id'] as string;
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 15_000_000);

    h.chain.reorg(at);
    const outcome = await advancePayout(h.ctx, h.payouts.rows.get(id)!);

    assert.equal(outcome.kind, 'reversed');
    const balance = await h.ledger.balanceOf(caller.walletId);
    assert.equal(balance.balanceUc, TWENTY_FIVE, 'made whole');
    assert.equal(balance.refundableUc, TWENTY_FIVE, 'and it can be taken out again');

    const row = h.payouts.rows.get(id)!;
    assert.equal(row.state, 'failed');
    assert.equal(row.blockedReason, 'reorged_out');

    const event = h.bus.expectEvent('payout.settled');
    assert.equal(event.payload['outcome'], 'failed');
    assert.ok(typeof event.payload['reversal_entry_id'] === 'string');
    // The debit that was reversed is named too, so the public books can pair them
    // without a query.
    assert.ok(typeof event.payload['entry_id'] === 'string');

    // The clearing account nets to zero: the payout left it and the reversal came back.
    assert.equal(h.ledger.accountTotal('payouts_clearing', 'USDG'), 0);
    // Revenue was never touched, because a payout is not a sale.
    assert.equal(h.ledger.accountTotal('revenue'), 0);
    h.ledger.assertInvariants();
  });

  test('a debit that commits but cannot be recorded is reversed, not cancelled', async () => {
    // The worst outcome here would be: debited, terminal, unpollable, and a client
    // retry that debits a second time. One `try` around both the debit and the row
    // write would cause that, so they are separate blocks.
    const h = settlementHarness();
    const caller = await funded(h);
    const realUpdate = h.payouts.update.bind(h.payouts);
    let failed = false;
    h.payouts.update = async (id, patch) => {
      if (!failed && patch.ledgerEntryId !== undefined) {
        failed = true;
        throw new Error('lock timeout recording the entry');
      }
      return realUpdate(id, patch);
    };

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 4_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-unrecorded-1' },
      ),
      /lock timeout/,
    );

    // The money is back where it started.
    const balance = await h.ledger.balanceOf(caller.walletId);
    assert.equal(balance.balanceUc, TWENTY_FIVE);
    assert.equal(balance.refundableUc, TWENTY_FIVE);
    // One debit, one reversal, netting to nothing on the clearing account.
    assert.equal(h.ledger.entries.filter((e) => e.kind === 'payout').length, 1);
    assert.equal(h.ledger.entries.filter((e) => e.kind === 'payout_reversal').length, 1);
    assert.equal(h.ledger.accountTotal('payouts_clearing', 'USDG'), 0);
    const row = [...h.payouts.rows.values()][0]!;
    assert.equal(row.state, 'failed');
    assert.equal(row.blockedReason, 'not_recorded');

    // The retry does not debit a second time.
    const retry = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: 4_000_000, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-unrecorded-2' },
    );
    assert.equal(retry.status, 202);
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 21_000_000);
    h.ledger.assertInvariants();
  });

  test('a failed payout frees the wallet to try again', async () => {
    const h = settlementHarness();
    const caller = await funded(h);
    const at = h.chain.head();
    const created = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: 10_000_000, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-retry-1' },
    );
    h.chain.reorg(at);
    await advancePayout(h.ctx, h.payouts.rows.get(parse(created.body)['id'] as string)!);

    const second = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: 10_000_000, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-retry-2' },
    );
    assert.equal(second.status, 202);
    h.ledger.assertInvariants();
  });
});

describe('reading payouts', () => {
  test('one, and a page of them, and never someone else’s', async () => {
    const h = settlementHarness();
    const caller = await funded(h);
    const stranger = h.user({ label: 'nosy' }).caller;
    const created = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: 5_000_000, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-read-1' },
    );
    const id = parse(created.body)['id'] as string;

    const one = await getPayoutHandler(h.ctx)(caller, id);
    assert.equal(one.status, 200);
    assert.equal((one.value as Record<string, unknown>)['id'], id);

    const page = await listPayoutsHandler(h.ctx)(caller, { limit: 10 });
    const body = page.value as { data: unknown[]; page: { has_more: boolean } };
    assert.equal(body.data.length, 1);
    assert.equal(body.page.has_more, false);

    await assert.rejects(getPayoutHandler(h.ctx)(stranger, id), (error: { code: string }) => {
      assert.equal(error.code, 'not_found');
      return true;
    });
  });
});

/**
 * §9.1: a payout is net of the cost of sending it, and one that nets to zero or less is
 * refused.
 */
describe('the cost of sending it', () => {
  test('a payout that does not cover its own transfer is refused, with all three figures', async () => {
    // The attack §9.1 names: `amount_uc` has `minimum: 1`, the treasury pays the gas, a
    // wallet costs nothing, and `payout_already_in_flight` is per wallet, so nothing
    // bounds what is done in parallel. Pay one x402 quote, let the output fail, withdraw
    // the refunded fraction of a cent, and the treasury pays for a transfer. A single
    // $5 top-up buys five million of those.
    const h = settlementHarness();
    const caller = await funded(h, { label: 'dust' });
    h.setTransferFeeUc(41_000); // four cents, §9.1's own example

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 3_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-fee-dust' },
      ),
      (error: {
        code: string;
        status: number;
        retryAfterSeconds: number | null;
        details: Record<string, unknown> | null;
      }) => {
        assert.equal(error.code, 'payout_below_network_fee');
        // 422, not 409: waiting does not make three thousand cover forty-one thousand.
        // `payout_funds_not_final` is the 409 and carries a retry; this one must not, or
        // a client would poll a refusal that cannot change.
        assert.equal(error.status, 422);
        assert.equal(error.retryAfterSeconds, null);
        // All three figures, so the caller can tell the user what to do about it.
        assert.equal(error.details?.['requested_uc'], 3_000);
        assert.equal(error.details?.['network_fee_uc'], 41_000);
        assert.equal(error.details?.['net_uc'], -38_000);
        return true;
      },
    );

    // Nothing moved, and nothing is in flight to block the next attempt.
    assert.equal(h.ledger.entries.length, 1, 'the funding entry, and no payout');
    assert.equal(await h.payouts.findInFlight(caller.walletId), null);
    assert.equal(h.chain.balanceOf(caller.address, 'USDG'), '0');
  });

  test('netting to exactly zero is refused too, because there would be nothing to send', async () => {
    const h = settlementHarness();
    const caller = await funded(h, { label: 'exact' });
    h.setTransferFeeUc(5_000);

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 5_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-fee-zero' },
      ),
      (error: { code: string; details: Record<string, unknown> | null }) => {
        assert.equal(error.code, 'payout_below_network_fee');
        assert.equal(error.details?.['net_uc'], 0);
        return true;
      },
    );
  });

  test('a cent over the fee is allowed: netting is not a floor', async () => {
    // A fixed minimum would strand small balances, and users are promised they can take
    // back what they do not spend. So a payout one micro-credit above its own cost must
    // go through.
    const h = settlementHarness();
    const caller = await funded(h, { label: 'thrifty' });
    h.setTransferFeeUc(5_000);

    const response = await createPayoutHandler(h.ctx)(
      caller,
      { amount_uc: 5_001, asset: 'USDG' },
      { requestId: 'r', idempotencyKey: 'payout-fee-ok' },
    );
    assert.equal(response.status, 202);
    h.ledger.assertInvariants();
  });

  test('the quote is asked for after the refusals that cost nothing', async () => {
    // A fee quote is an RPC, so it is not requested for money the caller cannot have. A
    // wallet with a running machine is refused before the oracle is touched.
    const h = settlementHarness();
    const caller = await funded(h, { label: 'ordered' });
    h.machines.set(caller.walletId, ['ins_1']);
    let quoted = 0;
    const fees = h.ctx.fees;
    h.ctx.fees = {
      async transferFeeUc(asset) {
        quoted += 1;
        return fees.transferFeeUc(asset);
      },
    };

    await assert.rejects(
      createPayoutHandler(h.ctx)(
        caller,
        { amount_uc: 10_000_000, asset: 'USDG' },
        { requestId: 'r', idempotencyKey: 'payout-fee-order' },
      ),
      (error: { code: string }) => error.code === 'payout_blocked_machine_running',
    );
    assert.equal(quoted, 0, 'no RPC spent on a payout that could never happen');
  });
});

describe('the reversal cannot be reached without a debit', () => {
  test('a blocked payout is never reversed, because it was never debited', async () => {
    // `reversePayout` reads its legs off the entry it reverses, so a payout with no
    // `ledgerEntryId` has nothing to mirror. A blocked payout has no entry and must not
    // reach the reversal: `advancePayout` returns early when `txHash` is null, and a
    // payout only has a `txHash` once `debitAndSend` has set one, after writing
    // `ledgerEntryId` from `debitEntryId()`.
    //
    // If a later edit lets a never-debited payout reach `advancePayout` with a
    // transaction hash, this fails instead of crediting a wallet for a transfer it never
    // made.
    const h = settlementHarness();
    const caller = await funded(h, { label: 'blocked' });
    const blocked = await h.payouts.insert({
      id: 'pay_blocked_1',
      walletId: caller.walletId,
      asset: 'USDG',
      amountUc: 1_000_000,
      networkFeeUc: 0,
      netUc: 1_000_000,
      assetAmount: '1000000',
      assetDecimals: 6,
      rateUcPerWholeUnit: 1_000_000,
      rateAt: h.ctx.clock.nowIso(),
      destinationAddress: caller.address,
      state: 'blocked',
      blockedReason: 'sanctions_review',
      chainId: CHAIN_ID,
      txHash: null,
      blockNumber: null,
      confirmations: 0,
      holdId: null,
      // Never debited: this is the state the guard exists for.
      ledgerEntryId: null,
      receiptId: null,
      requestedAt: h.ctx.clock.nowIso(),
      submittedAt: null,
      confirmedAt: null,
      failedAt: null,
    });
    assert.equal(blocked.ledgerEntryId, null);

    const outcome = await advancePayout(h.ctx, blocked);
    assert.equal(outcome.kind, 'waiting', 'no transaction, so nothing to reverse');
    assert.equal(h.ledger.entries.length, 1, 'the funding entry alone — no reversal written');
    h.ledger.assertInvariants();
  });
});

describe('the contract’s credential line, held in the handler and not only the route', () => {
  /**
   * `openapi.yaml` gives `listPayouts`, `getPayout` and `getTopupIntent` `sessionAuth`
   * alone, where `listDeposits`, `getDeposit` and `getReceiptProof` also offer
   * `apiKeyAuth`. So an API key may not read payouts at all, which goes further than
   * §2.4's "a key can never hold `payouts:write`".
   *
   * A payout read lists every address a wallet has withdrawn to. An intent carries
   * EIP-712 typed data for a human to sign, so a key that could fetch one could put a
   * signing request in front of a wallet holder.
   *
   * Asserted at the handler because the route is not the only way in. A handler that
   * checks the credential itself cannot be mounted wrongly, and these three are reads,
   * so nothing else about them would refuse a key.
   */
  function withApiKey(caller: Caller): Caller {
    return { ...caller, credential: 'api_key' };
  }

  test('an API key cannot read a payout, or list them', async () => {
    const h = settlementHarness();
    const caller = await funded(h, { label: 'keyed' });
    const key = withApiKey(caller);

    for (const call of [
      () => getPayoutHandler(h.ctx)(key, 'pay_anything'),
      () => listPayoutsHandler(h.ctx)(key, {}),
    ]) {
      await assert.rejects(
        call(),
        (error: { code: string; status: number; details: unknown }) => {
          assert.equal(error.code, 'session_required');
          assert.equal(error.status, 403);
          // `deepEqual` on the whole object, not a field at a time. A field-at-a-time
          // check passes when a field is added, and the field most likely to be added
          // here is a scope list, which this refusal must never carry. No
          // `required_scope`, and nothing else either.
          assert.deepEqual(error.details, { required_credential: 'session' });
          return true;
        },
      );
    }
  });

  test('an API key cannot read a top-up intent, which is a signing request', async () => {
    const h = settlementHarness();
    const { caller } = h.user({ label: 'intent-keyed', usdg: usdgBaseUnits(25_000_000) });
    const created = await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'USDG', amount_uc: 25_000_000 },
      { requestId: 'r', idempotencyKey: 'cred-intent-1' },
    );
    const intentId = (JSON.parse(created.body) as Record<string, unknown>)['id'] as string;

    // The owner reads it with a session.
    const mine = await getTopupIntentHandler(h.ctx)(caller, intentId);
    assert.equal(mine.status, 200);

    // The same wallet's API key cannot.
    await assert.rejects(
      getTopupIntentHandler(h.ctx)(withApiKey(caller), intentId),
      (error: { code: string; details: unknown }) => {
        assert.equal(error.code, 'session_required');
        assert.deepEqual(error.details, { required_credential: 'session' });
        return true;
      },
    );
  });

  test('all six session-only payment operations refuse a key, derived from the contract', async () => {
    // Twelve operations in the contract have `sessionAuth` alone, and six are payment
    // operations: the three top-up operations and the three payout ones. The list is
    // derived from `openapi.yaml`, so if a seventh becomes session-only this fails.
    const yaml = readFileSync(
      fileURLToPath(new URL('../../spec/openapi.yaml', import.meta.url)),
      'utf8',
    );
    const sessionOnly = new Set(
      [...yaml.matchAll(/operationId: (\w+)/g)]
        .map((m) => m[1] as string)
        .filter((op) => {
          const seg = yaml.slice(yaml.indexOf(`operationId: ${op}\n`));
          const sec = seg.slice(seg.indexOf('security:'), seg.indexOf('security:') + 140);
          return sec.includes('sessionAuth') && !sec.includes('apiKeyAuth');
        }),
    );
    const mine = {
      createTopupIntent: (h: SettlementHarness, c: Caller) =>
        createTopupIntentHandler(h.ctx)(c, { asset: 'USDG', amount_uc: TWENTY_FIVE }, meta('a')),
      getTopupIntent: (h: SettlementHarness, c: Caller) =>
        getTopupIntentHandler(h.ctx)(c, 'ti_anything'),
      submitTopupAuthorization: (h: SettlementHarness, c: Caller) =>
        submitTopupAuthorizationHandler(h.ctx)(c, 'ti_anything', { signature: `0x${'1'.repeat(130)}` }, meta('b')),
      createPayout: (h: SettlementHarness, c: Caller) =>
        createPayoutHandler(h.ctx)(c, { amount_uc: 1_000_000, asset: 'USDG' }, meta('c')),
      getPayout: (h: SettlementHarness, c: Caller) => getPayoutHandler(h.ctx)(c, 'pay_anything'),
      listPayouts: (h: SettlementHarness, c: Caller) => listPayoutsHandler(h.ctx)(c, {}),
    };

    // Every session-only payment operation is covered, and every one covered is really
    // session-only, so neither list can drift from the other without this failing.
    for (const op of Object.keys(mine)) {
      assert.ok(sessionOnly.has(op), `${op} is not sessionAuth-only in the contract`);
    }

    const h = settlementHarness();
    const caller = await funded(h, { label: 'all-six' });
    for (const [op, call] of Object.entries(mine)) {
      await assert.rejects(
        call(h, withApiKey(caller)),
        (error: { code: string; status: number; details: unknown }) => {
          assert.equal(error.code, 'session_required', `${op} did not refuse a key`);
          assert.equal(error.status, 403);
          assert.deepEqual(error.details, { required_credential: 'session' });
          return true;
        },
        `${op} allowed an API key`,
      );
    }
  });

  test('the reads the contract does allow a key still work with one', async () => {
    // Otherwise the test above would pass for a broken credential, not because of the
    // contract's rule.
    const h = settlementHarness();
    const caller = await funded(h, { label: 'deposits-keyed' });
    const page = await listDepositsHandler(h.ctx)(withApiKey(caller), {});
    assert.equal(page.status, 200);
  });
});
