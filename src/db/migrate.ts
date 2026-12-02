/**
 * The migration runner.
 *
 * `spec/data-model.md` §11.1, as code:
 *
 *   - Forward-only. There is no `down`. A mistake is fixed by the next number.
 *   - Numbered, four digits, gapless. The number is the order, and a gap means a
 *     migration is missing.
 *   - One transaction per file. A file that cannot run transactionally says so in a
 *     header comment and is run on its own.
 *   - Recorded, in `schema_migrations (version, checksum, applied_at)`.
 *   - Immutable once applied. The checksum is compared and the runner refuses to start
 *     on a mismatch. §11.1 calls editing an applied migration "the single most common
 *     way to corrupt a ledger", so this is a hard failure and not a warning.
 *
 * Run it with `node src/db/migrate.ts`. `--status` prints what is applied without
 * changing anything.
 */

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Pool, transaction, PgError, SQLSTATE, type Queryable } from './pool.ts';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

/** A file that cannot run inside a transaction declares it on its first line. */
const NON_TRANSACTIONAL = '-- migrate:no-transaction';

/**
 * Strips a file's own `BEGIN;` / `COMMIT;` wrapper.
 *
 * `scripts/check-schema.ts --migration` emits `0001_initial.sql` wrapped in its own
 * transaction, so that applying it by hand with `psql` is all-or-nothing.
 *
 * This runner provides a transaction of its own, and PostgreSQL has no nested
 * transactions: the file's inner `COMMIT` would end the outer one. The schema would be
 * committed with the `INSERT INTO schema_migrations` left outside the transaction, and a
 * crash in that window would leave a database whose schema is applied but not recorded
 * as applied. Stripping the wrapper keeps the schema change and its record in one
 * transaction, and leaves the file runnable by hand unchanged.
 */
function stripOwnTransaction(sql: string): string {
  const withoutBegin = sql.replace(/^(\s*(?:--[^\n]*\n|\s)*)BEGIN\s*;/, '$1');
  if (withoutBegin === sql) return sql;
  return withoutBegin.replace(/COMMIT\s*;(\s*(?:--[^\n]*\n|\s)*)$/, '$1');
}

/** True when the file opens its own transaction, after any leading comments. */
export function managesOwnTransaction(sql: string): boolean {
  return /^(\s*(?:--[^\n]*\n|\s)*)BEGIN\s*;/.test(sql);
}

export type Migration = {
  readonly version: string;
  readonly filename: string;
  readonly sql: string;
  readonly checksum: string;
  readonly transactional: boolean;
};

export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

export function checksum(sql: string): string {
  // Line endings are normalised before hashing: a checkout that rewrote newlines is not
  // an edited migration.
  return createHash('sha256').update(sql.replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

/**
 * Reads the migrations off disk, in order, and checks the numbering.
 *
 * A gap in the numbering means two changes took the same number and one is missing, so
 * it is refused.
 */
export function loadMigrations(dir: string = MIGRATIONS_DIR): Migration[] {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.sql'))
    .sort();

  const migrations: Migration[] = files.map((filename) => {
    const match = /^(\d{4})_[a-z0-9_]+\.sql$/.exec(filename);
    if (match === null) {
      throw new MigrationError(
        `migration ${filename} is not named NNNN_short_name.sql, which §11.1 requires`,
      );
    }
    const sql = readFileSync(join(dir, filename), 'utf8');
    return {
      version: match[1]!,
      filename,
      sql,
      checksum: checksum(sql),
      transactional: !sql.startsWith(NON_TRANSACTIONAL),
    };
  });

  migrations.forEach((migration, index) => {
    const expected = String(index + 1).padStart(4, '0');
    if (migration.version !== expected) {
      throw new MigrationError(
        `migrations must be gapless: expected ${expected} and found ${migration.version} ` +
          `(${migration.filename}). A gap usually means two sessions took the same number.`,
      );
    }
  });

  return migrations;
}

type AppliedRow = { version: string; checksum: string; applied_at: string };

async function ensureLedgerOfMigrations(db: Queryable): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version     text           PRIMARY KEY,
      checksum    char(64)       NOT NULL,
      applied_at  timestamptz(3) NOT NULL DEFAULT now())`);
}

export async function appliedMigrations(db: Queryable): Promise<Map<string, AppliedRow>> {
  await ensureLedgerOfMigrations(db);
  const result = await db.query<AppliedRow>(
    'SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version',
  );
  return new Map(result.rows.map((row) => [row.version, row]));
}

/**
 * Compares what is on disk against what is recorded, and refuses to go on if an applied
 * migration has changed.
 *
 * This runs before anything is applied; checking after the new migrations had run would
 * be too late.
 */
export function verifyUnchanged(
  migrations: readonly Migration[],
  applied: Map<string, AppliedRow>,
): void {
  const drifted: string[] = [];
  for (const migration of migrations) {
    const record = applied.get(migration.version);
    if (record === undefined) continue;
    if (record.checksum !== migration.checksum) {
      drifted.push(
        `  ${migration.filename}\n` +
          `    applied  ${record.checksum}\n` +
          `    on disk  ${migration.checksum}`,
      );
    }
  }
  if (drifted.length > 0) {
    throw new MigrationError(
      'refusing to start: an applied migration has been edited.\n' +
        `${drifted.join('\n')}\n` +
        'spec/data-model.md §11.1: a migration is immutable once applied, and editing one ' +
        'is the most common way to corrupt a ledger. Fix it forward with the next number.',
    );
  }

  // A recorded migration with no file means the database is ahead of this checkout, so
  // this deployment does not know its own schema.
  const onDisk = new Set(migrations.map((m) => m.version));
  const missing = [...applied.keys()].filter((version) => !onDisk.has(version));
  if (missing.length > 0) {
    throw new MigrationError(
      `refusing to start: the database has migrations ${missing.join(', ')} applied and this ` +
        'checkout does not contain them. The database is ahead of the code.',
    );
  }
}

export type MigrateResult = {
  readonly applied: string[];
  readonly alreadyApplied: string[];
};

export async function migrate(
  pool: Pool,
  options: { readonly dir?: string; readonly log?: (message: string) => void } = {},
): Promise<MigrateResult> {
  const log = options.log ?? (() => {});
  const migrations = loadMigrations(options.dir ?? MIGRATIONS_DIR);
  const applied = await appliedMigrations(pool);
  verifyUnchanged(migrations, applied);

  const pending = migrations.filter((migration) => !applied.has(migration.version));
  const result: MigrateResult = {
    applied: [],
    alreadyApplied: migrations.filter((m) => applied.has(m.version)).map((m) => m.filename),
  };

  for (const migration of pending) {
    log(`applying ${migration.filename}`);
    const record = `INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2)`;

    if (migration.transactional) {
      // One transaction per file, with the record of applying it inside that
      // transaction: a crash halfway leaves neither the schema change nor the record.
      // No retries; a DDL migration is not re-run on a serialisation failure.
      await transaction(
        pool,
        async (tx) => {
          // The file's own wrapper is removed, because this transaction is the one that
          // counts. See stripOwnTransaction.
          await tx.query(stripOwnTransaction(migration.sql));
          await tx.query(record, [migration.version, migration.checksum]);
        },
        { retries: 0 },
      );
    } else {
      // A `-- migrate:no-transaction` file contains statements PostgreSQL will not run
      // inside a transaction block (`CREATE INDEX CONCURRENTLY`, `ALTER TYPE ... ADD
      // VALUE`), so there is no outer transaction to put the record in, and a failure
      // halfway leaves the database half-migrated. §11.1 accepts that for those
      // statements, and it is fixed forward by the next number.
      //
      // These files run their own `BEGIN`/`COMMIT` around the parts that can be grouped.
      // `withConnection` guarantees the session is idle before the connection goes back
      // to the pool, and fails the call if this body returns with a transaction still
      // open, so a half-applied file reports an error instead of recording a success.
      await pool.withConnection(async (connection) => {
        await connection.query(migration.sql);
        await connection.query(record, [migration.version, migration.checksum]);
      });
    }
    result.applied.push(migration.filename);
  }

  return result;
}

/**
 * Applies the migrations and reports what happened, for a CLI or a test.
 *
 * Separate from `migrate` so a caller can decide what to do about a `MigrationError`
 * rather than inheriting an exit code.
 */
export async function migrateTo(databaseUrl: string, log?: (message: string) => void): Promise<MigrateResult> {
  const pool = Pool.fromUrl(databaseUrl, { max: 1 });
  try {
    return await migrate(pool, options(log));
  } finally {
    await pool.end();
  }
}

function options(log?: (message: string) => void): { log?: (message: string) => void } {
  return log === undefined ? {} : { log };
}

async function main(): Promise<void> {
  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    console.error('migrate: DATABASE_URL is not set. See .env.example.');
    process.exitCode = 1;
    return;
  }

  if (process.argv.includes('--status')) {
    const pool = Pool.fromUrl(url, { max: 1 });
    try {
      const migrations = loadMigrations();
      const applied = await appliedMigrations(pool);
      for (const migration of migrations) {
        const record = applied.get(migration.version);
        const state =
          record === undefined
            ? 'pending'
            : record.checksum === migration.checksum
              ? `applied ${record.applied_at}`
              : 'EDITED SINCE APPLIED';
        console.log(`${migration.version}  ${state}  ${migration.filename}`);
      }
    } finally {
      await pool.end();
    }
    return;
  }

  try {
    const result = await migrateTo(url, (message) => console.log(message));
    console.log(
      result.applied.length === 0
        ? `migrate: nothing to do — ${result.alreadyApplied.length} migration(s) already applied`
        : `migrate: applied ${result.applied.length} migration(s)`,
    );
  } catch (error: unknown) {
    if (error instanceof MigrationError) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    if (error instanceof PgError && error.code === SQLSTATE.raiseException) {
      console.error(`migrate: the database refused a statement: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

// `import.meta.main` is Node 24; this is the Node 22 spelling.
if (process.argv[1] !== undefined && process.argv[1].endsWith('migrate.ts')) {
  await main();
}
