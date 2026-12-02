/**
 * The database adapter, against a real PostgreSQL 16.
 *
 * The wire protocol is the `pg` driver's and is not tested here. These tests cover what
 * the driver does not decide: the type parsers that keep money integral, the refusal of
 * a fractional parameter, the transaction contract §5 fixes, and the two isolation
 * measurements that `MONEY_ISOLATION` cites.
 *
 * Skipped when `DATABASE_URL` is unset.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';

import {
  Pool,
  PgError,
  PgDecodeError,
  SQLSTATE,
  isRetryable,
  lockBalance,
  transaction,
  withDatabase,
} from './pool.ts';

const BASE_URL = process.env['DATABASE_URL'] ?? '';
const skip = BASE_URL === '' ? 'DATABASE_URL is not set' : false;

const dbName = `watt_pool_${process.pid}`;
let pool: Pool;

before(async () => {
  if (skip) return;
  const admin = Pool.fromUrl(BASE_URL, { max: 1 });
  await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await admin.query(`CREATE DATABASE ${dbName}`);
  await admin.end();
  pool = Pool.fromUrl(withDatabase(BASE_URL, dbName), { max: 8 });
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

/* ================================================= what the driver does by default */

describe('money survives the driver', { skip }, () => {
  test('a bigint comes back as a number, not the string pg hands over by default', async () => {
    // `pg`'s own parser for int8 returns the characters, because 64 bits do not always
    // fit in a double. Without the override the ledger would concatenate: `'100' + 25`
    // is `'10025'`, and no type would complain.
    const row = await pool.one<{ v: unknown }>('SELECT 100::bigint AS v');
    assert.equal(typeof row?.v, 'number');
    assert.equal(row?.v, 100);
  });

  test('a bigint round-trips exactly at the maximum the ledger permits', async () => {
    const row = await pool.one<{ v: number }>('SELECT $1::bigint AS v', [Number.MAX_SAFE_INTEGER]);
    assert.equal(row?.v, Number.MAX_SAFE_INTEGER);
  });

  test('a bigint beyond the safe range is an error, not a rounded number', async () => {
    // §2.1 chooses `number` over `bigint` and guards the choice: 2^53 + 1 is not
    // representable, and it must throw rather than be rounded.
    await assert.rejects(
      () => pool.one('SELECT 9007199254740993::bigint AS v'),
      (error: unknown) =>
        error instanceof PgDecodeError && /outside the safe integer range/.test(error.message),
    );
  });

  test('a float type decodes to a string, so nothing can do arithmetic on it', async () => {
    // `pg` parses float8 to a JS number. `data-model.md` §1.3 says no column in this
    // schema has a float type and the harness asserts it against the live catalog. If
    // one ever appears, the next line of code fails loudly rather than doing float
    // arithmetic on money.
    for (const cast of ['numeric', 'real', 'double precision']) {
      const row = await pool.one<{ v: unknown }>(`SELECT 2.5::${cast} AS v`);
      assert.equal(typeof row?.v, 'string', `${cast} must not arrive as a number`);
      assert.match(String(row?.v), /^2\.5/);
    }
  });

  test('a timestamp decodes to text, not to a Date', async () => {
    // `pg` parses date/timestamp/timestamptz into JS `Date` objects by default. These
    // values decide a receipt's UTC hour bucket (§8.1) and are compared for equality on
    // replay, and text has one representation where a `Date` round-trip has several.
    for (const cast of ['timestamptz', 'timestamp', 'date']) {
      const row = await pool.one<{ v: unknown }>(`SELECT '2026-11-27T14:45:00Z'::${cast} AS v`);
      assert.equal(typeof row?.v, 'string', `${cast} must not arrive as a Date`);
    }
    // The form `toIso` is written against: PostgreSQL abbreviates the offset to +00,
    // which `Date.parse` does not accept.
    const row = await pool.one<{ v: string }>(
      `SELECT '2026-11-27T14:45:00Z'::timestamptz(3) AS v`,
    );
    assert.match(String(row?.v), /^2026-11-27 14:45:00\+00$/);
  });

  test('a fractional parameter is refused, because bigint would round it', async () => {
    // §2.2: PostgreSQL stores 2.5 into a bigint as 3, rounding away from zero, which is
    // the direction §3 forbids. The column will not catch it and the request-edge walk
    // cannot see a value computed in process.
    await assert.rejects(
      () => pool.query('SELECT $1::bigint AS v', [2.5]), // money-guard:allow the decimal IS the test — it must be refused, not stored
      (error: unknown) => error instanceof PgDecodeError && /no fractional column/.test(error.message),
    );
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        () => pool.query('SELECT $1::bigint AS v', [bad]),
        (error: unknown) => error instanceof PgDecodeError,
      );
    }
  });

  test('PostgreSQL rounds a fractional value cast to bigint', async () => {
    // The measurement §2.2 rests on, re-run against this server. While it holds, the
    // guard above is what stands between a client bug and a wrong charge.
    const row = await pool.one<{ v: number }>("SELECT '2.5'::numeric::bigint AS v");
    assert.equal(row?.v, 3, 'a bigint column rounds a decimal rather than refusing it');
  });

  test('integers, strings, booleans, null and jsonb all bind and come back', async () => {
    const row = await pool.one<Record<string, unknown>>(
      `SELECT $1::bigint AS n, $2::text AS s, $3::boolean AS b, $4::text AS nothing,
              $5::jsonb AS j`,
      [525, 'rtx 4090 · 9s', true, null, { unit: 'second', rate_uc_per_hour: 210000 }],
    );
    assert.equal(row?.['n'], 525);
    assert.equal(row?.['s'], 'rtx 4090 · 9s');
    assert.equal(row?.['b'], true);
    assert.equal(row?.['nothing'], null);
    assert.deepEqual(row?.['j'], { unit: 'second', rate_uc_per_hour: 210000 });
  });
});

/* ====================================================================== the basics */

describe('a real connection', { skip }, () => {
  test('connects, runs a statement and reads a row back', async () => {
    const row = await pool.one<{ answer: number; who: string }>(
      'SELECT 1 + 1 AS answer, current_user AS who',
    );
    assert.equal(row?.answer, 2);
    assert.equal(typeof row?.who, 'string');
  });

  test('the server is PostgreSQL 16 or later, which spec/ledger.md §5.2 freezes', async () => {
    const row = await pool.one<{ v: string }>('SELECT current_setting($1) AS v', [
      'server_version_num',
    ]);
    const version = Number(row?.v);
    assert.ok(version >= 160000, `server_version_num is ${version}, and §5.2 requires 16 or later`);
  });

  test('parameters are bound, not interpolated', async () => {
    const hostile = "'; DROP TABLE balances; --";
    const row = await pool.one<{ echoed: string }>('SELECT $1::text AS echoed', [hostile]);
    assert.equal(row?.echoed, hostile);
  });

  test('many columns and many rows come back whole', async () => {
    const result = await pool.query<{ n: number; label: string }>(
      `SELECT g AS n, repeat('x', 100 + g) AS label FROM generate_series(1, 500) AS g`,
    );
    assert.equal(result.rows.length, 500);
    assert.equal(result.rows[0]?.n, 1);
    assert.equal(result.rows[499]?.n, 500);
    assert.equal(result.rows[499]?.label.length, 600);
  });

  test('a server error carries its SQLSTATE and leaves the pool usable', async () => {
    await assert.rejects(
      () => pool.query('SELECT * FROM a_table_that_does_not_exist'),
      (error: unknown) => {
        assert.ok(error instanceof PgError);
        assert.equal(error.code, SQLSTATE.undefinedTable);
        return true;
      },
    );
    const row = await pool.one<{ ok: number }>('SELECT 1 AS ok');
    assert.equal(row?.ok, 1, 'the pool still works after a reported error');
  });

  test('one() refuses to pick a row when the query returned several', async () => {
    await assert.rejects(
      () => pool.one('SELECT g FROM generate_series(1, 3) AS g'),
      /expected at most one row, got 3/,
    );
  });

  test('isRetryable names only the two codes §5.1 retries', () => {
    const serialisation = Object.assign(new PgError('aborted', 0, 'error'), {
      code: SQLSTATE.serializationFailure,
    });
    const deadlock = Object.assign(new PgError('deadlock', 0, 'error'), {
      code: SQLSTATE.deadlockDetected,
    });
    const check = Object.assign(new PgError('refused', 0, 'error'), {
      code: SQLSTATE.checkViolation,
    });
    assert.equal(isRetryable(serialisation), true);
    assert.equal(isRetryable(deadlock), true);
    assert.equal(isRetryable(check), false, 'retrying a refused row is a loop');
    assert.equal(isRetryable(new Error('something else')), false);
  });

  test('withDatabase swaps only the database', () => {
    const swapped = withDatabase('postgresql://watt:watt@localhost:5432/watt?x=1', 'other');
    assert.match(swapped, /\/other\?x=1$/);
    assert.match(swapped, /^postgresql:\/\/watt:watt@localhost:5432\//);
  });

  test('sixteen statements run concurrently across the pool', async () => {
    const results = await Promise.all(
      Array.from({ length: 16 }, (_unused, i) =>
        pool.one<{ v: number }>('SELECT $1::bigint AS v', [i]),
      ),
    );
    assert.deepEqual(
      results.map((r) => r?.v),
      Array.from({ length: 16 }, (_unused, i) => i),
    );
  });

  test('waiting for a connection times out rather than hanging forever', async () => {
    const small = Pool.fromUrl(withDatabase(BASE_URL, dbName), { max: 1, acquireTimeoutMs: 50 });
    try {
      // One connection, held inside a transaction, so the concurrent query has to wait.
      // A wrong mapping of acquireTimeoutMs would make this hang instead of reject.
      const held = transaction(small, async (tx) => {
        await tx.query('SELECT pg_sleep(0.4)');
      });
      await assert.rejects(() => small.one('SELECT 1'));
      await held;
    } finally {
      await small.end();
    }
  });
});

/* ================================================================== transactions */

describe('transactions', { skip }, () => {
  before(async () => {
    if (skip) return;
    await pool.query('CREATE TABLE IF NOT EXISTS tx_probe (id text PRIMARY KEY, n bigint NOT NULL)');
    await pool.query(`CREATE TABLE IF NOT EXISTS balances (
        wallet_id text PRIMARY KEY,
        balance_uc bigint NOT NULL DEFAULT 0,
        held_uc bigint NOT NULL DEFAULT 0,
        refundable_uc bigint NOT NULL DEFAULT 0,
        lifetime_charged_uc bigint NOT NULL DEFAULT 0,
        lifetime_credited_uc bigint NOT NULL DEFAULT 0,
        version bigint NOT NULL DEFAULT 0)`);
  });

  test('a committed transaction is visible afterwards', async () => {
    await transaction(pool, async (tx) => {
      await tx.query('INSERT INTO tx_probe (id, n) VALUES ($1, $2)', ['committed', 1]);
    });
    const row = await pool.one<{ n: number }>('SELECT n FROM tx_probe WHERE id = $1', ['committed']);
    assert.equal(row?.n, 1);
  });

  test('a throwing body leaves nothing behind', async () => {
    await assert.rejects(
      () =>
        transaction(pool, async (tx) => {
          await tx.query('INSERT INTO tx_probe (id, n) VALUES ($1, $2)', ['rolled-back', 2]);
          throw new Error('deliberate');
        }),
      /deliberate/,
    );
    const row = await pool.one('SELECT n FROM tx_probe WHERE id = $1', ['rolled-back']);
    assert.equal(row, null, 'the insert must not survive the throw');
  });

  test('a unique violation inside a transaction rolls the whole thing back', async () => {
    await transaction(pool, async (tx) => {
      await tx.query('INSERT INTO tx_probe (id, n) VALUES ($1, $2)', ['unique-anchor', 1]);
    });
    await assert.rejects(
      () =>
        transaction(pool, async (tx) => {
          await tx.query('INSERT INTO tx_probe (id, n) VALUES ($1, $2)', ['unique-other', 9]);
          await tx.query('INSERT INTO tx_probe (id, n) VALUES ($1, $2)', ['unique-anchor', 1]);
        }),
      (error: unknown) => error instanceof PgError && error.code === SQLSTATE.uniqueViolation,
    );
    const row = await pool.one('SELECT n FROM tx_probe WHERE id = $1', ['unique-other']);
    assert.equal(row, null, 'the first insert went back too');
  });

  /** Read the balance, wait, write back one more. A lost update shows up as a low total. */
  const bumpOnce = async (wallet: string, isolation: 'read committed' | 'repeatable read') => {
    await transaction(
      pool,
      async (tx) => {
        const locked = await lockBalance(tx, wallet);
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 5);
          t.unref?.();
        });
        await tx.query('UPDATE balances SET balance_uc = $2 WHERE wallet_id = $1', [
          wallet,
          locked.balance_uc + 1,
        ]);
      },
      { isolation, retries: 0 },
    );
  };

  const resetWallet = async (wallet: string): Promise<void> => {
    await pool.query(
      'INSERT INTO balances (wallet_id, balance_uc) VALUES ($1, 0) ON CONFLICT (wallet_id) DO UPDATE SET balance_uc = 0',
      [wallet],
    );
  };

  const balanceOf = async (wallet: string): Promise<number> => {
    const row = await pool.one<{ balance_uc: number }>(
      'SELECT balance_uc FROM balances WHERE wallet_id = $1',
      [wallet],
    );
    return row?.balance_uc ?? -1;
  };

  test('read committed plus FOR UPDATE: every concurrent read-modify-write lands', async () => {
    const wallet = 'wal_lock_rc';
    await resetWallet(wallet);

    // Sixteen contenders on one row, no retries allowed. Under `READ COMMITTED` the
    // lock makes each one wait and then re-read the committed row, so the increments
    // serialise and none is lost.
    await Promise.all(Array.from({ length: 16 }, () => bumpOnce(wallet, 'read committed')));
    assert.equal(await balanceOf(wallet), 16, 'no increment was lost and none was retried');
  });

  test('repeatable read turns the same contention into 40001, which is why §5.1 retries', async () => {
    // §5.1 offers "repeatable read plus SELECT … FOR UPDATE" as one of two acceptable
    // configurations. It never loses an update, but PostgreSQL implements it by aborting
    // the second transaction rather than letting it wait, so contention on a hot wallet
    // becomes serialisation failures that must be retried. With `retries: 0` that is
    // visible. This is the measurement `MONEY_ISOLATION` cites for using
    // `READ COMMITTED` instead.
    const wallet = 'wal_lock_rr';
    await resetWallet(wallet);

    const outcomes = await Promise.allSettled(
      Array.from({ length: 8 }, () => bumpOnce(wallet, 'repeatable read')),
    );
    const aborted = outcomes.filter(
      (o) =>
        o.status === 'rejected' &&
        o.reason instanceof PgError &&
        o.reason.code === SQLSTATE.serializationFailure,
    );
    assert.ok(
      aborted.length > 0,
      'repeatable read aborts a concurrent FOR UPDATE rather than queueing it',
    );

    // The ledger is still correct: the aborted attempts wrote nothing.
    const committed = outcomes.filter((o) => o.status === 'fulfilled').length;
    assert.equal(
      await balanceOf(wallet),
      committed,
      'every abort rolled back completely — no half-applied increment',
    );
  });

  test('with the retry policy §5.1 fixes, repeatable read also completes', async () => {
    const wallet = 'wal_lock_rr_retry';
    await resetWallet(wallet);
    await Promise.all(
      Array.from({ length: 4 }, () =>
        transaction(
          pool,
          async (tx) => {
            const locked = await lockBalance(tx, wallet);
            await tx.query('UPDATE balances SET balance_uc = $2 WHERE wallet_id = $1', [
              wallet,
              locked.balance_uc + 1,
            ]);
          },
          { isolation: 'repeatable read', retries: 8 },
        ),
      ),
    );
    assert.equal(await balanceOf(wallet), 4);
  });

  test('lockBalance creates the row at zero when it is absent', async () => {
    const wallet = `wal_fresh_${randomBytes(4).toString('hex')}`;
    const locked = await transaction(pool, (tx) => lockBalance(tx, wallet));
    assert.equal(locked.balance_uc, 0);
    assert.equal(locked.held_uc, 0);
    assert.equal(locked.refundable_uc, 0);
  });

  test('a serialisation failure is retried and the second attempt wins', async () => {
    await pool.query('CREATE TABLE IF NOT EXISTS retry_probe (id int PRIMARY KEY, n int NOT NULL)');
    await pool.query(
      'INSERT INTO retry_probe (id, n) VALUES (1, 0) ON CONFLICT (id) DO UPDATE SET n = 0',
    );

    let attempts = 0;
    const result = await transaction(
      pool,
      async (tx) => {
        attempts += 1;
        if (attempts === 1) {
          // Raise the real SQLSTATE the policy reacts to, rather than simulating one.
          await tx.query(`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40001'; END $$`);
        }
        await tx.query('UPDATE retry_probe SET n = n + 1 WHERE id = 1');
        return attempts;
      },
      { retries: 3 },
    );

    assert.equal(result, 2, 'the body ran twice');
    const row = await pool.one<{ n: number }>('SELECT n FROM retry_probe WHERE id = 1');
    assert.equal(row?.n, 1, 'the abandoned attempt wrote nothing');
  });

  test('retries are finite — a body that always fails gives up and reports why', async () => {
    let attempts = 0;
    await assert.rejects(
      () =>
        transaction(
          pool,
          async (tx) => {
            attempts += 1;
            await tx.query(`DO $$ BEGIN RAISE EXCEPTION USING ERRCODE = '40001'; END $$`);
          },
          { retries: 2 },
        ),
      (error: unknown) => error instanceof PgError && error.code === SQLSTATE.serializationFailure,
    );
    assert.equal(attempts, 3, 'the first attempt plus two retries');
  });

  test('a finished transaction cannot be used again', async () => {
    let captured: { query: (sql: string) => Promise<unknown> } | null = null;
    await transaction(pool, async (tx) => {
      captured = tx;
    });
    assert.ok(captured !== null);
    await assert.rejects(
      () => (captured as { query: (sql: string) => Promise<unknown> }).query('SELECT 1'),
      /already finished/,
    );
  });

  test('a rolled-back transaction returns a usable connection to the pool', async () => {
    // A connection handed back inside an aborted transaction fails every later
    // statement with 25P02, and the failures land on whichever caller draws it. Twenty
    // failures followed by twenty successes on a pool of eight would expose that.
    for (let i = 0; i < 20; i += 1) {
      await assert.rejects(
        () =>
          transaction(pool, async (tx) => {
            await tx.query('INSERT INTO tx_probe (id, n) VALUES ($1, $2)', [`churn-${i}`, i]);
            throw new Error('deliberate');
          }),
        /deliberate/,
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

  test('withConnection runs statements off any transaction', async () => {
    // What `migrate.ts` uses for a migration that manages its own BEGIN/COMMIT.
    const seen = await pool.withConnection(async (connection) => {
      await connection.query('CREATE TEMP TABLE conn_probe (n int)');
      await connection.query('INSERT INTO conn_probe (n) VALUES (1), (2)');
      const row = await connection.one<{ n: number }>('SELECT count(*)::bigint AS n FROM conn_probe');
      return row?.n;
    });
    assert.equal(seen, 2, 'the temp table lived for the whole body, so it was one connection');
  });
});
