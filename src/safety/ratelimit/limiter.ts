/**
 * The rate limiter.
 *
 * Four dimensions (wallet, API key, IP, x402 payer) plus the pre-payment challenge
 * dimension described in `policy.md` §6.3, which is a different key for a different
 * moment.
 *
 * ## Why GCRA rather than a token bucket
 *
 * The generic cell rate algorithm keeps one integer per key, a theoretical arrival
 * time, instead of a token count plus a last-refill timestamp. Three things follow:
 *
 *   1. The arithmetic is exact integers. A token bucket refills by `elapsed × rate`,
 *      which is fractional for most rates, so an implementation either carries a float
 *      or drifts. `spec/ledger.md` §2.2 bans floats from money for reproducibility,
 *      and a limiter that drifts is unreproducible in the same way.
 *   2. `retry_after_seconds` is computed, not guessed. `spec/errors.md` §10 puts a
 *      real number in `details.retry_after_seconds`, and GCRA knows exactly when the
 *      next request would be admitted.
 *   3. One integer per key is cheap to hold for many keys and simple to move into a
 *      shared store.
 *
 * Time is held in microseconds so that `60_000_000 / perMinute` is an integer for every
 * rate in `limits.ts` and small rates do not round to nothing.
 */

import type { Clock, LimitDimension } from '../types.ts';
import { systemClock } from '../types.ts';
import type { Limit, LimitTable, RouteClass } from './limits.ts';
import { DEFAULT_LIMITS } from './limits.ts';

const MICROS_PER_MINUTE = 60_000_000;
const MICROS_PER_SECOND = 1_000_000;

export type Gcra = {
  /** Spacing between admissions at the sustained rate. */
  emissionIntervalMicros: number;
  /**
   * How far ahead of the sustained rate the caller may run.
   *
   * `(burst - 1) × interval`, not `burst × interval`. The first request is admitted at
   * the arrival time itself, so a tolerance of `burst` intervals would admit
   * `burst + 1` requests at once. `limiter.test.ts` pins the exact count.
   */
  delayToleranceMicros: number;
};

export function gcraFor(limit: Limit): Gcra {
  if (!Number.isInteger(limit.perMinute) || limit.perMinute <= 0) {
    throw new Error(`rate limit perMinute must be a positive integer, got ${limit.perMinute}`);
  }
  if (!Number.isInteger(limit.burst) || limit.burst < 1) {
    throw new Error(`rate limit burst must be an integer >= 1, got ${limit.burst}`);
  }
  const emissionIntervalMicros = Math.floor(MICROS_PER_MINUTE / limit.perMinute);
  return {
    emissionIntervalMicros,
    delayToleranceMicros: emissionIntervalMicros * (limit.burst - 1),
  };
}

/**
 * The per-key state store.
 *
 * In-process by default. A shared implementation satisfies the same interface.
 * `policy.md` §6.4 fixes what happens when a shared one is unavailable, and `Limiter`
 * applies that policy rather than leaving it to the store.
 */
export type LimitStore = {
  /** Microsecond theoretical arrival time, or null for a key never seen. */
  get: (key: string) => number | null;
  set: (key: string, tatMicros: number, expiresAtMicros: number) => void;
};

export class InMemoryLimitStore implements LimitStore {
  readonly #rows = new Map<string, { tat: number; expires: number }>();

  get(key: string): number | null {
    const row = this.#rows.get(key);
    if (row === undefined) return null;
    return row.tat;
  }

  set(key: string, tatMicros: number, expiresAtMicros: number): void {
    this.#rows.set(key, { tat: tatMicros, expires: expiresAtMicros });
  }

  /** Drop keys whose tolerance window has passed. Called by `Limiter.sweep`. */
  sweep(nowMicros: number): number {
    let dropped = 0;
    for (const [key, row] of this.#rows) {
      if (row.expires <= nowMicros) {
        this.#rows.delete(key);
        dropped += 1;
      }
    }
    return dropped;
  }

  size(): number {
    return this.#rows.size;
  }
}

/** Exactly the `details` shape `spec/errors.md` §10 declares for `rate_limited`. */
export type RateLimitedDetails = {
  scope: LimitDimension;
  limit: number;
  window_seconds: number;
  retry_after_seconds: number;
};

export type LimitDecision =
  | { allowed: true }
  | { allowed: false; details: RateLimitedDetails };

export type LimiterConfig = {
  store: LimitStore;
  clock: Clock;
  table: LimitTable;
  /**
   * True when `store` is a shared store that can fail.
   *
   * It changes behaviour on a store error per `policy.md` §6.4: unauthenticated
   * dimensions fail closed, identified ones fail open with an alarm. An in-process
   * store cannot fail, so the default is false.
   */
  storeMayFail: boolean;
  /** Called when a failable store errors. Wire this to paging; see `runbook.md` §3. */
  onStoreError: (dimension: LimitDimension, cause: unknown) => void;
};

/** `policy.md` §6.4. The dimensions with no identity behind them fail closed. */
const FAIL_CLOSED: ReadonlySet<LimitDimension> = new Set<LimitDimension>([
  'ip',
  'x402_payer',
  'x402_challenge',
]);

export type Subject = {
  routeClass: RouteClass;
  /** Omit a dimension by leaving it null. Every non-null one is checked. */
  walletId: string | null;
  apiKeyId: string | null;
  /** Already digested (see `digestIp` in `incidents.ts`). Never a raw address. */
  ipDigest: string | null;
  /** Lowercased via `normaliseAddress`. */
  x402Payer: string | null;
};

/** Checked in this order, so the error names the tightest binding constraint first. */
const ORDER: readonly LimitDimension[] = ['x402_challenge', 'x402_payer', 'api_key', 'wallet', 'ip'];

export class Limiter {
  readonly #store: LimitStore;
  readonly #clock: Clock;
  readonly #table: LimitTable;
  readonly #storeMayFail: boolean;
  readonly #onStoreError: LimiterConfig['onStoreError'];

  constructor(config: LimiterConfig) {
    this.#store = config.store;
    this.#clock = config.clock;
    this.#table = config.table;
    this.#storeMayFail = config.storeMayFail;
    this.#onStoreError = config.onStoreError;
  }

  #keyFor(dimension: LimitDimension, subject: Subject): string | null {
    const value =
      dimension === 'wallet'
        ? subject.walletId
        : dimension === 'api_key'
          ? subject.apiKeyId
          : dimension === 'x402_payer'
            ? subject.x402Payer
            : dimension === 'x402_challenge'
              ? subject.ipDigest
              : subject.ipDigest;
    if (value === null) return null;
    return `${dimension}:${subject.routeClass}:${value}`;
  }

  /**
   * Consume one unit against every applicable dimension.
   *
   * It consumes up to the first refusal and stops. Checking all dimensions before
   * deciding would let a caller refused by the IP dimension still spend their wallet
   * allowance, so a flood against one key would exhaust the limits of every identity
   * behind that IP. With the short circuit, a refusal costs the caller only the
   * dimension that refused.
   */
  check(subject: Subject, dimensions: readonly LimitDimension[] = ORDER): LimitDecision {
    const nowMicros = this.#clock.nowMs() * 1000;

    for (const dimension of dimensions) {
      const limit = this.#table[subject.routeClass][dimension];
      if (limit === undefined) continue;
      const key = this.#keyFor(dimension, subject);
      if (key === null) continue;

      const gcra = gcraFor(limit);
      let tat: number | null;
      try {
        tat = this.#store.get(key);
      } catch (cause) {
        this.#onStoreError(dimension, cause);
        if (this.#storeMayFail && FAIL_CLOSED.has(dimension)) {
          return {
            allowed: false,
            details: {
              scope: dimension,
              limit: limit.perMinute,
              window_seconds: 60,
              retry_after_seconds: 1,
            },
          };
        }
        continue;
      }

      const effectiveTat = tat === null ? nowMicros : Math.max(tat, nowMicros);
      const allowAtMicros = effectiveTat - gcra.delayToleranceMicros;

      if (allowAtMicros > nowMicros) {
        const waitMicros = allowAtMicros - nowMicros;
        return {
          allowed: false,
          details: {
            scope: dimension,
            limit: limit.perMinute,
            window_seconds: 60,
            retry_after_seconds: Math.max(1, Math.ceil(waitMicros / MICROS_PER_SECOND)),
          },
        };
      }

      const nextTat = effectiveTat + gcra.emissionIntervalMicros;
      try {
        this.#store.set(key, nextTat, nextTat + gcra.delayToleranceMicros);
      } catch (cause) {
        this.#onStoreError(dimension, cause);
        if (this.#storeMayFail && FAIL_CLOSED.has(dimension)) {
          return {
            allowed: false,
            details: {
              scope: dimension,
              limit: limit.perMinute,
              window_seconds: 60,
              retry_after_seconds: 1,
            },
          };
        }
      }
    }

    return { allowed: true };
  }

  /**
   * Give back one unit on a dimension.
   *
   * Used for one job, described in `README.md` §2: the x402 challenge budget is debited
   * when a `402` is issued and credited back when the matching payment settles. A
   * paying agent therefore consumes approximately none of it, while a caller who
   * requests prices and never pays exhausts it. Without the credit, the challenge
   * limit would have to be as generous as the payer limit, leaving a free,
   * unauthenticated quote endpoint open, or tighter, throttling legitimate x402
   * traffic below the rate the payer dimension permits.
   *
   * It cannot create allowance that was never consumed: the arrival time is floored at
   * now, so crediting an idle key is a no-op rather than a stored-up burst.
   */
  credit(subject: Subject, dimension: LimitDimension): void {
    const limit = this.#table[subject.routeClass][dimension];
    if (limit === undefined) return;
    const key = this.#keyFor(dimension, subject);
    if (key === null) return;

    const nowMicros = this.#clock.nowMs() * 1000;
    const gcra = gcraFor(limit);
    try {
      const tat = this.#store.get(key);
      if (tat === null) return;
      const refunded = Math.max(nowMicros, tat - gcra.emissionIntervalMicros);
      this.#store.set(key, refunded, refunded + gcra.delayToleranceMicros);
    } catch (cause) {
      /* A failed credit over-charges the caller rather than under-charging them, so the
       * error is safe to swallow here, but it is still reported. */
      this.#onStoreError(dimension, cause);
    }
  }
}

export const LIMITER_DEFAULTS = Object.freeze({
  clock: systemClock,
  table: DEFAULT_LIMITS,
  storeMayFail: false,
  onStoreError: (dimension: LimitDimension, cause: unknown): void => {
    console.error(`[safety] rate limit store failed on ${dimension}:`, cause);
  },
});
