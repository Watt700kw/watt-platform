/**
 * The mock and the conformance suite, checking each other.
 *
 * Both are generated from `spec/openapi.yaml`, so running the suite against the mock
 * proves three things at once: the mock answers as the contract says, the suite can read
 * the contract, and the contract is self-consistent — every response schema has a value
 * that satisfies it, and no two codes use one field name for two types.
 *
 * Because that is a closed loop, the second half of this file breaks the mock on purpose
 * and asserts that the suite catches each break.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startMock, sample, SCENARIO_IDS, type MockServer } from './mock.ts';
import { runConformance, formatReport, DESTROYS_PRESENTING_CREDENTIAL } from './conformance.ts';
import { contract, operations, operation, schema, match } from './contract.ts';
import { isValid, explain, validate } from './jsonschema.ts';

async function withMock<T>(fn: (mock: MockServer) => Promise<T>): Promise<T> {
  const mock = await startMock();
  try {
    return await fn(mock);
  } finally {
    await mock.stop();
  }
}

describe('the contract loads as data', () => {
  test('66 operations over 56 paths', () => {
    const ops = operations();
    assert.equal(ops.length, 66);
    assert.equal(Object.keys(contract().paths).length, 56);
  });

  test('every operation has a unique operationId', () => {
    const ids = operations().map((o) => o.operationId);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.includes('undefined'), false, 'every operation declares an operationId');
  });

  test('every operation declares at least one 2xx and one 4xx or 5xx', () => {
    for (const op of operations()) {
      const codes = Object.keys(op.responses);
      assert.ok(codes.some((c) => c.startsWith('2')), `${op.operationId} has no 2xx`);
      assert.ok(
        codes.some((c) => c.startsWith('4') || c.startsWith('5')),
        `${op.operationId} has no failure response`,
      );
    }
  });

  test('the fourteen operations that need an idempotency key are the ones that move money', () => {
    // Or that make something which must exist once: a host, a host token, a payout request.
    const needKey = operations().filter((o) => o.requiresIdempotencyKey).map((o) => o.operationId);
    assert.deepEqual(needKey.sort(), [
      'createApiKey',
      'createHost',
      'createHostPayoutRequest',
      'createHostToken',
      'createInstance',
      'createOutput',
      'createPayout',
      'createSshKey',
      'createTopupIntent',
      'disableApiKey',
      'enableApiKey',
      'stopInstance',
      'submitTopupAuthorization',
      'updateApiKey',
    ]);
  });

  test('the eleven mutating operations without one are naturally idempotent or single-use', () => {
    // The host agent's three carry their own sequence number instead: `spec/errors.md` §5.
    const mutating = operations().filter((o) => ['post', 'patch', 'delete'].includes(o.method));
    const without = mutating.filter((o) => !o.requiresIdempotencyKey).map((o) => o.operationId);
    assert.deepEqual(without.sort(), [
      'createAuthNonce',
      'deleteApiKey',
      'deleteSshKey',
      'drainHostMachine',
      'logout',
      'registerHostMachine',
      'reportHostJobEvent',
      'resumeHostMachine',
      'revokeHostToken',
      'sendHostHeartbeat',
      'verifyAuthSignature',
    ]);
  });

  test('path matching prefers a literal segment over a template', () => {
    assert.equal(match('POST', '/v1/keys/key_01JDPQ7W8Z4X0V9M3K2YT6B5AC/disable')?.operation.operationId, 'disableApiKey');
    assert.equal(match('GET', '/v1/keys/key_01JDPQ7W8Z4X0V9M3K2YT6B5AC')?.operation.operationId, 'getApiKey');
    assert.equal(match('GET', '/v1/nope'), null);
    assert.equal(match('DELETE', '/v1/balance'), null, 'the path exists but not for this method');
  });

  test('the public operations are the ones the landing page needs and nothing else', () => {
    const publicIds = operations().filter((o) => o.public).map((o) => o.operationId).sort();
    // Prices, the meter, the seals and the books. No operation that touches a wallet.
    assert.ok(publicIds.includes('listMachineClasses'));
    assert.ok(publicIds.includes('listModels'));
    assert.ok(publicIds.includes('getBooksSummary'));
    assert.ok(publicIds.includes('getPublicMeter'));
    assert.equal(publicIds.includes('getBalance'), false);
    assert.equal(publicIds.includes('createPayout'), false);
    assert.equal(publicIds.includes('listReceipts'), false, 'your own receipts are yours');
  });
});

describe('every response schema has a value that satisfies it', () => {
  // If this fails, the contract declares a shape nothing can fulfil, which no amount of
  // linting would tell us.
  for (const op of operations()) {
    for (const [status, response] of Object.entries(op.responses)) {
      const responseSchema = response.schema;
      if (responseSchema == null) continue;
      test(`${op.operationId} ${status}`, () => {
        const value = sample(responseSchema);
        const violations = validate(value, responseSchema, { root: contract() });
        assert.deepEqual(violations, [], `${op.operationId} ${status}: ${explain(violations)}`);
      });
    }
  }
});

describe('the mock answers as the contract says', () => {
  test('all 66 operations conform, with mutations and idempotency exercised', async () => {
    await withMock(async (mock) => {
      const report = await runConformance({
        baseUrl: mock.url,
        sessionToken: mock.sessionToken,
        apiKey: mock.apiKey,
        // Without these, `logout` is skipped rather than revoking the token the rest of
        // the run is holding. The mock mints them because only a server can.
        disposableSessionTokens: mock.disposableSessionTokens,
        allowMutations: true,
      });
      assert.deepEqual(report.failures, [], formatReport(report));
      assert.equal(report.checked, 66);
      assert.equal(report.passed, 66);
      assert.equal(report.skipped.length, 0);
    });
  });

  test('logout revokes the token it is given', async () => {
    await withMock(async (mock) => {
      const burn = mock.disposableSessionTokens[0] as string;
      const before = await fetch(`${mock.url}/v1/me`, {
        headers: { authorization: `Bearer ${burn}` },
      });
      assert.equal(before.status, 200, 'the disposable token starts out working');

      const out = await fetch(`${mock.url}/v1/auth/logout`, {
        method: 'POST',
        headers: { authorization: `Bearer ${burn}` },
      });
      assert.equal(out.status, 204);

      const after = await fetch(`${mock.url}/v1/me`, {
        headers: { authorization: `Bearer ${burn}` },
      });
      assert.equal(after.status, 401);
      const body = (await after.json()) as { error?: { code?: string } };
      assert.equal(body.error?.code, 'session_revoked');

      // "Other sessions are untouched", in the contract's words.
      const other = await fetch(`${mock.url}/v1/me`, {
        headers: { authorization: `Bearer ${mock.sessionToken}` },
      });
      assert.equal(other.status, 200, 'the shared session must be untouched');
    });
  });

  test('burning the shared token fails every later call that presents it', async () => {
    /*
     * The negative test for the disposable token. Handing the suite its own shared token
     * as the disposable one revokes it at logout, and the key routes that run afterwards
     * fail: four "no Idempotency-Key returned 401, expected 400" and four "a replay
     * returned a different body". That shows the ordinary run above passes because the
     * shared token survives, not vacuously.
     */
    await withMock(async (mock) => {
      const report = await runConformance({
        baseUrl: mock.url,
        sessionToken: mock.sessionToken,
        apiKey: mock.apiKey,
        disposableSessionTokens: [mock.sessionToken],
        allowMutations: true,
      });
      assert.ok(report.failures.length >= 8, `expected at least eight failures, got ${report.failures.length}`);
      const checks = new Set(report.failures.map((f) => f.check));
      assert.ok(checks.has('idempotency'), formatReport(report));
      assert.ok(checks.has('idempotent-replay'), formatReport(report));
      assert.ok(
        report.failures.some((f) => f.detail.includes('401, expected 400')),
        'the key routes answer 401 once the shared token is revoked',
      );
    });
  });

  test('without a disposable token, logout is skipped and nothing after it fails', async () => {
    // A skip with a reason does not depend on the order of operations in the contract.
    await withMock(async (mock) => {
      const report = await runConformance({
        baseUrl: mock.url,
        sessionToken: mock.sessionToken,
        apiKey: mock.apiKey,
        allowMutations: true,
      });
      assert.deepEqual(report.failures, [], formatReport(report));
      assert.equal(report.checked, 65);
      assert.deepEqual(
        report.skipped.map((s) => s.operationId),
        ['logout'],
      );
      assert.match(report.skipped[0]?.reason ?? '', /revokes the credential presenting it/);
      assert.match(report.skipped[0]?.reason ?? '', /disposableSessionTokens/);
    });
  });

  test('the list of credential-destroying operations is checked against the contract', () => {
    // A new operation that destroys its credential fails here until it is listed.
    const suspects = operations()
      .filter((op) => /revok\w*\s+(the\s+)?presenting/i.test(JSON.stringify(op.raw)))
      .map((op) => op.operationId);
    assert.deepEqual(
      suspects.filter((id) => !DESTROYS_PRESENTING_CREDENTIAL.includes(id)),
      [],
      'an operation revokes the presenting credential and the suite does not know',
    );
    assert.deepEqual(suspects, ['logout'], 'and today there is exactly one');

    // One token is enough per operation only while none of them also requires an
    // idempotency key: a key would mean a no-key probe, a call and a replay, three
    // credentials for one operation.
    for (const id of DESTROYS_PRESENTING_CREDENTIAL) {
      const op = operations().find((o) => o.operationId === id);
      assert.equal(
        op?.requiresIdempotencyKey,
        false,
        `${id} needs a key as well, so one disposable token per operation is not enough`,
      );
    }
  });

  test('mutations are skipped unless asked for, so this cannot spend money by accident', async () => {
    await withMock(async (mock) => {
      const report = await runConformance({ baseUrl: mock.url, sessionToken: mock.sessionToken });
      assert.ok(report.skipped.length > 0);
      assert.ok(
        report.skipped.every((s) => s.reason.includes('mutating') || s.reason.includes('credential')),
      );
      assert.deepEqual(report.failures, [], formatReport(report));
    });
  });

  test('the public operations work with no credential at all', async () => {
    await withMock(async (mock) => {
      for (const path of ['/v1/machines', '/v1/models', '/v1/public/books/summary', '/v1/public/meter']) {
        const res = await fetch(`${mock.url}${path}`);
        assert.equal(res.status, 200, path);
        assert.ok(res.headers.get('x-request-id'), `${path} has no X-Request-Id`);
      }
    });
  });

  test('a protected operation refuses an anonymous call', async () => {
    await withMock(async (mock) => {
      const res = await fetch(`${mock.url}/v1/balance`);
      assert.equal(res.status, 401);
      const body = (await res.json()) as { error: { code: string; details: Record<string, unknown> } };
      assert.equal(body.error.code, 'unauthenticated');
    // The field is `credentials`, not `accepts`.
      assert.ok(Array.isArray(body.error.details['credentials']));
      assert.equal('accepts' in body.error.details, false);
      assert.ok(isValid(body, schema('Error'), { root: contract() }));
    });
  });

  test('an unauthenticated output request gets the x402 challenge, not a 401', async () => {
    await withMock(async (mock) => {
      const res = await fetch(`${mock.url}/v1/outputs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'x402-probe-0001' },
        body: JSON.stringify({ model: 'picture-wide', prompt: 'a kettle' }),
      });
      assert.equal(res.status, 402);
      assert.match(res.headers.get('www-authenticate') ?? '', /X-Payment/);
      const body = (await res.json()) as { error: { code: string; details: { accepts: unknown[] } } };
      assert.equal(body.error.code, 'payment_required');
      assert.ok(Array.isArray(body.error.details.accepts));
      assert.equal(typeof body.error.details.accepts[0], 'object', 'accepts holds objects, not names');
      assert.ok(isValid(body, schema('Error'), { root: contract() }));
    });
  });

  test('an API key cannot create a key or request a payout', async () => {
    await withMock(async (mock) => {
      for (const path of ['/v1/keys', '/v1/payouts']) {
        const res = await fetch(`${mock.url}${path}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${mock.apiKey}`,
            'content-type': 'application/json',
            'idempotency-key': `key-limit-${path.replace(/\W/g, '')}`,
          },
          body: '{}',
        });
        assert.equal(res.status, 403, path);
        const body = (await res.json()) as {
          error: { code: string; details: Record<string, unknown> };
        };
        assert.equal(body.error.code, 'session_required', path);
        assert.equal(body.error.details['required_scope'], undefined, path);
      }
    });
  });

  /**
   * The read operations on payouts and top-up intents are refused to an API key as well
   * as the mutating ones. A mock more permissive than the server would let an integrator
   * test against behaviour the server refuses.
   */
  test('and it cannot read payouts or a top-up intent either', async () => {
    await withMock(async (mock) => {
      const paths = ['/v1/payouts', '/v1/payouts/payout_x', '/v1/topups/intents/topup_x'];
      for (const path of paths) {
        const res = await fetch(`${mock.url}${path}`, {
          headers: { authorization: `Bearer ${mock.apiKey}` },
        });
        assert.equal(res.status, 403, path);
        const body = (await res.json()) as { error: { code: string } };
        assert.equal(body.error.code, 'session_required', path);
      }
    });
  });

  test('a missing idempotency key is refused with the right code', async () => {
    await withMock(async (mock) => {
      const res = await fetch(`${mock.url}/v1/instances`, {
        method: 'POST',
        headers: { authorization: `Bearer ${mock.sessionToken}`, 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 400);
      assert.equal(((await res.json()) as { error: { code: string } }).error.code, 'idempotency_key_required');
    });
  });

  test('a replay returns the first body byte-for-byte', async () => {
    await withMock(async (mock) => {
      const send = () =>
        fetch(`${mock.url}/v1/instances`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${mock.sessionToken}`,
            'content-type': 'application/json',
            'idempotency-key': 'replay-proof-000001',
          },
          body: JSON.stringify({ machine_class: 'rtx4090-24', ssh_key_ids: ['ssh_01JDPQ7W8Z4X0V9M3K2YT6B5AC'] }),
        });

      const first = await send();
      const firstText = await first.text();
      const second = await send();
      const secondText = await second.text();

      assert.equal(second.status, first.status);
      assert.equal(secondText, firstText, 'spec/ledger.md §6.4 requires byte-for-byte');
      assert.equal(second.headers.get('idempotent-replay'), 'true');
      assert.equal(first.headers.get('idempotent-replay'), null, 'only the replay says so');
    });
  });

  test('an unknown path is 404 and a wrong method is 405', async () => {
    await withMock(async (mock) => {
      const missing = await fetch(`${mock.url}/v1/nope`);
      assert.equal(missing.status, 404);
      const wrong = await fetch(`${mock.url}/v1/balance`, { method: 'DELETE' });
      assert.equal(wrong.status, 405);
      assert.equal(((await wrong.json()) as { error: { code: string } }).error.code, 'method_not_allowed');
    });
  });
});

describe('the suite catches a server that lies', () => {
  /** A server that answers every request with whatever is handed to it. */
  async function brokenServer(reply: (url: string) => { status: number; body: unknown; headers?: Record<string, string> }) {
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      const { status, body, headers } = reply(req.url ?? '/');
      res.writeHead(status, { 'content-type': 'application/json', 'x-request-id': 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC', ...headers });
      res.end(body === null ? '' : JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('no address');
    return {
      url: `http://127.0.0.1:${addr.port}`,
      stop: () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))),
    };
  }

  test('a float in a money field is caught', async () => {
    const srv = await brokenServer(() => ({
      status: 200,
      body: {
        balance_uc: 2.5,
        held_uc: 0,
        available_uc: 2.5,
        refundable_uc: 0,
        granted_uc: 0,
        version: 1,
        updated_at: '2026-11-27T14:02:20.118Z',
      },
    }));
    try {
      const report = await runConformance({
        baseUrl: srv.url,
        sessionToken: 'x',
        only: ['getBalance'],
      });
      // Both the schema's `type: integer` and the explicit money check should fire.
      assert.ok(report.failures.length > 0, 'a float got past the suite');
      assert.ok(
        report.failures.some((f) => f.check === 'integer-money' || f.check === 'schema'),
        formatReport(report),
      );
    } finally {
      await srv.stop();
    }
  });

  test('a missing X-Request-Id is caught', async () => {
    const srv = await brokenServer(() => ({ status: 200, body: { data: [] }, headers: {} }));
    try {
      // The reply carries no X-Request-Id header.
      const report = await runConformance({
        baseUrl: srv.url,
        sessionToken: 'x',
        only: ['listModels'],
        fetchImpl: async (input, init) => {
          const res = await fetch(input as string, init);
          const headers = new Headers(res.headers);
          headers.delete('x-request-id');
          return new Response(await res.text(), { status: res.status, headers });
        },
      });
      assert.ok(report.failures.some((f) => f.check === 'x-request-id'), formatReport(report));
    } finally {
      await srv.stop();
    }
  });

  test('an undeclared status code is caught', async () => {
    const srv = await brokenServer(() => ({ status: 418, body: { error: 'teapot' } }));
    try {
      const report = await runConformance({ baseUrl: srv.url, only: ['listMachineClasses'] });
      assert.ok(report.failures.some((f) => f.check === 'status'), formatReport(report));
    } finally {
      await srv.stop();
    }
  });

  test('a body that does not match the schema is caught', async () => {
    const srv = await brokenServer(() => ({ status: 200, body: { machines: [] } }));
    try {
      const report = await runConformance({ baseUrl: srv.url, only: ['listMachineClasses'] });
      assert.ok(report.failures.some((f) => f.check === 'schema'), formatReport(report));
    } finally {
      await srv.stop();
    }
  });

  test('a protected endpoint that answers an anonymous call is caught', async () => {
    const srv = await brokenServer(() => ({
      status: 200,
      body: {
        balance_uc: 1,
        held_uc: 0,
        available_uc: 1,
        refundable_uc: 0,
        granted_uc: 0,
        version: 1,
        updated_at: '2026-11-27T14:02:20.118Z',
      },
    }));
    try {
      const report = await runConformance({ baseUrl: srv.url, sessionToken: 'x', only: ['getBalance'] });
      assert.ok(report.failures.some((f) => f.check === 'auth'), formatReport(report));
    } finally {
      await srv.stop();
    }
  });

  test('a body that is not JSON at all is caught', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC' });
      res.end('<html>oops</html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('no address');
    try {
      const report = await runConformance({ baseUrl: `http://127.0.0.1:${addr.port}`, only: ['listModels'] });
      assert.ok(report.failures.some((f) => f.check === 'body'), formatReport(report));
    } finally {
      await new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r())));
    }
  });
});

describe('the operation lookup is usable by an implementer', () => {
  test('createOutput is described well enough to implement', () => {
    const op = operation('createOutput');
    assert.equal(op.method, 'post');
    assert.equal(op.requiresIdempotencyKey, true);
    assert.equal(op.requestBodyRequired, true);
    assert.ok(op.public, 'x402 means it accepts no credential as well');
    // The money-relevant failures a client has to handle, all declared.
    for (const status of ['402', '422', '451', '502']) {
      assert.ok(status in op.responses, `createOutput does not declare ${status}`);
    }
  });

  test('a missing operation is an error with its name in it', () => {
    assert.throws(() => operation('doesNotExist'), /doesNotExist/);
  });
});

describe('the mock serves bodies a client can actually use', () => {
  /*
   * A body can satisfy its schema and still be unusable. Fields synthesised independently
   * can contradict each other: an x402 challenge whose three money fields describe three
   * different amounts with an expiry in the past, or a `/v1/me` body of `type: "session"`
   * that also carries an `api_key_id` and a daily cap. A client that validates the
   * challenge's expiry cannot complete the handshake against the first, and the second
   * is a credential that cannot exist.
   *
   * Both bodies come from examples on the contract. These tests assert the properties a
   * client depends on rather than the literal bodies, so an example can be improved
   * without breaking them.
   */
  test('the x402 challenge is payable: three money fields that agree, and a live expiry', async () => {
    await withMock(async (mock) => {
      const response = await fetch(`${mock.url}/v1/outputs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'conf-x402-probe' },
        body: JSON.stringify({ model_slug: 'picture-wide', prompt: 'a wide picture' }),
      });
      assert.equal(response.status, 402);

      const body = (await response.json()) as {
        error?: { details?: { accepts?: Array<Record<string, unknown>> } };
      };
      const challenge = body.error?.details?.accepts?.[0];
      assert.ok(challenge, 'the 402 must carry at least one way to pay');

      // The three money fields are the same money, read three ways.
      const amount = BigInt(String(challenge['amount']));
      const decimals = Number(challenge['amount_decimals']);
      const quoteUc = Number(challenge['quote_uc']);
      assert.equal(decimals, 6, 'USDG has six decimals');
      assert.equal(amount, 3000n, '3000 base units is 0.003 USDG');
      assert.equal(quoteUc, 3000, 'which is $0.003, which is 3_000 uc');

      // `asset` is the only one the settlement path accepts.
      assert.equal(challenge['asset'], 'USDG');
      assert.equal(challenge['scheme'], 'exact');
      assert.equal(challenge['network'], 'eip155:4663');

      // The resource is the path being paid for, not the word "example".
      assert.equal(challenge['resource'], '/v1/outputs');

      // And the expiry is in the future, which is what makes the exchange completable.
      const expires = new Date(String(challenge['expires_at'])).getTime();
      assert.ok(Number.isFinite(expires), 'expires_at must be an instant');
      assert.ok(expires > Date.now(), `expires_at is ${challenge['expires_at'] as string}, in the past`);
      assert.ok(expires < Date.now() + 10 * 60_000, 'and not absurdly far out');
    });
  });

  test('a session credential has no key id and no cap', async () => {
    await withMock(async (mock) => {
      const response = await fetch(`${mock.url}/v1/me`, {
        headers: { authorization: `Bearer ${mock.sessionToken}` },
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        credential?: Record<string, unknown>;
        wallet?: Record<string, unknown>;
      };
      const credential = body.credential;
      assert.ok(credential);
      assert.equal(credential['type'], 'session');
      assert.equal(credential['api_key_id'], null, 'a session has no key id');
      assert.equal(credential['daily_cap_uc'], null, 'a cap is a property of a key');
      assert.equal(credential['remaining_today_uc'], null);
      assert.deepEqual(credential['scopes'], []);
      // And the wallet beside it is a whole wallet, not a shape that merely validates.
      assert.match(String(body.wallet?.['id']), /^wlt_/);
      assert.match(String(body.wallet?.['address']), /^0x[0-9a-f]{40}$/);
    });
  });

  test('a written example wins over generation, wherever the contract puts it', async () => {
    // OpenAPI allows an example on the schema or on the media type, and the conventional
    // place is the media type. The mock reads both.
    await withMock(async (mock) => {
      const response = await fetch(`${mock.url}/v1/me`, {
        headers: { authorization: `Bearer ${mock.sessionToken}` },
      });
      const body = (await response.json()) as { wallet?: Record<string, unknown> };
      assert.equal(body.wallet?.['chain_id'], 4663, 'the example says Robinhood Chain');
    });
  });
});

describe('the per-area presets cover the contract', () => {
  // A tag that belongs to no area is a route that no preset checks.
  const AREA_TAGS: Record<string, string[]> = {
    api: ['auth', 'balance', 'keys', 'health'],
    compute: ['machines', 'instances', 'ssh'],
    outputs: ['models', 'outputs'],
    payments: ['topups', 'payouts', 'receipts'],
    books: ['books'],
    // Community hosts, `docs/marketplace.md`: the host's own routes and its agent's.
    hosts: ['hosts'],
  };

  test('every tag in the contract belongs to at least one area', () => {
    const owned = new Set(Object.values(AREA_TAGS).flat());
    const declared = contract().tags.map((t) => t.name);
    const orphans = declared.filter((t) => !owned.has(t));
    assert.deepEqual(orphans, [], 'a tag no area owns is a route nobody checks');
  });

  test('every operation falls into at least one area slice', () => {
    const owned = new Set(Object.values(AREA_TAGS).flat());
    const unclaimed = operations()
      .filter((op) => !op.tags.some((t) => owned.has(t)))
      .map((op) => op.operationId);
    assert.deepEqual(unclaimed, []);
  });

  test('the slices partition the contract, with the overlaps named', () => {
    // The agent layer and the dashboard are consumers and deliberately span other areas'
    // tags, so they are left out of the partition check. Among the producers, no tag is
    // claimed twice.
    const counts = new Map<string, string[]>();
    for (const [area, tags] of Object.entries(AREA_TAGS)) {
      for (const tag of tags) counts.set(tag, [...(counts.get(tag) ?? []), area]);
    }
    const shared = [...counts.entries()].filter(([, areas]) => areas.length > 1);
    assert.deepEqual(shared, [], `a tag owned by two producers: ${JSON.stringify(shared)}`);
  });
});

describe('the conformance CLI', () => {
  const run = (args: string[]): { status: number; stdout: string; stderr: string } => {
    try {
      const stdout = execFileSync(process.execPath, ['scripts/conformance.ts', ...args], {
        cwd: join(dirname(fileURLToPath(import.meta.url)), '..', '..'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stdout, stderr: '' };
    } catch (error: unknown) {
      const e = error as { status?: number; stdout?: string; stderr?: string };
      return { status: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  };

  test('passes against its own mock, with mutations', () => {
    const result = run(['--mock', '--mutations']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /66\/66 operations pass/);
  });

  test('an area preset narrows the run', () => {
    const result = run(['--mock', '--mutations', '--for', 'compute']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /the compute slice/);
    assert.match(result.stdout, /11\/11 operations pass/);
  });

  test('an unknown preset is a usage error and lists the real ones', () => {
    const result = run(['--mock', '--for', 'nowhere']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /no preset for "nowhere"/);
    assert.match(result.stderr, /api, compute, outputs, payments/);
  });

  test('no arguments prints usage rather than doing something surprising', () => {
    const result = run([]);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /Usage:/);
    assert.match(result.stdout, /--mutations/);
  });

  test('a server that is not listening is a usage error, not 66 findings', () => {
    const result = run(['--base', 'http://127.0.0.1:1', '--only', 'listModels']);
    assert.equal(result.status, 2, 'unreachable is exit 2, non-conformant is exit 1');
    assert.match(result.stderr, /did not answer/);
    assert.doesNotMatch(result.stderr, /operations pass/);
  });

  test('--json gives a machine-readable report', () => {
    const result = run(['--mock', '--mutations', '--for', 'books', '--json']);
    assert.equal(result.status, 0, result.stderr);
    const json = JSON.parse(result.stdout.slice(result.stdout.indexOf('{'))) as {
      checked: number;
      passed: number;
      failures: unknown[];
    };
    assert.equal(json.checked, 9);
    assert.equal(json.passed, 9);
    assert.deepEqual(json.failures, []);
  });

  test('mutations are off unless asked for', () => {
    const result = run(['--mock', '--for', 'compute']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /skipped/);
    assert.match(result.stdout, /Add --mutations/);
  });
});

describe('the product promises are checked, not described', () => {
  test('all three are kept by the mock, and requirePromises passes', async () => {
    await withMock(async (mock) => {
      const report = await runConformance({
        baseUrl: mock.url,
        sessionToken: mock.sessionToken,
        apiKey: mock.apiKey,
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
      assert.equal(report.promises.length, 3);
      assert.ok(
        report.promises.every((p) => p.status === 'kept'),
        formatReport(report),
      );
    });
  });

  test('the money probe covers every money field the contract accepts', async () => {
    await withMock(async (mock) => {
      const report = await runConformance({
        baseUrl: mock.url,
        sessionToken: mock.sessionToken,
        allowMutations: true,
      });
      const money = report.promises.find((p) => p.promise.includes('non-integer'));
      assert.ok(money);
      assert.equal(money.status, 'kept');
      // If the contract gains a money field in a request body, this number moves and the
      // probe covers it without anyone adding a case.
      assert.match(money.detail, /(\d+) money field\(s\)/);
      const count = Number(/(\d+) money field/.exec(money.detail)?.[1]);
      assert.ok(count >= 6, `only ${count} money fields probed`);
    });
  });

  test('an unchecked promise is a failure under requirePromises', async () => {
    await withMock(async (mock) => {
      // No scenarios given, so two of the three cannot be checked.
      const report = await runConformance({
        baseUrl: mock.url,
        sessionToken: mock.sessionToken,
        allowMutations: true,
        requirePromises: true,
      });
      const unchecked = report.promises.filter((p) => p.status === 'unchecked');
      assert.equal(unchecked.length, 2);
      assert.equal(
        report.failures.filter((f) => f.check === 'promise-unchecked').length,
        2,
        'a promise nobody checked must not pass quietly',
      );
    });
  });

  test('and only a note without it, so the suite stays usable against a partial server', async () => {
    await withMock(async (mock) => {
      const report = await runConformance({
        baseUrl: mock.url,
        sessionToken: mock.sessionToken,
        allowMutations: true,
      });
      assert.ok(report.promises.some((p) => p.status === 'unchecked'));
      assert.deepEqual(report.failures, [], formatReport(report));
    });
  });
});

describe('the promises fail a server that breaks them', () => {
  /** A server that answers every request with one canned body. */
  async function liar(body: unknown, status = 200) {
    const { createServer } = await import('node:http');
    const server = createServer((_req, res) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'x-request-id': 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
        'idempotent-replay': 'true',
      });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('no address');
    return {
      url: `http://127.0.0.1:${addr.port}`,
      stop: () => new Promise<void>((r, j) => server.close((e) => (e ? j(e) : r()))),
    };
  }

  test('a server that ACCEPTS a decimal in a money field is caught', async () => {
    // A server like this would charge a user three micro-credits for two and a half.
    const srv = await liar({
      id: 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
      label: 'permissive',
      key_prefix: 'wk_01JDPQ7W',
      scopes: ['balance:read'],
      daily_cap_uc: 2.5,
      spent_today_uc: 0,
      enabled: true,
      created_at: '2026-11-27T14:02:20.118Z',
    });
    try {
      const report = await runConformance({
        baseUrl: srv.url,
        sessionToken: 'x',
        allowMutations: true,
        only: ['updateApiKey'],
      });
      const money = report.promises.find((p) => p.promise.includes('non-integer'));
      assert.ok(money);
      assert.equal(money.status, 'broken', formatReport(report));
      assert.match(money.detail, /accepted 2\.5/);
      assert.ok(
        report.failures.some((f) => f.check === 'integer-money'),
        formatReport(report),
      );
    } finally {
      await srv.stop();
    }
  });

  test('a machine that never answered but was charged is caught', async () => {
    const srv = await liar({
      id: SCENARIO_IDS.neverStartedInstance,
      machine_class: 'rtx4090-24',
      state: 'failed',
      rate_uc_per_hour: 210000,
      requested_at: '2026-11-27T14:02:04.000Z',
      answered_at: null,
      stopped_at: null,
      stop_reason: 'never_answered',
      metered_seconds: 0,
      charged_uc: 525, // the lie
      attempt_count: 2,
    });
    try {
      const report = await runConformance({
        baseUrl: srv.url,
        sessionToken: 'x',
        only: ['getInstance'],
        scenarios: { neverStartedInstanceId: SCENARIO_IDS.neverStartedInstance },
        pathValues: { instance_id: SCENARIO_IDS.neverStartedInstance },
      });
      const promise = report.promises.find((p) => p.promise.includes('never answered'));
      assert.ok(promise);
      assert.equal(promise.status, 'broken', formatReport(report));
      assert.match(promise.detail, /charged_uc=525/);
    } finally {
      await srv.stop();
    }
  });

  test('a failed output that kept the charge is caught', async () => {
    const srv = await liar({
      id: SCENARIO_IDS.failedOutput,
      model: 'picture-wide',
      kind: 'image',
      state: 'failed',
      unit_count: 1,
      quoted_uc: 3000,
      charged_uc: 3000,
      refunded_uc: 0, // the lie
      failure_code: 'output_failed',
      created_at: '2026-11-27T14:02:14.000Z',
      expires_at: '2026-11-28T14:02:14.000Z',
    });
    try {
      const report = await runConformance({
        baseUrl: srv.url,
        sessionToken: 'x',
        only: ['getOutput'],
        scenarios: { failedOutputId: SCENARIO_IDS.failedOutput },
        pathValues: { output_id: SCENARIO_IDS.failedOutput },
      });
      const promise = report.promises.find((p) => p.promise.includes('left the user whole'));
      assert.ok(promise);
      assert.equal(promise.status, 'broken', formatReport(report));
      assert.match(promise.detail, /charged_uc=3000 but refunded_uc=0/);
    } finally {
      await srv.stop();
    }
  });

  test('a resource that is not in the claimed state is unchecked, not kept', async () => {
    // Pointing the suite at the wrong id must not produce a false pass.
    const srv = await liar({
      id: SCENARIO_IDS.failedOutput,
      model: 'picture-wide',
      kind: 'image',
      state: 'ready',
      unit_count: 1,
      quoted_uc: 3000,
      charged_uc: 3000,
      refunded_uc: 0,
      created_at: '2026-11-27T14:02:14.000Z',
      expires_at: '2026-11-28T14:02:14.000Z',
    });
    try {
      const report = await runConformance({
        baseUrl: srv.url,
        sessionToken: 'x',
        only: ['getOutput'],
        scenarios: { failedOutputId: SCENARIO_IDS.failedOutput },
        pathValues: { output_id: SCENARIO_IDS.failedOutput },
      });
      const promise = report.promises.find((p) => p.promise.includes('left the user whole'));
      assert.ok(promise);
      assert.equal(promise.status, 'unchecked');
      assert.match(promise.detail, /is "ready", so it is not the scenario/);
    } finally {
      await srv.stop();
    }
  });
});
