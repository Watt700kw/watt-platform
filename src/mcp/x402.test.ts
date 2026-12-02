/**
 * x402: the challenge, the decision to pay, and the retry.
 *
 * `createOutput` declares `security: [sessionAuth, apiKeyAuth, {}]`, and the empty
 * requirement means x402, not anonymous. An unauthenticated call with no `X-Payment` is
 * always `402`. Reading it the other way would make `POST /v1/outputs` an open
 * generation endpoint with no account.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { WattClient } from './client.ts';
import { textOf } from './protocol.ts';
import { WattError, isWattError } from './errors.ts';
import { resetModelCache, toolHost } from './tools.ts';
import { startCapLedger } from './testing/cap-ledger.ts';
import {
  challengeFrom,
  checkPaymentHeader,
  declinedToPay,
  payAndRetry,
  selectRequirement,
  staticSigner,
  type PaymentRequirement,
} from './x402.ts';

const NOW_MS = Date.parse('2026-11-27T14:02:20.118Z');

function requirement(over: Partial<PaymentRequirement> = {}): PaymentRequirement {
  return {
    scheme: 'exact',
    network: 'eip155:4663',
    asset: 'USDG',
    asset_address: '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1',
    amount: '3000',
    amount_decimals: 6,
    pay_to: '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1',
    resource: '/v1/outputs',
    description: 'picture · wide',
    max_timeout_seconds: 120,
    nonce: `0x${'4f'.repeat(32)}`,
    quote_uc: 3_000,
    expires_at: '2026-11-27T14:04:11.000Z',
    ...over,
  };
}

function challenge(accepts: unknown[]): WattError {
  return new WattError({
    code: 'payment_required',
    message: 'This output costs $0.003. Pay and retry.',
    status: 402,
    details: { accepts },
    requestId: 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
  });
}

const now = (): number => NOW_MS;

describe('reading the challenge', () => {
  it('reads details.accepts, which holds payment requirement objects', () => {
    const accepts = challengeFrom(challenge([requirement()]));
    assert.equal(accepts.length, 1);
    assert.equal(accepts[0]?.quote_uc, 3_000);
  });

  it('does not read details.credentials, which is a different field with a different type', () => {
    // A 401 carries `details.credentials: ["session","api_key","x402"]`, which are
    // credential names. The two keys differ so that a client reading `accepts` never
    // receives strings where payment requirement objects belong.
    const unauthenticated = new WattError({
      code: 'unauthenticated',
      message: 'This needs a credential.',
      status: 401,
      details: { credentials: ['session', 'api_key', 'x402'] },
    });
    assert.throws(
      () => challengeFrom(unauthenticated),
      (error: unknown) => isWattError(error) && error.code === 'internal_error',
    );
    assert.equal(unauthenticated.details?.['accepts'], undefined);
  });

  it('refuses a payment_required with no requirements to satisfy', () => {
    assert.throws(
      () => challengeFrom(challenge([])),
      (error: unknown) => isWattError(error) && error.code === 'payment_invalid',
    );
  });
});

describe('deciding whether to pay', () => {
  it('pays a well-formed exact-scheme requirement', () => {
    const chosen = selectRequirement([requirement()], { now });
    assert.ok('chosen' in chosen);
    assert.equal(chosen.chosen.quote_uc, 3_000);
  });

  it('refuses a scheme it does not know', () => {
    const result = selectRequirement([requirement({ scheme: 'upto' })], { now });
    assert.ok('declined' in result);
    assert.match(result.declined[0]!.reason, /scheme "upto"/);
  });

  it('refuses an asset it does not hold', () => {
    const result = selectRequirement([requirement({ asset: 'WATT' })], { now });
    assert.ok('declined' in result);
    assert.match(result.declined[0]!.reason, /asset "WATT"/);
  });

  it('refuses a network it was not told to use, when it was told', () => {
    const result = selectRequirement([requirement({ network: 'eip155:1' })], {
      now,
      networks: ['eip155:4663'],
    });
    assert.ok('declined' in result);
    assert.match(result.declined[0]!.reason, /network "eip155:1"/);
  });

  it('refuses an expired challenge', () => {
    const result = selectRequirement([requirement({ expires_at: '2026-11-27T14:00:00.000Z' })], { now });
    assert.ok('declined' in result);
    assert.match(result.declined[0]!.reason, /expired/);
  });

  it('refuses a quote above the ceiling, which is the agent’s spending limit', () => {
    // Without this check an agent signs whatever a server asks for. The ceiling is
    // checked before the signer is called.
    const result = selectRequirement([requirement({ quote_uc: 5_000_000 })], { now, maxPriceUc: 3_000 });
    assert.ok('declined' in result);
    assert.match(result.declined[0]!.reason, /ceiling is \$0\.0030/);
  });

  it('pays a quote that equals the ceiling exactly', () => {
    const result = selectRequirement([requirement({ quote_uc: 3_000 })], { now, maxPriceUc: 3_000 });
    assert.ok('chosen' in result);
  });

  it('refuses a value that is not a payment requirement', () => {
    const result = selectRequirement(['session', 'api_key', 'x402'], { now });
    assert.ok('declined' in result);
    assert.equal(result.declined.length, 3);
    assert.match(result.declined[0]!.reason, /not a well-formed/);
  });

  it('takes the first acceptable requirement and ignores the ones it refused', () => {
    const result = selectRequirement(
      [requirement({ scheme: 'upto' }), requirement({ asset: 'USDG', quote_uc: 3_000 })],
      { now },
    );
    assert.ok('chosen' in result);
    assert.equal(result.chosen.asset, 'USDG');
  });

  it('settles in USDG by default, because that is the only asset the product issues', () => {
    // `AssetSymbol` in the contract allows USDG and ETH, and nothing narrows it for
    // x402, but settlement on this path accepts only USDG. WATT never sends an ETH
    // challenge for an output, so only a wrong or hostile server would ask for one.
    const narrow = selectRequirement([requirement({ asset: 'ETH' })], { now });
    assert.ok('declined' in narrow);
    assert.match(narrow.declined[0]!.reason, /asset "ETH"/);

    // A caller can widen it explicitly.
    const widened = selectRequirement([requirement({ asset: 'ETH' })], {
      now,
      assets: ['USDG', 'ETH'],
    });
    assert.ok('chosen' in widened);
  });
});

describe('declining to pay', () => {
  it('keeps the price in the refusal', () => {
    const original = challenge([requirement({ quote_uc: 5_000_000 })]);
    const declined = declinedToPay(original, [{ requirement: null, reason: 'over the ceiling' }]);
    assert.equal(declined.code, 'payment_required');
    assert.equal(declined.status, 402);
    const accepts = declined.details?.['accepts'] as PaymentRequirement[];
    assert.equal(accepts[0]?.quote_uc, 5_000_000);
    assert.deepEqual(declined.details?.['x402'], { paid: false, declined_reasons: ['over the ceiling'] });
  });

  it('is not retryable, because nothing about retrying changes the price', () => {
    const declined = declinedToPay(challenge([requirement()]), []);
    assert.equal(declined.retry.retryable, false);
  });
});

describe('the handshake', () => {
  it('pays and retries the identical request', async () => {
    const seen: Array<string | null> = [];
    const result = await payAndRetry({
      signer: staticSigner('eyJwYXltZW50Ijp0cnVlfQ=='),
      policy: { now },
      attempt: (payment) => {
        seen.push(payment);
        if (payment === null) throw challenge([requirement()]);
        return Promise.resolve({ status: 201, body: { id: 'out_1', state: 'ready' } });
      },
    });
    assert.deepEqual(seen, [null, 'eyJwYXltZW50Ijp0cnVlfQ==']);
    assert.equal(result.status, 201);
    assert.equal(result.paid?.quote_uc, 3_000);
  });

  it('does not pay when the first attempt already worked', async () => {
    let attempts = 0;
    const result = await payAndRetry({
      signer: staticSigner('should-not-be-used'),
      policy: { now },
      attempt: () => {
        attempts += 1;
        return Promise.resolve({ status: 201, body: { id: 'out_1' } });
      },
    });
    assert.equal(attempts, 1);
    assert.equal(result.paid, null);
  });

  it('declines when there is no signer, and says so', async () => {
    await assert.rejects(
      payAndRetry({
        signer: null,
        policy: { now },
        attempt: () => {
          throw challenge([requirement()]);
        },
      }),
      (error: unknown) =>
        isWattError(error) &&
        error.code === 'payment_required' &&
        /no x402 signer is configured/.test(
          ((error.details?.['x402'] as { declined_reasons: string[] }).declined_reasons[0] ?? ''),
        ),
    );
  });

  it('never calls the signer for a challenge it refuses', async () => {
    let signed = 0;
    await assert.rejects(
      payAndRetry({
        signer: {
          name: 'counting',
          sign: () => {
            signed += 1;
            return Promise.resolve('x');
          },
        },
        policy: { now, maxPriceUc: 100 },
        attempt: () => {
          throw challenge([requirement({ quote_uc: 5_000_000 })]);
        },
      }),
      (error: unknown) => isWattError(error) && error.code === 'payment_required',
    );
    assert.equal(signed, 0, 'the ceiling must be checked before anything is signed');
  });

  it('passes a non-402 failure straight through', async () => {
    const other = new WattError({ code: 'model_unknown', message: 'nope', status: 404 });
    await assert.rejects(
      payAndRetry({
        signer: staticSigner('x'),
        policy: { now },
        attempt: () => {
          throw other;
        },
      }),
      (error: unknown) => error === other,
    );
  });
});

/* ------------------------------------------------- end to end, against a real challenge */

describe('an agent with a wallet and no account buys one output', () => {
  /**
   * The full flow against an upstream that issues a coherent challenge and enforces the
   * money rules: no credential, receive the price, pay it, get the output. The mock
   * cannot be used for the paid half: `PaymentRequirement` has no example in the
   * contract, so the mock's `expires_at` is a fixed instant that a client checking expiry
   * treats as expired.
   */
  it('is told the price first, pays it, and is served', async () => {
    resetModelCache();
    const ledger = await startCapLedger({
      dailyCapUc: 0, // No account, so no cap applies to this caller.
      balanceUc: 0, // No balance either: the payment buys the output.
      now: () => new Date(NOW_MS),
    });

    try {
      // No API key and no session token: an agent with a wallet and nothing else.
      const client = new WattClient({ baseUrl: ledger.url });
      assert.equal(client.defaultCredential, 'none');

      const host = toolHost({
        client,
        preflight: 'cap',
        signer: staticSigner('eyJhdXRob3JpemF0aW9uIjoic2lnbmVkIn0='),
        x402MaxPriceUc: 1_000_000,
        now: () => new Date(NOW_MS),
      });

      const result = await host.call('watt_make_output', {
        model: 'picture-wide',
        prompt: 'a lighthouse in fog',
        max_price_uc: 3_000,
      });

      assert.notEqual(result.isError, true, textOf(result));
      assert.equal(result.structuredContent?.['paid_with'], 'x402');
      assert.equal(result.structuredContent?.['state'], 'ready');
      assert.equal(result.structuredContent?.['charged_uc'], 3_000);
      assert.equal(result.structuredContent?.['quote_uc'], 3_000);

      const paid = (result.structuredContent?.['x402'] as { paid: boolean; requirement: PaymentRequirement });
      assert.equal(paid.paid, true);
      assert.equal(paid.requirement.quote_uc, 3_000);
      assert.equal(paid.requirement.amount, '3000');

      // Two requests: the unpaid one that was told the price, and the paid retry.
      const posts = ledger.requests.filter((r) => r.method === 'POST' && r.path === '/v1/outputs');
      assert.equal(posts.length, 2);
      assert.equal(posts[0]!.status, 402);
      assert.equal(posts[0]!.code, 'payment_required');
      assert.equal(posts[1]!.status, 201);

      // The payment paid for the output, so the payer's balance nets to zero rather
      // than going negative: there is one ledger, not two.
      assert.equal(ledger.balanceUc(), 0);
    } finally {
      await ledger.stop();
    }
  });

  it('is never served for free when there is no signer', async () => {
    resetModelCache();
    const ledger = await startCapLedger({ dailyCapUc: 0, balanceUc: 0, now: () => new Date(NOW_MS) });
    try {
      const host = toolHost({
        client: new WattClient({ baseUrl: ledger.url }),
        preflight: 'cap',
        signer: null,
        x402MaxPriceUc: null,
        now: () => new Date(NOW_MS),
      });
      const result = await host.call('watt_make_output', { model: 'picture-wide', prompt: 'free please' });
      assert.equal(result.isError, true);
      assert.equal((result.structuredContent?.['error'] as { code: string }).code, 'payment_required');
      // One request, refused. The empty security requirement on createOutput means x402,
      // not anonymous.
      const posts = ledger.requests.filter((r) => r.method === 'POST' && r.path === '/v1/outputs');
      assert.equal(posts.length, 1);
      assert.equal(posts[0]!.status, 402);
    } finally {
      await ledger.stop();
    }
  });

  it('refuses to pay a challenge priced above the agent’s ceiling', async () => {
    resetModelCache();
    const ledger = await startCapLedger({ dailyCapUc: 0, balanceUc: 0, now: () => new Date(NOW_MS) });
    try {
      let signed = 0;
      const host = toolHost({
        client: new WattClient({ baseUrl: ledger.url }),
        preflight: 'cap',
        signer: {
          name: 'counting',
          sign: () => {
            signed += 1;
            return Promise.resolve('x');
          },
        },
        x402MaxPriceUc: null,
        now: () => new Date(NOW_MS),
      });

      // clip-5s at six units is 240_000 uc, well over the ceiling.
      const result = await host.call('watt_make_output', {
        model: 'clip-5s',
        prompt: 'an expensive clip',
        unit_count: 6,
        max_price_uc: 1_000,
      });

      assert.equal(result.isError, true);
      assert.equal(signed, 0, 'nothing may be signed for a price the agent refused');
      // Refused locally, before the challenge: the quote is known from the registry.
      assert.equal(
        ledger.requests.filter((r) => r.method === 'POST' && r.path === '/v1/outputs').length,
        0,
      );
    } finally {
      await ledger.stop();
    }
  });
});

/* ---------------------------------------------------- what the signer is allowed to print */

describe('checking what a signer printed', () => {
  /**
   * The header is base64 of the signed authorisation. Only the invariants are checked
   * here: non-empty, within the header length limit, and decoding to a JSON object. The
   * shape inside that object belongs to the payments decoder and is not mirrored, so
   * this client never refuses a payload the server would accept.
   */
  it('accepts a base64 JSON object', () => {
    const value = Buffer.from(
      JSON.stringify({ scheme: 'exact', network: 'eip155:4663', payload: { authorization: {}, signature: '0x00' } }),
    ).toString('base64');
    assert.doesNotThrow(() => checkPaymentHeader(value, 'test'));
  });

  it('names the signer when it printed nothing', () => {
    assert.throws(
      () => checkPaymentHeader('', 'my-wallet'),
      (error: unknown) =>
        isWattError(error) && error.code === 'payment_invalid' && /my-wallet/.test(error.message),
    );
  });

  it('rejects signer output with a trailing log line', () => {
    assert.throws(
      () => checkPaymentHeader('signing with key 3\neyJhIjoxfQ==', 'my-wallet'),
      (error: unknown) => isWattError(error) && /not base64/.test(error.message),
    );
  });

  it('refuses a header longer than the server will read', () => {
    assert.throws(
      () => checkPaymentHeader('A'.repeat(8_193), 'my-wallet'),
      (error: unknown) =>
        isWattError(error) && error.details?.['reason'] === 'payload_too_large',
    );
  });

  it('refuses base64 that is not JSON, and JSON that is not an object', () => {
    assert.throws(
      () => checkPaymentHeader(Buffer.from('not json at all').toString('base64'), 's'),
      (error: unknown) => isWattError(error) && /does not decode to JSON/.test(error.message),
    );
    assert.throws(
      () => checkPaymentHeader(Buffer.from('[1,2,3]').toString('base64'), 's'),
      (error: unknown) => isWattError(error) && /not an object/.test(error.message),
    );
  });

  it('stops a bad payload before it is sent, so the server never sees it', async () => {
    let attempts = 0;
    await assert.rejects(
      payAndRetry({
        signer: staticSigner('signing complete'),
        policy: { now },
        attempt: () => {
          attempts += 1;
          if (attempts === 1) throw challenge([requirement()]);
          return Promise.resolve({ status: 201, body: {} });
        },
      }),
      (error: unknown) => isWattError(error) && error.code === 'payment_invalid',
    );
    assert.equal(attempts, 1, 'the paid retry must not be sent with a payload we know is bad');
  });
});
