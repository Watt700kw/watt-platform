/**
 * The third `assertUc` boundary. `spec/ledger.md` §2.1.
 *
 * `assertUc` runs at three boundaries: on every money field entering the API, on every
 * argument to `charge()` and `refund()`, and on every money value read out of a database
 * row. Every read of a money column in `src/ledger` and `src/api` goes through a function
 * in this file, so the third boundary exists in one place.
 *
 * This boundary catches a bad migration, a column that changed type, or a hand-run
 * backfill; invariant I14 is this assertion stated as a property. It does not catch a
 * bad request (§2.2). The request-edge walk in `money.ts` is the only defence against a
 * float arriving over HTTP.
 */

import { assertUc } from './money.ts';
import type { Row } from './db.ts';

/** A money column, asserted. The field name is the column, so an error names it. */
export function uc(row: Row, column: string): number {
  return assertUc(row[column], column);
}

/**
 * A money column that came out of an aggregate.
 *
 * `SUM()` over a `bigint` returns `numeric` in PostgreSQL, because the sum of 64-bit
 * integers can exceed 64 bits. `decode.ts` hands a `numeric` back as a string, so that
 * nothing does floating-point arithmetic on a money value by accident.
 *
 * The ledger needs such sums (invariant I10's total of refunds against a charge is one).
 * This reader asserts the value is an integer within the range §2 allows and refuses
 * anything else. The queries in this directory also cast with `::bigint` so the intent is
 * visible at the call site; `scripts/reconcile.sql` does not, and its `numeric` sums are
 * read through here.
 */
export function ucSum(row: Row, column: string): number {
  const value = row[column];
  if (typeof value === 'string') {
    if (!/^-?\d+$/.test(value)) {
      throw new Error(
        `column ${column} is an aggregate of money and arrived as "${value}", which is not an integer`,
      );
    }
    return assertUc(Number(value), column);
  }
  return assertUc(value, column);
}

/** A money column that may be null, asserted when it is not. */
export function ucOrNull(row: Row, column: string): number | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  return assertUc(value, column);
}

/** A non-money integer column — a count, a sequence, a version. Still an integer. */
export function int(row: Row, column: string): number {
  const value = row[column];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`column ${column} must be an integer and is ${String(value)}`);
  }
  return value;
}

export function str(row: Row, column: string): string {
  const value = row[column];
  if (typeof value !== 'string') {
    throw new Error(`column ${column} must be a string and is ${String(value)}`);
  }
  return value;
}

export function strOrNull(row: Row, column: string): string | null {
  const value = row[column];
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new Error(`column ${column} must be a string or null and is ${String(value)}`);
  }
  return value;
}

export function bool(row: Row, column: string): boolean {
  const value = row[column];
  if (typeof value !== 'boolean') {
    throw new Error(`column ${column} must be a boolean and is ${String(value)}`);
  }
  return value;
}

export function json(row: Row, column: string): Record<string, unknown> {
  const value = row[column];
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`column ${column} must be a json object and is ${String(value)}`);
  }
  return value as Record<string, unknown>;
}

/**
 * A `timestamptz(3)` column, as RFC 3339 with milliseconds and `Z`.
 *
 * `spec/data-model.md` §1.2 fixes that wire format. The connection sets `TimeZone` to
 * UTC and `DateStyle` to ISO, so what arrives is `2026-11-27 14:02:20.118+00` and the
 * conversion is a reformat rather than a timezone calculation.
 *
 * PostgreSQL writes the zone as `+00`, and `new Date('2026-11-27T14:02:20.118+00')` is
 * `Invalid Date`: RFC 3339 wants `+00:00` or `Z`. `toIso` normalises it.
 */
export function timestamp(row: Row, column: string): string {
  return toIso(str(row, column), column);
}

export function timestampOrNull(row: Row, column: string): string | null {
  const value = strOrNull(row, column);
  return value === null ? null : toIso(value, column);
}

export function toIso(value: string, column: string): string {
  const normalised = value
    .replace(' ', 'T')
    // `+00` / `-05` → `+00:00` / `-05:00`.
    .replace(/([+-]\d{2})$/, '$1:00');
  const at = new Date(normalised);
  if (Number.isNaN(at.getTime())) {
    throw new Error(`column ${column} is not a timestamp: ${value}`);
  }
  return at.toISOString();
}

/**
 * Asserts every money column of a row at once.
 *
 * Used where a row is handed on wholesale rather than read field by field — the hourly
 * reconciliation's rows, for instance — so that invariant I14 holds for those too.
 */
export function assertMoneyColumns(row: Row): Row {
  for (const [column, value] of Object.entries(row)) {
    if (!column.endsWith('_uc') || value === null || value === undefined) continue;
    assertUc(value, column);
  }
  return row;
}
