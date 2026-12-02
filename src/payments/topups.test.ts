/**
 * Top-ups, and three requirements on them: a replay attack credits once, a
 * double-spent authorisation credits once, and a reorg is handled.
 *
 * Everything runs against the harness chain stub. No RPC, no funded key, no real money.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { CONFIRMATION_DEPTH } from '../chain/constants.ts';
import {
  REORG_WATCH_DEPTH,
  advanceDeposit,
  checkForReorg,
  ingestTransfer,
  pollDeposits,
  pollReorgs,
} from '../chain/watcher.ts';
import { settlementHarness, TEST_USDG_ADDRESS, type SettlementHarness } from './testing/harness.ts';
import {
  createTopupIntentHandler,
  getTopupIntentHandler,
  submitTopupAuthorizationHandler,
  usdgBaseUnits,
} from './topups.ts';
import type { Authorization, TypedData } from '../chain/ports.ts';
import type { SanctionsStatus } from '../safety/sanctions/types.ts';

const FIVE_DOLLARS = 5_000_000;
const TWENTY_FIVE_DOLLARS = 25_000_000;

function parse(body: string): Record<string, unknown> {
  return JSON.parse(body) as Record<string, unknown>;
}

/** Walk the whole top-up: intent, signature, relay, twelve blocks, credit. */
async function topUp(
  h: SettlementHarness,
  options: { amountUc?: number; label?: string; key?: string } = {},
) {
  const amountUc = options.amountUc ?? TWENTY_FIVE_DOLLARS;
  const { caller, wallet } = h.user({
    label: options.label ?? 'topper',
    usdg: usdgBaseUnits(amountUc),
  });

  const create = createTopupIntentHandler(h.ctx);
  const created = await create(
    caller,
    { asset: 'USDG', amount_uc: amountUc },
    { requestId: 'req_create', idempotencyKey: options.key ?? 'topup-create-1' },
  );
  assert.equal(created.status, 201);
  const intent = parse(created.body);

  const signature = h.chain.sign(wallet, intent['to_sign'] as unknown as TypedData);
  const submit = submitTopupAuthorizationHandler(h.ctx);
  const submitted = await submit(
    caller,
    intent['id'] as string,
    { signature },
    { requestId: 'req_submit', idempotencyKey: 'topup-submit-1' },
  );
  assert.equal(submitted.status, 202);

  return { caller, wallet, intent, signature, deposit: parse(submitted.body) };
}

describe('creating a top-up intent', () => {
  test('hands back EIP-712 typed data to sign, and asks for no gas', async () => {
    const h = settlementHarness();
    const { caller } = h.user({ label: 'alice', usdg: '25000000' });
    const create = createTopupIntentHandler(h.ctx);

    const response = await create(
      caller,
      { asset: 'USDG', amount_uc: TWENTY_FIVE_DOLLARS },
      { requestId: 'req_1', idempotencyKey: 'create-intent-1' },
    );

    assert.equal(response.status, 201);
    const intent = parse(response.body);
    assert.equal(intent['asset'], 'USDG');
    assert.equal(intent['amount_uc'], TWENTY_FIVE_DOLLARS);
    // 25 USDG at six decimals is 25_000_000 base units, and 25 credits is 25_000_000 uc.
    // The rate is one-to-one (`fixed:usdg`).
    assert.equal(intent['asset_amount'], '25000000');
    assert.equal(intent['asset_decimals'], 6);
    assert.equal(intent['state'], 'open');

    const toSign = intent['to_sign'] as TypedData;
    assert.equal(toSign.primaryType, 'TransferWithAuthorization');
    assert.equal(toSign.domain['chainId'], 4663);
    assert.equal(toSign.domain['verifyingContract'], TEST_USDG_ADDRESS);
    const message = toSign.message as unknown as Authorization;
    assert.equal(message.from, caller.address);
    assert.equal(message.to, h.treasury.address.toLowerCase());
    assert.equal(message.value, '25000000');
  });

  test('refuses under $5 and over $1,000, with their own codes', async () => {
    const h = settlementHarness();
    const { caller } = h.user();
    const create = createTopupIntentHandler(h.ctx);

    await assert.rejects(
      create(caller, { asset: 'USDG', amount_uc: 2_000_000 }, { requestId: 'r', idempotencyKey: 'topup-low-1' }),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'amount_below_minimum');
        assert.equal(error.status, 422);
        assert.equal(error.details['minimum_uc'], FIVE_DOLLARS);
        return true;
      },
    );

    await assert.rejects(
      create(
        caller,
        { asset: 'USDG', amount_uc: 2_000_000_000 },
        { requestId: 'r', idempotencyKey: 'topup-high-1' },
      ),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'amount_above_maximum');
        assert.equal(error.details['maximum_uc'], 1_000_000_000);
        return true;
      },
    );
  });

  test('refuses a fractional amount_uc at the edge, before any handler runs', async () => {
    const h = settlementHarness();
    const { caller } = h.user();
    const create = createTopupIntentHandler(h.ctx);

    // The case `spec/ledger.md` §2.2 measures: PostgreSQL would store 2.5 as 3,
    // silently, rounding upward in magnitude. The edge check is the only defence.
    await assert.rejects(
      create(caller, { asset: 'USDG', amount_uc: 5_000_000.5 }, { requestId: 'r', idempotencyKey: 'topup-frac-1' }), // money-guard:allow the decimal IS the test — asserted to be refused at the edge
      (error: { code: string; status: number; details: { fields: Array<{ path: string; code: string }> } }) => {
        assert.equal(error.code, 'validation_failed');
        assert.equal(error.status, 422);
        assert.deepEqual(error.details.fields[0], {
          path: 'amount_uc',
          code: 'not_an_integer',
          message: 'amount_uc must be a whole number.',
        });
        return true;
      },
    );
    assert.equal(h.intents.rows.size, 0, 'nothing was written');
  });

  test('refuses an asset we do not settle in, without echoing what was sent', async () => {
    const h = settlementHarness();
    const { caller } = h.user();
    const create = createTopupIntentHandler(h.ctx);

    await assert.rejects(
      create(
        caller,
        { asset: '<script>USDC</script>', amount_uc: TWENTY_FIVE_DOLLARS },
        { requestId: 'r', idempotencyKey: 'topup-asset-1' },
      ),
      (error: { code: string; message: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'asset_unsupported');
        assert.deepEqual(error.details['supported'], ['USDG', 'ETH']);
        // `message` is rendered to a user verbatim, so nothing from the request reaches it.
        assert.ok(!error.message.includes('script'), 'the message does not echo the request');
        return true;
      },
    );
  });

  test('a frozen wallet cannot top up, and nothing is written', async () => {
    const h = settlementHarness();
    const { caller } = h.user();
    const frozen = { ...caller, status: 'frozen' as const, frozenAt: '2026-11-27T13:00:00.000Z' };
    const create = createTopupIntentHandler(h.ctx);

    await assert.rejects(
      create(frozen, { asset: 'USDG', amount_uc: TWENTY_FIVE_DOLLARS }, { requestId: 'r', idempotencyKey: 'topup-frozen-1' }),
      (error: { code: string; status: number }) => {
        assert.equal(error.code, 'wallet_frozen');
        assert.equal(error.status, 403);
        return true;
      },
    );
    assert.equal(h.intents.rows.size, 0);
  });
});

describe('submitting the signed authorisation', () => {
  test('relays it, and credits only at twelve confirmations', async () => {
    const h = settlementHarness();
    const { caller, deposit } = await topUp(h);

    assert.equal(deposit['state'], 'detected');
    assert.equal(deposit['credited_uc'], TWENTY_FIVE_DOLLARS);
    assert.equal(deposit['rate_uc_per_whole_unit'], 1_000_000);
    assert.equal(deposit['rate_source'], 'fixed:usdg');
    assert.equal(deposit['method'], 'eip3009');

    // The money has moved on chain and the balance has not.
    assert.equal(h.chain.balanceOf(h.treasury.address, 'USDG'), '1000025000000');
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 0);

    // Eleven is not twelve.
    h.chain.mine(CONFIRMATION_DEPTH - 2);
    let outcomes = await pollDeposits(h.ctx);
    assert.equal(outcomes[0]?.kind, 'waiting');
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 0);
    h.bus.expectNoEvent('deposit.confirmed');

    h.chain.mine(1);
    outcomes = await pollDeposits(h.ctx);
    assert.equal(outcomes[0]?.kind, 'credited');

    const balance = await h.ledger.balanceOf(caller.walletId);
    assert.equal(balance.balanceUc, TWENTY_FIVE_DOLLARS);
    // A deposit is refundable in full: it came from a wallet and can go back to one.
    assert.equal(balance.refundableUc, TWENTY_FIVE_DOLLARS);

    const event = h.bus.expectEvent('deposit.confirmed');
    assert.equal(event.payload['credited_uc'], TWENTY_FIVE_DOLLARS);
    assert.equal(event.payload['method'], 'eip3009');
    assert.equal(h.intents.rows.get(deposit['id'] as string)?.state, undefined);
    h.ledger.assertInvariants();
  });

  test('the deposit carries a receipt, and the ledger balances', async () => {
    const h = settlementHarness();
    const { caller } = await topUp(h);
    h.chain.confirm();
    await pollDeposits(h.ctx);

    const receipts = [...h.receipts.rows.values()].filter((r) => r.walletId === caller.walletId);
    assert.equal(receipts.length, 1);
    const receipt = receipts[0]!;
    assert.equal(receipt.kind, 'deposit');
    assert.equal(receipt.direction, 'credit_user');
    assert.equal(receipt.amountUc, TWENTY_FIVE_DOLLARS);
    assert.equal(receipt.line.what, 'top-up · USDG');
    assert.equal(receipt.state, 'final');
    assert.ok(receipt.leafHash !== null);

    // §4.2's Deposit shape: the clearing account carries the other side.
    assert.equal(h.ledger.accountTotal('deposits_clearing', 'USDG'), TWENTY_FIVE_DOLLARS);
    assert.equal(h.ledger.accountTotal('user_balance', caller.walletId), -TWENTY_FIVE_DOLLARS);
    h.ledger.assertInvariants();
  });

  test('an expired intent cannot be submitted', async () => {
    const h = settlementHarness();
    const { caller, wallet } = h.user({ label: 'slow', usdg: '25000000' });
    const create = createTopupIntentHandler(h.ctx);
    const created = await create(
      caller,
      { asset: 'USDG', amount_uc: TWENTY_FIVE_DOLLARS },
      { requestId: 'r', idempotencyKey: 'topup-expire-1' },
    );
    const intent = parse(created.body);
    const signature = h.chain.sign(wallet, intent['to_sign'] as unknown as TypedData);

    h.clock.advance(15 * 60 * 1000 + 1);

    const submit = submitTopupAuthorizationHandler(h.ctx);
    await assert.rejects(
      submit(caller, intent['id'] as string, { signature }, { requestId: 'r', idempotencyKey: 'topup-expire-sub-1' }),
      (error: { code: string; status: number }) => {
        assert.equal(error.code, 'topup_intent_expired');
        assert.equal(error.status, 409);
        return true;
      },
    );
    assert.equal(h.intents.rows.get(intent['id'] as string)?.state, 'expired');
    // A read reports it as expired too.
    const read = await getTopupIntentHandler(h.ctx)(caller, intent['id'] as string);
    assert.equal((read.value as Record<string, unknown>)['state'], 'expired');
  });

  test("another wallet's intent is a 404, not a 403", async () => {
    const h = settlementHarness();
    const { caller } = h.user({ label: 'owner', usdg: '25000000' });
    const stranger = h.user({ label: 'stranger' }).caller;
    const created = await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'USDG', amount_uc: TWENTY_FIVE_DOLLARS },
      { requestId: 'r', idempotencyKey: 'topup-owner-1' },
    );
    const intentId = parse(created.body)['id'] as string;

    await assert.rejects(
      getTopupIntentHandler(h.ctx)(stranger, intentId),
      (error: { code: string; status: number }) => {
        assert.equal(error.code, 'not_found');
        assert.equal(error.status, 404);
        return true;
      },
    );
  });

  test('a signature from the wrong wallet does not verify', async () => {
    const h = settlementHarness();
    const { caller } = h.user({ label: 'honest', usdg: '25000000' });
    const attacker = h.chain.register((await import('../../test/harness/chain.ts')).testWallet('attacker'));
    const created = await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'USDG', amount_uc: TWENTY_FIVE_DOLLARS },
      { requestId: 'r', idempotencyKey: 'topup-sig-1' },
    );
    const intent = parse(created.body);
    const wrong = h.chain.sign(attacker, intent['to_sign'] as unknown as TypedData);

    await assert.rejects(
      submitTopupAuthorizationHandler(h.ctx)(
        caller,
        intent['id'] as string,
        { signature: wrong },
        { requestId: 'r', idempotencyKey: 'topup-sig-sub-1' },
      ),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'authorization_invalid');
        assert.equal(error.status, 422);
        assert.equal(error.details['reason'], 'signature_mismatch');
        return true;
      },
    );
    assert.equal(h.deposits.rows.size, 0, 'nothing was relayed');
  });
});

describe('a replayed authorisation credits exactly once', () => {
  test('the same authorisation submitted twice: one credit, one deposit', async () => {
    const h = settlementHarness();
    const { caller, intent, signature } = await topUp(h);

    // A second submit with a new idempotency key, so the HTTP layer does not answer it
    // from storage. This is the attack, not a client retry: the same signed
    // authorisation presented again as if it were a second top-up.
    await assert.rejects(
      submitTopupAuthorizationHandler(h.ctx)(
        caller,
        intent['id'] as string,
        { signature },
        { requestId: 'req_replay', idempotencyKey: 'topup-submit-REPLAY' },
      ),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'authorization_replayed');
        assert.equal(error.status, 409);
        assert.ok(typeof error.details['deposit_id'] === 'string');
        return true;
      },
    );

    assert.equal(h.deposits.rows.size, 1, 'one deposit row, not two');

    h.chain.confirm();
    await pollDeposits(h.ctx);
    assert.equal(
      (await h.ledger.balanceOf(caller.walletId)).balanceUc,
      TWENTY_FIVE_DOLLARS,
      'credited once',
    );
    assert.equal(h.bus.all('deposit.confirmed').length, 1);
    h.ledger.assertInvariants();
  });

  test('a client retry with the same key replays the first response byte-for-byte', async () => {
    const h = settlementHarness();
    const { caller, intent, signature, deposit } = await topUp(h);

    const again = await submitTopupAuthorizationHandler(h.ctx)(
      caller,
      intent['id'] as string,
      { signature },
      { requestId: 'req_different', idempotencyKey: 'topup-submit-1' },
    );

    assert.equal(again.replay, true);
    assert.equal(again.status, 202);
    assert.deepEqual(parse(again.body), deposit);
    assert.equal(h.deposits.rows.size, 1);
  });

  test('a stored error is replayed too, as bytes rather than as a throw', async () => {
    const h = settlementHarness();
    const { caller } = h.user({ label: 'clumsy' });
    const create = createTopupIntentHandler(h.ctx);
    const body = { asset: 'USDG', amount_uc: 1_000_000 };

    // The first attempt throws, so the error middleware can log it and set its headers.
    const first = await create(caller, body, { requestId: 'req_a', idempotencyKey: 'stored-error-1' })
      .then(() => null)
      .catch((error: unknown) => error as { code: string; status: number });
    assert.equal(first?.code, 'amount_below_minimum');
    assert.equal(first?.status, 422);

    // The replay returns, because §6.4 says the stored bytes are written out unchanged,
    // not re-serialised from an object. §6.3: "replays return the first result
    // byte-for-byte" has no exception for error results.
    const replayed = await create(caller, body, { requestId: 'req_b', idempotencyKey: 'stored-error-1' });
    assert.equal(replayed.replay, true);
    assert.equal(replayed.status, 422);
    const envelope = parse(replayed.body)['error'] as Record<string, unknown>;
    assert.equal(envelope['code'], 'amount_below_minimum');
    // The replayed body carries the original request's id (§6.4).
    assert.equal(envelope['request_id'], 'req_a');
    assert.equal(h.intents.rows.size, 0);
  });

  test('the same key with a different body is a client bug, not a replay', async () => {
    const h = settlementHarness();
    const { caller } = h.user({ label: 'confused', usdg: '1000000000' });
    const create = createTopupIntentHandler(h.ctx);

    await create(caller, { asset: 'USDG', amount_uc: TWENTY_FIVE_DOLLARS }, { requestId: 'r', idempotencyKey: 'topup-reuse-1' });

    await assert.rejects(
      create(caller, { asset: 'USDG', amount_uc: FIVE_DOLLARS }, { requestId: 'r', idempotencyKey: 'topup-reuse-1' }),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'idempotency_key_reuse');
        assert.equal(error.status, 409);
        assert.ok(String(error.details['original_request_digest']).startsWith('sha256:'));
        return true;
      },
    );
  });

  test('a missing or malformed key is refused before anything happens', async () => {
    const h = settlementHarness();
    const { caller } = h.user({ label: 'keyless', usdg: '25000000' });
    const create = createTopupIntentHandler(h.ctx);
    const body = { asset: 'USDG', amount_uc: TWENTY_FIVE_DOLLARS };

    await assert.rejects(
      create(caller, body, { requestId: 'r', idempotencyKey: undefined }),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'idempotency_key_required');
        assert.equal(error.details['header'], 'Idempotency-Key');
        return true;
      },
    );
    await assert.rejects(
      create(caller, body, { requestId: 'r', idempotencyKey: 'short' }),
      (error: { code: string }) => {
        assert.equal(error.code, 'idempotency_key_malformed');
        return true;
      },
    );
    assert.equal(h.intents.rows.size, 0);
  });
});

describe('a double-spent authorisation credits exactly once', () => {
  test('relayed twice on chain under two transactions: the log guard holds', async () => {
    const h = settlementHarness();
    const { caller, intent, signature } = await topUp(h);
    const authorization = (intent['to_sign'] as unknown as TypedData).message as unknown as Authorization;

    // Bypass the API and relay the identical authorisation straight at the chain. This
    // is the double spend: two submissions of one authorisation, racing.
    assert.throws(
      () =>
        h.chain.submitTransferWithAuthorization({
          authorization,
          signature,
          asset: 'USDG',
          tokenAddress: TEST_USDG_ADDRESS,
        }),
      (error: { reason: string }) => {
        assert.equal(error.reason, 'authorization_replayed');
        return true;
      },
    );

    h.chain.confirm();
    await pollDeposits(h.ctx);

    assert.equal(h.deposits.rows.size, 1);
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, TWENTY_FIVE_DOLLARS);
    h.ledger.assertInvariants();
  });

  test('the ledger key is the log, so one transfer credited twice is impossible', async () => {
    const h = settlementHarness();
    const { caller, deposit } = await topUp(h);
    h.chain.confirm();

    const row = h.deposits.rows.get(deposit['id'] as string)!;
    await advanceDeposit(h.ctx, row);
    // Hand the watcher the same confirmed deposit again, as at-least-once delivery will.
    // `deposit:<chain_id>:<tx_hash>:<log_index>` is the same key, so the ledger replays
    // and does not credit.
    await advanceDeposit(h.ctx, { ...row, state: 'confirming' });

    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, TWENTY_FIVE_DOLLARS);
    assert.equal(h.ledger.entries.filter((e) => e.kind === 'deposit').length, 1);
    h.ledger.assertInvariants();
  });
});

describe('a reorg', () => {
  test('takes an unspent credit back off the balance and says so', async () => {
    const h = settlementHarness();
    const { caller, deposit } = await topUp(h);
    const confirmedAtBlock = h.chain.head();
    h.chain.confirm();
    await pollDeposits(h.ctx);
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, TWENTY_FIVE_DOLLARS);

    h.chain.reorg(confirmedAtBlock);

    const outcomes = await pollReorgs(h.ctx);
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0]?.kind, 'reversed');

    const balance = await h.ledger.balanceOf(caller.walletId);
    assert.equal(balance.balanceUc, 0, 'the credit is gone');
    assert.equal(balance.refundableUc, 0);

    const row = h.deposits.rows.get(deposit['id'] as string)!;
    assert.equal(row.state, 'reorged');
    assert.ok(row.reversalEntryId !== null, 'the reversal is an entry, not a deletion');
    assert.ok(row.ledgerEntryId !== null, 'and the original entry is not deleted');

    const event = h.bus.expectEvent('deposit.reorged');
    assert.equal(event.payload['credited_uc'], TWENTY_FIVE_DOLLARS);
    assert.equal(event.payload['balance_after_uc'], 0);
    h.ledger.assertInvariants();
  });

  test('a reorg into an already-spent balance fails and raises an incident', async () => {
    // `spec/events.md` §3.4: "a reversal that would overdraw fails, the deposit is
    // marked reorged, and an incidents row of kind payment_anomaly is opened for a
    // human. The ledger never goes negative to resolve a reorg."
    //
    // This behaviour is required, not a defect to fix: a known, recorded loss is
    // preferred to a negative balance.
    const h = settlementHarness();
    const { caller, deposit } = await topUp(h);
    const confirmedAtBlock = h.chain.head();
    h.chain.confirm();
    await pollDeposits(h.ctx);

    // The user spends it in the twelve blocks of waiting plus however long the reorg
    // takes to show up.
    await h.ledger.charge({
      idempotencyKey: 'output:out_spent',
      walletId: caller.walletId,
      apiKeyId: null,
      kind: 'output',
      amountUc: TWENTY_FIVE_DOLLARS,
      providerCostUc: 17_000_000,
      providerId: 'prv_models',
      costBasis: { unit: 'output', price_uc_per_unit: TWENTY_FIVE_DOLLARS, unit_count: 1 },
      providerCostBasis: 'actual',
      ref: { type: 'output', id: 'out_spent' },
      receiptWhat: 'picture · wide',
      receiptWindow: { from: h.clock.nowIso(), to: h.clock.nowIso() },
      productLine: 'output',
      source: 'balance',
      bookingId: null,
      occurredAt: h.clock.nowIso(),
    });
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 0);

    h.chain.reorg(confirmedAtBlock);
    const outcome = await checkForReorg(h.ctx, h.deposits.rows.get(deposit['id'] as string)!);

    assert.equal(outcome.kind, 'reversal_refused');
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 0, 'not negative');

    const row = h.deposits.rows.get(deposit['id'] as string)!;
    assert.equal(row.state, 'reorged');
    assert.equal(row.reversalEntryId, null, 'no reversal entry, because there was no reversal');

    const incidents = h.incidents.ofKind('payment_anomaly');
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]?.severity, 'critical');
    assert.equal(incidents[0]?.detail['shortfall_uc'], TWENTY_FIVE_DOLLARS);

    const event = h.bus.expectEvent('deposit.reorged');
    assert.equal(event.payload['reversal_entry_id'], null, 'the event tells the truth');
    h.ledger.assertInvariants();
  });

  test('a deposit reorged out before it was ever credited needs no reversal', async () => {
    const h = settlementHarness();
    const { caller, deposit } = await topUp(h);
    const at = h.chain.head();
    h.chain.mine(3);

    h.chain.reorg(at);
    const outcomes = await pollDeposits(h.ctx);

    // Absent once is not gone for good: a reorg usually re-includes what it dropped, and
    // for a relayed authorisation the USDG is already in the treasury. So it waits in
    // `confirming`, where the poller still sees it.
    assert.equal(outcomes[0]?.kind, 'waiting');
    assert.equal(h.deposits.rows.get(deposit['id'] as string)?.state, 'confirming');
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 0);
    assert.equal(h.incidents.opened.length, 0, 'nothing happened, so nobody is paged');
    h.bus.expectNoEvent('deposit.reorged');

    // Once the chain has moved well past the block it claimed, it is gone, and the
    // intent fails with it so the wallet is not left polling.
    h.chain.mine(REORG_WATCH_DEPTH + 4);
    const later = await pollDeposits(h.ctx);
    assert.equal(later[0]?.kind, 'vanished');
    assert.equal(h.deposits.rows.get(deposit['id'] as string)?.state, 'failed');
    assert.equal(h.intents.rows.get(h.deposits.rows.get(deposit['id'] as string)!.intentId!)?.state, 'failed');
    h.ledger.assertInvariants();
  });

  test('a credit reversed by a reorg is credited again when the transaction comes back', async () => {
    // A reversal debits the balance but leaves the credit's idempotency key consumed.
    // Re-inclusion of the same log, the ordinary outcome of a reorg, must not replay
    // under that key: the ledger would move no money while the row read `credited`,
    // with every invariant intact because no posting is written.
    const h = settlementHarness();
    const { caller, deposit } = await topUp(h);
    const depositId = deposit['id'] as string;
    const confirmedAtBlock = h.chain.head();
    h.chain.confirm();
    await pollDeposits(h.ctx);
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, TWENTY_FIVE_DOLLARS);

    // Dropped, and reversed off the balance.
    const dropped = h.chain.reorg(confirmedAtBlock).droppedTransactions;
    assert.equal((await pollReorgs(h.ctx))[0]?.kind, 'reversed');
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 0);
    const reversed = h.deposits.rows.get(depositId)!;
    const firstEntryId = reversed.ledgerEntryId;
    const reversalEntryId = reversed.reversalEntryId;
    assert.ok(reversalEntryId !== null);

    // Re-included, as a reorg usually does. On a real chain a re-mined transaction
    // keeps its hash, because the hash is of the signed transaction. The stub derives a
    // hash from a counter, so re-inclusion is modelled by answering the two reads that
    // matter (is it there, and how deep) for that one hash.
    const remined = dropped.find((tx) => tx.kind === 'transfer_with_authorization')!;
    assert.equal(remined.hash, reversed.txHash);
    const reminedAt = h.chain.head() + 1;
    h.chain.mine(CONFIRMATION_DEPTH);
    const ctx = {
      ...h.ctx,
      chain: {
        ...h.ctx.chain,
        chainId: h.ctx.chain.chainId,
        head: () => h.chain.head(),
        authorizationTypedData: (a: Parameters<typeof h.chain.authorizationTypedData>[0], t: string) =>
          h.chain.authorizationTypedData(a, t),
        getTransaction: (hash: string) =>
          hash === remined.hash ? { ...remined, blockNumber: reminedAt } : h.chain.getTransaction(hash),
        confirmations: (hash: string) =>
          hash === remined.hash ? h.chain.head() - reminedAt + 1 : h.chain.confirmations(hash),
      },
    };
    const outcome = await ingestTransfer(ctx, { ...remined, blockNumber: reminedAt });

    assert.equal(outcome.kind, 'recredited');
    // The user has their money, through a second entry, not a replay of the first.
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, TWENTY_FIVE_DOLLARS);
    const row = h.deposits.rows.get(depositId)!;
    assert.equal(row.state, 'credited');
    assert.notEqual(row.ledgerEntryId, firstEntryId, 'a new entry, not the reversed one');
    assert.equal(row.reversalEntryId, reversalEntryId, 'and the reversal is still on the record');
    assert.equal(h.ledger.entries.filter((e) => e.kind === 'deposit').length, 2);
    assert.equal(h.ledger.entries.filter((e) => e.kind === 'deposit_reversal').length, 1);

    // An incident is opened, because one deposit row now carries three entries.
    const incidents = h.incidents.ofKind('payment_anomaly');
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]?.severity, 'medium');

    // Idempotent: presenting the re-mined log again credits nothing further.
    assert.equal((await ingestTransfer(ctx, { ...remined, blockNumber: reminedAt })).kind, 'already_credited');
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, TWENTY_FIVE_DOLLARS);
    h.ledger.assertInvariants();
  });
});

describe('ETH top-ups', () => {
  test('are priced when the transfer confirms, and the rate is kept', async () => {
    const h = settlementHarness();
    // $3,000 an ETH, as integer micro-credits per whole ETH.
    h.rates.setEth({ rateUcPerWholeUnit: 3_000_000_000, rateSource: 'oracle:test', rateAt: '' });
    const { caller, wallet } = h.user({ label: 'ether', eth: '20000000000000000' });

    const created = await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'ETH', asset_amount: '10000000000000000' },
      { requestId: 'r', idempotencyKey: 'eth-intent-1' },
    );
    const intent = parse(created.body);
    assert.equal(intent['amount_uc'], null, 'not priced yet');
    assert.equal((intent['to_sign'] as TypedData).primaryType, 'TopupIntent');

    const tx = h.chain.submitTransfer({
      from: wallet.address,
      to: h.treasury.address,
      asset: 'ETH',
      value: '10000000000000000',
    });

    // Not yet: credit happens at depth, for ETH as for USDG.
    let outcome = await ingestTransfer(h.ctx, tx);
    assert.equal(outcome.kind, 'waiting');
    assert.equal(h.deposits.rows.size, 0);

    h.chain.confirm();
    outcome = await ingestTransfer(h.ctx, tx);
    assert.equal(outcome.kind, 'credited');

    // 0.01 ETH at 3,000,000,000 uc per ETH is 30,000,000 uc — $30.
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 30_000_000);
    const row = [...h.deposits.rows.values()][0]!;
    assert.equal(row.method, 'transfer');
    assert.equal(row.rateUcPerWholeUnit, 3_000_000_000);
    assert.equal(row.rateSource, 'oracle:test');
    h.ledger.assertInvariants();
  });

  test('re-presenting the same transfer credits once', async () => {
    const h = settlementHarness();
    h.rates.setEth({ rateUcPerWholeUnit: 3_000_000_000, rateSource: 'oracle:test', rateAt: '' });
    const { caller, wallet } = h.user({ label: 'ether2', eth: '20000000000000000' });
    await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'ETH', asset_amount: '10000000000000000' },
      { requestId: 'r', idempotencyKey: 'eth-intent-2' },
    );
    const tx = h.chain.submitTransfer({
      from: wallet.address,
      to: h.treasury.address,
      asset: 'ETH',
      value: '10000000000000000',
    });
    h.chain.confirm();

    await ingestTransfer(h.ctx, tx);
    const second = await ingestTransfer(h.ctx, tx);

    assert.equal(second.kind, 'already_credited');
    assert.equal(h.deposits.rows.size, 1);
    assert.equal((await h.ledger.balanceOf(caller.walletId)).balanceUc, 30_000_000);
    h.ledger.assertInvariants();
  });

  test('an ETH intent cannot be submitted as an authorisation', async () => {
    const h = settlementHarness();
    h.rates.setEth({ rateUcPerWholeUnit: 3_000_000_000, rateSource: 'oracle:test', rateAt: '' });
    const { caller } = h.user({ label: 'ether3', eth: '20000000000000000' });
    const created = await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'ETH', asset_amount: '10000000000000000' },
      { requestId: 'r', idempotencyKey: 'eth-intent-3' },
    );
    const intentId = parse(created.body)['id'] as string;

    await assert.rejects(
      submitTopupAuthorizationHandler(h.ctx)(
        caller,
        intentId,
        { signature: `0x${'ab'.repeat(65)}` },
        { requestId: 'r', idempotencyKey: 'eth-intent-3-sub' },
      ),
      (error: { code: string; details: { fields: Array<{ path: string }> } }) => {
        assert.equal(error.code, 'validation_failed');
        assert.equal(error.details.fields[0]?.path, 'signature');
        return true;
      },
    );
  });

  test('the $5 and $1,000 band is enforced on the ETH path too', async () => {
    // `requested_uc` is null for ETH, so `ti_range` does not apply, and nothing checks
    // the credit at confirmation. The band is checked at intent time, the only moment a
    // refusal costs the user nothing.
    const h = settlementHarness();
    h.rates.setEth({ rateUcPerWholeUnit: 3_000_000_000, rateSource: 'oracle:test', rateAt: '' });
    const { caller } = h.user({ label: 'ether-bounds', eth: '20000000000000000000' });
    const create = createTopupIntentHandler(h.ctx);

    await assert.rejects(
      create(caller, { asset: 'ETH', asset_amount: '1' }, { requestId: 'r', idempotencyKey: 'eth-bound-low' }),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'amount_below_minimum');
        assert.equal(error.details['minimum_uc'], FIVE_DOLLARS);
        return true;
      },
    );

    // 17 ETH at $3,000 is $51,000.
    await assert.rejects(
      create(
        caller,
        { asset: 'ETH', asset_amount: '17000000000000000000' },
        { requestId: 'r', idempotencyKey: 'eth-bound-high' },
      ),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'amount_above_maximum');
        assert.equal(error.details['maximum_uc'], 1_000_000_000);
        return true;
      },
    );
    assert.equal(h.intents.rows.size, 0);

    // And an amount inside the band is accepted. 0.01 ETH is $30.
    const ok = await create(
      caller,
      { asset: 'ETH', asset_amount: '10000000000000000' },
      { requestId: 'r', idempotencyKey: 'eth-bound-ok' },
    );
    assert.equal(ok.status, 201);
  });

  test('an ETH intent cannot be created with no rate to price it against', async () => {
    // Guessing a rate would credit the wrong amount of money. `dependency_unavailable`
    // is a retry; a guess is not recoverable.
    const h = settlementHarness();
    const { caller } = h.user({ label: 'ether-no-rate', eth: '20000000000000000' });

    await assert.rejects(
      createTopupIntentHandler(h.ctx)(
        caller,
        { asset: 'ETH', asset_amount: '10000000000000000' },
        { requestId: 'r', idempotencyKey: 'eth-no-rate-1' },
      ),
      /no ETH rate configured/,
    );
    assert.equal(h.intents.rows.size, 0);
  });

  test('a transfer that matches no open intent is left alone', async () => {
    const h = settlementHarness();
    const { wallet } = h.user({ label: 'stray', eth: '20000000000000000' });
    const tx = h.chain.submitTransfer({
      from: wallet.address,
      to: h.treasury.address,
      asset: 'ETH',
      value: '10000000000000000',
    });
    h.chain.confirm();

    const outcome = await ingestTransfer(h.ctx, tx);
    assert.equal(outcome.kind, 'no_matching_intent');
    assert.equal(h.deposits.rows.size, 0);
  });
});

/**
 * Screening, on the path that carries the money.
 *
 * A top-up is $5 to $1,000, against an x402 call's fraction of a cent, so this is the
 * larger of the two irreversible relays.
 *
 * These tests assert more than a 403: they assert that the relay never happened. The
 * payer still holds their USDG, the treasury holds exactly what it held, no deposit row
 * exists, and the ledger is empty. A refusal after the relay would pass a status-code
 * assertion and leave the treasury holding funds from a sanctioned party, having paid
 * gas for them, with no remedy, because returning them is itself the violation.
 */
describe('a sanctioned top-up is not relayed', () => {
  /** Intent created and signed by a wallet that is clean at that moment. */
  async function signedIntent(h: SettlementHarness, label: string) {
    const amountUc = TWENTY_FIVE_DOLLARS;
    const { caller, wallet } = h.user({ label, usdg: usdgBaseUnits(amountUc) });
    const created = await createTopupIntentHandler(h.ctx)(
      caller,
      { asset: 'USDG', amount_uc: amountUc },
      { requestId: 'req_create', idempotencyKey: `screen-create-${label}` },
    );
    assert.equal(created.status, 201);
    const intent = parse(created.body);
    const signature = h.chain.sign(wallet, intent['to_sign'] as unknown as TypedData);
    return { caller, wallet, intentId: intent['id'] as string, signature, amountUc };
  }

  /**
   * Sanction an address and invalidate it, which is what a list update does.
   *
   * The invalidation is required. Creating the intent screened this address and cached
   * `clear` for six hours, so without it the submit's screen answers from that cache
   * and the relay goes through. The last test in this block asserts exactly that;
   * `src/safety/GATES.md` G-17 asks for list updates to invalidate.
   */
  function listNowSays(h: SettlementHarness, address: string, status: SanctionsStatus) {
    h.sanction(address, status);
    h.ctx.sanctions.invalidate(address);
  }

  for (const status of ['blocked', 'unchecked', 'flagged'] as const) {
    // The matrix allows a `flagged` deposit, so this case shows the screen is not a
    // blanket refusal of anything the provider reports. Value moves, and an incident is
    // filed for a reviewer.
    const allowed = status === 'flagged';

    test(`a ${status} payer: ${allowed ? 'relayed, and filed once' : 'nothing relayed, no gas paid'}`, async () => {
      const h = settlementHarness();
      const { caller, wallet, intentId, signature, amountUc } = await signedIntent(h, `s-${status}`);

      // Sanctioned after the intent was created and signed. The handler's stale `caller`
      // snapshot cannot catch this: the row still reads `clear`.
      listNowSays(h, caller.address, status);
      assert.equal(caller.sanctionsStatus, 'clear');

      const payerBefore = h.chain.balanceOf(wallet.address, 'USDG');
      const treasuryBefore = h.chain.balanceOf(h.treasury.address, 'USDG');
      assert.equal(payerBefore, usdgBaseUnits(amountUc), 'the payer starts holding the USDG');

      const submit = submitTopupAuthorizationHandler(h.ctx);
      const call = submit(
        caller,
        intentId,
        { signature },
        { requestId: 'req_submit', idempotencyKey: `screen-submit-${status}` },
      );

      if (allowed) {
        assert.equal((await call).status, 202);
        assert.equal(h.deposits.rows.size, 1, 'a flagged deposit is taken');
        assert.notEqual(h.chain.balanceOf(wallet.address, 'USDG'), payerBefore);
      } else {
        await assert.rejects(call, (error: { code: string; status: number }) => {
          assert.equal(error.code, 'wallet_sanctioned');
          assert.equal(error.status, 403);
          return true;
        });

        // These hold only if the relay was never attempted. None of them holds if the
        // relay was attempted and the refusal came after.
        assert.equal(h.chain.balanceOf(wallet.address, 'USDG'), payerBefore, 'payer keeps it');
        assert.equal(h.chain.balanceOf(h.treasury.address, 'USDG'), treasuryBefore, 'and we');
        assert.equal(h.deposits.rows.size, 0, 'no deposit row to reconcile');
        assert.equal(h.ledger.entries.length, 0, 'and nothing in the ledger');

        // The intent is untouched, not failed: nothing was attempted, so there is
        // nothing to record as having gone wrong. The signed authorisation is still
        // good, and will be relayed if the address is later cleared.
        assert.equal(h.intents.rows.get(intentId)?.state, 'open');
      }

      // Filed on either outcome: a refusal must be recorded, and an allowed `flagged`
      // deposit is one a reviewer needs to see.
      const incidents = await h.sanctionsIncidents.listOpen(10);
      assert.equal(incidents.length, 1, 'screened once, so filed once');
      assert.equal(incidents[0]?.kind, 'sanctions_hit');
      assert.equal(incidents[0]?.detail?.['action'], 'deposit');
      assert.equal(incidents[0]?.detail?.['status'], status);
    });
  }

  test('the finding is written to the column the cached checks read', async () => {
    const h = settlementHarness();
    const { caller, intentId, signature } = await signedIntent(h, 'recorded');
    assert.equal(h.wallets.rows.get(caller.walletId)?.sanctionsStatus, 'clear');

    listNowSays(h, caller.address, 'blocked');
    await assert.rejects(
      submitTopupAuthorizationHandler(h.ctx)(
        caller,
        intentId,
        { signature },
        { requestId: 'r', idempotencyKey: 'screen-recorded-1' },
      ),
      (error: { code: string }) => error.code === 'wallet_sanctioned',
    );

    // Written by the screener itself, through `walletSanctionsStore`, so the ledger and
    // `guards.ts` read a determination, not the `'unchecked'` schema default.
    const row = h.wallets.rows.get(caller.walletId);
    assert.equal(row?.sanctionsStatus, 'blocked');
    assert.ok(row?.sanctionsCheckedAt !== null, 'and when it was taken');
  });

  test('a blocked wallet cannot even open an intent, so it never signs', async () => {
    const h = settlementHarness();
    const { caller } = h.user({ label: 'early', usdg: usdgBaseUnits(TWENTY_FIVE_DOLLARS) });
    h.sanction(caller.address, 'blocked');

    await assert.rejects(
      createTopupIntentHandler(h.ctx)(
        caller,
        { asset: 'USDG', amount_uc: TWENTY_FIVE_DOLLARS },
        { requestId: 'r', idempotencyKey: 'screen-early-1' },
      ),
      (error: { code: string }) => error.code === 'wallet_sanctioned',
    );
    assert.equal(h.intents.rows.size, 0, 'nothing to sign, so nothing signed');
  });

  test('a provider outage refuses the top-up', async () => {
    // Fail-closed. The screener turns a provider failure into `unchecked`, and the
    // matrix refuses `unchecked` for every action but `service`, so an outage stops
    // $1,000 moving instead of moving it unscreened. Failing open would let an attacker
    // bypass screening by creating load.
    const h = settlementHarness();
    const { caller, intentId, signature } = await signedIntent(h, 'outage');
    h.sanctionsProviderFails('vendor 503');
    h.ctx.sanctions.invalidate(caller.address);

    await assert.rejects(
      submitTopupAuthorizationHandler(h.ctx)(
        caller,
        intentId,
        { signature },
        { requestId: 'r', idempotencyKey: 'screen-outage-1' },
      ),
      (error: { code: string }) => error.code === 'wallet_sanctioned',
    );
    assert.equal(h.deposits.rows.size, 0);
    assert.equal(h.ledger.entries.length, 0);

    // The outage is not cached as a determination: the column still holds what was last
    // established.
    assert.equal(h.wallets.rows.get(caller.walletId)?.sanctionsStatus, 'clear');
  });

  test('a listing inside the cache window is answered from the cache, and relays', async () => {
    // This test documents a known gap, not a guarantee. Creating the intent screened
    // the address and cached `clear` for six hours, so an address added to a list just
    // after that is still `clear` here and the relay goes through. Every other test
    // above has to invalidate for its refusal to happen.
    //
    // The window exists because re-screening every request would put a vendor call on
    // the hot path. `src/safety/GATES.md` G-17 closes it by having list updates
    // invalidate. When that lands, this test fails and the assertion below must change.
    const h = settlementHarness();
    const { caller, wallet, intentId, signature } = await signedIntent(h, 'window');

    h.sanction(caller.address, 'blocked'); // and no invalidation: the list moved, we did not
    const payerBefore = h.chain.balanceOf(wallet.address, 'USDG');

    const submitted = await submitTopupAuthorizationHandler(h.ctx)(
      caller,
      intentId,
      { signature },
      { requestId: 'r', idempotencyKey: 'screen-window-1' },
    );
    assert.equal(submitted.status, 202, 'relayed, on a six-hour-old determination');
    assert.notEqual(h.chain.balanceOf(wallet.address, 'USDG'), payerBefore);

    // What the window costs, stated as a number: up to the full top-up band.
    assert.equal(h.deposits.rows.size, 1);
  });
});
