/**
 * The contract harness's conformance suite, run against this server as a test.
 *
 * It is the same library `scripts/conformance.ts` uses, `test/harness/conformance.ts`,
 * pointed at a real socket, restricted to the auth, balance, keys and health operations.
 *
 * `POST /v1/auth/logout` revokes the presenting session, as `openapi.yaml` specifies. A
 * run that sent it with the suite's own token would get `401 session_revoked` on every
 * later operation, so the run is given a disposable session for it.
 *
 * The two product promises go through `getInstance` and `getOutput`, which are outside
 * this slice, so the suite reports them out of scope. This file builds the two fixtures
 * and asserts the promises against the database instead.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { runConformance, formatReport } from '../../test/harness/conformance.ts';
import { operations } from '../../test/harness/contract.ts';
import { createApp, type App } from './index.ts';
import { charge, refund } from '../ledger/index.ts';
import { newId } from '../ledger/ids.ts';
import {
  addressFromPrivateKey,
  privateKeyFromScalar,
  signDigest,
} from '../auth/crypto.ts';
import { eip191Hash } from '../auth/message.ts';
import { seedCatalog, skipReason, topUp } from '../ledger/testing.ts';
import { withDatabase } from '../db/pool.ts';
import { Pool } from '../ledger/db.ts';

const skip = skipReason();
const BASE_URL = process.env['DATABASE_URL'] ?? '';
const dbName = `watt_contract_${process.pid}`;

/** The tags of this slice, from `scripts/conformance.ts`'s own table. */
const API_TAGS = ['auth', 'balance', 'keys', 'health'];

let app: App;
let baseUrl = '';
let token = '';
let apiKey = '';
let walletId = '';
let disposableToken = '';
let neverStartedInstanceId = '';
let failedOutputId = '';

/**
 * The signer. `signDigest` is the library, with `prehash: false`; see `crypto.ts`.
 *
 * There is no signing on any production path; a fixture needs one so it can present a
 * real signature.
 */
const TEST_KEY = privateKeyFromScalar(BigInt(`0x${'ab'.repeat(31)}cd`));

/** One full sign-in over HTTP: nonce, sign, verify. */
async function signInOverHttp(): Promise<{ session_token: string; wallet: { id: string } }> {
  const address = addressFromPrivateKey(TEST_KEY);

  const nonceReply = await fetch(`${baseUrl}/v1/auth/nonce`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ address }),
  });
  const issued = (await nonceReply.json()) as { nonce: string; statement: string };

  const verified = await fetch(`${baseUrl}/v1/auth/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      nonce: issued.nonce,
      signature: signDigest(TEST_KEY, eip191Hash(issued.statement)),
    }),
  });
  const signedIn = (await verified.json()) as { session_token: string; wallet: { id: string } };
  assert.equal(verified.status, 201, JSON.stringify(signedIn));
  return signedIn;
}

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
    ipSalt: 'contract-salt',
    version: 'contract-test',
    log: () => {},
  });
  const port = await app.server.listen(0);
  baseUrl = `http://127.0.0.1:${port}`;

  // Sign in over HTTP, the way a client does.
  const signedIn = await signInOverHttp();
  token = signedIn.session_token;
  walletId = signedIn.wallet.id;

  // A second session of the same wallet, for the run to burn on `logout`. §3 of
  // openapi.yaml: "Revokes the presenting session token. Other sessions are untouched."
  disposableToken = (await signInOverHttp()).session_token;

  const keyReply = await fetch(`${baseUrl}/v1/keys`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
      'idempotency-key': 'contract-test-key',
    },
    body: JSON.stringify({
      label: 'conformance',
      scopes: ['balance:read', 'keys:read', 'receipts:read', 'outputs:read'],
      daily_cap_uc: 1_000_000,
    }),
  });
  const keyBody = (await keyReply.json()) as { secret: string };
  assert.equal(keyReply.status, 201, JSON.stringify(keyBody));
  apiKey = keyBody.secret;

  // The two promise fixtures. Neither state can be created from outside the API, which is
  // why the suite takes ids rather than making them.
  const catalog = await seedCatalog(app.pool);
  await topUp(app.pool, { walletId, amountUc: 10_000_000 });
  const now = new Date().toISOString();

  neverStartedInstanceId = newId('instance');
  await app.pool.query(
    `INSERT INTO instances
       (id, wallet_id, machine_class_id, requested, state, rate_uc_per_hour, attempt_count,
        requested_at, stop_reason)
     VALUES ($1, $2, $3, '{"class":"rtx4090-24"}'::jsonb, 'failed', 210000, 2, now(), 'never_answered')`,
    [neverStartedInstanceId, walletId, catalog.machineClassId],
  );

  failedOutputId = newId('output');
  await app.pool.query(
    `INSERT INTO outputs
       (id, wallet_id, model_id, kind, unit_count, quoted_uc, charged_uc, state,
        prompt_digest, prompt_chars, expires_at)
     VALUES ($1, $2, $3, 'image', 1, 3000, 0, 'quoted', $4, 12, $5)`,
    [failedOutputId, walletId, catalog.modelId, 'a'.repeat(64), '2026-11-28T14:00:00.000Z'],
  );
  const charged = await charge(app.pool, {
    idempotencyKey: `output:${failedOutputId}`,
    walletId,
    apiKeyId: null,
    kind: 'output',
    amountUc: 3000,
    providerCostUc: 2097,
    providerId: catalog.providerId,
    costBasis: { unit: 'output', price_uc_per_unit: 3000, unit_count: 1 },
    providerCostBasis: 'estimated',
    ref: { type: 'output', id: failedOutputId },
    receiptWhat: 'picture · wide',
    receiptWindow: { from: now, to: now },
    productLine: 'output',
    source: 'balance',
    bookingId: null,
    occurredAt: now,
  });
  const refunded = await refund(app.pool, {
    idempotencyKey: `output-refund:${failedOutputId}`,
    walletId,
    kind: 'output_failed',
    amountUc: 3000,
    chargeEntryId: charged.entryId,
    providerCostReversalUc: 0,
    ref: { type: 'output', id: failedOutputId },
    receiptWhat: 'refund · picture · wide',
    receiptWindow: { from: now, to: now },
    productLine: 'output',
    actor: null,
    occurredAt: now,
  });
  await app.pool.query(
    `UPDATE outputs
        SET state = 'failed', failure_code = 'provider_timeout', charged_uc = 3000,
            refunded_uc = 3000, provider_cost_uc = 2097, ledger_entry_id = $2, refund_entry_id = $3
      WHERE id = $1`,
    [failedOutputId, charged.entryId, refunded.entryId],
  );
});

after(async () => {
  if (skip) return;
  await app?.close();
  const admin = Pool.fromUrl(BASE_URL, { max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  } finally {
    await admin.end();
  }
});

describe('the core slice conforms to the contract', { skip }, () => {
  test('every operation in the slice passes, mutations included', async () => {
    const report = await runConformance({
      baseUrl,
      sessionToken: token,
      apiKey,
      allowMutations: true,
      only: apiOperations(),
      // `logout` revokes the credential presenting it, so it is sent with a disposable
      // session rather than the suite's own token.
      disposableSessionTokens: [disposableToken],
      pathValues: { instance_id: neverStartedInstanceId, output_id: failedOutputId },
      scenarios: { neverStartedInstanceId, failedOutputId },
    });

    assert.deepEqual(
      report.failures,
      [],
      `the contract and this server disagree:\n${formatReport(report)}`,
    );
    assert.ok(report.checked > 0, 'the run checked something');
    assert.equal(report.passed, report.checked);
    assert.deepEqual(
      report.skipped,
      [],
      'every operation the API serves is exercised, logout included — nothing is skipped here now',
    );
  });

  test('the suite finds the money edge kept', async () => {
    const report = await runConformance({
      baseUrl,
      sessionToken: token,
      allowMutations: true,
      only: apiOperations(),
      // This run does not reach `logout`: it checks a promise, not the operations.
      skip: ['logout'],
    });
    const money = report.promises.find((promise) => promise.promise.includes('non-integer'));
    assert.equal(money?.status, 'kept', money?.detail);
  });

  test('logout revokes the presenting session and no other', async () => {
    // `openapi.yaml`: "Revokes the presenting session token. Other sessions are
    // untouched." A different wallet from the suite's own is used, so logging it out
    // cannot touch the session every other test in this file is holding.
    const otherKey = privateKeyFromScalar(BigInt(`0x${'ef'.repeat(31)}01`));
    const address = addressFromPrivateKey(otherKey);
    const nonceReply = await fetch(`${baseUrl}/v1/auth/nonce`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ address }),
    });
    const issued = (await nonceReply.json()) as { nonce: string; statement: string };
    const verified = await fetch(`${baseUrl}/v1/auth/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        nonce: issued.nonce,
        signature: signDigest(otherKey, eip191Hash(issued.statement)),
      }),
    });
    const other = (await verified.json()) as { session_token: string };

    const out = await fetch(`${baseUrl}/v1/auth/logout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${other.session_token}` },
    });
    assert.equal(out.status, 204);

    // That token is revoked.
    const after = await fetch(`${baseUrl}/v1/me`, {
      headers: { authorization: `Bearer ${other.session_token}` },
    });
    assert.equal(after.status, 401);

    // This run's token is untouched.
    const mine = await fetch(`${baseUrl}/v1/me`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(mine.status, 200);
  });
});

describe('the two product promises, as far as this slice can prove them', { skip }, () => {
  test('the suite reports them out of scope, and says why', async () => {
    // Both promise checks go through `getInstance` and `getOutput`, which are not in
    // this run. If they stop being filtered out, this test fails and the promises can
    // be checked by the suite directly.
    const report = await runConformance({
      baseUrl,
      sessionToken: token,
      allowMutations: false,
      only: apiOperations(),
      skip: ['logout'],
      scenarios: { neverStartedInstanceId, failedOutputId },
    });

    const instance = report.promises.find((promise) => promise.promise.includes('never answered'));
    const output = report.promises.find((promise) => promise.promise.includes('left the user whole'));
    assert.equal(instance?.status, 'out_of_scope');
    assert.match(instance?.detail ?? '', /getInstance is not in this run/);
    assert.equal(output?.status, 'out_of_scope');
    assert.match(output?.detail ?? '', /getOutput is not in this run/);
  });

  test('a machine that never answered was charged nothing, against the ledger', async () => {
    const row = await app.pool.one<{
      state: string;
      answered_at: string | null;
      metered_seconds: number;
      charged_uc: number;
    }>(
      'SELECT state, answered_at, metered_seconds, charged_uc FROM instances WHERE id = $1',
      [neverStartedInstanceId],
    );
    assert.equal(row?.state, 'failed');
    assert.equal(row?.answered_at, null, 'the meter never had a zero');
    assert.equal(row?.metered_seconds, 0);
    assert.equal(row?.charged_uc, 0);

    // Invariant I13: not "charged zero" but "no entry exists".
    const entries = await app.pool.one<{ n: number }>(
      `SELECT count(*)::bigint AS n FROM ledger_entries WHERE ref_type = 'instance' AND ref_id = $1`,
      [neverStartedInstanceId],
    );
    assert.equal(entries?.n, 0, 'there is nothing to refund because nothing happened');
  });

  test('a failed output left the user whole, against the ledger', async () => {
    const row = await app.pool.one<{
      state: string;
      charged_uc: number;
      refunded_uc: number;
      provider_cost_uc: number;
    }>(
      'SELECT state, charged_uc, refunded_uc, provider_cost_uc FROM outputs WHERE id = $1',
      [failedOutputId],
    );
    assert.equal(row?.state, 'failed');
    assert.equal(row?.charged_uc, 3000);
    assert.equal(row?.refunded_uc, row?.charged_uc, 'out_failed_is_free');
    assert.equal(row?.provider_cost_uc, 2097, 'the provider cost stands — we ate it');

    // The wallet's balance is exactly what it deposited.
    const balance = await app.pool.one<{ balance_uc: number }>(
      'SELECT balance_uc FROM balances WHERE wallet_id = $1',
      [walletId],
    );
    assert.equal(balance?.balance_uc, 10_000_000);
  });

  test('the fixture ids have the shapes the suite takes', () => {
    // Printed so the ids are in the test output.
    assert.match(neverStartedInstanceId, /^ins_/);
    assert.match(failedOutputId, /^out_/);
    console.log(
      `  --never-started ${neverStartedInstanceId} --failed-output ${failedOutputId}`,
    );
  });
});

/** The operation ids in this slice, by tag, matching `scripts/conformance.ts`'s own table. */
function apiOperations(): string[] {
  return operations()
    .filter((op) => op.tags.some((tag) => API_TAGS.includes(tag)))
    .map((op) => op.operationId);
}
