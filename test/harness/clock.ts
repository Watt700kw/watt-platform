/**
 * A clock you control.
 *
 * Money code in WATT never reads the wall clock inside a transaction: `occurredAt` is
 * always an argument (`spec/ledger.md` §7.2). That rule is what makes a meter testable,
 * and this is the clock to pass instead of `Date.now`.
 */

export type Clock = {
  /** Integer milliseconds since the epoch. */
  nowMs(): number;
  /** RFC 3339 with milliseconds and `Z`, the wire format everywhere in WATT. */
  nowIso(): string;
};

export type TestClock = Clock & {
  advance(ms: number): void;
  advanceSeconds(seconds: number): void;
  set(ms: number): void;
  setIso(iso: string): void;
};

export const systemClock: Clock = {
  nowMs: () => Date.now(),
  nowIso: () => new Date().toISOString(),
};

/**
 * Defaults to the instant on the landing page's hero receipt.
 */
export const DEFAULT_TEST_INSTANT = '2026-11-27T14:02:11.004Z';

export function testClock(startIso: string = DEFAULT_TEST_INSTANT): TestClock {
  let ms = Date.parse(startIso);
  if (Number.isNaN(ms)) throw new Error(`testClock: not a valid instant: ${startIso}`);
  return {
    nowMs: () => ms,
    nowIso: () => new Date(ms).toISOString(),
    advance(delta: number) {
      if (!Number.isInteger(delta) || delta < 0) {
        throw new Error('testClock.advance: a clock does not run backwards in a test');
      }
      ms += delta;
    },
    advanceSeconds(seconds: number) {
      this.advance(seconds * 1000);
    },
    set(next: number) {
      if (!Number.isInteger(next)) throw new Error('testClock.set: integer milliseconds only');
      ms = next;
    },
    setIso(iso: string) {
      const parsed = Date.parse(iso);
      if (Number.isNaN(parsed)) throw new Error(`testClock.setIso: not a valid instant: ${iso}`);
      ms = parsed;
    },
  };
}
