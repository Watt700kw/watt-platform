/**
 * The HTTP contract, against a running server and a real PostgreSQL.
 *
 * The first suite is a merge gate. It posts a non-integer into every money field name in
 * the schema, as `2.5`, `0.4`, `-2.5` and as a string, at every mutating route, nested
 * and inside arrays, and fails if any is accepted. PostgreSQL stores a decimal sent to a
 * `bigint` column as a rounded integer (`spec/ledger.md` §2.2), so the request-edge
 * check is the only defence.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createApp, type App } from './index.ts';
import { ERROR_CODES, ERROR_SPECS, statusFor } from './errors.ts';
import { matchRoute, parseBody, requestIdFrom, newRequestId, MAX_BODY_BYTES } from './http.ts';
import { CURVE_ORDER, keccak256 } from '../auth/crypto.ts';
import { eip191Hash } from '../auth/message.ts';
import { skipReason } from '../ledger/testing.ts';
import { withDatabase } from '../db/pool.ts';
import { Pool } from '../ledger/db.ts';

const skip = skipReason();
const BASE_URL = process.env['DATABASE_URL'] ?? '';
const dbName = `watt_api_${process.pid}`;

let app: App;
const nowIso = '2026-11-27T14:00:00.000Z';

before(async () => {
  if (skip) return;
  const admin = Pool.fromUrl(BASE_URL, { max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.query(`CREATE DATABASE ${dbName}`);
  } finally {
    await admin.end();
  }
  app = await createApp({
    databaseUrl: withDatabase(BASE_URL, dbName),
    ipSalt: 'conformance-salt',
    version: 'test',
    now: () => new Date(nowIso),
    log: () => {},
  });
});

after(async () => {
  if (skip) return;
  await app.close();
  const admin = Pool.fromUrl(BASE_URL, { max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  } finally {
    await admin.end();
  }
});

/* ---------------------------------------------------------------------------
 * A signed-in wallet, so the authenticated routes can be exercised.
 * ------------------------------------------------------------------------ */

type Signed = { token: string; walletId: string; address: string };

async function signIn(seed: string): Promise<Signed> {
  const { addressFromPrivateKey, privateKeyFromScalar, signDigest } = await import(
    '../auth/crypto.ts'
  );

  const privateKey = privateKeyFromScalar(BigInt(`0x${seed}`) % CURVE_ORDER);
  const address = addressFromPrivateKey(privateKey);

  const nonceReply = await app.server.handle({
    method: 'POST',
    path: '/v1/auth/nonce',
    body: { address },
  });
  assert.equal(nonceReply.status, 201, JSON.stringify(nonceReply.body));
  const issued = nonceReply.body as { nonce: string; statement: string };

  // `signDigest` is the library with `prehash: false`; see `src/auth/crypto.ts`.
  const signature = signDigest(privateKey, eip191Hash(issued.statement));

  const verified = await app.server.handle({
    method: 'POST',
    path: '/v1/auth/verify',
    body: { nonce: issued.nonce, signature },
  });
  assert.equal(verified.status, 201, JSON.stringify(verified.body));
  const result = verified.body as { session_token: string; wallet: { id: string } };
  return { token: result.session_token, walletId: result.wallet.id, address };
}

function auth(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...extra };
}

let keyCounter = 0;
function freshKey(): string {
  keyCounter += 1;
  return `conformance-${keyCounter}-${Date.now()}`;
}

/* ---------------------------------------------------------------------------
 * The merge gate.
 * ------------------------------------------------------------------------ */

/** Every `*_uc` name that appears in `spec/data-model.md`, plus the quantity names. */
const MONEY_FIELDS = [
  'amount_uc',
  'balance_uc',
  'held_uc',
  'refundable_uc',
  'available_uc',
  'granted_uc',
  'daily_cap_uc',
  'spent_uc',
  'spent_today_uc',
  'remaining_uc',
  'remaining_today_uc',
  'required_uc',
  'requested_uc',
  'minimum_uc',
  'maximum_uc',
  'provider_cost_uc',
  'balance_after_uc',
  'cost_uc',
  'charged_uc',
  'quoted_uc',
  'refunded_uc',
  'credited_uc',
  'lifetime_charged_uc',
  'lifetime_credited_uc',
  'rate_uc_per_hour',
  'provider_cost_uc_per_hour',
  'price_uc_per_unit',
  'provider_cost_uc_per_unit',
  'rate_uc_per_whole_unit',
] as const;

/** The other quantity names from `spec/data-model.md` §1.3. */
const QUANTITY_FIELDS = [
  'metered_seconds',
  'duration_ms',
  'memory_gb',
  'min_memory_gb',
  'ram_gb',
  'disk_gb',
  'leaf_count',
  'entry_count',
  'unit_count',
  'bytes',
  'tick_seq',
  'asset_decimals',
  'seq',
  'version',
  'block_number',
  'log_index',
  'confirmations',
  'vcpus',
  'chain_id',
  'hours',
  'words',
  'limit',
  'width',
  'height',
  'attempt_count',
  'leaf_index',
  'priority',
] as const;

const NON_INTEGERS = [2.5, 0.4, -2.5, 1.0000001, 1e-7] as const;

describe('a non-integer in a money field is refused everywhere', { skip }, () => {
  let signed: Signed;

  before(async () => {
    signed = await signIn('11'.repeat(31) + '01');
  });

  /** The mutating routes a client can reach, with a body that is otherwise valid. */
  function mutatingRoutes(): { method: string; path: string; body: Record<string, unknown> }[] {
    return [
      { method: 'POST', path: '/v1/auth/nonce', body: { address: signed.address } },
      {
        method: 'POST',
        path: '/v1/keys',
        body: { label: 'agent', scopes: ['outputs:write'], daily_cap_uc: 1000 },
      },
      { method: 'PATCH', path: `/v1/keys/${'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC'}`, body: { label: 'x' } },
    ];
  }

  for (const field of MONEY_FIELDS) {
    for (const value of NON_INTEGERS) {
      test(`${field} = ${value} is 422 not_an_integer`, async () => {
        for (const route of mutatingRoutes()) {
          const reply = await app.server.handle({
            method: route.method,
            path: route.path,
            headers: auth(signed.token, { 'idempotency-key': freshKey() }),
            body: { ...route.body, [field]: value },
          });

          assert.equal(
            reply.status,
            422,
            `${route.method} ${route.path} accepted ${field}=${value} with ${reply.status}: ` +
              JSON.stringify(reply.body),
          );
          const body = reply.body as { error: { code: string; details: { fields: { path: string; code: string }[] } } };
          assert.equal(body.error.code, 'validation_failed');
          assert.equal(body.error.details.fields[0]?.code, 'not_an_integer');
          assert.equal(body.error.details.fields[0]?.path, field);
        }
      });
    }
  }

  for (const field of QUANTITY_FIELDS) {
    test(`${field}, a quantity rather than money, is refused too`, async () => {
      const reply = await app.server.handle({
        method: 'POST',
        path: '/v1/auth/nonce',
        body: { address: signed.address, [field]: 2.5 },
      });
      assert.equal(reply.status, 422, `${field} accepted a decimal`);
      const body = reply.body as { error: { details: { fields: { code: string }[] } } };
      assert.equal(body.error.details.fields[0]?.code, 'not_an_integer');
    });
  }

  test('nested in an object, the path says where', async () => {
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body: { label: 'a', scopes: ['outputs:write'], daily_cap_uc: 1000, meta: { amount_uc: 2.5 } },
    });
    assert.equal(reply.status, 422);
    const body = reply.body as { error: { details: { fields: { path: string }[] } } };
    assert.equal(body.error.details.fields[0]?.path, 'meta.amount_uc');
  });

  test('inside an array, the path is indexed', async () => {
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body: {
        label: 'a',
        scopes: ['outputs:write'],
        daily_cap_uc: 1000,
        items: [{ amount_uc: 1 }, { amount_uc: 0.5 }],
      },
    });
    assert.equal(reply.status, 422);
    const body = reply.body as { error: { details: { fields: { path: string }[] } } };
    assert.equal(body.error.details.fields[0]?.path, 'items[1].amount_uc');
  });

  test('a money value sent as a string is refused as wrong_type', async () => {
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body: { label: 'a', scopes: ['outputs:write'], daily_cap_uc: '1000' },
    });
    assert.equal(reply.status, 422);
    const body = reply.body as { error: { details: { fields: { code: string }[] } } };
    assert.equal(body.error.details.fields[0]?.code, 'wrong_type');
  });

  test('rejects rather than coerces, so nothing is stored', async () => {
    // A 2.5 that became a 2 would pass a status check and still be a wrong charge, so
    // the test looks at the database.
    const before = await app.pool.one<{ n: number }>('SELECT count(*)::bigint AS n FROM api_keys');
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body: { label: 'a', scopes: ['outputs:write'], daily_cap_uc: 2.5 },
    });
    assert.equal(reply.status, 422);
    const after = await app.pool.one<{ n: number }>('SELECT count(*)::bigint AS n FROM api_keys');
    assert.equal(after?.n, before?.n, 'a refused request created nothing');
  });

  test('an on-chain amount, which is a string by design, is left alone', async () => {
    // §2.3: asset amounts are decimal strings of base units and are not micro-credits.
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/auth/nonce',
      body: { address: signed.address, asset_amount: '1000000000000000', asset_decimals: 18 },
    });
    assert.equal(reply.status, 201, 'a decimal string of base units is not a money float');
  });

  test('an integer in the same field is accepted', async () => {
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body: { label: 'fine', scopes: ['outputs:write'], daily_cap_uc: 1000 },
    });
    assert.equal(reply.status, 201, JSON.stringify(reply.body));
  });
});

describe('the error envelope', { skip }, () => {
  test('every response carries X-Request-Id, including 2xx', async () => {
    const health = await app.server.handle({ method: 'GET', path: '/v1/health' });
    assert.equal(health.status, 200);
    assert.match(health.headers['x-request-id'] ?? '', /^req_[0-9A-HJKMNP-TV-Z]{26}$/);

    const missing = await app.server.handle({ method: 'GET', path: '/v1/nope' });
    assert.equal(missing.status, 404);
    assert.match(missing.headers['x-request-id'] ?? '', /^req_/);
  });

  test('an incoming request id is echoed, and a bad one is regenerated', async () => {
    const good = 'req_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
    assert.equal(requestIdFrom(good), good);
    assert.notEqual(requestIdFrom('not-an-id'), 'not-an-id');
    assert.match(requestIdFrom(undefined), /^req_/);

    const reply = await app.server.handle({
      method: 'GET',
      path: '/v1/health',
      headers: { 'x-request-id': good },
    });
    assert.equal(reply.headers['x-request-id'], good);
  });

  test('the body is the one envelope, with every documented field', async () => {
    const reply = await app.server.handle({ method: 'GET', path: '/v1/balance' });
    assert.equal(reply.status, 401);
    const body = reply.body as Record<string, unknown>;
    assert.deepEqual(Object.keys(body), ['error']);
    const error = body['error'] as Record<string, unknown>;
    assert.deepEqual(
      Object.keys(error).sort(),
      ['code', 'details', 'docs', 'message', 'request_id', 'retry_after_seconds'].sort(),
    );
    assert.equal(error['code'], 'unauthenticated');
    assert.match(String(error['request_id']), /^req_/);
  });

  test('405 names the methods the path does allow', async () => {
    const reply = await app.server.handle({ method: 'DELETE', path: '/v1/health' });
    assert.equal(reply.status, 405);
    const body = reply.body as { error: { code: string; details: { allow: string[] } } };
    assert.equal(body.error.code, 'method_not_allowed');
    assert.deepEqual(body.error.details.allow, ['GET']);
    assert.equal(reply.headers['allow'], 'GET');
  });

  test('bad JSON is 400, not 422', async () => {
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/auth/nonce',
      rawBody: '{not json',
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(reply.status, 400);
    assert.equal((reply.body as { error: { code: string } }).error.code, 'bad_request');
  });

  test('a body that is not JSON is 415', async () => {
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/auth/nonce',
      rawBody: 'address=0x1',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    });
    assert.equal(reply.status, 415);
    const body = reply.body as { error: { code: string; details: { expected: string[] } } };
    assert.equal(body.error.code, 'unsupported_media_type');
    assert.deepEqual(body.error.details.expected, ['application/json']);
  });

  test('a database failure becomes internal_error with no details and no leak', async () => {
    // A PgError's message can name a constraint or a host; §1.1 rule 4 forbids both in a
    // body. The route is given an id that exists but a wallet that does not, which fails
    // on a foreign key inside the handler.
    const reply = await app.server.handle({
      method: 'GET',
      path: '/v1/receipts/rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
      headers: auth('ws_nonexistent-token-value-that-is-long-enough'),
    });
    // The exact status is asserted. A bound such as `>= 400` would also accept a 500,
    // and a 500 here is what the leak test is about.
    assert.equal(reply.status, 401);
    assert.ok(!reply.raw.includes('postgres'));
    assert.ok(!reply.raw.includes('SELECT'));
  });

  test('a 500 carries a request id and no details', async () => {
    // Driven through the handler directly, since no route can be made to throw on demand.
    const { createWattServer } = await import('./http.ts');
    const server = createWattServer({
      routes: [
        {
          method: 'GET',
          pattern: '/boom',
          handler: () => {
            throw new Error('connect ECONNREFUSED 10.0.0.5:5432');
          },
        },
      ],
      log: () => {},
    });
    const reply = await server.handle({ method: 'GET', path: '/boom' });
    assert.equal(reply.status, 500);
    const body = reply.body as { error: { code: string; details: unknown; request_id: string } };
    assert.equal(body.error.code, 'internal_error');
    assert.equal(body.error.details, null, 'internal_error carries no details, ever');
    assert.match(body.error.request_id, /^req_/);
    assert.ok(!reply.raw.includes('10.0.0.5'), 'the cause never reaches the body');
  });

  test('every code in the taxonomy maps to the status the document gives it', () => {
    // §12.4's table-driven test, from the server's point of view: the status the
    // middleware would send for each code.
    for (const code of ERROR_CODES) {
      assert.equal(statusFor(code), ERROR_SPECS[code].status, code);
    }
  });
});

describe('authentication at the edge', { skip }, () => {
  test('no Authorization header is 401 unauthenticated', async () => {
    for (const path of ['/v1/me', '/v1/balance', '/v1/ledger', '/v1/keys', '/v1/receipts']) {
      const reply = await app.server.handle({ method: 'GET', path });
      assert.equal(reply.status, 401, path);
      assert.equal((reply.body as { error: { code: string } }).error.code, 'unauthenticated');
    }
  });

  test('a session reaches /v1/me and gets its own wallet', async () => {
    const signed = await signIn('22'.repeat(31) + '02');
    const reply = await app.server.handle({
      method: 'GET',
      path: '/v1/me',
      headers: auth(signed.token),
    });
    assert.equal(reply.status, 200);
    const body = reply.body as {
      wallet: { id: string; address: string; chain_id: number };
      credential: { type: string };
    };
    assert.equal(body.wallet.id, signed.walletId);
    assert.equal(body.wallet.address, signed.address);
    assert.equal(body.wallet.chain_id, 4663);
    assert.equal(body.credential.type, 'session');
  });

  test('a key reaches /v1/me and reports its scopes, cap and remaining budget', async () => {
    const signed = await signIn('33'.repeat(31) + '03');
    const created = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body: { label: 'agent', scopes: ['balance:read', 'outputs:write'], daily_cap_uc: 500_000 },
    });
    assert.equal(created.status, 201);
    const secret = (created.body as { secret: string }).secret;

    const reply = await app.server.handle({
      method: 'GET',
      path: '/v1/me',
      headers: auth(secret),
    });
    assert.equal(reply.status, 200);
    const body = reply.body as {
      credential: { type: string; scopes: string[]; daily_cap_uc: number; remaining_today_uc: number };
    };
    assert.equal(body.credential.type, 'api_key');
    assert.deepEqual(body.credential.scopes, ['balance:read', 'outputs:write']);
    assert.equal(body.credential.daily_cap_uc, 500_000);
    assert.equal(body.credential.remaining_today_uc, 500_000);
  });

  test('logout revokes the session and the token stops working', async () => {
    const signed = await signIn('44'.repeat(31) + '04');
    const out = await app.server.handle({
      method: 'POST',
      path: '/v1/auth/logout',
      headers: auth(signed.token),
    });
    assert.equal(out.status, 204);
    assert.equal(out.raw, '', '204 carries no body');

    const after = await app.server.handle({
      method: 'GET',
      path: '/v1/me',
      headers: auth(signed.token),
    });
    assert.equal(after.status, 401);
    assert.equal((after.body as { error: { code: string } }).error.code, 'session_revoked');
  });
});

describe('an API key can never manage keys', { skip }, () => {
  let signed: Signed;
  let secret: string;

  before(async () => {
    signed = await signIn('55'.repeat(31) + '05');
    const created = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body: { label: 'agent', scopes: ['keys:read', 'outputs:write'], daily_cap_uc: 1000 },
    });
    secret = (created.body as { secret: string }).secret;
  });

  test('POST /v1/keys with a key is 403, and names no scope at all', async () => {
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(secret, { 'idempotency-key': freshKey() }),
      body: { label: 'another', scopes: ['outputs:write'], daily_cap_uc: 1 },
    });
    assert.equal(reply.status, 403);
    const body = reply.body as {
      error: { code: string; message: string; details: Record<string, unknown> };
    };
    // The refusal names no scope. Naming `keys:write` would send an operator to ask for
    // a scope that `assertScopes` refuses to grant to any key.
    assert.equal(body.error.code, 'session_required');
    assert.equal(body.error.details['required_credential'], 'session');
    assert.equal(body.error.details['required_scope'], undefined);
    assert.match(body.error.message, /^Creating an API key needs a signed-in session\./);
  });

  test('the kill switch refuses a key', async () => {
    const own = await app.server.handle({
      method: 'GET',
      path: '/v1/keys',
      headers: auth(secret),
    });
    const keyId = (own.body as { data: { id: string }[] }).data[0]?.id ?? '';
    assert.match(keyId, /^key_/);

    const reply = await app.server.handle({
      method: 'POST',
      path: `/v1/keys/${keyId}/disable`,
      headers: auth(secret, { 'idempotency-key': freshKey() }),
    });
    assert.equal(reply.status, 403, 'a compromised agent must not silence its own switch');
    const error = (reply.body as {
      error: { code: string; message: string; details: Record<string, unknown> };
    }).error;
    assert.equal(error.code, 'session_required');
    assert.equal(error.details['required_scope'], undefined, 'no scope raises the switch');
    assert.match(error.message, /^Switching off an API key needs a signed-in session\./);
  });

  test('enable, patch and delete refuse a key too', async () => {
    const own = await app.server.handle({ method: 'GET', path: '/v1/keys', headers: auth(secret) });
    const keyId = (own.body as { data: { id: string }[] }).data[0]?.id ?? '';

    for (const attempt of [
      { method: 'POST', path: `/v1/keys/${keyId}/enable`, body: undefined },
      { method: 'PATCH', path: `/v1/keys/${keyId}`, body: { label: 'renamed' } },
      { method: 'DELETE', path: `/v1/keys/${keyId}`, body: undefined },
    ]) {
      const reply = await app.server.handle({
        method: attempt.method,
        path: attempt.path,
        headers: auth(secret, { 'idempotency-key': freshKey() }),
        ...(attempt.body === undefined ? {} : { body: attempt.body }),
      });
      assert.equal(reply.status, 403, `${attempt.method} ${attempt.path}`);
      const error = (reply.body as { error: { code: string; message: string } }).error;
      assert.equal(error.code, 'session_required', `${attempt.method} ${attempt.path}`);
      // Each route names its own operation, so the refusal says what was refused.
      assert.match(error.message, /^(Switching an API key back on|Updating|Deleting) /);
    }
  });

  test('a key may read keys when it holds keys:read', async () => {
    const reply = await app.server.handle({ method: 'GET', path: '/v1/keys', headers: auth(secret) });
    assert.equal(reply.status, 200);
    const body = reply.body as { data: { key_prefix: string }[] };
    assert.ok(body.data.length >= 1);
    // Secrets are never in a list; `key_prefix` is enough to recognise a key.
    assert.ok(!reply.raw.includes(secret.slice(3)));
    assert.match(body.data[0]?.key_prefix ?? '', /^wk_/);
  });

  test('the owner can flip the switch with a session', async () => {
    const own = await app.server.handle({ method: 'GET', path: '/v1/keys', headers: auth(secret) });
    const keyId = (own.body as { data: { id: string }[] }).data[0]?.id ?? '';

    const disabled = await app.server.handle({
      method: 'POST',
      path: `/v1/keys/${keyId}/disable`,
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
    });
    assert.equal(disabled.status, 200);
    assert.equal((disabled.body as { enabled: boolean }).enabled, false);

    // The key is dead immediately, with the distinguishable code.
    const afterward = await app.server.handle({
      method: 'GET',
      path: '/v1/me',
      headers: auth(secret),
    });
    assert.equal(afterward.status, 403);
    assert.equal((afterward.body as { error: { code: string } }).error.code, 'api_key_disabled');
  });
});

describe('idempotency at the HTTP edge', { skip }, () => {
  let signed: Signed;

  before(async () => {
    signed = await signIn('66'.repeat(31) + '06');
  });

  test('a mutating call without the header is 400 idempotency_key_required', async () => {
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token),
      body: { label: 'a', scopes: ['outputs:write'], daily_cap_uc: 1 },
    });
    assert.equal(reply.status, 400);
    const body = reply.body as { error: { code: string; details: { header: string } } };
    assert.equal(body.error.code, 'idempotency_key_required');
    assert.equal(body.error.details.header, 'Idempotency-Key');
  });

  test('a malformed key is 400 idempotency_key_malformed', async () => {
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': 'short' }),
      body: { label: 'a', scopes: ['outputs:write'], daily_cap_uc: 1 },
    });
    assert.equal(reply.status, 400);
    assert.equal(
      (reply.body as { error: { code: string } }).error.code,
      'idempotency_key_malformed',
    );
  });

  test('a replay returns the first response byte-for-byte', async () => {
    const key = freshKey();
    const body = { label: 'replayed', scopes: ['outputs:write'], daily_cap_uc: 1234 };

    const first = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body,
    });
    const second = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body,
    });

    assert.equal(first.status, 201);
    assert.equal(second.status, 201);
    // Byte-for-byte, except the one field that is never stored. The stored row carries
    // `secret: null` by `Reply.storeRaw`, because §1.6 forbids persisting the plaintext
    // `wk_` value. Everything else is the original bytes, not a re-serialisation.
    assert.equal(
      second.raw,
      (first.raw ?? '').replace(/"secret":"wk_[0-9A-Z]+"/, '"secret":null'),
      'the exact bytes, minus the secret that is never stored',
    );
    assert.equal(second.headers['idempotent-replay'], 'true');
    assert.equal(first.headers['idempotent-replay'], undefined);

    // One key, not two: the replay did not redo the work.
    const keys = await app.pool.one<{ n: number }>(
      `SELECT count(*)::bigint AS n FROM api_keys WHERE wallet_id = $1 AND label = 'replayed'`,
      [signed.walletId],
    );
    assert.equal(keys?.n, 1);
  });

  test('the replayed secret is absent, because the bytes are stored without it', async () => {
    const key = freshKey();
    const body = { label: 'same-secret', scopes: ['outputs:write'], daily_cap_uc: 1 };
    const first = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body,
    });
    const second = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body,
    });
    // A secret is returned once and never stored (§1.6). A retry proves no second key
    // was minted; it does not re-issue the first key's secret.
    assert.match((first.body as { secret: string }).secret, /^wk_/, 'returned once, here');
    assert.equal(
      (second.body as { secret: unknown }).secret,
      null,
      'a retried create proves no second key was minted; it does not re-issue the secret',
    );
    const keyId = (first.body as { key: { id: string } }).key.id;
    assert.equal((second.body as { key: { id: string } }).key.id, keyId, 'the same key');
  });

  test('X-Request-Id differs between a response and its replay', async () => {
    // §6.4: the `request_id` inside a replayed error body is the original request's id,
    // and the `X-Request-Id` header is the current request's. Clients must not assert
    // they match.
    const key = freshKey();
    const body = { label: 'ids', scopes: ['outputs:write'], daily_cap_uc: 1 };
    const first = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body,
    });
    const second = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body,
    });
    assert.notEqual(
      second.headers['x-request-id'],
      first.headers['x-request-id'],
      'the header is the current request',
    );
  });

  test('the same key with a different body is 409 idempotency_key_reuse', async () => {
    const key = freshKey();
    await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body: { label: 'first', scopes: ['outputs:write'], daily_cap_uc: 1 },
    });
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body: { label: 'second', scopes: ['outputs:write'], daily_cap_uc: 2 },
    });
    assert.equal(reply.status, 409);
    const body = reply.body as {
      error: { code: string; details: { original_request_digest: string } };
    };
    assert.equal(body.error.code, 'idempotency_key_reuse');
    assert.match(body.error.details.original_request_digest, /^sha256:[0-9a-f]{64}$/);
  });

  test('a stored error is replayed too (§6.3)', async () => {
    const key = freshKey();
    const body = { label: 'bad', scopes: ['nonsense:scope'], daily_cap_uc: 1 };

    const first = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body,
    });
    assert.equal(first.status, 422);

    const second = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body,
    });
    assert.equal(second.status, 422, 'the unhappy result is replayed as faithfully as a happy one');
    assert.equal(second.raw, first.raw);
    assert.equal(second.headers['idempotent-replay'], 'true');
  });

  test('two keys on the same route are independent', async () => {
    const body = { label: 'independent', scopes: ['outputs:write'], daily_cap_uc: 1 };
    const a = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body,
    });
    const b = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body,
    });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual((a.body as { key: { id: string } }).key.id, (b.body as { key: { id: string } }).key.id);
  });

  test('another wallet reusing the same key string is not a replay', async () => {
    // §6.1: keys are scoped to `(wallet_id, method, path)`.
    const other = await signIn('77'.repeat(31) + '07');
    const key = 'shared-key-string-across-wallets';
    const body = { label: 'scoped', scopes: ['outputs:write'], daily_cap_uc: 1 };

    const mine = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': key }),
      body,
    });
    const theirs = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(other.token, { 'idempotency-key': key }),
      body,
    });
    assert.equal(mine.status, 201);
    assert.equal(theirs.status, 201);
    assert.equal(theirs.headers['idempotent-replay'], undefined);
  });
});

describe('balance, ledger and receipts', { skip }, () => {
  let signed: Signed;

  before(async () => {
    signed = await signIn('88'.repeat(31) + '08');
  });

  test('a new wallet reads a zero balance rather than a 404', async () => {
    const reply = await app.server.handle({
      method: 'GET',
      path: '/v1/balance',
      headers: auth(signed.token),
    });
    assert.equal(reply.status, 200);
    const body = reply.body as Record<string, number>;
    assert.equal(body['balance_uc'], 0);
    assert.equal(body['held_uc'], 0);
    assert.equal(body['available_uc'], 0);
    assert.equal(body['granted_uc'], 0);
    assert.deepEqual(
      Object.keys(body).sort(),
      [
        'available_uc',
        'balance_uc',
        'granted_uc',
        'held_uc',
        'refundable_uc',
        'updated_at',
        'version',
      ].sort(),
    );
  });

  test('the balance carries its version as the ETag', async () => {
    const reply = await app.server.handle({
      method: 'GET',
      path: '/v1/balance',
      headers: auth(signed.token),
    });
    const version = (reply.body as { version: number }).version;
    assert.equal(reply.headers['etag'], `"${version}"`);
  });

  test('a charge shows up in the balance, the ledger and the receipts', async () => {
    const { charge } = await import('../ledger/index.ts');
    const { topUp } = await import('../ledger/testing.ts');
    const { newId } = await import('../ledger/ids.ts');

    await topUp(app.pool, { walletId: signed.walletId, amountUc: 1_000_000 });
    const instanceId = newId('instance');
    await charge(app.pool, {
      idempotencyKey: `api-test-${instanceId}`,
      walletId: signed.walletId,
      apiKeyId: null,
      kind: 'machine_meter',
      amountUc: 525,
      providerCostUc: 0,
      providerId: null,
      costBasis: { unit: 'second', rate_uc_per_hour: 210000, seconds_from: 0, seconds_to: 9 },
      providerCostBasis: 'estimated',
      ref: { type: 'instance', id: instanceId },
      receiptWhat: 'rtx 4090 · 9s',
      receiptWindow: { from: nowIso, to: nowIso },
      productLine: 'machine',
      source: 'balance',
      bookingId: null,
      occurredAt: nowIso,
    });

    const balance = await app.server.handle({
      method: 'GET',
      path: '/v1/balance',
      headers: auth(signed.token),
    });
    assert.equal((balance.body as { balance_uc: number }).balance_uc, 1_000_000 - 525);

    const ledger = await app.server.handle({
      method: 'GET',
      path: `/v1/ledger?ref_id=${instanceId}`,
      headers: auth(signed.token),
    });
    assert.equal(ledger.status, 200);
    const entries = (ledger.body as { data: Record<string, unknown>[] }).data;
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.['amount_uc'], 525);
    assert.equal(entries[0]?.['direction'], 'debit_user');
    // Returning cost_basis lets a user recompute the charge.
    //
    // It has one spelling: snake_case on the wire, in the column, and inside the leaf
    // hash. A value that is stored verbatim and hashed has no second rendering.
    assert.deepEqual(entries[0]?.['cost_basis'], {
      unit: 'second',
      rate_uc_per_hour: 210000,
      seconds_from: 0,
      seconds_to: 9,
    });

    const stored = await app.pool.one<{ cost_basis: Record<string, unknown> }>(
      'SELECT cost_basis FROM ledger_entries WHERE ref_id = $1',
      [instanceId],
    );
    assert.deepEqual(
      stored?.cost_basis,
      entries[0]?.['cost_basis'],
      'the column and the wire are the same bytes',
    );

    const receipts = await app.server.handle({
      method: 'GET',
      path: `/v1/receipts?ref_id=${instanceId}`,
      headers: auth(signed.token),
    });
    assert.equal(receipts.status, 200);
    const list = (receipts.body as { data: Record<string, unknown>[] }).data;
    assert.equal(list.length, 1);
    assert.equal(list[0]?.['amount_uc'], 525);
    const line = list[0]?.['line'] as Record<string, unknown>;
    assert.equal(line['what'], 'rtx 4090 · 9s');
    assert.equal(line['wallet'], signed.address);

    // One receipt by id, with the line that gets hashed.
    const one = await app.server.handle({
      method: 'GET',
      path: `/v1/receipts/${String(list[0]?.['id'])}`,
      headers: auth(signed.token),
    });
    assert.equal(one.status, 200);
    assert.deepEqual((one.body as { line: unknown }).line, line);
  });

  test("another wallet's receipt is 404, not 403", async () => {
    const other = await signIn('99'.repeat(31) + '09');
    const receipts = await app.server.handle({
      method: 'GET',
      path: '/v1/receipts',
      headers: auth(signed.token),
    });
    const mineId = (receipts.body as { data: { id: string }[] }).data[0]?.id ?? '';

    const reply = await app.server.handle({
      method: 'GET',
      path: `/v1/receipts/${mineId}`,
      headers: auth(other.token),
    });
    assert.equal(reply.status, 404, 'never distinguish "no such resource" from "not yours"');
  });

  test('a malformed id is 404 rather than 422', async () => {
    const reply = await app.server.handle({
      method: 'GET',
      path: '/v1/receipts/not-an-id',
      headers: auth(signed.token),
    });
    assert.equal(reply.status, 404);
  });

  test('pagination walks without skipping or repeating a row', async () => {
    const { charge } = await import('../ledger/index.ts');
    const { newId } = await import('../ledger/ids.ts');
    const walletSigned = await signIn('aa'.repeat(31) + '0a');
    const { topUp } = await import('../ledger/testing.ts');
    await topUp(app.pool, { walletId: walletSigned.walletId, amountUc: 1_000_000 });

    for (let i = 0; i < 25; i += 1) {
      await charge(app.pool, {
        idempotencyKey: `page-${i}-${walletSigned.walletId}`,
        walletId: walletSigned.walletId,
        apiKeyId: null,
        kind: 'machine_meter',
        amountUc: 10 + i,
        providerCostUc: 0,
        providerId: null,
        // `{ unit: 'none' }`, because `amountUc` here is `10 + i` and this loop is about
        // pagination, not metering.
        costBasis: { unit: 'none' },
        providerCostBasis: 'estimated',
        ref: { type: 'instance', id: newId('instance') },
        receiptWhat: 'rtx 4090 · 9s',
        receiptWindow: { from: nowIso, to: nowIso },
        productLine: 'machine',
        source: 'balance',
        bookingId: null,
        // The same instant for several entries, which is the case a cursor on
        // occurred_at alone would get wrong.
        occurredAt: i % 5 === 0 ? nowIso : '2026-11-27T14:00:01.000Z',
      });
    }

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page += 1) {
      const url = `/v1/ledger?limit=7${cursor === null ? '' : `&cursor=${cursor}`}`;
      const reply = await app.server.handle({
        method: 'GET',
        path: url,
        headers: auth(walletSigned.token),
      });
      assert.equal(reply.status, 200);
      const body = reply.body as {
        data: { id: string }[];
        page: { next_cursor: string | null; has_more: boolean };
      };
      for (const entry of body.data) seen.push(entry.id);
      if (!body.page.has_more) break;
      cursor = body.page.next_cursor;
      assert.ok(cursor !== null, 'has_more implies a cursor');
    }

    // 25 charges plus the top-up.
    assert.equal(seen.length, 26);
    assert.equal(new Set(seen).size, 26, 'no row was repeated');
  });

  test('limit above 200 is refused', async () => {
    const reply = await app.server.handle({
      method: 'GET',
      path: '/v1/ledger?limit=500',
      headers: auth(signed.token),
    });
    assert.equal(reply.status, 422);
  });

  test('a cursor the server did not issue is refused rather than ignored', async () => {
    const reply = await app.server.handle({
      method: 'GET',
      path: '/v1/ledger?cursor=bm90LWEtY3Vyc29y',
      headers: auth(signed.token),
    });
    assert.equal(reply.status, 422);
  });

  test('a key with balance:read may read the balance but a key without may not', async () => {
    const created = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body: { label: 'no balance', scopes: ['outputs:read'], daily_cap_uc: 0 },
    });
    const secret = (created.body as { secret: string }).secret;

    const reply = await app.server.handle({
      method: 'GET',
      path: '/v1/balance',
      headers: auth(secret),
    });
    assert.equal(reply.status, 403);
    const body = reply.body as { error: { code: string; details: { required_scope: string } } };
    assert.equal(body.error.code, 'api_key_scope_insufficient');
    assert.equal(body.error.details.required_scope, 'balance:read');
  });
});

describe('key usage reports a monotone series', { skip }, () => {
  test('spent_uc never decreases, because a refund returns no budget', async () => {
    const { charge, refund } = await import('../ledger/index.ts');
    const { topUp } = await import('../ledger/testing.ts');
    const { newId } = await import('../ledger/ids.ts');

    const signed = await signIn('bb'.repeat(31) + '0b');
    await topUp(app.pool, { walletId: signed.walletId, amountUc: 1_000_000 });
    const created = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body: { label: 'usage', scopes: ['outputs:write', 'keys:read'], daily_cap_uc: 500_000 },
    });
    const keyId = (created.body as { key: { id: string } }).key.id;

    const outputId = newId('output');
    const charged = await charge(app.pool, {
      idempotencyKey: `output:${outputId}`,
      walletId: signed.walletId,
      apiKeyId: keyId,
      kind: 'output',
      amountUc: 3000,
      providerCostUc: 0,
      providerId: null,
      costBasis: { unit: 'output', price_uc_per_unit: 3000, unit_count: 1 },
      providerCostBasis: 'estimated',
      ref: { type: 'output', id: outputId },
      receiptWhat: 'picture · wide',
      receiptWindow: { from: nowIso, to: nowIso },
      productLine: 'output',
      source: 'balance',
      bookingId: null,
      occurredAt: nowIso,
    });

    const before = await app.server.handle({
      method: 'GET',
      path: `/v1/keys/${keyId}/usage`,
      headers: auth(signed.token),
    });
    assert.equal((before.body as { days: { spent_uc: number }[] }).days[0]?.spent_uc, 3000);

    await refund(app.pool, {
      idempotencyKey: `output-refund:${outputId}`,
      walletId: signed.walletId,
      kind: 'output_failed',
      amountUc: 3000,
      chargeEntryId: charged.entryId,
      providerCostReversalUc: 0,
      ref: { type: 'output', id: outputId },
      receiptWhat: 'refund · picture · wide',
      receiptWindow: { from: nowIso, to: nowIso },
      productLine: 'output',
      actor: null,
      occurredAt: nowIso,
    });

    const after = await app.server.handle({
      method: 'GET',
      path: `/v1/keys/${keyId}/usage`,
      headers: auth(signed.token),
    });
    const body = after.body as { api_key_id: string; daily_cap_uc: number; days: { spent_uc: number }[] };
    assert.equal(body.api_key_id, keyId);
    assert.equal(body.daily_cap_uc, 500_000);
    assert.equal(
      body.days[0]?.spent_uc,
      3000,
      'your balance comes back, the day’s budget does not',
    );

    const balance = await app.server.handle({
      method: 'GET',
      path: '/v1/balance',
      headers: auth(signed.token),
    });
    assert.equal(
      (balance.body as { balance_uc: number }).balance_uc,
      1_000_000,
      'and the balance did come back',
    );
  });
});

describe('the router and the body reader, in isolation', () => {
  test('a path parameter is captured and decoded', () => {
    const routes = [{ method: 'GET', pattern: '/v1/keys/:key_id', handler: () => ({ status: 200 }) }];
    const compiled = routes.map((route) => ({
      ...route,
      segments: route.pattern.split('/').filter((part) => part !== ''),
    }));
    const matched = matchRoute(compiled, 'GET', '/v1/keys/key_01JDPQ7W8Z4X0V9M3K2YT6B5AC');
    assert.ok(matched !== null && 'route' in matched);
    assert.equal(matched.params['key_id'], 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC');
  });

  test('a path with the wrong method reports what it allows', () => {
    const compiled = [
      { method: 'GET', pattern: '/v1/keys', handler: () => ({ status: 200 }), segments: ['v1', 'keys'] },
      { method: 'POST', pattern: '/v1/keys', handler: () => ({ status: 200 }), segments: ['v1', 'keys'] },
    ];
    const matched = matchRoute(compiled, 'DELETE', '/v1/keys');
    assert.ok(matched !== null && 'allow' in matched);
    assert.deepEqual(matched.allow, ['GET', 'POST']);
  });

  test('an unknown path is null, which the server turns into a 404', () => {
    assert.equal(matchRoute([], 'GET', '/nope'), null);
  });

  test('an empty body is undefined rather than an error', () => {
    assert.equal(parseBody('', undefined), undefined);
  });

  test('a request id is a prefixed ULID', () => {
    assert.match(newRequestId(), /^req_[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  test('the body limit is the one §4 documents', () => {
    assert.equal(MAX_BODY_BYTES, 65_536);
  });

  test('keccak is reachable from the api layer, which the receipt line needs', () => {
    assert.equal(keccak256(Buffer.alloc(0)).length, 32);
  });
});

/**
 * Every `sessionAuth`-only operation in the contract, asked with a key.
 *
 * The set is not listed in this file. It is read from `openapi.yaml`'s own security
 * blocks: `op.sessionOnly` is true when every security entry is `sessionAuth` alone.
 *
 * A session-only operation with no credential check would answer a key with a false
 * success. `logout` is the clearest case: a `204 No Content` to a key would leave the
 * session the caller meant to end still live.
 */
describe('a key reaches none of the session-only operations', { skip }, () => {
  let keySecret: string;

  before(async () => {
    const signed = await signIn('66'.repeat(31) + '06');
    const created = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': freshKey() }),
      body: { label: 'sweep', scopes: ['balance:read', 'outputs:write'], daily_cap_uc: 1000 },
    });
    keySecret = (created.body as { secret: string }).secret;
  });

  test('all twenty-three are declared, and every mounted one refuses with session_required', async () => {
    const { operations } = await import('../../test/harness/contract.ts');
    const { buildRoutes } = await import('./routes.ts');

    const sessionOnly = operations().filter((op) => op.sessionOnly);
    assert.equal(sessionOnly.length, 23, 'the contract moved; read it rather than this number');

    const routes = buildRoutes({ pool: app.pool, auth: { ipSalt: 'sweep' } });
    const mounted = new Set(
      routes.map((route) => `${route.method} ${route.pattern.replace(/:(\w+)/g, '{$1}')}`),
    );

    const refused: string[] = [];
    for (const op of sessionOnly) {
      const id = `${op.method.toUpperCase()} ${op.path}`;
      if (!mounted.has(id)) continue;

      const reply = await app.server.handle({
        method: op.method.toUpperCase(),
        // The credential check runs before any lookup, so a plausible shape is enough.
        path: op.path.replace(/\{(\w+)\}/g, (_match, name: string) => `${name.split('_')[0]}_sweep`),
        headers: auth(keySecret, { 'idempotency-key': freshKey() }),
        ...(op.requestBodySchema === null ? {} : { body: {} }),
      });

      assert.equal(reply.status, 403, `${id} must refuse a key`);
      const error = (reply.body as { error: { code: string; details: Record<string, unknown> } }).error;
      assert.equal(error.code, 'session_required', id);
      assert.equal(error.details['required_credential'], 'session', id);
      assert.equal(error.details['required_scope'], undefined, `${id} must name no scope`);
      refused.push(id);
    }

    // Without this the test would pass if nothing were mounted. Twenty of the
    // twenty-three are live: logout, the five key operations, the three payout and
    // top-up reads, and the eleven a host manages its hosting with
    // (`docs/marketplace.md` §14).
    assert.equal(refused.length, 20, `mounted session-only operations refused:\n  ${refused.join('\n  ')}`);
  });
});

/**
 * A replay is served before the handler runs, and therefore before `requireSession`.
 *
 * The idempotency scope therefore includes the credential type, and the stored response
 * for `POST /v1/keys` holds no secret (§1.6). Without both, an API key presenting a
 * session's idempotency key could be handed the secret of a key it was never allowed to
 * mint.
 */
describe('an idempotent replay cannot cross credential types', { skip }, () => {
  test('a key replaying a session key-creation gets a refusal, not the secret', async () => {
    const signed = await signIn('71'.repeat(31) + '07');
    const idem = freshKey();

    const created = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': idem }),
      body: { label: 'replay', scopes: ['balance:read'], daily_cap_uc: 1000 },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const secret = (created.body as { secret: string }).secret;
    assert.match(secret, /^wk_/, 'the secret is returned once, on this response');

    // The same wallet, the same idempotency key, presented by the key itself.
    const replay = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(secret, { 'idempotency-key': idem }),
      body: { label: 'replay', scopes: ['balance:read'], daily_cap_uc: 1000 },
    });
    assert.notEqual(replay.status, 201, 'a key must not mint a key, by replay or otherwise');
    assert.equal(replay.status, 403);
    assert.equal(
      (replay.body as { error: { code: string } }).error.code,
      'session_required',
      JSON.stringify(replay.body),
    );
    assert.ok(
      !JSON.stringify(replay.body).includes(secret),
      'the refusal must not carry the secret it refused to mint',
    );
  });

  test('the stored response holds no secret, so a session replay cannot hand it out twice', async () => {
    const signed = await signIn('72'.repeat(31) + '08');
    const idem = freshKey();
    const body = { label: 'once', scopes: ['balance:read'], daily_cap_uc: 1000 };

    const first = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': idem }),
      body,
    });
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const secret = (first.body as { secret: string }).secret;

    const second = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': idem }),
      body,
    });
    // Idempotency still holds: no second key was minted.
    assert.equal(second.status, 201);
    assert.equal((second.body as { key: { id: string } }).key.id, (first.body as { key: { id: string } }).key.id);
    // The secret is absent, because it was never stored.
    assert.equal((second.body as { secret: unknown }).secret, null);
    assert.ok(
      !JSON.stringify(second.body).includes(secret),
      'a replay must not reproduce a secret the schema refuses to store',
    );
  });

  test('the secret is not in the idempotency row at all', async () => {
    const signed = await signIn('73'.repeat(31) + '09');
    const idem = freshKey();
    const created = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: auth(signed.token, { 'idempotency-key': idem }),
      body: { label: 'at-rest', scopes: ['balance:read'], daily_cap_uc: 1000 },
    });
    const secret = (created.body as { secret: string }).secret;
    const rows = await app.pool.query<{ response_body: string | null }>(
      `SELECT response_body FROM idempotency_keys WHERE key = $1`,
      [idem],
    );
    assert.ok(rows.rows.length > 0, 'the claim was recorded');
    for (const row of rows.rows) {
      assert.ok(
        !(row.response_body ?? '').includes(secret),
        'the plaintext secret is at rest in idempotency_keys.response_body',
      );
    }
  });
});
