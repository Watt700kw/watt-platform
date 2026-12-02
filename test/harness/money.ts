/**
 * Reference implementation of `spec/ledger.md` §2 and §3.
 *
 * This is spec written as code, not an implementation of the ledger. There is no
 * balance here, no database, no transaction. It exists so that:
 *
 *   1. the truncation rules are executable and therefore testable;
 *   2. `src/ledger` has something to agree with rather than something to interpret;
 *   3. other modules can compute an expected amount in a test without importing the
 *      ledger.
 *
 * The ledger may import these or re-implement them. If it re-implements them, a property
 * test in `src/ledger` must assert the two agree on random inputs.
 */

/** `Number.MAX_SAFE_INTEGER` micro-credits is about $9.007 billion. */
export const MAX_UC = Number.MAX_SAFE_INTEGER;

/** One credit is one US dollar. */
export const UC_PER_CREDIT = 1_000_000;

export const SECONDS_PER_HOUR = 3600;

/** $5, the minimum top-up. */
export const MIN_TOPUP_UC = 5_000_000;

/** $1,000, the maximum top-up and the maximum daily spend cap. */
export const MAX_TOPUP_UC = 1_000_000_000;

/** Ten minutes. The low-balance warning threshold, in seconds of runway. */
export const LOW_BALANCE_SECONDS = 600;

export class MoneyError extends Error {
  readonly field: string;
  readonly code: string;
  constructor(code: string, field: string, message: string) {
    super(message);
    this.name = 'MoneyError';
    this.code = code;
    this.field = field;
  }
}

/**
 * The guard from `spec/ledger.md` §2.1. Runs at three boundaries: the API edge, the
 * arguments of `charge()`/`refund()`, and every money value read out of a row.
 *
 * The third is the one that catches a bad migration, which is why it is not optional.
 */
export function assertUc(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new MoneyError('not_an_integer', field, `${field} must be an integer number of micro-credits`);
  }
  if (Math.abs(value) > MAX_UC) {
    throw new MoneyError('above_maximum', field, `${field} exceeds the maximum representable amount`);
  }
  return value;
}

export function assertNonNegativeUc(value: unknown, field: string): number {
  const v = assertUc(value, field);
  if (v < 0) {
    throw new MoneyError('below_minimum', field, `${field} must not be negative`);
  }
  return v;
}

function assertPositiveDenominator(denominator: number, field: string): void {
  if (!Number.isInteger(denominator) || denominator <= 0) {
    throw new MoneyError('wrong_type', field, 'denominator must be a positive integer');
  }
}

/**
 * What the user pays. **Rounds down, always.**
 *
 * `spec/ledger.md` §3: truncation at the last micro-credit, always in the user's favour.
 */
export function chargeAmount(numerator: number, denominator: number): number {
  assertUc(numerator, 'numerator');
  assertPositiveDenominator(denominator, 'denominator');
  return Math.floor(numerator / denominator);
}

/** What the user receives. **Rounds up, always.** */
export function creditAmount(numerator: number, denominator: number): number {
  assertUc(numerator, 'numerator');
  assertPositiveDenominator(denominator, 'denominator');
  return Math.ceil(numerator / denominator);
}

/** What we admit a unit cost us. **Rounds up, always**, so margin is never overstated. */
export function costAmount(numerator: number, denominator: number): number {
  assertUc(numerator, 'numerator');
  assertPositiveDenominator(denominator, 'denominator');
  return Math.ceil(numerator / denominator);
}

/* There is deliberately no `roundAmount`. If one appears, that is the bug. */

/**
 * The closed form from `spec/ledger.md` §3.1:
 *
 *     owed(S) = floor(rate_uc_per_hour * S / 3600)
 *
 * One truncation, over the whole elapsed time. `owed(9)` at `$0.21/hour` is 525 uc,
 * which is the figure printed on the landing page's hero receipt.
 */
export function owed(rateUcPerHour: number, seconds: number): number {
  // camelCase parameter, snake_case field name in the error, per the category rule in
  // spec/ledger.md §2.1: the parameter never leaves the process, and the string does — it
  // is what a caller sees in a 422 and must match the field they sent.
  assertNonNegativeUc(rateUcPerHour, 'rate_uc_per_hour');
  if (!Number.isInteger(seconds) || seconds < 0) {
    throw new MoneyError('not_an_integer', 'seconds', 'seconds must be a non-negative integer');
  }
  return chargeAmount(rateUcPerHour * seconds, SECONDS_PER_HOUR);
}

/**
 * One meter tick's charge: cumulative, then difference.
 *
 * Flooring each tick independently would lose up to one micro-credit per tick. That is
 * in the user's favour and therefore safe, but it makes the sum of the ticks disagree
 * with `owed(total)` and breaks reconciliation of the public books. Taking the
 * difference of two closed-form amounts makes `Σ tickDeltaUc(...) === owed(total)`
 * exactly, for any tick cadence.
 */
export function tickDeltaUc(
  rateUcPerHour: number,
  cumulativeSecondsBefore: number,
  cumulativeSecondsAfter: number,
): number {
  if (cumulativeSecondsAfter < cumulativeSecondsBefore) {
    throw new MoneyError('below_minimum', 'cumulative_seconds', 'a meter never runs backwards');
  }
  return owed(rateUcPerHour, cumulativeSecondsAfter) - owed(rateUcPerHour, cumulativeSecondsBefore);
}

/**
 * Metered seconds between two instants, from integer milliseconds.
 *
 * Never a difference of floating-point seconds.
 */
export function meteredSeconds(answeredAtMs: number, throughAtMs: number): number {
  if (!Number.isInteger(answeredAtMs) || !Number.isInteger(throughAtMs)) {
    throw new MoneyError('not_an_integer', 'ms', 'timestamps must be integer milliseconds');
  }
  if (throughAtMs <= answeredAtMs) return 0;
  return Math.floor((throughAtMs - answeredAtMs) / 1000);
}

/** An output's quote: `price_uc_per_unit * unit_count`. No division, so no truncation. */
export function quoteUc(priceUcPerUnit: number, unitCount: number): number {
  assertNonNegativeUc(priceUcPerUnit, 'price_uc_per_unit');
  if (!Number.isInteger(unitCount) || unitCount < 1) {
    throw new MoneyError('below_minimum', 'unit_count', 'unit_count must be a positive integer');
  }
  return assertUc(priceUcPerUnit * unitCount, 'quote_uc');
}

/**
 * Units of work for a voice request. Rounds **up**: a 101-word request really is two
 * hundred-word units. This is a count, not a money amount, which is why it is the one
 * thing in this file that rounds up against the user, and why the price is shown on the
 * button before the press.
 */
export function voiceUnitCount(words: number): number {
  if (!Number.isInteger(words) || words < 1) {
    throw new MoneyError('below_minimum', 'words', 'words must be a positive integer');
  }
  return Math.ceil(words / 100);
}

/**
 * Credits for an on-chain deposit. Rounds **up**, in the user's favour.
 *
 * `baseUnits` is a decimal string of the asset's smallest unit, never a number.
 */
export function creditForDeposit(
  baseUnits: string,
  assetDecimals: number,
  rateUcPerWholeUnit: number,
): number {
  if (!/^[0-9]{1,78}$/.test(baseUnits)) {
    throw new MoneyError('malformed', 'asset_amount', 'asset_amount must be a decimal string of base units');
  }
  if (!Number.isInteger(assetDecimals) || assetDecimals < 0 || assetDecimals > 36) {
    throw new MoneyError('above_maximum', 'asset_decimals', 'asset_decimals must be between 0 and 36');
  }
  assertNonNegativeUc(rateUcPerWholeUnit, 'rate_uc_per_whole_unit');

  // BigInt here and only here: an 18-decimal amount times a rate overflows a double
  // long before it overflows the ledger. The result is narrowed back with assertUc, so
  // an amount too large to represent is an error rather than a silent loss of precision.
  const scale = 10n ** BigInt(assetDecimals);
  const numerator = BigInt(baseUnits) * BigInt(rateUcPerWholeUnit);
  const quotient = numerator / scale;
  const credited = numerator % scale === 0n ? quotient : quotient + 1n; // ceil
  if (credited > BigInt(MAX_UC)) {
    throw new MoneyError('above_maximum', 'credited_uc', 'deposit is larger than the ledger can represent');
  }
  return assertUc(Number(credited), 'credited_uc');
}

/**
 * Margin in integer basis points, truncated toward zero. `null` when nothing was
 * collected.
 *
 * Basis points because a percentage with a decimal point in it is a float waiting to
 * happen, and this number goes on a public page.
 */
export function marginBasisPoints(collectedUc: number, paidOutUc: number): number | null {
  assertUc(collectedUc, 'collected_uc');
  assertUc(paidOutUc, 'paid_out_uc');
  if (collectedUc === 0) return null;
  const kept = collectedUc - paidOutUc;
  const bps = (kept * 10_000) / collectedUc;
  return bps < 0 ? Math.ceil(bps) : Math.floor(bps);
}

/**
 * Display only. `2162000` becomes `"$2.1620"`.
 *
 * String slicing, not division, and it truncates: a balance of 1,999,999 uc shows as
 * `$1.9999`, never `$2.00`. A display must never show a user more money than they have.
 */
export function formatUc(uc: number, dp: 0 | 1 | 2 | 3 | 4 | 5 | 6 = 4): string {
  assertUc(uc, 'uc');
  const sign = uc < 0 ? '-' : '';
  const abs = Math.abs(uc);
  const whole = Math.floor(abs / UC_PER_CREDIT);
  const groups = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  if (dp === 0) return `${sign}$${groups}`;
  const frac = String(abs % UC_PER_CREDIT).padStart(6, '0').slice(0, dp);
  return `${sign}$${groups}.${frac}`;
}

/** The UTC hour bucket a receipt belongs to: `YYYY-MM-DDTHH`. */
export function hourBucket(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    throw new MoneyError('malformed', 'occurred_at', 'occurred_at must be a valid RFC3339 instant');
  }
  return d.toISOString().slice(0, 13);
}

/** The UTC date a spend cap is counted against: `YYYY-MM-DD`. */
export function utcDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    throw new MoneyError('malformed', 'occurred_at', 'occurred_at must be a valid RFC3339 instant');
  }
  return d.toISOString().slice(0, 10);
}

/**
 * Field names that hold a quantity, from `spec/data-model.md` §1.3.
 *
 * Deny by name rather than by schema: a schema-driven check only guards the fields the
 * schema knows about. The naming rule is mechanical, so a check on the name also covers
 * fields added later.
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
 * A camelCase field name as its snake_case equivalent. `rateUcPerHour` → `rate_uc_per_hour`.
 *
 * The edge check must not be defeatable by a rename:
 *
 *     refused    cost_basis.rate_uc_per_hour = 2.5
 *     refused    cost_basis.rateUcPerHour     = 2.5
 *
 * Without this, a decimal in a camelCase field would pass the only defence there is
 * (`spec/ledger.md` §2.2: a `bigint` column does not refuse `2.5`; PostgreSQL rounds it
 * to `3`, silently) and could land in a `jsonb` column that stores it as a float, from
 * which charges are recomputed.
 *
 * The contract spells money fields in snake case everywhere (`spec/ledger.md` §7). This
 * check stays regardless, because a camelCase money field can still arrive from a
 * provider payload or an SDK.
 */
export function snakeCase(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

export function isQuantityField(name: string): boolean {
  for (const spelling of new Set([name, snakeCase(name)])) {
    if (INTEGER_NAMES.has(spelling)) return true;
    if (INTEGER_SUFFIXES.some((suffix) => spelling.endsWith(suffix))) return true;
  }
  return false;
}

/**
 * The first of the three `assertUc` boundaries, per `spec/ledger.md` §2.1.
 *
 * Walks a parsed request body and throws on the first field that holds a quantity and is
 * not an integer. The API mounts this as middleware before any route handler runs, so a
 * money value that reached business logic has already been validated.
 *
 * It rejects rather than coerces: `2.5` is not `2`. A client sending a decimal has a bug,
 * and truncating it silently would turn that bug into a wrong charge.
 *
 * @throws MoneyError with code `not_an_integer` and `field` set to the JSON path.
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
        throw new MoneyError('not_an_integer', here, `${here} must be an integer`);
      }
      if (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value)) {
        // A quantity sent as a string is a client that will send a decimal next.
        throw new MoneyError('wrong_type', here, `${here} must be a JSON number, not a string`);
      }
    }
    assertIntegerFields(value, here);
  }
}
