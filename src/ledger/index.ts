/**
 * The ledger. This module is the only path money moves through.
 *
 * Rule 6 of `spec/ledger.md` §1: nothing outside this module writes `ledger_entries`,
 * `ledger_postings` or `balances` directly, not even a migration or a backfill script.
 *
 * Callers import from here and from `./types.ts` and need nothing else. Every function
 * below takes a pool, owns its own transaction, and returns the result types §7 and §9
 * define.
 *
 * ## Which function to call
 *
 * | Caller | Call | Key to use (§6.5) |
 * |---|---|---|
 * | Compute, metering a tick | `charge` | `meter:<instance_id>:<tick_seq>` |
 * | Compute, the final tick | `charge` | `meter:<instance_id>:final` |
 * | Compute, starting a machine | `hold` then `releaseHold` | — |
 * | Outputs, charging an output | `charge` | `output:<output_id>` |
 * | Outputs, a failed or blocked output | `refund` | `output-refund:<output_id>` |
 * | Payments, crediting a deposit | `creditDeposit` | `deposit:<chain_id>:<tx_hash>:<log_index>` |
 * | Payments, an x402 credit | `creditDeposit` | `x402:<payer>:<nonce>` |
 * | Payments, debiting a payout | `debitPayout` | `payout:<payout_id>` |
 * | Payments, a payout that failed on chain | `reversePayout` | `payout-reversal:<payout_id>` |
 * | Payments, a deposit that reorged out | `reverseDeposit` | `deposit-reversal:<deposit_id>:of:<credit_entry_id>` |
 *
 * The deposit-reversal key names the credit entry as well as the deposit. A deposit that
 * is reorged out, re-included and reorged out again has two credits to reverse, and a key
 * naming only the deposit would replay the first reversal for the second. See
 * `ReverseDepositRequest.idempotencyKey`.
 *
 * `refund()` is not the function for either of the last two. It reverses a charge and
 * writes the Refund shape, which over a payout would leave `payouts_clearing` unbalanced
 * and invent revenue. It refuses a non-charge entry outright.
 *
 * ## Failure
 *
 * `spend_cap_exceeded` and `insufficient_balance` charge nothing. The checks run inside
 * the transaction, before any posting, so the rollback leaves the balance row identical
 * to before the call (`spec/errors.md` §2). There is nothing to undo.
 */

import { transaction, type Pool, type Queryable } from './db.ts';
import { chargeInTransaction, recordCapRefusal } from './charge.ts';
import { refundInTransaction } from './refund.ts';
import { holdInTransaction, releaseHoldInTransaction } from './holds.ts';
import {
  creditDepositInTransaction,
  debitPayoutInTransaction,
  grantInTransaction,
  openReorgAnomaly,
  reverseDepositInTransaction,
  reversePayoutInTransaction,
  releaseHostEarningsInTransaction,
  reverseHostReleaseInTransaction,
} from './settlement.ts';
import { isWattError } from '../api/errors.ts';
import { toRfc3339 } from './money.ts';
import type {
  ChargeRequest,
  ChargeResult,
  HoldRequest,
  HoldResult,
  RefundRequest,
  RefundResult,
  ReleaseHoldResult,
} from './types.ts';
import type {
  CreditDepositRequest,
  DebitPayoutRequest,
  GrantRequest,
  ReverseDepositRequest,
  ReversePayoutRequest,
} from './settlement.ts';

export type { Queryable } from './db.ts';
export * from './types.ts';
export {
  assertUc,
  assertIntegerFields,
  chargeAmount,
  creditAmount,
  costAmount,
  owed,
  tickDeltaUc,
  hostShareUc,
  hostShareDeltaUc,
  meteredSeconds,
  quoteUc,
  hourBucket,
  utcDate,
  isQuantityField,
  MAX_UC,
  MIN_TOPUP_UC,
  MAX_TOPUP_UC,
  LOW_BALANCE_SECONDS,
} from './money.ts';
export { instanceStartHoldUc, MINIMUM_INSTANCE_HOLD_UC, sweepExpiredHolds } from './holds.ts';
export {
  canonicalReceiptJson,
  leafHash,
  finalizeElapsedHours,
  // Exported so a test double derives the payout basis rather than restating it.
  transferBasis,
  assertLineArithmetic,
} from './receipts.ts';
export { drain, enqueue, LEDGER_EVENTS, type EventEnvelope, type EventHandler } from './outbox.ts';
export { reconcile, type Divergence, type ReconcileReport } from './reconcile.ts';
export { newId, isId, ulid, ID_PREFIXES } from './ids.ts';
export { refundableRemainingUc } from './refund.ts';
export { balanceOf, listEntries, type EntryPage } from './read.ts';
export type {
  CreditDepositRequest,
  DebitPayoutRequest,
  GrantRequest,
  ReleaseHostEarningsRequest,
  ReverseDepositRequest,
  ReverseHostReleaseRequest,
  ReversePayoutRequest,
} from './settlement.ts';
export { hostReleaseReversalSubject } from './settlement.ts';
export { openReorgAnomaly } from './settlement.ts';

/**
 * Charges a wallet. `spec/ledger.md` §7.
 *
 * One transaction, containing all eight writes §5 lists. Retries a serialisation failure
 * three times with jitter (§5.1), which is safe because the idempotency key makes the
 * whole call replay-safe.
 *
 * On `spend_cap_exceeded` the refusal is recorded as `apikey.cap_exceeded` in a separate
 * transaction afterwards, because the refusal's own transaction rolls back and would take
 * an outbox row with it. The event carries `charged_uc: 0`.
 */
export async function charge(pool: Pool, request: ChargeRequest): Promise<ChargeResult> {
  try {
    return await transaction(pool, (tx) => chargeInTransaction(tx, request));
  } catch (error: unknown) {
    if (isWattError(error) && error.code === 'spend_cap_exceeded') {
      await announceCapRefusal(pool, request, error.details);
    }
    throw error;
  }
}

async function announceCapRefusal(
  pool: Pool,
  request: ChargeRequest,
  details: Record<string, unknown> | null,
): Promise<void> {
  if (details === null || request.apiKeyId === null) return;
  try {
    await transaction(pool, (tx) =>
      recordCapRefusal(tx, {
        walletId: request.walletId,
        apiKeyId: request.apiKeyId as string,
        dailyCapUc: Number(details['daily_cap_uc']),
        spentTodayUc: Number(details['spent_today_uc']),
        requestedUc: Number(details['requested_uc']),
        remainingUc: Number(details['remaining_uc']),
        resetsAt: String(details['resets_at']),
        occurredAt: request.occurredAt,
      }),
    );
  } catch {
    // The charge was refused and that is the answer the caller gets either way. Failing
    // to announce the refusal must not turn a clean 402 into a 500.
  }
}

/** Reverses a charge, crediting the balance. `spec/ledger.md` §9. Not a payout. */
export async function refund(pool: Pool, request: RefundRequest): Promise<RefundResult> {
  return transaction(pool, (tx) => refundInTransaction(tx, request));
}

/** Reserves balance. Writes no entry and no posting — §10. */
export async function hold(pool: Pool, request: HoldRequest): Promise<HoldResult> {
  return transaction(pool, (tx) => holdInTransaction(tx, request));
}

/** Releases a hold. Idempotent — releasing a released hold is not an error. §10. */
export async function releaseHold(
  pool: Pool,
  args: { holdId: string; occurredAt?: string },
): Promise<ReleaseHoldResult> {
  const occurredAt = args.occurredAt ?? toRfc3339(new Date());
  return transaction(pool, (tx) => releaseHoldInTransaction(tx, { holdId: args.holdId, occurredAt }));
}

/** Credits a confirmed deposit. The posting shape is §4.2's Deposit. */
export async function creditDeposit(
  pool: Pool,
  request: CreditDepositRequest,
): Promise<RefundResult> {
  return transaction(pool, (tx) => creditDepositInTransaction(tx, request));
}

/**
 * Debits a payout.
 *
 * A payout moves value off-platform and debits a balance. It is the opposite of a refund.
 */
export async function debitPayout(pool: Pool, request: DebitPayoutRequest): Promise<ChargeResult> {
  return transaction(pool, (tx) => debitPayoutInTransaction(tx, request));
}

/** Grants promotional credit, which is never refundable. §4.2's Grant. */
export async function grant(pool: Pool, request: GrantRequest): Promise<RefundResult> {
  return transaction(pool, (tx) => grantInTransaction(tx, request));
}

/**
 * Puts a failed payout back on the balance. This is not a refund.
 *
 * Writes the mirror of §4.2's Payout, so `payouts_clearing` nets to zero and `revenue`
 * is untouched. `refund()` cannot do this and refuses to try; see `reverseOf` in
 * `postings.ts`.
 */
export async function reversePayout(
  pool: Pool,
  request: ReversePayoutRequest,
): Promise<RefundResult> {
  return transaction(pool, (tx) => reversePayoutInTransaction(tx, request));
}

/**
 * Takes a reorged deposit back off the balance.
 *
 * Refuses rather than overdraws, per `spec/events.md` §3.4 ("the ledger never goes
 * negative to resolve a reorg"), and opens the `payment_anomaly` incident §3.4 requires
 * when it does.
 *
 * The incident is written in its own transaction after the reversal's has rolled back.
 * Written inside it, the incident would roll back too and the refusal would be silent.
 *
 * The `insufficient_balance` throw is also the caller's signal to mark the deposit
 * `reorged`.
 */
export async function reverseDeposit(
  pool: Pool,
  request: ReverseDepositRequest,
): Promise<ChargeResult> {
  try {
    return await transaction(pool, (tx) => reverseDepositInTransaction(tx, request));
  } catch (error: unknown) {
    if (isWattError(error) && error.code === 'insufficient_balance') {
      await announceReorgAnomaly(pool, request, error.details);
    }
    throw error;
  }
}

async function announceReorgAnomaly(
  pool: Pool,
  request: ReverseDepositRequest,
  details: Record<string, unknown> | null,
): Promise<void> {
  try {
    await transaction(pool, (tx) =>
      openReorgAnomaly(tx, {
        walletId: request.walletId,
        depositId: request.depositId,
        amountUc: request.amountUc,
        occurredAt: request.occurredAt,
        detail: details === null ? {} : { balance_at_refusal: details },
      }),
    );
  } catch {
    // The caller's contract is `insufficient_balance`, which it uses to mark the deposit
    // `reorged`; a failure writing the incident must not replace it. The realistic
    // failure here is an unreachable database, in which case the caller's own `deposits`
    // update fails too, the reorg is retried, and this runs again. `openReorgAnomaly` is
    // idempotent on the deposit for that reason.
  }
}

/**
 * The in-transaction forms, for a caller that owns the transaction.
 *
 * §7.3 step 5 needs this: the output path inserts its `outputs` row, charges, and needs
 * the row rolled back with a refused charge, so that no `quoted` row is left for a charge
 * that never happened. A caller using these owns the retry policy too.
 */
export const inTransaction = {
  charge: chargeInTransaction,
  refund: refundInTransaction,
  hold: holdInTransaction,
  releaseHold: releaseHoldInTransaction,
  creditDeposit: creditDepositInTransaction,
  debitPayout: debitPayoutInTransaction,
  grant: grantInTransaction,
  reversePayout: reversePayoutInTransaction,
  // Using this form rather than `reverseDeposit` means the `payment_anomaly` incident is
  // yours to open: call `openReorgAnomaly` in a fresh transaction after the rollback.
  reverseDeposit: reverseDepositInTransaction,
  // Community hosts, `docs/marketplace.md` §12.4: only ever beside a payout debit or its
  // reversal, in the caller's transaction, so they exist only in this form.
  releaseHostEarnings: releaseHostEarningsInTransaction,
  reverseHostRelease: reverseHostReleaseInTransaction,
} as const;

export type { Pool } from './db.ts';
export type LedgerDb = Queryable;
