/**
 * The adapter behind the safety layer's `WalletSanctionsStore` port: a determination,
 * persisted.
 *
 * `wallets.sanctions_status` is read in `payments/guards.ts`, in `auth/sessions.ts` and
 * in the ledger, and defaults to `'unchecked'`. This is its only writer. The screener in
 * `src/safety` holds no database handle, so it persists through this port.
 * `spec/data-model.md` §2.1 defines both columns.
 *
 * ## Beyond the port's contract
 *
 * A determination never goes backwards in time. The screener caches on a TTL and screens
 * `payout` live, so two checks on one wallet can be in flight at once and the slower one
 * can be the older one. Last-write-wins would let a stale `clear` overwrite a fresh
 * `blocked`. The write is guarded on `sanctions_checked_at`, so an older determination
 * is a no-op.
 *
 * Leaving `blocked` is audited. Every other transition confirms or tightens what was
 * known. Going from `blocked` to anything less restrictive re-opens money movement for a
 * wallet that was stopped, and `spec/data-model.md` §9.2 requires privileged changes to
 * be recorded. The actor is `system`, because no human decided it.
 */

import { newId } from '../ledger/ids.ts';
import { toRfc3339 } from '../ledger/money.ts';
import type { Queryable } from '../ledger/db.ts';
import { str } from '../ledger/rows.ts';
import type { SanctionsStatus, WalletSanctionsStore } from '../safety/index.ts';

/** How restrictive each status is. Only a fall in this order is audited. */
const RESTRICTION: Record<SanctionsStatus, number> = {
  unchecked: 0,
  clear: 0,
  flagged: 1,
  blocked: 2,
};

export type RecordSanctionsArgs = {
  walletId: string;
  status: SanctionsStatus;
  checkedAtMs: number;
  matched: readonly string[];
};

/**
 * Writes one determination to `wallets`.
 *
 * `matched` is deliberately not stored. A list name is evidence for a decision, and the
 * evidence lives on the `sanctions_hit` incident the screener opens, where a reviewer
 * reads it alongside the action and the provider reference. On the wallet row it would
 * read as the current state of the wallet rather than the record of one check.
 *
 * Throws when the wallet does not exist. The screener passes a store only when it has a
 * wallet id, so a miss means the id was wrong, and the screener catches and logs it
 * rather than assuming the determination was persisted.
 */
export async function recordWalletSanctions(
  db: Queryable,
  args: RecordSanctionsArgs,
): Promise<{ written: boolean; previous: SanctionsStatus }> {
  if (args.status === 'unchecked') {
    // The screener never sends this status: it means the screen failed, not that
    // something was found about the address. Accepting it would let a vendor outage
    // erase a good `clear`.
    throw new Error('unchecked is not a determination and is never persisted');
  }

  const existing = await db.one('SELECT sanctions_status FROM wallets WHERE id = $1', [
    args.walletId,
  ]);
  if (existing === null) {
    throw new Error(`no wallet ${args.walletId} to record a sanctions determination against`);
  }
  const previous = str(existing, 'sanctions_status') as SanctionsStatus;

  const checkedAt = toRfc3339(new Date(args.checkedAtMs));
  const updated = await db.query(
    `UPDATE wallets
        SET sanctions_status = $2, sanctions_checked_at = $3, updated_at = now()
      WHERE id = $1
        AND (sanctions_checked_at IS NULL OR sanctions_checked_at <= $3)`,
    [args.walletId, args.status, checkedAt],
  );

  const written = (updated.rowCount ?? 0) > 0;
  if (written && RESTRICTION[args.status] < RESTRICTION[previous] && previous === 'blocked') {
    await db.query(
      `INSERT INTO audit_log
         (id, actor_type, actor_id, action, target_type, target_id, before, after, occurred_at)
       VALUES ($1, 'system', 'sanctions', 'wallet.sanctions_cleared', 'wallet', $2, $3, $4, $5)`,
      [
        newId('audit'),
        args.walletId,
        { sanctions_status: previous },
        { sanctions_status: args.status, matched: [...args.matched] },
        checkedAt,
      ],
    );
  }

  return { written, previous };
}

/**
 * The port, bound to a pool.
 *
 * The payments code passes this to the screener. `src/safety` holds no database handle
 * and this file holds no screening logic.
 */
export function walletSanctionsStore(db: Queryable): WalletSanctionsStore {
  return {
    record: async (args) => {
      await recordWalletSanctions(db, args);
    },
  };
}
