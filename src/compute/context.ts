/**
 * Everything the machine-rental routes are given, in one object.
 *
 * Constructor injection, as in `src/outputs/context.ts` and for the reason
 * `spec/ledger.md` §7.2 gives: nothing under `src/compute` reads a clock, calls a vendor
 * or opens a connection of its own. Each is a field here, so a provider outage, an
 * unfunded wallet and a boot deadline can each be exercised in a short test.
 *
 * ## Thinner than the outputs context
 *
 *   - No `registry`. A machine class carries a rate and four numbers, and `store.ts`
 *     serves the catalog tables as plain read functions.
 *   - No `screener` and no `quarantine`. Renting a machine produces no artefact to
 *     screen. What a customer does on a rented machine falls under `terms_violation`
 *     (`spec/errors.md` §10), which is not detected here.
 *
 * Callers use the functions (`createInstance`, `advanceInstance`, `stopInstance`,
 * `tickInstance`) rather than this type, which is a bundle of ports with no behaviour.
 *
 * ## The unconfigured provider
 *
 * The ten operations are in the contract, so their routes must exist
 * (`src/api/coverage.test.ts`), but a deployment has no machine provider unless its
 * environment names one. In that case the operations answer `provider_unavailable`, a
 * 503 with ledger effect `none`: nothing was attempted, so nothing was charged.
 *
 * The meter needs only the database, so `pgMeter` is the default. `unconfiguredMeter`
 * exists for the route test that pins what a meter failure leaves behind, and nothing
 * outside a test should construct it.
 */

import { InMemoryLimitStore, Limiter } from '../safety/ratelimit/limiter.ts';
import { DEFAULT_LIMITS } from '../safety/ratelimit/limits.ts';
import { errors } from '../api/errors.ts';
import type { TokenTiers } from '../token/tiers.ts';
import type { Pool, Queryable } from '../ledger/db.ts';
import type { ComputeDeps, FinalTickRequest, FinalTickResult, Meter } from './instances.ts';
import { tickInstanceInTransaction, type TickRequest } from './metering.ts';
import { pgInstanceStore } from './store.ts';
import { multiProviderRouter, singleProviderRouter, type ProviderRouter } from './router.ts';
import { int, str, uc } from '../ledger/rows.ts';
import {
  MachineProviderUnreachable,
  type AllocationRequest,
  type AllocationResult,
  type MachineProvider,
  type MachineStatus,
  type ProviderMachine,
} from './ports.ts';

/**
 * The clock, in the two shapes this subsystem uses.
 *
 * `nowIso` because every lifecycle function takes an RFC3339 instant, which is what the
 * meter bills from. `nowMs` because the limiter takes integer milliseconds. Both come
 * from one injected source, so a rental cannot be billed from one clock and rate-limited
 * against another.
 */
export type ComputeClock = {
  now: () => Date;
  nowMs: () => number;
  nowIso: () => string;
};

export type ComputeContext = {
  readonly pool: Pool;
  /** Where machines are rented from. Never named to a customer; see `views.ts`. */
  readonly provider: MachineProvider;
  /**
   * Every provider this deployment rents from, `provider` first, each instance routed to
   * the one it came from. With no other provider configured, every instance goes to
   * `provider`.
   */
  readonly providers: ProviderRouter;
  /**
   * The meter's final-tick half of the stop path.
   *
   * Required rather than optional. A deployment without it would have a stop route that
   * closes a machine and not its meter, a failure that keeps costing money.
   */
  readonly meter: Meter;
  readonly clock: ComputeClock;
  readonly limiter: Limiter;
  /**
   * Salts the limiter's IP key. `digestIp` refuses a salt under 16 characters, and a raw
   * address is never used as the key.
   */
  readonly ipSalt: string;
  /**
   * Keys the customer tag a supplier is sent (`customerRefFor`). It is the IP salt under
   * a separate label: already secret, required at boot and never sent anywhere. Rotating
   * it gives every wallet a new tag at the supplier and does not affect billing.
   */
  readonly customerRefSecret: string;
  /**
   * The checks a community-hosted rental passes before anything is held
   * (`docs/marketplace.md` D-10, D-15, D-21). When omitted, the deployment offers no
   * community rental.
   */
  readonly communityGate?: ComputeDeps['communityGate'];
  /**
   * What holding the token lets a wallet do (`src/token/tiers.ts`). When omitted, every
   * wallet has one machine and the chain is never queried.
   */
  readonly tiers?: TokenTiers;
};

export type ComputeWiring = {
  readonly pool: Pool;
  readonly ipSalt: string;
  readonly now: () => Date;
  /** The machine supplier. Without one, the deployment refuses to rent. */
  readonly provider?: MachineProvider;
  /**
   * Providers that run beside the supplier, chosen per request rather than per
   * deployment: the community network (`docs/marketplace.md` §10.1).
   */
  readonly others?: readonly MachineProvider[];
  readonly communityGate?: ComputeDeps['communityGate'];
  readonly tiers?: TokenTiers;
  /** The meter for the stop route. Defaults to `pgMeter`. */
  readonly meter?: Meter;
  readonly limiter?: Limiter;
};

/**
 * The context a running deployment uses, as opposed to the one the tests build.
 *
 * With two ports and no environment to read, it is a function beside the type it builds
 * rather than a separate wiring module.
 */
export function computeContext(wiring: ComputeWiring): ComputeContext {
  const clock: ComputeClock = {
    now: () => wiring.now(),
    nowMs: () => wiring.now().getTime(),
    nowIso: () => wiring.now().toISOString(),
  };
  const provider = wiring.provider ?? unconfiguredMachineProvider();
  return {
    pool: wiring.pool,
    provider,
    providers:
      wiring.others === undefined || wiring.others.length === 0
        ? singleProviderRouter(provider)
        : multiProviderRouter(provider, wiring.others),
    meter: wiring.meter ?? pgMeter(),
    clock,
    limiter:
      wiring.limiter ??
      new Limiter({
        store: new InMemoryLimitStore(),
        clock,
        table: DEFAULT_LIMITS,
        /* False because the store cannot fail: it is a `Map` in this process. That is
         * correct for one node only. Two nodes would each count to the limit, so the
         * real ceiling scales with the replica count, as `src/outputs/wiring.ts` notes
         * for its own limiter. */
        storeMayFail: false,
        onStoreError: () => undefined,
      }),
    ipSalt: wiring.ipSalt,
    customerRefSecret: wiring.ipSalt,
    ...(wiring.communityGate === undefined ? {} : { communityGate: wiring.communityGate }),
    ...(wiring.tiers === undefined ? {} : { tiers: wiring.tiers }),
  };
}

export { UNCONFIGURED_PROVIDER_SLUG } from './ports.ts';
import { UNCONFIGURED_PROVIDER_SLUG } from './ports.ts';

/**
 * The machine provider a deployment has when none is configured.
 *
 * `allocate` and `poll` throw `MachineProviderUnreachable`, which `ports.ts` defines as
 * "we could not ask". `createInstance` turns it into `provider_unavailable` (503) with
 * `charged_uc: 0`, releases the hold and marks the row `failed`, so the wallet is free
 * to try again.
 *
 * `destroy` resolves instead of throwing. `ports.ts` requires `destroy` to be
 * idempotent, and with no provider configured nothing is running. A throw would make
 * `stopInstance` report `providerDestroyed: false` for a machine that does not exist.
 */
export function unconfiguredMachineProvider(): MachineProvider {
  const refuse = (what: string): never => {
    throw new MachineProviderUnreachable(
      UNCONFIGURED_PROVIDER_SLUG,
      `no machine provider is configured for this deployment, so ${what} cannot be ` +
        'asked of anybody; nothing was allocated and nothing was charged',
    );
  };
  return {
    slug: UNCONFIGURED_PROVIDER_SLUG,
    allocate: (_request: AllocationRequest, _signal: AbortSignal): Promise<AllocationResult> =>
      refuse('an allocation'),
    poll: (_providerInstanceId: string, _signal: AbortSignal): Promise<MachineStatus> =>
      refuse('a machine status'),
    destroy: (_providerInstanceId: string, _signal: AbortSignal): Promise<void> =>
      Promise.resolve(),
    /* Empty rather than a refusal, as with `destroy`: with no provider configured,
     * nothing is rented. A throw would make the reconciler report an unreachable
     * provider on every pass. */
    list: (_signal: AbortSignal): Promise<readonly ProviderMachine[]> => Promise.resolve([]),
  };
}

/**
 * The meter a deployment has: the metering module's tick, run inside the stop's own
 * transaction.
 *
 * `tickInstanceInTransaction` re-takes the balance lock on the caller's connection, a
 * no-op for a lock the transaction already holds, so no second connection waits on it.
 *
 * This adapter adds what the `Meter` port requires:
 *
 *   - A duplicate is retried once. `duplicate` means a concurrent tick took the sequence
 *     number between the read and the insert. The final tick is still owed, so it is
 *     requested again against the row as it now stands.
 *   - It writes the terminal row through `store.markStopped`, inside the transaction,
 *     whatever the tick did. A refused final charge, the ordinary end of a rental that
 *     ran its balance out, writes no tick, and the seconds since the last one go
 *     unbilled, as `metering.ts` documents. The machine is still stopped: `stopInstance`
 *     has already destroyed it, and a row left live would occupy a slot indefinitely.
 *   - The figures are the rental's totals, read back after the tick: metered seconds,
 *     charged, provider cost, and one receipt per hour the rental spanned. A replayed
 *     stop reads the same totals.
 */
export function pgMeter(): Meter {
  return {
    finalTickInTransaction: async (
      tx: Queryable,
      request: FinalTickRequest,
    ): Promise<FinalTickResult> => {
      const subject = { id: request.instanceId };
      const tick: TickRequest = {
        throughAt: request.throughAt,
        providerReportedCostUc: request.providerCostUc,
        isFinal: true,
        stopReason: request.stopReason,
      };
      let report = await tickInstanceInTransaction(tx, subject, tick);
      if (report.outcome === 'duplicate') {
        report = await tickInstanceInTransaction(tx, subject, tick);
      }

      await pgInstanceStore(tx).markStopped({
        instanceId: request.instanceId,
        stopReason: request.stopReason,
        stoppedAt: request.throughAt,
      });

      const totals = await tx.one(
        `SELECT metered_seconds, charged_uc, provider_cost_uc, last_tick_seq
           FROM instances WHERE id = $1`,
        [request.instanceId],
      );
      if (totals === null) throw new Error(`meter: no instance ${request.instanceId}`);
      const receipts = await tx.query(
        `SELECT receipt_id FROM metering_ticks
          WHERE instance_id = $1
          GROUP BY receipt_id
          ORDER BY min(tick_seq)`,
        [request.instanceId],
      );

      return {
        tickSeq: report.tickSeq ?? int(totals, 'last_tick_seq'),
        meteredSeconds: int(totals, 'metered_seconds'),
        chargedUc: uc(totals, 'charged_uc'),
        providerCostUc: uc(totals, 'provider_cost_uc'),
        receiptIds: receipts.rows.map((row) => str(row, 'receipt_id')),
        ledgerEntryId: report.entryId,
        replay: report.outcome === 'already_final',
      };
    },
  };
}

/**
 * A meter that refuses, for the test that pins what a refusal leaves behind.
 *
 * `POST /v1/instances/{id}/stop` then answers 503 for a machine that has answered, after
 * the provider instance has been destroyed and with the row left in `stopping`. A retry
 * with a working meter completes the stop and bills the seconds. A machine that never
 * answered has no meter to close, so that path still returns 200.
 *
 * `pgMeter` uses `tickInstanceInTransaction` rather than `tickInstance` because the
 * stop's transaction already holds the balance lock. `tickInstance` would open a second
 * transaction on another connection and wait on that lock indefinitely.
 */
export function unconfiguredMeter(): Meter {
  return {
    finalTickInTransaction: (
      _tx: Queryable,
      request: FinalTickRequest,
    ): Promise<FinalTickResult> => {
      throw errors.dependency_unavailable(
        'The meter cannot be closed on this deployment yet. The machine has been stopped; ' +
          'retry and the final seconds will be billed.',
        {
          details: {
            instance_id: request.instanceId,
            missing: 'metering.finalTickInTransaction',
          },
          retryAfterSeconds: 30,
        },
      );
    },
  };
}
