/**
 * `charge()`, from `spec/ledger.md` §7.
 *
 * The order of operations in §7.1 is the contract. The fourteen steps appear below in
 * order, numbered. The two refusals, `spend_cap_exceeded` and `insufficient_balance`,
 * happen before step 9 writes anything, so they cost nothing: the ledger column in
 * `spec/errors.md` §2 reads `none` because nothing was written.
 *
 * What `charge()` does not do, §7.2:
 *
 *   - it does not decide a price; callers arrive with an integer;
 *   - it does not call a provider, an RPC, an HTTP endpoint or a clock. `occurredAt` is
 *     an argument, which keeps it testable and the transaction short;
 *   - it does not screen content, check rate limits or enforce the instance limit;
 *   - it does not retry. The caller retries with the same key.
 */

import { createHash } from 'node:crypto';

import {
  assertNonNegativeUc,
  hourBucket,
  nextUtcMidnight,
  owed,
  utcDate,
  LOW_BALANCE_SECONDS,
} from './money.ts';
import { newId } from './ids.ts';
import { balanceDelta, chargePostings } from './postings.ts';
import { appendToReceipt, basisJson, receiptKindForCharge } from './receipts.ts';
import { assertIdempotencyKey, claim, complete, canonicalJson } from './idempotency.ts';
import { enqueue } from './outbox.ts';
import { lockBalance, type Queryable } from './db.ts';
import { str, strOrNull, timestamp, uc } from './rows.ts';
import {
  errors,
  apiKeyDisabled,
  insufficientBalance,
  notImplemented,
  spendCapExceeded,
  walletFrozen,
  walletSanctioned,
  fieldInvalid,
} from '../api/errors.ts';
import type { ChargeRequest, ChargeResult, Posting } from './types.ts';

/**
 * Step 1 of §7.1.
 *
 * This is the second `assertUc` boundary (§2.1): every argument to `charge()`. The first,
 * the request-edge walk, catches a float from a client. This one catches a caller inside
 * the server computing an amount wrongly.
 */
function validate(request: ChargeRequest): void {
  assertNonNegativeUc(request.amountUc, 'amount_uc');
  assertNonNegativeUc(request.providerCostUc, 'provider_cost_uc');

  if (request.source === 'booking') {
    // §13: the booking hook is reserved and inert.
    throw notImplemented('The booking market');
  }
  if (request.bookingId !== null) {
    throw notImplemented('The booking market');
  }
  if (request.providerCostUc > 0 && request.providerId === null) {
    throw fieldInvalid('provider_id', 'required', 'a provider cost needs a provider id');
  }
  if (request.receiptWhat.trim() === '') {
    throw fieldInvalid('receipt_what', 'too_short', 'a receipt line needs a plain-language what');
  }
}

/** The scope an idempotency key is counted in. §6.1. */
function scopeOf(request: ChargeRequest): string {
  return request.walletId;
}

/**
 * Charges a wallet.
 *
 * Runs inside the transaction it is given. `spec/ledger.md` §5 lists the eight writes
 * that share one transaction. Because the caller owns that transaction, the output path
 * can roll back its `outputs` row together with a refused charge (§7.3 step 5), leaving
 * no `quoted` row for a charge that never happened.
 */
export async function chargeInTransaction(
  tx: Queryable,
  request: ChargeRequest,
): Promise<ChargeResult> {
  // ── 1. Validate.
  const key = assertIdempotencyKey(request.idempotencyKey);
  validate(request);

  const occurredAtMs = Date.parse(request.occurredAt);
  if (Number.isNaN(occurredAtMs)) {
    throw fieldInvalid('occurred_at', 'malformed', 'must be a valid RFC3339 instant');
  }

  // ── 2. Look up the idempotency key. A completed claim returns the stored result.
  const identity = { scope: scopeOf(request), method: 'LEDGER', path: 'charge' };
  const digest = requestFingerprint(request);
  // ── 3. Insert the claim as in_flight; a unique violation is a concurrent first
  //      attempt and raises idempotency_request_in_flight.
  const claimed = await claim(tx, identity, key, digest, occurredAtMs);
  if (claimed.outcome === 'replay') {
    const stored = JSON.parse(claimed.response.body) as ChargeResult;
    return { ...stored, replay: true };
  }

  // ── 4. Lock the balances row. First in the global lock order (§5.1), always.
  const balance = await lockBalance(tx, request.walletId);

  // ── 5. Refuse a frozen or sanctioned wallet.
  const wallet = await tx.one(
    'SELECT id, address, status, sanctions_status FROM wallets WHERE id = $1',
    [request.walletId],
  );
  if (wallet === null) {
    throw errors.not_found('No such wallet.');
  }
  if (str(wallet, 'status') === 'frozen') {
    throw walletFrozen(timestampOr(wallet, 'frozen_at', request.occurredAt));
  }
  if (str(wallet, 'sanctions_status') === 'blocked') {
    throw walletSanctioned();
  }
  const walletAddress = str(wallet, 'address');

  const spendDate = utcDate(request.occurredAt);
  let entryId: string | null = null;
  let balanceAfterUc = balance.balance_uc;
  let postings: readonly Posting[] = [];

  // ── 6. A charge of zero writes no entry, no postings, no balance change, and records
  //      no spend against the cap (§4.4). It still writes the receipt, so the user can
  //      see that a free thing happened.
  if (request.amountUc > 0) {
    // ── 7. The cap check, inside the transaction and before any posting, so that
    //      `spend_cap_exceeded` costs nothing.
    if (request.apiKeyId !== null && request.settlesUsage !== true) {
      await enforceDailyCap(tx, {
        apiKeyId: request.apiKeyId,
        walletId: request.walletId,
        spendDate,
        requestedUc: request.amountUc,
        occurredAt: request.occurredAt,
      });
    }

    // ── 8. The balance check, same transaction, same rule.
    //
    // This runs for every source, although §7.1 step 8 gates it on
    // `source === 'balance'`. The gate cannot be honoured: `balances_held_range` is
    // `CHECK (held_uc >= 0 AND held_uc <= balance_uc)` (invariant I2), so a charge at
    // `source: 'x402'` that dropped the balance below the held amount would be refused
    // by PostgreSQL, and the caller would get a constraint violation instead of a code
    // from the taxonomy (`spec/errors.md` §1.1 rule 2).
    //
    // It is also what §10 requires: a hold keeps balance from being spent elsewhere
    // while a machine runs, and an x402 output is elsewhere.
    const availableUc = balance.balance_uc - balance.held_uc;
    if (request.amountUc > availableUc) {
      throw insufficientBalance({
        balanceUc: balance.balance_uc,
        heldUc: balance.held_uc,
        requiredUc: request.amountUc,
      });
    }

    // ── 9. Write the entry, its postings, the provider cost row, and the balance.
    postings = chargePostings({
      walletId: request.walletId,
      amountUc: request.amountUc,
      productLine: request.productLine,
      providerId: request.providerId,
      providerCostUc: request.providerCostUc,
    });

    balanceAfterUc = balance.balance_uc + balanceDelta(postings, request.walletId);
    // Granted credit is spent first, so the refundable portion survives as long as
    // possible, in the user's favour. §7.1 step 9 states that intent and then prints
    // `refundable_uc -= min(amountUc, refundable_uc)`, which decrements refundable first
    // and does the opposite. The code follows the stated intent. There is no anti-abuse
    // reason for the other order: `refundable_uc` is capped on refund, and that cap is
    // what stops granted credit becoming withdrawable.
    //
    // No clamp is applied, so a wrong result reaches `balances_refundable_range` rather
    // than being hidden. When granted credit covers the charge, `refundable_uc` does not
    // move and stays at or below the reduced balance; otherwise the subtraction lands
    // exactly on the new balance. Both branches keep invariant I3.
    const grantedUc = balance.balance_uc - balance.refundable_uc;
    const refundableAfterUc =
      balance.refundable_uc - Math.max(0, request.amountUc - grantedUc);

    entryId = newId('ledgerEntry');

    await tx.query(
      `UPDATE balances
          SET balance_uc = $2, refundable_uc = $3,
              lifetime_charged_uc = lifetime_charged_uc + $4,
              version = version + 1, updated_at = now()
        WHERE wallet_id = $1`,
      [request.walletId, balanceAfterUc, refundableAfterUc, request.amountUc],
    );
  }

  // ── 11. Create or append the receipt for (ref, hour_of(occurredAt)).
  const receipt = await appendToReceipt(tx, {
    walletId: request.walletId,
    walletAddress,
    kind: receiptKindForCharge(request.kind),
    ref: { type: request.ref.type, id: request.ref.id },
    direction: 'debit_user',
    what: request.receiptWhat,
    window: request.receiptWindow,
    amountUc: request.amountUc,
    providerCostUc: request.providerCostUc,
    basis: request.costBasis,
    occurredAt: request.occurredAt,
    subjectEnded: false,
  });

  if (entryId !== null) {
    // The entry references the receipt, so it is written after it. The receipt's
    // amount_uc already includes this entry (invariant I11, maintained by addition).
    await writeEntry(tx, {
      entryId,
      request,
      receiptId: receipt.receiptId,
      balanceAfterUc,
      idempotencyRecordId: claimed.recordId,
      postings,
    });

    // ── 10. Record the spend against the cap. After the entry, because a cap is only
    //        spent when something was actually charged.
    if (request.apiKeyId !== null) {
      /* A settling charge skipped the cap check, which is what creates the day's row. */
      if (request.settlesUsage === true) {
        await tx.query(
          `INSERT INTO api_key_daily_spend (api_key_id, utc_date)
           SELECT id, $2 FROM api_keys WHERE id = $1
           ON CONFLICT (api_key_id, utc_date) DO NOTHING`,
          [request.apiKeyId, spendDate],
        );
      }
      await tx.query(
        `UPDATE api_key_daily_spend
            SET spent_uc = spent_uc + $3, charge_count = charge_count + 1, updated_at = now()
          WHERE api_key_id = $1 AND utc_date = $2`,
        [request.apiKeyId, spendDate, request.amountUc],
      );
      await tx.query('UPDATE api_keys SET last_used_at = $2 WHERE id = $1', [
        request.apiKeyId,
        request.occurredAt,
      ]);
    }
  }

  const heldUc = balance.held_uc;
  const availableAfterUc = balanceAfterUc - heldUc;

  const result: ChargeResult = {
    entryId,
    receiptId: receipt.receiptId,
    chargedUc: request.amountUc,
    balanceAfterUc,
    availableAfterUc,
    replay: false,
  };

  // ── 12. The outbox rows, in the same transaction as the writes they describe.
  if (entryId !== null) {
    await enqueue(tx, {
      name: 'ledger.charged',
      walletId: request.walletId,
      ref: { type: request.ref.type, id: request.ref.id },
      occurredAt: request.occurredAt,
      payload: {
        entry_id: entryId,
        kind: request.kind,
        amount_uc: request.amountUc,
        provider_cost_uc: request.providerCostUc,
        provider_id: request.providerId,
        product_line: request.productLine,
        source: request.source,
        receipt_id: receipt.receiptId,
        api_key_id: request.apiKeyId,
        balance_after_uc: balanceAfterUc,
        cost_basis: basisJson(request.costBasis),
      },
    });

    await enqueue(tx, {
      name: 'balance.changed',
      walletId: request.walletId,
      ref: { type: 'wallet', id: request.walletId },
      occurredAt: request.occurredAt,
      payload: {
        balance_uc: balanceAfterUc,
        held_uc: heldUc,
        available_uc: availableAfterUc,
        version: balance.version + 1,
        cause_entry_id: entryId,
      },
    });

    await emitRunwayEvents(tx, {
      walletId: request.walletId,
      availableUc: availableAfterUc,
      occurredAt: request.occurredAt,
    });
  }

  if (receipt.finalized) {
    await enqueue(tx, {
      name: 'receipt.finalized',
      walletId: request.walletId,
      ref: { type: 'receipt', id: receipt.receiptId },
      occurredAt: request.occurredAt,
      payload: {
        receipt_id: receipt.receiptId,
        hour: receipt.hour,
        kind: receiptKindForCharge(request.kind),
        amount_uc: receipt.amountUc,
        leaf_hash: receipt.leafHash,
        ref: { type: request.ref.type, id: request.ref.id },
      },
    });
  }

  // ── 13. Mark the claim completed with the serialised response. The stored bytes are
  //        what a replay writes out, so `replay: false` is stored and flipped on read
  //        (§6.4).
  await complete(
    tx,
    claimed.recordId,
    { status: 200, body: JSON.stringify(result), headers: { 'content-type': 'application/json' } },
    entryId,
    occurredAtMs,
  );

  // ── 14. The caller commits.
  return result;
}

/** The digest that decides whether a replayed key is the same request. §6.1. */
function requestFingerprint(request: ChargeRequest): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        walletId: request.walletId,
        apiKeyId: request.apiKeyId,
        kind: request.kind,
        amountUc: request.amountUc,
        providerCostUc: request.providerCostUc,
        providerId: request.providerId,
        costBasis: request.costBasis,
        ref: request.ref,
        productLine: request.productLine,
        source: request.source,
        occurredAt: request.occurredAt,
      }),
      'utf8',
    )
    .digest('hex');
}

/**
 * §7.1 step 7, and `spec/errors.md` §2's first named case.
 *
 * The row is created on first spend of the day (`spec/data-model.md` §2.5) and locked
 * before it is read, which is the second lock in the global order. The comparison is
 * `spent_uc + amountUc > daily_cap_uc`, so a charge that lands exactly on the cap
 * succeeds and the next micro-credit does not.
 */
async function enforceDailyCap(
  tx: Queryable,
  args: {
    apiKeyId: string;
    walletId: string;
    spendDate: string;
    requestedUc: number;
    occurredAt: string;
  },
): Promise<void> {
  const key = await tx.one(
    'SELECT id, enabled, disabled_at, daily_cap_uc, deleted_at FROM api_keys WHERE id = $1',
    [args.apiKeyId],
  );
  if (key === null || strOrNull(key, 'deleted_at') !== null) {
    throw errors.api_key_invalid('That API key does not exist.');
  }
  if (key['enabled'] !== true) {
    // §3 of errors.md: a disabled key reports api_key_disabled, never api_key_invalid,
    // so an operator can tell a wrong key from one that was switched off.
    throw apiKeyDisabled(timestampOr(key, 'disabled_at', args.occurredAt));
  }
  const dailyCapUc = uc(key, 'daily_cap_uc');

  // Created on first spend of the day, then locked. `ON CONFLICT DO NOTHING` plus a
  // locking read is safe under concurrency where a read-then-insert would not be.
  await tx.query(
    `INSERT INTO api_key_daily_spend (api_key_id, utc_date) VALUES ($1, $2)
     ON CONFLICT (api_key_id, utc_date) DO NOTHING`,
    [args.apiKeyId, args.spendDate],
  );
  const spend = await tx.one(
    `SELECT spent_uc, charge_count FROM api_key_daily_spend
      WHERE api_key_id = $1 AND utc_date = $2
      FOR UPDATE`,
    [args.apiKeyId, args.spendDate],
  );
  const spentUc = spend === null ? 0 : uc(spend, 'spent_uc');

  if (spentUc + args.requestedUc > dailyCapUc) {
    const resetsAt = nextUtcMidnight(args.occurredAt);
    // This transaction is about to roll back, so the refusal cannot be announced with
    // an outbox row here. The caller of charge() writes `apikey.cap_exceeded` in its own
    // transaction afterwards, and the error carries everything that payload needs.
    throw spendCapExceeded({
      apiKeyId: args.apiKeyId,
      dailyCapUc,
      spentTodayUc: spentUc,
      requestedUc: args.requestedUc,
      resetsAt,
    });
  }
}

async function writeEntry(
  tx: Queryable,
  args: {
    entryId: string;
    request: ChargeRequest;
    receiptId: string;
    balanceAfterUc: number;
    idempotencyRecordId: string;
    postings: readonly Posting[];
  },
): Promise<void> {
  const { request } = args;

  await tx.query(
    `INSERT INTO ledger_entries
       (id, wallet_id, kind, direction, amount_uc, provider_cost_uc, balance_after_uc,
        product_line, source, ref_type, ref_id, receipt_id, api_key_id,
        idempotency_key_id, cost_basis, occurred_at)
     VALUES ($1, $2, $3, 'debit_user', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
    [
      args.entryId,
      request.walletId,
      request.kind,
      request.amountUc,
      request.providerCostUc,
      args.balanceAfterUc,
      request.productLine,
      request.source,
      request.ref.type,
      request.ref.id,
      args.receiptId,
      request.apiKeyId,
      args.idempotencyRecordId,
      basisJson(request.costBasis),
      request.occurredAt,
    ],
  );

  await insertPostings(tx, args.entryId, args.postings, request.occurredAt);

  if (request.providerCostUc > 0 && request.providerId !== null) {
    // Invariant I7: exactly one provider_cost_entries row per charge with a cost,
    // enforced by the unique index `provider_cost_entries_entry`.
    await tx.query(
      `INSERT INTO provider_cost_entries
         (id, entry_id, provider_id, ref_type, ref_id, cost_uc, basis, basis_detail, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        newId('providerCost'),
        args.entryId,
        request.providerId,
        request.ref.type,
        request.ref.id,
        request.providerCostUc,
        request.providerCostBasis,
        basisJson(request.costBasis),
        request.occurredAt,
      ],
    );
  }
}

export async function insertPostings(
  tx: Queryable,
  entryId: string,
  postings: readonly Posting[],
  occurredAt: string,
): Promise<void> {
  for (const [leg, posting] of postings.entries()) {
    await tx.query(
      `INSERT INTO ledger_postings (id, entry_id, leg, account, account_ref, amount_uc, occurred_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [newId('posting'), entryId, leg, posting.account, posting.accountRef, posting.amountUc, occurredAt],
    );
  }
}

/**
 * `balance.low` and `balance.exhausted`, per §10.1.
 *
 * | Threshold | Value | Event |
 * |---|---|---|
 * | Warn | `available_uc < owed(600)` for the running instance's rate | `balance.low` |
 * | Stop | `available_uc <= 0` | `balance.exhausted` |
 *
 * `balance.low` fires once per instance per crossing, not per tick. The last threshold
 * state is recorded in `instances.low_balance_notified_at` (`spec/data-model.md` §5.1),
 * so a balance hovering at the line does not emit an event on every tick. Crossing back
 * above the line clears it, so the next crossing fires again.
 */
async function emitRunwayEvents(
  tx: Queryable,
  args: { walletId: string; availableUc: number; occurredAt: string },
): Promise<void> {
  const running = await tx.query(
    `SELECT id, rate_uc_per_hour, low_balance_notified_at
       FROM instances
      WHERE wallet_id = $1 AND state IN ('running', 'starting', 'stopping')
      ORDER BY id`,
    [args.walletId],
  );

  if (args.availableUc <= 0) {
    await enqueue(tx, {
      name: 'balance.exhausted',
      walletId: args.walletId,
      ref: { type: 'wallet', id: args.walletId },
      occurredAt: args.occurredAt,
      payload: {
        available_uc: args.availableUc,
        instance_ids: running.rows.map((row) => str(row, 'id')),
      },
    });
    return;
  }

  for (const row of running.rows) {
    const instanceId = str(row, 'id');
    const rateUcPerHour = uc(row, 'rate_uc_per_hour');
    const thresholdUc = owed(rateUcPerHour, LOW_BALANCE_SECONDS);
    const alreadyNotified = strOrNull(row, 'low_balance_notified_at') !== null;

    if (args.availableUc < thresholdUc) {
      if (alreadyNotified) continue;
      const secondsRemaining = Math.floor((args.availableUc * 3600) / rateUcPerHour);
      await tx.query('UPDATE instances SET low_balance_notified_at = $2 WHERE id = $1', [
        instanceId,
        args.occurredAt,
      ]);
      await enqueue(tx, {
        name: 'balance.low',
        walletId: args.walletId,
        ref: { type: 'instance', id: instanceId },
        occurredAt: args.occurredAt,
        payload: {
          available_uc: args.availableUc,
          rate_uc_per_hour: rateUcPerHour,
          seconds_remaining: secondsRemaining,
          instance_id: instanceId,
          threshold_seconds: LOW_BALANCE_SECONDS,
        },
      });
    } else if (alreadyNotified) {
      // Back above the line. Clearing the mark lets the next crossing fire.
      await tx.query('UPDATE instances SET low_balance_notified_at = NULL WHERE id = $1', [
        instanceId,
      ]);
    }
  }
}

function timestampOr(row: Record<string, unknown>, column: string, fallback: string): string {
  const value = row[column];
  if (value === null || value === undefined) return fallback;
  return timestamp(row, column);
}

/**
 * `apikey.cap_exceeded`, written after the refused charge's transaction has rolled back.
 *
 * It cannot be an outbox row inside `charge()`, because the rollback would take the event
 * with it. The caller writes it afterwards in its own transaction, which is why the
 * error carries every figure the payload needs.
 *
 * The payload carries `charged_uc: 0` (`spec/events.md` §3.1), which lets a consumer
 * confirm that a refused call cost nothing.
 */
export async function recordCapRefusal(
  db: Queryable,
  args: {
    walletId: string;
    apiKeyId: string;
    dailyCapUc: number;
    spentTodayUc: number;
    requestedUc: number;
    remainingUc: number;
    resetsAt: string;
    occurredAt: string;
  },
): Promise<void> {
  await enqueue(db, {
    name: 'apikey.cap_exceeded',
    walletId: args.walletId,
    ref: { type: 'api_key', id: args.apiKeyId },
    occurredAt: args.occurredAt,
    payload: {
      api_key_id: args.apiKeyId,
      daily_cap_uc: args.dailyCapUc,
      spent_today_uc: args.spentTodayUc,
      requested_uc: args.requestedUc,
      remaining_uc: args.remainingUc,
      resets_at: args.resetsAt,
      charged_uc: 0,
    },
  });
}

export { hourBucket };
