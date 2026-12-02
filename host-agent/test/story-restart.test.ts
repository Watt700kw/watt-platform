/**
 * The story, when the agent restarts mid-rental (`deployment.ts`, `story.ts`).
 *
 * The agent's process ends while a customer's rental runs — an upgrade, a crash, systemd —
 * and a new one starts on the same machine twenty seconds later. The container was never
 * touched and its isolation rules never came down: the new agent finds it, its heartbeats
 * are good for it again, and the rental carries on billed without a gap, because the
 * platform's own probe saw the port answer the whole time. A second restart, from a state
 * file restored from an older copy, catches up with the platform's sequence number and
 * carries on too. The customer stops and the restarted agent removes the container.
 *
 * Then a slow restart: the agent is down for over a minute under a second rental. The
 * platform ends that rental at its last confirmed second. The agent, started again, pauses
 * the container before it sends anything to the platform, because its last accepted
 * heartbeat is more than a minute old, and then removes it, never resuming a rental that
 * is over. The ledger balances across both.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { deploy, elapse, startAgent, stopAgent, throughNextHeartbeat, until, type Deployment } from './deployment.ts';
import {
  assertBooksBalance,
  callsOn,
  confirmed,
  containerOf,
  entriesOf,
  instance,
  jobOf,
  machineState,
  offeredByCommunity,
  record,
  rent,
  rentalUnderway,
  runsOf,
  stop,
} from './story.ts';

import { str } from '../../src/ledger/rows.ts';
import { skipReason } from '../../src/ledger/testing.ts';
import { meteredSeconds } from '../../test/harness/money.ts';

const skip = skipReason();

describe('the agent restarts mid-rental', { skip }, () => {
  let d: Deployment;
  let rental: Awaited<ReturnType<typeof rentalUnderway>>;
  let containerId = '';
  let secondId = '';

  before(async () => {
    if (skip) return;
    d = await deploy('restart');
    rental = await rentalUnderway(d);
    await elapse(d, 60_000);
    containerId = (await jobOf(d, rental.instanceId)).containerId ?? '';
  });

  after(async () => {
    if (skip) return;
    await d.close();
  });

  test('a restart picks the running container up again, and the rental carries on billed', async () => {
    const lastBeatMs = await throughNextHeartbeat(d);
    stopAgent(d);
    await elapse(d, 20_000);
    const registrations = d.sent.filter((request) => request.path === '/v1/host/agent/register').length;
    const firewallBefore = d.fakes.calls('iptables').length;
    const outcome = await startAgent(d);
    assert.equal(outcome.kind, 'unchanged', 'nothing about the machine changed, so it does not register again');
    assert.equal(d.sent.filter((request) => request.path === '/v1/host/agent/register').length, registrations);
    const flushed = d.fakes
      .calls('iptables')
      .slice(firewallBefore)
      .filter((call) => call.args.includes('-F') || call.args.includes('-D'));
    assert.deepEqual(flushed, [], 'its isolation rules were never taken down under the running rental, not even for a moment');

    await elapse(d, 60_000);
    const facts = await instance(d, rental.instanceId);
    const job = await jobOf(d, rental.instanceId);
    assert.equal(facts.state, 'running');
    assert.ok(job.lastGoodAt !== null && Date.parse(job.lastGoodAt) > lastBeatMs + 20_000, 'the restarted agent’s heartbeats are good for it');
    assert.equal(job.unconfirmedMs, 0, 'the port answered our probe throughout: nothing went unconfirmed');
    assert.ok(facts.answeredAt !== null && facts.meteredSeconds >= confirmed(facts.answeredAt, job) - 15, 'and it is billed');
    assert.equal(runsOf(d, job.id).length, 1, 'the same container, never restarted');
    assert.equal(containerOf(d, job.id)?.status, 'running');
    for (const sub of ['pause', 'stop', 'rm']) assert.equal(callsOn(d, sub, containerId), 0, `a restart of the agent never ran docker ${sub} on it`);
  });

  test('restarted again from a state file restored from an older copy, it catches up with the platform and carries on', async () => {
    const state = join(d.dir, 'state', 'state.json');
    const older = readFileSync(state, 'utf8');
    await elapse(d, 30_000);
    stopAgent(d);
    writeFileSync(state, older);
    await elapse(d, 10_000);
    await startAgent(d);
    await elapse(d, 30_000);
    assert.ok(d.sent.some((request) => request.code === 'host_seq_stale'), 'the platform said the sequence number was behind');
    const job = await jobOf(d, rental.instanceId);
    assert.equal((await instance(d, rental.instanceId)).state, 'running');
    assert.ok(job.lastGoodAt !== null && d.world.nowMs() - Date.parse(job.lastGoodAt) <= 15_000, 'and its heartbeats are good again');
    assert.equal(runsOf(d, job.id).length, 1);
  });

  test('the customer stops, and the restarted agent removes the container', async () => {
    await throughNextHeartbeat(d);
    await elapse(d, 5_000);
    const stopped = await stop(d, rental.customer, rental.instanceId);
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    const facts = await instance(d, rental.instanceId);
    const job = await jobOf(d, rental.instanceId);
    assert.ok(facts.answeredAt !== null);
    assert.equal(facts.meteredSeconds, confirmed(facts.answeredAt, job), 'every confirmed second, the restarts’ included');
    await until(d, 'the container is removed', async () => (await jobOf(d, rental.instanceId)).removedAt !== null, 60_000);
    assert.equal(containerOf(d, job.id), undefined);
    assert.deepEqual(await record(d, rental.host), {
      rentals_started_count: 1,
      rentals_completed_count: 1,
      rentals_dropped_count: 0,
      dropped_wallets_count: 0,
    });
  });

  test('a restart that takes over a minute: the rental ends at its last confirmed second, and the agent pauses the container before it says a word, then removes it', async () => {
    await until(d, 'the GPU is offered again', () => offeredByCommunity(d), 60_000);
    const rented = await rent(d, rental.customer);
    assert.equal(rented.status, 201, JSON.stringify(rented.body));
    secondId = str(rented.body as Record<string, unknown>, 'id');
    await until(d, 'the second rental answers', async () => (await instance(d, secondId)).state === 'running', 60_000);
    await elapse(d, 30_000);
    const job = await jobOf(d, secondId);
    const second = job.containerId ?? '';

    const lastBeatMs = await throughNextHeartbeat(d);
    stopAgent(d);
    await until(d, 'the platform ends the rental', async () => (await instance(d, secondId)).state === 'stopped', 90_000);
    const facts = await instance(d, secondId);
    assert.ok(facts.answeredAt !== null);
    assert.equal(facts.meteredSeconds, meteredSeconds(Date.parse(facts.answeredAt), lastBeatMs), 'billed to its last confirmed second');
    assert.equal((await jobOf(d, secondId)).endReason, 'host_lost');
    assert.equal(await entriesOf(d, secondId, 'refund'), 0);
    assert.equal(containerOf(d, job.id)?.status, 'running', 'with no agent nothing pauses it — and nothing bills it');

    await elapse(d, 30_000);
    const journalFrom = d.journal.length;
    await startAgent(d);
    const lines = d.journal.slice(journalFrom);
    const paused = lines.findIndex((line) => line.includes('no heartbeat accepted for 60 s: pausing every WATT container'));
    const back = lines.findIndex((line) => line.includes('back in contact with the platform'));
    assert.ok(paused !== -1 && back !== -1 && paused < back, 'paused first, from its own record of the last accepted heartbeat');
    assert.equal(callsOn(d, 'pause', second), 1);

    await until(d, 'the container is removed', async () => (await jobOf(d, secondId)).removedAt !== null, 60_000);
    assert.equal(containerOf(d, job.id), undefined);
    assert.equal(callsOn(d, 'unpause', second), 0, 'never resumed: its rental is over');
    assert.equal(runsOf(d, job.id).length, 1, 'never restarted');
    assert.equal(await machineState(d), 'online');
    assert.deepEqual(await record(d, rental.host), {
      rentals_started_count: 2,
      rentals_completed_count: 1,
      rentals_dropped_count: 1,
      dropped_wallets_count: 1,
    });
  });

  test('the totals in the ledger balance', async () => {
    await assertBooksBalance(d, [rental, { instanceId: secondId, customer: rental.customer }]);
  });
});
