/**
 * The reconciler, the one part of this subsystem that destroys machines without being
 * asked to.
 *
 * The tests are weighted by risk. Failing to destroy a leaked machine costs money per
 * second and the next pass can retry. Destroying a machine that should be running costs
 * a customer their work and cannot be undone. The first test is therefore that a machine
 * this platform did not name is never touched.
 */

import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { MachinesLiveElsewhere, reconcileMachines, refuseMachinesElsewhere } from './reconcile.ts';
import { pgInstanceStore } from './store.ts';
import {
  MachineProviderUnreachable,
  type AllocationRequest,
  type AllocationResult,
  type MachineProvider,
  type MachineStatus,
  type ProviderMachine,
} from './ports.ts';
import { newId } from '../ledger/ids.ts';
import type { Pool } from '../ledger/db.ts';
import { createFixture, seedCatalog, seedWallet, skipReason, type Fixture } from '../ledger/testing.ts';

const skip = skipReason();
const NOW = '2026-11-29T04:00:00.000Z';

let fixture: Fixture;
let pool: Pool;
let machineClassId: string;

before(async () => {
  if (skip) return;
  fixture = await createFixture('compute_reconcile', { max: 6 });
  pool = fixture.pool;
  const catalog = await seedCatalog(pool);
  machineClassId = catalog.machineClassId;
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

/** A provider that reports what a test tells it to and records every destroy. */
class ListingProvider implements MachineProvider {
  readonly slug = 'fake-compute';
  listed: ProviderMachine[] = [];
  listUnreachable = false;
  destroyUnreachable = new Set<string>();
  readonly destroyed: string[] = [];

  async allocate(_request: AllocationRequest): Promise<AllocationResult> {
    throw new Error('not used');
  }

  async poll(_providerInstanceId: string): Promise<MachineStatus> {
    throw new Error('not used');
  }

  async destroy(providerInstanceId: string): Promise<void> {
    this.destroyed.push(providerInstanceId);
    if (this.destroyUnreachable.has(providerInstanceId)) {
      throw new MachineProviderUnreachable(this.slug, 'the API did not answer');
    }
  }

  async list(): Promise<readonly ProviderMachine[]> {
    if (this.listUnreachable) {
      throw new MachineProviderUnreachable(this.slug, 'the API did not answer');
    }
    return this.listed;
  }
}

let provider: ListingProvider;

beforeEach(() => {
  provider = new ListingProvider();
});

/**
 * A row in whatever state the test needs.
 *
 * Written as SQL rather than through `createInstance`, because several of these states
 * arise only by accident, such as a `requested` row whose allocation succeeded and was
 * never written back.
 */
async function seedInstance(args: {
  state: string;
  providerInstanceId: string | null;
  answered?: boolean;
}): Promise<string> {
  const wallet = await seedWallet(pool);
  const id = newId('instance');
  await pool.query(
    `INSERT INTO instances
       (id, wallet_id, machine_class_id, provider_instance_id, requested, state,
        rate_uc_per_hour, requested_at, answered_at, stopped_at, stop_reason)
     VALUES ($1, $2, $3, $4, '{"class":"rtx4090-24"}'::jsonb, $5, 450000, now(), $6, $7, $8)`,
    [
      id,
      wallet.walletId,
      machineClassId,
      args.providerInstanceId,
      args.state,
      args.answered === true ? new Date(NOW) : null,
      args.state === 'stopped' || args.state === 'failed' ? new Date(NOW) : null,
      args.state === 'stopped' ? 'user' : args.state === 'failed' ? 'never_answered' : null,
    ],
  );
  return id;
}

const reconcile = () => reconcileMachines({ pool, provider }, { nowIso: NOW });

describe('the machine reconciler', { skip }, () => {
  test('never touches a machine it did not name', async () => {
    /* A machine started by hand in the provider's console has a name this platform did
     * not choose, and no row. Every other rule here would destroy it, so ownership is
     * checked before anything else. */
    provider.listed = [
      { providerInstanceId: 'p-human', name: 'my-training-run', state: 'running' },
      { providerInstanceId: 'p-anon', name: null, state: 'running' },
    ];

    const result = await reconcile();

    assert.deepEqual(provider.destroyed, [], 'it destroyed a machine that was not ours');
    assert.equal(result.foreign, 2);
    assert.equal(result.ours, 0);
    assert.deepEqual(result.destroyed, []);
  });

  test('leaves a running machine alone when a live row claims it', async () => {
    const id = await seedInstance({ state: 'running', providerInstanceId: 'p-live', answered: true });
    provider.listed = [{ providerInstanceId: 'p-live', name: id, state: 'running' }];

    const result = await reconcile();

    assert.deepEqual(provider.destroyed, []);
    assert.equal(result.expected, 1);
    assert.equal(result.ours, 1);
  });

  test('destroys a machine whose row says it already failed', async () => {
    /* `abandon` commits the row terminal and then destroys best effort. When that
     * destroy fails, this machine is left behind, and since `failed` is outside
     * LIVE_STATES no sweeper sees it. */
    const id = await seedInstance({ state: 'failed', providerInstanceId: 'p-dead' });
    provider.listed = [{ providerInstanceId: 'p-dead', name: id, state: 'running' }];

    const result = await reconcile();

    assert.deepEqual(provider.destroyed, ['p-dead']);
    assert.deepEqual(result.destroyed, ['p-dead']);
  });

  test('destroys a machine that no row claims', async () => {
    provider.listed = [
      { providerInstanceId: 'p-ghost', name: newId('instance'), state: 'running' },
    ];

    const result = await reconcile();

    assert.deepEqual(provider.destroyed, ['p-ghost']);
    assert.equal(result.ours, 1);
  });

  test('adopts the machine whose id never reached the database', async () => {
    /* `createInstance` writes the row, allocates, then writes the provider's id in a
     * second statement. A process that dies in between leaves a real machine with no
     * record connecting it to the customer who asked for it. The customer is not yet
     * billed (the meter starts at `answered_at`), and adopting the machine puts the row
     * back where the poller and the deadline apply. */
    const id = await seedInstance({ state: 'requested', providerInstanceId: null });
    provider.listed = [{ providerInstanceId: 'p-found', name: id, state: 'running' }];

    const result = await reconcile();

    assert.deepEqual(provider.destroyed, [], 'it destroyed a machine the customer is waiting for');
    assert.deepEqual(result.adopted, [id]);

    const row = await pgInstanceStore(pool).findById(id);
    assert.equal(row?.state, 'provisioning', 'the row did not move onto the polled path');
    assert.equal(row?.providerInstanceId, 'p-found');
  });

  test('destroys a stale machine when the row has moved on to another one', async () => {
    /* The first machine never answered, a second was started, and the first turned out
     * to be alive. The row names the second. */
    const id = await seedInstance({ state: 'running', providerInstanceId: 'p-second', answered: true });
    provider.listed = [
      { providerInstanceId: 'p-second', name: id, state: 'running' },
      { providerInstanceId: 'p-first', name: id, state: 'running' },
    ];

    const result = await reconcile();

    assert.deepEqual(provider.destroyed, ['p-first']);
    assert.equal(result.expected, 1);
  });

  test('asks nothing about a machine the provider has already reclaimed', async () => {
    const id = await seedInstance({ state: 'failed', providerInstanceId: 'p-gone' });
    provider.listed = [{ providerInstanceId: 'p-gone', name: id, state: 'gone' }];

    await reconcile();

    assert.deepEqual(provider.destroyed, [], 'it spent a request destroying something already gone');
  });

  test('a destroy that fails is reported, and does not stop the others', async () => {
    const stuck = await seedInstance({ state: 'failed', providerInstanceId: 'p-stuck' });
    const fine = await seedInstance({ state: 'failed', providerInstanceId: 'p-fine' });
    provider.destroyUnreachable.add('p-stuck');
    provider.listed = [
      { providerInstanceId: 'p-stuck', name: stuck, state: 'running' },
      { providerInstanceId: 'p-fine', name: fine, state: 'running' },
    ];

    const result = await reconcile();

    assert.deepEqual(result.destroyed, ['p-fine'], 'one failure stopped the pass');
    assert.equal(result.undestroyed.length, 1);
    assert.equal(result.undestroyed[0]?.providerInstanceId, 'p-stuck');
    assert.match(result.undestroyed[0]?.error ?? '', /did not answer/);
  });

  test('a provider that cannot be listed destroys nothing', async () => {
    /* An unreadable answer must not be read as an empty account. That would make every
     * live machine look reclaimed. */
    await seedInstance({ state: 'failed', providerInstanceId: 'p-dead' });
    provider.listUnreachable = true;

    await assert.rejects(reconcile(), MachineProviderUnreachable);
    assert.deepEqual(provider.destroyed, []);
  });

  test('counts what it saw, so an empty pass is distinguishable from a blind one', async () => {
    const result = await reconcile();
    assert.deepEqual(
      { listed: result.listed, ours: result.ours, foreign: result.foreign, expected: result.expected },
      { listed: 0, ours: 0, foreign: 0, expected: 0 },
    );
  });
});

describe('a deployment that rents from one provider while machines are live at another', { skip }, () => {
  /* A separate database: the rule reads every live row, and the reconciler's tests above
   * leave live rows of their own. */
  let elsewhere: Fixture;
  let classId: string;

  before(async () => {
    if (skip) return;
    elsewhere = await createFixture('compute_elsewhere', { max: 2 });
    classId = (await seedCatalog(elsewhere.pool)).machineClassId;
    for (const slug of ['alpha', 'beta']) {
      await elsewhere.pool.query(
        `INSERT INTO providers (id, slug, display_name, kind) VALUES ($1, $2, $2, 'compute')`,
        [newId('provider'), slug],
      );
    }
  });

  after(async () => {
    if (skip) return;
    await elsewhere.close();
  });

  async function machineAt(slug: string | null, state: string): Promise<string> {
    const wallet = await seedWallet(elsewhere.pool);
    const id = newId('instance');
    const terminal = state === 'stopped' || state === 'failed';
    await elsewhere.pool.query(
      `INSERT INTO instances
         (id, wallet_id, machine_class_id, provider_id, provider_instance_id, requested, state,
          rate_uc_per_hour, requested_at, answered_at, stopped_at, stop_reason)
       VALUES ($1, $2, $3, (SELECT id FROM providers WHERE slug = $4), $5, '{"class":"rtx4090-24"}'::jsonb,
               $6, 210000, now(), $7, $8, $9)`,
      [
        id,
        wallet.walletId,
        classId,
        slug,
        slug === null ? null : `pod-${id.slice(-8)}`,
        state,
        state === 'running' || terminal ? new Date(NOW) : null,
        terminal ? new Date(NOW) : null,
        terminal ? 'user' : null,
      ],
    );
    return id;
  }

  test('refuses to boot while a machine is live at the previous provider, and says what to do', async () => {
    /* A deployment rents from alpha, a customer has a machine running, and the operator
     * switches to beta. A stop would close the meter and send its destroy to beta, and
     * the reconciler would never list the machine, so it would run until deleted by
     * hand. */
    const live = await machineAt('alpha', 'running');
    try {
      await assert.rejects(refuseMachinesElsewhere(elsewhere.pool, 'beta'), (error: unknown) => {
        assert.ok(error instanceof MachinesLiveElsewhere);
        assert.match(error.message, new RegExp(`1 at alpha \\(${live}\\)`));
        assert.match(error.message, /rents from beta/);
        assert.match(error.message, /UPDATE providers SET enabled = false WHERE slug = 'alpha'/);
        return true;
      });
      /* The same with no supplier at all, whose destroy reports success for anything. */
      await assert.rejects(refuseMachinesElsewhere(elsewhere.pool, 'unconfigured'), /rents from no supplier/);
      /* The deployment that still rents from alpha boots. */
      await refuseMachinesElsewhere(elsewhere.pool, 'alpha');
    } finally {
      await elsewhere.pool.query(`UPDATE instances SET state = 'failed', stopped_at = now() WHERE id = $1`, [live]);
    }
  });

  test('every live state counts, and an ended machine or one never allocated does not', async () => {
    await machineAt('alpha', 'stopped');
    await machineAt('alpha', 'failed');
    /* A request not yet allocated names no provider. */
    const unallocated = await machineAt(null, 'requested');
    await refuseMachinesElsewhere(elsewhere.pool, 'beta');
    await elsewhere.pool.query(`UPDATE instances SET state = 'failed', stopped_at = now() WHERE id = $1`, [unallocated]);

    for (const state of ['provisioning', 'starting', 'running', 'stopping']) {
      const live = await machineAt('alpha', state);
      try {
        await assert.rejects(refuseMachinesElsewhere(elsewhere.pool, 'beta'), MachinesLiveElsewhere, state);
      } finally {
        await elsewhere.pool.query(`UPDATE instances SET state = 'failed', stopped_at = now() WHERE id = $1`, [live]);
      }
    }
  });
});
