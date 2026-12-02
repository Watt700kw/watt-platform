/**
 * `refund()`, from `spec/ledger.md` §9.
 *
 * `refund()` credits micro-credits back to a wallet balance. It reverses a charge.
 *
 * It is not a withdrawal. Taking money off the platform and back on chain is a payout:
 * that is `/v1/payouts`, and it debits the balance. The two move money in opposite
 * directions (§9), so a payout is never called a refund in code, in an error code or in a
 * comment. `payoutPostings` lives in `postings.ts`.
 *
 * §9.1 step 7: a refund does not give daily-cap budget back. "If it did, a key with a $1
 * cap could spend $5 by failing four outputs." There is no `UPDATE api_key_daily_spend`
 * in this file, and the tests assert that the day's spend is unchanged by a refund.
 */

import { createHash } from 'node:crypto';

import { assertPositiveUc, assertNonNegativeUc, utcDate } from './money.ts';
import { newId } from './ids.ts';
import { balanceDelta, refundPostings } from './postings.ts';
import { appendToReceipt, basisJson } from './receipts.ts';
import { assertIdempotencyKey, canonicalJson, claim, complete } from './idempotency.ts';
import { enqueue } from './outbox.ts';
import { insertPostings } from './charge.ts';
import { lockBalance, type Queryable } from './db.ts';
import { str, strOrNull, timestamp, uc, ucSum } from './rows.ts';
import { errors, fieldInvalid, walletSanctioned } from '../api/errors.ts';
import type { ChargeKind, CostBasis, Posting, RefundRequest, RefundResult } from './types.ts';

/** §9.1 step 1, which is §7.1 step 1 plus "a zero refund is a caller bug". */
function validate(request: RefundRequest): void {
  // §9: "Reject amountUc <= 0 — a zero refund is a caller bug, not a no-op."
  assertPositiveUc(request.amountUc, 'amount_uc');
  assertNonNegativeUc(request.providerCostReversalUc, 'provider_cost_reversal_uc');

  if (request.kind === 'goodwill') {
    if (request.actor === null) {
      // §9: a goodwill refund records who decided, and why. It is the one refund that
      // reverses no charge, so the actor and the reason are mandatory.
      throw fieldInvalid('actor', 'required', 'a goodwill refund records who decided, and why');
    }
    if (request.actor.reason.trim() === '') {
      throw fieldInvalid('actor.reason', 'too_short', 'a goodwill refund needs a reason');
    }
  } else if (request.chargeEntryId === null) {
    // §9: "The entry being reversed. Required for every kind except 'goodwill'."
    throw fieldInvalid('charge_entry_id', 'required', 'a refund reverses a specific charge');
  }

  if (request.receiptWhat.trim() === '') {
    throw fieldInvalid('receipt_what', 'too_short', 'a receipt line needs a plain-language what');
  }
}

export async function refundInTransaction(
  tx: Queryable,
  request: RefundRequest,
): Promise<RefundResult> {
  // ── 1. Validate.
  const key = assertIdempotencyKey(request.idempotencyKey);
  validate(request);

  const occurredAtMs = Date.parse(request.occurredAt);
  if (Number.isNaN(occurredAtMs)) {
    throw fieldInvalid('occurred_at', 'malformed', 'must be a valid RFC3339 instant');
  }

  // ── 2. Idempotency.
  const identity = { scope: request.walletId, method: 'LEDGER', path: 'refund' };
  const claimed = await claim(tx, identity, key, fingerprint(request), occurredAtMs);
  if (claimed.outcome === 'replay') {
    const stored = JSON.parse(claimed.response.body) as RefundResult;
    return { ...stored, replay: true };
  }

  // ── 3. Lock the balances row. Same first lock as a charge, so a charge and a refund
  //       on one wallet cannot interleave and cannot deadlock against each other.
  const balance = await lockBalance(tx, request.walletId);

  const wallet = await tx.one('SELECT id, address, sanctions_status FROM wallets WHERE id = $1', [
    request.walletId,
  ]);
  if (wallet === null) throw errors.not_found('No such wallet.');
  if (str(wallet, 'sanctions_status') === 'blocked') throw walletSanctioned();
  const walletAddress = str(wallet, 'address');

  // ── 4. Check the charge being reversed, and that this refund does not over-reverse it.
  let providerId: string | null = null;
  if (request.chargeEntryId !== null) {
    providerId = (await checkReversible(tx, request)).providerId;
  }

  /**
   * A refund line carries `{ unit: 'none' }` and does not copy the charge's basis.
   *
   * The charge's basis describes the charge's amount. Beside a partial refund it would
   * describe a different number, such as one unit at 3,000 next to `amount_uc: 1000`, on
   * a hashed, user-visible line that fails `spec/data-model.md` §2f's `output` identity.
   *
   * Every refund uses this basis, not only partial ones, so that one `kind` hashes one
   * shape. The charge's basis is on the charge's receipt, and `reverses_entry_id` leads
   * there.
   */
  const basis: CostBasis = { unit: 'none' };

  // ── 5. Write the entry and postings per §4.2 (Refund), and credit the balance.
  const postings = refundPostings({
    walletId: request.walletId,
    amountUc: request.amountUc,
    productLine: request.productLine,
    providerId,
    providerCostReversalUc: request.providerCostReversalUc,
  });

  const balanceAfterUc = balance.balance_uc + balanceDelta(postings, request.walletId);

  // ── 6. `refundable_uc += amountUc`, capped by what was actually deposited.
  //
  // §9.1 step 6: "A refund of a charge that was paid for with granted credit restores
  // refundable balance only up to what was actually deposited — the cap is what enforces
  // that without tracking lots."
  //
  // The new balance alone is not that bound. `charge()` spends granted credit first, so
  // a charge paid from a grant consumes no refundable balance; refunding it up to the
  // balance would turn promotional credit into withdrawable credit and leave
  // `payout_exceeds_refundable` nothing to refuse.
  //
  // The bound is deposits in minus payouts out. It is a sum over the ledger rather than
  // a stored column: the ledger is append-only, so the sum cannot drift.
  //
  // A settlement that was reversed did not happen, so both reversals are counted:
  //
  //   - A payout that failed on chain was put back by `reversePayout` and is added back
  //     here. Otherwise the bound sits below the real figure, and because the clamp
  //     below is a `Math.min` over the new value rather than over the increment, the
  //     next refund of any size would drag `refundable_uc` down to it and make deposited
  //     credit permanently un-withdrawable.
  //   - A deposit that reorged out is subtracted. Otherwise the bound sits above the
  //     real figure and a refund of grant-funded credit becomes withdrawable.
  //
  // Both reversals carry `kind = 'payment_reversal'`, so the kind alone cannot say which
  // way the money went; `ref_type` names the settlement being undone. Those are the only
  // two shapes, and `refundable-bound.test.ts` scans the tree for a third, which would
  // otherwise fall silently into the `ELSE 0`.
  const funded = await tx.one<{ net_uc: number }>(
    `SELECT COALESCE(SUM(CASE
              WHEN kind = 'deposit' THEN  amount_uc
              WHEN kind = 'payout'  THEN -amount_uc
              -- a payout that was reversed never left: undo the subtraction above
              WHEN kind = 'payment_reversal' AND ref_type = 'payout'  THEN  amount_uc
              -- a deposit that was reversed never arrived: undo the addition above
              WHEN kind = 'payment_reversal' AND ref_type = 'deposit' THEN -amount_uc
              -- a host's earnings released onto its balance are money in, like a deposit,
              -- or a host paid more than it ever deposited would have nothing refundable
              WHEN kind = 'adjustment' AND direction = 'credit_user'
                   AND ref_type = 'adjustment' AND left(ref_id, 4) = 'hpr_' THEN  amount_uc
              -- and a release undone for a withdrawn payout never arrived
              WHEN kind = 'adjustment' AND direction = 'debit_user'
                   AND ref_type = 'adjustment' AND left(ref_id, 4) = 'hpx_' THEN -amount_uc
              ELSE 0 END), 0)::bigint AS net_uc
       FROM ledger_entries
      WHERE wallet_id = $1`,
    [request.walletId],
  );
  const depositFundedUc = Math.max(0, funded?.net_uc ?? 0);
  const refundableAfterUc = Math.min(
    balance.refundable_uc + request.amountUc,
    balanceAfterUc,
    depositFundedUc,
  );

  await tx.query(
    `UPDATE balances
        SET balance_uc = $2, refundable_uc = $3,
            lifetime_credited_uc = lifetime_credited_uc + $4,
            version = version + 1, updated_at = now()
      WHERE wallet_id = $1`,
    [request.walletId, balanceAfterUc, refundableAfterUc, request.amountUc],
  );

  // ── 8. The refund's own receipt, kind `refund`. §8.2: "A refund attaches to its own
  //       receipt, never by mutating the original. A `final` receipt is never edited."
  const receipt = await appendToReceipt(tx, {
    walletId: request.walletId,
    walletAddress,
    kind: 'refund',
    ref: request.ref,
    direction: 'credit_user',
    what: request.receiptWhat,
    window: request.receiptWindow,
    amountUc: request.amountUc,
    providerCostUc: request.providerCostReversalUc,
    basis,
    occurredAt: request.occurredAt,
    // Open, not final. A second refund of the same subject in the same UTC hour is
    // ordinary (two partial refunds of one output, or a meter correction after a dropped
    // instance). §8.1 keys a receipt on (ref_type, ref_id, hour, kind) and a `final`
    // receipt is immutable, so finalising on the first refund would leave the second
    // with no receipt to join. The hour's refund receipt accumulates as the hour's
    // charge receipt does, `finalizeElapsedHours` closes it when the hour ends, and I11
    // holds: the receipt's amount is the sum of its entries.
    subjectEnded: false,
  });

  const entryId = newId('ledgerEntry');
  await tx.query(
    `INSERT INTO ledger_entries
       (id, wallet_id, kind, direction, amount_uc, provider_cost_uc, balance_after_uc,
        product_line, source, ref_type, ref_id, receipt_id, idempotency_key_id,
        reverses_entry_id, cost_basis, occurred_at)
     VALUES ($1, $2, $3, 'credit_user', $4, $5, $6, $7, 'balance', $8, $9, $10, $11, $12, $13, $14)`,
    [
      entryId,
      request.walletId,
      request.kind,
      request.amountUc,
      request.providerCostReversalUc,
      balanceAfterUc,
      request.productLine,
      request.ref.type,
      request.ref.id,
      receipt.receiptId,
      claimed.recordId,
      request.chargeEntryId,
      basisJson(basis),
      request.occurredAt,
    ],
  );
  await insertPostings(tx, entryId, postings, request.occurredAt);

  if (request.providerCostReversalUc > 0 && providerId !== null) {
    await tx.query(
      `INSERT INTO provider_cost_entries
         (id, entry_id, provider_id, ref_type, ref_id, cost_uc, basis, basis_detail, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'actual', $7, $8)`,
      [
        newId('providerCost'),
        entryId,
        providerId,
        request.ref.type,
        request.ref.id,
        request.providerCostReversalUc,
        { reversal_of: request.chargeEntryId, kind: request.kind },
        request.occurredAt,
      ],
    );
  }

  if (request.actor !== null) {
    // §9: a goodwill refund "requires an actor in metadata", and `spec/data-model.md`
    // §9.2 lists goodwill refunds among the things the audit log is required for.
    await tx.query(
      `INSERT INTO audit_log
         (id, actor_type, actor_id, action, target_type, target_id, after, occurred_at)
       VALUES ($1, $2, $3, 'ledger.refund', 'ledger_entry', $4, $5, $6)`,
      [
        newId('audit'),
        request.actor.type,
        request.actor.id,
        entryId,
        {
          kind: request.kind,
          amount_uc: request.amountUc,
          reason: request.actor.reason,
          wallet_id: request.walletId,
        },
        request.occurredAt,
      ],
    );
  }

  /* ── 7. Do not decrement `api_key_daily_spend`.
   *
   * There is deliberately no statement here. §9.1 step 7: a refund does not give budget
   * back. If it did, a key with a $1 cap could spend $5 by failing four outputs. The
   * balance comes back; the day's budget does not.
   */

  const result: RefundResult = {
    entryId,
    receiptId: receipt.receiptId,
    refundedUc: request.amountUc,
    balanceAfterUc,
    replay: false,
  };

  // ── 9. Outbox.
  await enqueue(tx, {
    name: 'ledger.refunded',
    walletId: request.walletId,
    ref: request.ref,
    occurredAt: request.occurredAt,
    payload: {
      entry_id: entryId,
      reverses_entry_id: request.chargeEntryId,
      kind: request.kind,
      amount_uc: request.amountUc,
      provider_cost_reversal_uc: request.providerCostReversalUc,
      product_line: request.productLine,
      receipt_id: receipt.receiptId,
      balance_after_uc: balanceAfterUc,
    },
  });

  await enqueue(tx, {
    name: 'balance.changed',
    walletId: request.walletId,
    ref: { type: 'wallet', id: request.walletId },
    occurredAt: request.occurredAt,
    payload: {
      balance_uc: balanceAfterUc,
      held_uc: balance.held_uc,
      available_uc: balanceAfterUc - balance.held_uc,
      version: balance.version + 1,
      cause_entry_id: entryId,
    },
  });

  if (receipt.finalized) {
    await enqueue(tx, {
      name: 'receipt.finalized',
      walletId: request.walletId,
      ref: { type: 'receipt', id: receipt.receiptId },
      occurredAt: request.occurredAt,
      payload: {
        receipt_id: receipt.receiptId,
        hour: receipt.hour,
        kind: 'refund',
        amount_uc: receipt.amountUc,
        leaf_hash: receipt.leafHash,
        ref: request.ref,
      },
    });
  }

  // ── 10. Mark the claim completed. The caller commits.
  await complete(
    tx,
    claimed.recordId,
    { status: 200, body: JSON.stringify(result), headers: { 'content-type': 'application/json' } },
    entryId,
    occurredAtMs,
  );

  return result;
}

/**
 * The kinds `charge()` writes, and therefore the only kinds `refund()` reverses.
 *
 * A `Record<ChargeKind, true>` rather than an array, so that adding a member to
 * `ChargeKind` fails the build here until someone decides whether it is refundable.
 */
const CHARGE_KINDS: Record<ChargeKind, true> = {
  machine_meter: true,
  output: true,
  adjustment: true,
};

function isChargeKind(kind: string): kind is ChargeKind {
  return Object.hasOwn(CHARGE_KINDS, kind);
}

/**
 * §9.1 step 4, and invariant I10.
 *
 * The entry must exist, belong to this wallet, and be a charge. The sum of refunds
 * already against it, plus this one, must not exceed its `amount_uc`: there is no path to
 * refunding more than was charged.
 *
 * The sum is taken with the `balances` row already locked. Two concurrent refunds of the
 * same charge serialise behind that lock, so the second sees the first.
 */
async function checkReversible(
  tx: Queryable,
  request: RefundRequest,
): Promise<{ providerId: string | null }> {
  const entry = await tx.one(
    `SELECT id, wallet_id, kind, direction, amount_uc, product_line, cost_basis,
            ref_type, ref_id, reverses_entry_id
       FROM ledger_entries
      WHERE id = $1`,
    [request.chargeEntryId],
  );
  if (entry === null) {
    throw errors.not_found('No such ledger entry.');
  }
  if (str(entry, 'wallet_id') !== request.walletId) {
    // §4 of errors.md: not found, or not visible — never distinguish the two.
    throw errors.not_found('No such ledger entry.');
  }
  // §9.1 step 4: the entry must be a charge. The test is the kind, as an allow-list of
  // exactly `ChargeKind`, and not `direction = 'debit_user'`: a payout is a debit too,
  // and the Refund shape written over a Payout would restore the balance while leaving
  // the payout in `payouts_clearing` and inventing the same amount of `revenue`. An
  // allow-list refuses any debit kind added later by default. The settlement debits
  // (`payout`, and the `payment_reversal` that takes a reorged deposit back) each have
  // their own reversal in `settlement.ts`, which writes the mirror of the shape it
  // reverses.
  const entryKind = str(entry, 'kind');
  // A debit that reverses another entry is a correction, not a charge, whatever its kind:
  // the mirror of a host's earnings release is an `adjustment` debit, and reversing it
  // here would write the Refund shape and invent revenue. No charge reverses anything.
  if (strOrNull(entry, 'reverses_entry_id') !== null) {
    throw fieldInvalid(
      'charge_entry_id',
      'wrong_type',
      'that entry reverses another one, so it is a correction and not a charge',
      { entry_kind: entryKind },
    );
  }
  if (str(entry, 'direction') !== 'debit_user' || !isChargeKind(entryKind)) {
    throw fieldInvalid(
      'charge_entry_id',
      'wrong_type',
      entryKind === 'payout'
        ? 'that entry is a payout, not a charge; a failed payout is reversed with reversePayout'
        : 'that entry is not a charge, so there is nothing to reverse',
      { entry_kind: entryKind },
    );
  }

  const chargeUc = uc(entry, 'amount_uc');
  const already = await tx.one(
    `SELECT COALESCE(SUM(amount_uc), 0)::bigint AS refunded_uc
       FROM ledger_entries
      WHERE reverses_entry_id = $1 AND direction = 'credit_user'`,
    [request.chargeEntryId],
  );
  const alreadyRefundedUc = already === null ? 0 : ucSum(already, 'refunded_uc');

  if (alreadyRefundedUc + request.amountUc > chargeUc) {
    throw fieldInvalid(
      'amount_uc',
      'above_maximum',
      'a charge cannot be refunded for more than it charged',
      { already_refunded_uc: alreadyRefundedUc, charge_uc: chargeUc },
    );
  }

  const costRow = await tx.one(
    'SELECT provider_id FROM provider_cost_entries WHERE entry_id = $1',
    [request.chargeEntryId],
  );

  // The charge's own `cost_basis` is not returned. It describes the charge's amount, and
  // a refund's amount is a different number; see the note at the call site.
  return { providerId: costRow === null ? null : str(costRow, 'provider_id') };
}

function fingerprint(request: RefundRequest): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        walletId: request.walletId,
        kind: request.kind,
        amountUc: request.amountUc,
        chargeEntryId: request.chargeEntryId,
        providerCostReversalUc: request.providerCostReversalUc,
        ref: request.ref,
        productLine: request.productLine,
        occurredAt: request.occurredAt,
      }),
      'utf8',
    )
    .digest('hex');
}

/**
 * How much of a charge is still refundable.
 *
 * Exported so a caller can ask before it tries, rather than discovering the answer as a
 * `422`.
 */
export async function refundableRemainingUc(
  db: Queryable,
  chargeEntryId: string,
): Promise<number> {
  const entry = await db.one('SELECT amount_uc FROM ledger_entries WHERE id = $1', [chargeEntryId]);
  if (entry === null) throw errors.not_found('No such ledger entry.');
  const already = await db.one(
    `SELECT COALESCE(SUM(amount_uc), 0)::bigint AS refunded_uc
       FROM ledger_entries
      WHERE reverses_entry_id = $1 AND direction = 'credit_user'`,
    [chargeEntryId],
  );
  return uc(entry, 'amount_uc') - (already === null ? 0 : ucSum(already, 'refunded_uc'));
}

export { utcDate, strOrNull, timestamp, type Posting };
