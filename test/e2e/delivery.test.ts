/**
 * The journey a customer takes, against the real server, over a real socket.
 *
 * `journey.test.ts` drives the harness and shows that the pieces of the contract
 * compose. This drives the deployed application: `createApp`, its routes, its job loop,
 * its object store, and an HTTP server on a port. Sign in with a signature the server has
 * to recover an address from, buy an output, download the bytes, check the ledger.
 *
 * Other tests reach the API through `handle()`, which returns the string the route
 * produced, so they cannot detect bytes corrupted by passing through a string field.
 * This test uses a socket and asserts on the bytes rather than on the status code.
 *
 * The provider here is the local placeholder, so the assertions are about the path
 * (charged, screened, stored, delivered, receipted) rather than about what a model
 * produced. Swapping in a real provider must not change them.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createApp, type App } from '../../src/api/index.ts';
import { addressFromPrivateKey, signDigest } from '../../src/auth/crypto.ts';
import { eip191Hash } from '../../src/auth/message.ts';
import { withDatabase } from '../../src/db/pool.ts';
import { outputsFixture, skipReason, TEST_IP_SALT, type Fixture } from '../../src/outputs/testing/fixture.ts';
import { outputsContext } from '../../src/outputs/wiring.ts';
import { createMarker } from '../../src/providers/marker.ts';
import { placeholderProvider, LABEL_TOP } from '../../src/providers/placeholder.ts';
import { selfGeneratedScreener } from '../../src/providers/self-generated.ts';
import { demoCredit } from '../../src/api/demo-credit.ts';
import { grant } from '../../src/ledger/index.ts';
import { newId } from '../../src/ledger/ids.ts';

const PNG_MAGIC = '89504e470d0a1a0a';

describe('a customer buys an output', { skip: skipReason() }, () => {
  let fixture: Fixture;
  let app: App;
  let base: string;

  before(async () => {
    fixture = await outputsFixture('e2edelivery');
    const marker = createMarker();
    app = await createApp({
      databaseUrl: withDatabase(process.env['DATABASE_URL'] ?? '', fixture.databaseName),
      ipSalt: TEST_IP_SALT,
      outputs: outputsContext({
        pool: fixture.pool,
        ipSalt: TEST_IP_SALT,
        now: () => new Date(),
        provider: placeholderProvider({ marker }),
        screeningProvider: selfGeneratedScreener(marker),
      }),
    });
    const port = await app.server.listen(0);
    base = `http://127.0.0.1:${String(port)}`;
  });

  after(async () => {
    await app.close();
    await fixture.close();
  });

  /** A browser's half of sign-in, done the way `web/index.html` does it. */
  async function signIn(): Promise<{ token: string; walletId: string; address: string }> {
    const priv = Buffer.from(newId('wallet').padEnd(64, '7').slice(0, 64).replace(/[^0-9a-f]/gi, '3'), 'hex');
    const address = addressFromPrivateKey(priv);

    const nonce = await post('/v1/auth/nonce', { address });
    assert.equal(nonce.status, 201, JSON.stringify(nonce.body));

    const signature = signDigest(priv, eip191Hash(nonce.body['statement'] as string));
    const verified = await post('/v1/auth/verify', { nonce: nonce.body['nonce'], signature });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));

    return {
      token: verified.body['session_token'] as string,
      walletId: (verified.body['wallet'] as { id: string }).id,
      address,
    };
  }

  async function post(path: string, body: unknown, token?: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(base + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': crypto.randomUUID(),
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async function get(path: string, token: string): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  test('signs in, pays, and receives bytes that survived the wire', async () => {
    const { token, walletId } = await signIn();

    /* Credit through the same primitive the demo deployment uses, so this exercises that
     * path too rather than inserting a balance row by hand. */
    assert.equal(await demoCredit(fixture.pool, 50_000).forNewWallet(walletId, new Date().toISOString()), 'granted');

    const before = await get('/v1/balance', token);
    assert.equal(before.body['balance_uc'], 50_000);
    assert.equal(before.body['refundable_uc'], 0, 'a grant must never be withdrawable');

    const models = await (await fetch(`${base}/v1/models`)).json() as { data: Array<Record<string, unknown>> };
    const picture = models.data.find((model) => model['kind'] === 'image');
    assert.ok(picture !== undefined, 'the catalog has no image model');
    const price = picture['price_uc_per_unit'] as number;

    const made = await post('/v1/outputs', { model: picture['slug'], prompt: 'a lighthouse at dusk' }, token);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    assert.equal(made.body['state'], 'ready');
    assert.equal(made.body['charged_uc'], price);
    assert.equal(made.body['refunded_uc'], 0);

    /* The bytes, over the socket. `arrayBuffer`, not `text`: reading binary as text
     * hides corruption. */
    const file = await fetch(base + String(made.body['file_url']), {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'image/png');
    const bytes = Buffer.from(await file.arrayBuffer());

    assert.equal(bytes.subarray(0, 8).toString('hex'), PNG_MAGIC, 'the PNG header did not survive the wire');
    assert.equal(bytes.byteLength, made.body['bytes'], 'the delivered length is not the length the API reported');
    assert.equal(file.headers.get('content-length'), String(bytes.byteLength));
    assert.ok(
      bytes.toString('latin1').includes(LABEL_TOP),
      'the delivered file does not carry the statement that it is a placeholder',
    );

    const after = await get('/v1/balance', token);
    assert.equal(after.body['balance_uc'], 50_000 - price, 'the charge was not kept');
    assert.equal(after.body['refundable_uc'], 0);

    const receipts = await get('/v1/receipts', token);
    const kinds = (receipts.body['data'] as Array<Record<string, unknown>>).map((row) => row['kind']);
    assert.deepEqual([...kinds].sort(), ['grant', 'output'], `unexpected receipts: ${kinds.join(', ')}`);
  });

  test('a kind the provider cannot make leaves the customer exactly whole', async () => {
    const { token, walletId } = await signIn();
    await grant(fixture.pool, {
      idempotencyKey: `e2e-${walletId}`,
      walletId,
      grantId: newId('ledgerEntry').replace(/^led_/, 'grt_'),
      campaign: 'e2e',
      amountUc: 100_000,
      receiptWhat: 'credit · e2e',
      occurredAt: new Date().toISOString(),
    });

    const models = await (await fetch(`${base}/v1/models`)).json() as { data: Array<Record<string, unknown>> };
    const clip = models.data.find((model) => model['kind'] === 'clip');
    assert.ok(clip !== undefined, 'the catalog has no clip model');

    const before = await get('/v1/balance', token);
    const made = await post('/v1/outputs', { model: clip['slug'], prompt: 'waves on a shore' }, token);

    /* 502 and not 503: the charge happens before the provider is called, so a provider
     * that cannot do the job is a reversal, not a refusal. The customer must not be able
     * to tell the difference from their balance. */
    assert.equal(made.status, 502, JSON.stringify(made.body));
    const after = await get('/v1/balance', token);
    assert.equal(after.body['balance_uc'], before.body['balance_uc'], 'the refund did not restore the balance');
    assert.equal(after.body['refundable_uc'], 0, 'a refund turned granted credit into withdrawable credit');
  });

  test('an unpaid wallet is refused before anything is charged', async () => {
    const { token } = await signIn();
    const models = await (await fetch(`${base}/v1/models`)).json() as { data: Array<Record<string, unknown>> };
    const picture = models.data.find((model) => model['kind'] === 'image')!;

    const made = await post('/v1/outputs', { model: picture['slug'], prompt: 'anything' }, token);
    assert.equal(made.status, 402);

    const receipts = await get('/v1/receipts', token);
    assert.deepEqual(receipts.body['data'], [], 'a refused purchase wrote a receipt');
  });
});
