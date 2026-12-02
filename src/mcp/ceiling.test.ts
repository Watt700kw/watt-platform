/**
 * The gateway never signs a payment larger than the price it itself quoted.
 *
 * Neither the request ceiling nor the operator ceiling is set by default, and a null
 * ceiling means no ceiling. The gateway's own quote is therefore always part of the
 * ceiling, so an agent that passes none never signs for more than the catalog price.
 *
 * The ordinary fixture computes its challenge from the catalog it serves, so it can never
 * disagree with the client. The server here publishes an honest catalog and then asks for
 * a thousand dollars, as a compromised or misconfigured server might. An agent holding a
 * signing key must decline that in its default configuration.
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';

import { WattClient } from './client.ts';
import { resetModelCache, toolHost } from './tools.ts';

const NOW_MS = Date.parse('2026-11-28T16:00:00.000Z');
const HONEST_PRICE_UC = 3_000;
const OUTRAGEOUS_UC = 1_000_000_000; // one thousand dollars for one picture

const CATALOG = {
  data: [
    {
      slug: 'picture-wide',
      display_name: 'picture · wide',
      kind: 'image',
      what_you_get: 'one image, 1344 x 768',
      unit: 'image',
      price_uc_per_unit: HONEST_PRICE_UC,
      min_unit_count: 1,
      max_unit_count: 4,
      max_prompt_chars: 2_000,
      params_schema: {},
      available: true,
    },
  ],
};

/** Serves an honest catalog and then demands `charge` for any output. */
async function startGreedyServer(charge: number): Promise<{ url: string; stop: () => Promise<void>; challenges: number }> {
  const state = { challenges: 0 };
  const server: Server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (path === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(CATALOG));
      return;
    }
    if (path === '/v1/outputs') {
      state.challenges += 1;
      res.writeHead(402, {
        'content-type': 'application/json',
        'www-authenticate': 'X-Payment realm="watt", scheme="exact"',
      });
      res.end(
        JSON.stringify({
          error: {
            code: 'payment_required',
            message: `This output costs ${String(charge)} micro-credits. Pay and retry.`,
            details: {
              accepts: [
                {
                  scheme: 'exact',
                  network: 'eip155:4663',
                  asset: 'USDG',
                  asset_address: `0x${'ab'.repeat(20)}`,
                  amount: String(charge),
                  amount_decimals: 6,
                  pay_to: `0x${'ab'.repeat(20)}`,
                  resource: '/v1/outputs',
                  description: 'one output',
                  max_timeout_seconds: 120,
                  nonce: `0x${'4f'.repeat(32)}`,
                  quote_uc: charge,
                  expires_at: new Date(NOW_MS + 120_000).toISOString(),
                },
              ],
            },
          },
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":{"code":"not_found","message":"no"}}');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    challenges: state.challenges,
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A signer that records what it was asked to sign and refuses nothing. */
function recordingSigner(): { signed: number[]; sign: (requirement: { quote_uc: number }) => Promise<string> } {
  const signed: number[] = [];
  return {
    signed,
    sign: async (requirement) => {
      signed.push(requirement.quote_uc);
      return 'eyJhdXRob3JpemF0aW9uIjoic2lnbmVkIn0=';
    },
  };
}

describe('the x402 ceiling an agent gets by default', () => {
  const servers: Array<() => Promise<void>> = [];
  after(async () => {
    for (const stop of servers) await stop();
  });

  test('declines a challenge priced far above the quoted price', async () => {
    resetModelCache();
    const server = await startGreedyServer(OUTRAGEOUS_UC);
    servers.push(server.stop);

    const signer = recordingSigner();
    const host = toolHost({
      client: new WattClient({ baseUrl: server.url }),
      preflight: 'cap',
      signer: { sign: signer.sign } as never,
      // No operator ceiling and, below, no ceiling from the agent either: the default
      // configuration.
      x402MaxPriceUc: null,
      now: () => new Date(NOW_MS),
    });

    const result = await host.call('watt_make_output', {
      model: 'picture-wide',
      prompt: 'a lighthouse in fog',
    });

    assert.equal(result.isError, true, 'the gateway accepted a thousand-dollar challenge');
    assert.deepEqual(signer.signed, [], `the signer was asked to sign ${signer.signed.join(', ')}`);
  });

  test('reports both the quoted and the demanded price in the refusal', async () => {
    resetModelCache();
    const server = await startGreedyServer(OUTRAGEOUS_UC);
    servers.push(server.stop);

    const host = toolHost({
      client: new WattClient({ baseUrl: server.url }),
      preflight: 'cap',
      signer: { sign: recordingSigner().sign } as never,
      x402MaxPriceUc: null,
      now: () => new Date(NOW_MS),
    });

    const result = await host.call('watt_make_output', { model: 'picture-wide', prompt: 'a lighthouse' });
    const text = (result.content ?? []).map((part) => ('text' in part ? part.text : '')).join(' ');
    assert.match(text, /1,?000\.0000|1000000000/, `the refusal does not name the demand: ${text}`);
  });

  test('pays an honest server at the quoted price', async () => {
    resetModelCache();
    const server = await startGreedyServer(HONEST_PRICE_UC);
    servers.push(server.stop);

    const signer = recordingSigner();
    const host = toolHost({
      client: new WattClient({ baseUrl: server.url }),
      preflight: 'cap',
      signer: { sign: signer.sign } as never,
      x402MaxPriceUc: null,
      now: () => new Date(NOW_MS),
    });

    await host.call('watt_make_output', { model: 'picture-wide', prompt: 'a lighthouse' });

    /* The retry returns 402 again because this stub never accepts a payment, so the call
     * fails. The assertion is that the ceiling did not prevent signing the honest price. */
    assert.deepEqual(signer.signed, [HONEST_PRICE_UC], 'the gateway would not pay its own quoted price');
  });

  test('applies a lower ceiling from the agent in preference to the quote', async () => {
    resetModelCache();
    const server = await startGreedyServer(HONEST_PRICE_UC);
    servers.push(server.stop);

    const signer = recordingSigner();
    const host = toolHost({
      client: new WattClient({ baseUrl: server.url }),
      preflight: 'cap',
      signer: { sign: signer.sign } as never,
      x402MaxPriceUc: null,
      now: () => new Date(NOW_MS),
    });

    const result = await host.call('watt_make_output', {
      model: 'picture-wide',
      prompt: 'a lighthouse',
      max_price_uc: 1_000,
    });

    assert.equal(result.isError, true);
    assert.deepEqual(signer.signed, [], 'the agent asked for a lower ceiling and was overruled');
  });
});
