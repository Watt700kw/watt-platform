/**
 * The receipt leaf hash and the hourly Merkle tree, per `spec/data-model.md` §7.
 *
 * This is the canonical implementation. It lives with the sealing code and the proof
 * endpoint, under `src/`, so that production code never imports from the test tree.
 * `test/harness/merkle.ts` re-exports it, and `scripts/verify-receipt.ts` uses it, so
 * the code that seals and the code that verifies cannot disagree.
 *
 * Two decisions to understand before changing anything:
 *
 * 1. The canonical JSON uses a fixed key order, not sorted keys. The order is the one
 *    printed in `spec/data-model.md` §7.1. With a fixed order the standalone verifier
 *    needs no canonicaliser and can emit the bytes by hand.
 *
 * 2. An odd node is promoted unchanged, never duplicated. Duplicating the last leaf
 *    lets two different leaf sets produce the same root, which would make a proof
 *    worthless.
 */

import { createHash } from 'node:crypto';

export type ReceiptLine = {
  v: 1;
  receipt_id: string;
  wallet: string;
  kind: 'machine' | 'output' | 'deposit' | 'payout' | 'refund' | 'grant' | 'adjustment';
  what: string;
  hour: string;
  from: string;
  to: string;
  metered_seconds: number | null;
  amount_uc: number;
  basis: Record<string, unknown>;
};

/** The exact field order that gets hashed. Changing it invalidates every past proof. */
export const RECEIPT_LINE_KEY_ORDER = [
  'v',
  'receipt_id',
  'wallet',
  'kind',
  'what',
  'hour',
  'from',
  'to',
  'metered_seconds',
  'amount_uc',
  'basis',
] as const;

function canonicalValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new Error('canonical receipt JSON holds no fractional numbers — money is integer micro-credits');
    }
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(',')}]`;
  if (typeof value === 'object') {
    // Nested objects (`basis`) use sorted keys: they are small, machine-generated, and
    // a verifier can sort three keys without a library.
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalValue(v)}`).join(',')}}`;
  }
  throw new Error(`canonical receipt JSON cannot hold ${typeof value}`);
}

/** The bytes that get hashed. UTF-8, fixed key order, no insignificant whitespace. */
export function canonicalReceiptJson(line: ReceiptLine): string {
  const record = line as unknown as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of RECEIPT_LINE_KEY_ORDER) {
    if (!(key in record)) throw new Error(`receipt line is missing ${key}`);
    parts.push(`${JSON.stringify(key)}:${canonicalValue(record[key])}`);
  }
  const extra = Object.keys(record).filter(
    (k) => !(RECEIPT_LINE_KEY_ORDER as readonly string[]).includes(k),
  );
  if (extra.length > 0) {
    throw new Error(`receipt line has fields not in the contract: ${extra.join(', ')}`);
  }
  return `{${parts.join(',')}}`;
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

/** `'0x' + sha256(canonical_json(line))`. */
export function leafHash(line: ReceiptLine): string {
  return `0x${sha256Hex(Buffer.from(canonicalReceiptJson(line), 'utf8'))}`;
}

function hexToBuffer(hex: string): Buffer {
  if (!/^0x[0-9a-f]{64}$/.test(hex)) throw new Error(`not a 32-byte lowercase hex value: ${hex}`);
  return Buffer.from(hex.slice(2), 'hex');
}

/** Internal nodes hash the concatenation of their children's bytes. */
export function hashPair(left: string, right: string): string {
  return `0x${sha256Hex(Buffer.concat([hexToBuffer(left), hexToBuffer(right)]))}`;
}

export type MerkleTree = {
  root: string;
  leaves: string[];
  levels: string[][];
};

export function buildTree(leaves: string[]): MerkleTree {
  if (leaves.length === 0) throw new Error('an hour with no final receipts is not sealed at all');
  for (const leaf of leaves) hexToBuffer(leaf);

  const levels: string[][] = [leaves.slice()];
  let current = leaves.slice();
  while (current.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i]!;
      const right = current[i + 1];
      // Odd node: promoted unchanged, not duplicated. See the header comment.
      next.push(right === undefined ? left : hashPair(left, right));
    }
    levels.push(next);
    current = next;
  }
  return { root: current[0]!, leaves: leaves.slice(), levels };
}

export type ProofStep = { hash: string; side: 'left' | 'right' };

export function buildProof(tree: MerkleTree, leafIndex: number): ProofStep[] {
  if (!Number.isInteger(leafIndex) || leafIndex < 0 || leafIndex >= tree.leaves.length) {
    throw new Error(`leaf index ${leafIndex} is not in a tree of ${tree.leaves.length} leaves`);
  }
  const path: ProofStep[] = [];
  let index = leafIndex;
  for (let level = 0; level < tree.levels.length - 1; level += 1) {
    const nodes = tree.levels[level]!;
    const isRight = index % 2 === 1;
    const siblingIndex = isRight ? index - 1 : index + 1;
    const sibling = nodes[siblingIndex];
    // No sibling means this node was promoted; nothing to add at this level.
    if (sibling !== undefined) {
      path.push({ hash: sibling, side: isRight ? 'left' : 'right' });
    }
    index = Math.floor(index / 2);
  }
  return path;
}

/**
 * What the standalone verifier does: a leaf, a path and a root, with no network and
 * without trusting this API.
 */
export function verifyProof(leaf: string, path: ProofStep[], root: string): boolean {
  let computed = leaf;
  for (const step of path) {
    computed = step.side === 'left' ? hashPair(step.hash, computed) : hashPair(computed, step.hash);
  }
  return computed === root;
}

/** The exact bytes written on chain for an hour. */
export function sealPayload(hour: string, root: string): string {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}$/.test(hour)) {
    throw new Error(`not an hour bucket: ${hour}`);
  }
  hexToBuffer(root);
  return `watt:receipts:v1:${hour}:${root}`;
}

export function parseSealPayload(payload: string): { hour: string; root: string } {
  const match = /^watt:receipts:v1:([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}):(0x[0-9a-f]{64})$/.exec(payload);
  if (!match) throw new Error(`not a WATT seal payload: ${payload}`);
  return { hour: match[1]!, root: match[2]! };
}
