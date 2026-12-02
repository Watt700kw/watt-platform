/**
 * The sanctions adapter, against a real PostgreSQL.
 *
 * `wallets.sanctions_status` is read by the guards, and this adapter is its writer. After
 * a screen, the column the guards read is no longer `'unchecked'`.
 *
 * Skipped when `DATABASE_URL` is unset.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { recordWalletSanctions, walletSanctionsStore } from './sanctions.ts';
import { type Pool } from '../ledger/db.ts';
import { createFixture, seedWallet, skipReason, type Fixture } from '../ledger/testing.ts';
import { newId } from '../ledger/ids.ts';

const skip = skipReason();
let fixture: Fixture;
let pool: Pool;

before(async () => {
  if (skip) return;
  fixture = await createFixture('sanctions', { max: 4 });
  pool = fixture.pool;
});

after(async () => {
  if (skip) return;
  await fixture.close();
});

const AT = Date.parse('2026-11-27T14:02:20.118Z');

async function walletRow(
  walletId: string,
): Promise<{ sanctions_status: string; sanctions_checked_at: string | null }> {
  const row = await pool.one<{ sanctions_status: string; sanctions_checked_at: string | null }>(
    'SELECT sanctions_status, sanctions_checked_at FROM wallets WHERE id = $1',
    [walletId],
  );
  assert.ok(row !== null);
  return row;
}

describe('a determination reaches the column the guards read', { skip }, () => {
  test('a wallet starts unchecked', async () => {
    const wallet = await seedWallet(pool, { sanctions: 'unchecked' });
    const row = await walletRow(wallet.walletId);
    assert.equal(row.sanctions_status, 'unchecked');
    assert.equal(row.sanctions_checked_at, null, 'and nothing has ever screened it');
  });

  test('recording clear sets the status and the timestamp', async () => {
    const wallet = await seedWallet(pool, { sanctions: 'unchecked' });
    const result = await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'clear',
      checkedAtMs: AT,
      matched: [],
    });

    assert.equal(result.written, true);
    assert.equal(result.previous, 'unchecked');
    const row = await walletRow(wallet.walletId);
    assert.equal(row.sanctions_status, 'clear');
    assert.equal(Date.parse(row.sanctions_checked_at ?? ''), AT);
  });

  test('every status the schema permits round-trips', async () => {
    for (const status of ['clear', 'flagged', 'blocked'] as const) {
      const wallet = await seedWallet(pool, { sanctions: 'unchecked' });
      await recordWalletSanctions(pool, {
        walletId: wallet.walletId,
        status,
        checkedAtMs: AT,
        matched: ['OFAC SDN'],
      });
      assert.equal((await walletRow(wallet.walletId)).sanctions_status, status);
    }
  });

  test('the port, bound to a pool, is what the screener receives', async () => {
    const wallet = await seedWallet(pool, { sanctions: 'unchecked' });
    const store = walletSanctionsStore(pool);
    await store.record({
      walletId: wallet.walletId,
      status: 'blocked',
      checkedAtMs: AT,
      matched: ['OFAC SDN'],
    });
    assert.equal((await walletRow(wallet.walletId)).sanctions_status, 'blocked');
  });
});

describe('a determination never goes backwards in time', { skip }, () => {
  test('a stale clear does not overwrite a fresh blocked', async () => {
    // The screener caches on a TTL and screens `payout` live, so two checks on one
    // wallet can be in flight at once and the slower one can be the older one.
    // Last-write-wins would unblock a blocked wallet.
    const wallet = await seedWallet(pool, { sanctions: 'unchecked' });
    await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'blocked',
      checkedAtMs: AT,
      matched: ['OFAC SDN'],
    });

    const stale = await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'clear',
      checkedAtMs: AT - 60_000,
      matched: [],
    });

    assert.equal(stale.written, false, 'the older determination is a no-op');
    const row = await walletRow(wallet.walletId);
    assert.equal(row.sanctions_status, 'blocked');
    assert.equal(Date.parse(row.sanctions_checked_at ?? ''), AT, 'and the timestamp did not move');
  });

  test('a later determination does apply, in either direction', async () => {
    const wallet = await seedWallet(pool, { sanctions: 'unchecked' });
    await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'clear',
      checkedAtMs: AT,
      matched: [],
    });
    await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'blocked',
      checkedAtMs: AT + 60_000,
      matched: ['OFAC SDN'],
    });
    assert.equal((await walletRow(wallet.walletId)).sanctions_status, 'blocked');

    await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'clear',
      checkedAtMs: AT + 120_000,
      matched: [],
    });
    assert.equal(
      (await walletRow(wallet.walletId)).sanctions_status,
      'clear',
      'a list can remove an address, and a later screen is allowed to say so',
    );
  });

  test('a re-screen at the same instant still applies', async () => {
    // `<=`, not `<`: a cached determination replayed at its own timestamp is the same
    // answer, and refusing it would make the guard depend on clock resolution.
    const wallet = await seedWallet(pool, { sanctions: 'unchecked' });
    await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'flagged',
      checkedAtMs: AT,
      matched: ['heuristic:mixer'],
    });
    const again = await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'blocked',
      checkedAtMs: AT,
      matched: ['OFAC SDN'],
    });
    assert.equal(again.written, true);
    assert.equal((await walletRow(wallet.walletId)).sanctions_status, 'blocked');
  });
});

describe('the refusals and the audit trail', { skip }, () => {
  test("'unchecked' is refused, because a vendor outage must not erase a clear", async () => {
    const wallet = await seedWallet(pool, { sanctions: 'clear' });
    await assert.rejects(
      () =>
        recordWalletSanctions(pool, {
          walletId: wallet.walletId,
          status: 'unchecked',
          checkedAtMs: AT,
          matched: [],
        }),
      /not a determination/,
    );
    assert.equal((await walletRow(wallet.walletId)).sanctions_status, 'clear', 'untouched');
  });

  test('a missing wallet is reported, not silently skipped', async () => {
    // The screener catches and logs this. It passes a store only when it has a wallet
    // id, so a miss means the id was wrong, and it must not be skipped silently.
    await assert.rejects(
      () =>
        recordWalletSanctions(pool, {
          walletId: newId('wallet'),
          status: 'blocked',
          checkedAtMs: AT,
          matched: ['OFAC SDN'],
        }),
      /no wallet .* to record a sanctions determination against/,
    );
  });

  test('leaving blocked is audited, with what matched before and after', async () => {
    const wallet = await seedWallet(pool, { sanctions: 'unchecked' });
    await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'blocked',
      checkedAtMs: AT,
      matched: ['OFAC SDN'],
    });
    await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'clear',
      checkedAtMs: AT + 1000,
      matched: [],
    });

    const audit = await pool.query<{
      actor_type: string;
      actor_id: string;
      action: string;
      before: Record<string, unknown>;
      after: Record<string, unknown>;
    }>(
      `SELECT actor_type, actor_id, action, before, after FROM audit_log
        WHERE target_type = 'wallet' AND target_id = $1`,
      [wallet.walletId],
    );
    assert.equal(audit.rows.length, 1, 'one row for one un-blocking');
    assert.equal(audit.rows[0]?.actor_type, 'system', 'no human decided it');
    assert.equal(audit.rows[0]?.action, 'wallet.sanctions_cleared');
    assert.deepEqual(audit.rows[0]?.before, { sanctions_status: 'blocked' });
    assert.deepEqual(audit.rows[0]?.after, { sanctions_status: 'clear', matched: [] });
  });

  test('tightening is not audited — a screen confirming a hit is ordinary', async () => {
    const wallet = await seedWallet(pool, { sanctions: 'unchecked' });
    for (const [status, at] of [
      ['clear', AT],
      ['flagged', AT + 1000],
      ['blocked', AT + 2000],
    ] as const) {
      await recordWalletSanctions(pool, {
        walletId: wallet.walletId,
        status,
        checkedAtMs: at,
        matched: [],
      });
    }
    const audit = await pool.one<{ n: number }>(
      `SELECT count(*)::bigint AS n FROM audit_log WHERE target_id = $1`,
      [wallet.walletId],
    );
    assert.equal(audit?.n, 0, 'only re-opening money movement is a privileged change');
  });

  test('a stale write that is refused is not audited either', async () => {
    const wallet = await seedWallet(pool, { sanctions: 'unchecked' });
    await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'blocked',
      checkedAtMs: AT,
      matched: ['OFAC SDN'],
    });
    await recordWalletSanctions(pool, {
      walletId: wallet.walletId,
      status: 'clear',
      checkedAtMs: AT - 1000,
      matched: [],
    });
    const audit = await pool.one<{ n: number }>(
      `SELECT count(*)::bigint AS n FROM audit_log WHERE target_id = $1`,
      [wallet.walletId],
    );
    assert.equal(audit?.n, 0, 'nothing changed, so nothing is on the record');
  });
});
