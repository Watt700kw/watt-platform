/**
 * Public network statistics.
 *
 * `GET /v1/public/network` answers without a credential, so everything here is a count:
 * no money, no wallet, no machine address. It reports how many machines are running,
 * how many have ever answered, how many seconds the meter has billed, how many wallets
 * have signed in, and how many GPU types can be rented now.
 *
 * The answer is cached for thirty seconds, so that polling pages and anonymous callers
 * do not each cost five aggregate queries. Thirty seconds is short enough that a rental
 * just started appears while its owner is still looking at the page.
 */

import type { Pool } from '../db/pool.ts';

import { int } from '../ledger/rows.ts';
import type { ComputeContext } from './context.ts';
import { OFFER_FRESHNESS_MS, SELLABLE_OFFER } from './store.ts';

export type NetworkStatsView = {
  machines_running: number;
  machines_started: number;
  seconds_metered: number;
  wallets: number;
  gpu_types: number;
  gpu_types_available: number;
  as_of: string;
};

/** How long one answer is served for. */
export const NETWORK_STATS_TTL_MS = 30_000;

const cache = new WeakMap<Pool, { at: number; view: NetworkStatsView }>();

/**
 * `metered_seconds` is summed as `bigint` and read as text, because `pg` hands a
 * `bigint` back as a string and a sum has no reason to stop at 2^31. It is converted
 * once, here, and refused if it could not be a JavaScript integer.
 */
function seconds(value: unknown): number {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : null;
  if (parsed === null || parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error(`network stats: seconds_metered is ${String(value)}`);
  }
  return Number(parsed);
}

const QUERY = `
SELECT
  (SELECT count(*)::int FROM instances WHERE state = 'running')            AS machines_running,
  (SELECT count(*)::int FROM instances WHERE answered_at IS NOT NULL)      AS machines_started,
  (SELECT coalesce(sum(metered_seconds), 0)::bigint::text FROM instances)  AS seconds_metered,
  (SELECT count(*)::int FROM wallets WHERE kind = 'user')                  AS wallets,
  (SELECT count(*)::int FROM machine_classes mc WHERE mc.state = 'listed') AS gpu_types,
  (SELECT count(*)::int FROM machine_classes mc
    WHERE mc.state = 'listed'
      AND EXISTS (SELECT 1 FROM machine_offers mo
                   WHERE mo.machine_class_id = mc.id
                     AND ${SELLABLE_OFFER('$1', '$2')}))                   AS gpu_types_available`;

export async function readNetworkStats(ctx: ComputeContext): Promise<NetworkStatsView> {
  const now = ctx.clock.nowMs();
  const kept = cache.get(ctx.pool);
  if (kept !== undefined && now >= kept.at && now - kept.at < NETWORK_STATS_TTL_MS) {
    return kept.view;
  }

  const { rows } = await ctx.pool.query(QUERY, [
    new Date(now - OFFER_FRESHNESS_MS).toISOString(),
    ctx.provider.slug,
  ]);
  const row = rows[0] as Record<string, unknown> | undefined;
  if (row === undefined) throw new Error('network stats: the query returned no row');

  const view: NetworkStatsView = {
    machines_running: int(row, 'machines_running'),
    machines_started: int(row, 'machines_started'),
    seconds_metered: seconds(row['seconds_metered']),
    wallets: int(row, 'wallets'),
    gpu_types: int(row, 'gpu_types'),
    gpu_types_available: int(row, 'gpu_types_available'),
    as_of: ctx.clock.nowIso(),
  };
  cache.set(ctx.pool, { at: now, view });
  return view;
}

/** For tests, which move the clock and change the tables under one pool. */
export function forgetNetworkStats(pool: Pool): void {
  cache.delete(pool);
}
