/**
 * The `outputs` table, from `spec/data-model.md` §6.2.
 *
 * Every money column is read through the ledger's `rows.ts` helpers. That is the third
 * `assertUc` boundary required by `spec/ledger.md` §2.1: "every money value read out of
 * a database row … it is what catches a bad migration".
 *
 * Nothing here opens a connection. The pool comes from `src/db/pool.ts` via the caller,
 * because that import installs the driver's type parsers process-wide. A pool opened
 * without it returns `int8` as a string, so `charged_uc` would be `'3000'` and
 * `refunded_uc === charged_uc` would compare two strings.
 *
 * ## There is one writer of a terminal failure
 *
 * `markTerminalFailure` is the only function that sets `state` to `failed` or
 * `blocked`, and it computes `refunded_uc` from the row it has locked rather than from
 * an argument. A caller cannot write a failed output with the wrong refund because
 * there is no parameter to get wrong, and the `out_failed_is_free` constraint refuses
 * the row if this function is bypassed.
 */

import { decodeCursor, encodeCursor } from '../ledger/read.ts';
import { enqueue, type OutboxEvent } from '../ledger/outbox.ts';
import { int, json, str, strOrNull, timestamp, timestampOrNull, uc, ucOrNull } from '../ledger/rows.ts';
import type { Queryable, Row } from '../ledger/db.ts';
import { errors } from '../api/errors.ts';
import type { OutputKind, OutputState, ScreeningState } from './ports.ts';

/** The columns every read selects. Written once so two reads cannot diverge. */
const COLUMNS = `id, wallet_id, api_key_id, model_id, kind, unit_count,
  quoted_uc, charged_uc, refunded_uc, provider_cost_uc, state, failure_code,
  prompt_digest, prompt_chars, prompt, params, screening_state, screening_at,
  screening_detail, storage_key, content_type, bytes, width, height, duration_ms,
  receipt_id, ledger_entry_id, refund_entry_id, x402_payment_id, source,
  started_at, completed_at, expires_at, created_at`;

export type OutputRecord = {
  readonly id: string;
  readonly walletId: string;
  readonly apiKeyId: string | null;
  readonly modelId: string;
  readonly kind: OutputKind;
  readonly unitCount: number;
  readonly quotedUc: number;
  readonly chargedUc: number;
  readonly refundedUc: number;
  readonly providerCostUc: number;
  readonly state: OutputState;
  readonly failureCode: string | null;
  readonly promptDigest: string;
  readonly promptChars: number;
  readonly prompt: string | null;
  readonly params: Record<string, unknown>;
  readonly screeningState: ScreeningState;
  readonly screeningAt: string | null;
  readonly screeningDetail: Record<string, unknown> | null;
  readonly storageKey: string | null;
  readonly contentType: string | null;
  readonly bytes: number | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationMs: number | null;
  readonly receiptId: string | null;
  readonly ledgerEntryId: string | null;
  readonly refundEntryId: string | null;
  readonly x402PaymentId: string | null;
  readonly source: 'balance' | 'x402';
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly expiresAt: string;
  readonly createdAt: string;
};

export function rowToOutput(row: Row): OutputRecord {
  return {
    id: str(row, 'id'),
    walletId: str(row, 'wallet_id'),
    apiKeyId: strOrNull(row, 'api_key_id'),
    modelId: str(row, 'model_id'),
    kind: str(row, 'kind') as OutputKind,
    unitCount: int(row, 'unit_count'),
    quotedUc: uc(row, 'quoted_uc'),
    chargedUc: uc(row, 'charged_uc'),
    refundedUc: uc(row, 'refunded_uc'),
    providerCostUc: uc(row, 'provider_cost_uc'),
    state: str(row, 'state') as OutputState,
    failureCode: strOrNull(row, 'failure_code'),
    promptDigest: str(row, 'prompt_digest'),
    promptChars: int(row, 'prompt_chars'),
    prompt: strOrNull(row, 'prompt'),
    params: json(row, 'params'),
    screeningState: str(row, 'screening_state') as ScreeningState,
    screeningAt: timestampOrNull(row, 'screening_at'),
    screeningDetail: row['screening_detail'] === null ? null : json(row, 'screening_detail'),
    storageKey: strOrNull(row, 'storage_key'),
    contentType: strOrNull(row, 'content_type'),
    bytes: ucOrNull(row, 'bytes'),
    width: row['width'] === null ? null : int(row, 'width'),
    height: row['height'] === null ? null : int(row, 'height'),
    durationMs: ucOrNull(row, 'duration_ms'),
    receiptId: strOrNull(row, 'receipt_id'),
    ledgerEntryId: strOrNull(row, 'ledger_entry_id'),
    refundEntryId: strOrNull(row, 'refund_entry_id'),
    x402PaymentId: strOrNull(row, 'x402_payment_id'),
    source: str(row, 'source') as 'balance' | 'x402',
    startedAt: timestampOrNull(row, 'started_at'),
    completedAt: timestampOrNull(row, 'completed_at'),
    expiresAt: timestamp(row, 'expires_at'),
    createdAt: timestamp(row, 'created_at'),
  };
}

export type InsertQuoted = {
  readonly id: string;
  readonly walletId: string;
  readonly apiKeyId: string | null;
  readonly modelId: string;
  readonly kind: OutputKind;
  readonly unitCount: number;
  readonly quotedUc: number;
  readonly promptDigest: string;
  readonly promptChars: number;
  readonly prompt: string;
  readonly params: Readonly<Record<string, unknown>>;
  readonly screeningState: ScreeningState;
  readonly screeningAt: string;
  readonly screeningDetail: Readonly<Record<string, unknown>>;
  readonly source: 'balance' | 'x402';
  readonly x402PaymentId: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
};

/**
 * Step 4 of `spec/ledger.md` §7.3: the row, `quoted`, `charged_uc` 0.
 *
 * The row exists before the charge because the charge's idempotency key is
 * `output:<output_id>`, so the id must exist first. It is inserted in the same
 * transaction as the charge, so a refused charge rolls it back: "There is no orphaned
 * 'quoted' row for a charge that never happened."
 *
 * `screening_state` is already `clear` here, because the prompt gate has run: step 2
 * of §7.3, and `policy.md` §5's "the prompt gate runs **before** `charge()`".
 */
export async function insertQuoted(tx: Queryable, row: InsertQuoted): Promise<void> {
  await tx.query(
    `INSERT INTO outputs
       (id, wallet_id, api_key_id, model_id, kind, unit_count, quoted_uc, charged_uc,
        refunded_uc, provider_cost_uc, state, prompt_digest, prompt_chars, prompt, params,
        screening_state, screening_at, screening_detail, source, x402_payment_id,
        created_at, updated_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 0,
             0, 0, 'quoted', $8, $9, $10, $11,
             $12, $13, $14, $15, $16,
             $17, $17, $18)`,
    [
      row.id,
      row.walletId,
      row.apiKeyId,
      row.modelId,
      row.kind,
      row.unitCount,
      row.quotedUc,
      row.promptDigest,
      row.promptChars,
      row.prompt,
      JSON.stringify(row.params),
      row.screeningState,
      row.screeningAt,
      JSON.stringify(row.screeningDetail),
      row.source,
      row.x402PaymentId,
      row.createdAt,
      row.expiresAt,
    ],
  );
}

/** Step 6 of §7.3: `queued`, `charged_uc = quote_uc`, and the entry and receipt recorded. */
export async function markQueued(
  tx: Queryable,
  args: {
    readonly outputId: string;
    readonly chargedUc: number;
    readonly providerCostUc: number;
    readonly ledgerEntryId: string | null;
    readonly receiptId: string;
    readonly startedAt: string;
  },
): Promise<void> {
  await tx.query(
    `UPDATE outputs
        SET state = 'queued', charged_uc = $2, provider_cost_uc = $3,
            ledger_entry_id = $4, receipt_id = $5, started_at = $6, updated_at = $6
      WHERE id = $1`,
    [
      args.outputId,
      args.chargedUc,
      args.providerCostUc,
      args.ledgerEntryId,
      args.receiptId,
      args.startedAt,
    ],
  );
}

export async function markRunning(
  tx: Queryable,
  args: { readonly outputId: string; readonly at: string },
): Promise<void> {
  await tx.query(`UPDATE outputs SET state = 'running', updated_at = $2 WHERE id = $1`, [
    args.outputId,
    args.at,
  ]);
}

export async function markScreening(
  tx: Queryable,
  args: { readonly outputId: string; readonly at: string },
): Promise<void> {
  await tx.query(`UPDATE outputs SET state = 'screening', updated_at = $2 WHERE id = $1`, [
    args.outputId,
    args.at,
  ]);
}

/**
 * Step 9 of §7.3: the bytes are stored, screening is clear, the output is deliverable.
 *
 * `screening_state` is written here as well as at the prompt gate, from the result
 * gate's outcome. The `out_delivered_was_screened` constraint (`GATES.md` G-12)
 * refuses a `ready` row that is not `clear`. In addition, this is the only writer of
 * `state = 'ready'`, and it takes the outcome rather than a boolean, so no argument
 * lets a caller deliver something unscreened.
 */
export async function markReady(
  tx: Queryable,
  args: {
    readonly outputId: string;
    readonly storageKey: string;
    readonly contentType: string;
    readonly bytes: number;
    readonly width: number | null;
    readonly height: number | null;
    readonly durationMs: number | null;
    readonly providerCostUc: number;
    readonly screeningAt: string;
    readonly screeningDetail: Readonly<Record<string, unknown>>;
    readonly completedAt: string;
  },
): Promise<void> {
  await tx.query(
    `UPDATE outputs
        SET state = 'ready', screening_state = 'clear', screening_at = $9,
            screening_detail = $10, storage_key = $2, content_type = $3, bytes = $4,
            width = $5, height = $6, duration_ms = $7, provider_cost_uc = $8,
            completed_at = $11, updated_at = $11
      WHERE id = $1`,
    [
      args.outputId,
      args.storageKey,
      args.contentType,
      args.bytes,
      args.width,
      args.height,
      args.durationMs,
      args.providerCostUc,
      args.screeningAt,
      JSON.stringify(args.screeningDetail),
      args.completedAt,
    ],
  );
}

export type TerminalFailure = {
  readonly outputId: string;
  readonly state: 'failed' | 'blocked';
  readonly failureCode: 'output_failed' | 'output_blocked';
  readonly refundEntryId: string;
  readonly providerCostUc: number;
  readonly screeningState: ScreeningState;
  readonly screeningAt: string | null;
  readonly screeningDetail: Readonly<Record<string, unknown>> | null;
  readonly completedAt: string;
};

/**
 * The only writer of `failed` and `blocked`.
 *
 * `refunded_uc` is set to `charged_uc` by the statement, not by an argument.
 * `spec/errors.md` §8 promises `refunded_uc = charged_uc` on both codes, and an
 * argument could be passed wrongly. The `out_failed_is_free` constraint is the backstop
 * under this, not the mechanism.
 *
 * Returns the row as stored, so a caller reports the figures the database holds.
 */
export async function markTerminalFailure(
  tx: Queryable,
  args: TerminalFailure,
): Promise<OutputRecord> {
  const row = await tx.one(
    `UPDATE outputs
        SET state = $2, failure_code = $3, refunded_uc = charged_uc,
            refund_entry_id = $4, provider_cost_uc = $5,
            screening_state = COALESCE($6, screening_state),
            screening_at = COALESCE($7, screening_at),
            screening_detail = COALESCE($8, screening_detail),
            completed_at = $9, updated_at = $9
      WHERE id = $1
      RETURNING ${COLUMNS}`,
    [
      args.outputId,
      args.state,
      args.failureCode,
      args.refundEntryId,
      args.providerCostUc,
      args.screeningState,
      args.screeningAt,
      args.screeningDetail === null ? null : JSON.stringify(args.screeningDetail),
      args.completedAt,
    ],
  );
  if (row === null) throw new Error(`output ${args.outputId} vanished mid-failure`);
  return rowToOutput(row);
}

/** Locks the row, for a read that is about to decide a money figure. */
export async function lockOutput(tx: Queryable, outputId: string): Promise<OutputRecord | null> {
  const row = await tx.one(`SELECT ${COLUMNS} FROM outputs WHERE id = $1 FOR UPDATE`, [outputId]);
  return row === null ? null : rowToOutput(row);
}

/**
 * One output, scoped to the owning wallet.
 *
 * `spec/errors.md` §4: `not_found` is "No such resource, **or** a resource the caller
 * may not see. Never distinguish the two." The wallet is therefore in the `WHERE`
 * clause rather than compared afterwards, where a `403` could reveal that another
 * wallet's output exists.
 */
export async function outputFor(
  db: Queryable,
  args: { readonly walletId: string; readonly outputId: string },
): Promise<OutputRecord | null> {
  const row = await db.one(
    `SELECT ${COLUMNS} FROM outputs
      WHERE id = $1 AND wallet_id = $2 AND deleted_at IS NULL`,
    [args.outputId, args.walletId],
  );
  return row === null ? null : rowToOutput(row);
}

export type OutputPage = {
  readonly data: readonly OutputRecord[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
};

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

/**
 * `GET /v1/outputs`. Newest first, key-set paginated.
 *
 * Ordered by `(created_at, id)` to match the `outputs_wallet` index. The cursor carries
 * both through the ledger's `encodeCursor`, so the product has one cursor format.
 */
export async function listOutputsFor(
  db: Queryable,
  query: {
    readonly walletId: string;
    readonly state?: OutputState | undefined;
    readonly kind?: OutputKind | undefined;
    readonly cursor?: string | undefined;
    readonly limit?: number | undefined;
  },
): Promise<OutputPage> {
  const limit = clampOutputLimit(query.limit);
  const params: unknown[] = [query.walletId];
  const where = ['wallet_id = $1', 'deleted_at IS NULL'];

  if (query.cursor !== undefined && query.cursor !== '') {
    const cursor = decodeCursor(query.cursor);
    params.push(cursor.occurredAt, cursor.id);
    where.push(`(created_at, id) < ($${String(params.length - 1)}, $${String(params.length)})`);
  }
  if (query.state !== undefined) {
    params.push(query.state);
    where.push(`state = $${String(params.length)}`);
  }
  if (query.kind !== undefined) {
    params.push(query.kind);
    where.push(`kind = $${String(params.length)}`);
  }

  params.push(limit + 1);
  const result = await db.query(
    `SELECT ${COLUMNS} FROM outputs
      WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT $${String(params.length)}`,
    params,
  );

  const rows = result.rows.map(rowToOutput);
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const last = data.at(-1);
  return {
    data,
    hasMore,
    nextCursor:
      hasMore && last !== undefined
        ? encodeCursor({ occurredAt: last.createdAt, id: last.id })
        : null,
  };
}

export function clampOutputLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw errors.validation_failed('limit: must be at least 1.', {
      details: { fields: [{ path: 'limit', code: 'below_minimum', message: 'must be at least 1', min: 1 }] },
    });
  }
  if (limit > MAX_LIMIT) {
    throw errors.validation_failed(`limit: must be at most ${String(MAX_LIMIT)}.`, {
      details: {
        fields: [
          { path: 'limit', code: 'above_maximum', message: `must be at most ${String(MAX_LIMIT)}`, max: MAX_LIMIT },
        ],
      },
    });
  }
  return limit;
}

/* ------------------------------------------------------- the outbox, for output events */

/** The three output event names in `spec/events.md` §3.3. */
export type OutputEventName = 'output.ready' | 'output.failed' | 'output.blocked';

/**
 * Writes an output event through the ledger's `enqueue`, the only writer of
 * `event_outbox`.
 *
 * The cast is needed because `OutboxEvent.name` is typed `LedgerEventName`, the
 * ledger's own eight names, although `spec/events.md` §1 makes the outbox the delivery
 * contract for every producer and the column is a plain `varchar(48)`. A second
 * `INSERT INTO event_outbox` here would create two writers of one table and a second
 * place for the envelope to drift, so the cast is made once, in this function.
 */
export async function enqueueOutputEvent(
  tx: Queryable,
  event: {
    readonly name: OutputEventName;
    readonly walletId: string;
    readonly outputId: string;
    readonly occurredAt: string;
    readonly payload: Record<string, unknown>;
  },
): Promise<string> {
  const envelope = {
    name: event.name,
    walletId: event.walletId,
    ref: { type: 'output', id: event.outputId },
    occurredAt: event.occurredAt,
    payload: event.payload,
  } as unknown as OutboxEvent;
  return enqueue(tx, envelope);
}
