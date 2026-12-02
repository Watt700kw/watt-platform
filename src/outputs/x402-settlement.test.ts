/**
 * `settlementX402Port`: the adapter over the real settlement module.
 *
 * `x402.test.ts` proves the output side of the x402 path against a port this directory
 * controls. This file proves the seam: the adapter hands the settlement module a quote
 * it accepts, a real signed authorisation settles through it, and the module's
 * refusals arrive as the envelope the API middleware serialises rather than as a 500.
 *
 * It needs no database and no chain. `settlementHarness()` from the payments module is
 * a real `SettlementContext` over in-memory stores and a chain stub, and it is reused
 * here so that both modules test against one implementation of the interface.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { model as catalogModel } from '#harness/catalog';
import { WattError, isWattError } from '../api/errors.ts';
import { CAIP2_NETWORK } from '../chain/constants.ts';
import { buildAuthorization } from '../chain/eip3009.ts';
import { testWallet, type TestWallet } from '#harness/chain';
import {
  settlementHarness,
  TEST_USDG_ADDRESS,
  type SettlementHarness,
} from '../payments/testing/harness.ts';
import { OUTPUT_RESOURCE } from './create.ts';
import { settlementX402Port } from './x402-settlement.ts';
import type { OutputQuote } from './x402.ts';

const PICTURE = catalogModel('picture-wide');

/** $0.003, pinned because it is the published price. */
const QUOTE_UC = 3000;

function quote(): OutputQuote {
  return { quoteUc: QUOTE_UC, description: PICTURE.display_name, resource: OUTPUT_RESOURCE };
}

/** A payer with USDG on chain and no account. */
function payer(h: SettlementHarness, label: string): TestWallet {
  const wallet = h.chain.register(testWallet(label));
  h.chain.fund(wallet.address, 'USDG', '1000000');
  return wallet;
}

function paymentHeader(
  h: SettlementHarness,
  wallet: TestWallet,
  options: { amount?: string; nonce?: string; to?: string } = {},
): string {
  const authorization = buildAuthorization({
    from: wallet.address,
    to: options.to ?? h.treasury.address,
    // `3000` micro-credits is `3000` USDG base units at six decimals.
    value: options.amount ?? String(QUOTE_UC),
    validAfterMs: h.clock.nowMs() - 1000,
    validBeforeMs: h.clock.nowMs() + 120_000,
    nonce: options.nonce ?? `0x${'1'.padStart(64, '0')}`,
  });
  return Buffer.from(
    JSON.stringify({
      x402Version: 1,
      scheme: 'exact',
      network: CAIP2_NETWORK,
      payload: {
        authorization,
        signature: h.chain.sign(
          wallet,
          h.chain.authorizationTypedData(authorization, TEST_USDG_ADDRESS),
        ),
      },
    }),
    'utf8',
  ).toString('base64');
}

describe('the challenge, built by the settlement module and raised by the output path', () => {
  test('is a WattError carrying the price, the asset and how to pay', () => {
    const h = settlementHarness();
    const port = settlementX402Port(h.ctx);

    const challenge = port.challengeFor(quote());

    /* The adapter returns a `WattError`, so the API middleware serialises it as a 402
     * and attaches `WWW-Authenticate`. */
    assert.ok(challenge instanceof WattError);
    assert.ok(isWattError(challenge));
    assert.equal(challenge.code, 'payment_required');
    assert.equal(challenge.status, 402);

    const accepts = (challenge.details?.['accepts'] ?? []) as Record<string, unknown>[];
    assert.equal(accepts.length, 1);
    const requirement = accepts[0]!;
    assert.equal(requirement['quote_uc'], QUOTE_UC);
    assert.equal(requirement['amount'], String(QUOTE_UC));
    assert.equal(requirement['scheme'], 'exact');
    assert.equal(requirement['network'], CAIP2_NETWORK);
    assert.equal(requirement['resource'], OUTPUT_RESOURCE);
    assert.equal(requirement['description'], PICTURE.display_name);
    assert.equal(requirement['pay_to'], h.treasury.address);
  });

  test('names USDG and only USDG', () => {
    /* `spec/errors.md` §6.1: "a challenge only ever names this one". A client written
     * from the schema alone would accept a challenge in another asset and sign an
     * authorisation for it, so the adapter hard-codes the asset and no quote can
     * choose it. */
    const h = settlementHarness();
    const accepts = (settlementX402Port(h.ctx).challengeFor(quote()).details?.['accepts'] ??
      []) as Record<string, unknown>[];
    assert.equal(accepts[0]?.['asset'], 'USDG');
    assert.equal(accepts[0]?.['asset_address'], TEST_USDG_ADDRESS);
  });

  test('the challenge expiry is in the near future', () => {
    const h = settlementHarness();
    const accepts = (settlementX402Port(h.ctx).challengeFor(quote()).details?.['accepts'] ??
      []) as Record<string, unknown>[];
    const expires = Date.parse(String(accepts[0]?.['expires_at']));
    assert.ok(expires > h.clock.nowMs(), 'not already expired');
    assert.ok(expires - h.clock.nowMs() <= 120_000, 'and not open-ended');
  });
});

describe('a real signed payment, settled through the adapter', () => {
  test('resolves the wallet of the payer, the payment and the deposit', async () => {
    const h = settlementHarness();
    const port = settlementX402Port(h.ctx);
    const wallet = payer(h, 'adapter-payer');

    const settlement = await port.settle({
      header: paymentHeader(h, wallet),
      quote: quote(),
    });

    assert.equal(settlement.payerAddress, wallet.address.toLowerCase());
    assert.ok(settlement.walletId.startsWith('wal_'), settlement.walletId);
    assert.ok(settlement.paymentId.startsWith('x4p_'), settlement.paymentId);
    assert.ok(settlement.depositId.startsWith('dep_'), settlement.depositId);

    /* The wallet is the one a refund must be able to reach: kind `x402_payer`, keyed on
     * the address, with the quote credited. Per `spec/data-model.md` §2.1, signing in
     * with that address turns it into a `user` wallet and "its balance, ledger and
     * receipts come with it". */
    const payerWallet = h.wallets.rows.get(settlement.walletId);
    assert.equal(payerWallet?.kind, 'x402_payer');
    assert.equal(payerWallet?.address, wallet.address.toLowerCase());
    const snapshot = await h.ledger.balanceOf(settlement.walletId);
    assert.equal(snapshot.balanceUc, QUOTE_UC);
    assert.equal(
      snapshot.refundableUc,
      QUOTE_UC,
      'fully refundable, or a failed output\u2019s refund would be unreachable',
    );
  });

  test('a replayed payment is refused by the nonce, which is the single-use token', async () => {
    /* The x402 path uses the nonce instead of an `Idempotency-Key`, which is why
     * `create.ts` does not require one there. Asserted against the real store. */
    const h = settlementHarness();
    const port = settlementX402Port(h.ctx);
    const wallet = payer(h, 'replay-payer');
    const header = paymentHeader(h, wallet, { nonce: `0x${'a'.padStart(64, '0')}` });

    await port.settle({ header, quote: quote() });

    await assert.rejects(
      () => port.settle({ header, quote: quote() }),
      (error: unknown) => {
        // Through `throughX402` this becomes a `WattError`; raw it is a
        // `SettlementError`. The code is the contract's in both cases.
        const code = (error as { code?: string }).code;
        assert.equal(code, 'payment_already_used');
        return true;
      },
    );
  });

  test('a payment for the wrong amount is refused, and never part-credited', async () => {
    const h = settlementHarness();
    const port = settlementX402Port(h.ctx);
    const wallet = payer(h, 'short-payer');

    await assert.rejects(
      () =>
        port.settle({
          header: paymentHeader(h, wallet, { amount: '1000', nonce: `0x${'b'.padStart(64, '0')}` }),
          quote: quote(),
        }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'payment_invalid');
        return true;
      },
    );
    // Nothing was credited anywhere.
    assert.equal(h.ledger.entries.length, 0);
  });

  test('a payment to the wrong recipient is refused', async () => {
    const h = settlementHarness();
    const port = settlementX402Port(h.ctx);
    const wallet = payer(h, 'wrong-to-payer');
    const elsewhere = h.chain.register(testWallet('not-the-treasury'));

    await assert.rejects(
      () =>
        port.settle({
          header: paymentHeader(h, wallet, {
            to: elsewhere.address,
            nonce: `0x${'c'.padStart(64, '0')}`,
          }),
          quote: quote(),
        }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'payment_invalid');
        return true;
      },
    );
  });

  test('a sanctioned payer is refused before anything is relayed (the ordering in G-2)', async () => {
    /* `policy.md` §5.2 is a hard ordering, because `out_failed_is_free` would otherwise
     * compel a return of funds to a sanctioned address. The adapter does not implement
     * that ordering; `screenThenSettle` owns the settlement call. This asserts that
     * routing through the adapter does not interfere with it. */
    const h = settlementHarness();
    const port = settlementX402Port(h.ctx);
    const wallet = payer(h, 'sanctioned-payer');
    h.sanction(wallet.address, 'blocked');

    await assert.rejects(
      () =>
        port.settle({
          header: paymentHeader(h, wallet, { nonce: `0x${'d'.padStart(64, '0')}` }),
          quote: quote(),
        }),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'wallet_sanctioned');
        return true;
      },
    );
    assert.equal(h.ledger.entries.length, 0, 'nothing settled, so there is nothing to return');
  });

  test('a junk header is payment_invalid rather than bad_request', async () => {
    /* The caller is mid-protocol: they answered a 402 and the answer did not parse,
     * which is a payment problem. A `bad_request` would send an agent to inspect its
     * own request shape. */
    const h = settlementHarness();
    const port = settlementX402Port(h.ctx);
    for (const header of ['', 'not-a-payment', Buffer.from('{"nope":true}').toString('base64')]) {
      await assert.rejects(
        () => port.settle({ header, quote: quote() }),
        (error: unknown) => {
          assert.equal((error as { code?: string }).code, 'payment_invalid', header);
          return true;
        },
      );
    }
  });
});
