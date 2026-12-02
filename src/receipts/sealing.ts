/**
 * The hourly seal: build one UTC hour's Merkle root and write it on Robinhood Chain.
 *
 * Every hour, that hour's receipt lines are sealed. `spec/ledger.md` §8.1 makes this
 * hold for a machine that is still running: a receipt is one per subject per UTC hour,
 * so a 30-hour machine produces 30 receipts and each is sealed in the hour it
 * happened, instead of one receipt staying open across thirty seals.
 *
 * Two rules from `spec/data-model.md` §7.2:
 *
 *   - An odd node is promoted unchanged, never duplicated. Duplicating the last leaf
 *     lets two different leaf sets produce the same root, which makes every proof
 *     worthless. `reference.ts` does the promoting; this module must not hand it a
 *     padded leaf set.
 *   - A reorg does not change the root. The root is a function of the receipts and the
 *     receipts are immutable, so a reorged seal is resubmitted with the same root
 *     rather than rebuilt. If a rebuild produced a different root for the same hour,
 *     the first root was wrong.
 *
 * And one rule of this module: a leaf that cannot be reproduced does not go into a
 * root. See `line.ts`.
 *
 * ## The states an hour can be in, and what moves it out of each
 *
 * `spec/data-model.md` §7.2 names five:
 *
 *   - no row: nothing is built. `sealHour` builds one.
 *   - `pending`: the root is built and the leaf set is recorded on the receipts;
 *     nothing is on chain. `listPending` returns it, so `pollSeal` submits it, and
 *     `sealHour` submits it too if it is called for that hour again.
 *   - `submitted`: a transaction carries the root. `pollSeal` watches it to depth, or
 *     notices that it has gone and writes the same root again.
 *   - `confirmed`: at `CONFIRMATION_DEPTH`, so the receipts say `sealed`. It stays
 *     under reorg watch for `SEAL_REORG_WATCH_DEPTH` blocks past its own.
 *   - `reorged`: the transaction left the canonical chain. `tx_hash` keeps the first
 *     transaction and `superseded_by` the replacement; the root does not change.
 *   - `failed`: nothing in this module writes it. The state is in the schema's `CHECK`
 *     and in the public contract's enum, and `recoverStrandedSeals` still advances a
 *     row that holds it, but the sealer does not park an hour there.
 *
 * The sealer never writes `failed` because `listPending` does not return that state,
 * so no poller would look at the hour again. Its receipts could not join a later hour
 * either: the tree has already claimed them, and `listSealableAt` offers only receipts
 * whose `seal_hour` is null. One throw from the chain client would leave an hour's
 * receipts unsealed permanently, with every proof request answering
 * `seal_not_written` and no alert.
 *
 * Two rules prevent that, each with a test in `stranded.test.ts`:
 *
 *   1. a failed submission leaves the hour in a state a poller returns, with its root
 *      and its leaf set untouched, so the next pass tries again;
 *   2. an hour with no transaction for `STRANDED_AFTER_HOURS` is named in an incident
 *      on every hourly run until its root is on chain.
 */

import { CONFIRMATION_DEPTH } from '../chain/constants.ts';
import { REORG_WATCH_DEPTH } from '../chain/watcher.ts';
import { fromChainError } from '../chain/errors.ts';
import type { ChainClient, ChainTransactionView, TreasurySigner } from '../chain/ports.ts';
import type { EventPublisher, IncidentStore } from '../payments/ports.ts';
import type { Clock } from '../../test/harness/clock.ts';
import { byLeafOrder, checkLeaf, type LeafMismatch } from './line.ts';
import type { ReceiptStore, SealRow, SealStore } from './ports.ts';
import { buildTree, sealPayload } from './reference.ts';

export type SealerContext = {
  clock: Clock;
  /**
   * The treasury's wallet row: `wallets.kind = 'treasury'`.
   *
   * `spec/events.md` §2 says `wallet_id` is "null only for `catalog.updated`", and
   * `test/harness/events.ts` enforces that. A `seal.written` event belongs to no single
   * wallet, because one hour's root covers every wallet charged in it. The event must
   * carry some wallet, so it carries the one that wrote the transaction rather than an
   * arbitrary user's id.
   */
  treasuryWalletId: string;
  chain: ChainClient;
  treasury: TreasurySigner;
  receipts: ReceiptStore;
  seals: SealStore;
  incidents: IncidentStore;
  events: EventPublisher;
};

export type SealOutcome =
  | { kind: 'nothing_to_seal'; hour: string; quarantined?: LeafMismatch[] }
  | { kind: 'already_sealed'; seal: SealRow }
  | { kind: 'submitted'; seal: SealRow; quarantined?: LeafMismatch[] };

/**
 * How long a confirmed seal stays under reorg watch, in blocks past its own.
 *
 * The same figure as a deposit's. The spec fixes the confirmation depth and does not
 * say when watching stops, so this module chooses.
 */
export const SEAL_REORG_WATCH_DEPTH = REORG_WATCH_DEPTH;

/** `YYYY-MM-DDTHH`. */
const HOUR = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}$/;

export function assertHour(hour: string): string {
  if (!HOUR.test(hour)) throw new Error(`not a UTC hour bucket: ${hour}`);
  return hour;
}

/** The hour before the one `nowIso` is in. The latest hour that can be complete. */
export function previousHour(nowIso: string): string {
  const ms = Date.parse(nowIso);
  if (Number.isNaN(ms)) throw new Error(`not an instant: ${nowIso}`);
  return new Date(ms - 3_600_000).toISOString().slice(0, 13);
}

/**
 * Seal one hour.
 *
 * Idempotent on the hour: an hour that already has a transaction is left alone, and an
 * hour whose root was built but never reached the chain is resubmitted rather than
 * rebuilt. That makes it safe to run from a schedule, from a retry, and from both at
 * once.
 *
 * Before this hour's work it recovers hours that never landed (see
 * `recoverStrandedSeals`), so a backlog is worked off by the same schedule and an hour
 * that stays stuck is reported.
 *
 * The sequence:
 *
 *   1. collect everything sealable as of the end of this hour: the backlog, not only
 *      this hour's receipts. See `listSealableAt`;
 *   2. recompute every leaf hash and quarantine any that does not match;
 *   3. build the tree and the payload;
 *   4. write `seals` as `pending` before touching the chain, so that a crash during
 *      submission leaves a row for `pollSeal` and `recoverStrandedSeals` to recover
 *      from rather than an unexplained transaction;
 *   5. assign `leaf_index` and `seal_hour` to the receipts. This records the leaf set
 *      the root was computed over, so that a proof can be rebuilt from it;
 *   6. submit, and record the transaction.
 *
 * Receipts become `sealed` at confirmation, not at submission. Until the root is at
 * depth it can still be reorged out, and a receipt must not say `sealed` while its
 * root might vanish.
 *
 * ## Quarantine rather than halt
 *
 * A receipt whose stored `leaf_hash` does not match the hash of its own `line` is left
 * out of the tree and named in a `critical` incident, and the rest of the hour is
 * sealed.
 *
 * Refusing to seal the hour would be worse. The diverged receipt will not start
 * matching by itself, so the backlog query would pick it up again next hour and
 * refuse that one too: one bad row would stop every seal from then on. Quarantine
 * confines the failure to the broken receipt, whose owner gets an accurate
 * `seal_not_written`.
 *
 * Nothing is repaired, per `spec/ledger.md` §11.1: a job that fixes what it finds
 * destroys the evidence of how it broke. The incident recurs every hour until a human
 * resolves it.
 */
export async function sealHour(ctx: SealerContext, hour: string): Promise<SealOutcome> {
  assertHour(hour);
  return oncePer(`seal:${hour}`, () => sealHourOnce(ctx, hour));
}

async function sealHourOnce(ctx: SealerContext, hour: string): Promise<SealOutcome> {

  // Hours that never reached the chain come first, so the backlog is worked off by the
  // same run that seals this hour. Best effort: an hour that cannot be recovered must
  // not stop the current one from being sealed.
  try {
    await recoverStrandedSeals(ctx);
  } catch {
    // `recoverStrandedSeals` already contains a failure per hour, so reaching here means
    // the seal store itself is unreadable. This hour's first query will surface that
    // as a real error for the caller.
  }

  const existing = await ctx.seals.findByHour(hour);
  if (existing !== null) {
    // An hour's root is built once. The leaf set is written onto the receipts when the
    // tree is built, and `listSealableAt` no longer offers those receipts, so a rebuild
    // would compute a root over a different set (possibly a single late receipt) and
    // `listBySealHour` would then return leaves that do not hash to the stored root.
    // An hour with a row is therefore resubmitted, exactly as a reorged hour is.
    //
    // An hour that already has a transaction is left to the watcher, including one
    // whose last attempt failed: resubmitting a transaction that may still be pending
    // would be a double submission.
    if (effectiveTxHash(existing) !== null) return { kind: 'already_sealed', seal: existing };
    return { kind: 'submitted', seal: await submit(ctx, existing) };
  }

  const sealable = (await ctx.receipts.listSealableAt(hour)).slice().sort(byLeafOrder);
  const quarantined: LeafMismatch[] = [];
  const receipts = sealable.filter((row) => {
    const mismatch = checkLeaf(row);
    if (mismatch === null) return true;
    quarantined.push(mismatch);
    return false;
  });

  if (quarantined.length > 0) {
    await ctx.incidents.open({
      kind: 'ledger_divergence',
      walletId: null,
      refType: 'seal',
      refId: hour,
      severity: 'critical',
      detail: {
        reason: 'a receipt leaf hash does not match the hash of its own line',
        hour,
        sealable_count: sealable.length,
        sealed_count: receipts.length,
        mismatches: quarantined,
        guidance:
          'These receipts are left out of the root and stay unsealed. No repair here: ' +
          'spec/ledger.md §11.1 — a job that fixes what it finds destroys the evidence.',
      },
      openedAt: ctx.clock.nowIso(),
    });
  }

  if (receipts.length === 0) {
    // "An hour with no final receipts is not sealed at all." No row, no transaction, no
    // gas. `seals_leaf_count_positive` would refuse it anyway.
    return quarantined.length > 0
      ? { kind: 'nothing_to_seal', hour, quarantined }
      : { kind: 'nothing_to_seal', hour };
  }

  const leaves = receipts.map((r) => r.leafHash as string);
  const tree = buildTree(leaves);
  const payload = sealPayload(hour, tree.root);

  const pending: SealRow = {
    hour,
    merkleRoot: tree.root,
    leafCount: leaves.length,
    payload,
    state: 'pending',
    txHash: null,
    blockNumber: null,
    confirmations: 0,
    submittedAt: null,
    confirmedAt: null,
    supersededBy: null,
  };
  // `insert`, never `update`: an hour that already had a row returned above with its
  // own root. This is the only place a root is written, so it is written once per hour.
  const row = await ctx.seals.insert(pending);

  await ctx.receipts.assignLeaves(
    hour,
    receipts.map((r, index) => ({ id: r.id, leafIndex: index })),
  );

  const submitted = await submit(ctx, row);
  return quarantined.length > 0
    ? { kind: 'submitted', seal: submitted, quarantined }
    : { kind: 'submitted', seal: submitted };
}

/**
 * Submissions in flight, by hour, so that one hour is written to the chain once.
 *
 * `sealHour` submits an existing row with no transaction, and `pollSeal` does the same
 * for a pending one. Both run in the process that holds the hourly job and the poller.
 * Without this map they could each call `writeSeal` for one hour: two transactions,
 * and a seal record naming one of them while the other sits on chain unreferenced.
 *
 * This protects a single process only. A second node would submit again. The complete
 * fix is a conditional claim in the store
 * (`UPDATE seals SET state = 'submitting' WHERE hour = $1 AND state <> 'submitting'`),
 * which requires a conditional `SealStore.update` in the port and both
 * implementations. The deployment is one process.
 */
const inFlight = new Map<string, Promise<unknown>>();

/**
 * Runs `work` once per key, handing every concurrent caller the same promise.
 *
 * Two keys are used, and they cannot deadlock because they differ: `seal:<hour>`
 * serialises a whole `sealHour`, and `submit:<hour>` serialises a submission reached
 * from either `sealHour` or `pollSeal`. Without the outer key, two `sealHour` calls
 * for an hour with no row would both build the tree and both insert, and the second
 * would be refused by `seals_pkey` after the first had already written to the chain.
 */
async function oncePer<T>(key: string, work: () => Promise<T>): Promise<T> {
  const already = inFlight.get(key);
  if (already !== undefined) return already as Promise<T>;
  const attempt = work().finally(() => inFlight.delete(key));
  inFlight.set(key, attempt);
  return attempt;
}

async function submit(ctx: SealerContext, seal: SealRow): Promise<SealRow> {
  return oncePer(`submit:${seal.hour}`, () => submitOnce(ctx, seal));
}

/**
 * Write a seal's payload on chain and record the transaction that carries it.
 *
 * Three steps, ordered by what each failure does:
 *
 *   1. Write. If it throws, nothing is on chain and the row is left as it was: its
 *      root, its leaf set, and a state `listPending` returns. The next pass tries
 *      again. The row is not marked `failed`; see the header.
 *   2. Read the confirmation count, best effort and outside the `try` around the
 *      write. A transaction counts its own block, so the count is 1 and the poller
 *      refreshes it on every pass. A failed read after a successful write must not
 *      discard the transaction hash.
 *   3. Record. One statement, holding the hash.
 *
 * A failure at step 3 cannot be made safe here. The transaction exists but its hash
 * was not recorded, so a later retry submits the payload a second time. The bytes are
 * identical, because an hour's root is built once, so the cost is wasted gas and a
 * duplicate audit trail; a reader who checks either transaction against the proof
 * gets the same answer. Closing the gap needs a `ChainClient` read that answers
 * whether an hour's payload is already on chain.
 */
async function submitOnce(ctx: SealerContext, seal: SealRow): Promise<SealRow> {
  let tx: ChainTransactionView;
  try {
    tx = await ctx.treasury.writeSeal(seal.payload);
  } catch (error: unknown) {
    throw fromChainError(error);
  }

  let confirmations = 0;
  try {
    confirmations = await ctx.chain.confirmations(tx.hash);
  } catch {
    // Left at zero. `pollSeal` reads the count again on its next pass and nothing
    // becomes `confirmed` until that read succeeds. An under-count costs one poll;
    // losing the hash would cost the hour.
  }

  return ctx.seals.update(seal.hour, {
    state: 'submitted',
    txHash: seal.txHash ?? tx.hash,
    // A resubmission after a reorg records the replacement here and leaves `tx_hash`
    // as the first transaction, which is the audit trail. Live readers use
    // `effectiveTxHash`.
    supersededBy: seal.txHash === null ? null : tx.hash,
    blockNumber: tx.blockNumber,
    confirmations,
    submittedAt: ctx.clock.nowIso(),
  });
}

/**
 * The transaction a seal is currently carried by.
 *
 * `tx_hash` is the first transaction and `superseded_by` is "the replacement tx after
 * a reorg" (`spec/data-model.md` §7.2). The live answer is the replacement when there
 * is one and the original otherwise. Callers use this function so that none reports
 * an orphaned transaction as the proof.
 */
export function effectiveTxHash(seal: SealRow): string | null {
  return seal.supersededBy ?? seal.txHash;
}

/**
 * Advance every seal that is waiting on the chain: confirm it, or notice that it was
 * reorged out and write it again.
 *
 * `seal.written` fires on each transition into `confirmed`, which is normally once. It
 * fires again after a reorg, which is correct: the event announces that the hour's
 * root is confirmed on chain, and the reorg made the earlier announcement untrue.
 * Consumers are idempotent on `event.id` (`spec/events.md` rule 3), and the second
 * event carries the replacement transaction.
 */
export async function pollSeals(ctx: SealerContext): Promise<SealRow[]> {
  const head = await ctx.chain.head();
  const watched = await ctx.seals.listPending({
    reorgWatchFromBlock: head - SEAL_REORG_WATCH_DEPTH,
  });
  const out: SealRow[] = [];
  const failures: unknown[] = [];
  for (const seal of watched) {
    try {
      out.push(await pollSeal(ctx, seal));
    } catch (error: unknown) {
      // One hour the chain will not take must not stop the hours behind it from
      // confirming. `listPending` is ordered by hour, so the oldest stuck hour is
      // polled first, and letting it throw here would block every later hour. The hour
      // keeps a state this list returns, so it is tried again next pass, and
      // `recoverStrandedSeals` reports it if it never recovers.
      failures.push(error);
    }
  }
  // A pass in which every hour failed means the chain is unreachable, not that one
  // hour is stuck. The scheduler gets an error rather than an empty array that reads
  // as success.
  if (out.length === 0 && failures.length > 0) throw failures[0];
  return out;
}

export async function pollSeal(ctx: SealerContext, seal: SealRow): Promise<SealRow> {
  const hash = effectiveTxHash(seal);
  if (hash === null) return submit(ctx, seal);

  let tx;
  let confirmations: number;
  try {
    tx = await ctx.chain.getTransaction(hash);
    confirmations = tx === null ? 0 : await ctx.chain.confirmations(hash);
  } catch (error: unknown) {
    throw fromChainError(error);
  }

  if (tx === null || tx.reverted) {
    // Gone from the canonical chain. The root is unchanged, since it is a function of
    // immutable receipts, so this is a resubmission, not a rebuild.
    //
    // The receipts go back to `final` with it. Leaving them `sealed` while their proof
    // answers `seal_not_written` would be a contradiction. `seal_hour` and
    // `leaf_index` stay, because the leaf set has not changed.
    await ctx.receipts.unmarkSealed(seal.hour);
    const reorged = await ctx.seals.update(seal.hour, {
      state: 'reorged',
      confirmations: 0,
      confirmedAt: null,
    });
    return submit(ctx, reorged);
  }

  if (confirmations < CONFIRMATION_DEPTH) {
    return ctx.seals.update(seal.hour, { confirmations });
  }

  if (seal.state === 'confirmed') {
    return ctx.seals.update(seal.hour, { confirmations });
  }

  const confirmedAt = ctx.clock.nowIso();
  const confirmed = await ctx.seals.update(seal.hour, {
    state: 'confirmed',
    confirmations,
    blockNumber: tx.blockNumber,
    confirmedAt,
  });
  await ctx.receipts.markSealed(seal.hour, confirmedAt);
  await ctx.events.publish({
    name: 'seal.written',
    // See `treasuryWalletId` above: a seal belongs to no wallet, and the bus refuses a
    // null one for any name but `catalog.updated`.
    walletId: ctx.treasuryWalletId,
    ref: { type: 'seal', id: seal.hour },
    payload: {
      hour: confirmed.hour,
      merkle_root: confirmed.merkleRoot,
      leaf_count: confirmed.leafCount,
      payload: confirmed.payload,
      tx_hash: effectiveTxHash(confirmed),
      block_number: confirmed.blockNumber,
    },
    occurredAt: confirmedAt,
  });
  return confirmed;
}

/* ------------------------------------------ hours that never reached the chain */

/**
 * How long an hour may sit with no transaction before a human is told.
 *
 * The spec defines the states but not when a stuck one is reported, so this module
 * chooses. Three hours is three runs of the hourly job and every poll in between, so
 * an hour still unsubmitted has a persistent cause (gas, a signer, or an RPC endpoint)
 * that needs a person. A lower value would page on a transient fault; a higher one
 * would leave receipts unverifiable for longer without notice.
 */
export const STRANDED_AFTER_HOURS = 3;

/**
 * When a stranded hour stops being `high` and becomes `critical`.
 *
 * After a day the hour has dropped off the first page of `GET /v1/public/seals`, and
 * everyone charged in it has been unable to verify their receipt for that whole time.
 */
export const STRANDED_CRITICAL_AFTER_HOURS = 24;

/**
 * How far back the sweep looks, in seal rows.
 *
 * One row per sealed hour, so this is a fortnight of them, far longer than an hour can
 * go unnoticed given that it is reported on every hourly run from its fourth. The scan
 * is bounded because `SealStore` has no query for every unconfirmed row.
 */
export const STRANDED_SCAN_LIMIT = 24 * 14;

/** An hour whose root is built and still is not on chain. */
export type StrandedSeal = {
  hour: string;
  /** Whole hours since the hour itself ended. */
  unsealedForHours: number;
  leafCount: number;
  /** What the latest attempt said, for the incident to carry. */
  lastError: string;
};

/**
 * Whole hours from the end of `hour` to `nowIso`. Negative while the hour is still open.
 *
 * Measured from the end of the hour, because an hour cannot be sealed until it is
 * over. Measuring from `14:00` would call a seal written at `15:00:30` an hour late
 * when it was thirty seconds late.
 */
export function hoursSinceHourEnded(hour: string, nowIso: string): number {
  assertHour(hour);
  const now = Date.parse(nowIso);
  if (Number.isNaN(now)) throw new Error(`not an instant: ${nowIso}`);
  const ended = Date.parse(`${hour}:00:00.000Z`) + 3_600_000;
  return Math.floor((now - ended) / 3_600_000);
}

/**
 * Advance every overdue hour the ordinary poller cannot, and report the ones that stay
 * stuck. Called by `sealHour`, so it runs at the hourly seal's cadence.
 *
 * This is the backstop, not the retry. The retry is `pollSeals`: a failed submission
 * leaves the hour in a state `listPending` returns, so it is tried again on the next
 * poll, and almost every failure is resolved there. This function adds two things a
 * poll cannot do:
 *
 *   - It sees hours `listPending` does not, meaning any row in the `failed` state.
 *     Nothing in this module writes that state, but a row written by an older deploy
 *     or set by hand is still an hour's receipts waiting for a root.
 *   - It tells a human. If the write is refused for a reason retrying cannot fix, the
 *     receipts of that hour never verify, and without an incident nobody would know
 *     until a customer asked.
 *
 * `pollSeal` does the work rather than `submit`, because an hour holding a transaction
 * hash needs the chain asked about that transaction before anything is written again:
 * confirm it if it is there, resubmit only if it has gone. Calling `submit` directly
 * would double-submit an hour that was fine.
 *
 * The incident recurs on every run until the hour is sealed, as a quarantined leaf's
 * does. There is nothing to repair here, only a cause to fix, and the hour recovers on
 * the first submission that succeeds.
 *
 * `sealHour` must therefore remain an hourly job. Both incidents in this module (the
 * quarantined leaf and the stranded hour) are raised once per run, so calling
 * `sealHour` from a five-second loop would flood the incident channel. Call
 * `pollSeals` often and `sealHour(ctx, previousHour(now))` on the hour.
 */
export async function recoverStrandedSeals(ctx: SealerContext): Promise<StrandedSeal[]> {
  const nowIso = ctx.clock.nowIso();
  const stranded: StrandedSeal[] = [];

  for (const seal of await ctx.seals.list({ limit: STRANDED_SCAN_LIMIT })) {
    if (seal.state === 'confirmed') continue;
    const unsealedForHours = hoursSinceHourEnded(seal.hour, nowIso);
    // Hours younger than the threshold belong to `pollSeals`, which retries them far
    // more often than this runs.
    if (unsealedForHours < STRANDED_AFTER_HOURS) continue;
    // An hour carrying a transaction is under reorg watch and the watcher handles it,
    // unless its row holds the one state the watcher does not see.
    if (effectiveTxHash(seal) !== null && seal.state !== 'failed') continue;

    let lastError: string;
    try {
      const advanced = await pollSeal(ctx, seal);
      if (advanced.state !== 'pending' && advanced.state !== 'failed') continue;
      lastError = `the hour is still ${advanced.state} after an attempt to submit it`;
    } catch (error: unknown) {
      lastError = describeError(error);
    }

    const row: StrandedSeal = {
      hour: seal.hour,
      unsealedForHours,
      leafCount: seal.leafCount,
      lastError,
    };
    stranded.push(row);
    await reportStranded(ctx, row, nowIso);
  }

  return stranded;
}

/** Open the incident for one stranded hour. Reports; repairs nothing. */
async function reportStranded(
  ctx: SealerContext,
  stranded: StrandedSeal,
  nowIso: string,
): Promise<void> {
  await ctx.incidents.open({
    // `ledger_divergence`, because the rows say these receipts belong to a root and the
    // chain does not have that root. `payment_anomaly` concerns money moving wrongly,
    // and no money is wrong here. `IncidentDraft` has no more specific kind.
    kind: 'ledger_divergence',
    // One hour's root covers every wallet charged in it, so there is no one wallet to
    // name. See `treasuryWalletId`.
    walletId: null,
    refType: 'seal',
    refId: stranded.hour,
    severity:
      stranded.unsealedForHours >= STRANDED_CRITICAL_AFTER_HOURS ? 'critical' : 'high',
    detail: {
      reason: "an hour's root has never reached the chain",
      hour: stranded.hour,
      unsealed_for_hours: stranded.unsealedForHours,
      leaf_count: stranded.leafCount,
      last_error: stranded.lastError,
      guidance:
        'Every proof for this hour answers seal_not_written until its root is on chain. ' +
        'The sealer keeps retrying and recovers the hour by itself on the first ' +
        'submission that succeeds, so what needs fixing is whatever refuses the write: ' +
        'treasury gas, the signer, the RPC endpoint. Do not rebuild the root — the leaf ' +
        'set is already recorded on the receipts, and a second root for one hour is a ' +
        'proof nobody can rebuild.',
    },
    openedAt: nowIso,
  });
}

/** A short description of a thrown value, for an incident to carry. */
function describeError(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    if (typeof code === 'string' && typeof message === 'string') return `${code}: ${message}`;
    if (typeof code === 'string') return code;
    if (typeof message === 'string') return message;
  }
  return String(error);
}
