/**
 * The meter. `spec/ledger.md` §3.1 and the eight-step meter tick procedure in §7.3.
 *
 * A customer rents a machine at a published hourly rate and is billed by the second while
 * it runs. This file is the only code that turns elapsed wall-clock time into money. It
 * does so by calling `charge()`, the one charging primitive, once per tick.
 *
 * ## The identity
 *
 *     Σ tickDeltaUc(rate, S_{n−1}, S_n)  ===  owed(rate, S_total)      for any cadence
 *
 * `owed` floors once over the whole elapsed time (§3.1). A meter that floored each tick
 * separately would favour the customer but would let the ledger and
 * `instances.metered_seconds` drift apart by a few micro-credits, which breaks invariant
 * I12. The arithmetic is not written here: `owed`, `tickDeltaUc` and `meteredSeconds`
 * live in `src/ledger/money.ts` and are tested there. `meterIdentityHolds` below is the
 * subject of the property test §3.1 requires, fuzzed in `metering.test.ts` over random
 * rates and random tick boundaries.
 *
 * ## The eight steps, and where the order differs
 *
 * Steps 1–4, 6 and 8 of §7.3 are implemented as written. §7.3 inserts the tick row in its
 * own transaction (step 5) and charges afterwards (step 7), so that a crash between the
 * two leaves a tick a sweeper can find rather than a charge nothing can find.
 *
 * That order cannot be followed against this schema. `metering_ticks.receipt_id` is
 * `NOT NULL` and a foreign key to `receipts(id)`, and only `charge()` creates receipts.
 * The first tick of an instance, and the first tick of every later UTC hour (§8.1 gives
 * each hour its own receipt), has no receipt to point at until the charge has run.
 *
 * So the charge and the tick row share one transaction, with the charge first because the
 * tick needs its receipt id. The two commit together or neither does, which meets the
 * purpose of the documented order without the transient state it tolerates: a charge
 * without a tick, or a tick without its charge, cannot be observed from this path.
 * `src/ledger/index.ts` exports `inTransaction.charge` for callers that need this.
 *
 * ## Lock order
 *
 * §5.1: `balances` → `api_key_daily_spend` → `holds` → everything else. The tick
 * transaction takes the `balances` row lock first, before it reads the instance
 * `FOR UPDATE`, although it writes no balance itself. `charge()` updates
 * `instances.low_balance_notified_at` (its step 12) while holding the balance lock, so a
 * transaction that locked the instance first could deadlock with any other money path.
 *
 * ## What the meter does not decide
 *
 * It never stops a machine. §10.1 stops a wallet at `available_uc <= 0` with
 * `balance_exhausted`, and the meter is what notices, because it has the balance after
 * every charge. Stopping means calling a provider, releasing a hold and moving
 * `instances.state`, which belongs to the lifecycle. The verdict travels out as
 * `TickReport.stopRequired`, and `tickAll` hands it to an `InstanceStopper` the caller
 * supplies, so there is one stop path.
 */

import { inTransaction } from '../ledger/index.ts';
import {
  SECONDS_PER_HOUR,
  assertNonNegativeUc,
  costAmount,
  hostShareDeltaUc,
  hourBucket,
  instantOf,
  meteredSeconds,
  owed,
  tickDeltaUc,
} from '../ledger/money.ts';
import { newId } from '../ledger/ids.ts';
import { enqueue, type OutboxEvent } from '../ledger/outbox.ts';
import { releaseHoldInTransaction } from '../ledger/holds.ts';
import {
  PgError,
  SQLSTATE,
  lockBalance,
  transaction,
  type Pool,
  type Queryable,
} from '../ledger/db.ts';
import { bool, int, str, strOrNull, timestamp, timestampOrNull, uc } from '../ledger/rows.ts';
import { isWattError } from '../api/errors.ts';
import { machineWhat } from '../receipts/what.ts';
import type { ChargeRequest, CostBasis } from '../ledger/types.ts';

/** `instances.stop_reason`, from `ins_stop_reason_vals`. */
export type StopReason =
  | 'user'
  | 'balance_exhausted'
  | 'provider_dropped'
  | 'never_answered'
  | 'terms_violation'
  | 'operator'
  | 'expired'
  | 'spend_cap_reached'
  | 'key_disabled';

/**
 * The subject of a tick: anything that knows its own instance id.
 *
 * It has one field on purpose. Every figure the meter bills from (`metered_seconds`,
 * `last_tick_seq`, `rate_uc_per_hour`, `answered_at`) is re-read inside the transaction
 * under `FOR UPDATE`, so a caller holding a stale record cannot cause a wrong charge.
 */
export type MeterSubject = { readonly id: string };

/** The columns the meter reads. Written once so two reads cannot diverge. */
const INSTANCE_COLUMNS = `id, wallet_id, api_key_id, machine_class_id, provider_id, state,
  rate_uc_per_hour, hold_id, answered_at, stopped_at, stop_reason, metered_seconds,
  charged_uc, provider_cost_uc, last_tick_seq, last_tick_at`;

/** An `instances` row, as the meter needs it. */
export type MeterableInstance = {
  readonly id: string;
  readonly walletId: string;
  readonly apiKeyId: string | null;
  readonly machineClassId: string;
  readonly providerId: string | null;
  readonly state: string;
  readonly rateUcPerHour: number;
  readonly holdId: string | null;
  readonly answeredAt: string | null;
  readonly stoppedAt: string | null;
  readonly stopReason: StopReason | null;
  readonly meteredSeconds: number;
  readonly chargedUc: number;
  readonly providerCostUc: number;
  readonly lastTickSeq: number;
  readonly lastTickAt: string | null;
};

function rowToInstance(row: Record<string, unknown>): MeterableInstance {
  return {
    id: str(row, 'id'),
    walletId: str(row, 'wallet_id'),
    apiKeyId: strOrNull(row, 'api_key_id'),
    machineClassId: str(row, 'machine_class_id'),
    providerId: strOrNull(row, 'provider_id'),
    state: str(row, 'state'),
    rateUcPerHour: uc(row, 'rate_uc_per_hour'),
    holdId: strOrNull(row, 'hold_id'),
    answeredAt: timestampOrNull(row, 'answered_at'),
    stoppedAt: timestampOrNull(row, 'stopped_at'),
    stopReason: strOrNull(row, 'stop_reason') as StopReason | null,
    meteredSeconds: uc(row, 'metered_seconds'),
    chargedUc: uc(row, 'charged_uc'),
    providerCostUc: uc(row, 'provider_cost_uc'),
    lastTickSeq: int(row, 'last_tick_seq'),
    lastTickAt: timestampOrNull(row, 'last_tick_at'),
  };
}

/**
 * One tick's request.
 *
 * A final tick must say why the machine stopped. The union enforces it: `isFinal: true`
 * cannot be written without a `stopReason`, so `meter.stopped` (`spec/events.md` §3.2)
 * never carries a defaulted reason and the final tick never throws for want of one.
 */
export type TickRequest = {
  /** RFC3339. The instant the meter is being read at, from the provider poll. */
  readonly throughAt: string;
  /**
   * What the provider says this machine has cost in total, if it reports one.
   *
   * `MachineStatus.providerCostUc` in `ports.ts`, passed straight through. When it is a
   * number, the tick's provider cost is the difference against what is already recorded.
   * Otherwise the cost is derived from the catalog rate. §4.3 requires an honest estimate
   * rather than a zero.
   */
  readonly providerReportedCostUc?: number | null;
} & (
  | { readonly isFinal?: false }
  | { readonly isFinal: true; readonly stopReason: StopReason }
);

/**
 * Why a tick did what it did.
 *
 * `charged` and `zero` both wrote a tick row; the rest wrote nothing at all.
 */
export type TickOutcome =
  /** A tick row and a ledger entry. */
  | 'charged'
  /** A tick row and no entry, per §4.4. The ordinary result of polling twice in a second. */
  | 'zero'
  /** Step 1: the instance is not `running` (and this was not a final tick). */
  | 'not_running'
  /** Step 2: `answered_at` is null. A machine that never answered has no meter. */
  | 'never_answered'
  /** Step 1: the final tick is already written. "There is no row after `is_final = true`." */
  | 'already_final'
  /** Step 5's unique violation, or a charge that had already been made under this key. */
  | 'duplicate'
  /**
   * A community rental whose confirmed seconds have not moved since the last tick, so
   * there is nothing to write: between two good heartbeats every tick would be a zero.
   * Never the first tick, which releases the start hold, and never the final one.
   */
  | 'capped'
  /** `charge()` refused. Nothing was written — not even the tick. */
  | 'refused';

/** What the meter asks the lifecycle to do about a wallet that can no longer pay. */
export type StopRequest = {
  readonly instanceId: string;
  readonly walletId: string;
  /**
   * Why the machine can no longer be billed: the wallet is empty (§10.1's stop
   * threshold), or the key that rented it has reached its cap or been switched off.
   */
  readonly reason: 'balance_exhausted' | 'spend_cap_reached' | 'key_disabled';
  /** `available_uc` as the refusing or last successful charge saw it. */
  readonly availableUc: number;
  /** The tick's `throughAt`, so the stop lands in the hour the meter stopped in. */
  readonly occurredAt: string;
};

export type TickReport = {
  readonly instanceId: string;
  readonly outcome: TickOutcome;
  /** The tick's sequence number, or null when no tick row was written. */
  readonly tickSeq: number | null;
  readonly tickId: string | null;
  /** Cumulative metered seconds this tick accounted for. */
  readonly cumulativeSeconds: number;
  readonly secondsDelta: number;
  readonly amountUc: number;
  readonly providerCostUc: number;
  readonly entryId: string | null;
  readonly receiptId: string | null;
  readonly isFinal: boolean;
  /** `balance_uc − held_uc` after the charge, or null when nothing was charged. */
  readonly availableAfterUc: number | null;
  /** Set when §10.1's stop threshold was crossed. The meter does not act on it. */
  readonly stopRequired: StopRequest | null;
  /**
   * A short machine-readable reason for `duplicate` and `refused` — the `WattError` code
   * for a refusal, `tick_seq_taken` or `charge_already_made` for a duplicate.
   */
  readonly detail: string | null;
};

/** How `tickAll` stops a machine: the lifecycle's function, injected. */
export type InstanceStopper = (request: StopRequest) => Promise<void>;

export type MeterRunReport = {
  readonly nowIso: string;
  readonly reports: readonly TickReport[];
  /** Stops handed to the `InstanceStopper`, in the order they were handed over. */
  readonly stopsRequested: readonly StopRequest[];
  /**
   * One entry per instance whose tick threw, and per stop that threw.
   *
   * The loop continues past a failure so that one machine cannot stop the others from
   * being metered. A failure means seconds nobody was billed for, so it is returned to
   * the caller rather than only logged.
   */
  readonly failures: readonly { readonly instanceId: string; readonly error: Error }[];
};

/* ------------------------------------------------------------------ arithmetic */

/**
 * The provider cost of one metered window, as a difference of cumulative figures.
 *
 * Like `tickDeltaUc`, the differences telescope, so
 * `Σ costDeltaUc === costAmount(cost_rate × S_total, 3600)` exactly. Unlike it, this
 * rounds up: §3 records provider cost rounded up, so cost is never understated and
 * published margin is never overstated.
 */
export function costDeltaUc(
  costUcPerHour: number,
  cumulativeSecondsBefore: number,
  cumulativeSecondsAfter: number,
): number {
  assertNonNegativeUc(costUcPerHour, 'provider_cost_uc_per_hour');
  if (cumulativeSecondsAfter < cumulativeSecondsBefore) {
    throw new Error('costDeltaUc: a meter never runs backwards');
  }
  return (
    costAmount(costUcPerHour * cumulativeSecondsAfter, SECONDS_PER_HOUR) -
    costAmount(costUcPerHour * cumulativeSecondsBefore, SECONDS_PER_HOUR)
  );
}

/**
 * I12 as a predicate, for the property test §3.1 requires.
 *
 * It lives here rather than in the test file so that the test exercises the same sum the
 * meter uses: `tickInstance` charges `tickDeltaUc(rate, prev, next)` per tick, and the
 * receipt's basis claims `owed(rate, to) − owed(rate, from)` over the hour.
 */
export function meterIdentityHolds(rateUcPerHour: number, boundaries: readonly number[]): boolean {
  let previous = 0;
  let total = 0;
  for (const boundary of boundaries) {
    total += tickDeltaUc(rateUcPerHour, previous, boundary);
    previous = boundary;
  }
  return total === owed(rateUcPerHour, previous);
}

/** The start of the UTC hour `iso` falls in — the receipt boundary, §8.1. */
function startOfUtcHour(iso: string): string {
  return `${hourBucket(iso)}:00:00.000Z`;
}

function later(a: string, b: string): string {
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/* ------------------------------------------------------------------- the reads */

export async function loadMeterableInstance(
  db: Queryable,
  instanceId: string,
): Promise<MeterableInstance | null> {
  const row = await db.one(`SELECT ${INSTANCE_COLUMNS} FROM instances WHERE id = $1`, [instanceId]);
  return row === null ? null : rowToInstance(row);
}

/**
 * Every instance the job loop should tick.
 *
 * `state = 'running'` is step 1's gate, `answered_at IS NOT NULL` is step 2's, and the
 * `NOT EXISTS` enforces `spec/data-model.md` §5.2: there is no row after
 * `is_final = true`. All three are in the query, so a stopped machine is never
 * considered for a charge.
 */
export async function listRunningInstances(
  db: Queryable,
  options: { readonly limit?: number } = {},
): Promise<readonly MeterableInstance[]> {
  const result = await db.query(
    `SELECT ${INSTANCE_COLUMNS}
       FROM instances i
      WHERE i.state = 'running'
        AND i.answered_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM metering_ticks t WHERE t.instance_id = i.id AND t.is_final
        )
      ORDER BY i.id
      LIMIT $1`,
    [options.limit ?? 500],
  );
  return result.rows.map(rowToInstance);
}

/** What a machine class costs us per hour, and what it is called on a receipt. */
type MeterRates = {
  readonly displayName: string;
  readonly providerCostUcPerHour: number;
};

/**
 * The cost rate behind an instance, preferring the offer that was bought.
 *
 * `machine_offers.provider_cost_uc_per_hour` is the specific SKU's cost at this provider.
 * `machine_classes.provider_cost_uc_per_hour` is the catalog's figure and the fallback
 * when the instance has no provider yet or no offer was observed for the pair. Both are
 * estimates. Only a figure the provider itself reports, carried by
 * `TickRequest.providerReportedCostUc`, is a measured cost.
 */
async function meterRates(db: Queryable, instance: MeterableInstance): Promise<MeterRates> {
  const row = await db.one(
    `SELECT mc.display_name,
            mc.provider_cost_uc_per_hour AS class_cost_uc_per_hour,
            (SELECT o.provider_cost_uc_per_hour
               FROM machine_offers o
              WHERE o.machine_class_id = mc.id AND o.provider_id = $2
              ORDER BY o.observed_at DESC
              LIMIT 1) AS offer_cost_uc_per_hour
       FROM machine_classes mc
      WHERE mc.id = $1`,
    [instance.machineClassId, instance.providerId],
  );
  if (row === null) {
    // `fk_instances_machine_class_id_20` makes this unreachable. It throws rather than
    // defaulting a cost, because a guessed cost would be published as margin.
    throw new Error(`metering: instance ${instance.id} has no machine class row`);
  }
  const offerCost = row['offer_cost_uc_per_hour'];
  return {
    displayName: str(row, 'display_name'),
    providerCostUcPerHour:
      offerCost === null || offerCost === undefined
        ? uc(row, 'class_cost_uc_per_hour')
        : uc(row, 'offer_cost_uc_per_hour'),
  };
}

/**
 * The cumulative second this hour's receipt starts counting from. §8.1, and
 * `spec/data-model.md` §2f.
 *
 * A receipt accumulates `amount_uc` over every entry in its hour, and `charge()` hashes a
 * line whose `basis` must satisfy
 * `amount_uc == owed(rate, seconds_to) − owed(rate, seconds_from)`; `assertLineArithmetic`
 * refuses a line that does not. The basis a tick passes is therefore the receipt's
 * window, not the tick's: `seconds_from` is the `cumulative_seconds` of the last tick
 * before this hour began, and `seconds_to` is the current mark. The deltas telescope, so
 * the subtraction equals the receipt's running total at every tick of the hour.
 */
async function receiptWindowStartSeconds(
  db: Queryable,
  args: { readonly instanceId: string; readonly throughAt: string },
): Promise<number> {
  const row = await db.one(
    `SELECT cumulative_seconds
       FROM metering_ticks
      WHERE instance_id = $1 AND through_at < $2
      ORDER BY tick_seq DESC
      LIMIT 1`,
    [args.instanceId, startOfUtcHour(args.throughAt)],
  );
  return row === null ? 0 : uc(row, 'cumulative_seconds');
}

/* ------------------------------------------------------------ a community rental */

/** What the meter needs of a community rental's job, read under its lock. */
type CommunityJob = {
  readonly jobId: string;
  readonly shareBps: number;
  readonly earningBaseUc: number;
  readonly lastGoodAt: string | null;
  readonly unconfirmedMs: number;
  readonly payeeProviderId: string;
};

/**
 * The instance's rental job on a host's GPU, locked, or null for a supplier machine.
 *
 * An instance rented from the community provider always has one, because the job id is
 * its provider instance id. One without is a defect, and it throws rather than falling
 * back to the uncapped supplier meter.
 */
async function communityJobOf(tx: Queryable, instance: MeterableInstance): Promise<CommunityJob | null> {
  const row = await tx.one(
    `SELECT j.id, j.share_bps, j.earning_base_uc, j.last_good_at, j.unconfirmed_ms, h.payee_provider_id
       FROM host_jobs j JOIN hosts h ON h.id = j.host_id
      WHERE j.instance_id = $1 AND j.kind = 'rental'
      FOR UPDATE OF j`,
    [instance.id],
  );
  if (row !== null) {
    return {
      jobId: str(row, 'id'),
      shareBps: int(row, 'share_bps'),
      earningBaseUc: uc(row, 'earning_base_uc'),
      lastGoodAt: timestampOrNull(row, 'last_good_at'),
      unconfirmedMs: int(row, 'unconfirmed_ms'),
      payeeProviderId: str(row, 'payee_provider_id'),
    };
  }
  if (instance.providerId === null) return null;
  const provider = await tx.one('SELECT slug FROM providers WHERE id = $1', [instance.providerId]);
  if (provider !== null && str(provider, 'slug') === 'community') {
    throw new Error(`metering: community instance ${instance.id} has no rental job, so nothing it ran can be confirmed`);
  }
  return null;
}

/**
 * The cap of `docs/marketplace.md` §11.1:
 * `floor((min(through_at, last_good_at) − answered_at − unconfirmed_ms) / 1000)`, and
 * zero before the first good heartbeat. It never decreases, because a gap moves
 * `last_good_at` and `unconfirmed_ms` by the same amount, so the meter's identity holds.
 */
export function confirmedSeconds(
  answeredAt: string,
  throughAt: string,
  job: { readonly lastGoodAt: string | null; readonly unconfirmedMs: number },
): number {
  if (job.lastGoodAt === null) return 0;
  const until = Math.min(Date.parse(throughAt), Date.parse(job.lastGoodAt));
  return meteredSeconds(Date.parse(answeredAt) + job.unconfirmedMs, until);
}

/**
 * The host's share of one charge (`docs/marketplace.md` §11.2): cumulative over the
 * job's deposit-funded charges, then a difference, so it telescopes. `charge()` spends
 * granted credit first, so with the balance locked the deposit-funded part of `amountUc`
 * is whatever exceeds the granted credit.
 */
function hostShareOf(
  balance: { readonly balance_uc: number; readonly refundable_uc: number },
  amountUc: number,
  job: CommunityJob,
): { readonly costUc: number; readonly depositFundedUc: number } {
  const grantedUc = Math.max(0, balance.balance_uc - balance.refundable_uc);
  const depositFundedUc = Math.max(0, amountUc - grantedUc);
  return {
    costUc: hostShareDeltaUc(job.shareBps, job.earningBaseUc, job.earningBaseUc + depositFundedUc),
    depositFundedUc,
  };
}

/* --------------------------------------------------------------------- one tick */

/**
 * Raised inside the tick transaction to roll it back. Callers never see it.
 *
 * Two cases raise it, and both mean the work was already done: a unique violation on
 * `metering_ticks_seq`, and a `charge()` that returned a replay. A replay means the entry
 * for this key already exists, so a second tick row would count one charge twice in
 * `Σ metering_ticks.amount_uc` and break I12. The tick that charged is already committed.
 */
class TickSuperseded extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(`metering: tick superseded (${detail})`);
    this.name = 'TickSuperseded';
    this.detail = detail;
  }
}

function isTickSeqViolation(error: unknown): boolean {
  if (!(error instanceof PgError)) return false;
  return error.code === SQLSTATE.uniqueViolation && (error.constraint ?? '').includes('metering_ticks_seq');
}

/** A report for a tick that wrote nothing. */
function nothingHappened(
  instanceId: string,
  outcome: TickOutcome,
  detail: string | null = null,
): TickReport {
  return {
    instanceId,
    outcome,
    tickSeq: null,
    tickId: null,
    cumulativeSeconds: 0,
    secondsDelta: 0,
    amountUc: 0,
    providerCostUc: 0,
    entryId: null,
    receiptId: null,
    isFinal: false,
    availableAfterUc: null,
    stopRequired: null,
    detail,
  };
}

/**
 * One tick: the eight steps of §7.3, in one transaction.
 *
 * Every outcome the procedure anticipates is returned as a report: a machine that is not
 * running, one that never answered, a duplicate tick, a wallet that cannot pay. A throw
 * is a bug or an unreachable database, and `tickAll` collects it into `failures`.
 */
export async function tickInstance(
  pool: Pool,
  subject: MeterSubject,
  request: TickRequest,
): Promise<TickReport> {
  const throughAt = instantOf(request.throughAt, 'through_at').toISOString();
  // Read before the transaction opens, because §5.1's first lock is the wallet's and the
  // wallet id lives on the instance. A machine is never reassigned to another wallet, so
  // this one field is safe to read outside the instance's lock. Every figure the charge
  // uses comes from the locked re-read below.
  const walletId = await walletIdOf(pool, subject.id);

  try {
    return await transaction(pool, (tx) => tickSteps(tx, subject, request, walletId));
  } catch (error: unknown) {
    if (error instanceof TickSuperseded) {
      return nothingHappened(subject.id, 'duplicate', error.detail);
    }
    return rethrowOrRefusal(error, { instanceId: subject.id, walletId, throughAt });
  }
}

/**
 * The same tick, inside a transaction the caller already holds.
 *
 * `stopInstance` releases the start hold and closes the meter in one transaction,
 * because `charge()` refuses anything above `balance_uc − held_uc`, and a wallet whose
 * whole balance is its own start hold could otherwise never pay for its machine.
 * `tickInstance` cannot be used there: it opens its own transaction on a second
 * connection, which would wait on the balance lock the first one holds, a deadlock
 * PostgreSQL cannot detect. On the caller's connection, re-taking that lock is a no-op.
 *
 * The tick runs under a savepoint, so a duplicate tick or a refused charge undoes this
 * tick only. Without it, a refused final charge would abort the whole stop transaction,
 * hold release included, and a stop would fail exactly when the balance is empty.
 *
 * Any other error is rethrown after the rollback to the savepoint, so a serialization
 * failure reaches the caller's `transaction()` and is retried there as a whole.
 */
export async function tickInstanceInTransaction(
  tx: Queryable,
  subject: MeterSubject,
  request: TickRequest,
): Promise<TickReport> {
  const throughAt = instantOf(request.throughAt, 'through_at').toISOString();
  const walletId = await walletIdOf(tx, subject.id);

  await tx.query(`SAVEPOINT ${TICK_SAVEPOINT}`);
  try {
    const report = await tickSteps(tx, subject, request, walletId);
    await tx.query(`RELEASE SAVEPOINT ${TICK_SAVEPOINT}`);
    return report;
  } catch (error: unknown) {
    try {
      await tx.query(`ROLLBACK TO SAVEPOINT ${TICK_SAVEPOINT}`);
      await tx.query(`RELEASE SAVEPOINT ${TICK_SAVEPOINT}`);
    } catch {
      // The connection could not roll back to the savepoint. Report the original error;
      // the caller's transaction is finished either way.
      throw error;
    }
    if (error instanceof TickSuperseded) {
      return nothingHappened(subject.id, 'duplicate', error.detail);
    }
    return rethrowOrRefusal(error, { instanceId: subject.id, walletId, throughAt });
  }
}

/** A fixed name, so a savepoint from elsewhere cannot be the one rolled back to. */
const TICK_SAVEPOINT = 'watt_meter_tick';

/**
 * The eight steps, against whatever transaction they are handed.
 *
 * Both entry points above share it, so there is one place a `tick_seq` is assigned and
 * one path the money moves through, as `spec/ledger.md` rule 6 requires.
 */
async function tickSteps(
  tx: Queryable,
  subject: MeterSubject,
  request: TickRequest,
  walletId: string,
): Promise<TickReport> {
  const throughAt = instantOf(request.throughAt, 'through_at').toISOString();
  const isFinal = request.isFinal === true;
  const stopReason = request.isFinal === true ? request.stopReason : null;

  // The balances row first, always: §5.1's global lock order. The instance row is locked
  // below, and `charge()` writes `instances` while holding this lock, so the other order
  // here could deadlock with any other money path.
  const balance = await lockBalance(tx, walletId);

  const fresh = await tx.one(
    `SELECT ${INSTANCE_COLUMNS} FROM instances WHERE id = $1 FOR UPDATE`,
    [subject.id],
  );
  if (fresh === null) throw new Error(`metering: no instance ${subject.id}`);
  const instance = rowToInstance(fresh);

  // ── 1. is_final set, or state not 'running' → exit. Do not charge.
  //
  // A final tick is allowed from any state an instance reaches after it answered, not
  // from `running` alone. The lifecycle moves `state` to `stopping` before it tears a
  // machine down, and refusing the close then would leave the last seconds unbilled and
  // the meter open. States before `running` have no `answered_at`, and step 2 refuses
  // them.
  const finalExists = await tx.one(
    `SELECT 1 AS present FROM metering_ticks WHERE instance_id = $1 AND is_final LIMIT 1`,
    [instance.id],
  );
  if (finalExists !== null) return nothingHappened(instance.id, 'already_final');
  if (!isFinal && instance.state !== 'running') {
    return nothingHappened(instance.id, 'not_running', instance.state);
  }

  // ── 2. answered_at is null → exit. `ins_never_answered_never_charged` would refuse
  //      the row as well.
  if (instance.answeredAt === null) {
    return nothingHappened(instance.id, 'never_answered');
  }

  // ── 3. cumulative = meteredSeconds(answered_at, through_at), in integer
  //      milliseconds. §3.1 forbids a wall-clock difference computed in floating-point
  //      seconds.
  //
  //      Clamped so the meter cannot run backwards. A `through_at` earlier than the last
  //      tick's is a late poll or a stepped clock, and it is recorded as a tick that
  //      charges nothing. `tickDeltaUc` would otherwise throw on the negative window.
  //
  //      A community rental is capped here, after the instance's lock and before any
  //      arithmetic. Its rental job, locked third (`docs/marketplace.md` §10.5), says how
  //      many of those seconds the platform confirmed. The seconds are capped, never the
  //      instant: the tick row, the charge and its receipt all keep `throughAt`, so a
  //      tick or a stop just after an hour boundary lands on that hour's receipt and not
  //      on the previous one, which the job runner has already finalised (§11.1).
  const community = await communityJobOf(tx, instance);
  const elapsedSeconds =
    community === null
      ? meteredSeconds(Date.parse(instance.answeredAt), Date.parse(throughAt))
      : confirmedSeconds(instance.answeredAt, throughAt, community);
  const cumulative = Math.max(elapsedSeconds, instance.meteredSeconds);
  if (community !== null && !isFinal && cumulative === instance.meteredSeconds && instance.lastTickSeq > 0) {
    return nothingHappened(instance.id, 'capped');
  }

  // ── 4. delta = tickDeltaUc(rate, instance.metered_seconds, cumulative).
  const amountUc = tickDeltaUc(instance.rateUcPerHour, instance.meteredSeconds, cumulative);

  // The seconds this tick accounts for: the elapsed seconds when money moved, and the
  // previous mark when it did not. A tick that charges nothing therefore advances
  // nothing, and its seconds remain in the next tick's window. At every rate this
  // catalog issues the two are identical, because `owed` fails to advance only when no
  // whole second has passed. They differ only below one micro-credit per second, where
  // a second can cost the platform something and the customer nothing. Carrying the
  // second forward keeps it in the provider cost.
  const accountedSeconds = amountUc === 0 ? instance.meteredSeconds : cumulative;
  const secondsDelta = accountedSeconds - instance.meteredSeconds;

  const rates = await meterRates(tx, instance);
  /* A community rental's provider cost is the host's share of the deposit-funded part of
   * this charge (§11.2): measured, not estimated, and owed to the host's payee. */
  const share = community === null ? null : hostShareOf(balance, amountUc, community);
  const providerCostUc =
    share === null
      ? providerCostForTick({
          instance,
          rates,
          reportedCostUc: request.providerReportedCostUc ?? null,
          amountUc,
          from: instance.meteredSeconds,
          to: accountedSeconds,
        })
      : share.costUc;

  const secondsFrom = await receiptWindowStartSeconds(tx, {
    instanceId: instance.id,
    throughAt,
  });
  const tickSeq = instance.lastTickSeq + 1;

  // §10: the start hold is released on the first successful tick. It is released before
  // the charge and in the same transaction. `charge()` refuses anything above
  // `balance_uc − held_uc`, so a first tick charged with the hold still in place could
  // be refused by the balance reserved for this machine, and `availableAfterUc` below
  // would read one hold short and stop a funded machine. The release commits only if
  // the tick does.
  if (tickSeq === 1 && instance.holdId !== null) {
    await releaseHoldInTransaction(tx, { holdId: instance.holdId, occurredAt: throughAt });
  }

  // ── 7 (before 5, see the header). The charge, in this transaction, so the tick row
  //      can carry its receipt id and neither can exist without the other.
  //      §4.4 and step 6: a zero amount writes no entry and no postings. It still
  //      writes a receipt, which is what `metering_ticks.receipt_id NOT NULL` needs.
  const charge = await inTransaction.charge(
    tx,
    chargeRequestFor({
      instance,
      rates,
      tickSeq,
      isFinal,
      amountUc,
      providerCostUc,
      providerId: community === null ? instance.providerId : community.payeeProviderId,
      providerCostBasis: community === null ? 'estimated' : 'actual',
      secondsFrom,
      secondsTo: accountedSeconds,
      throughAt,
    }),
  );
  if (charge.replay) throw new TickSuperseded('charge_already_made');

  if (community !== null && share !== null && amountUc > 0) {
    // The earning base moves only with a charge that landed, in the charge's transaction.
    await tx.query(
      'UPDATE host_jobs SET earning_base_uc = earning_base_uc + $2, updated_at = now() WHERE id = $1',
      [community.jobId, share.depositFundedUc],
    );
    if (share.depositFundedUc < amountUc) {
      // D-15 (`docs/marketplace.md`) refuses a community rental to a wallet holding
      // granted credit, so a grant reaching a renting wallet is an anomaly. It is
      // recorded, and the host earns nothing on the granted part.
      await tx.query(
        `INSERT INTO incidents (id, kind, wallet_id, ref_type, ref_id, severity, state, detail, opened_at)
         VALUES ($1, 'payment_anomaly', $2, 'instance', $3, 'medium', 'open', $4, $5)`,
        [
          newId('incident'),
          instance.walletId,
          instance.id,
          JSON.stringify({
            reason: 'granted_credit_on_community_rental',
            charged_uc: amountUc,
            deposit_funded_uc: share.depositFundedUc,
          }),
          throughAt,
        ],
      );
    }
  }

  // ── 5. The tick row at tick_seq = last_tick_seq + 1, and the instance's own
  //      figures, in this transaction. `charge()` returns a null `entryId` for a zero
  //      amount, which satisfies `mt_zero_has_no_entry`.
  const tickId = newId('meteringTick');
  try {
    await tx.query(
      `INSERT INTO metering_ticks
         (id, instance_id, wallet_id, tick_seq, cumulative_seconds, seconds_delta,
          rate_uc_per_hour, amount_uc, provider_cost_uc, receipt_id, ledger_entry_id,
          through_at, is_final)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        tickId,
        instance.id,
        instance.walletId,
        tickSeq,
        accountedSeconds,
        secondsDelta,
        instance.rateUcPerHour,
        amountUc,
        providerCostUc,
        charge.receiptId,
        charge.entryId,
        throughAt,
        isFinal,
      ],
    );
  } catch (error: unknown) {
    // Step 5: a unique violation means a concurrent or duplicated tick, and it is
    // swallowed. The `FOR UPDATE` above serialises every tick that goes through this
    // function, so this is reached only by a writer that did not take the lock, such
    // as a repair script. The row already there is the record of those seconds.
    if (isTickSeqViolation(error)) throw new TickSuperseded('tick_seq_taken');
    throw error;
  }

  // ── 8. On the final tick, stopped_at and the stop reason in the same transaction
  //      as the tick. `COALESCE` keeps the lifecycle's own record of why it stopped.
  await tx.query(
    `UPDATE instances
        SET metered_seconds = $2,
            charged_uc = charged_uc + $3,
            provider_cost_uc = provider_cost_uc + $4,
            last_tick_seq = $5,
            last_tick_at = $6,
            stopped_at = CASE WHEN $7 THEN COALESCE(stopped_at, $6) ELSE stopped_at END,
            stop_reason = CASE WHEN $7 THEN COALESCE(stop_reason, $8) ELSE stop_reason END,
            updated_at = now()
      WHERE id = $1`,
    [
      instance.id,
      accountedSeconds,
      amountUc,
      providerCostUc,
      tickSeq,
      throughAt,
      isFinal,
      stopReason,
    ],
  );

  if (tickSeq === 1) {
    await emitMeterEvent(tx, {
      name: 'meter.started',
      walletId: instance.walletId,
      instanceId: instance.id,
      occurredAt: throughAt,
      payload: {
        instance_id: instance.id,
        rate_uc_per_hour: instance.rateUcPerHour,
        started_at: instance.answeredAt,
      },
    });
  }

  if (isFinal) {
    await emitMeterStopped(tx, {
      instance,
      stopReason: stopReason ?? instance.stopReason ?? 'operator',
      throughAt,
      finalTickSeq: tickSeq,
      chargedUc: instance.chargedUc + amountUc,
      providerCostUc: instance.providerCostUc + providerCostUc,
      meteredSeconds: accountedSeconds,
    });
  }

  return {
    instanceId: instance.id,
    outcome: amountUc === 0 ? 'zero' : 'charged',
    tickSeq,
    tickId,
    cumulativeSeconds: accountedSeconds,
    secondsDelta,
    amountUc,
    providerCostUc,
    entryId: charge.entryId,
    receiptId: charge.receiptId,
    isFinal,
    availableAfterUc: charge.availableAfterUc,
    stopRequired: stopIfExhausted(instance, charge.availableAfterUc, throughAt),
    detail: null,
  } satisfies TickReport;
}

/** The wallet whose `balances` row has to be locked first. */
async function walletIdOf(db: Queryable, instanceId: string): Promise<string> {
  const row = await db.one('SELECT wallet_id FROM instances WHERE id = $1', [instanceId]);
  if (row === null) throw new Error(`metering: no instance ${instanceId}`);
  return str(row, 'wallet_id');
}

/**
 * §10.1's stop threshold: `available_uc <= 0` → stop the instance with
 * `balance_exhausted`.
 *
 * Returned, never acted on. The meter decides because it has the balance after every
 * charge; the lifecycle acts because stopping means calling a provider.
 */
function stopIfExhausted(
  instance: MeterableInstance,
  availableAfterUc: number,
  occurredAt: string,
): StopRequest | null {
  if (availableAfterUc > 0) return null;
  return {
    instanceId: instance.id,
    walletId: instance.walletId,
    reason: 'balance_exhausted',
    availableUc: availableAfterUc,
    occurredAt,
  };
}

/** The refusals that mean a machine can no longer be billed, and the stop each asks for. */
const STOP_FOR: Readonly<Record<string, StopRequest['reason'] | undefined>> = {
  insufficient_balance: 'balance_exhausted',
  spend_cap_exceeded: 'spend_cap_reached',
  api_key_disabled: 'key_disabled',
  api_key_invalid: 'key_disabled',
};

/**
 * Turns a refused charge into a report, or rethrows.
 *
 * `insufficient_balance` is the ordinary end of a rental whose wallet ran dry. The whole
 * transaction rolls back, so nothing is written: no entry, no tick, no metered second.
 * The seconds stay unmetered. After a top-up, the next tick charges the whole window in
 * closed form, so the customer pays once for exactly what they used and I12 holds across
 * the gap. A machine that is never topped up is stopped, and the unpayable seconds are
 * billed to nobody and leave no orphaned tick.
 *
 * `spend_cap_exceeded` asks for a stop as well, as `spend_cap_reached`, and so does a key
 * that was disabled or deleted, as `key_disabled`. A machine whose key cannot be charged
 * cannot be billed, and one left running is paid for by the platform. The stop's final
 * tick settles the seconds already used (`settlesUsage`), so nothing runs unbilled.
 */
function rethrowOrRefusal(
  error: unknown,
  subject: { readonly instanceId: string; readonly walletId: string; readonly throughAt: string },
): TickReport {
  if (!isWattError(error)) throw error;
  const reason = STOP_FOR[error.code];
  if (reason === undefined) throw error;

  const details = error.details ?? {};
  const available = details['available_uc'];
  const availableUc = typeof available === 'number' ? available : 0;
  const base = nothingHappened(subject.instanceId, 'refused', error.code);
  return {
    ...base,
    ...(reason === 'balance_exhausted' ? { availableAfterUc: availableUc } : {}),
    stopRequired: {
      instanceId: subject.instanceId,
      walletId: subject.walletId,
      reason,
      availableUc,
      occurredAt: subject.throughAt,
    },
  };
}

/** The provider cost of this tick, measured when the provider will say and derived when not. */
function providerCostForTick(args: {
  readonly instance: MeterableInstance;
  readonly rates: MeterRates;
  readonly reportedCostUc: number | null;
  readonly amountUc: number;
  readonly from: number;
  readonly to: number;
}): number {
  // A zero-money tick records no provider cost. §8.2 ties `receipts.provider_cost_uc` to
  // the entries attached to the receipt, and a zero tick attaches none. The seconds are
  // carried forward by `accountedSeconds`, so the cost is deferred, not lost.
  if (args.amountUc === 0) return 0;
  // `charge()` refuses a cost without a provider (`validate`, step 1), and a machine with
  // no `provider_id` has not been allocated anywhere yet.
  if (args.instance.providerId === null) return 0;

  if (args.reportedCostUc !== null) {
    // The provider's total so far, minus what is already recorded. Clamped at zero: a
    // provider that revises a figure downward must not produce a negative cost, which
    // `mt_nonneg` and `charge()` would both refuse.
    assertNonNegativeUc(args.reportedCostUc, 'provider_cost_uc');
    return Math.max(0, args.reportedCostUc - args.instance.providerCostUc);
  }
  return costDeltaUc(args.rates.providerCostUcPerHour, args.from, args.to);
}

/**
 * The `charge()` call one tick makes. §7, with §6.5's keys.
 *
 * `meter:<instance_id>:<tick_seq>`, and `meter:<instance_id>:final` for the last one.
 * Both are derived from the work rather than generated per attempt, as §6.5 requires
 * for idempotency to hold across retries.
 */
function chargeRequestFor(args: {
  readonly instance: MeterableInstance;
  readonly rates: MeterRates;
  readonly tickSeq: number;
  readonly isFinal: boolean;
  readonly amountUc: number;
  readonly providerCostUc: number;
  /** Who the cost is owed to: the provider, or a community host's payee. */
  readonly providerId: string | null;
  readonly providerCostBasis: 'actual' | 'estimated';
  readonly secondsFrom: number;
  readonly secondsTo: number;
  readonly throughAt: string;
}): ChargeRequest {
  const { instance, secondsFrom, secondsTo } = args;

  // Both marks are cumulative since the instance answered and span this receipt's hour,
  // not this tick. See `receiptWindowStartSeconds`: the line's `amount_uc` accumulates
  // over the receipt, and `assertLineArithmetic` refuses a basis that describes one tick.
  const costBasis: CostBasis = {
    unit: 'second',
    rate_uc_per_hour: instance.rateUcPerHour,
    seconds_from: secondsFrom,
    seconds_to: secondsTo,
  };

  return {
    idempotencyKey: args.isFinal
      ? `meter:${instance.id}:final`
      : `meter:${instance.id}:${args.tickSeq}`,
    walletId: instance.walletId,
    apiKeyId: instance.apiKeyId,
    /* The last tick settles seconds already used. A key at its cap, or switched off,
     * cannot start anything; it does not make a machine that ran free. */
    ...(args.isFinal ? { settlesUsage: true } : {}),
    kind: 'machine_meter',
    amountUc: args.amountUc,
    providerCostUc: args.providerCostUc,
    providerId: args.providerCostUc > 0 ? args.providerId : null,
    costBasis,
    providerCostBasis: args.providerCostBasis,
    ref: { type: 'instance', id: instance.id },
    // The duration of the receipt's window, so `what` and `metered_seconds` on the
    // hashed line describe the same period. `spec/data-model.md` §7.1 fixes the format
    // and `machineWhat` is its one implementation.
    receiptWhat: machineWhat(args.rates.displayName, secondsTo - secondsFrom),
    receiptWindow: {
      from: later(instance.answeredAt ?? args.throughAt, startOfUtcHour(args.throughAt)),
      to: args.throughAt,
    },
    productLine: 'machine',
    source: 'balance',
    bookingId: null,
    occurredAt: args.throughAt,
    lowBalanceContext: { instanceId: instance.id, rateUcPerHour: instance.rateUcPerHour },
  } satisfies ChargeRequest;
}

/* ---------------------------------------------------------------------- events */

/** The two meter events of `spec/events.md` §3.2. */
export type MeterEventName = 'meter.started' | 'meter.stopped';

/**
 * Writes a meter event through `enqueue`, the only writer of `event_outbox`.
 *
 * `OutboxEvent.name` is typed to the ledger's own event names, although the column is a
 * plain `varchar(48)` and `spec/events.md` §1 makes the table the delivery contract for
 * every event. The cast below is the alternative to a second `INSERT INTO event_outbox`,
 * which would give the table two writers. `src/outputs/db.ts` does the same.
 */
async function emitMeterEvent(
  tx: Queryable,
  event: {
    readonly name: MeterEventName;
    readonly walletId: string;
    readonly instanceId: string;
    readonly occurredAt: string;
    readonly payload: Record<string, unknown>;
  },
): Promise<string> {
  const envelope = {
    name: event.name,
    walletId: event.walletId,
    ref: { type: 'instance', id: event.instanceId },
    occurredAt: event.occurredAt,
    payload: event.payload,
  } as unknown as OutboxEvent;
  return enqueue(tx, envelope);
}

/**
 * `meter.stopped`, with the whole summary `spec/events.md` §3.2 requires.
 *
 * The event carries the summary so that its consumers do not have to query back.
 * `receipt_ids` is a list because a long rental produces one receipt per hour. The list
 * is complete only after the final charge has created or appended this hour's receipt,
 * which is a second reason the charge and the tick share a transaction.
 */
async function emitMeterStopped(
  tx: Queryable,
  args: {
    readonly instance: MeterableInstance;
    readonly stopReason: StopReason;
    readonly throughAt: string;
    readonly finalTickSeq: number;
    readonly chargedUc: number;
    readonly providerCostUc: number;
    readonly meteredSeconds: number;
  },
): Promise<void> {
  const receipts = await tx.query(
    `SELECT id FROM receipts
      WHERE ref_type = 'instance' AND ref_id = $1 AND kind = 'machine'
      ORDER BY hour, id`,
    [args.instance.id],
  );
  const ticks = await tx.one(
    'SELECT count(*)::int AS tick_count FROM metering_ticks WHERE instance_id = $1',
    [args.instance.id],
  );

  await emitMeterEvent(tx, {
    name: 'meter.stopped',
    walletId: args.instance.walletId,
    instanceId: args.instance.id,
    occurredAt: args.throughAt,
    payload: {
      instance_id: args.instance.id,
      stop_reason: args.stopReason,
      started_at: args.instance.answeredAt,
      stopped_at: args.instance.stoppedAt ?? args.throughAt,
      metered_seconds: args.meteredSeconds,
      charged_uc: args.chargedUc,
      provider_cost_uc: args.providerCostUc,
      tick_count: ticks === null ? args.finalTickSeq : int(ticks, 'tick_count'),
      final_tick_seq: args.finalTickSeq,
      receipt_ids: receipts.rows.map((row) => str(row, 'id')),
    },
  });
}

/* ------------------------------------------------------------------- the loop */

/**
 * Ticks every running instance once. The job loop's body.
 *
 * One instance failing does not stop the others. A machine whose wallet is frozen, whose
 * class row is missing, or that loses a race with the lifecycle costs its own tick only:
 * the error is collected in `failures` and the loop moves on.
 *
 * `stop` is the lifecycle's stop path, injected. Without it, a stop verdict is still
 * reported in `stopsRequested`.
 */
export async function tickAll(
  pool: Pool,
  args: {
    readonly nowIso: string;
    readonly limit?: number;
    readonly stop?: InstanceStopper;
  },
): Promise<MeterRunReport> {
  const nowIso = instantOf(args.nowIso, 'now').toISOString();
  const running = await listRunningInstances(pool, { limit: args.limit ?? 500 });

  const reports: TickReport[] = [];
  const stopsRequested: StopRequest[] = [];
  const failures: { instanceId: string; error: Error }[] = [];

  for (const instance of running) {
    let report: TickReport;
    try {
      report = await tickInstance(pool, instance, { throughAt: nowIso });
    } catch (error: unknown) {
      failures.push({ instanceId: instance.id, error: asError(error) });
      continue;
    }
    reports.push(report);

    if (report.stopRequired === null) continue;
    const stopRequest = report.stopRequired;
    stopsRequested.push(stopRequest);
    if (args.stop === undefined) continue;
    try {
      await args.stop(stopRequest);
    } catch (error: unknown) {
      failures.push({ instanceId: instance.id, error: asError(error) });
    }
  }

  return { nowIso, reports, stopsRequested, failures };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/* A tick row as stored, for tests that read it back. */
export type MeteringTickRow = {
  readonly id: string;
  readonly tickSeq: number;
  readonly cumulativeSeconds: number;
  readonly secondsDelta: number;
  readonly amountUc: number;
  readonly providerCostUc: number;
  readonly receiptId: string;
  readonly ledgerEntryId: string | null;
  readonly throughAt: string;
  readonly isFinal: boolean;
};

export async function listTicks(
  db: Queryable,
  instanceId: string,
): Promise<readonly MeteringTickRow[]> {
  const result = await db.query(
    `SELECT id, tick_seq, cumulative_seconds, seconds_delta, amount_uc, provider_cost_uc,
            receipt_id, ledger_entry_id, through_at, is_final
       FROM metering_ticks
      WHERE instance_id = $1
      ORDER BY tick_seq`,
    [instanceId],
  );
  return result.rows.map((row) => ({
    id: str(row, 'id'),
    tickSeq: int(row, 'tick_seq'),
    cumulativeSeconds: uc(row, 'cumulative_seconds'),
    secondsDelta: uc(row, 'seconds_delta'),
    amountUc: uc(row, 'amount_uc'),
    providerCostUc: uc(row, 'provider_cost_uc'),
    receiptId: str(row, 'receipt_id'),
    ledgerEntryId: strOrNull(row, 'ledger_entry_id'),
    throughAt: timestamp(row, 'through_at'),
    isFinal: bool(row, 'is_final'),
  }));
}
