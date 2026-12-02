/**
 * The receipt and seal rows, and what the sealer does to them.
 *
 * `spec/data-model.md` §7. The ledger writes a receipt: `charge()` is "the only thing
 * that writes a receipt" (`spec/ledger.md` §7). This module owns the three columns
 * that turn a `final` receipt into a sealed one: `leaf_index`, `seal_hour`,
 * `sealed_at`.
 *
 * A receipt's content is a money fact and belongs to the ledger. A receipt's place in
 * an hour's tree is a chain fact and belongs here.
 */

import type { ReceiptLine } from './reference.ts';

/** `spec/data-model.md` §7.1. */
export type ReceiptRow = {
  id: string;
  walletId: string;
  kind: 'machine' | 'output' | 'deposit' | 'payout' | 'refund' | 'grant' | 'adjustment';
  refType: string;
  refId: string;
  /** `YYYY-MM-DDTHH`, UTC. The unit receipts are sealed in. */
  hour: string;
  amountUc: number;
  providerCostUc: number;
  entryCount: number;
  direction: 'debit_user' | 'credit_user';
  /**
   * `open` while more can be added; `final` at the earlier of the hour ending or the
   * subject ending; `sealed` once its hour's root is on chain.
   */
  state: 'open' | 'final' | 'sealed';
  /** The canonical record. This is what gets hashed. */
  line: ReceiptLine;
  leafHash: string | null;
  sealHour: string | null;
  leafIndex: number | null;
  openedAt: string;
  finalizedAt: string | null;
  sealedAt: string | null;
};

export type ReceiptStore = {
  findById(id: string): Promise<ReceiptRow | null>;
  /**
   * One wallet's receipts, newest first, with the filters `GET /v1/receipts` offers.
   *
   * A 30-hour machine is thirty receipts sharing one `ref.id`. `refId` is how the
   * dashboard and the public meter fetch the set that renders as a single
   * `rtx 4090 · 1h 12m 04s` line.
   */
  listForWallet(
    walletId: string,
    options: { limit: number; kind?: string; refId?: string; from?: string; to?: string },
  ): Promise<ReceiptRow[]>;
  /**
   * Everything sealable as of the end of `hour`: `state = 'final'`, `seal_hour IS NULL`,
   * and `hour <= :hour`, ordered by `(opened_at, id)` ascending.
   *
   * This is the backlog, not only the hour. A receipt that became `final` for 14:00 a
   * second after 14:00's root was written cannot join that root, which is already on
   * chain, so it joins 15:00's, with `hour = '…T14'` and `seal_hour = '…T15'`. That is
   * why `receipts.hour` and `receipts.seal_hour` are separate columns. A query for
   * `hour = :hour` alone would leave such a receipt `final` with `seal_hour` null and
   * nothing able to advance it, and its proof would answer `seal_not_written`
   * indefinitely.
   *
   * The ordering is part of the contract. `ReceiptProof` in `spec/openapi.yaml` says
   * the tree is built over leaves ordered by `leaf_index`, "assigned by
   * `(opened_at, id)` ascending, **so the ordering is reproducible from the data by
   * anyone**". A store that returned them in another order would produce a root nobody
   * else could rebuild.
   */
  listSealableAt(hour: string): Promise<ReceiptRow[]>;
  /**
   * Every receipt assigned to one hour's tree, ordered by `leaf_index`. Rebuilds a proof.
   *
   * Keyed on `seal_hour` and not on `state`. `leaf_index` and `seal_hour` are written
   * when the tree is built, and `state` becomes `sealed` only once the root confirms. A
   * proof is rebuilt from the leaf set the root was computed over, which is the set
   * sharing a `seal_hour`, whatever the states are.
   */
  listBySealHour(hour: string): Promise<ReceiptRow[]>;
  /** Write `leaf_index` and `seal_hour`, then `state = 'sealed'` with `sealed_at`. */
  assignLeaves(hour: string, leaves: Array<{ id: string; leafIndex: number }>): Promise<void>;
  markSealed(hour: string, sealedAt: string): Promise<void>;
  /**
   * Put an hour's receipts back to `final` after its root was reorged out.
   *
   * `seal_hour` and `leaf_index` are kept. The root is a function of the receipts and
   * the receipts are immutable, so the leaf set does not change and the same root is
   * resubmitted. Only the claim that it is on chain is withdrawn.
   */
  unmarkSealed(hour: string): Promise<void>;
};

/** `spec/data-model.md` §7.2. One row per UTC hour that had at least one `final` receipt. */
export type SealRow = {
  hour: string;
  merkleRoot: string;
  leafCount: number;
  /** The exact bytes written on chain: `watt:receipts:v1:HOUR:ROOT`. */
  payload: string;
  state: 'pending' | 'submitted' | 'confirmed' | 'reorged' | 'failed';
  txHash: string | null;
  blockNumber: number | null;
  confirmations: number;
  submittedAt: string | null;
  confirmedAt: string | null;
  /** The replacement transaction after a reorg. The root does not change. */
  supersededBy: string | null;
};

export type SealStore = {
  findByHour(hour: string): Promise<SealRow | null>;
  insert(row: SealRow): Promise<SealRow>;
  update(hour: string, patch: Partial<SealRow>): Promise<SealRow>;
  /**
   * Seals the watcher still has to decide about.
   *
   * `pending`, `submitted` and `reorged`, and also `confirmed` seals whose block is at
   * or after `reorgWatchFromBlock`. A confirmed root can still be reorged out, and if
   * it left the watch at confirmation its receipts would go on saying `sealed` with
   * nothing to notice.
   */
  listPending(options: { reorgWatchFromBlock: number }): Promise<SealRow[]>;
  list(options: { limit: number; before?: string }): Promise<SealRow[]>;
};
