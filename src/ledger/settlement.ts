/**
 * Deposits, payouts and grants — the three remaining posting shapes of §4.2.
 *
 * The payments code owns `/v1/topups`, `/v1/deposits` and `/v1/payouts`, and the chain
 * reader behind them. It does not write `ledger_entries`, `ledger_postings` or
 * `balances`: rule 6 of §1 reserves that for this directory, with no exception for a
 * backfill or a script. These functions live here and the payments code calls them.
 *
 * ## Deposit and payout are opposites
 *
 * A deposit credits a balance; money came on-platform.
 * A payout debits a balance; money left. §8.3 of `spec/data-model.md`: "Take back what
 * you did not spend."
 * A refund is `refund()` in `refund.ts`; it reverses a charge and credits.
 *
 * Confusing a payout with a refund credits a balance that should have been debited (§9).
 * `debitPayoutInTransaction` therefore returns a `ChargeResult`, a debit, and nothing in
 * this file calls it a refund.
 */

import { createHash } from 'node:crypto';

import { assertPositiveUc } from './money.ts';
import { newId } from './ids.ts';
import {
  balanceDelta,
  depositPostings,
  grantPostings,
  payoutPostings,
  releasePostings,
  reverseOf,
} from './postings.ts';
import { appendToReceipt, basisJson, transferBasis } from './receipts.ts';
import { assertIdempotencyKey, canonicalJson, claim, complete } from './idempotency.ts';
import { insertPostings } from './charge.ts';
import { enqueue } from './outbox.ts';
import { lockBalance, type Queryable } from './db.ts';
import { str, strOrNull, uc } from './rows.ts';
import { errors, fieldInvalid, walletSanctioned } from '../api/errors.ts';
import type { ChargeResult, Posting, RefundResult, ResourceRef } from './types.ts';

export type CreditDepositRequest = {
  /** §6.5: `deposit:<chain_id>:<tx_hash>:<log_index>`, or `x402:<payer>:<nonce>`. */
  idempotencyKey: string;
  walletId: string;
  depositId: string;
  asset: 'USDG' | 'ETH';
  /** Already rounded up by the caller with `creditAmount` / `creditForDeposit`. */
  creditedUc: number;
  receiptWhat: string;
  receiptWindow: { from: string; to: string };
  occurredAt: string;
};

/**
 * Credits a confirmed deposit. §4.2's Deposit shape.
 *
 * `refundable_uc` goes up by the full amount, because this is money that was actually
 * deposited and §8.3 says a payout may take it. A grant does the opposite; see
 * `grantInTransaction`.
 *
 * The idempotency key (§6.5) is keyed on the log, not the transaction, so two transfers
 * in one transaction credit twice and one transfer retried credits once. That key is
 * what makes a double-spent authorisation credit exactly once.
 */
export async function creditDepositInTransaction(
  tx: Queryable,
  request: CreditDepositRequest,
): Promise<RefundResult> {
  assertIdempotencyKey(request.idempotencyKey);
  const creditedUc = assertPositiveUc(request.creditedUc, 'credited_uc');
  const occurredAtMs = parseInstant(request.occurredAt);

  const claimed = await claim(
    tx,
    { scope: request.walletId, method: 'LEDGER', path: 'deposit' },
    request.idempotencyKey,
    digest(request),
    occurredAtMs,
  );
  if (claimed.outcome === 'replay') {
    return { ...(JSON.parse(claimed.response.body) as RefundResult), replay: true };
  }

  const balance = await lockBalance(tx, request.walletId);
  const wallet = await requireSpendableWallet(tx, request.walletId);

  const postings = depositPostings({
    walletId: request.walletId,
    asset: request.asset,
    creditedUc,
  });
  const balanceAfterUc = balance.balance_uc + balanceDelta(postings, request.walletId);
  const refundableAfterUc = Math.min(balance.refundable_uc + creditedUc, balanceAfterUc);

  await tx.query(
    `UPDATE balances
        SET balance_uc = $2, refundable_uc = $3,
            lifetime_credited_uc = lifetime_credited_uc + $4,
            version = version + 1, updated_at = now()
      WHERE wallet_id = $1`,
    [request.walletId, balanceAfterUc, refundableAfterUc, creditedUc],
  );

  const ref: ResourceRef = { type: 'deposit', id: request.depositId };
  const receipt = await appendToReceipt(tx, {
    walletId: request.walletId,
    walletAddress: wallet.address,
    kind: 'deposit',
    ref,
    direction: 'credit_user',
    what: request.receiptWhat,
    window: request.receiptWindow,
    amountUc: creditedUc,
    providerCostUc: 0,
    basis: { unit: 'none' },
    occurredAt: request.occurredAt,
    subjectEnded: true,
  });

  const entryId = newId('ledgerEntry');
  await tx.query(
    `INSERT INTO ledger_entries
       (id, wallet_id, kind, direction, amount_uc, balance_after_uc, source,
        ref_type, ref_id, receipt_id, idempotency_key_id, cost_basis, occurred_at)
     VALUES ($1, $2, 'deposit', 'credit_user', $3, $4, 'balance', 'deposit', $5, $6, $7,
             '{"unit":"none"}'::jsonb, $8)`,
    [
      entryId,
      request.walletId,
      creditedUc,
      balanceAfterUc,
      request.depositId,
      receipt.receiptId,
      claimed.recordId,
      request.occurredAt,
    ],
  );
  await insertPostings(tx, entryId, postings, request.occurredAt);

  await enqueue(tx, {
    name: 'balance.changed',
    walletId: request.walletId,
    ref: { type: 'wallet', id: request.walletId },
    occurredAt: request.occurredAt,
    payload: {
      balance_uc: balanceAfterUc,
      held_uc: balance.held_uc,
      available_uc: balanceAfterUc - balance.held_uc,
      version: balance.version + 1,
      cause_entry_id: entryId,
    },
  });

  const result: RefundResult = {
    entryId,
    receiptId: receipt.receiptId,
    refundedUc: creditedUc,
    balanceAfterUc,
    replay: false,
  };
  await complete(tx, claimed.recordId, jsonResponse(result), entryId, occurredAtMs);
  return result;
}

export type DebitPayoutRequest = {
  /** §6.5: `payout:<payout_id>`. */
  idempotencyKey: string;
  walletId: string;
  payoutId: string;
  asset: 'USDG' | 'ETH';
  /** The gross: what the user is debited, and what the receipt shows. */
  amountUc: number;
  /**
   * What the network takes out of the gross, from §9.1's fee estimate.
   *
   * Optional, defaulting to zero. Pass it whenever a fee is charged: it is what splits
   * the gross between `payouts_clearing` and `revenue / payout_fee`. See `payoutPostings`.
   */
  networkFeeUc?: number;
  receiptWhat: string;
  receiptWindow: { from: string; to: string };
  occurredAt: string;
};

/**
 * Debits a payout. §4.2's Payout shape.
 *
 * Two rules from `spec/data-model.md` §8.3 are enforced here, because both are about the
 * balance:
 *
 *   - Only the refundable portion may leave. `payout_exceeds_refundable` is checked
 *     against `balances.refundable_uc`. Granted credit never leaves.
 *   - The balance is debited when the payout is submitted, not when it confirms.
 *     Otherwise the same balance could fund two payouts. A failed payout is reversed
 *     with `reversePayoutInTransaction` below, never with `refund()`, which writes the
 *     wrong postings.
 *
 * `payout_blocked_machine_running` and `payouts_one_in_flight` are API-level checks made
 * by the payments code: they are about instances and payout state, not about the ledger.
 */
export async function debitPayoutInTransaction(
  tx: Queryable,
  request: DebitPayoutRequest,
): Promise<ChargeResult> {
  assertIdempotencyKey(request.idempotencyKey);
  const amountUc = assertPositiveUc(request.amountUc, 'amount_uc');
  const occurredAtMs = parseInstant(request.occurredAt);

  const claimed = await claim(
    tx,
    { scope: request.walletId, method: 'LEDGER', path: 'payout' },
    request.idempotencyKey,
    digest(request),
    occurredAtMs,
  );
  if (claimed.outcome === 'replay') {
    return { ...(JSON.parse(claimed.response.body) as ChargeResult), replay: true };
  }

  const balance = await lockBalance(tx, request.walletId);
  const wallet = await requireSpendableWallet(tx, request.walletId);

  const availableUc = balance.balance_uc - balance.held_uc;
  if (amountUc > availableUc) {
    throw errors.insufficient_balance('That is more than this wallet can pay out right now.', {
      details: {
        balance_uc: balance.balance_uc,
        held_uc: balance.held_uc,
        available_uc: availableUc,
        required_uc: amountUc,
      },
    });
  }
  if (amountUc > balance.refundable_uc) {
    throw errors.payout_exceeds_refundable(
      'Only credit you deposited can be taken back. Granted credit stays on the platform.',
      {
        details: {
          refundable_uc: balance.refundable_uc,
          granted_uc: balance.balance_uc - balance.refundable_uc,
          requested_uc: amountUc,
        },
      },
    );
  }

  const networkFeeUc = request.networkFeeUc ?? 0;
  const postings = payoutPostings({
    walletId: request.walletId,
    asset: request.asset,
    amountUc,
    networkFeeUc,
  });
  const balanceAfterUc = balance.balance_uc + balanceDelta(postings, request.walletId);
  const refundableAfterUc = Math.min(balance.refundable_uc - amountUc, balanceAfterUc);

  await tx.query(
    `UPDATE balances
        SET balance_uc = $2, refundable_uc = $3,
            lifetime_charged_uc = lifetime_charged_uc + $4,
            version = version + 1, updated_at = now()
      WHERE wallet_id = $1`,
    [request.walletId, balanceAfterUc, refundableAfterUc, amountUc],
  );

  // The payout line's basis carries the fee and the net, so a receipt for 50,000 uc out
  // with a 41,000 uc fee is distinguishable from one where 50,000 arrived.
  // `transferBasis` is the only constructor and derives `net_uc`, so this call site
  // cannot disagree with a test double or with the verifier about what a payout line says.
  const payoutBasis = transferBasis({
    asset: request.asset,
    amountUc,
    networkFeeUc,
  });

  const ref: ResourceRef = { type: 'payout', id: request.payoutId };
  const receipt = await appendToReceipt(tx, {
    walletId: request.walletId,
    walletAddress: wallet.address,
    kind: 'payout',
    ref,
    direction: 'debit_user',
    // `what` stays `payout · <asset>` and does not mention the fee, which is a
    // pass-through; §2c excludes `payout_fee` from the published margin for that reason.
    what: request.receiptWhat,
    window: request.receiptWindow,
    amountUc,
    providerCostUc: 0,
    basis: payoutBasis,
    occurredAt: request.occurredAt,
    subjectEnded: true,
  });

  const entryId = newId('ledgerEntry');
  await tx.query(
    `INSERT INTO ledger_entries
       (id, wallet_id, kind, direction, amount_uc, balance_after_uc, source,
        ref_type, ref_id, receipt_id, idempotency_key_id, cost_basis, occurred_at)
     VALUES ($1, $2, 'payout', 'debit_user', $3, $4, 'balance', 'payout', $5, $6, $7,
             $8::jsonb, $9)`,
    [
      entryId,
      request.walletId,
      amountUc,
      balanceAfterUc,
      request.payoutId,
      receipt.receiptId,
      claimed.recordId,
      // The same basis as the receipt line. `spec/data-model.md` §4 says this column
      // lets a user check their own line, so the two records of one event's arithmetic
      // must agree.
      JSON.stringify(basisJson(payoutBasis)),
      request.occurredAt,
    ],
  );
  await insertPostings(tx, entryId, postings, request.occurredAt);

  await enqueue(tx, {
    name: 'balance.changed',
    walletId: request.walletId,
    ref: { type: 'wallet', id: request.walletId },
    occurredAt: request.occurredAt,
    payload: {
      balance_uc: balanceAfterUc,
      held_uc: balance.held_uc,
      available_uc: balanceAfterUc - balance.held_uc,
      version: balance.version + 1,
      cause_entry_id: entryId,
    },
  });

  const result: ChargeResult = {
    entryId,
    receiptId: receipt.receiptId,
    chargedUc: amountUc,
    balanceAfterUc,
    availableAfterUc: balanceAfterUc - balance.held_uc,
    replay: false,
  };
  await complete(tx, claimed.recordId, jsonResponse(result), entryId, occurredAtMs);
  return result;
}

export type GrantRequest = {
  idempotencyKey: string;
  walletId: string;
  /**
   * This grant's own id, which becomes the receipt's subject.
   *
   * It must be unique per grant and not, say, the wallet id. §8.1 keys a receipt on
   * `(ref_type, ref_id, hour, kind)`, so two grants to one wallet in one UTC hour sharing
   * a `ref_id` would share a receipt. A grant resolves immediately, so the first would
   * finalise the receipt and the second would be refused.
   */
  grantId: string;
  /** The campaign, or null. Becomes the `promotions` posting's `account_ref`. */
  campaign: string | null;
  amountUc: number;
  receiptWhat: string;
  occurredAt: string;
};

/**
 * Grants promotional credit. §4.2's Grant shape.
 *
 * `refundable_uc` is not raised. That omission is what `payout_exceeds_refundable` relies
 * on later and what §8.3 means by "granted credit never leaves". It is also why
 * `charge()` spends granted credit first: what a user could take back survives as long
 * as possible.
 */
export async function grantInTransaction(
  tx: Queryable,
  request: GrantRequest,
): Promise<RefundResult> {
  assertIdempotencyKey(request.idempotencyKey);
  const amountUc = assertPositiveUc(request.amountUc, 'amount_uc');
  const occurredAtMs = parseInstant(request.occurredAt);

  const claimed = await claim(
    tx,
    { scope: request.walletId, method: 'LEDGER', path: 'grant' },
    request.idempotencyKey,
    digest(request),
    occurredAtMs,
  );
  if (claimed.outcome === 'replay') {
    return { ...(JSON.parse(claimed.response.body) as RefundResult), replay: true };
  }

  const balance = await lockBalance(tx, request.walletId);
  const wallet = await requireSpendableWallet(tx, request.walletId);

  const postings = grantPostings({
    walletId: request.walletId,
    campaign: request.campaign,
    amountUc,
  });
  const balanceAfterUc = balance.balance_uc + balanceDelta(postings, request.walletId);

  await tx.query(
    `UPDATE balances
        SET balance_uc = $2, lifetime_credited_uc = lifetime_credited_uc + $3,
            version = version + 1, updated_at = now()
      WHERE wallet_id = $1`,
    [request.walletId, balanceAfterUc, amountUc],
  );

  const ref: ResourceRef = { type: 'adjustment', id: request.grantId };
  const receipt = await appendToReceipt(tx, {
    walletId: request.walletId,
    walletAddress: wallet.address,
    kind: 'grant',
    ref,
    direction: 'credit_user',
    what: request.receiptWhat,
    window: { from: request.occurredAt, to: request.occurredAt },
    amountUc,
    providerCostUc: 0,
    basis: { unit: 'none' },
    occurredAt: request.occurredAt,
    subjectEnded: true,
  });

  const entryId = newId('ledgerEntry');
  await tx.query(
    `INSERT INTO ledger_entries
       (id, wallet_id, kind, direction, amount_uc, balance_after_uc, source,
        ref_type, ref_id, receipt_id, idempotency_key_id, cost_basis, occurred_at)
     VALUES ($1, $2, 'grant', 'credit_user', $3, $4, 'grant', 'adjustment', $5, $6, $7,
             '{"unit":"none"}'::jsonb, $8)`,
    [
      entryId,
      request.walletId,
      amountUc,
      balanceAfterUc,
      request.grantId,
      receipt.receiptId,
      claimed.recordId,
      request.occurredAt,
    ],
  );
  await insertPostings(tx, entryId, postings, request.occurredAt);

  await enqueue(tx, {
    name: 'balance.changed',
    walletId: request.walletId,
    ref: { type: 'wallet', id: request.walletId },
    occurredAt: request.occurredAt,
    payload: {
      balance_uc: balanceAfterUc,
      held_uc: balance.held_uc,
      available_uc: balanceAfterUc - balance.held_uc,
      version: balance.version + 1,
      cause_entry_id: entryId,
    },
  });

  const result: RefundResult = {
    entryId,
    receiptId: receipt.receiptId,
    refundedUc: amountUc,
    balanceAfterUc,
    replay: false,
  };
  await complete(tx, claimed.recordId, jsonResponse(result), entryId, occurredAtMs);
  return result;
}

/* ===================================================================================
 * The two settlement reversals.
 *
 * `spec/openapi.yaml`'s `/v1/payouts` and `spec/data-model.md` §8.2 describe a failed
 * transfer and a reorged deposit as reversed "with a `payment_reversal` refund". The
 * entry kind is `payment_reversal`, which `le_kind_vals` permits, but the path is not
 * `refund()`. `refund()` writes the Refund shape, so reversing a $10 payout through it
 * would restore the balance and leave `payouts_clearing` at −$10 for a transfer that
 * never happened, plus `revenue` at +$10 of income nobody paid.
 *
 * These two functions write the mirrors of §4.2's Payout and Deposit, so the clearing
 * accounts net to zero and `revenue` moves only by the mirrored fee leg.
 *
 * Neither is a refund, and neither is called one here.
 * =================================================================================== */

export type ReversePayoutRequest = {
  /** §6.5's shape: `payout-reversal:<payout_id>`, so a retried reversal reverses once. */
  idempotencyKey: string;
  walletId: string;
  payoutId: string;
  asset: 'USDG' | 'ETH';
  /** The gross the payout debited, which is the entry's `amount_uc`. */
  amountUc: number;
  /**
   * The `debitPayout` entry being mirrored. Required: the legs are read from it rather
   * than rebuilt from arguments.
   *
   * The type is `string`, so the compiler refuses a null from a TypeScript caller. The
   * runtime refusal below stays as well, because a JavaScript caller or a row read back
   * with a null must still be refused.
   */
  reversesEntryId: string;
  receiptWhat: string;
  receiptWindow: { from: string; to: string };
  occurredAt: string;
};

/**
 * Puts a failed payout back on the balance. The mirror of §4.2's Payout shape.
 *
 *     payouts_clearing / USDG   +N     the clearing account nets to zero
 *     user_balance     / wal_x  -N     and the user has their credits back
 *
 * `refundable_uc` goes up by the full amount. It was refundable before the payout, since
 * `debitPayoutInTransaction` only lets the refundable portion leave, and the payout did
 * not happen.
 */
export async function reversePayoutInTransaction(
  tx: Queryable,
  request: ReversePayoutRequest,
): Promise<RefundResult> {
  assertIdempotencyKey(request.idempotencyKey);
  const amountUc = assertPositiveUc(request.amountUc, 'amount_uc');
  const occurredAtMs = parseInstant(request.occurredAt);

  const claimed = await claim(
    tx,
    { scope: request.walletId, method: 'LEDGER', path: 'payout-reversal' },
    request.idempotencyKey,
    digest(request),
    occurredAtMs,
  );
  if (claimed.outcome === 'replay') {
    return { ...(JSON.parse(claimed.response.body) as RefundResult), replay: true };
  }

  const balance = await lockBalance(tx, request.walletId);
  const wallet = await requireWallet(tx, request.walletId);
  await requireUnreversedSettlement(tx, {
    entryId: request.reversesEntryId,
    walletId: request.walletId,
    expectKind: 'payout',
    expectDirection: 'debit_user',
    amountUc,
  });

  // The legs are read from the entry being reversed, not rebuilt from arguments.
  //
  // Rebuilding the Payout shape from a caller-supplied fee would make a correct reversal
  // depend on the caller restating a figure the ledger already holds. With the fee
  // omitted, `revenue` would keep a fee for a transfer that never happened and
  // `payouts_clearing` would be credited the gross when only the net left; with a stale
  // fee, the user would be credited the difference. Reading the postings means a
  // reversal cannot reverse more fee than was posted.
  //
  // The mirror also stays exact if the Payout shape gains a leg.
  if (request.reversesEntryId === null) {
    throw fieldInvalid(
      'reverses_entry_id',
      'required',
      'a payout reversal mirrors the entry it reverses, so it needs that entry',
    );
  }
  const postings = reverseOf(await postingsOf(tx, request.reversesEntryId));
  const balanceAfterUc = balance.balance_uc + balanceDelta(postings, request.walletId);
  const refundableAfterUc = Math.min(balance.refundable_uc + amountUc, balanceAfterUc);

  await tx.query(
    `UPDATE balances
        SET balance_uc = $2, refundable_uc = $3,
            lifetime_credited_uc = lifetime_credited_uc + $4,
            version = version + 1, updated_at = now()
      WHERE wallet_id = $1`,
    [request.walletId, balanceAfterUc, refundableAfterUc, amountUc],
  );

  const ref: ResourceRef = { type: 'payout', id: request.payoutId };
  const receipt = await appendToReceipt(tx, {
    walletId: request.walletId,
    walletAddress: wallet.address,
    // Not `payout`: §8.1 keys a receipt on `(ref_type, ref_id, hour, kind)`, so a payout
    // reversed in the hour it was submitted would land on the payout's own receipt,
    // which `subjectEnded: true` already finalised, and a `final` receipt is immutable.
    // Not `refund` either: a payout reversal is not a refund and must not appear as one
    // on a user's statement.
    kind: 'adjustment',
    ref,
    direction: 'credit_user',
    what: request.receiptWhat,
    window: request.receiptWindow,
    amountUc,
    providerCostUc: 0,
    basis: { unit: 'none' },
    occurredAt: request.occurredAt,
    // There is one reversal per payout (the idempotency key refuses a second), so the
    // subject has ended and the receipt finalises now.
    subjectEnded: true,
  });

  const entryId = newId('ledgerEntry');
  await tx.query(
    `INSERT INTO ledger_entries
       (id, wallet_id, kind, direction, amount_uc, balance_after_uc, source,
        ref_type, ref_id, receipt_id, idempotency_key_id, reverses_entry_id,
        cost_basis, occurred_at)
     VALUES ($1, $2, 'payment_reversal', 'credit_user', $3, $4, 'balance', 'payout', $5,
             $6, $7, $8, '{"unit":"none"}'::jsonb, $9)`,
    [
      entryId,
      request.walletId,
      amountUc,
      balanceAfterUc,
      request.payoutId,
      receipt.receiptId,
      claimed.recordId,
      request.reversesEntryId,
      request.occurredAt,
    ],
  );
  await insertPostings(tx, entryId, postings, request.occurredAt);

  // No `ledger.refunded`: this is not a refund, and §3.1 lists no ledger event for a
  // settlement reversal because §3.4 already routes one (`payout.settled` carries
  // `reversal_entry_id`). `balance.changed` is required: §3.1 fires it on "any change
  // to `balance_uc` or `held_uc`", and the dashboard's live meter consumes it.
  await enqueue(tx, {
    name: 'balance.changed',
    walletId: request.walletId,
    ref: { type: 'wallet', id: request.walletId },
    occurredAt: request.occurredAt,
    payload: {
      balance_uc: balanceAfterUc,
      held_uc: balance.held_uc,
      available_uc: balanceAfterUc - balance.held_uc,
      version: balance.version + 1,
      cause_entry_id: entryId,
    },
  });

  const result: RefundResult = {
    entryId,
    receiptId: receipt.receiptId,
    refundedUc: amountUc,
    balanceAfterUc,
    replay: false,
  };
  await complete(tx, claimed.recordId, jsonResponse(result), entryId, occurredAtMs);
  return result;
}

export type ReverseDepositRequest = {
  /**
   * `deposit-reversal:<deposit_id>:of:<reverses_entry_id>`.
   *
   * The suffix is required. A reversal reverses a credit, and one deposit can carry more
   * than one: a reorg that drops a transaction usually re-includes it, so credit, reorg,
   * re-confirm, reorg leaves two credits to take back. Keyed on the deposit alone, the
   * second reversal would be answered as a replay or as `idempotency_key_reuse`, no
   * second debit would be written, and the wallet would keep credit the chain no longer
   * backs. `requireUnreversedSettlement` below is the other half of the rule: it refuses
   * a second reversal of the same credit however the key is spelled.
   */
  idempotencyKey: string;
  walletId: string;
  depositId: string;
  asset: 'USDG' | 'ETH';
  amountUc: number;
  /** The `creditDeposit` entry being mirrored. See `ReversePayoutRequest`. */
  reversesEntryId: string | null;
  receiptWhat: string;
  receiptWindow: { from: string; to: string };
  occurredAt: string;
};

/**
 * Takes a reorged deposit back off the balance. The mirror of §4.2's Deposit shape.
 *
 *     user_balance      / wal_x  +N
 *     deposits_clearing / USDG   -N
 *
 * ## It refuses rather than overdraws
 *
 * `spec/events.md` §3.4: a reversal that would overdraw fails, the deposit is marked
 * `reorged`, and an `incidents` row of kind `payment_anomaly` is opened for a human. The
 * ledger never goes negative to resolve a reorg.
 *
 * The refusal is the specified behaviour and is checked here in code rather than left to
 * `balances_nonneg`. Two things follow:
 *
 *  1. The threshold is `available_uc`, not `balance_uc`. `balances_held_range` is
 *     `held_uc <= balance_uc`, so a reversal that left held credit above the new balance
 *     would be refused by the database with a `23514`, which surfaces as a `500` rather
 *     than the `402` the spec asks for. `spec/errors.md` defines the
 *     `insufficient_balance` threshold as `balance_uc − held_uc`.
 *  2. The incident cannot be opened in this transaction. This function throws, the
 *     transaction rolls back, and an `incidents` row written here would roll back with
 *     it. The pool-level `reverseDeposit` in `index.ts` catches the refusal and opens the
 *     incident in its own transaction. A caller using this in-transaction form directly
 *     must call `openReorgAnomaly` itself after the rollback.
 *
 * Marking the deposit `reorged` is the caller's half, and the throw is the signal.
 */
export async function reverseDepositInTransaction(
  tx: Queryable,
  request: ReverseDepositRequest,
): Promise<ChargeResult> {
  assertIdempotencyKey(request.idempotencyKey);
  const amountUc = assertPositiveUc(request.amountUc, 'amount_uc');
  const occurredAtMs = parseInstant(request.occurredAt);

  const claimed = await claim(
    tx,
    { scope: request.walletId, method: 'LEDGER', path: 'deposit-reversal' },
    request.idempotencyKey,
    digest(request),
    occurredAtMs,
  );
  if (claimed.outcome === 'replay') {
    return { ...(JSON.parse(claimed.response.body) as ChargeResult), replay: true };
  }

  const balance = await lockBalance(tx, request.walletId);
  const wallet = await requireWallet(tx, request.walletId);
  await requireUnreversedSettlement(tx, {
    entryId: request.reversesEntryId,
    walletId: request.walletId,
    expectKind: 'deposit',
    expectDirection: 'credit_user',
    amountUc,
  });

  const availableUc = balance.balance_uc - balance.held_uc;
  if (amountUc > availableUc) {
    throw errors.insufficient_balance(
      'That deposit has already been spent, so it cannot be taken back automatically.',
      {
        details: {
          balance_uc: balance.balance_uc,
          held_uc: balance.held_uc,
          available_uc: availableUc,
          required_uc: amountUc,
        },
      },
    );
  }

  if (request.reversesEntryId === null) {
    throw fieldInvalid(
      'reverses_entry_id',
      'required',
      'a deposit reversal mirrors the entry it reverses, so it needs that entry',
    );
  }
  // Read from the entry, not rebuilt, as in the payout reversal above.
  const postings = reverseOf(await postingsOf(tx, request.reversesEntryId));
  const balanceAfterUc = balance.balance_uc + balanceDelta(postings, request.walletId);

  // The deposit raised `refundable_uc` by its full amount, so the reversal takes that
  // back. It is floored at zero, because a charge may already have spent part of it, and
  // capped at the new balance to keep `balances_refundable_range` and invariant I3 true.
  const refundableAfterUc = Math.min(
    Math.max(balance.refundable_uc - amountUc, 0),
    balanceAfterUc,
  );

  await tx.query(
    `UPDATE balances
        SET balance_uc = $2, refundable_uc = $3,
            lifetime_charged_uc = lifetime_charged_uc + $4,
            version = version + 1, updated_at = now()
      WHERE wallet_id = $1`,
    [request.walletId, balanceAfterUc, refundableAfterUc, amountUc],
  );

  const ref: ResourceRef = { type: 'deposit', id: request.depositId };
  const receipt = await appendToReceipt(tx, {
    walletId: request.walletId,
    walletAddress: wallet.address,
    // Not `deposit`, for the same reason the payout reversal is not `payout`: the
    // deposit's own receipt for this hour is already `final`.
    kind: 'adjustment',
    ref,
    direction: 'debit_user',
    what: request.receiptWhat,
    window: request.receiptWindow,
    amountUc,
    providerCostUc: 0,
    basis: { unit: 'none' },
    occurredAt: request.occurredAt,
    subjectEnded: true,
  });

  const entryId = newId('ledgerEntry');
  await tx.query(
    `INSERT INTO ledger_entries
       (id, wallet_id, kind, direction, amount_uc, balance_after_uc, source,
        ref_type, ref_id, receipt_id, idempotency_key_id, reverses_entry_id,
        cost_basis, occurred_at)
     VALUES ($1, $2, 'payment_reversal', 'debit_user', $3, $4, 'balance', 'deposit', $5,
             $6, $7, $8, '{"unit":"none"}'::jsonb, $9)`,
    [
      entryId,
      request.walletId,
      amountUc,
      balanceAfterUc,
      request.depositId,
      receipt.receiptId,
      claimed.recordId,
      request.reversesEntryId,
      request.occurredAt,
    ],
  );
  await insertPostings(tx, entryId, postings, request.occurredAt);

  // §3.4's `deposit.reorged` is the payments code's event and carries
  // `reversal_entry_id`. This is the balance half, which §3.1 requires on any change to
  // `balance_uc`.
  await enqueue(tx, {
    name: 'balance.changed',
    walletId: request.walletId,
    ref: { type: 'wallet', id: request.walletId },
    occurredAt: request.occurredAt,
    payload: {
      balance_uc: balanceAfterUc,
      held_uc: balance.held_uc,
      available_uc: balanceAfterUc - balance.held_uc,
      version: balance.version + 1,
      cause_entry_id: entryId,
    },
  });

  const result: ChargeResult = {
    entryId,
    receiptId: receipt.receiptId,
    chargedUc: amountUc,
    balanceAfterUc,
    availableAfterUc: balanceAfterUc - balance.held_uc,
    replay: false,
  };
  await complete(tx, claimed.recordId, jsonResponse(result), entryId, occurredAtMs);
  return result;
}

/**
 * Opens the `payment_anomaly` incident §3.4 requires when a reorg cannot be reversed.
 *
 * Takes its own transaction, because the reversal's rolled back; see
 * `reverseDepositInTransaction`. Idempotent on the deposit: a caller that retries the
 * reversal every block opens one incident, not one per attempt.
 *
 * It reports and repairs nothing, by the same rule §11.1 sets for `ledger_divergence`.
 */
export async function openReorgAnomaly(
  tx: Queryable,
  args: {
    walletId: string;
    depositId: string;
    amountUc: number;
    occurredAt: string;
    detail?: Record<string, unknown>;
  },
): Promise<{ incidentId: string; opened: boolean }> {
  const existing = await tx.one(
    `SELECT id FROM incidents
      WHERE kind = 'payment_anomaly' AND ref_type = 'deposit' AND ref_id = $1
        AND state <> 'closed'`,
    [args.depositId],
  );
  if (existing !== null) {
    return { incidentId: str(existing, 'id'), opened: false };
  }

  const incidentId = newId('incident');
  await tx.query(
    `INSERT INTO incidents
       (id, kind, wallet_id, ref_type, ref_id, severity, state, detail, opened_at)
     VALUES ($1, 'payment_anomaly', $2, 'deposit', $3, 'high', 'open', $4, $5)`,
    [
      incidentId,
      args.walletId,
      args.depositId,
      {
        reason: 'deposit_reversal_would_overdraw',
        deposit_id: args.depositId,
        wallet_id: args.walletId,
        credited_uc: args.amountUc,
        ...(args.detail ?? {}),
        note:
          'A credited deposit reorged out and the credit had already been spent. ' +
          'The ledger never goes negative to resolve a reorg (events.md §3.4), so the ' +
          'reversal was refused and this wallet is holding credit the chain no longer ' +
          'backs. A human decides what happens next.',
      },
      args.occurredAt,
    ],
  );
  return { incidentId, opened: true };
}

/**
 * Every posting of one entry, in leg order.
 *
 * A reversal built from these rows is a mirror of what was posted, so it cannot drift
 * when a §4.2 shape gains a leg. `lp_nonzero` and `assertBalanced` mean what comes back
 * is already a valid entry's worth of legs.
 */
async function postingsOf(tx: Queryable, entryId: string): Promise<readonly Posting[]> {
  const result = await tx.query(
    `SELECT account, account_ref, amount_uc FROM ledger_postings
      WHERE entry_id = $1 ORDER BY leg`,
    [entryId],
  );
  if (result.rows.length === 0) {
    throw new Error(`entry ${entryId} has no postings, so there is nothing to mirror`);
  }
  return result.rows.map((row) => ({
    account: str(row, 'account') as Posting['account'],
    accountRef: strOrNull(row, 'account_ref'),
    amountUc: uc(row, 'amount_uc'),
  }));
}

/**
 * §9.1 step 4's check, for the settlement reversals rather than for `refund()`.
 *
 * A payout either settled or it did not, and a reorg takes out the whole credit, so
 * unlike a refund there is no partial case: the amount must equal the entry's exactly.
 * The entry must also be of the expected kind, so a payout cannot be reversed as though
 * it were a deposit or a charge.
 */
async function requireUnreversedSettlement(
  tx: Queryable,
  args: {
    entryId: string | null;
    walletId: string;
    expectKind: 'payout' | 'deposit';
    expectDirection: 'debit_user' | 'credit_user';
    amountUc: number;
  },
): Promise<void> {
  if (args.entryId === null) return;

  const entry = await tx.one(
    'SELECT id, wallet_id, kind, direction, amount_uc FROM ledger_entries WHERE id = $1',
    [args.entryId],
  );
  if (entry === null || str(entry, 'wallet_id') !== args.walletId) {
    // §4 of errors.md: not found, or not visible — never distinguish the two.
    throw errors.not_found('No such ledger entry.');
  }
  if (str(entry, 'kind') !== args.expectKind || str(entry, 'direction') !== args.expectDirection) {
    throw fieldInvalid(
      'reverses_entry_id',
      'wrong_type',
      `that entry is not a ${args.expectKind}, so this is not the operation that reverses it`,
      { entry_kind: str(entry, 'kind'), expected_kind: args.expectKind },
    );
  }
  const entryUc = uc(entry, 'amount_uc');
  if (entryUc !== args.amountUc) {
    throw fieldInvalid(
      'amount_uc',
      'wrong_type',
      `a ${args.expectKind} is reversed in full or not at all`,
      { entry_amount_uc: entryUc, requested_uc: args.amountUc },
    );
  }

  const already = await tx.one(
    'SELECT id FROM ledger_entries WHERE reverses_entry_id = $1 AND kind = \'payment_reversal\'',
    [args.entryId],
  );
  if (already !== null) {
    throw fieldInvalid(
      'reverses_entry_id',
      'not_unique',
      'that entry has already been reversed',
      { reversal_entry_id: str(already, 'id') },
    );
  }
}

/* ===================================================================================
 * Host earnings, `docs/marketplace.md` §12.4.
 *
 * A community host's share of every charge on their GPU accrues to `provider_payable`
 * under the host's payee, inside the charge itself. These two move it: the release puts
 * what is owed onto the host's own balance, so an ordinary `debitPayout` can take it off
 * the platform in the same transaction, and the mirror undoes a release whose payout was
 * withdrawn. Neither is a refund and neither touches `revenue`.
 *
 * Each has a receipt subject of its own. `reversePayout` writes under
 * `(payout, payout_id, hour, 'adjustment')` and finalises at once, so a release under the
 * payout's subject would collide with the reversal of the same payout and one of the two
 * could never commit. The release's subject is the host payout request; the mirror's is
 * `hpx_` plus the request's ULID, derived rather than minted so a retried withdrawal names
 * the same subject.
 * =================================================================================== */

export type ReleaseHostEarningsRequest = {
  /** `host-release:<request_id>`, so a retried approval releases once. */
  idempotencyKey: string;
  /** The host's own wallet: where the release lands and where the payout leaves from. */
  walletId: string;
  /** The host's payee `providers` row, whose `provider_payable` comes down. */
  payeeProviderId: string;
  /** The host payout request this release funds: the release's receipt subject. */
  requestId: string;
  amountUc: number;
  receiptWhat: string;
  occurredAt: string;
};

/**
 * Releases what WATT owes a host onto the host's own balance. The Release shape.
 *
 * `refundable_uc` rises by the full amount, as a deposit's does: these are dollars WATT
 * owes the host, not promotional credit, and `debitPayout` lets only the refundable
 * portion leave. `refund.ts` counts it as money in for the same reason.
 */
export async function releaseHostEarningsInTransaction(
  tx: Queryable,
  request: ReleaseHostEarningsRequest,
): Promise<RefundResult> {
  assertIdempotencyKey(request.idempotencyKey);
  const amountUc = assertPositiveUc(request.amountUc, 'amount_uc');
  const occurredAtMs = parseInstant(request.occurredAt);
  if (!request.requestId.startsWith('hpr_')) {
    throw fieldInvalid('request_id', 'malformed', 'a release funds a host payout request (hpr_)');
  }

  const claimed = await claim(
    tx,
    { scope: request.walletId, method: 'LEDGER', path: 'host-release' },
    request.idempotencyKey,
    digest(request),
    occurredAtMs,
  );
  if (claimed.outcome === 'replay') {
    return { ...(JSON.parse(claimed.response.body) as RefundResult), replay: true };
  }

  const balance = await lockBalance(tx, request.walletId);
  const wallet = await requireSpendableWallet(tx, request.walletId);

  const postings = releasePostings({
    walletId: request.walletId,
    payeeProviderId: request.payeeProviderId,
    amountUc,
  });
  const balanceAfterUc = balance.balance_uc + balanceDelta(postings, request.walletId);
  const refundableAfterUc = Math.min(balance.refundable_uc + amountUc, balanceAfterUc);

  await tx.query(
    `UPDATE balances
        SET balance_uc = $2, refundable_uc = $3,
            lifetime_credited_uc = lifetime_credited_uc + $4,
            version = version + 1, updated_at = now()
      WHERE wallet_id = $1`,
    [request.walletId, balanceAfterUc, refundableAfterUc, amountUc],
  );

  const ref: ResourceRef = { type: 'adjustment', id: request.requestId };
  const receipt = await appendToReceipt(tx, {
    walletId: request.walletId,
    walletAddress: wallet.address,
    kind: 'adjustment',
    ref,
    direction: 'credit_user',
    what: request.receiptWhat,
    window: { from: request.occurredAt, to: request.occurredAt },
    amountUc,
    providerCostUc: 0,
    basis: { unit: 'none' },
    occurredAt: request.occurredAt,
    // There is one release per request (the key refuses a second), so the subject has ended.
    subjectEnded: true,
  });

  const entryId = newId('ledgerEntry');
  await tx.query(
    `INSERT INTO ledger_entries
       (id, wallet_id, kind, direction, amount_uc, balance_after_uc, source,
        ref_type, ref_id, receipt_id, idempotency_key_id, cost_basis, occurred_at)
     VALUES ($1, $2, 'adjustment', 'credit_user', $3, $4, 'balance', 'adjustment', $5, $6, $7,
             '{"unit":"none"}'::jsonb, $8)`,
    [
      entryId,
      request.walletId,
      amountUc,
      balanceAfterUc,
      request.requestId,
      receipt.receiptId,
      claimed.recordId,
      request.occurredAt,
    ],
  );
  await insertPostings(tx, entryId, postings, request.occurredAt);

  await enqueue(tx, {
    name: 'balance.changed',
    walletId: request.walletId,
    ref: { type: 'wallet', id: request.walletId },
    occurredAt: request.occurredAt,
    payload: {
      balance_uc: balanceAfterUc,
      held_uc: balance.held_uc,
      available_uc: balanceAfterUc - balance.held_uc,
      version: balance.version + 1,
      cause_entry_id: entryId,
    },
  });

  const result: RefundResult = {
    entryId,
    receiptId: receipt.receiptId,
    refundedUc: amountUc,
    balanceAfterUc,
    replay: false,
  };
  await complete(tx, claimed.recordId, jsonResponse(result), entryId, occurredAtMs);
  return result;
}

export type ReverseHostReleaseRequest = {
  /** `host-release-reversal:<request_id>`, so a retried withdrawal mirrors once. */
  idempotencyKey: string;
  walletId: string;
  requestId: string;
  /** The release entry being mirrored. Its legs are read, never rebuilt. */
  reversesEntryId: string;
  amountUc: number;
  receiptWhat: string;
  occurredAt: string;
};

/** The mirror's receipt subject: `hpx_` plus the request's ULID. See the block header. */
export function hostReleaseReversalSubject(requestId: string): string {
  if (!requestId.startsWith('hpr_')) {
    throw fieldInvalid('request_id', 'malformed', 'a release mirror belongs to a host payout request (hpr_)');
  }
  return `hpx_${requestId.slice(4)}`;
}

/**
 * Undoes a release whose payout was withdrawn: what WATT owes the host goes back up.
 *
 *     user_balance     / wal_host   +N
 *     provider_payable / prv_host   -N
 *
 * Written after `reversePayout` in the same transaction, which has put the money back on
 * the host's balance, so the balance and the refundable portion end where they were before
 * the approval and `payouts_clearing` nets to zero. Like the settlement reversals it has
 * no spendability gate: a correction must not be refused for the wallet it corrects.
 */
export async function reverseHostReleaseInTransaction(
  tx: Queryable,
  request: ReverseHostReleaseRequest,
): Promise<ChargeResult> {
  assertIdempotencyKey(request.idempotencyKey);
  const amountUc = assertPositiveUc(request.amountUc, 'amount_uc');
  const occurredAtMs = parseInstant(request.occurredAt);
  const subject = hostReleaseReversalSubject(request.requestId);

  const claimed = await claim(
    tx,
    { scope: request.walletId, method: 'LEDGER', path: 'host-release-reversal' },
    request.idempotencyKey,
    digest(request),
    occurredAtMs,
  );
  if (claimed.outcome === 'replay') {
    return { ...(JSON.parse(claimed.response.body) as ChargeResult), replay: true };
  }

  const balance = await lockBalance(tx, request.walletId);
  const wallet = await requireWallet(tx, request.walletId);

  const release = await tx.one(
    `SELECT wallet_id, kind, direction, amount_uc, ref_type, ref_id FROM ledger_entries WHERE id = $1`,
    [request.reversesEntryId],
  );
  if (
    release === null ||
    str(release, 'wallet_id') !== request.walletId ||
    str(release, 'kind') !== 'adjustment' ||
    str(release, 'direction') !== 'credit_user' ||
    str(release, 'ref_type') !== 'adjustment' ||
    str(release, 'ref_id') !== request.requestId
  ) {
    throw errors.not_found('No such host earnings release.');
  }
  if (uc(release, 'amount_uc') !== amountUc) {
    throw fieldInvalid('amount_uc', 'wrong_type', 'a release is reversed in full or not at all', {
      entry_amount_uc: uc(release, 'amount_uc'),
      requested_uc: amountUc,
    });
  }
  const already = await tx.one('SELECT id FROM ledger_entries WHERE reverses_entry_id = $1', [
    request.reversesEntryId,
  ]);
  if (already !== null) {
    throw fieldInvalid('reverses_entry_id', 'not_unique', 'that release has already been reversed', {
      reversal_entry_id: str(already, 'id'),
    });
  }

  const postings = reverseOf(await postingsOf(tx, request.reversesEntryId));
  const balanceAfterUc = balance.balance_uc + balanceDelta(postings, request.walletId);
  if (balanceAfterUc - balance.held_uc < 0) {
    throw errors.insufficient_balance('The released earnings are no longer on this balance.', {
      details: {
        balance_uc: balance.balance_uc,
        held_uc: balance.held_uc,
        available_uc: balance.balance_uc - balance.held_uc,
        required_uc: amountUc,
      },
    });
  }
  const refundableAfterUc = Math.min(Math.max(0, balance.refundable_uc - amountUc), balanceAfterUc);

  await tx.query(
    `UPDATE balances
        SET balance_uc = $2, refundable_uc = $3,
            lifetime_charged_uc = lifetime_charged_uc + $4,
            version = version + 1, updated_at = now()
      WHERE wallet_id = $1`,
    [request.walletId, balanceAfterUc, refundableAfterUc, amountUc],
  );

  const ref: ResourceRef = { type: 'adjustment', id: subject };
  const receipt = await appendToReceipt(tx, {
    walletId: request.walletId,
    walletAddress: wallet.address,
    kind: 'adjustment',
    ref,
    direction: 'debit_user',
    what: request.receiptWhat,
    window: { from: request.occurredAt, to: request.occurredAt },
    amountUc,
    providerCostUc: 0,
    basis: { unit: 'none' },
    occurredAt: request.occurredAt,
    subjectEnded: true,
  });

  const entryId = newId('ledgerEntry');
  await tx.query(
    `INSERT INTO ledger_entries
       (id, wallet_id, kind, direction, amount_uc, balance_after_uc, source,
        ref_type, ref_id, receipt_id, idempotency_key_id, reverses_entry_id,
        cost_basis, occurred_at)
     VALUES ($1, $2, 'adjustment', 'debit_user', $3, $4, 'balance', 'adjustment', $5,
             $6, $7, $8, '{"unit":"none"}'::jsonb, $9)`,
    [
      entryId,
      request.walletId,
      amountUc,
      balanceAfterUc,
      subject,
      receipt.receiptId,
      claimed.recordId,
      request.reversesEntryId,
      request.occurredAt,
    ],
  );
  await insertPostings(tx, entryId, postings, request.occurredAt);

  await enqueue(tx, {
    name: 'balance.changed',
    walletId: request.walletId,
    ref: { type: 'wallet', id: request.walletId },
    occurredAt: request.occurredAt,
    payload: {
      balance_uc: balanceAfterUc,
      held_uc: balance.held_uc,
      available_uc: balanceAfterUc - balance.held_uc,
      version: balance.version + 1,
      cause_entry_id: entryId,
    },
  });

  const result: ChargeResult = {
    entryId,
    receiptId: receipt.receiptId,
    chargedUc: amountUc,
    balanceAfterUc,
    availableAfterUc: balanceAfterUc - balance.held_uc,
    replay: false,
  };
  await complete(tx, claimed.recordId, jsonResponse(result), entryId, occurredAtMs);
  return result;
}

/**
 * The wallet, with no spendability gate.
 *
 * `requireSpendableWallet` refuses a sanctioned wallet, which is right for a deposit, a
 * payout or a grant: those move money at someone's request. A reversal corrects a
 * movement that already happened. Refusing it would leave `payouts_clearing` or
 * `deposits_clearing` permanently unbalanced, with the user holding credits the chain
 * does not back. Sanctions stop money leaving; they must not stop the books from
 * closing. The wallet must still exist.
 */
async function requireWallet(tx: Queryable, walletId: string): Promise<{ address: string }> {
  const wallet = await tx.one('SELECT id, address FROM wallets WHERE id = $1', [walletId]);
  if (wallet === null) throw errors.not_found('No such wallet.');
  return { address: str(wallet, 'address') };
}

async function requireSpendableWallet(
  tx: Queryable,
  walletId: string,
): Promise<{ address: string }> {
  const wallet = await tx.one(
    'SELECT id, address, status, sanctions_status FROM wallets WHERE id = $1',
    [walletId],
  );
  if (wallet === null) throw errors.not_found('No such wallet.');
  if (str(wallet, 'sanctions_status') === 'blocked') throw walletSanctioned();
  return { address: str(wallet, 'address') };
}

function parseInstant(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    throw fieldInvalid('occurred_at', 'malformed', 'must be a valid RFC3339 instant');
  }
  return ms;
}

function digest(request: Record<string, unknown>): string {
  const { idempotencyKey: _unused, ...rest } = request;
  return createHash('sha256').update(canonicalJson(rest), 'utf8').digest('hex');
}

function jsonResponse(result: unknown): {
  status: number;
  body: string;
  headers: Record<string, string>;
} {
  return {
    status: 200,
    body: JSON.stringify(result),
    headers: { 'content-type': 'application/json' },
  };
}

export { uc };
