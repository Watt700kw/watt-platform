/**
 * The state a pooled connection is in when the next caller gets it.
 *
 * `pool.test.ts` covers the decoding rules and the transaction contract. This file covers
 * `withConnection`, which hands a raw connection to a body. Whatever that body does to
 * the session is inherited by whoever draws the connection next, and `pg`'s `release()`
 * sends nothing and checks nothing, so the pool has to guarantee an idle session itself.
 *
 * Every database test here runs on a pool of exactly one connection. With `max: 1` the
 * connection the next statement draws is the one the body just finished with, so a leak
 * fails every time rather than intermittently.
 *
 * The database tests are skipped when `DATABASE_URL` is unset, as in `pool.test.ts`. The
 * two that need no server, the throttle and the unknown-status fallback, always run.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  Pool,
  PgError,
  TX_STATUS,
  neverThrows,
  throttleReports,
  transactionStatus,
  withDatabase,
} from './pool.ts';
import { migrate, appliedMigrations } from './migrate.ts';

const BASE_URL = process.env['DATABASE_URL'] ?? '';
const skip = BASE_URL === '' ? 'DATABASE_URL is not set' : false;

const dbName = `watt_conn_${process.pid}`;
const url = (): string => withDatabase(BASE_URL, dbName);

/** One connection, so "the next caller" is always the caller that just released. */
let pool: Pool;

before(async () => {
  if (skip) return;
  const admin = Pool.fromUrl(BASE_URL, { max: 1 });
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  pool = Pool.fromUrl(url(), { max: 1 });
});

after(async () => {
  if (skip) return;
  await pool.end();
  const admin = Pool.fromUrl(BASE_URL, { max: 1 });
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  } finally {
    await admin.end();
  }
});

/* ============================================= the connection goes back clean */

describe('withConnection returns a usable connection', { skip }, () => {
  test('a body that throws inside a transaction does not poison the next caller', async () => {
    // `release()` does not roll back. Without the cleanup, the client would be released
    // inside an aborted transaction and PostgreSQL would answer every later statement on
    // it with 25P02: a pool reporting one healthy connection and refusing all work.
    await assert.rejects(
      () =>
        pool.withConnection(async (connection) => {
          await connection.query('BEGIN');
          await connection.query('SELECT 1 / 0');
        }),
      (error: unknown) => error instanceof PgError && /division by zero/.test(error.message),
    );

    const row = await pool.one<{ ok: number }>('SELECT 1 AS ok');
    assert.equal(row?.ok, 1, 'an unrelated query on the same connection must still work');
  });

  test('the failure is reported to the caller whose body failed, not as 25P02 to the next caller', async () => {
    // The caller whose body failed sees its own error, and the next caller sees none.
    const unrelated: unknown[] = [];
    for (let i = 0; i < 3; i += 1) {
      await pool
        .withConnection(async (connection) => {
          await connection.query('BEGIN');
          await connection.query(`INSERT INTO nothing_at_all VALUES (${i})`);
        })
        .catch(() => {});
      await pool.one('SELECT 1').catch((error: unknown) => unrelated.push(error));
    }
    assert.deepEqual(unrelated, [], 'no failure landed on a caller that did nothing wrong');
  });

  test('a body that returns without committing fails, and takes its work with it', async () => {
    // Nothing throws here. Without the check, the connection would go back with the
    // transaction open and the next caller's statements would join it. Rolling back and
    // returning the value would report success for work that had been discarded, so the
    // call fails.
    await assert.rejects(
      () =>
        pool.withConnection(async (connection) => {
          await connection.query('BEGIN');
          await connection.query('CREATE TABLE forgotten (n bigint NOT NULL)');
          return 'looks fine';
        }),
      /returned with a transaction still open/,
    );

    const present = await pool.one<{ n: number }>(
      `SELECT count(*)::bigint AS n FROM pg_class WHERE relname = $1`,
      ['forgotten'],
    );
    assert.equal(present?.n, 0, 'the uncommitted table went back with the rollback');

    const row = await pool.one<{ ok: number }>('SELECT 1 AS ok');
    assert.equal(row?.ok, 1, 'and the connection is idle again, not inside the open block');
  });

  test('a body that swallows its own error inside a transaction fails too', async () => {
    // Returning from inside a failed transaction is the same contract violation, and the
    // `catch` means the body's own error cannot be the one that surfaces. Without the
    // check the client would be released in state E.
    await assert.rejects(
      () =>
        pool.withConnection(async (connection) => {
          await connection.query('BEGIN');
          try {
            await connection.query('SELECT 1 / 0');
          } catch {
            // Deliberately swallowed: the test is about the state the connection is left in.
          }
          return 'swallowed';
        }),
      /returned with a transaction still open/,
    );

    const row = await pool.one<{ ok: number }>('SELECT 1 AS ok');
    assert.equal(row?.ok, 1);
  });

  test('twenty poisoning attempts in a row leave the single connection working', async () => {
    // Repeats the first case twenty times, so the single connection has to be clean
    // after every attempt.
    for (let i = 0; i < 20; i += 1) {
      await assert.rejects(
        () =>
          pool.withConnection(async (connection) => {
            await connection.query('BEGIN');
            await connection.query('CREATE TABLE churn (n int)');
            throw new Error(`deliberate ${i}`);
          }),
        new RegExp(`deliberate ${i}`),
      );
    }
    const results = await Promise.all(
      Array.from({ length: 20 }, () => pool.one<{ ok: number }>('SELECT 1 AS ok')),
    );
    assert.deepEqual(
      results.map((r) => r?.ok),
      Array.from({ length: 20 }, () => 1),
    );
  });

  test('a body that commits its own transaction is left alone and keeps its work', async () => {
    // The legitimate use must still work: a `-- migrate:no-transaction` file runs its own
    // BEGIN/COMMIT around the parts that can be grouped.
    const value = await pool.withConnection(async (connection) => {
      await connection.query('BEGIN');
      await connection.query('CREATE TABLE committed_by_body (n bigint NOT NULL)');
      await connection.query('INSERT INTO committed_by_body (n) VALUES (7)');
      await connection.query('COMMIT');
      return 'done';
    });
    assert.equal(value, 'done');

    const row = await pool.one<{ n: number }>('SELECT n FROM committed_by_body');
    assert.equal(row?.n, 7, 'the body committed, so the work is there');
  });

  test('a plain body still gets one connection for its whole run', async () => {
    // The body must not be handed a different connection per statement, and the backend
    // it ran on must be the one still in the pool afterwards.
    const pid = await pool.withConnection(async (connection) => {
      await connection.query('CREATE TEMP TABLE conn_identity (n int)');
      await connection.query('INSERT INTO conn_identity (n) VALUES (1), (2)');
      const counted = await connection.one<{ n: number }>(
        'SELECT count(*)::bigint AS n FROM conn_identity',
      );
      assert.equal(counted?.n, 2, 'the temp table outlived the statement that made it');
      const self = await connection.one<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      return self?.pid;
    });
    const after = await pool.one<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    assert.equal(after?.pid, pid, 'the same backend was reused, so it really went back');
  });
});

/* ===================================== the driver fact the cheap path rests on */

describe('the transaction status pg reports', () => {
  /**
   * Its own pool. This suite asserts a fact about the driver, and on the shared
   * one-connection pool above it would depend on the state the previous test left.
   */
  let own: Pool;
  before(() => {
    if (skip) return;
    own = Pool.fromUrl(url(), { max: 1 });
  });
  after(async () => {
    if (skip) return;
    await own.end();
  });

  test('is still readable, and still says I, T and E', { skip }, async () => {
    // `withConnection` skips the extra round trip on the success path by reading `pg`'s
    // private `_txStatus`. If a driver upgrade renames it, the fallback is a redundant
    // ROLLBACK, which is correct but slower and logs a warning on the server. This test
    // makes such an upgrade visible.
    const client = await own.acquire();
    try {
      assert.equal(transactionStatus(client), TX_STATUS.idle, 'a fresh connection is idle');
      await client.query('BEGIN');
      assert.equal(transactionStatus(client), TX_STATUS.open);
      await client.query('SELECT 1 / 0').catch(() => {});
      // Not asserted here: see `transactionStatus`. After a rejected query the field can
      // still hold the status from before the failure, which is why the failure path
      // rolls back without consulting it.
      await client.query('ROLLBACK');
      assert.equal(transactionStatus(client), TX_STATUS.idle);
      await client.query('BEGIN');
      await client.query('SELECT 1');
      assert.equal(transactionStatus(client), TX_STATUS.open, 'a successful read keeps it open');
      await client.query('COMMIT');
      assert.equal(transactionStatus(client), TX_STATUS.idle);
    } finally {
      client.release();
    }
  });

  test('an unknown status reads as unknown, so the cleanup errs toward rolling back', () => {
    // Anything that is not one of the three bytes is `null`, and `withConnection` treats
    // `null` as dirty.
    const notAClient = {} as unknown as Parameters<typeof transactionStatus>[0];
    assert.equal(transactionStatus(notAClient), null);
    const renamed = { txStatus: 'I' } as unknown as Parameters<typeof transactionStatus>[0];
    assert.equal(transactionStatus(renamed), null);
  });
});

/* ========================================== the real caller: the migration runner */

describe('the migration runner survives a failed no-transaction migration', { skip }, () => {
  test('it reports the failure, records nothing, and leaves the pool usable', async () => {
    // `migrate.ts` is `withConnection`'s only caller, and it runs DDL. A
    // `-- migrate:no-transaction` file that opens a transaction and fails inside it is
    // the production case: `migrateTo` builds a `max: 1` pool and `src/api/index.ts`
    // migrates on the server's own pool.
    const dir = mkdtempSync(join(tmpdir(), 'watt-migrations-'));
    writeFileSync(
      join(dir, '0001_leaves_a_transaction_open.sql'),
      '-- migrate:no-transaction\nBEGIN;\nCREATE TABLE half_applied (n bigint NOT NULL);\nSELECT 1 / 0;\n',
      'utf8',
    );

    const runner = Pool.fromUrl(url(), { max: 1 });
    try {
      await assert.rejects(
        () => migrate(runner, { dir }),
        (error: unknown) => error instanceof PgError && /division by zero/.test(error.message),
      );

      // The pool must still work. A connection left in an aborted transaction would
      // throw 25P02 here and on the statements reading the record below.
      const row = await runner.one<{ ok: number }>('SELECT 1 AS ok');
      assert.equal(row?.ok, 1, 'the migration failed; the database handle did not');

      const applied = await appliedMigrations(runner);
      assert.equal(applied.size, 0, 'a migration that did not finish is not recorded as applied');

      const present = await runner.one<{ n: number }>(
        `SELECT count(*)::bigint AS n FROM pg_class WHERE relname = $1`,
        ['half_applied'],
      );
      assert.equal(present?.n, 0, 'the rolled-back DDL is gone, so the next number can redo it');
    } finally {
      await runner.end();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ============================================== an error that is nobody's query */

describe('a connection that dies in the pool leaves a trace', () => {
  test('the report is throttled, and says how many it did not print', () => {
    // A database restarting in a loop produces one failure per reconnect per connection.
    // Repeats are counted, and the count is included in the next line that is printed.
    // The window is driven by hand, so nothing sleeps.
    const printed: Array<{ message: string; suppressed: number }> = [];
    let clock = 1_000;
    const report = throttleReports(
      (error, suppressed) => printed.push({ message: error.message, suppressed }),
      { windowMs: 10_000, now: () => clock },
    );

    report(new Error('first'));
    assert.deepEqual(printed, [{ message: 'first', suppressed: 0 }], 'the first one is immediate');

    clock += 1;
    report(new Error('flap'));
    clock += 9_998;
    report(new Error('flap'));
    assert.equal(printed.length, 1, 'a flapping database does not get a line each');

    clock += 1;
    report(new Error('after the window'));
    assert.deepEqual(printed[1], { message: 'after the window', suppressed: 2 });

    // The counter starts again, so one window's suppressions are not counted in the next.
    clock += 10_000;
    report(new Error('later'));
    assert.deepEqual(printed[2], { message: 'later', suppressed: 0 });
  });

  test('an idle connection killed by the server reaches the sink', { skip }, async () => {
    // The whole path, against a real server: put a connection in the idle set, have the
    // server terminate it, and show the driver's message reaching the sink.
    const seen: Error[] = [];
    const watched = Pool.fromUrl(url(), {
      max: 1,
      onConnectionError: (error) => seen.push(error),
    });
    try {
      const pid = await watched.one<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      assert.ok(pid !== null);
      assert.equal(watched.idleCount, 1, 'the connection is idle in the pool, not in a query');

      const killer = Pool.fromUrl(url(), { max: 1 });
      try {
        await killer.query('SELECT pg_terminate_backend($1)', [pid.pid]);
      } finally {
        await killer.end();
      }

      // The socket closing is an event, not a reply to anything, so wait for it.
      const deadline = Date.now() + 5_000;
      while (seen.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 20);
          timer.unref?.();
        });
      }
      assert.equal(seen.length > 0, true, 'the pool error reached the sink');
      assert.equal(typeof seen[0]?.message, 'string');

      // The pool recovers: the dead connection was discarded, not handed out.
      const row = await watched.one<{ ok: number }>('SELECT 1 AS ok');
      assert.equal(row?.ok, 1);
    } finally {
      await watched.end();
    }
  });

  test('a sink that throws cannot take the process down', () => {
    // The listener runs on an EventEmitter's 'error' event, where a throw from the
    // handler becomes an uncaught exception, so a reporting sink must not be able to
    // turn a dropped socket into an exit.
    let reached = false;
    const guarded = neverThrows(() => {
      reached = true;
      throw new Error('the sink itself is broken');
    });
    assert.doesNotThrow(() => guarded(new Error('connection terminated unexpectedly')));
    assert.equal(reached, true, 'the sink was called — the guard is not just skipping it');
  });
});
