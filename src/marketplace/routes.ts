/**
 * The community-hosts operations, as routes (`docs/marketplace.md` §14).
 *
 * | Route | Operation | Credential |
 * |---|---|---|
 * | `POST /v1/host` | `createHost` | session |
 * | `GET /v1/host` | `getHost` | session |
 * | `GET|POST /v1/host/tokens` | `listHostTokens`, `createHostToken` | session |
 * | `DELETE /v1/host/tokens/{token_id}` | `revokeHostToken` | session |
 * | `GET /v1/host/machines` | `listHostMachines` | session |
 * | `POST /v1/host/machines/{machine_id}/drain`, `…/resume` | `drainHostMachine`, `resumeHostMachine` | session |
 * | `GET /v1/host/earnings` | `getHostEarnings` | session |
 * | `GET|POST /v1/host/payout-requests` | `listHostPayoutRequests`, `createHostPayoutRequest` | session |
 * | `POST /v1/host/agent/register` | `registerHostMachine` | host token |
 * | `POST /v1/host/agent/heartbeat` | `sendHostHeartbeat` | host token |
 * | `GET /v1/host/agent/jobs` | `listHostJobs` | host token |
 * | `POST /v1/host/agent/jobs/{job_id}/events` | `reportHostJobEvent` | host token |
 *
 * A session, never an API key, on every host route: they manage a credential and a
 * money destination, which `spec/data-model.md` §2.4 keeps out of a key's reach. A host
 * token, and nothing else, on every agent route: a session or a key there is
 * `401 unauthenticated` naming the one credential they take, and a host token anywhere
 * else is refused by `authenticate` itself.
 */

import { assertMutable, authenticate, requireSession, type SessionCredential } from '../auth/sessions.ts';
import { errors, fieldInvalid } from '../api/errors.ts';
import { idempotent } from '../api/idempotent.ts';
import type { Handler, Reply, RequestContext, Route } from '../api/http.ts';
import { PgError, SQLSTATE, transaction } from '../ledger/db.ts';
import { digestIp } from '../safety/incidents.ts';
import { InMemoryLimitStore, Limiter } from '../safety/ratelimit/limiter.ts';
import { DEFAULT_LIMITS, type RouteClass } from '../safety/ratelimit/limits.ts';
import { JOBS_WAIT_SECONDS } from './constants.ts';
import { sourceAddressOf, type MarketplaceContext } from './context.ts';
import { heartbeat, jobEvent, jobsFeed, registerMachine } from './agent.ts';
import { earningsOf } from './earnings.ts';
import {
  becomeHost,
  createHostToken,
  listHostMachines,
  listHostTokens,
  machineCount,
  requireHost,
  revokeHostToken,
  setDraining,
} from './hosts.ts';
import { payoutRequestsOf, requestHostPayout } from './payouts.ts';
import type { AgentRouteClass } from './limits.ts';
import { authenticateAgent, bearerOf, HOST_TOKEN_PATTERN, hostTokenDigest } from './tokens.ts';
import { earningsView, hostView, payoutRequestView } from './views.ts';

const ID = /^[a-z0-9]{3,4}_[0-9A-HJKMNP-TV-Z]{26}$/;

function pathId(context: RequestContext, name: string, prefix: string): string {
  const value = context.params[name];
  if (value === undefined || !ID.test(value) || !value.startsWith(`${prefix}_`)) {
    throw errors.not_found('No such resource.');
  }
  return value;
}

function objectBody(context: RequestContext): Record<string, unknown> {
  if (context.body === undefined || context.body === null) return {};
  if (typeof context.body !== 'object' || Array.isArray(context.body)) {
    throw errors.bad_request('This endpoint needs a JSON object.');
  }
  return context.body as Record<string, unknown>;
}

function queryInteger(context: RequestContext, name: string, max: number): number {
  const raw = context.query[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === undefined || value === '') return 0;
  if (!/^\d{1,15}$/.test(value)) throw fieldInvalid(name, 'not_an_integer', 'must be a non-negative integer');
  const parsed = Number.parseInt(value, 10);
  if (parsed > max) throw fieldInvalid(name, 'above_maximum', `must be at most ${String(max)}`, { max });
  return parsed;
}

/**
 * The limiter the host's own routes share with the rest of the API, and the salt its
 * address keys are digested with. Omitted, the routes get a limiter of their own.
 */
export type SessionLimits = { readonly limiter: Limiter; readonly ipSalt: string };

export function buildMarketplaceRoutes(ctx: MarketplaceContext, sessionLimits?: SessionLimits): Route[] {
  const { pool } = ctx;
  const shared: SessionLimits = sessionLimits ?? {
    limiter: new Limiter({
      store: new InMemoryLimitStore(),
      clock: { nowMs: () => ctx.clock.nowMs() },
      table: DEFAULT_LIMITS,
      storeMayFail: false,
      onStoreError: () => undefined,
    }),
    ipSalt: 'marketplace-routes-default-salt',
  };

  /**
   * The host's routes are held to the API's own limits: reads to `read`, writes to `rent`,
   * a payout request to `money` — by address before the session is looked up, and by
   * wallet once it is.
   */
  const limited = async (
    context: RequestContext,
    routeClass: RouteClass,
    walletId: string | null,
  ): Promise<void> => {
    const decision = shared.limiter.check(
      {
        routeClass,
        walletId,
        apiKeyId: null,
        ipDigest: walletId === null && context.ip !== undefined ? await digestIp(context.ip, shared.ipSalt) : null,
        x402Payer: null,
      },
      [walletId === null ? 'ip' : 'wallet'],
    );
    if (!decision.allowed) {
      throw errors.rate_limited('Too many requests. Slow down and retry.', {
        details: { ...decision.details },
        retryAfterSeconds: decision.details.retry_after_seconds,
      });
    }
  };

  /** A session, or the refusal `requireSession` gives every other credential. */
  const sessionOf = async (context: RequestContext, operation: string, routeClass: RouteClass): Promise<SessionCredential> => {
    await limited(context, routeClass, null);
    const session = requireSession(await authenticate(pool, { token: bearerOf(context.headers), nowIso: context.nowIso }), operation);
    await limited(context, routeClass, session.walletId);
    return session;
  };

  const read =
    (operation: string, run: (context: RequestContext, session: SessionCredential) => Promise<Reply>): Handler =>
    async (context) =>
      run(context, await sessionOf(context, operation, 'read'));

  /** A session write: a mutable wallet, then the idempotency claim around the work. */
  const write =
    (
      operation: string,
      run: (context: RequestContext, session: SessionCredential) => Promise<Reply>,
      routeClass: RouteClass = 'rent',
    ): Handler =>
    async (context) => {
      const session = await sessionOf(context, operation, routeClass);
      assertMutable(session);
      return idempotent(pool, () => `session:${session.walletId}`)((inner) => run(inner, session))(context);
    };

  /** A session write that is idempotent by its own nature, so takes no key (§5). */
  const naturallyIdempotent =
    (operation: string, run: (context: RequestContext, session: SessionCredential) => Promise<Reply>): Handler =>
    async (context) => {
      const session = await sessionOf(context, operation, 'rent');
      assertMutable(session);
      return run(context, session);
    };

  /**
   * An agent route: the token's limits first, by its digest and before it is looked up;
   * then a slot of its own (`limits.ts`); then the token; then the work. A machine whose row
   * stays locked past the transactions' `lock_timeout` is refused for now rather than
   * holding a pool connection while it waits.
   */
  const agentRoute =
    (
      routeClass: AgentRouteClass,
      run: (context: RequestContext, agent: Awaited<ReturnType<typeof authenticateAgent>>) => Promise<Reply>,
    ): Handler =>
    async (context) => {
      const token = bearerOf(context.headers);
      const work = async (): Promise<Reply> => {
        try {
          return await run(context, await authenticateAgent(pool, token, context.nowIso));
        } catch (error: unknown) {
          if (error instanceof PgError && error.code === SQLSTATE.lockNotAvailable) {
            throw errors.service_unavailable('This machine is busy with another request. Retry shortly.', {
              details: { retry_after_seconds: 3 },
              retryAfterSeconds: 3,
            });
          }
          throw error;
        }
      };
      if (token === undefined || !HOST_TOKEN_PATTERN.test(token)) return work();
      const digest = hostTokenDigest(token);
      ctx.limits.check(digest, routeClass, ctx.clock.nowMs());
      return ctx.limits.hold(digest, routeClass === 'feed' ? 'feed' : 'post', work);
    };

  return [
    /* ---- the host, with a session ---------------------------------------- */
    {
      method: 'POST',
      pattern: '/v1/host',
      handler: write('Becoming a host', async (context, session) => {
        const host = await becomeHost(ctx, {
          session,
          termsVersion: objectBody(context)['terms_version'],
          nowIso: context.nowIso,
        });
        return {
          status: 201,
          headers: { location: '/v1/host' },
          body: hostView(host, { machineCount: 0, earnings: await earningsOf(pool, host, context.nowIso) }),
        };
      }),
    },
    {
      method: 'GET',
      pattern: '/v1/host',
      handler: read('Reading your host profile', async (context, session) => {
        const host = await requireHost(pool, session.walletId);
        return {
          status: 200,
          body: hostView(host, {
            machineCount: await machineCount(pool, host.id),
            earnings: await earningsOf(pool, host, context.nowIso),
          }),
        };
      }),
    },
    {
      method: 'POST',
      pattern: '/v1/host/tokens',
      handler: write('Creating a host token', async (context, session) => {
        const host = await requireHost(pool, session.walletId);
        const created = await transaction(pool, (tx) =>
          createHostToken(tx, {
            host,
            label: objectBody(context)['label'],
            sessionId: session.sessionId,
            nowIso: context.nowIso,
          }),
        );
        return {
          status: 201,
          body: { token: created.token, secret: created.secret },
          // Returned once and never stored: the idempotency record keeps the reply without it.
          storeRaw: JSON.stringify({ token: created.token, secret: null }),
        };
      }),
    },
    {
      method: 'GET',
      pattern: '/v1/host/tokens',
      handler: read('Listing host tokens', async (_context, session) => {
        const host = await requireHost(pool, session.walletId);
        return { status: 200, body: { data: await listHostTokens(pool, host) } };
      }),
    },
    {
      method: 'DELETE',
      pattern: '/v1/host/tokens/:token_id',
      handler: naturallyIdempotent('Revoking a host token', async (context, session) => {
        const host = await requireHost(pool, session.walletId);
        await revokeHostToken(ctx, { host, tokenId: pathId(context, 'token_id', 'htk'), nowIso: context.nowIso });
        return { status: 204 };
      }),
    },
    {
      method: 'GET',
      pattern: '/v1/host/machines',
      handler: read('Listing host machines', async (_context, session) => {
        const host = await requireHost(pool, session.walletId);
        return { status: 200, body: { data: await listHostMachines(pool, host) } };
      }),
    },
    {
      method: 'POST',
      pattern: '/v1/host/machines/:machine_id/drain',
      handler: naturallyIdempotent('Draining a machine', async (context, session) => {
        const host = await requireHost(pool, session.walletId);
        return {
          status: 200,
          body: await setDraining(ctx, {
            host,
            machineId: pathId(context, 'machine_id', 'hmc'),
            draining: true,
            nowIso: context.nowIso,
          }),
        };
      }),
    },
    {
      method: 'POST',
      pattern: '/v1/host/machines/:machine_id/resume',
      handler: naturallyIdempotent('Resuming a machine', async (context, session) => {
        const host = await requireHost(pool, session.walletId);
        return {
          status: 200,
          body: await setDraining(ctx, {
            host,
            machineId: pathId(context, 'machine_id', 'hmc'),
            draining: false,
            nowIso: context.nowIso,
          }),
        };
      }),
    },
    {
      method: 'GET',
      pattern: '/v1/host/earnings',
      handler: read('Reading host earnings', async (context, session) => {
        const host = await requireHost(pool, session.walletId);
        return { status: 200, body: earningsView(await earningsOf(pool, host, context.nowIso)) };
      }),
    },
    {
      method: 'POST',
      pattern: '/v1/host/payout-requests',
      handler: write(
        'Requesting a host payout',
        async (context, session) => {
          const host = await requireHost(pool, session.walletId);
          const amount = objectBody(context)['amount_uc'];
          if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1) {
            throw fieldInvalid('amount_uc', amount === undefined ? 'required' : 'not_an_integer', 'how much to pay out, in micro-credits');
          }
          const request = await requestHostPayout(ctx, { host, amountUc: amount, nowIso: context.nowIso });
          return { status: 201, body: payoutRequestView(request) };
        },
        'money',
      ),
    },
    {
      method: 'GET',
      pattern: '/v1/host/payout-requests',
      handler: read('Listing host payout requests', async (_context, session) => {
        const host = await requireHost(pool, session.walletId);
        return { status: 200, body: { data: (await payoutRequestsOf(pool, host.id)).map(payoutRequestView) } };
      }),
    },

    /* ---- the agent, with a host token ------------------------------------ */
    {
      method: 'POST',
      pattern: '/v1/host/agent/register',
      handler: agentRoute('report', async (context, agent) =>
        registerMachine(ctx, agent, context.body, context.nowIso, sourceAddressOf(ctx, context)),
      ),
    },
    {
      method: 'POST',
      pattern: '/v1/host/agent/heartbeat',
      handler: agentRoute('heartbeat', async (context, agent) => heartbeat(ctx, agent, context.body, context.nowIso)),
    },
    {
      method: 'GET',
      pattern: '/v1/host/agent/jobs',
      handler: agentRoute('feed', async (context, agent) =>
        jobsFeed(ctx, agent, {
          sinceVersion: queryInteger(context, 'since_version', Number.MAX_SAFE_INTEGER),
          waitSeconds: queryInteger(context, 'wait_seconds', JOBS_WAIT_SECONDS),
        }),
      ),
    },
    {
      method: 'POST',
      pattern: '/v1/host/agent/jobs/:job_id/events',
      handler: agentRoute('report', async (context, agent) =>
        jobEvent(ctx, agent, pathId(context, 'job_id', 'hjb'), context.body, context.nowIso),
      ),
    },
  ];
}
