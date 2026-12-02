/**
 * The wire shapes of the host operations, field by field: a row carries ids and figures a
 * host must not see, so nothing here is a spread of one. In particular no view ever names
 * a customer — not a wallet, not an instance, not a key (§14).
 */

import { HOST_SHARE_BPS, HOST_TERMS_VERSION, PAYOUT_MINIMUM_UC } from './constants.ts';
import type { Earnings } from './earnings.ts';
import type { PayoutRequestRow } from './payouts.ts';
import type { HostRow } from './store.ts';

export function earningsSummary(earnings: Earnings): Record<string, number> {
  return {
    owed_uc: earnings.owedUc,
    maturing_uc: earnings.maturingUc,
    held_uc: earnings.heldUc,
    requested_uc: earnings.requestedUc,
    payable_uc: earnings.payableUc,
    paid_uc: earnings.paidUc,
    in_flight_uc: earnings.inFlightUc,
  };
}

export function hostView(
  host: HostRow,
  extra: { readonly machineCount: number; readonly earnings: Earnings },
): Record<string, unknown> {
  return {
    id: host.id,
    state: host.state,
    terms_version: host.termsVersion,
    current_terms_version: HOST_TERMS_VERSION,
    terms_accepted_at: host.termsAcceptedAt,
    suspended_reason: host.suspendedReason,
    share_bps: HOST_SHARE_BPS,
    payout_minimum_uc: PAYOUT_MINIMUM_UC,
    machine_count: extra.machineCount,
    earnings: earningsSummary(extra.earnings),
    created_at: host.createdAt,
  };
}

export function earningsView(earnings: Earnings): Record<string, unknown> {
  return { ...earningsSummary(earnings), rentals: earnings.rentals };
}

export function payoutRequestView(request: PayoutRequestRow): Record<string, unknown> {
  return {
    id: request.id,
    amount_uc: request.amountUc,
    state: request.state,
    payout_id: request.payoutId,
    requested_at: request.requestedAt,
    decided_at: request.decidedAt,
    decision_note: request.decisionNote,
    withdrawn_at: request.withdrawnAt,
  };
}
