/**
 * `spec/ledger.md` §2 and §3, as the ledger's own code.
 *
 * `test/harness/money.ts` is the reference implementation of the same rules. This file
 * re-implements them rather than importing it, so that the production money path does not
 * depend on test-only code under `test/`. `money.test.ts` proves the two implementations
 * agree on random inputs.
 *
 * ## The six rules, and where each one lives
 *
 * 1. Integer micro-credits everywhere — `assertUc`, at the three boundaries below.
 * 2. Truncation always in the user's favour — `chargeAmount` floors, `creditAmount` and
 *    `costAmount` ceil. There is no `roundAmount`; if one appears, that is the bug.
 * 3. Every mutating call carries an idempotency key — `idempotency.ts`.
 * 4. Double entry — `postings.ts`.
 * 5. One transaction per state change — `charge.ts`, `refund.ts`.
 * 6. `charge()` and `refund()` are the only paths money moves through — `index.ts`.
 */

import { MAX_UC, SECONDS_PER_HOUR } from './constants.ts';
import { fieldInvalid, notAnInteger } from '../api/errors.ts';

export { MAX_UC, SECONDS_PER_HOUR, UC_PER_CREDIT, MIN_TOPUP_UC, MAX_TOPUP_UC, LOW_BALANCE_SECONDS } from './constants.ts';

/**
 * The guard from §2.1.
 *
 * §2.1 runs it at three boundaries: on every money field entering the API, on every
 * argument to `charge()` and `refund()`, and on every money value read out of a database
 * row. The third catches a bad migration before it reaches a user's balance.
 *
 * It does not catch a float that arrived over HTTP. By the time a value is read back out
 * of a row it is already an integer, because PostgreSQL rounded it on the way in (§2.2).
 * `assertIntegerFields` is the defence against that.
 */
export function assertUc(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw notAnInteger(field);
  }
  if (Math.abs(value) > MAX_UC) {
    throw fieldInvalid(field, 'above_maximum', 'exceeds the maximum representable amount', {
      maximum: MAX_UC,
    });
  }
  return value;
}

export function assertNonNegativeUc(value: unknown, field: string): number {
  const amount = assertUc(value, field);
  if (amount < 0) {
    throw fieldInvalid(field, 'below_minimum', 'must not be negative', { min: 0 });
  }
  return amount;
}

export function assertPositiveUc(value: unknown, field: string): number {
  const amount = assertUc(value, field);
  if (amount <= 0) {
    throw fieldInvalid(field, 'below_minimum', 'must be greater than zero', { min: 1 });
  }
  return amount;
}

function assertDenominator(denominator: number, field: string): void {
  if (!Number.isInteger(denominator) || denominator <= 0) {
    throw fieldInvalid(field, 'wrong_type', 'denominator must be a positive integer');
  }
}

/**
 * What the user pays. Rounds down, always.
 *
 * §3: the user never pays a fraction of a micro-credit they did not use.
 */
export function chargeAmount(numerator: number, denominator: number): number {
  assertUc(numerator, 'numerator');
  assertDenominator(denominator, 'denominator');
  return Math.floor(numerator / denominator);
}

/** What the user receives. Rounds up, always, so a refund leaves no fraction behind. */
export function creditAmount(numerator: number, denominator: number): number {
  assertUc(numerator, 'numerator');
  assertDenominator(denominator, 'denominator');
  return Math.ceil(numerator / denominator);
}

/** What we admit a unit cost us. Rounds up, always, so margin is never overstated. */
export function costAmount(numerator: number, denominator: number): number {
  assertUc(numerator, 'numerator');
  assertDenominator(denominator, 'denominator');
  return Math.ceil(numerator / denominator);
}

/* There is deliberately no `roundAmount`. §3: "If someone adds one, that is the bug." */

/**
 * §3.1, the closed form: `owed(S) = floor(rate_uc_per_hour × S / 3600)`.
 *
 * One truncation over the whole elapsed time. `owed(210000, 9)` is 525 uc, which is the
 * figure on the landing page's hero receipt, and `owed(1800000, 4324)` is 2162000, which
 * is the `h100 · 1h 12m 04s` line.
 */
export function owed(rateUcPerHour: number, seconds: number): number {
  assertNonNegativeUc(rateUcPerHour, 'rate_uc_per_hour');
  if (!Number.isInteger(seconds) || seconds < 0) {
    throw fieldInvalid('seconds', 'not_an_integer', 'must be a non-negative integer');
  }
  return chargeAmount(rateUcPerHour * seconds, SECONDS_PER_HOUR);
}

/**
 * §3.1, one tick: cumulative, then difference.
 *
 * Flooring each tick independently favours the user, so no balance goes wrong and no test
 * fails, but the ticks then sum to less than the charge for the whole duration and
 * published totals drift from the ledger by a few micro-credits. Taking the difference of
 * two closed-form amounts makes `Σ tickDeltaUc(...) === owed(total)` exact for any
 * cadence, which is invariant I12.
 */
export function tickDeltaUc(
  rateUcPerHour: number,
  cumulativeSecondsBefore: number,
  cumulativeSecondsAfter: number,
): number {
  if (cumulativeSecondsAfter < cumulativeSecondsBefore) {
    throw fieldInvalid('cumulative_seconds', 'below_minimum', 'a meter never runs backwards');
  }
  return (
    owed(rateUcPerHour, cumulativeSecondsAfter) - owed(rateUcPerHour, cumulativeSecondsBefore)
  );
}

/** Basis points in a whole: a share or a floor of 7,500 is three quarters. */
export const BPS_PER_WHOLE = 10_000;

/**
 * What a community host is owed on a rental's cumulative deposit-funded charge
 * (`docs/marketplace.md` §11.2): `ceil(base × share_bps / 10_000)`.
 *
 * It rounds up because it is a provider cost, and §3 rounds a recorded cost up so that
 * cost is never understated and published margin never overstated. It still never exceeds
 * the charge it comes from: the ceiling of a fraction at most one of an integer base is
 * at most the base.
 */
export function hostShareUc(earningBaseUc: number, shareBps: number): number {
  assertNonNegativeUc(earningBaseUc, 'earning_base_uc');
  if (!Number.isInteger(shareBps) || shareBps < 0 || shareBps > BPS_PER_WHOLE) {
    throw fieldInvalid('share_bps', 'above_maximum', 'a share is 0 to 10,000 basis points', {
      max: BPS_PER_WHOLE,
    });
  }
  return costAmount(earningBaseUc * shareBps, BPS_PER_WHOLE);
}

/**
 * One tick's accrual to the host: cumulative, then difference, exactly as `tickDeltaUc`
 * is, so `Σ hostShareDeltaUc === hostShareUc(total)` for any cadence and nothing drifts.
 * Rounding each tick up separately would overpay the host a micro-credit a tick.
 */
export function hostShareDeltaUc(
  shareBps: number,
  earningBaseBeforeUc: number,
  earningBaseAfterUc: number,
): number {
  if (earningBaseAfterUc < earningBaseBeforeUc) {
    throw fieldInvalid('earning_base_uc', 'below_minimum', 'an earning base never runs backwards');
  }
  return hostShareUc(earningBaseAfterUc, shareBps) - hostShareUc(earningBaseBeforeUc, shareBps);
}

/**
 * Metered seconds, from integer milliseconds.
 *
 * §3.1: "The meter never uses a wall clock difference computed in floating-point
 * seconds."
 */
export function meteredSeconds(answeredAtMs: number, throughAtMs: number): number {
  if (!Number.isInteger(answeredAtMs) || !Number.isInteger(throughAtMs)) {
    throw fieldInvalid('ms', 'not_an_integer', 'timestamps must be integer milliseconds');
  }
  if (throughAtMs <= answeredAtMs) return 0;
  return Math.floor((throughAtMs - answeredAtMs) / 1000);
}

/** §3.2: `quote_uc = price_uc_per_unit × unit_count`. No division, so no truncation. */
export function quoteUc(priceUcPerUnit: number, unitCount: number): number {
  assertNonNegativeUc(priceUcPerUnit, 'price_uc_per_unit');
  if (!Number.isInteger(unitCount) || unitCount < 1) {
    throw fieldInvalid('unit_count', 'below_minimum', 'must be a positive integer', { min: 1 });
  }
  return assertUc(priceUcPerUnit * unitCount, 'quote_uc');
}

/** The UTC hour a receipt belongs to: `YYYY-MM-DDTHH`. §8.1. */
export function hourBucket(iso: string): string {
  return instantOf(iso, 'occurred_at').toISOString().slice(0, 13);
}

/** The UTC date a spend is counted against: `YYYY-MM-DD`. Caps reset at UTC midnight. */
export function utcDate(iso: string): string {
  return instantOf(iso, 'occurred_at').toISOString().slice(0, 10);
}

/** The next UTC midnight after `iso`, which is when a daily cap resets. */
export function nextUtcMidnight(iso: string): string {
  const at = instantOf(iso, 'occurred_at');
  const next = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() + 1, 0, 0, 0, 0),
  );
  return next.toISOString();
}

/** The end of the UTC hour `iso` falls in — when an open receipt becomes `final`. §8.1. */
export function endOfUtcHour(iso: string): string {
  const at = instantOf(iso, 'occurred_at');
  const next = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), at.getUTCHours() + 1, 0, 0, 0),
  );
  return next.toISOString();
}

/** RFC 3339 with milliseconds and `Z`, which is the wire format in §1.2. */
export function toRfc3339(value: string | Date): string {
  return typeof value === 'string' ? instantOf(value, 'timestamp').toISOString() : value.toISOString();
}

export function instantOf(iso: string, field: string): Date {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) {
    throw fieldInvalid(field, 'malformed', 'must be a valid RFC3339 instant');
  }
  return at;
}

/**
 * The field names that hold a quantity, from `spec/data-model.md` §1.3.
 *
 * Deny by name, not by schema (§2.1). A schema-driven check only guards the fields the
 * schema knows about. The naming rule is mechanical, so a check on the name covers fields
 * nobody has written yet.
 */
const INTEGER_SUFFIXES = [
  '_uc',
  '_uc_per_hour',
  '_uc_per_unit',
  '_uc_per_whole_unit',
  '_seconds',
  '_ms',
  '_gb',
  '_count',
  '_bytes',
  '_seq',
  '_decimals',
  '_bits',
  // `spec/data-model.md` §1.3: a share in basis points, a utilisation in thousandths.
  '_bps',
  '_per_mille',
] as const;

const INTEGER_NAMES = new Set([
  'seq',
  // `outputs.bytes` is the one quantity column with a bare name rather than a suffix.
  'bytes',
  'version',
  'block_number',
  'log_index',
  'confirmations',
  'vcpus',
  'chain_id',
  'hours',
  'unit_count',
  'words',
  'limit',
  'leaf_index',
  'leaf_count',
  'priority',
  'width',
  'height',
  'attempt_count',
  'tick_seq',
  'min_memory_gb',
]);

/**
 * The camelCase spellings of the same names.
 *
 * `spec/data-model.md` §1.3's rule is mechanical over column names, which are all
 * snake_case. A camelCase money field such as `rateUcPerHour` can still arrive nested in
 * a request body, from a provider payload or an SDK. Without this, a decimal in such a
 * field would pass the only check there is and, inside `cost_basis`, be stored as a float
 * in a `jsonb` column that charges are recomputed from.
 *
 * The suffix test is therefore also applied to a snake_case rendering of the field, which
 * covers spellings nobody has written yet.
 */
function toSnakeCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

export function isQuantityField(name: string): boolean {
  if (INTEGER_NAMES.has(name)) return true;
  if (INTEGER_SUFFIXES.some((suffix) => name.endsWith(suffix))) return true;

  const snake = toSnakeCase(name);
  if (snake === name) return false;
  if (INTEGER_NAMES.has(snake)) return true;
  return INTEGER_SUFFIXES.some((suffix) => snake.endsWith(suffix));
}

/**
 * Request fields with a quantity's name that the contract types as text: the host agent's
 * `driver.version` and `engine.version` (`HostAgentRegisterRequest` in `spec/openapi.yaml`),
 * software versions such as `550.120`. Without the exemption the numeric-string rule below
 * refuses every GPU driver whose version has two parts, and no such machine can register.
 * A bare `version` is still a quantity everywhere else (a balance's version), so only
 * these exact paths are exempt, and only from the string rule: a decimal number in them is
 * still refused.
 */
const TEXT_PATHS = new Set(['driver.version', 'engine.version']);

/**
 * The first boundary, and the only defence against a non-integer amount in a request.
 * §2.1 and §2.2.
 *
 * Walks a parsed request body and rejects the first quantity field that is not an
 * integer. `src/api/server.ts` mounts it before any route handler runs.
 *
 * A `bigint NOT NULL CHECK (>= 0)` column does not make this redundant. PostgreSQL 16
 * rounds on insert, half away from zero: `2.5` stores `3`, `0.4` stores `0`, and
 * `(-2.5)::bigint` is `-3`. A client sending `"amount_uc": 2.5` would be charged three
 * micro-credits, the direction §3 forbids, and nothing downstream can tell that `3` from
 * one that was always `3`.
 *
 * - It runs before the handler, so a non-integer never reaches business logic.
 * - It rejects and does not coerce. Truncating a client's decimal silently would turn
 *   their bug into a wrong charge.
 * - It descends into nested objects and arrays.
 *
 * @throws WattError `422 validation_failed` with field code `not_an_integer` and the
 *   field's JSON path.
 */
export function assertIntegerFields(body: unknown, path = ''): void {
  if (body === null || typeof body !== 'object') return;

  if (Array.isArray(body)) {
    body.forEach((item, index) => assertIntegerFields(item, `${path}[${index}]`));
    return;
  }

  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    const here = path === '' ? key : `${path}.${key}`;
    if (isQuantityField(key)) {
      if (typeof value === 'number' && !Number.isInteger(value)) {
        throw notAnInteger(here);
      }
      if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) && !TEXT_PATHS.has(here)) {
        // §2: money on the wire is "a JSON number, integer-valued, never a string". A
        // numeric string is refused rather than parsed.
        throw fieldInvalid(here, 'wrong_type', 'must be a JSON number, not a string');
      }
    }
    assertIntegerFields(value, here);
  }
}
