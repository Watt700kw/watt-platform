/**
 * The money edge for settlement: the integer check, and the truncation reference.
 *
 * ## Why this file imports the harness
 *
 * `test/harness/money.ts` and `test/harness/merkle.ts` are the executable spec: the
 * reference that both the seal writer and `scripts/verify-receipt.ts` are checked
 * against. `scripts/verify-receipt.ts` imports them directly. A second copy of the same
 * arithmetic in `src/payments` would make "check it yourself" depend on a test keeping
 * two implementations in step.
 *
 * So the reference is imported, in exactly two files: this one and
 * `src/receipts/reference.ts`. If the reference moves out of `test/`, two import lines
 * change.
 *
 * ## What this file adds
 *
 * `spec/ledger.md` §2.2:
 *
 * > Measured against PostgreSQL 16, into a `bigint NOT NULL CHECK (amount_uc >= 0)`
 * > column: `INSERT INTO t (amount_uc) VALUES (2.5)` **stores 3**.
 *
 * PostgreSQL rounds half away from zero, silently, upward in magnitude, which is the
 * direction §3 forbids. A `bigint` column is not a defence against a float. The
 * request-edge check is the only defence, and `assertMoneyFields` applies it to every
 * body, every header payload, and every decoded x402 payload, where the amount arrives
 * from an unknown payer.
 */

export {
  MAX_UC,
  UC_PER_CREDIT,
  MIN_TOPUP_UC,
  MAX_TOPUP_UC,
  MoneyError,
  assertUc,
  assertNonNegativeUc,
  chargeAmount,
  creditAmount,
  costAmount,
  quoteUc,
  creditForDeposit,
  formatUc,
  hourBucket,
  utcDate,
  isQuantityField,
  assertIntegerFields,
} from '../../test/harness/money.ts';

import { MoneyError, assertIntegerFields } from '../../test/harness/money.ts';
import { notAnInteger, settlementError, validationFailed } from './errors.ts';

/**
 * Walk a parsed body and refuse any quantity field that is not an integer.
 *
 * Runs before the handler, per `spec/ledger.md` §2.1, and rejects rather than coerces:
 * `2.5` is not `2`. A client sending a decimal has a bug, and truncating it silently
 * would turn that bug into a wrong charge.
 *
 * Deny by name, not by schema. A schema-driven check guards only the fields the schema
 * knows about, and new fields are added before schemas catch up.
 *
 * @param body    the parsed JSON — an object, an array, or a decoded x402 payload
 * @param path    a prefix for the reported JSON path, e.g. `x_payment` for a header
 * @throws SettlementError `422 validation_failed` with field code `not_an_integer`
 */
export function assertMoneyFields(body: unknown, path = ''): void {
  try {
    assertIntegerFields(body, path);
  } catch (error: unknown) {
    if (error instanceof MoneyError) {
      if (error.code === 'not_an_integer') throw notAnInteger(error.field);
      throw validationFailed([
        { path: error.field, code: 'wrong_type', message: 'That field must be a whole number.' },
      ]);
    }
    throw error;
  }
}

/**
 * A money amount from a request, as an integer or not at all.
 *
 * The three-boundary rule in `spec/ledger.md` §2.1 puts one `assertUc` at the API edge,
 * one on the arguments of `charge()`/`refund()`, and one on every money value read out
 * of a row. This is the first. `assertMoneyFields` covers every quantity field by name;
 * this covers the one being read, with a bound on top.
 */
export function readAmountUc(
  value: unknown,
  field: string,
  bounds: { min?: number; max?: number } = {},
): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) throw notAnInteger(field);
  const { min, max } = bounds;
  if (min !== undefined && value < min) {
    throw validationFailed([
      {
        path: field,
        code: 'below_minimum',
        message: 'That is below the minimum.',
        min,
        requested_uc: value,
      },
    ]);
  }
  if (max !== undefined && value > max) {
    throw validationFailed([
      {
        path: field,
        code: 'above_maximum',
        message: 'That is above the maximum.',
        max,
        requested_uc: value,
      },
    ]);
  }
  return value;
}

/**
 * The top-up bounds, as their own codes.
 *
 * `$5` and `$1,000` get `amount_below_minimum` and `amount_above_maximum`, not a
 * generic `validation_failed`, because `spec/errors.md` §6 gives them codes and §1.1
 * rule 2 says never return a generic code when a specific one exists. A wallet UI shows
 * different guidance for "add more" than for "that is too much".
 */
export function assertTopupRange(amountUc: number, min: number, max: number): number {
  if (amountUc < min) {
    throw settlementError('amount_below_minimum', 'The smallest top-up is $5.', {
      minimum_uc: min,
      requested_uc: amountUc,
    });
  }
  if (amountUc > max) {
    throw settlementError('amount_above_maximum', 'The largest top-up is $1,000.', {
      maximum_uc: max,
      requested_uc: amountUc,
    });
  }
  return amountUc;
}
