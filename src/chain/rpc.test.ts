/**
 * Reading a receipt the way Robinhood Chain returns one.
 *
 * The receipt below has the shape of a real one read from the public RPC (a USDG
 * transfer, log index 29), with the addresses replaced. The money is read from the log,
 * because a token transfer's transaction has the token as its `to` and zero as its
 * value, and a receipt with no transfer to the treasury cannot be mistaken for one.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { rpcChainClient, TRANSFER_TOPIC, USDG_ADDRESS } from './rpc.ts';

const TREASURY = '0x11960486fe86bd0edd16b0e74bef95dd8691092a';
const PAYER = '0x0005ea38eb0a69d1253508ebdbdb9ea8cb26b5ef';
const OTHER = '0x8bab57c03ab91bd4bdf954feeb80078a2a439eb6';
const HASH = '0x0e7997c6813842d254c8eec59bd93a13c3b95703b86c612a2b31e63ffa0e052b';

const topic = (address: string): string => `0x${'0'.repeat(24)}${address.slice(2)}`;

function transferLog(to: string, value: bigint, logIndex: number, token = USDG_ADDRESS): Record<string, unknown> {
  return {
    address: token,
    topics: [TRANSFER_TOPIC, topic(PAYER), topic(to)],
    data: `0x${value.toString(16).padStart(64, '0')}`,
    logIndex: `0x${logIndex.toString(16)}`,
  };
}

function receipt(logs: Record<string, unknown>[], status = '0x1'): Record<string, unknown> {
  return { status, blockNumber: '0x7813bb5', from: PAYER, to: USDG_ADDRESS, logs };
}

/** A fetch that answers JSON-RPC from a table, and records what it was asked. */
function rpc(answers: Record<string, unknown>): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fake = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { method: string; id: number };
    calls.push(body.method);
    const answer = answers[body.method];
    const payload =
      answer instanceof Error
        ? { jsonrpc: '2.0', id: body.id, error: { code: -32000, message: answer.message } }
        : { jsonrpc: '2.0', id: body.id, result: answer ?? null };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetch: fake, calls };
}

describe('the Robinhood Chain reader', () => {
  test('reads the transfer to the treasury out of the log, not the transaction', async () => {
    const { fetch } = rpc({
      eth_getTransactionReceipt: receipt([
        transferLog(OTHER, 5n, 28),
        transferLog(TREASURY, 31_742_353n, 29),
      ]),
    });
    const client = rpcChainClient({ url: 'http://rpc.invalid', treasuryAddress: TREASURY, fetch });
    const view = await client.getTransaction(HASH);
    assert.deepEqual(view, {
      hash: HASH,
      blockNumber: 0x7813bb5,
      logIndex: 29,
      from: PAYER,
      to: TREASURY,
      asset: 'USDG',
      value: '31742353',
      kind: 'transfer',
      payload: null,
      reverted: false,
    });
  });

  test('a receipt with no USDG transfer to the treasury has an empty recipient', async () => {
    /* Another token to the treasury, and USDG to somebody else. Neither is a deposit,
     * and the view must not let a recipient check pass. */
    const { fetch } = rpc({
      eth_getTransactionReceipt: receipt([
        transferLog(TREASURY, 9n, 1, '0x' + 'ab'.repeat(20)),
        transferLog(OTHER, 9n, 2),
      ]),
    });
    const view = await rpcChainClient({ url: 'http://rpc.invalid', treasuryAddress: TREASURY, fetch }).getTransaction(HASH);
    assert.equal(view?.to, '');
    assert.equal(view?.value, '0');
  });

  test('a failed transaction says so', async () => {
    const { fetch } = rpc({ eth_getTransactionReceipt: receipt([], '0x0') });
    const view = await rpcChainClient({ url: 'http://rpc.invalid', treasuryAddress: TREASURY, fetch }).getTransaction(HASH);
    assert.equal(view?.reverted, true);
  });

  test('a hash the chain has not seen is null, and has no confirmations', async () => {
    const { fetch, calls } = rpc({ eth_getTransactionReceipt: null, eth_blockNumber: '0x7813bc0' });
    const client = rpcChainClient({ url: 'http://rpc.invalid', treasuryAddress: TREASURY, fetch });
    assert.equal(await client.getTransaction(HASH), null);
    assert.equal(await client.confirmations(HASH), 0);
    assert.ok(!calls.includes('eth_blockNumber'), 'asked for the head with nothing to count from');
  });

  test('confirmations count the transaction’s own block as one', async () => {
    const { fetch } = rpc({ eth_getTransactionReceipt: receipt([]), eth_blockNumber: '0x7813bc0' });
    const client = rpcChainClient({ url: 'http://rpc.invalid', treasuryAddress: TREASURY, fetch });
    assert.equal(await client.confirmations(HASH), 0x7813bc0 - 0x7813bb5 + 1);
  });

  test('an RPC error is thrown, to surface as chain_unavailable', async () => {
    const { fetch } = rpc({ eth_blockNumber: new Error('upstream busy') });
    await assert.rejects(
      async () => rpcChainClient({ url: 'http://rpc.invalid', treasuryAddress: TREASURY, fetch }).head(),
      /upstream busy/,
    );
  });

  test('refuses every write by name, because it holds no key', () => {
    const client = rpcChainClient({ url: 'http://rpc.invalid', treasuryAddress: TREASURY, fetch: rpc({}).fetch });
    assert.throws(() => client.submitTransfer({ from: TREASURY, to: OTHER, asset: 'USDG', value: '1' }), /reads only/);
    assert.throws(() => client.writeSeal({ from: TREASURY, payload: 'x' }), /reads only/);
  });
});
