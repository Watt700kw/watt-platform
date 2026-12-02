#!/usr/bin/env node
/**
 * Apply the data model to a real PostgreSQL instance.
 *
 * `spec/data-model.md` holds every table's DDL inside a Markdown document. This makes it
 * executable: every ```sql block in the document is extracted and applied to a throwaway
 * database, so a typo, a column type PostgreSQL does not have, a `CHECK` that does not
 * parse, or an index on a column that does not exist all fail here.
 *
 *     node scripts/check-schema.ts                 uses $DATABASE_URL
 *     node scripts/check-schema.ts --print         writes the extracted DDL to stdout
 *     node scripts/check-schema.ts --migration     writes 0001_initial.sql to stdout
 *     node scripts/check-schema.ts --keep          leaves the database behind to inspect
 *
 * ## `--migration`
 *
 * Emits the complete text of the first migration, including the `schema_migrations`
 * bookkeeping, on stdout:
 *
 *     node scripts/check-schema.ts --migration > src/db/migrations/0001_initial.sql
 *
 * The migration is generated rather than transcribed because a transcription error in a
 * money schema is silent. Generating it means `spec/data-model.md` and the migration
 * cannot disagree, and CI proves the result applies. The run prints the live table and
 * constraint counts.
 *
 * It needs `psql` on the path and a server it can create a database on. Without
 * `DATABASE_URL` it skips with exit code 0 and says so, except under CI, where a skip is
 * a failure (see `test/harness/environment.ts`).
 *
 * ## Why two passes
 *
 * The document presents its tables in the order a person reads them, which is not a
 * creatable order: `ledger_entries.receipt_id` points at `receipts`, and
 * `receipts.seal_hour` points at `seals`. No linear ordering exists, which is why
 * `spec/data-model.md` §11.3 says the first migration creates every table and then adds
 * the foreign keys. This does the same thing:
 *
 *   1. create every table with the inline `REFERENCES` clauses removed;
 *   2. create the indexes;
 *   3. add every removed reference back as an `ALTER TABLE … ADD FOREIGN KEY`.
 *
 * Pass 3 is the one that proves every foreign key points at something real.
 *
 * ## A block a later migration creates
 *
 * `0001` is applied in production and checksummed, so it can never change, and a table
 * added since is created by a later numbered migration instead. Its block in the document
 * says which one: the fence's info string is `sql migration=0003` rather than `sql`.
 * `--migration` builds `0001` from the untagged blocks alone, so it stays byte for byte
 * the file that was applied; `--print` and the default check take every block, so the
 * document still describes and applies the whole schema. `src/db/schema.test.ts` is what
 * proves `0001` plus the later migrations creates the same catalog as `--print`.
 *
 * A tagged block may also hold `ALTER TABLE` statements, because a later migration can
 * change a table `0001` created and the document has to say so where it describes the
 * change. They are applied after the three passes, in document order, so the table they
 * change exists and so do the tables any constraint they add refers to. An untagged block
 * still holds only tables and indexes: `0001` is generated from those, and an `ALTER` in
 * one would describe a migration that was never written.
 */

import { execFileSync } from 'node:child_process';

import { couldNotRun } from '../test/harness/environment.ts';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SPEC = 'spec/data-model.md';
const RECONCILE = 'scripts/reconcile.sql';

type Reference = { table: string; column: string; target: string; targetColumn: string };

/** One ```sql block, and the later migration that creates it, or null for `0001`'s. */
type Block = { sql: string; migration: string | null };

/**
 * Every ```sql block in the document, in order.
 *
 * Fences are matched at the start of a line, as Markdown has them, so a fence quoted in
 * the prose is not mistaken for one. An info string other than `migration=NNNN` is
 * refused rather than ignored: a misspelt tag read as no tag would put a later
 * migration's table into `0001`, whose checksum production has already recorded.
 */
function extractBlocks(markdown: string): Block[] {
  const blocks: Block[] = [];
  const fence = /^```sql([^\n]*)\n([\s\S]*?)^```/gm;
  let match: RegExpExecArray | null;
  while ((match = fence.exec(markdown)) !== null) {
    const info = match[1]!.trim();
    const tag = /^migration=(\d{4})$/.exec(info);
    if (info !== '' && (tag === null || tag[1] === '0001')) {
      throw new Error(
        `a sql block's fence says "${info}"; the only tag is migration=NNNN, for a migration after 0001`,
      );
    }
    blocks.push({ sql: match[2]!, migration: tag?.[1] ?? null });
  }
  return blocks;
}

/**
 * Splits the DDL into creatable passes and collects the references it removed.
 *
 * The parse is deliberately shallow: line-oriented, no SQL grammar. It only has to
 * handle the shapes this one document uses, and PostgreSQL itself is the validator.
 */
type Plan = { tables: string[]; indexes: string[]; references: Reference[]; alters: string[] };

function plan(blocks: readonly Block[]): Plan {
  const tables: string[] = [];
  const indexes: string[] = [];
  const references: Reference[] = [];
  const alters: string[] = [];

  const statements = blocks.flatMap((block, index) =>
    block.sql
      .split(/;\s*(?:\n|$)/)
      // A comment line above a statement says what it is for; it is not part of it.
      .map((s) => s.trim().replace(/^(?:--[^\n]*\n\s*)+/, ''))
      .filter((s) => s.length > 0)
      .map((sql) => ({ sql, migration: block.migration, block: index })),
  );

  /* The blocks that have altered a table so far. An index after an `ALTER TABLE` in the
   * same block may cover a column the alter adds, so it is applied with the alters, in
   * document order, rather than in pass 2 before the column exists. */
  const altering = new Set<number>();

  for (const { sql: statement, migration: tagged, block } of statements) {
    if (/^ALTER\s+TABLE/i.test(statement)) {
      if (tagged === null) {
        throw new Error(
          `an ALTER TABLE in an untagged block, which would describe a change 0001 never made:\n${statement}`,
        );
      }
      altering.add(block);
      alters.push(`${statement};`);
      continue;
    }
    /* An index a later migration replaces: dropped and created again with the alters, in
     * document order, since the one `0001` created cannot be edited in place. */
    if (altering.has(block) && /^(CREATE\s+(UNIQUE\s+)?INDEX|DROP\s+INDEX)/i.test(statement)) {
      alters.push(`${statement};`);
      continue;
    }
    if (/^CREATE\s+TABLE/i.test(statement)) {
      const tableName = /^CREATE\s+TABLE\s+([a-z_][a-z0-9_]*)/i.exec(statement)?.[1];
      if (tableName === undefined) throw new Error(`cannot read a table name from:\n${statement}`);

      const lines = statement.split('\n').map((line) => {
        const ref = /^\s{2,}([a-z_][a-z0-9_]*)\s+[^,]*?\bREFERENCES\s+([a-z_][a-z0-9_]*)\(([a-z_][a-z0-9_]*)\)/i.exec(line);
        if (ref) {
          references.push({
            table: tableName,
            column: ref[1]!,
            target: ref[2]!,
            targetColumn: ref[3]!,
          });
          return line.replace(/\s*REFERENCES\s+[a-z_][a-z0-9_]*\([a-z_][a-z0-9_]*\)/i, '');
        }
        return line;
      });
      tables.push(`${lines.join('\n')};`);
      continue;
    }
    if (/^CREATE\s+(UNIQUE\s+)?INDEX/i.test(statement)) {
      indexes.push(`${statement};`);
      continue;
    }
    throw new Error(`a sql block holds something that is neither a table nor an index:\n${statement}`);
  }

  return { tables, indexes, references, alters };
}

function foreignKeys(references: Reference[]): string[] {
  return references.map(
    (r, i) =>
      `ALTER TABLE ${r.table} ADD CONSTRAINT fk_${r.table}_${r.column}_${i} ` +
      `FOREIGN KEY (${r.column}) REFERENCES ${r.target}(${r.targetColumn});`,
  );
}

/**
 * The first migration, in full.
 *
 * One transaction, three passes, and the `schema_migrations` row at the end so the runner
 * knows it ran. The checksum is left for the runner to compute from the file it reads.
 */
function migration(built: Plan): string {
  const header = [
    '-- 0001_initial.sql',
    '--',
    '-- Generated from spec/data-model.md by `node scripts/check-schema.ts --migration`.',
    '-- Regenerate it rather than editing it by hand: the spec is the source, and CI',
    '-- applies the spec to a real PostgreSQL on every push.',
    '--',
    '-- Forward-only. There is no down migration (spec/data-model.md §11.1). Once this has',
    '-- been applied anywhere, the runner refuses to start on a checksum mismatch, so a',
    '-- correction is 0002 and never an edit to this file.',
    '--',
    '-- Every money column is a bigint holding integer micro-credits. Note well:',
    '-- a bigint column does NOT refuse a float — PostgreSQL rounds 2.5 to 3 on the way',
    '-- in, upward in magnitude. See spec/ledger.md §2.2; the request-edge check is the',
    '-- only defence.',
    '--',
    `-- ${built.tables.length} tables, ${built.indexes.length} indexes, ${built.references.length} foreign keys.`,
    '',
    'BEGIN;',
    '',
    'CREATE TABLE IF NOT EXISTS schema_migrations (',
    '  version    text           PRIMARY KEY,',
    '  checksum   char(64)       NOT NULL,',
    '  applied_at timestamptz(3) NOT NULL DEFAULT now()',
    ');',
    '',
    '-- Pass 1: every table. Inline REFERENCES are held back to pass 3, because the',
    '-- tables reference each other in a cycle (ledger_entries -> receipts -> seals) and',
    '-- no creatable linear ordering exists. See spec/data-model.md §11.3.',
    '',
  ].join('\n');

  const passTwo = ['', '-- Pass 2: indexes.', ''].join('\n');
  const passThree = [
    '',
    '-- Pass 3: the foreign keys. This pass is what proves every reference points at',
    '-- something that exists.',
    '',
  ].join('\n');

  const footer = ['', 'COMMIT;', ''].join('\n');

  return [
    header,
    built.tables.join('\n\n'),
    passTwo,
    built.indexes.join('\n'),
    passThree,
    foreignKeys(built.references).join('\n'),
    footer,
  ].join('\n');
}

function psql(url: string, args: string[], input?: string): string {
  return execFileSync('psql', [url, '-v', 'ON_ERROR_STOP=1', '-q', ...args], {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

function main(): number {
  const markdown = readFileSync(SPEC, 'utf8');

  let blocks: Block[];
  let built: Plan;
  let first: Plan;
  try {
    blocks = extractBlocks(markdown);
    // The whole schema, as the document describes it now.
    built = plan(blocks);
    // `0001` alone: the blocks no later migration claims. Planned on its own, so its
    // foreign-key names and counts are the ones the applied file has.
    first = plan(blocks.filter((block) => block.migration === null));
  } catch (error: unknown) {
    console.error(`check-schema: ${(error as Error).message}`);
    return 1;
  }
  if (blocks.length === 0) {
    console.error(`check-schema: found no sql blocks in ${SPEC}`);
    return 1;
  }

  const ddl = [
    '-- Extracted from spec/data-model.md by scripts/check-schema.ts.',
    '-- Pass 1: tables, with inline REFERENCES removed.',
    ...built.tables,
    '',
    '-- Pass 2: indexes.',
    ...built.indexes,
    '',
    '-- Pass 3: the references, added back. This is the pass that proves every',
    '-- foreign key points at something that exists.',
    ...foreignKeys(built.references),
    '',
    ...(built.alters.length === 0
      ? []
      : ['-- Pass 4: the changes later migrations make to tables 0001 created.', ...built.alters, '']),
  ].join('\n\n');

  if (process.argv.includes('--print')) {
    process.stdout.write(ddl);
    return 0;
  }

  if (process.argv.includes('--migration')) {
    process.stdout.write(migration(first));
    return 0;
  }

  const url = process.env['DATABASE_URL'];
  if (url === undefined || url === '') {
    console.log(
      `check-schema: ${built.tables.length} tables, ${built.indexes.length} indexes, ` +
        `${built.references.length} foreign keys extracted and parsed.`,
    );
    // Under CI, a skip is a failure: a check that cannot run must not report green.
    return couldNotRun(
      'check-schema: DATABASE_URL is not set, so the DDL was never applied.',
      'set DATABASE_URL to a PostgreSQL 16 server (spec/ledger.md §5.2 freezes the ' +
        'engine). CI runs one as a service; locally, skipping is fine and this exits 2.',
    );
  }

  const dir = mkdtempSync(join(tmpdir(), 'watt-schema-'));
  const file = join(dir, 'schema.sql');
  writeFileSync(file, ddl);
  const dbName = `watt_schema_check_${process.pid}`;
  const keep = process.argv.includes('--keep');

  try {
    psql(url, ['-c', `DROP DATABASE IF EXISTS ${dbName}`]);
    psql(url, ['-c', `CREATE DATABASE ${dbName}`]);
    const target = url.replace(/\/[^/?]*(\?|$)/, `/${dbName}$1`);

    psql(target, ['-f', file]);

    // The reconciliation queries have to parse and plan against this schema. EXPLAIN
    // does both without touching a row.
    const reconcile = readFileSync(RECONCILE, 'utf8')
      .replace(/^\\set .*$/gm, '')
      .trim()
      .replace(/;\s*$/, '');
    psql(target, ['-c', `EXPLAIN ${reconcile}`]);

    const counts = psql(target, [
      '-tAc',
      `SELECT
         (SELECT count(*) FROM pg_tables WHERE schemaname = 'public') || ' tables, ' ||
         (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public') || ' indexes, ' ||
         (SELECT count(*) FROM pg_constraint WHERE contype = 'c') || ' checks, ' ||
         (SELECT count(*) FROM pg_constraint WHERE contype = 'f') || ' foreign keys'`,
    ]).trim();

    console.log(`check-schema: spec/data-model.md applies cleanly to PostgreSQL`);
    console.log(`check-schema: ${counts}`);
    console.log(`check-schema: scripts/reconcile.sql parses and plans against it`);

    if (keep) {
      console.log(`check-schema: left ${dbName} in place`);
    } else {
      psql(url, ['-c', `DROP DATABASE ${dbName}`]);
    }
    return 0;
  } catch (error: unknown) {
    const e = error as { stderr?: string; stdout?: string; message?: string };
    console.error('check-schema: the data model does not apply to PostgreSQL\n');
    console.error(e.stderr?.trim() || e.stdout?.trim() || e.message);
    console.error(`\ncheck-schema: the extracted DDL is at ${file}`);
    return 1;
  } finally {
    if (!keep && !process.argv.includes('--debug')) rmSync(dir, { recursive: true, force: true });
  }
}

process.exit(main());
