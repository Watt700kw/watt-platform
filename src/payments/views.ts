/**
 * Row to wire.
 *
 * `spec/openapi.yaml` is snake_case on the wire and this directory is camelCase in
 * memory, so the translation lives in one file. Being the only place that serialises,
 * it enforces three rules:
 *
 *   - money is a JSON number, integer-valued, never a string or a decimal
 *     (`MicroCredits`);
 *   - an asset amount is a decimal string of base units, never a number
 *     (`AssetAmount`, `spec/ledger.md` §2.3);
 *   - addresses in responses are lowercase (`EvmAddress`).
 *
 * Every money value is run through `assertUc` on the way out of a row. That is the third
 * of the three boundaries in `spec/ledger.md` §2.1, and the one that catches a bad
 * migration.
 */

import { assertUc } from './money.ts';
import type { DepositRow, PayoutRow, TopupIntentRow } from './ports.ts';

export function topupIntentView(row: TopupIntentRow): Record<string, unknown> {
  return {
    id: row.id,
    asset: row.asset,
    amount_uc: row.requestedUc === null ? null : assertUc(row.requestedUc, 'requested_uc'),
    asset_amount: row.assetAmount,
    asset_decimals: row.assetDecimals,
    to_sign: row.toSign,
    state: row.state,
    deposit_id: row.depositId,
    expires_at: row.expiresAt,
  };
}

export function depositView(row: DepositRow): Record<string, unknown> {
  return {
    id: row.id,
    asset: row.asset,
    asset_amount: row.assetAmount,
    asset_decimals: row.assetDecimals,
    credited_uc: assertUc(row.creditedUc, 'credited_uc'),
    rate_uc_per_whole_unit: assertUc(row.rateUcPerWholeUnit, 'rate_uc_per_whole_unit'),
    rate_source: row.rateSource,
    method: row.method,
    state: row.state,
    tx_hash: row.txHash,
    confirmations: row.confirmations,
    receipt_id: row.receiptId,
    detected_at: row.detectedAt,
    credited_at: row.creditedAt,
  };
}

export function payoutView(row: PayoutRow): Record<string, unknown> {
  return {
    id: row.id,
    asset: row.asset,
    amount_uc: assertUc(row.amountUc, 'amount_uc'),
    // Both required by `openapi.yaml` `Payout`. `amount_uc` leaves the balance and
    // `net_uc` is what the transfer moves, so the figure shown is the figure that
    // arrives.
    network_fee_uc: assertUc(row.networkFeeUc, 'network_fee_uc'),
    net_uc: assertUc(row.netUc, 'net_uc'),
    asset_amount: row.assetAmount,
    asset_decimals: row.assetDecimals,
    destination_address: row.destinationAddress,
    state: row.state,
    blocked_reason: row.blockedReason,
    tx_hash: row.txHash,
    requested_at: row.requestedAt,
    confirmed_at: row.confirmedAt,
  };
}

/** `spec/openapi.yaml` `Page` — key-set pagination, embedded in every list response. */
export function page<T>(rows: T[], limit: number, cursorOf: (row: T) => string): Record<string, unknown> {
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const last = data[data.length - 1];
  return {
    next_cursor: hasMore && last !== undefined ? cursorOf(last) : null,
    has_more: hasMore,
    data,
  };
}
