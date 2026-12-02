/**
 * What WATT owes a host, and how much of it can be paid now (`docs/marketplace.md` §12.5).
 *
 * Ledger arithmetic and nothing else: a host's earnings are the `provider_payable` postings
 * under its payee, written by `charge()` inside every customer charge on its GPUs. No
 * figure here is stored anywhere a second time, so none of them can drift from the ledger.
 *
 * An accrual matures at the later of 7 days after it was written and 96 hours after
 * its rental ended (D-6): earnings on a running rental are always maturing, and nothing is
 * payable before the rental's dispute window has closed. A reversal or a release counts
 * against the host at once, because a debit is never held back; and a withdrawn release
 * is payable again at once, because what it returns had matured before it was released.
 */

import type { Queryable } from '../ledger/db.ts';
import { int, str, timestampOrNull, uc, ucSum } from '../ledger/rows.ts';
import { ACCRUAL_MATURITY_MS, RENTAL_DISPUTE_HOLD_MS } from './constants.ts';
import { isoOf, msOf, type HostRow } from './store.ts';

export type Payable = {
  readonly owedUc: number;
  readonly maturingUc: number;
  readonly heldUc: number;
  readonly requestedUc: number;
  readonly payableUc: number;
};

/**
 * §12.5's query. `approvingRequestId` is the request being decided, which is left out of
 * `requested_uc` so an approval does not count its own request against itself.
 */
export async function payableOf(
  db: Queryable,
  host: HostRow,
  nowIso: string,
  approvingRequestId: string | null,
): Promise<Payable> {
  const nowMs = msOf(nowIso);
  const row = await db.one(
    `WITH p AS (
       SELECT lp.amount_uc, lp.occurred_at, e.ref_type, j.ended_at
         FROM ledger_postings lp
         JOIN ledger_entries e ON e.id = lp.entry_id
         LEFT JOIN host_jobs j ON e.ref_type = 'instance' AND j.instance_id = e.ref_id
        WHERE lp.account = 'provider_payable' AND lp.account_ref = $1
     )
     SELECT -COALESCE(SUM(amount_uc), 0)::bigint AS owed_uc,
            -COALESCE(SUM(amount_uc) FILTER (WHERE amount_uc < 0 AND ref_type = 'instance' AND (
                 occurred_at >= $2 OR ended_at IS NULL OR ended_at >= $3)), 0)::bigint AS maturing_uc,
            (SELECT COALESCE(SUM(held_uc), 0)::bigint FROM host_disputes
              WHERE host_id = $4 AND state = 'open') AS held_uc,
            (SELECT COALESCE(SUM(amount_uc), 0)::bigint FROM host_payout_requests
              WHERE host_id = $4 AND state = 'requested' AND id IS DISTINCT FROM $5) AS requested_uc
       FROM p`,
    [
      host.payeeProviderId,
      isoOf(nowMs - ACCRUAL_MATURITY_MS),
      isoOf(nowMs - RENTAL_DISPUTE_HOLD_MS),
      host.id,
      approvingRequestId,
    ],
  );
  if (row === null) throw new Error('the payable query returned no row');
  const owedUc = ucSum(row, 'owed_uc');
  const maturingUc = ucSum(row, 'maturing_uc');
  const heldUc = ucSum(row, 'held_uc');
  const requestedUc = ucSum(row, 'requested_uc');
  return {
    owedUc,
    maturingUc,
    heldUc,
    requestedUc,
    payableUc: Math.max(0, owedUc - maturingUc - heldUc - requestedUc),
  };
}

export type RentalLine = {
  readonly job_id: string;
  readonly machine_class: string;
  readonly started_at: string | null;
  readonly ended_at: string | null;
  readonly billed_seconds: number;
  readonly charged_uc: number;
  readonly host_share_uc: number;
  readonly share_bps: number;
  readonly matures_at: string | null;
  readonly matured: boolean;
};

export type Earnings = Payable & {
  /** Operator payouts recorded as paid against a transfer the chain shows. */
  readonly paidUc: number;
  /** Approved and released, the transfer not yet recorded. */
  readonly inFlightUc: number;
  readonly rentals: readonly RentalLine[];
};

/**
 * The earnings statement a host reads: the figures above, what has been paid, and one
 * line per rental — class, times, billed seconds, what the customer was charged and the
 * host's share of it. Never the customer's identity: no wallet, no instance id, no key.
 */
export async function earningsOf(db: Queryable, host: HostRow, nowIso: string): Promise<Earnings> {
  const payable = await payableOf(db, host, nowIso, null);
  const nowMs = msOf(nowIso);
  const paid = await db.one(
    `SELECT COALESCE(SUM(amount_uc) FILTER (WHERE state = 'confirmed'), 0)::bigint AS paid_uc,
            COALESCE(SUM(amount_uc) FILTER (WHERE state IN ('requested','submitted')), 0)::bigint AS in_flight_uc
       FROM payouts WHERE wallet_id = $1 AND method = 'operator'`,
    [host.walletId],
  );
  const lines = await db.query(
    `SELECT j.id, j.share_bps, j.ended_at, c.slug, i.answered_at, i.metered_seconds, i.charged_uc,
            COALESCE((SELECT SUM(pce.cost_uc) FROM provider_cost_entries pce
                       WHERE pce.ref_type = 'instance' AND pce.ref_id = j.instance_id
                         AND pce.provider_id = $2), 0)::bigint AS host_share_uc,
            (SELECT max(lp.occurred_at) FROM ledger_postings lp JOIN ledger_entries e ON e.id = lp.entry_id
              WHERE e.ref_type = 'instance' AND e.ref_id = j.instance_id
                AND lp.account = 'provider_payable' AND lp.account_ref = $2) AS last_accrual_at
       FROM host_jobs j
       JOIN instances i ON i.id = j.instance_id
       JOIN machine_classes c ON c.id = i.machine_class_id
      WHERE j.host_id = $1 AND j.kind = 'rental'
      ORDER BY j.assigned_at DESC, j.id DESC
      LIMIT 100`,
    [host.id, host.payeeProviderId],
  );
  return {
    ...payable,
    paidUc: paid === null ? 0 : ucSum(paid, 'paid_uc'),
    inFlightUc: paid === null ? 0 : ucSum(paid, 'in_flight_uc'),
    rentals: lines.rows.map((row) => {
      const endedAt = timestampOrNull(row, 'ended_at');
      const lastAccrual = timestampOrNull(row, 'last_accrual_at');
      const maturesMs =
        endedAt === null
          ? null
          : Math.max(msOf(endedAt) + RENTAL_DISPUTE_HOLD_MS, lastAccrual === null ? 0 : msOf(lastAccrual) + ACCRUAL_MATURITY_MS);
      return {
        job_id: str(row, 'id'),
        machine_class: str(row, 'slug'),
        started_at: timestampOrNull(row, 'answered_at'),
        ended_at: endedAt,
        billed_seconds: int(row, 'metered_seconds'),
        charged_uc: uc(row, 'charged_uc'),
        host_share_uc: ucSum(row, 'host_share_uc'),
        share_bps: int(row, 'share_bps'),
        matures_at: maturesMs === null ? null : isoOf(maturesMs),
        matured: maturesMs !== null && maturesMs <= nowMs,
      };
    }),
  };
}
