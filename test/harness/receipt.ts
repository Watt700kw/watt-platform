/**
 * The receipt line's `what` string, re-exported from `src/receipts/what.ts`.
 *
 * `what` is a field of the hashed receipt line, so it has exactly one canonical
 * definition, kept beside the hashing. Two renderers that disagree about whether 4324
 * seconds is `1h 12m 04s` or `1h 12m 4s` produce two different leaf hashes for the same
 * charge, and one of them fails to verify against the seal.
 *
 * The harness keeps its import path (`#harness/receipt`).
 */

export {
  duration,
  machineWhat,
  outputWhat,
  clipWhat,
  voiceWhat,
  depositWhat,
  payoutWhat,
  refundWhat,
  grantWhat,
  adjustmentWhat,
  type ReceiptKind,
} from '../../src/receipts/what.ts';
