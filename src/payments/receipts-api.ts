/**
 * The read side: `/v1/receipts`, `/v1/deposits`, and the public `/v1/public/seals`.
 *
 * Grouped here, not in `src/receipts`, because these are HTTP operations the API mounts,
 * while `src/receipts` is the hashing and sealing domain. `GET /v1/receipts/{id}/proof`
 * is what makes "check it yourself" true, together with `scripts/verify-receipt.ts`.
 *
 * The seals endpoints take no authentication: a seal anyone can check is only useful if
 * anyone can fetch it.
 */

import { settlementError } from './errors.ts';
import type { Caller } from './context.ts';
import type { HandlerResult } from './idempotency.ts';
import { depositView } from './views.ts';
import { assertUc } from './money.ts';
import type { DepositStore } from './ports.ts';
import { buildReceiptProof, sealView, type ProofContext } from '../receipts/proof.ts';
import type { ReceiptRow, SealStore } from '../receipts/ports.ts';

function clampLimit(limit: number | undefined): number {
  return Math.min(Math.max(limit ?? 25, 1), 100);
}

/** `spec/openapi.yaml` `Receipt`. */
export function receiptView(row: ReceiptRow): Record<string, unknown> {
  return {
    id: row.id,
    kind: row.kind,
    ref: { type: row.refType, id: row.refId },
    hour: row.hour,
    amount_uc: assertUc(row.amountUc, 'amount_uc'),
    direction: row.direction,
    entry_count: row.entryCount,
    state: row.state,
    // The canonical record that was hashed. A reader hashes it themselves to get
    // `leaf_hash`, so it is returned verbatim and never re-rendered.
    line: row.line,
    leaf_hash: row.leafHash,
    seal_hour: row.sealHour,
    opened_at: row.openedAt,
    finalized_at: row.finalizedAt,
    sealed_at: row.sealedAt,
  };
}

/**
 * `GET /v1/receipts` and `GET /v1/receipts/{id}` are served by the API layer from the
 * rows `charge()` writes, so that one table has one reader. This file serves the proof,
 * because only the proof needs the seal: the tree, the leaf order and the root on chain.
 */

export function getReceiptProofHandler(ctx: ProofContext) {
  return async function getReceiptProof(caller: Caller, receiptId: string): Promise<HandlerResult> {
    return { status: 200, value: await buildReceiptProof(ctx, receiptId, caller.walletId) };
  };
}

export function listDepositsHandler(ctx: { deposits: DepositStore }) {
  return async function listDeposits(
    caller: Caller,
    query: { limit?: number } = {},
  ): Promise<HandlerResult> {
    const limit = clampLimit(query.limit);
    const rows = await ctx.deposits.listByWallet(caller.walletId, { limit });
    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    return {
      status: 200,
      value: {
        data: data.map(depositView),
        page: {
          next_cursor: hasMore ? (data[data.length - 1]?.id ?? null) : null,
          has_more: hasMore,
        },
      },
    };
  };
}

export function getDepositHandler(ctx: { deposits: DepositStore }) {
  return async function getDeposit(caller: Caller, depositId: string): Promise<HandlerResult> {
    const row = await ctx.deposits.findById(depositId);
    if (row === null || row.walletId !== caller.walletId) {
      throw settlementError('not_found', 'We could not find that deposit.');
    }
    return { status: 200, value: depositView(row) };
  };
}

/** No authentication. A seal anyone can check is only useful if anyone can fetch it. */
export function listSealsHandler(ctx: { seals: SealStore }) {
  return async function listSeals(query: { limit?: number } = {}): Promise<HandlerResult> {
    const limit = clampLimit(query.limit);
    const rows = await ctx.seals.list({ limit });
    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    return {
      status: 200,
      value: {
        data: data.map(sealView),
        page: {
          next_cursor: hasMore ? (data[data.length - 1]?.hour ?? null) : null,
          has_more: hasMore,
        },
      },
    };
  };
}

export function getSealHandler(ctx: { seals: SealStore }) {
  return async function getSeal(hour: string): Promise<HandlerResult> {
    const row = await ctx.seals.findByHour(hour);
    if (row === null) throw settlementError('not_found', 'That hour has not been sealed.');
    return { status: 200, value: sealView(row) };
  };
}
