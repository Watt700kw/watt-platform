/**
 * x402, end to end: a 402 carrying the price, a signed retry, delivery, and a ledger
 * that balances.
 *
 * The output half belongs to the outputs layer, so this file stands in for it with the
 * sequence `spec/ledger.md` §7.3 makes normative (quote, charge, run, refund on
 * failure), using the harness `FakeModelProvider` and the real figures from
 * `test/harness/fixtures/catalog.json`. It is the caller contract the outputs layer has
 * to satisfy, written out.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { CAIP2_NETWORK, CHAIN_ID } from '../chain/constants.ts';
import { buildAuthorization } from '../chain/eip3009.ts';
import { checkForReorg } from '../chain/watcher.ts';
import { model } from '../../test/harness/catalog.ts';
import { testWallet, type TestWallet } from '../../test/harness/chain.ts';
import { FakeModelProvider, type ModelOutcome } from '../../test/harness/provider.ts';
import { quoteUc as computeQuote } from '../../test/harness/money.ts';
import { outputWhat } from '../receipts/reference.ts';
import { settlementHarness, TEST_USDG_ADDRESS, type SettlementHarness } from './testing/harness.ts';
import {
  PAYMENT_HEADER,
  WWW_AUTHENTICATE,
  assertX402Resource,
  decodePaymentHeader,
  quoteBaseUnits,
  settleX402Payment,
  x402Gate,
  type Quote,
} from './x402.ts';

/** `picture · wide`, 3000 uc, as published. */
const PICTURE = model('picture-wide');

/**
 * What the provider charges for one of these.
 *
 * Read from the catalog, unlike the `3000` price. `$0.003` is a published price, so a
 * test that hard-codes it should fail if it changes. A provider cost is not published
 * and moves with pricing reviews, so hard-coding it would turn a pricing change into a
 * failing payments test.
 */
const PROVIDER_COST_UC = PICTURE.provider_cost_uc_per_unit;

function quoteFor(unitCount = 1): Quote {
  return {
    quoteUc: computeQuote(PICTURE.price_uc_per_unit, unitCount),
    asset: 'USDG',
    description: outputWhat(PICTURE.display_name, { unitCount }),
  };
}

/** Build the `X-Payment` header a payer answers a challenge with. */
function paymentHeader(
  h: SettlementHarness,
  payer: TestWallet,
  options: { amount: string; nonce: string; validAfterMs?: number; validBeforeMs?: number; to?: string },
): string {
  const authorization = buildAuthorization({
    from: payer.address,
    to: options.to ?? h.treasury.address,
    value: options.amount,
    validAfterMs: options.validAfterMs ?? h.clock.nowMs() - 1000,
    validBeforeMs: options.validBeforeMs ?? h.clock.nowMs() + 120_000,
    nonce: options.nonce,
  });
  const signature = h.chain.sign(
    payer,
    h.chain.authorizationTypedData(authorization, TEST_USDG_ADDRESS),
  );
  return Buffer.from(
    JSON.stringify({
      x402Version: 1,
      scheme: 'exact',
      network: CAIP2_NETWORK,
      payload: { authorization, signature },
    }),
    'utf8',
  ).toString('base64');
}

/** A payer with USDG on chain and no WATT account. */
function payer(h: SettlementHarness, label: string, usdg = '1000000'): TestWallet {
  const wallet = h.chain.register(testWallet(label));
  h.chain.fund(wallet.address, 'USDG', usdg);
  return wallet;
}

type OutputRun = {
  outputId: string;
  state: 'ready' | 'failed';
  chargedUc: number;
  refundedUc: number;
  walletId: string;
  chargeEntryId: string | null;
  refundEntryId: string | null;
};

/**
 * The outputs sequence, written out: quote, charge, run, refund on failure.
 *
 * `spec/ledger.md` §7.3 and `spec/errors.md` §8 both say steps 7 and 8 are not
 * conditional on anything: there is no code path from a failed output to an unrefunded
 * charge. So the refund here is unconditional, not behind a flag.
 */
async function runOutput(
  h: SettlementHarness,
  args: { walletId: string; quote: Quote; unitCount?: number; outcome?: ModelOutcome },
): Promise<OutputRun> {
  const unitCount = args.unitCount ?? 1;
  const outputId = `out_${String(h.ids.nextUlid())}`;
  const provider = new FakeModelProvider({ clock: h.clock }).script(args.outcome ?? { kind: 'ready' });
  const at = h.clock.nowIso();

  const charge = await h.ledger.charge({
    idempotencyKey: `output:${outputId}`,
    walletId: args.walletId,
    apiKeyId: null,
    kind: 'output',
    amountUc: args.quote.quoteUc,
    providerCostUc: PICTURE.provider_cost_uc_per_unit * unitCount,
    providerId: 'prv_fake_models',
    costBasis: { unit: 'output', price_uc_per_unit: PICTURE.price_uc_per_unit, unit_count: unitCount },
    providerCostBasis: 'actual',
    ref: { type: 'output', id: outputId },
    receiptWhat: args.quote.description,
    receiptWindow: { from: at, to: at },
    productLine: 'output',
    // The payment became a deposit and this is an ordinary charge against it. `source`
    // records which, so the public books can tell pay-per-call revenue from balance
    // revenue.
    source: 'x402',
    bookingId: null,
    occurredAt: at,
  });

  const result = await provider.run({
    modelSlug: PICTURE.slug,
    prompt: 'a lighthouse in a storm',
    providerCostUcPerUnit: PICTURE.provider_cost_uc_per_unit,
    unitCount,
  });

  if (result.outcome.kind === 'ready') {
    return {
      outputId,
      state: 'ready',
      chargedUc: charge.chargedUc,
      refundedUc: 0,
      walletId: args.walletId,
      chargeEntryId: charge.entryId,
      refundEntryId: null,
    };
  }

  const refund = await h.ledger.refund({
    idempotencyKey: `output-refund:${outputId}`,
    walletId: args.walletId,
    kind: 'output_failed',
    amountUc: charge.chargedUc,
    chargeEntryId: charge.entryId,
    // "A provider that broke an output still bills us", so the cost is not reversed and
    // the output has negative margin. The public books publish that.
    providerCostReversalUc: 0,
    ref: { type: 'output', id: outputId },
    receiptWhat: `refund · ${args.quote.description}`,
    receiptWindow: { from: at, to: h.clock.nowIso() },
    productLine: 'output',
    actor: null,
    occurredAt: h.clock.nowIso(),
  });

  return {
    outputId,
    state: 'failed',
    chargedUc: charge.chargedUc,
    refundedUc: refund.refundedUc,
    walletId: args.walletId,
    chargeEntryId: charge.entryId,
    refundEntryId: refund.entryId,
  };
}

describe('the challenge', () => {
  test('is a 402 that carries the price and how to pay, and writes nothing', async () => {
    const h = settlementHarness();
    const outcome = await x402Gate(h.ctx, { header: undefined, quote: quoteFor() });

    assert.equal(outcome.kind, 'challenge');
    if (outcome.kind !== 'challenge') return;
    assert.equal(outcome.error.code, 'payment_required');
    assert.equal(outcome.error.status, 402);
    assert.equal(outcome.headers['WWW-Authenticate'], WWW_AUTHENTICATE);
    assert.equal(outcome.error.message, 'This output costs $0.003. Pay and retry.');

    const accepts = (outcome.error.details as { accepts: Record<string, unknown>[] }).accepts;
    assert.equal(accepts.length, 1);
    const requirement = accepts[0]!;
    assert.equal(requirement['scheme'], 'exact');
    assert.equal(requirement['network'], 'eip155:4663');
    assert.equal(requirement['asset'], 'USDG');
    assert.equal(requirement['asset_address'], TEST_USDG_ADDRESS);
    // 3000 uc of USDG at six decimals is "3000" base units, the figure in the contract's
    // own example.
    assert.equal(requirement['amount'], '3000');
    assert.equal(requirement['amount_decimals'], 6);
    assert.equal(requirement['pay_to'], h.treasury.address);
    assert.equal(requirement['resource'], '/v1/outputs');
    assert.equal(requirement['description'], 'picture · wide');
    assert.equal(requirement['quote_uc'], 3000);
    assert.equal(requirement['max_timeout_seconds'], 120);
    assert.match(requirement['nonce'] as string, /^0x[0-9a-f]{64}$/);

    // Stateless: a crawler costs hashes, not rows.
    assert.equal(h.x402.rows.size, 0);
    assert.equal(h.deposits.rows.size, 0);
    assert.equal(h.wallets.rows.size, 1, 'only the treasury');
  });

  test('two challenges never carry the same nonce', async () => {
    const h = settlementHarness();
    const nonces = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const outcome = await x402Gate(h.ctx, { header: undefined, quote: quoteFor() });
      if (outcome.kind !== 'challenge') throw new Error('expected a challenge');
      const accepts = (outcome.error.details as { accepts: Array<{ nonce: string }> }).accepts;
      nonces.add(accepts[0]!.nonce);
    }
    assert.equal(nonces.size, 50);
  });

  test('x402 is for outputs, never for machine rental', () => {
    assert.equal(assertX402Resource('/v1/outputs'), '/v1/outputs');
    assert.throws(
      () => assertX402Resource('/v1/instances'),
      (error: { code: string; details: { fields: Array<{ code: string }> } }) => {
        assert.equal(error.code, 'validation_failed');
        assert.equal(error.details.fields[0]?.code, 'not_in_enum');
        return true;
      },
    );
  });
});

describe('the whole protocol', () => {
  test('402, signed retry, delivery, and a ledger that balances', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'agent');
    const quote = quoteFor();

    // --- the 402
    const challenge = await x402Gate(h.ctx, { header: undefined, quote });
    assert.equal(challenge.kind, 'challenge');
    if (challenge.kind !== 'challenge') return;
    const requirement = (challenge.error.details as { accepts: Array<Record<string, string>> })
      .accepts[0]!;

    // --- the signed retry
    const header = paymentHeader(h, agent, {
      amount: requirement['amount']!,
      nonce: requirement['nonce']!,
    });
    const paid = await x402Gate(h.ctx, { header, quote });
    assert.equal(paid.kind, 'paid');
    if (paid.kind !== 'paid') return;
    const settlement = paid.settlement;

    // A wallet of kind `x402_payer`, keyed on the address, with no session and no keys.
    assert.equal(settlement.wallet.kind, 'x402_payer');
    assert.equal(settlement.wallet.address, agent.address.toLowerCase());
    assert.equal(settlement.deposit.method, 'x402');
    assert.equal(settlement.deposit.creditedUc, 3000);
    assert.equal(settlement.payment.state, 'settled');
    // "The challenge asks for exactly the quote, so the deposit credits quote_uc."
    assert.equal(settlement.availableUc, 3000);
    // The USDG moved on chain, and the payer paid no gas.
    assert.equal(h.chain.balanceOf(agent.address, 'USDG'), '997000');

    // --- delivery
    const run = await runOutput(h, { walletId: settlement.wallet.id, quote });
    assert.equal(run.state, 'ready');
    assert.equal(run.chargedUc, 3000);

    // "...and the charge debits quote_uc, leaving the payer's balance at zero."
    const balance = await h.ledger.balanceOf(settlement.wallet.id);
    assert.equal(balance.balanceUc, 0);

    // --- a ledger that balances
    h.ledger.assertInvariants();
    // The deposit came in through the clearing account and the charge became revenue.
    assert.equal(h.ledger.accountTotal('deposits_clearing', 'USDG'), 3000);
    assert.equal(h.ledger.accountTotal('revenue', 'output'), -3000);
    assert.equal(h.ledger.accountTotal('provider_cost', 'prv_fake_models'), PROVIDER_COST_UC);
    assert.equal(h.ledger.accountTotal('provider_payable', 'prv_fake_models'), -PROVIDER_COST_UC);
    // Every account summed is zero: nothing was created and nothing destroyed.
    const everything =
      h.ledger.accountTotal('deposits_clearing') +
      h.ledger.accountTotal('user_balance') +
      h.ledger.accountTotal('revenue') +
      h.ledger.accountTotal('provider_cost') +
      h.ledger.accountTotal('provider_payable') +
      h.ledger.accountTotal('payouts_clearing') +
      h.ledger.accountTotal('promotions');
    assert.equal(everything, 0);

    // Two receipts on one wallet: the top-up and the output. Both final, both hashed.
    const receipts = [...h.receipts.rows.values()].filter((r) => r.walletId === settlement.wallet.id);
    assert.deepEqual(
      receipts.map((r) => r.kind).sort(),
      ['deposit', 'output'],
    );
    for (const receipt of receipts) {
      assert.equal(receipt.state, 'final');
      assert.ok(receipt.leafHash !== null);
    }
  });

  test('the same payment presented twice settles once', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'double-spender');
    const quote = quoteFor();
    const challenge = await x402Gate(h.ctx, { header: undefined, quote });
    if (challenge.kind !== 'challenge') throw new Error('expected a challenge');
    const requirement = (challenge.error.details as { accepts: Array<Record<string, string>> })
      .accepts[0]!;
    const header = paymentHeader(h, agent, {
      amount: requirement['amount']!,
      nonce: requirement['nonce']!,
    });

    const first = await settleX402Payment(h.ctx, { header, quote });

    await assert.rejects(
      settleX402Payment(h.ctx, { header, quote }),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payment_already_used');
        assert.equal(error.status, 409);
        assert.equal(error.details['deposit_id'], first.deposit.id);
        return true;
      },
    );

    assert.equal(h.deposits.rows.size, 1);
    assert.equal((await h.ledger.balanceOf(first.wallet.id)).balanceUc, 3000, 'credited once');
    h.ledger.assertInvariants();
  });

  test('a second call from the same payer reaches the same wallet', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'repeat-agent', '1000000');
    const quote = quoteFor();

    const firstNonce = `0x${'1'.repeat(64)}`;
    const secondNonce = `0x${'2'.repeat(64)}`;
    const a = await settleX402Payment(h.ctx, {
      header: paymentHeader(h, agent, { amount: '3000', nonce: firstNonce }),
      quote,
    });
    const b = await settleX402Payment(h.ctx, {
      header: paymentHeader(h, agent, { amount: '3000', nonce: secondNonce }),
      quote,
    });

    assert.equal(a.wallet.id, b.wallet.id, 'one wallet per address, not one per payment');
    assert.equal((await h.ledger.balanceOf(a.wallet.id)).balanceUc, 6000);
    h.ledger.assertInvariants();
  });
});

describe('an x402 payer whose output fails is made whole', () => {
  // "Reachable" has three parts: the refund lands on the wallet the payment created,
  // the next call from that address can spend it, and signing in with the address
  // claims it.
  test('the refund lands on the wallet the payment created', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'unlucky');
    const quote = quoteFor();
    const settlement = await settleX402Payment(h.ctx, {
      header: paymentHeader(h, agent, { amount: '3000', nonce: `0x${'a'.repeat(64)}` }),
      quote,
    });

    const run = await runOutput(h, {
      walletId: settlement.wallet.id,
      quote,
      outcome: { kind: 'failed', failureCode: 'provider_timeout' },
    });

    assert.equal(run.state, 'failed');
    // `spec/errors.md` §8: `output_failed` reads reversed, and `refunded_uc` equals
    // `charged_uc`.
    assert.equal(run.refundedUc, run.chargedUc);

    const balance = await h.ledger.balanceOf(settlement.wallet.id);
    assert.equal(balance.balanceUc, 3000, 'the payer is whole');
    assert.equal(balance.refundableUc, 3000, 'and it is really theirs');

    // The provider cost is absorbed, so this output has negative margin whatever the
    // provider cost is. The public books publish it.
    assert.equal(h.ledger.accountTotal('revenue', 'output'), 0);
    assert.equal(h.ledger.accountTotal('provider_cost', 'prv_fake_models'), PROVIDER_COST_UC);
    h.ledger.assertInvariants();
  });

  test('and the next call from that address can spend it', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'unlucky-then-lucky');
    const quote = quoteFor();
    const first = await settleX402Payment(h.ctx, {
      header: paymentHeader(h, agent, { amount: '3000', nonce: `0x${'b'.repeat(64)}` }),
      quote,
    });
    await runOutput(h, {
      walletId: first.wallet.id,
      quote,
      outcome: { kind: 'failed', failureCode: 'provider_timeout' },
    });
    assert.equal((await h.ledger.balanceOf(first.wallet.id)).balanceUc, 3000);

    // The refunded credit is spendable: this output needs no new payment at all.
    const second = await runOutput(h, { walletId: first.wallet.id, quote });
    assert.equal(second.state, 'ready');
    assert.equal((await h.ledger.balanceOf(first.wallet.id)).balanceUc, 0);
    h.ledger.assertInvariants();
  });

  test('and signing in with the address claims it, with no second row', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'claimant');
    const quote = quoteFor();
    const settlement = await settleX402Payment(h.ctx, {
      header: paymentHeader(h, agent, { amount: '3000', nonce: `0x${'c'.repeat(64)}` }),
      quote,
    });
    await runOutput(h, {
      walletId: settlement.wallet.id,
      quote,
      outcome: { kind: 'failed' },
    });

    const walletsBefore = h.wallets.rows.size;
    const signedIn = h.wallets.signIn(settlement.wallet.id);

    assert.equal(signedIn.kind, 'user');
    assert.equal(signedIn.id, settlement.wallet.id, 'the same row');
    assert.equal(h.wallets.rows.size, walletsBefore, 'no second row and no transfer');
    assert.equal((await h.ledger.balanceOf(signedIn.id)).balanceUc, 3000);
    const receipts = [...h.receipts.rows.values()].filter((r) => r.walletId === signedIn.id);
    assert.equal(receipts.length, 3, 'the deposit, the output and its refund came with it');
  });
});

describe('a payment that does not check out', () => {
  test('the wrong amount is payment_invalid with both figures', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'underpayer');

    await assert.rejects(
      settleX402Payment(h.ctx, {
        header: paymentHeader(h, agent, { amount: '1000', nonce: `0x${'d'.repeat(64)}` }),
        quote: quoteFor(),
      }),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payment_invalid');
        assert.equal(error.status, 402);
        assert.equal(error.details['reason'], 'amount_mismatch');
        assert.equal(error.details['expected_amount'], '3000');
        assert.equal(error.details['presented_amount'], '1000');
        return true;
      },
    );
    assert.equal(h.x402.rows.size, 0);
    assert.equal(h.deposits.rows.size, 0);
  });

  test('paying someone else is payment_invalid, not a credit', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'misdirected');
    const elsewhere = h.chain.register(testWallet('elsewhere'));

    await assert.rejects(
      settleX402Payment(h.ctx, {
        header: paymentHeader(h, agent, {
          amount: '3000',
          nonce: `0x${'e'.repeat(64)}`,
          to: elsewhere.address,
        }),
        quote: quoteFor(),
      }),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payment_invalid');
        assert.equal(error.details['reason'], 'wrong_recipient');
        return true;
      },
    );
  });

  test('an expired authorisation is refused', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'too-slow');
    const header = paymentHeader(h, agent, {
      amount: '3000',
      nonce: `0x${'f'.repeat(64)}`,
      validAfterMs: h.clock.nowMs() - 200_000,
      validBeforeMs: h.clock.nowMs() - 1000,
    });

    await assert.rejects(
      settleX402Payment(h.ctx, { header, quote: quoteFor() }),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payment_invalid');
        assert.equal(error.details['reason'], 'expired');
        return true;
      },
    );
  });

  test('an authorisation signed by somebody else does not verify', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'victim-payer');
    const forger = h.chain.register(testWallet('forger'));
    const authorization = buildAuthorization({
      from: agent.address,
      to: h.treasury.address,
      value: '3000',
      validAfterMs: h.clock.nowMs() - 1000,
      validBeforeMs: h.clock.nowMs() + 120_000,
      nonce: `0x${'9'.repeat(64)}`,
    });
    const header = Buffer.from(
      JSON.stringify({
        scheme: 'exact',
        network: CAIP2_NETWORK,
        payload: {
          authorization,
          signature: h.chain.sign(
            forger,
            h.chain.authorizationTypedData(authorization, TEST_USDG_ADDRESS),
          ),
        },
      }),
      'utf8',
    ).toString('base64');

    await assert.rejects(
      settleX402Payment(h.ctx, { header, quote: quoteFor() }),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payment_invalid');
        assert.equal(error.details['reason'], 'signature_mismatch');
        return true;
      },
    );
    assert.equal(h.deposits.rows.size, 0);
  });

  test('a payer with no USDG gets transaction_reverted, and nothing is credited', async () => {
    const h = settlementHarness();
    const broke = h.chain.register(testWallet('broke')); // registered, never funded

    await assert.rejects(
      settleX402Payment(h.ctx, {
        header: paymentHeader(h, broke, { amount: '3000', nonce: `0x${'8'.repeat(64)}` }),
        quote: quoteFor(),
      }),
      (error: { code: string; status: number }) => {
        assert.equal(error.code, 'transaction_reverted');
        assert.equal(error.status, 409);
        return true;
      },
    );
    // The nonce was claimed and then rejected, so it is not reusable, and no deposit and
    // no credit exist.
    assert.equal([...h.x402.rows.values()][0]?.state, 'rejected');
    assert.equal(h.deposits.rows.size, 0);
    assert.equal(h.ledger.entries.length, 0);
  });
});

describe('G-2 — the screen owns the relay, not just the credit', () => {
  test('a sanctioned payer: nothing relayed, no gas paid, no USDG received', async () => {
    // The irreversible step is the relay. Once the treasury has relayed a transfer from
    // a sanctioned address, it has received funds from a sanctioned party and paid gas
    // to do it, and no later refusal undoes either. This path credits on relay, so relay
    // and credit happen together and the screen has to own both.
    const h = settlementHarness();
    const agent = payer(h, 'sanctioned-agent');
    h.sanction(agent.address, 'blocked');
    const before = h.chain.balanceOf(agent.address, 'USDG');

    await assert.rejects(
      settleX402Payment(h.ctx, {
        header: paymentHeader(h, agent, { amount: '3000', nonce: `0x${'b'.repeat(63)}1` }),
        quote: quoteFor(),
      }),
      (error: { code: string; status: number; details: unknown }) => {
        assert.equal(error.code, 'wallet_sanctioned');
        assert.equal(error.status, 403);
        assert.equal(error.details, null);
        return true;
      },
    );

    // The payer still has their USDG: the transfer never happened.
    assert.equal(h.chain.balanceOf(agent.address, 'USDG'), before);
    assert.equal(h.chain.balanceOf(h.treasury.address, 'USDG'), '1000000000000');
    // Nothing credited and nothing to return. Returning funds to a sanctioned address
    // would itself be the violation.
    assert.equal(h.deposits.rows.size, 0);
    assert.equal(h.ledger.entries.length, 0);
    assert.equal([...h.x402.rows.values()][0]?.state, 'rejected');
  });

  test('an unscreened payer is refused too', async () => {
    // `unchecked` refuses `x402_settle`: nothing is relayed for an address nobody has
    // screened.
    const h = settlementHarness();
    const agent = payer(h, 'unscreened-agent');
    h.sanction(agent.address, 'unchecked');

    await assert.rejects(
      settleX402Payment(h.ctx, {
        header: paymentHeader(h, agent, { amount: '3000', nonce: `0x${'b'.repeat(63)}2` }),
        quote: quoteFor(),
      }),
      (error: { code: string }) => error.code === 'wallet_sanctioned',
    );
    assert.equal(h.deposits.rows.size, 0);
  });

  test('a flagged payer may still pay, because a flag is not a conviction', async () => {
    // The matrix allows `x402_settle` for `flagged` and refuses only the payout. The
    // screener raises an incident either way, so the signal is not lost.
    const h = settlementHarness();
    const agent = payer(h, 'flagged-agent');
    h.sanction(agent.address, 'flagged');

    const settlement = await settleX402Payment(h.ctx, {
      header: paymentHeader(h, agent, { amount: '3000', nonce: `0x${'b'.repeat(63)}3` }),
      quote: quoteFor(),
    });
    assert.equal(settlement.payment.state, 'settled');
    assert.equal((await h.ledger.balanceOf(settlement.wallet.id)).balanceUc, 3000);
  });

  test('a clear payer settles normally', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'clear-agent');
    const settlement = await settleX402Payment(h.ctx, {
      header: paymentHeader(h, agent, { amount: '3000', nonce: `0x${'b'.repeat(63)}4` }),
      quote: quoteFor(),
    });
    assert.equal(settlement.deposit.method, 'x402');
    assert.equal(settlement.availableUc, 3000);
    h.ledger.assertInvariants();
  });
});

describe('a relay that fails ambiguously', () => {
  test('leaves the payment reconcilable', async () => {
    // `fromChainError` maps everything it does not recognise to `chain_unavailable`,
    // which includes the case where the transaction was broadcast, the connection
    // dropped, and the transfer landed anyway. Writing `rejected` would lose the payer's
    // money: USDG in the treasury, no deposit row, the nonce consumed, and no path back,
    // because `ingestTransfer` attributes a transfer to a `topup_intents` row and an
    // x402 payer has none.
    const h = settlementHarness();
    const agent = payer(h, 'timed-out');
    const ctx = {
      ...h.ctx,
      treasury: {
        ...h.ctx.treasury,
        address: h.ctx.treasury.address,
        relayTransferWithAuthorization() {
          throw new Error('ECONNRESET after broadcast');
        },
      },
    };

    await assert.rejects(
      settleX402Payment(ctx, {
        header: paymentHeader(h, agent, { amount: '3000', nonce: `0x${'4'.repeat(64)}` }),
        quote: quoteFor(),
      }),
      (error: { code: string; status: number }) => {
        assert.equal(error.code, 'chain_unavailable');
        assert.equal(error.status, 503);
        return true;
      },
    );

    const row = [...h.x402.rows.values()][0]!;
    assert.equal(row.state, 'presented', 'not rejected — we do not know that it failed');
    const incidents = h.incidents.ofKind('payment_anomaly');
    assert.equal(incidents.length, 1);
    assert.equal(incidents[0]?.severity, 'high');
    assert.equal(incidents[0]?.detail['nonce'], `0x${'4'.repeat(64)}`);
    assert.equal(incidents[0]?.detail['quote_uc'], 3000);
  });

  test('a chain refusal, which does prove nothing landed, is closed out', async () => {
    const h = settlementHarness();
    const broke = h.chain.register(testWallet('broke-2')); // registered, never funded

    await assert.rejects(
      settleX402Payment(h.ctx, {
        header: paymentHeader(h, broke, { amount: '3000', nonce: `0x${'3'.repeat(64)}` }),
        quote: quoteFor(),
      }),
      (error: { code: string }) => error.code === 'transaction_reverted',
    );

    assert.equal([...h.x402.rows.values()][0]?.state, 'rejected');
    assert.equal(h.incidents.opened.length, 0, 'nothing ambiguous, so nobody is told');
  });
});

describe('the money field in an x402 payload comes from an unknown payer', () => {
  function encode(value: unknown): string {
    return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
  }

  test('a fractional *_uc field anywhere in the payload is refused', () => {
    // `spec/ledger.md` §2.2: PostgreSQL 16 stores 2.5 in a bigint as 3, silently,
    // rounding upward in magnitude. The request-edge check is the only defence, and an
    // x402 payload is a request body in a header.
    for (const payload of [
      // Each decimal below is hostile input under test, asserted to be refused. It is
      // not an amount this code computes.
      { scheme: 'exact', quote_uc: 2.5, payload: { authorization: {}, signature: '0x' } }, // money-guard:allow hostile input under test
      { scheme: 'exact', payload: { authorization: { amount_uc: 0.5 }, signature: '0x' } }, // money-guard:allow hostile input under test
      { scheme: 'exact', credited_uc: 1.000001, payload: { authorization: {}, signature: '0x' } }, // money-guard:allow hostile input under test
    ]) {
      assert.throws(
        () => decodePaymentHeader(encode(payload)),
        (error: { code: string; status: number; details: { fields: Array<{ code: string; path: string }> } }) => {
          assert.equal(error.code, 'validation_failed');
          assert.equal(error.status, 422);
          assert.equal(error.details.fields[0]?.code, 'not_an_integer');
          assert.match(error.details.fields[0]!.path, /^x_payment\./);
          return true;
        },
      );
    }
  });

  test('a money field sent as a numeric string is refused too', () => {
    assert.throws(
      () => decodePaymentHeader(encode({ quote_uc: '3000', payload: { authorization: {}, signature: '0x' } })),
      (error: { code: string; details: { fields: Array<{ code: string }> } }) => {
        assert.equal(error.code, 'validation_failed');
        assert.equal(error.details.fields[0]?.code, 'wrong_type');
        return true;
      },
    );
  });

  test('a decimal in the authorisation value is refused as malformed', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'decimal-value');
    const header = encode({
      scheme: 'exact',
      network: CAIP2_NETWORK,
      payload: {
        authorization: {
          from: agent.address,
          to: h.treasury.address,
          // An on-chain amount is a decimal string of base units and nothing else.
          value: '3000.5',
          validAfter: Math.floor(h.clock.nowMs() / 1000) - 1,
          validBefore: Math.floor(h.clock.nowMs() / 1000) + 120,
          nonce: `0x${'7'.repeat(64)}`,
        },
        signature: `0x${'ab'.repeat(65)}`,
      },
    });

    await assert.rejects(
      settleX402Payment(h.ctx, { header, quote: quoteFor() }),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payment_invalid');
        assert.equal(error.details['reason'], 'malformed');
        return true;
      },
    );
  });

  test('nonsense, an oversized header and the wrong chain are all payment_invalid', () => {
    assert.throws(() => decodePaymentHeader(undefined), (e: { code: string }) => e.code === 'payment_invalid');
    assert.throws(() => decodePaymentHeader('!!!not base64 json!!!'), (e: { code: string }) => e.code === 'payment_invalid');
    assert.throws(
      () => decodePaymentHeader('A'.repeat(9000)),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.details['reason'], 'payload_too_large');
        return true;
      },
    );
    assert.throws(
      () => decodePaymentHeader(Buffer.from(JSON.stringify({ network: 'eip155:1', payload: {} })).toString('base64')),
      (error: { details: Record<string, unknown> }) => {
        assert.equal(error.details['reason'], 'wrong_chain');
        return true;
      },
    );
  });
});

describe('an x402 payment that is reorged out', () => {
  test('is reversed like any other deposit when the credit is unspent', async () => {
    const h = settlementHarness();
    const agent = payer(h, 'reorged-agent');
    const at = h.chain.head();
    const settlement = await settleX402Payment(h.ctx, {
      header: paymentHeader(h, agent, { amount: '3000', nonce: `0x${'6'.repeat(64)}` }),
      quote: quoteFor(),
    });
    assert.equal((await h.ledger.balanceOf(settlement.wallet.id)).balanceUc, 3000);

    h.chain.reorg(at);
    const outcome = await checkForReorg(h.ctx, h.deposits.rows.get(settlement.deposit.id)!);

    assert.equal(outcome.kind, 'reversed');
    assert.equal((await h.ledger.balanceOf(settlement.wallet.id)).balanceUc, 0);
    h.ledger.assertInvariants();
  });

  test('raises the same incident when the credit was already spent on an output', async () => {
    // Crediting on relay exposes one quote to a reorg. This is how that case is handled.
    const h = settlementHarness();
    const agent = payer(h, 'reorged-spender');
    const at = h.chain.head();
    const quote = quoteFor();
    const settlement = await settleX402Payment(h.ctx, {
      header: paymentHeader(h, agent, { amount: '3000', nonce: `0x${'5'.repeat(64)}` }),
      quote,
    });
    await runOutput(h, { walletId: settlement.wallet.id, quote });
    assert.equal((await h.ledger.balanceOf(settlement.wallet.id)).balanceUc, 0);

    h.chain.reorg(at);
    const outcome = await checkForReorg(h.ctx, h.deposits.rows.get(settlement.deposit.id)!);

    assert.equal(outcome.kind, 'reversal_refused');
    assert.equal((await h.ledger.balanceOf(settlement.wallet.id)).balanceUc, 0, 'not negative');
    assert.equal(h.incidents.ofKind('payment_anomaly').length, 1);
    assert.equal(h.incidents.ofKind('payment_anomaly')[0]?.detail['shortfall_uc'], 3000);
    h.ledger.assertInvariants();
  });
});

describe('the quote conversion', () => {
  test('is exact for USDG, and refuses an asset pay-per-call does not take', () => {
    assert.equal(quoteBaseUnits(3000, 'USDG'), '3000');
    assert.equal(quoteBaseUnits(1, 'USDG'), '1');
    assert.throws(
      () => quoteBaseUnits(3000, 'ETH'),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'asset_unsupported');
        assert.deepEqual(error.details['supported'], ['USDG']);
        return true;
      },
    );
  });

  test('the header name and the chain id are the ones in the contract', () => {
    assert.equal(PAYMENT_HEADER, 'X-Payment');
    assert.equal(CHAIN_ID, 4663);
    assert.equal(CAIP2_NETWORK, 'eip155:4663');
  });
});
