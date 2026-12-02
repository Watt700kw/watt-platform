/**
 * The 24-hour sweep. `spec/data-model.md` §6.2 and `GATES.md` G-1.
 *
 * §6.2: "`expires_at` is `created_at + 24 hours`. The sweep sets `state = 'expired'`,
 * nulls `prompt`, and deletes the stored object. **The receipt survives** — the money
 * record is permanent, the content is not."
 *
 * ## The legal-hold exception
 *
 * `policy.md` §4.1: Tier 1 material carries a statutory preserve duty, and "deleting it
 * on a 24-hour timer is itself a problem". A held row is therefore skipped. Its prompt
 * stays, and the bytes are already in the quarantine store, which `create.ts` writes
 * before returning the refusal.
 *
 * The hold is read from `screening_detail->>'legal_hold'`. There is no `legal_hold`
 * column; G-1 permits "a `legal_hold` column, **or an equivalent**". The equivalent
 * has a known weakness, stated where `create.ts` writes it: a `jsonb` key is not
 * indexable and could be overwritten by a later `screening_detail` write.
 *
 * ## The delivery path cannot read what this preserves
 *
 * `QuarantineStore` declares `preserve` and no reader, so "nothing in the delivery path
 * can read the quarantine store" is a property of the interface rather than a
 * convention.
 */

import type { Pool, Queryable } from '../ledger/db.ts';
import { transaction } from '../ledger/db.ts';
import type { ObjectStore } from './ports.ts';
import { rowToOutput, type OutputRecord } from './db.ts';

export type SweepReport = {
  /** Rows moved to `expired`: prompt nulled, object deleted. */
  readonly expired: readonly string[];
  /** Rows left alone because of a legal hold. */
  readonly held: readonly string[];
  /** Objects actually removed from the store. */
  readonly objectsDeleted: number;
};

/** The predicate, in SQL, in one place. */
const LEGAL_HOLD = `COALESCE(screening_detail->>'legal_hold', 'false') = 'true'`;

/**
 * Finds the rows that are due and acts on them.
 *
 * Not restricted to `state = 'ready'`. The `outputs_expiry` index covers only `ready`,
 * the common case, but a `blocked` row carries a prompt too, and the rule in §6.2
 * concerns the content rather than whether it was delivered. A `blocked` Tier 1 row is
 * the one that must survive, and a sweep that read only `ready` would never examine
 * it.
 */
export async function sweepExpiredOutputs(
  pool: Pool,
  store: ObjectStore,
  args: { readonly nowIso: string; readonly limit?: number },
): Promise<SweepReport> {
  const limit = args.limit ?? 500;
  const due = await findDue(pool, { nowIso: args.nowIso, limit });

  const expired: string[] = [];
  const held: string[] = [];
  let objectsDeleted = 0;

  for (const output of due) {
    if (isHeld(output)) {
      held.push(output.id);
      continue;
    }

    /* The object first, then the row.
     *
     * A crash after the row says `expired` but before the object is deleted would leave
     * bytes that no later sweep finds, because the sweep reads only rows that are not
     * yet `expired`. Deleting the object first leaves at worst a `ready` row whose
     * object is missing, which `readOutputFile` reports as an internal error rather
     * than a 404. */
    if (output.storageKey !== null) {
      const removed = await store.delete(output.storageKey);
      if (removed) objectsDeleted += 1;
    }

    await transaction(pool, (tx) => expireRow(tx, { outputId: output.id, at: args.nowIso }));
    expired.push(output.id);
  }

  return { expired, held, objectsDeleted };
}

export function isHeld(output: OutputRecord): boolean {
  return output.screeningDetail?.['legal_hold'] === true;
}

async function findDue(
  db: Queryable,
  args: { nowIso: string; limit: number },
): Promise<OutputRecord[]> {
  const result = await db.query(
    `SELECT id, wallet_id, api_key_id, model_id, kind, unit_count,
            quoted_uc, charged_uc, refunded_uc, provider_cost_uc, state, failure_code,
            prompt_digest, prompt_chars, prompt, params, screening_state, screening_at,
            screening_detail, storage_key, content_type, bytes, width, height, duration_ms,
            receipt_id, ledger_entry_id, refund_entry_id, x402_payment_id, source,
            started_at, completed_at, expires_at, created_at
       FROM outputs
      WHERE expires_at <= $1
        AND state NOT IN ('expired', 'deleted')
        AND deleted_at IS NULL
      ORDER BY expires_at
      LIMIT $2`,
    [args.nowIso, args.limit],
  );
  return result.rows.map(rowToOutput);
}

/**
 * One row, expired.
 *
 * The money columns are untouched: `charged_uc`, `refunded_uc`, `receipt_id` and
 * `ledger_entry_id` all stay, which is what "the receipt survives" means. The `WHERE`
 * clause repeats the hold predicate, so this statement cannot expire a held row even
 * if it is called directly. The check and the write are one statement.
 */
async function expireRow(
  tx: Queryable,
  args: { outputId: string; at: string },
): Promise<void> {
  await tx.query(
    `UPDATE outputs
        SET state = 'expired', prompt = NULL, storage_key = NULL, updated_at = $2
      WHERE id = $1
        AND NOT (${LEGAL_HOLD})`,
    [args.outputId, args.at],
  );
}
