/**
 * The gateway: the MCP endpoint, the configuration it refuses to start with, and the
 * conformance suite pointed at its own port.
 *
 * `test/harness/conformance.ts` checks that every declared operation answers, that every
 * body (error bodies included) matches its declared schema, that `X-Request-Id` is on
 * every response, that every status is one the contract declares, that money fields are
 * integers, and that an idempotent replay returns the first body byte-for-byte with
 * `Idempotent-Replay: true`.
 *
 * Running it against the gateway proves the gateway relays the contract without
 * corrupting it. A proxy that re-serialised a JSON body, dropped a header, normalised a
 * number or attached its own credential would fail.
 */

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { formatReport, runConformance } from '../../test/harness/conformance.ts';
import { SCENARIO_IDS, startMock, type MockServer } from '../../test/harness/mock.ts';

import { loadConfig } from './config.ts';
import { textOf, type ToolResult } from './protocol.ts';
import { startGateway, type Gateway } from './server.ts';
import { resetModelCache, TOOLS } from './tools.ts';
import { staticSigner } from './x402.ts';

function configFor(mock: MockServer, over: Record<string, string | undefined> = {}) {
  return loadConfig({
    WATT_API_URL: mock.url,
    WATT_API_KEY: mock.apiKey,
    WATT_MCP_HOST: '127.0.0.1',
    WATT_MCP_PORT: '0',
    WATT_PREFLIGHT: 'off',
    ...over,
  });
}

async function rpc(
  gateway: Gateway,
  method: string,
  params?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(`${gateway.url}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }),
  });
  const text = await response.text();
  return { status: response.status, body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>) };
}

describe('the configuration the gateway refuses to start with', () => {
  it('refuses a non-loopback bind without a gateway token', () => {
    // This process holds a credential that can spend money. An unauthenticated listener
    // on 0.0.0.0 would let anyone on the network spend from it.
    assert.throws(
      () => loadConfig({ WATT_MCP_HOST: '0.0.0.0', WATT_API_KEY: 'wk_x' }),
      /WATT_MCP_TOKEN/,
    );
  });

  it('allows a non-loopback bind once there is a token', () => {
    const config = loadConfig({ WATT_MCP_HOST: '0.0.0.0', WATT_MCP_TOKEN: 'secret-enough' });
    assert.equal(config.host, '0.0.0.0');
    assert.equal(config.gatewayToken, 'secret-enough');
  });

  it('binds loopback by default', () => {
    assert.equal(loadConfig({}).host, '127.0.0.1');
  });

  it('refuses a session token in the API key variable', () => {
    // The two are not interchangeable and only a key is capped. Treating a session
    // token as a key would hand an agent an uncapped credential.
    assert.throws(() => loadConfig({ WATT_API_KEY: 'sess_abc' }), /must begin "wk_"/);
  });

  it('refuses a preflight mode it does not have', () => {
    assert.throws(() => loadConfig({ WATT_PREFLIGHT: 'maybe' }), /WATT_PREFLIGHT/);
  });

  it('refuses a port that is not an integer', () => {
    assert.throws(() => loadConfig({ WATT_MCP_PORT: '87.5' }), /WATT_MCP_PORT/);
  });
});

describe('the MCP endpoint', () => {
  let mock: MockServer;
  let gateway: Gateway;

  before(async () => {
    resetModelCache();
    mock = await startMock();
    gateway = await startGateway({ config: configFor(mock), signer: staticSigner('paid') });
  });

  after(async () => {
    await gateway.stop();
    await mock.stop();
  });

  it('completes the handshake', async () => {
    const { status, body } = await rpc(gateway, 'initialize', { protocolVersion: '2025-06-18' });
    assert.equal(status, 200);
    const result = body['result'] as Record<string, unknown>;
    assert.equal(result['protocolVersion'], '2025-06-18');
    assert.equal((result['serverInfo'] as { name: string }).name, 'watt-mcp');
    assert.match(result['instructions'] as string, /spend_cap_exceeded/);
  });

  it('lists the tools', async () => {
    const { body } = await rpc(gateway, 'tools/list');
    const tools = (body['result'] as { tools: Array<{ name: string }> }).tools;
    assert.equal(tools.length, TOOLS.length);
    assert.ok(tools.some((t) => t.name === 'watt_make_output'));
    assert.ok(!tools.some((t) => t.name.includes('payout')), 'no payout tool, ever');
    assert.ok(!tools.some((t) => /create_key|disable_key|enable_key/.test(t.name)), 'no key management');
  });

  it('calls a tool', async () => {
    const { body } = await rpc(gateway, 'tools/call', { name: 'watt_balance', arguments: {} });
    const result = body['result'] as ToolResult;
    assert.notEqual(result.isError, true);
    assert.match(textOf(result), /balance: \$/);
  });

  it('answers a notification with 202 and no body', async () => {
    const response = await fetch(`${gateway.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(response.status, 202);
    assert.equal(await response.text(), '');
  });

  it('handles a batch, dropping the notifications from the reply', async () => {
    const response = await fetch(`${gateway.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 1, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 2, method: 'ping' },
      ]),
    });
    const body = (await response.json()) as Array<{ id: number }>;
    assert.equal(body.length, 2);
    assert.deepEqual(
      body.map((r) => r.id),
      [1, 2],
    );
  });

  it('refuses a body that is not JSON with a parse error', async () => {
    const response = await fetch(`${gateway.url}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { code: number } };
    assert.equal(body.error.code, -32700);
  });

  it('answers a GET by saying it is POST-only', async () => {
    const response = await fetch(`${gateway.url}/mcp`);
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
  });

  it('reports its own health outside the contract’s namespace', async () => {
    const response = await fetch(`${gateway.url}/healthz`);
    assert.equal(response.status, 200);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body['gateway'], 'ok');
    assert.equal(body['tools'], TOOLS.length);
    assert.equal(body['credential'], 'key');
    // `/v1/health` is the API's and is proxied; `/healthz` is the gateway's. Serving the
    // gateway's liveness at a contract path would make the two indistinguishable.
    assert.equal(body['x402_signer'], 'static');
  });

  it('answers 404 in the product’s error envelope for anything it does not serve', async () => {
    const response = await fetch(`${gateway.url}/nope`);
    assert.equal(response.status, 404);
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'not_found');
  });
});

describe('the gateway token', () => {
  let mock: MockServer;
  let gateway: Gateway;

  before(async () => {
    resetModelCache();
    mock = await startMock();
    gateway = await startGateway({ config: configFor(mock, { WATT_MCP_TOKEN: 'let-me-in-please' }) });
  });

  after(async () => {
    await gateway.stop();
    await mock.stop();
  });

  it('refuses an unauthenticated MCP call', async () => {
    const { status } = await rpc(gateway, 'tools/list');
    assert.equal(status, 401);
  });

  it('accepts the correct token', async () => {
    const { status } = await rpc(gateway, 'tools/list', undefined, {
      authorization: 'Bearer let-me-in-please',
    });
    assert.equal(status, 200);
  });

  it('refuses a token that differs slightly', async () => {
    const { status } = await rpc(gateway, 'tools/list', undefined, {
      authorization: 'Bearer let-me-in-pleasX',
    });
    assert.equal(status, 401);
  });
});

describe('the contract pass-through', () => {
  let mock: MockServer;
  let gateway: Gateway;

  before(async () => {
    resetModelCache();
    mock = await startMock();
    gateway = await startGateway({ config: configFor(mock) });
  });

  after(async () => {
    await gateway.stop();
    await mock.stop();
  });

  it('relays a read unchanged, byte for byte', async () => {
    const direct = await fetch(`${mock.url}/v1/machines`, {
      headers: { authorization: `Bearer ${mock.apiKey}` },
    });
    const through = await fetch(`${gateway.url}/v1/machines`, {
      headers: { authorization: `Bearer ${mock.apiKey}` },
    });
    assert.equal(through.status, direct.status);
    assert.equal(await through.text(), await direct.text());
    assert.ok(through.headers.get('x-request-id') !== null);
  });

  it('injects no credential of its own', async () => {
    // The gateway holds an API key. If the proxy attached it, any local process could
    // spend that key's budget through this port.
    const response = await fetch(`${gateway.url}/v1/balance`);
    assert.equal(response.status, 401);
    const body = (await response.json()) as { error: { code: string; details: Record<string, unknown> } };
    assert.equal(body.error.code, 'unauthenticated');
    // `credentials`, not `accepts`: the latter is the x402 challenge's and holds objects.
    assert.deepEqual(body.error.details['credentials'], ['session', 'api_key', 'x402']);
    assert.equal(body.error.details['accepts'], undefined);
  });

  it('relays the x402 challenge, so an unpaid output request is never served', async () => {
    const response = await fetch(`${gateway.url}/v1/outputs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': 'through-the-proxy-1' },
      body: JSON.stringify({ model: 'picture-wide', prompt: 'a lighthouse' }),
    });
    assert.equal(response.status, 402);
    assert.equal(response.headers.get('www-authenticate'), 'X-Payment realm="watt", scheme="exact"');
    const body = (await response.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'payment_required');
  });

  it('relays an idempotent replay with its header and its exact bytes', async () => {
    const send = (): Promise<Response> =>
      fetch(`${gateway.url}/v1/ssh-keys`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${mock.apiKey}`,
          'idempotency-key': 'replay-through-the-proxy',
        },
        body: JSON.stringify({ label: 'laptop', public_key: 'ssh-ed25519 AAAA laptop' }),
      });

    const first = await send();
    const firstText = await first.text();
    const second = await send();
    assert.equal(second.status, first.status);
    assert.equal(await second.text(), firstText);
    assert.equal(second.headers.get('idempotent-replay'), 'true');
  });

  it('can be turned off', async () => {
    const closed = await startGateway({ config: configFor(mock, { WATT_PROXY_CONTRACT: 'off' }) });
    try {
      const response = await fetch(`${closed.url}/v1/machines`);
      assert.equal(response.status, 404);
    } finally {
      await closed.stop();
    }
  });
});

describe('the conformance suite, pointed at the gateway', () => {
  let mock: MockServer;
  let gateway: Gateway;

  before(async () => {
    resetModelCache();
    mock = await startMock();
    gateway = await startGateway({ config: configFor(mock) });
  });

  after(async () => {
    await gateway.stop();
    await mock.stop();
  });

  it('passes against the gateway, mutations included', async () => {
    const report = await runConformance({
      baseUrl: gateway.url,
      sessionToken: mock.sessionToken,
      apiKey: mock.apiKey,
      // Without these, `logout` is skipped rather than revoking the token the rest of
      // the run is holding. Supplying them makes the run cover all 64 operations. The
      // revocation travels through the pass-through, so a proxy that cached a response
      // or reused a connection's credential would leave the revoked token working.
      disposableSessionTokens: mock.disposableSessionTokens,
      allowMutations: true,
    });
    assert.deepEqual(report.failures, [], formatReport(report));
    assert.equal(report.passed, report.checked);
    assert.equal(report.checked, 66, `only ${report.checked} operations were checked`);
    assert.deepEqual(report.skipped, []);
  });

  it('relays a revocation, so a token revoked through the proxy stops working', async () => {
    // A proxy could relay the logout and keep serving the old token. That would
    // invalidate the conformance run above, which relies on revocation taking effect.
    const burn = mock.disposableSessionTokens[1]!;
    const before = await fetch(`${gateway.url}/v1/me`, {
      headers: { authorization: `Bearer ${burn}` },
    });
    assert.equal(before.status, 200, 'the disposable token starts out working');

    const out = await fetch(`${gateway.url}/v1/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${burn}` },
    });
    assert.equal(out.status, 204);

    const after = await fetch(`${gateway.url}/v1/me`, {
      headers: { authorization: `Bearer ${burn}` },
    });
    assert.equal(after.status, 401, 'the token must be dead on the far side of the proxy too');
  });

  it('keeps the product promises through the proxy when promises are required', async () => {
    // With `requirePromises`, the conformance runner fails on an unchecked promise
    // instead of skipping it. These three concern money, and each needs a resource the
    // suite cannot create from outside (it cannot make a provider fail to answer), so
    // the mock serves them as scenario ids.
    const report = await runConformance({
      baseUrl: gateway.url,
      sessionToken: mock.sessionToken,
      apiKey: mock.apiKey,
      disposableSessionTokens: mock.disposableSessionTokens,
      allowMutations: true,
      requirePromises: true,
      scenarios: {
        neverStartedInstanceId: SCENARIO_IDS.neverStartedInstance,
        failedOutputId: SCENARIO_IDS.failedOutput,
      },
      pathValues: {
        instance_id: SCENARIO_IDS.neverStartedInstance,
        output_id: SCENARIO_IDS.failedOutput,
      },
    });
    assert.deepEqual(report.failures, [], formatReport(report));

    // Checked by name, so a failure says which promise broke.
    const promises = new Map((report.promises ?? []).map((p) => [p.promise, p]));
    for (const promise of [
      'A non-integer in a money field is refused, never rounded',
      'A machine that never answered was charged nothing',
      'A failed output left the user whole',
    ]) {
      assert.equal(promises.get(promise)?.status, 'kept', `${promise}: ${formatReport(report)}`);
    }
  });

  it('reaches the same verdict as it does against the upstream directly', async () => {
    // A transparent gateway gives an identical report. Any difference means the gateway
    // is adding behaviour.
    const direct = await runConformance({
      baseUrl: mock.url,
      sessionToken: mock.sessionToken,
      apiKey: mock.apiKey,
      disposableSessionTokens: mock.disposableSessionTokens,
      allowMutations: true,
    });
    const through = await runConformance({
      baseUrl: gateway.url,
      sessionToken: mock.sessionToken,
      apiKey: mock.apiKey,
      disposableSessionTokens: mock.disposableSessionTokens,
      allowMutations: true,
    });
    assert.deepEqual(direct.failures, [], formatReport(direct));
    assert.deepEqual(through.failures, [], formatReport(through));
    assert.equal(through.checked, direct.checked);
    assert.equal(through.passed, direct.passed);
  });
});
