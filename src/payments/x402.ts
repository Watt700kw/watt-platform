/**
 * x402: a 402 carrying the price, a signed retry, then delivery.
 *
 * Outputs only, never machine rental. A per-second meter has no up-front price to put
 * in a challenge. The only route that emits a challenge is `POST /v1/outputs`.
 *
 * ## There is one ledger, not two
 *
 * `spec/openapi.yaml` `/v1/outputs`: "The payment becomes an ordinary deposit and then an
 * ordinary charge." The payer gets a wallet of kind `x402_payer` keyed on their address,
 * the payment credits `quote_uc` to it, and the output's charge debits `quote_uc` from
 * it, leaving it at zero. There is no parallel accounting and no special-case balance.
 *
 * ## If the output fails, the payer can reach the refund
 *
 * The refund lands on that same `x402_payer` wallet, where it is spendable by the next
 * x402 call from the same address and claimable by signing in with it: signing in turns
 * the wallet's `kind` into `user` and "its balance, ledger and receipts come with it.
 * There is no second row and no transfer" (`spec/data-model.md` §2.1).
 *
 * This depends on one wallet per `(address, chain_id)`, which is a unique index.
 * `ensureX402Payer` resolves a burst of calls from one payer to one wallet, so a refund
 * always goes to a wallet the payer can reach.
 *
 * ## The money field here comes from an unknown payer
 *
 * Everywhere else in WATT a money value arrives from the database or from an
 * authenticated caller. Here it arrives in a base64 header from an unknown payer, so
 * `assertMoneyFields` runs over the decoded payload before anything reads it.
 * `spec/ledger.md` §2.2: PostgreSQL 16 stores `2.5` in a `bigint` as `3`, silently, and
 * the request-edge check is the only defence.
 *
 * ## An x402 payment credits on relay, not at twelve confirmations
 *
 * A top-up credits at depth. An x402 payer is waiting on an HTTP response, and twelve
 * blocks of latency would make the protocol unusable. `deposits.method = 'x402'` is a
 * distinct value from `'eip3009'`, which lets the two differ.
 *
 * The exposure on the spend path is one quote, a fraction of a cent. An x402 deposit
 * stays under the same reorg watch as any other, so a reorged payment is reversed, and
 * if the credit has already been spent it raises the same `payment_anomaly` incident.
 * The payout path holds the credit until it is final; see `assertFinalityClearsPayout`.
 * `spec/data-model.md` §8.2 freezes the depth at 12 and does not describe the x402 case.
 */

import {
  ASSET_DECIMALS,
  CAIP2_NETWORK,
  CHAIN_ID,
  X402_MAX_TIMEOUT_SECONDS,
  X402_RESOURCE,
  isAsset,
  normalizeAddress,
  type Asset,
} from '../chain/constants.ts';
import { fromChainError } from '../chain/errors.ts';
import { newAuthorizationNonce, verifyAuthorization } from '../chain/eip3009.ts';
import type { Authorization, ChainTransactionView } from '../chain/ports.ts';
import { depositWhat } from '../receipts/reference.ts';
import { screenThenSettle } from '../safety/sanctions/screener.ts';
import type { SettlementContext } from './context.ts';
import { settlementError, validationFailed, type SettlementError } from './errors.ts';
import { sanctionsRefusal } from './guards.ts';
import { assertMoneyFields, assertUc } from './money.ts';
import type { DepositRow, WalletRow, X402PaymentRow } from './ports.ts';
import { isUniqueViolation } from './ports.ts';
import { usdgBaseUnits } from './topups.ts';

/** The header a client answers a challenge with. */
export const PAYMENT_HEADER = 'X-Payment';

/** `spec/errors.md` §6.1 — sent alongside the challenge. */
export const WWW_AUTHENTICATE = 'X-Payment realm="watt", scheme="exact"';

export type Quote = {
  /** Integer micro-credits. Computed from the model registry, never the payer's. */
  quoteUc: number;
  asset: Asset;
  /** Plain language for what is being bought, e.g. `picture · wide`. */
  description: string;
  resource?: string;
};

export type PaymentRequirement = {
  scheme: 'exact';
  network: string;
  asset: Asset;
  asset_address: string;
  amount: string;
  amount_decimals: number;
  pay_to: string;
  resource: string;
  description: string;
  max_timeout_seconds: number;
  nonce: string;
  quote_uc: number;
  expires_at: string;
};

/** Base units for a quote. The one conversion, so a challenge and a check agree. */
export function quoteBaseUnits(quoteUc: number, asset: Asset): string {
  assertUc(quoteUc, 'quote_uc');
  if (quoteUc <= 0) throw new Error('a challenge for nothing is not a challenge');
  if (asset === 'USDG') return usdgBaseUnits(quoteUc);
  throw settlementError(
    'asset_unsupported',
    'Pay-per-call settles in USDG. Top up to pay for anything else.',
    { supported: ['USDG'] },
  );
}

export function buildPaymentRequirement(ctx: SettlementContext, quote: Quote): PaymentRequirement {
  const expiresMs = ctx.clock.nowMs() + X402_MAX_TIMEOUT_SECONDS * 1000;
  return {
    scheme: 'exact',
    network: CAIP2_NETWORK,
    asset: quote.asset,
    asset_address: ctx.tokens.addressFor(quote.asset),
    amount: quoteBaseUnits(quote.quoteUc, quote.asset),
    amount_decimals: ASSET_DECIMALS[quote.asset],
    pay_to: ctx.treasury.address,
    resource: quote.resource ?? X402_RESOURCE,
    description: quote.description,
    max_timeout_seconds: X402_MAX_TIMEOUT_SECONDS,
    nonce: newAuthorizationNonce(),
    quote_uc: quote.quoteUc,
    expires_at: new Date(expiresMs).toISOString(),
  };
}

/**
 * The challenge. Not a failure: it is the first half of the protocol.
 *
 * Stateless: nothing is written, so a crawler hitting `/v1/outputs` a thousand times
 * costs a thousand hashes and no rows. The nonce is a suggestion the payer puts in
 * their authorisation. What makes a payment unrepeatable is `x402_nonce` on the payment
 * it arrives with, plus the token contract's own memory of the authorisation.
 *
 * The retry is therefore checked against a freshly computed quote, not a remembered
 * one. The price comes from the model registry and the request, both of which the retry
 * carries, so the check is "did you pay what this costs".
 */
export function paymentRequired(ctx: SettlementContext, quote: Quote): SettlementError {
  const requirement = buildPaymentRequirement(ctx, quote);
  return settlementError(
    'payment_required',
    `This output costs ${priceLabel(quote.quoteUc)}. Pay and retry.`,
    { accepts: [requirement] },
  );
}

/** `3000` → `$0.003`. Display only. It truncates, like every displayed figure. */
function priceLabel(quoteUc: number): string {
  const whole = Math.floor(quoteUc / 1_000_000);
  const frac = String(quoteUc % 1_000_000).padStart(6, '0').replace(/0+$/, '') || '0';
  return `$${whole}.${frac}`;
}

/* ------------------------------------------------------------- the retry */

export type PaymentPayload = {
  authorization: Authorization;
  signature: string;
};

/**
 * Decode and sanity-check an `X-Payment` header.
 *
 * Base64 of JSON. Every failure here is `payment_invalid` with a reason, not
 * `bad_request`: the caller answered a 402 and the answer did not parse, which is a
 * payment problem.
 *
 * `assertMoneyFields` runs on the decoded object, so a `*_uc` field a payer puts in the
 * payload is integer-checked like any other money field.
 */
export function decodePaymentHeader(raw: unknown): PaymentPayload {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw paymentInvalid('missing_payload');
  }
  if (raw.length > 8192) {
    // Bounded before it is decoded, so an oversized header costs nothing to refuse.
    throw paymentInvalid('payload_too_large');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw, 'base64').toString('utf8'));
  } catch {
    throw paymentInvalid('malformed_payload');
  }
  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    throw paymentInvalid('malformed_payload');
  }

  // The amount here comes from an unknown payer. See the module header.
  assertMoneyFields(decoded, 'x_payment');

  const envelope = decoded as Record<string, unknown>;
  const scheme = envelope['scheme'];
  if (scheme !== undefined && scheme !== 'exact') throw paymentInvalid('unsupported_scheme');
  const network = envelope['network'];
  if (network !== undefined && network !== CAIP2_NETWORK) throw paymentInvalid('wrong_chain');

  const inner = (envelope['payload'] ?? envelope) as Record<string, unknown>;
  const authorization = inner['authorization'];
  const signature = inner['signature'];
  if (typeof authorization !== 'object' || authorization === null) {
    throw paymentInvalid('malformed_payload');
  }
  if (typeof signature !== 'string') throw paymentInvalid('malformed_payload');

  return { authorization: authorization as Authorization, signature };
}

export function paymentInvalid(reason: string, extra: Record<string, unknown> = {}): SettlementError {
  return settlementError('payment_invalid', 'That payment did not check out.', { reason, ...extra });
}

export type SettlementResult = {
  payment: X402PaymentRow;
  deposit: DepositRow;
  /** The `x402_payer` wallet. What the output charges, and where a refund lands. */
  wallet: WalletRow;
  creditEntryId: string;
  availableUc: number;
};

/**
 * Verify a presented payment, relay it, and credit the payer's wallet.
 *
 * The order is part of the contract:
 *
 *  1. decode, and integer-check every money field in the payload;
 *  2. check the authorisation against the server's quote (the recipient, the exact
 *     amount, the chain, the window), then the signature. Cheap checks come first;
 *  3. resolve the payer's wallet before any money moves, so a refund has somewhere to
 *     go. Resolving it afterwards would leave a path where the payment succeeded and the
 *     refundee does not exist;
 *  4. claim the nonce by inserting `x402_payments`. A unique index, not a lookup, so two
 *     concurrent presentations of one payment cannot both proceed;
 *  5. relay it. The treasury pays the gas;
 *  6. credit it, keyed `x402:<payer>:<nonce>` per `spec/ledger.md` §6.5.
 *
 * After this returns, the outputs layer charges `quoteUc` against `wallet.id` with
 * `source: 'x402'` and the payer's balance is zero. If the output then fails, the
 * ordinary `refund(kind: 'output_failed')` puts it back on that wallet.
 *
 * ## The signed amount is the bound, and it is an equality
 *
 * Step 2's exact amount is the only ceiling on this path. `expected.value` is
 * `quoteBaseUnits(quote.quoteUc, asset)` and `verifyAuthorization` refuses unless
 * `BigInt(authorization.value)` equals it. USDG is six decimals against 1_000_000 uc
 * per whole unit, so the conversion is exactly one base unit per micro-credit and the
 * signed `value` names one `quote_uc`. A quote above what the payer signed settles
 * nothing, so no payer is charged more than they authorised. A quote below it settles
 * nothing either, so no change is left on an `x402_payer` wallet. The outputs layer's
 * `max_price_uc` check against its freshly computed quote is therefore also a check
 * against the signature. `src/outputs/ceiling.test.ts` asserts both directions and the
 * off-by-one.
 *
 * ## `WATT_X402_MAX_PRICE_UC` is not a server-side ceiling
 *
 * That variable is the agent gateway's control: `src/mcp/config.ts` reads it and
 * `selectRequirement` in `src/mcp/x402.ts` declines a challenge above it before the
 * payer's signer is called (`docs/agents.md` §6). Nothing server-side reads it; money
 * code takes no environment variable of its own (`context.ts`). The only price bounds
 * applied to an x402 settlement here are the signature above and the per-request
 * `max_price_uc` the caller sends. A house limit on a single x402 payment would be a
 * field on `SettlementContext` and a check in this function, not a read of
 * `process.env`.
 */
export async function settleX402Payment(
  ctx: SettlementContext,
  args: { header: unknown; quote: Quote },
): Promise<SettlementResult> {
  const { quote } = args;
  const payload = decodePaymentHeader(args.header);
  const asset = quote.asset;
  if (!isAsset(asset)) throw paymentInvalid('unsupported_asset');
  const expectedBaseUnits = quoteBaseUnits(quote.quoteUc, asset);
  const tokenAddress = ctx.tokens.addressFor(asset);
  const resource = quote.resource ?? X402_RESOURCE;

  const nonce = readNonce(payload.authorization);
  let authorization: Authorization;
  try {
    authorization = await verifyAuthorization({
      authorization: payload.authorization,
      signature: payload.signature,
      expected: {
        // No `from`: an x402 payment may arrive from any payer, and the address in the
        // authorisation is what identifies them.
        to: ctx.treasury.address,
        value: expectedBaseUnits,
        nonce,
        asset,
        tokenAddress,
      },
      nowMs: ctx.clock.nowMs(),
      verifier: ctx.verifier,
      typedData: (auth, token) => ctx.chain.authorizationTypedData(auth, token),
    });
  } catch (error: unknown) {
    throw asPaymentInvalid(error, expectedBaseUnits, payload.authorization);
  }

  const payer = normalizeAddress(authorization.from, 'payer_address');

  // Step 3. Before any money moves.
  const wallet = await ctx.wallets.ensureX402Payer(payer, CHAIN_ID, ctx.clock.nowIso());
  if (wallet.status !== 'active') {
    throw settlementError('wallet_frozen', 'We cannot take a payment from that address.', {
      frozen_at: wallet.frozenAt,
      contact: 'abuse@watt.locker',
    });
  }
  // The cached column is read before the live screen on this path, the opposite of the
  // deposit and payout paths. A wallet this call may have just created reads
  // `'unchecked'`, and the matrix refuses that, so applying the matrix here would refuse
  // every first payment from every new address. This check only stops early for an
  // address already screened and found blocked. The live screen below decides.
  if (wallet.sanctionsStatus === 'blocked') {
    throw settlementError('wallet_sanctioned', 'We cannot process this.');
  }

  // Step 4. Claim the nonce.
  const presented: X402PaymentRow = {
    id: ctx.ids.x402Payment(),
    payerAddress: payer,
    walletId: wallet.id,
    scheme: 'exact',
    network: CAIP2_NETWORK,
    asset,
    assetAmount: expectedBaseUnits,
    assetDecimals: ASSET_DECIMALS[asset],
    quoteUc: assertUc(quote.quoteUc, 'quote_uc'),
    nonce: authorization.nonce,
    resource,
    state: 'presented',
    depositId: null,
    outputId: null,
    expiresAt: new Date(authorization.validBefore * 1000).toISOString(),
    settledAt: null,
    createdAt: ctx.clock.nowIso(),
  };

  let payment: X402PaymentRow;
  try {
    payment = await ctx.x402.insert(presented);
  } catch (error: unknown) {
    if (isUniqueViolation(error, 'x402_nonce')) throw await alreadyUsed(ctx, payer, authorization.nonce);
    throw error;
  }

  // Steps 5 and 6, inside the screen.
  //
  // The irreversible step is the relay, not the credit. Once the treasury has relayed a
  // `TransferWithAuthorization` from a sanctioned address, it has received funds from a
  // sanctioned party and paid gas to do it, and no later refusal undoes either. This
  // path credits on relay, so relay and credit happen together and the closure must
  // cover both.
  //
  // `screenThenSettle` owns the call, so a refusal cannot be followed by an unguarded
  // settlement.
  const screened = await screenThenSettle({
    screener: ctx.sanctions,
    payerAddress: payer,
    walletId: wallet.id,
    settle: () => relayAndCredit(),
  });
  // The finding is recorded on either outcome, written by the screener itself through
  // `walletSanctionsStore`.
  if (!screened.settled) {
    await ctx.x402.update(payment.id, { state: 'rejected' });
    throw sanctionsRefusal(screened.outcome);
  }
  const credited = screened.value;

  const settled = await ctx.x402.update(payment.id, {
    state: 'settled',
    depositId: credited.deposit.id,
    settledAt: ctx.clock.nowIso(),
  });
  const balance = await ctx.ledger.balanceOf(wallet.id);

  return {
    payment: settled,
    deposit: credited.deposit,
    wallet,
    creditEntryId: credited.entryId,
    availableUc: balance.balanceUc - balance.heldUc,
  };

  /** Relay and credit, as one unit, so the screen can own both. */
  async function relayAndCredit(): Promise<{ deposit: DepositRow; entryId: string }> {
  let tx: ChainTransactionView;
  try {
    tx = await ctx.treasury.relayTransferWithAuthorization({
      authorization,
      signature: payload.signature,
      asset,
      tokenAddress,
    });
  } catch (error: unknown) {
    const mapped = fromChainError(error);
    if (mapped.code === 'authorization_replayed') {
      await ctx.x402.update(payment.id, { state: 'rejected' });
      throw await alreadyUsed(ctx, payer, authorization.nonce);
    }
    if (mapped.code === 'transaction_reverted' || mapped.code === 'authorization_invalid') {
      // The chain refused it, so nothing happened. Safe to close out.
      await ctx.x402.update(payment.id, { state: 'rejected' });
      throw mapped;
    }
    // Ambiguous, so not closed out. `fromChainError` maps everything it does not
    // recognise to `chain_unavailable`, which includes the case where the transaction
    // was broadcast, the connection dropped, and the transfer landed anyway. Writing
    // `rejected` here would lose the payer's money: the USDG would be in the treasury
    // with no `deposits` row, the `(payer, nonce)` row consumed, and a re-presented
    // payment answered `payment_already_used` with a null deposit id. `ingestTransfer`
    // cannot recover it, because it attributes a transfer to a `topup_intents` row and
    // an x402 payer has none.
    //
    // So the payment stays `presented`, which is reconcilable, and an incident is
    // opened. Settling it needs a human: there is no sweeper for these, and
    // `x402_payments` has no `tx_hash` column to drive one.
    await ctx.incidents.open({
      kind: 'payment_anomaly',
      walletId: wallet.id,
      refType: 'wallet',
      refId: wallet.id,
      severity: 'high',
      detail: {
        reason: 'an x402 relay failed in a way that does not prove the transfer did not land',
        x402_payment_id: payment.id,
        payer_address: payer,
        nonce: authorization.nonce,
        asset,
        asset_amount: expectedBaseUnits,
        quote_uc: quote.quoteUc,
        chain_error: mapped.code,
        guidance:
          'Look for a TransferWithAuthorization from this payer with this nonce. If it ' +
          'landed, credit the payment; if it did not, expire it. Do not assume either.',
      },
      openedAt: ctx.clock.nowIso(),
    });
    throw mapped;
  }
  await ctx.x402.update(payment.id, { state: 'verified' });
    return creditX402Deposit(ctx, { payment, wallet, tx, authorization });
  }
}

function readNonce(authorization: unknown): string {
  const nonce = (authorization as Record<string, unknown> | null)?.['nonce'];
  if (typeof nonce !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(nonce)) {
    throw paymentInvalid('malformed_nonce');
  }
  return nonce.toLowerCase();
}

/**
 * Translate an authorisation refusal into the x402 vocabulary.
 *
 * `spec/errors.md` §6 gives x402 its own code (`payment_invalid`, 402, with a `reason`
 * and the expected and presented amounts) instead of the 422 `authorization_invalid` a
 * top-up gets. The caller is a payer mid-protocol, not a client with a bad request.
 */
function asPaymentInvalid(
  error: unknown,
  expectedAmount: string,
  presented: unknown,
): SettlementError {
  const code = (error as { code?: unknown }).code;
  if (code !== 'authorization_invalid') {
    if (code === undefined) throw error;
    return error as SettlementError;
  }
  const reason = String((error as { details?: Record<string, unknown> }).details?.['reason'] ?? 'invalid');
  if (reason === 'amount_mismatch') {
    const presentedAmount = (presented as Record<string, unknown> | null)?.['value'];
    return paymentInvalid('amount_mismatch', {
      expected_amount: expectedAmount,
      presented_amount: typeof presentedAmount === 'string' ? presentedAmount : null,
    });
  }
  return paymentInvalid(reason);
}

async function alreadyUsed(
  ctx: SettlementContext,
  payer: string,
  nonce: string,
): Promise<SettlementError> {
  const existing = await ctx.x402.findByNonce(payer, nonce);
  return settlementError(
    'payment_already_used',
    'That payment has already been used. It credits exactly once.',
    {
      settled_at: existing?.settledAt ?? null,
      deposit_id: existing?.depositId ?? null,
    },
  );
}

/**
 * The deposit an x402 payment becomes.
 *
 * `method: 'x402'`, credited on relay, not at depth; see the module header. The
 * idempotency key is `x402:<payer>:<nonce>` from `spec/ledger.md` §6.5, so the same
 * payment reaching the ledger twice credits once even without `x402_nonce`.
 */
async function creditX402Deposit(
  ctx: SettlementContext,
  args: {
    payment: X402PaymentRow;
    wallet: WalletRow;
    tx: ChainTransactionView;
    authorization: Authorization;
  },
): Promise<{ deposit: DepositRow; entryId: string }> {
  const { payment, wallet, tx } = args;
  const now = ctx.clock.nowIso();
  const rate = await ctx.rates.rateFor(payment.asset, now);

  const row: DepositRow = {
    id: ctx.ids.deposit(),
    walletId: wallet.id,
    intentId: null,
    asset: payment.asset,
    assetAmount: payment.assetAmount,
    assetDecimals: payment.assetDecimals,
    creditedUc: payment.quoteUc,
    rateUcPerWholeUnit: rate.rateUcPerWholeUnit,
    rateSource: rate.rateSource,
    rateAt: rate.rateAt,
    method: 'x402',
    chainId: CHAIN_ID,
    txHash: tx.hash,
    logIndex: tx.logIndex,
    blockNumber: tx.blockNumber,
    confirmations: await ctx.chain.confirmations(tx.hash),
    authorizer: payment.payerAddress,
    authorizationNonce: payment.nonce,
    state: 'detected',
    ledgerEntryId: null,
    receiptId: null,
    reorgedAt: null,
    reversalEntryId: null,
    detectedAt: now,
    confirmedAt: null,
    creditedAt: null,
  };

  let inserted: DepositRow;
  try {
    inserted = await ctx.deposits.insert(row);
  } catch (error: unknown) {
    if (
      isUniqueViolation(error, 'deposits_authorization') ||
      isUniqueViolation(error, 'deposits_log')
    ) {
      throw await alreadyUsed(ctx, payment.payerAddress, payment.nonce);
    }
    throw error;
  }

  const result = await ctx.ledger.creditDeposit({
    idempotencyKey: `x402:${payment.payerAddress}:${payment.nonce}`,
    walletId: wallet.id,
    depositId: inserted.id,
    asset: payment.asset,
    // Refundable in full, which `creditDeposit` does by construction. If the output
    // fails, this is the money that goes back to the payer.
    creditedUc: payment.quoteUc,
    receiptWhat: depositWhat(payment.asset),
    receiptWindow: { from: now, to: now },
    occurredAt: now,
  });

  const credited = await ctx.deposits.update(inserted.id, {
    state: 'credited',
    ledgerEntryId: result.entryId,
    receiptId: result.receiptId,
    confirmedAt: now,
    creditedAt: now,
  });

  await ctx.events.publish({
    name: 'deposit.confirmed',
    walletId: wallet.id,
    ref: { type: 'deposit', id: credited.id },
    payload: {
      deposit_id: credited.id,
      asset: credited.asset,
      asset_amount: credited.assetAmount,
      asset_decimals: credited.assetDecimals,
      credited_uc: credited.creditedUc,
      rate_uc_per_whole_unit: credited.rateUcPerWholeUnit,
      rate_source: credited.rateSource,
      method: 'x402',
      tx_hash: credited.txHash,
      log_index: credited.logIndex,
      block_number: credited.blockNumber,
      entry_id: result.entryId,
      receipt_id: result.receiptId,
    },
    occurredAt: now,
  });

  return { deposit: credited, entryId: result.entryId };
}

/* ----------------------------------------------------------------- the gate */

export type GateOutcome =
  | { kind: 'challenge'; error: SettlementError; headers: Record<string, string> }
  | { kind: 'paid'; settlement: SettlementResult };

/**
 * What the outputs layer calls on an unauthenticated `POST /v1/outputs`.
 *
 * One function, so the 402 and the retry cannot drift apart: the same `quote` builds
 * the challenge and checks the payment, so the challenge asks for exactly the quote.
 *
 * The outputs layer does the rest: it computes the quote from its own registry, screens
 * the prompt before this is called (`prompt_rejected` must cost nothing), and charges
 * `settlement.wallet.id` with `source: 'x402'` afterwards.
 */
export async function x402Gate(
  ctx: SettlementContext,
  args: { header: unknown; quote: Quote },
): Promise<GateOutcome> {
  if (args.header === undefined || args.header === null || args.header === '') {
    return {
      kind: 'challenge',
      error: paymentRequired(ctx, args.quote),
      headers: { 'WWW-Authenticate': WWW_AUTHENTICATE },
    };
  }
  return { kind: 'paid', settlement: await settleX402Payment(ctx, args) };
}

/**
 * Refuse x402 for anything but outputs.
 *
 * "Outputs only, never machine rental" is enforced by this guard. A meter has no
 * up-front price, so a challenge for one would have to invent a number.
 */
export function assertX402Resource(resource: string): string {
  if (resource !== X402_RESOURCE) {
    throw validationFailed([
      {
        path: 'resource',
        code: 'not_in_enum',
        message: 'Pay-per-call is for outputs. Renting a machine needs a balance.',
        allowed: [X402_RESOURCE],
      },
    ]);
  }
  return resource;
}
