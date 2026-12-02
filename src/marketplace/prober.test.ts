/**
 * The prober's health is WATT's to judge, from what WATT controls (`docs/marketplace.md`
 * §10.3) — and that includes how long a pass takes.
 *
 * A host's agent is the host's, and so are its ports: a modified agent can report every
 * verification job started and then let the port swallow the connection, so that each of
 * its probes costs the whole `PROBE_TIMEOUT_MS`. These suites hold the prober to three
 * things against that:
 *
 *   - a pass is bounded, whatever the hosts' ports do, so it never outlives
 *     `PROBER_STALE_MS` and never stops every other host's heartbeats from counting;
 *   - a rental is dialled before any verification, one host at a time, and one host's
 *     verifications are capped, so nobody's probes can push a customer's out of a pass;
 *   - a pass that went stale anyway — a stalled process, a slow database — is a
 *     recovery, after which the per-job rule waits its full minute.
 */

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { int, str } from '../ledger/rows.ts';
import { skipReason } from '../ledger/testing.ts';
import {
  HOST_LOST_AFTER_MS,
  MARKETPLACE_LOOP_MS,
  PROBE_PASS_BUDGET_MS,
  PROBE_TIMEOUT_MS,
  PROBER_STALE_MS,
  VERIFICATION_PROBES_PER_HOST_PER_PASS,
} from './constants.ts';
import type { ProbeOutcome } from './context.ts';
import { dispatchOrder } from './prober.ts';
import {
  Agent,
  beat,
  bringOnline,
  createWorld,
  gpuOf,
  instanceOf,
  jobFacts,
  makeCustomer,
  makeHost,
  rentCommunity,
  seedGpuClass,
  seedHostToken,
  startRental,
  syncOffers,
  type World,
} from './testing.ts';

const skip = skipReason();

let world: World | null = null;

afterEach(async () => {
  if (world !== null) await world.close();
  world = null;
});

describe('the order a pass dials in', () => {
  const job = (hostId: string, kind: 'rental' | 'verification', n: number) => ({ job: { hostId, kind }, n });

  test('every rental before any verification, one host at a time in turn', () => {
    const due = [
      job('a', 'verification', 1),
      job('a', 'verification', 2),
      job('b', 'rental', 3),
      job('a', 'rental', 4),
      job('b', 'rental', 5),
      job('c', 'verification', 6),
    ];
    assert.deepEqual(
      dispatchOrder(due).map((item) => item.n),
      [3, 4, 5, 1, 6, 2],
    );
  });

  test('one host’s verifications are cut at its share of a pass, and its rentals never are', () => {
    const many = Array.from({ length: 40 }, (_, i) => job('greedy', 'verification', i));
    const rentals = Array.from({ length: 40 }, (_, i) => job('big', 'rental', 100 + i));
    const order = dispatchOrder([...many, job('small', 'verification', 999), ...rentals]);
    assert.equal(order.filter((item) => item.job.hostId === 'greedy').length, VERIFICATION_PROBES_PER_HOST_PER_PASS);
    assert.equal(order.filter((item) => item.job.hostId === 'big').length, 40);
    assert.ok(order.findIndex((item) => item.n === 999) <= 40 + 1, 'the small host’s check is in the first round of verifications');
  });

  test('a pass, with the loop that runs it, always ends inside the time the prober counts as fresh', () => {
    assert.ok(PROBE_PASS_BUDGET_MS + PROBE_TIMEOUT_MS + MARKETPLACE_LOOP_MS < PROBER_STALE_MS);
  });
});

/**
 * Ports that swallow the connection. A probe of one ends only once `PROBE_TIMEOUT_MS` of
 * the deployment's clock has passed since it began, and while such a probe is in flight
 * the clock runs by itself, fifty times faster than the wall, so probes in flight together
 * time out together, as they would, and the honest agent heartbeats every fifteen seconds
 * of it.
 */
function swallowingWorld(): {
  readonly swallowing: Set<string>;
  readonly dialled: { count: number };
  readonly dialer: (host: string, port: number, timeoutMs: number) => Promise<ProbeOutcome>;
  readonly run: (pass: () => Promise<unknown>, onTick: () => void) => Promise<number>;
} {
  const swallowing = new Set<string>();
  const waiting: { readonly untilMs: number; readonly resolve: (outcome: ProbeOutcome) => void }[] = [];
  const dialled = { count: 0 };
  const settle = (): void => {
    const now = world?.nowMs() ?? 0;
    for (let i = waiting.length - 1; i >= 0; i -= 1) {
      const entry = waiting[i];
      if (entry !== undefined && entry.untilMs <= now) {
        waiting.splice(i, 1);
        entry.resolve({ ok: false, detail: 'timeout' });
      }
    }
  };
  return {
    swallowing,
    dialled,
    dialer: (host, port, timeoutMs) => {
      const w = world;
      if (w === null) return Promise.resolve({ ok: false, detail: 'no world' });
      if (swallowing.has(host)) {
        dialled.count += 1;
        return new Promise<ProbeOutcome>((resolve) => waiting.push({ untilMs: w.nowMs() + timeoutMs, resolve }));
      }
      return Promise.resolve(w.reachable.has(`${host}:${String(port)}`) ? { ok: true } : { ok: false, detail: 'refused' });
    },
    run: async (pass, onTick) => {
      const w = world;
      assert.ok(w !== null);
      const began = w.nowMs();
      /* Time passes while a probe is in flight, and only then: the database's own pace
       * on this machine is not the deployment's, and must not read as minutes of it. */
      const clock = setInterval(() => {
        if (waiting.length === 0) return;
        w.advance(50);
        settle();
        onTick();
      }, 1);
      try {
        await pass();
      } finally {
        clearInterval(clock);
      }
      return w.nowMs() - began;
    },
  };
}

describe('ports that swallow every probe', { skip }, () => {
  test('stretch no pass, and an honest host’s rental is billed for every second it was seen served', async () => {
    const ports = swallowingWorld();
    world = await createWorld('prober_swallow', { dialer: ports.dialer });
    const w = world;
    w.advance(150_000); // past the lost detector's two minutes after a start

    /* Three hosts whose machines answer nothing: eight GPUs each, every verification job
     * reported accepted, checked and started, and every port swallowing its probe. In
     * an unbounded pass, 192 of them would take sixty seconds. */
    const attackClass = await seedGpuClass(w);
    const attackers: string[] = [];
    let swallowed = 0;
    for (let h = 0; h < 3; h += 1) {
      const attacker = await makeHost(w);
      for (let m = 0; m < 8; m += 1) {
        const token = m === 0 ? attacker.token : (await seedHostToken(w, attacker)).secret;
        const agent = new Agent(w, token, Array.from({ length: 8 }, () => gpuOf(attackClass)));
        attackers.push(agent.ip);
        const registered = await agent.register({ vcpus: 512, ram_gb: 4096, disk_free_gb: 100_000 });
        assert.equal(registered.status, 201, JSON.stringify(registered.body));
        for (const job of await agent.jobs()) {
          if (job.kind !== 'verification' || job.desired_state !== 'running') continue;
          await agent.start(job);
          // Started, by the agent's word; nothing answers there.
          w.reachable.delete(`${agent.ip}:${String(job.ssh_port)}`);
          swallowed += 1;
        }
      }
    }
    assert.equal(swallowed, 192);

    // The honest host, its machine checked, and a customer's rental on it.
    const cls = await seedGpuClass(w);
    const honestHost = await makeHost(w);
    const honest = new Agent(w, honestHost.token, [gpuOf(cls)]);
    await bringOnline(w, honest);
    await syncOffers(w);
    const customer = await makeCustomer(w);
    const rented = await rentCommunity(w, customer, cls);
    assert.equal(rented.status, 201, JSON.stringify(rented.body));
    const instanceId = str(rented.body as Record<string, unknown>, 'id');
    const jobId = await startRental(w, honest, instanceId);
    const answeredMs = Date.parse((await instanceOf(w, instanceId)).answeredAt ?? '');
    // From here on, every probe of the attackers' ports is swallowed.
    for (const ip of attackers) ports.swallowing.add(ip);

    // The honest agent heartbeats every fifteen seconds of the deployment's clock, whatever the prober is doing.
    let lastBeatMs = w.nowMs();
    let beating = false;
    const refused: string[] = [];
    const beatIfDue = (): void => {
      if (beating || w.nowMs() - lastBeatMs < 15_000) return;
      beating = true;
      lastBeatMs = w.nowMs();
      void honest
        .heartbeat()
        .then((reply) => {
          if (reply.status !== 200) refused.push(JSON.stringify(reply.body));
        })
        .finally(() => {
          beating = false;
        });
    };

    // Four minutes of the deployment's own loops.
    const passes: number[] = [];
    while (w.nowMs() - answeredMs < 240_000) {
      passes.push(await ports.run(() => w.app.runMarketplaceJobsOnce(), beatIfDue));
      await w.app.runJobsOnce(w.nowIso());
      w.advance(MARKETPLACE_LOOP_MS);
      beatIfDue();
      while (beating) await new Promise((resolve) => setImmediate(resolve));
    }
    await w.app.runJobsOnce(w.nowIso());

    assert.deepEqual(refused, []);
    assert.ok(ports.dialled.count >= 2 * 3 * VERIFICATION_PROBES_PER_HOST_PER_PASS, 'the swallowing ports were probed, pass after pass');
    for (const took of passes) {
      assert.ok(took < PROBER_STALE_MS, `a pass of ${String(took)} ms outlived the prober's freshness`);
    }
    const job = await jobFacts(w, jobId);
    assert.equal(job['ended_at'], null, 'nobody else’s ports end an honest rental');
    assert.equal(int(job, 'probe_failures_count'), 0);
    assert.equal(int(job, 'unconfirmed_ms'), 0, 'not one second the platform saw served was taken off the bill');
    const instance = await instanceOf(w, instanceId);
    const lastGoodMs = new Date(String(job['last_good_at'])).getTime();
    assert.ok(lastGoodMs > answeredMs + 200_000);
    assert.equal(instance.meteredSeconds, Math.floor((lastGoodMs - answeredMs) / 1000));
    const dropped = await w.pool.one(`SELECT count(*)::int AS n FROM host_events WHERE job_id = $1 AND kind = 'rental_dropped'`, [jobId]);
    assert.equal(int(dropped ?? {}, 'n'), 0);
  });
});

describe('a pass that went stale anyway', { skip }, () => {
  test('is a recovery: the per-job rule waits a full minute from its end, and the stale stretch is never billed', async () => {
    const CANARY = { host: '45.201.0.1', port: 22 };
    let stall: (() => Promise<void>) | null = null;
    world = await createWorld('prober_stall', {
      canaries: [CANARY],
      dialer: async (host, port) => {
        const w = world;
        if (w === null) return { ok: false, detail: 'no world' };
        if (host === CANARY.host && port === CANARY.port) {
          const stalled = stall;
          stall = null;
          if (stalled !== null) await stalled();
          return { ok: true };
        }
        return w.reachable.has(`${host}:${String(port)}`) ? { ok: true } : { ok: false, detail: 'refused' };
      },
    });
    const w = world;
    w.advance(150_000);
    const cls = await seedGpuClass(w);
    const host = await makeHost(w);
    const agent = new Agent(w, host.token, [gpuOf(cls)]);
    await bringOnline(w, agent);
    await syncOffers(w);
    const customer = await makeCustomer(w);
    const rented = await rentCommunity(w, customer, cls);
    assert.equal(rented.status, 201, JSON.stringify(rented.body));
    const instanceId = str(rented.body as Record<string, unknown>, 'id');
    const jobId = await startRental(w, agent, instanceId);
    for (let i = 0; i < 3; i += 1) assert.equal((await beat(w, agent)).status, 200);
    await w.app.runJobsOnce(w.nowIso());
    const billedBefore = (await instanceOf(w, instanceId)).meteredSeconds;

    /* One pass stalls for 105 seconds — the process starved, say — while the agent keeps
     * heartbeating. Once the last pass is thirty seconds old none of those heartbeats can be
     * good: the prober is stale. */
    stall = async () => {
      for (let i = 0; i < 7; i += 1) {
        w.advance(15_000);
        assert.equal((await agent.heartbeat()).status, 200);
      }
    };
    await w.app.runMarketplaceJobsOnce();
    assert.ok(w.app.marketplace.prober.healthySinceMs === w.app.marketplace.prober.lastPassAtMs, 'healthy again only from the end of that pass');
    assert.equal((await jobFacts(w, jobId))['ended_at'], null, 'the end of a stall of ours ends nobody’s rental');

    // Ordinary passes and heartbeats again.
    for (let i = 0; i < 6; i += 1) {
      assert.equal((await beat(w, agent)).status, 200);
      await w.app.runJobsOnce(w.nowIso());
    }
    const job = await jobFacts(w, jobId);
    assert.equal(job['ended_at'], null);
    assert.ok(int(job, 'unconfirmed_ms') >= 75_000, 'the stale stretch is unconfirmed');
    const instance = await instanceOf(w, instanceId);
    assert.ok(instance.meteredSeconds > billedBefore);
    const answeredMs = Date.parse(instance.answeredAt ?? '');
    const lastGoodMs = new Date(String(job['last_good_at'])).getTime();
    assert.equal(instance.meteredSeconds, Math.floor((lastGoodMs - answeredMs - int(job, 'unconfirmed_ms')) / 1000));
    assert.ok(HOST_LOST_AFTER_MS < 75_000, 'the stall was long enough to have ended the rental');
  });
});
