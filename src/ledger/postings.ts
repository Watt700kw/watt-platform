/**
 * The five posting shapes, from `spec/ledger.md` §4.2.
 *
 * "Everything the product does is one of these five. There is no sixth."
 *
 * Each builder returns the legs of one entry and checks them against the rule of double
 * entry: Σ amount_uc = 0. That is invariant I4. It cannot be a column constraint because
 * it spans rows, so it is asserted here at construction, in the property test and in the
 * hourly reconciliation.
 *
 * The convention, §4.1:
 *
 *     positive = debit        negative = credit        Σ per entry = 0
 */

import { assertNonNegativeUc, assertPositiveUc } from './money.ts';
import type { Account, Posting, ProductLine } from './types.ts';

/** `Σ amount_uc = 0`, and no leg is zero (`lp_nonzero`). */
export function assertBalanced(postings: readonly Posting[]): readonly Posting[] {
  if (postings.length === 0) {
    throw new Error('an entry with no postings is not an entry');
  }
  let sum = 0;
  for (const posting of postings) {
    if (posting.amountUc === 0) {
      throw new Error(
        `a posting of zero is refused by lp_nonzero: ${posting.account}/${posting.accountRef}`,
      );
    }
    sum += posting.amountUc;
  }
  if (sum !== 0) {
    throw new Error(
      `the postings of an entry must sum to zero (invariant I4); these sum to ${sum}: ` +
        postings.map((p) => `${p.account}=${p.amountUc}`).join(' '),
    );
  }
  return postings;
}

function leg(account: Account, accountRef: string | null, amountUc: number): Posting {
  return { account, accountRef, amountUc };
}

/**
 * Charge — §4.2.
 *
 *     user_balance     / wal_x    +525
 *     revenue          / machine  -525
 *     provider_cost    / prv_a    +300
 *     provider_payable / prv_a    -300
 *
 * The provider legs make margin derivable from the ledger alone (§4.3), so the public
 * books need no second source of truth. They are omitted only when there is no provider
 * cost at all, because `lp_nonzero` refuses a zero leg. An estimated cost is recorded as
 * an estimate rather than as zero (§4.3).
 */
export function chargePostings(args: {
  walletId: string;
  amountUc: number;
  productLine: ProductLine;
  providerId: string | null;
  providerCostUc: number;
}): readonly Posting[] {
  const amountUc = assertPositiveUc(args.amountUc, 'amount_uc');
  const providerCostUc = assertNonNegativeUc(args.providerCostUc, 'provider_cost_uc');

  const postings: Posting[] = [
    leg('user_balance', args.walletId, amountUc),
    leg('revenue', args.productLine, -amountUc),
  ];

  if (providerCostUc > 0) {
    if (args.providerId === null) {
      throw new Error('a provider cost posting needs a provider id');
    }
    postings.push(leg('provider_cost', args.providerId, providerCostUc));
    postings.push(leg('provider_payable', args.providerId, -providerCostUc));
  }

  return assertBalanced(postings);
}

/**
 * Refund — §4.2.
 *
 *     user_balance / wal_x    -525
 *     revenue      / machine  +525
 *
 * The provider cost is not reversed by default (§9.2): a provider that failed an output
 * still charges us for the attempt, so a refunded output has negative margin on the
 * public books, and the books publish it.
 */
export function refundPostings(args: {
  walletId: string;
  amountUc: number;
  productLine: ProductLine;
  providerId: string | null;
  providerCostReversalUc: number;
}): readonly Posting[] {
  const amountUc = assertPositiveUc(args.amountUc, 'amount_uc');
  const reversalUc = assertNonNegativeUc(args.providerCostReversalUc, 'provider_cost_reversal_uc');

  const postings: Posting[] = [
    leg('user_balance', args.walletId, -amountUc),
    leg('revenue', args.productLine, amountUc),
  ];

  if (reversalUc > 0) {
    if (args.providerId === null) {
      throw new Error('a provider cost reversal needs a provider id');
    }
    // The mirror of the charge's provider legs: the payable goes down and the expense
    // comes back. §9: non-zero "only when the provider credited us back, and then it
    // must be evidenced".
    postings.push(leg('provider_payable', args.providerId, reversalUc));
    postings.push(leg('provider_cost', args.providerId, -reversalUc));
  }

  return assertBalanced(postings);
}

/**
 * Deposit — §4.2. $1.00 of USDG credited:
 *
 *     deposits_clearing / USDG   +1000000
 *     user_balance      / wal_x  -1000000
 */
export function depositPostings(args: {
  walletId: string;
  asset: string;
  creditedUc: number;
}): readonly Posting[] {
  const creditedUc = assertPositiveUc(args.creditedUc, 'credited_uc');
  return assertBalanced([
    leg('deposits_clearing', args.asset, creditedUc),
    leg('user_balance', args.walletId, -creditedUc),
  ]);
}

/**
 * Release — `docs/marketplace.md` §12.4, the one shape community hosts add. What WATT
 * owes a host comes off `provider_payable` and onto the host's own balance, so it can leave
 * as an ordinary payout in the same transaction. $50 released:
 *
 *     provider_payable / prv_host   +50000000   what WATT owes the host comes down
 *     user_balance     / wal_host   -50000000   and is on the host's balance for an instant
 *
 * It is the Deposit shape with `provider_payable` where `deposits_clearing` stands. Other
 * suppliers are paid off-ledger, so this is the only entry that debits `provider_payable`.
 * Routing it through the host's balance keeps every entry about a wallet's balance, as
 * `ledger_entries` is shaped, and lets the payout reuse `debitPayout`, the `payouts` table
 * and its sanctions refusals.
 */
export function releasePostings(args: {
  walletId: string;
  payeeProviderId: string;
  amountUc: number;
}): readonly Posting[] {
  const amountUc = assertPositiveUc(args.amountUc, 'amount_uc');
  return assertBalanced([
    leg('provider_payable', args.payeeProviderId, amountUc),
    leg('user_balance', args.walletId, -amountUc),
  ]);
}

/**
 * Payout — §4.2. Money leaving the platform, which debits the balance.
 *
 *     user_balance     / wal_x       +400000   the user is debited the gross
 *     payouts_clearing / USDG        -399000   only what actually leaves
 *     revenue          / payout_fee    -1000   the fee the gross covered
 *
 * The three legs are one atomic entry. Crediting the gross to `payouts_clearing` would
 * leave the fee in the clearing account after every payout, and reconciliation cannot see
 * that: Σ is still zero, the balance is still right, and a clearing account normally
 * holds a non-zero total for transfers in flight. The fee is not a separate `charge()`
 * either, because a crash between two entries would leave a payout debited net with no
 * fee charged.
 *
 * `account_ref` is `payout_fee` rather than a product line, because the fee is neither
 * machine nor output revenue. It is still revenue, so §4.3's margin query counts it: that
 * query sums every `revenue` posting with no product-line filter, so `LAST 24H` and
 * `KEPT` include this fee with no offsetting `provider_cost`. The gas actually paid is a
 * treasury chain transaction and is not in this ledger. The distinct `account_ref` lets
 * the public books separate the pass-through from margin earned on compute.
 *
 * A payout is not a refund (`spec/ledger.md` §9). They move money in opposite directions,
 * and confusing them credits a balance that should have been debited.
 */
export function payoutPostings(args: {
  walletId: string;
  asset: string;
  /** The gross: what the user is debited. */
  amountUc: number;
  /** What the network takes out of the gross. Zero leaves the fee leg off entirely. */
  networkFeeUc?: number;
}): readonly Posting[] {
  const amountUc = assertPositiveUc(args.amountUc, 'amount_uc');
  const networkFeeUc = assertNonNegativeUc(args.networkFeeUc ?? 0, 'network_fee_uc');
  const netUc = amountUc - networkFeeUc;

  if (netUc <= 0) {
    // §9.1 refuses a payout that nets to zero or less with `payout_below_network_fee`,
    // raised at the request edge. Reaching here means that check was skipped. `lp_nonzero`
    // would refuse the zero clearing leg anyway; this fails by name instead.
    throw new Error(
      `a payout of ${amountUc} does not cover a network fee of ${networkFeeUc}; ` +
        'that is payout_below_network_fee and belongs at the request edge',
    );
  }

  const postings: Posting[] = [
    leg('user_balance', args.walletId, amountUc),
    leg('payouts_clearing', args.asset, -netUc),
  ];
  // `lp_nonzero` refuses a zero leg, so a payout with no fee has no fee leg.
  if (networkFeeUc > 0) {
    postings.push(leg('revenue', 'payout_fee', -networkFeeUc));
  }
  return assertBalanced(postings);
}

/**
 * Grant — §4.2. Promotional credit, never refundable.
 *
 *     promotions   / launch  +50000
 *     user_balance / wal_x   -50000
 *
 * The campaign is the `account_ref`, or null. A grant does not raise `refundable_uc`,
 * which is what `payout_exceeds_refundable` relies on later.
 */
export function grantPostings(args: {
  walletId: string;
  campaign: string | null;
  amountUc: number;
}): readonly Posting[] {
  const amountUc = assertPositiveUc(args.amountUc, 'amount_uc');
  return assertBalanced([
    leg('promotions', args.campaign, amountUc),
    leg('user_balance', args.walletId, -amountUc),
  ]);
}

/* ------------------------------------------------ the two settlement reversals */

/**
 * The exact opposite of an entry's postings: every leg negated.
 *
 * A reversal is not a sixth shape. It is one of the five with its signs flipped.
 *
 * Negating the shape it mirrors, rather than keeping a second list of legs, guarantees
 * the clearing account nets to exactly zero. If `payoutPostings` gains a leg, its
 * reversal gains the opposite leg.
 *
 * A failed payout must be reversed with this and never with `refund()`. The Refund shape
 * over a Payout leaves the payout amount in `payouts_clearing` and posts the same amount
 * to `revenue` as income nobody paid:
 *
 *     payouts_clearing / USDG   -10000000   left behind, for a payout that never happened
 *     revenue          / machine +10000000  income nobody paid
 *     user_balance     / wal_x           0  net — the user was made whole
 *
 * Σ is still zero and the balance is still right, so a balance-only test passes it, while
 * §4.3's margin query reads `revenue` directly and the public books come out wrong by the
 * payout amount.
 */
export function reverseOf(postings: readonly Posting[]): readonly Posting[] {
  return assertBalanced(postings.map((posting) => ({ ...posting, amountUc: -posting.amountUc })));
}

/**
 * Payout reversal — the mirror of §4.2's Payout. A transfer that failed on chain.
 *
 *     payouts_clearing / USDG   +400000   nets to zero against the payout
 *     user_balance     / wal_x  -400000   and the user has their credits back
 *
 * `revenue` is untouched apart from the mirrored fee leg: no sale happened, so the margin
 * query must not move. A payout reversal is not a refund and has no product line.
 */
export function payoutReversalPostings(args: {
  walletId: string;
  asset: string;
  /** The gross the payout debited. */
  amountUc: number;
  /**
   * The fee the payout charged, so the reversal mirrors that leg too.
   *
   * Omitting it would leave `revenue / payout_fee` holding a fee for a transfer that
   * never happened.
   *
   * The full mirror is the default: the user was debited the gross and nothing left, so
   * they are made whole for the gross and no fee was earned. If a failed relay still
   * burned gas, that cost needs an entry of its own. A partial reversal that kept the fee
   * would record a sale that did not happen.
   */
  networkFeeUc?: number;
}): readonly Posting[] {
  return reverseOf(payoutPostings(args));
}

/**
 * Deposit reversal — the mirror of §4.2's Deposit. A credited deposit reorged out.
 *
 *     user_balance      / wal_x  +1000000   the credits come off
 *     deposits_clearing / USDG   -1000000   and the clearing account nets to zero
 *
 * `revenue` is untouched: a reorg is a credit that never arrived, not a sale being
 * undone. The caller must refuse rather than overdraw; `reverseDepositInTransaction`
 * enforces that.
 */
export function depositReversalPostings(args: {
  walletId: string;
  asset: string;
  creditedUc: number;
}): readonly Posting[] {
  return reverseOf(depositPostings(args));
}

/**
 * The effect of an entry's postings on `balances.balance_uc`.
 *
 * §4.1: `balance_uc = -SUM(user_balance postings)`. A positive `user_balance` leg, a
 * debit, reduces the balance a user sees, and this returns the signed change to apply.
 * Deriving it from the postings rather than passing it alongside them keeps invariant I5
 * true by construction.
 */
export function balanceDelta(postings: readonly Posting[], walletId: string): number {
  let delta = 0;
  for (const posting of postings) {
    if (posting.account === 'user_balance' && posting.accountRef === walletId) {
      delta -= posting.amountUc;
    }
  }
  return delta;
}
