/**
 * The `instances` table: every read of it and every write to it.
 *
 * Two properties shape this file, as they do `src/payments/pg/stores.ts`:
 *
 *   - The patch map is explicit, so an unknown key is rejected rather than ignored.
 *     `setClause` throws for a field with no column. An ignored patch key on a state
 *     machine is a write that did not happen: an instance would stay `provisioning`
 *     while every caller believed it had answered.
 *   - Every mutating method takes a `Queryable`, not the pool. `spec/ledger.md` §5
 *     requires a state change and its ledger write to commit or roll back together.
 *     `openapi.yaml` puts the final tick and the stop in one transaction, so
 *     `markStopped` must be callable from inside the metering module's transaction.
 *
 * This file is the only writer of the table, which is what makes `transition`'s `from`
 * guard effective. A second writer that updated `state` unconditionally would
 * reintroduce the races the guard refuses.
 *
 * Every money column is read through the ledger's `rows.ts` helpers. That is the third
 * `assertUc` boundary `spec/ledger.md` §2.1 requires, on values read out of a database
 * row, and it implements invariant I14.
 *
 * Nothing here opens a connection. The pool comes from `src/db/pool.ts` via the caller,
 * because that import installs the driver's type parsers. A pool opened without it
 * returns `int8` as a string, and `owed(rate, seconds)` would multiply a string.
 *
 * The catalog readers are plain functions because `machine_classes`, `machine_offers`
 * and `ssh_keys` are only read here. A store object would suggest a write surface that
 * does not exist.
 */

import { decodeCursor, encodeCursor } from '../ledger/read.ts';
import {
  bool,
  int,
  json,
  str,
  strOrNull,
  timestamp,
  timestampOrNull,
  uc,
} from '../ledger/rows.ts';
import { PgError, SQLSTATE, type Queryable, type Row } from '../ledger/db.ts';
import { errors, type WattError } from '../api/errors.ts';

/* ------------------------------------------------------------------ the states */

/** `ins_state_vals`. The order is the lifecycle; `failed` is off to one side of it. */
export type InstanceState =
  | 'requested'
  | 'provisioning'
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'failed';

/** `ins_stop_reason_vals`. */
export type StopReason =
  | 'user'
  | 'balance_exhausted'
  | 'provider_dropped'
  | 'never_answered'
  | 'terms_violation'
  | 'operator'
  | 'expired'
  /** The API key that rented it reached its daily cap. Migration 0005. */
  | 'spend_cap_reached'
  /** The API key that rented it was disabled or deleted. Migration 0005. */
  | 'key_disabled';

/**
 * The states `instances_one_running` indexes. Despite the name, that is every live
 * state, not `running` alone:
 *
 * ```sql
 * CREATE UNIQUE INDEX instances_one_running ON instances (wallet_id, live_slot)
 *   WHERE state IN ('requested','provisioning','starting','running','stopping');
 * ```
 *
 * `requested` and `stopping` are live, with two consequences:
 *
 *   - A machine that is still shutting down occupies its slot. Its meter has not been
 *     closed yet, and the index exists to prevent two open meters in one slot.
 *   - A `failed` instance blocks nothing, so a start that never answered leaves the
 *     wallet free to try again immediately.
 *
 * Kept as one exported array so the pre-check query cannot drift from the index.
 * `instances.test.ts` fails if the index's predicate changes.
 */
export const LIVE_STATES = [
  'requested',
  'provisioning',
  'starting',
  'running',
  'stopping',
] as const satisfies readonly InstanceState[];

/**
 * `instances.access`, from `spec/data-model.md` §5.1:
 * `{"ssh":{"host":"…","port":22,"user":"root"},"tunnel":{"url":"…","expires_at":"…"}}`.
 *
 * The keys are snake_case because the value crosses a boundary: it is stored verbatim in
 * a `jsonb` column and returned on the wire by `GET /v1/instances/{id}/access`.
 */
export type InstanceAccess = {
  readonly ssh: { readonly host: string; readonly port: number; readonly user: string };
  readonly tunnel?: { readonly url: string; readonly expires_at: string };
};

/* ------------------------------------------------------------------- the row */

/** Written once, so two reads cannot select different columns. */
const COLUMNS = `id, wallet_id, api_key_id, machine_class_id, provider_id,
  provider_instance_id, requested, state, rate_uc_per_hour, hold_id, booking_id,
  attempt_count, requested_at, answered_at, stopped_at, stop_reason, metered_seconds,
  charged_uc, provider_cost_uc, last_tick_seq, last_tick_at, low_balance_notified_at,
  access, created_at, updated_at`;

export type InstanceRow = {
  readonly id: string;
  readonly walletId: string;
  readonly apiKeyId: string | null;
  readonly machineClassId: string;
  readonly providerId: string | null;
  readonly providerInstanceId: string | null;
  /** The original ask, verbatim. `spec/data-model.md` §5.1. */
  readonly requested: Record<string, unknown>;
  readonly state: InstanceState;
  readonly rateUcPerHour: number;
  readonly holdId: string | null;
  readonly bookingId: string | null;
  readonly attemptCount: number;
  readonly requestedAt: string;
  /** The meter's zero. Null until the machine answered. */
  readonly answeredAt: string | null;
  readonly stoppedAt: string | null;
  readonly stopReason: StopReason | null;
  readonly meteredSeconds: number;
  readonly chargedUc: number;
  readonly providerCostUc: number;
  readonly lastTickSeq: number;
  readonly lastTickAt: string | null;
  readonly lowBalanceNotifiedAt: string | null;
  readonly access: InstanceAccess | null;
  readonly createdAt: string;
  readonly updatedAt: string;
};

/**
 * The access blob, validated rather than cast.
 *
 * This is what a customer needs to reach a machine they are being billed for. A
 * malformed blob, from a backfill or from an adapter that returned a port as a string,
 * would otherwise surface as an `ssh` command that cannot connect while the meter runs.
 */
function accessOf(row: Row): InstanceAccess | null {
  if (row['access'] === null || row['access'] === undefined) return null;
  const blob = json(row, 'access');
  const ssh = blob['ssh'];
  if (ssh === null || typeof ssh !== 'object' || Array.isArray(ssh)) {
    throw new Error('column access holds no ssh object');
  }
  const { host, port, user } = ssh as Record<string, unknown>;
  if (
    typeof host !== 'string' ||
    typeof user !== 'string' ||
    typeof port !== 'number' ||
    !Number.isInteger(port)
  ) {
    throw new Error('column access.ssh must hold a host, an integer port and a user');
  }
  const tunnel = blob['tunnel'];
  if (tunnel === null || tunnel === undefined) {
    return { ssh: { host, port, user } };
  }
  const t = tunnel as Record<string, unknown>;
  if (typeof t['url'] !== 'string' || typeof t['expires_at'] !== 'string') {
    throw new Error('column access.tunnel must hold a url and an expires_at');
  }
  return { ssh: { host, port, user }, tunnel: { url: t['url'], expires_at: t['expires_at'] } };
}

export function instanceRow(row: Row): InstanceRow {
  return {
    id: str(row, 'id'),
    walletId: str(row, 'wallet_id'),
    apiKeyId: strOrNull(row, 'api_key_id'),
    machineClassId: str(row, 'machine_class_id'),
    providerId: strOrNull(row, 'provider_id'),
    providerInstanceId: strOrNull(row, 'provider_instance_id'),
    requested: json(row, 'requested'),
    state: str(row, 'state') as InstanceState,
    rateUcPerHour: uc(row, 'rate_uc_per_hour'),
    holdId: strOrNull(row, 'hold_id'),
    bookingId: strOrNull(row, 'booking_id'),
    attemptCount: int(row, 'attempt_count'),
    requestedAt: timestamp(row, 'requested_at'),
    answeredAt: timestampOrNull(row, 'answered_at'),
    stoppedAt: timestampOrNull(row, 'stopped_at'),
    stopReason: strOrNull(row, 'stop_reason') as StopReason | null,
    meteredSeconds: int(row, 'metered_seconds'),
    chargedUc: uc(row, 'charged_uc'),
    providerCostUc: uc(row, 'provider_cost_uc'),
    lastTickSeq: int(row, 'last_tick_seq'),
    lastTickAt: timestampOrNull(row, 'last_tick_at'),
    lowBalanceNotifiedAt: timestampOrNull(row, 'low_balance_notified_at'),
    access: accessOf(row),
    createdAt: timestamp(row, 'created_at'),
    updatedAt: timestamp(row, 'updated_at'),
  };
}

/* ---------------------------------------------------------------- the writers */

export type NewInstance = {
  readonly id: string;
  readonly walletId: string;
  readonly apiKeyId: string | null;
  readonly machineClassId: string;
  readonly requested: Readonly<Record<string, unknown>>;
  /** Locked here, for the life of the instance. A catalog change never touches it. */
  readonly rateUcPerHour: number;
  readonly holdId: string;
  readonly requestedAt: string;
  /**
   * How many live machines this wallet may have at once. One unless the caller says
   * otherwise. The insert takes the lowest free slot up to this number, and
   * `instances_one_running` refuses two live rows in one slot.
   */
  readonly liveLimit?: number;
};

/** The most live machines any wallet may have, whatever its limit says. `ins_live_slot_range`. */
export const MAX_LIVE_SLOTS = 8;

/**
 * The columns a patch may touch, and the column each one writes.
 *
 * A key that is not here throws. The tick counters are in the map because the metering
 * module writes them through this store too, which keeps the table to one writer.
 */
const INSTANCE_PATCH: Readonly<Record<string, string>> = Object.freeze({
  state: 'state',
  providerId: 'provider_id',
  providerInstanceId: 'provider_instance_id',
  holdId: 'hold_id',
  attemptCount: 'attempt_count',
  answeredAt: 'answered_at',
  stoppedAt: 'stopped_at',
  stopReason: 'stop_reason',
  access: 'access',
  meteredSeconds: 'metered_seconds',
  chargedUc: 'charged_uc',
  providerCostUc: 'provider_cost_uc',
  lastTickSeq: 'last_tick_seq',
  lastTickAt: 'last_tick_at',
  lowBalanceNotifiedAt: 'low_balance_notified_at',
});

export type InstancePatch = {
  readonly state?: InstanceState;
  readonly providerId?: string | null;
  readonly providerInstanceId?: string | null;
  readonly holdId?: string | null;
  readonly attemptCount?: number;
  readonly answeredAt?: string | null;
  readonly stoppedAt?: string | null;
  readonly stopReason?: StopReason | null;
  readonly access?: InstanceAccess | null;
  readonly meteredSeconds?: number;
  readonly chargedUc?: number;
  readonly providerCostUc?: number;
  readonly lastTickSeq?: number;
  readonly lastTickAt?: string | null;
  readonly lowBalanceNotifiedAt?: string | null;
};

function setClause(
  patch: InstancePatch,
  firstParam: number,
): { readonly sql: string; readonly params: unknown[] } {
  const assignments: string[] = [];
  const params: unknown[] = [];
  for (const [field, value] of Object.entries(patch)) {
    const column = INSTANCE_PATCH[field];
    if (column === undefined) {
      throw new Error(`no column for the patched field "${field}" — add it or stop patching it`);
    }
    // `access` is `jsonb`. It is stringified here so that the parameter is unambiguous
    // at the call site.
    params.push(field === 'access' && value !== null ? JSON.stringify(value) : value);
    assignments.push(`${column} = $${String(firstParam + params.length - 1)}`);
  }
  if (assignments.length === 0) throw new Error('an empty patch is a bug, not a no-op');
  assignments.push('updated_at = now()');
  return { sql: assignments.join(', '), params };
}

/**
 * `23505` on `instances_one_running` is the only database refusal this module maps.
 *
 * It is matched by constraint name. `spec/data-model.md` §5.1 defines the limit as a
 * partial unique index whose violation the API maps to `instance_limit_reached`, not a
 * `SELECT count(*)` followed by an insert. Any other violation propagates: a `CHECK`
 * that refused one of these rows is a defect in this module, and an operator needs the
 * constraint name in the log.
 */
function translate(error: unknown): never {
  if (
    error instanceof PgError &&
    error.code === SQLSTATE.uniqueViolation &&
    error.constraint === 'instances_one_running'
  ) {
    throw limitReached(null, error);
  }
  throw error;
}

/**
 * One message for a limit of one machine and another for several, because "you already
 * have a machine" is false for a wallet that is allowed three and has three.
 */
export function limitReached(limit: number | null, cause?: unknown): WattError {
  return errors.instance_limit_reached(
    limit === null || limit <= 1
      ? 'You already have a machine. Stop it before starting another.'
      : `You already have ${String(limit)} machines, which is your limit. Stop one before starting another.`,
    { details: { limit: limit ?? 1, charged_uc: 0 }, ...(cause === undefined ? {} : { cause }) },
  );
}

async function one(
  db: Queryable,
  sql: string,
  params: readonly unknown[],
): Promise<InstanceRow | null> {
  const row = await db.one(sql, params).catch(translate);
  return row === null ? null : instanceRow(row);
}

export type InstancePage = {
  readonly data: readonly InstanceRow[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
};

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 200;

export type InstanceStore = {
  /**
   * The row, `requested`, nothing allocated and nothing answered.
   *
   * @throws WattError `instance_limit_reached` when `instances_one_running` refuses it.
   */
  insert(row: NewInstance): Promise<InstanceRow>;
  findById(id: string): Promise<InstanceRow | null>;
  /**
   * One instance, scoped to the owning wallet.
   *
   * The wallet is in the `WHERE` clause rather than compared afterwards.
   * `spec/errors.md` §4 requires `not_found` for a resource the caller may not see, with
   * no distinction between the two cases.
   */
  findForWallet(args: { walletId: string; instanceId: string }): Promise<InstanceRow | null>;
  /** The wallet's oldest live instance, if it has one. The predicate is `LIVE_STATES`. */
  findLive(walletId: string): Promise<InstanceRow | null>;
  /** How many live instances the wallet has. The predicate is `LIVE_STATES`. */
  countLive(walletId: string): Promise<number>;
  /** Every instance a poller has to look at: allocated, booting, running or stopping. */
  listLive(): Promise<readonly InstanceRow[]>;
  /**
   * Moves the row, but only from one of `from`.
   *
   * Returns `null` when the row was in none of those states, which tells the caller
   * that something else moved it first, typically a stop that landed while a poll was
   * in flight. An unconditional `UPDATE` would let such a poll write `running` over
   * `stopped`, leaving a live row for a destroyed machine with a closed meter.
   *
   * There is no `SELECT … FOR UPDATE` first. `spec/ledger.md` §5.1 fixes the lock order
   * as `balances` → `api_key_daily_spend` → `holds` → everything else, and a stop takes
   * the balance lock to release the hold and to charge. Locking `instances` before that
   * could deadlock. The conditional `UPDATE` holds the row lock only for the statement.
   */
  transition(args: {
    instanceId: string;
    from: readonly InstanceState[];
    patch: InstancePatch;
  }): Promise<InstanceRow | null>;
  /** An unconditional patch, for columns no state guard applies to. */
  update(id: string, patch: InstancePatch): Promise<InstanceRow>;
  /**
   * The terminal row: `stopped`, with its reason and the instant it ended.
   *
   * Called from inside the metering module's final-tick transaction, so that the final
   * tick and the stop commit together as `openapi.yaml` states. It writes `state`,
   * `stop_reason` and `stopped_at` only. The tick counters are written by the metering
   * module in the same transaction.
   *
   * Idempotent. A second stop finds the row already `stopped` and gets `null`, which
   * lets `stopInstance` answer 200 on a retry.
   */
  markStopped(args: {
    instanceId: string;
    stopReason: StopReason;
    stoppedAt: string;
  }): Promise<InstanceRow | null>;
  listByWallet(
    walletId: string,
    options: { state?: InstanceState | undefined; cursor?: string | undefined; limit?: number | undefined },
  ): Promise<InstancePage>;
};

export function pgInstanceStore(db: Queryable): InstanceStore {
  const select = `SELECT ${COLUMNS} FROM instances`;
  const live = LIVE_STATES.map((state) => `'${state}'`).join(',');

  return {
    async insert(row) {
      const limit = Math.min(Math.max(row.liveLimit ?? 1, 1), MAX_LIVE_SLOTS);
      /* The lowest slot no live machine of this wallet holds. The caller holds the
       * wallet's balance lock, so two starts for one wallet arrive here one at a time.
       * `instances_one_running` enforces the limit regardless. */
      const free = await db
        .query(
          `SELECT min(slot)::int AS slot
             FROM generate_series(1, $2::int) AS slot
            WHERE NOT EXISTS (SELECT 1 FROM instances i
                               WHERE i.wallet_id = $1 AND i.live_slot = slot
                                 AND i.state IN (${live}))`,
          [row.walletId, limit],
        )
        .catch(translate);
      const slot = (free.rows[0] as Record<string, unknown> | undefined)?.['slot'];
      if (typeof slot !== 'number') throw limitReached(limit);

      const inserted = await one(
        db,
        `INSERT INTO instances
           (id, wallet_id, api_key_id, machine_class_id, requested, state,
            rate_uc_per_hour, hold_id, attempt_count, requested_at, created_at, updated_at,
            live_slot)
         VALUES ($1, $2, $3, $4, $5, 'requested', $6, $7, 0, $8, $8, $8, $9)
         RETURNING ${COLUMNS}`,
        [
          row.id,
          row.walletId,
          row.apiKeyId,
          row.machineClassId,
          JSON.stringify(row.requested),
          row.rateUcPerHour,
          row.holdId,
          row.requestedAt,
          slot,
        ],
      );
      if (inserted === null) throw new Error(`instance ${row.id} vanished after its insert`);
      return inserted;
    },

    findById: (id) => one(db, `${select} WHERE id = $1`, [id]),

    findForWallet: ({ walletId, instanceId }) =>
      one(db, `${select} WHERE id = $1 AND wallet_id = $2`, [instanceId, walletId]),

    findLive: (walletId) =>
      one(
        db,
        `${select} WHERE wallet_id = $1 AND state IN (${live}) ORDER BY requested_at, id LIMIT 1`,
        [walletId],
      ),

    async countLive(walletId) {
      const result = await db
        .query(`SELECT count(*)::int AS n FROM instances WHERE wallet_id = $1 AND state IN (${live})`, [
          walletId,
        ])
        .catch(translate);
      const n = (result.rows[0] as Record<string, unknown> | undefined)?.['n'];
      if (typeof n !== 'number') throw new Error('instances: count(*) returned no row');
      return n;
    },

    async listLive() {
      const result = await db
        .query(`${select} WHERE state IN (${live}) ORDER BY requested_at, id`)
        .catch(translate);
      return result.rows.map(instanceRow);
    },

    transition: ({ instanceId, from, patch }) => {
      const { sql, params } = setClause(patch, 3);
      return one(
        db,
        `UPDATE instances SET ${sql}
          WHERE id = $1 AND state = ANY($2::text[])
          RETURNING ${COLUMNS}`,
        [instanceId, [...from], ...params],
      );
    },

    async update(id, patch) {
      const { sql, params } = setClause(patch, 2);
      const updated = await one(
        db,
        `UPDATE instances SET ${sql} WHERE id = $1 RETURNING ${COLUMNS}`,
        [id, ...params],
      );
      // Not a WattError: patching a row that does not exist is a bug in the caller, and
      // a 500 is the correct response to it.
      if (updated === null) throw new Error(`no instance ${id}`);
      return updated;
    },

    markStopped: ({ instanceId, stopReason, stoppedAt }) =>
      one(
        db,
        `UPDATE instances
            SET state = 'stopped', stop_reason = $2, stopped_at = $3, updated_at = now()
          WHERE id = $1 AND state <> 'stopped'
          RETURNING ${COLUMNS}`,
        [instanceId, stopReason, stoppedAt],
      ),

    async listByWallet(walletId, options) {
      const limit = clampInstanceLimit(options.limit);
      const params: unknown[] = [walletId];
      const where = ['wallet_id = $1'];

      if (options.cursor !== undefined && options.cursor !== '') {
        const cursor = decodeCursor(options.cursor);
        params.push(cursor.occurredAt, cursor.id);
        where.push(`(requested_at, id) < ($${String(params.length - 1)}, $${String(params.length)})`);
      }
      if (options.state !== undefined) {
        params.push(options.state);
        where.push(`state = $${String(params.length)}`);
      }

      params.push(limit + 1);
      const result = await db
        .query(
          `${select} WHERE ${where.join(' AND ')}
            ORDER BY requested_at DESC, id DESC
            LIMIT $${String(params.length)}`,
          params,
        )
        .catch(translate);

      const rows = result.rows.map(instanceRow);
      const hasMore = rows.length > limit;
      const data = hasMore ? rows.slice(0, limit) : rows;
      const last = data.at(-1);
      return {
        data,
        hasMore,
        nextCursor:
          hasMore && last !== undefined
            ? encodeCursor({ occurredAt: last.requestedAt, id: last.id })
            : null,
      };
    },
  };
}

/**
 * Live instances whose machine is at a provider other than the ones in `providerSlugs`,
 * by provider.
 *
 * Every poll, stop and reconcile asks a provider this deployment configures, so these are
 * machines nothing here can stop or see. See `refuseMachinesElsewhere`.
 */
export async function liveElsewhere(
  db: Queryable,
  providerSlugs: string | readonly string[],
): Promise<readonly { readonly providerSlug: string; readonly instanceIds: readonly string[] }[]> {
  const live = LIVE_STATES.map((state) => `'${state}'`).join(',');
  const slugs = typeof providerSlugs === 'string' ? [providerSlugs] : [...providerSlugs];
  const result = await db.query(
    `SELECT p.slug, string_agg(i.id, ',' ORDER BY i.id) AS ids
       FROM instances i
       JOIN providers p ON p.id = i.provider_id
      WHERE i.state IN (${live}) AND NOT (p.slug = ANY($1::text[]))
      GROUP BY p.slug
      ORDER BY p.slug`,
    [slugs],
  );
  return result.rows.map((row) => ({ providerSlug: str(row, 'slug'), instanceIds: str(row, 'ids').split(',') }));
}

export function clampInstanceLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1) {
    throw errors.validation_failed('limit: must be at least 1.', {
      details: {
        fields: [{ path: 'limit', code: 'below_minimum', message: 'must be at least 1', min: 1 }],
      },
    });
  }
  if (limit > MAX_LIMIT) {
    throw errors.validation_failed(`limit: must be at most ${String(MAX_LIMIT)}.`, {
      details: {
        fields: [
          {
            path: 'limit',
            code: 'above_maximum',
            message: `must be at most ${String(MAX_LIMIT)}`,
            max: MAX_LIMIT,
          },
        ],
      },
    });
  }
  return limit;
}

/* ------------------------------------------------- the catalog, read-only */

/** `machine_classes`, as much of it as renting a machine needs. */
export type MachineClassRow = {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly memoryGb: number;
  readonly rateUcPerHour: number;
  readonly providerCostUcPerHour: number;
};

/** `machine_offers`: which provider sells this class, under what name, at what cost. */
export type MachineOfferRow = {
  readonly id: string;
  readonly machineClassId: string;
  readonly providerId: string;
  readonly providerSku: string;
  readonly region: string | null;
  readonly providerCostUcPerHour: number;
};

function machineClassRow(row: Row): MachineClassRow {
  return {
    id: str(row, 'id'),
    slug: str(row, 'slug'),
    displayName: str(row, 'display_name'),
    memoryGb: int(row, 'memory_gb'),
    rateUcPerHour: uc(row, 'rate_uc_per_hour'),
    providerCostUcPerHour: uc(row, 'provider_cost_uc_per_hour'),
  };
}

const CLASS_COLUMNS = `id, slug, display_name, memory_gb, rate_uc_per_hour,
  provider_cost_uc_per_hour`;

/** One listed class by slug. `hidden` and `retired` classes are not rentable. */
export async function findMachineClass(
  db: Queryable,
  slug: string,
): Promise<MachineClassRow | null> {
  const row = await db.one(
    `SELECT ${CLASS_COLUMNS} FROM machine_classes WHERE slug = $1 AND state = 'listed'`,
    [slug],
  );
  return row === null ? null : machineClassRow(row);
}

/**
 * How long an offer's availability is trusted without a fresh observation.
 *
 * It lives beside the queries that sell from offers, so the public catalog and the
 * rental path apply the same window. An offer the catalog shows as sold out because it
 * is stale cannot be rented.
 */
export const OFFER_FRESHNESS_MS = 600_000;

/** What an offer has to satisfy to be sold, beyond belonging to the class. */
export type OfferScope = {
  /** RFC3339. An offer last observed before this instant is not sold. */
  readonly freshSince: string;
  /**
   * The provider this deployment rents from. An offer from any other provider names a
   * SKU that does not exist at this one.
   */
  readonly providerSlug: string;
};

/** The scope for a request made at `nowIso` by a deployment renting from `providerSlug`. */
export function offerScope(nowIso: string, providerSlug: string): OfferScope {
  return { freshSince: new Date(Date.parse(nowIso) - OFFER_FRESHNESS_MS).toISOString(), providerSlug };
}

/**
 * The one sellability rule, as SQL over `machine_offers mo`, with the two scope values
 * as parameter placeholders. The catalog's `available` and both rental queries use it,
 * so what a customer is shown as available and what they can rent cannot disagree.
 */
export function SELLABLE_OFFER(freshSince: string, providerSlug: string): string {
  return `mo.available AND mo.available_count > 0
          AND mo.observed_at >= ${freshSince}
          AND mo.provider_id IN (SELECT p.id FROM providers p WHERE p.slug = ${providerSlug} AND p.enabled)`;
}

/**
 * `watt/auto`: the cheapest listed class with at least `minMemoryGb` that is available
 * now.
 *
 * The availability join matters. Choosing on `machine_classes` alone would pick the
 * cheapest class that exists and refuse the rental with `machine_unavailable` even when
 * a slightly dearer class was available.
 *
 * Ordered by the published rate rather than by provider cost, because the customer asked
 * for the cheapest machine on their receipt. `memory_gb, slug` break ties so the choice
 * is reproducible.
 */
export async function cheapestFittingClass(
  db: Queryable,
  minMemoryGb: number,
  scope: OfferScope,
): Promise<MachineClassRow | null> {
  const row = await db.one(
    `SELECT ${CLASS_COLUMNS} FROM machine_classes mc
      WHERE mc.state = 'listed' AND mc.memory_gb >= $1
        AND EXISTS (SELECT 1 FROM machine_offers mo
                     WHERE mo.machine_class_id = mc.id
                       AND ${SELLABLE_OFFER('$2', '$3')})
      ORDER BY mc.rate_uc_per_hour, mc.memory_gb, mc.slug
      LIMIT 1`,
    [minMemoryGb, scope.freshSince, scope.providerSlug],
  );
  return row === null ? null : machineClassRow(row);
}

/**
 * The offer to buy this class from: the cheapest one that is available.
 *
 * Cheapest by provider cost, the opposite basis from `cheapestFittingClass`. The
 * customer's price is already locked to the class rate, so the choice of offer changes
 * only the margin, which `spec/ledger.md` §4.3 publishes from the ledger.
 *
 * `machine_offers_class` is `(machine_class_id, available, provider_cost_uc_per_hour)`,
 * which is this query's index. `id` breaks ties so two starts a millisecond apart choose
 * the same offer.
 */
export async function pickOffer(
  db: Queryable,
  args: { machineClassId: string; excludeOfferIds?: readonly string[]; scope: OfferScope },
): Promise<MachineOfferRow | null> {
  const row = await db.one(
    `SELECT mo.id, mo.machine_class_id, mo.provider_id, mo.provider_sku, mo.region,
            mo.provider_cost_uc_per_hour
       FROM machine_offers mo
      WHERE mo.machine_class_id = $1
        AND ${SELLABLE_OFFER('$3', '$4')}
        AND NOT (mo.id = ANY($2::text[]))
      ORDER BY mo.provider_cost_uc_per_hour, mo.id
      LIMIT 1`,
    [args.machineClassId, [...(args.excludeOfferIds ?? [])], args.scope.freshSince, args.scope.providerSlug],
  );
  if (row === null) return null;
  return {
    id: str(row, 'id'),
    machineClassId: str(row, 'machine_class_id'),
    providerId: str(row, 'provider_id'),
    providerSku: str(row, 'provider_sku'),
    region: strOrNull(row, 'region'),
    providerCostUcPerHour: uc(row, 'provider_cost_uc_per_hour'),
  };
}

/**
 * The `authorized_keys` lines for the keys a caller named, in the order they named them.
 *
 * Scoped to the wallet in the `WHERE` clause, as `findForWallet` is: a key id that
 * belongs to another wallet comes back missing, not forbidden.
 *
 * Returns only the keys that resolved. The caller compares the count with what it asked
 * for, because only the caller knows which ids it sent.
 */
export async function publicKeysFor(
  db: Queryable,
  args: { walletId: string; sshKeyIds: readonly string[] },
): Promise<readonly { readonly id: string; readonly publicKey: string }[]> {
  if (args.sshKeyIds.length === 0) return [];
  const result = await db.query(
    `SELECT id, public_key FROM ssh_keys
      WHERE wallet_id = $1 AND id = ANY($2::text[]) AND deleted_at IS NULL`,
    [args.walletId, [...args.sshKeyIds]],
  );
  const found = new Map(result.rows.map((row) => [str(row, 'id'), str(row, 'public_key')]));
  const ordered: { id: string; publicKey: string }[] = [];
  for (const id of args.sshKeyIds) {
    const publicKey = found.get(id);
    if (publicKey !== undefined) ordered.push({ id, publicKey });
  }
  return ordered;
}

/**
 * Whether an instance already has a final tick.
 *
 * `stopInstance` reads it so that a retried stop can answer with the first stop's
 * figures. It reads the tick rows rather than `instances.state`, because the final tick
 * is the record that the meter has been closed (`spec/ledger.md` §7).
 */
export async function hasFinalTick(db: Queryable, instanceId: string): Promise<boolean> {
  const row = await db.one(
    'SELECT true AS found FROM metering_ticks WHERE instance_id = $1 AND is_final LIMIT 1',
    [instanceId],
  );
  return row !== null && bool(row, 'found');
}
