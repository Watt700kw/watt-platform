/**
 * G-22. The MCP path is the same path.
 *
 * `GATES.md` requires that the MCP tools reach outputs through the same handler as
 * `POST /v1/outputs`, with the gate order from `policy.md` §5.3, because a second code
 * path to the same capability is a second place to forget to screen.
 *
 * ## Satisfied structurally
 *
 * The agent layer is an HTTP client of this contract. `createOutput` in
 * `src/mcp/client.ts` posts to `/v1/outputs`, and `src/mcp/tools.ts` declares
 * `operationId: 'createOutput'` and calls that client. The product has one
 * implementation of output creation, `createOutputHandler`, and the MCP gateway
 * reaches it over the wire like any other caller.
 *
 * ## Measured here
 *
 * The caller is on the other side of a socket, so a search for call sites cannot
 * confirm the property. This file stands up the real output server against a real
 * database, points the real MCP tool host at it, calls `watt_make_output`, and asserts
 * that the screening calls happened on the server side. Counting calls in the MCP
 * process would prove nothing about screening; counting them in the server proves
 * that the tool's request went through the gates.
 *
 * Skipped when `DATABASE_URL` is unset. CI always sets it.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { operations } from '#harness/contract';
import { createWattServer, type WattServer } from '../api/http.ts';
import { WattClient } from '../mcp/client.ts';
import { resetModelCache, toolHost, TOOLS } from '../mcp/tools.ts';
import { buildRoutes } from '../api/routes.ts';
import { buildOutputRoutes } from './routes.ts';
import {
  apiKeyFor,
  dbContext,
  outputsFixture,
  seedWallet,
  skipReason,
  TEST_IP_SALT,
  topUp,
  type Fixture,
  type ScreenerHarness,
} from './testing/fixture.ts';
import type { ScriptedModelProvider } from './testing/provider.ts';
import type { MemoryObjectStore } from './store.ts';

const skip = skipReason();
const AT = '2026-11-27T14:02:14.000Z';

let fixture: Fixture;

before(async () => {
  if (skip) return;
  fixture = await outputsFixture('mcp');
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

type Wired = {
  readonly host: ReturnType<typeof toolHost>;
  readonly server: WattServer;
  readonly screening: ScreenerHarness;
  readonly provider: ScriptedModelProvider;
  readonly store: MemoryObjectStore;
  readonly stop: () => Promise<void>;
};

/**
 * The MCP tool host, over the output server, over a real database.
 *
 * Nothing is stubbed between the two: the client speaks HTTP to a listening socket, and
 * the key it holds is a real `api_keys` row with `outputs:write`.
 */
async function wire(
  options: Parameters<typeof dbContext>[1] = {},
): Promise<Wired> {
  const { walletId } = await seedWallet(fixture);
  await topUp(fixture, 10_000_000, AT, walletId);
  const { secret } = await apiKeyFor(fixture, walletId);

  const built = dbContext(fixture, options);
  /* The account routes are mounted alongside the output routes. The MCP tool reads its
   * budget from `GET /v1/me` before it spends anything (`src/mcp/budget.ts`), so a
   * server carrying only this directory's routes would fail the tool with `not_found`
   * before it reached the output handler.
   *
   * Composing them also shows that the two route sets do not collide: `/v1/me` and
   * `/v1/balance` on one side, `/v1/models` and `/v1/outputs` on the other. */
  const server = createWattServer({
    // `buildRoutes` composes the output routes itself, so the fixture's context is
    // passed through `outputs`. Spreading the routes in as well would mount every
    // output route twice.
    routes: buildRoutes({
      pool: fixture.pool,
      auth: { ipSalt: TEST_IP_SALT },
      outputs: built.ctx,
      now: () => new Date(built.ctx.clock.nowIso()),
    }),
    now: () => new Date(built.ctx.clock.nowIso()),
    log: () => undefined,
  });
  const port = await server.listen(0);

  resetModelCache();
  const client = new WattClient({
    baseUrl: `http://127.0.0.1:${String(port)}`,
    apiKey: secret,
    sessionToken: null,
    timeoutMs: 10_000,
  });

  const host = toolHost({
    client,
    preflight: 'cap',
    signer: null,
    x402MaxPriceUc: null,
    now: () => new Date(built.ctx.clock.nowIso()),
  });

  return {
    host,
    server,
    screening: built.screening,
    provider: built.provider,
    store: built.store,
    stop: () => server.close(),
  };
}

describe('G-22: the MCP output tool reaches this handler', { skip }, () => {
  test('the tool declares the contract operation this directory serves', () => {
    /* The static half. One tool, one operation, and the operation is the one
     * `routes.ts` mounts, so a tool pointed at a second path fails here before any
     * socket is opened. */
    const makeOutput = TOOLS.filter((tool) => tool.operationId === 'createOutput');
    assert.equal(makeOutput.length, 1, 'exactly one tool creates an output');
    assert.equal(makeOutput[0]?.name, 'watt_make_output');
    assert.deepEqual(makeOutput[0]?.scopes, ['outputs:write']);

    const operation = operations().find((op) => op.operationId === 'createOutput');
    assert.ok(operation !== undefined, 'the contract declares createOutput');
    assert.equal(operation.method, 'post');
    assert.equal(operation.path, '/v1/outputs');
  });

  test('a tool call produces an output, and both gates run on the server', async () => {
    const wired = await wire();
    try {
      const callsBefore = wired.screening.calls.length;

      const result = await wired.host.call('watt_make_output', {
        model: 'picture-wide',
        prompt: 'a harbour at dawn',
      });

      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
      /* `structuredContent` is the `Output` body flattened, with the gateway's own
       * fields beside it: `paid_with`, `idempotency_key`, `spent_today_uc`. The tool
       * relays this directory's body rather than composing one of its own. */
      const output = result.structuredContent ?? {};
      assert.equal(output['state'], 'ready');
      assert.equal(output['charged_uc'], 3000);
      assert.equal(output['quoted_uc'], 3000);
      assert.equal(output['model'], 'picture-wide');
      assert.equal(output['paid_with'], 'account');

      /* These are counted inside the server's screener, so a tool reaching outputs by
       * any other route would show up as an output with no screening behind it. */
      assert.deepEqual(
        wired.screening.calls.slice(callsBefore),
        [
          { gate: 'prompt', modality: 'image' },
          { gate: 'result', modality: 'image' },
        ],
        'the tool call went through the prompt gate and the result gate, in that order',
      );
      assert.equal(wired.provider.calls.length, 1);
    } finally {
      await wired.stop();
    }
  });

  test('a prompt the gate refuses is refused through the tool and costs nothing', async () => {
    const wired = await wire();
    try {
      wired.screening.provider.script({ scores: { csam: 950 } });

      const result = await wired.host.call('watt_make_output', {
        model: 'picture-wide',
        prompt: 'anything at all',
      });

      assert.equal(result.isError, true);
      const error = result.structuredContent?.['error'] as { code?: string } | undefined;
      assert.equal(error?.code, 'prompt_rejected');
      assert.equal(result.structuredContent?.['charged_uc'], 0);
      assert.equal(wired.provider.calls.length, 0, 'nothing was generated');
    } finally {
      await wired.stop();
    }
  });

  test('a result the gate refuses is refused through the tool and refunded', async () => {
    const wired = await wire();
    try {
      wired.screening.provider.script({ scores: {} }, { scores: { gore: 900 } });

      const result = await wired.host.call('watt_make_output', {
        model: 'picture-wide',
        prompt: 'a harbour at dawn',
      });

      assert.equal(result.isError, true);
      const error = result.structuredContent?.['error'] as
        | { code?: string; details?: Record<string, unknown> }
        | undefined;
      assert.equal(error?.code, 'output_blocked');

      const outputId = String(error?.details?.['output_id']);
      const row = await fixture.pool.one(
        'SELECT state, charged_uc, refunded_uc, storage_key FROM outputs WHERE id = $1',
        [outputId],
      );
      assert.equal(row?.['state'], 'blocked');
      assert.equal(Number(row?.['refunded_uc']), Number(row?.['charged_uc']));
      assert.equal(row?.['storage_key'], null);
      assert.equal(wired.store.size, 0, 'no bytes reached the store on the MCP path either');
    } finally {
      await wired.stop();
    }
  });

  test('the tool prices against the model registry this directory serves', async () => {
    /* The MCP layer prices an output client-side before sending it
     * (`src/mcp/quote.ts`), reading `GET /v1/models`. That route is served here, so
     * the price the agent is quoted and the price the server charges come from one
     * registry. */
    const wired = await wire();
    try {
      const result = await wired.host.call('watt_list_models', {});
      assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
      const models = (result.structuredContent?.['data'] ?? []) as {
        slug?: string;
        price_uc_per_unit?: number;
      }[];
      const wide = models.find((model) => model.slug === 'picture-wide');
      assert.equal(wide?.price_uc_per_unit, 3000);
      // The provider cost is not in the response. The public books publish it; a tool
      // an agent calls does not.
      assert.equal(JSON.stringify(models).includes('provider_cost'), false);
      assert.equal(JSON.stringify(models).includes('provider_model_ref'), false);
    } finally {
      await wired.stop();
    }
  });

  test('a key without outputs:write cannot make an output through the tool', async () => {
    const { walletId } = await seedWallet(fixture);
    await topUp(fixture, 10_000_000, AT, walletId);
    const { secret } = await apiKeyFor(fixture, walletId, { scopes: ['outputs:read'] });

    const built = dbContext(fixture);
    const server = createWattServer({
      routes: [
        ...buildRoutes({ pool: fixture.pool, auth: { ipSalt: TEST_IP_SALT } }),
        ...buildOutputRoutes(built.ctx),
      ],
      log: () => undefined,
    });
    const port = await server.listen(0);
    try {
      resetModelCache();
      const host = toolHost({
        client: new WattClient({
          baseUrl: `http://127.0.0.1:${String(port)}`,
          apiKey: secret,
          sessionToken: null,
          timeoutMs: 10_000,
        }),
        preflight: 'cap',
        signer: null,
        x402MaxPriceUc: null,
        now: () => new Date(built.ctx.clock.nowIso()),
      });

      const result = await host.call('watt_make_output', {
        model: 'picture-wide',
        prompt: 'a harbour',
      });
      assert.equal(result.isError, true);
      const error = result.structuredContent?.['error'] as { code?: string } | undefined;
      // The scope check is the server's, so the tool inherits it rather than
      // re-implementing it.
      assert.equal(error?.code, 'api_key_scope_insufficient');
    } finally {
      await server.close();
    }
  });
});

describe('G-22: the open-endpoint probe against the MCP surface', { skip }, () => {
  test('the gateway relays the refusal of this route rather than answering for it', async () => {
    /* The second half of G-22: "the open-endpoint probe runs against the MCP surface
     * too". The surface is the gateway's `/v1/**` pass-through, and the property is
     * that it relays. A proxy that answered a `POST /v1/outputs` itself, or attached
     * its own credential to an anonymous one, would be a second code path.
     *
     * Run with a plain client rather than the gateway process, because the gateway's
     * `server.test.ts` already proves that the pass-through injects nothing. This test
     * adds the server side: the relayed response is a `402` with a price, which holds
     * only if this handler answers an anonymous call that way. */
    const built = dbContext(fixture);
    const server = createWattServer({ routes: buildOutputRoutes(built.ctx), log: () => undefined });
    const port = await server.listen(0);
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/v1/outputs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'picture-wide', prompt: 'a harbour' }),
      });
      assert.equal(response.status, 402);
      const body = (await response.json()) as { error?: { code?: string } };
      assert.equal(body.error?.code, 'payment_required');
    } finally {
      await server.close();
    }
  });
});
