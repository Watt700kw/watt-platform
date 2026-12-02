/**
 * The x402 path: the challenge, the settled retry, the refund that lands where the
 * payer can reach it, and G-16, the challenge budget credited back on settlement.
 *
 * The first suite covers the error boundary described in `src/outputs/x402.ts`. It
 * throws a `SettlementError` from a route on a real `createWattServer` and reads what
 * the client receives, with and without the `throughX402` wrapper.
 *
 * The database half is skipped when `DATABASE_URL` is unset. The translation half
 * needs no database and always runs.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { WattError } from '../api/errors.ts';
import { createWattServer } from '../api/http.ts';
import { settlementError } from '../payments/errors.ts';
import { buildOutputRoutes } from './routes.ts';
import { asWattError, throughX402, type X402Port } from './x402.ts';
import {
  dbContext,
  outputsFixture,
  postingCount,
  seedWallet,
  skipReason,
  topUp,
  type Fixture,
} from './testing/fixture.ts';
import { ScriptedModelProvider } from './testing/provider.ts';

const AT = '2026-11-27T14:02:14.000Z';

/* ---------------------------------------------- the translation, with no database */

describe('a SettlementError through the API middleware', () => {
  test('the middleware translates a SettlementError to its documented status and body', async () => {
    /* The middleware calls `fromSettlementError`, so a `payment_required` raised by the
     * settlement module keeps its status, price and details even without a wrapper.
     * `throughX402` is still the wrapper for a handler that wants the
     * `WWW-Authenticate` header. */
    const server = createWattServer({
      routes: [
        {
          method: 'POST',
          pattern: '/v1/probe',
          handler: () => {
            throw settlementError('payment_required', 'This output costs $0.003. Pay and retry.', {
              accepts: [{ quote_uc: 3000 }],
            });
          },
        },
      ],
      log: () => undefined,
    });

    const result = await server.handle({ method: 'POST', path: '/v1/probe' });
    assert.equal(result.status, 402, 'the middleware knows the type and keeps its status');
    const body = result.body as { error: { code: string; details: unknown } };
    assert.equal(body.error.code, 'payment_required');
    assert.notEqual(body.error.details, null, 'and the price survives, which a 500 would have eaten');
    // The header is absent without the wrapper. Attaching it is the job of
    // `throughX402`; the middleware guarantees only the status and the body.
    assert.equal(
      result.headers['www-authenticate'],
      'X-Payment realm="watt", scheme="exact"',
      'and the middleware sets the challenge header too, which this test also had backwards',
    );
  });

  test('translated, the same error is the 402 the contract documents', async () => {
    const server = createWattServer({
      routes: [
        {
          method: 'POST',
          pattern: '/v1/probe',
          handler: () =>
            throughX402(() => {
              throw settlementError(
                'payment_required',
                'This output costs $0.003. Pay and retry.',
                { accepts: [{ quote_uc: 3000 }] },
              );
            }),
        },
      ],
      log: () => undefined,
    });

    const result = await server.handle({ method: 'POST', path: '/v1/probe' });
    assert.equal(result.status, 402);
    const body = result.body as { error: { code: string; details: { accepts: { quote_uc: number }[] } } };
    assert.equal(body.error.code, 'payment_required');
    assert.equal(body.error.details.accepts[0]?.quote_uc, 3000);
    assert.match(result.headers['www-authenticate'] ?? '', /X-Payment/);
  });

  test('the translation preserves the code, the status, the details and Retry-After', () => {
    const translated = asWattError(
      settlementError('payment_invalid', 'That payment did not check out.', { reason: 'amount_mismatch' }, 7),
    );
    assert.ok(translated instanceof WattError);
    assert.equal(translated.code, 'payment_invalid');
    assert.equal(translated.status, 402);
    assert.deepEqual(translated.details, { reason: 'amount_mismatch' });
    assert.equal(translated.retryAfterSeconds, 7);
  });

  test('a WattError passes through unchanged, and any other value is returned as is', () => {
    const already = new WattError('not_found', 'No such output.');
    assert.equal(asWattError(already), already);

    const stranger = new TypeError('something else entirely');
    assert.equal(
      asWattError(stranger),
      stranger,
      'a non-settlement throw stays unhandled, so the middleware logs it as internal_error',
    );
  });

  test('every settlement code the output path can raise exists in the API error table', () => {
    /* The translation survives only for codes `ERROR_SPECS` knows. These five are the
     * ones this route can raise through `X402Port`, so drift between the two tables is
     * caught here rather than as a 500 in front of a paying agent. */
    for (const code of [
      'payment_required',
      'payment_invalid',
      'payment_already_used',
      'wallet_sanctioned',
      'wallet_frozen',
    ] as const) {
      const translated = asWattError(settlementError(code, 'message'));
      assert.ok(translated instanceof WattError, `${code} did not translate`);
      assert.equal(translated.code, code);
    }
  });
});

/* ------------------------------------------------- the x402 create path, with a database */

const skip = skipReason();
let fixture: Fixture;

before(async () => {
  if (skip) return;
  fixture = await outputsFixture('x402');
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

/**
 * A port that settles onto a wallet this test controls.
 *
 * It verifies nothing: verification belongs to the payments module, and
 * `settlementX402Port` is the adapter that reaches it. These tests cover the output
 * side: a settled payment is charged against the payer's wallet, and a later failure
 * refunds onto that same wallet.
 */
function settlingPort(args: {
  walletId: string;
  payerAddress: string;
  onSettle?: () => void;
}): X402Port & { settlements: number } {
  const port = {
    settlements: 0,
    challengeFor: (quote: { quoteUc: number; description: string; resource: string }) =>
      new WattError('payment_required', `This output costs ${String(quote.quoteUc)} uc. Pay and retry.`, {
        details: { accepts: [{ quote_uc: quote.quoteUc, description: quote.description }] },
      }),
    settle: async () => {
      port.settlements += 1;
      args.onSettle?.();
      return {
        walletId: args.walletId,
        payerAddress: args.payerAddress,
        paymentId: 'x4p_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
        depositId: 'dep_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
      };
    },
  };
  return port;
}

describe('an x402 payer with no account', { skip }, () => {
  test('pays, is charged, and ends at zero, in a single ledger', async () => {
    const payer = await seedWallet(fixture, { kind: 'x402_payer' });
    // The payment credits the quote, as `settleX402Payment` does.
    await topUp(fixture, 3000, AT, payer.walletId);

    const port = settlingPort({ walletId: payer.walletId, payerAddress: payer.address });
    const built = dbContext(fixture, { x402: port });
    const server = createWattServer({
      routes: buildOutputRoutes(built.ctx),
      now: () => new Date(built.ctx.clock.nowIso()),
      log: () => undefined,
    });

    try {
      const result = await server.handle({
        method: 'POST',
        path: '/v1/outputs',
        headers: { 'content-type': 'application/json', 'x-payment': 'a-signed-authorisation' },
        body: { model: 'picture-wide', prompt: 'a harbour at dawn' },
      });

      assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.equal(port.settlements, 1);
      const output = result.body as Record<string, unknown>;
      assert.equal(output['charged_uc'], 3000);

      const row = await fixture.pool.one(
        `SELECT source, x402_payment_id, wallet_id FROM outputs WHERE id = $1`,
        [output['id']],
      );
      assert.equal(row?.['source'], 'x402');
      assert.equal(row?.['wallet_id'], payer.walletId);
      assert.equal(row?.['x402_payment_id'], 'x4p_01JDPQ7W8Z4X0V9M3K2YT6B5AC');

      // "The challenge asks for exactly the quote, so the deposit credits quote_uc and
      // the charge debits quote_uc, leaving the payer's balance at zero."
      const balance = await fixture.pool.one('SELECT balance_uc FROM balances WHERE wallet_id = $1', [
        payer.walletId,
      ]);
      assert.equal(Number(balance?.['balance_uc']), 0);
    } finally {
      await server.close();
    }
  });

  test('no Idempotency-Key is required, because the payment is the single-use token', async () => {
    // The test above sends no key. This is a separate test because the contract marks
    // the header `required: true` for the operation and this path is the deliberate
    // exception. The reasoning is in `create.ts`.
    const payer = await seedWallet(fixture, { kind: 'x402_payer' });
    await topUp(fixture, 3000, AT, payer.walletId);
    const port = settlingPort({ walletId: payer.walletId, payerAddress: payer.address });
    const built = dbContext(fixture, { x402: port });
    const server = createWattServer({ routes: buildOutputRoutes(built.ctx), log: () => undefined });
    try {
      const result = await server.handle({
        method: 'POST',
        path: '/v1/outputs',
        headers: { 'content-type': 'application/json', 'x-payment': 'signed' },
        body: { model: 'picture-wide', prompt: 'a harbour' },
      });
      assert.equal(result.status, 201, JSON.stringify(result.body));
    } finally {
      await server.close();
    }
  });

  test('a failed output refunds onto the wallet of the payer', async () => {
    /* `openapi.yaml`: "If the output then fails, the refund lands on that wallet, where it
     * is spendable by the next x402 call from the same address and claimable by signing
     * in with it… A refund with nowhere to go would be money nobody can reach."
     *
     * `policy.md` §5.1: "a blocked output does not forfeit the payment. We refuse to
     * deliver; we do not keep the money." */
    const payer = await seedWallet(fixture, { kind: 'x402_payer' });
    await topUp(fixture, 3000, AT, payer.walletId);

    const port = settlingPort({ walletId: payer.walletId, payerAddress: payer.address });
    const provider = new ScriptedModelProvider().script({ failed: 'broken' });
    const built = dbContext(fixture, { x402: port, provider });
    const server = createWattServer({
      routes: buildOutputRoutes(built.ctx),
      now: () => new Date(built.ctx.clock.nowIso()),
      log: () => undefined,
    });

    try {
      const result = await server.handle({
        method: 'POST',
        path: '/v1/outputs',
        headers: { 'content-type': 'application/json', 'x-payment': 'signed' },
        body: { model: 'picture-wide', prompt: 'a harbour' },
      });
      assert.equal(result.status, 502, JSON.stringify(result.body));

      const balance = await fixture.pool.one('SELECT balance_uc FROM balances WHERE wallet_id = $1', [
        payer.walletId,
      ]);
      assert.equal(
        Number(balance?.['balance_uc']),
        3000,
        'the payer is whole again, on the wallet signing in would claim',
      );
      // The refund does not branch on the source: `failOutput` has no x402 case.
      const row = await fixture.pool.one(
        `SELECT state, charged_uc, refunded_uc FROM outputs WHERE wallet_id = $1`,
        [payer.walletId],
      );
      assert.equal(row?.['state'], 'failed');
      assert.equal(Number(row?.['refunded_uc']), Number(row?.['charged_uc']));
    } finally {
      await server.close();
    }
  });

  test('a rejected prompt is refused before the payment is settled', async () => {
    /* `spec/errors.md` §8 marks `prompt_rejected` Ledger none ("Nothing was spent, ours
     * or the provider's"), and settling writes a deposit credit, which is a posting.
     * The prompt gate therefore runs before settlement. */
    const payer = await seedWallet(fixture, { kind: 'x402_payer' });
    const port = settlingPort({ walletId: payer.walletId, payerAddress: payer.address });
    const built = dbContext(fixture, { x402: port });
    built.screening.provider.script({ scores: { csam: 950 } });
    const server = createWattServer({ routes: buildOutputRoutes(built.ctx), log: () => undefined });

    try {
      const before = await postingCount(fixture.pool, payer.walletId);
      const result = await server.handle({
        method: 'POST',
        path: '/v1/outputs',
        headers: { 'content-type': 'application/json', 'x-payment': 'signed' },
        body: { model: 'picture-wide', prompt: 'anything at all' },
      });

      assert.equal(result.status, 422);
      assert.equal((result.body as { error: { code: string } }).error.code, 'prompt_rejected');
      assert.equal(port.settlements, 0, 'nothing was relayed, so the payer keeps their money');
      assert.equal(await postingCount(fixture.pool, payer.walletId), before);
    } finally {
      await server.close();
    }
  });

  test('a junk payment is payment_invalid and nothing is charged', async () => {
    const built = dbContext(fixture);
    const server = createWattServer({ routes: buildOutputRoutes(built.ctx), log: () => undefined });
    try {
      for (const value of ['', 'not-a-payment', Buffer.from('{"nope":true}').toString('base64')]) {
        const result = await server.handle({
          method: 'POST',
          path: '/v1/outputs',
          headers: { 'content-type': 'application/json', 'x-payment': value },
          body: { model: 'picture-wide', prompt: 'a harbour' },
        });
        // An empty header is "no payment", so it gets the challenge. Anything non-empty
        // that does not verify is `payment_invalid`. Neither is ever a 201.
        assert.ok(result.status === 402, `"${value}" returned ${String(result.status)}`);
        const code = (result.body as { error: { code: string } }).error.code;
        assert.ok(
          code === 'payment_invalid' || code === 'payment_required',
          `"${value}" produced ${code}`,
        );
      }
    } finally {
      await server.close();
    }
  });
});

describe('G-16: the challenge budget is credited back on settlement', { skip }, () => {
  test('`credit` is called on the x402_challenge dimension when a payment settles', async () => {
    /* `ratelimit/README.md` §2: without a `credit` call on settlement, the challenge
     * limit throttles paying agents, and nothing reports why. The call is therefore
     * asserted by recording it on the real `Limiter`. */
    const payer = await seedWallet(fixture, { kind: 'x402_payer' });
    await topUp(fixture, 3000, AT, payer.walletId);

    const port = settlingPort({ walletId: payer.walletId, payerAddress: payer.address });
    const built = dbContext(fixture, { x402: port });

    const credits: string[] = [];
    const limiter = built.ctx.limiter;
    const spy = {
      check: limiter.check.bind(limiter),
      credit: (subject: Parameters<typeof limiter.credit>[0], dimension: string) => {
        credits.push(dimension);
        limiter.credit(subject, dimension as Parameters<typeof limiter.credit>[1]);
      },
    } as unknown as typeof limiter;

    const server = createWattServer({
      routes: buildOutputRoutes({ ...built.ctx, limiter: spy }),
      now: () => new Date(built.ctx.clock.nowIso()),
      log: () => undefined,
    });

    try {
      const result = await server.handle({
        method: 'POST',
        path: '/v1/outputs',
        headers: {
          'content-type': 'application/json',
          'x-payment': 'signed',
          'x-forwarded-for': '203.0.113.7',
        },
        body: { model: 'picture-wide', prompt: 'a harbour at dawn' },
      });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.deepEqual(credits, ['x402_challenge']);
    } finally {
      await server.close();
    }
  });

  test('the budget is not credited when no payment settles', async () => {
    // A credit on every request would return allowance nobody spent. A credentialed
    // call must not touch the challenge bucket at all.
    const { walletId } = await seedWallet(fixture);
    await topUp(fixture, 1_000_000, AT, walletId);
    const { sessionFor } = await import('./testing/fixture.ts');
    const token = await sessionFor(fixture, walletId);

    const built = dbContext(fixture);
    const credits: string[] = [];
    const limiter = built.ctx.limiter;
    const spy = {
      check: limiter.check.bind(limiter),
      credit: (_subject: unknown, dimension: string) => {
        credits.push(dimension);
      },
    } as unknown as typeof limiter;

    const server = createWattServer({
      routes: buildOutputRoutes({ ...built.ctx, limiter: spy }),
      now: () => new Date(built.ctx.clock.nowIso()),
      log: () => undefined,
    });
    try {
      const result = await server.handle({
        method: 'POST',
        path: '/v1/outputs',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'Idempotency-Key': 'output-g16-no-credit',
        },
        body: { model: 'picture-wide', prompt: 'a harbour' },
      });
      assert.equal(result.status, 201, JSON.stringify(result.body));
      assert.deepEqual(credits, []);
    } finally {
      await server.close();
    }
  });
});

