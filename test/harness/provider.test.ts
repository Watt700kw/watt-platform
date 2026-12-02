/**
 * The fake provider, including the failure the central product promise depends on: a
 * machine that is allocated, billed to the platform, and never answers.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { FakeComputeProvider, FakeModelProvider, ProviderCallFailed } from './provider.ts';
import { testClock } from './clock.ts';
import { catalog, cheapestThatFits, nextCheapestAtLeast, offersFor, machineClass } from './catalog.ts';
import { owed, tickDeltaUc, meteredSeconds } from './money.ts';

const start = (provider: FakeComputeProvider, slug: string) =>
  provider.start({
    providerSku: `fake-${slug}`,
    machineClassSlug: slug,
    sshPublicKeys: ['ssh-ed25519 AAAA test'],
    notebook: false,
  });

describe('the catalog the fake provider serves', () => {
  test('offers cover every listed class on both providers', () => {
    const clock = testClock();
    const primary = offersFor('fake', clock.nowIso());
    const secondary = offersFor('fake-secondary', clock.nowIso());
    assert.equal(primary.length, catalog.machine_classes.length);
    assert.equal(secondary.length, catalog.machine_classes.length);
    // Two implementations behind one interface, with different costs, so "cheapest" has
    // something to decide.
    for (const a of primary) {
      const b = secondary.find((o) => o.machineClassSlug === a.machineClassSlug)!;
      assert.ok(b.providerCostUcPerHour > a.providerCostUcPerHour, a.machineClassSlug);
    }
  });

  /**
   * Asserts the rule rather than fixed slugs: `cheapestThatFits` returns the cheapest of
   * the classes that fit, against whatever catalog it is handed. A repricing can
   * legitimately make a larger card the cheapest fit, and this test must not fail on
   * that.
   */
  test('watt/auto picks the cheapest machine that fits', () => {
    for (const floor of [1, 24, 48, 80]) {
      const fits = catalog.machine_classes
        .filter((m) => m.state === 'listed' && m.memory_gb >= floor)
        .sort((a, b) => a.rate_uc_per_hour - b.rate_uc_per_hour);
      assert.ok(fits.length > 0, `no listed class fits ${floor} GB — the fixture lost a class`);
      const picked = cheapestThatFits(floor);
      assert.ok(picked, `${floor} GB: nothing picked`);
      assert.equal(picked.slug, fits[0]!.slug, `${floor} GB: not the cheapest that fits`);
      assert.ok(picked.memory_gb >= floor, `${floor} GB: picked a machine that does not fit`);
    }
    assert.equal(cheapestThatFits(192), null, 'nothing fits — the API returns machine_auto_no_fit');
  });

  test('the retry target has at least the same memory and costs at least as much', () => {
    const failed = machineClass('rtx4090-24');
    const retry = nextCheapestAtLeast(failed.slug);
    assert.ok(retry);
    assert.notEqual(retry.slug, failed.slug, 'retried onto the machine that just failed');
    assert.ok(retry.memory_gb >= failed.memory_gb, 'retried onto a smaller card');
    /* Both halves matter. Memory alone would let a repricing send the retry to a cheaper
     * card. The customer asked for this class, and the retry must not downgrade what
     * they are charged for. */
    assert.ok(retry.rate_uc_per_hour >= failed.rate_uc_per_hour, 'retried onto a cheaper card');
    const candidates = catalog.machine_classes
      .filter(
        (m) =>
          m.state === 'listed' &&
          m.slug !== failed.slug &&
          m.memory_gb >= failed.memory_gb &&
          m.rate_uc_per_hour >= failed.rate_uc_per_hour,
      )
      .sort((a, b) => a.rate_uc_per_hour - b.rate_uc_per_hour);
    assert.equal(retry.slug, candidates[0]!.slug, 'not the cheapest of the candidates');
    /* The largest and dearest listed class, found rather than named, so a bigger card
     * joining the catalog moves the ceiling instead of breaking the assertion. */
    const top = catalog.machine_classes
      .filter((m) => m.state === 'listed')
      .reduce((a, b) =>
        b.memory_gb > a.memory_gb || (b.memory_gb === a.memory_gb && b.rate_uc_per_hour > a.rate_uc_per_hour) ? b : a,
      );
    assert.equal(nextCheapestAtLeast(top.slug), null, 'nothing above the largest');
  });
});

describe('a machine that answers', () => {
  test('is not running until it answers', async () => {
    const clock = testClock();
    const provider = new FakeComputeProvider({ clock, answerAfterMs: 7000 });
    const created = await start(provider, 'rtx4090-24');

    assert.equal(created.state, 'starting');
    assert.equal(created.answeredAt, null, 'no answer means no meter zero');
    assert.equal(created.access, null, 'access is not handed over before the answer');

    clock.advance(6999);
    assert.equal((await provider.get(created.providerInstanceId)).answeredAt, null);

    clock.advance(1);
    const answered = await provider.get(created.providerInstanceId);
    assert.equal(answered.state, 'running');
    assert.ok(answered.answeredAt);
    assert.ok(answered.access);
    assert.equal(answered.access.port, 22);
  });

  test('meters from the answer, not from the request', async () => {
    const clock = testClock();
    const provider = new FakeComputeProvider({ clock, answerAfterMs: 7000 });
    const created = await start(provider, 'rtx4090-24');
    const requestedAt = clock.nowMs();

    clock.advance(7000);
    const answered = await provider.get(created.providerInstanceId);
    const answeredAt = Date.parse(answered.answeredAt!);

    clock.advance(9000);
    const stopped = await provider.stop(created.providerInstanceId);
    const stoppedAt = Date.parse(stopped.stoppedAt!);

    const rate = machineClass('rtx4090-24').rate_uc_per_hour;
    assert.equal(meteredSeconds(answeredAt, stoppedAt), 9);
    assert.equal(owed(rate, meteredSeconds(answeredAt, stoppedAt)), 1400);
    // The seven seconds of provisioning are not the customer's.
    assert.equal(meteredSeconds(requestedAt, stoppedAt), 16);
    assert.ok(owed(rate, 16) > 1400);
  });
});

describe('a machine that never answers', () => {
  test('never produces a meter zero, so there is nothing to charge', async () => {
    const clock = testClock();
    const provider = new FakeComputeProvider({ clock }).script({ kind: 'never_answers' });
    const created = await start(provider, 'rtx4090-24');

    clock.advance(10 * 60 * 1000);
    const after = await provider.get(created.providerInstanceId);
    assert.equal(after.answeredAt, null);
    assert.notEqual(after.state, 'running');

    // The amount owed is a function of metered seconds, and there are none.
    assert.equal(owed(machineClass('rtx4090-24').rate_uc_per_hour, 0), 0);
  });

  test('the retry lands on the next cheapest machine and that one answers', async () => {
    const clock = testClock();
    const provider = new FakeComputeProvider({ clock, answerAfterMs: 3000 }).script(
      { kind: 'never_answers' },
      { kind: 'answers' },
    );

    const first = await start(provider, 'rtx4090-24');
    clock.advance(60_000);
    assert.equal((await provider.get(first.providerInstanceId)).answeredAt, null);

    const retryClass = nextCheapestAtLeast('rtx4090-24')!;
    const second = await start(provider, retryClass.slug);
    clock.advance(3000);
    const answered = await provider.get(second.providerInstanceId);

    assert.equal(answered.state, 'running');
    assert.equal(answered.machineClassSlug, retryClass.slug);
    assert.equal(provider.calls.filter((c) => c.method === 'start').length, 2);
  });
});

describe('a provider that drops a running machine', () => {
  test('ends the instance at the drop, with a reason', async () => {
    const clock = testClock();
    const provider = new FakeComputeProvider({ clock }).script({
      kind: 'drops_after',
      answerAfterMs: 1000,
      dropAfterMs: 31_000,
    });
    const created = await start(provider, 'h100-80');

    clock.advance(1000);
    assert.equal((await provider.get(created.providerInstanceId)).state, 'running');

    clock.advance(30_000);
    const dropped = await provider.get(created.providerInstanceId);
    assert.equal(dropped.state, 'failed');
    assert.equal(dropped.failureReason, 'provider_dropped');
    assert.ok(dropped.stoppedAt);
    // 30 seconds ran and are owed. Any penalty for the dropped machine is not the meter's
    // concern.
    assert.equal(owed(1_800_000, 30), 15_000);
  });
});

describe('a stop that is reported twice, or late', () => {
  test('a second stop does not move the stop time', async () => {
    const clock = testClock();
    const provider = new FakeComputeProvider({ clock, answerAfterMs: 0 });
    const created = await start(provider, 'rtx4090-24');
    clock.advance(9000);

    const first = await provider.stop(created.providerInstanceId);
    clock.advance(60_000);
    const second = await provider.stop(created.providerInstanceId);

    assert.equal(second.stoppedAt, first.stoppedAt, 'a doubled stop cannot extend the meter');
    assert.equal(provider.stopCallCount(created.providerInstanceId), 2);

    const answeredAt = Date.parse(first.answeredAt!);
    const seconds = meteredSeconds(answeredAt, Date.parse(first.stoppedAt!));
    // Charging the same cumulative total again adds nothing, which is the tick identity
    // doing the work: the second report is a delta of zero, not a second charge.
    assert.equal(tickDeltaUc(210_000, seconds, seconds), 0);
  });

  test('a late report bills to the reported time, not to now', async () => {
    const clock = testClock();
    const provider = new FakeComputeProvider({ clock, answerAfterMs: 0 });
    const created = await start(provider, 'rtx4090-24');
    const answeredAt = Date.parse((await provider.get(created.providerInstanceId)).answeredAt!);

    clock.advance(600_000); // ten minutes pass before the provider tells us
    const reported = provider.reportLateStop(
      created.providerInstanceId,
      new Date(answeredAt + 9000).toISOString(),
    );

    const seconds = meteredSeconds(answeredAt, Date.parse(reported.stoppedAt!));
    assert.equal(seconds, 9);
    assert.equal(owed(210_000, seconds), 525, 'nine seconds, not ten minutes');
  });
});

describe('a provider that refuses', () => {
  test('start_throws surfaces as a provider failure', async () => {
    const provider = new FakeComputeProvider().script({ kind: 'start_throws' });
    await assert.rejects(() => start(provider, 'rtx4090-24'), ProviderCallFailed);
  });

  test('unavailable is distinct from a thrown call', async () => {
    const provider = new FakeComputeProvider().script({ kind: 'unavailable' });
    await assert.rejects(() => start(provider, 'rtx4090-24'), (e: unknown) => {
      assert.ok(e instanceof ProviderCallFailed);
      assert.match(e.message, /capacity/);
      return true;
    });
  });

  test('an unknown instance id is an error, not an empty answer', async () => {
    const provider = new FakeComputeProvider();
    await assert.rejects(() => provider.get('nope'), ProviderCallFailed);
    await assert.rejects(() => provider.stop('nope'), ProviderCallFailed);
  });
});

describe('a machine that delivers less than advertised', () => {
  test('reports what it actually delivered', async () => {
    const clock = testClock();
    const provider = new FakeComputeProvider({ clock, answerAfterMs: 0 }).script({
      kind: 'wrong_size',
      deliveredMemoryGb: 12,
    });
    const created = await start(provider, 'rtx4090-24');
    await provider.get(created.providerInstanceId);

    assert.equal(provider.deliveredMemoryGb(created.providerInstanceId), 12);
    assert.ok(machineClass('rtx4090-24').memory_gb > 12, 'less than advertised');
  });
});

describe('the fake model provider', () => {
  test('bills us for the attempt even when it fails', async () => {
    const clock = testClock();
    const provider = new FakeModelProvider({ clock }).script({ kind: 'failed', failureCode: 'provider_timeout' });
    const result = await provider.run({
      modelSlug: 'picture-wide',
      prompt: 'a kettle',
      providerCostUcPerUnit: 2097,
      unitCount: 1,
    });

    assert.equal(result.outcome.kind, 'failed');
    // This is the fact behind spec/ledger.md §9.2: the user is refunded, the cost
    // stands, and the unit's margin is negative on the public books.
    assert.equal(result.providerCostUc, 2097);
  });

  test('scales the cost by the unit count', async () => {
    const provider = new FakeModelProvider();
    const result = await provider.run({
      modelSlug: 'clip-5s',
      prompt: 'a kettle boiling',
      providerCostUcPerUnit: 27_972,
      unitCount: 3,
    });
    assert.equal(result.outcome.kind, 'ready');
    assert.equal(result.providerCostUc, 83_916);
  });

  test('an unreachable provider throws rather than returning a broken result', async () => {
    const provider = new FakeModelProvider().script({ kind: 'unavailable' });
    await assert.rejects(
      () => provider.run({ modelSlug: 'picture-wide', prompt: 'x', providerCostUcPerUnit: 1, unitCount: 1 }),
      ProviderCallFailed,
    );
  });
});
