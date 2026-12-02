/**
 * Holds, from `spec/ledger.md` §10.
 *
 * A hold is not a money movement. It writes no entry and no posting, so it does not
 * violate rule 6, that `charge()` and `refund()` are the only paths money moves through.
 * A hold only moves the line between `balance_uc` and what can be spent:
 *
 *     available_uc = balance_uc − held_uc
 *
 * §10: "a machine must not start unless there is enough balance to run it for a useful
 * minimum, and that balance must not be spendable elsewhere while it runs."
 *
 * A hold is never charged. Metering charges against the balance in the ordinary way; the
 * hold only stops that balance being paid out or spent on a second thing in the meantime.
 * No code path here turns a hold into an entry.
 */

import { assertPositiveUc, owed } from './money.ts';
import { newId } from './ids.ts';
import { assertIdempotencyKey } from './idempotency.ts';
import { enqueue } from './outbox.ts';
import { lockBalance, transaction, type Pool, type Queryable } from './db.ts';
import { int, str, uc, ucSum } from './rows.ts';
import { errors, insufficientBalance } from '../api/errors.ts';
import type { HoldRequest, HoldResult, ReleaseHoldResult } from './types.ts';

/**
 * §10, frozen policy: the hold placed on `POST /v1/instances`.
 *
 * `max(60_000, owed(600))` — the greater of $0.06 and ten minutes at the locked rate.
 * Exported so the compute path uses this figure and cannot disagree with it.
 */
export const MINIMUM_INSTANCE_HOLD_UC = 60_000;

export function instanceStartHoldUc(rateUcPerHour: number): number {
  return Math.max(MINIMUM_INSTANCE_HOLD_UC, owed(rateUcPerHour, 600));
}

/**
 * Places a hold. `held_uc += amountUc` if `available_uc >= amountUc`, else
 * `insufficient_balance`.
 *
 * The `balances` row is locked first, as every money path does, so a hold racing a charge
 * cannot both see the same available balance and both succeed. `balances_held_range`
 * (`held_uc >= 0 AND held_uc <= balance_uc`) is the database's half of invariant I2 and
 * would refuse the row even if this check were wrong.
 */
export async function holdInTransaction(tx: Queryable, request: HoldRequest): Promise<HoldResult> {
  assertIdempotencyKey(request.idempotencyKey);
  const amountUc = assertPositiveUc(request.amountUc, 'amount_uc');

  // A hold is idempotent on its subject rather than on an idempotency table row: there is
  // one active hold per (reason, ref). `holds_wallet_active` plus this lookup under the
  // balance lock enforces it, so a second call for the same instance returns the existing
  // hold rather than stacking another on the same balance.
  const balance = await lockBalance(tx, request.walletId);

  const existing = await tx.one(
    `SELECT id, amount_uc FROM holds
      WHERE wallet_id = $1 AND reason = $2 AND ref_type = $3 AND ref_id = $4 AND state = 'active'`,
    [request.walletId, request.reason, request.ref.type, request.ref.id],
  );
  if (existing !== null) {
    return {
      holdId: str(existing, 'id'),
      amountUc: uc(existing, 'amount_uc'),
      heldAfterUc: balance.held_uc,
      availableAfterUc: balance.balance_uc - balance.held_uc,
      replay: true,
    };
  }

  const availableUc = balance.balance_uc - balance.held_uc;
  if (amountUc > availableUc) {
    throw insufficientBalance({
      balanceUc: balance.balance_uc,
      heldUc: balance.held_uc,
      requiredUc: amountUc,
    });
  }

  const holdId = newId('hold');
  await tx.query(
    `INSERT INTO holds (id, wallet_id, amount_uc, reason, ref_type, ref_id, state, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'active', $7)`,
    [holdId, request.walletId, amountUc, request.reason, request.ref.type, request.ref.id, request.expiresAt],
  );

  const heldAfterUc = balance.held_uc + amountUc;
  await tx.query(
    `UPDATE balances SET held_uc = $2, version = version + 1, updated_at = now()
      WHERE wallet_id = $1`,
    [request.walletId, heldAfterUc],
  );

  await enqueue(tx, {
    name: 'balance.changed',
    walletId: request.walletId,
    ref: { type: 'wallet', id: request.walletId },
    occurredAt: request.occurredAt,
    payload: {
      balance_uc: balance.balance_uc,
      held_uc: heldAfterUc,
      available_uc: balance.balance_uc - heldAfterUc,
      version: balance.version + 1,
      cause_entry_id: null,
    },
  });

  return {
    holdId,
    amountUc,
    heldAfterUc,
    availableAfterUc: balance.balance_uc - heldAfterUc,
    replay: false,
  };
}

/**
 * Releases a hold. `held_uc -= amountUc`. Idempotent — §10.
 *
 * Releasing a released hold reports `released: false` and changes nothing, so a caller
 * can release on the first successful tick without checking first.
 */
export async function releaseHoldInTransaction(
  tx: Queryable,
  args: { holdId: string; occurredAt: string },
): Promise<ReleaseHoldResult> {
  const hold = await tx.one(
    'SELECT id, wallet_id, amount_uc, state FROM holds WHERE id = $1',
    [args.holdId],
  );
  if (hold === null) throw errors.not_found('No such hold.');

  const walletId = str(hold, 'wallet_id');
  const balance = await lockBalance(tx, walletId);

  // Re-read under the lock: two concurrent releases must not both subtract.
  const locked = await tx.one('SELECT state, amount_uc FROM holds WHERE id = $1 FOR UPDATE', [
    args.holdId,
  ]);
  if (locked === null || str(locked, 'state') !== 'active') {
    return {
      holdId: args.holdId,
      released: false,
      heldAfterUc: balance.held_uc,
      availableAfterUc: balance.balance_uc - balance.held_uc,
    };
  }

  const amountUc = uc(locked, 'amount_uc');
  const heldAfterUc = Math.max(0, balance.held_uc - amountUc);

  await tx.query(`UPDATE holds SET state = 'released', released_at = $2 WHERE id = $1`, [
    args.holdId,
    args.occurredAt,
  ]);
  await tx.query(
    `UPDATE balances SET held_uc = $2, version = version + 1, updated_at = now()
      WHERE wallet_id = $1`,
    [walletId, heldAfterUc],
  );

  await enqueue(tx, {
    name: 'balance.changed',
    walletId,
    ref: { type: 'wallet', id: walletId },
    occurredAt: args.occurredAt,
    payload: {
      balance_uc: balance.balance_uc,
      held_uc: heldAfterUc,
      available_uc: balance.balance_uc - heldAfterUc,
      version: balance.version + 1,
      cause_entry_id: null,
    },
  });

  return {
    holdId: args.holdId,
    released: true,
    heldAfterUc,
    availableAfterUc: balance.balance_uc - heldAfterUc,
  };
}

export type SweptHold = {
  holdId: string;
  walletId: string;
  amountUc: number;
  refType: string;
  refId: string;
  /** True when the instance this hold was for is still live, which §10 calls a bug. */
  subjectStillRunning: boolean;
};

/**
 * Sweeps expired holds. §10: "An expired hold is swept by a job; a swept hold on a
 * running instance is a bug and raises an alert."
 *
 * A hold that expired while its machine is still running means the machine has run longer
 * than the hold was meant to cover. The sweep reports that case as an `incidents` row,
 * the same mechanism §11.1 uses for a ledger divergence.
 *
 * Each hold is swept in its own transaction, in the same order as
 * `releaseHoldInTransaction`: lock the balance, re-read the hold `FOR UPDATE`, and do
 * nothing if it is no longer active. `held_uc` moves only if the hold moved. Without the
 * lock and the re-read, a release landing mid-pass (a machine stopping while the sweep
 * runs) is subtracted twice and frees runway that another active hold still reserves.
 *
 * One transaction per hold rather than one for the sweep means a long pass does not hold
 * locks across hundreds of wallets and one bad row does not roll back the rest. It is
 * also why this takes a `Pool` rather than a `Queryable`.
 */
export async function sweepExpiredHolds(
  db: Pool,
  nowIso: string,
): Promise<readonly SweptHold[]> {
  const expired = await db.query(
    `SELECT h.id, h.wallet_id, h.amount_uc, h.ref_type, h.ref_id,
            (SELECT count(*) FROM instances i
              WHERE i.id = h.ref_id AND i.state IN ('running','starting','stopping')) AS live_count
       FROM holds h
      WHERE h.state = 'active' AND h.expires_at < $1
      ORDER BY h.id`,
    [nowIso],
  );

  const swept: SweptHold[] = [];
  for (const row of expired.rows) {
    const holdId = str(row, 'id');
    const walletId = str(row, 'wallet_id');
    const subjectStillRunning = int(row, 'live_count') > 0;

    const amountUc = await transaction(db, async (tx) => {
      const balance = await lockBalance(tx, walletId);

      /* Re-read under the lock. The row read in the pass above is a snapshot, and a
       * release may since have taken this hold off the balance. If it did, the sweep
       * does nothing. */
      const locked = await tx.one('SELECT state, amount_uc FROM holds WHERE id = $1 FOR UPDATE', [
        holdId,
      ]);
      if (locked === null || str(locked, 'state') !== 'active') return null;

      const held = uc(locked, 'amount_uc');
      await tx.query(
        `UPDATE holds SET state = 'expired', released_at = $2 WHERE id = $1 AND state = 'active'`,
        [holdId, nowIso],
      );
      await tx.query(
        `UPDATE balances SET held_uc = $2, version = version + 1, updated_at = now()
          WHERE wallet_id = $1`,
        /* Computed from the figure read under this lock rather than `GREATEST(0, held_uc
         * - n)` in SQL, so it cannot drift. A clamp that fires here is a real divergence. */
        [walletId, Math.max(0, balance.held_uc - held)],
      );
      return held;
    });

    /* Another transaction released it first. Nothing was swept, so nothing is reported
     * and no incident is raised. */
    if (amountUc === null) continue;

    if (subjectStillRunning) {
      await db.query(
        `INSERT INTO incidents (id, kind, wallet_id, ref_type, ref_id, severity, detail, opened_at)
         VALUES ($1, 'ledger_divergence', $2, $3, $4, 'high', $5, $6)`,
        [
          newId('incident'),
          walletId,
          str(row, 'ref_type'),
          str(row, 'ref_id'),
          {
            reason: 'hold_expired_while_subject_running',
            hold_id: holdId,
            amount_uc: amountUc,
            note: 'spec/ledger.md §10: a swept hold on a running instance is a bug',
          },
          nowIso,
        ],
      );
    }

    swept.push({
      holdId,
      walletId,
      amountUc,
      refType: str(row, 'ref_type'),
      refId: str(row, 'ref_id'),
      subjectStillRunning,
    });
  }
  return swept;
}

/**
 * `held_uc` against the sum of active holds.
 *
 * §3.5 of `spec/data-model.md`: "`balances.held_uc` is the sum of active holds; that
 * equality is invariant I2's companion and is checked nightly." The check is in
 * `scripts/reconcile.sql`; this is the same query for a caller that wants it now.
 */
export async function heldSumMismatches(
  db: Queryable,
): Promise<readonly { walletId: string; heldUc: number; activeHoldsUc: number }[]> {
  const result = await db.query(
    `SELECT b.wallet_id, b.held_uc,
            COALESCE((SELECT SUM(h.amount_uc) FROM holds h
                       WHERE h.wallet_id = b.wallet_id AND h.state = 'active'), 0)::bigint
              AS active_holds_uc
       FROM balances b
      WHERE b.held_uc <> COALESCE((SELECT SUM(h.amount_uc) FROM holds h
                                    WHERE h.wallet_id = b.wallet_id AND h.state = 'active'), 0)
      ORDER BY b.wallet_id`,
  );
  return result.rows.map((row) => ({
    walletId: str(row, 'wallet_id'),
    heldUc: uc(row, 'held_uc'),
    activeHoldsUc: ucSum(row, 'active_holds_uc'),
  }));
}
