/**
 * A top-up by plain USDG transfer, end to end through the routes.
 *
 * Driven through `createApp` and `app.server.handle`, with a scripted chain and a real
 * database, because the property under test belongs to the whole path: a hash the
 * signed-in wallet submits credits its own balance, once, at depth, and only if the
 * chain says the money moved from that wallet to the treasury in that amount.
 *
 * The chain double answers `getTransaction` and `confirmations` from a table the test
 * writes. Nothing here talks to Robinhood Chain; `src/chain/rpc.test.ts` covers reading
 * a real receipt's shape.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createApp, type App } from '../api/index.ts';
import { CURVE_ORDER } from '../auth/crypto.ts';
import { eip191Hash } from '../auth/message.ts';
import { skipReason } from '../ledger/testing.ts';
import { withDatabase } from '../db/pool.ts';
import { Pool } from '../ledger/db.ts';
import { DenylistProvider } from '../safety/sanctions/stub-provider.ts';
import { CHAIN_ID } from '../chain/constants.ts';
import type { ChainClient, ChainTransactionView } from '../chain/ports.ts';
import type { TransferLog, TransferLogReader } from '../chain/rpc.ts';
import { transferCalldata } from './transfer-topups.ts';

const skip = skipReason();
const BASE_URL = process.env['DATABASE_URL'] ?? '';
const dbName = `watt_transfer_topups_${process.pid}`;

const TREASURY = '0x11960486fe86bd0edd16b0e74bef95dd8691092a';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const SANCTIONED_SEED = '5a';

/** A chain the test writes: one view and one confirmation count per hash. */
class ScriptedChain implements ChainClient, TransferLogReader {
  readonly chainId = CHAIN_ID;
  readonly txs = new Map<string, ChainTransactionView>();
  readonly depth = new Map<string, number>();
  /** Block timestamps in seconds, by block number; a transfer's block is its own. */
  readonly times = new Map<number, number>();
  headBlock = 1_000;
  private nextBlock = 1_000;

  async transfersTo(args: { from: string; to: string; fromBlock: number }): Promise<readonly TransferLog[]> {
    return [...this.txs.values()]
      .filter((t) => !t.reverted && t.from === args.from.toLowerCase() && t.to === args.to.toLowerCase() && t.blockNumber >= args.fromBlock)
      .map((t) => ({ hash: t.hash, logIndex: t.logIndex, blockNumber: t.blockNumber, from: t.from, to: t.to, value: t.value }));
  }
  async blockTimestamp(blockNumber: number): Promise<number> {
    return this.times.get(blockNumber) ?? Math.floor(Date.now() / 1000);
  }

  head(): number {
    return this.headBlock;
  }
  getTransaction(hash: string): ChainTransactionView | null {
    return this.txs.get(hash) ?? null;
  }
  confirmations(hash: string): number {
    return this.txs.has(hash) ? (this.depth.get(hash) ?? 1) : 0;
  }
  submitTransferWithAuthorization(): never {
    throw new Error('not in these tests');
  }
  submitTransfer(): never {
    throw new Error('not in these tests');
  }
  writeSeal(): never {
    throw new Error('not in these tests');
  }
  authorizationTypedData(): never {
    throw new Error('not in these tests');
  }

  /** A USDG transfer to the treasury, mined, from `from`, for `value` base units. */
  pay(hash: string, from: string, value: string, options: { to?: string; reverted?: boolean; atSeconds?: number } = {}): void {
    this.nextBlock += 1;
    if (options.atSeconds !== undefined) this.times.set(this.nextBlock, options.atSeconds);
    this.txs.set(hash, {
      hash,
      blockNumber: this.nextBlock,
      logIndex: 3,
      from: from.toLowerCase(),
      to: options.to ?? TREASURY,
      asset: 'USDG',
      value,
      kind: 'transfer',
      payload: null,
      reverted: options.reverted ?? false,
    });
  }
}

let app: App;
let chain: ScriptedChain;
let sanctionedAddress = '';

type Signed = { token: string; walletId: string; address: string };

async function signIn(seed: string): Promise<Signed> {
  const { addressFromPrivateKey, privateKeyFromScalar, signDigest } = await import('../auth/crypto.ts');
  const privateKey = privateKeyFromScalar(BigInt(`0x${seed}`) % CURVE_ORDER);
  const address = addressFromPrivateKey(privateKey);
  const nonce = await app.server.handle({ method: 'POST', path: '/v1/auth/nonce', body: { address } });
  assert.equal(nonce.status, 201, JSON.stringify(nonce.body));
  const issued = nonce.body as { nonce: string; statement: string };
  const verified = await app.server.handle({
    method: 'POST',
    path: '/v1/auth/verify',
    body: { nonce: issued.nonce, signature: signDigest(privateKey, eip191Hash(issued.statement)) },
  });
  assert.equal(verified.status, 201, JSON.stringify(verified.body));
  const result = verified.body as { session_token: string; wallet: { id: string } };
  return { token: result.session_token, walletId: result.wallet.id, address: address.toLowerCase() };
}

async function addressOf(seed: string): Promise<string> {
  const { addressFromPrivateKey, privateKeyFromScalar } = await import('../auth/crypto.ts');
  return addressFromPrivateKey(privateKeyFromScalar(BigInt(`0x${seed}`) % CURVE_ORDER)).toLowerCase();
}

let keyCounter = 0;
async function post(
  token: string,
  path: string,
  body: Record<string, unknown>,
  key = `transfer-test-key-${String((keyCounter += 1))}`,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const reply = await app.server.handle({
    method: 'POST',
    path,
    headers: { authorization: `Bearer ${token}`, 'idempotency-key': key },
    body,
  });
  return { status: reply.status, body: reply.body as Record<string, unknown> };
}

async function balanceOf(token: string): Promise<Record<string, number>> {
  const reply = await app.server.handle({
    method: 'GET',
    path: '/v1/balance',
    headers: { authorization: `Bearer ${token}` },
  });
  return reply.body as Record<string, number>;
}

function hash(n: number): string {
  return `0x${n.toString(16).padStart(64, '0')}`;
}

describe('a top-up by plain USDG transfer', { skip }, () => {
  before(async () => {
    const admin = Pool.fromUrl(BASE_URL, { max: 1 });
    try {
      await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
      await admin.query(`CREATE DATABASE ${dbName}`);
    } finally {
      await admin.end();
    }
    chain = new ScriptedChain();
    sanctionedAddress = await addressOf(SANCTIONED_SEED);
    app = await createApp({
      databaseUrl: withDatabase(BASE_URL, dbName),
      ipSalt: 'transfer-topups-salt',
      version: 'test',
      log: () => {},
      deposits: {
        chain,
        logs: chain,
        treasuryAddress: TREASURY,
        usdgAddress: USDG,
        sanctions: new DenylistProvider({ blocked: [sanctionedAddress], listVersion: 'test' }),
        receiptWaitMs: 0,
      },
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

  test('an intent says exactly what to send, and nothing lands until twelve confirmations', async () => {
    const me = await signIn('a1');
    const created = await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 20_000_000, method: 'transfer' });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const transfer = created.body['transfer'] as Record<string, unknown>;
    assert.equal(transfer['chain_id'], 4663);
    assert.equal(transfer['token_address'], USDG);
    assert.equal(transfer['pay_to'], TREASURY);
    assert.equal(transfer['asset_amount'], '20000000', 'one base unit per micro-credit');
    assert.equal(transfer['data'], transferCalldata(TREASURY, '20000000'));
    assert.equal(
      transfer['data'],
      '0xa9059cbb00000000000000000000000011960486fe86bd0edd16b0e74bef95dd8691092a' +
        '0000000000000000000000000000000000000000000000000000000001312d00',
      'transfer(treasury, 20 USDG), ABI-encoded by hand and checked by eye',
    );

    chain.pay(hash(1), me.address, '20000000');
    const submitted = await post(me.token, `/v1/topups/intents/${String(created.body['id'])}/submit`, { tx_hash: hash(1) });
    assert.equal(submitted.status, 202, JSON.stringify(submitted.body));
    assert.equal(submitted.body['state'], 'detected');
    assert.equal(submitted.body['method'], 'transfer');
    assert.equal(submitted.body['credited_uc'], 20_000_000);

    chain.depth.set(hash(1), 5);
    await app.runDepositJobsOnce();
    assert.equal((await balanceOf(me.token))['balance_uc'], 0, 'credited before it was final');

    chain.depth.set(hash(1), 12);
    await app.runDepositJobsOnce();
    const balance = await balanceOf(me.token);
    assert.equal(balance['balance_uc'], 20_000_000);
    assert.equal(balance['refundable_uc'], 20_000_000, 'deposited money is money that can leave again');

    await app.runDepositJobsOnce();
    assert.equal((await balanceOf(me.token))['balance_uc'], 20_000_000, 'a second pass credited again');
  });

  test('a resubmission reads the deposit back, and a second intent cannot claim the same transfer', async () => {
    const me = await signIn('a2');
    const first = await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 10_000_000, method: 'transfer' });
    chain.pay(hash(2), me.address, '10000000');
    const one = await post(me.token, `/v1/topups/intents/${String(first.body['id'])}/submit`, { tx_hash: hash(2) });
    const again = await post(me.token, `/v1/topups/intents/${String(first.body['id'])}/submit`, { tx_hash: hash(2) });
    assert.equal(one.status, 202);
    assert.equal(again.status, 202);
    assert.equal(again.body['id'], one.body['id'], 'the same transfer made a second deposit');

    const second = await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 10_000_000, method: 'transfer' });
    const stolen = await post(me.token, `/v1/topups/intents/${String(second.body['id'])}/submit`, { tx_hash: hash(2) });
    assert.equal(stolen.status, 409, JSON.stringify(stolen.body));

    chain.depth.set(hash(2), 12);
    await app.runDepositJobsOnce();
    assert.equal((await balanceOf(me.token))['balance_uc'], 10_000_000, 'one transfer, one credit');
  });

  test('a transfer from another wallet credits nobody, even with its hash', async () => {
    /* The attack this path refuses: watch the chain for somebody's transfer to the
     * treasury, open an intent for the same amount, and submit their hash. */
    const victim = await signIn('a3');
    const thief = await signIn('a4');
    chain.pay(hash(3), victim.address, '7000000');
    const intent = await post(thief.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 7_000_000, method: 'transfer' });
    const claimed = await post(thief.token, `/v1/topups/intents/${String(intent.body['id'])}/submit`, { tx_hash: hash(3) });
    assert.equal(claimed.status, 422, JSON.stringify(claimed.body));
    assert.match(JSON.stringify(claimed.body), /different wallet/);
  });

  test('the wrong amount, the wrong recipient and a failed transaction are refused', async () => {
    const me = await signIn('a5');
    const intent = await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 15_000_000, method: 'transfer' });
    const id = String(intent.body['id']);

    chain.pay(hash(4), me.address, '14999999');
    const short = await post(me.token, `/v1/topups/intents/${id}/submit`, { tx_hash: hash(4) });
    assert.equal(short.status, 422, JSON.stringify(short.body));

    chain.pay(hash(5), me.address, '15000000', { to: '' });
    const elsewhere = await post(me.token, `/v1/topups/intents/${id}/submit`, { tx_hash: hash(5) });
    assert.equal(elsewhere.status, 422, JSON.stringify(elsewhere.body));

    chain.pay(hash(6), me.address, '15000000', { reverted: true });
    const failed = await post(me.token, `/v1/topups/intents/${id}/submit`, { tx_hash: hash(6) });
    assert.equal(failed.status, 409, JSON.stringify(failed.body));
    assert.equal((failed.body['error'] as Record<string, unknown>)['code'], 'transaction_reverted');

    const unseen = await post(me.token, `/v1/topups/intents/${id}/submit`, { tx_hash: hash(7) });
    assert.equal(unseen.status, 503, 'a hash the chain has not shown yet is a retry, not a refusal');
    assert.equal((unseen.body['error'] as Record<string, unknown>)['code'], 'chain_unavailable');
  });

  test('a transfer nobody submitted is credited once the scanner sees it', async () => {
    /* The customer sent USDG and closed the tab before submitting the hash, so only the
     * scanner can find it. */
    const me = await signIn('b1');
    await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 9_000_000, method: 'transfer' });
    chain.pay(hash(20), me.address, '9000000');
    chain.depth.set(hash(20), 12);

    await app.runDepositJobsOnce({ scan: true });
    assert.equal((await balanceOf(me.token))['balance_uc'], 9_000_000);
    await app.runDepositJobsOnce({ scan: true });
    assert.equal((await balanceOf(me.token))['balance_uc'], 9_000_000, 'the scanner credited the same transfer twice');
  });

  test('the scanner never attributes on amount alone', async () => {
    const me = await signIn('b2');
    const other = await signIn('b3');
    const intentAt = Math.floor(Date.now() / 1000);
    await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 8_000_000, method: 'transfer' });
    chain.pay(hash(21), other.address, '8000000');           // the right amount, from somebody else
    chain.pay(hash(22), me.address, '7999999');              // from me, a different amount
    chain.pay(hash(23), me.address, '8000000', { atSeconds: intentAt - 3600 }); // from me, before I asked
    for (const n of [21, 22, 23]) chain.depth.set(hash(n), 12);

    await app.runDepositJobsOnce({ scan: true });
    assert.equal((await balanceOf(me.token))['balance_uc'], 0, 'a transfer that is not mine was credited to me');
    assert.equal((await balanceOf(other.token))['balance_uc'], 0, 'a transfer with no intent of its own was credited');
  });

  test('one transfer settles one intent, however many ask for the same amount', async () => {
    const me = await signIn('b4');
    await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 6_000_000, method: 'transfer' });
    await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 6_000_000, method: 'transfer' });
    chain.pay(hash(24), me.address, '6000000');
    chain.depth.set(hash(24), 12);

    await app.runDepositJobsOnce({ scan: true });
    assert.equal((await balanceOf(me.token))['balance_uc'], 6_000_000);
  });

  test('the amount band holds, and a listed address cannot open an intent at all', async () => {
    const me = await signIn('a6');
    const tooSmall = await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 4_999_999, method: 'transfer' });
    assert.equal(tooSmall.status, 422);
    const tooBig = await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 1_000_000_001, method: 'transfer' });
    assert.equal(tooBig.status, 422);
    const gasless = await post(me.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 5_000_000 });
    assert.equal(gasless.status, 422, 'a deployment without a signer offered a gasless intent');

    const sanctioned = await signIn(SANCTIONED_SEED);
    const refused = await post(sanctioned.token, '/v1/topups/intents', { asset: 'USDG', amount_uc: 5_000_000, method: 'transfer' });
    assert.equal(refused.status, 403, JSON.stringify(refused.body));
  });
});
