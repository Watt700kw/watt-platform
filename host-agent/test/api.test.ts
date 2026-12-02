/**
 * The HTTP client's limits (`docs/marketplace.md` §7.1, §7.2): the token only in the
 * `Authorization` header, a ceiling on what is read and on what is sent, timeouts that end a
 * request rather than hang it, and kept-alive sockets that do not collect listeners.
 */

import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';

import { createApiClient, TransportError, type ApiClient } from '../src/api.ts';
import { AGENT_VERSION } from '../src/constants.ts';
import { FakePlatform, TOKEN } from './harness.ts';

describe('the HTTP client', () => {
  let platform: FakePlatform;
  let client: ApiClient;

  beforeEach(async () => {
    platform = await new FakePlatform().start();
    client = createApiClient({ baseUrl: platform.url, token: TOKEN });
  });

  afterEach(async () => {
    client.close();
    await platform.close();
  });

  test('sends the token as a bearer credential and names itself', async () => {
    const reply = await client.post('/v1/host/agent/heartbeat', { seq: 1, boot_id: 'boot-123456' }, { timeoutMs: 5_000 });
    assert.equal(reply.status, 200);
    const request = platform.received[0];
    assert.equal(request?.authorization, `Bearer ${TOKEN}`);
    assert.equal(request?.userAgent, `watt-agent/${AGENT_VERSION}`);
    assert.deepEqual(request?.body, { seq: 1, boot_id: 'boot-123456' });
  });

  test('many requests over a kept-alive socket collect no listeners', async () => {
    const warnings: string[] = [];
    const onWarning = (warning: Error): void => {
      warnings.push(warning.name);
    };
    process.on('warning', onWarning);
    try {
      for (let i = 0; i < 25; i += 1) await client.get('/v1/host/agent/jobs?since_version=0&wait_seconds=0', { timeoutMs: 5_000 });
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off('warning', onWarning);
    }
    assert.deepEqual(warnings, []);
  });

  test('connects over IPv4 only: the platform lists an address only from where the registration came', async () => {
    const asked: unknown[] = [];
    const port = new URL(platform.url).port;
    const viaName = createApiClient({
      baseUrl: `http://watt-api.test:${port}`,
      token: TOKEN,
      lookup: (hostname, lookupOptions, callback) => {
        asked.push(lookupOptions.family);
        if (lookupOptions.all === true) callback(null, [{ address: '127.0.0.1', family: 4 }]);
        else callback(null, '127.0.0.1', 4);
      },
    });
    try {
      const reply = await viaName.get('/v1/host/agent/jobs?since_version=0&wait_seconds=0', { timeoutMs: 5_000 });
      assert.equal(reply.status, 200);
    } finally {
      viaName.close();
    }
    assert.ok(asked.length > 0, 'the name was looked up');
    assert.ok(asked.every((family) => family === 4), `looked up as ${JSON.stringify(asked)}`);
  });

  test('a reply larger than the agent reads is refused, not buffered', async () => {
    platform.feed = { padding: 'x'.repeat(1_100_000) };
    await assert.rejects(client.get('/v1/host/agent/jobs', { timeoutMs: 5_000 }), TransportError);
  });

  test('a body over the platform’s limit is never sent', async () => {
    await assert.rejects(client.post('/v1/host/agent/heartbeat', { padding: 'x'.repeat(70_000) }, { timeoutMs: 5_000 }), /never sent/);
    assert.equal(platform.received.length, 0);
  });

  test('a long-poll can be ended early', async () => {
    const controller = new AbortController();
    const slow = createServer(() => {
      // Never answers.
    });
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', () => resolve()));
    const address = slow.address() as { port: number };
    const hanging = createApiClient({ baseUrl: `http://127.0.0.1:${String(address.port)}`, token: TOKEN });
    try {
      const pending = hanging.get('/v1/host/agent/jobs', { timeoutMs: 30_000, signal: controller.signal });
      setTimeout(() => controller.abort(), 50);
      await assert.rejects(pending, /aborted/);
      await assert.rejects(hanging.get('/v1/host/agent/jobs', { timeoutMs: 100 }), /no reply in time/);
    } finally {
      hanging.close();
      slow.closeAllConnections();
      await new Promise<void>((resolve) => (slow as Server).close(() => resolve()));
    }
  });

  test('nothing listening is a transport failure', async () => {
    const nowhere = createApiClient({ baseUrl: 'http://127.0.0.1:9', token: TOKEN });
    try {
      await assert.rejects(nowhere.get('/v1/host/agent/jobs', { timeoutMs: 5_000 }), TransportError);
    } finally {
      nowhere.close();
    }
  });
});
