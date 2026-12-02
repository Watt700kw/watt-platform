/**
 * Price ceilings on `POST /v1/outputs`, and which number bounds an x402 settlement.
 *
 * `create.ts` checks the caller's `max_price_uc` against `quoteUc`, the price computed
 * from the model registry, and not against the amount the payer signed into their
 * EIP-3009 authorisation. If the two could differ, the ceiling would guard the wrong
 * number and a payer could be settled for more than they agreed to.
 *
 * They cannot differ, because the check is exact equality. `settleX402Payment` hands
 * `verifyAuthorization` an `expected.value` of `quoteBaseUnits(quote.quoteUc, 'USDG')`,
 * and `src/chain/eip3009.ts` refuses the authorisation unless
 * `BigInt(authorization.value) === BigInt(expected.value)`. USDG has six decimals and a
 * whole unit is 1_000_000 uc, so one base unit is exactly one micro-credit and one
 * signed `value` corresponds to exactly one `quote_uc`. A settlement happens only when
 * the freshly computed quote equals the signed amount to the micro-credit.
 *
 * The invariant spans the output quote, the settlement module and the authorisation
 * verifier. `src/payments/x402.test.ts` pins the underpayment direction. This file
 * pins the direction that matters for the ceiling: a quote above what the payer
 * signed. Relaxing the equality to "the signature covers at least the quote", or
 * widening the conversion so that several `quote_uc` values map to one `value`, fails
 * here.
 *
 * ## The two halves
 *
 *   - The signature is the bound. Driven through the real `settleX402Payment` against
 *     the in-memory payments harness. The chain is `test/harness/chain.ts`, which is
 *     also the signature verifier, so a mismatched authorisation fails where it would
 *     fail in production.
 *   - The caller's ceiling binds the x402 path too. Driven over the API server with an
 *     `X402Port` that records every `settle` call, on `refusingPool()`. A price refusal
 *     that moved after settlement, or after a database write, would show in the port's
 *     counter or the pool.
 *
 * Neither half needs `DATABASE_URL`: the ceiling refusal must happen before anything is
 * written.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { CAIP2_NETWORK } from '../chain/constants.ts';
import { buildAuthorization } from '../chain/eip3009.ts';
import { testWallet, type TestWallet } from '../../test/harness/chain.ts';
import {
  settlementHarness,
  TEST_USDG_ADDRESS,
  type SettlementHarness,
} from '../payments/testing/harness.ts';
import { quoteBaseUnits, settleX402Payment, type Quote } from '../payments/x402.ts';
import { outputsServer, refusingPool } from './testing/fixture.ts';
import type { OutputQuote, X402Port, X402Settlement } from './x402.ts';
import { errors } from '../api/errors.ts';

/** `picture · wide` is 3000 uc per image, the published `$0.003`. */
const QUOTE_UC = 3000;

function quoteOf(quoteUc: number): Quote {
  return { quoteUc, asset: 'USDG', description: 'picture · wide' };
}

/**
 * A payer with USDG on chain and no account.
 *
 * Funded well above any quote in this file, so a refusal here cannot be mistaken for
 * insufficient funds.
 */
function payer(h: SettlementHarness, label: string): TestWallet {
  const wallet = h.chain.register(testWallet(label));
  h.chain.fund(wallet.address, 'USDG', '1000000');
  return wallet;
}

/**
 * The `X-Payment` header a payer answers a challenge with, signed for `amountUc`.
 *
 * The amount goes through `quoteBaseUnits` rather than `String(amountUc)`, so these
 * tests exercise the production conversion.
 */
function signedFor(
  h: SettlementHarness,
  wallet: TestWallet,
  amountUc: number,
  nonce: string,
): string {
  const authorization = buildAuthorization({
    from: wallet.address,
    to: h.treasury.address,
    value: quoteBaseUnits(amountUc, 'USDG'),
    validAfterMs: h.clock.nowMs() - 1_000,
    validBeforeMs: h.clock.nowMs() + 120_000,
    nonce,
  });
  const signature = h.chain.sign(
    wallet,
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

let nonceSeq = 0;
function nextNonce(): string {
  nonceSeq += 1;
  return `0x${nonceSeq.toString(16).padStart(64, '0')}`;
}

/* ------------------------------------------- the signature is the bound, not the quote */

describe('a settlement is bounded by what the payer signed', () => {
  test('a quote above the signed amount settles nothing and moves no USDG', async () => {
    /* The signed amount is the payer's commitment. If the freshly computed quote has
     * grown past it by the time the retry arrives (a repriced model, a different
     * `unit_count`, or a bug), the payer must not be settled for the larger number.
     *
     * Asserted on the chain as well as in the stores: "no rows" and "no money moved"
     * are different claims, and the second is the promise to the payer. */
    const h = settlementHarness();
    const agent = payer(h, 'ceiling-overquoted');
    const payerBefore = h.chain.balanceOf(agent.address, 'USDG');
    const treasuryBefore = h.chain.balanceOf(h.treasury.address, 'USDG');

    await assert.rejects(
      settleX402Payment(h.ctx, {
        header: signedFor(h, agent, QUOTE_UC, nextNonce()),
        quote: quoteOf(QUOTE_UC * 3),
      }),
      (error: { code: string; status: number; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payment_invalid');
        assert.equal(error.status, 402, 'a payer mid-protocol gets a 402, not a 422');
        assert.equal(error.details['reason'], 'amount_mismatch');
        // Both figures are reported, so the payer can see which way they differ.
        assert.equal(error.details['expected_amount'], quoteBaseUnits(QUOTE_UC * 3, 'USDG'));
        assert.equal(error.details['presented_amount'], quoteBaseUnits(QUOTE_UC, 'USDG'));
        return true;
      },
    );

    assert.equal(h.x402.rows.size, 0, 'no nonce was claimed');
    assert.equal(h.deposits.rows.size, 0, 'nothing was credited');
    assert.equal(
      h.chain.balanceOf(agent.address, 'USDG'),
      payerBefore,
      'the payer still holds every base unit they signed for',
    );
    assert.equal(
      h.chain.balanceOf(h.treasury.address, 'USDG'),
      treasuryBefore,
      'and the treasury received nothing, so there was no relay to unwind',
    );
  });

  test('a quote below the signed amount is also refused: the bound is equality', async () => {
    /* An upper bound alone would permit settling a 3000 uc quote against a 9000 uc
     * signature and keeping the difference, or crediting 9000 against a 3000 uc charge
     * and leaving withdrawable change on an `x402_payer` wallet. EIP-3009 transfers
     * the whole `value`, so the only correct check is exact equality. */
    const h = settlementHarness();
    const agent = payer(h, 'ceiling-overpaid');
    const payerBefore = h.chain.balanceOf(agent.address, 'USDG');

    await assert.rejects(
      settleX402Payment(h.ctx, {
        header: signedFor(h, agent, QUOTE_UC * 3, nextNonce()),
        quote: quoteOf(QUOTE_UC),
      }),
      (error: { code: string; details: Record<string, unknown> }) => {
        assert.equal(error.code, 'payment_invalid');
        assert.equal(error.details['reason'], 'amount_mismatch');
        return true;
      },
    );

    assert.equal(h.deposits.rows.size, 0);
    assert.equal(h.chain.balanceOf(agent.address, 'USDG'), payerBefore);
  });

  test('one micro-credit either side of the signature is a mismatch', async () => {
    /* A tolerance is the most likely way this invariant would be relaxed. A tolerance
     * of one micro-credit is still a payer charged more than they agreed to. */
    const h = settlementHarness();
    const agent = payer(h, 'ceiling-offbyone');

    for (const quoteUc of [QUOTE_UC - 1, QUOTE_UC + 1]) {
      await assert.rejects(
        settleX402Payment(h.ctx, {
          header: signedFor(h, agent, QUOTE_UC, nextNonce()),
          quote: quoteOf(quoteUc),
        }),
        (error: { code: string; details: Record<string, unknown> }) => {
          assert.equal(error.code, 'payment_invalid');
          assert.equal(error.details['reason'], 'amount_mismatch', `quote ${String(quoteUc)}`);
          return true;
        },
      );
    }
    assert.equal(h.x402.rows.size, 0);
    assert.equal(h.deposits.rows.size, 0);
  });

  test('the one quote that settles credits exactly the signed amount', async () => {
    /* Without this positive case, the three refusals above could be satisfied by a
     * settlement path that refuses everything. It also pins the figure that reaches
     * the ledger: the deposit credits the signed amount, so the output charge of the
     * same quote leaves the `x402_payer` wallet at zero and a later refund returns the
     * whole of it. */
    const h = settlementHarness();
    const agent = payer(h, 'ceiling-exact');
    const payerBefore = BigInt(h.chain.balanceOf(agent.address, 'USDG'));

    const result = await settleX402Payment(h.ctx, {
      header: signedFor(h, agent, QUOTE_UC, nextNonce()),
      quote: quoteOf(QUOTE_UC),
    });

    assert.equal(result.payment.state, 'settled');
    assert.equal(result.payment.quoteUc, QUOTE_UC);
    assert.equal(result.deposit.creditedUc, QUOTE_UC, 'credited the signed amount, to the uc');
    assert.equal(result.deposit.assetAmount, quoteBaseUnits(QUOTE_UC, 'USDG'));
    assert.equal(result.availableUc, QUOTE_UC);
    assert.equal(
      BigInt(h.chain.balanceOf(agent.address, 'USDG')),
      payerBefore - BigInt(quoteBaseUnits(QUOTE_UC, 'USDG')),
      'and exactly that much left the payer, not a base unit more',
    );
  });
});

/* ------------------------------------- the caller's ceiling, on the x402 path as well */

type RecordingPort = X402Port & { readonly settled: OutputQuote[] };

/**
 * An `X402Port` that records what it was asked to settle and then refuses.
 *
 * Refusing keeps the charge, the provider and the ledger out of a test about a price
 * check: what matters is whether `settle` was reached and with which quote.
 * `stubX402Port` in `testing/fixture.ts` refuses the same way; this one adds the
 * record of calls.
 */
function recordingX402Port(): RecordingPort {
  const settled: OutputQuote[] = [];
  return {
    settled,
    challengeFor: (quote: OutputQuote) =>
      errors.payment_required(`This output costs ${String(quote.quoteUc)} uc. Pay and retry.`, {
        details: { accepts: [{ quote_uc: quote.quoteUc, resource: quote.resource }] },
      }),
    settle: (args: { header: unknown; quote: OutputQuote }): Promise<X402Settlement> => {
      settled.push(args.quote);
      throw errors.payment_invalid('That payment did not check out.', {
        details: { reason: 'not_verified' },
      });
    },
  };
}

async function postWithPayment(
  x402: RecordingPort,
  body: unknown,
): Promise<{ status: number; body: unknown }> {
  /* `refusingPool()` throws on any query. The price ceiling runs at step 9, before the
   * prompt gate and before settlement, so nothing on this path may touch the database.
   * A permissive stub would let a server that wrote first and refused second pass. */
  const harness = await outputsServer({ x402, pool: refusingPool() });
  try {
    const result = await harness.server.handle({
      method: 'POST',
      path: '/v1/outputs',
      headers: { 'content-type': 'application/json', 'x-payment': 'c2lnbmVkLXBheW1lbnQ=' },
      body,
    });
    return { status: result.status, body: result.body };
  } finally {
    await harness.stop();
  }
}

function errorOf(body: unknown): { code: string; details: Record<string, unknown> | null } {
  const envelope = body as { error?: { code?: unknown; details?: unknown } };
  return {
    code: String(envelope.error?.code),
    details: (envelope.error?.details ?? null) as Record<string, unknown> | null,
  };
}

describe('max_price_uc on the x402 path', () => {
  test('a quote above the ceiling is refused before settle is called', async () => {
    /* The ceiling must bind before settlement: once the treasury has relayed a
     * `TransferWithAuthorization`, the payer's USDG has moved and a later refusal does
     * not return it. The assertion is therefore that the port was never asked to
     * settle, not only the status. */
    const x402 = recordingX402Port();
    const response = await postWithPayment(x402, {
      model: 'picture-wide',
      prompt: 'a harbour at dusk',
      max_price_uc: QUOTE_UC - 1,
    });

    assert.equal(response.status, 422, JSON.stringify(response.body));
    const error = errorOf(response.body);
    assert.equal(error.code, 'validation_failed');
    const fields = error.details?.['fields'] as
      | { path?: string; code?: string; max?: number; quote_uc?: number }[]
      | undefined;
    assert.equal(fields?.[0]?.path, 'max_price_uc');
    assert.equal(fields?.[0]?.code, 'above_maximum');
    assert.equal(fields?.[0]?.max, QUOTE_UC - 1);
    assert.equal(fields?.[0]?.quote_uc, QUOTE_UC);
    assert.deepEqual(x402.settled, [], 'nothing was settled, so the payer still has their USDG');
  });

  test('the number the ceiling was checked against is the number handed to settlement', async () => {
    /* This invariant makes `assertWithinCeiling(quoteUc, …)` the right check on this
     * path. `runCreate` calls `priceRequest` once and reuses its `quoteUc` for both the
     * ceiling and `x402.settle`, so there is no second quote to disagree with the
     * first. Recomputing the price for settlement would fail here. */
    const x402 = recordingX402Port();
    const response = await postWithPayment(x402, {
      model: 'picture-wide',
      prompt: 'a harbour at dusk',
      max_price_uc: QUOTE_UC * 10,
    });

    assert.equal(response.status, 402, JSON.stringify(response.body));
    assert.equal(errorOf(response.body).code, 'payment_invalid');
    assert.equal(x402.settled.length, 1);
    assert.equal(
      x402.settled[0]?.quoteUc,
      QUOTE_UC,
      'a generous ceiling does not widen the quote — the registry sets the price',
    );
  });

  test('a ceiling equal to the quote settles; only a quote strictly above is refused', async () => {
    // `openapi.yaml` says the request fails "if the quote exceeds it", so a quote equal
    // to the ceiling is allowed.
    const x402 = recordingX402Port();
    const response = await postWithPayment(x402, {
      model: 'picture-wide',
      prompt: 'a harbour at dusk',
      max_price_uc: QUOTE_UC,
    });

    assert.equal(response.status, 402, JSON.stringify(response.body));
    assert.equal(x402.settled.length, 1, 'the ceiling was met, so settlement was attempted');
  });
});
