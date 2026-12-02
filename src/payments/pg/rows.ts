/**
 * Decoding a database row into one of this subsystem's row types.
 *
 * `src/ledger/rows.ts` holds the decoders: `uc()` throws on a non-integer or a value
 * past `Number.MAX_SAFE_INTEGER`, `timestamp()` refuses a `Date`, and `toIso` normalises
 * PostgreSQL's `+00` into the `+00:00` that `Date.parse` accepts. They are reused here
 * so the money discipline has one implementation.
 *
 * This file only maps columns to fields. Every money column goes through `uc` and every
 * timestamp through `timestamp`/`timestampOrNull`. The mapping is written out longhand:
 * a loop over `Object.keys` would silently accept a renamed column and leave the field
 * `undefined`, which would reach a handler as a missing amount, not as an error.
 */

import type { Row } from '../../db/pool.ts';
import { int, json, str, strOrNull, timestamp, timestampOrNull, uc, ucOrNull } from '../../ledger/rows.ts';
import type { Asset } from '../../chain/constants.ts';
import type { DepositRow, PayoutRow, TopupIntentRow } from '../ports.ts';
import type { ReceiptRow, SealRow } from '../../receipts/ports.ts';
import type { ReceiptLine } from '../../receipts/merkle.ts';

/** Columns listed once, so a SELECT and its decoder cannot drift apart. */
export const INTENT_COLUMNS = `
  id, wallet_id, asset, requested_uc, asset_amount, asset_decimals, to_sign,
  authorization_nonce, valid_after, valid_before, state, deposit_id, expires_at,
  created_at`;

export const DEPOSIT_COLUMNS = `
  id, wallet_id, intent_id, asset, asset_amount, asset_decimals, credited_uc,
  rate_uc_per_whole_unit, rate_source, rate_at, method, chain_id, tx_hash, log_index,
  block_number, confirmations, authorizer, authorization_nonce, state, ledger_entry_id,
  receipt_id, reorged_at, reversal_entry_id, detected_at, confirmed_at, credited_at`;

export const PAYOUT_COLUMNS = `
  id, wallet_id, asset, amount_uc, network_fee_uc, net_uc, asset_amount, asset_decimals,
  rate_uc_per_whole_unit,
  rate_at, destination_address, state, blocked_reason, chain_id, tx_hash, block_number,
  confirmations, hold_id, ledger_entry_id, receipt_id, requested_at, submitted_at,
  confirmed_at, failed_at`;

export const RECEIPT_COLUMNS = `
  id, wallet_id, kind, ref_type, ref_id, hour, amount_uc, provider_cost_uc, entry_count,
  direction, state, line, leaf_hash, seal_hour, leaf_index, opened_at, finalized_at,
  sealed_at`;

export const SEAL_COLUMNS = `
  hour, merkle_root, leaf_count, payload, state, tx_hash, block_number, confirmations,
  submitted_at, confirmed_at, superseded_by`;

export function intentRow(row: Row): TopupIntentRow {
  return {
    id: str(row, 'id'),
    walletId: str(row, 'wallet_id'),
    asset: str(row, 'asset') as Asset,
    // Null for ETH: `ti_usdg_has_uc` requires it for USDG and leaves it unset for ETH,
    // because an ETH top-up is priced when the transfer confirms.
    requestedUc: ucOrNull(row, 'requested_uc'),
    assetAmount: str(row, 'asset_amount'),
    assetDecimals: int(row, 'asset_decimals'),
    // The typed data verbatim, as the wallet was handed it. It is what the user's
    // signature covers, so it is taken as stored and never rebuilt.
    toSign: json(row, 'to_sign'),
    authorizationNonce: strOrNull(row, 'authorization_nonce'),
    validAfter: timestampOrNull(row, 'valid_after'),
    validBefore: timestampOrNull(row, 'valid_before'),
    state: str(row, 'state') as TopupIntentRow['state'],
    depositId: strOrNull(row, 'deposit_id'),
    expiresAt: timestamp(row, 'expires_at'),
    createdAt: timestamp(row, 'created_at'),
  };
}

export function depositRow(row: Row): DepositRow {
  return {
    id: str(row, 'id'),
    walletId: str(row, 'wallet_id'),
    intentId: strOrNull(row, 'intent_id'),
    asset: str(row, 'asset') as Asset,
    assetAmount: str(row, 'asset_amount'),
    assetDecimals: int(row, 'asset_decimals'),
    creditedUc: uc(row, 'credited_uc'),
    rateUcPerWholeUnit: uc(row, 'rate_uc_per_whole_unit'),
    rateSource: str(row, 'rate_source'),
    rateAt: timestamp(row, 'rate_at'),
    method: str(row, 'method') as DepositRow['method'],
    chainId: int(row, 'chain_id'),
    txHash: strOrNull(row, 'tx_hash'),
    logIndex: row['log_index'] === null ? null : int(row, 'log_index'),
    blockNumber: row['block_number'] === null ? null : int(row, 'block_number'),
    confirmations: int(row, 'confirmations'),
    authorizer: strOrNull(row, 'authorizer'),
    authorizationNonce: strOrNull(row, 'authorization_nonce'),
    state: str(row, 'state') as DepositRow['state'],
    ledgerEntryId: strOrNull(row, 'ledger_entry_id'),
    receiptId: strOrNull(row, 'receipt_id'),
    reorgedAt: timestampOrNull(row, 'reorged_at'),
    reversalEntryId: strOrNull(row, 'reversal_entry_id'),
    detectedAt: timestamp(row, 'detected_at'),
    confirmedAt: timestampOrNull(row, 'confirmed_at'),
    creditedAt: timestampOrNull(row, 'credited_at'),
  };
}

export function payoutRow(row: Row): PayoutRow {
  return {
    id: str(row, 'id'),
    walletId: str(row, 'wallet_id'),
    asset: str(row, 'asset') as Asset,
    amountUc: uc(row, 'amount_uc'),
    networkFeeUc: uc(row, 'network_fee_uc'),
    // Generated by the database, never written. Decoded through `uc` like every other
    // money column: a generated column is still a `bigint` and arrives as a string.
    netUc: uc(row, 'net_uc'),
    assetAmount: str(row, 'asset_amount'),
    assetDecimals: int(row, 'asset_decimals'),
    rateUcPerWholeUnit: uc(row, 'rate_uc_per_whole_unit'),
    rateAt: timestamp(row, 'rate_at'),
    destinationAddress: str(row, 'destination_address'),
    state: str(row, 'state') as PayoutRow['state'],
    blockedReason: strOrNull(row, 'blocked_reason'),
    chainId: int(row, 'chain_id'),
    txHash: strOrNull(row, 'tx_hash'),
    blockNumber: row['block_number'] === null ? null : int(row, 'block_number'),
    confirmations: int(row, 'confirmations'),
    holdId: strOrNull(row, 'hold_id'),
    ledgerEntryId: strOrNull(row, 'ledger_entry_id'),
    receiptId: strOrNull(row, 'receipt_id'),
    requestedAt: timestamp(row, 'requested_at'),
    submittedAt: timestampOrNull(row, 'submitted_at'),
    confirmedAt: timestampOrNull(row, 'confirmed_at'),
    failedAt: timestampOrNull(row, 'failed_at'),
  };
}

export function receiptRow(row: Row): ReceiptRow {
  return {
    id: str(row, 'id'),
    walletId: str(row, 'wallet_id'),
    kind: str(row, 'kind') as ReceiptRow['kind'],
    refType: str(row, 'ref_type'),
    refId: str(row, 'ref_id'),
    hour: str(row, 'hour'),
    amountUc: uc(row, 'amount_uc'),
    providerCostUc: uc(row, 'provider_cost_uc'),
    entryCount: int(row, 'entry_count'),
    direction: str(row, 'direction') as ReceiptRow['direction'],
    state: str(row, 'state') as ReceiptRow['state'],
    // `line` is the canonical record that gets hashed, so it is taken as stored and not
    // rebuilt from the columns beside it. `jsonb` does not preserve key order, so
    // `canonicalJson` imposes the fixed order from `spec/data-model.md` §7.1 at hashing
    // time.
    line: row['line'] as ReceiptLine,
    leafHash: strOrNull(row, 'leaf_hash'),
    sealHour: strOrNull(row, 'seal_hour'),
    leafIndex: row['leaf_index'] === null ? null : int(row, 'leaf_index'),
    openedAt: timestamp(row, 'opened_at'),
    finalizedAt: timestampOrNull(row, 'finalized_at'),
    sealedAt: timestampOrNull(row, 'sealed_at'),
  };
}

export function sealRow(row: Row): SealRow {
  return {
    hour: str(row, 'hour'),
    merkleRoot: str(row, 'merkle_root'),
    leafCount: int(row, 'leaf_count'),
    payload: str(row, 'payload'),
    state: str(row, 'state') as SealRow['state'],
    txHash: strOrNull(row, 'tx_hash'),
    blockNumber: row['block_number'] === null ? null : int(row, 'block_number'),
    confirmations: int(row, 'confirmations'),
    submittedAt: timestampOrNull(row, 'submitted_at'),
    confirmedAt: timestampOrNull(row, 'confirmed_at'),
    supersededBy: strOrNull(row, 'superseded_by'),
  };
}

