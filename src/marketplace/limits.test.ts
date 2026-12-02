/**
 * What one host token may ask of the API, and how much at once (`docs/marketplace.md`
 * §7.1, `limits.ts`).
 *
 * A host token is the host's, and the host writes the agent. Without these limits one
 * token could send heartbeats, events and registrations at any rate and hold any number of
 * job-feed long-polls, each heartbeat and event taking a pool connection and then waiting
 * on its machine's lock, with every customer request, the meter and the stopper queued
 * behind them.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { transaction } from '../ledger/db.ts';
import { skipReason } from '../ledger/testing.ts';
import { AGENT_HELD_FEEDS_LIMIT, AGENT_LIMITS } from './limits.ts';
import {
  Agent,
  bringOnline,
  call,
  codeOf,
  createWorld,
  detailsOf,
  gpuOf,
  makeCustomer,
  makeHost,
  seedGpuClass,
  type Reply,
  type World,
} from './testing.ts';

const skip = skipReason();

let world: World;

beforeEach(async () => {
  if (skip) return;
  world = await createWorld('limits');
});

afterEach(async () => {
  if (skip) return;
  await world.close();
});

async function onlineAgent(): Promise<Agent> {
  const cls = await seedGpuClass(world);
  const host = await makeHost(world);
  const agent = new Agent(world, host.token, [gpuOf(cls)]);
  await bringOnline(world, agent);
  world.advance(60_000); // a fresh allowance
  return agent;
}

function refusedForTraffic(reply: Reply): boolean {
  return reply.status === 429 && ['rate_limited', 'concurrency_limited'].includes(codeOf(reply));
}

describe('a host token’s heartbeats', { skip }, () => {
  test('a flood is turned away at the door: its burst gets in, nothing after it, and a customer is served throughout', async () => {
    const agent = await onlineAgent();
    const customer = await makeCustomer(world);
    const before = await world.pool.one('SELECT last_seq FROM host_machines WHERE id = $1', [agent.machineId]);

    const flood = Array.from({ length: 300 }, () => agent.heartbeat());
    const during = await call(world, 'GET', '/v1/instances', { token: customer.session });
    const replies = await Promise.all(flood);
    assert.equal(during.status, 200);

    const accepted = replies.filter((reply) => reply.status === 200).length;
    assert.ok(accepted >= 1 && accepted <= AGENT_LIMITS.heartbeat.burst, `accepted ${String(accepted)}`);
    for (const reply of replies.filter((candidate) => candidate.status !== 200)) {
      assert.ok(refusedForTraffic(reply), JSON.stringify(reply.body));
      assert.ok(Number(reply.headers['retry-after']) >= 1, 'every refusal says when to come back');
    }
    const limited = replies.find((reply) => codeOf(reply) === 'rate_limited');
    assert.ok(limited !== undefined);
    assert.equal(detailsOf(limited)['scope'], 'host_token');
    assert.equal(detailsOf(limited)['limit'], AGENT_LIMITS.heartbeat.perMinute);
    const after = await world.pool.one('SELECT last_seq FROM host_machines WHERE id = $1', [agent.machineId]);
    assert.ok(Number(after?.['last_seq']) - Number(before?.['last_seq']) <= AGENT_LIMITS.heartbeat.burst, 'nothing past the burst reached the machine');

    // One per five seconds after that, as an agent sends them.
    world.advance(5_000);
    assert.equal((await agent.heartbeat()).status, 200);
  });

  test('a token’s limit is its own: another host’s agent beats on undisturbed', async () => {
    const noisy = await onlineAgent();
    const quiet = await onlineAgent();
    await Promise.all(Array.from({ length: 50 }, () => noisy.heartbeat()));
    assert.equal((await quiet.heartbeat()).status, 200);
  });
});

describe('a host token’s other requests', { skip }, () => {
  test('job events past the burst are refused, with when to come back', async () => {
    const agent = await onlineAgent();
    const replies: Reply[] = [];
    // Sequential, so the limit met is the rate and not the number in flight.
    for (let i = 0; i < AGENT_LIMITS.report.burst + 2; i += 1) replies.push(await agent.event('hjb_01M8NYZZZZZZZZZZZZZZZZZZZZ', { event: 'removed' }));
    const refused = replies.filter((reply) => reply.status === 429);
    assert.ok(refused.length >= 1, JSON.stringify(replies.map((reply) => reply.status)));
    assert.equal(codeOf(refused[0] as Reply), 'rate_limited');
    assert.ok(replies.slice(0, AGENT_LIMITS.report.burst).every((reply) => reply.status === 404), 'the burst itself is answered');
  });

  test('no more than two job feeds are held for one token at once', async () => {
    const agent = await onlineAgent();
    const version = await world.pool.one('SELECT jobs_version FROM host_machines WHERE id = $1', [agent.machineId]);
    const path = `/v1/host/agent/jobs?since_version=${String(version?.['jobs_version'])}&wait_seconds=25`;
    const poll = (): Promise<Reply> => call(world, 'GET', path, { token: agent.token, forwardedFor: agent.ip });
    const held = Array.from({ length: AGENT_HELD_FEEDS_LIMIT }, () => poll());
    await new Promise((resolve) => setTimeout(resolve, 50));
    const third = await poll();
    assert.equal(third.status, 429, JSON.stringify(third.body));
    assert.equal(codeOf(third), 'concurrency_limited');

    // The held ones answer when their wait is up.
    world.advance(26_000);
    world.app.marketplace.jobs.notify(agent.machineId ?? '');
    for (const reply of await Promise.all(held)) assert.equal(reply.status, 200, JSON.stringify(reply.body));
  });

  test('a machine whose row stays locked is refused for now, not waited on', async () => {
    const agent = await onlineAgent();
    let release: () => void = () => {};
    let locked: () => void = () => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = transaction(world.pool, async (tx) => {
      await tx.query('SELECT id FROM host_machines WHERE id = $1 FOR UPDATE', [agent.machineId]);
      locked();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await isLocked;
    const startedMs = Date.now();
    const reply = await agent.heartbeat();
    release();
    await holder;
    assert.equal(reply.status, 503, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'service_unavailable');
    assert.ok(Date.now() - startedMs < 10_000, 'it gave up on the lock rather than holding a connection until it came');
  });
});

describe('a host’s own routes', { skip }, () => {
  test('are held to the API’s limits, by wallet', async () => {
    const host = await makeHost(world);
    let reply: Reply | null = null;
    for (let i = 0; i < 200; i += 1) {
      reply = await call(world, 'GET', '/v1/host/earnings', { token: host.session });
      if (reply.status !== 200) break;
    }
    assert.ok(reply !== null);
    assert.equal(reply.status, 429, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'rate_limited');
    assert.equal(detailsOf(reply)['scope'], 'wallet');
  });
});
