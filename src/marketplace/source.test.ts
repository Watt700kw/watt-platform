/**
 * Where a request came from (`docs/marketplace.md` §7.3, §9.1): the one fact a
 * registration's address is matched against, so read from what the deployment's own proxy
 * says and never from what the client claims.
 */

import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';

import { createWattServer } from '../api/http.ts';
import { readCommunityFromEnv } from '../api/index.ts';
import { sourceAddressOf } from './context.ts';

describe('the source address', () => {
  const request = (forwardedFor: readonly string[], peer?: string) => ({ forwardedFor, peer });

  test('is the entry the trusted proxy appended, not anything the client wrote before it', () => {
    const chain = ['198.51.100.9', '45.10.0.7'];
    assert.equal(sourceAddressOf({ trustedProxyHops: 1 }, request(chain, '10.0.0.2')), '45.10.0.7');
    assert.equal(sourceAddressOf({ trustedProxyHops: 2 }, request(chain, '10.0.0.2')), '198.51.100.9');
  });

  test('is the socket’s own peer with no proxy in front, and unknown with fewer entries than proxies', () => {
    assert.equal(sourceAddressOf({ trustedProxyHops: 0 }, request(['198.51.100.9'], '45.10.0.7')), '45.10.0.7');
    assert.equal(sourceAddressOf({ trustedProxyHops: 1 }, request([], '45.10.0.7')), undefined);
    assert.equal(sourceAddressOf({ trustedProxyHops: 2 }, request(['45.10.0.7'])), undefined);
  });

  test('is one proxy hop unless the deployment says otherwise, and a bad setting stops the boot', () => {
    const settings = (env: Record<string, string>) => readCommunityFromEnv(env);
    const unset = settings({});
    assert.ok('settings' in unset && unset.settings.trustedProxyHops === 1);
    const none = settings({ WATT_TRUSTED_PROXY_HOPS: '0' });
    assert.ok('settings' in none && none.settings.trustedProxyHops === 0);
    for (const bad of ['-1', 'one', '9', '1.5']) {
      assert.ok('problem' in settings({ WATT_TRUSTED_PROXY_HOPS: bad }), bad);
    }
  });
});

describe('what the HTTP layer hands a route about where a request came from', () => {
  const server = createWattServer({
    routes: [
      {
        method: 'GET',
        pattern: '/where',
        handler: (context) => Promise.resolve({ status: 200, body: { forwarded: context.forwardedFor, peer: context.peer } }),
      },
    ],
    log: () => {},
  });
  after(async () => {
    await server.close();
  });

  test('every X-Forwarded-For entry in order, and the socket’s peer as an IPv4 address', async () => {
    const port = await server.listen(0);
    const response = await fetch(`http://127.0.0.1:${String(port)}/where`, {
      headers: { 'x-forwarded-for': '198.51.100.9, ::ffff:45.10.0.7 ,  , 45.10.0.8' },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { forwarded: ['198.51.100.9', '45.10.0.7', '45.10.0.8'], peer: '127.0.0.1' });
  });

  test('no peer without a socket', async () => {
    const reply = await server.handle({ method: 'GET', path: '/where' });
    assert.deepEqual(reply.body, { forwarded: [] });
  });
});
