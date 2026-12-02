/**
 * The receipt line, and the check that keeps the public claim true.
 *
 * `spec/data-model.md` §7.1 fixes the line's shape and its key order, because
 * `leaf_hash = '0x' + sha256(canonical_json(line))` and a standalone verifier has to
 * reproduce those bytes with no canonicaliser. `line.what` is inside the hash, so its
 * format is fixed per kind in the same section and shared through `reference.ts`.
 *
 * ## Why the sealer recomputes a hash it was handed
 *
 * Per `spec/events.md` §3.1 the ledger emits `receipt.finalized` carrying `leaf_hash`,
 * so the sealer is given the hash. It recomputes it from the stored `line` anyway,
 * before the leaf goes into a tree.
 *
 * Visitors check their own receipt against the on-chain root with a script that hashes
 * the `line` the API returns. If a stored `leaf_hash` differs from the hash of its own
 * `line`, either the root was built over a leaf the visitor cannot reproduce, or the
 * line was edited after it was hashed. Both make the published claim false, and both
 * are silent: the seal confirms, the books balance, and the only symptom is a visitor
 * whose proof fails.
 *
 * A mismatched leaf is therefore left out of the tree and reported in a
 * `ledger_divergence` incident. See `sealHour` in `sealing.ts`.
 */

import { canonicalReceiptJson, leafHash, type ReceiptLine } from './reference.ts';
import type { ReceiptRow } from './ports.ts';

export type LeafMismatch = {
  receiptId: string;
  stored: string | null;
  computed: string;
  canonical: string;
};

/** The hash of a receipt's own `line`, by the rule the verifier uses. */
export function computeLeafHash(line: ReceiptLine): string {
  return leafHash(line);
}

/**
 * Check a stored `leaf_hash` against the hash of its stored `line`.
 *
 * Returns the mismatch rather than throwing, so that a caller can collect every bad
 * receipt in an hour and report them in one incident.
 */
export function checkLeaf(row: ReceiptRow): LeafMismatch | null {
  let computed: string;
  let canonical: string;
  try {
    canonical = canonicalReceiptJson(row.line);
    computed = leafHash(row.line);
  } catch (error: unknown) {
    // A line that cannot be canonicalised at all (an extra field, a fractional amount)
    // is also a mismatch: there is no hash to compare.
    return {
      receiptId: row.id,
      stored: row.leafHash,
      computed: `uncomputable: ${(error as Error).message}`,
      canonical: '',
    };
  }
  if (row.leafHash === computed) return null;
  return { receiptId: row.id, stored: row.leafHash, computed, canonical };
}

/**
 * `(opened_at, id)` ascending: the ordering by which a leaf index is assigned.
 *
 * The ordering is reproducible from the data, so a reader who fetches an hour's
 * receipts can rebuild the same tree. `opened_at` comes first with `id` as the
 * tiebreak, and `id` is a ULID, so the tiebreak is itself time-ordered.
 */
export function byLeafOrder(a: ReceiptRow, b: ReceiptRow): number {
  if (a.openedAt !== b.openedAt) return a.openedAt < b.openedAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
