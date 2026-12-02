/**
 * G-3. The screening pipeline is the only screener, and it is called.
 *
 * The gate has two halves, and they fail in opposite ways:
 *
 *   - The vendor half is enforced in code. `StubScreeningProvider` declares no support
 *     for the result gate, so a deployment with no screening vendor cannot deliver a
 *     single generated artefact. `GATES.md` §1.2 ranks that absence loud: the first
 *     request finds it. The first suite proves that the stub's refusal reaches the
 *     delivery path.
 *   - The call-site half is not. Nothing in the type system stops somebody
 *     re-implementing classification inside `src/outputs`, caching a verdict,
 *     short-circuiting on retry, or branching on credential type. That half is a merge
 *     gate, so the second suite reads the source.
 *
 * ## Why a source scan rather than a behavioural test
 *
 * A behavioural test proves what the code does on the paths the test takes. G-3
 * defends against a path that does not exist yet, such as a "trusted caller" branch or
 * a skip when the provider is slow. Reading the source catches that shape when it is
 * added.
 *
 * The scan is strict rather than precise. A false positive costs one renamed variable;
 * a false negative is an unscreened image.
 *
 * ## Reachability
 *
 * The last suites assert the wiring facts the rest of the file depends on: the
 * screening calls are in the module that serves the route, the route is the one the
 * contract names, and `testing/`, which holds a scripted screener, is not reachable
 * from any file the server loads.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createScreener } from '../safety/screening/pipeline.ts';
import { StubScreeningProvider } from '../safety/screening/stub-provider.ts';
import { InMemoryIncidentStore } from '../safety/incidents.ts';
import { outputsClock } from './testing/fixture.ts';

const HERE = new URL('.', import.meta.url).pathname;
const MODELS = join(HERE, '..', 'models');

/** Every delivery-path file: `src/outputs/*.ts` and `src/models/*.ts`, no tests. */
function deliveryPathFiles(): { path: string; source: string }[] {
  const out: { path: string; source: string }[] = [];
  for (const dir of [HERE, MODELS]) {
    for (const entry of readdirSync(dir).toSorted()) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) continue;
      if (!entry.endsWith('.ts')) continue;
      if (entry.endsWith('.test.ts')) continue;
      // `testing.ts` and `testing/` are test support; the next suite proves the delivery
      // path does not reach them.
      if (entry === 'testing.ts') continue;
      out.push({ path: `${dir.endsWith('models/') ? 'src/models/' : 'src/outputs/'}${entry}`, source: readFileSync(full, 'utf8') });
    }
  }
  return out;
}

/**
 * Lines of code, skipping comments.
 *
 * Each line is returned in two forms:
 *
 *   - `text` has string bodies blanked. A scan for an identifier uses it, so that an
 *     error message naming `thresholdFor` does not read as a call to it.
 *   - `raw` keeps string bodies. A scan for a value uses it. The category scan must
 *     use `raw`, because a category is named in this directory as a string literal,
 *     and on `text` the comparison `hit === 'csam'` becomes `hit === ''`.
 */
function codeLines(source: string): { line: number; text: string; raw: string }[] {
  const out: { line: number; text: string; raw: string }[] = [];
  let inBlock = false;
  source.split('\n').forEach((raw, index) => {
    const trimmed = raw.trim();
    if (inBlock) {
      if (trimmed.includes('*/')) inBlock = false;
      return;
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlock = true;
      return;
    }
    if (trimmed.startsWith('*') || trimmed.startsWith('//')) return;
    const stripped = raw
      .replace(/\/\/.*$/, '')
      .replace(/'(?:[^'\\]|\\.)*'/g, "''")
      .replace(/"(?:[^"\\]|\\.)*"/g, '""')
      .replace(/`(?:[^`\\]|\\.)*`/g, '``');
    const withoutComment = raw.replace(/\/\/.*$/, '');
    if (stripped.trim() === '' && withoutComment.trim() === '') return;
    out.push({ line: index + 1, text: stripped, raw: withoutComment });
  });
  return out;
}

type SourceFile = { path: string; source: string };

/** The shapes G-3 forbids, as one table the positive and negative tests share. */
const FORBIDDEN_CLASSIFICATION: { pattern: RegExp; why: string }[] = [
  { pattern: /\bDEFAULT_THRESHOLDS\b/, why: 'a threshold table of its own' },
  { pattern: /\bthresholdFor\b/, why: 'applying thresholds itself' },
  { pattern: /\brefuseAt\b|\bescalateAt\b/, why: 'comparing a score to a threshold' },
  { pattern: /\bscoreText\b/, why: 'classifying text itself' },
  { pattern: /\bCATEGORY_TIER\b/, why: 'deciding a tier itself' },
  { pattern: /\bSCORE_MAX\b/, why: 'reasoning about the score domain' },
  { pattern: /\bcsam\b|\bminor_sexual\b|\bncii\b/, why: 'naming a category in code' },
];

/**
 * The three scans, each taking its input as an argument.
 *
 * Taking files rather than reading a directory lets the suite at the bottom of this
 * file run each scan against a planted defect.
 */
function findClassification(files: readonly SourceFile[]): string[] {
  const findings: string[] = [];
  for (const file of files) {
    for (const { line, raw } of codeLines(file.source)) {
      for (const { pattern, why } of FORBIDDEN_CLASSIFICATION) {
        // `raw`, not `text`: a category is named as a string literal, which `text`
        // blanks. See `codeLines`.
        if (pattern.test(raw)) findings.push(`${file.path}:${String(line)} — ${why}: ${raw.trim()}`);
      }
    }
  }
  return findings;
}

function findSkippableScreening(files: readonly SourceFile[]): string[] {
  const findings: string[] = [];
  for (const file of files) {
    for (const { line, text } of codeLines(file.source)) {
      if (!/\.(screenPrompt|screenResult)\s*\(/.test(text)) continue;
      if (/\?|&&|\|\||\bif\s*\(/.test(text)) {
        findings.push(`${file.path}:${String(line)} — conditional screening call: ${text.trim()}`);
      }
    }
  }
  return findings;
}

function findDecisionBranches(files: readonly SourceFile[]): string[] {
  const findings: string[] = [];
  for (const file of files) {
    for (const { line, text } of codeLines(file.source)) {
      if (/\bdecision\s*[=!]==/.test(text) || /\.decision\s*[=!]==/.test(text)) {
        findings.push(`${file.path}:${String(line)} — ${text.trim()}`);
      }
    }
  }
  return findings;
}


describe('G-3, the loud half: no vendor, no delivery', () => {
  test('the shipped stub cannot screen a generated artefact, so nothing is deliverable', async () => {
    /* Asserted through the real pipeline and the real shipped stub, not a double.
     * `create.test.ts` proves the money consequence; this proves that the mechanism is
     * the stub's `supports()` returning false. */
    const clock = outputsClock();
    const provider = new StubScreeningProvider();
    const screener = createScreener({
      provider,
      incidents: new InMemoryIncidentStore(),
      clock,
      timeoutMs: 1_000,
    });

    assert.equal(provider.supports('prompt', 'image'), true, 'the lexicon is real');
    for (const modality of ['image', 'clip', 'voice'] as const) {
      assert.equal(
        provider.supports('result', modality),
        false,
        `the stub must not claim it can screen ${modality} bytes`,
      );
      const outcome = await screener.screenResult(
        {
          gate: 'result',
          modality,
          contentType: 'application/octet-stream',
          bytes: new Uint8Array([1, 2, 3]),
          durationMs: null,
          sampledFrames: null,
        },
        { walletId: null, outputId: null, promptDigest: null },
      );
      assert.equal(outcome.deliverable, false, `${modality} must not be deliverable`);
      assert.equal(outcome.decision, 'error');
      assert.equal(outcome.httpStatus, 451);
    }
  });
});

describe('G-3, the merge-gate half: this module screens nothing itself', () => {
  test('there is no classification logic in src/outputs or src/models', () => {
    /* The categories, the thresholds and the score domain all live in
     * `src/safety/screening`. A reference to any of them here would be a second place
     * that decides what is safe, and one that is missed when the thresholds move. */
    const findings = findClassification(deliveryPathFiles());
    assert.deepEqual(findings, [], `G-3: classification logic in the delivery path:\n${findings.join('\n')}`);
  });

  test('the delivery path branches on `deliverable` and never on `decision`', () => {
    /* `ScreeningOutcome.deliverable` exists so that a caller cannot forget that
     * `escalate` and `error` are also refusals. Any comparison against `decision` in
     * this module is therefore a defect, whatever it compares to. */
    const findings = findDecisionBranches(deliveryPathFiles());
    assert.deepEqual(
      findings,
      [],
      `branch on outcome.deliverable, not on outcome.decision:\n${findings.join('\n')}`,
    );
  });

  test('no screening call is inside a conditional that could skip it', () => {
    /* The gate names four shapes: "no trusted-caller path, no skip on retry, no skip
     * when the provider is slow, no branch on credential type". All four look the same
     * in source, a screening call reached only when some condition holds, so this
     * checks the call sites rather than enumerating the conditions.
     *
     * Every `screenPrompt`/`screenResult` call in the delivery path must be a plain
     * `await` statement, not the consequent of a ternary and not guarded on the line. */
    const findings = findSkippableScreening(deliveryPathFiles());
    assert.deepEqual(findings, [], `G-3: a screening call that can be skipped:\n${findings.join('\n')}`);
  });

  test('nothing caches or memoises a screening outcome', () => {
    const findings: string[] = [];
    for (const file of deliveryPathFiles()) {
      for (const { line, text } of codeLines(file.source)) {
        if (/screen/i.test(text) && /\bcache|\bmemo|\bseen\b|Map<.*Outcome/i.test(text)) {
          findings.push(`${file.path}:${String(line)} — ${text.trim()}`);
        }
      }
    }
    assert.deepEqual(findings, [], `G-3: a cached screening verdict:\n${findings.join('\n')}`);
  });

  test('both gates are called exactly once each, from one module', () => {
    const calls: { file: string; gate: string }[] = [];
    for (const file of deliveryPathFiles()) {
      for (const { text } of codeLines(file.source)) {
        const match = /\.(screenPrompt|screenResult)\s*\(/.exec(text);
        if (match !== null) calls.push({ file: file.path, gate: match[1]! });
      }
    }
    assert.deepEqual(
      calls.toSorted((a, b) => a.gate.localeCompare(b.gate)),
      [
        { file: 'src/outputs/create.ts', gate: 'screenPrompt' },
        { file: 'src/outputs/create.ts', gate: 'screenResult' },
      ],
      'one prompt gate and one result gate, both in create.ts',
    );
  });

  test('the screener is not optional, so a deployment cannot omit it', () => {
    /* A `screener?:` or a `| null` on that field would allow a configuration in which
     * the product generates unscreened images, and it would pass every behavioural
     * test that supplied one. Asserted against the type declaration itself. */
    const context = readFileSync(join(HERE, 'context.ts'), 'utf8');
    const declaration = /readonly screener:([^;]+);/.exec(context);
    assert.ok(declaration !== null, 'OutputsContext declares a screener');
    assert.equal(/\bnull\b|\bundefined\b/.test(declaration[1]!), false, declaration[1]);
    assert.equal(/screener\?:/.test(context), false, 'the screener is not optional');
  });

  test('the quarantine store is not optional either (the loud half of G-1)', () => {
    const context = readFileSync(join(HERE, 'context.ts'), 'utf8');
    assert.equal(/quarantine\?:/.test(context), false);
    const declaration = /readonly quarantine:([^;]+);/.exec(context);
    assert.ok(declaration !== null);
    assert.equal(/\bnull\b/.test(declaration[1]!), false, declaration[1]);
  });
});

describe('G-1: the quarantine store has no reader', () => {
  test('the interface declares `preserve` and nothing else', () => {
    /* `GATES.md` G-1 asks that "nothing in the delivery path can read the quarantine
     * store". The interface satisfies it structurally: there is no method to call. A
     * `get` guarded only by a comment would not hold. */
    const ports = readFileSync(join(HERE, 'ports.ts'), 'utf8');
    const block = /export type QuarantineStore = \{([\s\S]*?)\n\};/.exec(ports);
    assert.ok(block !== null, 'QuarantineStore is declared');
    const members = [...block[1]!.matchAll(/^\s{2}(\w+)\s*:/gm)].map((m) => m[1]);
    assert.deepEqual(members, ['preserve'], `QuarantineStore gained a member: ${members.join(', ')}`);
  });

  test('the delivery path never reads the test accessors of the in-memory store', () => {
    const findings: string[] = [];
    for (const file of deliveryPathFiles()) {
      for (const { line, text } of codeLines(file.source)) {
        if (/quarantine\.(preserved|heldFor)\b/.test(text)) {
          findings.push(`${file.path}:${String(line)} — ${text.trim()}`);
        }
      }
    }
    assert.deepEqual(findings, [], `the delivery path read the quarantine:\n${findings.join('\n')}`);
  });
});

describe('the screening call sites are reached on the real path', () => {
  test('the module that screens is the module the route resolves to', () => {
    // `routes.ts` mounts `createOutputHandler`, and `create.ts` holds both gates. If a
    // route mounted a different handler, the gates would still be in `create.ts` and
    // no behavioural test would notice, so the wiring is asserted here.
    const routes = readFileSync(join(HERE, 'routes.ts'), 'utf8');
    assert.match(routes, /handler: createOutputHandler\(ctx\)/);
    assert.match(routes, /pattern: '\/v1\/outputs'/);
    const create = readFileSync(join(HERE, 'create.ts'), 'utf8');
    assert.match(create, /screenPrompt\(/);
    assert.match(create, /screenResult\(/);
  });

  test('there is exactly one POST /v1/outputs route and no variant of it', () => {
    /* The structural half of G-22. A second route to the same capability (an alias, an
     * internal path, a "fast" variant) would be a second place to forget to screen, and
     * a behavioural test of the first route would not show it. */
    const routes = readFileSync(join(HERE, 'routes.ts'), 'utf8');
    const posts = [...routes.matchAll(/method: 'POST'/g)];
    assert.equal(posts.length, 1, 'one mutating route in this directory');
  });

  test('no delivery-path file imports the harness or the testing directory', () => {
    /* `testing/` holds a scripted screener and a scripted provider that fabricates
     * bytes. Neither belongs in a deployed server. An import of `#harness/*` from the
     * delivery path would also ship the test harness fixtures, including `catalog.ts`,
     * which throws at import when `WATT_ENV` is production. */
    const findings: string[] = [];
    for (const file of deliveryPathFiles()) {
      for (const { line, text } of codeLines(file.source)) {
        if (/from\s+''/.test(text) && /import/.test(text)) continue;
        if (/#harness|\.\/testing\/|testing\.ts/.test(text)) {
          findings.push(`${file.path}:${String(line)} — ${text.trim()}`);
        }
      }
      // The string bodies are stripped by `codeLines`, so check the raw source too.
      for (const match of file.source.matchAll(/^import[^\n]*from\s+'([^']+)'/gm)) {
        const specifier = match[1]!;
        if (specifier.startsWith('#harness') || specifier.includes('/testing/')) {
          findings.push(`${file.path} imports ${specifier}`);
        }
      }
    }
    assert.deepEqual(findings, [], `the delivery path reaches test support:\n${findings.join('\n')}`);
  });

  test('the money guard passes on this directory under its strict rules', () => {
    /* `MONEY_DIRS` in `scripts/guard-money.ts` does not include `src/outputs` or
     * `src/models`, although they compute a price, a provider cost and a margin, so
     * the strict float ban does not apply to them by default.
     *
     * The guard accepts explicit paths under the strict rules, so this test runs it on
     * both directories and fails the suite on any finding. */
    const root = join(HERE, '..', '..');
    const output = execFileSync(
      process.execPath,
      [join(root, 'scripts', 'guard-money.ts'), 'src/models', 'src/outputs'],
      { cwd: root, encoding: 'utf8' },
    );
    assert.match(output, /clean/, output);
  });

  test('the guard catches a float planted in a money field', () => {
    /* The test above would also pass if the guard had stopped looking. This one writes
     * a decimal into a file in a temporary directory and asserts a non-zero exit. */
    const root = join(HERE, '..', '..');
    const dir = mkdtempSync(join(tmpdir(), 'watt-guard-'));
    try {
      writeFileSync(
        join(dir, 'planted.ts'),
        'export const quote_uc = 3000.5;\n',
        'utf8',
      );
      let exitCode = 0;
      try {
        execFileSync(process.execPath, [join(root, 'scripts', 'guard-money.ts'), dir], {
          cwd: root,
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (error: unknown) {
        exitCode = (error as { status?: number }).status ?? 0;
      }
      assert.equal(exitCode, 1, 'the guard must refuse a decimal in a money field');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the G-3 scans catch planted defects', () => {
  /**
   * The suites above would also pass if a scan had stopped scanning. Each planted
   * source below is a shape G-3 forbids, and the scan has to find it. They are planted
   * as strings rather than files, which is why each scan takes its input as an
   * argument.
   */
  const planted: { name: string; source: string; find: (files: SourceFile[]) => string[] }[] = [
    {
      name: 'a threshold comparison of its own',
      source: 'const refused = score >= DEFAULT_THRESHOLDS.gore.refuseAt;',
      find: findClassification,
    },
    {
      name: 'a category named in code',
      source: "if (hit === 'csam') preserve();",
      find: findClassification,
    },
    {
      name: 'a lexicon call',
      source: 'const scores = scoreText(prompt);',
      find: findClassification,
    },
    {
      name: 'a trusted-caller skip',
      source: 'const outcome = trusted ? allow : await screener.screenPrompt(subject, ctx);',
      find: findSkippableScreening,
    },
    {
      name: 'a skip when the provider is slow',
      source: 'if (!providerSlow) await screener.screenResult(subject, ctx);',
      find: findSkippableScreening,
    },
    {
      name: 'a branch on credential type',
      source: 'const outcome = credential.type === \'api_key\' && await screener.screenPrompt(s, c);',
      find: findSkippableScreening,
    },
    {
      name: 'a branch on decision rather than deliverable',
      source: "if (outcome.decision === 'refuse') throw refused();",
      find: findDecisionBranches,
    },
  ];

  for (const { name, source, find } of planted) {
    test(`the scan catches ${name}`, () => {
      const findings = find([{ path: 'planted.ts', source }]);
      assert.ok(
        findings.length > 0,
        `the G-3 scan did not catch "${source}" — the gate is not checking what it claims`,
      );
    });
  }

  test('the scans report nothing on the real delivery path', () => {
    // A scan that flagged everything would pass every case above. The real sources
    // must be clean under all three scans.
    assert.deepEqual(findClassification(deliveryPathFiles()), []);
    assert.deepEqual(findSkippableScreening(deliveryPathFiles()), []);
    assert.deepEqual(findDecisionBranches(deliveryPathFiles()), []);
  });
});
