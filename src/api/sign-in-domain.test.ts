/**
 * The sign-in message names the site the wallet is looking at.
 *
 * A wallet that reads the message as EIP-4361 refuses one whose domain does not match
 * the page asking for the signature. The console can be served from the platform's host
 * rather than the canonical domain, so the message must be able to name that host. The
 * tests drive the route, because the host only exists on a request.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createApp, type App } from './index.ts';
import { skipReason } from '../ledger/testing.ts';
import { withDatabase } from '../db/pool.ts';
import { Pool } from '../ledger/db.ts';
import { toChecksumAddress } from '../auth/message.ts';

const skip = skipReason();
const BASE_URL = process.env['DATABASE_URL'] ?? '';
const dbName = `watt_sign_in_domain_${process.pid}`;
const HOST = 'watt-production-95febbe9.up.railway.app';
const ADDRESS = '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1';

let app: App;

async function statementFor(headers: Record<string, string>): Promise<string> {
  const reply = await app.server.handle({ method: 'POST', path: '/v1/auth/nonce', headers, body: { address: ADDRESS } });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  return (reply.body as { statement: string }).statement;
}

describe('the domain a sign-in message names', { skip }, () => {
  before(async () => {
    const admin = Pool.fromUrl(BASE_URL, { max: 1 });
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await admin.end();
    }
    app = await createApp({
      databaseUrl: withDatabase(BASE_URL, dbName),
      ipSalt: 'sign-in-domain-salt',
      log: () => {},
      signInDomains: ['watt.locker', HOST],
    });
  });

  after(async () => {
    await app.close();
    const admin = Pool.fromUrl(BASE_URL, { max: 1 });
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await admin.end();
    }
  });

  test('is the host the console was loaded from, with a URI to match', async () => {
    const statement = await statementFor({ host: HOST });
    const lines = statement.split('\n');
    assert.equal(lines[0], `${HOST} wants you to sign in with your Ethereum account:`);
    assert.equal(lines[1], toChecksumAddress(ADDRESS));
    assert.ok(lines.includes(`URI: https://${HOST}`), statement);
  });

  test('prefers the host the browser used, behind an edge proxy', async () => {
    const statement = await statementFor({ host: 'internal-10-0-0-7:8080', 'x-forwarded-host': HOST });
    assert.match(statement, new RegExp(`^${HOST.replace(/\./g, '\\.')} wants you`));
  });

  test('follows the page the browser says it is on, over the host this API answers at', async () => {
    /* A console on one host calling an API on another: the wallet compares the message
     * with the page, and the browser names the page in `Origin`. */
    const statement = await statementFor({ origin: `https://${HOST}`, host: 'api.internal:8080' });
    assert.match(statement, new RegExp(`^${HOST.replace(/\./g, '\\.')} wants you`));
    const fake = await statementFor({ origin: 'https://evil.example', host: HOST });
    assert.match(fake, new RegExp(`^${HOST.replace(/\./g, '\\.')} wants you`), 'an origin that is not ours is ignored, not trusted');
  });

  test('is the canonical domain for a host that is not ours', async () => {
    const statement = await statementFor({ host: 'evil.example', 'x-forwarded-host': 'evil.example' });
    assert.match(statement, /^watt\.locker wants you/);
    assert.ok(!statement.includes('evil.example'));
  });

  test('verifies the same way whichever domain it named', async () => {
    /* The stored statement is what gets verified, so naming a different host changes
     * nothing about the signature check. Signed and verified end to end. */
    const { addressFromPrivateKey, privateKeyFromScalar, signDigest } = await import('../auth/crypto.ts');
    const { eip191Hash } = await import('../auth/message.ts');
    const key = privateKeyFromScalar(0xabcdefn);
    const address = addressFromPrivateKey(key);
    const issued = await app.server.handle({ method: 'POST', path: '/v1/auth/nonce', headers: { host: HOST }, body: { address } });
    const body = issued.body as { nonce: string; statement: string };
    assert.ok(body.statement.startsWith(HOST));
    const verified = await app.server.handle({
      method: 'POST',
      path: '/v1/auth/verify',
      body: { nonce: body.nonce, signature: signDigest(key, eip191Hash(body.statement)) },
    });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));
  });
});
