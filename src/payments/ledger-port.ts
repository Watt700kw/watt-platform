/**
 * The ledger, as payments calls it.
 *
 * `spec/ledger.md` rule 6: the ledger's operations are the only paths money moves
 * through. Nothing in `src/payments`, `src/chain` or `src/receipts` writes
 * `ledger_entries`, `ledger_postings` or `balances`, and nothing in here implements a
 * ledger.
 *
 * Every request and result type below is imported from `src/ledger`, not restated, so
 * there is one definition.
 *
 * ## Settlement operations
 *
 * `spec/ledger.md` §4.2 fixes a Deposit shape and a Payout shape that neither `charge()`
 * nor `refund()` produces, so the ledger has `creditDeposit`, `debitPayout` and `grant`,
 * and two reversals, `reversePayout` and `reverseDeposit`.
 *
 * A failed payout must be reversed with `reversePayout`, never with
 * `refund(kind: 'payment_reversal')`. `refundPostings` is unconditionally:
 *
 * ```
 * user_balance / wallet   -N
 * revenue      / <line>   +N
 * ```
 *
 * while the payout it would reverse was:
 *
 * ```
 * user_balance     / wallet  +N
 * payouts_clearing / asset   -N
 * ```
 *
 * Reversing a failed payout through `refund()` would restore the balance, leave
 * `payouts_clearing` at −N for a payout that never happened, and book +N of revenue
 * nobody paid. §4.3's margin query reads revenue directly, so the published figures
 * would be wrong by the payout amount. No invariant over `balances` detects this,
 * because `balances` is correct, and a clearing account holding a non-zero total is
 * normal while transfers are in flight. Only the postings show it.
 *
 * `reversePayout` and `reverseDeposit` produce the mirrors of §4.2's Payout and Deposit
 * shapes: clearing accounts net to zero and revenue is not touched. The payout and reorg
 * tests assert that property.
 *
 * The deposit reversal must refuse rather than overdraw, with `insufficient_balance`.
 * `spec/events.md` §3.4: "a reversal that would overdraw **fails**, the deposit is
 * marked `reorged`, and an `incidents` row of kind `payment_anomaly` is opened for a
 * human. **The ledger never goes negative to resolve a reorg.**"
 */

export type {
  ChargeKind,
  ChargeRequest,
  ChargeResult,
  CostBasis,
  HoldRequest,
  HoldResult,
  ProductLine,
  RefundKind,
  RefundRequest,
  RefundResult,
  ResourceRef,
} from '../ledger/types.ts';

export type { CreditDepositRequest, DebitPayoutRequest, GrantRequest } from '../ledger/settlement.ts';

import type {
  ChargeRequest,
  ChargeResult,
  HoldRequest,
  HoldResult,
  RefundRequest,
  RefundResult,
} from '../ledger/types.ts';
import type {
  CreditDepositRequest,
  DebitPayoutRequest,
  GrantRequest,
  ReverseDepositRequest,
  ReversePayoutRequest,
} from '../ledger/settlement.ts';

/* ------------------------------------------------ the two settlement reversals */

/** Request types for `reversePayout` and `reverseDeposit`, from the ledger. */
export type { ReversePayoutRequest, ReverseDepositRequest } from '../ledger/settlement.ts';

/**
 * A debit's entry id, which is never null for a debit.
 *
 * `ChargeResult.entryId` is nullable because §4.4 writes no entry for a charge of zero:
 * "a charge of 0 uc writes no `ledger_entries` row and no postings. It is not a money
 * event." A payout and a reorg reversal are both `> 0` by their own validation, so the
 * entry always exists. This narrows the type at the one boundary where that is known.
 * A null here means the ledger and this file disagree about what a debit is, so it
 * throws.
 */
export function debitEntryId(result: { entryId: string | null }): string {
  if (result.entryId === null) {
    throw new Error('a settlement debit wrote no ledger entry, which cannot happen for a positive amount');
  }
  return result.entryId;
}

export type BalanceView = {
  walletId: string;
  balanceUc: number;
  heldUc: number;
  refundableUc: number;
  version: number;
};

/* ------------------------------------------------------------------- the port */

/**
 * What payments needs from the ledger, with the pool already bound.
 *
 * The ledger's exported functions take a `Pool` first. This is the same set with that
 * applied, so nothing in `src/payments` holds a database handle.
 */
export type LedgerPort = {
  charge(request: ChargeRequest): Promise<ChargeResult>;
  refund(request: RefundRequest): Promise<RefundResult>;
  creditDeposit(request: CreditDepositRequest): Promise<RefundResult>;
  debitPayout(request: DebitPayoutRequest): Promise<ChargeResult>;
  grant(request: GrantRequest): Promise<RefundResult>;
  /** Mirrors the Payout shape. `refund(kind: 'payment_reversal')` would post to revenue. */
  reversePayout(request: ReversePayoutRequest): Promise<RefundResult>;
  /** The "mirror path" `data-model.md` §8.2 names. Refuses rather than overdraws. */
  reverseDeposit(request: ReverseDepositRequest): Promise<ChargeResult>;
  hold(request: HoldRequest): Promise<HoldResult>;
  releaseHold(holdId: string): Promise<void>;
  balanceOf(walletId: string): Promise<BalanceView>;
};
