/**
 * The one place the sealing code names its hashing and rendering sources.
 *
 * The hashing half (the receipt leaf hash, the hourly tree, the on-chain payload) is
 * `./merkle.ts`. The rendering half (`line.what`, which is inside that hash) is
 * `./what.ts`. Anything inside the hash has exactly one canonical definition, or proofs
 * diverge, and that definition lives with the hashing. Other modules that render these
 * strings import it from here.
 *
 * The published claim is that a visitor can check their own receipt against the
 * on-chain root, and that holds only while the sealer and `scripts/verify-receipt.ts`
 * agree. Both use this single implementation. This file is the single seam, so moving
 * either module is a one-line change.
 */

export {
  RECEIPT_LINE_KEY_ORDER,
  canonicalReceiptJson,
  leafHash,
  hashPair,
  buildTree,
  buildProof,
  verifyProof,
  sealPayload,
  parseSealPayload,
  type ReceiptLine,
  type MerkleTree,
  type ProofStep,
} from './merkle.ts';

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
} from './what.ts';
