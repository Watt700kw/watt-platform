/**
 * Top-ups: `POST /v1/topups/intents`, `GET …/{id}`, `POST …/{id}/submit`.
 *
 * ## USDG: the gasless path
 *
 * The intent hands the wallet an EIP-3009 `TransferWithAuthorization` to sign. The user
 * signs; the server relays it and pays the gas. Credits land at 12 confirmations, not on
 * detection.
 *
 * The same authorisation credits exactly once. That is guarded in three places:
 *
 *   1. `topup_intents_nonce`, unique on the authorisation nonce, so one intent owns one
 *      nonce;
 *   2. `deposits_authorization`, unique on `(authorizer, nonce)`, so the same
 *      authorisation presented through a different transaction cannot credit twice;
 *   3. `deposits_log`, unique on `(chain_id, tx_hash, log_index)`, so a retried relay of
 *      one transfer credits once while two transfers in one transaction credit twice.
 *
 * A check in code would be a race; a unique index is not. `spec/data-model.md` §8.2
 * puts the replay protection "in the database rather than in a code path", so this
 * module inserts and handles the violation instead of checking first.
 *
 * ## ETH
 *
 * ETH top-ups do not go through `/submit`. EIP-3009 is a token standard; ETH has no
 * `transferWithAuthorization`, so there is no authorisation to relay. Also, `/submit`
 * answers `202` with a `Deposit`, and an ETH `Deposit` row cannot exist at submit time:
 * `credited_uc` has `CHECK (credited_uc > 0)` and the rate that sets it is "the rate when
 * the transfer confirms" (`spec/data-model.md` §8.2).
 *
 * The ETH flow: create the intent, which names the treasury and the exact wei; send a
 * plain transfer; the watcher matches it to the intent and creates the deposit at
 * confirmation, priced then, `method: 'transfer'`. The client follows it with
 * `GET /v1/topups/intents/{id}`. Calling `/submit` on an ETH intent is
 * `422 validation_failed` on `signature`.
 *
 * The intent's `to_sign` is still required for ETH: it is an EIP-712 `TopupIntent`
 * attestation binding the wei amount and the intent id to the wallet, so that a
 * transfer arriving from that address can be tied to an intention.
 */

import {
  ASSET_DECIMALS,
  CHAIN_ID,
  MAX_TOPUP_UC,
  MIN_TOPUP_UC,
  TOPUP_INTENT_TTL_MS,
  USDG_UC_PER_WHOLE_UNIT,
  isAsset,
  normalizeAddress,
  type Asset,
} from '../chain/constants.ts';
import { fromChainError } from '../chain/errors.ts';
import { buildAuthorization, newAuthorizationNonce, verifyAuthorization } from '../chain/eip3009.ts';
import type { Caller, RequestMeta, SettlementContext } from './context.ts';
import { assetUnsupported, internalError, settlementError, validationFailed } from './errors.ts';
import { assertSessionCredential, assertWalletMayMove } from './guards.ts';
import { screenMoneyMovement, screenThenMove } from './sanctions.ts';
import {
  assertMoneyFields,
  assertTopupRange,
  assertUc,
  creditForDeposit,
  readAmountUc,
} from './money.ts';
import {
  canonicalRequestDigest,
  idempotencyScope,
  idempotentCall,
  type HandlerResult,
  type WireResponse,
} from './idempotency.ts';
import {
  isUniqueViolation,
  type DepositRow,
  type TopupIntentRow,
  type TopupIntentStore,
} from './ports.ts';
import type { Clock } from '../../test/harness/clock.ts';
import { depositView, topupIntentView } from './views.ts';

const INTENTS_PATH = '/v1/topups/intents';

/**
 * Base units for a USDG top-up of `amountUc`.
 *
 * At 6 decimals against `1_000_000` uc per whole unit this is exactly one base unit per
 * micro-credit, and the division is exact for every amount. The arithmetic is written
 * out in `BigInt`, not collapsed to `String(amountUc)`, so that if the rate ever stops
 * being one-to-one this function fails loudly instead of returning a wrong amount.
 */
export function usdgBaseUnits(amountUc: number): string {
  const scale = 10n ** BigInt(ASSET_DECIMALS.USDG);
  const numerator = BigInt(amountUc) * scale;
  const rate = BigInt(USDG_UC_PER_WHOLE_UNIT);
  if (numerator % rate !== 0n) {
    // Unreachable while USDG is fixed one-to-one. If it becomes reachable, a fraction
    // of a base unit must be refused, not rounded.
    throw settlementError(
      'validation_failed',
      'Pick a round amount — that one does not divide evenly into USDG.',
      {
        fields: [
          {
            path: 'amount_uc',
            code: 'malformed',
            message: 'That amount does not convert to a whole number of USDG base units.',
          },
        ],
      },
    );
  }
  return (numerator / rate).toString();
}

type ParsedCreate =
  | { asset: 'USDG'; amountUc: number; assetAmount: string }
  | { asset: 'ETH'; assetAmount: string };

function parseCreate(body: unknown): ParsedCreate {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw settlementError('bad_request', 'We could not read that request body.');
  }
  // First: no money field anywhere in this body is a decimal (`spec/ledger.md` §2.2).
  assertMoneyFields(body);

  const fields = body as Record<string, unknown>;
  const asset = fields['asset'];
  if (!isAsset(asset)) throw assetUnsupported();

  if (asset === 'USDG') {
    if (fields['amount_uc'] === undefined) {
      throw validationFailed([
        { path: 'amount_uc', code: 'required', message: 'Say how many credits you want.' },
      ]);
    }
    const amountUc = readAmountUc(fields['amount_uc'], 'amount_uc');
    assertTopupRange(amountUc, MIN_TOPUP_UC, MAX_TOPUP_UC);
    return { asset, amountUc, assetAmount: usdgBaseUnits(amountUc) };
  }

  const assetAmount = fields['asset_amount'];
  if (typeof assetAmount !== 'string' || !/^[0-9]{1,78}$/.test(assetAmount)) {
    throw validationFailed([
      {
        path: 'asset_amount',
        code: 'malformed',
        message: 'Give the ETH amount in wei, as a string of digits.',
      },
    ]);
  }
  if (BigInt(assetAmount) <= 0n) {
    throw validationFailed([
      { path: 'asset_amount', code: 'below_minimum', message: 'Send more than nothing.' },
    ]);
  }
  return { asset, assetAmount };
}

/**
 * The EIP-712 message an ETH top-up asks the wallet to sign.
 *
 * Not EIP-3009: a WATT-domain attestation that this wallet means to send this much wei
 * for this intent. It lets an incoming transfer be attributed to an intention instead
 * of matched on amount alone.
 */
export function ethIntentTypedData(args: {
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
      asset: 'ETH',
      assetAmount: args.assetAmount,
      validAfter: args.validAfter,
      validBefore: args.validBefore,
    },
  };
}

export function createTopupIntentHandler(ctx: SettlementContext) {
  return async function createTopupIntent(
    caller: Caller,
    body: unknown,
    meta: RequestMeta,
  ): Promise<WireResponse> {
    return idempotentCall(
      {
        port: ctx.idempotency,
        key: meta.idempotencyKey,
        scope: idempotencyScope({ walletId: caller.walletId, method: 'POST', path: INTENTS_PATH }),
        digest: canonicalRequestDigest({ method: 'POST', path: INTENTS_PATH, body }),
        nowIso: ctx.clock.nowIso(),
        requestId: meta.requestId,
      },
      async (): Promise<HandlerResult> => {
        // `sessionAuth` alone, per `openapi.yaml`. An API key must not be able to open a
        // top-up intent and be handed EIP-712 typed data for a human to sign.
        assertSessionCredential(caller);
        // Screened live first, so the cached column is current for the check that
        // follows and for the ledger, which reads the same column. Creating an intent
        // moves nothing, so a check is enough here; it refuses before the user signs
        // anything.
        await screenMoneyMovement(ctx.sanctions, {
          address: caller.address,
          walletId: caller.walletId,
          action: 'deposit',
        });
        assertWalletMayMove(caller, 'deposit');
        const parsed = parseCreate(body);

        const nowMs = ctx.clock.nowMs();
        const expiresMs = nowMs + TOPUP_INTENT_TTL_MS;
        const id = ctx.ids.topupIntent();
        const assetDecimals = ASSET_DECIMALS[parsed.asset];

        let row: TopupIntentRow;
        if (parsed.asset === 'USDG') {
          const nonce = newAuthorizationNonce();
          const authorization = buildAuthorization({
            from: caller.address,
            to: ctx.treasury.address,
            value: parsed.assetAmount,
            validAfterMs: nowMs,
            validBeforeMs: expiresMs,
            nonce,
          });
          row = {
            id,
            walletId: caller.walletId,
            asset: 'USDG',
            requestedUc: parsed.amountUc,
            assetAmount: parsed.assetAmount,
            assetDecimals,
            /* The token's own EIP-712 domain name travels with its address. It is not
             * the symbol (USDG's is `Global Dollar`). This same object is used to verify
             * the signature it comes back with, so a wrong name agrees with itself here
             * and reverts on chain. See `TokenRegistry.domainNameFor`. */
            toSign: ctx.chain.authorizationTypedData(
              authorization,
              ctx.tokens.addressFor('USDG'),
              ctx.tokens.domainNameFor('USDG'),
            ) as unknown as Record<string, unknown>,
            authorizationNonce: nonce,
            validAfter: new Date(authorization.validAfter * 1000).toISOString(),
            validBefore: new Date(authorization.validBefore * 1000).toISOString(),
            state: 'open',
            depositId: null,
            expiresAt: new Date(expiresMs).toISOString(),
            createdAt: ctx.clock.nowIso(),
          };
        } else {
          // The $5–$1,000 band is on credits, and an ETH intent has none yet: it is
          // priced when the transfer confirms. The band is checked here, against the
          // rate now, because this is the only moment a refusal costs the user nothing.
          // Once the ETH is in the treasury, refusing to credit it would be taking their
          // money. The rate may drift by confirmation, so the final credit may fall
          // slightly outside the band.
          //
          // Nothing else bounds an ETH top-up: `requested_uc` is null, so `ti_range`
          // does not apply, and nothing checks the credit at confirmation.
          const rate = await ctx.rates.rateFor('ETH', ctx.clock.nowIso());
          assertTopupRange(
            creditForDeposit(parsed.assetAmount, assetDecimals, rate.rateUcPerWholeUnit),
            MIN_TOPUP_UC,
            MAX_TOPUP_UC,
          );
          row = {
            id,
            walletId: caller.walletId,
            asset: 'ETH',
            requestedUc: null,
            assetAmount: parsed.assetAmount,
            assetDecimals,
            toSign: ethIntentTypedData({
              intentId: id,
              wallet: caller.address,
              assetAmount: parsed.assetAmount,
              validAfter: Math.floor(nowMs / 1000),
              validBefore: Math.floor(expiresMs / 1000),
            }),
            authorizationNonce: null,
            validAfter: new Date(nowMs).toISOString(),
            validBefore: new Date(expiresMs).toISOString(),
            state: 'open',
            depositId: null,
            expiresAt: new Date(expiresMs).toISOString(),
            createdAt: ctx.clock.nowIso(),
          };
        }

        const created = await ctx.intents.insert(row);
        return {
          status: 201,
          value: topupIntentView(created),
          headers: { Location: `${INTENTS_PATH}/${created.id}` },
        };
      },
    );
  };
}

/**
 * Takes only the store it reads, so it can be mounted against the read-only `Pick` of
 * the context. A client that has created an intent can read its state with no chain
 * client, no treasury and no fee source.
 */
export function getTopupIntentHandler(ctx: { intents: TopupIntentStore; clock: Clock }) {
  return async function getTopupIntent(caller: Caller, intentId: string): Promise<HandlerResult> {
    // `sessionAuth` only, per `openapi.yaml`. An intent carries the EIP-712 typed data
    // for a human to sign. A key is a spending credential with a cap and must not be
    // able to put a signing request in front of a wallet holder.
    assertSessionCredential(caller);
    const row = await loadOwnIntent(ctx, caller, intentId);
    // Reading an intent past its window reports it as expired without writing: a read
    // is a read. The submit path is what records the transition.
    const view = topupIntentView(
      row.state === 'open' && Date.parse(row.expiresAt) <= ctx.clock.nowMs()
        ? { ...row, state: 'expired' }
        : row,
    );
    return { status: 200, value: view };
  };
}

async function loadOwnIntent(
  ctx: { intents: TopupIntentStore },
  caller: Caller,
  intentId: string,
): Promise<TopupIntentRow> {
  const row = await ctx.intents.findById(intentId);
  // §4: "No such resource, **or** a resource the caller may not see. Never distinguish
  // the two." Someone else's intent id is not disclosed.
  if (row === null || row.walletId !== caller.walletId) {
    throw settlementError('not_found', 'We could not find that top-up.');
  }
  return row;
}

export function submitTopupAuthorizationHandler(ctx: SettlementContext) {
  return async function submitTopupAuthorization(
    caller: Caller,
    intentId: string,
    body: unknown,
    meta: RequestMeta,
  ): Promise<WireResponse> {
    const path = `${INTENTS_PATH}/${intentId}/submit`;
    return idempotentCall(
      {
        port: ctx.idempotency,
        key: meta.idempotencyKey,
        scope: idempotencyScope({ walletId: caller.walletId, method: 'POST', path }),
        digest: canonicalRequestDigest({ method: 'POST', path, body }),
        nowIso: ctx.clock.nowIso(),
        requestId: meta.requestId,
      },
      async (): Promise<HandlerResult> => {
        // `sessionAuth` alone: relaying a signed authorisation moves $5 to $1,000, which
        // a capped spending credential must not do. See `createTopupIntent`.
        assertSessionCredential(caller);
        // The cheap refusal first: a wallet already known blocked or frozen is turned
        // away without a provider call. It reads `caller`, the row as it was when the
        // request started, so it is a stale snapshot and cannot be the control.
        //
        // The live screen is inside `relayUsdgAuthorization`, where it owns the relay.
        // It is not repeated here because screening twice in one request files a
        // flagged depositor twice: `decide('flagged', 'deposit')` allows the deposit and
        // opens a medium incident. See `sanctions.ts`.
        assertWalletMayMove(caller, 'deposit');
        const intent = await loadOwnIntent(ctx, caller, intentId);

        if (intent.state === 'settled') {
          throw settlementError(
            'topup_intent_already_settled',
            'That top-up has already been credited.',
            { deposit_id: intent.depositId },
          );
        }
        if (intent.state === 'submitted' && intent.depositId !== null) {
          // Already relayed. A client retry never reaches here: it carries the same
          // `Idempotency-Key` and is answered from storage, byte-for-byte, above.
          // Reaching here means the same signed authorisation was presented again as
          // new work, which is the replay the contract names.
          const existing = await ctx.deposits.findById(intent.depositId);
          if (existing !== null) throw replayedFor(existing);
        }
        if (Date.parse(intent.expiresAt) <= ctx.clock.nowMs() || intent.state === 'expired') {
          if (intent.state === 'open') await ctx.intents.update(intent.id, { state: 'expired' });
          throw settlementError('topup_intent_expired', 'That top-up expired. Start a new one.', {
            expired_at: intent.expiresAt,
          });
        }
        if (intent.asset !== 'USDG') {
          // See the module header: ETH has no authorisation to relay.
          throw validationFailed([
            {
              path: 'signature',
              code: 'malformed',
              message: 'An ETH top-up is a plain transfer. Send the ETH and watch the intent.',
            },
          ]);
        }

        const signature = readSignature(body);
        const deposit = await relayUsdgAuthorization(ctx, caller, intent, signature);
        return { status: 202, value: depositView(deposit) };
      },
    );
  };
}

function readSignature(body: unknown): string {
  if (typeof body !== 'object' || body === null) {
    throw settlementError('bad_request', 'We could not read that request body.');
  }
  const signature = (body as Record<string, unknown>)['signature'];
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{130}$/.test(signature)) {
    throw validationFailed([
      { path: 'signature', code: 'malformed', message: 'That is not a signature we can read.' },
    ]);
  }
  return signature;
}

async function relayUsdgAuthorization(
  ctx: SettlementContext,
  caller: Caller,
  intent: TopupIntentRow,
  signature: string,
): Promise<DepositRow> {
  const nonce = intent.authorizationNonce;
  const requestedUc = intent.requestedUc;
  if (nonce === null || requestedUc === null) {
    // `ti_usdg_has_uc` and `topup_intents_nonce` make this unreachable for a USDG
    // intent. If it is reached the row is wrong, which is a 500, not a business error
    // telling the caller to fix their request.
    throw internalError();
  }
  const tokenAddress = ctx.tokens.addressFor('USDG');
  const validAfter = Math.floor(Date.parse(intent.validAfter ?? intent.createdAt) / 1000);
  const validBefore = Math.floor(Date.parse(intent.validBefore ?? intent.expiresAt) / 1000);

  // Verified against the stored intent, never against numbers that arrived with the
  // signature. Checking a request against itself checks nothing.
  const authorization = await verifyAuthorization({
    authorization: {
      from: caller.address,
      to: ctx.treasury.address,
      value: intent.assetAmount,
      validAfter,
      validBefore,
      nonce,
    },
    signature,
    expected: {
      from: caller.address,
      to: ctx.treasury.address,
      value: intent.assetAmount,
      nonce,
      asset: 'USDG',
      tokenAddress,
    },
    nowMs: ctx.clock.nowMs(),
    verifier: ctx.verifier,
    typedData: (auth, token) => ctx.chain.authorizationTypedData(auth, token),
  });

  // An authorisation already settled is answered from the deposit row, with the deposit
  // id the document's `details` asks for. Asked before relaying so the chain is not
  // sent a replay that can already be answered.
  const settled = await ctx.deposits.findByAuthorization(authorization.from, authorization.nonce);
  if (settled !== null) throw replayedFor(settled);

  // The screen owns the relay. Once the treasury has relayed a
  // `TransferWithAuthorization` from a sanctioned address, it holds funds from a
  // sanctioned party and has paid gas to get them, and no later refusal undoes either.
  // Returning them is not a remedy, because sending value to a sanctioned address is
  // itself the violation.
  //
  // Inside the closure, a refusal means the relay was never attempted: the payer keeps
  // their USDG, the treasury pays no gas, and no deposit row exists to reconcile. This
  // holds for every caller of this function, not only the handler.
  return screenThenMove({
    screener: ctx.sanctions,
    address: caller.address,
    walletId: caller.walletId,
    action: 'deposit',
    move: async () => {
      let tx;
      try {
        tx = await ctx.treasury.relayTransferWithAuthorization({
          authorization,
          signature,
          asset: 'USDG',
          tokenAddress,
        });
      } catch (error: unknown) {
        const mapped = fromChainError(error);
        if (mapped.code === 'authorization_replayed') {
          const known = await ctx.deposits.findByAuthorization(
            authorization.from,
            authorization.nonce,
          );
          if (known !== null) throw replayedFor(known);
        }
        if (mapped.code === 'transaction_reverted') {
          await ctx.intents.update(intent.id, { state: 'failed' });
        }
        throw mapped;
      }

      return insertDetectedDeposit(ctx, {
        walletId: caller.walletId,
        intent,
        creditedUc: requestedUc,
        authorizer: authorization.from,
        nonce: authorization.nonce,
        tx,
      });
    },
  });
}

function replayedFor(deposit: DepositRow) {
  return settlementError(
    'authorization_replayed',
    'That authorisation has already been used. It credits exactly once.',
    { deposit_id: deposit.id, settled_at: deposit.creditedAt ?? deposit.detectedAt },
  );
}

/**
 * Record the relayed transfer as a `detected` deposit.
 *
 * `credited_uc` is set here, from the rate at detection, and the credit itself happens
 * at depth. For USDG the two are the same number because the rate is fixed, so
 * recording it now makes the row answerable immediately, which the `202` needs. An ETH
 * deposit is created by the watcher at confirmation, because its rate is not known
 * before then.
 *
 * The insert is allowed to fail. Both unique indexes are live, and a violation here is
 * the replay guard working under concurrency: two submits of one authorisation reach
 * this line together, one inserts, and the other is answered with the existing deposit.
 */
async function insertDetectedDeposit(
  ctx: SettlementContext,
  args: {
    walletId: string;
    intent: TopupIntentRow;
    /** `> 0`, per `dep_credited_positive`. The caller has already proved it is set. */
    creditedUc: number;
    authorizer: string;
    nonce: string;
    tx: { hash: string; blockNumber: number; logIndex: number };
  },
): Promise<DepositRow> {
  const rate = await ctx.rates.rateFor('USDG', ctx.clock.nowIso());
  const row: DepositRow = {
    id: ctx.ids.deposit(),
    walletId: args.walletId,
    intentId: args.intent.id,
    asset: 'USDG',
    assetAmount: args.intent.assetAmount,
    assetDecimals: ASSET_DECIMALS.USDG,
    creditedUc: assertUc(args.creditedUc, 'credited_uc'),
    rateUcPerWholeUnit: rate.rateUcPerWholeUnit,
    rateSource: rate.rateSource,
    rateAt: rate.rateAt,
    method: 'eip3009',
    chainId: CHAIN_ID,
    txHash: args.tx.hash,
    logIndex: args.tx.logIndex,
    blockNumber: args.tx.blockNumber,
    confirmations: await ctx.chain.confirmations(args.tx.hash),
    authorizer: normalizeAddress(args.authorizer, 'authorizer'),
    authorizationNonce: args.nonce,
    state: 'detected',
    ledgerEntryId: null,
    receiptId: null,
    reorgedAt: null,
    reversalEntryId: null,
    detectedAt: ctx.clock.nowIso(),
    confirmedAt: null,
    creditedAt: null,
  };

  let created: DepositRow;
  try {
    created = await ctx.deposits.insert(row);
  } catch (error: unknown) {
    if (isUniqueViolation(error, 'deposits_authorization') || isUniqueViolation(error, 'deposits_log')) {
      const known =
        (await ctx.deposits.findByAuthorization(args.authorizer, args.nonce)) ??
        (await ctx.deposits.findByLog(CHAIN_ID, args.tx.hash, args.tx.logIndex));
      if (known !== null) throw replayedFor(known);
    }
    throw error;
  }

  await ctx.intents.update(args.intent.id, { state: 'submitted', depositId: created.id });
  return created;
}

/** The assets a top-up may name. Exported so the watcher and x402 share one list. */
export const TOPUP_ASSETS: readonly Asset[] = ['USDG', 'ETH'];
