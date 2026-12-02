/**
 * A host's payout, made by hand by the operator and recorded against what is owed
 * (`docs/marketplace.md` D-5, D-6, §12.4).
 *
 * There is no treasury signer, so nothing here sends money. The host asks; the operator
 * approves, which releases what is owed onto the host's own balance and debits it as an
 * ordinary payout in one transaction; the operator sends USDG from the treasury by hand;
 * and the transfer is recorded only once the chain shows it — from the treasury, to the
 * host's own wallet, of exactly the amount, at depth, in a block after the chain head read
 * at the approval. Nothing is recorded as paid that the chain does not show.
 *
 * "After the approval" is counted in blocks and nothing else. The head is read before the
 * approval is written and the operator sends only once it is, so the transfer is in a
 * later block. No clock is consulted, neither the operator's machine's nor a block's
 * timestamp: comparing the two would hide a real transfer from an operator whose clock runs
 * a few minutes fast, so that recording refuses it, withdrawing finds nothing, and the host
 * is paid twice.
 *
 * Two rules keep a hand-sent payout from being paid twice. A withdrawal is refused while
 * any transfer from the treasury to the host's wallet that no payout has recorded is on
 * chain since the approval, of any amount — the amount alone does not make it somebody
 * else's money, and a withdrawal restores the payable, so a person looks first. And a
 * withdrawn payout stays matchable: a transfer that appears after it re-posts the release
 * and the payout, and opens an incident, so the books show the money that left.
 */

import { CHAIN_ID } from '../chain/constants.ts';
import type { TransferLogReader } from '../chain/rpc.ts';
import { errors } from '../api/errors.ts';
import { lockBalance, transaction, type Queryable } from '../ledger/db.ts';
import { inTransaction } from '../ledger/index.ts';
import { newId } from '../ledger/ids.ts';
import { str, strOrNull, timestamp, timestampOrNull, uc } from '../ledger/rows.ts';
import { enqueue, type OutboxEvent } from '../ledger/outbox.ts';
import { screenMoneyMovement } from '../payments/sanctions.ts';
import { PAYOUT_ASSET, PAYOUT_CONFIRMATIONS, PAYOUT_MINIMUM_UC } from './constants.ts';
import type { MarketplaceContext } from './context.ts';
import { payableOf } from './earnings.ts';
import { openIncident } from './incidents.ts';
import { hostById, recordEvent, type HostRow } from './store.ts';

/** USDG has six decimals, so one micro-credit is one base unit. */
const USDG_DECIMALS = 6;
const USDG_UC_PER_WHOLE_UNIT = 1_000_000;

export type PayoutRequestRow = {
  readonly id: string;
  readonly hostId: string;
  readonly amountUc: number;
  readonly state: 'requested' | 'approved' | 'paid' | 'withdrawn' | 'rejected' | 'cancelled';
  readonly payoutId: string | null;
  readonly approvedBlock: number | null;
  readonly requestedAt: string;
  readonly decidedAt: string | null;
  readonly decisionNote: string | null;
  readonly withdrawnAt: string | null;
};

const REQUEST_COLUMNS = `id, host_id, amount_uc, state, payout_id, approved_block, requested_at, decided_at,
  decision_note, withdrawn_at`;

function requestRow(row: Record<string, unknown>): PayoutRequestRow {
  const block = row['approved_block'];
  return {
    id: str(row, 'id'),
    hostId: str(row, 'host_id'),
    amountUc: uc(row, 'amount_uc'),
    state: str(row, 'state') as PayoutRequestRow['state'],
    payoutId: strOrNull(row, 'payout_id'),
    approvedBlock: block === null || block === undefined ? null : Number(block),
    requestedAt: timestamp(row, 'requested_at'),
    decidedAt: timestampOrNull(row, 'decided_at'),
    decisionNote: strOrNull(row, 'decision_note'),
    withdrawnAt: timestampOrNull(row, 'withdrawn_at'),
  };
}

async function lockHostRow(tx: Queryable, hostId: string): Promise<HostRow> {
  await tx.query('SELECT id FROM hosts WHERE id = $1 FOR UPDATE', [hostId]);
  const host = await hostById(tx, hostId);
  if (host === null) throw errors.not_found('No such host.');
  return host;
}

export async function payoutRequestsOf(db: Queryable, hostId: string): Promise<PayoutRequestRow[]> {
  const result = await db.query(
    `SELECT ${REQUEST_COLUMNS} FROM host_payout_requests WHERE host_id = $1 ORDER BY requested_at DESC, id DESC LIMIT 100`,
    [hostId],
  );
  return result.rows.map(requestRow);
}

async function lockRequest(tx: Queryable, requestId: string): Promise<PayoutRequestRow> {
  const row = await tx.one(`SELECT ${REQUEST_COLUMNS} FROM host_payout_requests WHERE id = $1 FOR UPDATE`, [requestId]);
  if (row === null) throw errors.not_found('No such payout request.');
  return requestRow(row);
}

/* ------------------------------------------------------------------------ request */

/**
 * `POST /v1/host/payout-requests`. Checked against what is payable now, under the host's
 * balance lock and then its `hosts` row, the order every money path takes.
 */
export async function requestHostPayout(
  ctx: MarketplaceContext,
  args: { readonly host: HostRow; readonly amountUc: number; readonly nowIso: string },
): Promise<PayoutRequestRow> {
  if (args.host.state === 'closed') {
    throw errors.host_suspended('A closed host is paid nothing further.', {
      details: { reason: 'host_closed', contact: 'contact@watt.locker' },
    });
  }
  if (args.amountUc < PAYOUT_MINIMUM_UC) {
    throw errors.host_payout_below_minimum('A payout is at least $20.', {
      details: { minimum_uc: PAYOUT_MINIMUM_UC, requested_uc: args.amountUc },
    });
  }
  return transaction(ctx.pool, async (tx) => {
    await lockBalance(tx, args.host.walletId);
    const host = await lockHostRow(tx, args.host.id);
    const open = await tx.one(
      `SELECT id FROM host_payout_requests WHERE host_id = $1 AND state IN ('requested','approved')`,
      [host.id],
    );
    if (open !== null) {
      throw errors.host_payout_in_flight('One payout request at a time. Wait for that one.', {
        details: { payout_request_id: str(open, 'id') },
      });
    }
    const payable = await payableOf(tx, host, args.nowIso, null);
    if (args.amountUc > payable.payableUc) throw exceedsPayable(payable);
    const row = await tx.one(
      `INSERT INTO host_payout_requests (id, host_id, amount_uc, requested_at)
       VALUES ($1, $2, $3, $4) RETURNING ${REQUEST_COLUMNS}`,
      [newId('hostPayoutRequest'), host.id, args.amountUc, args.nowIso],
    );
    if (row === null) throw new Error('a payout request vanished after its insert');
    const request = requestRow(row);
    await recordEvent(tx, {
      hostId: host.id,
      kind: 'payout_requested',
      occurredAt: args.nowIso,
      detail: { payout_request_id: request.id, amount_uc: request.amountUc },
    });
    return request;
  });
}

function exceedsPayable(payable: Awaited<ReturnType<typeof payableOf>>) {
  return errors.host_payout_exceeds_payable('That is more than can be paid out now.', {
    details: {
      payable_uc: payable.payableUc,
      maturing_uc: payable.maturingUc,
      held_uc: payable.heldUc,
      requested_uc: payable.requestedUc,
    },
  });
}

/* ------------------------------------------------------------------------ approve */

export type Approval = { readonly request: PayoutRequestRow; readonly payoutId: string; readonly replay: boolean };

/**
 * The operator approves a request: the host's wallet is screened live (never from a
 * cache, `src/safety/policy.md` §5.2.1), and one transaction writes the payout row, the
 * release and the payout debit. A second approval of an approved request is a replay.
 *
 * `chainHead` is the settlement chain's head now: recording and withdrawing scan forward
 * from it, so a transfer sent before the approval can never be taken for this payout.
 */
export async function approveHostPayout(
  ctx: MarketplaceContext,
  args: { readonly requestId: string; readonly operator: string; readonly chainHead: number; readonly nowIso: string },
): Promise<Approval> {
  if (ctx.screener === null) {
    throw errors.dependency_unavailable('No sanctions list is loaded, so no payout can be screened or approved.');
  }
  if (args.operator.trim() === '') throw errors.validation_failed('An approval names who approved it.');
  const peek = await ctx.pool.one(`SELECT ${REQUEST_COLUMNS} FROM host_payout_requests WHERE id = $1`, [args.requestId]);
  if (peek === null) throw errors.not_found('No such payout request.');
  const seen = requestRow(peek);
  if (seen.state === 'approved' || seen.state === 'paid') {
    return { request: seen, payoutId: seen.payoutId ?? '', replay: true };
  }
  if (seen.state !== 'requested') {
    throw errors.conflict(`That payout request is ${seen.state}.`, { details: { state: seen.state } });
  }
  const hostRow = await hostById(ctx.pool, seen.hostId);
  if (hostRow === null) throw errors.not_found('No such host.');
  if (hostRow.state === 'closed') {
    throw errors.host_suspended('A closed host is paid nothing further.', {
      details: { reason: 'host_closed', contact: 'contact@watt.locker' },
    });
  }
  const wallet = await ctx.pool.one('SELECT address FROM wallets WHERE id = $1', [hostRow.walletId]);
  if (wallet === null) throw errors.not_found('No such wallet.');
  const address = str(wallet, 'address');

  await screenMoneyMovement(ctx.screener, { address, walletId: hostRow.walletId, action: 'payout' });

  return transaction(ctx.pool, async (tx) => {
    await lockBalance(tx, hostRow.walletId);
    const host = await lockHostRow(tx, hostRow.id);
    const request = await lockRequest(tx, args.requestId);
    if (request.state !== 'requested') {
      throw errors.conflict(`That payout request is ${request.state}.`, { details: { state: request.state } });
    }
    const frozen = await tx.one('SELECT status FROM wallets WHERE id = $1', [host.walletId]);
    if (frozen === null || str(frozen, 'status') !== 'active') {
      throw errors.wallet_frozen('This wallet is frozen. Contact abuse@watt.locker.', {
        details: { frozen_at: null, contact: 'abuse@watt.locker' },
      });
    }
    const payable = await payableOf(tx, host, args.nowIso, request.id);
    if (request.amountUc > payable.payableUc) throw exceedsPayable(payable);

    const payoutId = newId('payout');
    await tx.query(
      `INSERT INTO payouts
         (id, wallet_id, asset, amount_uc, network_fee_uc, asset_amount, asset_decimals,
          rate_uc_per_whole_unit, rate_at, destination_address, state, chain_id, requested_at,
          method, approved_by)
       VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, $9, 'requested', $10, $8, 'operator', $11)`,
      [
        payoutId,
        host.walletId,
        PAYOUT_ASSET,
        request.amountUc,
        String(request.amountUc),
        USDG_DECIMALS,
        USDG_UC_PER_WHOLE_UNIT,
        args.nowIso,
        address,
        CHAIN_ID,
        args.operator,
      ],
    );
    await inTransaction.releaseHostEarnings(tx, {
      idempotencyKey: `host-release:${request.id}`,
      walletId: host.walletId,
      payeeProviderId: host.payeeProviderId,
      requestId: request.id,
      amountUc: request.amountUc,
      receiptWhat: 'adjustment · host earnings',
      occurredAt: args.nowIso,
    });
    const debited = await inTransaction.debitPayout(tx, {
      idempotencyKey: `payout:${payoutId}`,
      walletId: host.walletId,
      payoutId,
      asset: PAYOUT_ASSET,
      amountUc: request.amountUc,
      networkFeeUc: 0,
      receiptWhat: `payout · ${PAYOUT_ASSET}`,
      receiptWindow: { from: args.nowIso, to: args.nowIso },
      occurredAt: args.nowIso,
    });
    await tx.query('UPDATE payouts SET ledger_entry_id = $2, receipt_id = $3, updated_at = now() WHERE id = $1', [
      payoutId,
      debited.entryId,
      debited.receiptId,
    ]);
    const row = await tx.one(
      `UPDATE host_payout_requests
          SET state = 'approved', payout_id = $2, approved_block = $3, decided_at = $4, decided_by = $5,
              updated_at = now()
        WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
      [request.id, payoutId, args.chainHead, args.nowIso, args.operator],
    );
    if (row === null) throw new Error('a payout request vanished');
    await recordEvent(tx, {
      hostId: host.id,
      kind: 'payout_approved',
      occurredAt: args.nowIso,
      detail: { payout_request_id: request.id, payout_id: payoutId, amount_uc: request.amountUc },
    });
    return { request: requestRow(row), payoutId, replay: false };
  });
}

/* ---------------------------------------------------------------- the chain's word */

type PayoutRow = {
  readonly id: string;
  readonly walletId: string;
  readonly amountUc: number;
  readonly assetAmount: string;
  readonly destination: string;
  readonly state: string;
  readonly ledgerEntryId: string | null;
  readonly requestedAt: string;
};

async function payoutOf(db: Queryable, payoutId: string): Promise<PayoutRow> {
  const row = await db.one(
    `SELECT id, wallet_id, amount_uc, asset_amount, destination_address, state, ledger_entry_id, requested_at
       FROM payouts WHERE id = $1`,
    [payoutId],
  );
  if (row === null) throw errors.not_found('No such payout.');
  return {
    id: str(row, 'id'),
    walletId: str(row, 'wallet_id'),
    amountUc: uc(row, 'amount_uc'),
    assetAmount: str(row, 'asset_amount'),
    destination: str(row, 'destination_address'),
    state: str(row, 'state'),
    ledgerEntryId: strOrNull(row, 'ledger_entry_id'),
    requestedAt: timestamp(row, 'requested_at'),
  };
}

type FoundTransfer = { readonly hash: string; readonly logIndex: number; readonly blockNumber: number; readonly confirmations: number };

type ChainTransfer = FoundTransfer & { readonly value: string };

/**
 * Every transfer from the treasury to the destination from `fromBlock` on, of any amount.
 * Read-only, like every chain read here.
 */
async function transfersSince(
  chain: TransferLogReader,
  args: { readonly treasury: string; readonly destination: string; readonly fromBlock: number },
): Promise<ChainTransfer[]> {
  const head = await chain.head();
  const logs = await chain.transfersTo({ from: args.treasury, to: args.destination, fromBlock: args.fromBlock });
  const found: ChainTransfer[] = [];
  for (const log of logs) {
    if (log.from.toLowerCase() !== args.treasury.toLowerCase()) continue;
    if (log.to.toLowerCase() !== args.destination.toLowerCase()) continue;
    if (log.blockNumber < args.fromBlock) continue;
    found.push({
      hash: log.hash,
      logIndex: log.logIndex,
      blockNumber: log.blockNumber,
      confirmations: head - log.blockNumber + 1,
      value: log.value,
    });
  }
  return found;
}

/**
 * Transfers that can be this payout's: from the treasury, to the host's wallet, of exactly
 * the amount, in a block after the head the approval read (`approvedBlock`). Blocks only:
 * that head was mined before the approval was written, and the operator sends after it.
 */
async function matchingTransfers(
  chain: TransferLogReader,
  args: {
    readonly treasury: string;
    readonly destination: string;
    readonly assetAmount: string;
    readonly approvedBlock: number;
  },
): Promise<FoundTransfer[]> {
  const all = await transfersSince(chain, {
    treasury: args.treasury,
    destination: args.destination,
    fromBlock: args.approvedBlock + 1,
  });
  return all.filter((transfer) => transfer.value === args.assetAmount);
}

async function alreadyRecorded(db: Queryable, transfer: FoundTransfer): Promise<boolean> {
  const row = await db.one(
    'SELECT id FROM payouts WHERE chain_id = $1 AND tx_hash = $2 AND log_index = $3',
    [CHAIN_ID, transfer.hash, transfer.logIndex],
  );
  return row !== null;
}

/* ------------------------------------------------------------------------- record */

export type Recording = {
  readonly request: PayoutRequestRow;
  readonly payoutId: string;
  /** True when the transfer appeared after a withdrawal and the payout was re-posted. */
  readonly reposted: boolean;
};

/**
 * Records the transfer the operator sent. Refused unless the chain shows it: from the
 * treasury, to the host's own wallet, of exactly the amount, at twelve confirmations, in a
 * block after the head the approval read, and not already recorded against another payout.
 */
export async function recordHostPayoutTransfer(
  ctx: MarketplaceContext,
  args: {
    readonly requestId: string;
    readonly txHash: string;
    readonly operator: string;
    readonly chain: TransferLogReader;
    readonly treasuryAddress: string;
    readonly nowIso: string;
  },
): Promise<Recording> {
  const peek = await ctx.pool.one(`SELECT ${REQUEST_COLUMNS} FROM host_payout_requests WHERE id = $1`, [args.requestId]);
  if (peek === null) throw errors.not_found('No such payout request.');
  const request = requestRow(peek);
  if (request.state !== 'approved' && request.state !== 'withdrawn') {
    throw errors.conflict(`That payout request is ${request.state}.`, { details: { state: request.state } });
  }
  if (request.payoutId === null || request.approvedBlock === null || request.decidedAt === null) {
    throw new Error(`payout request ${request.id} is ${request.state} without its payout`);
  }
  const payout = await payoutOf(ctx.pool, request.payoutId);
  const txHash = args.txHash.toLowerCase();
  const transfers = await matchingTransfers(args.chain, {
    treasury: args.treasuryAddress,
    destination: payout.destination,
    assetAmount: payout.assetAmount,
    approvedBlock: request.approvedBlock,
  });
  const transfer = transfers.find((candidate) => candidate.hash === txHash);
  if (transfer === undefined) {
    throw errors.conflict(
      'The chain shows no transfer in that transaction from the treasury to the host, of exactly the amount, since the approval.',
      { details: { tx_hash: txHash } },
    );
  }
  if (transfer.confirmations < PAYOUT_CONFIRMATIONS) {
    throw errors.conflict('That transfer is not deep enough yet. Record it at twelve confirmations.', {
      details: { confirmations: transfer.confirmations, required: PAYOUT_CONFIRMATIONS },
      retryAfterSeconds: 10,
    });
  }
  if (await alreadyRecorded(ctx.pool, transfer)) {
    throw errors.conflict('That transfer is already recorded against a payout.', { details: { tx_hash: txHash } });
  }

  if (request.state === 'approved') {
    return transaction(ctx.pool, async (tx) => {
      const locked = await lockRequest(tx, request.id);
      if (locked.state !== 'approved') {
        throw errors.conflict(`That payout request is ${locked.state}.`, { details: { state: locked.state } });
      }
      await confirmPayout(tx, payout, transfer, args.nowIso);
      const row = await tx.one(
        `UPDATE host_payout_requests SET state = 'paid', updated_at = now() WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
        [request.id],
      );
      if (row === null) throw new Error('a payout request vanished');
      await recordEvent(tx, {
        hostId: request.hostId,
        kind: 'payout_paid',
        occurredAt: args.nowIso,
        detail: { payout_request_id: request.id, payout_id: payout.id, tx_hash: transfer.hash },
      });
      return { request: requestRow(row), payoutId: payout.id, reposted: false };
    });
  }

  /* Withdrawn, and the money left anyway: the release and the payout go back on the books
   * under a request of their own (a fresh receipt subject), confirmed with this transfer,
   * and a person is told. */
  return transaction(ctx.pool, async (tx) => {
    const host = await hostById(tx, request.hostId);
    if (host === null) throw errors.not_found('No such host.');
    await lockBalance(tx, host.walletId);
    await lockHostRow(tx, host.id);
    const repostId = newId('hostPayoutRequest');
    const newPayoutId = newId('payout');
    await tx.query(
      `INSERT INTO payouts
         (id, wallet_id, asset, amount_uc, network_fee_uc, asset_amount, asset_decimals,
          rate_uc_per_whole_unit, rate_at, destination_address, state, chain_id, requested_at,
          method, approved_by)
       VALUES ($1, $2, $3, $4, 0, $5, $6, $7, $8, $9, 'requested', $10, $8, 'operator', $11)`,
      [
        newPayoutId,
        host.walletId,
        PAYOUT_ASSET,
        payout.amountUc,
        payout.assetAmount,
        USDG_DECIMALS,
        USDG_UC_PER_WHOLE_UNIT,
        args.nowIso,
        payout.destination,
        CHAIN_ID,
        args.operator,
      ],
    );
    await tx.query(
      `INSERT INTO host_payout_requests
         (id, host_id, amount_uc, state, payout_id, approved_block, requested_at, decided_at, decided_by, decision_note)
       VALUES ($1, $2, $3, 'paid', $4, $5, $6, $6, $7, $8)`,
      [repostId, host.id, payout.amountUc, newPayoutId, request.approvedBlock, args.nowIso, args.operator, `repost of ${request.id}`],
    );
    await inTransaction.releaseHostEarnings(tx, {
      idempotencyKey: `host-release:${repostId}`,
      walletId: host.walletId,
      payeeProviderId: host.payeeProviderId,
      requestId: repostId,
      amountUc: payout.amountUc,
      receiptWhat: 'adjustment · host earnings',
      occurredAt: args.nowIso,
    });
    const debited = await inTransaction.debitPayout(tx, {
      idempotencyKey: `payout:${newPayoutId}`,
      walletId: host.walletId,
      payoutId: newPayoutId,
      asset: PAYOUT_ASSET,
      amountUc: payout.amountUc,
      networkFeeUc: 0,
      receiptWhat: `payout · ${PAYOUT_ASSET}`,
      receiptWindow: { from: args.nowIso, to: args.nowIso },
      occurredAt: args.nowIso,
    });
    await tx.query('UPDATE payouts SET ledger_entry_id = $2, receipt_id = $3 WHERE id = $1', [
      newPayoutId,
      debited.entryId,
      debited.receiptId,
    ]);
    const fresh = await payoutOf(tx, newPayoutId);
    await confirmPayout(tx, fresh, transfer, args.nowIso);
    const row = await tx.one(
      `UPDATE host_payout_requests SET state = 'paid', updated_at = now() WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
      [repostId],
    );
    if (row === null) throw new Error('a payout request vanished');
    await openIncident(tx, {
      kind: 'payment_anomaly',
      severity: 'high',
      walletId: host.walletId,
      refType: 'payout',
      refId: newPayoutId,
      detail: {
        reason: 'transfer_after_withdrawal',
        withdrawn_request_id: request.id,
        repost_request_id: repostId,
        tx_hash: transfer.hash,
      },
      openedAt: args.nowIso,
    });
    await recordEvent(tx, {
      hostId: host.id,
      kind: 'payout_paid',
      occurredAt: args.nowIso,
      detail: { payout_request_id: repostId, payout_id: newPayoutId, tx_hash: transfer.hash, repost_of: request.id },
    });
    return { request: requestRow(row), payoutId: newPayoutId, reposted: true };
  });
}

async function confirmPayout(tx: Queryable, payout: PayoutRow, transfer: FoundTransfer, nowIso: string): Promise<void> {
  const updated = await tx.one(
    `UPDATE payouts
        SET tx_hash = $2, log_index = $3, block_number = $4, confirmations = $5, state = 'confirmed',
            submitted_at = COALESCE(submitted_at, $6), confirmed_at = $6, updated_at = now()
      WHERE id = $1 AND state = 'requested'
      RETURNING id`,
    [payout.id, transfer.hash, transfer.logIndex, transfer.blockNumber, transfer.confirmations, nowIso],
  );
  if (updated === null) throw errors.conflict('That payout is no longer waiting for its transfer.');
  await enqueue(tx, {
    name: 'payout.settled',
    walletId: payout.walletId,
    ref: { type: 'payout', id: payout.id },
    occurredAt: nowIso,
    payload: {
      payout_id: payout.id,
      outcome: 'confirmed',
      asset: PAYOUT_ASSET,
      amount_uc: payout.amountUc,
      network_fee_uc: 0,
      net_uc: payout.amountUc,
      asset_amount: payout.assetAmount,
      asset_decimals: USDG_DECIMALS,
      destination_address: payout.destination,
      tx_hash: transfer.hash,
      block_number: transfer.blockNumber,
      entry_id: payout.ledgerEntryId,
      reversal_entry_id: null,
    },
  } as unknown as OutboxEvent);
}

/* ----------------------------------------------------------------------- withdraw */

/**
 * The operator takes an approval back: the send failed, or was never made. Refused while
 * the chain shows any transfer from the treasury to the host's wallet since the approval's
 * head that no payout has recorded, of whatever amount: an exact one is this payout and is
 * recorded instead, and any other is money that left and needs a person before the payable
 * is restored. The scan starts at the head block itself, one block earlier than recording
 * looks, so a transfer can block a withdrawal that it could never be recorded against —
 * the safe side of the two. Otherwise the payout is reversed and the release mirrored in
 * one transaction: the payable is restored, the clearing account nets to zero, the host's
 * balance ends where it began, and `revenue` never moved.
 */
export async function withdrawHostPayout(
  ctx: MarketplaceContext,
  args: {
    readonly requestId: string;
    readonly operator: string;
    readonly reason: string;
    readonly chain: TransferLogReader;
    readonly treasuryAddress: string;
    readonly nowIso: string;
  },
): Promise<PayoutRequestRow> {
  const peek = await ctx.pool.one(`SELECT ${REQUEST_COLUMNS} FROM host_payout_requests WHERE id = $1`, [args.requestId]);
  if (peek === null) throw errors.not_found('No such payout request.');
  const request = requestRow(peek);
  if (request.state === 'withdrawn') return request;
  if (request.state !== 'approved' || request.payoutId === null || request.approvedBlock === null || request.decidedAt === null) {
    throw errors.conflict(`That payout request is ${request.state}.`, { details: { state: request.state } });
  }
  const payout = await payoutOf(ctx.pool, request.payoutId);
  const onChain = await transfersSince(args.chain, {
    treasury: args.treasuryAddress,
    destination: payout.destination,
    fromBlock: request.approvedBlock,
  });
  const unrecorded: ChainTransfer[] = [];
  for (const transfer of onChain) if (!(await alreadyRecorded(ctx.pool, transfer))) unrecorded.push(transfer);
  if (unrecorded.length > 0) {
    throw errors.conflict(
      'The treasury has sent this wallet money since the approval that no payout has recorded. Record it if it is this payout; otherwise look before withdrawing.',
      { details: { tx_hashes: unrecorded.map((transfer) => transfer.hash), asset_amounts: unrecorded.map((transfer) => transfer.value) } },
    );
  }
  if (payout.ledgerEntryId === null) throw new Error(`payout ${payout.id} has no debit to reverse`);

  return transaction(ctx.pool, async (tx) => {
    const host = await hostById(tx, request.hostId);
    if (host === null) throw errors.not_found('No such host.');
    await lockBalance(tx, host.walletId);
    await lockHostRow(tx, host.id);
    const locked = await lockRequest(tx, request.id);
    if (locked.state !== 'approved') {
      throw errors.conflict(`That payout request is ${locked.state}.`, { details: { state: locked.state } });
    }
    const release = await tx.one(
      `SELECT id FROM ledger_entries
        WHERE wallet_id = $1 AND kind = 'adjustment' AND direction = 'credit_user'
          AND ref_type = 'adjustment' AND ref_id = $2`,
      [host.walletId, request.id],
    );
    if (release === null) throw new Error(`payout request ${request.id} has no release to mirror`);
    await inTransaction.reversePayout(tx, {
      idempotencyKey: `payout-reversal:${payout.id}`,
      walletId: host.walletId,
      payoutId: payout.id,
      asset: PAYOUT_ASSET,
      amountUc: payout.amountUc,
      reversesEntryId: payout.ledgerEntryId ?? '',
      receiptWhat: `payout withdrawn · ${PAYOUT_ASSET}`,
      receiptWindow: { from: args.nowIso, to: args.nowIso },
      occurredAt: args.nowIso,
    });
    await inTransaction.reverseHostRelease(tx, {
      idempotencyKey: `host-release-reversal:${request.id}`,
      walletId: host.walletId,
      requestId: request.id,
      reversesEntryId: str(release, 'id'),
      amountUc: payout.amountUc,
      receiptWhat: 'adjustment · host earnings returned',
      occurredAt: args.nowIso,
    });
    await tx.query(
      `UPDATE payouts SET state = 'failed', failed_at = $2, updated_at = now() WHERE id = $1 AND state = 'requested'`,
      [payout.id, args.nowIso],
    );
    const row = await tx.one(
      `UPDATE host_payout_requests
          SET state = 'withdrawn', withdrawn_at = $2, decision_note = $3, updated_at = now()
        WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
      [request.id, args.nowIso, args.reason.slice(0, 500)],
    );
    if (row === null) throw new Error('a payout request vanished');
    await recordEvent(tx, {
      hostId: host.id,
      kind: 'payout_withdrawn',
      occurredAt: args.nowIso,
      detail: { payout_request_id: request.id, payout_id: payout.id, reason: args.reason.slice(0, 200), operator: args.operator },
    });
    return requestRow(row);
  });
}

/** The operator declines a request. Nothing was released, so nothing moves. */
export async function rejectHostPayout(
  ctx: MarketplaceContext,
  args: { readonly requestId: string; readonly operator: string; readonly note: string; readonly nowIso: string },
): Promise<PayoutRequestRow> {
  return transaction(ctx.pool, async (tx) => {
    const request = await lockRequest(tx, args.requestId);
    if (request.state === 'rejected') return request;
    if (request.state !== 'requested') {
      throw errors.conflict(`That payout request is ${request.state}.`, { details: { state: request.state } });
    }
    const row = await tx.one(
      `UPDATE host_payout_requests
          SET state = 'rejected', decided_at = $2, decided_by = $3, decision_note = $4, updated_at = now()
        WHERE id = $1 RETURNING ${REQUEST_COLUMNS}`,
      [request.id, args.nowIso, args.operator, args.note.slice(0, 500)],
    );
    if (row === null) throw new Error('a payout request vanished');
    await recordEvent(tx, {
      hostId: request.hostId,
      kind: 'payout_rejected',
      occurredAt: args.nowIso,
      detail: { payout_request_id: request.id, note: args.note.slice(0, 200) },
    });
    return requestRow(row);
  });
}
