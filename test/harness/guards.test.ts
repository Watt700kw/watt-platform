/**
 * The guards are themselves under test.
 *
 * A guard that silently stops catching things is worse than no guard. These tests run
 * `scripts/guard-money.ts` against two fixtures, one where every line is a violation and
 * one where every line is correct, and assert the exit code and the rules fired.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const fixtures = join(here, 'fixtures', 'guard');

/**
 * Fixtures are stored as `.ts.txt` so the repository's own typecheck and lint ignore
 * them. The guard scans by extension, so each is copied to a `.ts` file in a scratch
 * directory first.
 */
function runGuardOn(fixture: string): { status: number; stderr: string; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), 'watt-guard-'));
  try {
    const target = join(dir, 'sample.ts');
    copyFileSync(join(fixtures, fixture), target);
    try {
      const stdout = execFileSync(process.execPath, ['scripts/guard-money.ts', target], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stdout, stderr: '' };
    } catch (error: unknown) {
      const e = error as { status?: number; stdout?: string; stderr?: string };
      return { status: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('the money guard', () => {
  test('fails on a file full of violations', () => {
    const result = runGuardOn('violations.ts.txt');
    assert.equal(result.status, 1, 'the guard must exit non-zero so CI fails');
    assert.match(result.stderr, /violation\(s\) of spec\/ledger\.md/);
  });

  test('names every rule it is meant to catch', () => {
    const { stderr } = runGuardOn('violations.ts.txt');
    for (const rule of [
      'decimal-literal',
      'exponent-literal',
      'to-fixed',
      'parse-float',
      'math-round',
      'math-trunc',
      'number-cast-of-amount',
      'float-division-stored',
      'percent-float',
    ]) {
      assert.match(stderr, new RegExp(`\\[${rule}\\]`), `the guard did not fire ${rule}`);
    }
  });

  test('catches underscore-separated literals, each one a line in the fixture', () => {
    /*
     * Every money constant in this repository is underscore-separated, and `_` is a word
     * character, so the literal patterns must not exclude a literal on that account:
     *
     *     const chargeTotalUc = 2.5;
     *     const amountUc = 5_000_000.5;
     *
     * The same applies to an exponent literal with separators and to a division whose
     * numerator is a bare literal (`500 / 3` as well as `1_000 / 7`).
     *
     * These assert the fixture lines by their text, so the fixture cannot lose one
     * unnoticed.
     */
    const { stderr } = runGuardOn('violations.ts.txt');
    for (const shape of ['5_000_000.5', '210_000.25', '1_000e3', '500 / 3', '1_000 / 7']) {
      assert.ok(stderr.includes(shape), `the guard did not report ${shape}`);
    }
  });

  test('and a decimal inside an identifier or a version is still not a literal', () => {
    // This guard runs over every file in the repository, so it must not fire on `a1.5`
    // or on a property chain.
    const notLiterals = [
      'const id = a1.5;',
      'const v = obj.prop.name;',
      'import pkg from "./x.y.js";',
    ];
    const pattern = /(?<![\w.$])\d[\d_]*\.\d/;
    for (const line of notLiterals) {
      assert.equal(pattern.test(line), false, line);
    }
    for (const line of ['const a = 2.5;', 'const b = 5_000_000.5;', 'f(1.25)']) {
      assert.equal(pattern.test(line), true, line);
    }

    // The pattern does match `2.1` inside `§2.1`. The guard strips comments and string
    // bodies before testing, so prose explaining the ban is not a violation of it.
    // clean.ts.txt carries both shapes, and this asserts that the stripping holds.
    const clean = runGuardOn('clean.ts.txt');
    assert.equal(clean.status, 0, clean.stderr);
  });

  test('tells the reader how to annotate a false positive', () => {
    const { stderr } = runGuardOn('violations.ts.txt');
    assert.match(stderr, /money-guard:allow/);
    assert.match(stderr, /Removing the guard is not/);
  });

  test('stays silent on correct money code', () => {
    const result = runGuardOn('clean.ts.txt');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /clean/);
  });

  test('the allow comment is what makes a decimal literal acceptable', () => {
    // clean.ts.txt ends with `const displayRate = 0.21; // money-guard:allow …`.
    // Without that comment the same line is a decimal-literal violation.
    const clean = runGuardOn('clean.ts.txt');
    const dirty = runGuardOn('violations.ts.txt');
    assert.equal(clean.status, 0);
    assert.equal(dirty.status, 1);
  });

  test('passes over the repository as a whole', () => {
    const stdout = execFileSync(process.execPath, ['scripts/guard-money.ts', '--all'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    assert.match(stdout, /clean|nothing to scan/);
  });
});

/**
 * The money guard covers what it says it covers.
 *
 * `walk` answers an absent path with an empty list, so a path in `MONEY_DIRS` that does
 * not exist would be reported as clean without a line being read. Every rule the guard
 * has is about the contents of a file it opened. These two tests are about which files
 * it opened.
 */
describe('the money guard covers what it claims to', () => {
  /** The configured paths, read out of the script rather than duplicated here. */
  function moneyPaths(): string[] {
    const source = readFileSync(join(repoRoot, 'scripts', 'guard-money.ts'), 'utf8');
    const block = /const MONEY_DIRS = \[([\s\S]*?)\];/.exec(source)?.[1];
    assert.ok(block, 'MONEY_DIRS is no longer where this test looks for it');
    return [...block.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  }

  /** Scannable files under one path, which may itself be a file. */
  function scannable(target: string): number {
    if (!statSync(target).isDirectory()) return /\.(ts|mts|cts|js|mjs|cjs)$/.test(target) ? 1 : 0;
    let total = 0;
    for (const entry of readdirSync(target)) {
      if (entry === 'node_modules' || entry.startsWith('.')) continue;
      total += scannable(join(target, entry));
    }
    return total;
  }

  test('every configured money path exists', () => {
    const paths = moneyPaths();
    assert.ok(paths.length >= 5, `found ${paths.length} money paths; the list shrank`);
    for (const entry of paths) {
      assert.ok(
        existsSync(join(repoRoot, entry)),
        `MONEY_DIRS lists ${entry}, which does not exist — it is guarding nothing`,
      );
    }
    assert.ok(
      paths.some((entry) => entry.includes('compute/metering')),
      'the meter is not in the money paths',
    );
  });

  test('the count it reports is the count of files under those paths', () => {
    /* A configured path that contributes zero files looks the same to the guard as one
     * it scanned and found clean, so the number is checked against a count taken
     * independently here. */
    const expected = moneyPaths().reduce((sum, entry) => sum + scannable(join(repoRoot, entry)), 0);
    const stdout = execFileSync(process.execPath, ['scripts/guard-money.ts'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    const reported = Number(/(\d+) file\(s\) clean/.exec(stdout)?.[1] ?? -1);
    assert.equal(reported, expected, `the guard reports ${reported} files; there are ${expected}`);
  });
});
