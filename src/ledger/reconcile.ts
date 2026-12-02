/**
 * The hourly reconciliation. `spec/ledger.md` §11.1.
 *
 * A property test proves the ledger is right under the interleavings it tried.
 * Reconciliation proves it is still right after everything that actually happened, and it
 * is what catches a bad migration, a hand-run backfill, or a crash between two writes.
 *
 * ## It reports. It does not repair.
 *
 * §11.1: "Do not attempt a repair. A reconciliation job that fixes what it finds destroys
 * the evidence of how it broke, and a ledger that silently heals is a ledger nobody can
 * audit. The correction is a new `adjustment` entry through `charge()` or `refund()`,
 * decided by a human."
 *
 * The only write in this file is the `INSERT` that opens an `incidents` row. That row is
 * the output.
 *
 * ## Scope
 *
 * This job checks the ledger-internal invariants (I2, I4, I5, I6, I7, I10, I11, I12, I14
 * and the holds sum), hourly in production and in CI after the property test. The public
 * books' comparison and the check against provider invoices live elsewhere.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { newId } from './ids.ts';
import { type Queryable } from './db.ts';
import { assertMoneyColumns, str, ucSum } from './rows.ts';

const RECONCILE_SQL = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'scripts',
  'reconcile.sql',
);

/** One row of `scripts/reconcile.sql`: the invariant, the subject, and the two figures. */
export type Divergence = {
  invariant: string;
  problem: string;
  subject: string;
  recorded: number;
  computed: number;
  difference: number;
};

export type ReconcileReport = {
  /** Empty is a clean run. §11.1: "An empty result is a clean run." */
  divergences: Divergence[];
  /** The incident opened for this run, or null when there was nothing to report. */
  incidentId: string | null;
  ranAt: string;
};

/**
 * The script's text, with `psql` meta-commands removed.
 *
 * `scripts/reconcile.sql` opens with `\set ON_ERROR_STOP on` because §11.1 wants it
 * runnable by hand with `psql`. A backslash command is not SQL and the server would
 * reject it. Stripping it here lets the hourly job and a person at a `psql` prompt run
 * the same file.
 */
export function reconcileSql(path: string = RECONCILE_SQL): string {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('\\'))
    .join('\n');
}

/**
 * Runs the reconciliation and reports.
 *
 * Read-only against the ledger. The one write is the `incidents` row, and only when
 * something diverged.
 *
 * `severity` is `critical` and `kind` is `ledger_divergence`, per §11.1 and
 * `spec/data-model.md` §9.3. One incident is opened per run, with every offending row in
 * `detail`: a hundred wallets diverging by one micro-credit is one bug, and a hundred
 * alerts would bury it.
 */
export async function reconcile(
  db: Queryable,
  options: { readonly nowIso?: string; readonly sqlPath?: string } = {},
): Promise<ReconcileReport> {
  const ranAt = options.nowIso ?? new Date().toISOString();
  const result = await db.query(reconcileSql(options.sqlPath));

  const divergences: Divergence[] = result.rows.map((row) => {
    // Invariant I14 as the job sees it: every money value read back is an integer
    // (§2.1's third boundary).
    assertMoneyColumns(row);
    return {
      invariant: str(row, 'invariant'),
      problem: str(row, 'problem'),
      subject: str(row, 'subject'),
      // The script's sums are `numeric`, which is what SUM() over a bigint returns.
      // `ucSum` reads those.
      recorded: ucSum(row, 'recorded'),
      computed: ucSum(row, 'computed'),
      difference: ucSum(row, 'difference'),
    };
  });

  if (divergences.length === 0) {
    return { divergences, incidentId: null, ranAt };
  }

  const incidentId = newId('incident');
  await db.query(
    `INSERT INTO incidents (id, kind, severity, state, detail, opened_at)
     VALUES ($1, 'ledger_divergence', 'critical', 'open', $2, $3)`,
    [
      incidentId,
      {
        ran_at: ranAt,
        divergence_count: divergences.length,
        // §11.1: "with the offending rows in `detail`".
        rows: divergences,
        note:
          'Reported, not repaired. spec/ledger.md §11.1: the correction is a new adjustment ' +
          'entry through charge() or refund(), decided by a human.',
      },
      ranAt,
    ],
  );

  return { divergences, incidentId, ranAt };
}

/**
 * The same run, through `psql`.
 *
 * §11.1 wants the reconciliation runnable by hand without deploying anything.
 * `npm run db:reconcile` is that path; this is the same thing callable from a script.
 */
export function reconcileWithPsql(databaseUrl: string, sqlPath: string = RECONCILE_SQL): string {
  return execFileSync('psql', [databaseUrl, '-v', 'ON_ERROR_STOP=1', '-f', sqlPath], {
    encoding: 'utf8',
  });
}

/**
 * A one-line summary for a log or an alert.
 *
 * Says "reported" rather than "fixed", because nothing is repaired.
 */
export function summarize(report: ReconcileReport): string {
  if (report.divergences.length === 0) {
    return `reconcile ${report.ranAt}: clean`;
  }
  const byInvariant = new Map<string, number>();
  for (const divergence of report.divergences) {
    byInvariant.set(divergence.invariant, (byInvariant.get(divergence.invariant) ?? 0) + 1);
  }
  const breakdown = [...byInvariant.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([invariant, count]) => `${invariant}×${count}`)
    .join(' ');
  return (
    `reconcile ${report.ranAt}: ${report.divergences.length} divergence(s) [${breakdown}] ` +
    `reported as incident ${report.incidentId ?? 'none'} — not repaired`
  );
}

/**
 * The hourly loop. §11.1: "Hourly in production, and in CI after the property test."
 *
 * Returns a stop function. The interval is a parameter so a test can run it without
 * waiting an hour. A failed run is logged and the next one still happens.
 */
export function startHourlyReconciliation(
  db: Queryable,
  options: {
    readonly intervalMs?: number;
    readonly onReport?: (report: ReconcileReport) => void;
    readonly onError?: (error: unknown) => void;
  } = {},
): () => void {
  const intervalMs = options.intervalMs ?? 3_600_000;
  const log = options.onReport ?? ((report) => console.log(summarize(report)));
  const onError =
    options.onError ?? ((error: unknown) => console.error('reconcile failed', error));

  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    reconcile(db).then(log, onError);
  }, intervalMs);
  timer.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

export { ucSum };
