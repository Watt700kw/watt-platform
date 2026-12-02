/**
 * The receipt leaf hash and the hourly Merkle tree, re-exported from `src/receipts`.
 *
 * The canonical implementation lives in `src/receipts/merkle.ts`, shared by the sealer
 * and by `scripts/verify-receipt.ts`, so the code that seals and the code that verifies
 * cannot disagree. It lives under `src/` rather than here so that production code never
 * imports from the test tree, which a pruned deployment artifact does not contain.
 *
 * The harness keeps its import path (`#harness/merkle`).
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
} from '../../src/receipts/merkle.ts';

export type { ReceiptLine, MerkleTree, ProofStep } from '../../src/receipts/merkle.ts';
