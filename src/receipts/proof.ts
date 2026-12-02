/**
 * `GET /v1/receipts/{id}/proof`: everything needed to check one receipt against a root
 * on Robinhood Chain, without trusting this API.
 *
 * The published claim is that a visitor can check a receipt themselves. It holds only
 * if this endpoint and `scripts/verify-receipt.ts` agree, so the proof is rebuilt from
 * the stored leaf set on every request rather than cached. A cached proof would be a
 * second copy that could diverge.
 *
 * Three refusals, each with its own code:
 *
 *   - The receipt is still `open`: `receipt_not_sealable`. More can still be added to
 *     it, so it has no leaf hash and no place in a tree.
 *   - Its hour has no confirmed root yet: `seal_not_written`. Confirmed, not merely
 *     submitted, because a submitted root can still be reorged out and a proof against
 *     a transaction that may vanish is worse than a wait.
 *   - The rebuilt root disagrees with the stored one: no proof is served and an
 *     incident is opened. The books and the chain disagree, and a proof from either
 *     side would be a guess.
 */

import { settlementError } from '../payments/errors.ts';
import type { EventPublisher, IncidentStore } from '../payments/ports.ts';
import type { Clock } from '../../test/harness/clock.ts';
import { checkLeaf } from './line.ts';
import type { ReceiptRow, ReceiptStore, SealRow, SealStore } from './ports.ts';
import { buildProof, buildTree, type ProofStep } from './reference.ts';
import { effectiveTxHash } from './sealing.ts';

export type ProofContext = {
  clock: Clock;
  receipts: ReceiptStore;
  seals: SealStore;
  incidents: IncidentStore;
  events?: EventPublisher;
};

export type ReceiptProof = {
  receipt_id: string;
  line: ReceiptRow['line'];
  leaf_hash: string;
  leaf_index: number;
  leaf_count: number;
  hour: string;
  merkle_root: string;
  path: ProofStep[];
  seal: Record<string, unknown>;
};

export function sealView(seal: SealRow): Record<string, unknown> {
  return {
    hour: seal.hour,
    merkle_root: seal.merkleRoot,
    leaf_count: seal.leafCount,
    payload: seal.payload,
    state: seal.state,
    tx_hash: effectiveTxHash(seal),
    block_number: seal.blockNumber,
    confirmed_at: seal.confirmedAt,
  };
}

/**
 * Build the proof for one receipt.
 *
 * `walletId` is the caller's. A receipt they do not own is `404`, never `403`, because
 * `spec/errors.md` §4 says a resource the caller may not see and a resource that does
 * not exist get the same answer. Passing `null` skips the check, for internal callers
 * (the verifier's test, reconciliation) that are not acting for a wallet.
 */
export async function buildReceiptProof(
  ctx: ProofContext,
  receiptId: string,
  walletId: string | null,
): Promise<ReceiptProof> {
  const receipt = await ctx.receipts.findById(receiptId);
  if (receipt === null || (walletId !== null && receipt.walletId !== walletId)) {
    throw settlementError('not_found', 'We could not find that receipt.');
  }

  if (receipt.state === 'open') {
    throw settlementError(
      'receipt_not_sealable',
      'That line is still being added to. It is sealed at the end of its hour.',
      { state: 'open' },
    );
  }

  const sealHour = receipt.sealHour;
  if (sealHour === null || receipt.leafIndex === null || receipt.leafHash === null) {
    throw settlementError(
      'seal_not_written',
      'That hour has not been sealed on chain yet. It is sealed every hour.',
      { hour: receipt.hour, state: 'pending' },
    );
  }

  const seal = await ctx.seals.findByHour(sealHour);
  if (seal === null || seal.state !== 'confirmed') {
    throw settlementError(
      'seal_not_written',
      'That hour has not been sealed on chain yet. It is sealed every hour.',
      { hour: receipt.hour, state: seal?.state ?? 'pending' },
    );
  }

  const leaves = await ctx.receipts.listBySealHour(sealHour);
  const divergence = await verifyAgainstSeal(ctx, seal, receipt, leaves);
  if (divergence !== null) throw divergence;

  const tree = buildTree(leaves.map((r) => r.leafHash as string));
  const index = leaves.findIndex((r) => r.id === receipt.id);
  return {
    receipt_id: receipt.id,
    line: receipt.line,
    leaf_hash: receipt.leafHash,
    leaf_index: index,
    leaf_count: leaves.length,
    hour: seal.hour,
    merkle_root: seal.merkleRoot,
    path: buildProof(tree, index),
    seal: sealView(seal),
  };
}

/**
 * Verify the proof before serving it.
 *
 * The check is cheap (one tree over one hour) and catches a divergence before a
 * visitor is told that their own receipt does not verify. It can fail in three ways,
 * and all three have the same result: no proof, and an incident.
 */
async function verifyAgainstSeal(
  ctx: ProofContext,
  seal: SealRow,
  receipt: ReceiptRow,
  leaves: ReceiptRow[],
): Promise<Error | null> {
  const problems: Record<string, unknown>[] = [];

  if (leaves.length !== seal.leafCount) {
    problems.push({ reason: 'leaf_count_mismatch', stored: seal.leafCount, found: leaves.length });
  }
  for (const leaf of leaves) {
    const mismatch = checkLeaf(leaf);
    if (mismatch !== null) problems.push({ reason: 'leaf_hash_mismatch', ...mismatch });
  }
  if (!leaves.some((r) => r.id === receipt.id)) {
    problems.push({ reason: 'receipt_not_in_its_own_hour', receipt_id: receipt.id });
  }
  if (problems.length === 0) {
    const root = buildTree(leaves.map((r) => r.leafHash as string)).root;
    if (root !== seal.merkleRoot) {
      problems.push({ reason: 'root_mismatch', stored: seal.merkleRoot, rebuilt: root });
    }
  }
  if (problems.length === 0) return null;

  const incident = await ctx.incidents.open({
    kind: 'ledger_divergence',
    walletId: receipt.walletId,
    refType: 'seal',
    refId: seal.hour,
    severity: 'critical',
    detail: { reason: 'an hour cannot be rebuilt from its receipts', hour: seal.hour, problems },
    openedAt: ctx.clock.nowIso(),
  });
  return settlementError(
    'seal_not_written',
    'We cannot produce that proof right now. Someone has been told.',
    { hour: seal.hour, state: 'pending', incident_id: incident.id },
  );
}
