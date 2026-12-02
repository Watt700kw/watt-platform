/**
 * The story, when the agent goes silent mid-rental (`deployment.ts`, `story.ts`).
 *
 * The host's link to WATT is cut while a customer's rental runs. The platform stops
 * billing the customer at the last heartbeat it confirmed and ends the rental a minute
 * later, the host earns nothing past that point, and the machine's record shows the drop.
 * The agent, a minute without an accepted heartbeat, pauses the container so nobody uses
 * the GPU unbilled. Back in contact, it removes the container rather than resuming it, and
 * the GPU is offered again. The ledger needs no correction: nothing was billed that has to
 * be refunded.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { deploy, elapse, http, throughNextHeartbeat, until, type Deployment } from './deployment.ts';
import {
  assertBooksBalance,
  callsOn,
  containerOf,
  entriesOf,
  hostShareOn,
  instance,
  jobOf,
  machineState,
  offeredByCommunity,
  record,
  rentalUnderway,
  runsOf,
  shareOf,
} from './story.ts';

import { skipReason } from '../../src/ledger/testing.ts';
import { meteredSeconds } from '../../test/harness/money.ts';

const skip = skipReason();

describe('the agent goes silent mid-rental', { skip }, () => {
  let d: Deployment;
  let rental: Awaited<ReturnType<typeof rentalUnderway>>;
  let containerId = '';

  before(async () => {
    if (skip) return;
    d = await deploy('silent');
    rental = await rentalUnderway(d);
    await elapse(d, 60_000);
    containerId = (await jobOf(d, rental.instanceId)).containerId ?? '';
  });

  after(async () => {
    if (skip) return;
    await d.close();
  });

  test('cut off from WATT, the customer stops paying at the last confirmed second, and the agent pauses the container', async () => {
    const lastBeatMs = await throughNextHeartbeat(d);
    d.link.cut();
    const waited = await until(d, 'the platform ends the rental', async () => (await instance(d, rental.instanceId)).state === 'stopped');
    assert.ok(waited > 60_000 && waited <= 70_000, `ended a minute after the last heartbeat, not ${String(waited)} ms`);

    const facts = await instance(d, rental.instanceId);
    const job = await jobOf(d, rental.instanceId);
    assert.ok(facts.answeredAt !== null);
    assert.equal(job.lastGoodAt, new Date(lastBeatMs).toISOString(), 'the last good heartbeat is the last one that arrived');
    assert.equal(facts.meteredSeconds, meteredSeconds(Date.parse(facts.answeredAt), lastBeatMs), 'billed to it and not a second more');
    assert.equal(facts.stopReason, 'provider_dropped');
    assert.equal(job.endReason, 'host_lost');
    assert.equal(facts.stoppedAt, d.world.nowIso(), 'the stop is at its real instant: the cap is what limits the bill');
    assert.equal(await entriesOf(d, rental.instanceId, 'refund'), 0, 'nothing to refund, because nothing unconfirmed was billed');
    const seen = await http(d, 'GET', `/v1/instances/${rental.instanceId}`, { token: rental.customer.session });
    assert.deepEqual(
      (({ state, stop_reason, metered_seconds, charged_uc, hosting }) => ({ state, stop_reason, metered_seconds, charged_uc, hosting }))(
        seen.body as Record<string, unknown>,
      ),
      { state: 'stopped', stop_reason: 'provider_dropped', metered_seconds: facts.meteredSeconds, charged_uc: facts.chargedUc, hosting: 'community' },
      'and that is what the customer is shown',
    );

    assert.equal(containerOf(d, job.id)?.status, 'paused', 'nobody can use the GPU unbilled');
    assert.ok(d.journal.some((line) => line.includes('no heartbeat accepted for 60 s: pausing every WATT container')));
    assert.equal(await machineState(d), 'offline');
    assert.deepEqual(await record(d, rental.host), {
      rentals_started_count: 1,
      rentals_completed_count: 0,
      rentals_dropped_count: 1,
      dropped_wallets_count: 1,
    });
  });

  test('the host earns nothing past that point', async () => {
    const facts = await instance(d, rental.instanceId);
    await elapse(d, 60_000);
    assert.equal((await instance(d, rental.instanceId)).chargedUc, facts.chargedUc);
    assert.equal(await hostShareOn(d, rental.instanceId), shareOf(facts.chargedUc));
  });

  test('back in contact, the agent removes the container rather than resuming it, and the GPU serves again', async () => {
    d.link.restore();
    const job = await jobOf(d, rental.instanceId);
    await until(d, 'the container is removed', async () => (await jobOf(d, rental.instanceId)).removedAt !== null, 60_000);
    assert.equal(containerOf(d, job.id), undefined);
    assert.equal(callsOn(d, 'unpause', containerId), 0, 'never resumed: its rental is over');
    assert.equal(runsOf(d, job.id).length, 1, 'never restarted');
    await until(d, 'the GPU is offered again', () => offeredByCommunity(d), 60_000);
    assert.equal(await machineState(d), 'online');
  });

  test('the totals in the ledger balance', async () => {
    await assertBooksBalance(d, [rental]);
  });
});
