/**
 * Payouts: taking back credits that were not spent.
 *
 * ## A payout is not a refund
 *
 * A payout moves value off the platform and debits a balance. A refund is the ledger
 * primitive that reverses a charge and credits a balance. They move money in opposite
 * directions. The resource is `payouts`, the error codes are
 * `payout_blocked_machine_running`, `payout_exceeds_refundable`,
 * `payout_asset_unavailable` and `payout_already_in_flight`, and nothing in this file
 * calls a payout a refund.
 *
 * ## The rules, and where each one lives
 *
 * | Rule | Here |
 * |---|---|
 * | A session, never an API key | `assertSessionCredential`: a stolen key must not be able to move money off the platform |
 * | To the wallet that paid in, in the asset it paid with | `destinationAddress` is the caller's own address and the asset is checked against real deposits; neither is taken from the body |
 * | Blocked while a machine runs | `payout_blocked_machine_running` |
 * | Only the refundable portion | `payout_exceeds_refundable`: granted credit never leaves |
 * | One at a time | `payouts_one_in_flight`, a partial unique index, not a lookup |
 *
 * ## Debited on submission, not on confirmation
 *
 * `spec/openapi.yaml` `/v1/payouts`: "The balance is debited when the payout is
 * **submitted**, not when it confirms, so the same balance cannot fund two payouts." A
 * failed transfer is put back with a reversal.
 *
 * So `createPayout` debits first, then sends. Sending first would leave a window in
 * which the chain has the money and the balance still shows it, and a second payout
 * request landing in that window would be funded by money that is already gone.
 * Debiting first can only fail the other way: the debit is held and the transfer never
 * happens, which a reversal recovers.
 */

import { ASSET_DECIMALS, CHAIN_ID, CONFIRMATION_DEPTH, isAsset } from '../chain/constants.ts';
import { fromChainError } from '../chain/errors.ts';
import { netOfNetworkFee, payoutBaseUnits } from '../chain/rates.ts';
import type { ChainTransactionView } from '../chain/ports.ts';
import { payoutWhat } from '../receipts/reference.ts';
import type { Caller, RequestMeta, SettlementContext } from './context.ts';
import { assetUnsupported, internalError, settlementError, validationFailed } from './errors.ts';
import { assertSessionCredential, assertWalletMayMove } from './guards.ts';
import { screenMoneyMovement } from './sanctions.ts';
import { assertMoneyFields, readAmountUc } from './money.ts';
import {
  canonicalRequestDigest,
  idempotencyScope,
  idempotentCall,
  type HandlerResult,
  type WireResponse,
} from './idempotency.ts';
import { debitEntryId } from './ledger-port.ts';
import { isUniqueViolation, type PayoutRow, type PayoutStore } from './ports.ts';
import { payoutView } from './views.ts';

const PAYOUTS_PATH = '/v1/payouts';

/** Money leaving waits the same twelve blocks as money arriving. */
export { CONFIRMATION_DEPTH };

export function createPayoutHandler(ctx: SettlementContext) {
  return async function createPayout(
    caller: Caller,
    body: unknown,
    meta: RequestMeta,
  ): Promise<WireResponse> {
    return idempotentCall(
      {
        port: ctx.idempotency,
        key: meta.idempotencyKey,
        scope: idempotencyScope({ walletId: caller.walletId, method: 'POST', path: PAYOUTS_PATH }),
        digest: canonicalRequestDigest({ method: 'POST', path: PAYOUTS_PATH, body }),
        nowIso: ctx.clock.nowIso(),
        requestId: meta.requestId,
      },
      async (): Promise<HandlerResult> => {
        assertSessionCredential(caller);
        // Screened live first; the screener writes the result to
        // `wallets.sanctions_status`, which the check below and the ledger both read.
        // `'unchecked'` is the default and the matrix refuses it, so a cached check
        // first would refuse every first-time payout. See `sanctions.ts`.
        //
        // A check, not `screenThenMove`, because the irreversible step, `debitAndSend`,
        // is reached only from this handler after this line, and a closure around it
        // would have to start above the balance arithmetic that decides what to send.
        await screenMoneyMovement(ctx.sanctions, {
          address: caller.address,
          walletId: caller.walletId,
          action: 'payout',
        });
        assertWalletMayMove(caller, 'payout');

        if (typeof body !== 'object' || body === null || Array.isArray(body)) {
          throw settlementError('bad_request', 'We could not read that request body.');
        }
        assertMoneyFields(body);
        const fields = body as Record<string, unknown>;

        const asset = fields['asset'];
        if (!isAsset(asset)) throw assetUnsupported();
        if (fields['amount_uc'] === undefined) {
          throw validationFailed([
            { path: 'amount_uc', code: 'required', message: 'Say how much to take out.' },
          ]);
        }
        const amountUc = readAmountUc(fields['amount_uc'], 'amount_uc', { min: 1 });

        // The two checks that need no balance read come first.
        const running = await ctx.machines.runningInstanceIds(caller.walletId);
        if (running.length > 0) {
          throw settlementError(
            'payout_blocked_machine_running',
            'Stop your machine first. A running meter and a shrinking balance cannot be squared up afterwards.',
            { instance_ids: running },
          );
        }

        const inFlight = await ctx.payouts.findInFlight(caller.walletId);
        if (inFlight !== null) {
          throw settlementError('payout_already_in_flight', 'One payout at a time. Wait for that one.', {
            payout_id: inFlight.id,
          });
        }

        // "Payouts return the asset that paid in." Asked of the deposits, not of the
        // body: an asset nobody deposited cannot be sent back.
        const deposited = await ctx.deposits.creditedAssets(caller.walletId);
        if (!deposited.includes(asset)) {
          throw settlementError(
            'payout_asset_unavailable',
            'Credits go back in the asset they came in as, and nothing came in as that one.',
            { available_assets: deposited },
          );
        }

        const balance = await ctx.ledger.balanceOf(caller.walletId);
        if (amountUc > balance.refundableUc) {
          throw settlementError(
            'payout_exceeds_refundable',
            'Only what you put in can come back out. Promotional credit stays on the platform.',
            {
              refundable_uc: balance.refundableUc,
              granted_uc: Math.max(0, balance.balanceUc - balance.refundableUc),
              requested_uc: amountUc,
            },
          );
        }

        // Entitlement first, then finality. Asking for more than was put in is wrong
        // however long the caller waits, so it must not be answered with "wait".
        await assertFinalityClearsPayout(ctx, caller.walletId, amountUc, balance.refundableUc);

        // Netting, last of the refusals (`spec/errors.md` §9.1), because it is the only
        // one that costs a fee quote.
        const fee = netOfNetworkFee(amountUc, await ctx.fees.transferFeeUc(asset));
        if (fee.netUc <= 0) {
          throw settlementError(
            'payout_below_network_fee',
            'That is less than the cost of sending it, so there would be nothing to send. Take out more at once.',
            {
              requested_uc: fee.requestedUc,
              network_fee_uc: fee.networkFeeUc,
              net_uc: fee.netUc,
            },
          );
        }

        // `net_uc`, not `amount_uc`: `amountUc` leaves the balance and `netUc` is what
        // the transfer moves. The gross is debited, the net is sent, and the fee posts
        // to `revenue / payout_fee` in the same ledger entry.
        const rate = await ctx.rates.rateFor(asset, ctx.clock.nowIso());
        const assetAmount = payoutBaseUnits(fee.netUc, ASSET_DECIMALS[asset], rate);
        const requestedAt = ctx.clock.nowIso();

        const row: PayoutRow = {
          id: ctx.ids.payout(),
          walletId: caller.walletId,
          asset,
          amountUc,
          networkFeeUc: fee.networkFeeUc,
          // Computed by the database in production (`GENERATED ALWAYS AS
          // (amount_uc - network_fee_uc) STORED`) and set here only so the row is
          // complete before it is inserted. The insert never sends it, and the row that
          // comes back carries PostgreSQL's value.
          netUc: fee.netUc,
          assetAmount,
          assetDecimals: ASSET_DECIMALS[asset],
          rateUcPerWholeUnit: rate.rateUcPerWholeUnit,
          rateAt: rate.rateAt,
          // The caller's own address, always. Never a field in the request body, so a
          // stolen session cannot redirect a payout.
          destinationAddress: caller.address,
          state: 'requested',
          blockedReason: null,
          chainId: CHAIN_ID,
          txHash: null,
          blockNumber: null,
          confirmations: 0,
          holdId: null,
          ledgerEntryId: null,
          receiptId: null,
          requestedAt,
          submittedAt: null,
          confirmedAt: null,
          failedAt: null,
        };

        let created: PayoutRow;
        try {
          created = await ctx.payouts.insert(row);
        } catch (error: unknown) {
          if (isUniqueViolation(error, 'payouts_one_in_flight')) {
            // Two requests raced and the unique index decided. The loser is told which
            // payout won.
            const winner = await ctx.payouts.findInFlight(caller.walletId);
            throw settlementError('payout_already_in_flight', 'One payout at a time. Wait for that one.', {
              payout_id: winner?.id ?? null,
            });
          }
          throw error;
        }

        const submitted = await debitAndSend(ctx, created);
        return {
          status: 202,
          value: payoutView(submitted),
          headers: { Location: `${PAYOUTS_PATH}/${submitted.id}` },
        };
      },
    );
  };
}

/**
 * Refuse a payout whose funds are not yet final on chain.
 *
 * An x402 payment credits on relay, before confirmation depth, and that credit is
 * refundable in full, because a failed output's refund has to be reachable by its
 * payer. A payout gated only on `refundable_uc` would send real USDG out against a
 * transfer that had not finalised, and payer addresses are free to rotate, so no
 * per-wallet limit bounds the attempts.
 *
 * The rule is general: credit-on-relay is only safe while the credited value cannot
 * leave before finality. It is asked of every credited deposit's depth, so any path
 * that credits early is covered.
 *
 * The credit stays spendable and refundable on the platform. Spending it exposes at
 * most one quote, since the credit can only become an output. Only leaving is held.
 *
 * Confirmations are re-read from the chain, not taken from the row, so the hold lifts
 * independently of the reorg watcher. A chain read that fails refuses the payout:
 * failing closed keeps money on the platform and failing open would send it off.
 */
async function assertFinalityClearsPayout(
  ctx: SettlementContext,
  walletId: string,
  amountUc: number,
  refundableUc: number,
): Promise<void> {
  const shallow = await ctx.deposits.listShallowCredited(walletId, CONFIRMATION_DEPTH);
  if (shallow.length === 0) return;

  let unfinalisedUc = 0;
  let lowestConfirmations = CONFIRMATION_DEPTH;
  for (const deposit of shallow) {
    if (deposit.txHash === null) {
      // Credited with no transaction to point at. Nothing can establish its finality, so
      // it is never withdrawable.
      unfinalisedUc += deposit.creditedUc;
      lowestConfirmations = 0;
      continue;
    }
    let confirmations: number;
    try {
      confirmations = await ctx.chain.confirmations(deposit.txHash);
    } catch (error: unknown) {
      throw fromChainError(error);
    }
    if (confirmations >= CONFIRMATION_DEPTH) {
      // Matured since the row was last written. Record it so the next payout need not
      // ask the chain again.
      await ctx.deposits.update(deposit.id, { confirmations });
      continue;
    }
    unfinalisedUc += deposit.creditedUc;
    lowestConfirmations = Math.min(lowestConfirmations, confirmations);
  }

  const withdrawableUc = Math.max(0, refundableUc - unfinalisedUc);
  if (amountUc <= withdrawableUc) return;

  // `payout_funds_not_final` is a refusal, not a state to poll: the caller asked to move
  // funds off the platform and was declined, so there is an error to return.
  //
  // `retry_after_seconds` is non-null, which §1 defines as the machine-readable
  // "retrying can succeed". "Not yet" and "never" need different behaviour from the
  // caller.
  throw settlementError(
    'payout_funds_not_final',
    'Some of that balance came from a payment that has not settled on chain yet. It is spendable now, and it can be taken out once that payment confirms.',
    {
      withdrawable_uc: withdrawableUc,
      requested_uc: amountUc,
      confirmations: lowestConfirmations,
      required: CONFIRMATION_DEPTH,
    },
    confirmationRetryAfterSeconds(lowestConfirmations),
  );
}

/**
 * How long to wait before asking again.
 *
 * Robinhood Chain blocks are seconds apart, so the wait is short. It is derived from
 * the remaining depth, so a caller near depth is given a shorter wait than one that
 * just paid.
 */
function confirmationRetryAfterSeconds(confirmations: number): number {
  const remaining = Math.max(1, CONFIRMATION_DEPTH - confirmations);
  return remaining * SECONDS_PER_BLOCK;
}

/** Robinhood Chain's nominal block time. A retry hint, never a money figure. */
const SECONDS_PER_BLOCK = 2;

/**
 * Debit the balance, then send. See the module header for the order.
 *
 * If the debit is refused the payout is `cancelled`, not left `requested`, so the
 * partial unique index is freed and the caller can try again for less. A payout stuck
 * in `requested` would block every later one through `payout_already_in_flight`.
 *
 * ## Why there are three `try` blocks
 *
 * The three steps fail in different ways and each needs its own handling:
 *
 *  1. The debit is refused. Nothing has moved. Cancel the payout and rethrow.
 *  2. The debit committed and recording it failed (a lock timeout, a serialisation
 *     failure, a dropped connection). The money is off the balance and the row cannot
 *     say which entry took it. This must reverse, not cancel. A cancelled row is
 *     terminal, nothing polls it, and it frees `payouts_one_in_flight`; the throw is
 *     not stored for replay, so the client's retry is a real attempt under a new payout
 *     id and debits a second time for one payout.
 *  3. The send failed. Reverse.
 *
 * Steps 1 and 2 are separate blocks so that step 2 can never be handled as step 1.
 */
async function debitAndSend(ctx: SettlementContext, payout: PayoutRow): Promise<PayoutRow> {
  let entryId: string;
  let receiptId: string;
  try {
    const result = await ctx.ledger.debitPayout({
      idempotencyKey: `payout:${payout.id}`,
      walletId: payout.walletId,
      payoutId: payout.id,
      asset: payout.asset,
      amountUc: payout.amountUc,
      // The gross is debited and the fee is named in the same entry. `payoutPostings`
      // splits it into `payouts_clearing -net` and `revenue / payout_fee -fee`. Without
      // the fee only `amountUc` would reach `payouts_clearing` while the net left, and
      // the difference would stay there on every payout with the balance still correct.
      networkFeeUc: payout.networkFeeUc,
      receiptWhat: payoutWhat(payout.asset),
      receiptWindow: { from: payout.requestedAt, to: payout.requestedAt },
      occurredAt: payout.requestedAt,
    });
    entryId = debitEntryId(result);
    receiptId = result.receiptId;
  } catch (error: unknown) {
    // Step 1. Nothing moved.
    await ctx.payouts.update(payout.id, { state: 'cancelled', failedAt: ctx.clock.nowIso() });
    throw error;
  }

  // The entry is written to the row before the transfer is attempted, so that a failed
  // send has an entry to reverse.
  let debited: PayoutRow;
  try {
    debited = await ctx.payouts.update(payout.id, { ledgerEntryId: entryId, receiptId });
  } catch (error: unknown) {
    // Step 2. Debited, unrecorded. Put it back before anything else can happen.
    //
    // Best effort, and the original error is what surfaces. The reversal credits the
    // balance before it touches the row, so the money is back even if the row write
    // fails again.
    try {
      await reverseFailedPayout(ctx, { ...payout, ledgerEntryId: entryId, receiptId }, 'not_recorded');
    } catch {
      // The credit has already been attempted, and the original error is rethrown below.
    }
    throw error;
  }

  let tx: ChainTransactionView;
  try {
    tx = await ctx.treasury.sendTransfer({
      to: debited.destinationAddress,
      asset: debited.asset,
      value: debited.assetAmount,
    });
  } catch (error: unknown) {
    // Debited and not sent. Recovered here, not left for a sweeper: the money goes
    // straight back on the balance.
    const mapped = fromChainError(error);
    await reverseFailedPayout(ctx, debited, 'submit_failed');
    throw mapped;
  }

  return ctx.payouts.update(debited.id, {
    state: 'submitted',
    txHash: tx.hash,
    blockNumber: tx.blockNumber,
    confirmations: await ctx.chain.confirmations(tx.hash),
    submittedAt: ctx.clock.nowIso(),
  });
}

export type PayoutOutcome =
  | { kind: 'waiting'; payout: PayoutRow; confirmations: number }
  | { kind: 'confirmed'; payout: PayoutRow }
  | { kind: 'reversed'; payout: PayoutRow; reversalEntryId: string };

/** Advance every submitted payout: confirm it at depth, or put the money back. */
export async function pollPayouts(ctx: SettlementContext): Promise<PayoutOutcome[]> {
  const out: PayoutOutcome[] = [];
  for (const payout of await ctx.payouts.listPending()) {
    out.push(await advancePayout(ctx, payout));
  }
  return out;
}

export async function advancePayout(ctx: SettlementContext, payout: PayoutRow): Promise<PayoutOutcome> {
  const hash = payout.txHash;
  if (hash === null) return { kind: 'waiting', payout, confirmations: 0 };

  let tx: ChainTransactionView | null;
  let confirmations: number;
  try {
    tx = await ctx.chain.getTransaction(hash);
    confirmations = tx === null ? 0 : await ctx.chain.confirmations(hash);
  } catch (error: unknown) {
    throw fromChainError(error);
  }

  if (tx === null || tx.reverted) {
    const reversal = await reverseFailedPayout(ctx, payout, tx === null ? 'reorged_out' : 'reverted');
    return { kind: 'reversed', payout: reversal.payout, reversalEntryId: reversal.entryId };
  }

  if (confirmations < CONFIRMATION_DEPTH) {
    return {
      kind: 'waiting',
      payout: await ctx.payouts.update(payout.id, { confirmations }),
      confirmations,
    };
  }

  const confirmedAt = ctx.clock.nowIso();
  const confirmed = await ctx.payouts.update(payout.id, {
    state: 'confirmed',
    confirmations,
    blockNumber: tx.blockNumber,
    confirmedAt,
  });
  await emitSettled(ctx, confirmed, 'confirmed', null);
  return { kind: 'confirmed', payout: confirmed };
}

/**
 * The entry a failed payout reverses.
 *
 * A payout cannot reach a reversal without having been debited: `debitAndSend` writes
 * the row's `ledgerEntryId` from `debitEntryId()`, which refuses a debit that wrote no
 * entry. A null here is a broken invariant, not a caller error, so it is a 500.
 */
function reversedEntryId(payout: PayoutRow): string {
  if (payout.ledgerEntryId === null) {
    throw internalError();
  }
  return payout.ledgerEntryId;
}

/**
 * Put a failed payout's money back on the balance.
 *
 * The reversal goes through `reversePayout`, not `refund(kind: 'payment_reversal')`.
 * `refund()` posts against `revenue`, which a payout never touched: it would book
 * income nobody paid, leave `payouts_clearing` at `-N` for a payout that never
 * happened, and distort the published margin. `reversePayout` produces the mirror of
 * `spec/ledger.md` §4.2's Payout shape: `payouts_clearing` debited, `user_balance`
 * credited, revenue untouched. See `ledger-port.ts`.
 */
async function reverseFailedPayout(
  ctx: SettlementContext,
  payout: PayoutRow,
  reason: string,
): Promise<{ payout: PayoutRow; entryId: string }> {
  const failedAt = ctx.clock.nowIso();
  const result = await ctx.ledger.reversePayout({
    idempotencyKey: `payout-reversal:${payout.id}`,
    walletId: payout.walletId,
    payoutId: payout.id,
    asset: payout.asset,
    amountUc: payout.amountUc,
    // `reversePayout` reads the legs off the entry it reverses, so the id must be
    // non-null. The row always has an entry by the time a payout can fail; see
    // `reversedEntryId`.
    reversesEntryId: reversedEntryId(payout),
    receiptWhat: `refund · ${payoutWhat(payout.asset)}`,
    receiptWindow: { from: payout.requestedAt, to: failedAt },
    occurredAt: failedAt,
  });

  const failed = await ctx.payouts.update(payout.id, {
    state: 'failed',
    blockedReason: reason,
    confirmations: 0,
    failedAt,
  });
  await emitSettled(ctx, failed, 'failed', result.entryId);
  return { payout: failed, entryId: result.entryId };
}

/**
 * One event for both outcomes.
 *
 * `spec/events.md` §3.4: one event when a terminal state is reached, `confirmed` or
 * `failed`, with the outcome in the payload, so consumers have one thing to listen to.
 */
async function emitSettled(
  ctx: SettlementContext,
  payout: PayoutRow,
  outcome: 'confirmed' | 'failed',
  reversalEntryId: string | null,
): Promise<void> {
  await ctx.events.publish({
    name: 'payout.settled',
    walletId: payout.walletId,
    ref: { type: 'payout', id: payout.id },
    payload: {
      payout_id: payout.id,
      outcome,
      asset: payout.asset,
      amount_uc: payout.amountUc,
      asset_amount: payout.assetAmount,
      asset_decimals: payout.assetDecimals,
      destination_address: payout.destinationAddress,
      tx_hash: payout.txHash,
      block_number: payout.blockNumber,
      entry_id: payout.ledgerEntryId,
      reversal_entry_id: reversalEntryId,
    },
    occurredAt: payout.confirmedAt ?? payout.failedAt ?? ctx.clock.nowIso(),
  });
}

/**
 * Takes only the store it reads, not the whole context, so it can be mounted against
 * `readOnlySettlementContext`, the `Pick` that makes a write route fail to compile at
 * the composition root.
 */
export function getPayoutHandler(ctx: { payouts: PayoutStore }) {
  return async function getPayout(caller: Caller, payoutId: string): Promise<HandlerResult> {
    // A session, for a read. `openapi.yaml` gives `getPayout` and `listPayouts`
    // `sessionAuth` alone, so an API key may not read payouts at all. A payout read
    // lists every address a wallet has withdrawn to, which §2.4 withholds from keys.
    //
    // Enforced here as well as at the route, so the handler does not depend on the
    // route-layer check having been mounted.
    assertSessionCredential(caller);
    const row = await ctx.payouts.findById(payoutId);
    if (row === null || row.walletId !== caller.walletId) {
      throw settlementError('not_found', 'We could not find that payout.');
    }
    return { status: 200, value: payoutView(row) };
  };
}

/** Takes only the store it reads. See `getPayoutHandler`. */
export function listPayoutsHandler(ctx: { payouts: PayoutStore }) {
  return async function listPayouts(
    caller: Caller,
    options: { limit?: number } = {},
  ): Promise<HandlerResult> {
    assertSessionCredential(caller); // sessionAuth only; see `getPayoutHandler`.
    const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
    const rows = await ctx.payouts.listByWallet(caller.walletId, { limit });
    const hasMore = rows.length > limit;
    const data = hasMore ? rows.slice(0, limit) : rows;
    return {
      status: 200,
      value: {
        data: data.map(payoutView),
        page: {
          next_cursor: hasMore ? (data[data.length - 1]?.id ?? null) : null,
          has_more: hasMore,
        },
      },
    };
  };
}

