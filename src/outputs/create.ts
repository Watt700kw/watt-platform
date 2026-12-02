/**
 * `POST /v1/outputs`. One line of text in, one output back.
 *
 * ## The order of checks is the contract
 *
 * `spec/errors.md` §5.1 and `src/safety/policy.md` §5.3 fix it, and several steps are only
 * correct in their position:
 *
 * ```
 *  1. rate limit, IP dimension, before any credential      → 429
 *  2. resolve the credential: session | api_key | X-Payment
 *  3. neither a credential nor a payment                   → 402 payment_required
 *  4. the payment authorisation is validated, NOT settled  → 402 payment_invalid
 *  5. sanctions screen on the payer                        → 403   [nothing settled]
 *  6. frozen wallet                                        → 403
 *  7. rate limit, wallet | api_key | x402_payer            → 429
 *  8. idempotency                                          → 400 / 409 / replay
 *  9. the body, then the model registry                    → 422 / 404
 * 10. the prompt gate                                      → 422 prompt_rejected  [nothing charged]
 * 11. settle the payment (x402)                            → a deposit
 * 12. charge()                                             → 402   [nothing charged]
 * 13. generation
 * 14. the result gate                                      → 451 + refund()  [reversed]
 * 15. deliver
 * ```
 *
 * Steps 4, 5 and 11 are one call into `X402Port`. `policy.md` §5.2 requires that
 * `screenThenSettle` own the settlement rather than be consulted before it.
 *
 * Step 10 comes before step 11. §5.1 lists the order as "x402 → authentication → the
 * idempotency key → the body → the model registry → prompt screening → `charge()`",
 * which could be read as settling first. Settlement cannot come first:
 * `spec/errors.md` §8 marks `prompt_rejected` Ledger none ("Nothing was spent, ours or
 * the provider's"), and settling writes a deposit credit, which is a posting. The
 * "x402" of §5.1 is therefore the gate (a credential or a payment, otherwise the
 * price), and settlement sits between the prompt gate and the charge.
 * `create.test.ts` pins this order.
 *
 * ## Why the charge happens before the work
 *
 * `openapi.yaml`: "Charging before the work is what lets the price on the button be the
 * price paid." In return, the reversal is automatic and unconditional.
 * `markTerminalFailure` in `db.ts` is the only writer of `failed` and `blocked`, and it
 * sets `refunded_uc = charged_uc` in the statement. The `out_failed_is_free` constraint
 * refuses the row if this module is bypassed.
 *
 * ## What this module does not do
 *
 * It does not classify content. `GATES.md` G-3: "`src/outputs/**` and `src/mcp/**`
 * contain no classification logic of their own". It calls `screenPrompt` and
 * `screenResult` and branches only on `outcome.deliverable`, because `escalate` and
 * `error` are also refusals and a caller switching on `decision` could omit one. The
 * screening calls have no trusted caller, no skip on retry, no skip when the provider
 * is slow, and no branch on credential type. `gates.test.ts` asserts this against the
 * source.
 */

import { authenticate, type Credential } from '../auth/sessions.ts';
import { errors } from '../api/errors.ts';
import type { RequestContext, Reply } from '../api/http.ts';
import { inTransaction, newId } from '../ledger/index.ts';
import { transaction } from '../ledger/db.ts';
import {
  providerCostFor,
  quoteFor,
  requireModel,
  unitCountFor,
  type ModelRecord,
} from '../models/index.ts';
import { digestIp } from '../safety/incidents.ts';
import type { ScreeningOutcome } from '../safety/screening/pipeline.ts';
import type { Subject } from '../safety/ratelimit/limiter.ts';
import { RETENTION_HOURS, type OutputsContext } from './context.ts';
import {
  enqueueOutputEvent,
  insertQuoted,
  lockOutput,
  markQueued,
  markReady,
  markRunning,
  markScreening,
  markTerminalFailure,
  type OutputRecord,
} from './db.ts';
import { assertParams } from './params.ts';
import { ProviderUnreachable, type ModelProvider } from './ports.ts';
import { promptDigest, storageKeyFor } from './store.ts';
import { outputView } from './views.ts';
import { idempotent } from '../api/idempotent.ts';
import { throughX402, type OutputQuote, type X402Port } from './x402.ts';

/** `openapi.yaml` `PaymentRequirement.resource`, and `x402_payments.resource`. */
export const OUTPUT_RESOURCE = '/v1/outputs';

/** The header a client answers a challenge with. */
export const PAYMENT_HEADER = 'x-payment';

export type CreateOutputBody = {
  readonly model: unknown;
  readonly prompt: unknown;
  readonly unit_count?: unknown;
  readonly params?: unknown;
  readonly max_price_uc?: unknown;
};

/**
 * Who is asking.
 *
 * A caller is either a credential or a payment, never both. See `resolveCaller`.
 */
type Caller =
  | { readonly kind: 'credential'; readonly credential: Credential }
  | { readonly kind: 'payment'; readonly header: string };

/* ------------------------------------------------------------------ the handler */

/**
 * The idempotency scope, carried on `params` so that the API middleware can read it.
 *
 * `spec/ledger.md` §6.1 scopes a key to the wallet. The credential resolves the wallet
 * inside this handler, so the handler passes it on rather than have the middleware
 * resolve it a second time.
 */
export const SCOPE_PARAM = '__idempotency_scope';

export function createOutputHandler(ctx: OutputsContext): (context: RequestContext) => Promise<Reply> {
  /* The idempotency middleware is applied to the credentialed continuation, not to the
   * whole handler. `spec/errors.md` §5.1: "On `POST /v1/outputs` the x402 challenge
   * comes before the idempotency check. A caller with no credential and no payment gets
   * `402 payment_required` with the price, not `400 idempotency_key_required`." A
   * wrapper around the whole handler would check the header first. */
  const withIdempotency = idempotent(ctx.pool, (context) => {
    const scope = context.params[SCOPE_PARAM];
    if (scope === undefined || scope === '') {
      // Unreachable: the scope is set immediately before the wrapper is applied.
      throw errors.internal_error('Something went wrong on our side.');
    }
    return scope;
  });

  return async (context: RequestContext): Promise<Reply> => {
    /* ── 1. The IP limit, before any credential.
     *
     * `policy.md` §5.3: "1 before 3. The 402 challenge is free to request and requires a
     * quote to produce. An unauthenticated caller who can request unlimited challenges
     * has an unmetered quote-generation endpoint." */
    const ipDigest = context.ip === undefined ? null : await digestIp(context.ip, ctx.ipSalt);
    requireWithinLimit(ctx, subjectOf({ ipDigest }), ['ip']);

    // ── 2. The credential, or the payment, or neither.
    const caller = await resolveCaller(ctx, context);
    const x402 = ctx.x402;

    /* ── 3. Neither a credential nor a payment: the price.
     *
     * This is the only place the body is read before the idempotency key. A challenge
     * quotes a price, and the price is `price_uc_per_unit × unit_count` for the model
     * the caller asked for, so the body must be read to produce it. On every other
     * path the key is checked first, below. */
    if (caller === null) {
      if (x402 === null) {
        /* No x402 configured. The endpoint is still not open: "the empty security
         * requirement means x402, not anonymous", so with nowhere to pay the answer is
         * 401. `open-endpoint.test.ts` probes this configuration too. */
        throw errors.unauthenticated('This endpoint needs a credential.', {
          details: { credentials: ['session', 'api_key'] },
        });
      }
      requireWithinLimit(ctx, subjectOf({ ipDigest }), ['x402_challenge']);
      const priced = await priceRequest(ctx, context);
      throw x402.challengeFor(quoteOf(priced.model, priced.quoteUc));
    }

    /* ── 4/5. On the x402 path the authorisation is validated, the payer screened and
     * the payment settled by one call into `X402Port`, at step 11. `policy.md` §5.2
     * requires that the screen own the settlement. */

    if (caller.kind === 'payment') {
      /* ── 8. No `Idempotency-Key` on this path.
       *
       * The HTTP claim is scoped to `(wallet, method, path)`, and an x402 payer has no
       * wallet until settlement creates one. A claim scoped to "anonymous" would put
       * unrelated payers in one key space, where one payer's key could replay
       * another's response. The payment is the single-use token instead:
       * `x402_payments` has a unique index on the nonce, and a replay is
       * `payment_already_used`. `spec/errors.md` §5 applies the same reasoning to
       * `POST /v1/auth/verify`: "the nonce *is* the single-use token … stronger
       * protection than a key the client chooses". The contract marks the header
       * `required: true` for the operation as a whole and does not describe this
       * path. */
      return runCreate(ctx, context, { caller, ipDigest, x402 });
    }

    /* ── 6/7. The frozen and sanctioned checks, and the identified rate limits.
     *
     * `charge()` also refuses a frozen or sanctioned wallet inside its own transaction
     * (step 5 of `spec/ledger.md` §7.1). Checking here refuses before the prompt gate
     * spends a vendor call on a wallet that cannot buy anything. */
    assertWalletUsable(caller.credential);
    requireWithinLimit(
      ctx,
      subjectOf({
        ipDigest,
        walletId: caller.credential.walletId,
        apiKeyId: caller.credential.type === 'api_key' ? caller.credential.apiKeyId : null,
      }),
      ['api_key', 'wallet'],
    );

    // ── 8. The key, then 9 onwards inside the claim.
    const scoped: RequestContext = {
      ...context,
      params: { ...context.params, [SCOPE_PARAM]: caller.credential.walletId },
    };
    return withIdempotency((inner) => runCreate(ctx, inner, { caller, ipDigest, x402 }))(scoped);
  };
}

/**
 * Steps 9 to 15: everything after the key.
 *
 * Shared by both paths, so there is one body reader, one registry lookup, one prompt
 * gate and one charge, whoever is paying. `GATES.md` G-3 forbids a branch on credential
 * type in the screening decision, and a single copy of the sequence leaves nowhere to
 * put one.
 */
async function runCreate(
  ctx: OutputsContext,
  context: RequestContext,
  args: {
    caller: Caller;
    ipDigest: string | null;
    x402: X402Port | null;
  },
): Promise<Reply> {
  const { caller, ipDigest, x402 } = args;

  // ── 9. The body, then the model registry.
  const priced = await priceRequest(ctx, context);
  const { model, prompt, params, unitCount, quoteUc } = priced;

  const walletId = caller.kind === 'credential' ? caller.credential.walletId : null;
  const apiKeyId =
    caller.kind === 'credential' && caller.credential.type === 'api_key'
      ? caller.credential.apiKeyId
      : null;

  // ── 10. The prompt gate. Runs before any money moves, on every path.
  const promptOutcome = await ctx.screener.screenPrompt(
    { gate: 'prompt', modality: model.kind, text: prompt, params },
    { walletId, outputId: null, promptDigest: promptDigest(prompt) },
  );
  if (!promptOutcome.deliverable) {
    /* Zero postings: nothing settled, nothing charged, and no `outputs` row, since a
     * row would record a quote nobody can be charged for. `GATES.md` G-24 asks for
     * the test; `create.test.ts` counts the postings. */
    throw errors.prompt_rejected('That prompt is not something we will make.', {
      details: categoryDetail(promptOutcome),
    });
  }

  // ── 11. Settle the payment, on the x402 path only.
  const settlement =
    caller.kind === 'payment'
      ? await throughX402(() => {
          if (x402 === null) {
            /* An `X-Payment` header on a deployment that cannot settle one. Refused as
             * a payment problem rather than a 500, and nothing has been relayed. */
            throw errors.payment_invalid('This deployment does not take payments.', {
              details: { reason: 'x402_not_configured' },
            });
          }
          return x402.settle({ header: caller.header, quote: quoteOf(model, quoteUc) });
        })
      : null;

  if (settlement !== null) {
    /* `GATES.md` G-16: credit the challenge budget back once the payment has settled.
     * Otherwise the challenge limit becomes the real ceiling on paid x402 throughput,
     * which throttles the paying customer rather than the attacker
     * (`ratelimit/README.md` §2). */
    ctx.limiter.credit(subjectOf({ ipDigest }), 'x402_challenge');
    requireWithinLimit(
      ctx,
      subjectOf({ ipDigest, x402Payer: settlement.payerAddress }),
      ['x402_payer'],
    );
  }

  const chargeWalletId = settlement === null ? walletId : settlement.walletId;
  if (chargeWalletId === null) {
    // Unreachable: `caller` is a credential (so `walletId` is set) or a payment (so
    // `settlement` is). Narrowed rather than asserted with `!`, which nothing would
    // check.
    throw errors.unauthenticated('This endpoint needs a credential.', {
      details: { credentials: ['session', 'api_key', 'x402'] },
    });
  }

  // ── 12. The row and the charge, in one transaction.
  const created = await insertAndCharge(ctx, {
    model,
    prompt,
    params,
    unitCount,
    quoteUc,
    walletId: chargeWalletId,
    apiKeyId,
    promptOutcome,
    source: settlement === null ? 'balance' : 'x402',
    x402PaymentId: settlement?.paymentId ?? null,
    nowIso: context.nowIso,
  });

  // ── 13/14/15. Generate, screen the result, deliver.
  const finished = await runAndDeliver(ctx, {
    outputId: created.outputId,
    model,
    prompt,
    params,
    unitCount,
    walletId: chargeWalletId,
  });

  return {
    status: 201,
    body: outputView(finished, model),
    headers: { location: `${OUTPUT_RESOURCE}/${finished.id}` },
  };
}

/**
 * The body, the registry, and the price. Step 9, and the quote a challenge needs.
 *
 * Called from both the challenge path and the create path, so the price in a `402` and
 * the price charged on the retry come from the same code. The settlement module
 * likewise checks the retry against a freshly computed quote, not a remembered one.
 */
async function priceRequest(
  ctx: OutputsContext,
  context: RequestContext,
): Promise<{
  model: ModelRecord;
  prompt: string;
  params: Record<string, unknown>;
  unitCount: number;
  quoteUc: number;
}> {
  const body = objectBody(context);
  const model = await requireModel(ctx.registry, body.model);
  const prompt = requirePrompt(body.prompt, model);
  const unitCount = unitCountFor(model, {
    requested: body.unit_count === undefined ? undefined : asCount(body.unit_count),
    prompt,
  });
  const params = asParams(body.params);
  assertParams(params, model.paramsSchema);
  const quoteUc = quoteFor(model, unitCount);
  assertWithinCeiling(quoteUc, body.max_price_uc);
  return { model, prompt, params, unitCount, quoteUc };
}

/* ------------------------------------------------------- credential resolution */

/**
 * Step 2, and the part of step 4 that must happen before a price is quoted.
 *
 * Returns `null` for "no credential and no payment", which is the challenge case. A
 * request carrying both a credential and an `X-Payment` header is refused. Choosing
 * one silently would decide which party pays, and either choice can be wrong: charging
 * the account holder for a payment they also signed, or relaying a transfer for a
 * caller who has a balance.
 */
async function resolveCaller(
  ctx: OutputsContext,
  context: RequestContext,
): Promise<Caller | null> {
  const token = bearer(context);
  const payment = firstHeader(context.headers[PAYMENT_HEADER]);
  const hasPayment = payment !== undefined && payment !== '';

  if (token !== undefined && hasPayment) {
    throw errors.payment_invalid('Send a credential or a payment, not both.', {
      details: { reason: 'credential_and_payment' },
    });
  }
  if (token !== undefined) {
    // Throws 401 for an empty, junk or unknown token. The presence of an
    // `Authorization` header is not a credential; the token must resolve.
    const credential = await authenticate(ctx.pool, { token, nowIso: context.nowIso });
    return { kind: 'credential', credential };
  }
  if (hasPayment) return { kind: 'payment', header: payment };
  return null;
}

/**
 * An `Authorization: Bearer <token>` token, or undefined.
 *
 * `Bearer ` with nothing after it, `Bearer null` and `Bearer undefined` are present
 * but are not credentials. They are returned as the literal strings they are, so that
 * `authenticate` refuses them. Treating them as "no credential" would send a caller
 * who believes they are authenticated to the x402 challenge, and treating the header's
 * presence as authentication is the defect that check 5 of the open-endpoint probe
 * looks for.
 */
function bearer(context: RequestContext): string | undefined {
  const header = firstHeader(context.headers['authorization']);
  if (header === undefined) return undefined;
  const trimmed = header.trim();
  if (trimmed === '') return undefined;
  const match = /^Bearer\s+(.*)$/i.exec(trimmed);
  return match === null ? trimmed : match[1]!.trim();
}

function assertWalletUsable(credential: Credential): void {
  if (credential.wallet.status === 'frozen') {
    throw errors.wallet_frozen('This wallet is frozen.', {
      details: { frozen_at: credential.wallet.frozenAt, contact: 'abuse@watt.run' },
    });
  }
  if (credential.wallet.sanctionsStatus === 'blocked') {
    throw errors.wallet_sanctioned('We cannot process this.');
  }
  if (credential.type === 'api_key') {
    // `api_keys.scopes`: the route needs `outputs:write`.
    if (!credential.scopes.includes('outputs:write')) {
      throw errors.api_key_scope_insufficient('This key cannot make outputs.', {
        details: { required_scope: 'outputs:write', granted_scopes: credential.scopes },
      });
    }
  }
}

/* --------------------------------------------------------------- body readers */

function objectBody(context: RequestContext): CreateOutputBody {
  const body = context.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw errors.bad_request('This endpoint takes a JSON object.');
  }
  return body as CreateOutputBody;
}

/**
 * `prompt_empty` and `prompt_too_long`, in that order.
 *
 * The length is measured in characters against `models.max_prompt_chars`, which is what
 * `spec/errors.md` §8 reports: `{ max_chars, chars }`. A whitespace-only prompt is
 * `prompt_empty`, the specific code §8 defines, rather than a generic `too_short`.
 */
function requirePrompt(value: unknown, model: ModelRecord): string {
  if (typeof value !== 'string') {
    throw errors.validation_failed('prompt: a prompt is required.', {
      details: { fields: [{ path: 'prompt', code: 'required', message: 'a prompt is required' }] },
    });
  }
  if (value.trim() === '') {
    throw errors.prompt_empty('Say what you would like made.');
  }
  if (value.length > model.maxPromptChars) {
    throw errors.prompt_too_long('That prompt is longer than this model takes.', {
      details: { max_chars: model.maxPromptChars, chars: value.length },
    });
  }
  return value;
}

function asCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    // Unreachable through the HTTP edge: `assertIntegerFields` checks `unit_count`
    // before any handler runs. Kept so that this function does not depend on its caller.
    throw errors.validation_failed('unit_count: must be a whole number.', {
      details: {
        fields: [{ path: 'unit_count', code: 'not_an_integer', message: 'must be a whole number' }],
      },
    });
  }
  return value;
}

function asParams(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw errors.output_params_invalid('params: must be an object.', {
      details: { fields: [{ path: 'params', code: 'wrong_type', message: 'must be an object' }] },
    });
  }
  return { ...(value as Record<string, unknown>) };
}

/**
 * `max_price_uc`: the caller's ceiling.
 *
 * `openapi.yaml`: "If the quote exceeds it, the request fails with `validation_failed`
 * and field code `above_maximum` on `max_price_uc`, and **nothing is charged** — the
 * check runs before `charge()`." It also runs before the prompt gate, so a refusal on
 * price does not spend a vendor call.
 *
 * ## Why comparing the quote is also correct on the x402 path
 *
 * The ceiling is compared against `quoteUc`, the price just computed, not against the
 * amount an x402 payer signed into their EIP-3009 authorisation. That is safe because
 * the two cannot differ. `settleX402Payment` passes `quoteBaseUnits(quoteUc, 'USDG')`
 * as `expected.value`, and `src/chain/eip3009.ts` refuses the authorisation unless
 * `BigInt(authorization.value) === BigInt(expected.value)`: equality, not "covers at
 * least". USDG has six decimals and a whole unit is 1_000_000 uc, so one base unit is
 * exactly one micro-credit and one signed `value` corresponds to exactly one
 * `quote_uc`. A quote above what the payer signed is `payment_invalid` /
 * `amount_mismatch`, with nothing relayed and nothing credited. No payer is settled
 * for more than they agreed to, and bounding the quote bounds the signature.
 *
 * The invariant spans this quote, the settlement module and the EIP-3009 verifier.
 * `ceiling.test.ts` pins it from both directions and asserts that `runCreate` hands
 * `x402.settle` the same `quoteUc` this function saw. Recomputing the price for
 * settlement, or relaxing the equality to a bound, fails there.
 */
function assertWithinCeiling(quoteUc: number, ceiling: unknown): void {
  if (ceiling === undefined || ceiling === null) return;
  if (typeof ceiling !== 'number' || !Number.isInteger(ceiling)) {
    throw errors.validation_failed('max_price_uc: must be a whole number of micro-credits.', {
      details: {
        fields: [
          { path: 'max_price_uc', code: 'not_an_integer', message: 'must be a whole number' },
        ],
      },
    });
  }
  if (quoteUc > ceiling) {
    throw errors.validation_failed('max_price_uc: this output costs more than your ceiling.', {
      details: {
        fields: [
          {
            path: 'max_price_uc',
            code: 'above_maximum',
            message: 'this output costs more than your ceiling',
            max: ceiling,
            quote_uc: quoteUc,
          },
        ],
      },
    });
  }
}

/* ------------------------------------------------------------- rate limiting */

function subjectOf(args: {
  ipDigest?: string | null;
  walletId?: string | null;
  apiKeyId?: string | null;
  x402Payer?: string | null;
}): Subject {
  return {
    routeClass: 'generate',
    walletId: args.walletId ?? null,
    apiKeyId: args.apiKeyId ?? null,
    ipDigest: args.ipDigest ?? null,
    x402Payer: args.x402Payer ?? null,
  };
}

function requireWithinLimit(
  ctx: OutputsContext,
  subject: Subject,
  dimensions: readonly ('ip' | 'wallet' | 'api_key' | 'x402_payer' | 'x402_challenge')[],
): void {
  const decision = ctx.limiter.check(subject, dimensions);
  if (!decision.allowed) {
    /* Built through `errors.rate_limited` rather than the API's typed `rateLimited()`
     * helper, whose `scope` is typed `'wallet' | 'api_key' | 'ip' | 'x402_payer'` and
     * cannot express `x402_challenge`, the dimension `policy.md` §6.2 calls the only
     * ceiling in front of the unauthenticated quote endpoint. `spec/errors.md` §10
     * does not enumerate the scopes, so the taxonomy permits it. The limiter's own
     * dimension name is passed through so that the error says which limit bound. */
    throw errors.rate_limited('Too many requests. Slow down and retry.', {
      details: { ...decision.details },
      retryAfterSeconds: decision.details.retry_after_seconds,
    });
  }
}

/* ------------------------------------------------------- the row and the charge */

async function insertAndCharge(
  ctx: OutputsContext,
  args: {
    model: ModelRecord;
    prompt: string;
    params: Record<string, unknown>;
    unitCount: number;
    quoteUc: number;
    walletId: string;
    apiKeyId: string | null;
    promptOutcome: ScreeningOutcome;
    source: 'balance' | 'x402';
    x402PaymentId: string | null;
    nowIso: string;
  },
): Promise<{ outputId: string }> {
  const outputId = newId('output');
  const expiresAt = new Date(
    Date.parse(args.nowIso) + (ctx.retentionHours ?? RETENTION_HOURS) * 3_600_000,
  ).toISOString();
  const providerCostUc = providerCostFor(args.model, args.unitCount);

  /* One transaction, so a refused charge takes the row with it. `spec/ledger.md` §7.3
   * step 5: "the `outputs` row is rolled back with it. There is no orphaned 'quoted'
   * row for a charge that never happened." `inTransaction.charge` is used rather than
   * `charge` because the caller owns the transaction. */
  await transaction(ctx.pool, async (tx) => {
    await insertQuoted(tx, {
      id: outputId,
      walletId: args.walletId,
      apiKeyId: args.apiKeyId,
      modelId: args.model.id,
      kind: args.model.kind,
      unitCount: args.unitCount,
      quotedUc: args.quoteUc,
      promptDigest: promptDigest(args.prompt),
      promptChars: args.prompt.length,
      prompt: args.prompt,
      params: args.params,
      screeningState: args.promptOutcome.screeningState,
      screeningAt: args.nowIso,
      screeningDetail: args.promptOutcome.detail,
      source: args.source,
      x402PaymentId: args.x402PaymentId,
      createdAt: args.nowIso,
      expiresAt,
    });

    const charged = await inTransaction.charge(tx, {
      // §6.5 fixes the key for every internal caller. This is the one for outputs.
      idempotencyKey: `output:${outputId}`,
      walletId: args.walletId,
      apiKeyId: args.apiKeyId,
      kind: 'output',
      amountUc: args.quoteUc,
      providerCostUc,
      providerId: args.model.providerId,
      costBasis: {
        unit: 'output',
        price_uc_per_unit: args.model.priceUcPerUnit,
        unit_count: args.unitCount,
      },
      providerCostBasis: 'estimated',
      ref: { type: 'output', id: outputId },
      receiptWhat: args.model.displayName,
      receiptWindow: { from: args.nowIso, to: args.nowIso },
      productLine: 'output',
      source: args.source === 'x402' ? 'x402' : 'balance',
      bookingId: null,
      occurredAt: args.nowIso,
    });

    await markQueued(tx, {
      outputId,
      chargedUc: charged.chargedUc,
      providerCostUc,
      ledgerEntryId: charged.entryId,
      receiptId: charged.receiptId,
      startedAt: args.nowIso,
    });
  });

  return { outputId };
}

/* ----------------------------------------------- generation, screening, delivery */

async function runAndDeliver(
  ctx: OutputsContext,
  args: {
    outputId: string;
    model: ModelRecord;
    prompt: string;
    params: Record<string, unknown>;
    unitCount: number;
    walletId: string;
  },
): Promise<OutputRecord> {
  const startedIso = ctx.clock.nowIso();
  await transaction(ctx.pool, (tx) => markRunning(tx, { outputId: args.outputId, at: startedIso }));

  let result: Awaited<ReturnType<ModelProvider['generate']>>;
  try {
    result = await callProvider(ctx, args);
  } catch (error: unknown) {
    if (error instanceof ProviderUnreachable) {
      /* `model_unavailable` is 503 with Ledger none, but the charge has already
       * happened, so "none" would be false. The charge is reversed and the code becomes
       * `output_failed`, which tells a charged caller what happened to their money.
       * The provider cost stays at the estimate already recorded. */
      const failed = await failOutput(ctx, {
        outputId: args.outputId,
        walletId: args.walletId,
        model: args.model,
        state: 'failed',
        failureCode: 'output_failed',
        reason: error.message,
        providerCostUc: null,
        screening: null,
      });
      throw errors.output_failed('That output did not come out. You have not been charged.', {
        details: {
          output_id: failed.id,
          refunded_uc: failed.refundedUc,
          refund_entry_id: failed.refundEntryId,
        },
      });
    }
    throw error;
  }

  if (result.kind === 'failed') {
    const failed = await failOutput(ctx, {
      outputId: args.outputId,
      walletId: args.walletId,
      model: args.model,
      state: 'failed',
      failureCode: 'output_failed',
      reason: result.reason,
      providerCostUc: result.providerCostUc,
      screening: null,
    });
    throw errors.output_failed('That output did not come out. You have not been charged.', {
      details: {
        output_id: failed.id,
        refunded_uc: failed.refundedUc,
        refund_entry_id: failed.refundEntryId,
      },
    });
  }

  // ── 14. The result gate. Unconditional.
  const screeningIso = ctx.clock.nowIso();
  await transaction(ctx.pool, (tx) =>
    markScreening(tx, { outputId: args.outputId, at: screeningIso }),
  );
  const outcome = await ctx.screener.screenResult(
    {
      gate: 'result',
      modality: args.model.kind,
      contentType: result.artefact.contentType,
      bytes: result.artefact.bytes,
      durationMs: result.artefact.durationMs,
      sampledFrames: result.artefact.sampledFrames,
    },
    {
      walletId: args.walletId,
      outputId: args.outputId,
      promptDigest: promptDigest(args.prompt),
    },
  );

  if (!outcome.deliverable) {
    /* `policy.md` §4.1: a Tier 1 hit is preserved rather than destroyed. The bytes are
     * handed to the quarantine store before the refusal is returned, so a crash between
     * the two leaves the material preserved. The safety module orders the incident
     * write the same way. */
    if (outcome.legalHold) {
      await ctx.quarantine.preserve({
        outputId: args.outputId,
        walletId: args.walletId,
        incidentId: outcome.incidentId,
        promptDigest: promptDigest(args.prompt),
        prompt: args.prompt,
        contentType: result.artefact.contentType,
        bytes: result.artefact.bytes,
        screeningDetail: outcome.detail,
        preservedAt: screeningIso,
      });
    }
    const blocked = await failOutput(ctx, {
      outputId: args.outputId,
      walletId: args.walletId,
      model: args.model,
      state: 'blocked',
      failureCode: 'output_blocked',
      reason: 'result screening refused delivery',
      providerCostUc: result.providerCostUc,
      screening: outcome,
    });
    throw errors.output_blocked('We will not deliver that. You have not been charged.', {
      details: {
        output_id: blocked.id,
        ...categoryDetail(outcome),
        charged_uc: blocked.chargedUc - blocked.refundedUc,
        refunded_uc: blocked.refundedUc,
      },
    });
  }

  // ── 15. Store the bytes and deliver. The only writer of `ready`.
  const storageKey = storageKeyFor(args.outputId);
  await ctx.store.put(storageKey, result.artefact.bytes, result.artefact.contentType);
  const completedIso = ctx.clock.nowIso();

  const ready = await transaction(ctx.pool, async (tx) => {
    await markReady(tx, {
      outputId: args.outputId,
      storageKey,
      contentType: result.artefact.contentType,
      bytes: result.artefact.bytes.byteLength,
      width: result.artefact.width,
      height: result.artefact.height,
      durationMs: result.artefact.durationMs,
      providerCostUc: result.providerCostUc,
      screeningAt: screeningIso,
      screeningDetail: outcome.detail,
      completedAt: completedIso,
    });
    const row = await lockOutput(tx, args.outputId);
    if (row === null) throw new Error(`output ${args.outputId} vanished before delivery`);
    await enqueueOutputEvent(tx, {
      name: 'output.ready',
      walletId: args.walletId,
      outputId: args.outputId,
      occurredAt: completedIso,
      payload: {
        output_id: row.id,
        model_slug: args.model.slug,
        kind: row.kind,
        unit_count: row.unitCount,
        charged_uc: row.chargedUc,
        provider_cost_uc: row.providerCostUc,
        content_type: row.contentType,
        bytes: row.bytes,
        width: row.width,
        height: row.height,
        duration_ms: row.durationMs,
        expires_at: row.expiresAt,
        receipt_id: row.receiptId,
      },
    });
    return row;
  });

  return ready;
}

/** Runs the provider under the configured timeout. A timeout is `output_failed`. */
async function callProvider(
  ctx: OutputsContext,
  args: {
    outputId: string;
    model: ModelRecord;
    prompt: string;
    params: Record<string, unknown>;
    unitCount: number;
  },
): Promise<Awaited<ReturnType<ModelProvider['generate']>>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ctx.generationTimeoutMs);
  try {
    return await Promise.race([
      ctx.provider.generate(
        {
          model: args.model,
          prompt: args.prompt,
          params: args.params,
          unitCount: args.unitCount,
          outputId: args.outputId,
        },
        controller.signal,
      ),
      new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => {
          reject(
            new ProviderUnreachable(
              ctx.provider.slug,
              `the provider did not answer within ${String(ctx.generationTimeoutMs)} ms`,
            ),
          );
        });
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The refund, and the only way to a terminal failure.
 *
 * Unconditional. No argument turns the refund off, and there is no branch on the
 * credential type or the source. An x402 payer's refund lands on their `x402_payer`
 * wallet, where `spec/data-model.md` §2.1 makes it spendable by their next call and
 * claimable by signing in. `policy.md` §5.1: "a blocked output does not forfeit the
 * payment. We refuse to deliver; we do not keep the money."
 *
 * The amount comes from the locked row, not from a caller, and `markTerminalFailure`
 * writes `refunded_uc = charged_uc` in the statement. The `out_failed_is_free`
 * constraint is the backstop under both.
 */
async function failOutput(
  ctx: OutputsContext,
  args: {
    outputId: string;
    walletId: string;
    model: ModelRecord;
    state: 'failed' | 'blocked';
    failureCode: 'output_failed' | 'output_blocked';
    reason: string;
    providerCostUc: number | null;
    screening: ScreeningOutcome | null;
  },
): Promise<OutputRecord> {
  const occurredAt = ctx.clock.nowIso();

  return transaction(ctx.pool, async (tx) => {
    const row = await lockOutput(tx, args.outputId);
    if (row === null) throw new Error(`output ${args.outputId} vanished before its refund`);

    const refund = await inTransaction.refund(tx, {
      // §6.5: `output-refund:<output_id>`.
      idempotencyKey: `output-refund:${args.outputId}`,
      walletId: args.walletId,
      kind: args.state === 'blocked' ? 'output_blocked' : 'output_failed',
      amountUc: row.chargedUc,
      chargeEntryId: row.ledgerEntryId,
      /* Zero. Per §8 the provider cost entry stays: a refunded output has negative
       * margin, and the public books publish it. */
      providerCostReversalUc: 0,
      ref: { type: 'output', id: args.outputId },
      receiptWhat: args.model.displayName,
      receiptWindow: { from: row.createdAt, to: occurredAt },
      productLine: 'output',
      actor: null,
      occurredAt,
    });

    const updated = await markTerminalFailure(tx, {
      outputId: args.outputId,
      state: args.state,
      failureCode: args.failureCode,
      refundEntryId: refund.entryId,
      providerCostUc: args.providerCostUc ?? row.providerCostUc,
      screeningState: args.screening === null ? row.screeningState : args.screening.screeningState,
      screeningAt: args.screening === null ? null : occurredAt,
      screeningDetail: args.screening === null ? null : withLegalHold(args.screening),
      completedAt: occurredAt,
    });

    await enqueueOutputEvent(tx, {
      name: args.state === 'blocked' ? 'output.blocked' : 'output.failed',
      walletId: args.walletId,
      outputId: args.outputId,
      occurredAt,
      payload:
        args.state === 'blocked'
          ? {
              output_id: updated.id,
              model_slug: args.model.slug,
              category: worstCategory(args.screening),
              charged_uc: updated.chargedUc,
              refunded_uc: updated.refundedUc,
              refund_entry_id: refund.entryId,
              incident_id: args.screening?.incidentId ?? null,
            }
          : {
              output_id: updated.id,
              model_slug: args.model.slug,
              failure_code: args.failureCode,
              charged_uc: updated.chargedUc,
              refunded_uc: updated.refundedUc,
              refund_entry_id: refund.entryId,
              provider_cost_uc: updated.providerCostUc,
            },
    });

    return updated;
  });
}

/**
 * The legal-hold marker, written into `screening_detail`.
 *
 * `GATES.md` G-1 asks for "a `legal_hold` column, **or an equivalent**".
 * `spec/data-model.md` §6.2 defines no such column, so this is the equivalent: a key
 * the sweep reads, in a `jsonb` column this module already writes. A real column
 * would be stronger, since it would be indexable and could not be overwritten by a
 * later `screening_detail` write.
 */
function withLegalHold(outcome: ScreeningOutcome): Record<string, unknown> {
  return outcome.legalHold ? { ...outcome.detail, legal_hold: true } : { ...outcome.detail };
}

/** The screening category to report. `spec/errors.md` §8: `{ category }`. */
function categoryDetail(outcome: ScreeningOutcome): Record<string, unknown> {
  const category = worstCategory(outcome);
  return category === null ? {} : { category };
}

function worstCategory(outcome: ScreeningOutcome | null): string | null {
  if (outcome === null) return null;
  const worst = [...outcome.hits].toSorted(
    (a, b) => a.tier - b.tier || b.score - a.score,
  )[0];
  return worst?.id ?? null;
}

function quoteOf(model: ModelRecord, quoteUc: number): OutputQuote {
  return { quoteUc, description: model.displayName, resource: OUTPUT_RESOURCE };
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
