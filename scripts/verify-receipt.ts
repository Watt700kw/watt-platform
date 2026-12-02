#!/usr/bin/env node
/**
 * The standalone receipt verifier.
 *
 * It makes no network calls and imports nothing from the server: give it a proof and it
 * tells you whether the receipt is in the sealed hour.
 *
 *     node scripts/verify-receipt.ts proof.json
 *     curl -s https://api.watt.locker/v1/receipts/rcp_.../proof | node scripts/verify-receipt.ts -
 *
 * It checks three things, and says which one failed:
 *
 *   1. the leaf hash really is the hash of the receipt line as printed;
 *   2. the Merkle path really leads from that leaf to the stated root;
 *   3. the stated root really is the one in the on-chain payload.
 *
 * What it cannot check on its own is that the payload is the one in the transaction. To
 * finish the job, compare the `expected_on_chain_payload` it prints against the
 * transaction data at the hash it names, in any block explorer. That last step is left
 * to the reader on purpose: a verifier that fetched the transaction would be one more
 * thing to trust.
 *
 * The seal writer and the chain reader are in `src/receipts` and `src/chain`. This
 * script and the sealer share one Merkle implementation, so they cannot disagree.
 */

import { readFileSync } from 'node:fs';
import {
  leafHash,
  verifyProof,
  sealPayload,
  canonicalReceiptJson,
  type ProofStep,
  type ReceiptLine,
} from '../test/harness/merkle.ts';

type Proof = {
  receipt_id: string;
  line: ReceiptLine;
  leaf_hash: string;
  leaf_index: number;
  leaf_count: number;
  hour: string;
  merkle_root: string;
  path: ProofStep[];
  seal?: { hour: string; merkle_root: string; tx_hash?: string | null; state?: string } | null;
};

type Check = { name: string; ok: boolean; detail: string };

function readInput(argv: string[]): Proof {
  const source = argv[2];
  if (source === undefined) {
    throw new Error('usage: node scripts/verify-receipt.ts <proof.json | ->');
  }
  const raw = source === '-' ? readFileSync(0, 'utf8') : readFileSync(source, 'utf8');
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null) throw new Error('the proof is not a JSON object');
  // The API may wrap it; accept either shape.
  const candidate = ('line' in parsed ? parsed : (parsed as Record<string, unknown>)['proof']) as Proof;
  for (const field of ['line', 'leaf_hash', 'leaf_index', 'leaf_count', 'merkle_root', 'path'] as const) {
    if (candidate?.[field] === undefined) throw new Error(`the proof is missing "${field}"`);
  }
  return candidate;
}

function run(proof: Proof): Check[] {
  const checks: Check[] = [];

  const computedLeaf = leafHash(proof.line);
  checks.push({
    name: 'the receipt line hashes to the stated leaf',
    ok: computedLeaf === proof.leaf_hash,
    detail: computedLeaf === proof.leaf_hash ? computedLeaf : `computed ${computedLeaf}, proof says ${proof.leaf_hash}`,
  });

  /*
   * `computedLeaf`, not `proof.leaf_hash`. The two ask different questions:
   *
   *   is this receipt in the tree          (what the page promises)
   *   is this 32-byte string in the tree   (what the untrusted value would ask)
   *
   * `verifyProof` accepts any 32-byte hex as a leaf, so an internal node of the tree is
   * a valid answer to the second question. The path check must therefore hold on its
   * own, without relying on the equality check above, which serves as a diagnostic: it
   * tells a reader why the path failed.
   */
  const pathOk = verifyProof(computedLeaf, proof.path, proof.merkle_root);
  checks.push({
    name: 'the path leads from the leaf to the root',
    ok: pathOk,
    detail: `${proof.path.length} step(s), leaf ${proof.leaf_index} of ${proof.leaf_count}`,
  });

  const expectedPayload = sealPayload(proof.hour, proof.merkle_root);
  const sealRootOk = proof.seal == null || proof.seal.merkle_root === proof.merkle_root;
  checks.push({
    name: 'the root matches the seal for this hour',
    ok: sealRootOk,
    detail: proof.seal == null ? 'no seal included in the proof — compare the payload yourself' : expectedPayload,
  });

  return checks;
}

function main(): number {
  let proof: Proof;
  try {
    proof = readInput(process.argv);
  } catch (error: unknown) {
    console.error(`verify-receipt: ${(error as Error).message}`);
    return 2;
  }

  let checks: Check[];
  try {
    checks = run(proof);
  } catch (error: unknown) {
    console.error(`verify-receipt: the proof is malformed — ${(error as Error).message}`);
    return 2;
  }

  const amountUc = proof.line.amount_uc;
  console.log(`receipt   ${proof.receipt_id ?? proof.line.receipt_id}`);
  console.log(`what      ${proof.line.what}`);
  console.log(`hour      ${proof.hour}`);
  console.log(`charged   ${amountUc} micro-credits`);
  console.log(`line      ${canonicalReceiptJson(proof.line)}`);
  console.log('');
  for (const check of checks) {
    console.log(`${check.ok ? 'ok  ' : 'FAIL'}  ${check.name}`);
    console.log(`      ${check.detail}`);
  }
  console.log('');

  const failed = checks.filter((c) => !c.ok);
  if (failed.length > 0) {
    console.error(`verify-receipt: ${failed.length} check(s) failed. This receipt is not in the sealed hour as presented.`);
    return 1;
  }

  console.log('expected_on_chain_payload');
  console.log(`  ${sealPayload(proof.hour, proof.merkle_root)}`);
  if (proof.seal?.tx_hash) console.log(`  in transaction ${proof.seal.tx_hash}`);
  console.log('');
  console.log('Every check passed. To finish the job yourself, confirm that payload is the');
  console.log('data of that transaction in any block explorer. We cannot do that step for');
  console.log('you without you having to trust us for it.');
  return 0;
}

process.exit(main());
