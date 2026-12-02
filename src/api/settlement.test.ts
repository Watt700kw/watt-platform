/**
 * The settlement handlers from `src/payments`, reached through the router.
 *
 * `coverage.test.ts` proves the read operations are declared served. This proves a
 * request for one reaches a handler and comes back with a status from the taxonomy.
 *
 * The first group needs no database.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { SETTLEMENT_ERROR_STATUS, settlementError } from '../payments/errors.ts';
import { ERROR_SPECS } from './errors.ts';
import { fromSettlementError, callerOf, pgIncidentStore, serverClock } from './settlement.ts';
import { toWattError } from './http.ts';
import { createApp, type App } from './index.ts';
import { Pool } from '../ledger/db.ts';
import { withDatabase } from '../db/pool.ts';
import { skipReason } from '../ledger/testing.ts';
import { addressFromPrivateKey, privateKeyFromScalar, signDigest } from '../auth/crypto.ts';
import { eip191Hash } from '../auth/message.ts';
import { newId } from '../ledger/ids.ts';

/* ===================================== the error contract, which needs no database */

describe('payments and the API agree on every settlement error code', () => {
  test('each one is in ERROR_SPECS, with the same status', () => {
    // This agreement lets `fromSettlementError` pass the code through unchanged instead
    // of translating it through a table.
    const missing: string[] = [];
    const mismatched: string[] = [];
    const specs = ERROR_SPECS as Record<string, { status: number } | undefined>;
    for (const [code, status] of Object.entries(SETTLEMENT_ERROR_STATUS)) {
      const spec = specs[code];
      if (spec === undefined) missing.push(code);
      else if (spec.status !== status) mismatched.push(`${code}: payments ${status}, API ${spec.status}`);
    }
    assert.deepEqual(missing, [], 'a settlement code with no entry here answers 500');
    assert.deepEqual(mismatched, [], 'the same code cannot have two statuses');
  });

  test('a SettlementError becomes its own code, not internal_error', () => {
    // Without this translation a seal that does not exist answers 500 where the
    // taxonomy promises 404, because `toWattError` maps an unrecognised throw to
    // `internal_error`.
    const thrown = settlementError('not_found', 'That hour has not been sealed.');
    const converted = toWattError(thrown);
    assert.equal(converted.code, 'not_found');
    assert.equal(converted.status, 404);
  });

  test('details and retry_after_seconds survive the conversion', () => {
    const thrown = settlementError(
      'payout_funds_not_final',
      'Some of that balance is not final yet.',
      { withdrawable_uc: 1_500_000, requested_uc: 2_000_000, confirmations: 4, required: 12 },
      30,
    );
    const converted = toWattError(thrown);
    assert.equal(converted.status, 409);
    assert.equal(converted.retryAfterSeconds, 30, 'the one payout refusal that is retryable');
    assert.equal(converted.details?.['confirmations'], 4);
  });

  test('anything that is not a SettlementError is still internal_error', () => {
    // The translation must not widen into a catch-all: an unexpected throw is a bug
    // and is reported as `internal_error`.
    assert.equal(toWattError(new Error('a real bug')).code, 'internal_error');
    assert.equal(fromSettlementError(new Error('a real bug')), null);
  });
});

/* ============================================================ the mounted routes */

const skip = skipReason();
const BASE_URL = process.env['DATABASE_URL'] ?? '';
const dbName = `watt_settlement_${process.pid}`;
let app: App;
let token = '';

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
    ipSalt: 'settlement-seam-salt',
    version: 'settlement-test',
    log: () => {},
  });

  const key = privateKeyFromScalar(BigInt(`0x${'ab'.repeat(31)}cd`));
  const address = addressFromPrivateKey(key);
  const nonce = await app.server.handle({
    method: 'POST',
    path: '/v1/auth/nonce',
    body: { address },
  });
  const issued = nonce.body as { nonce: string; statement: string };
  const verified = await app.server.handle({
    method: 'POST',
    path: '/v1/auth/verify',
    body: { nonce: issued.nonce, signature: signDigest(key, eip191Hash(issued.statement)) },
  });
  assert.equal(verified.status, 201, JSON.stringify(verified.body));
  token = (verified.body as { session_token: string }).session_token;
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

const authed = (path: string) =>
  app.server.handle({ method: 'GET', path, headers: { authorization: `Bearer ${token}` } });

describe('the settlement read routes answer, rather than 404 from the router', { skip }, () => {
  test('both deposit reads are reachable', async () => {
    const list = await authed('/v1/deposits');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const body = list.body as { data: unknown[]; page: Record<string, unknown> };
    assert.deepEqual(body.data, [], 'a wallet with no deposits has an empty page, not a 404');
    assert.equal(body.page['has_more'], false);

    // A real id that does not exist is the handler's 404, not the router's.
    const one = await authed(`/v1/deposits/${newId('deposit')}`);
    assert.equal(one.status, 404);
    assert.equal((one.body as { error: { code: string } }).error.code, 'not_found');
  });

  test('both seal reads are reachable, and need no credential', async () => {
    // A seal covers every wallet with a receipt in that hour, so there is no wallet to
    // scope it to. `openapi.yaml` declares both `security: []`, and requiring a token
    // would make the public half of the verifiability claim unverifiable by the public.
    const list = await app.server.handle({ method: 'GET', path: '/v1/public/seals' });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual((list.body as { data: unknown[] }).data, []);

    const one = await app.server.handle({ method: 'GET', path: '/v1/public/seals/2026-11-27T14' });
    assert.equal(one.status, 404, 'that hour is not sealed, which is a 404 from the handler');
    assert.equal((one.body as { error: { code: string } }).error.code, 'not_found');
  });

  test('a malformed hour is 422, not a 404 meaning "not sealed yet"', async () => {
    // Each of these matches `YYYY-MM-DDTHH` and is not an hour. A 404 would read as
    // "not sealed yet", so shape alone is not enough.
    for (const hour of ['2026-13-45T99', '2026-02-31T00', '2026-11-27T24', '2026-00-10T00']) {
      const bad = await app.server.handle({ method: 'GET', path: `/v1/public/seals/${hour}` });
      assert.equal(bad.status, 422, hour);
      assert.equal((bad.body as { error: { code: string } }).error.code, 'validation_failed', hour);
    }
    // A real hour still reaches the handler, which answers 404 for an unsealed one.
    const real = await app.server.handle({ method: 'GET', path: '/v1/public/seals/2026-11-27T14' });
    assert.equal(real.status, 404);
  });

  test('the receipt proof route is reachable', async () => {
    const proof = await authed(`/v1/receipts/${newId('receipt')}/proof`);
    // 404 for a receipt that does not exist, from the handler and not the router.
    assert.equal(proof.status, 404, JSON.stringify(proof.body));
  });

  test('an unauthenticated read is 401, so the scope check is mounted', async () => {
    for (const path of ['/v1/deposits', `/v1/deposits/${newId('deposit')}`]) {
      const reply = await app.server.handle({ method: 'GET', path });
      assert.equal(reply.status, 401, path);
    }
  });

  test('both payout reads are reachable, and an API key cannot use them', async () => {
    const list = await authed('/v1/payouts');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual((list.body as { data: unknown[] }).data, []);

    const one = await authed(`/v1/payouts/${newId('payout')}`);
    assert.equal(one.status, 404, 'the handler answers, rather than the router');

    // `openapi.yaml` declares both `sessionAuth` only, where every other settlement read
    // also offers `apiKeyAuth`. A payout read exposes the destination addresses a wallet
    // has withdrawn to, so a key is refused.
    const keyReply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'settlement-key-1' },
      body: { label: 'probe', scopes: ['balance:read', 'receipts:read'], daily_cap_uc: 1000 },
    });
    assert.equal(keyReply.status, 201, JSON.stringify(keyReply.body));
    const secret = (keyReply.body as { secret: string }).secret;

    for (const path of ['/v1/payouts', `/v1/payouts/${newId('payout')}`]) {
      const refused = await app.server.handle({
        method: 'GET',
        path,
        headers: { authorization: `Bearer ${secret}` },
      });
      assert.equal(refused.status, 403, path);
      const error = (refused.body as {
        error: { code: string; message: string; details: Record<string, unknown> };
      }).error;
      // The code is `session_required`, not `api_key_scope_insufficient`.
      assert.equal(error.code, 'session_required');
      // It must not name a scope. §2.4 forbids any key from holding `payouts:write`, so
      // naming it as missing would send an integrator looking for a way to grant it.
      // The whole object is compared, so an added scope list fails too.
      assert.deepEqual(error.details, { required_credential: 'session' });
      assert.match(error.message, /needs a signed-in session\. No API key scope grants it\./);
    }

    // The same key reads deposits, which the contract does offer it, so the refusal
    // above is the contract's line and not a broken credential.
    const deposits = await app.server.handle({
      method: 'GET',
      path: '/v1/deposits',
      headers: { authorization: `Bearer ${secret}` },
    });
    assert.equal(deposits.status, 200, JSON.stringify(deposits.body));
  });

  test('the topup intent read is reachable, and an API key cannot use it', async () => {
    // Session only, per the contract. The read is safe to mount where `submit` is not:
    // it reports an expired intent without writing and consumes nothing.
    const mine = await authed(`/v1/topups/intents/${newId('topupIntent')}`);
    assert.equal(mine.status, 404, 'the handler answers, not the router');

    const keyReply = await app.server.handle({
      method: 'POST',
      path: '/v1/keys',
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'settlement-key-2' },
      body: { label: 'probe2', scopes: ['balance:read'], daily_cap_uc: 1000 },
    });
    const secret = (keyReply.body as { secret: string }).secret;
    const refused = await app.server.handle({
      method: 'GET',
      path: `/v1/topups/intents/${newId('topupIntent')}`,
      headers: { authorization: `Bearer ${secret}` },
    });
    assert.equal(refused.status, 403, 'a key may not read a top-up intent');
  });

  test('the four write paths are still absent, and POST to a read path is 405', async () => {
    // §11: "405 — Path exists, method does not." `/v1/payouts` has a GET, so a POST is
    // a method refusal rather than a missing path.
    const reply = await app.server.handle({
      method: 'POST',
      path: '/v1/payouts',
      headers: { authorization: `Bearer ${token}` },
      body: { amount_uc: 1_000_000, asset: 'USDG' },
    });
    assert.equal(reply.status, 405, JSON.stringify(reply.body));

    // `POST /v1/topups/intents` has no route at all, so it is 404, and
    // `/v1/topups/intents/:id/submit` likewise. A 202 from `submit` would promise a
    // deposit and burn a single-use authorisation nonce for one that never arrives.
    for (const path of ['/v1/topups/intents', `/v1/topups/intents/${newId('topupIntent')}/submit`]) {
      const topup = await app.server.handle({
        method: 'POST',
        path,
        headers: { authorization: `Bearer ${token}` },
        body: { asset: 'USDG', amount_uc: 5_000_000 },
      });
      assert.equal(topup.status, 404, path);
    }
  });
});

/* ====================================================== the composition root's parts */

describe('the composition root', { skip }, () => {
  test('callerOf projects the wallet row rather than reading it again', async () => {
    // Two reads of one row could disagree about whether a wallet is frozen, and
    // `address` must come off the row because a caller-named payout destination is a
    // payout to anywhere.
    const me = await authed('/v1/me');
    assert.equal(me.status, 200);
    const wallet = (me.body as { wallet: { id: string; address: string } }).wallet;

    const { authenticate } = await import('../auth/sessions.ts');
    const credential = await authenticate(app.pool, { token, nowIso: serverClock.nowIso() });
    const caller = callerOf(credential);
    assert.equal(caller.walletId, wallet.id);
    assert.equal(caller.address, wallet.address);
    assert.equal(caller.credential, 'session');
    assert.equal(caller.status, 'active');
    assert.equal(caller.sanctionsStatus, 'unchecked', 'nothing has screened it yet');
  });

  test('the incident store writes a row a human can read', async () => {
    const store = pgIncidentStore(app.pool);
    const opened = await store.open({
      kind: 'payment_anomaly',
      walletId: null,
      refType: 'deposit',
      refId: 'dep_probe',
      severity: 'high',
      detail: { reason: 'composition root probe' },
      openedAt: serverClock.nowIso(),
    });
    const row = await app.pool.one<{ kind: string; state: string; severity: string }>(
      'SELECT kind, state, severity FROM incidents WHERE id = $1',
      [opened.id],
    );
    assert.deepEqual(row, { kind: 'payment_anomaly', state: 'open', severity: 'high' });
  });
});
