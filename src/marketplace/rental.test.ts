/**
 * A community rental from end to end, against a real deployment: a host's machine checked
 * and listed, a customer renting it, the agent running it, the prober reaching it, the
 * meter billing it and the host earning a share of exactly what was billed.
 *
 * The main properties:
 *
 *   - a host that goes silent mid-rental loses the rental at its last confirmed
 *     second, and the customer pays for nothing after it — no refund, because nothing
 *     unconfirmed was ever charged;
 *   - the host never earns more than its share of what was charged, cumulatively, so
 *     a cadence of ticks cannot round in the host's favour;
 *   - a request that does not say `community` never lands on a host's GPU.
 */

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { reconcile } from '../ledger/reconcile.ts';
import { int, str, uc } from '../ledger/rows.ts';
import { skipReason } from '../ledger/testing.ts';
import { hostShareUc } from '../ledger/money.ts';
import { COMMUNITY_NOTICE_VERSION, HOST_SHARE_BPS } from './constants.ts';
import {
  Agent,
  beat,
  bringOnline,
  call,
  codeOf,
  createWorld,
  detailsOf,
  freshKey,
  gpuOf,
  hostShareOn,
  instanceOf,
  jobFacts,
  makeCustomer,
  makeHost,
  rentCommunity,
  seedGpuClass,
  startRental,
  syncOffers,
  type Customer,
  type GpuClass,
  type HostHandle,
  type World,
} from './testing.ts';

const skip = skipReason();

/** floor(rate × seconds / 3600): what the meter charges for whole confirmed seconds. */
function owed(rateUcPerHour: number, seconds: number): number {
  return Math.floor((rateUcPerHour * seconds) / 3600);
}

let world: World;

beforeEach(async () => {
  if (skip) return;
  world = await createWorld('rental');
});

afterEach(async () => {
  if (skip) return;
  await world.close();
});

type Listed = { readonly cls: GpuClass; readonly host: HostHandle; readonly agent: Agent; readonly machineId: string };

/** One host, one machine with one GPU of a class of its own, checked and listed. */
async function listedMachine(options: { readonly rateUcPerHour?: number } = {}): Promise<Listed> {
  const cls = await seedGpuClass(world, options);
  const host = await makeHost(world);
  const agent = new Agent(world, host.token, [gpuOf(cls)]);
  const machineId = await bringOnline(world, agent);
  await syncOffers(world);
  return { cls, host, agent, machineId };
}

type Rental = { readonly instanceId: string; readonly jobId: string; readonly answeredAt: string; readonly customer: Customer };

/** A customer renting the listed machine, the rental started and answered. */
async function runningRental(listed: Listed): Promise<Rental> {
  const customer = await makeCustomer(world);
  const rented = await rentCommunity(world, customer, listed.cls);
  assert.equal(rented.status, 201, JSON.stringify(rented.body));
  const instanceId = str(rented.body as Record<string, unknown>, 'id');
  const jobId = await startRental(world, listed.agent, instanceId);
  const answeredAt = (await instanceOf(world, instanceId)).answeredAt;
  assert.ok(answeredAt !== null);
  return { instanceId, jobId, answeredAt, customer };
}

describe('a community rental, billed only for what the platform confirmed', { skip }, () => {
  test('the meter bills confirmed seconds, not elapsed ones, and the host earns its share of exactly that', async () => {
    const listed = await listedMachine();
    const { instanceId, answeredAt } = await runningRental(listed);
    const answeredMs = Date.parse(answeredAt);

    // Three good heartbeats, fifteen seconds apart: 45 confirmed seconds.
    for (let i = 0; i < 3; i += 1) {
      const reply = await beat(world, listed.agent);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
    }
    const lastGood = world.nowMs();
    // The meter reads five seconds later. Elapsed is 50; confirmed is 45.
    world.advance(5_000);
    await world.app.runJobsOnce(world.nowIso());

    const confirmed = Math.floor((lastGood - answeredMs) / 1000);
    assert.equal(confirmed, 45, 'the meter starts when the platform saw the machine answer, on the platform clock');
    const instance = await instanceOf(world, instanceId);
    assert.equal(instance.meteredSeconds, confirmed, 'billed to the last good heartbeat, not to the meter read');
    assert.ok(confirmed < Math.floor((world.nowMs() - answeredMs) / 1000));
    assert.equal(instance.chargedUc, owed(listed.cls.rateUcPerHour, confirmed));

    const share = await hostShareOn(world, listed.host, instanceId);
    assert.equal(share, hostShareUc(instance.chargedUc, HOST_SHARE_BPS));
    assert.ok(share <= instance.chargedUc);

    // The host's statement: the rental, its seconds and its share — and nothing that names the customer.
    const statement = await call(world, 'GET', '/v1/host/earnings', { token: listed.host.session });
    assert.equal(statement.status, 200, JSON.stringify(statement.body));
    const body = statement.body as { owed_uc: number; maturing_uc: number; payable_uc: number; rentals: Record<string, unknown>[] };
    assert.equal(body.owed_uc, share);
    assert.equal(body.maturing_uc, share, 'a running rental is still maturing');
    assert.equal(body.payable_uc, 0);
    assert.equal(body.rentals.length, 1);
    assert.equal(body.rentals[0]?.['billed_seconds'], confirmed);
    assert.equal(body.rentals[0]?.['host_share_uc'], share);
    const customerRow = await world.pool.one('SELECT wallet_id FROM instances WHERE id = $1', [instanceId]);
    const serialised = JSON.stringify(statement.body);
    assert.equal(serialised.includes(str(customerRow ?? {}, 'wallet_id')), false, 'the customer wallet reached a host');
    assert.equal(serialised.includes(instanceId), false, 'the customer instance reached a host');

    assert.deepEqual((await reconcile(world.pool, { nowIso: world.nowIso() })).divergences, []);
  });

  test('the agent is sent bare keys: no comment, so no customer name or address reaches a host', async () => {
    const listed = await listedMachine();
    const customer = await makeCustomer(world);
    const rented = await rentCommunity(world, customer, listed.cls);
    assert.equal(rented.status, 201, JSON.stringify(rented.body));
    const job = (await listed.agent.jobs()).find((candidate) => candidate.kind === 'rental');
    assert.ok(job !== undefined);
    assert.equal(job.public_keys?.length, 1);
    assert.match(job.public_keys?.[0] ?? '', /^ssh-ed25519 [A-Za-z0-9+/]+=*$/);
    assert.equal(JSON.stringify(job).includes('example.org'), false);
    assert.equal(JSON.stringify(job).includes(customer.walletId), false);
  });
});

describe('the reconciliation sees what the meter must never do', { skip }, () => {
  test('a host share that is not the share of the charge, and a second billed unconfirmed, are both reported', async () => {
    const listed = await listedMachine();
    const { instanceId, jobId } = await runningRental(listed);
    await beat(world, listed.agent);
    await beat(world, listed.agent);
    await world.app.runJobsOnce(world.nowIso());
    assert.deepEqual((await reconcile(world.pool, { nowIso: world.nowIso() })).divergences, []);

    // As if the earning base had moved without its share, and ten seconds had been unconfirmed.
    await world.pool.query(
      'UPDATE host_jobs SET earning_base_uc = earning_base_uc + 1000, unconfirmed_ms = unconfirmed_ms + 10000 WHERE id = $1',
      [jobId],
    );
    const report = await reconcile(world.pool, { nowIso: world.nowIso() });
    const found = new Set(report.divergences.map((divergence) => `${divergence.invariant} ${divergence.subject}`));
    assert.ok(found.has(`I16 ${jobId}`), JSON.stringify(report.divergences));
    assert.ok(found.has(`I17 ${instanceId}`), JSON.stringify(report.divergences));
  });
});

describe('a host that goes silent mid-rental', { skip }, () => {
  test('loses the rental at its last confirmed second, and the customer pays for nothing after it', async () => {
    // Past the lost detector's two minutes of grace after the deployment started.
    world.advance(150_000);
    const listed = await listedMachine();
    /* A second host that keeps heartbeating: a silence on one machine is that host's,
     * not ours, and the other's rental carries on. */
    const witness = await listedMachine();
    const silent = await runningRental(listed);
    const carrying = await runningRental(witness);

    await beat(world, listed.agent);
    await listed.agent.heartbeat();
    await witness.agent.heartbeat();
    const lastGood = world.nowMs();
    await world.app.runJobsOnce(world.nowIso());

    // The host's agent stops; the witness keeps beating. Five passes, a minute and a quarter.
    for (let i = 0; i < 5; i += 1) {
      await beat(world, witness.agent);
      await world.app.runJobsOnce(world.nowIso());
    }
    const silentJob = await jobFacts(world, silent.jobId);
    assert.equal(silentJob['end_reason'], 'host_lost');
    assert.equal(silentJob['state'], 'lost');

    const stopped = await instanceOf(world, silent.instanceId);
    assert.equal(stopped.state, 'stopped');
    assert.equal(stopped.stopReason, 'provider_dropped');
    const confirmed = Math.floor((lastGood - Date.parse(silent.answeredAt)) / 1000);
    assert.equal(confirmed, 15);
    assert.equal(stopped.meteredSeconds, confirmed, 'billed to the last good heartbeat and not a second after');
    assert.equal(stopped.chargedUc, owed(listed.cls.rateUcPerHour, confirmed));

    // Nothing was refunded, because nothing unconfirmed was charged.
    const refunds = await world.pool.one(
      `SELECT count(*)::int AS n FROM ledger_entries WHERE ref_type = 'instance' AND ref_id = $1 AND kind = 'refund'`,
      [silent.instanceId],
    );
    assert.equal(int(refunds ?? {}, 'n'), 0);
    assert.equal(await hostShareOn(world, listed.host, silent.instanceId), hostShareUc(stopped.chargedUc, HOST_SHARE_BPS));

    const machine = await world.pool.one('SELECT state FROM host_machines WHERE id = $1', [listed.machineId]);
    assert.equal(str(machine ?? {}, 'state'), 'offline');

    // The witness's rental is untouched and still billing.
    const other = await instanceOf(world, carrying.instanceId);
    assert.equal(other.state, 'running');
    assert.ok(other.meteredSeconds > confirmed);
    assert.deepEqual(await reliabilityOf(listed.host), { started: 1, completed: 0, dropped: 1 }, 'the record shows the drop');

    assert.deepEqual((await reconcile(world.pool, { nowIso: world.nowIso() })).divergences, []);
  });
});

/** A machine's record as its host reads it: `GET /v1/host/machines`. */
async function reliabilityOf(host: HostHandle): Promise<{ started: number; completed: number; dropped: number }> {
  const reply = await call(world, 'GET', '/v1/host/machines', { token: host.session });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const [machine] = (reply.body as { data: { reliability: Record<string, number> }[] }).data;
  return {
    started: machine?.reliability['rentals_started_count'] ?? -1,
    completed: machine?.reliability['rentals_completed_count'] ?? -1,
    dropped: machine?.reliability['rentals_dropped_count'] ?? -1,
  };
}

describe('the machine’s record', { skip }, () => {
  test('a rental its customer stops counts as completed; one stopped before the platform ever reached it, as neither', async () => {
    const listed = await listedMachine();
    const served = await runningRental(listed);
    await beat(world, listed.agent);
    const stopped = await call(world, 'POST', `/v1/instances/${served.instanceId}/stop`, {
      token: served.customer.session,
      key: freshKey('stop'),
    });
    assert.equal(stopped.status, 200, JSON.stringify(stopped.body));
    await listed.agent.converge();
    assert.deepEqual(await reliabilityOf(listed.host), { started: 1, completed: 1, dropped: 0 }, 'a rental that ended normally is completed');

    // A second rental whose container started but whose port the prober never reached.
    await beat(world, listed.agent);
    await syncOffers(world);
    const customer = await makeCustomer(world);
    const rented = await rentCommunity(world, customer, listed.cls);
    assert.equal(rented.status, 201, JSON.stringify(rented.body));
    const instanceId = str(rented.body as Record<string, unknown>, 'id');
    const job = (await listed.agent.jobs()).find((candidate) => candidate.kind === 'rental' && candidate.desired_state === 'running');
    assert.ok(job !== undefined);
    await listed.agent.event(job.job_id, { event: 'accepted' });
    await listed.agent.event(job.job_id, {
      event: 'check_passed',
      check: { nonce: job.check_nonce, gpu_uuid: job.gpu_uuid, memory_bytes: 1, scrubbed_bytes: 1, elapsed_ms: 900 },
    });
    const started = await listed.agent.event(job.job_id, { event: 'started', container_id: 'c-unreached', ssh_port: job.ssh_port });
    assert.equal(started.status, 200, JSON.stringify(started.body));
    const given = await call(world, 'POST', `/v1/instances/${instanceId}/stop`, { token: customer.session, key: freshKey('stop') });
    assert.equal(given.status, 200, JSON.stringify(given.body));
    assert.deepEqual(
      await reliabilityOf(listed.host),
      { started: 2, completed: 1, dropped: 0 },
      'nothing the platform saw served, nothing the host failed at',
    );
  });
});

describe('the unconfirmed gap', { skip }, () => {
  test('a stretch the platform saw unconfirmed is never billed afterwards, even once heartbeats are good again', async () => {
    const listed = await listedMachine();
    const { instanceId, jobId, answeredAt } = await runningRental(listed);
    await beat(world, listed.agent);
    await beat(world, listed.agent);
    const goodBefore = world.nowMs();

    // A heartbeat naming a different container than the one the job started with.
    world.advance(15_000);
    await world.app.runMarketplaceJobsOnce();
    const container = listed.agent.running.get(jobId) ?? '';
    listed.agent.running.set(jobId, 'a-swapped-container');
    const bad = await listed.agent.heartbeat();
    assert.equal(bad.status, 200, JSON.stringify(bad.body));
    listed.agent.running.set(jobId, container);

    // Good again fifteen seconds later.
    await beat(world, listed.agent);
    const goodAfter = world.nowMs();
    world.advance(2_000);
    await world.app.runJobsOnce(world.nowIso());

    const gapMs = goodAfter - goodBefore;
    const job = await jobFacts(world, jobId);
    assert.equal(int(job, 'unconfirmed_ms'), gapMs);
    const instance = await instanceOf(world, instanceId);
    const confirmed = Math.floor((goodAfter - Date.parse(answeredAt) - gapMs) / 1000);
    assert.equal(instance.meteredSeconds, confirmed);
    assert.equal(instance.chargedUc, owed(listed.cls.rateUcPerHour, confirmed));
  });

  test('a rental with no good heartbeat for a minute ends unconfirmed even while its machine heartbeats', async () => {
    world.advance(150_000);
    const listed = await listedMachine();
    const { instanceId, jobId, answeredAt } = await runningRental(listed);
    await beat(world, listed.agent);
    const lastGood = world.nowMs();
    await world.app.runJobsOnce(world.nowIso());

    // The machine keeps heartbeating, but names another container for this job: no good heartbeat.
    listed.agent.running.set(jobId, 'a-swapped-container');
    for (let i = 0; i < 5; i += 1) {
      const reply = await beat(world, listed.agent);
      assert.equal(reply.status, 200, JSON.stringify(reply.body));
      await world.app.runJobsOnce(world.nowIso());
    }
    await world.app.runMarketplaceJobsOnce();

    assert.equal((await jobFacts(world, jobId))['end_reason'], 'unconfirmed');
    const instance = await instanceOf(world, instanceId);
    assert.equal(instance.state, 'stopped');
    assert.equal(instance.meteredSeconds, Math.floor((lastGood - Date.parse(answeredAt)) / 1000));
  });
});

describe('a silence nobody watched', { skip }, () => {
  const CANARY = { host: '45.202.0.1', port: 22 };

  /** Three machines online, a customer's rental on the first, three good heartbeats into it. */
  async function threeOnline(): Promise<{ readonly listed: Listed; readonly witnesses: Agent[]; readonly rental: Rental }> {
    world.advance(150_000); // past the lost detector's two minutes after a start
    const listed = await listedMachine();
    const witnesses: Agent[] = [];
    for (let i = 0; i < 2; i += 1) witnesses.push((await listedMachine()).agent);
    const rental = await runningRental(listed);
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await beat(world, listed.agent)).status, 200);
      for (const witness of witnesses) assert.equal((await witness.heartbeat()).status, 200);
      await world.app.runJobsOnce(world.nowIso());
    }
    return { listed, witnesses, rental };
  }

  test('the platform’s own network down for ten minutes: none of it is billed, even to an agent that says it served throughout', async () => {
    await world.close();
    world = await createWorld('rental_partition', { canaries: [CANARY] });
    const { listed, witnesses, rental } = await threeOnline();
    const lastGoodMs = world.nowMs();
    const billedBefore = (await instanceOf(world, rental.instanceId)).meteredSeconds;
    assert.equal(billedBefore, Math.floor((lastGoodMs - Date.parse(rental.answeredAt)) / 1000));

    /* No heartbeat arrives and no probe or canary answers. Every machine is silent at once,
     * so the lost detector stands down rather than end anybody's rental for an outage of
     * ours; the agent has paused the container a minute in. */
    const port = int(await jobFacts(world, rental.jobId), 'ssh_port');
    const rentalPort = `${listed.agent.ip}:${String(port)}`;
    world.reachable.clear();
    for (let elapsed = 0; elapsed < 600_000; elapsed += 5_000) {
      world.advance(5_000);
      await world.app.runMarketplaceJobsOnce();
      await world.app.runJobsOnce(world.nowIso());
    }
    assert.equal((await jobFacts(world, rental.jobId))['ended_at'], null, 'an outage of ours ends nobody’s rental');

    /* Back: the canary answers, and the agent's first heartbeat says the container ran all
     * along — as an agent that does not report a paused container would. It is not good. */
    world.reachable.add(`${CANARY.host}:${String(CANARY.port)}`);
    world.advance(5_000);
    await world.app.runMarketplaceJobsOnce();
    assert.equal((await listed.agent.heartbeat()).status, 200);
    for (const witness of witnesses) assert.equal((await witness.heartbeat()).status, 200);
    await world.app.runJobsOnce(world.nowIso());
    assert.equal((await instanceOf(world, rental.instanceId)).meteredSeconds, billedBefore, 'not a second of the outage is billed');

    /* The container is resumed. Its port answers again from the next probe of it, within the
     * minute, and good heartbeats follow. Billing resumes from there, the outage excluded. */
    world.reachable.add(rentalPort);
    for (let i = 0; i < 6; i += 1) {
      assert.equal((await beat(world, listed.agent)).status, 200);
      for (const witness of witnesses) assert.equal((await witness.heartbeat()).status, 200);
      await world.app.runJobsOnce(world.nowIso());
    }
    const job = await jobFacts(world, rental.jobId);
    assert.equal(job['ended_at'], null);
    assert.ok(int(job, 'unconfirmed_ms') >= 600_000, 'the outage is unconfirmed, all of it');
    const instance = await instanceOf(world, rental.instanceId);
    const goodMs = new Date(String(job['last_good_at'])).getTime();
    assert.equal(instance.meteredSeconds, Math.floor((goodMs - Date.parse(rental.answeredAt) - int(job, 'unconfirmed_ms')) / 1000));
    assert.ok(instance.meteredSeconds - billedBefore <= 90, 'billed only what was seen served since');
    assert.equal(await hostShareOn(world, listed.host, rental.instanceId), hostShareUc(instance.chargedUc, HOST_SHARE_BPS));
    assert.deepEqual((await reconcile(world.pool, { nowIso: world.nowIso() })).divergences, []);
  });

  test('a silence everywhere shorter than a minute is ours too, and is never billed', async () => {
    const { listed, witnesses, rental } = await threeOnline();
    const billedBefore = (await instanceOf(world, rental.instanceId)).meteredSeconds;

    // Forty seconds without a heartbeat from any machine, the prober reaching every port.
    for (let elapsed = 0; elapsed < 40_000; elapsed += 5_000) {
      world.advance(5_000);
      await world.app.runMarketplaceJobsOnce();
      await world.app.runJobsOnce(world.nowIso());
    }
    // Heard from again inside the minute: these heartbeats are good, but the silence before them is not billed.
    world.advance(5_000);
    await world.app.runMarketplaceJobsOnce();
    assert.equal((await listed.agent.heartbeat()).status, 200);
    for (const witness of witnesses) assert.equal((await witness.heartbeat()).status, 200);
    await world.app.runJobsOnce(world.nowIso());

    const job = await jobFacts(world, rental.jobId);
    assert.equal(job['ended_at'], null);
    assert.ok(int(job, 'unconfirmed_ms') >= 40_000, `the silence is unconfirmed: ${String(job['unconfirmed_ms'])}`);
    assert.equal((await instanceOf(world, rental.instanceId)).meteredSeconds, billedBefore);
  });

  test('after a silence of ours, every machine gets its minute to be heard from again, and one that is not is ended', async () => {
    world.advance(150_000);
    const machines = [await listedMachine(), await listedMachine(), await listedMachine(), await listedMachine()];
    const beatAll = async (which: readonly Listed[]): Promise<void> => {
      for (const listed of which) assert.equal((await listed.agent.heartbeat()).status, 200);
    };
    world.advance(5_000);
    await beatAll(machines);
    await syncOffers(world);
    const rentals = [await runningRental(machines[0] as Listed), await runningRental(machines[1] as Listed)];
    for (let i = 0; i < 2; i += 1) {
      world.advance(15_000);
      await world.app.runMarketplaceJobsOnce();
      await beatAll(machines);
      await world.app.runJobsOnce(world.nowIso());
    }

    // Two minutes in which no heartbeat reaches the platform from anyone.
    for (let elapsed = 0; elapsed < 120_000; elapsed += 5_000) {
      world.advance(5_000);
      await world.app.runMarketplaceJobsOnce();
    }
    /* Back, one machine at a time, as their heartbeats come round: the first ends the
     * silence, and the others follow over the next fifteen seconds. The fourth never does. */
    const [first, second, third, gone] = machines as [Listed, Listed, Listed, Listed];
    world.advance(5_000);
    await beatAll([first]);
    world.advance(5_000);
    await world.app.runMarketplaceJobsOnce();
    await beatAll([second]);
    world.advance(5_000);
    await world.app.runMarketplaceJobsOnce();
    await beatAll([third]);
    for (const rental of rentals) {
      assert.equal((await jobFacts(world, rental.jobId))['ended_at'], null, 'nobody is ended for being heard from second');
    }
    const machineState = async (listed: Listed): Promise<string> =>
      str((await world.pool.one('SELECT state FROM host_machines WHERE id = $1', [listed.machineId])) ?? {}, 'state');
    assert.equal(await machineState(second), 'online');

    // A minute on, everyone who came back is beating again; the one that did not is offline.
    for (let i = 0; i < 4; i += 1) {
      world.advance(15_000);
      await world.app.runMarketplaceJobsOnce();
      await beatAll([first, second, third]);
      await world.app.runJobsOnce(world.nowIso());
    }
    await world.app.runMarketplaceJobsOnce();
    assert.equal(await machineState(gone), 'offline');
    for (const rental of rentals) {
      const job = await jobFacts(world, rental.jobId);
      assert.equal(job['ended_at'], null);
      assert.ok(int(job, 'unconfirmed_ms') >= 120_000, 'and the silence is billed to nobody');
    }
  });

  test('one machine back from a silence the lost detector did not end it for: its first heartbeat is not good', async () => {
    // A rental, and an API that has just started: the lost detector gives every machine two minutes.
    const listed = await listedMachine();
    const rental = await runningRental(listed);
    assert.equal((await beat(world, listed.agent)).status, 200);
    await world.app.runJobsOnce(world.nowIso());
    const billedBefore = (await instanceOf(world, rental.instanceId)).meteredSeconds;

    // Seventy seconds of nothing from the machine, the prober reaching its port the whole time.
    for (let elapsed = 0; elapsed < 70_000; elapsed += 5_000) {
      world.advance(5_000);
      await world.app.runMarketplaceJobsOnce();
    }
    assert.equal((await jobFacts(world, rental.jobId))['ended_at'], null, 'inside the lost detector’s grace');
    assert.equal((await listed.agent.heartbeat()).status, 200);
    await world.app.runJobsOnce(world.nowIso());
    assert.equal((await instanceOf(world, rental.instanceId)).meteredSeconds, billedBefore, 'the seventy seconds are not billed');
    assert.equal((await beat(world, listed.agent)).status, 200);
    await world.app.runJobsOnce(world.nowIso());
    const job = await jobFacts(world, rental.jobId);
    assert.ok(int(job, 'unconfirmed_ms') >= 70_000);
    const instance = await instanceOf(world, rental.instanceId);
    assert.equal(instance.meteredSeconds, billedBefore, 'nothing billed until a second good heartbeat confirms time after the first');
  });
});

describe('the hour boundary', { skip }, () => {
  test('confirmed seconds from the last hour, billed after it ended, land on the new hour’s receipt', async () => {
    world.advance(Date.parse('2026-12-01T10:58:30.000Z') - world.nowMs());
    const listed = await listedMachine();
    const { instanceId, answeredAt, customer } = await runningRental(listed);
    assert.equal(answeredAt.slice(0, 13), '2026-12-01T10');
    await beat(world, listed.agent, 5_000);
    await world.app.runJobsOnce(world.nowIso());
    await beat(world, listed.agent, 5_000);
    assert.equal(world.nowIso().slice(0, 13), '2026-12-01T10');
    const billedInTen = (await instanceOf(world, instanceId)).meteredSeconds;

    /* Into hour 11. The receipt finaliser closes hour 10 first; then the meter bills the
     * confirmed seconds of hour 10 it had not billed yet. The seconds are capped, never
     * the instant, so they land on hour 11's open receipt and not on a closed one. */
    world.advance(Date.parse('2026-12-01T11:00:20.000Z') - world.nowMs());
    await world.app.runJobsOnce(world.nowIso());
    const stop = await call(world, 'POST', `/v1/instances/${instanceId}/stop`, {
      token: customer.session,
      key: freshKey('stop'),
    });
    assert.equal(stop.status, 200, JSON.stringify(stop.body));

    const receipts = await world.pool.query(
      `SELECT hour, state, amount_uc FROM receipts WHERE ref_type = 'instance' AND ref_id = $1 ORDER BY hour`,
      [instanceId],
    );
    const byHour = new Map(receipts.rows.map((row) => [str(row, 'hour'), row]));
    assert.equal(str(byHour.get('2026-12-01T10') ?? {}, 'state'), 'final', JSON.stringify(receipts.rows));
    assert.ok(byHour.has('2026-12-01T11'), 'the late-billed seconds went on hour 11, not onto a closed hour 10');
    const instance = await instanceOf(world, instanceId);
    assert.equal(instance.state, 'stopped');
    assert.ok(instance.meteredSeconds > billedInTen, 'the seconds confirmed late were billed, not lost');
    const total = receipts.rows.reduce((sum, row) => sum + uc(row, 'amount_uc'), 0);
    assert.equal(total, instance.chargedUc);
    assert.deepEqual((await reconcile(world.pool, { nowIso: world.nowIso() })).divergences, []);
  });
});

describe('who can rent a community-hosted GPU', { skip }, () => {
  test('a request that does not say community never lands on a host’s GPU', async () => {
    const listed = await listedMachine();
    const customer = await makeCustomer(world);
    const reply = await call(world, 'POST', '/v1/instances', {
      token: customer.session,
      key: freshKey('rent'),
      body: { machine_class: listed.cls.slug, ssh_key_ids: [customer.sshKeyId] },
    });
    assert.notEqual(reply.status, 201, JSON.stringify(reply.body));
    const jobs = await world.pool.one(`SELECT count(*)::int AS n FROM host_jobs WHERE kind = 'rental'`);
    assert.equal(int(jobs ?? {}, 'n'), 0);
  });

  test('promotional credit cannot pay for one, and nothing is held', async () => {
    const listed = await listedMachine();
    const customer = await makeCustomer(world, { grantUc: 3_000_000 });
    const reply = await rentCommunity(world, customer, listed.cls);
    assert.equal(reply.status, 402, JSON.stringify(reply.body));
    assert.equal(codeOf(reply), 'promotional_credit_not_accepted');
    assert.equal(detailsOf(reply)['granted_uc'], 3_000_000);
    const balance = await world.pool.one('SELECT held_uc FROM balances WHERE wallet_id = $1', [customer.walletId]);
    assert.equal(uc(balance ?? {}, 'held_uc'), 0);
    const instances = await world.pool.one('SELECT count(*)::int AS n FROM instances WHERE wallet_id = $1', [customer.walletId]);
    assert.equal(int(instances ?? {}, 'n'), 0);
  });

  test('the first rental names the notice it acknowledged, and only the first', async () => {
    const listed = await listedMachine();
    const customer = await makeCustomer(world);
    const without = await rentCommunity(world, customer, listed.cls, { community_notice_version: null });
    assert.equal(without.status, 422, JSON.stringify(without.body));
    assert.equal(codeOf(without), 'community_notice_required');
    assert.equal(detailsOf(without)['notice_version'], COMMUNITY_NOTICE_VERSION);

    const first = await rentCommunity(world, customer, listed.cls);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const acknowledged = await world.pool.one('SELECT notice_version FROM community_acknowledgements WHERE wallet_id = $1', [
      customer.walletId,
    ]);
    assert.equal(str(acknowledged ?? {}, 'notice_version'), COMMUNITY_NOTICE_VERSION);
  });

  test('a host cannot rent its own GPU', async () => {
    const listed = await listedMachine();
    const ownSsh = await makeCustomer(world);
    // The host's own wallet, funded, with a key of its own.
    await world.pool.query('UPDATE ssh_keys SET wallet_id = $1 WHERE id = $2', [listed.host.walletId, ownSsh.sshKeyId]);
    const { topUp } = await import('../ledger/testing.ts');
    await topUp(world.pool, { walletId: listed.host.walletId, amountUc: 50_000_000, occurredAt: world.nowIso() });
    const reply = await rentCommunity(
      world,
      { walletId: listed.host.walletId, address: listed.host.address, session: listed.host.session, sshKeyId: ownSsh.sshKeyId },
      listed.cls,
    );
    assert.notEqual(reply.status, 201, JSON.stringify(reply.body));
    const jobs = await world.pool.one(`SELECT count(*)::int AS n FROM host_jobs WHERE kind = 'rental'`);
    assert.equal(int(jobs ?? {}, 'n'), 0);
  });

  test('two customers racing for one free GPU: one wins, and the GPU holds one job', async () => {
    const listed = await listedMachine();
    const [a, b] = [await makeCustomer(world), await makeCustomer(world)];
    const replies = await Promise.all([rentCommunity(world, a, listed.cls), rentCommunity(world, b, listed.cls)]);
    const created = replies.filter((reply) => reply.status === 201);
    assert.equal(created.length, 1, JSON.stringify(replies.map((reply) => [reply.status, reply.body])));
    const jobs = await world.pool.one(`SELECT count(*)::int AS n FROM host_jobs WHERE kind = 'rental'`);
    assert.equal(int(jobs ?? {}, 'n'), 1);
  });
});
