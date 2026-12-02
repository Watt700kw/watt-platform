/**
 * Top-ups by plain USDG transfer: the customer pays from their own wallet and the
 * server reads the result.
 *
 * `topups.ts` is the gasless design, in which the wallet signs an EIP-3009
 * authorisation and the treasury relays it and pays the gas. That needs a treasury
 * signer. This path needs no signer and holds no key. The customer sends
 * `USDG.transfer(treasury, amount)` themselves, paying a few cents of ETH for gas on
 * Robinhood Chain, and submits the transaction hash.
 *
 * ## Attribution
 *
 * `watcher.ts` refuses to attribute a USDG transfer nobody announced, because guessing
 * which intent it belongs to could credit one intent twice. Nothing here guesses. A
 * deposit is created only from a hash the signed-in wallet submitted against one of its
 * own open intents, and only if the chain says, of that hash:
 *
 *   1. it succeeded,
 *   2. it carries a USDG `Transfer` log to the treasury,
 *   3. from the wallet's own address, so an exchange withdrawal, or somebody else's
 *      transfer whose hash was copied, credits nobody,
 *   4. for exactly the intent's amount.
 *
 * Exactly-once is enforced by the database: `deposits_log` is unique on
 * `(chain_id, tx_hash, log_index)`, so one transfer is one deposit whichever intent it
 * is presented against, and a second presentation reads the first back.
 *
 * ## What it hands on
 *
 * A `detected` deposit, and nothing on the balance. `watcher.ts`'s `pollDeposits` does
 * the rest as it does for a relayed top-up: confirmations, the credit at depth 12
 * through the ledger's `creditDepositInTransaction`, the intent to `settled`, and the
 * reorg handling. There is one credit path.
 *
 * ## Screening
 *
 * Twice, both against a local list: when the intent is made, before the customer sends
 * anything, which is the only moment a refusal costs them nothing; and at submission,
 * because a list can change in fifteen minutes. A refusal at submission leaves money in
 * the treasury that is not credited, and the screener opens an incident for a human in
 * either case.
 */

import { transaction, type Pool, type Queryable } from '../db/pool.ts';
import { CHAIN_ID, ASSET_DECIMALS, MAX_TOPUP_UC, MIN_TOPUP_UC, TOPUP_INTENT_TTL_MS, USDG_RATE_SOURCE, USDG_UC_PER_WHOLE_UNIT } from '../chain/constants.ts';
import type { ChainClient, ChainTransactionView } from '../chain/ports.ts';
import type { TransferLogReader } from '../chain/rpc.ts';
import { advanceDeposit } from '../chain/watcher.ts';
import { fromChainError } from '../chain/errors.ts';
import { creditDepositInTransaction, reverseDepositInTransaction } from '../ledger/settlement.ts';
import { enqueue } from '../ledger/outbox.ts';
import { newId } from '../ledger/ids.ts';
import { uc } from '../ledger/rows.ts';
import type { Row } from '../ledger/db.ts';
import type { SanctionsScreener } from '../safety/sanctions/screener.ts';
import type { IncidentStore } from './ports.ts';
import type { Caller, SettlementContext } from './context.ts';
import { settlementError, validationFailed, notFound } from './errors.ts';
import { assertSessionCredential, assertWalletMayMove } from './guards.ts';
import { assertTopupRange } from './money.ts';
import { isUniqueViolation, type DepositRow, type TopupIntentRow } from './ports.ts';
import { pgDepositStore, pgTopupIntentStore } from './pg/stores.ts';
import { screenMoneyMovement } from './sanctions.ts';
import { usdgBaseUnits } from './topups.ts';
import { depositView, topupIntentView } from './views.ts';

export type TransferTopups = {
  readonly chain: ChainClient;
  /**
   * Transfer logs, for the scanner that credits a deposit nobody submitted. Optional:
   * without it, a deposit exists only once its hash is submitted.
   */
  readonly logs?: TransferLogReader;
  /** Where the customer pays. Lowercase. */
  readonly treasuryAddress: string;
  /** The USDG contract the customer calls. Lowercase. */
  readonly usdgAddress: string;
  readonly sanctions: SanctionsScreener;
  readonly incidents: IncidentStore;
  /** How long a submission waits for the chain to show the transaction, in total. */
  readonly receiptWaitMs?: number;
};

type Result = { readonly status: number; readonly value: Record<string, unknown> };

/**
 * After an intent expires, how long a hash sent before it expired may still be handed in.
 *
 * The intent's fifteen minutes is the window to send; the submission follows the
 * wallet's confirmation by a second or two. Without a grace period, a customer who sent
 * at minute fourteen and lost a few seconds to a slow wallet would have paid and be
 * told their intent had expired.
 */
const SUBMIT_GRACE_MS = 10 * 60 * 1000;

/* ---------------------------------------------------------------- the intent */

export async function createTransferIntent(
  pool: Pool,
  deps: TransferTopups,
  caller: Caller,
  body: Record<string, unknown>,
  nowIso: string,
): Promise<Result> {
  assertSessionCredential(caller);
  await screenThenCheck(deps, caller);

  for (const key of Object.keys(body)) {
    if (key !== 'asset' && key !== 'amount_uc' && key !== 'method') {
      throw validationFailed([{ path: key, code: 'unknown_field', message: 'This field is not accepted here.' }]);
    }
  }
  if (body['asset'] !== 'USDG') {
    throw validationFailed([{ path: 'asset', code: 'not_in_enum', message: 'Top-ups by transfer are USDG.' }]);
  }
  if (body['method'] !== 'transfer') {
    throw validationFailed([
      { path: 'method', code: 'not_in_enum', message: 'This deployment takes USDG by transfer: send "method": "transfer".' },
    ]);
  }
  const amountUc = body['amount_uc'];
  if (typeof amountUc !== 'number' || !Number.isSafeInteger(amountUc)) {
    throw validationFailed([{ path: 'amount_uc', code: 'not_an_integer', message: 'A whole number of micro-credits.' }]);
  }
  assertTopupRange(amountUc, MIN_TOPUP_UC, MAX_TOPUP_UC);

  const nowMs = Date.parse(nowIso);
  const expiresMs = nowMs + TOPUP_INTENT_TTL_MS;
  const id = newId('topupIntent');
  const assetAmount = usdgBaseUnits(amountUc);

  const row: TopupIntentRow = {
    id,
    walletId: caller.walletId,
    asset: 'USDG',
    requestedUc: amountUc,
    assetAmount,
    assetDecimals: ASSET_DECIMALS.USDG,
    /* An attestation of what was asked for, in the same WATT-domain shape the ETH
     * intent uses, because the column is typed data and must not be empty. Nothing is
     * signed with it: a plain transfer is authorised by the wallet sending it. */
    toSign: transferIntentTypedData({
      intentId: id,
      wallet: caller.address,
      assetAmount,
      validAfter: Math.floor(nowMs / 1000),
      validBefore: Math.floor(expiresMs / 1000),
    }),
    authorizationNonce: null,
    validAfter: new Date(nowMs).toISOString(),
    validBefore: new Date(expiresMs).toISOString(),
    state: 'open',
    depositId: null,
    expiresAt: new Date(expiresMs).toISOString(),
    createdAt: nowIso,
  };
  const created = await pgTopupIntentStore(pool).insert(row);

  return {
    status: 201,
    value: {
      ...topupIntentView(created),
      transfer: {
        chain_id: CHAIN_ID,
        token_address: deps.usdgAddress,
        pay_to: deps.treasuryAddress,
        asset_amount: assetAmount,
        data: transferCalldata(deps.treasuryAddress, assetAmount),
      },
    },
  };
}

/* ----------------------------------------------------------- the submission */

export async function submitTransferDeposit(
  pool: Pool,
  deps: TransferTopups,
  caller: Caller,
  intentId: string,
  body: Record<string, unknown>,
  nowIso: string,
): Promise<Result> {
  assertSessionCredential(caller);
  const txHash = body['tx_hash'];
  if (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash)) {
    throw validationFailed([{ path: 'tx_hash', code: 'malformed', message: 'A 32-byte transaction hash, 0x-prefixed.' }]);
  }
  const hash = txHash.toLowerCase();

  const intents = pgTopupIntentStore(pool);
  const deposits = pgDepositStore(pool);
  const intent = await intents.findById(intentId);
  // §4: somebody else's intent is `not_found`, never a 403.
  if (intent === null || intent.walletId !== caller.walletId) throw notFound();
  if (intent.asset !== 'USDG' || intent.authorizationNonce !== null || intent.requestedUc === null) {
    throw validationFailed([
      { path: 'tx_hash', code: 'malformed', message: 'This intent is not a transfer top-up.' },
    ]);
  }

  if (intent.depositId !== null) {
    const existing = await deposits.findById(intent.depositId);
    if (existing !== null && existing.txHash === hash) return { status: 202, value: depositView(existing) };
    throw settlementError('topup_intent_already_settled', 'This intent already has a deposit.', {
      deposit_id: intent.depositId,
    });
  }
  if (intent.state !== 'open') {
    throw settlementError('topup_intent_already_settled', 'This intent is no longer open.', {
      deposit_id: intent.depositId,
    });
  }
  if (Date.parse(nowIso) > Date.parse(intent.expiresAt) + SUBMIT_GRACE_MS) {
    throw settlementError('topup_intent_expired', 'This intent has expired. Create a new one.', {
      expired_at: intent.expiresAt,
    });
  }

  await screenThenCheck(deps, caller);

  const tx = await waitForTransaction(deps, hash);
  if (tx === null) {
    throw settlementError(
      'chain_unavailable',
      'The chain has not shown this transaction yet. Submit it again in a few seconds.',
      { retry_after_seconds: 3, tx_hash: hash },
      3,
    );
  }
  if (tx.reverted) {
    throw settlementError('transaction_reverted', 'That transaction failed on chain, so nothing was sent.', {
      tx_hash: hash,
    });
  }
  const problems = mismatches(tx, {
    treasury: deps.treasuryAddress,
    from: caller.address.toLowerCase(),
    assetAmount: intent.assetAmount,
  });
  if (problems.length > 0) {
    throw validationFailed([{ path: 'tx_hash', code: 'malformed', message: problems.join(' ') }]);
  }

  const already = await deposits.findByLog(CHAIN_ID, hash, tx.logIndex);
  if (already !== null) {
    if (already.intentId === intent.id) return { status: 202, value: depositView(already) };
    throw settlementError('topup_intent_already_settled', 'That transfer was already counted for another top-up.', {
      deposit_id: already.id,
    });
  }

  const row: DepositRow = {
    id: newId('deposit'),
    walletId: caller.walletId,
    intentId: intent.id,
    asset: 'USDG',
    assetAmount: intent.assetAmount,
    assetDecimals: ASSET_DECIMALS.USDG,
    creditedUc: intent.requestedUc,
    rateUcPerWholeUnit: USDG_UC_PER_WHOLE_UNIT,
    rateSource: USDG_RATE_SOURCE,
    rateAt: nowIso,
    method: 'transfer',
    chainId: CHAIN_ID,
    txHash: hash,
    logIndex: tx.logIndex,
    blockNumber: tx.blockNumber,
    confirmations: 0,
    authorizer: null,
    authorizationNonce: null,
    state: 'detected',
    ledgerEntryId: null,
    receiptId: null,
    reorgedAt: null,
    reversalEntryId: null,
    detectedAt: nowIso,
    confirmedAt: null,
    creditedAt: null,
  };

  let inserted: DepositRow;
  try {
    inserted = await deposits.insert(row);
  } catch (error: unknown) {
    // Two submissions of one hash racing: the index decided, so read its decision back.
    if (!isUniqueViolation(error)) throw error;
    const winner = await deposits.findByLog(CHAIN_ID, hash, tx.logIndex);
    if (winner !== null && winner.intentId === intent.id) return { status: 202, value: depositView(winner) };
    throw settlementError('topup_intent_already_settled', 'That transfer was already counted for another top-up.', {
      deposit_id: winner?.id ?? null,
    });
  }
  await intents.update(intent.id, { state: 'submitted', depositId: inserted.id });

  return { status: 202, value: depositView(inserted) };
}

/* ------------------------------------------------------------ the poller */

/**
 * The context `pollDeposits` needs, and only that.
 *
 * `watcher.ts` takes the whole `SettlementContext`, but its credit path touches six
 * ports. Those six are real here, bound to the ledger's own functions. The rest throw
 * by name if anything reaches for them, so a change to the watcher that starts needing
 * one fails in the first test instead of in production.
 */
export function depositPollContext(pool: Pool, deps: Pick<TransferTopups, 'chain' | 'incidents'>): SettlementContext {
  const ports = {
    clock: { nowIso: () => new Date().toISOString(), nowMs: () => Date.now() },
    chain: deps.chain,
    deposits: pgDepositStore(pool),
    intents: pgTopupIntentStore(pool),
    incidents: deps.incidents,
    ledger: {
      creditDeposit: (request: Parameters<typeof creditDepositInTransaction>[1]) =>
        transaction(pool, (tx) => creditDepositInTransaction(tx, request)),
      reverseDeposit: (request: Parameters<typeof reverseDepositInTransaction>[1]) =>
        transaction(pool, (tx) => reverseDepositInTransaction(tx, request)),
    },
    events: {
      publish: async (input: {
        name: string;
        walletId?: string | null;
        ref?: { type: string; id: string } | null;
        payload: Record<string, unknown>;
        occurredAt?: string;
      }): Promise<unknown> =>
        enqueue(pool as unknown as Queryable, {
          name: input.name,
          walletId: input.walletId ?? null,
          ref: input.ref ?? { type: 'deposit', id: String(input.payload['deposit_id'] ?? '') },
          payload: input.payload,
          occurredAt: input.occurredAt ?? new Date().toISOString(),
        } as Parameters<typeof enqueue>[1]),
    },
  };
  return new Proxy(ports, {
    get(target, property: string | symbol) {
      if (property in target) return target[property as keyof typeof target];
      if (typeof property === 'symbol' || property === 'then') return undefined;
      throw new Error(`the deposit poller has no "${property}" port; watcher.ts reached for one it never needed before`);
    },
  }) as unknown as SettlementContext;
}

/**
 * Advance every pending deposit, one at a time, and keep going past a failure.
 *
 * `pollDeposits` stops at the first throw. A job must not: one deposit whose RPC read
 * timed out must not hold back every other customer's credit until it recovers.
 */
export async function advancePendingDeposits(
  pool: Pool,
  deps: Pick<TransferTopups, 'chain' | 'incidents'>,
): Promise<{ readonly credited: number; readonly waiting: number; readonly failures: readonly string[] }> {
  const ctx = depositPollContext(pool, deps);
  let credited = 0;
  let waiting = 0;
  const failures: string[] = [];
  for (const deposit of await ctx.deposits.listPending()) {
    try {
      const outcome = await advanceDeposit(ctx, deposit);
      if (outcome.kind === 'credited') credited += 1;
      else if (outcome.kind === 'waiting') waiting += 1;
    } catch (error: unknown) {
      failures.push(`${deposit.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { credited, waiting, failures };
}

/* ------------------------------------------------- deposits nobody submitted */

/** How far back the scanner looks: two days of a chain making about ten blocks a second. */
export const SCAN_LOOKBACK_BLOCKS = 2_000_000;
/** How old an intent may be and still be matched to a transfer. */
export const SCAN_INTENT_WINDOW_MS = 48 * 3600 * 1000;
/** Clock skew allowed between the intent's creation and the block's own timestamp. */
const SCAN_SKEW_SECONDS = 120;

/**
 * Turn a transfer nobody submitted into the deposit its submission would have made.
 *
 * A deposit is otherwise created only from a submitted hash, so a customer who sent
 * USDG and closed the tab before submitting would never be credited. This scanner
 * covers that case.
 *
 * It attributes nothing on amount alone, which `watcher.ts` warns against. A transfer
 * becomes a deposit only if it came from the wallet that opened the intent, went to the
 * treasury, is for exactly the intent's amount, landed after the intent was created,
 * and is not already a deposit. One transfer settles the oldest such intent and no
 * other. It then takes the same path a submission takes, so the credit is still the
 * watcher's, at depth.
 */
export async function attributeUnsubmittedTransfers(
  pool: Pool,
  deps: TransferTopups,
  nowIso: string,
): Promise<{ readonly attributed: number; readonly examined: number }> {
  if (deps.logs === undefined) return { attributed: 0, examined: 0 };
  const found = await pool.query<{
    id: string;
    wallet_id: string;
    address: string;
    asset_amount: string;
    requested_uc: string | number;
    created_at: Date | string;
  }>(
    `SELECT i.id, i.wallet_id, w.address, i.asset_amount, i.requested_uc, i.created_at
       FROM topup_intents i JOIN wallets w ON w.id = i.wallet_id
      WHERE i.asset = 'USDG' AND i.authorization_nonce IS NULL AND i.deposit_id IS NULL
        AND i.state IN ('open', 'expired') AND i.created_at > $1
      ORDER BY i.created_at, i.id`,
    [new Date(Date.parse(nowIso) - SCAN_INTENT_WINDOW_MS).toISOString()],
  );
  if (found.rows.length === 0) return { attributed: 0, examined: 0 };

  const byAddress = new Map<string, typeof found.rows>();
  for (const row of found.rows) {
    const key = String(row.address).toLowerCase();
    byAddress.set(key, [...(byAddress.get(key) ?? []), row]);
  }

  const head = await deps.logs.head();
  const deposits = pgDepositStore(pool);
  const intents = pgTopupIntentStore(pool);
  const timestamps = new Map<number, number>();
  let attributed = 0;
  let examined = 0;

  for (const [address, open] of byAddress) {
    const logs = await deps.logs.transfersTo({
      from: address,
      to: deps.treasuryAddress,
      fromBlock: head - SCAN_LOOKBACK_BLOCKS,
    });
    const unmatched = [...open];
    for (const log of logs) {
      examined += 1;
      if ((await deposits.findByLog(CHAIN_ID, log.hash, log.logIndex)) !== null) continue;
      let at = timestamps.get(log.blockNumber);
      if (at === undefined) {
        at = await deps.logs.blockTimestamp(log.blockNumber);
        timestamps.set(log.blockNumber, at);
      }
      const blockSeconds = at;
      const index = unmatched.findIndex(
        (intent) =>
          intent.asset_amount === log.value &&
          Date.parse(new Date(intent.created_at).toISOString()) / 1000 <= blockSeconds + SCAN_SKEW_SECONDS,
      );
      if (index < 0) continue;
      const intent = unmatched.splice(index, 1)[0];
      if (intent === undefined) continue;

      /* Screened again, as a submission would be: a listed address is refused and the
       * screener opens an incident for a human, and nothing is credited. */
      try {
        await screenMoneyMovement(deps.sanctions, { address, walletId: intent.wallet_id, action: 'deposit' });
      } catch {
        continue;
      }

      const row: DepositRow = {
        id: newId('deposit'),
        walletId: intent.wallet_id,
        intentId: intent.id,
        asset: 'USDG',
        assetAmount: intent.asset_amount,
        assetDecimals: ASSET_DECIMALS.USDG,
        /* Through the rows reader, the third `assertUc` boundary: a money value read out of
         * a row is validated, never cast. */
        creditedUc: uc(intent as unknown as Row, 'requested_uc'),
        rateUcPerWholeUnit: USDG_UC_PER_WHOLE_UNIT,
        rateSource: USDG_RATE_SOURCE,
        rateAt: nowIso,
        method: 'transfer',
        chainId: CHAIN_ID,
        txHash: log.hash,
        logIndex: log.logIndex,
        blockNumber: log.blockNumber,
        confirmations: 0,
        authorizer: null,
        authorizationNonce: null,
        state: 'detected',
        ledgerEntryId: null,
        receiptId: null,
        reorgedAt: null,
        reversalEntryId: null,
        detectedAt: nowIso,
        confirmedAt: null,
        creditedAt: null,
      };
      try {
        const inserted = await deposits.insert(row);
        await intents.update(intent.id, { state: 'submitted', depositId: inserted.id });
        attributed += 1;
      } catch (error: unknown) {
        // A submission of the same hash got there first; that deposit is the one.
        if (!isUniqueViolation(error)) throw error;
      }
    }
  }
  return { attributed, examined };
}

/* ---------------------------------------------------------------- the parts */

/**
 * The live screen, then the matrix against what the screen just found.
 *
 * `assertWalletMayMove` must run after the live screen, because `'unchecked'` is every
 * new wallet's default and the matrix refuses it. The `Caller` the router built is a
 * snapshot of the wallet row taken at authentication, before the screen wrote to it,
 * so it would still read `'unchecked'` and every first-time depositor would be
 * refused. The screen's own finding is what the column now holds, so the matrix reads
 * that.
 */
async function screenThenCheck(deps: TransferTopups, caller: Caller): Promise<void> {
  const finding = await screenMoneyMovement(deps.sanctions, {
    address: caller.address,
    walletId: caller.walletId,
    action: 'deposit',
  });
  assertWalletMayMove({ ...caller, sanctionsStatus: finding.status }, 'deposit');
}

async function waitForTransaction(deps: TransferTopups, hash: string): Promise<ChainTransactionView | null> {
  /* Robinhood Chain includes a transaction in well under a second, and the wallet hands
   * the hash back the moment it broadcasts. A few short polls cover the gap; past that
   * the client is told to retry, which costs it nothing. */
  const deadline = Date.now() + (deps.receiptWaitMs ?? 8_000);
  for (;;) {
    let tx: ChainTransactionView | null;
    try {
      tx = await deps.chain.getTransaction(hash);
    } catch (error: unknown) {
      throw fromChainError(error);
    }
    if (tx !== null || Date.now() >= deadline) return tx;
    await new Promise((resolve) => setTimeout(resolve, 750));
  }
}

function mismatches(
  tx: ChainTransactionView,
  want: { readonly treasury: string; readonly from: string; readonly assetAmount: string },
): string[] {
  const problems: string[] = [];
  if (tx.asset !== 'USDG' || tx.to.toLowerCase() !== want.treasury) {
    problems.push('That transaction does not send USDG to the WATT treasury.');
    return problems;
  }
  if (tx.from.toLowerCase() !== want.from) {
    problems.push('It was sent from a different wallet. Send from the wallet you signed in with.');
  }
  if (tx.value !== want.assetAmount) {
    problems.push(`It sent ${tx.value} base units and this top-up is for ${want.assetAmount}.`);
  }
  return problems;
}

/** `transfer(address,uint256)`, ABI-encoded, so the client needs no ABI code of its own. */
export function transferCalldata(to: string, amount: string): string {
  const address = to.toLowerCase().replace(/^0x/, '');
  if (!/^[0-9a-f]{40}$/.test(address)) throw new Error('transferCalldata: not an address');
  if (!/^[0-9]{1,78}$/.test(amount)) throw new Error('transferCalldata: not base units');
  return `0xa9059cbb${address.padStart(64, '0')}${BigInt(amount).toString(16).padStart(64, '0')}`;
}

function transferIntentTypedData(args: {
  intentId: string;
  wallet: string;
  assetAmount: string;
  validAfter: number;
  validBefore: number;
}): Record<string, unknown> {
  return {
    domain: { name: 'WATT', version: '1', chainId: CHAIN_ID },
    types: {
      TopupIntent: [
        { name: 'intentId', type: 'string' },
        { name: 'wallet', type: 'address' },
        { name: 'asset', type: 'string' },
        { name: 'assetAmount', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
      ],
    },
    primaryType: 'TopupIntent',
    message: {
      intentId: args.intentId,
      wallet: args.wallet,
      asset: 'USDG',
      assetAmount: args.assetAmount,
      validAfter: args.validAfter,
      validBefore: args.validBefore,
    },
  };
}
