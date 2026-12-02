/**
 * Tests for the rate limiter.
 *
 * Two kinds of assertion. The first is that the arithmetic is right: a limiter that
 * admits the wrong number of requests makes the number in the error body false. The
 * second is that the four dimensions are independent, which a single shared counter
 * would fail.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { testClock } from '../../../test/harness/clock.ts';
import type { LimitDimension } from '../types.ts';
import { DEFAULT_LIMITS } from './limits.ts';
import type { RouteClass } from './limits.ts';
import {
  InMemoryLimitStore,
  LIMITER_DEFAULTS,
  Limiter,
  gcraFor,
  type LimitStore,
  type Subject,
} from './limiter.ts';

function subject(over: Partial<Subject> = {}): Subject {
  return {
    routeClass: 'generate',
    walletId: null,
    apiKeyId: null,
    ipDigest: null,
    x402Payer: null,
    ...over,
  };
}

function build(storeMayFail = false, store: LimitStore = new InMemoryLimitStore()) {
  const clock = testClock();
  const errors: Array<{ dimension: LimitDimension; cause: unknown }> = [];
  const limiter = new Limiter({
    ...LIMITER_DEFAULTS,
    store,
    clock,
    storeMayFail,
    onStoreError: (dimension, cause) => errors.push({ dimension, cause }),
  });
  return { clock, limiter, errors };
}

describe('the arithmetic', () => {
  test('a burst of exactly the configured size is admitted, and the next is not', () => {
    const { limiter } = build();
    const s = subject({ walletId: 'wal_1' });
    const burst = DEFAULT_LIMITS.generate.wallet?.burst ?? 0;
    assert.ok(burst > 0);

    for (let i = 0; i < burst; i += 1) {
      assert.equal(limiter.check(s, ['wallet']).allowed, true, `request ${i + 1} of the burst`);
    }
    const refused = limiter.check(s, ['wallet']);
    assert.equal(refused.allowed, false, 'the request after the burst was admitted');
  });

  test('the sustained rate is admitted indefinitely', () => {
    const { limiter, clock } = build();
    const s = subject({ walletId: 'wal_1' });
    const perMinute = DEFAULT_LIMITS.generate.wallet?.perMinute ?? 0;
    const spacingMs = Math.floor(60_000 / perMinute);

    // Drain the burst first, so this measures the sustained rate and not the allowance.
    for (let i = 0; i < (DEFAULT_LIMITS.generate.wallet?.burst ?? 0); i += 1) {
      limiter.check(s, ['wallet']);
    }
    for (let i = 0; i < 300; i += 1) {
      clock.advance(spacingMs);
      assert.equal(limiter.check(s, ['wallet']).allowed, true, `sustained request ${i}`);
    }
  });

  test('retry_after_seconds is a computed wait, not a constant', () => {
    const { limiter, clock } = build();
    const s = subject({ walletId: 'wal_1' });
    // Exhaust generously so the backlog is more than one second.
    for (let i = 0; i < 200; i += 1) limiter.check(s, ['wallet']);

    const first = limiter.check(s, ['wallet']);
    assert.equal(first.allowed, false);
    if (first.allowed) return;
    const wait = first.details.retry_after_seconds;
    assert.ok(wait >= 1, 'a refusal must ask for at least a second');

    // After waiting exactly that long, the caller gets in.
    clock.advance(wait * 1000);
    assert.equal(limiter.check(s, ['wallet']).allowed, true, 'the advertised wait was not enough');
  });

  test('waiting less than advertised does not get in', () => {
    const { limiter, clock } = build();
    const s = subject({ walletId: 'wal_1' });
    for (let i = 0; i < 200; i += 1) limiter.check(s, ['wallet']);
    const refused = limiter.check(s, ['wallet']);
    assert.equal(refused.allowed, false);
    if (refused.allowed) return;
    if (refused.details.retry_after_seconds > 1) {
      clock.advance((refused.details.retry_after_seconds - 1) * 1000);
      assert.equal(limiter.check(s, ['wallet']).allowed, false);
    }
  });

  test('every rate in the table produces an exact integer emission interval', () => {
    // 60_000_000 / perMinute must divide evenly, or the admitted rate drifts from the
    // number reported in the error body as `details.limit`.
    for (const [routeClass, dims] of Object.entries(DEFAULT_LIMITS)) {
      for (const [dimension, limit] of Object.entries(dims)) {
        if (limit === undefined) continue;
        assert.equal(
          60_000_000 % limit.perMinute,
          0,
          `${routeClass}/${dimension}: perMinute=${limit.perMinute} does not divide 60_000_000`,
        );
        const gcra = gcraFor(limit);
        assert.ok(Number.isInteger(gcra.emissionIntervalMicros));
        assert.ok(Number.isInteger(gcra.delayToleranceMicros));
      }
    }
  });

  test('burst is the exact number of immediate admissions, for every rate in the table', () => {
    // The off-by-one this pins: a tolerance of `burst` intervals admits `burst + 1`.
    for (const [routeClass, dims] of Object.entries(DEFAULT_LIMITS)) {
      for (const [dimension, limit] of Object.entries(dims)) {
        if (limit === undefined) continue;
        const { limiter } = build();
        const s = subject({
          routeClass: routeClass as RouteClass,
          walletId: 'wal_1',
          apiKeyId: 'key_1',
          ipDigest: 'a'.repeat(64),
          x402Payer: '0x' + 'a'.repeat(40),
        });
        const dim = dimension as LimitDimension;
        let admitted = 0;
        while (limiter.check(s, [dim]).allowed) {
          admitted += 1;
          if (admitted > limit.burst + 5) break;
        }
        assert.equal(
          admitted,
          limit.burst,
          `${routeClass}/${dimension}: admitted ${admitted} at once, burst is ${limit.burst}`,
        );
      }
    }
  });

  test('a nonsensical limit is refused at construction', () => {
    assert.throws(() => gcraFor({ perMinute: 0, burst: 1 }), /positive integer/);
    assert.throws(() => gcraFor({ perMinute: 7.5, burst: 1 }), /positive integer/);
    assert.throws(() => gcraFor({ perMinute: 60, burst: 0 }), /burst/);
  });
});

describe('the dimensions are independent', () => {
  test('exhausting one wallet does not affect another', () => {
    const { limiter } = build();
    const a = subject({ walletId: 'wal_a' });
    const b = subject({ walletId: 'wal_b' });
    for (let i = 0; i < 200; i += 1) limiter.check(a, ['wallet']);
    assert.equal(limiter.check(a, ['wallet']).allowed, false);
    assert.equal(limiter.check(b, ['wallet']).allowed, true, 'wallets share a counter');
  });

  test('all four dimensions are separate counters', () => {
    const dims: LimitDimension[] = ['wallet', 'api_key', 'ip', 'x402_payer'];
    const s = subject({
      walletId: 'wal_1',
      apiKeyId: 'key_1',
      ipDigest: 'd'.repeat(64),
      x402Payer: '0x' + 'a'.repeat(40),
    });
    for (const dim of dims) {
      // A fresh limiter per pass, so that the consumption of one pass does not carry
      // into the next.
      const { limiter } = build();
      for (let i = 0; i < 400; i += 1) limiter.check(s, [dim]);
      assert.equal(limiter.check(s, [dim]).allowed, false, `${dim} did not exhaust`);
      for (const other of dims.filter((d) => d !== dim)) {
        assert.equal(
          limiter.check(s, [other]).allowed,
          true,
          `exhausting ${dim} also refused ${other}`,
        );
      }
    }
  });

  test('the same route class and different classes do not share a counter', () => {
    const { limiter } = build();
    const s = subject({ walletId: 'wal_1' });
    for (let i = 0; i < 50; i += 1) limiter.check(s, ['wallet']);
    assert.equal(limiter.check(s, ['wallet']).allowed, false);
    const reading: Subject = { ...s, routeClass: 'read' };
    assert.equal(limiter.check(reading, ['wallet']).allowed, true, 'generate throttled reads');
  });

  test('a dimension with no key is skipped rather than keyed on null', () => {
    const { limiter } = build();
    // Only an IP: wallet, key and payer are all absent and must not collapse into one
    // shared "null" bucket, which would make every anonymous caller share a limit.
    const one = subject({ ipDigest: 'a'.repeat(64) });
    const two = subject({ ipDigest: 'b'.repeat(64) });
    for (let i = 0; i < 400; i += 1) limiter.check(one);
    assert.equal(limiter.check(one).allowed, false);
    assert.equal(limiter.check(two).allowed, true);
  });

  test('a dimension that does not apply to a route class is not checked', () => {
    // spec/openapi.yaml: x402 does not apply to machine rental.
    assert.equal(DEFAULT_LIMITS.rent.x402_payer, undefined);
    const { limiter } = build();
    const s = subject({ routeClass: 'rent', x402Payer: '0x' + 'a'.repeat(40) });
    for (let i = 0; i < 100; i += 1) {
      assert.equal(limiter.check(s, ['x402_payer']).allowed, true);
    }
  });
});

describe('a refusal short-circuits', () => {
  test('a dimension refused first does not consume the dimensions after it', () => {
    // Otherwise a flood against one IP would drain the wallet allowance of every
    // identity behind it, turning an IP-level refusal into a wallet-level outage.
    const { limiter } = build();
    const s = subject({ walletId: 'wal_1', ipDigest: 'a'.repeat(64) });

    // Exhaust the IP dimension only.
    for (let i = 0; i < 400; i += 1) limiter.check(s, ['ip']);
    assert.equal(limiter.check(s, ['ip']).allowed, false);

    // A full check now refuses on IP. The wallet must be untouched by those refusals.
    for (let i = 0; i < 100; i += 1) {
      const d = limiter.check(s, ['ip', 'wallet']);
      assert.equal(d.allowed, false);
      if (!d.allowed) assert.equal(d.details.scope, 'ip');
    }
    assert.equal(
      limiter.check(s, ['wallet']).allowed,
      true,
      'IP refusals drained the wallet allowance',
    );
  });

  test('the error names the dimension that refused', () => {
    const { limiter } = build();
    const s = subject({ walletId: 'wal_1', ipDigest: 'a'.repeat(64) });
    for (let i = 0; i < 400; i += 1) limiter.check(s, ['wallet']);
    const d = limiter.check(s, ['wallet', 'ip']);
    assert.equal(d.allowed, false);
    if (d.allowed) return;
    assert.equal(d.details.scope, 'wallet');
    assert.equal(d.details.window_seconds, 60);
    assert.equal(d.details.limit, DEFAULT_LIMITS.generate.wallet?.perMinute);
  });
});

describe('the x402 challenge budget', () => {
  test('a paying agent consumes approximately none of it', () => {
    // policy.md §6.3 and limiter.ts `credit`. Each output is one challenge plus one paid
    // retry, so without the credit the challenge limit would cap paid x402 throughput.
    const { limiter } = build();
    const s = subject({ ipDigest: 'a'.repeat(64) });
    for (let i = 0; i < 500; i += 1) {
      const d = limiter.check(s, ['x402_challenge']);
      assert.equal(d.allowed, true, `paid challenge ${i} was refused`);
      limiter.credit(s, 'x402_challenge'); // the payment settled
    }
  });

  test('a caller who never pays exhausts it', () => {
    const { limiter } = build();
    const s = subject({ ipDigest: 'b'.repeat(64) });
    let refusedAt = -1;
    for (let i = 0; i < 500; i += 1) {
      if (!limiter.check(s, ['x402_challenge']).allowed) {
        refusedAt = i;
        break;
      }
    }
    assert.equal(
      refusedAt,
      DEFAULT_LIMITS.generate.x402_challenge?.burst,
      'an unpaid challenge flood was admitted for a different number of requests than the burst',
    );
  });

  test('crediting an idle key cannot bank a burst', () => {
    const { limiter } = build();
    const s = subject({ ipDigest: 'c'.repeat(64) });
    for (let i = 0; i < 100; i += 1) limiter.credit(s, 'x402_challenge');
    // Still exactly the normal burst, not 100 extra.
    let admitted = 0;
    while (limiter.check(s, ['x402_challenge']).allowed) {
      admitted += 1;
      if (admitted > 1000) break;
    }
    assert.equal(
      admitted,
      DEFAULT_LIMITS.generate.x402_challenge?.burst,
      `crediting an idle key banked ${admitted} admissions`,
    );
  });
});

describe('store failure follows the policy', () => {
  class BrokenStore implements LimitStore {
    get(): number | null {
      throw new Error('store down');
    }
    set(): void {
      throw new Error('store down');
    }
  }

  test('unauthenticated dimensions fail closed', () => {
    // policy.md §6.4: nothing else bounds them.
    for (const dimension of ['ip', 'x402_payer', 'x402_challenge'] as const) {
      const { limiter, errors } = build(true, new BrokenStore());
      const s = subject({ ipDigest: 'a'.repeat(64), x402Payer: '0x' + 'a'.repeat(40) });
      const d = limiter.check(s, [dimension]);
      assert.equal(d.allowed, false, `${dimension} failed open`);
      assert.ok(errors.length > 0, 'a store failure must alarm');
    }
  });

  test('identified dimensions fail open and alarm', () => {
    // A daily spend cap still bounds the money, so a store outage must not take down
    // paying customers' authenticated traffic.
    for (const dimension of ['wallet', 'api_key'] as const) {
      const { limiter, errors } = build(true, new BrokenStore());
      const s = subject({ walletId: 'wal_1', apiKeyId: 'key_1' });
      assert.equal(limiter.check(s, [dimension]).allowed, true, `${dimension} failed closed`);
      assert.ok(errors.length > 0, 'failing open silently is the thing to avoid');
    }
  });

  test('an in-process store is not treated as failable', () => {
    assert.equal(LIMITER_DEFAULTS.storeMayFail, false);
  });
});

describe('housekeeping', () => {
  test('keys expire so the store does not grow without bound', () => {
    const store = new InMemoryLimitStore();
    const { limiter, clock } = build(false, store);
    for (let i = 0; i < 100; i += 1) {
      limiter.check(subject({ walletId: `wal_${i}` }), ['wallet']);
    }
    assert.equal(store.size(), 100);
    clock.advance(10 * 60 * 1000);
    const dropped = store.sweep(clock.nowMs() * 1000);
    assert.equal(dropped, 100);
    assert.equal(store.size(), 0);
  });

  test('every route class declares at least one dimension', () => {
    for (const routeClass of Object.keys(DEFAULT_LIMITS) as RouteClass[]) {
      const dims = Object.values(DEFAULT_LIMITS[routeClass]).filter((l) => l !== undefined);
      assert.ok(dims.length > 0, `${routeClass} has no limits at all`);
    }
  });

  test('x402 dimensions exist only where x402 applies', () => {
    assert.ok(DEFAULT_LIMITS.generate.x402_payer !== undefined);
    assert.ok(DEFAULT_LIMITS.generate.x402_challenge !== undefined);
    for (const routeClass of ['rent', 'read', 'auth', 'money'] as const) {
      assert.equal(DEFAULT_LIMITS[routeClass].x402_payer, undefined, routeClass);
      assert.equal(DEFAULT_LIMITS[routeClass].x402_challenge, undefined, routeClass);
    }
  });
});
