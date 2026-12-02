/**
 * The checks that need something from the environment, and what they do without it.
 *
 * `check-site.ts` reads the landing page with a real browser, and `check-schema.ts`
 * needs a PostgreSQL server. When either is missing, exit 2 means "could not run". A CI
 * step that tolerated that would report green for a gate that never executed.
 *
 * The rule tested here is that a missing tool is a skip on a developer's machine and a
 * failure in CI. The tests run the real scripts to check it.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isCI, skipOrFail, canResolve, EnvironmentMissing } from './environment.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Runs a script with a clean environment, and reports the exit code rather than throwing. */
function run(
  script: string,
  args: string[],
  env: Record<string, string>,
): { status: number; output: string } {
  try {
    const stdout = execFileSync(process.execPath, [join(repoRoot, script), ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      // The parent's CI and DATABASE_URL must not leak in: the point of each case is which
      // of them is set.
      env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', ...env },
    });
    return { status: 0, output: stdout };
  } catch (error: unknown) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? -1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
}

/**
 * The first argument of a call, read from the source.
 *
 * `/[^,]+/` would stop inside `join(repoRoot, 'node_modules', …)` and report the binary as
 * `join(repoRoot`. This counts brackets and stops at the comma that separates arguments.
 */
function firstArgument(source: string, from: number): string {
  let depth = 0;
  for (let i = from; i < source.length; i++) {
    const c = source[i];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return source.slice(from, i).trim();
      depth--;
    } else if (c === ',' && depth === 0) return source.slice(from, i).trim();
  }
  return source.slice(from).trim();
}

describe('a check that cannot run', () => {
  test('a missing page is exit 2 for a developer and exit 1 in CI', () => {
    const missing = join(tmpdir(), 'watt-no-such-page-c3f1a7.html');

    const local = run('scripts/check-site.ts', [], { WATT_SITE_PATH: missing });
    assert.equal(local.status, 2, local.output);
    assert.match(local.output, /no page at/);

    const ci = run('scripts/check-site.ts', [], { WATT_SITE_PATH: missing, CI: 'true' });
    assert.equal(ci.status, 1, 'in CI, "could not run" must fail the run');
    assert.match(ci.output, /A gate that\s+cannot run reports green/);
  });

  test('a page the browser cannot read is the same, and that is the real case', () => {
    // A page that exists but is not the landing page takes the same branch as a missing
    // browser: the scrape runs, finds no price tables, and reports that it could not run.
    const dir = mkdtempSync(join(tmpdir(), 'watt-env-'));
    const page = join(dir, 'index.html');
    writeFileSync(page, '<!doctype html><html><body>not the landing page</body></html>');

    const local = run('scripts/check-site.ts', [], { WATT_SITE_PATH: page });
    assert.equal(local.status, 2, local.output);
    assert.match(local.output, /could not read the page/);
    assert.match(local.output, /playwright install/, 'and says how to get a browser');

    const ci = run('scripts/check-site.ts', [], { WATT_SITE_PATH: page, CI: 'true' });
    assert.equal(ci.status, 1, 'this is the exact case that reported green in CI');
  });

  test('check-schema without a database: exit 2 locally, exit 1 in CI', () => {
    // The DDL either gets applied to a real server or the run says it did not.
    const local = run('scripts/check-schema.ts', [], {});
    assert.equal(local.status, 2, local.output);
    assert.match(local.output, /never applied/);
    assert.match(local.output, /41 tables/, 'the extraction still ran and still reports');

    const ci = run('scripts/check-schema.ts', [], { CI: 'true' });
    assert.equal(ci.status, 1);
    assert.match(ci.output, /PostgreSQL 16/);
  });

  test('the site check runs here, which is what the devDependency is for', () => {
    // If this fails, `npm ci` did not install playwright — and then every assertion about
    // the page in this repository is unverified rather than passing.
    assert.ok(canResolve('playwright', import.meta), 'playwright must resolve after npm ci');
    const version = execFileSync(
      process.execPath,
      ['-e', "console.log(require('playwright/package.json').version)"],
      { cwd: repoRoot, encoding: 'utf8' },
    ).trim();
    assert.match(version, /^\d+\.\d+\.\d+$/);
  });

  test('pg is a pinned dependency, so nobody hand-writes the wire protocol again', () => {
    // `pg` is a declared dependency. A hand-written PostgreSQL wire protocol on the money
    // path would be a worse risk than a dependency: an encoding mistake there is a silent
    // wrong number rather than a crash.
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const pinned = pkg.dependencies?.['pg'];
    assert.ok(pinned, 'pg must be a runtime dependency: the ledger is PostgreSQL-only');
    assert.match(pinned, /^\d+\.\d+\.\d+$/, `pin it exactly, got ${pinned}`);
    assert.match(pkg.devDependencies['@types/pg'] ?? '', /^\d+\.\d+\.\d+$/);
    assert.ok(canResolve('pg', import.meta), 'pg must resolve after npm ci');
  });

  test('playwright is pinned exactly, not by range', () => {
    // A range would let CI and a developer's machine run different browsers. An exact
    // pin is also what makes the CI cache key meaningful.
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>;
    };
    const pinned = pkg.devDependencies['playwright'];
    assert.ok(pinned, 'playwright must be a devDependency: CI has no preinstalled browser');
    assert.match(pinned, /^\d+\.\d+\.\d+$/, `pin it exactly, got ${pinned}`);
  });
});

describe('the rule itself', () => {
  test('isCI reads the convention, including CI=false', () => {
    const original = process.env['CI'];
    try {
      for (const value of ['true', '1', 'yes']) {
        process.env['CI'] = value;
        assert.equal(isCI(), true, value);
      }
      for (const value of ['', 'false', '0']) {
        process.env['CI'] = value;
        assert.equal(isCI(), false, JSON.stringify(value));
      }
      delete process.env['CI'];
      assert.equal(isCI(), false, 'unset');
    } finally {
      if (original === undefined) delete process.env['CI'];
      else process.env['CI'] = original;
    }
  });

  test('skipOrFail returns a reason locally and throws in CI', () => {
    const original = process.env['CI'];
    try {
      delete process.env['CI'];
      assert.equal(skipOrFail('no browser', 'install one'), 'no browser');

      process.env['CI'] = 'true';
      assert.throws(() => skipOrFail('no browser', 'install one'), EnvironmentMissing);
      try {
        skipOrFail('no browser', 'install one');
      } catch (error: unknown) {
        const e = error as EnvironmentMissing;
        // The message has to carry the fix: whoever reads a red CI log is not the person
        // who wrote the check.
        assert.equal(e.what, 'no browser');
        assert.equal(e.fix, 'install one');
        assert.match(e.message, /Fix: install one/);
        assert.match(e.message, /worse than no check/);
      }
    } finally {
      if (original === undefined) delete process.env['CI'];
      else process.env['CI'] = original;
    }
  });

  test('canResolve answers without importing, and says no without throwing', () => {
    assert.equal(canResolve('node:fs', import.meta), true);
    assert.equal(canResolve('./money.ts', import.meta), true);
    assert.equal(canResolve('a-package-that-does-not-exist-9f3a', import.meta), false);
  });
});

describe('what the documentation promises, executed', () => {
  /*
   * `package.json` carries the `imports` map that makes `#harness/*` resolve. Without
   * it, the documented `from '#harness/index.ts'` fails with
   * `ERR_PACKAGE_IMPORT_NOT_DEFINED`.
   *
   * These tests resolve every specifier the documentation shows and import every
   * harness module it names, so the README cannot promise an import that does not work.
   */
  const docs = ['test/harness/README.md', 'test/harness/index.ts', 'README.md', 'scripts/README.md'];

  /** Every `#harness/...` specifier the documentation shows. */
  function documentedSpecifiers(): Array<{ file: string; specifier: string }> {
    const found: Array<{ file: string; specifier: string }> = [];
    for (const file of docs) {
      let text: string;
      try {
        text = readFileSync(join(repoRoot, file), 'utf8');
      } catch {
        continue;
      }
      for (const match of text.matchAll(/['"`](#harness\/[^'"`]+)['"`]/g)) {
        found.push({ file, specifier: match[1] as string });
      }
    }
    return found;
  }

  test('the documentation shows at least one #harness specifier, or this test is moot', () => {
    const found = documentedSpecifiers();
    assert.ok(found.length >= 3, `only found ${found.length}: ${JSON.stringify(found)}`);
  });

  test('every #harness specifier the documentation shows actually resolves', () => {
    const broken: string[] = [];
    for (const { file, specifier } of documentedSpecifiers()) {
      if (!canResolve(specifier, import.meta)) broken.push(`${file}: ${specifier}`);
    }
    assert.deepEqual(
      broken,
      [],
      `the documentation shows imports that fail on line one: ${broken.join(', ')}`,
    );
  });

  test('and it imports, not merely resolves', async () => {
    // Resolution is a path check; this performs the import itself. Extensionless, which
    // is the form that also typechecks: `#harness/index.ts` resolves at runtime but trips
    // TS2877, because a `.ts` extension on a non-relative specifier is not rewritten on
    // emit. Both forms are mapped, and the documentation shows this one.
    const harness = (await import('#harness/index')) as Record<string, unknown>;
    for (const name of ['testClock', 'EventBus', 'catalog', 'owed', 'tickDeltaUc']) {
      assert.ok(name in harness, `#harness/index.ts does not export ${name}`);
    }
    const money = (await import('#harness/money')) as { owed: (a: number, b: number) => number };
    assert.equal(money.owed(210_000, 9), 525);
  });

  test('the imports map is in package.json, since nothing else can provide it', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      imports?: Record<string, string>;
    };
    assert.equal(pkg.imports?.['#harness/*'], './test/harness/*.ts');
    // Both forms resolve: the extensionless one and `#harness/index.ts`.
    assert.equal(pkg.imports?.['#harness/*.ts'], './test/harness/*.ts');
  });

  test('every relative import inside the harness resolves too', () => {
    // One layer in: a module can name a sibling that does not exist and nothing notices
    // until somebody imports that module.
    const files = execFileSync('git', ['ls-files', 'test/harness'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter((f) => f.endsWith('.ts'));

    const broken: string[] = [];
    for (const file of files) {
      const text = readFileSync(join(repoRoot, file), 'utf8');
      for (const match of text.matchAll(/from '(\.[^']+)'/g)) {
        const specifier = match[1] as string;
        if (!existsSync(join(repoRoot, dirname(file), specifier))) {
          broken.push(`${file} -> ${specifier}`);
        }
      }
    }
    assert.deepEqual(broken, [], broken.join(', '));
  });
});

describe('the workflow provides what the checks need', () => {
  /**
   * The jobs of `.github/workflows/ci.yml`, as text, keyed by name.
   *
   * Read with a line scan rather than a YAML parser because this repository has no YAML
   * dependency and is not acquiring one to read its own workflow. The scan only needs to
   * know where each job starts.
   */
  function jobs(): Map<string, string> {
    const lines = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8').split('\n');
    const found = new Map<string, string>();
    let current: string | null = null;
    let body: string[] = [];
    let inJobs = false;
    for (const line of lines) {
      if (/^jobs:\s*$/.test(line)) {
        inJobs = true;
        continue;
      }
      if (!inJobs) continue;
      const header = /^ {2}([A-Za-z][\w-]*):\s*$/.exec(line);
      if (header) {
        if (current !== null) found.set(current, body.join('\n'));
        current = header[1] as string;
        body = [];
        continue;
      }
      // Comments are dropped: the scans below ask what the job runs, and a comment that
      // mentions a condition would otherwise read as the condition.
      if (/^\s*#/.test(line)) continue;
      body.push(line);
    }
    if (current !== null) found.set(current, body.join('\n'));
    return found;
  }

  test('both jobs that gate the page install a browser and install dependencies', () => {
    // `release-gate` runs `check-site --release`, which needs `npm ci` and a browser.
    // Without them the job that refuses publication could not read the page.
    const all = jobs();
    assert.ok(all.size >= 2, `expected the two jobs, parsed ${[...all.keys()].join(', ')}`);

    for (const [name, body] of all) {
      if (!/check-site|check:site/.test(body)) continue;
      assert.match(body, /run: npm ci/, `${name} runs the site check without installing anything`);
      assert.match(
        body,
        /playwright install/,
        `${name} runs the site check with no browser — it will exit 2, and that is how this went unnoticed`,
      );
    }
  });

  test('the page gate is not conditional on the page existing', () => {
    // A missing page must fail the gate, so no step may be conditional on the file
    // existing.
    const all = jobs();
    for (const [name, body] of all) {
      if (!/check-site|check:site/.test(body)) continue;
      assert.equal(
        /-f site\/index\.html/.test(body),
        false,
        `${name} skips the page gate when the page is missing, which is the one case it must fail`,
      );
    }
  });

  test('the browser cache key is the lockfile, and the lockfile pins the version', () => {
    const source = readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
    for (const key of source.match(/key: ms-playwright-[^\n]*/g) ?? []) {
      assert.match(key, /hashFiles\('package-lock\.json'\)/, key);
    }
    assert.equal((source.match(/key: ms-playwright-/g) ?? []).length, 2, 'both jobs cache it');

    const lock = JSON.parse(readFileSync(join(repoRoot, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { version?: string }>;
    };
    const version = lock.packages['node_modules/playwright']?.version;
    assert.match(version ?? '', /^\d+\.\d+\.\d+$/, 'the lockfile must carry an exact version');
  });
});

describe('what else the harness needs from its environment', () => {
  // Every external tool the harness reaches for is named here, so a new one is a diff.
  test('three tools, and every one of them is accounted for', () => {
    const external = [
      {
        tool: 'playwright',
        used_by: 'scripts/check-site.ts, test/harness/site.test.ts',
        in_ci: 'pinned devDependency, browser installed in both the checks and release-gate jobs',
        without_it: 'exit 2 locally, exit 1 in CI; the suite skips locally and fails in CI',
      },
      {
        tool: 'psql',
        used_by: 'scripts/check-schema.ts, test/harness/schema.test.ts',
        in_ci: 'preinstalled on ubuntu-latest, with a postgres:16 service for DATABASE_URL',
        without_it: 'exit 2 locally, exit 1 in CI; the suite skips locally and fails in CI',
      },
      {
        tool: 'git',
        used_by: 'test/harness/environment.test.ts',
        in_ci: 'always present on the runner',
        without_it: 'the test throws, which fails anywhere; there is no skip',
      },
    ];
    for (const e of external) {
      assert.ok(e.in_ci.length > 0, `${e.tool} has no CI provision`);
      assert.ok(e.without_it.length > 0, `${e.tool} has no stated behaviour when missing`);
    }
    assert.equal(external.length, 3, 'a new external dependency belongs in this list');
  });

  test('every binary the harness runs is node, an installed one, or in that list', () => {
    // The list above is only useful if it is complete, so this reads the sources. Three
    // kinds of executable are accepted: `process.execPath`, which is the node already
    // running; something under `node_modules/.bin`, which `npm ci` installs; and a tool
    // named in the audit, which CI must provide.
    const provided = new Set(['psql', 'git']);
    const files = execFileSync('git', ['ls-files', 'scripts', 'test'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .filter((f) => f.endsWith('.ts'));

    const unaccounted: string[] = [];
    for (const file of files) {
      const source = readFileSync(join(repoRoot, file), 'utf8');
      for (const match of source.matchAll(/exec(?:File)?Sync\(/g)) {
        const executable = firstArgument(source, match.index + match[0].length);
        if (executable === 'process.execPath') continue;
        if (executable.includes('node_modules')) continue;
        const literal = /^'([^']+)'$/.exec(executable)?.[1];
        if (literal !== undefined && provided.has(literal)) continue;
        unaccounted.push(`${file}: ${executable}`);
      }
    }
    assert.deepEqual(
      unaccounted,
      [],
      `these run a binary that is neither node, installed by npm ci, nor in the audit: ${unaccounted.join('; ')}`,
    );
  });

  test('and the one installed binary it does run comes from a devDependency', () => {
    // `contract.ts` bundles spec/openapi.yaml with redocly, which is a devDependency in
    // package.json and fails loudly rather than skipping if `npm ci` was never run.
    const source = readFileSync(join(repoRoot, 'test/harness/contract.ts'), 'utf8');
    assert.match(source, /node_modules', '\.bin', 'redocly'/);
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      devDependencies: Record<string, string>;
    };
    assert.ok(pkg.devDependencies['@redocly/cli'], 'redocly must be a declared dependency');
  });
});
