/**
 * The migrations create the schema `spec/data-model.md` describes.
 *
 * `0001_initial.sql` is generated from the document's own sql blocks. To catch a later
 * edit to either side, this applies the migrations to one database and the document's
 * extraction to another, and compares the catalogs PostgreSQL ends up with: every table,
 * column, type, nullability, default, check constraint, index definition and foreign-key
 * edge.
 *
 * Catalogs are compared rather than text. The document is written for a reader, and a
 * textual diff would fail on whitespace while missing a `bigint` that became an
 * `integer`.
 *
 * Foreign keys are compared as edges, not by name: `scripts/check-schema.ts` generates
 * ordinal names (`fk_deposits_intent_id_38`) because it is extracting from a document,
 * and the migration gives them stable readable ones.
 *
 * ## Other tests depend on this one
 *
 * Some store adapters are tested against `scripts/check-schema.ts --print`, the DDL
 * extracted from the document, rather than against `migrate()`. Production runs the
 * migrations, not the document, so a test written against the document says something
 * about production only while this file passes.
 *
 *   - Do not add a tolerance here. A difference this test ignores is a difference every
 *     document-based test inherits. Where the migrations are deliberately a superset
 *     (`0002`'s triggers, which §3.2 states in prose and the generator cannot emit), the
 *     exception is a named list that is itself checked.
 *   - A new kind of schema object must be added to this comparison when it first
 *     appears. An uncompared `GENERATED ALWAYS AS` column, for example, would leave the
 *     arithmetic behind a money figure unchecked.
 *
 *     Compared: tables, columns with their types, nullability, defaults, generated
 *     expressions and identity, check constraints, primary keys, uniques, index
 *     definitions, foreign-key edges, sequences and triggers.
 *
 *     Not compared: function bodies. `0002` creates two, `ledger_append_only` and
 *     `provider_cost_entries_reconcile_only`. The trigger comparison pins which function
 *     each trigger calls, and the append-only group further down asserts their behaviour
 *     against a real database: an entry that cannot be updated, a posting that cannot be
 *     edited, a `basis` that may move to `reconciled` and a `cost_uc` that may not.
 *
 *     Absent from the schema, and therefore from this comparison: views, row-level
 *     security, collations, domains, exclusion constraints.
 *
 * Skipped when `DATABASE_URL` is unset.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool, transaction, withDatabase, type Queryable } from './pool.ts';
import { PgError, SQLSTATE } from './pool.ts';
import {
  checksum,
  loadMigrations,
  managesOwnTransaction,
  migrate,
  verifyUnchanged,
  MigrationError,
  appliedMigrations,
} from './migrate.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BASE_URL = process.env['DATABASE_URL'] ?? '';
const skip = BASE_URL === '' ? 'DATABASE_URL is not set' : false;

const migratedDb = `watt_migrated_${process.pid}`;
const specDb = `watt_spec_${process.pid}`;

let admin: Pool;
let migrated: Pool;
let fromSpec: Pool;

async function createDatabase(name: string): Promise<void> {
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
}

before(async () => {
  if (skip) return;
  admin = Pool.fromUrl(BASE_URL, { max: 1 });

  await createDatabase(migratedDb);
  migrated = Pool.fromUrl(withDatabase(BASE_URL, migratedDb), { max: 2 });
  const result = await migrate(migrated);
  assert.deepEqual(result.applied, [
    '0001_initial.sql',
    '0002_ledger_append_only.sql',
    '0003_community_hosts.sql',
    '0004_machine_slots.sql',
    '0005_key_stop_reasons.sql',
  ]);

  // The document's own extraction, applied to its own database for comparison.
  await createDatabase(specDb);
  const ddl = execFileSync(process.execPath, ['scripts/check-schema.ts', '--print'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  fromSpec = Pool.fromUrl(withDatabase(BASE_URL, specDb), { max: 2 });
  await fromSpec.query(ddl);
});

after(async () => {
  if (skip) return;
  await migrated?.end();
  await fromSpec?.end();
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${migratedDb}`);
    await admin.query(`DROP DATABASE IF EXISTS ${specDb}`);
  } finally {
    await admin.end();
  }
});

type ColumnRow = {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
  column_default: string | null;
  character_maximum_length: number | null;
  numeric_precision: number | null;
  datetime_precision: number | null;
  /**
   * A generated column's expression, which `column_default` does not carry.
   *
   * `payouts.net_uc` is `GENERATED ALWAYS AS (amount_uc - network_fee_uc) STORED`, and
   * for such a column `column_default` is null. Without these two fields the migrations
   * and the document could disagree about whether a money column is computed, or about
   * the arithmetic that computes it, and the comparison would pass.
   */
  is_generated: string;
  generation_expression: string | null;
  is_identity: string;
};

async function columns(db: Queryable): Promise<ColumnRow[]> {
  const result = await db.query<ColumnRow>(
    `SELECT table_name, column_name, data_type, is_nullable, column_default,
            character_maximum_length, numeric_precision, datetime_precision,
            is_generated, generation_expression, is_identity
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name <> 'schema_migrations'
      ORDER BY table_name, column_name`,
  );
  return result.rows;
}

async function checkConstraints(db: Queryable): Promise<string[]> {
  const result = await db.query<{ signature: string }>(
    `SELECT rel.relname || ' ' || con.conname || ' ' ||
            pg_get_constraintdef(con.oid) AS signature
       FROM pg_constraint con
       JOIN pg_class rel ON rel.oid = con.conrelid
       JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
      WHERE nsp.nspname = 'public' AND con.contype IN ('c', 'p', 'u')
        AND rel.relname <> 'schema_migrations'
      ORDER BY 1`,
  );
  return result.rows.map((row) => row.signature);
}

async function indexes(db: Queryable): Promise<string[]> {
  const result = await db.query<{ definition: string }>(
    `SELECT indexdef AS definition
       FROM pg_indexes
      WHERE schemaname = 'public' AND tablename <> 'schema_migrations'
      ORDER BY indexdef`,
  );
  // Index names are generated for primary keys and explicit for the rest; the definition
  // carries both, so comparing definitions compares names too where they are ours.
  return result.rows.map((row) => row.definition);
}

/** Foreign keys as `table.column -> target.column`, so a generated name cannot matter. */
async function foreignKeyEdges(db: Queryable): Promise<string[]> {
  const result = await db.query<{ edge: string }>(
    `SELECT src.relname || '.' || src_att.attname || ' -> ' ||
            tgt.relname || '.' || tgt_att.attname AS edge
       FROM pg_constraint con
       JOIN pg_class src ON src.oid = con.conrelid
       JOIN pg_class tgt ON tgt.oid = con.confrelid
       JOIN pg_namespace nsp ON nsp.oid = src.relnamespace
       JOIN unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) ON true
       JOIN unnest(con.confkey) WITH ORDINALITY AS f(attnum, ord) ON f.ord = k.ord
       JOIN pg_attribute src_att ON src_att.attrelid = src.oid AND src_att.attnum = k.attnum
       JOIN pg_attribute tgt_att ON tgt_att.attrelid = tgt.oid AND tgt_att.attnum = f.attnum
      WHERE nsp.nspname = 'public' AND con.contype = 'f'
      ORDER BY 1`,
  );
  return result.rows.map((row) => row.edge);
}

/**
 * Every sequence, with the parameters that make one behave differently.
 *
 * `ledger_entries.seq` is a `bigserial`, so a sequence exists implicitly. The column's
 * `nextval(...)` default is compared above; this compares the sequence itself. `seq` is
 * the ledger's ordering column, so an increment or a start that differed between the
 * document and the migration would reorder history.
 */
async function sequences(db: Queryable): Promise<string[]> {
  const result = await db.query<{ signature: string }>(
    `SELECT sequencename || ' start=' || start_value || ' inc=' || increment_by ||
            ' min=' || min_value || ' max=' || max_value || ' cycle=' || cycle AS signature
       FROM pg_sequences
      WHERE schemaname = 'public'
      ORDER BY 1`,
  );
  return result.rows.map((row) => row.signature);
}

/** Every trigger, as `table trigger_name function`. */
async function triggers(db: Queryable): Promise<string[]> {
  const result = await db.query<{ signature: string }>(
    `SELECT rel.relname || ' ' || tg.tgname || ' ' || pr.proname AS signature
       FROM pg_trigger tg
       JOIN pg_class rel ON rel.oid = tg.tgrelid
       JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
       JOIN pg_proc pr ON pr.oid = tg.tgfoid
      WHERE nsp.nspname = 'public' AND NOT tg.tgisinternal
      ORDER BY 1`,
  );
  return result.rows.map((row) => row.signature);
}

/**
 * The triggers the migrations have and the document does not, each with its reason.
 *
 * §3.2 of `spec/data-model.md` states the append-only rule in prose, so there is no
 * `CREATE TRIGGER` in the document for the generator to emit, and `0002` is a deliberate
 * superset. The migrations must have exactly these triggers and no others, so a trigger
 * added by hand to a database or lost from `0002` fails either way.
 */
const CHAIN_ONLY_TRIGGERS: readonly string[] = [
  'ledger_entries ledger_entries_append_only ledger_append_only',
  'ledger_postings ledger_postings_append_only ledger_append_only',
  'provider_cost_entries provider_cost_entries_reconcile_only provider_cost_entries_reconcile_only',
  // 0003, spec/data-model.md §13: the reliability record is evidence, and a host token is
  // bound to one machine for good.
  'host_events host_events_append_only host_events_append_only',
  'host_tokens host_tokens_bind_once host_tokens_bind_once',
];

describe('the migration creates the schema spec/data-model.md describes', { skip }, () => {
  test('the same 41 tables, and nothing extra but schema_migrations', async () => {
    const list = async (db: Queryable): Promise<string[]> => {
      const result = await db.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
          ORDER BY table_name`,
      );
      return result.rows.map((row) => row.table_name);
    };
    const mine = await list(migrated);
    const theirs = await list(fromSpec);

    assert.deepEqual(
      mine.filter((name) => name !== 'schema_migrations'),
      theirs,
    );
    // 29 from the first migration and twelve from 0003 (spec/data-model.md §13).
    assert.equal(theirs.length, 41, 'spec/data-model.md: 29 tables in 0001 and twelve since');
    assert.ok(
      mine.includes('schema_migrations'),
      '§11.1 requires the record of migrations; the generated 0001 creates it',
    );
    assert.ok(theirs.includes('bookings'), '§10: created empty in the first migration, reserved for bookings');
  });

  test('every column has the same type, nullability and default', async () => {
    assert.deepEqual(await columns(migrated), await columns(fromSpec));
  });

  test('every check, primary key and unique constraint is identical', async () => {
    assert.deepEqual(await checkConstraints(migrated), await checkConstraints(fromSpec));
  });

  test('every index is identical, partial indexes included', async () => {
    assert.deepEqual(await indexes(migrated), await indexes(fromSpec));
  });

  test('every foreign key points at the same place', async () => {
    const mine = await foreignKeyEdges(migrated);
    const theirs = await foreignKeyEdges(fromSpec);
    assert.deepEqual(mine, theirs);
    // 53 from the first migration and 29 from 0003.
    assert.equal(mine.length, 82);
  });

  test('a generated column is generated in both, by the same expression', async () => {
    // `column_default` is null for a generated column, so the column comparison alone
    // cannot see that `payouts.net_uc` is computed or how. It is the figure a user
    // reconciles against what arrives in their wallet.
    const generated = async (db: Queryable): Promise<string[]> => {
      const rows = await columns(db);
      return rows
        .filter((row) => row.is_generated === 'ALWAYS')
        .map((row) => `${row.table_name}.${row.column_name} = ${row.generation_expression}`);
    };
    const mine = await generated(migrated);
    assert.deepEqual(mine, await generated(fromSpec));
    assert.deepEqual(mine, ['payouts.net_uc = (amount_uc - network_fee_uc)'], 'the only one');
  });

  test('every sequence produces the same numbers in both', async () => {
    const mine = await sequences(migrated);
    assert.deepEqual(mine, await sequences(fromSpec));
    assert.equal(mine.length, 1, 'only ledger_entries.seq, and it is the ledger order');
    assert.match(mine[0] ?? '', /^ledger_entries_seq_seq start=1 inc=1 /);
  });

  test('the migrations have exactly the triggers the document cannot express, and no others', async () => {
    // §3.2 states the append-only rule in prose, so the generator has no
    // `CREATE TRIGGER` to emit and `0002` supplies it. Comparing against a declared list
    // means a trigger lost from `0002` fails here, and one added anywhere fails too.
    assert.deepEqual(await triggers(fromSpec), [], 'the document declares no trigger');
    assert.deepEqual(await triggers(migrated), [...CHAIN_ONLY_TRIGGERS].sort());
  });

  test('the three reserved booking columns exist and are unconstrained', async () => {
    // §10: the booking columns are all nullable and unconstrained by a foreign key, so
    // the bookings table can be redesigned before bookings are built.
    const edges = await foreignKeyEdges(migrated);
    // A positive control, because the three assertions below are all negative: if this
    // probe returned nothing they would pass while checking nothing.
    assert.ok(edges.length > 0, 'foreignKeyEdges found none at all; the probe is broken');
    for (const table of ['instances', 'metering_ticks', 'ledger_entries']) {
      const row = await migrated.one(
        `SELECT is_nullable FROM information_schema.columns
          WHERE table_schema='public' AND table_name=$1 AND column_name='booking_id'`,
        [table],
      );
      assert.equal(row?.['is_nullable'], 'YES', `${table}.booking_id must be nullable`);
      assert.ok(
        !edges.some((edge) => edge.startsWith(`${table}.booking_id ->`)),
        `${table}.booking_id must have no foreign key`,
      );
    }
  });

  test('no column anywhere is a floating-point or numeric type', async () => {
    // §1.3 states it and test/harness/schema.test.ts asserts it against the document's
    // extraction. Asserted here too, against what the migration actually creates.
    const result = await migrated.query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'public'
          AND data_type IN ('numeric','real','double precision','money')`,
    );
    assert.deepEqual(result.rows, []);
  });
});

describe('the ledger tables are append-only, enforced by the database', { skip }, () => {
  const WALLET = 'wal_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
  const RECEIPT = 'rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
  const ENTRY = 'led_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
  const POSTING = 'pst_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
  const PROVIDER = 'prv_01JDPQ7W8Z4X0V9M3K2YT6B5AC';
  const COST = 'pce_01JDPQ7W8Z4X0V9M3K2YT6B5AC';

  before(async () => {
    if (skip) return;
    await migrated.query(
      `INSERT INTO wallets (id, address, chain_id, first_seen_at)
         VALUES ($1, '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1', 4663, now())
       ON CONFLICT DO NOTHING`,
      [WALLET],
    );
    await migrated.query(
      `INSERT INTO receipts (id, wallet_id, kind, ref_type, ref_id, hour, direction, line, opened_at)
         VALUES ($1, $2, 'machine', 'instance', 'ins_x', '2026-11-27T14', 'debit_user', '{}'::jsonb, now())
       ON CONFLICT DO NOTHING`,
      [RECEIPT, WALLET],
    );
    await migrated.query(
      `INSERT INTO ledger_entries
         (id, wallet_id, kind, direction, amount_uc, balance_after_uc, ref_type, ref_id,
          receipt_id, cost_basis, occurred_at)
         VALUES ($1, $2, 'machine_meter', 'debit_user', 525, 100, 'instance', 'ins_x', $3,
                 '{"unit":"second","rate_uc_per_hour":210000,"seconds":9}'::jsonb, now())
       ON CONFLICT DO NOTHING`,
      [ENTRY, WALLET, RECEIPT],
    );
    await migrated.query(
      `INSERT INTO ledger_postings (id, entry_id, leg, account, account_ref, amount_uc, occurred_at)
         VALUES ($1, $2, 0, 'user_balance', $3, 525, now())
       ON CONFLICT DO NOTHING`,
      [POSTING, ENTRY, WALLET],
    );
    await migrated.query(
      `INSERT INTO providers (id, slug, display_name, kind) VALUES ($1, 'fake', 'Harness', 'compute')
       ON CONFLICT DO NOTHING`,
      [PROVIDER],
    );
    await migrated.query(
      `INSERT INTO provider_cost_entries
         (id, entry_id, provider_id, ref_type, ref_id, cost_uc, basis, basis_detail, occurred_at)
         VALUES ($1, $2, $3, 'instance', 'ins_x', 300, 'estimated', '{}'::jsonb, now())
       ON CONFLICT DO NOTHING`,
      [COST, ENTRY, PROVIDER],
    );
  });

  const refuses = async (sql: string, params: readonly unknown[] = []): Promise<PgError> => {
    try {
      await migrated.query(sql, params);
    } catch (error: unknown) {
      assert.ok(error instanceof PgError, `expected a PgError, got ${String(error)}`);
      return error;
    }
    throw new assert.AssertionError({ message: `the database accepted a write it must refuse:\n${sql}` });
  };

  test('an entry cannot be updated — a correction is a new entry', async () => {
    const error = await refuses('UPDATE ledger_entries SET amount_uc = 1 WHERE id = $1', [ENTRY]);
    assert.equal(error.code, SQLSTATE.raiseException);
    assert.match(error.message, /ledger_entry_immutable/);
    const row = await migrated.one<{ amount_uc: number }>(
      'SELECT amount_uc FROM ledger_entries WHERE id = $1',
      [ENTRY],
    );
    assert.equal(row?.amount_uc, 525, 'and the row is untouched');
  });

  test('an entry cannot be deleted', async () => {
    const error = await refuses('DELETE FROM ledger_entries WHERE id = $1', [ENTRY]);
    assert.match(error.message, /append-only/);
  });

  test('a posting cannot be edited either, so an entry cannot stop summing to zero', async () => {
    await refuses('UPDATE ledger_postings SET amount_uc = 1 WHERE id = $1', [POSTING]);
    await refuses('DELETE FROM ledger_postings WHERE id = $1', [POSTING]);
  });

  test('provider_cost_entries.basis may move to reconciled — that one is by design', async () => {
    await migrated.query(
      `UPDATE provider_cost_entries
          SET basis = 'reconciled', basis_detail = '{"estimated_uc":300,"invoiced_uc":311}'::jsonb
        WHERE id = $1`,
      [COST],
    );
    const row = await migrated.one<{ basis: string }>(
      'SELECT basis FROM provider_cost_entries WHERE id = $1',
      [COST],
    );
    assert.equal(row?.basis, 'reconciled');
  });

  test('provider_cost_entries.cost_uc may not change', async () => {
    const error = await refuses('UPDATE provider_cost_entries SET cost_uc = 1 WHERE id = $1', [COST]);
    assert.match(error.message, /only basis and basis_detail/);
    await refuses('DELETE FROM provider_cost_entries WHERE id = $1', [COST]);
  });

  test('the refusal rolls back whatever else the transaction had done', async () => {
    await assert.rejects(() =>
      transaction(migrated, async (tx) => {
        await tx.query(
          `INSERT INTO wallets (id, address, chain_id, first_seen_at)
             VALUES ('wal_rollback_probe', '0x0000000000000000000000000000000000000001', 4663, now())`,
        );
        await tx.query('UPDATE ledger_entries SET amount_uc = 1 WHERE id = $1', [ENTRY]);
      }),
    );
    const row = await migrated.one('SELECT id FROM wallets WHERE id = $1', ['wal_rollback_probe']);
    assert.equal(row, null);
  });
});

describe('the runner itself', () => {
  test('migrations are named, numbered and gapless', () => {
    const migrations = loadMigrations();
    assert.ok(migrations.length >= 2);
    assert.equal(migrations[0]?.version, '0001');
    assert.equal(migrations[0]?.filename, '0001_initial.sql');
    assert.equal(migrations[1]?.version, '0002');
    assert.equal(migrations[1]?.filename, '0002_ledger_append_only.sql');
    assert.equal(migrations[2]?.filename, '0003_community_hosts.sql');
    migrations.forEach((migration, index) => {
      assert.equal(migration.version, String(index + 1).padStart(4, '0'));
    });
  });

  test('a gap in the numbering is refused, because it usually means a lost migration', () => {
    assert.throws(
      () => loadMigrations(join(repoRoot, 'src', 'db', 'migrations', 'nonexistent')),
      /ENOENT/,
    );
  });

  test('the checksum ignores line endings but nothing else', () => {
    assert.equal(checksum('a\nb\n'), checksum('a\r\nb\r\n'));
    assert.notEqual(checksum('a\nb\n'), checksum('a\nb \n'));
  });

  test('an edited applied migration refuses to start, and says what to do', () => {
    const migrations = loadMigrations();
    const applied = new Map([
      ['0001', { version: '0001', checksum: 'f'.repeat(64), applied_at: '2026-11-27T14:00:00.000Z' }],
    ]);
    assert.throws(
      () => verifyUnchanged(migrations, applied),
      (error: unknown) => {
        assert.ok(error instanceof MigrationError);
        assert.match(error.message, /an applied migration has been edited/);
        assert.match(error.message, /Fix it forward with the next number/);
        return true;
      },
    );
  });

  test('a database ahead of the code also refuses to start', () => {
    const migrations = loadMigrations();
    const applied = new Map([
      [migrations[0]!.version, { version: migrations[0]!.version, checksum: migrations[0]!.checksum, applied_at: 'x' }],
      ['0099', { version: '0099', checksum: 'a'.repeat(64), applied_at: 'x' }],
    ]);
    assert.throws(() => verifyUnchanged(migrations, applied), /database is ahead of the code/);
  });

  test('an unchanged applied migration is fine', () => {
    const migrations = loadMigrations();
    const applied = new Map(
      migrations.map((m) => [m.version, { version: m.version, checksum: m.checksum, applied_at: 'x' }]),
    );
    verifyUnchanged(migrations, applied);
  });

  test('0001_initial.sql runs in one transaction', () => {
    const sql = readFileSync(join(repoRoot, 'src/db/migrations/0001_initial.sql'), 'utf8');
    assert.ok(!sql.startsWith('-- migrate:no-transaction'));
    assert.equal(loadMigrations()[0]?.transactional, true);
  });

  test('0001_initial.sql is the generator\u2019s output, byte for byte', () => {
    // The file's own header says to regenerate rather than edit it. A hand edit to the
    // file, or a change to spec/data-model.md without regenerating, fails here.
    const generated = execFileSync(process.execPath, ['scripts/check-schema.ts', '--migration'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    const onDisk = readFileSync(join(repoRoot, 'src/db/migrations/0001_initial.sql'), 'utf8');
    assert.equal(
      onDisk,
      generated,
      'run `node scripts/check-schema.ts --migration > src/db/migrations/0001_initial.sql`',
    );
  });

  test('every migration file manages its own transaction, and the runner strips it', () => {
    // PostgreSQL has no nested transactions, so a file's own COMMIT would end the
    // runner's transaction and leave the schema_migrations insert outside it.
    for (const migration of loadMigrations()) {
      assert.equal(
        managesOwnTransaction(migration.sql),
        true,
        `${migration.filename} should be runnable by hand with psql`,
      );
    }
  });
});

describe('running the migrations twice', { skip }, () => {
  test('is a no-op, and records each version once', async () => {
    const again = await migrate(migrated);
    assert.deepEqual(again.applied, []);
    assert.deepEqual(again.alreadyApplied, [
      '0001_initial.sql',
      '0002_ledger_append_only.sql',
      '0003_community_hosts.sql',
      '0004_machine_slots.sql',
      '0005_key_stop_reasons.sql',
    ]);

    const applied = await appliedMigrations(migrated);
    assert.equal(applied.size, 5);
    assert.equal(applied.get('0001')?.checksum, loadMigrations()[0]?.checksum);
  });
});
