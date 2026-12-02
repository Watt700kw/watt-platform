/**
 * The composition root for the settlement handlers in `src/payments`: what they need,
 * built from a pool.
 *
 * Four translations live here, and each one is a defect if it is missing.
 *
 * 1. The caller. The payments `Caller` is a projection of the `wallets` row that
 *    `authenticate` has already resolved, so it is built from the credential rather than
 *    read again; two reads of one row could disagree about whether a wallet is frozen.
 *    `address` comes off that row and never from a request body: a payout destination a
 *    caller could name is a payout to anywhere.
 *
 * 2. The error. The handlers throw `SettlementError`, which carries its own `code` and
 *    `status`. `toWattError` maps an unrecognised throw to `internal_error`, so without
 *    this translation a seal that does not exist answers 500 where the taxonomy promises
 *    404. `settlement.test.ts` asserts every `SettlementErrorCode` is in `ERROR_SPECS`
 *    with the same status, so a new one cannot arrive as a 500.
 *
 * 3. The clock. `spec/ledger.md` §7.2 requires that money code reads no clock of its
 *    own, so the settlement context takes one. The server's is here.
 *
 * 4. The incident store. `getReceiptProofHandler` needs `ProofContext`, which is
 *    `readOnlySettlementContext` plus a clock and an incident store. `incidents` is a
 *    table in the core schema, so the adapter is here.
 */

import type { Incident as SafetyIncident, IncidentStore as SafetyIncidentStore } from '../safety/incidents.ts';
import type { Queryable } from '../ledger/db.ts';
import { newId } from '../ledger/ids.ts';
import { toRfc3339 } from '../ledger/money.ts';
import type { Credential } from '../auth/sessions.ts';
import { readOnlySettlementContext } from '../payments/pg/context.ts';
import { SettlementError } from '../payments/errors.ts';
import type { Caller } from '../payments/context.ts';
import type { IncidentDraft, IncidentStore } from '../payments/ports.ts';
import type { ProofContext } from '../receipts/proof.ts';
import { WattError } from './errors.ts';

/** The server's clock. The one place settlement reads the time from. */
export const serverClock = {
  nowMs: (): number => Date.now(),
  nowIso: (): string => toRfc3339(new Date()),
};

/**
 * The payments `Caller`, from the credential `authenticate` resolved.
 *
 * A projection, not a second read.
 */
export function callerOf(credential: Credential): Caller {
  return {
    walletId: credential.walletId,
    address: credential.wallet.address,
    chainId: credential.wallet.chainId,
    credential: credential.type === 'session' ? 'session' : 'api_key',
    status: credential.wallet.status,
    sanctionsStatus: credential.wallet.sanctionsStatus as Caller['sanctionsStatus'],
    frozenAt: credential.wallet.frozenAt,
  };
}

/**
 * The `incidents` table, as the payments port.
 *
 * It opens incidents and does nothing else. A job that repairs what it finds destroys
 * the evidence of how it broke (§11.1), so the row is the output and a human decides.
 */
export function pgIncidentStore(db: Queryable): IncidentStore {
  return {
    open: async (draft: IncidentDraft): Promise<{ id: string }> => {
      const id = newId('incident');
      await db.query(
        `INSERT INTO incidents
           (id, kind, wallet_id, ref_type, ref_id, severity, state, detail, opened_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8)`,
        [
          id,
          draft.kind,
          draft.walletId,
          draft.refType,
          draft.refId,
          draft.severity,
          draft.detail,
          draft.openedAt,
        ],
      );
      return { id };
    },
  };
}

/**
 * The `incidents` table, as the safety port: the one the sanctions screener writes to.
 *
 * This is the Postgres adapter for the interface in `src/safety/incidents.ts`. Without
 * it a sanctions hit on a live deposit would open an incident in memory that nobody
 * could read. Opening is the only write a screen makes; the other operations exist for
 * the reviewer.
 */
export function pgSafetyIncidentStore(db: Queryable): SafetyIncidentStore {
  const rowToIncident = (row: Record<string, unknown>): SafetyIncident => ({
    id: String(row['id']),
    kind: row['kind'] as SafetyIncident['kind'],
    severity: row['severity'] as SafetyIncident['severity'],
    walletId: row['wallet_id'] === null ? null : String(row['wallet_id']),
    refType: row['ref_type'] === null ? null : String(row['ref_type']),
    refId: row['ref_id'] === null ? null : String(row['ref_id']),
    detail: (row['detail'] ?? {}) as Record<string, unknown>,
    state: row['state'] as SafetyIncident['state'],
    openedAt: Date.parse(String(row['opened_at'])),
    closedAt: row['closed_at'] === null ? null : Date.parse(String(row['closed_at'])),
  });
  return {
    open: async (draft, occurredAt) => {
      const id = newId('incident');
      const openedAt = new Date(occurredAt).toISOString();
      await db.query(
        `INSERT INTO incidents
           (id, kind, wallet_id, ref_type, ref_id, severity, state, detail, opened_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8)`,
        [id, draft.kind, draft.walletId, draft.refType, draft.refId, draft.severity, draft.detail, openedAt],
      );
      return { ...draft, id, state: 'open', openedAt: occurredAt, closedAt: null };
    },
    acknowledge: async (id) => {
      await db.query(`UPDATE incidents SET state = 'acknowledged' WHERE id = $1 AND state = 'open'`, [id]);
    },
    close: async (id, occurredAt) => {
      await db.query(`UPDATE incidents SET state = 'closed', closed_at = $2 WHERE id = $1 AND state <> 'closed'`, [
        id,
        new Date(occurredAt).toISOString(),
      ]);
    },
    get: async (id) => {
      const row = await db.one(`SELECT * FROM incidents WHERE id = $1`, [id]);
      return row === null ? null : rowToIncident(row);
    },
    listOpen: async (limit) => {
      const found = await db.query(
        `SELECT * FROM incidents WHERE state = 'open' ORDER BY opened_at, id LIMIT $1`,
        [limit],
      );
      return found.rows.map(rowToIncident);
    },
  };
}

export type SettlementReads = ReturnType<typeof readOnlySettlementContext> & ProofContext;

/**
 * Everything the mounted read routes need. `routes.ts` lists those routes, and
 * `coverage.test.ts` fails when that list is wrong.
 *
 * `readOnlySettlementContext` is a `Pick<SettlementContext, …>`, so mounting a write
 * path against this does not compile.
 */
export function settlementReads(db: Queryable): SettlementReads {
  const reads = readOnlySettlementContext(db);
  return { ...reads, clock: serverClock, incidents: pgIncidentStore(db) };
}

/**
 * A `SettlementError` as a taxonomy error, or null when it is not one.
 *
 * The code passes through unchanged rather than being remapped: the settlement status
 * map and `ERROR_SPECS` already agree on every code, and a translation table would be
 * another place for them to drift.
 */
export function fromSettlementError(error: unknown): WattError | null {
  if (!(error instanceof SettlementError)) return null;
  return new WattError(error.code, error.message, {
    details: error.details,
    retryAfterSeconds: error.retryAfterSeconds,
  });
}
