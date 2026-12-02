/**
 * The three locks on the placeholder seed catalog.
 *
 * Its provider costs are placeholders: every machine class sits at exactly 4300 basis
 * points over cost. That is correct for a fixture and wrong anywhere else, because the
 * public books publish margin on a page whose claim is that the numbers are checkable.
 *
 * So it is enforced in three places, and this file tests each one:
 *
 *   1. `scripts/guard-placeholder.ts --release` exits non-zero while the data is synthetic.
 *   2. `test/harness/catalog.ts` throws at import when `WATT_ENV` is production or staging.
 *   3. `scripts/seed-dev.ts` refuses to emit SQL there.
 *
 * The last test in this file checks that the guard measures the data, not the flag: it
 * cannot be silenced by editing the marker it reads.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { catalog, placeholderNotice } from './catalog.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function run(
  script: string,
  args: string[] = [],
  env: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [script, ...args], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (error: unknown) {
    const e = error as { status?: number; stdout?: string; stderr?: string };
    return { status: e.status ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

describe('the fixture admits what it is', () => {
  test('declares itself a placeholder, machine-readably', () => {
    const notice = placeholderNotice();
    assert.ok(notice, 'the fixture no longer declares itself a placeholder');
    assert.equal(notice.is_placeholder, true);
    assert.ok((notice.reason ?? []).join(' ').includes('invented'));
    assert.match(notice.blocking_decision ?? '', /Measured costs/);
  });

  /**
   * The notice names what is measured and what is not, and both halves are checked.
   *
   * The machine costs are invented and differ by class on purpose, so that choosing the
   * cheapest offer has something to decide. The test holds them distinct.
   */
  test('the machine costs it claims are measured really do vary', () => {
    const markups = catalog.machine_classes.map(
      (m) => Math.floor(((m.rate_uc_per_hour - m.provider_cost_uc_per_hour) * 10_000) / m.provider_cost_uc_per_hour),
    );
    assert.equal(
      new Set(markups).size,
      markups.length,
      'two machine classes share a markup exactly, which measured costs do not do',
    );
    /* Three classes are sold under cost on purpose, and the fixture names them in
     * `_loss_leaders`. The rule is that every class that loses says so, and every class
     * that says so really does lose, so a stale declaration is caught. */
    const declared = (catalog as unknown as { _loss_leaders?: { classes?: Record<string, string> } })
      ._loss_leaders?.classes ?? {};
    for (const m of catalog.machine_classes) {
      const losing = m.rate_uc_per_hour <= m.provider_cost_uc_per_hour;
      if (losing) {
        assert.ok(
          declared[m.slug] !== undefined,
          `${m.slug} is listed at or below what it costs us and is not declared in _loss_leaders`,
        );
      }
    }
    for (const slug of Object.keys(declared)) {
      const m = catalog.machine_classes.find((candidate) => candidate.slug === slug);
      assert.ok(m, `_loss_leaders names ${slug}, which is not a machine class`);
      assert.ok(
        m.rate_uc_per_hour <= m.provider_cost_uc_per_hour,
        `${slug} is declared a loss leader and is priced above cost; the declaration is stale`,
      );
    }
  });

  test('the model costs it admits are invented really are uniform', () => {
    const markups = catalog.models.map(
      (m) => Math.floor(((m.price_uc_per_unit - m.provider_cost_uc_per_unit) * 10_000) / m.provider_cost_uc_per_unit),
    );
    const spread = Math.max(...markups) - Math.min(...markups);
    assert.ok(spread <= 10, `the notice says the models are invented; their spread is ${spread} bps`);
  });
});

describe('lock 1 — the release guard', () => {
  test('reports but permits an ordinary run, because development needs the fixture', () => {
    const result = run('scripts/guard-placeholder.ts');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /invented data/);
    assert.match(result.stdout, /uniform markup across every model/);
  });

  test('refuses a release', () => {
    const result = run('scripts/guard-placeholder.ts', ['--release']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /REFUSING THIS RELEASE/);
  });

  test('refuses when WATT_ENV says production, even without the flag', () => {
    for (const environment of ['production', 'prod', 'staging']) {
      const result = run('scripts/guard-placeholder.ts', [], { WATT_ENV: environment });
      assert.equal(result.status, 1, `${environment} was permitted`);
      assert.match(result.stderr, /REFUSING THIS RELEASE/);
    }
  });

  test('says what would make it pass', () => {
    const result = run('scripts/guard-placeholder.ts', ['--release']);
    assert.match(result.stderr, /replace provider_cost_uc_per_hour/);
    assert.match(result.stderr, /deleting the\n {2}block on its own changes nothing/);
  });
});

describe('lock 2 — the fixture cannot be imported in production', () => {
  /** Imports the catalog in a child process under a given WATT_ENV. */
  function importUnder(environment: string): string | null {
    try {
      execFileSync(
        process.execPath,
        ['--input-type=module', '-e', "await import('./test/harness/catalog.ts')"],
        {
          cwd: repoRoot,
          encoding: 'utf8',
          env: { ...process.env, WATT_ENV: environment },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      return null;
    } catch (error: unknown) {
      return (error as { stderr?: string }).stderr ?? '';
    }
  }

  test('importing the catalog throws there, by name', () => {
    for (const environment of ['production', 'prod', 'staging']) {
      const stderr = importUnder(environment);
      assert.ok(stderr !== null, `${environment} permitted the import`);
      assert.match(stderr, /PlaceholderCatalogRefused/);
      assert.match(stderr, /very provider cost/);
    }
  });

  test('and loads normally everywhere else', () => {
    /* Counted from the file rather than written down, so adding a class is not a
     * failure of this lock. What is under test is that the import succeeds. */
    const expected = String(
      (JSON.parse(readFileSync(join(repoRoot, 'test/harness/fixtures/catalog.json'), 'utf8')) as {
        machine_classes: unknown[];
      }).machine_classes.length,
    );
    for (const environment of ['', 'test', 'development', 'dev', 'ci']) {
      const out = execFileSync(
        process.execPath,
        ['--input-type=module', '-e', "const c = await import('./test/harness/catalog.ts'); console.log(c.catalog.machine_classes.length)"],
        { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, WATT_ENV: environment } },
      );
      assert.equal(out.trim(), expected, `${environment || '(unset)'} refused the import`);
    }
  });
});

describe('lock 3 — the seeder', () => {
  test('refuses in production, with a sentence rather than a stack trace', () => {
    const result = run('scripts/seed-dev.ts', [], { WATT_ENV: 'production' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refusing to run with WATT_ENV="production"/);
    assert.doesNotMatch(result.stderr, /at ModuleJob|at async/, 'a stack trace is not an explanation');
  });

  test('still emits SQL in development, with the banner in the output', () => {
    const result = run('scripts/seed-dev.ts');
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /EVERY PROVIDER COST BELOW IS INVENTED/);
    assert.match(result.stdout, /BEGIN;/);
    assert.match(result.stdout, /INSERT INTO machine_classes/);
  });

  test('the banner is in the SQL itself, so it survives being piped to a file', () => {
    const result = run('scripts/seed-dev.ts');
    const firstTwentyLines = result.stdout.split('\n').slice(0, 20).join('\n');
    assert.match(firstTwentyLines, /INVENTED/, 'the warning must be at the top, not buried');
  });
});

describe('a fabricated record is refused, always and not only on release', () => {
  test('the fixture holds no full-length hash outside a specimen_ key', () => {
    const result = run('scripts/guard-placeholder.ts');
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /fabricated record/);
  });

  test('a specimen names itself, and says what it is not', () => {
    const specimens = Object.entries(catalog.published_examples as unknown as Record<string, unknown>)
      .filter(([key]) => key.startsWith('specimen_'));
    assert.ok(specimens.length >= 3, `only ${specimens.length} specimen blocks`);
    for (const [key, value] of specimens) {
      const block = value as Record<string, unknown>;
      assert.ok('_not_a_record' in block, `${key} does not say it is not a record`);
      // One convention, so a reader scanning the fixture sees the same sentence every
      // time.
      const text = JSON.stringify(block['_not_a_record']);
      assert.match(text, /^\[?"NOT A RECORD\./, `${key} does not lead with the convention`);
    }
  });

  test('every hash a specimen shows is truncated, so nothing implies a resolvable link', () => {
    const specimens = JSON.stringify(
      Object.fromEntries(
        Object.entries(catalog.published_examples as unknown as Record<string, unknown>).filter(
          ([key]) => key.startsWith('specimen_'),
        ),
      ),
    );
    // A truncated hash is typography; a full one is a claim.
    assert.match(specimens, /0x4f…c1/, 'the specimens should show a truncated hash');
    assert.doesNotMatch(specimens, /0x[0-9a-fA-F]{40,}/, 'and never a full-length one');
  });

  test('the buyback specimen is empty and says why it must stay that way', () => {
    const buybacks = (catalog.published_examples as unknown as Record<string, { rows?: unknown[]; _not_a_record?: unknown }>)[
      'specimen_buybacks'
    ];
    assert.ok(buybacks);
    assert.deepEqual(buybacks.rows, [], 'there is no honest specimen of a financial record');
    assert.match(JSON.stringify(buybacks._not_a_record), /until the token is live/i);
  });

  test('injecting a buyback transaction hash fails the guard', () => {
    const dir = mkdtempSync(join(tmpdir(), 'watt-fabricated-'));
    const fixtures = join(dir, 'test', 'harness', 'fixtures');
    mkdirSync(fixtures, { recursive: true });
    const original = JSON.parse(
      readFileSync(join(repoRoot, 'test/harness/fixtures/catalog.json'), 'utf8'),
    ) as Record<string, Record<string, unknown>>;
    // A financial record carrying a proof link, on the page whose argument is that proof
    // resolves.
    original['published_examples']!['buyback_tx_hash'] = `0x${'ab'.repeat(32)}`;
    writeFileSync(join(fixtures, 'catalog.json'), JSON.stringify(original, null, 2));

    try {
      execFileSync(process.execPath, [join(repoRoot, 'scripts/guard-placeholder.ts')], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.fail('the guard accepted a fabricated transaction hash');
    } catch (error: unknown) {
      const e = error as { status?: number; stderr?: string };
      assert.equal(e.status, 1);
      assert.match(e.stderr ?? '', /fabricated record/);
      assert.match(e.stderr ?? '', /buyback_tx_hash/);
      assert.match(e.stderr ?? '', /TRUNCATED hash as typography/);
    }
  });

  test('the same hash under a specimen_ key is permitted, because it declares itself', () => {
    const dir = mkdtempSync(join(tmpdir(), 'watt-specimen-'));
    const fixtures = join(dir, 'test', 'harness', 'fixtures');
    mkdirSync(fixtures, { recursive: true });
    const original = JSON.parse(
      readFileSync(join(repoRoot, 'test/harness/fixtures/catalog.json'), 'utf8'),
    ) as Record<string, Record<string, unknown>>;
    original['published_examples']!['specimen_full_hash'] = `0x${'ab'.repeat(32)}`;
    writeFileSync(join(fixtures, 'catalog.json'), JSON.stringify(original, null, 2));

    const stdout = execFileSync(process.execPath, [join(repoRoot, 'scripts/guard-placeholder.ts')], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.doesNotMatch(stdout, /fabricated record/);
  });
});

describe('the guard measures the data, not the flag', () => {
  /**
   * Deleting `_placeholder` must not silence the guard, and replacing the numbers must.
   */
  function guardAgainst(mutate: (c: Record<string, unknown>) => void): { status: number; output: string } {
    const dir = mkdtempSync(join(tmpdir(), 'watt-placeholder-'));
    try {
      const fixtures = join(dir, 'test', 'harness', 'fixtures');
      mkdirSync(fixtures, { recursive: true });
      const original = JSON.parse(
        readFileSync(join(repoRoot, 'test/harness/fixtures/catalog.json'), 'utf8'),
      ) as Record<string, unknown>;
      mutate(original);
      writeFileSync(join(fixtures, 'catalog.json'), JSON.stringify(original, null, 2));
      try {
        const stdout = execFileSync(
          process.execPath,
          [join(repoRoot, 'scripts/guard-placeholder.ts'), '--release'],
          { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
        return { status: 0, output: stdout };
      } catch (error: unknown) {
        const e = error as { status?: number; stdout?: string; stderr?: string };
        return { status: e.status ?? -1, output: `${e.stdout ?? ''}${e.stderr ?? ''}` };
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /**
   * A price below its cost is a loss on every sale, so the guard reports it. Without
   * this check a model priced at 3,000 uc against a 9,000 uc cost would be listed and
   * sold, and the negative margin published without comment.
   */
  test('a model priced below its provider cost fails the guard', () => {
    const result = guardAgainst((c) => {
      const models = c['models'] as Array<Record<string, number>>;
      models[0]!['provider_cost_uc_per_unit'] = models[0]!['price_uc_per_unit']! * 3;
    });
    assert.equal(result.status, 1, 'a model that loses money on every sale was permitted');
    assert.match(result.output, /Every unit sold loses money/);
  });

  test('a machine class whose rate does not cover its cost fails the guard', () => {
    const result = guardAgainst((c) => {
      const classes = c['machine_classes'] as Array<Record<string, number>>;
      classes[0]!['provider_cost_uc_per_hour'] = classes[0]!['rate_uc_per_hour']!;
    });
    assert.equal(result.status, 1, 'selling an hour at cost was permitted');
    assert.match(result.output, /Every hour sold loses money/);
  });

  test('deleting the _placeholder block does not silence it', () => {
    const result = guardAgainst((c) => {
      delete c['_placeholder'];
    });
    assert.equal(result.status, 1, 'the guard was silenced by deleting the flag');
    assert.match(result.output, /uniform markup across every model/);
  });

  test('varying the provider costs is what makes it pass', () => {
    const result = guardAgainst((c) => {
      delete c['_placeholder'];
      // Plausible per-card variation, as measured figures would have.
      // Cycled rather than one per class, so the catalog can grow without this list.
      const spreads = [3780, 4120, 4615, 3990, 5240, 4470];
      (c['machine_classes'] as Array<Record<string, number>>).forEach((m, i) => {
        m['provider_cost_uc_per_hour'] = Math.floor(
          (m['rate_uc_per_hour']! * 10_000) / (10_000 + spreads[i % spreads.length]!),
        );
      });
      (c['models'] as Array<Record<string, number>>).forEach((m, i) => {
        m['provider_cost_uc_per_unit'] = Math.floor((m['price_uc_per_unit']! * 10_000) / (10_000 + 2100 + i * 900));
      });
    });
    assert.equal(result.status, 0, result.output);
    assert.match(result.output, /looks measured/);
  });

  test('a bookkeeping figure put back into published_examples is refused', () => {
    // No figure in published_examples may claim business that happened, whatever its key
    // is called: the guard reads what a figure claims, not its name.
    const result = guardAgainst((c) => {
      const examples = c['published_examples'] as Record<string, unknown>;
      examples['last_24h'] = { collected_uc: 18_402_170_000, margin_basis_points: 3910 };
    });
    assert.equal(result.status, 1, 'the books came back and the guard let them');
    assert.match(result.output, /business that happened/);
    assert.match(result.output, /collected_uc/);
    assert.match(result.output, /ledger_postings/, 'and says where the public books must get it instead');
  });

  test('and a specimen carrying money is not mistaken for one', () => {
    // The fixture as it stands must not trip that rule. A specimen receipt has an amount
    // on it; what makes a figure forbidden is claiming to be the books, not being money.
    const result = guardAgainst(() => {});
    assert.equal(/business that happened/.test(result.output), false, result.output);
  });

  test('a provider cost of zero is caught, not read as infinite margin', () => {
    const result = guardAgainst((c) => {
      delete c['_placeholder'];
      (c['machine_classes'] as Array<Record<string, number>>)[0]!['provider_cost_uc_per_hour'] = 0;
    });
    assert.equal(result.status, 1);
    assert.match(result.output, /provider cost is zero/);
  });
});
