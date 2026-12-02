/**
 * `held_uc` is the sum of the wallet's active holds, including while the sweeper runs.
 *
 * A release can land between the sweep listing the expired holds and acting on one, for
 * example when a machine stops mid-pass. The sweep must then do nothing for that hold.
 * Subtracting it again would free runway that another hold still reserves.
 *
 * With a single hold, a clamp at zero would hide a double subtraction, so the tests below
 * hold two.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { createFixture, seedWallet, skipReason, topUp, type Fixture } from './testing.ts';
import { hold, releaseHold, sweepExpiredHolds } from './index.ts';
import { newId } from './ids.ts';
import type { Pool } from './db.ts';

/**
 * A pool that lets a release land in the middle of the sweep, deterministically.
 *
 * The release must arrive after the sweep has listed the expired holds and before it
 * acts on one. Releasing beforehand tests nothing: the listing selects
 * `state = 'active'`, so a hold released first never appears in it. This wraps the pool
 * and fires the release the moment the listing returns.
 *
 * Methods are bound to the real pool rather than to the proxy, because `Pool` keeps its
 * driver in a `#private` field and a method invoked with the proxy as `this` cannot
 * reach it.
 */
function poolReleasingMidSweep(real: Pool, holdId: string, at: string): Pool {
  let fired = false;
  return new Proxy(real, {
    get(target, property) {
      if (property === 'query') {
        return async (sql: string, params?: readonly unknown[]) => {
          const result = await target.query(sql, params ?? []);
          if (!fired && sql.includes('FROM holds h')) {
            fired = true;
            await releaseHold(real, { holdId, occurredAt: at });
          }
          return result;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Pool;
}

const AT = '2026-11-28T17:00:00.000Z';
const LATER = '2026-11-28T19:00:00.000Z';

async function heldUc(fixture: Fixture, walletId: string): Promise<number> {
  const row = await fixture.pool.one<{ held_uc: number }>(
    'SELECT held_uc FROM balances WHERE wallet_id = $1',
    [walletId],
  );
  return row?.held_uc ?? -1;
}

async function activeHoldSum(fixture: Fixture, walletId: string): Promise<number> {
  const row = await fixture.pool.one<{ total: number }>(
    `SELECT COALESCE(SUM(amount_uc), 0)::bigint AS total
       FROM holds WHERE wallet_id = $1 AND state = 'active'`,
    [walletId],
  );
  return row?.total ?? -1;
}

describe('the hold sweeper', { skip: skipReason() }, () => {
  let fixture: Fixture;

  before(async () => {
    fixture = await createFixture('sweepholds');
  });
  after(async () => {
    await fixture.close();
  });

  async function twoHolds(): Promise<{ walletId: string; smallId: string }> {
    const { walletId } = await seedWallet(fixture.pool);
    await topUp(fixture.pool, { walletId, amountUc: 1_000_000, occurredAt: AT });

    const small = await hold(fixture.pool, {
      idempotencyKey: `hold:small:${walletId}`,
      walletId,
      amountUc: 100_000,
      reason: 'instance_start',
      ref: { type: 'instance', id: newId('instance') },
      expiresAt: '2026-11-28T18:00:00.000Z',
      occurredAt: AT,
    });
    const smallId = small.holdId;

    await hold(fixture.pool, {
      idempotencyKey: `hold:big:${walletId}`,
      walletId,
      amountUc: 250_000,
      reason: 'instance_start',
      ref: { type: 'instance', id: newId('instance') },
      /* Not yet expired, so the sweep leaves it alone. It gives a wrong subtraction
       * somewhere to land instead of being clamped at zero. */
      expiresAt: '2026-11-29T18:00:00.000Z',
      occurredAt: AT,
    });

    assert.equal(await heldUc(fixture, walletId), 350_000);
    return { walletId, smallId };
  }

  test('a release landing inside the sweep is not counted a second time', async () => {
    const { walletId, smallId } = await twoHolds();

    /* The machine stops while the sweep is mid-pass: the listing has already decided the
     * hold is active, and the release commits before the sweep acts on it. */
    const swept = await sweepExpiredHolds(poolReleasingMidSweep(fixture.pool, smallId, LATER), LATER);

    assert.equal(
      await heldUc(fixture, walletId),
      250_000,
      'the released hold was subtracted twice, freeing runway the wallet never held',
    );
    assert.equal(await activeHoldSum(fixture, walletId), 250_000, 'held_uc must equal the active holds');
    assert.deepEqual(swept, [], 'the sweep reported sweeping a hold somebody else had released');
  });

  test('a release landing before the sweep is simply not in its listing', async () => {
    const { walletId, smallId } = await twoHolds();
    await releaseHold(fixture.pool, { holdId: smallId, occurredAt: LATER });
    assert.equal(await heldUc(fixture, walletId), 250_000);

    assert.deepEqual(await sweepExpiredHolds(fixture.pool, LATER), []);
    assert.equal(await heldUc(fixture, walletId), 250_000);
  });

  test('an expired hold nobody released is swept, exactly once', async () => {
    const { walletId } = await twoHolds();

    const first = await sweepExpiredHolds(fixture.pool, LATER);
    assert.equal(first.length, 1, 'the expired hold should be swept');
    assert.equal(await heldUc(fixture, walletId), 250_000);

    const second = await sweepExpiredHolds(fixture.pool, LATER);
    assert.deepEqual(second, [], 'a second pass found something to sweep again');
    assert.equal(await heldUc(fixture, walletId), 250_000, 'the second pass subtracted it again');
  });

  test('two sweeps racing each other subtract it once between them', async () => {
    const { walletId } = await twoHolds();

    const [a, b] = await Promise.all([
      sweepExpiredHolds(fixture.pool, LATER),
      sweepExpiredHolds(fixture.pool, LATER),
    ]);

    assert.equal(a.length + b.length, 1, `both passes swept it: ${String(a.length)} and ${String(b.length)}`);
    assert.equal(await heldUc(fixture, walletId), 250_000);
    assert.equal(await activeHoldSum(fixture, walletId), 250_000);
  });

  test('held_uc never ends below the sum of what is still held', async () => {
    const { walletId, smallId } = await twoHolds();
    await releaseHold(fixture.pool, { holdId: smallId, occurredAt: LATER });
    await Promise.all([
      sweepExpiredHolds(fixture.pool, LATER),
      sweepExpiredHolds(fixture.pool, LATER),
      sweepExpiredHolds(fixture.pool, LATER),
    ]);
    assert.equal(await heldUc(fixture, walletId), await activeHoldSum(fixture, walletId));
  });
});
