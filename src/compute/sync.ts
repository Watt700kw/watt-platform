/**
 * Writes what the provider is selling onto the offers the catalog quotes from.
 *
 * `machine_classes` holds what is sold and for how much. `machine_offers` holds where
 * each class can be bought and what it costs there. The second changes without notice,
 * which is why an offer not observed for ten minutes counts as unavailable. This sync
 * is what observes them.
 *
 * ## What it changes
 *
 * Cost, availability and the time of observation. Never a price and never a class. A
 * price is a decision, and some classes are deliberately sold under cost, so a job that
 * repriced the catalog whenever a supplier moved would be making that decision
 * unattended.
 *
 * Instead it reports. A class whose cost rises to or past its price is returned in
 * `nowBelowCost`. Nothing else in the product reads a supplier's price list.
 *
 * ## Matching
 *
 * By `provider_sku`, which holds the provider's own name for the card, so the mapping
 * lives in the data. An offer whose SKU the provider's catalog no longer lists is marked
 * unavailable rather than deleted: the row records that the card was sold here, and a
 * card can leave a catalog for an hour and return.
 *
 * ## The price ceiling
 *
 * A provider that rents only under `maxCostUcPerHour` declares `priceSlackUc`. Its card
 * is written unavailable when the cheapest free host plus that slack exceeds the class's
 * ceiling. Left on sale, every rental of the class would be refused, and `watt/auto`
 * would pick it first whenever it was the cheapest that fits.
 */

import type { Pool, Queryable } from '../ledger/db.ts';
import { uc } from '../ledger/rows.ts';
import { maxCostUcPerHour } from './instances.ts';
import type { MachineProvider, ProviderCatalogEntry } from './ports.ts';

export type OfferSync = {
  /** Entries the provider's catalog returned. */
  readonly offered: number;
  /** Offer rows updated from one of them. */
  readonly matched: number;
  /** Of those, the ones the provider says it has free. */
  readonly availableNow: number;
  /** Offers held here whose SKU the provider no longer lists. Marked unavailable. */
  readonly unlisted: readonly string[];
  /** Cards the provider sells that no class is attached to. Nothing is created. */
  readonly unsold: readonly string[];
  /**
   * Classes whose cost has risen to meet or pass their price.
   *
   * A supplier raising a price can turn a margin into a loss without any change on this
   * side, and no other part of the product reads a supplier's price list.
   */
  readonly nowBelowCost: readonly { readonly slug: string; readonly rateUc: number; readonly costUc: number }[];
  /**
   * Classes the provider has a machine for but would rent only over the class's ceiling.
   * They are written unavailable and reported, because otherwise they read as sold out.
   */
  readonly overCeiling: readonly { readonly slug: string; readonly ceilingUc: number; readonly costUc: number }[];
};

type OfferRow = {
  readonly id: string;
  readonly provider_sku: string;
  readonly slug: string;
  readonly rate_uc_per_hour: number;
};

export async function syncOffers(
  pool: Pool,
  args: {
    readonly provider: MachineProvider;
    readonly nowIso: string;
    /** Slugs the catalog declares as deliberately sold under cost, so they are not reported. */
    readonly declaredLossLeaders?: readonly string[];
    readonly signal?: AbortSignal;
  },
): Promise<OfferSync> {
  if (args.provider.catalog === undefined) {
    /* Reported rather than treated as an error. A provider with no readable catalog has
     * offers maintained by hand, and the caller logs this so that it stays visible. */
    throw new ProviderHasNoCatalog(args.provider.slug);
  }

  const controller = new AbortController();
  /* Called on the provider rather than through a saved reference. Detaching the method
   * drops `this`, which breaks an adapter written as a class. */
  const entries = await args.provider.catalog(args.signal ?? controller.signal);
  const bySku = new Map<string, ProviderCatalogEntry>(entries.map((e) => [e.providerSku, e]));
  const declared = new Set(args.declaredLossLeaders ?? []);

  const found = await pool.query<OfferRow>(
    `SELECT o.id, o.provider_sku, c.slug, c.rate_uc_per_hour
       FROM machine_offers o
       JOIN providers p ON p.id = o.provider_id
       JOIN machine_classes c ON c.id = o.machine_class_id
      WHERE p.slug = $1`,
    [args.provider.slug],
  );
  const rows = found.rows;

  const unlisted: string[] = [];
  const nowBelowCost: { slug: string; rateUc: number; costUc: number }[] = [];
  const overCeiling: { slug: string; ceilingUc: number; costUc: number }[] = [];
  const matchedSkus = new Set<string>();
  const slackUc = args.provider.priceSlackUc;
  let matched = 0;
  let availableNow = 0;

  for (const row of rows) {
    const entry = bySku.get(row.provider_sku);
    if (entry === undefined) {
      /* Unavailable, not deleted. The row records that this card is sold here, and a
       * provider may list it again. */
      await pool.query(
        `UPDATE machine_offers
            SET available = false, available_count = 0, observed_at = $2, updated_at = now()
          WHERE id = $1`,
        [row.id, args.nowIso],
      );
      unlisted.push(row.provider_sku);
      continue;
    }

    matchedSkus.add(entry.providerSku);
    matched += 1;

    const rateUc = uc(row, 'rate_uc_per_hour');
    const ceilingUc = maxCostUcPerHour(rateUc);
    const tooDear = slackUc !== undefined && entry.costUcPerHour + slackUc > ceilingUc;
    if (entry.available && tooDear) overCeiling.push({ slug: row.slug, ceilingUc, costUc: entry.costUcPerHour });
    const available = entry.available && !tooDear;
    if (available) availableNow += 1;

    await pool.query(
      `UPDATE machine_offers
          SET provider_cost_uc_per_hour = $2,
              available = $3,
              /* One, not a count, unless the provider knows the count. A supplier says
               * whether it has any, not how many, and a made-up number here is summed
               * onto a public page as "machines free now". */
              available_count = $4,
              observed_at = $5,
              updated_at = now()
        WHERE id = $1`,
      [row.id, entry.costUcPerHour, available, availableCountOf(entry, available), args.nowIso],
    );

    if (entry.costUcPerHour >= rateUc && !declared.has(row.slug)) {
      nowBelowCost.push({ slug: row.slug, rateUc, costUc: entry.costUcPerHour });
    }
  }

  return {
    offered: entries.length,
    matched,
    availableNow,
    unlisted,
    unsold: entries.filter((e) => !matchedSkus.has(e.providerSku)).map((e) => e.providerSku),
    nowBelowCost,
    overCeiling,
  };
}

/** What `available_count` holds: the provider's count when it gives one, else one or zero. */
function availableCountOf(entry: ProviderCatalogEntry, available: boolean): number {
  if (!available) return 0;
  const count = entry.availableCount;
  if (count === undefined) return 1;
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`a catalog entry that is available reports ${String(count)} free; a count is a positive integer`);
  }
  return count;
}

export class ProviderHasNoCatalog extends Error {
  readonly providerSlug: string;
  constructor(providerSlug: string) {
    super(
      `${providerSlug} cannot be asked for a catalog, so its offers are whatever was last ` +
        `written by hand. Availability on a stale offer reads as unavailable after ten ` +
        `minutes, which is the safe direction and is still not a price table.`,
    );
    this.name = 'ProviderHasNoCatalog';
    this.providerSlug = providerSlug;
  }
}

/** Exported for the job loop, which needs the same shape from a `Queryable`-free caller. */
export type { Queryable };
