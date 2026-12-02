/**
 * The routes of the API core, from `spec/openapi.yaml`. Every route here serves a
 * declared operation; a route the contract does not declare is not added.
 *
 * | Route | Operation |
 * |---|---|
 * | `GET /v1/health` | `getHealth` |
 * | `POST /v1/auth/nonce` | `createAuthNonce` |
 * | `POST /v1/auth/verify` | `verifyAuthSignature` |
 * | `POST /v1/auth/logout` | `logout` |
 * | `GET /v1/me` | `getMe` |
 * | `GET /v1/balance` | `getBalance` |
 * | `GET /v1/ledger` | `listLedgerEntries` |
 * | `GET|POST /v1/keys` | `listApiKeys`, `createApiKey` |
 * | `GET|PATCH|DELETE /v1/keys/{key_id}` | `getApiKey`, `updateApiKey`, `deleteApiKey` |
 * | `POST /v1/keys/{key_id}/disable` | `disableApiKey` — the kill switch |
 * | `POST /v1/keys/{key_id}/enable` | `enableApiKey` |
 * | `GET /v1/keys/{key_id}/usage` | `getApiKeyUsage` |
 * | `GET /v1/receipts` | `listReceipts` |
 * | `GET /v1/receipts/{receipt_id}` | `getReceipt` |
 *
 * The machine, output, settlement and host operations have their own handlers in their
 * own modules and are mounted below. `coverage.test.ts` compares the contract's
 * operations with the route table and prints the totals.
 */

import { signInDomainFrom } from '../auth/message.ts';
import { transaction, type Pool } from '../ledger/db.ts';
import { balanceOf, clampLimit, listEntries, listReceipts, receiptOf } from '../ledger/read.ts';
import {
  authenticate,
  issueNonce,
  requireScope,
  type ApiKeyScope,
  requireSession,
  revokeSession,
  verifyAndSignIn,
  type AuthConfig,
  type Credential,
} from '../auth/sessions.ts';
import {
  apiKeyUsage,
  createApiKey,
  deleteApiKey,
  getApiKey,
  listApiKeys,
  setApiKeyEnabled,
  updateApiKey,
} from '../auth/keys.ts';
import { errors, fieldInvalid } from './errors.ts';
import { callerOf, settlementReads } from './settlement.ts';
import {
  createTransferIntent,
  submitTransferDeposit,
  type TransferTopups,
} from '../payments/transfer-topups.ts';
import { getPayoutHandler, listPayoutsHandler } from '../payments/payouts.ts';
import { getTopupIntentHandler } from '../payments/topups.ts';
import { buildOutputRoutes } from '../outputs/routes.ts';
import type { DemoCreditGrant } from './demo-credit.ts';
import { outputsContext } from '../outputs/wiring.ts';
import type { OutputsContext } from '../outputs/context.ts';
import { computeContext, type ComputeContext } from '../compute/context.ts';
import { buildComputeRoutes } from '../compute/routes.ts';
import { marketplaceContext, type MarketplaceContext } from '../marketplace/context.ts';
import { buildMarketplaceRoutes } from '../marketplace/routes.ts';
import {
  getDepositHandler,
  getReceiptProofHandler,
  getSealHandler,
  listDepositsHandler,
  listSealsHandler,
} from '../payments/receipts-api.ts';
import type { Caller } from '../payments/context.ts';
import type { HandlerResult } from '../payments/idempotency.ts';
import { idempotent } from './idempotent.ts';
import type { Handler, Reply, RequestContext, Route } from './http.ts';

export type RouteOptions = {
  readonly pool: Pool;
  readonly auth: AuthConfig;
  /** Build identifier for `GET /v1/health`. */
  readonly version?: string;
  /**
   * The outputs dependencies. Omitted, `outputsContext` builds the default set, in
   * which the model provider refuses with `dependency_unavailable` because none is
   * included in this tree. See `src/outputs/wiring.ts` for which dependencies are real.
   */
  readonly outputs?: OutputsContext;
  /** Injected so a test can move time; defaults to the wall clock. */
  readonly now?: () => Date;
  /**
   * Promotional credit for a wallet signing in for the first time, on a demo deployment.
   *
   * Omitted everywhere but the demo, and it cannot be requested: see
   * `src/api/demo-credit.ts`. The response is unchanged either way; the balance it
   * credits is read back through `GET /v1/balance` like any other.
   */
  readonly demoCredit?: DemoCreditGrant;
  /**
   * The machine-renting dependencies, composed the same way `outputs` is.
   *
   * Omitted, `computeContext` builds the default set, in which the machine provider
   * and the meter both refuse: the catalog still answers, and renting returns
   * `dependency_unavailable`. That is the state of a deployment with no supplier
   * configured.
   */
  readonly compute?: ComputeContext;
  /**
   * Top-ups by plain USDG transfer, when the deployment can read the chain.
   *
   * Omitted, `POST /v1/topups/intents` and its `/submit` stay unmounted. The console
   * reads the resulting 404 as "deposits open soon", which is better than an intent
   * nobody can complete.
   */
  readonly deposits?: TransferTopups;
  /**
   * Community hosts (`docs/marketplace.md`). Omitted, the host routes are still served,
   * against a context with no sanctions list and no image: becoming a host answers
   * `dependency_unavailable` and no GPU is offered, rather than the routes not existing.
   */
  readonly marketplace?: MarketplaceContext;
};

export function buildRoutes(options: RouteOptions): Route[] {
  const { pool } = options;

  /** Resolves the credential, or throws one of §3's codes. */
  const credentialOf = async (context: RequestContext): Promise<Credential> =>
    authenticate(pool, {
      token: bearer(context),
      nowIso: context.nowIso,
    });

  const withIdempotency = idempotent(pool, (context) => {
    // §6.1: keys are scoped to the wallet and to the credential type. A replay is
    // served before the handler runs, and therefore before `requireSession`. With one
    // shared namespace an API key could present a session's idempotency key on
    // `POST /v1/keys` and be handed the stored response for a key it was never allowed
    // to mint.
    //
    // The cost is that a session and a key retrying the same work with the same
    // idempotency key are treated as two requests, which is the safe reading.
    const resolved = context.params['__wallet_id'];
    const credentialType = context.params['__credential_type'] ?? 'anonymous';
    return resolved === undefined ? 'anonymous' : `${credentialType}:${resolved}`;
  });

  /**
   * Wraps a mutating handler: resolve the credential first so the idempotency scope is
   * the wallet, then apply the middleware.
   */
  const mutating = (
    handler: (context: RequestContext, credential: Credential) => Promise<Reply>,
  ): Handler => async (context) => {
    const credential = await credentialOf(context);
    const scoped: RequestContext = {
      ...context,
      params: {
        ...context.params,
        __wallet_id: credential.walletId,
        __credential_type: credential.type,
      },
    };
    return withIdempotency((inner) => handler(inner, credential))(scoped);
  };

  /** The payments read-side adapters, plus the clock and incident store the proof route needs. */
  const settlement = settlementReads(pool);

  /**
   * Adapts a settlement handler to this router.
   *
   * It makes two translations. The `Caller` is built from the wallet row `authenticate`
   * already resolved rather than re-read, and `address` comes off that row and never
   * from a request body: a payout destination a caller could name is a payout to
   * anywhere. A thrown `SettlementError` is mapped by `toWattError` in `http.ts`, so a
   * seal that does not exist answers 404 rather than 500. `settlement.test.ts` asserts
   * every `SettlementErrorCode` is in `ERROR_SPECS` with the same status.
   */
  const settlementRead =
    (scope: ApiKeyScope, run: (context: RequestContext, caller: Caller) => Promise<HandlerResult>): Handler =>
    async (context) => {
      const credential = await credentialOf(context);
      requireScope(credential, scope);
      return replyOf(await run(context, callerOf(credential)));
    };

  /**
   * The same, for an operation a session alone may call. `requireSession` is the single
   * place that refusal is raised.
   */
  const sessionRead =
    (operation: string, run: (context: RequestContext, caller: Caller) => Promise<HandlerResult>): Handler =>
    async (context) => {
      const session = requireSession(await credentialOf(context), operation);
      return replyOf(await run(context, callerOf(session)));
    };

  /** The same, for an operation `openapi.yaml` declares public. */
  const publicSettlementRead =
    (run: (context: RequestContext) => Promise<HandlerResult>): Handler =>
    async (context) =>
      replyOf(await run(context));

  /**
   * The output routes, composed from `src/outputs/routes.ts` rather than restated, so
   * each route has one definition.
   *
   * The context defaults to `outputsContext`, whose model provider refuses with
   * `dependency_unavailable` because none is wired. A caller passes its own to get a
   * working provider, which is how the fixture-backed tests reach these routes.
   */
  const outputs = buildOutputRoutes(
    options.outputs ??
      outputsContext({
        pool,
        ipSalt: options.auth.ipSalt,
        now: options.now ?? (() => new Date()),
      }),
  );

  /* The machine routes, composed from `src/compute/` in the same way. */
  /**
   * The two writes of a transfer top-up. Session only, through `mutating`, so the
   * idempotency claim is scoped to the credential the same way every other write is: a
   * retried submission reads back the deposit it made rather than making a second.
   */
  const depositRoutes = (deposits: TransferTopups): Route[] => [
    {
      method: 'POST',
      pattern: '/v1/topups/intents',
      handler: mutating(async (context, credential) => {
        const session = requireSession(credential, 'Starting a top-up');
        return replyOf(
          await createTransferIntent(pool, deposits, callerOf(session), objectBody(context), context.nowIso),
        );
      }),
    },
    {
      method: 'POST',
      pattern: '/v1/topups/intents/:intent_id/submit',
      handler: mutating(async (context, credential) => {
        const session = requireSession(credential, 'Submitting a top-up');
        return replyOf(
          await submitTransferDeposit(
            pool,
            deposits,
            callerOf(session),
            pathId(context, 'intent_id'),
            objectBody(context),
            context.nowIso,
          ),
        );
      }),
    },
  ];

  const computeCtx =
    options.compute ??
    computeContext({
      pool,
      ipSalt: options.auth.ipSalt,
      now: options.now ?? (() => new Date()),
    });
  const compute = buildComputeRoutes(computeCtx);

  /* The host's routes share the API's limiter, so a wallet's budget is one budget. */
  const marketplace = buildMarketplaceRoutes(
    options.marketplace ??
      marketplaceContext({ pool, now: options.now ?? (() => new Date()) }),
    { limiter: computeCtx.limiter, ipSalt: options.auth.ipSalt },
  );

  return [
    ...compute,
    ...marketplace,
    ...(options.deposits === undefined ? [] : depositRoutes(options.deposits)),
    ...outputs,
    /* ---- health ---------------------------------------------------------- */
    {
      method: 'GET',
      pattern: '/v1/health',
      handler: (context) => ({
        status: 200,
        body: {
          status: 'ok',
          version: options.version ?? '0.0.0',
          time: context.nowIso,
        },
      }),
    },

    /* ---- auth ------------------------------------------------------------ */
    {
      method: 'POST',
      pattern: '/v1/auth/nonce',
      handler: async (context) => {
        const body = objectBody(context);
        /* The host the page was loaded from, if it is one of ours, so the wallet sees
         * the message name the site it is actually on. See `signInDomainFrom`.
         *
         * `Origin` first: the browser sets it on this POST and it is exactly what a
         * wallet compares the message with, whereas `Host` names this API, which
         * differs once the console and the API live on different hosts. */
        const domain =
          signInDomainFrom(
            [hostOfOrigin(header(context, 'origin')), header(context, 'x-forwarded-host'), header(context, 'host')],
            options.auth.signInDomains ?? [],
          ) ?? options.auth.domain;
        const issued = await issueNonce(pool, {
          address: requiredString(body, 'address'),
          ...(body['chain_id'] === undefined ? {} : { chainId: asInteger(body, 'chain_id') }),
          nowIso: context.nowIso,
          ...(domain === undefined ? {} : { domain }),
        });
        return {
          status: 201,
          body: {
            nonce: issued.nonce,
            statement: issued.statement,
            expires_at: issued.expiresAt,
          },
        };
      },
    },
    {
      method: 'POST',
      pattern: '/v1/auth/verify',
      handler: async (context) => {
        const body = objectBody(context);
        const result = await transaction(pool, (tx) =>
          verifyAndSignIn(tx, {
            nonce: requiredString(body, 'nonce'),
            signature: requiredString(body, 'signature'),
            nowIso: context.nowIso,
            ip: context.ip,
            userAgent: header(context, 'user-agent'),
            config: options.auth,
          }),
        );
        /* After the sign-in transaction commits, never inside it. A grant that fails
         * must not cost the caller their session, and a grant that succeeds must be
         * durable even if the response is lost. The next `GET /v1/balance` reports it. */
        if (options.demoCredit !== undefined) {
          const outcome = await options.demoCredit.forNewWallet(result.wallet.id, context.nowIso);
          if (outcome === 'failed') {
            console.warn(
              JSON.stringify({ level: 'warn', message: 'demo credit failed', wallet_id: result.wallet.id }),
            );
          }
        }
        return {
          status: 201,
          body: {
            session_token: result.sessionToken,
            expires_at: result.expiresAt,
            wallet: walletView(result.wallet),
          },
        };
      },
    },
    {
      method: 'POST',
      pattern: '/v1/auth/logout',
      handler: async (context) => {
        // Resolving the credential first means a bad token is a 401 rather than a silent
        // 204, which is what `openapi.yaml` lists.
        //
        // A valid key is a 403. `logout` is one of the twelve `sessionAuth`-only
        // operations. `revokeSession` matches on `sessions.token_digest` and a key's
        // digest lives in `api_keys`, so without this check a key would receive
        // `204 No Content` for a logout that ended nothing.
        const credential = await credentialOf(context);
        requireSession(credential, 'Signing out');
        const token = bearer(context);
        if (token !== undefined) {
          await revokeSession(pool, { token, nowIso: context.nowIso });
        }
        return { status: 204 };
      },
    },
    {
      method: 'GET',
      pattern: '/v1/me',
      handler: async (context) => {
        const credential = await credentialOf(context);
        return {
          status: 200,
          body: {
            wallet: walletView({
              id: credential.wallet.id,
              address: credential.wallet.address,
              chainId: credential.wallet.chainId,
              status: credential.wallet.status,
              createdAt: credential.wallet.createdAt,
            }),
            credential:
              credential.type === 'session'
                ? { type: 'session', api_key_id: null, scopes: [], daily_cap_uc: null, remaining_today_uc: null }
                : {
                    type: 'api_key',
                    api_key_id: credential.apiKeyId,
                    scopes: credential.scopes,
                    daily_cap_uc: credential.dailyCapUc,
                    remaining_today_uc: credential.remainingTodayUc,
                  },
          },
        };
      },
    },

    /* ---- balance and the ledger ----------------------------------------- */
    {
      method: 'GET',
      pattern: '/v1/balance',
      handler: async (context) => {
        const credential = await credentialOf(context);
        requireScope(credential, 'balance:read');
        const balance = await balanceOf(pool, credential.walletId);
        return {
          status: 200,
          // `version` as the ETag, so a live meter can discard a stale read instead of
          // flickering backwards.
          headers: { etag: `"${balance.version}"` },
          body: {
            balance_uc: balance.balanceUc,
            held_uc: balance.heldUc,
            available_uc: balance.availableUc,
            refundable_uc: balance.refundableUc,
            granted_uc: balance.grantedUc,
            version: balance.version,
            updated_at: balance.updatedAt,
          },
        };
      },
    },
    {
      method: 'GET',
      pattern: '/v1/ledger',
      handler: async (context) => {
        const credential = await credentialOf(context);
        requireScope(credential, 'balance:read');
        const page = await listEntries(pool, {
          walletId: credential.walletId,
          cursor: queryString(context, 'cursor'),
          limit: queryLimit(context),
          from: queryTime(context, 'from'),
          to: queryTime(context, 'to'),
          kind: queryString(context, 'kind'),
          refId: queryString(context, 'ref_id'),
        });
        return {
          status: 200,
          body: {
            data: page.data.map((entry) => ({
              id: entry.id,
              seq: entry.seq,
              kind: entry.kind,
              direction: entry.direction,
              amount_uc: entry.amountUc,
              balance_after_uc: entry.balanceAfterUc,
              product_line: entry.productLine,
              source: entry.source,
              ref: entry.ref,
              receipt_id: entry.receiptId,
              api_key_id: entry.apiKeyId,
              reverses_entry_id: entry.reversesEntryId,
              cost_basis: entry.costBasis,
              occurred_at: entry.occurredAt,
            })),
            page: { next_cursor: page.nextCursor, has_more: page.hasMore },
          },
        };
      },
    },

    /* ---- keys ------------------------------------------------------------ */
    {
      method: 'GET',
      pattern: '/v1/keys',
      handler: async (context) => {
        const credential = await credentialOf(context);
        requireScope(credential, 'keys:read');
        const page = await listApiKeys(pool, {
          walletId: credential.walletId,
          cursor: queryString(context, 'cursor'),
          limit: queryLimit(context) ?? 50,
          nowIso: context.nowIso,
        });
        return {
          status: 200,
          body: { data: page.data, page: { next_cursor: page.nextCursor, has_more: page.hasMore } },
        };
      },
    },
    {
      method: 'POST',
      pattern: '/v1/keys',
      handler: mutating(async (context, credential) => {
        // Session only. A key cannot mint another key.
        const session = requireSession(credential, 'Creating an API key');
        const body = objectBody(context);
        const created = await transaction(pool, (tx) =>
          createApiKey(tx, {
            session,
            label: body['label'],
            scopes: body['scopes'],
            dailyCapUc: body['daily_cap_uc'],
            nowIso: context.nowIso,
            requestId: context.requestId,
          }),
        );
        return {
          status: 201,
          headers: { location: `/v1/keys/${created.key.id}` },
          body: { key: created.key, secret: created.secret },
          // §1.6: the secret is returned once and never stored. `storeRaw` keeps it out
          // of `idempotency_keys.response_body`.
          storeRaw: JSON.stringify({ key: created.key, secret: null }),
        };
      }),
    },
    {
      method: 'GET',
      pattern: '/v1/keys/:key_id',
      handler: async (context) => {
        const credential = await credentialOf(context);
        requireScope(credential, 'keys:read');
        const key = await getApiKey(pool, {
          walletId: credential.walletId,
          apiKeyId: pathId(context, 'key_id'),
          nowIso: context.nowIso,
        });
        return { status: 200, body: key };
      },
    },
    {
      method: 'PATCH',
      pattern: '/v1/keys/:key_id',
      handler: mutating(async (context, credential) => {
        const session = requireSession(credential, 'Updating an API key');
        const body = objectBody(context);
        const updated = await transaction(pool, (tx) =>
          updateApiKey(tx, {
            session,
            apiKeyId: pathId(context, 'key_id'),
            ...(body['label'] === undefined ? {} : { label: body['label'] }),
            ...(body['scopes'] === undefined ? {} : { scopes: body['scopes'] }),
            ...(body['daily_cap_uc'] === undefined ? {} : { dailyCapUc: body['daily_cap_uc'] }),
            nowIso: context.nowIso,
            requestId: context.requestId,
          }),
        );
        return { status: 200, body: updated };
      }),
    },
    {
      method: 'DELETE',
      pattern: '/v1/keys/:key_id',
      handler: async (context) => {
        // `openapi.yaml` lists no Idempotency-Key for the delete, and it is idempotent in
        // its own right: deleting a deleted key is a 204.
        const credential = await credentialOf(context);
        const session = requireSession(credential, 'Deleting an API key');
        await transaction(pool, (tx) =>
          deleteApiKey(tx, {
            session,
            apiKeyId: pathId(context, 'key_id'),
            nowIso: context.nowIso,
            requestId: context.requestId,
          }),
        );
        return { status: 204 };
      },
    },
    {
      method: 'POST',
      pattern: '/v1/keys/:key_id/disable',
      handler: mutating(async (context, credential) => {
        // The kill switch. Session only: a compromised agent must not be able to
        // silence the switch that stops it.
        const session = requireSession(credential, 'Switching off an API key');
        const key = await transaction(pool, (tx) =>
          setApiKeyEnabled(tx, {
            session,
            apiKeyId: pathId(context, 'key_id'),
            enabled: false,
            nowIso: context.nowIso,
            requestId: context.requestId,
          }),
        );
        return { status: 200, body: key };
      }),
    },
    {
      method: 'POST',
      pattern: '/v1/keys/:key_id/enable',
      handler: mutating(async (context, credential) => {
        const session = requireSession(credential, 'Switching an API key back on');
        const key = await transaction(pool, (tx) =>
          setApiKeyEnabled(tx, {
            session,
            apiKeyId: pathId(context, 'key_id'),
            enabled: true,
            nowIso: context.nowIso,
            requestId: context.requestId,
          }),
        );
        return { status: 200, body: key };
      }),
    },
    {
      method: 'GET',
      pattern: '/v1/keys/:key_id/usage',
      handler: async (context) => {
        const credential = await credentialOf(context);
        requireScope(credential, 'keys:read');
        const usage = await apiKeyUsage(pool, {
          walletId: credential.walletId,
          apiKeyId: pathId(context, 'key_id'),
          from: queryTime(context, 'from'),
          to: queryTime(context, 'to'),
          nowIso: context.nowIso,
        });
        return { status: 200, body: usage };
      },
    },

    /* ---- settlement reads (handlers from `src/payments`) ------------------ */
    //
    // Every settlement read operation is mounted here. The write paths stay unmounted,
    // each on a port that needs something outside this repository: a `TreasurySigner`
    // (a KMS), a `ChainClient` (an RPC endpoint), a `FeeOracle` (a gas source).
    // `readOnlySettlementContext` is a `Pick<SettlementContext>`, so mounting a write
    // against it does not compile.
    //
    // The payout reads need a session, not a scope. `openapi.yaml` declares both
    // `sessionAuth` only, where every other settlement read also offers `apiKeyAuth`,
    // so an API key may not read payouts at all. A payout read exposes the destination
    // addresses a wallet has withdrawn to. There is no `payouts:read` in `ApiKeyScope`.
    {
      method: 'GET',
      pattern: '/v1/payouts',
      handler: sessionRead('Listing payouts', async (context, caller) =>
        listPayoutsHandler(settlement)(caller, limitOptions(context)),
      ),
    },
    {
      method: 'GET',
      pattern: '/v1/payouts/:payout_id',
      handler: sessionRead('Reading a payout', async (context, caller) =>
        getPayoutHandler(settlement)(caller, pathId(context, 'payout_id')),
      ),
    },
    // A client that created an intent can read its state. Session only: the contract
    // declares `sessionAuth` alone.
    //
    // This read is safe to mount where `submit` is not. Reading an intent past its
    // window reports it as expired without writing, and it consumes nothing, whereas a
    // 202 from `submit` would promise a deposit and burn a single-use authorisation
    // nonce.
    {
      method: 'GET',
      pattern: '/v1/topups/intents/:intent_id',
      handler: sessionRead('Reading a top-up intent', async (context, caller) =>
        getTopupIntentHandler(settlement)(caller, pathId(context, 'intent_id')),
      ),
    },
    {
      method: 'GET',
      pattern: '/v1/deposits',
      handler: settlementRead('balance:read', async (context, caller) =>
        listDepositsHandler(settlement)(caller, limitOptions(context)),
      ),
    },
    {
      method: 'GET',
      pattern: '/v1/deposits/:deposit_id',
      handler: settlementRead('balance:read', async (context, caller) =>
        getDepositHandler(settlement)(caller, pathId(context, 'deposit_id')),
      ),
    },
    {
      method: 'GET',
      pattern: '/v1/receipts/:receipt_id/proof',
      handler: settlementRead('receipts:read', async (context, caller) =>
        getReceiptProofHandler(settlement)(caller, pathId(context, 'receipt_id')),
      ),
    },
    // No credential and no scope on either seal route. A seal is the public half of
    // the verifiability claim: it covers every wallet with a receipt in that hour, so
    // there is no wallet to scope it to, and requiring one would make the public proof
    // unverifiable by the public. `openapi.yaml` declares both as `security: []`, at
    // `/v1/public/seals`.
    {
      method: 'GET',
      pattern: '/v1/public/seals',
      handler: publicSettlementRead(async (context) =>
        listSealsHandler(settlement)(limitOptions(context)),
      ),
    },
    {
      method: 'GET',
      pattern: '/v1/public/seals/:hour',
      handler: publicSettlementRead(async (context) =>
        getSealHandler(settlement)(pathHour(context)),
      ),
    },

    /* ---- receipts (read) ------------------------------------------------- */
    {
      method: 'GET',
      pattern: '/v1/receipts',
      handler: async (context) => {
        const credential = await credentialOf(context);
        requireScope(credential, 'receipts:read');
        const page = await listReceipts(pool, {
          walletId: credential.walletId,
          cursor: queryString(context, 'cursor'),
          limit: queryLimit(context),
          from: queryTime(context, 'from'),
          to: queryTime(context, 'to'),
          kind: queryString(context, 'kind'),
          refId: queryString(context, 'ref_id'),
        });
        return {
          status: 200,
          body: { data: page.data, page: { next_cursor: page.nextCursor, has_more: page.hasMore } },
        };
      },
    },
    {
      method: 'GET',
      pattern: '/v1/receipts/:receipt_id',
      handler: async (context) => {
        const credential = await credentialOf(context);
        requireScope(credential, 'receipts:read');
        const receipt = await receiptOf(pool, {
          walletId: credential.walletId,
          receiptId: pathId(context, 'receipt_id'),
        });
        return { status: 200, body: receipt };
      },
    },
  ];
}

/* ---------------------------------------------------------------------------
 * Request helpers. Each one produces a code from the taxonomy rather than a
 * bare throw, because §12.1 says nothing throws a bare Error across a route
 * boundary.
 * ------------------------------------------------------------------------ */

/**
 * `{ limit }`, or `{}` when the request did not ask for one.
 *
 * `exactOptionalPropertyTypes` is on, so `{ limit: undefined }` is not the same as `{}`,
 * and the settlement handlers default the limit themselves.
 */
function limitOptions(context: RequestContext): { limit?: number } {
  const limit = queryLimit(context);
  return limit === null || limit === undefined ? {} : { limit };
}

/** A settlement handler's `{ status, value }` as a `Reply`. */
function replyOf(result: HandlerResult): Reply {
  return { status: result.status, body: result.value as Reply['body'] };
}

function bearer(context: RequestContext): string | undefined {
  const raw = context.headers['authorization'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(value.trim());
  return match === null ? undefined : match[1];
}

/** The `host` of an `Origin` header (`https://a.example:8443` → `a.example:8443`), or undefined. */
function hostOfOrigin(origin: string | undefined): string | undefined {
  if (origin === undefined || origin === 'null') return undefined;
  try {
    return new URL(origin).host;
  } catch {
    return undefined;
  }
}

function header(context: RequestContext, name: string): string | undefined {
  const raw = context.headers[name];
  return Array.isArray(raw) ? raw[0] : raw;
}

function objectBody(context: RequestContext): Record<string, unknown> {
  if (context.body === undefined || context.body === null) {
    throw errors.bad_request('This endpoint needs a JSON body.');
  }
  if (typeof context.body !== 'object' || Array.isArray(context.body)) {
    throw errors.bad_request('This endpoint needs a JSON object.');
  }
  return context.body as Record<string, unknown>;
}

function requiredString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string' || value === '') {
    throw fieldInvalid(field, 'required', 'is required');
  }
  return value;
}

function asInteger(body: Record<string, unknown>, field: string): number {
  const value = body[field];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw fieldInvalid(field, 'not_an_integer', 'must be an integer');
  }
  return value;
}

/**
 * The `hour` of a seal: `YYYY-MM-DDTHH`, not an id.
 *
 * `pathId` would reject it: a seal's hour is the one path parameter in the product that
 * is not an id. It is checked here because `getSealHandler` would answer 404 for a
 * malformed hour, and a 404 reads as "that hour is not sealed yet".
 */
function pathHour(context: RequestContext): string {
  const value = context.params['hour'];
  const shape = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/.exec(value ?? '');
  if (shape === null) {
    throw fieldInvalid('hour', 'malformed', 'an hour is YYYY-MM-DDTHH in UTC');
  }
  // Shape is not enough: `2026-13-45T99` matches the pattern and is not an hour.
  // Round-tripping through `Date.UTC` distinguishes an impossible hour from an unsealed
  // one, and it rejects 31 February as well as month 13.
  const [, year, month, day, hour] = shape.map(Number) as [number, number, number, number, number];
  const utc = new Date(Date.UTC(year, month - 1, day, hour));
  if (
    hour > 23 ||
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    throw fieldInvalid('hour', 'malformed', 'an hour is YYYY-MM-DDTHH in UTC');
  }
  return value as string;
}

function pathId(context: RequestContext, name: string): string {
  const value = context.params[name];
  if (value === undefined) throw errors.not_found('No such resource.');
  // §1.1: "The prefix means a misrouted id is caught by a type check rather than by a
  // wrong answer." An id of the wrong shape is a 404 rather than a 422, because §4 says
  // not found and not visible are never distinguished.
  if (!/^[a-z0-9]{3,4}_[0-9A-HJKMNP-TV-Z]{26}$/.test(value)) {
    throw errors.not_found('No such resource.');
  }
  return value;
}

function queryString(context: RequestContext, name: string): string | undefined {
  const value = context.query[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

function queryLimit(context: RequestContext): number | undefined {
  const raw = queryString(context, 'limit');
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw fieldInvalid('limit', 'not_an_integer', 'must be an integer');
  }
  return clampLimit(Number(raw));
}

function queryTime(context: RequestContext, name: string): string | undefined {
  const raw = queryString(context, name);
  if (raw === undefined) return undefined;
  const at = new Date(raw);
  if (Number.isNaN(at.getTime())) {
    throw fieldInvalid(name, 'malformed', 'must be an RFC3339 instant');
  }
  return at.toISOString();
}

function walletView(wallet: {
  id: string;
  address: string;
  chainId: number;
  status: string;
  createdAt: string;
}): Record<string, unknown> {
  return {
    id: wallet.id,
    address: wallet.address,
    chain_id: wallet.chainId,
    status: wallet.status,
    created_at: wallet.createdAt,
  };
}
