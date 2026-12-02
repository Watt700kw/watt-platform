/**
 * The job loop runs the jobs it claims to run.
 *
 * Each job has unit tests of its own, and those cannot show that the loop calls it. The
 * assertions here are therefore about the loop: one call to `runJobsOnce` or to a
 * machine pass, and the effect must be in the database and at the provider.
 *
 * A job the loop does not call fails silently in production. An unswept output keeps
 * its bytes and prompt past the 24-hour window of §6.2. A machine nobody advances never
 * gets `answered_at`, is never metered and is never given up.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createApp, type App } from './index.ts';
import { outputsFixture, skipReason, TEST_IP_SALT, type Fixture } from '../outputs/testing/fixture.ts';
import { withDatabase } from '../db/pool.ts';
import { outputsContext } from '../outputs/wiring.ts';
import { newId } from '../ledger/ids.ts';
import { seedWallet, topUp } from '../ledger/testing.ts';
import { transaction } from '../db/pool.ts';
import { holdInTransaction } from '../ledger/holds.ts';
import { computeContext, type ComputeContext } from '../compute/context.ts';
import { stopInstance } from '../compute/instances.ts';
import { pgInstanceStore } from '../compute/store.ts';
import {
  MachineProviderUnreachable,
  type AllocationRequest,
  type AllocationResult,
  type MachineProvider,
  type MachineStatus,
  type ProviderCatalogEntry,
  type ProviderMachine,
} from '../compute/ports.ts';

/** A provider the tests script, recording what the loop actually asked it. */
class LoopProvider implements MachineProvider {
  readonly slug = 'fake-compute';
  /** Set by the test of the price ceiling, and removed after it. */
  priceSlackUc?: number;
  next: MachineStatus = { state: 'provisioning', access: null, providerCostUc: null };
  /** What one machine answers, over `next`. */
  readonly answers = new Map<string, MachineStatus>();
  listed: ProviderMachine[] = [];
  readonly polled: string[] = [];
  readonly destroyed: string[] = [];

  async allocate(_request: AllocationRequest): Promise<AllocationResult> {
    throw new MachineProviderUnreachable(this.slug, 'these tests seed rows directly');
  }

  async poll(providerInstanceId: string): Promise<MachineStatus> {
    this.polled.push(providerInstanceId);
    return this.answers.get(providerInstanceId) ?? this.next;
  }

  async destroy(providerInstanceId: string): Promise<void> {
    this.destroyed.push(providerInstanceId);
  }

  async list(): Promise<readonly ProviderMachine[]> {
    return this.listed;
  }

  catalogEntries: ProviderCatalogEntry[] = [];

  async catalog(): Promise<readonly ProviderCatalogEntry[]> {
    return this.catalogEntries;
  }
}

let provider: LoopProvider;

describe('runJobsOnce', { skip: skipReason() }, () => {
  let fixture: Fixture;
  let app: App;
  let compute: ComputeContext;
  /** Every line the app logged. */
  const logged: Record<string, unknown>[] = [];

  const now = new Date('2026-11-28T12:00:00.000Z');

  before(async () => {
    fixture = await outputsFixture('jobsloop');
    /* The context is built here so the test holds the same object store the app serves
     * from. With two contexts this could pass while the server swept a different store. */
    provider = new LoopProvider();
    /* No meter is passed, so this is the default a deployment gets, which is what the
     * stop tests below exercise. */
    compute = computeContext({ pool: fixture.pool, ipSalt: TEST_IP_SALT, now: () => now, provider });
    app = await createApp({
      databaseUrl: withDatabase(process.env['DATABASE_URL'] ?? '', fixture.databaseName),
      ipSalt: TEST_IP_SALT,
      now: () => now,
      outputs: outputsContext({ pool: fixture.pool, ipSalt: TEST_IP_SALT, now: () => now }),
      /* Held here for the same reason as the outputs context: if the loop built its
       * own, it would poll a provider these tests never scripted. */
      compute,
      log: (line) => logged.push(line),
      machineDropRecheckMs: 0,
    });
  });

  after(async () => {
    await app.close();
    await fixture.close();
  });

  /**
   * A machine mid-boot: allocated at the provider, recorded, and waiting to be polled.
   *
   * Written as SQL because `createInstance` would have to reach the provider to get
   * here, and the pass under test comes after that.
   */
  async function seedBootingInstance(): Promise<string> {
    const id = newId('instance');
    /* The outputs fixture seeds models and not machines, so this makes the one class it
     * needs. Idempotent: these tests share a database and each wants a machine. */
    /* Its own wallet: `instances_one_running` permits one live machine per wallet. */
    const wallet = await seedWallet(fixture.pool);
    const classId = newId('machineClass');
    await fixture.pool.query(
      `INSERT INTO machine_classes
         (id, slug, display_name, memory_gb, vcpus, ram_gb, disk_gb,
          rate_uc_per_hour, provider_cost_uc_per_hour, rate_updated_at)
       VALUES ($1, $2, 'jobs test', 24, 8, 48, 200, 450000, 345500, now())`,
      [classId, `jobs-test-${classId.slice(-8)}`],
    );
    const machineClass = { id: classId };
    await fixture.pool.query(
      `INSERT INTO instances
         (id, wallet_id, machine_class_id, provider_instance_id, requested, state,
          rate_uc_per_hour, requested_at)
       VALUES ($1, $2, $3, 'prov-boot', '{"class":"rtx4090-24"}'::jsonb, 'provisioning',
               450000, $4)`,
      /* The suite's clock, which is the deployment's. The poller reads it per machine,
       * so a row stamped by another clock would be judged against the wrong start
       * deadline. */
      [id, wallet.walletId, machineClass.id, now.toISOString()],
    );
    /* An offer too: the sync only sees a class that has one, and `views.ts` would call
     * the class unavailable without it. */
    const providerId = newId('provider');
    await fixture.pool.query(
      `INSERT INTO providers (id, slug, display_name, kind)
       VALUES ($1, $2, 'jobs test provider', 'compute')
       ON CONFLICT (slug) DO NOTHING`,
      [providerId, 'fake-compute'],
    );
    const existing = await fixture.pool.one<{ id: string }>(
      `SELECT id FROM providers WHERE slug = 'fake-compute'`,
    );
    await fixture.pool.query(
      `INSERT INTO machine_offers
         (id, machine_class_id, provider_id, provider_sku, available, available_count,
          provider_cost_uc_per_hour, observed_at)
       VALUES ($1, $2, $3, $4, false, 0, 345500, $5)`,
      [newId('machineOffer'), classId, existing?.id, `sku-${classId.slice(-8)}`, '2026-11-01T00:00:00.000Z'],
    );
    return id;
  }

  test('sweeps an output past its 24 hours, and takes its bytes with it', async () => {
    const outputId = newId('output');
    const storageKey = `outputs/${outputId}`;
    await app.outputs.store.put(storageKey, new Uint8Array([1, 2, 3, 4]), 'image/png');

    const model = fixture.models.find((candidate) => candidate.kind === 'image');
    assert.ok(model !== undefined, 'the fixture catalog has no image model');

    await fixture.pool.query(
      `INSERT INTO outputs
         (id, wallet_id, model_id, kind, unit_count, quoted_uc, charged_uc, refunded_uc,
          provider_cost_uc, state, prompt, prompt_digest, prompt_chars, params,
          screening_state, storage_key, content_type, bytes, source,
          created_at, completed_at, expires_at)
       VALUES ($1, $2, $3, 'image', 1, 3000, 3000, 0,
               0, 'ready', 'a lighthouse at dusk', repeat('a', 64), 20, '{}'::jsonb,
               'clear', $4, 'image/png', 4, 'balance',
               $5, $5, $6)`,
      [
        outputId,
        fixture.walletId,
        model.id,
        storageKey,
        '2026-11-26T12:00:00.000Z',
        /* Two hours ago, so it is due however the boundary is compared. */
        '2026-11-28T10:00:00.000Z',
      ],
    );

    assert.notEqual(await app.outputs.store.get(storageKey), null, 'the bytes were not stored');

    await app.runJobsOnce(now.toISOString());

    assert.equal(await app.outputs.store.get(storageKey), null, 'the bytes outlived the sweep');
    const row = await fixture.pool.one<{ state: string; prompt: string | null; storage_key: string | null }>(
      'SELECT state, prompt, storage_key FROM outputs WHERE id = $1',
      [outputId],
    );
    assert.equal(row?.state, 'expired');
    assert.equal(row?.prompt, null, 'the prompt was kept past the retention window');
    assert.equal(row?.storage_key, null);
  });

  /**
   * A machine that has been answering for exactly a minute, on a wallet holding
   * `balanceUc` of deposited credit.
   *
   * 3,600,000 uc an hour is 1,000 uc a second, so a minute is 60,000 uc and every figure
   * below can be checked by eye.
   */
  const SECOND_UC = 1_000;
  async function seedRunningMachine(
    balanceUc: number,
    providerInstanceId: string,
    options: {
      readonly holdUc?: number;
      readonly walletId?: string;
      readonly liveSlot?: number;
      /** Rented by an API key with this daily cap, in micro-credits. */
      readonly keyCapUc?: number;
    } = {},
  ): Promise<{ id: string; walletId: string; apiKeyId: string | null }> {
    const wallet =
      options.walletId === undefined ? await seedWallet(fixture.pool) : { walletId: options.walletId };
    if (balanceUc > 0) await topUp(fixture.pool, { walletId: wallet.walletId, amountUc: balanceUc });
    const classId = newId('machineClass');
    await fixture.pool.query(
      `INSERT INTO machine_classes
         (id, slug, display_name, memory_gb, vcpus, ram_gb, disk_gb,
          rate_uc_per_hour, provider_cost_uc_per_hour, rate_updated_at)
       VALUES ($1, $2, 'meter test', 24, 8, 48, 200, 3600000, 1800000, now())`,
      [classId, `meter-test-${classId.slice(-8)}`],
    );
    const id = newId('instance');
    const minuteAgo = new Date(now.getTime() - 60_000).toISOString();

    let apiKeyId: string | null = null;
    if (options.keyCapUc !== undefined) {
      apiKeyId = newId('apiKey');
      await fixture.pool.query(
        `INSERT INTO api_keys (id, wallet_id, label, key_prefix, key_digest, scopes, daily_cap_uc)
         VALUES ($1, $2, 'meter test', $3, $4, 'machines:read,machines:write', $5)`,
        [apiKeyId, wallet.walletId, `wk_${apiKeyId.slice(-8).toLowerCase()}`, `digest-${apiKeyId}`, options.keyCapUc],
      );
    }

    let holdId: string | null = null;
    if (options.holdUc !== undefined) {
      const held = await transaction(fixture.pool, (tx) =>
        holdInTransaction(tx, {
          idempotencyKey: `instance-hold:${id}`,
          walletId: wallet.walletId,
          amountUc: options.holdUc ?? 0,
          reason: 'instance_start',
          ref: { type: 'instance', id },
          expiresAt: new Date(now.getTime() + 3_600_000).toISOString(),
          occurredAt: minuteAgo,
        }),
      );
      holdId = held.holdId;
    }

    await fixture.pool.query(
      `INSERT INTO instances
         (id, wallet_id, machine_class_id, provider_instance_id, requested, state,
          rate_uc_per_hour, hold_id, requested_at, answered_at, live_slot, api_key_id)
       VALUES ($1, $2, $3, $4, '{"class":"meter-test"}'::jsonb, 'running', 3600000, $5, $6, $6, $7, $8)`,
      [id, wallet.walletId, classId, providerInstanceId, holdId, minuteAgo, options.liveSlot ?? 1, apiKeyId],
    );
    return { id, walletId: wallet.walletId, apiKeyId };
  }

  async function finalTicks(instanceId: string): Promise<number> {
    const row = await fixture.pool.one<{ n: number }>(
      'SELECT count(*)::int AS n FROM metering_ticks WHERE instance_id = $1 AND is_final',
      [instanceId],
    );
    return row?.n ?? -1;
  }

  test('destroys a machine at the provider when its wallet cannot pay', async () => {
    /* A machine nobody can pay for is billed to the platform by the provider for every
     * second it stays up. Five seconds of credit against a minute owed: the charge is
     * refused, and the loop destroys the machine. */
    const machine = await seedRunningMachine(5 * SECOND_UC, 'prov-dry');

    await app.runJobsOnce(now.toISOString());

    assert.ok(provider.destroyed.includes('prov-dry'), 'the provider was never told to destroy it');
    const row = await pgInstanceStore(fixture.pool).findById(machine.id);
    assert.equal(row?.state, 'stopped', 'the row still claims a live machine');
    assert.equal(row?.stopReason, 'balance_exhausted');
    /* Nothing was charged that the wallet did not have. */
    assert.equal(row?.chargedUc, 0);
  });

  test('closes the meter when a charge lands the balance exactly on zero', async () => {
    /* The tick succeeds and leaves nothing. §10.1 stops at `available_uc <= 0`, and here
     * the final tick has no new second to bill, so it is written as a zero final tick
     * and the meter is closed. */
    const machine = await seedRunningMachine(60 * SECOND_UC, 'prov-zero');

    await app.runJobsOnce(now.toISOString());

    assert.ok(provider.destroyed.includes('prov-zero'));
    const row = await pgInstanceStore(fixture.pool).findById(machine.id);
    assert.equal(row?.state, 'stopped');
    assert.equal(row?.stopReason, 'balance_exhausted');
    assert.equal(row?.chargedUc, 60 * SECOND_UC, 'the minute is billed, once');
    assert.equal(await finalTicks(machine.id), 1, 'the meter was never closed');
  });

  test('two machines on one wallet that cannot pay for both: the unpaid one stops, and nothing is overdrawn', async () => {
    /* A wallet whose tier allows two machines. Each has run a minute and owes 60,000 uc;
     * the wallet holds 90,000. Whichever the meter reaches first is paid. The other's
     * charge is refused whole, as it is for a single machine, and that machine is turned
     * off at the provider. The wallet is never charged more than it has. */
    const first = await seedRunningMachine(90 * SECOND_UC, 'prov-pair-a');
    const second = await seedRunningMachine(0, 'prov-pair-b', { walletId: first.walletId, liveSlot: 2 });

    await app.runJobsOnce(now.toISOString());

    const store = pgInstanceStore(fixture.pool);
    const rows = [await store.findById(first.id), await store.findById(second.id)];
    const paid = rows.filter((row) => row?.state === 'running');
    const unpaid = rows.filter((row) => row?.state === 'stopped');
    assert.equal(paid.length, 1, JSON.stringify(rows.map((row) => row?.state)));
    assert.equal(unpaid.length, 1);
    assert.equal(paid[0]?.chargedUc, 60 * SECOND_UC);
    assert.equal(unpaid[0]?.stopReason, 'balance_exhausted');
    assert.equal(unpaid[0]?.chargedUc, 0, 'refused means refused');
    assert.equal(
      provider.destroyed.filter((name) => name === 'prov-pair-a' || name === 'prov-pair-b').length,
      1,
      'exactly the unpaid machine is destroyed at the provider',
    );

    const balance = await fixture.pool.one<{ balance_uc: string; held_uc: string }>(
      'SELECT balance_uc::text, held_uc::text FROM balances WHERE wallet_id = $1',
      [first.walletId],
    );
    assert.equal(balance?.balance_uc, String(30 * SECOND_UC));
    assert.equal(balance?.held_uc, '0');

    await stopInstance(
      { pool: fixture.pool, provider, meter: compute.meter },
      { instanceId: paid[0]!.id, walletId: first.walletId, reason: 'user', nowIso: now.toISOString() },
    );
  });

  test('two machines on one wallet that can pay for both are both billed, each on its own meter', async () => {
    const first = await seedRunningMachine(500 * SECOND_UC, 'prov-both-a');
    const second = await seedRunningMachine(0, 'prov-both-b', { walletId: first.walletId, liveSlot: 2 });

    await app.runJobsOnce(now.toISOString());

    const store = pgInstanceStore(fixture.pool);
    for (const id of [first.id, second.id]) {
      const row = await store.findById(id);
      assert.equal(row?.state, 'running');
      assert.equal(row?.chargedUc, 60 * SECOND_UC);
    }
    const balance = await fixture.pool.one<{ balance_uc: string }>(
      'SELECT balance_uc::text FROM balances WHERE wallet_id = $1',
      [first.walletId],
    );
    assert.equal(balance?.balance_uc, String(380 * SECOND_UC));
    for (const id of [first.id, second.id]) {
      await stopInstance(
        { pool: fixture.pool, provider, meter: compute.meter },
        { instanceId: id, walletId: first.walletId, reason: 'user', nowIso: now.toISOString() },
      );
    }
  });

  test('a machine rented with a key that has no cap left is stopped, and pays for what it used', async () => {
    /* Every tick of a key with no cap left is refused. The refusal stops the machine, and
     * the stop's final tick settles the minute it ran, so nothing runs unbilled. */
    const machine = await seedRunningMachine(500 * SECOND_UC, 'prov-capped', { keyCapUc: 0 });

    await app.runJobsOnce(now.toISOString());

    assert.ok(provider.destroyed.includes('prov-capped'), 'the provider was never told to destroy it');
    const row = await pgInstanceStore(fixture.pool).findById(machine.id);
    assert.equal(row?.state, 'stopped');
    assert.equal(row?.stopReason, 'spend_cap_reached');
    assert.equal(row?.chargedUc, 60 * SECOND_UC, 'the minute it ran went unbilled');
    assert.equal(await finalTicks(machine.id), 1);
    const balance = await fixture.pool.one<{ balance_uc: string }>(
      'SELECT balance_uc::text FROM balances WHERE wallet_id = $1',
      [machine.walletId],
    );
    assert.equal(balance?.balance_uc, String(440 * SECOND_UC));
    /* And the settling charge is on the key's record, so its usage says what it spent. */
    const spent = await fixture.pool.one<{ spent_uc: string }>(
      'SELECT spent_uc::text FROM api_key_daily_spend WHERE api_key_id = $1',
      [machine.apiKeyId],
    );
    assert.equal(spent?.spent_uc, String(60 * SECOND_UC));
  });

  test('a key with room for some of the window: the machine stops at the cap and the rest is still paid', async () => {
    const machine = await seedRunningMachine(500 * SECOND_UC, 'prov-part', { keyCapUc: 10 * SECOND_UC });
    await app.runJobsOnce(now.toISOString());
    const row = await pgInstanceStore(fixture.pool).findById(machine.id);
    assert.equal(row?.stopReason, 'spend_cap_reached');
    assert.equal(row?.chargedUc, 60 * SECOND_UC);
  });

  for (const [what, sql] of [
    ['disabled', `UPDATE api_keys SET enabled = false, disabled_at = now() WHERE id = $1`],
    ['deleted', `UPDATE api_keys SET deleted_at = now() WHERE id = $1`],
  ] as const) {
    test(`a machine whose key was ${what} is stopped rather than left running unbilled`, async () => {
      /* The kill switch: a machine whose key is gone cannot be billed, so it is stopped. */
      const machine = await seedRunningMachine(500 * SECOND_UC, `prov-key-${what}`, { keyCapUc: 1_000_000 });
      await fixture.pool.query(sql, [machine.apiKeyId]);

      await app.runJobsOnce(now.toISOString());

      assert.ok(provider.destroyed.includes(`prov-key-${what}`));
      const row = await pgInstanceStore(fixture.pool).findById(machine.id);
      assert.equal(row?.state, 'stopped');
      assert.equal(row?.stopReason, 'key_disabled');
      assert.equal(row?.chargedUc, 60 * SECOND_UC);
    });
  }

  test('a key within its cap is billed as before, and the spend counts against the cap', async () => {
    const machine = await seedRunningMachine(500 * SECOND_UC, 'prov-within', { keyCapUc: 1_000_000 });
    await app.runJobsOnce(now.toISOString());
    const row = await pgInstanceStore(fixture.pool).findById(machine.id);
    assert.equal(row?.state, 'running');
    assert.equal(row?.chargedUc, 60 * SECOND_UC);
    await stopInstance(
      { pool: fixture.pool, provider, meter: compute.meter },
      { instanceId: machine.id, walletId: machine.walletId, reason: 'user', nowIso: now.toISOString() },
    );
  });

  test('a customer stop closes the meter and bills the last seconds', async () => {
    /* With the default meter the stop destroys the machine, closes the meter and
     * leaves the row stopped. A second stop is a replay that charges nothing more. */
    const machine = await seedRunningMachine(1_000 * SECOND_UC, 'prov-user');
    const deps = { pool: fixture.pool, provider, meter: compute.meter };
    const args = {
      instanceId: machine.id,
      walletId: machine.walletId,
      reason: 'user' as const,
      nowIso: now.toISOString(),
    };

    const first = await stopInstance(deps, args);
    assert.equal(first.instance.state, 'stopped');
    assert.equal(first.instance.stopReason, 'user');
    assert.equal(first.final?.meteredSeconds, 60);
    assert.equal(first.final?.chargedUc, 60 * SECOND_UC);
    assert.equal(first.final?.receiptIds.length, 1, 'one hour window, one receipt');
    assert.ok(provider.destroyed.includes('prov-user'));
    assert.equal(await finalTicks(machine.id), 1);

    const again = await stopInstance(deps, args);
    assert.equal(again.replay, true);
    const row = await pgInstanceStore(fixture.pool).findById(machine.id);
    assert.equal(row?.chargedUc, 60 * SECOND_UC, 'the repeat charged again');
    assert.equal(await finalTicks(machine.id), 1);
  });

  test('a stop with the start hold still in place pays from the released hold, without hanging', { timeout: 15_000 }, async () => {
    /* The wallet holds exactly the hold: 60,000 uc, all of it reserved. The stop
     * releases the hold and charges in one transaction, and the tick re-takes the
     * balance lock that transaction already holds. On a second connection that would
     * wait for ever; on the same one it is a no-op. The timeout asserts that it did not
     * wait. */
    const machine = await seedRunningMachine(60 * SECOND_UC, 'prov-held', { holdUc: 60 * SECOND_UC });

    const stopped = await stopInstance(
      { pool: fixture.pool, provider, meter: compute.meter },
      { instanceId: machine.id, walletId: machine.walletId, reason: 'user', nowIso: now.toISOString() },
    );

    assert.equal(stopped.holdReleased, true);
    assert.equal(stopped.instance.state, 'stopped');
    assert.equal(stopped.instance.chargedUc, 60 * SECOND_UC, 'the reserved balance paid for the machine');
    const balance = await fixture.pool.one<{ balance_uc: string; held_uc: string }>(
      'SELECT balance_uc, held_uc FROM balances WHERE wallet_id = $1',
      [machine.walletId],
    );
    assert.equal(Number(balance?.held_uc), 0, 'the hold is still counted against the wallet');
    assert.equal(Number(balance?.balance_uc), 0);
  });

  test('advances a booting machine', async () => {
    /* `advanceInstance` has its own tests. This one checks that the loop calls it:
     * otherwise a machine stays in `provisioning`, its address unread and its meter
     * never started. */
    const machine = await seedBootingInstance();
    provider.next = {
      state: 'running',
      access: { host: '203.0.113.9', port: 5588, username: 'root' },
      providerCostUc: null,
    };

    await app.runMachineJobsOnce(now.toISOString());

    const row = await pgInstanceStore(fixture.pool).findById(machine);
    assert.equal(row?.state, 'running', 'the loop did not advance it');
    assert.notEqual(row?.answeredAt, null, 'the meter has no zero');
    assert.ok(provider.polled.includes('prov-boot'), 'the provider was never asked');
  });

  test('the instant it writes as the meter zero is read per machine, not per pass', async () => {
    /* A pass can take minutes: twelve provider calls behind a thirty-second timeout
     * each. One clock read for the whole pass would backdate `answered_at` to before
     * the machine was observed reachable, and the customer would be billed for the gap.
     * So the pass is handed an instant long gone, and the meter's zero must be the
     * clock's reading when this machine is polled. */
    const startedAt = now.getTime();
    const machine = await seedBootingInstance();
    provider.next = {
      state: 'running',
      access: { host: '203.0.113.9', port: 5588, username: 'root' },
      providerCostUc: null,
    };

    now.setTime(startedAt + 90_000);
    try {
      await app.runMachineJobsOnce(new Date(startedAt).toISOString());
    } finally {
      now.setTime(startedAt);
    }

    const row = await pgInstanceStore(fixture.pool).findById(machine);
    assert.equal(
      row?.answeredAt,
      new Date(startedAt + 90_000).toISOString(),
      `answered_at is ${row?.answeredAt ?? 'null'}: the clock was read for the pass, not for the machine`,
    );
  });

  test('writes what the provider is selling onto the offers we quote from', async () => {
    /* `views.ts` treats an offer unseen for ten minutes as no offer at all, so without
     * this job every class would show as unavailable. This checks the loop calls it. */
    const machine = await seedBootingInstance();
    const offer = await fixture.pool.one<{ id: string; sku: string }>(
      `SELECT o.id, o.provider_sku AS sku FROM machine_offers o
         JOIN instances i ON i.machine_class_id = o.machine_class_id
        WHERE i.id = $1 LIMIT 1`,
      [machine],
    );
    assert.ok(offer, 'the seeded class has no offer to sync');

    provider.catalogEntries = [
      { providerSku: offer.sku, memoryGb: 24, costUcPerHour: 345_500, available: true },
    ];

    await app.runMachineJobsOnce(now.toISOString());

    const row = await fixture.pool.one<{ available: boolean; cost: string; seen: string }>(
      `SELECT available, provider_cost_uc_per_hour AS cost, observed_at AS seen
         FROM machine_offers WHERE id = $1`,
      [offer.id],
    );
    assert.equal(row?.available, true, 'the offer is still unavailable; nothing did the seeing');
    assert.equal(Number(row?.cost), 345_500, 'the cost was not taken from the provider');
    assert.ok(
      Date.parse(String(row?.seen)) >= Date.parse(now.toISOString()),
      'observed_at was not moved, so this offer goes stale again in ten minutes',
    );
  });

  test('destroys a machine the provider is holding that no live row claims', async () => {
    /* The reconciler has its own tests; this checks that the loop calls it. The machine
     * here is one whose destroy failed while the row went terminal, which no sweeper
     * can find because the row is outside LIVE_STATES. */
    const orphan = newId('instance');
    provider.listed = [{ providerInstanceId: 'prov-orphan', name: orphan, state: 'running' }];
    /* The double is shared, and the stop tests above destroy machines of their own, so
     * only what this pass destroyed is counted. */
    const before = provider.destroyed.length;

    await app.runMachineJobsOnce(now.toISOString());

    assert.deepEqual(provider.destroyed.slice(before), ['prov-orphan'], 'the loop never reconciled');
    provider.listed = [];
  });

  test('stops a running machine the provider no longer has', async () => {
    /* The meter charges a running row by the clock, so a machine deleted at the
     * supplier would be billed to its customer until they noticed.
     * `checkRunningInstance` has its own tests; this checks that the loop calls it. */
    const machine = await seedRunningMachine(1_000 * SECOND_UC, 'prov-vanished');
    provider.answers.set('prov-vanished', { state: 'gone', access: null, providerCostUc: null });

    await app.runMachineJobsOnce(now.toISOString());

    const row = await pgInstanceStore(fixture.pool).findById(machine.id);
    assert.equal(row?.state, 'stopped', 'the loop never asked after a running machine');
    assert.equal(row?.stopReason, 'provider_dropped');
    assert.equal(await finalTicks(machine.id), 1, 'the meter was left open');
    assert.ok(provider.destroyed.includes('prov-vanished'));
    assert.ok(
      logged.some((line) => line['instance_id'] === machine.id && line['level'] === 'warn'),
      'a drop went unsaid',
    );
  });

  test('says once when a class goes off sale for its price ceiling, and once when it is back', async () => {
    /* A class over its ceiling is written unavailable, which reads as sold out. The log
     * line is what says the margin floor is the reason. */
    const machine = await seedBootingInstance();
    const offer = await fixture.pool.one<{ sku: string; slug: string }>(
      `SELECT o.provider_sku AS sku, c.slug FROM machine_offers o
         JOIN instances i ON i.machine_class_id = o.machine_class_id
         JOIN machine_classes c ON c.id = o.machine_class_id
        WHERE i.id = $1 LIMIT 1`,
      [machine],
    );
    assert.ok(offer);
    const offSale = () =>
      logged.filter((line) => line['slug'] === offer.slug && String(line['message']).startsWith('a class is off sale'));
    const back = () =>
      logged.filter((line) => line['slug'] === offer.slug && line['message'] === 'a class is no longer over its price ceiling');

    /* The class sells at 450,000 uc, so its ceiling is 405,000. */
    provider.priceSlackUc = 10_000;
    try {
      provider.catalogEntries = [{ providerSku: offer.sku, memoryGb: 24, costUcPerHour: 400_000, available: true }];
      await app.runMachineJobsOnce(now.toISOString());
      await app.runMachineJobsOnce(now.toISOString());
      assert.equal(offSale().length, 1, 'said on every pass, or never');
      assert.equal(offSale()[0]?.['ceiling_uc_per_hour'], 405_000);

      provider.catalogEntries = [{ providerSku: offer.sku, memoryGb: 24, costUcPerHour: 345_500, available: true }];
      await app.runMachineJobsOnce(now.toISOString());
      assert.equal(back().length, 1);
      assert.equal(offSale().length, 1);
    } finally {
      delete provider.priceSlackUc;
      provider.catalogEntries = [];
    }
  });

  test('says once when a class costs at least what it sells for, and once when it is back', async () => {
    const machine = await seedBootingInstance();
    const offer = await fixture.pool.one<{ sku: string; slug: string }>(
      `SELECT o.provider_sku AS sku, c.slug FROM machine_offers o
         JOIN instances i ON i.machine_class_id = o.machine_class_id
         JOIN machine_classes c ON c.id = o.machine_class_id
        WHERE i.id = $1 LIMIT 1`,
      [machine],
    );
    assert.ok(offer);
    const said = (message: string) => logged.filter((line) => line['slug'] === offer.slug && line['message'] === message);

    try {
      provider.catalogEntries = [{ providerSku: offer.sku, memoryGb: 24, costUcPerHour: 450_000, available: true }];
      await app.runMachineJobsOnce(now.toISOString());
      await app.runMachineJobsOnce(now.toISOString());
      assert.equal(said('a class now costs at least what we sell it for').length, 1);

      provider.catalogEntries = [{ providerSku: offer.sku, memoryGb: 24, costUcPerHour: 345_500, available: true }];
      await app.runMachineJobsOnce(now.toISOString());
      assert.equal(said('a class is back above cost').length, 1);
    } finally {
      provider.catalogEntries = [];
    }
  });

  test('leaves an output that has not expired alone', async () => {
    const outputId = newId('output');
    const storageKey = `outputs/${outputId}`;
    await app.outputs.store.put(storageKey, new Uint8Array([9]), 'image/png');
    const model = fixture.models.find((candidate) => candidate.kind === 'image')!;

    await fixture.pool.query(
      `INSERT INTO outputs
         (id, wallet_id, model_id, kind, unit_count, quoted_uc, charged_uc, refunded_uc,
          provider_cost_uc, state, prompt, prompt_digest, prompt_chars, params,
          screening_state, storage_key, content_type, bytes, source,
          created_at, completed_at, expires_at)
       VALUES ($1, $2, $3, 'image', 1, 3000, 3000, 0,
               0, 'ready', 'still fresh', repeat('b', 64), 11, '{}'::jsonb,
               'clear', $4, 'image/png', 1, 'balance',
               $5, $5, $6)`,
      [outputId, fixture.walletId, model.id, storageKey, now.toISOString(), '2026-11-29T11:00:00.000Z'],
    );

    await app.runJobsOnce(now.toISOString());

    assert.notEqual(await app.outputs.store.get(storageKey), null, 'the sweep took a live output');
    const row = await fixture.pool.one<{ state: string }>('SELECT state FROM outputs WHERE id = $1', [outputId]);
    assert.equal(row?.state, 'ready');
  });
});
