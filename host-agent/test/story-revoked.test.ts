/**
 * The story, when the host revokes the token mid-rental (`deployment.ts`, `story.ts`).
 *
 * The host revokes the machine's token in the dashboard while a customer's rental runs.
 * The machine goes offline at once and the rental ends, billed to its last confirmed
 * second. The agent is refused from then on, and on the first refusal pauses the container,
 * so the GPU is not used unbilled while nothing on the platform can see it. A new token
 * takes the same machine back; the container the platform ended is removed, not resumed,
 * and the GPU is offered again. The ledger balances.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { deploy, elapse, http, installAgent, key, startAgent, stopAgent, throughNextHeartbeat, until, type Deployment } from './deployment.ts';
import {
  assertBooksBalance,
  callsOn,
  containerOf,
  entriesOf,
  instance,
  jobOf,
  machineState,
  offeredByCommunity,
  record,
  rentalUnderway,
} from './story.ts';

import { skipReason } from '../../src/ledger/testing.ts';
import { meteredSeconds } from '../../test/harness/money.ts';

const skip = skipReason();

describe('a host token is revoked mid-rental', { skip }, () => {
  let d: Deployment;
  let rental: Awaited<ReturnType<typeof rentalUnderway>>;
  let lastBeatMs = 0;
  let revokedAtMs = 0;
  /** How many requests the agent had made when the token was revoked. */
  let sentBefore = 0;
  let containerId = '';

  before(async () => {
    if (skip) return;
    d = await deploy('revoked');
    rental = await rentalUnderway(d);
    await elapse(d, 60_000);
    containerId = (await jobOf(d, rental.instanceId)).containerId ?? '';
  });

  after(async () => {
    if (skip) return;
    await d.close();
  });

  test('the rental ends at once, billed to its last confirmed second', async () => {
    lastBeatMs = await throughNextHeartbeat(d);
    await elapse(d, 5_000);
    revokedAtMs = d.world.nowMs();
    sentBefore = d.sent.length;
    const revoked = await http(d, 'DELETE', `/v1/host/tokens/${rental.host.tokenId}`, { token: rental.host.session });
    assert.equal(revoked.status, 204, JSON.stringify(revoked.body));
    assert.equal(await machineState(d), 'offline', 'the machine goes offline at once');

    await elapse(d, 5_000);
    const facts = await instance(d, rental.instanceId);
    const job = await jobOf(d, rental.instanceId);
    assert.equal(facts.state, 'stopped', 'stopped on the next pass');
    assert.ok(facts.answeredAt !== null);
    assert.equal(facts.meteredSeconds, meteredSeconds(Date.parse(facts.answeredAt), lastBeatMs));
    assert.equal(facts.stopReason, 'provider_dropped');
    assert.equal(job.endReason, 'host_lost');
    assert.equal(await entriesOf(d, rental.instanceId, 'refund'), 0);
  });

  test('the agent is refused from then on, and pauses the container on the first refusal', async () => {
    const job = await jobOf(d, rental.instanceId);
    const refused = d.sent.slice(sentBefore);
    assert.ok(refused.length > 0, 'it has asked since');
    assert.ok(refused.every((request) => request.status === 403 && request.code === 'host_token_revoked'), JSON.stringify(refused));
    const firstRefusalMs = refused[0]?.atMs ?? 0;
    assert.ok(firstRefusalMs - revokedAtMs <= 15_000, 'within one heartbeat interval');
    assert.equal(containerOf(d, job.id)?.status, 'paused', 'nobody can use the GPU unbilled once WATT has said no');
    assert.ok(d.journal.some((line) => line.includes('the platform no longer accepts this machine')));
    await elapse(d, 60_000);
    assert.equal(containerOf(d, job.id)?.status, 'paused', 'paused, not removed: a new token takes the machine back');
  });

  test('a new token takes the machine back, and the container its rental left is removed, not resumed', async () => {
    const created = await http(d, 'POST', '/v1/host/tokens', { token: rental.host.session, key: key('token'), body: { label: 'garage rig' } });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    stopAgent(d);
    installAgent(d, (created.body as { secret: string }).secret);
    const outcome = await startAgent(d);
    assert.equal(outcome.kind, 'registered', JSON.stringify(outcome));
    if (outcome.kind === 'registered') assert.equal(outcome.created, false, 'the same machine, not a new one');

    const job = await jobOf(d, rental.instanceId);
    await until(d, 'the old container is removed', async () => (await jobOf(d, rental.instanceId)).removedAt !== null, 60_000);
    assert.equal(containerOf(d, job.id), undefined);
    assert.equal(callsOn(d, 'unpause', containerId), 0, 'never resumed: its rental is over');
    await until(d, 'the GPU is offered again', () => offeredByCommunity(d), 60_000);
    assert.equal(await machineState(d), 'online');

    const old = await http(d, 'POST', '/v1/host/agent/heartbeat', { token: rental.host.token, body: {} });
    assert.equal(old.status, 403, 'the revoked token stays revoked');
    assert.deepEqual(await record(d, rental.host), {
      rentals_started_count: 1,
      rentals_completed_count: 0,
      rentals_dropped_count: 1,
      dropped_wallets_count: 1,
    });
  });

  test('the totals in the ledger balance', async () => {
    await assertBooksBalance(d, [rental]);
  });
});
