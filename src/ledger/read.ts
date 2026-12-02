/**
 * Reads: the balance, and a wallet's own ledger lines.
 *
 * Behind `GET /v1/balance` and `GET /v1/ledger`. Both are read-only and neither takes a
 * lock. A balance read that queued behind a charge would slow the dashboard's live meter;
 * a read a few milliseconds stale is preferable, and `version` lets the client tell.
 *
 * Every money column comes out through `rows.ts`, the third `assertUc` boundary (§2.1),
 * which is invariant I14 at the point a user would otherwise see a wrong number.
 */

import { type Queryable } from './db.ts';
import { int, json, str, strOrNull, timestamp, uc } from './rows.ts';
import { errors, fieldInvalid } from '../api/errors.ts';
import type { BalanceSnapshot, Direction, LedgerEntryView, ProductLine, RefType } from './types.ts';

/**
 * The balance. `GET /v1/balance`.
 *
 * `available_uc` is `balance_uc − held_uc` and is what can be spent right now.
 * `granted_uc` is `balance_uc − refundable_uc`: credit that was granted and never leaves.
 *
 * `granted_uc` is derived, not stored. `spec/data-model.md` §3.1 lists `balance_uc`,
 * `held_uc` and `refundable_uc` on `balances`, and `openapi.yaml`'s `Balance` schema
 * requires `granted_uc`. Deriving it means it cannot drift from the other two.
 */
export async function balanceOf(db: Queryable, walletId: string): Promise<BalanceSnapshot> {
  const row = await db.one(
    `SELECT wallet_id, balance_uc, held_uc, refundable_uc,
            lifetime_charged_uc, lifetime_credited_uc, version, updated_at
       FROM balances
      WHERE wallet_id = $1`,
    [walletId],
  );

  if (row === null) {
    // A wallet that has never had a money event has no `balances` row. The wallet
    // exists, so the answer is a zero balance rather than a 404. `charge()` creates the
    // row on first use.
    return {
      walletId,
      balanceUc: 0,
      heldUc: 0,
      availableUc: 0,
      refundableUc: 0,
      grantedUc: 0,
      lifetimeChargedUc: 0,
      lifetimeCreditedUc: 0,
      version: 0,
      updatedAt: new Date(0).toISOString(),
    };
  }

  const balanceUc = uc(row, 'balance_uc');
  const heldUc = uc(row, 'held_uc');
  const refundableUc = uc(row, 'refundable_uc');

  return {
    walletId: str(row, 'wallet_id'),
    balanceUc,
    heldUc,
    availableUc: balanceUc - heldUc,
    refundableUc,
    grantedUc: balanceUc - refundableUc,
    lifetimeChargedUc: uc(row, 'lifetime_charged_uc'),
    lifetimeCreditedUc: uc(row, 'lifetime_credited_uc'),
    version: int(row, 'version'),
    updatedAt: timestamp(row, 'updated_at'),
  };
}

export type EntryPage = {
  data: LedgerEntryView[];
  nextCursor: string | null;
  hasMore: boolean;
};

export type ListEntriesQuery = {
  walletId: string;
  cursor?: string | undefined;
  limit?: number | undefined;
  from?: string | undefined;
  to?: string | undefined;
  kind?: string | undefined;
  refId?: string | undefined;
};

const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

/**
 * A wallet's own ledger lines, newest first. `GET /v1/ledger`.
 *
 * Key-set pagination on `(occurred_at DESC, id DESC)`, which matches the index
 * `ledger_entries_wallet_time`. `occurred_at` is caller-supplied (§7), so two entries can
 * share an `occurred_at` and a late tick can land in an earlier hour. The cursor
 * therefore carries both `occurred_at` and `id`, and the comparison is lexicographic over
 * the pair; ordering by `id` alone could make a page skip a row.
 *
 * `cost_basis` is returned on every line. `openapi.yaml` §7: "A user can recompute any
 * charge from `cost_basis` alone."
 */
export async function listEntries(db: Queryable, query: ListEntriesQuery): Promise<EntryPage> {
  const limit = clampLimit(query.limit);

  const conditions = ['wallet_id = $1'];
  const params: unknown[] = [query.walletId];

  if (query.cursor !== undefined && query.cursor !== '') {
    const cursor = decodeCursor(query.cursor);
    params.push(cursor.occurredAt, cursor.id);
    conditions.push(`(occurred_at, id) < ($${params.length - 1}, $${params.length})`);
  }
  if (query.from !== undefined) {
    params.push(query.from);
    conditions.push(`occurred_at >= $${params.length}`);
  }
  if (query.to !== undefined) {
    params.push(query.to);
    conditions.push(`occurred_at < $${params.length}`);
  }
  if (query.kind !== undefined) {
    params.push(query.kind);
    conditions.push(`kind = $${params.length}`);
  }
  if (query.refId !== undefined) {
    params.push(query.refId);
    conditions.push(`ref_id = $${params.length}`);
  }

  // One more than asked, so `has_more` is known without a second count.
  params.push(limit + 1);

  const result = await db.query(
    `SELECT id, seq, kind, direction, amount_uc, provider_cost_uc, balance_after_uc,
            product_line, source, ref_type, ref_id, receipt_id, api_key_id,
            reverses_entry_id, cost_basis, occurred_at
       FROM ledger_entries
      WHERE ${conditions.join(' AND ')}
      ORDER BY occurred_at DESC, id DESC
      LIMIT $${params.length}`,
    params,
  );

  const rows = result.rows.slice(0, limit);
  const hasMore = result.rows.length > limit;
  const last = rows[rows.length - 1];

  return {
    data: rows.map(toEntryView),
    hasMore,
    nextCursor:
      hasMore && last !== undefined
        ? encodeCursor({ occurredAt: timestamp(last, 'occurred_at'), id: str(last, 'id') })
        : null,
  };
}

function toEntryView(row: Record<string, unknown>): LedgerEntryView {
  return {
    id: str(row, 'id'),
    seq: int(row, 'seq'),
    kind: str(row, 'kind'),
    direction: str(row, 'direction') as Direction,
    amountUc: uc(row, 'amount_uc'),
    providerCostUc: uc(row, 'provider_cost_uc'),
    balanceAfterUc: uc(row, 'balance_after_uc'),
    productLine: strOrNull(row, 'product_line') as ProductLine | null,
    source: str(row, 'source'),
    ref: { type: str(row, 'ref_type') as RefType, id: str(row, 'ref_id') },
    receiptId: str(row, 'receipt_id'),
    apiKeyId: strOrNull(row, 'api_key_id'),
    reversesEntryId: strOrNull(row, 'reverses_entry_id'),
    costBasis: json(row, 'cost_basis'),
    occurredAt: timestamp(row, 'occurred_at'),
  };
}

export function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw fieldInvalid('limit', 'below_minimum', 'must be at least 1', { min: 1 });
  }
  if (limit > MAX_LIMIT) {
    throw fieldInvalid('limit', 'above_maximum', `must be at most ${MAX_LIMIT}`, { max: MAX_LIMIT });
  }
  return limit;
}

/** The cursor is opaque to a client and carries the pair the ordering needs. */
export function encodeCursor(cursor: { occurredAt: string; id: string }): string {
  return Buffer.from(`${cursor.occurredAt}|${cursor.id}`, 'utf8').toString('base64url');
}

export function decodeCursor(value: string): { occurredAt: string; id: string } {
  const decoded = Buffer.from(value, 'base64url').toString('utf8');
  const separator = decoded.lastIndexOf('|');
  if (separator === -1) {
    throw fieldInvalid('cursor', 'malformed', 'not a cursor from a previous page');
  }
  const occurredAt = decoded.slice(0, separator);
  const id = decoded.slice(separator + 1);
  if (Number.isNaN(Date.parse(occurredAt)) || id === '') {
    throw fieldInvalid('cursor', 'malformed', 'not a cursor from a previous page');
  }
  return { occurredAt, id };
}

/** One receipt, for `GET /v1/receipts/{id}`. Scoped to the owning wallet. */
export async function receiptOf(
  db: Queryable,
  args: { walletId: string; receiptId: string },
): Promise<Record<string, unknown>> {
  const row = await db.one(
    `SELECT id, wallet_id, kind, ref_type, ref_id, hour, amount_uc, provider_cost_uc,
            entry_count, direction, state, line, leaf_hash, seal_hour, leaf_index,
            opened_at, finalized_at, sealed_at
       FROM receipts
      WHERE id = $1`,
    [args.receiptId],
  );
  // §4 of errors.md: "No such resource, or a resource the caller may not see. Never
  // distinguish the two."
  if (row === null || str(row, 'wallet_id') !== args.walletId) {
    throw errors.not_found('No such receipt.');
  }
  return toReceiptView(row);
}

export type ReceiptPage = {
  data: Record<string, unknown>[];
  nextCursor: string | null;
  hasMore: boolean;
};

/** A wallet's receipts, newest first. `GET /v1/receipts`. */
export async function listReceipts(
  db: Queryable,
  query: {
    walletId: string;
    cursor?: string | undefined;
    limit?: number | undefined;
    from?: string | undefined;
    to?: string | undefined;
    kind?: string | undefined;
    refId?: string | undefined;
  },
): Promise<ReceiptPage> {
  const limit = clampLimit(query.limit);
  const conditions = ['wallet_id = $1'];
  const params: unknown[] = [query.walletId];

  if (query.cursor !== undefined && query.cursor !== '') {
    const cursor = decodeCursor(query.cursor);
    params.push(cursor.occurredAt, cursor.id);
    conditions.push(`(opened_at, id) < ($${params.length - 1}, $${params.length})`);
  }
  if (query.from !== undefined) {
    params.push(query.from);
    conditions.push(`opened_at >= $${params.length}`);
  }
  if (query.to !== undefined) {
    params.push(query.to);
    conditions.push(`opened_at < $${params.length}`);
  }
  if (query.kind !== undefined) {
    params.push(query.kind);
    conditions.push(`kind = $${params.length}`);
  }
  if (query.refId !== undefined) {
    params.push(query.refId);
    conditions.push(`ref_id = $${params.length}`);
  }
  params.push(limit + 1);

  const result = await db.query(
    `SELECT id, wallet_id, kind, ref_type, ref_id, hour, amount_uc, provider_cost_uc,
            entry_count, direction, state, line, leaf_hash, seal_hour, leaf_index,
            opened_at, finalized_at, sealed_at
       FROM receipts
      WHERE ${conditions.join(' AND ')}
      ORDER BY opened_at DESC, id DESC
      LIMIT $${params.length}`,
    params,
  );

  const rows = result.rows.slice(0, limit);
  const hasMore = result.rows.length > limit;
  const last = rows[rows.length - 1];

  return {
    data: rows.map(toReceiptView),
    hasMore,
    nextCursor:
      hasMore && last !== undefined
        ? encodeCursor({ occurredAt: timestamp(last, 'opened_at'), id: str(last, 'id') })
        : null,
  };
}

function toReceiptView(row: Record<string, unknown>): Record<string, unknown> {
  return {
    id: str(row, 'id'),
    kind: str(row, 'kind'),
    ref: { type: str(row, 'ref_type'), id: str(row, 'ref_id') },
    hour: str(row, 'hour'),
    amount_uc: uc(row, 'amount_uc'),
    direction: str(row, 'direction'),
    entry_count: int(row, 'entry_count'),
    state: str(row, 'state'),
    line: json(row, 'line'),
    leaf_hash: strOrNull(row, 'leaf_hash'),
    seal_hour: strOrNull(row, 'seal_hour'),
    opened_at: timestamp(row, 'opened_at'),
    finalized_at: nullableTimestamp(row, 'finalized_at'),
    sealed_at: nullableTimestamp(row, 'sealed_at'),
  };
}

function nullableTimestamp(row: Record<string, unknown>, column: string): string | null {
  return row[column] === null || row[column] === undefined ? null : timestamp(row, column);
}
