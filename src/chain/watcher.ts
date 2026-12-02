/**
 * The deposit watcher: confirmation depth, crediting, and reorgs.
 *
 * Three rules.
 *
 * 1. Credit at depth, not on detection. `spec/data-model.md` §8.2 freezes the depth at
 * 12 blocks. A deposit credited on detection can be spent and then taken away; waiting
 * twelve blocks is what makes the third rule rare.
 *
 * 2. An ETH top-up is priced when the transfer confirms. Not when the intent is made,
 * which is why `topup_intents.requested_uc` is null for ETH, and not at detection:
 * `deposits.credited_uc` has `CHECK (credited_uc > 0)` and no correct number exists
 * until the rate is read. So an ETH deposit row is created at confirmation, already
 * priced, with the rate stored on it permanently.
 *
 * 3. A reorg into an already-spent balance fails. `spec/events.md` §3.4: "the reversal
 * is a real debit and `balances.balance_uc >= 0` is a constraint, so a reversal that
 * would overdraw **fails**, the deposit is marked `reorged`, and an `incidents` row of
 * kind `payment_anomaly` is opened for a human. **The ledger never goes negative to
 * resolve a reorg.**"
 *
 * The third rule is a trade stated in the contract: a known, recorded loss is preferred
 * to a negative balance. Do not "fix" it by allowing a negative balance, clawing back
 * from a later deposit, or writing off silently. Each replaces a known loss with an
 * unaudited one.
 */

import { creditForDeposit } from '../../test/harness/money.ts';
import { adjustmentWhat, depositWhat } from '../receipts/reference.ts';
import type { SettlementContext } from '../payments/context.ts';
import { debitEntryId } from '../payments/ledger-port.ts';
import type { DepositRow } from '../payments/ports.ts';
import { ASSET_DECIMALS, CHAIN_ID, CONFIRMATION_DEPTH, isAsset, normalizeAddress } from './constants.ts';
import { fromChainError } from './errors.ts';
import type { ChainTransactionView } from './ports.ts';

/**
 * How long a credited deposit stays under reorg watch, in blocks past its own.
 *
 * This figure is chosen here; the spec freezes the credit depth at 12 and does not say
 * when watching stops. A watcher that re-reads every deposit ever made grows without
 * bound, and one that stops at 12 would miss the reorg that is 13 deep, the only kind
 * that can still hurt, because everything shallower is caught before the credit lands.
 *
 * 64 blocks is roughly five times the credit depth. It is cheap and covers a reorg far
 * deeper than any this chain has seen.
 */
export const REORG_WATCH_DEPTH = 64;

export type CreditOutcome =
  | { kind: 'waiting'; deposit: DepositRow; confirmations: number }
  | { kind: 'credited'; deposit: DepositRow }
  | { kind: 'already_credited'; deposit: DepositRow }
  | { kind: 'vanished'; deposit: DepositRow };

/** Advance every deposit that is still waiting on the chain. */
export async function pollDeposits(ctx: SettlementContext): Promise<CreditOutcome[]> {
  const out: CreditOutcome[] = [];
  for (const deposit of await ctx.deposits.listPending()) {
    out.push(await advanceDeposit(ctx, deposit));
  }
  return out;
}

export async function advanceDeposit(
  ctx: SettlementContext,
  deposit: DepositRow,
): Promise<CreditOutcome> {
  if (deposit.state === 'credited') return { kind: 'already_credited', deposit };
  const txHash = deposit.txHash;
  if (txHash === null) return { kind: 'waiting', deposit, confirmations: 0 };

  let tx: ChainTransactionView | null;
  let confirmations: number;
  try {
    tx = await ctx.chain.getTransaction(txHash);
    confirmations = tx === null ? 0 : await ctx.chain.confirmations(txHash);
  } catch (error: unknown) {
    throw fromChainError(error);
  }

  if (tx === null || tx.reverted) {
    // Gone before it was ever credited, so there is nothing to reverse: the user's
    // balance never saw it.
    //
    // Absent once is not gone for good. A reorg usually drops a transaction and then
    // re-includes it, and for a relayed EIP-3009 top-up the USDG is already in the
    // treasury. Marking this `failed` on the first absent read would put the deposit and
    // its intent into states no poller looks at again (`listPending` excludes `failed`,
    // `findOpenForTransfer` matches only `open` and `submitted`), and the user would
    // never be credited for money the treasury holds.
    //
    // So it gets the same window a credited deposit gets before it is declared gone, and
    // stays in `confirming` meanwhile, which keeps it in the poller's hands.
    const head = await ctx.chain.head();
    const settled =
      tx?.reverted === true ||
      deposit.blockNumber === null ||
      head - deposit.blockNumber > REORG_WATCH_DEPTH;
    if (!settled) {
      return {
        kind: 'waiting',
        deposit: await ctx.deposits.update(deposit.id, { state: 'confirming', confirmations: 0 }),
        confirmations: 0,
      };
    }
    const failed = await ctx.deposits.update(deposit.id, { state: 'failed', confirmations: 0 });
    // The intent fails with it, so the wallet is not left polling an intent that will
    // never settle.
    if (deposit.intentId !== null) await ctx.intents.update(deposit.intentId, { state: 'failed' });
    return { kind: 'vanished', deposit: failed };
  }

  if (confirmations < CONFIRMATION_DEPTH) {
    return {
      kind: 'waiting',
      deposit: await ctx.deposits.update(deposit.id, { state: 'confirming', confirmations }),
      confirmations,
    };
  }

  return { kind: 'credited', deposit: await creditDeposit(ctx, deposit, tx, confirmations) };
}

/**
 * Put a confirmed deposit on the balance.
 *
 * The idempotency key is `deposit:<chain_id>:<tx_hash>:<log_index>`, from
 * `spec/ledger.md` §6.5. It is keyed on the log, not the transaction, "so two transfers
 * in one transaction credit twice and one transfer retried credits once. This is the key
 * that makes 'a double-spent authorisation credits exactly once' true."
 */
async function creditDeposit(
  ctx: SettlementContext,
  deposit: DepositRow,
  tx: ChainTransactionView,
  confirmations: number,
): Promise<DepositRow> {
  const confirmedAt = ctx.clock.nowIso();
  const result = await ctx.ledger.creditDeposit({
    idempotencyKey: creditKeyFor(deposit),
    walletId: deposit.walletId,
    depositId: deposit.id,
    asset: deposit.asset,
    // `refundable_uc` goes up by the full amount inside the ledger: this money was
    // actually deposited, and a payout may take it back. A grant does not raise it.
    creditedUc: deposit.creditedUc,
    receiptWhat: depositWhat(deposit.asset),
    receiptWindow: { from: deposit.detectedAt, to: confirmedAt },
    occurredAt: confirmedAt,
  });

  const credited = await ctx.deposits.update(deposit.id, {
    state: 'credited',
    confirmations,
    blockNumber: tx.blockNumber,
    ledgerEntryId: result.entryId,
    receiptId: result.receiptId,
    confirmedAt,
    creditedAt: confirmedAt,
    /* A deposit back on the canonical chain is not reorged, so `reorged_at` is cleared.
     * `reverseReorgedDeposit` uses `reorged_at` as the reversal's `occurredAt`, which
     * makes a re-presented row replay instead of being refused as a reused key. A stale
     * value would date this deposit's second reversal to its first reorg.
     *
     * `reversal_entry_id` is kept. It is the one place the row points at what happened
     * to the previous credit, and nothing branches on it: whether a credit is already
     * reversed is the ledger's question. */
    reorgedAt: null,
  });

  if (deposit.intentId !== null) {
    await ctx.intents.update(deposit.intentId, { state: 'settled', depositId: deposit.id });
  }

  await ctx.events.publish({
    name: 'deposit.confirmed',
    walletId: deposit.walletId,
    ref: { type: 'deposit', id: deposit.id },
    payload: {
      deposit_id: credited.id,
      asset: credited.asset,
      asset_amount: credited.assetAmount,
      asset_decimals: credited.assetDecimals,
      credited_uc: credited.creditedUc,
      rate_uc_per_whole_unit: credited.rateUcPerWholeUnit,
      rate_source: credited.rateSource,
      method: credited.method,
      tx_hash: credited.txHash,
      log_index: credited.logIndex,
      block_number: credited.blockNumber,
      entry_id: result.entryId,
      receipt_id: result.receiptId,
    },
    occurredAt: confirmedAt,
  });

  return credited;
}

export function depositKey(deposit: DepositRow): string {
  return `deposit:${deposit.chainId}:${deposit.txHash}:${deposit.logIndex}`;
}

/**
 * The idempotency key for this credit of a deposit.
 *
 * Normally `depositKey`. For a deposit that was reversed out by a reorg and whose
 * transaction has come back on the canonical chain, the key carries the reversal's
 * entry id.
 *
 * A reversal debits the balance but leaves the credit's key consumed in the ledger.
 * Re-inclusion of the same transaction (same hash, same log index, the ordinary outcome
 * of a reorg) under the same key would make the ledger replay: it would return the
 * original entry id and move no money, and the row would read `credited` while the
 * balance stayed at zero. Every invariant would hold, because no posting is written.
 *
 * Keying on the reversal makes the second credit a different call. It stays idempotent
 * under repeated presentation of the same re-mined log, because the reversal id does
 * not change.
 */
export function creditKeyFor(deposit: DepositRow): string {
  const base = depositKey(deposit);
  return deposit.reversalEntryId === null ? base : `${base}:after:${deposit.reversalEntryId}`;
}

/**
 * The idempotency key for this reversal of a deposit; the mirror of `creditKeyFor`.
 *
 * The spec names no key for this. `deposit-reversal:<deposit_id>:of:<credit_entry_id>`
 * is this repository's own convention.
 *
 * The key carries the credit entry it reverses because a deposit can be credited more
 * than once: a reorg that drops a transaction usually re-includes it, so credit, reorg,
 * re-confirm, reorg is an ordinary sequence. A key on the deposit alone would be
 * presented again for the second reversal. A ledger that replays on the key alone would
 * return the first reversal's entry id and move no money, leaving the wallet with
 * credit the chain no longer backs. PostgreSQL would answer `idempotency_key_reuse`
 * (§6.2), and the throw would stop `pollReorgs` for every other deposit in the batch.
 *
 * `ledger_entry_id` is the half of the pair to key on, not `reversal_entry_id`: it is
 * the entry being mirrored, it is what `requireUnreversedSettlement` refuses a second
 * reversal of, and it does not change when the reversal lands, so a retried reversal of
 * one credit presents the same key and replays as §6 requires.
 *
 * A deposit with no credit entry has nothing to reverse and the ledger refuses it by
 * `reverses_entry_id`. It keeps the bare key.
 */
export function reversalKeyFor(deposit: DepositRow): string {
  const base = `deposit-reversal:${deposit.id}`;
  return deposit.ledgerEntryId === null ? base : `${base}:of:${deposit.ledgerEntryId}`;
}

/* ------------------------------------------------------- plain transfers in */

export type IngestOutcome =
  | { kind: 'no_matching_intent'; txHash: string }
  | { kind: 'waiting'; txHash: string; confirmations: number }
  | { kind: 'already_credited'; deposit: DepositRow }
  | { kind: 'credited'; deposit: DepositRow }
  /** Reversed out by a reorg, back on the canonical chain, and credited again. */
  | { kind: 'recredited'; deposit: DepositRow };

/**
 * Take in a plain transfer an indexer saw, and credit it if it belongs to an open intent.
 *
 * This is the ETH path. EIP-3009 is a token standard and ETH is not a token, so there is
 * no authorisation to relay: the user sends the ETH themselves and it is recognised
 * here. The deposit row is created here, at confirmation, because its `credited_uc` is
 * priced by the rate at that moment and `CHECK (credited_uc > 0)` leaves no room for a
 * placeholder.
 *
 * Safe to call with the same transfer any number of times: `deposits_log` is unique on
 * `(chain_id, tx_hash, log_index)` and the ledger key is the same log, so a re-presented
 * transfer is recognised and never credited twice.
 */
export async function ingestTransfer(
  ctx: SettlementContext,
  tx: ChainTransactionView,
): Promise<IngestOutcome> {
  if (tx.kind === 'seal' || tx.reverted) return { kind: 'no_matching_intent', txHash: tx.hash };
  if (!isAsset(tx.asset)) return { kind: 'no_matching_intent', txHash: tx.hash };
  if (normalizeAddress(tx.to, 'to') !== ctx.treasury.address) {
    return { kind: 'no_matching_intent', txHash: tx.hash };
  }

  const known = await ctx.deposits.findByLog(CHAIN_ID, tx.hash, tx.logIndex);
  if (known !== null) {
    if (known.state === 'credited') return { kind: 'already_credited', deposit: known };
    if (known.state === 'failed') {
      // Re-crediting a deposit that was declared dead needs a human, not a poller: the
      // reason it was declared dead may have been something other than a reorg.
      return { kind: 'no_matching_intent', txHash: tx.hash };
    }
    return creditOrAdvance(ctx, known, tx);
  }

  // Beyond this point a transfer nobody announced is attributed to an intent, which is
  // the ETH path only. A USDG top-up arrives as a relayed authorisation and already has
  // its row by the time anything is observed, so a USDG transfer reaching here is either
  // that row (found above) or unsolicited money, and guessing which intent it belongs to
  // could credit one intent twice.
  if (tx.asset !== 'ETH') return { kind: 'no_matching_intent', txHash: tx.hash };

  const payer = normalizeAddress(tx.from, 'from');
  const wallet = await ctx.wallets.findByAddress(payer, CHAIN_ID);
  if (wallet === null) return { kind: 'no_matching_intent', txHash: tx.hash };

  const intent = await ctx.intents.findOpenForTransfer({
    walletId: wallet.id,
    asset: tx.asset,
    assetAmount: tx.value,
    nowIso: ctx.clock.nowIso(),
  });
  if (intent === null) return { kind: 'no_matching_intent', txHash: tx.hash };

  const confirmations = await ctx.chain.confirmations(tx.hash);
  if (confirmations < CONFIRMATION_DEPTH) {
    return { kind: 'waiting', txHash: tx.hash, confirmations };
  }

  // Priced now: the rate is the one in force when the transfer confirms.
  const rate = await ctx.rates.rateFor(tx.asset, ctx.clock.nowIso());
  // The shared reference implementation, for its two guards: the `credited > MAX_UC`
  // refusal and the closing `assertUc`. Without them a credit above `MAX_UC` would pass
  // a `Number.isInteger` check as an imprecise double and throw on every later read of
  // the row.
  const creditedUc = creditForDeposit(tx.value, ASSET_DECIMALS[tx.asset], rate.rateUcPerWholeUnit);
  const detectedAt = ctx.clock.nowIso();

  const row: DepositRow = {
    id: ctx.ids.deposit(),
    walletId: wallet.id,
    intentId: intent.id,
    asset: tx.asset,
    assetAmount: tx.value,
    assetDecimals: ASSET_DECIMALS[tx.asset],
    creditedUc,
    rateUcPerWholeUnit: rate.rateUcPerWholeUnit,
    rateSource: rate.rateSource,
    rateAt: rate.rateAt,
    method: 'transfer',
    chainId: CHAIN_ID,
    txHash: tx.hash,
    logIndex: tx.logIndex,
    blockNumber: tx.blockNumber,
    confirmations,
    authorizer: payer,
    // A plain transfer carries no authorisation, so `deposits_authorization` does not
    // apply to it and `deposits_log` is the guard that does.
    authorizationNonce: null,
    state: 'detected',
    ledgerEntryId: null,
    receiptId: null,
    reorgedAt: null,
    reversalEntryId: null,
    detectedAt,
    confirmedAt: null,
    creditedAt: null,
  };

  const inserted = await ctx.deposits.insert(row);
  return { kind: 'credited', deposit: await creditDeposit(ctx, inserted, tx, confirmations) };
}

async function creditOrAdvance(
  ctx: SettlementContext,
  deposit: DepositRow,
  tx: ChainTransactionView,
): Promise<IngestOutcome> {
  const confirmations = await ctx.chain.confirmations(tx.hash);
  if (confirmations < CONFIRMATION_DEPTH) {
    // `waiting`, not `credited`. An indexer loop keying off the outcome must not be told
    // a deposit landed when it is still short of the confirmation depth.
    await ctx.deposits.update(deposit.id, { state: 'confirming', confirmations });
    return { kind: 'waiting', txHash: tx.hash, confirmations };
  }
  if (deposit.reorgedAt !== null) {
    return { kind: 'recredited', deposit: await recreditReorgedDeposit(ctx, deposit, tx, confirmations) };
  }
  return { kind: 'credited', deposit: await creditDeposit(ctx, deposit, tx, confirmations) };
}

/**
 * A deposit that was reversed out by a reorg, whose transaction is back at depth.
 *
 * The money is in the treasury again, so the user is owed again, and the credit goes
 * through the ledger like any other. It also opens an incident: the public books now
 * carry a credit, a debit and a second credit against one deposit row, and a person
 * should see that before a reconciliation does.
 *
 * `reorged_at` and `reversal_entry_id` are kept. The ledger is append-only and so is
 * this row's history: clearing them would erase the only record that the reversal
 * happened, and `reversal_entry_id` is what the new credit's idempotency key is built
 * from.
 */
async function recreditReorgedDeposit(
  ctx: SettlementContext,
  deposit: DepositRow,
  tx: ChainTransactionView,
  confirmations: number,
): Promise<DepositRow> {
  const credited = await creditDeposit(ctx, deposit, tx, confirmations);
  await ctx.incidents.open({
    kind: 'payment_anomaly',
    walletId: deposit.walletId,
    refType: 'deposit',
    refId: deposit.id,
    // Not critical: nobody is out of pocket and the ledger is right. It needs review,
    // not a page.
    severity: 'medium',
    detail: {
      reason: 'a reorged-out deposit came back on the canonical chain and was credited again',
      deposit_id: deposit.id,
      credited_uc: deposit.creditedUc,
      first_entry_id: deposit.ledgerEntryId,
      reversal_entry_id: deposit.reversalEntryId,
      recredit_entry_id: credited.ledgerEntryId,
      tx_hash: deposit.txHash,
      block_number: tx.blockNumber,
    },
    openedAt: ctx.clock.nowIso(),
  });
  return credited;
}


/* --------------------------------------------------------------- reorgs */

export type ReorgOutcome =
  | { kind: 'intact'; deposit: DepositRow }
  | { kind: 'reversed'; deposit: DepositRow; reversalEntryId: string }
  | { kind: 'reversal_refused'; deposit: DepositRow; incidentId: string; reason: string };

/** Re-read every credited deposit still shallow enough to be reorged out. */
export async function pollReorgs(ctx: SettlementContext): Promise<ReorgOutcome[]> {
  const head = await ctx.chain.head();
  const out: ReorgOutcome[] = [];
  for (const deposit of await ctx.deposits.listReorgWatch()) {
    if (deposit.blockNumber !== null && head - deposit.blockNumber > REORG_WATCH_DEPTH) continue;
    out.push(await checkForReorg(ctx, deposit));
  }
  return out;
}

export async function checkForReorg(
  ctx: SettlementContext,
  deposit: DepositRow,
): Promise<ReorgOutcome> {
  if (deposit.txHash === null) return { kind: 'intact', deposit };
  let tx: ChainTransactionView | null;
  try {
    tx = await ctx.chain.getTransaction(deposit.txHash);
  } catch (error: unknown) {
    throw fromChainError(error);
  }
  if (tx !== null && !tx.reverted) return { kind: 'intact', deposit };
  return reverseReorgedDeposit(ctx, deposit);
}

/**
 * Take a reorged deposit back off the balance, or record that we could not.
 *
 * The reversal is an ordinary debit through the ledger (`spec/ledger.md` rule 6 has no
 * exception for settlement) and it is allowed to fail. When it does, nothing is forced:
 * the deposit is marked `reorged` with no `reversal_entry_id`, an incident is opened,
 * and `deposit.reorged` is emitted with `reversal_entry_id: null` so the public books
 * and the safety queue both see what happened.
 *
 * Whether a credit is already reversed is the ledger's question, not the row's.
 * `reversal_entry_id` records that a reversal happened; it does not say which credit it
 * reversed. A deposit that is credited, reorged, re-confirmed and reorged again has two
 * credits and one such field, so a guard on `state === 'reorged'` with a non-null
 * `reversal_entry_id` would report the second credit as reversed while it sat on the
 * balance, withdrawable and unbacked. This function therefore has no such guard. The
 * ledger's `requireUnreversedSettlement` refuses a second reversal of the same entry
 * however the key is spelled.
 *
 * A refused reversal leaves `reorged` with a null `reversal_entry_id`. The next poll may
 * try again, and `openReorgAnomaly` is idempotent on the deposit.
 */
async function reverseReorgedDeposit(
  ctx: SettlementContext,
  handed: DepositRow,
): Promise<ReorgOutcome> {
  /* Re-read before acting, and act on what the table says, not on the caller's copy.
   *
   * Every input to a reversal comes off this row: which credit is being taken back
   * (`ledger_entry_id`, half the idempotency key), how much, and when. A caller that
   * read a deposit and then awaited anything may hold a row describing a credit that has
   * since been reversed and replaced. Those fields move together, so a stale row gives a
   * coherent wrong answer: the reversal keys on the old credit, replays the old
   * reversal, reports success, and leaves the new credit on the balance. One read here
   * makes correctness independent of the caller's freshness. */
  const deposit = (await ctx.deposits.findById(handed.id)) ?? handed;
  /* The row's own reorg time when it has one, otherwise the clock.
   *
   * The ledger keys a reversal on `deposit-reversal:<deposit_id>:of:<credit_entry_id>`
   * and compares the digest of the whole request, `occurredAt` included. A fresh
   * timestamp on a re-presented row would be a different request under a completed key,
   * which is `idempotency_key_reuse`, not the replay §6 promises. Reusing the recorded
   * `reorged_at` makes the second call byte-identical to the first, so it replays and
   * returns the original reversal. This is safe only because a re-credit clears
   * `reorged_at`: a deposit reorged, re-confirmed and reorged again gets a fresh
   * timestamp for its second reversal. */
  const reorgedAt = deposit.reorgedAt ?? ctx.clock.nowIso();
  try {
    const result = await ctx.ledger.reverseDeposit({
      // Keyed on the credit being reversed, not on the deposit: a deposit that is
      // credited, reorged, re-confirmed and reorged again owes two reversals, and one
      // key covers only one. See `reversalKeyFor`.
      idempotencyKey: reversalKeyFor(deposit),
      walletId: deposit.walletId,
      depositId: deposit.id,
      asset: deposit.asset,
      amountUc: deposit.creditedUc,
      reversesEntryId: deposit.ledgerEntryId,
      receiptWhat: adjustmentWhat('deposit reorged'),
      receiptWindow: { from: deposit.creditedAt ?? deposit.detectedAt, to: reorgedAt },
      occurredAt: reorgedAt,
    });
    const reversalEntryId = debitEntryId(result);
    const reversed = await ctx.deposits.update(deposit.id, {
      state: 'reorged',
      reorgedAt,
      reversalEntryId,
      confirmations: 0,
    });
    /* One reorg is one event. A replay means this credit was already reversed and
     * already announced, and emitting again would make the public books record the same
     * reversal twice. The ledger reports which case this is. */
    if (!result.replay) {
      await emitReorged(ctx, reversed, reversalEntryId, result.balanceAfterUc);
    }
    return { kind: 'reversed', deposit: reversed, reversalEntryId };
  } catch (error: unknown) {
    const code = (error as { code?: unknown }).code;
    if (code !== 'insufficient_balance') throw error;

    const balance = await ctx.ledger.balanceOf(deposit.walletId);
    const incident = await ctx.incidents.open({
      kind: 'payment_anomaly',
      walletId: deposit.walletId,
      refType: 'deposit',
      refId: deposit.id,
      // Critical: this is real money lost, not a degraded service, and it does not
      // resolve by waiting.
      severity: 'critical',
      detail: {
        reason: 'a reorged deposit could not be reversed because the credit was already spent',
        deposit_id: deposit.id,
        credited_uc: deposit.creditedUc,
        balance_uc: balance.balanceUc,
        held_uc: balance.heldUc,
        shortfall_uc: deposit.creditedUc - (balance.balanceUc - balance.heldUc),
        tx_hash: deposit.txHash,
        block_number: deposit.blockNumber,
        guidance:
          'The ledger never goes negative to resolve a reorg (spec/events.md §3.4). ' +
          'A correction is a new adjustment entry decided by a human, not a repair here.',
      },
      openedAt: reorgedAt,
    });
    const marked = await ctx.deposits.update(deposit.id, {
      state: 'reorged',
      reorgedAt,
      reversalEntryId: null,
      confirmations: 0,
    });
    await emitReorged(ctx, marked, null, balance.balanceUc);
    return {
      kind: 'reversal_refused',
      deposit: marked,
      incidentId: incident.id,
      reason: 'insufficient_balance',
    };
  }
}

async function emitReorged(
  ctx: SettlementContext,
  deposit: DepositRow,
  reversalEntryId: string | null,
  balanceAfterUc: number,
): Promise<void> {
  await ctx.events.publish({
    name: 'deposit.reorged',
    walletId: deposit.walletId,
    ref: { type: 'deposit', id: deposit.id },
    payload: {
      deposit_id: deposit.id,
      credited_uc: deposit.creditedUc,
      reversal_entry_id: reversalEntryId,
      tx_hash: deposit.txHash,
      block_number: deposit.blockNumber,
      balance_after_uc: balanceAfterUc,
    },
    occurredAt: deposit.reorgedAt ?? ctx.clock.nowIso(),
  });
}
