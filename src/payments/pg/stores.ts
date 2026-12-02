/**
 * PostgreSQL adapters for the settlement stores.
 *
 * Top-up intents, deposits, payouts, receipts and seals. Their read handlers need no
 * chain client, no treasury signer and no signature verifier; see `context.ts` for the
 * routes and for the ports the write paths still need.
 *
 * ## Each adapter is complete
 *
 * Every method on these ports is implemented, not only the ones the read routes call.
 * The poller and the watcher call `listPending` and `update`, and a context assembled
 * for an HTTP route is the same object they are handed. A port that is missing entirely
 * fails at assembly in `context.ts`, not inside a poll.
 *
 * ## Writes take a `Queryable`, not the pool
 *
 * Every mutating method uses whatever the caller is already inside: the pool for a
 * standalone call, a `Transaction` when the caller is composing. `spec/ledger.md` §6
 * requires the idempotency claim, the ledger entry and the row that records it to
 * commit or roll back together, so no adapter opens its own connection.
 */

import type { Queryable, Row } from '../../db/pool.ts';
import { PgError, SQLSTATE } from '../../db/pool.ts';
import type {
  DepositRow,
  DepositStore,
  PayoutRow,
  PayoutStore,
  TopupIntentStore,
} from '../ports.ts';
import { CheckViolation, UniqueViolation } from '../ports.ts';
import type { ReceiptRow, ReceiptStore, SealRow, SealStore } from '../../receipts/ports.ts';
import {
  DEPOSIT_COLUMNS,
  INTENT_COLUMNS,
  PAYOUT_COLUMNS,
  RECEIPT_COLUMNS,
  SEAL_COLUMNS,
  depositRow,
  intentRow,
  payoutRow,
  receiptRow,
  sealRow,
} from './rows.ts';

/**
 * Translate PostgreSQL's constraint violations into the two this subsystem handles.
 *
 * By constraint name, because the names are the contract. `deposits_log`,
 * `deposits_authorization`, `payouts_one_in_flight` and `x402_nonce` are where replay
 * protection lives; a code path that checks first would race. `testing/stores.ts`
 * raises the same two errors under the same names, so a test exercises the handler's
 * behaviour and not the double's.
 */
function translate(error: unknown): never {
  if (error instanceof PgError) {
    const constraint = error.constraint ?? '';
    if (error.code === SQLSTATE.uniqueViolation) throw new UniqueViolation(constraint);
    if (error.code === SQLSTATE.checkViolation) throw new CheckViolation(constraint);
  }
  throw error;
}

async function one<T>(
  db: Queryable,
  sql: string,
  params: unknown[],
  decode: (row: Row) => T,
): Promise<T | null> {
  const result = await db.query(sql, params).catch(translate);
  const row = result.rows[0];
  return row === undefined ? null : decode(row);
}

async function many<T>(
  db: Queryable,
  sql: string,
  params: unknown[],
  decode: (row: Row) => T,
): Promise<T[]> {
  const result = await db.query(sql, params).catch(translate);
  return result.rows.map(decode);
}

/**
 * An UPDATE from a partial patch.
 *
 * The column map is explicit, and a patch key that does not appear in it is rejected,
 * not ignored. An ignored key is a write that silently did not happen: on a state
 * machine driven by `update`, a deposit would stay `detected` while every caller
 * believed it advanced.
 */
function setClause<T extends object>(
  patch: T,
  columns: Readonly<Record<string, string>>,
  firstParam: number,
): { sql: string; params: unknown[] } {
  const assignments: string[] = [];
  const params: unknown[] = [];
  for (const [field, value] of Object.entries(patch)) {
    const column = columns[field];
    if (column === undefined) {
      throw new Error(`no column for the patched field "${field}" — add it or stop patching it`);
    }
    params.push(value);
    assignments.push(`${column} = $${firstParam + params.length - 1}`);
  }
  if (assignments.length === 0) throw new Error('an empty patch is a bug, not a no-op');
  assignments.push('updated_at = now()');
  return { sql: assignments.join(', '), params };
}

function missing(what: string, id: string): never {
  // Not a settlement error: a caller that patches a row it does not have is a bug on
  // this side, so it surfaces as a 500.
  throw new Error(`no ${what} ${id}`);
}

/* ---------------------------------------------------------- topup intents */

const INTENT_PATCH: Readonly<Record<string, string>> = Object.freeze({
  state: 'state',
  depositId: 'deposit_id',
  authorizationNonce: 'authorization_nonce',
  validAfter: 'valid_after',
  validBefore: 'valid_before',
  requestedUc: 'requested_uc',
  assetAmount: 'asset_amount',
});

export function pgTopupIntentStore(db: Queryable): TopupIntentStore {
  const select = `SELECT ${INTENT_COLUMNS} FROM topup_intents`;
  return {
    async insert(row) {
      const inserted = await one(
        db,
        `INSERT INTO topup_intents (
           id, wallet_id, asset, requested_uc, asset_amount, asset_decimals, to_sign,
           authorization_nonce, valid_after, valid_before, state, deposit_id, expires_at,
           created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING ${INTENT_COLUMNS}`,
        [
          row.id, row.walletId, row.asset, row.requestedUc, row.assetAmount,
          row.assetDecimals, JSON.stringify(row.toSign), row.authorizationNonce,
          row.validAfter, row.validBefore, row.state, row.depositId, row.expiresAt,
          row.createdAt,
        ],
        intentRow,
      );
      return inserted ?? missing('topup intent after insert', row.id);
    },
    findById: (id) => one(db, `${select} WHERE id = $1`, [id], intentRow),
    findOpenForTransfer: ({ walletId, asset, assetAmount, nowIso }) =>
      one(
        db,
        // Exact base units, because an ETH transfer has no authorisation to look up and
        // is attributed by `(wallet, asset, amount)` alone. A transfer for a different
        // amount must never land on an intent that asked for another one.
        //
        // `deposit_id IS NULL`, because one intent funds one deposit. Attributing a
        // second transfer of the same amount to an intent that already has a deposit
        // would overwrite the deposit that intent settled.
        `${select} WHERE wallet_id = $1 AND asset = $2 AND asset_amount = $3
            AND state = 'open' AND deposit_id IS NULL AND expires_at > $4
         ORDER BY created_at LIMIT 1`,
        [walletId, asset, assetAmount, nowIso],
        intentRow,
      ),
    async update(id, patch) {
      const { sql, params } = setClause(patch, INTENT_PATCH, 2);
      const updated = await one(
        db,
        `UPDATE topup_intents SET ${sql} WHERE id = $1 RETURNING ${INTENT_COLUMNS}`,
        [id, ...params],
        intentRow,
      );
      return updated ?? missing('topup intent', id);
    },
  };
}

/* ----------------------------------------------------------------- deposits */

const DEPOSIT_PATCH: Readonly<Record<string, string>> = Object.freeze({
  state: 'state',
  confirmations: 'confirmations',
  blockNumber: 'block_number',
  txHash: 'tx_hash',
  logIndex: 'log_index',
  creditedUc: 'credited_uc',
  rateUcPerWholeUnit: 'rate_uc_per_whole_unit',
  rateSource: 'rate_source',
  rateAt: 'rate_at',
  ledgerEntryId: 'ledger_entry_id',
  receiptId: 'receipt_id',
  reorgedAt: 'reorged_at',
  reversalEntryId: 'reversal_entry_id',
  confirmedAt: 'confirmed_at',
  creditedAt: 'credited_at',
});

export function pgDepositStore(db: Queryable): DepositStore {
  const select = `SELECT ${DEPOSIT_COLUMNS} FROM deposits`;
  return {
    async insert(row) {
      const inserted = await one(
        db,
        `INSERT INTO deposits (
           id, wallet_id, intent_id, asset, asset_amount, asset_decimals, credited_uc,
           rate_uc_per_whole_unit, rate_source, rate_at, method, chain_id, tx_hash,
           log_index, block_number, confirmations, authorizer, authorization_nonce, state,
           ledger_entry_id, receipt_id, reorged_at, reversal_entry_id, detected_at,
           confirmed_at, credited_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
                 $21,$22,$23,$24,$25,$26)
         RETURNING ${DEPOSIT_COLUMNS}`,
        [
          row.id, row.walletId, row.intentId, row.asset, row.assetAmount, row.assetDecimals,
          row.creditedUc, row.rateUcPerWholeUnit, row.rateSource, row.rateAt, row.method,
          row.chainId, row.txHash, row.logIndex, row.blockNumber, row.confirmations,
          row.authorizer, row.authorizationNonce, row.state, row.ledgerEntryId, row.receiptId,
          row.reorgedAt, row.reversalEntryId, row.detectedAt, row.confirmedAt, row.creditedAt,
        ],
        depositRow,
      );
      return inserted ?? missing('deposit after insert', row.id);
    },
    findById: (id) => one(db, `${select} WHERE id = $1`, [id], depositRow),
    findByAuthorization: (authorizer, nonce) =>
      one(
        db,
        // Lowercased on both sides: `deposits_authorization` is a unique index over the
        // stored values, and an address that arrives checksummed must find the row.
        `${select} WHERE lower(authorizer) = lower($1) AND lower(authorization_nonce) = lower($2)`,
        [authorizer, nonce],
        depositRow,
      ),
    findByLog: (chainId, txHash, logIndex) =>
      one(
        db,
        `${select} WHERE chain_id = $1 AND lower(tx_hash) = lower($2) AND log_index = $3`,
        [chainId, txHash, logIndex],
        depositRow,
      ),
    listPending: () =>
      many(
        db,
        `${select} WHERE state IN ('detected','confirming') ORDER BY detected_at, id`,
        [],
        depositRow,
      ),
    listReorgWatch: () =>
      many(
        db,
        `${select} WHERE state = 'credited' AND tx_hash IS NOT NULL ORDER BY block_number, id`,
        [],
        depositRow,
      ),
    async update(id, patch) {
      const { sql, params } = setClause(patch, DEPOSIT_PATCH, 2);
      const updated = await one(
        db,
        `UPDATE deposits SET ${sql} WHERE id = $1 RETURNING ${DEPOSIT_COLUMNS}`,
        [id, ...params],
        depositRow,
      );
      return updated ?? missing('deposit', id);
    },
    listByWallet: (walletId, options) =>
      many(
        db,
        // `(detected_at, id)` descending, and the cursor compares the pair, not the
        // timestamp alone: two deposits in the same millisecond are ordinary on a busy
        // block, and a timestamp-only cursor would skip one of them.
        `${select} WHERE wallet_id = $1 AND ($2::text IS NULL OR id < $2)
         ORDER BY detected_at DESC, id DESC LIMIT $3`,
        [walletId, options.before ?? null, options.limit],
        depositRow,
      ),
    async creditedAssets(walletId) {
      const result = await db
        .query(
          `SELECT DISTINCT asset FROM deposits WHERE wallet_id = $1 AND state = 'credited'
           ORDER BY asset`,
          [walletId],
        )
        .catch(translate);
      return result.rows.map((row) => String(row['asset'])) as DepositRow['asset'][];
    },
    listShallowCredited: (walletId, depth) =>
      many(
        db,
        // Credited but not yet final. `tx_hash IS NULL` is included: a credited deposit
        // with no transaction can never establish its finality, and
        // `assertFinalityClearsPayout` treats it as permanently unwithdrawable.
        `${select} WHERE wallet_id = $1 AND state = 'credited'
           AND (tx_hash IS NULL OR confirmations < $2)
         ORDER BY detected_at, id`,
        [walletId, depth],
        depositRow,
      ),
  };
}

/* ------------------------------------------------------------------ payouts */

const PAYOUT_PATCH: Readonly<Record<string, string>> = Object.freeze({
  state: 'state',
  blockedReason: 'blocked_reason',
  txHash: 'tx_hash',
  blockNumber: 'block_number',
  confirmations: 'confirmations',
  holdId: 'hold_id',
  ledgerEntryId: 'ledger_entry_id',
  receiptId: 'receipt_id',
  submittedAt: 'submitted_at',
  confirmedAt: 'confirmed_at',
  failedAt: 'failed_at',
});

export function pgPayoutStore(db: Queryable): PayoutStore {
  const select = `SELECT ${PAYOUT_COLUMNS} FROM payouts`;
  return {
    async insert(row) {
      const inserted = await one(
        db,
        // `net_uc` is absent. It is `GENERATED ALWAYS AS (amount_uc - network_fee_uc)
        // STORED`, and PostgreSQL refuses a value for a generated column, so the amount
        // the user reads as what arrived cannot disagree with the two it derives from.
        `INSERT INTO payouts (
           id, wallet_id, asset, amount_uc, network_fee_uc, asset_amount, asset_decimals,
           rate_uc_per_whole_unit, rate_at, destination_address, state, blocked_reason,
           chain_id, tx_hash, block_number, confirmations, hold_id, ledger_entry_id,
           receipt_id, requested_at, submitted_at, confirmed_at, failed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,
                 $21,$22,$23)
         RETURNING ${PAYOUT_COLUMNS}`,
        [
          row.id, row.walletId, row.asset, row.amountUc, row.networkFeeUc, row.assetAmount,
          row.assetDecimals,
          row.rateUcPerWholeUnit, row.rateAt, row.destinationAddress, row.state,
          row.blockedReason, row.chainId, row.txHash, row.blockNumber, row.confirmations,
          row.holdId, row.ledgerEntryId, row.receiptId, row.requestedAt, row.submittedAt,
          row.confirmedAt, row.failedAt,
        ],
        payoutRow,
      );
      return inserted ?? missing('payout after insert', row.id);
    },
    findById: (id) => one(db, `${select} WHERE id = $1`, [id], payoutRow),
    findInFlight: (walletId) =>
      one(
        db,
        // The same predicate `payouts_one_in_flight` indexes. Asked first so the caller
        // gets a clear answer, but the index is what makes it true under concurrency.
        `${select} WHERE wallet_id = $1 AND state IN ('requested','submitted') LIMIT 1`,
        [walletId],
        payoutRow,
      ),
    listPending: () =>
      many(
        db,
        `${select} WHERE state IN ('requested','submitted') ORDER BY requested_at, id`,
        [],
        payoutRow,
      ),
    async update(id, patch) {
      const { sql, params } = setClause(patch, PAYOUT_PATCH, 2);
      const updated = await one(
        db,
        `UPDATE payouts SET ${sql} WHERE id = $1 RETURNING ${PAYOUT_COLUMNS}`,
        [id, ...params],
        payoutRow,
      );
      return updated ?? missing('payout', id);
    },
    listByWallet: (walletId, options) =>
      many(
        db,
        `${select} WHERE wallet_id = $1 AND ($2::text IS NULL OR id < $2)
         ORDER BY requested_at DESC, id DESC LIMIT $3`,
        [walletId, options.before ?? null, options.limit],
        payoutRow,
      ),
  };
}

/* ----------------------------------------------------------------- receipts */

export function pgReceiptStore(db: Queryable): ReceiptStore {
  const select = `SELECT ${RECEIPT_COLUMNS} FROM receipts`;
  return {
    findById: (id) => one(db, `${select} WHERE id = $1`, [id], receiptRow),
    listForWallet: (walletId, options) => {
      const conditions = ['wallet_id = $1'];
      const params: unknown[] = [walletId];
      const add = (sql: string, value: unknown) => {
        params.push(value);
        conditions.push(sql.replace('$n', `$${params.length}`));
      };
      if (options.kind !== undefined) add('kind = $n', options.kind);
      if (options.refId !== undefined) add('ref_id = $n', options.refId);
      if (options.from !== undefined) add('opened_at >= $n', options.from);
      if (options.to !== undefined) add('opened_at < $n', options.to);
      params.push(options.limit);
      return many(
        db,
        `${select} WHERE ${conditions.join(' AND ')}
         ORDER BY opened_at DESC, id DESC LIMIT $${params.length}`,
        params,
        receiptRow,
      );
    },
    listSealableAt: (hour) =>
      many(
        db,
        // The backlog, not only the hour. `hour <= $1` lets a receipt that finalised
        // just after its own hour's root went on chain join the next root. Sealing only
        // `hour = $1` would leave such a receipt `final` with `seal_hour` null and its
        // proof answering `seal_not_written` permanently. The ordering is part of the
        // contract: `leaf_index` is assigned by `(opened_at, id)` ascending so the tree
        // is reproducible from the data.
        `${select} WHERE state = 'final' AND seal_hour IS NULL AND hour <= $1
         ORDER BY opened_at, id`,
        [hour],
        receiptRow,
      ),
    listBySealHour: (sealHour) =>
      many(
        db,
        `${select} WHERE seal_hour = $1 ORDER BY leaf_index`,
        [sealHour],
        receiptRow,
      ),
    async assignLeaves(sealHour, leaves) {
      // One statement for the whole hour, from arrays. A loop of UPDATEs inside the
      // sealing transaction would hold it open across a round trip per receipt, and an
      // hour can have ten thousand receipts.
      //
      // `leaf_hash` is not set here. It is written when the receipt becomes `final`
      // (`rcp_final_has_hash` requires it by then) and is a function of the line alone.
      // If sealing wrote it too, a divergence between the two writes would go unnoticed.
      await db
        .query(
          `UPDATE receipts AS r SET seal_hour = $1, leaf_index = a.leaf_index,
                  updated_at = now()
             FROM (SELECT unnest($2::text[]) AS id,
                          unnest($3::int[]) AS leaf_index) AS a
            WHERE r.id = a.id`,
          [sealHour, leaves.map((l) => l.id), leaves.map((l) => l.leafIndex)],
        )
        .catch(translate);
    },
    async markSealed(sealHour, sealedAt) {
      await db
        .query(
          `UPDATE receipts SET state = 'sealed', sealed_at = $2, updated_at = now()
            WHERE seal_hour = $1 AND state = 'final'`,
          [sealHour, sealedAt],
        )
        .catch(translate);
    },
    async unmarkSealed(sealHour) {
      // A reorg took the root out, so the receipts stop claiming to be sealed. They keep
      // `seal_hour` and `leaf_index`: the tree is unchanged and the same root will be
      // resubmitted, so reassigning leaves would change every proof needlessly.
      await db
        .query(
          `UPDATE receipts SET state = 'final', sealed_at = NULL, updated_at = now()
            WHERE seal_hour = $1 AND state = 'sealed'`,
          [sealHour],
        )
        .catch(translate);
    },
  };
}

/* -------------------------------------------------------------------- seals */

const SEAL_PATCH: Readonly<Record<string, string>> = Object.freeze({
  state: 'state',
  txHash: 'tx_hash',
  blockNumber: 'block_number',
  confirmations: 'confirmations',
  submittedAt: 'submitted_at',
  confirmedAt: 'confirmed_at',
  supersededBy: 'superseded_by',
});

export function pgSealStore(db: Queryable): SealStore {
  const select = `SELECT ${SEAL_COLUMNS} FROM seals`;
  return {
    findByHour: (hour) => one(db, `${select} WHERE hour = $1`, [hour], sealRow),
    async insert(row) {
      const inserted = await one(
        db,
        `INSERT INTO seals (hour, merkle_root, leaf_count, payload, state, tx_hash,
                            block_number, confirmations, submitted_at, confirmed_at,
                            superseded_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING ${SEAL_COLUMNS}`,
        [
          row.hour, row.merkleRoot, row.leafCount, row.payload, row.state, row.txHash,
          row.blockNumber, row.confirmations, row.submittedAt, row.confirmedAt,
          row.supersededBy,
        ],
        sealRow,
      );
      return inserted ?? missing('seal after insert', row.hour);
    },
    async update(hour, patch) {
      const { sql, params } = setClause(patch, SEAL_PATCH, 2);
      const updated = await one(
        db,
        `UPDATE seals SET ${sql} WHERE hour = $1 RETURNING ${SEAL_COLUMNS}`,
        [hour, ...params],
        sealRow,
      );
      return updated ?? missing('seal', hour);
    },
    listPending: (options) =>
      many(
        db,
        // `confirmed` stays in the watch while its block is shallow. Dropping a root
        // from the watch at confirmation would let a reorged seal leave its receipts
        // saying `sealed` with nothing to detect it.
        `${select} WHERE state IN ('pending','submitted','reorged')
            OR (state = 'confirmed' AND block_number >= $1)
         ORDER BY hour`,
        [options.reorgWatchFromBlock],
        sealRow,
      ),
    list: (options) =>
      many(
        db,
        `${select} WHERE ($1::text IS NULL OR hour < $1) ORDER BY hour DESC LIMIT $2`,
        [options.before ?? null, options.limit],
        sealRow,
      ),
  };
}

export type { DepositRow, PayoutRow, ReceiptRow, SealRow };
