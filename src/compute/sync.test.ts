/**
 * The offer sync and the price ceiling: a provider that rents only under a class's price
 * ceiling must not have a card on sale that no rental could be allocated under it.
 *
 * Runs against a real PostgreSQL, because the row under test is the one the catalog and
 * the rental both read. Skipped when `DATABASE_URL` is unset.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { syncOffers } from './sync.ts';
import { maxCostUcPerHour } from './instances.ts';
import type {
  AllocationRequest,
  AllocationResult,
  MachineProvider,
  MachineStatus,
  ProviderCatalogEntry,
  ProviderMachine,
} from './ports.ts';
import { newId } from '../ledger/ids.ts';
import { int, uc } from '../ledger/rows.ts';
import { createFixture, skipReason, type Fixture } from '../ledger/testing.ts';

const skip = skipReason();
const NOW = '2026-11-30T03:00:00.000Z';

let fixture: Fixture;

before(async () => {
  if (skip) return;
  fixture = await createFixture('compute_sync');
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

/** A provider that sells one card at one cost, with or without a ceiling of its own. */
class CatalogProvider implements MachineProvider {
  readonly slug: string;
  readonly priceSlackUc?: number;
  entries: ProviderCatalogEntry[] = [];

  constructor(slug: string, slackUc?: number) {
    this.slug = slug;
    if (slackUc !== undefined) this.priceSlackUc = slackUc;
  }

  async allocate(_request: AllocationRequest): Promise<AllocationResult> {
    throw new Error('not used');
  }
  async poll(_providerInstanceId: string): Promise<MachineStatus> {
    throw new Error('not used');
  }
  async destroy(_providerInstanceId: string): Promise<void> {
    throw new Error('not used');
  }
  async list(): Promise<readonly ProviderMachine[]> {
    return [];
  }
  async catalog(): Promise<readonly ProviderCatalogEntry[]> {
    return this.entries;
  }
}

/** A class at `rateUc`, sold at a provider of its own under `sku`. */
async function seedOffer(rateUc: number): Promise<{ slug: string; offerId: string; providerSlug: string; sku: string }> {
  const providerSlug = `sync-${newId('provider').slice(-8).toLowerCase()}`;
  const providerId = newId('provider');
  await fixture.pool.query(
    `INSERT INTO providers (id, slug, display_name, kind) VALUES ($1, $2, 'Sync test', 'compute')`,
    [providerId, providerSlug],
  );
  const classId = newId('machineClass');
  const slug = `sync-${classId.slice(-8).toLowerCase()}`;
  await fixture.pool.query(
    `INSERT INTO machine_classes
       (id, slug, display_name, memory_gb, vcpus, ram_gb, disk_gb,
        rate_uc_per_hour, provider_cost_uc_per_hour, rate_updated_at)
     VALUES ($1, $2, 'sync test', 24, 8, 48, 200, $3, 1, now())`,
    [classId, slug, rateUc],
  );
  const offerId = newId('machineOffer');
  const sku = `card-${classId.slice(-8)}`;
  await fixture.pool.query(
    `INSERT INTO machine_offers
       (id, machine_class_id, provider_id, provider_sku, available, available_count,
        provider_cost_uc_per_hour, observed_at)
     VALUES ($1, $2, $3, $4, false, 0, 1, 'epoch')`,
    [offerId, classId, providerId, sku],
  );
  return { slug, offerId, providerSlug, sku };
}

async function offerRow(offerId: string): Promise<{ available: boolean; count: number; cost: number; seen: string }> {
  const row = await fixture.pool.one(
    `SELECT available, available_count, provider_cost_uc_per_hour, observed_at FROM machine_offers WHERE id = $1`,
    [offerId],
  );
  assert.ok(row !== null);
  return {
    available: row['available'] === true,
    count: int(row, 'available_count'),
    cost: uc(row, 'provider_cost_uc_per_hour'),
    seen: new Date(String(row['observed_at'])).toISOString(),
  };
}

describe('the offer sync and the price ceiling', { skip }, () => {
  test('a card the provider would rent only over the ceiling is not on sale, and is reported', async () => {
    /* The cheapest single card listed at $0.10 against a class sold at $0.096, whose
     * ceiling is 86,400 uc. Left on sale, every rental of the class would be refused,
     * and `watt/auto` would pick it first for anything up to 12 GB. */
    const seeded = await seedOffer(96_000);
    const provider = new CatalogProvider(seeded.providerSlug, 10_000);
    provider.entries = [{ providerSku: seeded.sku, memoryGb: 12, costUcPerHour: 100_000, available: true }];

    const synced = await syncOffers(fixture.pool, { provider, nowIso: NOW });

    assert.deepEqual(await offerRow(seeded.offerId), { available: false, count: 0, cost: 100_000, seen: NOW });
    assert.equal(synced.availableNow, 0);
    assert.deepEqual(synced.overCeiling, [{ slug: seeded.slug, ceilingUc: maxCostUcPerHour(96_000), costUc: 100_000 }]);
  });

  test('the slack counts against the ceiling: a cent under it sells, a micro-credit more does not', async () => {
    const ceiling = maxCostUcPerHour(560_000);
    for (const [costUc, expected] of [
      [ceiling - 10_000, true],
      [ceiling - 9_999, false],
    ] as const) {
      const seeded = await seedOffer(560_000);
      const provider = new CatalogProvider(seeded.providerSlug, 10_000);
      provider.entries = [{ providerSku: seeded.sku, memoryGb: 24, costUcPerHour: costUc, available: true }];
      await syncOffers(fixture.pool, { provider, nowIso: NOW });
      assert.equal((await offerRow(seeded.offerId)).available, expected, String(costUc));
    }
  });

  test('a provider that ignores the ceiling keeps selling over it', async () => {
    const seeded = await seedOffer(96_000);
    const provider = new CatalogProvider(seeded.providerSlug);
    provider.entries = [{ providerSku: seeded.sku, memoryGb: 12, costUcPerHour: 100_000, available: true }];

    const synced = await syncOffers(fixture.pool, { provider, nowIso: NOW });

    assert.equal((await offerRow(seeded.offerId)).available, true);
    assert.deepEqual(synced.overCeiling, []);
  });

  test('a card with nothing free is not reported as over the ceiling, whatever it costs', async () => {
    const seeded = await seedOffer(96_000);
    const provider = new CatalogProvider(seeded.providerSlug, 10_000);
    provider.entries = [{ providerSku: seeded.sku, memoryGb: 12, costUcPerHour: 100_000, available: false }];

    const synced = await syncOffers(fixture.pool, { provider, nowIso: NOW });

    assert.equal((await offerRow(seeded.offerId)).available, false);
    assert.deepEqual(synced.overCeiling, []);
  });
});
