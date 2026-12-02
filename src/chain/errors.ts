/**
 * Mapping what the chain says into `spec/errors.md` §9.
 *
 * An unreachable chain is not a 500. A dead RPC endpoint is `chain_unavailable` with a
 * `Retry-After`, because a caller who retries succeeds. Only the three reasons the
 * document names are translated; anything unrecognised is treated as the chain being
 * unreachable.
 */

import { settlementError, type SettlementError } from '../payments/errors.ts';

/** How long to wait before retrying a chain read. `spec/errors.md` §9. */
export const CHAIN_RETRY_AFTER_SECONDS = 15;

/** The reasons a port is allowed to carry. Anything else is an unreachable chain. */
const TRANSLATED = new Set(['authorization_replayed', 'authorization_invalid', 'transaction_reverted']);

function reasonOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const reason = (error as { reason?: unknown }).reason;
  return typeof reason === 'string' ? reason : null;
}

export function chainUnavailable(): SettlementError {
  return settlementError(
    'chain_unavailable',
    'We cannot reach the chain right now. Try again in a moment.',
    { retry_after_seconds: CHAIN_RETRY_AFTER_SECONDS },
    CHAIN_RETRY_AFTER_SECONDS,
  );
}

export function transactionReverted(txHash: string | null): SettlementError {
  return settlementError(
    'transaction_reverted',
    'The transfer did not go through on chain.',
    txHash === null ? null : { tx_hash: txHash },
  );
}

/**
 * Translate a throw from a `ChainClient` call.
 *
 * `authorization_replayed` has no `details` here: the document's shape is
 * `{ deposit_id, settled_at }`, and only the caller that owns the deposit row knows
 * those. The caller fills them in; this function never invents an id.
 */
export function fromChainError(error: unknown): SettlementError {
  const reason = reasonOf(error);
  if (reason === null || !TRANSLATED.has(reason)) return chainUnavailable();
  if (reason === 'authorization_replayed') {
    return settlementError(
      'authorization_replayed',
      'That authorisation has already been used. It credits exactly once.',
    );
  }
  if (reason === 'transaction_reverted') {
    return settlementError('transaction_reverted', 'The transfer did not go through on chain.');
  }
  return settlementError(
    'authorization_invalid',
    'That authorisation does not check out. Start the top-up again.',
    { reason: 'signature_mismatch' },
  );
}
