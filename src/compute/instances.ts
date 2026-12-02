/**
 * The instance lifecycle: asking for a machine, watching it come up, and stopping it.
 *
 * ```
 *                      createInstance                advanceInstance
 *  (nothing) ──hold──▶ requested ──allocate──▶ provisioning ──poll──▶ starting ──▶ running
 *                          │                        │                    │            │
 *                          │ refused /              │ deadline /         │            │ stopInstance
 *                          │ unreachable            │ gone               │            ▼
 *                          └───────────────────────▶ failed ◀────────────┘         stopping ──▶ stopped
 * ```
 *
 * Three plain functions over a `Pool` and a `MachineProvider`, and a fourth,
 * `checkRunningInstance`, that stops a running machine the provider no longer has. There
 * is no class, no background loop and no clock here. The caller decides when to poll and
 * supplies the instant, so a test can run a thirty-second rental in a millisecond and a
 * late provider stop is recorded at the instant it happened.
 *
 * ## Three rules this module keeps
 *
 * 1. A machine that never answered is never charged. `answered_at` is the meter's zero
 * and is written in one place: the branch of `advanceInstance` where the provider says
 * `running` and hands over access. Every path to `failed` leaves it null, and
 * `ins_never_answered_never_charged` refuses a row that carries a charge without it.
 * Invariant I13.
 *
 * 2. The hold is placed before the provider is asked, and released on every path that
 * does not end in a running machine. Nothing here subtracts from `held_uc` itself.
 * `releaseHoldInTransaction` is idempotent, so every path calls it unconditionally.
 *
 * 3. The hold is released before the meter charges. `src/ledger/charge.ts` refuses when
 * `amountUc > balance_uc − held_uc`, so a wallet whose whole balance is reserved by its
 * own start hold could not pay for its own machine. `stopInstance` releases first and
 * charges second, inside one transaction.
 *
 * ## What this module does not do
 *
 * It does not meter. `metering_ticks`, `tickDeltaUc` and the tick procedure in
 * `spec/ledger.md` §7 belong to the metering module, and `stopInstance` reaches it
 * through the `Meter` port below. There is one charging primitive and one place the tick
 * sequence is assigned.
 *
 * It does not retry a start. `openapi.yaml` describes one retry onto the next cheapest
 * machine with at least the same memory, and `attempt_count` is capped at 2 for it.
 * `pickOffer` accepts `excludeOfferIds` for that retry, which is not implemented here.
 */

import { createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  COMMUNITY_PROVIDER_SLUG,
  MachineProviderUnreachable,
  type AllocationRequest,
  type MachineProvider,
  type MachineStatus,
  UNCONFIGURED_PROVIDER_SLUG,
} from './ports.ts';
import {
  LIVE_STATES,
  MAX_LIVE_SLOTS,
  limitReached,
  findMachineClass,
  cheapestFittingClass,
  hasFinalTick,
  pgInstanceStore,
  pickOffer,
  offerScope,
  type OfferScope,
  publicKeysFor,
  type InstanceAccess,
  type InstanceRow,
  type MachineClassRow,
  type MachineOfferRow,
  type StopReason,
} from './store.ts';
import {
  holdInTransaction,
  instanceStartHoldUc,
  releaseHoldInTransaction,
} from '../ledger/holds.ts';
import { enqueue, type OutboxEvent } from '../ledger/outbox.ts';
import { singleProviderRouter, type ProviderRouter } from './router.ts';
import { newId } from '../ledger/ids.ts';
import { transaction, type Pool, type Queryable } from '../ledger/db.ts';
import { toRfc3339 } from '../ledger/money.ts';
import { errors } from '../api/errors.ts';

/* --------------------------------------------------------------- the constants */

/**
 * How long a machine has to answer before the start is abandoned: fifteen minutes.
 *
 * It cannot be much shorter than the slowest honest boot. A large image can take close
 * to five minutes to pull before the container exists, and abandoning a machine that was
 * about to answer costs the customer their rental and the platform a boot already paid
 * for. A machine that will never give the customer a way in is caught sooner by the
 * provider adapter, so this deadline only has to cover a slow image.
 *
 * It cannot be much longer, because a `provisioning` instance is in `LIVE_STATES`: it
 * occupies a live slot on the wallet and its hold keeps that balance unspendable.
 *
 * It must be well inside the hold's own expiry. `spec/ledger.md` §10 treats a swept hold
 * on a live instance as a bug that raises an alert, so a deadline longer than
 * `INSTANCE_HOLD_TTL_MS` would open an `incidents` row for every slow boot.
 */
export const START_DEADLINE_MS = 900_000;

/**
 * How long the start hold lives before the sweeper takes it: an hour.
 *
 * The hold normally lives from `createInstance` to the first successful tick, which is
 * seconds to a few minutes (§10). The expiry is the backstop for a release that never
 * happened. It must exceed `START_DEADLINE_MS` plus the first tick's cadence, or the
 * sweeper raises a false alert on a slow boot. It is bounded above by how long a
 * customer's balance may stay unspendable if a release is lost.
 */
export const INSTANCE_HOLD_TTL_MS = 3_600_000;

/**
 * How long any one provider call may take before it counts as unreachable.
 *
 * `ports.ts` distinguishes "no machine" from "no answer". A call that never returns is
 * no answer, so it is turned into the same error. A hung `allocate` would otherwise keep
 * the customer's request open and their hold placed, with no deadline running.
 */
export const PROVIDER_CALL_TIMEOUT_MS = 30_000;

/**
 * The interval between the two polls that must both report a running machine gone before
 * it is stopped. One answer is not enough: adapters report `gone` for an answer they
 * cannot use, and an answer can be briefly wrong.
 */
export const DROP_RECHECK_MS = 15_000;

/**
 * The minimum share of its class's rate a rental keeps, where the supplier prices each
 * machine itself: a tenth, in basis points. `syncOffers` warns when it is lost.
 *
 * A supplier with a fixed price list ignores the cost ceiling this produces.
 */
export const MARGIN_FLOOR_BPS = 1_000;

const BPS_PER_WHOLE = 10_000;

/**
 * The most a machine of a class may cost the platform per hour: its rate less the floor,
 * rounded down.
 */
export function maxCostUcPerHour(rateUcPerHour: number): number {
  return Math.floor((rateUcPerHour * (BPS_PER_WHOLE - MARGIN_FLOOR_BPS)) / BPS_PER_WHOLE);
}

/**
 * The tag a supplier receives for the wallet a machine is for: an HMAC of the wallet id.
 *
 * It is opaque to the supplier, stable across the wallet's rentals, and does not lead
 * back to the wallet id or address. It is keyed with a server secret because wallet ids
 * appear in URLs, so a bare hash could be matched by anyone holding the id. The result is
 * 32 hex characters.
 */
export function customerRefFor(walletId: string, secret: string): string {
  if (secret.length < 16) {
    throw new Error('customer reference secret must be at least 16 characters: a short key is guessable');
  }
  return createHmac('sha256', secret).update(`watt:supplier-customer-ref:v1:${walletId}`).digest('hex').slice(0, 32);
}

/* ------------------------------------------------------------- the meter seam */

/**
 * What `stopInstance` needs from the metering module.
 *
 * It is a port rather than an import so that the transaction boundary stays here.
 * `stopInstance` opens one transaction, releases the hold inside it, and hands the open
 * transaction to `finalTickInTransaction`, which inserts the final tick, charges through
 * `charge()` and calls `store.markStopped`. That is how the final tick and the stop
 * happen in one transaction, as `openapi.yaml` states.
 *
 * The request is small because step 1 of the §7 procedure is "Read the instance": the
 * meter reads the row itself, so no rate, `answered_at` or wallet is passed for it to
 * trust.
 *
 * Two obligations on the implementation:
 *
 *   - Idempotent per instance. A retried stop must not produce a second ending.
 *     `metering_ticks_seq` enforces it and `is_final` answers it: step 1 of §7 exits
 *     without charging when `is_final` is set. Such a call reports `replay: true` and
 *     the first stop's figures.
 *   - It writes the terminal row through `store.markStopped`, with the `stopReason`
 *     passed here. `stopInstance` checks afterwards and writes it itself if the meter
 *     did not, because a closed meter on a row that still says `running` would occupy a
 *     live slot on the wallet indefinitely.
 */
export type FinalTickRequest = {
  readonly instanceId: string;
  /**
   * The instant the meter stops. `meteredSeconds(answered_at, through_at)` is computed
   * from it, so it is the stop instant and not the current time: a provider stop learned
   * about two minutes late must not bill those two minutes.
   */
  readonly throughAt: string;
  readonly stopReason: StopReason;
  /** What the provider says it cost, when it reports one. Usually null. */
  readonly providerCostUc: number | null;
};

export type FinalTickResult = {
  readonly tickSeq: number;
  readonly meteredSeconds: number;
  readonly chargedUc: number;
  readonly providerCostUc: number;
  /** One per UTC hour the rental spanned — `spec/ledger.md` §8.1. A 30-hour machine: 30. */
  readonly receiptIds: readonly string[];
  /** Null when the final delta was zero: §4.4, a zero tick writes no entry. */
  readonly ledgerEntryId: string | null;
  /** True when this instance already had its final tick. The figures are the first ones. */
  readonly replay: boolean;
};

export type Meter = {
  finalTickInTransaction(tx: Queryable, request: FinalTickRequest): Promise<FinalTickResult>;
};

/* ---------------------------------------------------------------- the arguments */

export type ComputeDeps = {
  readonly pool: Pool;
  /** The deployment's machine supplier: where a request without `hosting` goes. */
  readonly provider: MachineProvider;
  /**
   * Every provider this deployment rents from, each instance routed to the one that
   * rented it (`router.ts`). When omitted, every instance goes to `provider`.
   */
  readonly providers?: ProviderRouter;
  readonly meter: Meter;
  /**
   * Keys `customerRefFor`. Without it the supplier is sent no customer tag. Billing is
   * unaffected.
   */
  readonly customerRefSecret?: string;
  /**
   * What a community-hosted rental must pass before anything is held: the invitation, no
   * promotional credit, the notice acknowledged (`docs/marketplace.md` D-10, D-15, D-21).
   * Omitted, a deployment offers no community rental at all.
   */
  readonly communityGate?: (args: {
    readonly walletId: string;
    readonly noticeVersion: string | null;
    readonly nowIso: string;
  }) => Promise<void>;
};

/** Where a rental runs: from a machine supplier (the default), or on a host's GPU. */
export type Hosting = 'supplier' | 'community';

/** Name a class, or ask for the cheapest thing that fits. `InstanceCreateRequest`. */
export type MachineSelector =
  | { readonly kind: 'class'; readonly slug: string }
  | { readonly kind: 'auto'; readonly minMemoryGb: number };

export type CreateInstanceArgs = {
  readonly walletId: string;
  /** The key that authorised the spend, or null for a session-authenticated call. */
  readonly apiKeyId: string | null;
  readonly selector: MachineSelector;
  readonly sshKeyIds: readonly string[];
  readonly notebook?: boolean;
  /**
   * `supplier` unless the customer asked for `community` (D-10): a request that does not
   * say so can never land on a host's GPU.
   */
  readonly hosting?: Hosting;
  /** The version of the community notice the customer acknowledged, on a first rental. */
  readonly communityNoticeVersion?: string | null;
  /**
   * What the API key that asked has left to spend today, or undefined for a session. A
   * key that cannot cover the start hold is refused before anything is held.
   */
  readonly keyRemainingUc?: number;
  /**
   * How many live machines this wallet may have at once: one, unless the caller knows
   * the wallet is entitled to more (`src/token/tiers.ts`).
   */
  readonly liveLimit?: number;
  /** RFC3339. The caller's clock, so tests and late events can supply the true instant. */
  readonly nowIso: string;
};

export type CreateInstanceResult = {
  readonly instance: InstanceRow;
  readonly machineClass: MachineClassRow;
  readonly offer: MachineOfferRow;
  readonly holdId: string;
  readonly holdUc: number;
};

/* ----------------------------------------------------------- 1. createInstance */

/**
 * Rents a machine: resolve the class, pick an offer, reserve the runway, ask the provider.
 *
 * ## The order of the steps
 *
 * ```
 * 1. resolve the class and the offer       → machine_class_unknown / machine_auto_no_fit
 *                                            / machine_unavailable      [nothing held]
 * 2. resolve the SSH keys                  → ssh_key_required / not_found [nothing held]
 * 3. the wallet already has a live machine → instance_limit_reached     [nothing held]
 * 4. one transaction: hold, then insert    → insufficient_balance       [nothing held]
 *                                            / instance_limit_reached   [nothing held]
 * 5. provider.allocate                     (outside the transaction)
 * 6. allocated   → provisioning
 *    refused     → release, failed          → machine_unavailable       [nothing charged]
 *    unreachable → release, failed          → provider_unavailable      [nothing charged]
 * ```
 *
 * Everything that can refuse before step 4 does so, leaving no row and no hold. A
 * provider that refuses or does not answer leaves a `failed` row, because the attempt is
 * part of the customer's history (`spec/data-model.md` §5.1).
 *
 * Step 5 is outside the transaction because it is a network call. Inside, it would hold
 * the `balances` row lock, which every charge, refund, hold and payout for the wallet
 * waits on, across a provider's round trip.
 *
 * Step 3 is checked although step 4 enforces it. The unique index makes the limit hold
 * under concurrency; the query gives a readable refusal instead of a unique violation.
 *
 * ## Lock order inside the transaction
 *
 * `spec/ledger.md` §5.1 fixes the lock order as `balances` → `api_key_daily_spend` →
 * `holds` → everything else. `holdInTransaction` takes the balance lock, and the insert
 * takes a row lock on `instances` and, on a race, waits on `instances_one_running`. The
 * hold therefore goes first; the other order could deadlock with other money paths.
 *
 * One consequence: a wallet with both a live machine and too little balance receives
 * `insufficient_balance` rather than `instance_limit_reached`. Step 3 removes this in
 * every case except a genuine race, where either answer is true.
 *
 * @throws WattError `machine_class_unknown`, `machine_auto_no_fit`, `machine_unavailable`,
 *   `ssh_key_required`, `not_found`, `instance_limit_reached`, `insufficient_balance`,
 *   `provider_unavailable`. Each carries `details.charged_uc: 0`.
 */
export async function createInstance(
  deps: ComputeDeps,
  args: CreateInstanceArgs,
): Promise<CreateInstanceResult> {
  const nowIso = toRfc3339(args.nowIso);
  const store = pgInstanceStore(deps.pool);
  const hosting: Hosting = args.hosting ?? 'supplier';

  /* The provider is chosen by the request, never by the class: a request that does not
   * say `community` is a supplier rental, so existing clients cannot reach a host's GPU. */
  const provider = hosting === 'community' ? routerOf(deps).bySlug(COMMUNITY_PROVIDER_SLUG) : deps.provider;
  if (provider === null || (hosting === 'community' && deps.communityGate === undefined)) {
    throw errors.provider_unavailable('This deployment does not offer community-hosted machines. Nothing was charged.', {
      details: { charged_uc: 0 },
      retryAfterSeconds: 60,
    });
  }

  /* A deployment with no provider says so before anything is looked up. Otherwise every
   * class would merely be "unavailable", which does not tell the operator that a
   * variable is missing. */
  if (provider.slug === UNCONFIGURED_PROVIDER_SLUG) {
    throw errors.provider_unavailable('This deployment has no machine provider configured. Nothing was charged.', {
      details: { charged_uc: 0 },
      retryAfterSeconds: 60,
    });
  }

  /* Before anything is held, like every other refusal here. */
  if (hosting === 'community' && deps.communityGate !== undefined) {
    await deps.communityGate({
      walletId: args.walletId,
      noticeVersion: args.communityNoticeVersion ?? null,
      nowIso,
    });
  }

  /* Before anything is held: a secret too short to key it is a wiring fault. */
  const customerRef =
    deps.customerRefSecret === undefined ? undefined : customerRefFor(args.walletId, deps.customerRefSecret);

  /* The same rule the public catalog applies, so a class shown as sold out cannot be
   * rented and one shown as available can. See `SELLABLE_OFFER`. */
  const scope = offerScope(nowIso, provider.slug);
  const machineClass = await resolveClass(deps.pool, args.selector, scope);
  const offer = await pickOffer(deps.pool, { machineClassId: machineClass.id, scope });
  if (offer === null) {
    throw errors.machine_unavailable(
      `No ${machineClass.displayName} is available right now. Try again shortly.`,
      { details: { machine_class: machineClass.slug, charged_uc: 0 }, retryAfterSeconds: 60 },
    );
  }

  const publicKeys = await resolveKeys(deps.pool, args);

  const liveLimit = Math.min(Math.max(args.liveLimit ?? 1, 1), MAX_LIVE_SLOTS);
  if ((await store.countLive(args.walletId)) >= liveLimit) {
    const existing = await store.findLive(args.walletId);
    const refusal = limitReached(liveLimit);
    throw errors.instance_limit_reached(refusal.message, {
      details: {
        ...(existing === null ? {} : { instance_id: existing.id, state: existing.state }),
        limit: liveLimit,
        charged_uc: 0,
      },
    });
  }

  // The id is minted here rather than by the database, because the hold is identified by
  // its subject, `(reason, ref_type, ref_id)`, and is placed before the row exists.
  const instanceId = newId('instance');

  /**
   * How much runway to reserve: `max($0.06, ten minutes at the locked rate)`.
   *
   * `instanceStartHoldUc` from `src/ledger/holds.ts` is the one implementation of the
   * policy in §10, and `openapi.yaml` states the same figure to customers.
   *
   * Ten minutes rather than an hour, because an hour of runway would refuse a start to a
   * wallet that could run the machine for half an hour, on a product billed by the
   * second. §10.1 puts the low-balance warning at `owed(600)`, the same ten minutes, so
   * the hold covers exactly the runway the warning describes.
   */
  const holdUc = instanceStartHoldUc(machineClass.rateUcPerHour);
  const expiresAt = new Date(Date.parse(nowIso) + INSTANCE_HOLD_TTL_MS).toISOString();

  /* A key's cap is a budget for what it may start. The hold is ten minutes of this
   * machine; a key with less than that left would start a machine its own meter must
   * stop at the first tick, so it is refused here, with nothing held and nothing asked
   * of the provider. */
  if (args.apiKeyId !== null && args.keyRemainingUc !== undefined && args.keyRemainingUc < holdUc) {
    throw errors.spend_cap_exceeded(
      'This API key has too little of its daily cap left to start this machine. Nothing was charged.',
      { details: { api_key_id: args.apiKeyId, remaining_today_uc: args.keyRemainingUc, required_uc: holdUc, charged_uc: 0 } },
    );
  }

  const { instance, holdId } = await transaction(deps.pool, async (tx) => {
    const held = await holdInTransaction(tx, {
      idempotencyKey: `instance-hold:${instanceId}`,
      walletId: args.walletId,
      amountUc: holdUc,
      reason: 'instance_start',
      ref: { type: 'instance', id: instanceId },
      expiresAt,
      occurredAt: nowIso,
    });

    const row = await pgInstanceStore(tx).insert({
      id: instanceId,
      walletId: args.walletId,
      apiKeyId: args.apiKeyId,
      machineClassId: machineClass.id,
      requested: askedFor(args),
      rateUcPerHour: machineClass.rateUcPerHour,
      holdId: held.holdId,
      requestedAt: nowIso,
      liveLimit,
    });

    return { instance: row, holdId: held.holdId };
  });

  const allocation = await allocate(provider, {
    instanceId,
    providerSku: offer.providerSku,
    region: offer.region,
    publicKeys: publicKeys.map((key) => key.publicKey),
    /* From the rate the customer pays, which is what the floor protects. The offer's
     * cost is only what the last sync saw. */
    maxCostUcPerHour: maxCostUcPerHour(machineClass.rateUcPerHour),
    ...(customerRef === undefined ? {} : { customerRef }),
  }).catch(async (error: unknown) => {
    if (!(error instanceof MachineProviderUnreachable)) throw error;
    /* The provider could not be asked. Nothing was allocated, so nothing may be charged
     * (`ports.ts`). The hold is released and the row goes terminal, because a row left
     * `requested` would occupy a live slot on the wallet indefinitely. */
    await giveUp(deps, {
      instance,
      holdId,
      reason: 'no_answer_from_provider',
      at: nowIso,
      // Not `never_answered`: no machine was allocated, so nothing failed to answer.
      // `stop_reason` stays null and the reason travels in `instance.start_failed`.
      stopReason: null,
    });
    throw errors.provider_unavailable('We could not reach the machine provider. Nothing was charged.', {
      details: { instance_id: instanceId, charged_uc: 0 },
      retryAfterSeconds: 30,
      cause: error,
    });
  });

  if (allocation.kind === 'refused') {
    /* The provider answered and refused: no capacity, sold out, over quota. The customer
     * is told and nothing is charged. A retry on another offer is the caller's to make. */
    await giveUp(deps, {
      instance,
      holdId,
      reason: allocation.reason,
      at: nowIso,
      stopReason: null,
    });
    throw errors.machine_unavailable(
      `No ${machineClass.displayName} is available right now. Try again shortly.`,
      {
        details: { instance_id: instanceId, machine_class: machineClass.slug, charged_uc: 0 },
        retryAfterSeconds: 60,
      },
    );
  }

  const provisioning = await store.transition({
    instanceId,
    from: ['requested'],
    patch: {
      state: 'provisioning',
      providerId: offer.providerId,
      providerInstanceId: allocation.providerInstanceId,
      // The first attempt. `spec/data-model.md` §5.1 caps this at 2. Only a retry would
      // increment it, and this module does not retry.
      attemptCount: 1,
    },
  });
  if (provisioning === null) {
    // The row moved between the insert and here, which can only be a stop. The provider
    // instance must not be leaked, so it is destroyed. The stop's transaction owns the
    // rest.
    await destroy(provider, allocation.providerInstanceId).catch(() => undefined);
    throw errors.conflict('That machine was stopped while it was being allocated.', {
      details: { instance_id: instanceId, charged_uc: 0 },
    });
  }

  return { instance: provisioning, machineClass, offer, holdId, holdUc };
}

/* ---------------------------------------------------------- 2. advanceInstance */

export type AdvanceResult =
  /** Still coming up. Poll again. */
  | { readonly kind: 'waiting'; readonly instance: InstanceRow }
  /** The meter's zero. `answered_at` and the access blob are now set. */
  | { readonly kind: 'answered'; readonly instance: InstanceRow }
  /** Terminal. The hold is released and nothing was charged. */
  | { readonly kind: 'gave_up'; readonly instance: InstanceRow; readonly reason: string }
  /** The provider could not be asked. Nothing changed, and the deadline is still running. */
  | { readonly kind: 'unreachable'; readonly instance: InstanceRow; readonly error: MachineProviderUnreachable }
  /** Not a machine that is coming up — already running, stopping or finished. */
  | { readonly kind: 'not_advancing'; readonly instance: InstanceRow };

export type AdvanceInstanceArgs = {
  readonly instanceId: string;
  readonly nowIso: string;
};

/**
 * Polls a machine that is coming up, and starts its meter if it has arrived.
 *
 * ## When billing may begin
 *
 * `answered_at` is set on one branch only: the provider reports `running` and hands over
 * access. Both are required. A machine that is up but unreachable is one the customer
 * would pay for and could not use, so that case moves to `starting` and keeps waiting.
 * `provisioning` means the provider has not produced a machine; `starting` means it has
 * and the machine cannot be reached yet. Provisioning time is therefore never billed,
 * and `ins_never_answered_never_charged` enforces it.
 *
 * ## The deadline runs even when the provider is unreachable
 *
 * An unreachable provider changes no state, so without a deadline a machine whose
 * provider never answers again would stay `provisioning`, occupying a live slot and its
 * start hold. The hold sweeper does not rescue it: §10's alert covers
 * `('running','starting','stopping')` only, so the hold would expire silently and the
 * row would stay live.
 *
 * The deadline is therefore checked before the poll, and a passed deadline ends the
 * instance whether or not the provider could be reached. The provider instance is
 * destroyed best-effort on the way out. `destroy` is idempotent, so a later sweep can
 * repeat it.
 *
 * ## `gone` before it answered is `never_answered`, not `provider_dropped`
 *
 * Both leave `charged_uc` at zero. The reason still matters: `spec/ledger.md` §9 has a
 * refund kind `instance_dropped`, and a `provider_dropped` instance suggests a refund to
 * look for. A machine that never answered has nothing to refund.
 */
export async function advanceInstance(
  deps: ComputeDeps,
  args: AdvanceInstanceArgs,
): Promise<AdvanceResult> {
  const nowIso = toRfc3339(args.nowIso);
  const store = pgInstanceStore(deps.pool);

  const instance = await store.findById(args.instanceId);
  if (instance === null) throw errors.not_found('No such machine.');
  if (instance.state !== 'provisioning' && instance.state !== 'starting') {
    return { kind: 'not_advancing', instance };
  }

  const expired = Date.parse(nowIso) - Date.parse(instance.requestedAt) >= START_DEADLINE_MS;

  // Checked before the poll is attempted, so an unreachable provider cannot postpone the
  // deadline.
  if (expired) {
    return await abandon(deps, { instance, at: nowIso, reason: 'no_answer_within_timeout' });
  }

  const provider = await providerOf(deps, instance);
  let status: MachineStatus;
  try {
    status = await poll(provider, instance);
  } catch (error: unknown) {
    if (!(error instanceof MachineProviderUnreachable)) throw error;
    /* Nothing changes. A machine that is up cannot be told from one that is gone, and
     * guessing either way risks billing for a machine nobody got or leaking one nobody
     * pays for (`ports.ts`). The deadline above bounds the wait. */
    return { kind: 'unreachable', instance, error };
  }

  if (status.state === 'gone') {
    return await abandon(deps, { instance, at: nowIso, reason: 'gone_before_answering' });
  }

  if (status.state === 'provisioning') {
    return { kind: 'waiting', instance };
  }

  if (status.access === null) {
    /* Running, but not reachable yet, so the state is `starting` and the meter stays at
     * zero. The transition is conditional so that a concurrent stop is not overwritten. */
    const starting =
      instance.state === 'starting'
        ? instance
        : await store.transition({
            instanceId: instance.id,
            from: ['provisioning'],
            patch: { state: 'starting' },
          });
    return starting === null
      ? { kind: 'not_advancing', instance }
      : { kind: 'waiting', instance: starting };
  }

  const access: InstanceAccess = {
    ssh: { host: status.access.host, port: status.access.port, user: status.access.username },
  };

  const answered = await transaction(deps.pool, async (tx) => {
    const row = await pgInstanceStore(tx).transition({
      instanceId: instance.id,
      // From either, because a machine can go straight from `provisioning` to reachable
      // without a poll ever catching it in between.
      from: ['provisioning', 'starting'],
      patch: { state: 'running', answeredAt: nowIso, access },
    });
    if (row === null) return null;

    await enqueue(tx, computeEvent({
      name: 'instance.answered',
      walletId: row.walletId,
      instanceId: row.id,
      occurredAt: nowIso,
      payload: {
        instance_id: row.id,
        machine_class_id: row.machineClassId,
        rate_uc_per_hour: row.rateUcPerHour,
        answered_at: nowIso,
        attempt_count: row.attemptCount,
      },
    }));
    return row;
  });

  if (answered === null) {
    /* Stopped between the poll and the write. The machine is up and unwanted, so it is
     * destroyed rather than left running at the platform's expense. */
    await destroy(provider, instance.providerInstanceId).catch(() => undefined);
    const current = await store.findById(instance.id);
    return { kind: 'not_advancing', instance: current ?? instance };
  }

  return { kind: 'answered', instance: answered };
}

/* ------------------------------------------------------------- 3. stopInstance */

export type StopInstanceArgs = {
  readonly instanceId: string;
  /**
   * Scopes the lookup to one wallet, so a customer cannot stop another wallet's machine.
   * Omitted by the two internal callers, the balance sweeper and the drop detector, which
   * act on an instance they have already read.
   */
  readonly walletId?: string | undefined;
  readonly reason: StopReason;
  /**
   * The instant the meter stops. For a provider stop learned about late, this is the
   * provider's timestamp, because `meteredSeconds` is computed from it.
   */
  readonly nowIso: string;
  /** What the provider says it cost, if the caller already polled and it reported one. */
  readonly providerCostUc?: number | null;
};

export type StopInstanceResult = {
  readonly instance: InstanceRow;
  /**
   * False when the provider could not be reached. The meter is closed regardless, so the
   * platform may still be paying for a machine it no longer bills for. A caller that can
   * retry the destroy should.
   */
  readonly providerDestroyed: boolean;
  readonly holdReleased: boolean;
  /** Null when the machine never answered: there was no meter to close. */
  readonly final: FinalTickResult | null;
  /** True when this instance was already stopped. Every figure is the first stop's. */
  readonly replay: boolean;
};

/**
 * Stops the machine and the meter.
 *
 * ```
 * 1. read the instance (scoped to the wallet)      → not_found
 * 2. already terminal                             → return it, replay: true
 * 3. move to `stopping`                            (so a crash here is resumable)
 * 4. provider.destroy                              (outside the transaction, idempotent)
 * 5. one transaction: release the hold, then the final tick, which marks it stopped
 * ```
 *
 * A repeated stop is idempotent and returns 200. `openapi.yaml` defines no
 * `instance_already_stopped` code, because a client that sees an error on a retried stop
 * may stop retrying the call that turns off a meter.
 *
 * Step 4 is outside the transaction so that a provider's round trip is not made under a
 * `balances` lock. It comes before step 5 because that order has the bounded cost: the
 * customer may be billed a second or two for a machine already going away, whereas
 * closing the meter first could leave a machine running unbilled.
 *
 * An unreachable provider does not prevent the meter from closing. The customer asked
 * to stop, and continuing to bill them would charge them for the platform's outage. The
 * machine may still be running at the platform's cost; `providerDestroyed: false` tells
 * the caller to retry the destroy.
 *
 * The hold is released before the tick charges, in one transaction. See rule 3 in the
 * file header.
 *
 * ## A machine the provider dropped
 *
 * `provider_dropped` is a `stop_reason`, not a separate path: whoever noticed the drop
 * calls this with that reason and the instant the provider says the machine went. This
 * module passes the reason to `finalTickInTransaction`. Nothing is refunded by default,
 * because the customer had the machine for every second billed. A refund applies only
 * to seconds billed after the machine went, which is a `meter_correction`
 * (`spec/ledger.md` §9).
 */
export async function stopInstance(
  deps: ComputeDeps,
  args: StopInstanceArgs,
): Promise<StopInstanceResult> {
  const nowIso = toRfc3339(args.nowIso);
  const store = pgInstanceStore(deps.pool);

  const found =
    args.walletId === undefined
      ? await store.findById(args.instanceId)
      : await store.findForWallet({ walletId: args.walletId, instanceId: args.instanceId });
  if (found === null) throw errors.not_found('No such machine.');

  if (found.state === 'stopped' || found.state === 'failed') {
    return {
      instance: found,
      providerDestroyed: true,
      holdReleased: false,
      final: null,
      replay: true,
    };
  }

  /* `stopping` first, so that a crash between the provider call and the meter leaves a
   * row that records what was in progress. `stopping` is in `LIVE_STATES`, so the wallet
   * cannot start a replacement in that slot while the meter is open. */
  const stopping =
    found.state === 'stopping'
      ? found
      : await store.transition({
          instanceId: found.id,
          from: ['requested', 'provisioning', 'starting', 'running'],
          patch: { state: 'stopping' },
        });
  if (stopping === null) {
    // Another caller got there first and the row is now terminal. Read it back rather
    // than reporting an assumed state.
    const current = await store.findById(found.id);
    return {
      instance: current ?? found,
      providerDestroyed: true,
      holdReleased: false,
      final: null,
      replay: true,
    };
  }

  let providerDestroyed = true;
  if (stopping.providerInstanceId !== null) {
    try {
      await destroy(await providerOf(deps, stopping), stopping.providerInstanceId);
    } catch (error: unknown) {
      if (!(error instanceof MachineProviderUnreachable)) throw error;
      providerDestroyed = false;
    }
  }

  /* A machine that never answered has no meter: `ins_never_answered_never_charged`
   * refuses metered seconds against it. There is no tick to write, only the hold to
   * release and the terminal row to write. */
  if (stopping.answeredAt === null) {
    const ended = await transaction(deps.pool, async (tx) => {
      const released = await releaseIfHeld(tx, stopping.holdId, nowIso);
      const row = await pgInstanceStore(tx).markStopped({
        instanceId: stopping.id,
        stopReason: args.reason,
        stoppedAt: nowIso,
      });
      return { released, row };
    });
    return {
      instance: ended.row ?? stopping,
      providerDestroyed,
      holdReleased: ended.released,
      final: null,
      replay: false,
    };
  }

  const alreadyFinal = await hasFinalTick(deps.pool, stopping.id);

  const closed = await transaction(deps.pool, async (tx) => {
    // Release first: a held balance cannot pay its own meter (rule 3 in the header).
    const released = await releaseIfHeld(tx, stopping.holdId, nowIso);
    const final = await deps.meter.finalTickInTransaction(tx, {
      instanceId: stopping.id,
      throughAt: nowIso,
      stopReason: args.reason,
      providerCostUc: args.providerCostUc ?? null,
    });
    return { released, final };
  });

  /* The meter is obliged to mark the row stopped inside that transaction. If it did not,
   * the meter is closed while the row still says it is live, which would occupy a live
   * slot indefinitely and show the customer a machine that does not exist. This check
   * enforces the obligation. */
  const current = await store.findById(stopping.id);
  const instance =
    current !== null && current.state === 'stopped'
      ? current
      : ((await store.markStopped({
          instanceId: stopping.id,
          stopReason: args.reason,
          stoppedAt: nowIso,
        })) ?? current ?? stopping);

  return {
    instance,
    providerDestroyed,
    holdReleased: closed.released,
    final: closed.final,
    replay: alreadyFinal,
  };
}

/* ------------------------------------------------------ 4. checkRunningInstance */

export type CheckResult =
  /** The provider still has it, whether or not it is reachable at the moment. */
  | { readonly kind: 'still_there'; readonly instance: InstanceRow }
  /** The provider could not be asked. Nothing changed. */
  | { readonly kind: 'unreachable'; readonly instance: InstanceRow; readonly error: MachineProviderUnreachable }
  /** Gone on both polls: the meter is closed and the row is `stopped`, `provider_dropped`. */
  | { readonly kind: 'dropped'; readonly stopped: StopInstanceResult }
  /** Not a running machine: still coming up, being stopped, or finished. */
  | { readonly kind: 'not_running'; readonly instance: InstanceRow };

export type CheckInstanceArgs = {
  readonly instanceId: string;
  /** When it was first seen gone, which is where the meter stops if it is. */
  readonly nowIso: string;
  /** `DROP_RECHECK_MS` unless a test says otherwise. */
  readonly recheckMs?: number;
};

/**
 * Asks the provider whether a running machine is still there, and stops it if it is not.
 *
 * The meter charges a running row by the second without asking anyone, so a machine the
 * provider took away would be billed until the customer noticed. `ports.ts` expects
 * `gone` from a marketplace regularly, and this is the caller that acts on it.
 *
 * The machine must be gone on two polls `DROP_RECHECK_MS` apart and still `running` here
 * after both, so that one briefly wrong answer does not end a working machine. The stop
 * is at `nowIso`, the first of the two, so the wait is not billed.
 */
export async function checkRunningInstance(
  deps: ComputeDeps,
  args: CheckInstanceArgs,
): Promise<CheckResult> {
  const nowIso = toRfc3339(args.nowIso);
  const store = pgInstanceStore(deps.pool);

  const instance = await store.findById(args.instanceId);
  if (instance === null) throw errors.not_found('No such machine.');
  if (instance.state !== 'running') return { kind: 'not_running', instance };

  const provider = await providerOf(deps, instance);
  for (let asked = 0; asked < 2; asked += 1) {
    if (asked > 0) await sleep(args.recheckMs ?? DROP_RECHECK_MS);
    let status: MachineStatus;
    try {
      status = await poll(provider, instance);
    } catch (error: unknown) {
      if (!(error instanceof MachineProviderUnreachable)) throw error;
      return { kind: 'unreachable', instance, error };
    }
    if (status.state !== 'gone') return { kind: 'still_there', instance };
  }

  /* A stop that landed during the wait is kept: it carries the customer's reason. */
  const current = await store.findById(instance.id);
  if (current?.state !== 'running') return { kind: 'not_running', instance: current ?? instance };
  const stopped = await stopInstance(deps, { instanceId: instance.id, reason: 'provider_dropped', nowIso });
  return { kind: 'dropped', stopped };
}

/* ------------------------------------------------------------------- the parts */

/** The ask, verbatim, for `instances.requested`. `spec/data-model.md` §5.1. */
function askedFor(args: CreateInstanceArgs): Record<string, unknown> {
  const base =
    args.selector.kind === 'class'
      ? { class: args.selector.slug }
      : { auto: true, min_memory_gb: args.selector.minMemoryGb };
  return {
    ...base,
    ssh_key_ids: [...args.sshKeyIds],
    notebook: args.notebook ?? false,
    // Only when asked for, so the record of a supplier rental is unchanged.
    ...(args.hosting === 'community' ? { hosting: 'community' } : {}),
  };
}

async function resolveClass(
  db: Queryable,
  selector: MachineSelector,
  scope: OfferScope,
): Promise<MachineClassRow> {
  if (selector.kind === 'class') {
    const found = await findMachineClass(db, selector.slug);
    if (found === null) {
      throw errors.machine_class_unknown(`There is no machine class called ${selector.slug}.`, {
        details: { machine_class: selector.slug, charged_uc: 0 },
      });
    }
    return found;
  }
  const fitting = await cheapestFittingClass(db, selector.minMemoryGb, scope);
  if (fitting === null) {
    throw errors.machine_auto_no_fit(
      `Nothing available has at least ${String(selector.minMemoryGb)} GB of memory.`,
      { details: { min_memory_gb: selector.minMemoryGb, charged_uc: 0 } },
    );
  }
  return fitting;
}

/**
 * The keys to inject, or a refusal.
 *
 * Renting with no key is `ssh_key_required`, because a machine the customer cannot reach
 * is one they pay for and cannot use (`openapi.yaml`). An id that resolves to nothing is
 * `not_found` rather than a 403 (`spec/errors.md` §4): a 403 would reveal that another
 * wallet's key exists.
 */
async function resolveKeys(
  db: Queryable,
  args: CreateInstanceArgs,
): Promise<readonly { readonly id: string; readonly publicKey: string }[]> {
  if (args.sshKeyIds.length === 0) {
    throw errors.ssh_key_required('Add an SSH key before renting a machine.', {
      details: { charged_uc: 0 },
    });
  }
  const keys = await publicKeysFor(db, {
    walletId: args.walletId,
    sshKeyIds: args.sshKeyIds,
  });
  if (keys.length !== args.sshKeyIds.length) {
    const resolved = new Set(keys.map((key) => key.id));
    const missing = args.sshKeyIds.filter((id) => !resolved.has(id));
    throw errors.not_found('One of those SSH keys does not exist.', {
      details: { ssh_key_ids: missing, charged_uc: 0 },
    });
  }
  return keys;
}

/**
 * Releases a hold if the row still has one, and reports whether anything moved.
 *
 * `releaseHoldInTransaction` is idempotent and re-reads the hold under the balance lock,
 * so nothing here checks the hold's state first or touches `held_uc`.
 */
async function releaseIfHeld(
  tx: Queryable,
  holdId: string | null,
  nowIso: string,
): Promise<boolean> {
  if (holdId === null) return false;
  const released = await releaseHoldInTransaction(tx, { holdId, occurredAt: nowIso });
  return released.released;
}

/**
 * Ends a start before the machine answered.
 *
 * One transaction: the hold is released, the row goes terminal, and
 * `instance.start_failed` is enqueued with `charged_uc: 0` (`spec/events.md` §3.2).
 * Nothing can be charged on this path: `answered_at` is null, so
 * `ins_never_answered_never_charged` would refuse the row.
 */
async function giveUp(
  deps: ComputeDeps,
  args: {
    readonly instance: InstanceRow;
    readonly holdId: string | null;
    readonly reason: string;
    readonly at: string;
    readonly stopReason: StopReason | null;
  },
): Promise<InstanceRow | null> {
  return await transaction(deps.pool, async (tx) => {
    const store = pgInstanceStore(tx);
    await releaseIfHeld(tx, args.holdId, args.at);
    const row = await store.transition({
      instanceId: args.instance.id,
      from: ['requested', 'provisioning', 'starting'],
      patch: {
        state: 'failed',
        stoppedAt: args.at,
        ...(args.stopReason === null ? {} : { stopReason: args.stopReason }),
      },
    });
    if (row === null) return null;

    await enqueue(tx, computeEvent({
      name: 'instance.start_failed',
      walletId: row.walletId,
      instanceId: row.id,
      occurredAt: args.at,
      payload: {
        instance_id: row.id,
        attempt_count: row.attemptCount,
        charged_uc: 0,
        reason: args.reason,
      },
    }));
    return row;
  });
}

/**
 * Handles a passed deadline, or a machine that went away before it answered.
 *
 * The provider instance is destroyed best-effort after the row is terminal. Destroying
 * first would leave the row `provisioning` if the destroy threw, and the deadline would
 * be re-evaluated on every poll. `destroy` is idempotent (`ports.ts`), so a later sweep
 * can repeat it.
 */
async function abandon(
  deps: ComputeDeps,
  args: { readonly instance: InstanceRow; readonly at: string; readonly reason: string },
): Promise<AdvanceResult> {
  const row = await giveUp(deps, {
    instance: args.instance,
    holdId: args.instance.holdId,
    reason: args.reason,
    at: args.at,
    stopReason: 'never_answered',
  });
  if (args.instance.providerInstanceId !== null) {
    const provider = await providerOf(deps, args.instance);
    await destroy(provider, args.instance.providerInstanceId).catch(() => undefined);
  }
  if (row === null) {
    const current = await pgInstanceStore(deps.pool).findById(args.instance.id);
    return { kind: 'not_advancing', instance: current ?? args.instance };
  }
  return { kind: 'gave_up', instance: row, reason: args.reason };
}

/* ------------------------------------------------------------ the provider, routed */

/** The router a caller passed, or the one that answers every instance with `provider`. */
export function routerOf(deps: ComputeDeps): ProviderRouter {
  return deps.providers ?? singleProviderRouter(deps.provider);
}

/**
 * The adapter that rented this instance. Every poll, stop and destroy of an existing
 * machine goes through here, so a machine is always addressed at the provider it came
 * from and never at whichever provider the deployment currently rents new ones from.
 */
function providerOf(deps: ComputeDeps, instance: InstanceRow): Promise<MachineProvider> {
  return routerOf(deps).forInstance(deps.pool, instance);
}

/* ---------------------------------------------------------- the provider, timed */

/**
 * Runs a provider call under a timeout and reports a timeout as unreachable.
 *
 * `ports.ts` says these three methods throw `MachineProviderUnreachable` and nothing
 * else. A call that never returns would break that without raising anything, so the
 * timeout is turned into the declared error.
 */
async function withTimeout<T>(
  slug: string,
  what: string,
  call: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROVIDER_CALL_TIMEOUT_MS);
  try {
    return await Promise.race([
      call(controller.signal),
      new Promise<never>((_resolve, reject) => {
        controller.signal.addEventListener('abort', () => {
          reject(
            new MachineProviderUnreachable(
              slug,
              `${what} did not answer within ${String(PROVIDER_CALL_TIMEOUT_MS)} ms`,
            ),
          );
        });
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function allocate(
  provider: MachineProvider,
  request: AllocationRequest,
): ReturnType<MachineProvider['allocate']> {
  return withTimeout(provider.slug, 'allocate', (signal) => provider.allocate(request, signal));
}

function poll(provider: MachineProvider, instance: InstanceRow): Promise<MachineStatus> {
  const providerInstanceId = instance.providerInstanceId;
  if (providerInstanceId === null) {
    // A `provisioning` row with no provider instance cannot happen, because the same
    // transition writes both. It throws rather than polling the string "null".
    throw new Error(`instance ${instance.id} is ${instance.state} with no provider instance`);
  }
  return withTimeout(provider.slug, 'poll', (signal) => provider.poll(providerInstanceId, signal));
}

function destroy(provider: MachineProvider, providerInstanceId: string | null): Promise<void> {
  if (providerInstanceId === null) return Promise.resolve();
  return withTimeout(provider.slug, 'destroy', (signal) =>
    provider.destroy(providerInstanceId, signal),
  );
}

/* --------------------------------------------------------------- the two events */

/** The two names from `spec/events.md` §3.2 that this module produces. */
export type ComputeEventName = 'instance.answered' | 'instance.start_failed';

/**
 * One of this module's events, as an outbox envelope.
 *
 * `OutboxEvent.name` is typed `LedgerEventName`, the ledger's own names, although
 * `spec/events.md` §1 makes `event_outbox` the delivery contract for every event and the
 * column is a plain `varchar(48)`. The cast below is the alternative to a second
 * `INSERT INTO event_outbox`, which would give the table two writers.
 * `src/outputs/db.ts` does the same.
 */
function computeEvent(event: {
  readonly name: ComputeEventName;
  readonly walletId: string;
  readonly instanceId: string;
  readonly occurredAt: string;
  readonly payload: Record<string, unknown>;
}): OutboxEvent {
  return {
    name: event.name,
    walletId: event.walletId,
    ref: { type: 'instance', id: event.instanceId },
    occurredAt: event.occurredAt,
    payload: event.payload,
  } as unknown as OutboxEvent;
}

/* ------------------------------------------------------------------- re-exports */

export { LIVE_STATES };
export type { InstanceRow, InstanceAccess, StopReason, MachineClassRow, MachineOfferRow };
