import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  BALANCE_STALE_MS,
  BALANCE_TTL_MS,
  DEFAULT_TIERS,
  WATT_TOKEN_ADDRESS,
  parseTiers,
  readTokenTiersFromEnv,
  tierFor,
  tokenTiers,
} from './tiers.ts';

const WALLET = '0x4F3a9c1B2d5e6F7081920A3b4C5d6E7f8091A2c1';
const UNIT = 10n ** 18n;

/** A chain that answers `balanceOf` with whatever the test last set. */
function chain() {
  const state = { balance: 0n as bigint | 'down' | 'empty', calls: [] as { to: string; data: string }[] };
  const fake = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { params: [{ to: string; data: string }] };
    state.calls.push(body.params[0]);
    if (state.balance === 'down') return new Response('', { status: 502 });
    const result = state.balance === 'empty' ? '0x' : `0x${state.balance.toString(16).padStart(64, '0')}`;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200 });
  }) as typeof fetch;
  return { state, fake };
}

describe('the tier table', () => {
  test('the default cuts are 100k, 500k and 2M for two, three and five machines', () => {
    assert.deepEqual(DEFAULT_TIERS, [
      { name: 'bronze', minTokens: 100_000, machineLimit: 2 },
      { name: 'silver', minTokens: 500_000, machineLimit: 3 },
      { name: 'gold', minTokens: 2_000_000, machineLimit: 5 },
    ]);
  });

  test('a balance reaches the highest tier it covers, and the cut itself is inside', () => {
    assert.equal(tierFor(DEFAULT_TIERS, 99_999n), null);
    assert.equal(tierFor(DEFAULT_TIERS, 100_000n)?.name, 'bronze');
    assert.equal(tierFor(DEFAULT_TIERS, 499_999n)?.name, 'bronze');
    assert.equal(tierFor(DEFAULT_TIERS, 500_000n)?.name, 'silver');
    assert.equal(tierFor(DEFAULT_TIERS, 1_000_000_000n)?.name, 'gold');
  });

  test('parses name:min_tokens:machines', () => {
    assert.deepEqual(parseTiers('one:10:2, two:20:4'), [
      { name: 'one', minTokens: 10, machineLimit: 2 },
      { name: 'two', minTokens: 20, machineLimit: 4 },
    ]);
  });

  test('refuses a table it would have to guess at', () => {
    for (const bad of [
      '',
      'bronze',
      'bronze:100000',
      'Bronze:100000:2',
      'bronze:1e5:2',
      'bronze:100000:1',
      'bronze:100000:9',
      'bronze:100000:2,silver:100000:3',
      'bronze:100000:3,silver:500000:2',
      'bronze:100000:2,bronze:500000:3',
    ]) {
      assert.throws(() => parseTiers(bad), /WATT_TOKEN_TIERS/, bad);
    }
  });
});

describe('a wallet’s standing', () => {
  test('asks the token for balanceOf the wallet, and counts whole tokens only', async () => {
    const { state, fake } = chain();
    state.balance = 500_000n * UNIT - 1n;
    const tiers = tokenTiers({ rpcUrl: 'http://rpc.test', now: () => new Date(0), fetch: fake });

    const standing = await tiers.standingOf(WALLET);
    assert.deepEqual(state.calls, [
      { to: WATT_TOKEN_ADDRESS, data: `0x70a08231${'0'.repeat(24)}${WALLET.slice(2).toLowerCase()}` },
    ]);
    assert.equal(standing.balanceTokens, '499999');
    assert.equal(standing.tier?.name, 'bronze');
    assert.equal(standing.machineLimit, 2);
    assert.equal(standing.readAt, '1970-01-01T00:00:00.000Z');
  });

  test('no tokens is no tier and one machine', async () => {
    const { fake } = chain();
    const standing = await tokenTiers({ rpcUrl: 'http://rpc.test', now: () => new Date(0), fetch: fake }).standingOf(WALLET);
    assert.equal(standing.balanceTokens, '0');
    assert.equal(standing.tier, null);
    assert.equal(standing.machineLimit, 1);
  });

  test('one answer is kept for a minute, then the chain is asked again', async () => {
    const { state, fake } = chain();
    let now = 0;
    const tiers = tokenTiers({ rpcUrl: 'http://rpc.test', now: () => new Date(now), fetch: fake });
    state.balance = 2_000_000n * UNIT;
    assert.equal((await tiers.standingOf(WALLET)).tier?.name, 'gold');

    state.balance = 0n;
    now = BALANCE_TTL_MS - 1;
    assert.equal((await tiers.standingOf(WALLET.toLowerCase())).tier?.name, 'gold');
    assert.equal(state.calls.length, 1);

    now = BALANCE_TTL_MS;
    assert.equal((await tiers.standingOf(WALLET)).machineLimit, 1, 'a wallet that sold keeps no tier');
  });

  test('a chain that does not answer: the last answer stands for ten minutes, then no tier', async () => {
    const { state, fake } = chain();
    let now = 0;
    const logged: Record<string, unknown>[] = [];
    const tiers = tokenTiers({
      rpcUrl: 'http://rpc.test',
      now: () => new Date(now),
      fetch: fake,
      log: (line) => logged.push(line),
    });
    state.balance = 100_000n * UNIT;
    await tiers.standingOf(WALLET);

    state.balance = 'down';
    now = BALANCE_STALE_MS - 1;
    assert.equal((await tiers.standingOf(WALLET)).tier?.name, 'bronze');
    now = BALANCE_STALE_MS;
    const gone = await tiers.standingOf(WALLET);
    assert.deepEqual(gone, { balanceTokens: null, tier: null, machineLimit: 1, readAt: null });
    assert.equal(logged.length, 2);
    assert.equal(logged[0]?.['event'], 'token.balance_unread');
  });

  test('a wallet never read, on a chain that is down, is one machine and not an error', async () => {
    const { state, fake } = chain();
    state.balance = 'down';
    const standing = await tokenTiers({ rpcUrl: 'http://rpc.test', now: () => new Date(0), fetch: fake }).standingOf(WALLET);
    assert.equal(standing.machineLimit, 1);
  });

  test('an address with no contract behind it is a failed read, not a balance of zero', async () => {
    const { state, fake } = chain();
    state.balance = 'empty';
    const logged: Record<string, unknown>[] = [];
    const standing = await tokenTiers({
      rpcUrl: 'http://rpc.test',
      now: () => new Date(0),
      fetch: fake,
      log: (line) => logged.push(line),
    }).standingOf(WALLET);
    assert.equal(standing.balanceTokens, null);
    assert.equal(logged.length, 1);
  });

  test('something that is not an address is never sent to the chain', async () => {
    const { state, fake } = chain();
    const standing = await tokenTiers({ rpcUrl: 'http://rpc.test', now: () => new Date(0), fetch: fake }).standingOf('0x1234');
    assert.equal(standing.machineLimit, 1);
    assert.equal(state.calls.length, 0);
  });
});

describe('WATT_TOKEN_TIERS', () => {
  const options = { rpcUrl: 'http://rpc.test', now: () => new Date(0) };

  test('unset is the default table, and off is no tiers at all', () => {
    assert.deepEqual(readTokenTiersFromEnv({}, options)?.tiers, DEFAULT_TIERS);
    assert.deepEqual(readTokenTiersFromEnv({ WATT_TOKEN_TIERS: ' ' }, options)?.tiers, DEFAULT_TIERS);
    assert.equal(readTokenTiersFromEnv({ WATT_TOKEN_TIERS: 'OFF' }, options), null);
  });

  test('a table is parsed, and one that does not parse stops the boot', () => {
    assert.deepEqual(readTokenTiersFromEnv({ WATT_TOKEN_TIERS: 'a:1:2' }, options)?.tiers, [
      { name: 'a', minTokens: 1, machineLimit: 2 },
    ]);
    assert.throws(() => readTokenTiersFromEnv({ WATT_TOKEN_TIERS: 'a:1' }, options), /WATT_TOKEN_TIERS/);
  });
});
