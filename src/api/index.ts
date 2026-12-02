/**
 * The API server.
 *
 * `node src/api/index.ts` runs it. The port is 8787, which is what `openapi.yaml`'s local
 * development server says.
 *
 * On startup it applies the migrations and then starts the periodic jobs:
 * reconciliation (`spec/ledger.md` §11.1, hourly in production), the outbox poller
 * (`spec/events.md` §1.1), the hour-end receipt finaliser (§8.1), and the sweepers for
 * expired holds, nonces and idempotency records.
 */

import { Pool, transaction } from '../ledger/db.ts';
import { migrate } from '../db/migrate.ts';
import { startHourlyReconciliation } from '../ledger/reconcile.ts';
import { drain, sweepPublished, type EventHandler } from '../ledger/outbox.ts';
import { finalizeElapsedHours } from '../ledger/receipts.ts';
import { sweepExpiredHolds } from '../ledger/holds.ts';
import { sweepExpired as sweepIdempotency } from '../ledger/idempotency.ts';
import { sweepNonces } from '../auth/sessions.ts';
import { enqueue } from '../ledger/outbox.ts';
import { createWattServer, type StaticPage, type WattServer } from './http.ts';
import { buildRoutes } from './routes.ts';
import { outputsContext, readObjectStoreFromEnv, readProviderFromEnv } from '../outputs/wiring.ts';
import { sweepExpiredOutputs } from '../outputs/sweep.ts';
import type { OutputsContext } from '../outputs/context.ts';
import type { ModelProvider } from '../outputs/ports.ts';
import type { ScreeningProvider } from '../safety/screening/types.ts';
import { readScreeningFromEnv } from '../providers/screening/vendor.ts';
import { loadSupplierModules, readMachineProviderFromEnv } from '../providers/machines.ts';
import { readTokenTiersFromEnv, type TokenTiers } from '../token/tiers.ts';
import {
  advancePendingDeposits,
  attributeUnsubmittedTransfers,
  type TransferTopups,
} from '../payments/transfer-topups.ts';
import { settlementScreener } from '../payments/pg/context.ts';
import { pgIncidentStore, pgSafetyIncidentStore } from './settlement.ts';
import { DenylistProvider } from '../safety/sanctions/stub-provider.ts';
import type { ChainClient } from '../chain/ports.ts';
import type { TransferLogReader } from '../chain/rpc.ts';
import { DEFAULT_RPC_URL, USDG_ADDRESS, rpcChainClient } from '../chain/rpc.ts';
import type { ObjectStore } from '../outputs/ports.ts';
import { consoleAssets } from './pages.ts';
import { computeContext, type ComputeContext } from '../compute/context.ts';
import {
  advanceInstance,
  checkRunningInstance,
  stopInstance,
  type AdvanceResult,
  type CheckResult,
} from '../compute/instances.ts';
import { pgInstanceStore } from '../compute/store.ts';
import { tickAll } from '../compute/metering.ts';
import { MachinesLiveElsewhere, reconcileMachines, refuseMachinesElsewhere } from '../compute/reconcile.ts';
import { ProviderHasNoCatalog, syncOffers } from '../compute/sync.ts';
import { COMMUNITY_PROVIDER_SLUG, type MachineProvider } from '../compute/ports.ts';
import { demoCredit, readDemoCredit } from './demo-credit.ts';
import { readBootConfig, type BootConfig } from './boot.ts';
import {
  IMAGE_REF_PATTERN,
  marketplaceContext,
  type Admission,
  type Dialer,
  type MarketplaceContext,
} from '../marketplace/context.ts';
import { communityProvider, ensureCommunityRows } from '../marketplace/provider.ts';
import { communityGate } from '../marketplace/customers.ts';
import { runProberPass, sshBannerDialer } from '../marketplace/prober.ts';
import { MARKETPLACE_LOOP_MS } from '../marketplace/constants.ts';
import { runCheckScheduler, runDeadlines, runLostDetector, runStopper } from '../marketplace/loops.ts';
import type { SanctionsProvider } from '../safety/sanctions/types.ts';

export { readBootConfig, BootError, type BootConfig } from './boot.ts';
export { createWattServer, type StaticPage, type WattServer } from './http.ts';
export { consoleAssets, type ConsoleAssets } from './pages.ts';
export { demoCredit, readDemoCredit, type DemoCreditGrant } from './demo-credit.ts';
export { buildRoutes } from './routes.ts';
export * from './errors.ts';

export type AppOptions = {
  readonly databaseUrl: string;
  readonly ipSalt: string;
  readonly version?: string;
  readonly now?: () => Date;
  readonly poolMax?: number;
  readonly log?: (line: Record<string, unknown>) => void;
  /** Served before the route table. Empty in tests, so a test sees the API alone. */
  readonly pages?: readonly StaticPage[];
  /**
   * Demo-only promotional credit on first sign-in, in micro-credits. See
   * `demo-credit.ts`. This is the amount rather than the grant itself, because the grant
   * needs the pool this function creates.
   */
  readonly demoCreditUc?: number;
  /**
   * The model provider. Omitted, the deployment refuses every generation with
   * `dependency_unavailable`.
   */
  readonly provider?: ModelProvider;
  /**
   * The screening vendor. Omitted, the result gate refuses every delivery, which is what
   * `GATES.md` G-3 requires of a deployment with no vendor configured.
   */
  readonly screeningProvider?: ScreeningProvider;
  /**
   * Top-ups by plain USDG transfer. Omitted, the two top-up writes stay unmounted.
   *
   * The chain and the sanctions list are passed in, because both are reads of the
   * outside world that a test must be able to script. The screener that writes the
   * wallet's cached status is built here, from the pool.
   */
  readonly deposits?: {
    readonly chain: ChainClient;
    /** For crediting a transfer nobody submitted. See `attributeUnsubmittedTransfers`. */
    readonly logs?: TransferLogReader;
    readonly treasuryAddress: string;
    readonly usdgAddress: string;
    readonly sanctions: DenylistProvider;
    readonly receiptWaitMs?: number;
  };
  /**
   * Hosts the console is served from, which a sign-in message may name instead of the
   * canonical domain. See `signInDomainFrom` for why it is a list and not the request.
   */
  readonly signInDomains?: readonly string[];
  /**
   * What holding the token lets a wallet do. The boot reads it from `WATT_TOKEN_TIERS`;
   * a caller that passes none gets a deployment where every wallet has one machine.
   */
  readonly tokenTiers?: TokenTiers;
  /** Supplied by a test that needs to hold the object store. Built here otherwise. */
  readonly outputs?: OutputsContext;
  /** Where delivered bytes live. Omitted, they live in this process and die with it. */
  readonly store?: ObjectStore;
  /**
   * The machine-renting dependencies. Supplied by a test that needs to hold the
   * provider; built here otherwise, with a provider that refuses, so an unconfigured
   * deployment answers `dependency_unavailable`.
   */
  readonly compute?: ComputeContext;
  /**
   * Classes the catalog declares as deliberately sold under cost.
   *
   * Passed in rather than read from the fixture, because the fixture refuses to load
   * outside development. Without it the offer sync would report a deliberate loss as
   * an error on every pass.
   */
  readonly declaredLossLeaders?: readonly string[];
  /** How long a running machine must stay gone before it is stopped. `DROP_RECHECK_MS` by default. */
  readonly machineDropRecheckMs?: number;
  /**
   * Community hosts (`docs/marketplace.md`). Omitted, the routes are served and nothing is
   * offered: no image means no GPU is allocatable, and no sanctions list means nobody can
   * become a host or be paid. The community provider row is created disabled either way.
   */
  readonly marketplace?: {
    /** `<repository>@sha256:<digest>`, one of those compiled into the agent release (D-8). */
    readonly imageRef?: string | null;
    readonly admission?: Partial<Admission>;
    /** Screens a host's wallet. Defaults to the deposit path's sanctions list. */
    readonly sanctions?: SanctionsProvider;
    readonly dialer?: Dialer;
    readonly canaries?: readonly { readonly host: string; readonly port: number }[];
    /** Proxies in front of the API that append to `X-Forwarded-For`. One by default. */
    readonly trustedProxyHops?: number;
  };
};

export type App = {
  readonly server: WattServer;
  readonly pool: Pool;
  /** The outputs dependencies this app is running with, including its object store. */
  readonly outputs: OutputsContext;
  /** Runs the periodic jobs once. Exposed so a test can trigger them deterministically. */
  runJobsOnce: (nowIso: string) => Promise<void>;
  /**
   * One pass of the machine jobs, exposed for the same reason.
   *
   * These run on their own interval rather than inside `runJobsOnce`, because a provider
   * call is capped at thirty seconds and the money pass is sequential.
   */
  runMachineJobsOnce: (nowIso: string) => Promise<void>;
  /** One pass of the deposit watcher: confirmations, and the credit at depth. */
  runDepositJobsOnce: (options?: { readonly scan?: boolean }) => Promise<void>;
  /**
   * One pass of the community-hosts loops: the prober, the lost detector, the deadlines
   * and the stopper, in that order (`docs/marketplace.md` §10.3).
   */
  runMarketplaceJobsOnce: () => Promise<void>;
  /** The community-hosts dependencies this app is running with. */
  readonly marketplace: MarketplaceContext;
  startJobs: () => () => void;
  close: () => Promise<void>;
};

export async function createApp(options: AppOptions): Promise<App> {
  const pool = Pool.fromUrl(options.databaseUrl, { max: options.poolMax ?? 10 });
  await migrate(pool);

  /* The job loop and the routes must share one outputs context, so that the sweep
   * deletes from the object store the routes serve from. */
  const outputs =
    options.outputs ??
    outputsContext({
      pool,
      ipSalt: options.ipSalt,
      now: options.now ?? (() => new Date()),
      ...(options.provider === undefined ? {} : { provider: options.provider }),
      ...(options.screeningProvider === undefined
        ? {}
        : { screeningProvider: options.screeningProvider }),
      ...(options.store === undefined ? {} : { store: options.store }),
    });

  /* The job loop and the routes must also share one compute context, so that the loop
   * polls the provider the routes allocated against. The provider comes from the
   * environment. Without one, `computeContext` supplies a provider that refuses, and an
   * unconfigured deployment answers the operation and charges nothing. */
  const machines = options.compute === undefined ? readMachineProviderFromEnv() : null;

  /* The community network, built before the compute context it joins. Its provider row
   * and offers exist from the first boot, created disabled (D-21): routing must be able to
   * place a community instance whatever the operator has switched on. */
  const now = options.now ?? (() => new Date());
  const sanctionsProvider = options.marketplace?.sanctions ?? options.deposits?.sanctions;
  const marketplace = marketplaceContext({
    pool,
    now,
    screener:
      sanctionsProvider === undefined
        ? null
        : settlementScreener({
            pool,
            provider: sanctionsProvider,
            incidents: pgSafetyIncidentStore(pool),
            clock: { nowMs: () => now().getTime() },
          }),
    imageRef: options.marketplace?.imageRef ?? null,
    ...(options.marketplace?.admission === undefined ? {} : { admission: options.marketplace.admission }),
    dialer: options.marketplace?.dialer ?? sshBannerDialer,
    canaries: options.marketplace?.canaries ?? [],
    ...(options.marketplace?.trustedProxyHops === undefined ? {} : { trustedProxyHops: options.marketplace.trustedProxyHops }),
  });
  await ensureCommunityRows(pool, now().toISOString());

  const compute =
    options.compute ??
    computeContext({
      pool,
      ipSalt: options.ipSalt,
      now,
      ...(machines === null ? {} : { provider: machines.provider }),
      others: [communityProvider(marketplace)],
      communityGate: communityGate(marketplace),
      ...(options.tokenTiers === undefined ? {} : { tiers: options.tokenTiers }),
    });

  /* Before anything polls, meters or serves: a machine live at a provider this deployment
   * does not rent from is one it could neither stop nor find. */
  try {
    await refuseMachinesElsewhere(pool, compute.providers.slugs);
  } catch (error: unknown) {
    await pool.end();
    throw error;
  }

  const incidents = pgIncidentStore(pool);
  const deposits: TransferTopups | undefined =
    options.deposits === undefined
      ? undefined
      : {
          chain: options.deposits.chain,
          treasuryAddress: options.deposits.treasuryAddress.toLowerCase(),
          usdgAddress: options.deposits.usdgAddress.toLowerCase(),
          sanctions: settlementScreener({
            pool,
            provider: options.deposits.sanctions,
            incidents: pgSafetyIncidentStore(pool),
            clock: { nowMs: () => Date.now() },
          }),
          incidents,
          ...(options.deposits.logs === undefined ? {} : { logs: options.deposits.logs }),
          ...(options.deposits.receiptWaitMs === undefined
            ? {}
            : { receiptWaitMs: options.deposits.receiptWaitMs }),
        };

  const server = createWattServer({
    routes: buildRoutes({
      pool,
      auth: {
        ipSalt: options.ipSalt,
        ...(options.signInDomains === undefined ? {} : { signInDomains: options.signInDomains }),
      },
      compute,
      marketplace,
      ...(deposits === undefined ? {} : { deposits }),
      ...(options.version === undefined ? {} : { version: options.version }),
      ...(options.demoCreditUc === undefined
        ? {}
        : { demoCredit: demoCredit(pool, options.demoCreditUc) }),
      outputs,
    }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.log === undefined ? {} : { log: options.log }),
    ...(options.pages === undefined ? {} : { pages: options.pages }),
  });

  /**
   * The hour-end half of §8.1: a receipt becomes `final` at the earlier of its hour
   * ending or its subject ending. `charge()` handles the subject; this handles the hour,
   * and emits `receipt.finalized` so the receipt can be sealed.
   */
  const finalizeReceipts = async (nowIso: string): Promise<number> => {
    const finalized = await transaction(pool, async (tx) => {
      const rows = await finalizeElapsedHours(tx, nowIso);
      for (const receipt of rows) {
        await enqueue(tx, {
          name: 'receipt.finalized',
          walletId: receipt.walletId,
          ref: { type: 'receipt', id: receipt.id },
          occurredAt: nowIso,
          payload: {
            receipt_id: receipt.id,
            hour: receipt.hour,
            kind: receipt.kind,
            amount_uc: receipt.amountUc,
            ref: { type: receipt.refType, id: receipt.refId },
          },
        });
      }
      return rows;
    });
    return finalized.length;
  };

  const handlers = new Map<string, readonly EventHandler[]>();

  /* ------------------------------------------------------------- machines
   *
   * The job loop calls three entry points from `src/compute`: `advanceInstance`,
   * `tickAll` and the reconciler. Without them an allocated machine never gets
   * `answered_at`, the customer never receives its address, no second is charged, and
   * the machine is never given up.
   */

  /** When each booting instance may next be polled. In-process; losing it costs a poll. */
  const nextPollAt = new Map<string, number>();

  /**
   * How long to wait before polling a given machine again, by how long it has been
   * coming up.
   *
   * Five seconds for the first minute, because `routes.ts` answers
   * `instance_access_not_ready` with `retryAfterSeconds: 5` and the server's own view
   * should not be staler than what it tells the customer to wait. After that the
   * interval grows, because a provider's rate limit is a budget: a flat five seconds is
   * twelve requests a minute for every booting machine.
   */
  const pollIntervalMs = (ageMs: number): number =>
    ageMs < 60_000 ? 5_000 : ageMs < 120_000 ? 10_000 : 20_000;

  /** At most this many provider calls in one pass, so one busy minute cannot spend the day's budget. */
  const POLL_MAX_PER_PASS = 12;

  const pollBootingMachines = async (): Promise<void> => {
    const store = pgInstanceStore(pool);
    const booting = (await store.listLive()).filter(
      (row) => row.state === 'provisioning' || row.state === 'starting',
    );

    const live = new Set(booting.map((row) => row.id));
    for (const id of [...nextPollAt.keys()]) if (!live.has(id)) nextPollAt.delete(id);

    const due = booting.filter((row) => (nextPollAt.get(row.id) ?? 0) <= now().getTime());
    if (due.length > POLL_MAX_PER_PASS) {
      options.log?.({
        level: 'error',
        message: 'more booting machines than the poll budget; the ones past it keep their deadline running',
        due: due.length,
        cap: POLL_MAX_PER_PASS,
      });
    }

    for (const row of due.slice(0, POLL_MAX_PER_PASS)) {
      /* The clock is read here, once per machine, not once per pass. `advanceInstance`
       * writes this instant verbatim as `answered_at`, which is the meter's zero, and a
       * pass can take minutes. One clock read for the pass would backdate the meter to
       * before the machine was observed reachable, and bill for it. The clock is the
       * deployment's, so the meter's zero is on the same clock as a community rental's
       * other instants. */
      const atIso = now().toISOString();
      let result: AdvanceResult;
      try {
        result = await advanceInstance(
          { pool, provider: compute.provider, providers: compute.providers, meter: compute.meter },
          { instanceId: row.id, nowIso: atIso },
        );
      } catch (error: unknown) {
        options.log?.({
          level: 'error',
          message: 'advancing a machine threw',
          instance_id: row.id,
          error: error instanceof Error ? error.message : String(error),
        });
        nextPollAt.set(row.id, now().getTime() + 20_000);
        continue;
      }

      if (result.kind === 'waiting' || result.kind === 'unreachable') {
        const ageMs = now().getTime() - Date.parse(row.requestedAt);
        nextPollAt.set(row.id, now().getTime() + pollIntervalMs(ageMs));
        continue;
      }
      if (result.kind === 'gave_up') {
        /* Logged as an error, because `abandon` destroys the provider instance best
         * effort and swallows the failure. The row is terminal by then, so only the
         * reconciler will find a machine that survived. */
        options.log?.({
          level: 'warn',
          message: 'gave up on a machine; if its destroy failed the reconciler will find it',
          instance_id: row.id,
          reason: result.reason,
        });
      }
      nextPollAt.delete(row.id);
    }
  };

  const meterRunningMachines = async (nowIso: string): Promise<void> => {
    const run = await tickAll(pool, {
      nowIso,
      /* The meter decided this wallet can no longer pay, so the machine is stopped:
       * destroyed at the provider, meter closed, row stopped with `balance_exhausted`.
       * A machine nobody can pay for is billed to the platform by the provider every
       * second it stays up.
       *
       * The stop is recorded at the instant the meter refused, not now, so it lands in
       * the hour the money ran out. An unreachable provider still closes the meter
       * (`providerDestroyed: false`); the reconciler finds that machine and destroys
       * it, because a stopped row no longer claims it. */
      stop: async (request) => {
        const stopped = await stopInstance(
          { pool, provider: compute.provider, providers: compute.providers, meter: compute.meter },
          { instanceId: request.instanceId, reason: request.reason, nowIso: request.occurredAt },
        );
        options.log?.({
          level: stopped.providerDestroyed ? 'info' : 'warn',
          message: stopped.providerDestroyed
            ? 'stopped a machine that could no longer be billed'
            : 'closed the meter on a machine that could no longer be billed; the provider did not answer the destroy, so the reconciler will',
          reason: request.reason,
          instance_id: request.instanceId,
          wallet_id: request.walletId,
        });
      },
    });
    for (const failure of run.failures) {
      /* A tick that threw, or a stop that threw. Both are logged as errors; the next
       * pass tries again, because a machine still `running` is still listed. */
      options.log?.({
        level: 'error',
        message: 'metering or stopping a machine failed',
        instance_id: failure.instanceId,
        error: failure.error.message,
      });
    }
  };

  /**
   * Copies what each provider is selling onto the offers the catalog quotes from.
   *
   * `views.ts` treats an offer not seen for ten minutes as no offer at all, so without
   * this job every class shows as unavailable.
   *
   * It never changes a price. A supplier moving its own prices is not a decision about
   * the catalog's. It reports when a cost has risen past a price.
   */
  /* Once per adapter: each provider's offers are its own rows, and a community GPU's
   * availability says nothing about the supplier's. */
  const syncProviderOffers = async (nowIso: string): Promise<void> => {
    for (const provider of compute.providers.all) await syncOffersOf(provider, nowIso);
  };

  const syncOffersOf = async (provider: MachineProvider, nowIso: string): Promise<void> => {
    /* A class listed since boot gets its community offer here, created disabled like the
     * rest, so the sync below has a row to write. */
    if (provider.slug === COMMUNITY_PROVIDER_SLUG) await ensureCommunityRows(pool, nowIso);
    let result;
    try {
      result = await syncOffers(pool, {
        provider,
        nowIso,
        declaredLossLeaders: options.declaredLossLeaders ?? [],
      });
    } catch (error: unknown) {
      if (error instanceof ProviderHasNoCatalog) {
        /* Once, not every minute: a provider with no catalog is a standing arrangement
         * and not an incident. */
        if (!warnedNoCatalog.has(error.providerSlug)) {
          warnedNoCatalog.add(error.providerSlug);
          options.log?.({ level: 'warn', message: error.message, provider: error.providerSlug });
        }
        return;
      }
      throw error;
    }
    const reportedBelowCost = reportedFor(belowCostBySlug, provider.slug);
    const reportedOverCeiling = reportedFor(overCeilingBySlug, provider.slug);

    /* A supplier raising a price turns a margin into a loss, and this is the only place
     * that reads a supplier's price list.
     *
     * It is reported once when it starts and once when it ends, not on every pass. A
     * deliberate loss leader is below cost on every pass, and a constant alert would
     * hide the one that matters. */
    const below = edges(reportedBelowCost, result.nowBelowCost);
    for (const entry of below.started) {
      options.log?.({
        level: 'error',
        message: 'a class now costs at least what we sell it for',
        slug: entry.slug,
        rate_uc_per_hour: entry.rateUc,
        cost_uc_per_hour: entry.costUc,
      });
    }
    for (const slug of below.ended) options.log?.({ level: 'info', message: 'a class is back above cost', slug });

    /* Off sale rather than below cost, so the error above does not fire for it. Without
     * this line the class would read as sold out. */
    const over = edges(reportedOverCeiling, result.overCeiling);
    for (const entry of over.started) {
      options.log?.({
        level: 'warn',
        message: 'a class is off sale: its cheapest free machine costs more than its rate less the margin floor',
        slug: entry.slug,
        ceiling_uc_per_hour: entry.ceilingUc,
        cost_uc_per_hour: entry.costUc,
      });
    }
    for (const slug of over.ended) options.log?.({ level: 'info', message: 'a class is no longer over its price ceiling', slug });
  };
  const warnedNoCatalog = new Set<string>();
  const belowCostBySlug = new Map<string, Set<string>>();
  const overCeilingBySlug = new Map<string, Set<string>>();
  const reportedFor = (by: Map<string, Set<string>>, slug: string): Set<string> => {
    const found = by.get(slug);
    if (found !== undefined) return found;
    const fresh = new Set<string>();
    by.set(slug, fresh);
    return fresh;
  };

  /**
   * One provider call per adapter. The cadence belongs to the interval, not to this
   * function, so a test that drives it always runs a real reconciliation.
   */
  const reconcileProviderMachines = async (nowIso: string): Promise<void> => {
    /* Each adapter is asked what it is holding: a machine is reconciled at the provider
     * it is at, and a lost one at one provider is invisible from another. */
    for (const provider of compute.providers.all) {
      const result = await reconcileMachines({ pool, provider }, { nowIso });
      if (result.adopted.length > 0 || result.destroyed.length > 0 || result.undestroyed.length > 0) {
        options.log?.({
          level: result.undestroyed.length > 0 ? 'error' : 'warn',
          message: 'reconciled what the provider is holding against what we think it is holding',
          provider: provider.slug,
          adopted: result.adopted.length,
          destroyed: result.destroyed.length,
          still_running: result.undestroyed.length,
        });
      }
    }
  };

  /** When each running machine was last asked after. In-process; losing it costs a poll. */
  const checkedAt = new Map<string, number>();
  /** At most this many provider calls a pass, for `POLL_MAX_PER_PASS`'s reason. */
  const RUNNING_CHECK_MAX_PER_PASS = 20;

  /**
   * The converse of the reconciler: what we believe is running, asked of the provider.
   *
   * Nothing else asks once a machine has answered. The meter charges by the clock, so
   * without this a machine the provider took away would be billed to its customer until
   * they noticed. It runs on the reconciler's interval, so a drop is billed for at most
   * a couple of minutes.
   */
  const checkRunningMachines = async (): Promise<void> => {
    const running = (await pgInstanceStore(pool).listLive()).filter((row) => row.state === 'running');
    const live = new Set(running.map((row) => row.id));
    for (const id of [...checkedAt.keys()]) if (!live.has(id)) checkedAt.delete(id);
    /* Longest unasked first, so a fleet past the cap is still asked after in turn. */
    const due = [...running].sort((a, b) => (checkedAt.get(a.id) ?? 0) - (checkedAt.get(b.id) ?? 0));

    for (const row of due.slice(0, RUNNING_CHECK_MAX_PER_PASS)) {
      checkedAt.set(row.id, now().getTime());
      let result: CheckResult;
      try {
        result = await checkRunningInstance(
          { pool, provider: compute.provider, providers: compute.providers, meter: compute.meter },
          {
            instanceId: row.id,
            /* Per machine, for the poller's reason: it is where the meter stops. */
            nowIso: now().toISOString(),
            ...(options.machineDropRecheckMs === undefined ? {} : { recheckMs: options.machineDropRecheckMs }),
          },
        );
      } catch (error: unknown) {
        options.log?.({
          level: 'error',
          message: 'checking a running machine threw',
          instance_id: row.id,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (result.kind === 'dropped') {
        options.log?.({
          level: 'warn',
          message: 'the provider no longer has a running machine, so its meter is closed',
          instance_id: row.id,
          wallet_id: row.walletId,
          provider_destroyed: result.stopped.providerDestroyed,
        });
      }
    }
  };

  const runJobsOnce = async (nowIso: string): Promise<void> => {
    await finalizeReceipts(nowIso);
    /* The meter runs before the drain, because every nonzero tick enqueues
     * `ledger.charged` and `balance.changed`. It runs before the hold sweep, because
     * the first successful tick releases the start hold and the sweeper raises an alert
     * for a swept hold whose instance is still live. It makes no provider calls, so it
     * cannot stall the pass.
     *
     * The 24-hour output sweep (§6.2) follows. Without it delivered files and prompts
     * outlive the retention window, and a day-old output answers `internal_error`
     * instead of `output_expired`. `jobs.test.ts` asserts that this pass calls it. */
    await meterRunningMachines(nowIso);
    await sweepExpiredOutputs(pool, outputs.store, { nowIso });
    await drain(pool, handlers, { nowIso });
    await sweepExpiredHolds(pool, nowIso);
    await sweepNonces(pool, nowIso);
    await sweepIdempotency(pool, Date.parse(nowIso));
    await sweepPublished(pool, Date.parse(nowIso));
  };

  const startJobs = (): (() => void) => {
    const stopReconcile = startHourlyReconciliation(pool);
    // The outbox poller runs far more often than the reconciliation: §1.1 wants events
    // delivered promptly, and §11.1 wants the ledger checked hourly.
    /* One pass at a time. The jobs are individually safe under concurrency, but
     * overlapping passes turn a slow database into a growing pile of work against the
     * same rows. A skipped tick costs nothing; the next one is five seconds away. */
    let running = false;
    const poller = setInterval(() => {
      if (running) return;
      running = true;
      void runJobsOnce(new Date().toISOString())
        .catch((error: unknown) => console.error('jobs failed', error))
        .finally(() => {
          running = false;
        });
    }, 5_000);
    poller.unref?.();

    /* A second interval rather than more awaits in the pass above. Every provider call
     * is capped at 30 seconds, and that pass is sequential under one flag: one hung poll
     * would hold up the receipt finaliser, the outbox drain, the hold sweep and the
     * meter behind it. */
    let pollRunning = false;
    const machines = setInterval(() => {
      if (pollRunning) return;
      pollRunning = true;
      void pollBootingMachines()
        .catch((error: unknown) => console.error('polling machines failed', error))
        .finally(() => {
          pollRunning = false;
        });
    }, 5_000);
    machines.unref?.();

    /* A minute, against the ten-minute window `views.ts` calls an offer stale. Often
     * enough that an offer is never close to expiring, rare enough to be sixty requests
     * an hour out of a daily budget in the tens of thousands. */
    let syncRunning = false;
    const offers = setInterval(() => {
      if (syncRunning) return;
      syncRunning = true;
      void syncProviderOffers(new Date().toISOString())
        .catch((error: unknown) => console.error('syncing offers failed', error))
        .finally(() => {
          syncRunning = false;
        });
    }, 60_000);
    offers.unref?.();

    /* Deposits on their own interval, for the reason machines have one: every pass is
     * network reads, and a slow RPC must not hold the money pass. Ten seconds against
     * twelve confirmations of a chain that makes a block every quarter-second, so a
     * customer's credit lands within a pass or two of being final. */
    let depositsRunning = false;
    const depositWatcher = setInterval(() => {
      if (depositsRunning) return;
      depositsRunning = true;
      void runDepositJobsOnce()
        .catch((error: unknown) => console.error('advancing deposits failed', error))
        .finally(() => {
          depositsRunning = false;
        });
    }, 10_000);
    depositWatcher.unref?.();

    /* Its own interval, because what it catches is rare and each pass is a provider
     * request. Two minutes is a leaked machine costing at most two minutes before
     * anything notices, against twelve requests an hour of budget. */
    /* The community-hosts loops on their own five seconds, for the reason machines have
     * theirs: a probe is a network call with a timeout, and the money pass must not wait
     * on one. A prober pass is bounded (`PROBE_PASS_BUDGET_MS`), so the passes keep coming
     * well inside the time after which the prober counts as stale. */
    let marketplaceRunning = false;
    const communityLoops = setInterval(() => {
      if (marketplaceRunning) return;
      marketplaceRunning = true;
      void runMarketplaceJobsOnce()
        .catch((error: unknown) => console.error('community hosts loops failed', error))
        .finally(() => {
          marketplaceRunning = false;
        });
    }, MARKETPLACE_LOOP_MS);
    communityLoops.unref?.();

    let reconcileRunning = false;
    const reconciler = setInterval(() => {
      if (reconcileRunning) return;
      reconcileRunning = true;
      void reconcileProviderMachines(new Date().toISOString())
        .catch((error: unknown) => console.error('reconciling machines failed', error))
        /* After, and whether or not that failed: they ask different questions. */
        .then(() => checkRunningMachines())
        .catch((error: unknown) => console.error('checking running machines failed', error))
        .finally(() => {
          reconcileRunning = false;
        });
    }, 120_000);
    reconciler.unref?.();

    return () => {
      stopReconcile();
      clearInterval(poller);
      clearInterval(machines);
      clearInterval(offers);
      clearInterval(depositWatcher);
      clearInterval(reconciler);
      clearInterval(communityLoops);
    };
  };

  /**
   * Every pending deposit, advanced: confirmations counted, and the credit at depth 12
   * through the ledger. A deposit that fails to advance is logged and retried on the next
   * pass; it never holds the others back.
   */
  let lastScanMs = 0;
  const runDepositJobsOnce = async (options_: { readonly scan?: boolean } = {}): Promise<void> => {
    if (deposits === undefined) return;
    /* The net under a deposit nobody submitted, once a minute rather than every pass:
     * it reads the chain per wallet with an open intent. */
    const nowMs = Date.now();
    if (options_.scan === true || nowMs - lastScanMs >= 60_000) {
      lastScanMs = nowMs;
      const scan = await attributeUnsubmittedTransfers(pool, deposits, new Date(nowMs).toISOString());
      if (scan.attributed > 0) {
        options.log?.({ level: 'warn', message: 'credited a deposit nobody submitted', attributed: scan.attributed });
      }
    }
    const run = await advancePendingDeposits(pool, deposits);
    if (run.credited > 0) options.log?.({ level: 'info', message: 'credited deposits', credited: run.credited });
    for (const failure of run.failures) {
      options.log?.({ level: 'error', message: 'advancing a deposit failed', detail: failure });
    }
  };

  const runMachineJobsOnce = async (nowIso: string): Promise<void> => {
    await pollBootingMachines();
    await syncProviderOffers(nowIso);
    await reconcileProviderMachines(nowIso);
    await checkRunningMachines();
  };

  /* ------------------------------------------------------------- community hosts
   *
   * The prober first, so the detectors see this pass's probes; then the detectors, which
   * only record that a job ended; then the stopper, which stops those jobs' instances
   * after the detectors' transactions committed (`docs/marketplace.md` §10.5). No step
   * waits on another's locks, and each logs and carries on rather than holding up the
   * rest: a host's machine is somebody's rental, and a stalled pass is billing paused.
   */
  let lastCheckScheduleMs = 0;
  const runMarketplaceJobsOnce = async (): Promise<void> => {
    const step = async (name: string, run: () => Promise<unknown>): Promise<void> => {
      try {
        await run();
      } catch (error: unknown) {
        options.log?.({
          level: 'error',
          message: `community hosts: the ${name} pass failed`,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };
    await step('prober', async () => {
      const report = await runProberPass(marketplace);
      if (!report.healthy) {
        options.log?.({ level: 'error', message: 'community hosts: the prober is unhealthy; billing on host GPUs is frozen' });
      }
    });
    await step('lost detector', () => runLostDetector(marketplace));
    await step('deadlines', () => runDeadlines(marketplace));
    await step('stopper', async () => {
      const report = await runStopper(marketplace, {
        pool,
        provider: compute.provider,
        providers: compute.providers,
        meter: compute.meter,
      });
      for (const failure of report.failures) {
        options.log?.({ level: 'error', message: 'community hosts: stopping an ended rental failed', ...failure });
      }
    });
    if (marketplace.clock.nowMs() - lastCheckScheduleMs >= 60_000) {
      lastCheckScheduleMs = marketplace.clock.nowMs();
      await step('check scheduler', () => runCheckScheduler(marketplace));
    }
  };

  return {
    server,
    pool,
    outputs,
    runJobsOnce,
    runMachineJobsOnce,
    runDepositJobsOnce,
    runMarketplaceJobsOnce,
    marketplace,
    startJobs,
    close: async () => {
      await server.close();
      await pool.end();
    },
  };
}

/**
 * What joined a report since the last pass and what left it, with the report remembered:
 * for a line said when something starts and when it ends, not on every pass.
 */
function edges<T extends { readonly slug: string }>(
  reported: Set<string>,
  current: readonly T[],
): { readonly started: readonly T[]; readonly ended: readonly string[] } {
  const now = new Set(current.map((entry) => entry.slug));
  const started = current.filter((entry) => !reported.has(entry.slug));
  const ended = [...reported].filter((slug) => !now.has(slug));
  reported.clear();
  for (const slug of now) reported.add(slug);
  return { started, ended };
}

async function main(): Promise<void> {
  let config: BootConfig;
  try {
    config = readBootConfig(process.env);
  } catch (error: unknown) {
    // Every environment refusal arrives here, including `TreasuryKeyError`, and each
    // one stops the boot. A treasury key found in the environment must not be reported
    // and then ignored.
    console.error(`api: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }

  let machineProvider: ReturnType<typeof readMachineProviderFromEnv>;
  try {
    await loadSupplierModules();
    machineProvider = readMachineProviderFromEnv();
  } catch (error: unknown) {
    /* A supplier named wrong, or named without its key, stops the boot like any other
     * refusal above: guessing another would rent from the one nobody chose. */
    console.error(`api: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  const deposits = await readDepositsFromEnv(process.env, config.treasury.address);
  if ('off' in deposits) console.warn(`api: deposits are off: ${deposits.off}`);
  const console_ = consoleAssets();

  /* Reading it here rather than in `createApp` keeps the environment in one place: a
   * test builds the app with an explicit grant or without one, and never by setting a
   * variable on the process. */
  const credit = readDemoCredit(process.env);
  if (credit !== null && 'problem' in credit) console.warn(`api: ${credit.problem}`);
  const grantOnSignIn = credit !== null && 'amountUc' in credit ? credit.amountUc : null;

  const community = readCommunityFromEnv(process.env);
  if ('problem' in community) {
    console.error(`api: ${community.problem}`);
    process.exitCode = 1;
    return;
  }

  let tiers: TokenTiers | null;
  try {
    tiers = readTokenTiersFromEnv(process.env, {
      rpcUrl: (process.env['ROBINHOOD_RPC_URL'] ?? DEFAULT_RPC_URL).trim(),
      now: () => new Date(),
      log: (line) => console.warn(JSON.stringify(line)),
    });
  } catch (error: unknown) {
    console.error(`api: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  console.warn(
    tiers === null
      ? 'api: token tiers are off: every wallet has one machine'
      : `api: token tiers: ${tiers.tiers.map((tier) => `${tier.name} from ${String(tier.minTokens)} WATT, ${String(tier.machineLimit)} machines`).join('; ')}`,
  );

  const objects = readObjectStoreFromEnv(process.env);
  /* The vendors are read here rather than in `outputs/wiring.ts`: G-3 forbids the
   * delivery path from naming a safety category, and `gates.test.ts` enforces it. */
  const screening = readScreeningFromEnv(process.env);
  console.warn(`api: ${screening.summary}`);

  const configured = readProviderFromEnv(process.env, screening.promptLayer);
  if (configured !== null && 'problem' in configured) console.warn(`api: ${configured.problem}`);
  if (configured !== null && 'warning' in configured) console.warn(`api: ${configured.warning}`);
  const provider = configured !== null && 'provider' in configured ? configured : null;

  let app: App;
  try {
    app = await createApp({
      databaseUrl: config.databaseUrl,
      ipSalt: config.ipSalt,
      version: config.version,
      pages: console_.pages,
      ...(grantOnSignIn === null ? {} : { demoCreditUc: grantOnSignIn }),
      ...(provider === null ? {} : { provider: provider.provider }),
      /* The provider that made the bytes decides which gate answers for them. The
       * placeholder brings its own provenance screener and that one wins, because its
       * output is this process's own and contains no third-party content to screen. A
       * real model brings none and falls through to the vendors, where the result gate
       * stays shut until a CSAM classifier is configured. */
      ...(provider?.screeningProvider !== undefined
        ? { screeningProvider: provider.screeningProvider }
        : screening.screeningProvider === null
          ? {}
          : { screeningProvider: screening.screeningProvider }),
      ...(objects === null ? {} : { store: objects.store }),
      ...('off' in deposits ? {} : { deposits: deposits.on }),
      signInDomains: signInDomainsFromEnv(process.env),
      marketplace: community.settings,
      ...(tiers === null ? {} : { tokenTiers: tiers }),
    });
  } catch (error: unknown) {
    /* A supplier switched with machines still live at the old one: refused like a bad
     * variable, with what to do, rather than as a stack trace. */
    if (!(error instanceof MachinesLiveElsewhere)) throw error;
    console.error(`api: ${error.message}`);
    process.exitCode = 1;
    return;
  }
  // `0.0.0.0` unless told otherwise. A container platform routes to the process over the
  // container network, so the loopback default that suits the tests would make a
  // deployed server unreachable.
  const host = process.env['HOST'] ?? '0.0.0.0';
  const bound = await app.server.listen(config.port, host);
  app.startJobs();
  console.log(
    JSON.stringify({
      level: 'info',
      message: 'watt api listening',
      host,
      port: bound,
      /* Whether the console is served, and when it is not, which file is missing. */
      console: console_.missing.length === 0 ? 'served at /' : `missing ${console_.missing.join(', ')}`,
      demo_credit_uc: grantOnSignIn,
      /* Which store: with "in process", a delivery link does not survive the next
       * deploy. */
      objects: objects === null ? 'in process — files are lost on restart' : objects.where,
      provider:
        provider === null
          ? 'none — generations refuse with dependency_unavailable'
          : `${provider.provider.slug} (result gate: ${provider.screeningProvider?.name ?? screening.screeningProvider?.name ?? 'no vendor — every delivery refuses'})`,
      /* Which supplier the machines come from, and which of its price tiers. */
      machines: machineProvider === null
        ? 'none — renting refuses with dependency_unavailable'
        : machineProvider.where,
      treasury: config.treasury.address,
      community_hosts: community.where,
      deposits: 'off' in deposits ? `off — ${deposits.off}` : deposits.where,
      signer: config.treasury.signerRef,
    }),
  );
}


/**
 * The deposit path's two reads of the world, from the environment.
 *
 * On unless `WATT_DEPOSITS=off`. It needs no secret: the RPC is public, the treasury
 * address is public, and the path holds no key. What it does need is the sanctions list,
 * and without it the path stays off rather than screening against nothing, because an
 * empty list answers "clear" for everyone.
 *
 * The list is OFAC's SDN digital-currency addresses for ETH, which are EVM addresses and
 * so the same keys on Robinhood Chain, as published nightly by a widely used extraction
 * of the SDN file. Loaded at boot, so every deploy reads the current one; a stale copy
 * in the repository is what `DenylistConfig` warns against.
 */
export async function readDepositsFromEnv(
  env: Record<string, string | undefined>,
  treasuryAddress: string,
): Promise<{ readonly on: NonNullable<AppOptions['deposits']>; readonly where: string } | { readonly off: string }> {
  if ((env['WATT_DEPOSITS'] ?? '').trim().toLowerCase() === 'off') return { off: 'WATT_DEPOSITS=off' };
  if (!/^0x[0-9a-fA-F]{40}$/.test(treasuryAddress)) return { off: 'the treasury address is not an address' };
  /* A placeholder such as `0x…0001` is a well-formed address, so the check above passes
   * it, and customers would send USDG where nobody can move it. No real wallet starts
   * with thirty zero nibbles (one chance in 16^30), so this refuses the zero address
   * and its near neighbours. */
  if (/^0x0{30}/i.test(treasuryAddress)) {
    return {
      off: `TREASURY_ADDRESS is ${treasuryAddress}, a placeholder. Set it to the wallet that receives deposits`,
    };
  }

  /* Declared inside the function, not beside it. This file ends with the top-level
   * `await main()` that boots the server, so a module-level `const` declared after that
   * line is still in its temporal dead zone when `main` reaches here. */
  const OFAC_ETH_LIST_URL =
    'https://raw.githubusercontent.com/0xB10C/ofac-sanctioned-digital-currency-addresses/lists/sanctioned_addresses_ETH.txt';
  const listUrl = (env['WATT_SANCTIONS_LIST_URL'] ?? OFAC_ETH_LIST_URL).trim();
  let addresses: string[];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    const response = await fetch(listUrl, { signal: controller.signal }).finally(() => clearTimeout(timer));
    if (!response.ok) return { off: `the sanctions list answered ${String(response.status)}` };
    addresses = (await response.text())
      .split(/\s+/)
      .filter((line) => /^0x[0-9a-fA-F]{40}$/.test(line));
  } catch (error: unknown) {
    return { off: `the sanctions list did not load (${error instanceof Error ? error.message : String(error)})` };
  }
  /* A list of three is a truncated download, not a list. OFAC's has well over a hundred
   * EVM addresses and has never been near this floor. */
  if (addresses.length < 50) return { off: `the sanctions list had only ${String(addresses.length)} addresses` };

  const rpcUrl = (env['ROBINHOOD_RPC_URL'] ?? DEFAULT_RPC_URL).trim();
  const chain = rpcChainClient({ url: rpcUrl, treasuryAddress });
  const listVersion = `ofac-eth:${new Date().toISOString().slice(0, 10)}:${String(addresses.length)}`;
  return {
    on: {
      chain,
      logs: chain,
      treasuryAddress,
      usdgAddress: USDG_ADDRESS,
      sanctions: new DenylistProvider({ blocked: addresses, listVersion }),
    },
    where: `USDG by transfer to ${treasuryAddress} (screened against ${listVersion})`,
  };
}

/**
 * The community-hosts settings, from the environment.
 *
 * `WATT_COMMUNITY_IMAGE` is the image hosts run, by digest; without it no GPU is offered.
 * `WATT_COMMUNITY_HOSTS` and `WATT_COMMUNITY_CUSTOMERS` are `allowlist` (the default,
 * D-20 and D-21) or `open`. `WATT_PROBER_CANARIES` is `host:port,host:port`, SSH endpoints
 * WATT runs, by which the prober judges itself (`docs/marketplace.md` §10.3).
 * `WATT_TRUSTED_PROXY_HOPS` is how many proxies in front of the API append to
 * `X-Forwarded-For` (one, the hosting platform's edge, unless set), which is how a host
 * machine's registration is matched to the address it comes from (§9.1). A malformed
 * value stops the boot rather than being read as off.
 */
export function readCommunityFromEnv(
  env: Record<string, string | undefined>,
): { readonly settings: NonNullable<AppOptions['marketplace']>; readonly where: string } | { readonly problem: string } {
  const image = (env['WATT_COMMUNITY_IMAGE'] ?? '').trim();
  if (image !== '' && !IMAGE_REF_PATTERN.test(image)) {
    return { problem: 'WATT_COMMUNITY_IMAGE must name the image by digest: <repository>@sha256:<64 hex>' };
  }
  const mode = (name: string): 'allowlist' | 'open' | null => {
    const value = (env[name] ?? 'allowlist').trim().toLowerCase();
    return value === 'allowlist' || value === 'open' ? value : null;
  };
  const hosts = mode('WATT_COMMUNITY_HOSTS');
  const customers = mode('WATT_COMMUNITY_CUSTOMERS');
  if (hosts === null || customers === null) {
    return { problem: 'WATT_COMMUNITY_HOSTS and WATT_COMMUNITY_CUSTOMERS are allowlist or open' };
  }
  const canaries: { host: string; port: number }[] = [];
  for (const entry of (env['WATT_PROBER_CANARIES'] ?? '').split(',').map((part) => part.trim()).filter((part) => part !== '')) {
    const match = /^([a-z0-9.-]{1,253}):(\d{1,5})$/i.exec(entry);
    if (match === null || Number(match[2]) < 1 || Number(match[2]) > 65_535) {
      return { problem: `WATT_PROBER_CANARIES: ${entry} is not host:port` };
    }
    canaries.push({ host: match[1]!, port: Number(match[2]) });
  }
  const hopsRaw = (env['WATT_TRUSTED_PROXY_HOPS'] ?? '1').trim();
  if (!/^[0-5]$/.test(hopsRaw)) {
    return { problem: 'WATT_TRUSTED_PROXY_HOPS is the number of proxies in front of the API, 0 to 5' };
  }
  const trustedProxyHops = Number(hopsRaw);
  return {
    settings: { imageRef: image === '' ? null : image, admission: { hosts, customers }, canaries, trustedProxyHops },
    where:
      image === ''
        ? 'no image configured — no community GPU is offered'
        : `image ${image}; hosts ${hosts}, customers ${customers}; ${String(canaries.length)} prober canar${canaries.length === 1 ? 'y' : 'ies'}` +
          (canaries.length === 0 ? ' — the prober judges itself by its own passes only' : '') +
          `; ${String(trustedProxyHops)} trusted proxy hop${trustedProxyHops === 1 ? '' : 's'}`,
  };
}

/**
 * The hosts a sign-in message may name: the product's own, and the one the platform
 * assigned.
 *
 * `RAILWAY_PUBLIC_DOMAIN` is set by the platform to the service's public host, so the
 * message names the page the wallet is looking at. `WATT_SIGN_IN_DOMAINS` adds others,
 * comma-separated, for a custom domain or a staging host, without a code change.
 */
function signInDomainsFromEnv(env: Record<string, string | undefined>): readonly string[] {
  return [
    'watt.locker',
    'www.watt.locker',
    'app.watt.locker',
    env['RAILWAY_PUBLIC_DOMAIN'] ?? '',
    ...(env['WATT_SIGN_IN_DOMAINS'] ?? '').split(','),
  ]
    .map((domain) => domain.trim().toLowerCase())
    .filter((domain) => domain !== '');
}

/* The entry call. It must stay the last statement in this file: anything declared below
 * it is in its temporal dead zone while `main` runs. `boot-smoke.test.ts` checks the
 * order. */
if (process.argv[1] !== undefined && process.argv[1].endsWith('api/index.ts')) {
  await main();
}
