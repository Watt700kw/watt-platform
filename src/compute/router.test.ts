/**
 * Every machine is polled, stopped and reconciled at the provider it was rented from.
 *
 * `router.ts` lets a deployment rent from two providers at once. A stop sent to the
 * wrong provider would close the meter while the real machine kept running, so these
 * tests put two providers in one deployment and check which one each call reaches.
 *
 * Skipped when `DATABASE_URL` is unset.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { stopInstance, type ComputeDeps } from './instances.ts';
import { multiProviderRouter, singleProviderRouter } from './router.ts';
import { reconcileMachines, refuseMachinesElsewhere, MachinesLiveElsewhere } from './reconcile.ts';
import { syncOffers } from './sync.ts';
import { pgInstanceStore } from './store.ts';
import type {
  AllocationResult,
  MachineProvider,
  MachineStatus,
  ProviderCatalogEntry,
  ProviderMachine,
} from './ports.ts';
import { pgMeter } from './context.ts';
import { newId } from '../ledger/ids.ts';
import type { Pool } from '../ledger/db.ts';
import { createFixture, seedWallet, skipReason, type Fixture } from '../ledger/testing.ts';

const skip = skipReason();

let fixture: Fixture;
let pool: Pool;

before(async () => {
  if (skip) return;
  fixture = await createFixture('compute_router', { max: 6 });
  pool = fixture.pool;
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

/** A provider that records which ids it was asked to destroy. */
function recordingProvider(slug: string, listed: ProviderMachine[] = []): MachineProvider & {
  destroyed: string[];
  catalogEntries: ProviderCatalogEntry[];
} {
  const destroyed: string[] = [];
  const catalogEntries: ProviderCatalogEntry[] = [];
  return {
    slug,
    destroyed,
    catalogEntries,
    allocate: (): Promise<AllocationResult> => Promise.resolve({ kind: 'refused', reason: 'not in this test' }),
    poll: (): Promise<MachineStatus> => Promise.resolve({ state: 'running', access: null, providerCostUc: null }),
    destroy: (id: string) => {
      destroyed.push(id);
      return Promise.resolve();
    },
    list: () => Promise.resolve(listed),
    catalog: () => Promise.resolve(catalogEntries),
  };
}

async function seedProvider(slug: string): Promise<string> {
  const id = newId('provider');
  await pool.query(`INSERT INTO providers (id, slug, display_name, kind) VALUES ($1, $2, $2, 'compute')`, [id, slug]);
  return id;
}

async function seedClass(): Promise<{ id: string; slug: string }> {
  const id = newId('machineClass');
  const slug = `rtx4090-${id.slice(-6).toLowerCase()}`;
  await pool.query(
    `INSERT INTO machine_classes
       (id, slug, display_name, memory_gb, vcpus, ram_gb, disk_gb,
        rate_uc_per_hour, provider_cost_uc_per_hour, rate_updated_at)
     VALUES ($1, $2, 'rtx 4090', 24, 8, 48, 200, 210000, 140000, now())`,
    [id, slug],
  );
  return { id, slug };
}

/** A running instance whose machine is at `providerId` under `providerInstanceId`. */
async function seedRunning(providerId: string, providerInstanceId: string): Promise<string> {
  const { walletId } = await seedWallet(pool);
  const cls = await seedClass();
  const id = newId('instance');
  await pool.query(
    `INSERT INTO instances
       (id, wallet_id, machine_class_id, provider_id, provider_instance_id, requested, state,
        rate_uc_per_hour, requested_at, answered_at)
     VALUES ($1, $2, $3, $4, $5, '{"class":"x"}'::jsonb, 'running', 210000, now(), now())`,
    [id, walletId, cls.id, providerId, providerInstanceId],
  );
  return id;
}

describe('one router per deployment, one provider per instance', { skip }, () => {
  test('a stop goes to the provider that rented the machine, not to the supplier', async () => {
    const supplier = recordingProvider(`sup-${newId('provider').slice(-6).toLowerCase()}`);
    const other = recordingProvider(`oth-${newId('provider').slice(-6).toLowerCase()}`);
    await seedProvider(supplier.slug);
    const otherId = await seedProvider(other.slug);
    const instanceId = await seedRunning(otherId, 'other-machine-1');

    const deps: ComputeDeps = {
      pool,
      provider: supplier,
      providers: multiProviderRouter(supplier, [other]),
      meter: pgMeter(),
    };
    const stopped = await stopInstance(deps, { instanceId, reason: 'user', nowIso: new Date().toISOString() });

    assert.equal(stopped.instance.state, 'stopped');
    assert.deepEqual(other.destroyed, ['other-machine-1'], 'the provider it came from was told');
    assert.deepEqual(supplier.destroyed, [], 'and the supplier was not');
  });

  test('without a router every instance goes to the one provider', async () => {
    const supplier = recordingProvider(`one-${newId('provider').slice(-6).toLowerCase()}`);
    const elsewhereId = await seedProvider(`any-${newId('provider').slice(-6).toLowerCase()}`);
    const instanceId = await seedRunning(elsewhereId, 'machine-2');

    await stopInstance({ pool, provider: supplier, meter: pgMeter() }, {
      instanceId,
      reason: 'user',
      nowIso: new Date().toISOString(),
    });
    assert.deepEqual(supplier.destroyed, ['machine-2']);
  });

  test('an instance at a provider the deployment does not configure is refused, not guessed', async () => {
    const supplier = recordingProvider(`sup-${newId('provider').slice(-6).toLowerCase()}`);
    await seedProvider(supplier.slug);
    const strangerId = await seedProvider(`str-${newId('provider').slice(-6).toLowerCase()}`);
    const instanceId = await seedRunning(strangerId, 'machine-3');

    const router = multiProviderRouter(supplier, []);
    const row = await pgInstanceStore(pool).findById(instanceId);
    assert.ok(row !== null);
    await assert.rejects(() => router.forInstance(pool, row), /refusing to guess/);
    await assert.rejects(
      () => router.forInstance(pool, { id: instanceId, providerId: null }),
      /has no provider/,
    );
    assert.equal(supplier.destroyed.length, 0);
  });

  test('two providers may not share a slug', () => {
    const one = recordingProvider('same');
    assert.throws(() => multiProviderRouter(one, [recordingProvider('same')]), /share the slug/);
  });

  test('the single router names its one provider and nothing else', () => {
    const one = recordingProvider('solo');
    const router = singleProviderRouter(one);
    assert.deepEqual(router.slugs, ['solo']);
    assert.equal(router.bySlug('solo'), one);
    assert.equal(router.bySlug('community'), null);
  });

  test('boot refuses machines live at a provider outside the configured set, and accepts the set', async () => {
    const a = `bta-${newId('provider').slice(-6).toLowerCase()}`;
    const b = `btb-${newId('provider').slice(-6).toLowerCase()}`;
    const aId = await seedProvider(a);
    const bId = await seedProvider(b);
    const first = await seedRunning(aId, 'boot-a');
    const second = await seedRunning(bId, 'boot-b');
    try {
      // Other tests in this file leave machines running at providers of their own, so the
      // configured set here is theirs plus the two this test made.
      const others = await pool.query(
        `SELECT DISTINCT p.slug FROM instances i JOIN providers p ON p.id = i.provider_id
          WHERE i.state = 'running' AND NOT (p.slug = ANY($1::text[]))`,
        [[a, b]],
      );
      const rest = others.rows.map((r) => String(r['slug']));
      await assert.rejects(() => refuseMachinesElsewhere(pool, [a, ...rest]), MachinesLiveElsewhere);
      await refuseMachinesElsewhere(pool, [a, b, ...rest]);
    } finally {
      await pool.query(`UPDATE instances SET state = 'stopped', stopped_at = now(), stop_reason = 'operator' WHERE id = ANY($1)`, [[first, second]]);
    }
  });
});

describe('reconciling at each provider', { skip }, () => {
  test('an adopted machine records the provider that listed it, so it can be routed later', async () => {
    const slug = `adp-${newId('provider').slice(-6).toLowerCase()}`;
    const providerId = await seedProvider(slug);
    const { walletId } = await seedWallet(pool);
    const cls = await seedClass();
    const instanceId = newId('instance');
    await pool.query(
      `INSERT INTO instances (id, wallet_id, machine_class_id, requested, state, rate_uc_per_hour, requested_at)
       VALUES ($1, $2, $3, '{"class":"x"}'::jsonb, 'requested', 210000, now())`,
      [instanceId, walletId, cls.id],
    );
    const provider = recordingProvider(slug, [{ providerInstanceId: 'lost-id', name: instanceId, state: 'provisioning' }]);

    const result = await reconcileMachines({ pool, provider }, { nowIso: new Date().toISOString() });
    assert.deepEqual(result.adopted, [instanceId]);
    const row = await pgInstanceStore(pool).findById(instanceId);
    assert.equal(row?.providerInstanceId, 'lost-id');
    assert.equal(row?.providerId, providerId, 'without it, the next poll could be routed nowhere');
  });
});

describe('the offer sync writes a count only from a provider that knows one', { skip }, () => {
  test('a count is written as given, and an entry without one is still one or zero', async () => {
    const slug = `cnt-${newId('provider').slice(-6).toLowerCase()}`;
    const providerId = await seedProvider(slug);
    const counted = await seedClass();
    const flagged = await seedClass();
    for (const [cls, sku] of [[counted, 'counted-sku'], [flagged, 'flagged-sku']] as const) {
      await pool.query(
        `INSERT INTO machine_offers (id, machine_class_id, provider_id, provider_sku, available, available_count,
                                     provider_cost_uc_per_hour, observed_at)
         VALUES ($1, $2, $3, $4, false, 0, 100000, now())`,
        [newId('machineOffer'), cls.id, providerId, sku],
      );
    }
    const provider = recordingProvider(slug);
    provider.catalogEntries.push(
      { providerSku: 'counted-sku', memoryGb: 24, costUcPerHour: 157_500, available: true, availableCount: 3 },
      { providerSku: 'flagged-sku', memoryGb: 24, costUcPerHour: 157_500, available: true },
    );

    await syncOffers(pool, { provider, nowIso: new Date().toISOString() });
    const rows = await pool.query(
      `SELECT provider_sku, available, available_count FROM machine_offers WHERE provider_id = $1 ORDER BY provider_sku`,
      [providerId],
    );
    assert.deepEqual(
      rows.rows.map((r) => [r['provider_sku'], r['available'], Number(r['available_count'])]),
      [
        ['counted-sku', true, 3],
        ['flagged-sku', true, 1],
      ],
    );

    provider.catalogEntries[0] = { providerSku: 'counted-sku', memoryGb: 24, costUcPerHour: 157_500, available: true, availableCount: 0 };
    await assert.rejects(() => syncOffers(pool, { provider, nowIso: new Date().toISOString() }), /positive integer/);
  });
});
