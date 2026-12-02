/**
 * The ten machine rental operations, as routes on the API server.
 *
 * | Route | Operation |
 * |---|---|
 * | `GET /v1/machines` | `listMachineClasses` |
 * | `GET /v1/machines/{slug}` | `getMachineClass` |
 * | `GET /v1/instances` | `listInstances` |
 * | `POST /v1/instances` | `createInstance` |
 * | `GET /v1/instances/{instance_id}` | `getInstance` |
 * | `POST /v1/instances/{instance_id}/stop` | `stopInstance` |
 * | `GET /v1/instances/{instance_id}/access` | `getInstanceAccess` |
 * | `GET|POST /v1/ssh-keys` | `listSshKeys`, `createSshKey` |
 * | `DELETE /v1/ssh-keys/{ssh_key_id}` | `deleteSshKey` |
 *
 * The paths and operation names are those of `spec/openapi.yaml`, and
 * `src/api/coverage.test.ts` fails if a route serves no operation or an operation has no
 * route. There is no eleventh route.
 *
 * ## What this file decides
 *
 * It owns the edge: the credential, the scope, the idempotency claim, the shape of the
 * request, and the translation of a row into the contract's JSON. Every decision about a
 * machine or about money is a call into `instances.ts`, `keys.ts`, `store.ts` or
 * `src/ledger`. `spec/ledger.md` rule 6 allows one place where a charge is made, and it
 * is not here.
 *
 * The two catalog reads are done here because nothing else reads those columns.
 * `store.ts`'s `findMachineClass` returns the five fields a rental needs, while
 * `openapi.yaml`'s `MachineClass` has nine, one of which (`available`) is computed.
 *
 * ## Who may call what
 *
 * The two catalog operations declare `security: []` and are open. x402 does not apply to
 * machine rental, because a per-second meter has no up-front price to put in a
 * challenge (`openapi.yaml`), so an unauthenticated call to a rental route is a plain
 * 401.
 *
 * Everything else takes a session or an API key, with the scope named at the route:
 * `machines:read`, `machines:write`, `ssh:read`, `ssh:write`. A session holds all four
 * implicitly, since `requireScope` returns immediately for one.
 *
 * ## The order of checks on the two mutating routes
 *
 * `spec/errors.md` §5.1 fixes it: authentication → scope → the idempotency key → the
 * body → the work. A caller with no credential receives `unauthenticated`, not
 * `idempotency_key_required`.
 *
 * `POST /v1/instances/{id}/stop` requires an `Idempotency-Key` although it is idempotent
 * and answers 200 on a repeat. Stopping a machine writes the final meter tick, which is
 * money, and the key makes two attempts one charge (§5.1).
 */

import { OFFER_FRESHNESS_MS, SELLABLE_OFFER } from './store.ts';
import { COMMUNITY_PROVIDER_SLUG } from './ports.ts';
import { assertMutable, authenticate, requireScope, type Credential } from '../auth/sessions.ts';
import { errors, fieldInvalid } from '../api/errors.ts';
import { idempotent } from '../api/idempotent.ts';
import type { Handler, Reply, RequestContext, Route } from '../api/http.ts';
import { transaction } from '../ledger/db.ts';
import { balanceOf } from '../ledger/read.ts';
import { ID_PATTERN } from '../ledger/ids.ts';
import { int, str, timestamp, timestampOrNull, uc } from '../ledger/rows.ts';
import { digestIp } from '../safety/incidents.ts';
import type { RouteClass } from '../safety/ratelimit/limits.ts';
import type { Subject } from '../safety/ratelimit/limiter.ts';
import type { LimitDimension } from '../safety/types.ts';
import type { ComputeContext } from './context.ts';
import { createSshKey, deleteSshKey, listSshKeys } from './keys.ts';
import { createInstance, stopInstance, type MachineSelector } from './instances.ts';
import { readNetworkStats } from './network.ts';
import { WATT_TOKEN_ADDRESS } from '../token/tiers.ts';
import {
  clampInstanceLimit,
  pgInstanceStore,
  type InstanceRow,
  type InstanceState,
} from './store.ts';
import {
  instanceAccessView,
  instanceView,
  machineClassView,
  type InstanceListView,
  type InstanceView,
  type MachineClassDetail,
  type MachineClassView,
} from './views.ts';

/**
 * How stale an offer's observation may be before the class counts as unavailable: ten
 * minutes, as `openapi.yaml` describes for `MachineClass.available`.
 *
 * The window makes a dead catalog sync fail closed. Without it, a sync that stopped
 * would leave the catalog advertising old capacity, and every rental against it would
 * place a hold and take a provider refusal before the customer received
 * `machine_unavailable`. With it, a dead sync shows an empty catalog.
 */
export { OFFER_FRESHNESS_MS } from './store.ts';

/**
 * The four scopes these operations ask for.
 *
 * A union rather than `ApiKeyScope`, so a route here cannot ask for `balance:read` or
 * `outputs:write` by mistake.
 */
type ComputeScope = 'machines:read' | 'machines:write' | 'ssh:read' | 'ssh:write';

/** The seven values of `ins_state_vals`, for the `state` query filter. */
const INSTANCE_STATES: readonly InstanceState[] = [
  'requested',
  'provisioning',
  'starting',
  'running',
  'stopping',
  'stopped',
  'failed',
];

export function buildComputeRoutes(ctx: ComputeContext): Route[] {
  const { pool } = ctx;

  /**
   * The caller, or one of §3's refusals, with the scope the route names.
   *
   * One function for all nine authenticated routes, so the scope an operation needs is
   * stated at the route. A session holds every scope implicitly and a key holds what it
   * was granted.
   */
  const credentialFor = async (
    context: RequestContext,
    scope: ComputeScope,
  ): Promise<Credential> => {
    const credential = await authenticate(pool, {
      token: bearer(context),
      nowIso: context.nowIso,
    });
    requireScope(credential, scope);
    return credential;
  };

  /**
   * A mutating route: credential, scope, then the idempotency claim around the work.
   *
   * The claim's scope is `"<credential type>:<wallet id>"`, as in `src/api/routes.ts`.
   * §6.1 scopes a key to the wallet. Scoping to the wallet alone would let an API key
   * present a session's idempotency key and receive the stored response before the
   * handler, and therefore the scope check, runs. The two credential types are kept in
   * separate namespaces for that reason.
   *
   * The credential travels in a closure rather than through `context.params`, so
   * `params` holds only what the route pattern captured.
   */
  const mutating = (
    scope: 'machines:write' | 'ssh:write',
    options: { readonly requireActiveWallet: boolean },
    handler: (context: RequestContext, credential: Credential) => Promise<Reply>,
  ): Handler => async (context) => {
    const credential = await credentialFor(context, scope);
    /* A frozen or sanctioned wallet may not start a machine or add a key, but may always
     * stop one. Refusing a stop would keep billing a customer because of an enforcement
     * action. `keys.ts` calls `assertMutable` itself for the two key writes, so this
     * flag covers `POST /v1/instances` only. */
    if (options.requireActiveWallet) assertMutable(credential);

    const withClaim = idempotent(pool, () => `${credential.type}:${credential.walletId}`);
    return withClaim((inner) => handler(inner, credential))(context);
  };

  /* Built once rather than per request. The composition fixes the order of the checks. */
  const rentMachine = createInstanceRoute(ctx, mutating);

  return [
    /* ---- the catalog, unauthenticated ------------------------------------- */

    {
      method: 'GET',
      pattern: '/v1/machines',
      handler: async (context) => {
        /* Keyed by IP, because this route has no identity to key on. */
        await requireWithinLimit(ctx, await subjectOf(ctx, context, 'read'), ['ip']);
        return {
          status: 200,
          body: {
            data: await listCatalog(ctx, {
              minMemoryGb: integerQuery(context, 'min_memory_gb'),
              availableOnly: booleanQuery(context, 'available_only'),
            }),
          },
        };
      },
    },

    {
      method: 'GET',
      pattern: '/v1/token',
      handler: async (context) => {
        const credential = await credentialFor(context, 'machines:read');
        await requireWithinLimit(ctx, await subjectOf(ctx, context, 'read', credential), ['wallet']);
        const standing = ctx.tiers === undefined ? null : await ctx.tiers.standingOf(credential.wallet.address);
        return {
          status: 200,
          body: {
            enabled: ctx.tiers !== undefined,
            token: { symbol: 'WATT', address: ctx.tiers?.tokenAddress ?? WATT_TOKEN_ADDRESS, chain_id: 4663 },
            balance_tokens: standing?.balanceTokens ?? null,
            tier: standing?.tier?.name ?? null,
            machine_limit: standing?.machineLimit ?? 1,
            read_at: standing?.readAt ?? null,
            tiers: (ctx.tiers?.tiers ?? []).map((tier) => ({
              name: tier.name,
              min_tokens: tier.minTokens,
              machine_limit: tier.machineLimit,
            })),
          },
        };
      },
    },

    {
      method: 'GET',
      pattern: '/v1/public/network',
      handler: async (context) => {
        /* Open, like the catalog, and limited the same way for the same reason. */
        await requireWithinLimit(ctx, await subjectOf(ctx, context, 'read'), ['ip']);
        return { status: 200, body: await readNetworkStats(ctx) };
      },
    },

    {
      method: 'GET',
      pattern: '/v1/machines/:slug',
      handler: async (context) => {
        const found = await readCatalogClass(ctx, context.params['slug'] ?? '');
        if (found === null) {
          /* `machine_class_unknown` covers an unknown slug and a retired class
           * (`spec/errors.md` §7). This reader also treats `hidden` the same way, because
           * `findMachineClass` refuses to rent a hidden class and its price should not
           * be published. */
          throw errors.machine_class_unknown('There is no machine class by that name.', {
            details: { slug: context.params['slug'] ?? '' },
          });
        }
        return { status: 200, body: found };
      },
    },

    /* ---- instances -------------------------------------------------------- */

    {
      method: 'GET',
      pattern: '/v1/instances',
      handler: async (context) => {
        const credential = await credentialFor(context, 'machines:read');
        return {
          status: 200,
          body: await listInstancesView(ctx, {
            walletId: credential.walletId,
            state: instanceStateQuery(context),
            cursor: singleQuery(context, 'cursor'),
            limit: integerQuery(context, 'limit'),
          }),
        };
      },
    },

    {
      method: 'POST',
      pattern: '/v1/instances',
      handler: async (context) => {
        /* Before the credential, so a flood from one host is turned away without a
         * database read. `spec/errors.md` §5.1's order is otherwise unchanged. */
        await requireWithinLimit(ctx, await subjectOf(ctx, context, 'rent'), ['ip']);
        return await rentMachine(context);
      },
    },

    {
      method: 'GET',
      pattern: '/v1/instances/:instance_id',
      handler: async (context) => {
        const credential = await credentialFor(context, 'machines:read');
        const instance = await ownInstance(ctx, credential.walletId, context);
        return { status: 200, body: await viewOf(ctx, instance) };
      },
    },

    {
      method: 'POST',
      pattern: '/v1/instances/:instance_id/stop',
      handler: mutating(
        'machines:write',
        // See the comment in `mutating`: a stop is never refused for a frozen wallet.
        { requireActiveWallet: false },
        async (context, credential) => {
          const result = await stopInstance(
            { pool, provider: ctx.provider, providers: ctx.providers, meter: ctx.meter },
            {
              instanceId: instanceIdOf(context),
              /* Scoped to the wallet inside the lookup, so another wallet's machine is
               * `not_found` rather than `forbidden`. Only the internal callers, the
               * balance sweeper and the drop detector, omit it. */
              walletId: credential.walletId,
              /* Always `user` on this route. The other `stop_reason` values belong to
               * the meter, the drop detector and operators. A body that could choose
               * one would let a customer label their own stop as an enforcement action,
               * and the reason is published in `meter.stopped`. */
              reason: 'user',
              nowIso: context.nowIso,
            },
          );
          /* 200 and the instance, on the first stop and on every repeat. `openapi.yaml`
           * defines no `instance_already_stopped` code, because a client that sees an
           * error on a retried stop may stop retrying the call that turns off a meter.
           * A replay is reported by the `Idempotent-Replay` header, which the wrapper
           * sets. The body is `Instance` and nothing else. */
          return { status: 200, body: await viewOf(ctx, result.instance) };
        },
      ),
    },

    {
      method: 'GET',
      pattern: '/v1/instances/:instance_id/access',
      handler: async (context) => {
        const credential = await credentialFor(context, 'machines:read');
        const instance = await ownInstance(ctx, credential.walletId, context);
        return { status: 200, body: accessOf(instance) };
      },
    },

    /* ---- SSH keys --------------------------------------------------------- */

    {
      method: 'GET',
      pattern: '/v1/ssh-keys',
      handler: async (context) => {
        const credential = await credentialFor(context, 'ssh:read');
        return { status: 200, body: await listSshKeys(pool, { walletId: credential.walletId }) };
      },
    },

    {
      method: 'POST',
      pattern: '/v1/ssh-keys',
      handler: mutating(
        'ssh:write',
        // `createSshKey` calls `assertMutable` itself before it reads or writes anything.
        { requireActiveWallet: false },
        async (context, credential) => {
          const body = objectBody(context);
          const key = await transaction(pool, (tx) =>
            createSshKey(tx, {
              credential,
              label: body['label'],
              publicKey: body['public_key'],
              nowIso: context.nowIso,
            }),
          );
          return { status: 201, body: key };
        },
      ),
    },

    {
      method: 'DELETE',
      pattern: '/v1/ssh-keys/:ssh_key_id',
      /* No idempotency wrapper. `spec/errors.md` §5: a `DELETE` is idempotent by HTTP
       * semantics and returns `204` either way. The contract defines no
       * `Idempotency-Key` parameter for this operation, so requiring one would refuse a
       * correct client. */
      handler: async (context) => {
        const credential = await credentialFor(context, 'ssh:write');
        await transaction(pool, (tx) =>
          deleteSshKey(tx, {
            credential,
            sshKeyId: context.params['ssh_key_id'] ?? '',
            nowIso: context.nowIso,
          }),
        );
        // 204, so no body and no content type. `http.ts` drops the header when the
        // serialised body is empty.
        return { status: 204 };
      },
    },
  ];
}

/* ------------------------------------------------------------ POST /v1/instances */

/**
 * `POST /v1/instances`, the one route here that spends money.
 *
 * The idempotency wrapper is on the outside. There is no x402 challenge on machine
 * rental, so nothing has to run before the claim.
 *
 * A replay must not start a second machine, and two independent mechanisms prevent it:
 *
 *   - The claim. A second `POST` with the same key and body is answered from
 *     `idempotency_keys.response_body` byte for byte. `createInstance` is not called
 *     again, so the provider is not asked again.
 *   - `instances_one_running`. A partial unique index over the five live states, so a
 *     caller who changes the key on each attempt, which §6.1 warns provides no
 *     protection, receives `instance_limit_reached` rather than a second rental.
 *
 * A replay returns the first attempt's 201 and its instance id.
 */
function createInstanceRoute(
  ctx: ComputeContext,
  mutating: (
    scope: 'machines:write' | 'ssh:write',
    options: { readonly requireActiveWallet: boolean },
    handler: (context: RequestContext, credential: Credential) => Promise<Reply>,
  ) => Handler,
): Handler {
  return mutating('machines:write', { requireActiveWallet: true }, async (context, credential) => {
    /* The wallet and key dimensions, after the credential and before the work. The
     * `rent` class is 10 a minute. A wallet's live machines are capped, so a higher
     * rate would only allow churn, and churn costs provider allocations. */
    await requireWithinLimit(ctx, await subjectOf(ctx, context, 'rent', credential), [
      'api_key',
      'wallet',
    ]);

    const body = objectBody(context);
    const created = await createInstance(
      {
        pool: ctx.pool,
        provider: ctx.provider,
        providers: ctx.providers,
        meter: ctx.meter,
        customerRefSecret: ctx.customerRefSecret,
        ...(ctx.communityGate === undefined ? {} : { communityGate: ctx.communityGate }),
      },
      {
        walletId: credential.walletId,
        /* The key that authorised the spend, or null for a session. It is stored in
         * `instances.api_key_id` and carried into every tick's ledger entry, which is
         * how `GET /v1/keys/{id}/usage` reports what a key spent. */
        apiKeyId: credential.type === 'api_key' ? credential.apiKeyId : null,
        ...(credential.type === 'api_key' ? { keyRemainingUc: credential.remainingTodayUc } : {}),
        selector: selectorOf(body),
        sshKeyIds: sshKeyIdsOf(body),
        notebook: booleanField(body, 'notebook') ?? false,
        hosting: hostingOf(body),
        communityNoticeVersion: noticeVersionOf(body),
        /* Read at request time: the tier is the wallet's token balance at the moment it
         * asks for a machine. If the chain does not answer, the limit is one machine. */
        liveLimit:
          ctx.tiers === undefined ? 1 : (await ctx.tiers.standingOf(credential.wallet.address)).machineLimit,
        nowIso: context.nowIso,
      },
    );
    return {
      status: 201,
      body: instanceView(created.instance, created.machineClass, {
        /* No runway is quoted on the create response. The hold has just been placed, so
         * `available_uc` is ten minutes of rate short of what the machine can run on,
         * and the hold is released on the first tick. The contract permits the null
         * (`seconds_of_balance_remaining` is not required in `Instance`), and
         * `GET /v1/instances/{id}` reports the figure. */
        availableUc: null,
      }),
    };
  });
}

/* ------------------------------------------------------------- the catalog reads */

/**
 * `machine_classes` with `available` computed, as one expression used in two places.
 *
 * `available_only` must filter on the same expression the response reports, or the list
 * could contain a class with `available: false`.
 */
const AVAILABLE = `EXISTS (
  SELECT 1 FROM machine_offers mo
   WHERE mo.machine_class_id = mc.id
     AND ${SELLABLE_OFFER('$1', '$2')}
)`;

/**
 * When the offers behind `available` were last observed. Every offer counts, whatever
 * it reported, because this answers whether the sync is running.
 */
const OBSERVED = `(SELECT max(mo.observed_at) FROM machine_offers mo
   WHERE mo.machine_class_id = mc.id
     AND mo.provider_id IN (SELECT p.id FROM providers p WHERE p.slug = $2))`;

const CLASS_COLUMNS = `mc.slug, mc.display_name, mc.memory_gb, mc.vcpus, mc.ram_gb,
  mc.disk_gb, mc.rate_uc_per_hour, mc.updated_at, ${OBSERVED} AS availability_observed_at`;

/**
 * The community network's availability for the class, beside the supplier's and under
 * the same sellability rule (`docs/marketplace.md` §10.4). `available` keeps its
 * meaning, what a request without `hosting` can rent, so these are separate fields. The
 * community slug is the last parameter of each query.
 */
function communityColumns(slugParam: string): string {
  return `EXISTS (SELECT 1 FROM machine_offers mo WHERE mo.machine_class_id = mc.id
                   AND ${SELLABLE_OFFER('$1', slugParam)}) AS community_available,
    COALESCE((SELECT sum(mo.available_count) FROM machine_offers mo WHERE mo.machine_class_id = mc.id
               AND ${SELLABLE_OFFER('$1', slugParam)}), 0)::int AS community_available_count,
    (SELECT max(mo.observed_at) FROM machine_offers mo WHERE mo.machine_class_id = mc.id
       AND mo.provider_id IN (SELECT p.id FROM providers p WHERE p.slug = ${slugParam}))
      AS community_availability_observed_at`;
}

function catalogRow(row: Record<string, unknown>): MachineClassDetail {
  return {
    slug: str(row, 'slug'),
    displayName: str(row, 'display_name'),
    memoryGb: int(row, 'memory_gb'),
    vcpus: int(row, 'vcpus'),
    ramGb: int(row, 'ram_gb'),
    diskGb: int(row, 'disk_gb'),
    /* Read through `uc`, the third boundary of `spec/ledger.md` §2.1 for money values
     * read out of a database row. The rate is the number on this row that multiplies
     * into a charge. */
    rateUcPerHour: uc(row, 'rate_uc_per_hour'),
    available: row['available'] === true,
    availabilityObservedAt: timestampOrNull(row, 'availability_observed_at'),
    communityAvailable: row['community_available'] === true,
    communityAvailableCount: int(row, 'community_available_count'),
    communityAvailabilityObservedAt: timestampOrNull(row, 'community_availability_observed_at'),
    updatedAt: timestamp(row, 'updated_at'),
  };
}

/**
 * The catalog, cheapest first.
 *
 * Ordered by rate rather than by `sort_order`. The contract describes the 200 as "The
 * catalog, cheapest first", and `cheapestFittingClass` orders by
 * `rate_uc_per_hour, memory_gb, slug` when it picks a machine for `watt/auto`, so the
 * list a customer reads and the choice `watt/auto` makes are in the same order.
 *
 * `memory_gb, slug` break ties so that repeated calls return the same order.
 */
async function listCatalog(
  ctx: ComputeContext,
  query: { minMemoryGb: number | undefined; availableOnly: boolean },
): Promise<MachineClassView[]> {
  const where = [`mc.state = 'listed'`];
  const params: unknown[] = [freshSince(ctx), ctx.provider.slug];
  if (query.minMemoryGb !== undefined) {
    params.push(query.minMemoryGb);
    where.push(`mc.memory_gb >= $${String(params.length)}`);
  }
  if (query.availableOnly) where.push(AVAILABLE);
  params.push(COMMUNITY_PROVIDER_SLUG);
  const community = communityColumns(`$${String(params.length)}`);

  const result = await ctx.pool.query(
    `SELECT ${CLASS_COLUMNS}, ${AVAILABLE} AS available, ${community}
       FROM machine_classes mc
      WHERE ${where.join(' AND ')}
      ORDER BY mc.rate_uc_per_hour, mc.memory_gb, mc.slug`,
    params,
  );
  return result.rows.map((row) => machineClassView(catalogRow(row)));
}

/** One listed class by slug, or null. */
async function readCatalogClass(
  ctx: ComputeContext,
  slug: string,
): Promise<MachineClassView | null> {
  /* A string that cannot be a slug is answered without a query. The pattern is
   * `openapi.yaml`'s, and the answer is the same either way: `machine_class_unknown`
   * (§7). */
  if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(slug)) return null;
  const row = await ctx.pool.one(
    `SELECT ${CLASS_COLUMNS}, ${AVAILABLE} AS available, ${communityColumns('$4')}
       FROM machine_classes mc
      WHERE mc.slug = $3 AND mc.state = 'listed'`,
    [freshSince(ctx), ctx.provider.slug, slug, COMMUNITY_PROVIDER_SLUG],
  );
  return row === null ? null : machineClassView(catalogRow(row));
}

function freshSince(ctx: ComputeContext): string {
  return new Date(ctx.clock.nowMs() - OFFER_FRESHNESS_MS).toISOString();
}

/* ------------------------------------------------------------ the instance reads */

/**
 * One instance of the caller's, or `not_found`.
 *
 * The wallet is in the store's `WHERE` clause rather than compared here.
 * `spec/errors.md` §4 requires `not_found` for a resource the caller may not see, with no
 * distinction. On the access route below, a `403` would confirm to anyone who guessed
 * an instance id that it exists.
 */
async function ownInstance(
  ctx: ComputeContext,
  walletId: string,
  context: RequestContext,
): Promise<InstanceRow> {
  const instance = await pgInstanceStore(ctx.pool).findForWallet({
    walletId,
    instanceId: instanceIdOf(context),
  });
  if (instance === null) throw errors.not_found('No such machine.');
  return instance;
}

/** One instance, with its class name and the wallet's spendable balance. */
async function viewOf(ctx: ComputeContext, instance: InstanceRow): Promise<InstanceView> {
  const [names, balance] = await Promise.all([
    classNamesFor(ctx, [instance.machineClassId]),
    balanceOf(ctx.pool, instance.walletId),
  ]);
  return instanceView(instance, nameOf(names, instance.machineClassId), {
    availableUc: balance.availableUc,
  });
}

async function listInstancesView(
  ctx: ComputeContext,
  query: {
    walletId: string;
    state: InstanceState | undefined;
    cursor: string | undefined;
    limit: number | undefined;
  },
): Promise<InstanceListView> {
  const page = await pgInstanceStore(ctx.pool).listByWallet(query.walletId, {
    state: query.state,
    cursor: query.cursor,
    /* Validated here rather than left to the store's clamp, so that `limit=abc` is
     * refused as `not_an_integer` instead of silently defaulting. */
    limit: query.limit === undefined ? undefined : clampInstanceLimit(query.limit),
  });

  /* One class lookup and one balance read for the whole page. Every row belongs to the
   * same wallet, and a per-row read could quote runway from two different instants. */
  const [names, balance] = await Promise.all([
    classNamesFor(
      ctx,
      page.data.map((instance) => instance.machineClassId),
    ),
    balanceOf(ctx.pool, query.walletId),
  ]);

  return {
    data: page.data.map((instance) =>
      instanceView(instance, nameOf(names, instance.machineClassId), {
        availableUc: balance.availableUc,
      }),
    ),
    page: { next_cursor: page.nextCursor, has_more: page.hasMore },
  };
}

/**
 * The connection details, or the reason there are none. The state decides:
 *
 *   - `running` with an access blob → the details. This is the only state in which the
 *     machine is reachable, and the only one in which the customer is billed.
 *   - Before it answered (`requested`, `provisioning`, `starting`) →
 *     `instance_access_not_ready` with the state (§7).
 *   - `stopping`, `stopped`, `failed` → `instance_not_running` with the state (§7).
 *
 * `stopping` is in the last group. The machine may still answer briefly, but it is
 * already being torn down, and its host and port would stop working without notice.
 */
function accessOf(instance: InstanceRow): ReturnType<typeof instanceAccessView> {
  if (instance.state === 'running' && instance.access !== null) {
    return instanceAccessView(instance.access);
  }
  if (instance.answeredAt === null) {
    throw errors.instance_access_not_ready('That machine has not answered yet.', {
      details: { state: instance.state },
      retryAfterSeconds: 5,
    });
  }
  if (instance.state === 'running') {
    /* Answered, `running`, and no blob. This should be unreachable: one transition in
     * `advanceInstance` writes `answered_at` and `access` together. It is a separate
     * refusal because the row contradicts itself, and the customer is given the code
     * that means "wait" rather than the one that means "stopped". */
    throw errors.instance_access_not_ready('That machine has no connection details.', {
      details: { state: instance.state },
    });
  }
  throw errors.instance_not_running('That machine is not running.', {
    details: { state: instance.state },
  });
}

/**
 * Slug and display name for a set of class ids.
 *
 * There is no `state` filter, as with the same lookup on models in
 * `src/outputs/read.ts`: a machine rented last week must remain readable after its class
 * is retired.
 */
async function classNamesFor(
  ctx: ComputeContext,
  ids: readonly string[],
): Promise<Map<string, { slug: string; displayName: string }>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const result = await ctx.pool.query(
    'SELECT id, slug, display_name FROM machine_classes WHERE id = ANY($1::text[])',
    [unique],
  );
  const names = new Map<string, { slug: string; displayName: string }>();
  for (const row of result.rows) {
    names.set(str(row, 'id'), { slug: str(row, 'slug'), displayName: str(row, 'display_name') });
  }
  return names;
}

/**
 * The names for one id, or empty strings.
 *
 * A missing row cannot happen, because `fk_instances_machine_class_id_20` is a foreign
 * key. The fallback is empty strings rather than a throw so that one missing class row
 * could not make a customer's whole machine list unreadable with a 500.
 */
function nameOf(
  names: Map<string, { slug: string; displayName: string }>,
  machineClassId: string,
): { slug: string; displayName: string } {
  return names.get(machineClassId) ?? { slug: '', displayName: '' };
}

/* -------------------------------------------------------------- the rate limiter */

async function subjectOf(
  ctx: ComputeContext,
  context: RequestContext,
  routeClass: RouteClass,
  credential?: Credential,
): Promise<Subject> {
  return {
    routeClass,
    walletId: credential?.walletId ?? null,
    apiKeyId: credential?.type === 'api_key' ? credential.apiKeyId : null,
    /* Digested with the deployment's salt, never the raw address. `digestIp` refuses a
     * salt under sixteen characters. An absent `X-Forwarded-For` leaves this null, which
     * the limiter reads as "this dimension does not apply", rather than keying every
     * caller on the same value. */
    ipDigest: context.ip === undefined ? null : await digestIp(context.ip, ctx.ipSalt),
    /* Always null: x402 does not apply to machine rental (`openapi.yaml`). */
    x402Payer: null,
  };
}

async function requireWithinLimit(
  ctx: ComputeContext,
  subject: Subject,
  dimensions: readonly LimitDimension[],
): Promise<void> {
  const decision = ctx.limiter.check(subject, dimensions);
  if (!decision.allowed) {
    throw errors.rate_limited('Too many requests. Slow down and retry.', {
      details: { ...decision.details },
      retryAfterSeconds: decision.details.retry_after_seconds,
    });
  }
}

/* ------------------------------------------------------------- the request shapes */

function instanceIdOf(context: RequestContext): string {
  return context.params['instance_id'] ?? '';
}

/**
 * The body as an object, or `bad_request`.
 *
 * 400 and not 422 (§4): a body that is `7` or `null` has no field to name, so
 * `validation_failed`'s `fields` array would be empty.
 */
function objectBody(context: RequestContext): Record<string, unknown> {
  const body = context.body;
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw errors.bad_request('This endpoint takes a JSON object.');
  }
  return body as Record<string, unknown>;
}

/**
 * `InstanceCreateRequest`'s two arms, as `MachineSelector`.
 *
 * The contract's `oneOf` is exclusive: exactly one of `machine_class` or `auto` is
 * required. A request naming both is refused rather than resolved by precedence, so that
 * a caller never rents a machine they did not mean to.
 */
function selectorOf(body: Record<string, unknown>): MachineSelector {
  const named = body['machine_class'] !== undefined;
  const auto = body['auto'] !== undefined;

  if (named && auto) {
    throw fieldInvalid(
      'machine_class',
      'not_unique',
      'name a machine class or ask for auto, not both',
    );
  }
  if (named) {
    const slug = body['machine_class'];
    if (typeof slug !== 'string' || slug === '') {
      throw fieldInvalid('machine_class', 'wrong_type', 'a machine class slug is a string');
    }
    return { kind: 'class', slug };
  }
  if (auto) {
    if (body['auto'] !== true) {
      // `const: true` in the schema. `{"auto": false}` names no machine at all, so it is
      // refused.
      throw fieldInvalid('auto', 'not_in_enum', 'auto is true, or is left out');
    }
    const floor = body['min_memory_gb'];
    if (typeof floor !== 'number' || !Number.isInteger(floor)) {
      throw fieldInvalid('min_memory_gb', 'not_an_integer', 'must be a whole number of GB');
    }
    if (floor < 1) {
      throw fieldInvalid('min_memory_gb', 'below_minimum', 'must be at least 1', { min: 1 });
    }
    return { kind: 'auto', minMemoryGb: floor };
  }
  throw fieldInvalid(
    'machine_class',
    'required',
    'name a machine class, or send auto with min_memory_gb',
  );
}

/**
 * `hosting`: `supplier` unless the request says `community` (`docs/marketplace.md` D-10).
 * Any other value is refused rather than read as the default, so a typo cannot place a
 * rental somewhere the customer did not choose.
 */
function hostingOf(body: Record<string, unknown>): 'supplier' | 'community' {
  const value = body['hosting'];
  if (value === undefined) return 'supplier';
  if (value !== 'supplier' && value !== 'community') {
    throw fieldInvalid('hosting', 'not_in_enum', 'supplier or community', { allowed: ['supplier', 'community'] });
  }
  return value;
}

/** The version of the community notice the customer acknowledged, or null. */
function noticeVersionOf(body: Record<string, unknown>): string | null {
  const value = body['community_notice_version'];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > 32) {
    throw fieldInvalid('community_notice_version', 'wrong_type', 'the notice version, as GET /v1/machines names it');
  }
  return value;
}

/** `SshKeyIdList`: one to ten of the wallet's key ids, no repeats. */
function sshKeyIdsOf(body: Record<string, unknown>): string[] {
  const value = body['ssh_key_ids'];
  if (value === undefined) {
    /* Absent is treated like empty: `ssh_key_required`, raised by `createInstance`
     * before anything is held. §7 gives that specific code, and §1.1 rule 2 prefers it
     * to the generic `validation_failed`. */
    return [];
  }
  if (!Array.isArray(value)) {
    throw fieldInvalid('ssh_key_ids', 'wrong_type', 'a list of ssh key ids');
  }
  if (value.length > 10) {
    throw fieldInvalid('ssh_key_ids', 'above_maximum', 'at most ten keys', { max: 10 });
  }
  const ids: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string' || !ID_PATTERN.test(entry)) {
      throw fieldInvalid(
        `ssh_key_ids[${String(index)}]`,
        'malformed',
        'not an id from GET /v1/ssh-keys',
      );
    }
    if (ids.includes(entry)) {
      throw fieldInvalid(`ssh_key_ids[${String(index)}]`, 'not_unique', 'listed twice');
    }
    ids.push(entry);
  }
  /* The ids are not checked for existence here. `createInstance` resolves them against
   * the wallet in one query and answers `not_found` for an id that resolves to nothing,
   * including another wallet's key (§4). */
  return ids;
}

function booleanField(body: Record<string, unknown>, name: string): boolean | undefined {
  const value = body[name];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') {
    throw fieldInvalid(name, 'wrong_type', 'true or false');
  }
  return value;
}

/* ---------------------------------------------------------------- query strings */

function bearer(context: RequestContext): string | undefined {
  const header = context.headers['authorization'];
  const value = Array.isArray(header) ? header[0] : header;
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  const match = /^Bearer\s+(.*)$/i.exec(trimmed);
  return match === null ? trimmed : match[1]!.trim();
}

function singleQuery(context: RequestContext, name: string): string | undefined {
  const value = context.query[name];
  if (value === undefined) return undefined;
  const first = Array.isArray(value) ? value[0] : value;
  return first === '' ? undefined : first;
}

/**
 * A whole number from the query string, or `not_an_integer`.
 *
 * Refused rather than defaulted. `?limit=abc` falling back to 50, or
 * `?min_memory_gb=24.5` becoming 24, would leave a client believing it asked for
 * something else (`spec/ledger.md` §2.2).
 */
function integerQuery(context: RequestContext, name: string): number | undefined {
  const raw = singleQuery(context, name);
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw fieldInvalid(name, 'not_an_integer', 'must be a whole number');
  }
  return Number.parseInt(raw, 10);
}

/** `available_only`, as OpenAPI spells booleans in a query: `true` or `false`. */
function booleanQuery(context: RequestContext, name: string): boolean {
  const raw = singleQuery(context, name);
  if (raw === undefined) return false;
  if (raw !== 'true' && raw !== 'false') {
    throw fieldInvalid(name, 'not_in_enum', 'true or false');
  }
  return raw === 'true';
}

function instanceStateQuery(context: RequestContext): InstanceState | undefined {
  const raw = singleQuery(context, 'state');
  if (raw === undefined) return undefined;
  if (!(INSTANCE_STATES as readonly string[]).includes(raw)) {
    throw fieldInvalid('state', 'not_in_enum', `one of ${INSTANCE_STATES.join(', ')}`);
  }
  return raw as InstanceState;
}
