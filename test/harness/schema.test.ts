/**
 * The constraints that carry product promises, proved against a real PostgreSQL.
 *
 * `spec/data-model.md` claims that these promises are enforced by the database rather
 * than by the code. Each test tries to insert the row a constraint is supposed to refuse
 * and asserts that PostgreSQL refuses it:
 *
 *   - a machine that never answered cannot hold metered seconds or a charge;
 *   - one running machine per wallet, under a race;
 *   - a failed or blocked output cannot exist with an unrefunded charge;
 *   - a balance cannot go negative, and a hold cannot exceed it;
 *   - the replay guards reject a duplicate deposit log and a duplicate meter tick.
 *
 * Skipped when `DATABASE_URL` is unset, so `npm test` still runs with only the in-memory
 * harness. Under CI a missing database is a failure.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { skipOrFail } from './environment.ts';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertIntegerFields, MoneyError } from './money.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASE_URL = process.env['DATABASE_URL'] ?? '';
/**
 * Skipped without a database, except under CI, where it fails.
 *
 * Skipping these means nothing checked that a machine which never answered cannot be
 * charged. That is acceptable on a machine with no PostgreSQL and not in a run that
 * reports green. See `test/harness/environment.ts`.
 */
const skip =
  BASE_URL === ''
    ? skipOrFail(
        'DATABASE_URL is not set, so the constraints that carry the product promises were never exercised',
        'set DATABASE_URL to a PostgreSQL 16 server; CI runs one as a service (spec/ledger.md §5.2)',
      )
    : false;

const dbName = `watt_constraints_${process.pid}`;
let targetUrl = '';
let scratch = '';

function psql(url: string, sql: string): string {
  return execFileSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-q', '-tAc', sql], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/** Runs `sql` and returns the PostgreSQL error, or null if it unexpectedly succeeded. */
function expectRefusal(sql: string): string {
  try {
    psql(targetUrl, sql);
  } catch (error: unknown) {
    const e = error as { stderr?: string };
    return (e.stderr ?? '').trim();
  }
  throw new assert.AssertionError({
    message: `PostgreSQL accepted a row it must refuse:\n${sql}`,
  });
}

const WALLET = 'wal_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const WALLET2 = 'wal_01JDPQ7W8Z4X0V9M3K2YT6B5AD';
const CLASS = 'mcl_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const PROVIDER = 'prv_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const MODEL = 'mdl_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const RECEIPT = 'rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
const NOW = "'2026-11-27T14:00:00.000Z'";

before(() => {
  if (skip) return;
  scratch = mkdtempSync(join(tmpdir(), 'watt-constraints-'));
  const ddl = execFileSync(process.execPath, ['scripts/check-schema.ts', '--print'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  const file = join(scratch, 'schema.sql');
  writeFileSync(file, ddl);

  psql(BASE_URL, `DROP DATABASE IF EXISTS ${dbName}`);
  psql(BASE_URL, `CREATE DATABASE ${dbName}`);
  targetUrl = BASE_URL.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`);
  execFileSync('psql', [targetUrl, '-v', 'ON_ERROR_STOP=1', '-q', '-f', file], {
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  // The minimum a row needs to exist: two wallets, a provider, a class, a model and a
  // receipt. Everything below hangs off these.
  psql(
    targetUrl,
    `INSERT INTO wallets (id, address, chain_id, first_seen_at) VALUES
       ('${WALLET}',  '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1', 4663, ${NOW}),
       ('${WALLET2}', '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c2', 4663, ${NOW});
     INSERT INTO balances (wallet_id) VALUES ('${WALLET}'), ('${WALLET2}');
     INSERT INTO providers (id, slug, display_name, kind) VALUES
       ('${PROVIDER}', 'fake', 'Harness provider', 'compute');
     INSERT INTO machine_classes
       (id, slug, display_name, memory_gb, vcpus, ram_gb, disk_gb,
        rate_uc_per_hour, provider_cost_uc_per_hour, rate_updated_at)
       VALUES ('${CLASS}', 'rtx4090-24', 'rtx 4090', 24, 8, 48, 200, 210000, 146853, ${NOW});
     INSERT INTO models
       (id, slug, display_name, kind, what_you_get, unit, price_uc_per_unit,
        provider_cost_uc_per_unit, provider_id, provider_model_ref, output_content_type)
       VALUES ('${MODEL}', 'picture-wide', 'picture · wide', 'image',
               'one image, 1344 x 768', 'image', 3000, 2097, '${PROVIDER}',
               'fake/image-v1', 'image/png');
     INSERT INTO receipts
       (id, wallet_id, kind, ref_type, ref_id, hour, direction, line, opened_at)
       VALUES ('${RECEIPT}', '${WALLET}', 'machine', 'instance', 'ins_x',
               '2026-11-27T14', 'debit_user', '{}'::jsonb, ${NOW});`,
  );
});

after(() => {
  if (skip) return;
  try {
    psql(BASE_URL, `DROP DATABASE IF EXISTS ${dbName}`);
  } catch {
    // A leftover scratch database is untidy, not a failure.
  }
  if (scratch !== '') rmSync(scratch, { recursive: true, force: true });
});

describe('the generated first migration', { skip }, () => {
  const migrationDb = `watt_migration_${process.pid}`;

  test('applies cleanly to an empty database', () => {
    const sql = execFileSync(process.execPath, ['scripts/check-schema.ts', '--migration'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.match(sql, /^-- 0001_initial\.sql/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS schema_migrations/);
    assert.match(sql, /^BEGIN;$/m);
    assert.match(sql, /^COMMIT;$/m);

    const file = join(scratch, '0001_initial.sql');
    writeFileSync(file, sql);
    psql(BASE_URL, `DROP DATABASE IF EXISTS ${migrationDb}`);
    psql(BASE_URL, `CREATE DATABASE ${migrationDb}`);
    const url = BASE_URL.replace(/\/[^/?]*(\?|$)/, `/${migrationDb}$1`);
    try {
      execFileSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-q', '-f', file], {
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const counts = psql(
        url,
        `SELECT (SELECT count(*) FROM pg_tables WHERE schemaname = 'public') || '/' ||
                (SELECT count(*) FROM pg_constraint WHERE contype = 'f')`,
      ).trim();
      // 29 tables from the spec plus schema_migrations, and every foreign key.
      assert.equal(counts, '30/53');

      // A second run must fail loudly rather than quietly doing nothing:
      // spec/data-model.md §11.1 is forward-only with a checksum guard.
      assert.throws(() =>
        execFileSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-q', '-f', file], {
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        }),
      );
    } finally {
      try {
        psql(BASE_URL, `DROP DATABASE IF EXISTS ${migrationDb}`);
      } catch {
        // A leftover scratch database is untidy, not a failure.
      }
    }
  });
});

describe('a machine that never answered is never charged', { skip }, () => {
  test('metered seconds against a null answered_at are refused', () => {
    const error = expectRefusal(
      `INSERT INTO instances (id, wallet_id, machine_class_id, requested, rate_uc_per_hour,
         requested_at, state, answered_at, metered_seconds, charged_uc)
       VALUES ('ins_01JDPQ7W8Z4X0V9M3K2YT6B5A1', '${WALLET}', '${CLASS}', '{}'::jsonb,
               210000, ${NOW}, 'failed', NULL, 9, 0)`,
    );
    assert.match(error, /ins_never_answered_never_charged/);
  });

  test('a charge against a null answered_at is refused', () => {
    const error = expectRefusal(
      `INSERT INTO instances (id, wallet_id, machine_class_id, requested, rate_uc_per_hour,
         requested_at, state, answered_at, metered_seconds, charged_uc)
       VALUES ('ins_01JDPQ7W8Z4X0V9M3K2YT6B5A2', '${WALLET}', '${CLASS}', '{}'::jsonb,
               210000, ${NOW}, 'failed', NULL, 0, 525)`,
    );
    assert.match(error, /ins_never_answered_never_charged/);
  });

  test('a failed instance with nothing metered is fine — that is the normal case', () => {
    assert.doesNotThrow(() =>
      psql(
        targetUrl,
        `INSERT INTO instances (id, wallet_id, machine_class_id, requested, rate_uc_per_hour,
           requested_at, state, answered_at, metered_seconds, charged_uc, attempt_count)
         VALUES ('ins_01JDPQ7W8Z4X0V9M3K2YT6B5A3', '${WALLET}', '${CLASS}', '{}'::jsonb,
                 210000, ${NOW}, 'failed', NULL, 0, 0, 2)`,
      ),
    );
  });
});

describe('one running machine per wallet', { skip }, () => {
  test('a second live instance for the same wallet is refused by the index', () => {
    psql(
      targetUrl,
      `INSERT INTO instances (id, wallet_id, machine_class_id, requested, rate_uc_per_hour,
         requested_at, state, answered_at)
       VALUES ('ins_01JDPQ7W8Z4X0V9M3K2YT6B5B1', '${WALLET2}', '${CLASS}', '{}'::jsonb,
               210000, ${NOW}, 'running', ${NOW})`,
    );
    const error = expectRefusal(
      `INSERT INTO instances (id, wallet_id, machine_class_id, requested, rate_uc_per_hour,
         requested_at, state, answered_at)
       VALUES ('ins_01JDPQ7W8Z4X0V9M3K2YT6B5B2', '${WALLET2}', '${CLASS}', '{}'::jsonb,
               210000, ${NOW}, 'starting', NULL)`,
    );
    // A unique violation, not a count-then-insert race the API has to win.
    assert.match(error, /instances_one_running/);
  });

  test('a stopped instance does not hold the slot', () => {
    psql(
      targetUrl,
      `UPDATE instances SET state = 'stopped', stopped_at = ${NOW}
       WHERE id = 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5B1'`,
    );
    assert.doesNotThrow(() =>
      psql(
        targetUrl,
        `INSERT INTO instances (id, wallet_id, machine_class_id, requested, rate_uc_per_hour,
           requested_at, state, answered_at)
         VALUES ('ins_01JDPQ7W8Z4X0V9M3K2YT6B5B3', '${WALLET2}', '${CLASS}', '{}'::jsonb,
                 210000, ${NOW}, 'running', ${NOW})`,
      ),
    );
  });
});

describe('a failed output is free, enforced in the ledger and not in the UI', { skip }, () => {
  const output = (id: string, state: string, charged: number, refunded: number) =>
    `INSERT INTO outputs (id, wallet_id, model_id, kind, unit_count, quoted_uc,
       charged_uc, refunded_uc, state, prompt_digest, prompt_chars, expires_at)
     VALUES ('${id}', '${WALLET}', '${MODEL}', 'image', 1, 3000, ${charged}, ${refunded},
             '${state}', repeat('a', 64), 12, ${NOW})`;

  test('a failed output with an unrefunded charge cannot exist', () => {
    assert.match(expectRefusal(output('out_01JDPQ7W8Z4X0V9M3K2YT6B5C1', 'failed', 3000, 0)), /out_failed_is_free/);
  });

  test('a partially refunded failure cannot exist either', () => {
    assert.match(expectRefusal(output('out_01JDPQ7W8Z4X0V9M3K2YT6B5C2', 'failed', 3000, 2999)), /out_failed_is_free/);
  });

  test('a blocked output is held to the same rule', () => {
    assert.match(expectRefusal(output('out_01JDPQ7W8Z4X0V9M3K2YT6B5C3', 'blocked', 3000, 0)), /out_failed_is_free/);
  });

  test('a fully refunded failure is accepted', () => {
    assert.doesNotThrow(() => psql(targetUrl, output('out_01JDPQ7W8Z4X0V9M3K2YT6B5C4', 'failed', 3000, 3000)));
  });

  test('a refund larger than the charge is refused on its own', () => {
    // `running`, not `ready`: a `ready` row also has to be `clear`, and this test is
    // about the refund rule alone, so it must not be able to fail on
    // `out_delivered_was_screened` instead.
    assert.match(expectRefusal(output('out_01JDPQ7W8Z4X0V9M3K2YT6B5C5', 'running', 3000, 3001)), /out_refund_le_charge/);
  });
});

describe('a balance cannot go negative', { skip }, () => {
  test('a negative balance is refused', () => {
    // Either constraint may report first: a negative balance also breaks
    // `held_uc <= balance_uc`. What matters is that the row does not exist.
    assert.match(
      expectRefusal(`UPDATE balances SET balance_uc = -1 WHERE wallet_id = '${WALLET}'`),
      /balances_nonneg|balances_held_range/,
    );
  });

  test('a hold larger than the balance is refused', () => {
    assert.match(
      expectRefusal(`UPDATE balances SET held_uc = 1 WHERE wallet_id = '${WALLET}'`),
      /balances_held_range/,
    );
  });

  test('a refundable portion larger than the balance is refused', () => {
    assert.match(
      expectRefusal(`UPDATE balances SET refundable_uc = 1 WHERE wallet_id = '${WALLET}'`),
      /balances_refundable_range/,
    );
  });
});

describe('the replay guards', { skip }, () => {
  test('the same deposit log credits exactly once', () => {
    const deposit = (id: string) =>
      `INSERT INTO deposits (id, wallet_id, asset, asset_amount, asset_decimals,
         credited_uc, rate_uc_per_whole_unit, rate_source, rate_at, method, chain_id,
         tx_hash, log_index, detected_at)
       VALUES ('${id}', '${WALLET}', 'USDG', '25000000', 6, 25000000, 1000000,
               'fixed:usdg', ${NOW}, 'eip3009', 4663, '0x' || repeat('ab', 32), 3, ${NOW})`;
    psql(targetUrl, deposit('dep_01JDPQ7W8Z4X0V9M3K2YT6B5D1'));
    assert.match(expectRefusal(deposit('dep_01JDPQ7W8Z4X0V9M3K2YT6B5D2')), /deposits_log/);
  });

  test('a duplicate meter tick sequence is refused', () => {
    psql(
      targetUrl,
      `INSERT INTO instances (id, wallet_id, machine_class_id, requested, rate_uc_per_hour,
         requested_at, state, answered_at, metered_seconds, charged_uc)
       VALUES ('ins_01JDPQ7W8Z4X0V9M3K2YT6B5E1', '${WALLET}', '${CLASS}', '{}'::jsonb,
               210000, ${NOW}, 'stopped', ${NOW}, 9, 525)`,
    );
    const tick = (id: string) =>
      `INSERT INTO metering_ticks (id, instance_id, wallet_id, tick_seq, cumulative_seconds,
         seconds_delta, rate_uc_per_hour, amount_uc, receipt_id, through_at)
       VALUES ('${id}', 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5E1', '${WALLET}', 1, 9, 9,
               210000, 525, '${RECEIPT}', ${NOW})`;
    psql(targetUrl, tick('tck_01JDPQ7W8Z4X0V9M3K2YT6B5E2'));
    // This is what makes a doubled or late provider stop harmless.
    assert.match(expectRefusal(tick('tck_01JDPQ7W8Z4X0V9M3K2YT6B5E3')), /metering_ticks_seq/);
  });

  test('a tick with money and no entry yet is legal, because it is the anchor', () => {
    // spec/ledger.md §7.3 writes the tick before charge() runs, because the tick is the
    // idempotency anchor and its sequence number has to exist to be in the key. So this
    // state is transient rather than forbidden; scripts/reconcile.sql reports any that
    // survive five minutes, and the fix is to call charge() again with the same key.
    assert.doesNotThrow(() =>
      psql(
        targetUrl,
        `INSERT INTO metering_ticks (id, instance_id, wallet_id, tick_seq, cumulative_seconds,
           seconds_delta, rate_uc_per_hour, amount_uc, receipt_id, through_at, ledger_entry_id)
         VALUES ('tck_01JDPQ7W8Z4X0V9M3K2YT6B5E4', 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5E1',
                 '${WALLET}', 2, 18, 9, 210000, 525, '${RECEIPT}', ${NOW}, NULL)`,
      ),
    );
  });

  test('a zero tick must not claim an entry, because none was written', () => {
    const error = expectRefusal(
      `INSERT INTO metering_ticks (id, instance_id, wallet_id, tick_seq, cumulative_seconds,
         seconds_delta, rate_uc_per_hour, amount_uc, receipt_id, through_at, ledger_entry_id)
       VALUES ('tck_01JDPQ7W8Z4X0V9M3K2YT6B5E6', 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5E1',
               '${WALLET}', 4, 18, 0, 210000, 0, '${RECEIPT}', ${NOW},
               'led_01JDPQ7W8Z4X0V9M3K2YT6B5G2')`,
    );
    assert.match(error, /mt_zero_has_no_entry/);
  });

  test('a zero tick with no entry is the ordinary case', () => {
    assert.doesNotThrow(() =>
      psql(
        targetUrl,
        `INSERT INTO metering_ticks (id, instance_id, wallet_id, tick_seq, cumulative_seconds,
           seconds_delta, rate_uc_per_hour, amount_uc, receipt_id, through_at, ledger_entry_id)
         VALUES ('tck_01JDPQ7W8Z4X0V9M3K2YT6B5E5', 'ins_01JDPQ7W8Z4X0V9M3K2YT6B5E1',
                 '${WALLET}', 3, 18, 0, 210000, 0, '${RECEIPT}', ${NOW}, NULL)`,
      ),
    );
  });

  test('one payout in flight per wallet', () => {
    const payout = (id: string) =>
      `INSERT INTO payouts (id, wallet_id, asset, amount_uc, network_fee_uc, asset_amount,
         asset_decimals, rate_uc_per_whole_unit, rate_at, destination_address, state,
         chain_id, requested_at)
       VALUES ('${id}', '${WALLET}', 'USDG', 1500000, 41000, '1459000', 6, 1000000, ${NOW},
               '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1', 'requested', 4663, ${NOW})`;
    psql(targetUrl, payout('pay_01JDPQ7W8Z4X0V9M3K2YT6B5F1'));
    assert.match(expectRefusal(payout('pay_01JDPQ7W8Z4X0V9M3K2YT6B5F2')), /payouts_one_in_flight/);
  });
});

describe('an output a user can fetch was screened, and came back clear', { skip }, () => {
  // `charged` defaults to a paid-for output; a `blocked` row has to be whole again to
  // satisfy `out_failed_is_free`, so that case passes 0.
  const output = (id: string, state: string, screening: string, charged = 3000) =>
    `INSERT INTO outputs (id, wallet_id, model_id, kind, unit_count, quoted_uc,
       charged_uc, refunded_uc, state, screening_state, prompt_digest, prompt_chars, expires_at)
     VALUES ('${id}', '${WALLET}', '${MODEL}', 'image', 1, 3000, ${charged}, 0,
             '${state}', '${screening}', repeat('a', 64), 12, ${NOW})`;

  test('a ready output that was never screened cannot exist', () => {
    assert.match(
      expectRefusal(output('out_01JDPQ7W8Z4X0V9M3K2YT6B5D1', 'ready', 'pending')),
      /out_delivered_was_screened/,
    );
  });

  test('a ready output the screen rejected cannot exist either', () => {
    // `rejected` means the screen looked and said no. A row in this shape is the screen
    // having run and been ignored.
    assert.match(
      expectRefusal(output('out_01JDPQ7W8Z4X0V9M3K2YT6B5D2', 'ready', 'rejected')),
      /out_delivered_was_screened/,
    );
  });

  test("there is no 'skipped' to reach for", () => {
    // The value is absent from the enum rather than constrained around: a value that
    // exists only to be forbidden reads as available. This asserts the absence.
    assert.match(
      expectRefusal(output('out_01JDPQ7W8Z4X0V9M3K2YT6B5D3', 'running', 'skipped')),
      /out_screening_vals/,
    );
  });

  test('a clear screen delivers, and every other state is free to be unscreened', () => {
    assert.doesNotThrow(() =>
      psql(targetUrl, output('out_01JDPQ7W8Z4X0V9M3K2YT6B5D4', 'ready', 'clear')),
    );
    assert.doesNotThrow(() =>
      psql(targetUrl, output('out_01JDPQ7W8Z4X0V9M3K2YT6B5D5', 'screening', 'pending')),
    );
    assert.doesNotThrow(() =>
      psql(targetUrl, output('out_01JDPQ7W8Z4X0V9M3K2YT6B5D6', 'blocked', 'rejected', 0)),
    );
  });
});

describe('a payout is net of the cost of sending it', { skip }, () => {
  const payout = (id: string, wallet: string, amount: number, fee: number, extra = '') =>
    `INSERT INTO payouts (id, wallet_id, asset, amount_uc, network_fee_uc${extra === '' ? '' : ', net_uc'},
       asset_amount, asset_decimals, rate_uc_per_whole_unit, rate_at, destination_address,
       state, chain_id, requested_at)
     VALUES ('${id}', '${wallet}', 'USDG', ${amount}, ${fee}${extra},
             '1', 6, 1000000, ${NOW},
             '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1', 'confirmed', 4663, ${NOW})`;

  test('net_uc is computed, and is the number that arrives', () => {
    psql(targetUrl, payout('pay_01JDPQ7W8Z4X0V9M3K2YT6B5G1', WALLET2, 400000, 41000));
    assert.equal(
      psql(targetUrl, `SELECT net_uc FROM payouts WHERE id = 'pay_01JDPQ7W8Z4X0V9M3K2YT6B5G1'`).trim(),
      '359000',
    );
  });

  test('net_uc cannot be written, so it cannot disagree with the two numbers it comes from', () => {
    // A generated column rather than one somebody fills in. The refusal is PostgreSQL's,
    // so no code path, including a backfill script, can post a net that is not the gross
    // less the fee.
    assert.match(
      expectRefusal(payout('pay_01JDPQ7W8Z4X0V9M3K2YT6B5G2', WALLET2, 400000, 41000, ', 400000')),
      /cannot insert a non-DEFAULT value into column "net_uc"|GENERATED ALWAYS/,
    );
  });

  test('a payout that nets to zero does not exist', () => {
    assert.match(
      expectRefusal(payout('pay_01JDPQ7W8Z4X0V9M3K2YT6B5G3', WALLET2, 41000, 41000)),
      /pay_net_positive/,
    );
  });

  test('nor one that nets below zero', () => {
    assert.match(
      expectRefusal(payout('pay_01JDPQ7W8Z4X0V9M3K2YT6B5G4', WALLET2, 3000, 41000)),
      /pay_net_positive/,
    );
  });

  test('a negative fee is refused, which is the same hole from the other side', () => {
    // Without this, a fee of -1000000 is a payout that pays out more than was requested.
    assert.match(
      expectRefusal(payout('pay_01JDPQ7W8Z4X0V9M3K2YT6B5G5', WALLET2, 400000, -1000)),
      /pay_fee_nonneg/,
    );
  });
});

describe('the ledger refuses a meaningless row', { skip }, () => {
  test('an entry of zero amount cannot exist — §4.4', () => {
    const error = expectRefusal(
      `INSERT INTO ledger_entries (id, wallet_id, kind, direction, amount_uc,
         balance_after_uc, ref_type, ref_id, receipt_id, cost_basis, occurred_at)
       VALUES ('led_01JDPQ7W8Z4X0V9M3K2YT6B5G1', '${WALLET}', 'output', 'debit_user', 0,
               0, 'output', 'out_x', '${RECEIPT}', '{}'::jsonb, ${NOW})`,
    );
    assert.match(error, /le_amount_positive/);
  });

  test('a posting of zero cannot exist either', () => {
    psql(
      targetUrl,
      `INSERT INTO ledger_entries (id, wallet_id, kind, direction, amount_uc,
         balance_after_uc, ref_type, ref_id, receipt_id, cost_basis, occurred_at)
       VALUES ('led_01JDPQ7W8Z4X0V9M3K2YT6B5G2', '${WALLET}', 'output', 'debit_user', 3000,
               0, 'output', 'out_x', '${RECEIPT}', '{}'::jsonb, ${NOW})`,
    );
    const error = expectRefusal(
      `INSERT INTO ledger_postings (id, entry_id, leg, account, account_ref, amount_uc, occurred_at)
       VALUES ('pst_01JDPQ7W8Z4X0V9M3K2YT6B5G3', 'led_01JDPQ7W8Z4X0V9M3K2YT6B5G2', 0,
               'user_balance', '${WALLET}', 0, ${NOW})`,
    );
    assert.match(error, /lp_nonzero/);
  });

  test('an account outside the chart of accounts is refused', () => {
    const error = expectRefusal(
      `INSERT INTO ledger_postings (id, entry_id, leg, account, account_ref, amount_uc, occurred_at)
       VALUES ('pst_01JDPQ7W8Z4X0V9M3K2YT6B5G4', 'led_01JDPQ7W8Z4X0V9M3K2YT6B5G2', 0,
               'suspense', '${WALLET}', 3000, ${NOW})`,
    );
    assert.match(error, /lp_account_vals/);
  });

  test('two postings cannot share a leg within one entry', () => {
    psql(
      targetUrl,
      `INSERT INTO ledger_postings (id, entry_id, leg, account, account_ref, amount_uc, occurred_at)
       VALUES ('pst_01JDPQ7W8Z4X0V9M3K2YT6B5G5', 'led_01JDPQ7W8Z4X0V9M3K2YT6B5G2', 0,
               'user_balance', '${WALLET}', 3000, ${NOW})`,
    );
    const error = expectRefusal(
      `INSERT INTO ledger_postings (id, entry_id, leg, account, account_ref, amount_uc, occurred_at)
       VALUES ('pst_01JDPQ7W8Z4X0V9M3K2YT6B5G6', 'led_01JDPQ7W8Z4X0V9M3K2YT6B5G2', 0,
               'revenue', 'output', -3000, ${NOW})`,
    );
    assert.match(error, /ledger_postings_leg/);
  });
});

describe('the engine will not save you from a float', { skip }, () => {
  test('PostgreSQL silently rounds a decimal into a bigint, upward in magnitude', () => {
    // This is the measurement behind spec/ledger.md §2.2. A bigint column accepts a
    // decimal and rounds it, in the one direction §3 forbids.
    const rounded = psql(
      targetUrl,
      `SELECT 2.5::bigint || ' ' || 0.4::bigint || ' ' || (-2.5)::bigint`,
    ).trim();
    assert.equal(rounded, '3 0 -3', 'half away from zero, not toward it and not an error');
  });

  test('so a decimal written to a balance is accepted and stored wrong', () => {
    psql(targetUrl, `UPDATE balances SET balance_uc = 2.5 WHERE wallet_id = '${WALLET2}'`);
    const stored = psql(targetUrl, `SELECT balance_uc FROM balances WHERE wallet_id = '${WALLET2}'`).trim();
    assert.equal(stored, '3', 'the user was charged three micro-credits for two and a half');

    // Which is why the request-edge check is the only defence, not a second one.
    assert.throws(() => assertIntegerFields({ balance_uc: 2.5 }), MoneyError);
    psql(targetUrl, `UPDATE balances SET balance_uc = 0 WHERE wallet_id = '${WALLET2}'`);
  });

  test('a non-numeric string is refused, which is the only case the column catches', () => {
    const error = expectRefusal(`UPDATE balances SET balance_uc = 'lots' WHERE wallet_id = '${WALLET}'`);
    assert.match(error, /invalid input syntax for type bigint/i);
  });

  test('no money column in the schema is a floating-point type', () => {
    const rows = psql(
      targetUrl,
      `SELECT count(*) FROM information_schema.columns
       WHERE table_schema = 'public'
         AND (column_name LIKE '%\\_uc' OR column_name LIKE '%\\_uc\\_per\\_%')
         AND data_type <> 'bigint'`,
    ).trim();
    assert.equal(rows, '0', 'every _uc column is bigint');
  });

  test('the schema holds no numeric, real, double or money column at all', () => {
    const offenders = psql(
      targetUrl,
      `SELECT coalesce(string_agg(table_name || '.' || column_name || ' ' || data_type, ', '), '')
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND data_type IN ('numeric', 'real', 'double precision', 'money')`,
    ).trim();
    assert.equal(offenders, '', `a float column exists: ${offenders}`);
  });
});

describe('the PostgreSQL driver on the money path', { skip }, () => {
  /*
   * `pg`, pinned. These tests check the two things the money path needs from a driver.
   */
  test('a bigint comes back as a string, not as a float that lost a digit', async () => {
    const pg = (await import('pg')).default;
    const client = new pg.Client({ connectionString: targetUrl });
    await client.connect();
    try {
      // 2^53 + 1. As a JS number this is 9007199254740992: the last digit is lost. pg
      // returns bigint as a string for this reason, and anything reading it must parse
      // it as BigInt and never as Number.
      const { rows } = await client.query('select 9007199254740993::bigint as big');
      assert.equal(rows[0].big, '9007199254740993');
      assert.equal(typeof rows[0].big, 'string');
      assert.equal(BigInt(rows[0].big), 9007199254740993n);
      assert.notEqual(Number(rows[0].big).toString(), '9007199254740993');
    } finally {
      await client.end();
    }
  });

  test('and the engine still rounds a decimal into a bigint, through this driver too', async () => {
    /*
     * spec/ledger.md §2.2, measured through the driver rather than through psql, with
     * the same result: 2.5 becomes 3, with no error and no warning. A bigint column is
     * not a defence against a float, whichever client sends it, so the only defence is
     * the check at the request edge.
     */
    const pg = (await import('pg')).default;
    const client = new pg.Client({ connectionString: targetUrl });
    await client.connect();
    try {
      const { rows } = await client.query(
        'select 2.5::numeric::bigint as up, 3.5::numeric::bigint as also_up, (-2.5)::numeric::bigint as down',
      );
      assert.equal(rows[0].up, '3', '2.5 became 3');
      assert.equal(rows[0].also_up, '4', 'and 3.5 became 4 — not banker rounding');
      assert.equal(rows[0].down, '-3', 'and -2.5 became -3, away from zero');
    } finally {
      await client.end();
    }
  });

  test('a money value never reaches the driver as a JS number in the first place', () => {
    // The edge check, which is the actual defence. The API mounts the same function as
    // middleware.
    assert.throws(() => assertIntegerFields({ amount_uc: 2.5 }), MoneyError);
    assert.throws(() => assertIntegerFields({ rate_uc_per_hour: 2.5 }), MoneyError);
    assert.throws(() => assertIntegerFields({ rateUcPerHour: 2.5 }), MoneyError);
  });
});
