/**
 * Receipts, from `spec/ledger.md` §8 and `spec/data-model.md` §7.1.
 *
 * A receipt is the user-visible line. A ledger entry is the money movement. They are not
 * one-to-one.
 *
 * There is one receipt per `(ref_type, ref_id, hour, kind)`. A 9-second machine makes
 * one; a 30-hour machine metered every ten seconds makes about 10,800 entries and 30
 * receipts, one per UTC hour. One receipt per instance would stay open across many hourly
 * seals, and every line, including those still accruing, has to be sealed each hour.
 *
 * ## The leaf hash
 *
 * `leaf_hash = '0x' + sha256(canonical_json(line))`, with the keys in the fixed order
 * `spec/data-model.md` §7.1 prints, not sorted. The fixed order lets the standalone
 * verifier emit the bytes by hand with no canonicaliser.
 *
 * This file does not implement the hash. It imports `canonicalReceiptJson` and `leafHash`
 * from `src/receipts/merkle.ts`, which `scripts/verify-receipt.ts`, the proof endpoint
 * and the test harness also use (`spec/data-model.md` §2e). The writer and the verifier
 * share one module, so they cannot disagree.
 *
 * `provider_cost_uc` is deliberately absent from the line: a user's receipt proves what
 * they were charged, and provider cost is published in aggregate on the books page.
 */

import { canonicalReceiptJson, leafHash } from '../receipts/merkle.ts';
import { endOfUtcHour, hourBucket, owed, quoteUc } from './money.ts';
import { newId } from './ids.ts';
import { errors } from '../api/errors.ts';
import type { Queryable } from './db.ts';
import { int, str, timestamp, uc } from './rows.ts';
import type {
  CostBasis,
  Direction,
  ReceiptKind,
  ReceiptLine,
  ReceiptWindow,
  RefType,
} from './types.ts';

/**
 * Re-exported so `src/ledger/index.ts` keeps its surface and callers need not know where
 * the canonical form lives.
 */
export { canonicalReceiptJson, leafHash };

/**
 * The `metered_seconds` a line carries, which only a per-second basis has.
 *
 * These are the receipt's seconds, not the instance's: the width of the window, so the
 * figure matches the charge beside it in every hour of a rental (§2f).
 */
function meteredSecondsOf(basis: CostBasis): number | null {
  return basis.unit === 'second' ? basis.seconds_to - basis.seconds_from : null;
}

/** `basis` as it appears in the line and in `ledger_entries.cost_basis`. */
export function basisJson(basis: CostBasis): Record<string, unknown> {
  return { ...basis } as Record<string, unknown>;
}

/**
 * The payout line's basis. This is the only way to make one.
 *
 * `net_uc` is derived here and cannot be passed in. It is redundant with
 * `amount_uc - network_fee_uc`, and a constructor that accepted it would accept a wrong
 * one. `assertLineArithmetic` below still checks the subtraction at the hash, because a
 * caller can build the object literal by hand.
 *
 * Exported so that a test double derives the basis from this function rather than
 * restating the shape.
 *
 * The shape does not depend on the fee being non-zero. `payoutPostings` omits the fee leg
 * at zero because `lp_nonzero` refuses a zero posting, but a basis is not a posting, and
 * a zero fee producing `{ unit: 'none' }` would make one `kind` hash two shapes. Kind
 * selects the shape; the fee is a value in it.
 */
export function transferBasis(args: {
  asset: string;
  amountUc: number;
  networkFeeUc: number;
}): CostBasis {
  return {
    unit: 'transfer',
    asset: args.asset,
    network_fee_uc: args.networkFeeUc,
    net_uc: args.amountUc - args.networkFeeUc,
  };
}

/**
 * A line's own figures must agree before it is hashed.
 *
 * Three identities are checked, by basis: a `second` basis against `owed()` over its
 * window, an `output` basis against `price_uc_per_unit × unit_count`, and a `transfer`
 * basis against `net_uc == amount_uc - network_fee_uc`. `scripts/verify-receipt.ts`
 * checks the same arithmetic when a receipt is verified. Refusing to hash a wrong line
 * costs a failed write; discovering it at verification means the leaf is already in a
 * sealed tree and the user holds a proof that will not verify.
 *
 * It takes the line rather than the inputs, so a caller that computes its figures some
 * other way is still covered.
 *
 * `amount_uc` accumulates while `basis` is overwritten. A receipt is keyed
 * `(subject, hour, kind)` and sums `amount_uc` across every entry that lands on it, while
 * `basis` is whatever the latest call passed. A caller therefore passes a basis that
 * describes the whole receipt, as the metered path passes a window of cumulative seconds.
 * A payout is one entry; a second entry on a payout receipt with a per-entry basis would
 * be refused here.
 */
export function assertLineArithmetic(line: ReceiptLine): void {
  const basis = (line as unknown as { basis: Record<string, unknown> }).basis;
  // `second`, from §2f: `amount_uc == owed(rate, seconds_to) - owed(rate, seconds_from)`,
  // which is I12, and `metered_seconds == seconds_to - seconds_from`. The window makes
  // both hold for every hourly receipt of a long rental.
  if (basis['unit'] === 'second') {
    const amount = (line as unknown as { amount_uc: number }).amount_uc;
    const rate = basis['rate_uc_per_hour'] as number;
    const from = basis['seconds_from'] as number;
    const to = basis['seconds_to'] as number;
    const owedForWindow = owed(rate, to) - owed(rate, from);
    if (amount !== owedForWindow) {
      throw new Error(
        `receipt line arithmetic: amount_uc ${amount} must equal owed(${rate}, ${to}) - ` +
          `owed(${rate}, ${from}) = ${owedForWindow}. This is I12 — the sum of tick ` +
          `deltas, which is what tickDeltaUc computes — evaluated at the hash.`,
      );
    }
    const meteredSeconds = (line as unknown as { metered_seconds: number | null }).metered_seconds;
    if (meteredSeconds !== to - from) {
      throw new Error(
        `receipt line arithmetic: metered_seconds ${meteredSeconds} must equal ` +
          `seconds_to ${to} - seconds_from ${from} = ${to - from}. A line stating the ` +
          `instance's seconds beside this receipt's charge contradicts itself.`,
      );
    }
    return;
  }
  if (basis['unit'] === 'output') {
    const amount = (line as unknown as { amount_uc: number }).amount_uc;
    const quote = quoteUc(basis['price_uc_per_unit'] as number, basis['unit_count'] as number);
    if (amount !== quote) {
      throw new Error(
        `receipt line arithmetic: amount_uc ${amount} must equal ` +
          `price_uc_per_unit ${basis['price_uc_per_unit']} × unit_count ` +
          `${basis['unit_count']} = ${quote}. A line whose own figures disagree cannot be ` +
          `hashed.`,
      );
    }
    return;
  }
  if (basis['unit'] !== 'transfer') return;
  const amountUc = (line as unknown as { amount_uc: number }).amount_uc;
  const feeUc = basis['network_fee_uc'] as number;
  const netUc = basis['net_uc'] as number;
  if (netUc !== amountUc - feeUc) {
    throw new Error(
      `receipt line arithmetic: net_uc ${netUc} must equal amount_uc ${amountUc} minus ` +
        `network_fee_uc ${feeUc}. A line whose own figures disagree cannot be hashed — ` +
        `the verifier checks this subtraction and would refuse the proof.`,
    );
  }
}

export type ReceiptRow = {
  id: string;
  walletId: string;
  kind: ReceiptKind;
  refType: RefType;
  refId: string;
  hour: string;
  amountUc: number;
  providerCostUc: number;
  entryCount: number;
  direction: Direction;
  state: 'open' | 'final' | 'sealed';
  openedAt: string;
};

export type AppendArgs = {
  walletId: string;
  /** The wallet's own address, for the line. A line names its own wallet and no other. */
  walletAddress: string;
  kind: ReceiptKind;
  ref: { type: RefType; id: string };
  direction: Direction;
  what: string;
  window: ReceiptWindow;
  amountUc: number;
  providerCostUc: number;
  basis: CostBasis;
  occurredAt: string;
  /** True when the subject has ended, so the receipt becomes `final` now. §8.1. */
  subjectEnded: boolean;
};

export type AppendResult = {
  receiptId: string;
  hour: string;
  amountUc: number;
  entryCount: number;
  state: 'open' | 'final' | 'sealed';
  leafHash: string | null;
  finalized: boolean;
};

/**
 * Creates or appends the receipt for `(ref, hour_of(occurredAt), kind)`. §7.1 step 11.
 *
 * The invariant this maintains is §8.2:
 *
 *     receipts.amount_uc        = Σ amount_uc of the entries attached to that receipt
 *     receipts.provider_cost_uc = Σ provider cost of those same entries
 *
 * which is invariant I11. It is maintained by adding, inside the same transaction as the
 * entry, rather than by recomputing later, which would be a second source of truth.
 *
 * A refund attaches to its own receipt (`kind = 'refund'`) and never mutates the
 * original, so a sealed line stays as sealed. The unique index `receipts_subject_hour` is
 * on `(ref_type, ref_id, hour, kind)`, so a refund in the same hour as the charge it
 * reverses is a different row.
 */
export async function appendToReceipt(
  tx: Queryable,
  args: AppendArgs,
): Promise<AppendResult> {
  const hour = hourBucket(args.occurredAt);

  const existing = await tx.one(
    `SELECT id, amount_uc, provider_cost_uc, entry_count, state, line, opened_at
       FROM receipts
      WHERE ref_type = $1 AND ref_id = $2 AND hour = $3 AND kind = $4
      FOR UPDATE`,
    [args.ref.type, args.ref.id, hour, args.kind],
  );

  const receiptId = existing === null ? newId('receipt') : str(existing, 'id');
  const priorAmountUc = existing === null ? 0 : uc(existing, 'amount_uc');
  const priorCostUc = existing === null ? 0 : uc(existing, 'provider_cost_uc');
  const priorCount = existing === null ? 0 : int(existing, 'entry_count');
  const openedAt = existing === null ? args.occurredAt : timestamp(existing, 'opened_at');

  if (existing !== null && str(existing, 'state') !== 'open') {
    // §8.1: "A `final` receipt is immutable." A charge can arrive for an hour already
    // finalised, for example when a provider reports a stop late. It must not edit a
    // sealed line, because a seal over an edited leaf proves nothing.
    //
    // This throws `conflict` rather than a bare `Error` (`spec/errors.md` §12.1), because
    // it can reach the metering loop. The correction is a new entry in the current hour
    // (§11.1).
    throw errors.conflict(
      'That hour has already been closed. A late charge is recorded as a new entry.',
      {
        details: {
          receipt_id: receiptId,
          hour,
          state: str(existing, 'state'),
          ref: { type: args.ref.type, id: args.ref.id },
        },
      },
    );
  }

  const amountUc = priorAmountUc + args.amountUc;
  const providerCostUc = priorCostUc + args.providerCostUc;
  const entryCount = priorCount + (args.amountUc === 0 ? 0 : 1);

  // The window grows to cover everything on the receipt: it opened when the first entry
  // landed and runs to the latest `to` seen.
  const from = existing === null ? args.window.from : earliest(openedAt, args.window.from);
  const line: ReceiptLine = {
    v: 1,
    receipt_id: receiptId,
    wallet: args.walletAddress,
    kind: args.kind,
    what: args.what,
    hour,
    from,
    to: args.window.to,
    metered_seconds: meteredSecondsOf(args.basis),
    amount_uc: amountUc,
    basis: basisJson(args.basis),
  };

  assertLineArithmetic(line);

  // §8.1: `final` at the earlier of the hour ending or the subject ending.
  const hourHasEnded = Date.parse(args.occurredAt) >= Date.parse(endOfUtcHour(args.occurredAt));
  const shouldFinalize = args.subjectEnded || hourHasEnded;
  const state: 'open' | 'final' = shouldFinalize ? 'final' : 'open';
  const hash = shouldFinalize ? leafHash(line) : null;

  if (existing === null) {
    await tx.query(
      `INSERT INTO receipts
         (id, wallet_id, kind, ref_type, ref_id, hour, amount_uc, provider_cost_uc,
          entry_count, direction, state, line, leaf_hash, opened_at, finalized_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
      [
        receiptId,
        args.walletId,
        args.kind,
        args.ref.type,
        args.ref.id,
        hour,
        amountUc,
        providerCostUc,
        entryCount,
        args.direction,
        state,
        line,
        hash,
        openedAt,
        shouldFinalize ? args.occurredAt : null,
      ],
    );
  } else {
    await tx.query(
      `UPDATE receipts
          SET amount_uc = $2, provider_cost_uc = $3, entry_count = $4, line = $5,
              state = $6, leaf_hash = $7, finalized_at = $8, updated_at = now()
        WHERE id = $1`,
      [
        receiptId,
        amountUc,
        providerCostUc,
        entryCount,
        line,
        state,
        hash,
        shouldFinalize ? args.occurredAt : null,
      ],
    );
  }

  return {
    receiptId,
    hour,
    amountUc,
    entryCount,
    state,
    leafHash: hash,
    finalized: shouldFinalize,
  };
}

function earliest(a: string, b: string): string {
  return Date.parse(a) <= Date.parse(b) ? a : b;
}

/**
 * Finalises every `open` receipt whose hour has passed, and returns them.
 *
 * §8.1: a receipt becomes `final` at the earlier of its hour ending or its subject
 * ending. The subject-ending half happens inside `charge()`; this is the hour-ending
 * half, and it is a job rather than a trigger because an hour ends for a receipt nobody
 * is touching. Each one gets its `leaf_hash` and becomes eligible for the next hourly
 * seal.
 *
 * It does not build a tree and it does not write a seal. `receipt.finalized` is the
 * event, and the sealing job consumes it.
 */
export async function finalizeElapsedHours(
  tx: Queryable,
  nowIso: string,
): Promise<readonly ReceiptRow[]> {
  const currentHour = hourBucket(nowIso);
  const result = await tx.query(
    `SELECT id, wallet_id, kind, ref_type, ref_id, hour, amount_uc, provider_cost_uc,
            entry_count, direction, state, line, opened_at
       FROM receipts
      WHERE state = 'open' AND hour < $1
      ORDER BY hour, opened_at, id
      FOR UPDATE`,
    [currentHour],
  );

  const finalized: ReceiptRow[] = [];
  for (const row of result.rows) {
    const line = row['line'] as ReceiptLine;
    const hash = leafHash(line);
    await tx.query(
      `UPDATE receipts
          SET state = 'final', leaf_hash = $2, finalized_at = $3, updated_at = now()
        WHERE id = $1 AND state = 'open'`,
      [str(row, 'id'), hash, nowIso],
    );
    finalized.push({
      id: str(row, 'id'),
      walletId: str(row, 'wallet_id'),
      kind: str(row, 'kind') as ReceiptKind,
      refType: str(row, 'ref_type') as RefType,
      refId: str(row, 'ref_id'),
      hour: str(row, 'hour'),
      amountUc: uc(row, 'amount_uc'),
      providerCostUc: uc(row, 'provider_cost_uc'),
      entryCount: int(row, 'entry_count'),
      direction: str(row, 'direction') as Direction,
      state: 'final',
      openedAt: timestamp(row, 'opened_at'),
    });
  }
  return finalized;
}

/** The receipt kind a charge of each `ChargeKind` writes. §7.1 step 11 and `rcp_kind_vals`. */
export function receiptKindForCharge(kind: 'machine_meter' | 'output' | 'adjustment'): ReceiptKind {
  switch (kind) {
    case 'machine_meter':
      return 'machine';
    case 'output':
      return 'output';
    case 'adjustment':
      return 'adjustment';
  }
}
