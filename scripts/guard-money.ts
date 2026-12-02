#!/usr/bin/env node
/**
 * The money guard.
 *
 * `eslint.config.js` bans `parseFloat`, `Math.round` and `Math.trunc` in the money
 * directories. This catches the rest of `spec/ledger.md` §2.2, which a linter rule
 * cannot express: a decimal literal in a money expression, a `toFixed` on an amount, a
 * `number` where an on-chain amount belongs.
 *
 * It is deliberately a text scan rather than a type-aware analysis. A text scan is
 * occasionally over-eager, and the escape hatch for that is one reviewable comment:
 *
 *     const rate = 0.21; // money-guard:allow display copy, not a computed amount
 *
 * A false positive costs one comment, and a false negative costs a customer money.
 *
 * Usage:  node scripts/guard-money.ts [--all] [path...]
 *   default   scan the money directories (spec/ledger.md §2.2)
 *   --all     also scan src/, scripts/ and test/, for the weaker rules only
 *   path...   scan these files or directories under the strict rules. Used by the
 *             guard's own test, so the guard is itself under test.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

const ROOT = process.cwd();

/**
 * Where no float may appear at all. From `spec/ledger.md` §2.2.
 *
 * An entry may be a directory or a single file. `resolveTargets` refuses a path that
 * does not exist, so a mistyped entry fails the build instead of shrinking what is
 * guarded.
 */
const MONEY_DIRS = [
  'src/ledger',
  'src/payments',
  'src/receipts',
  'src/books',
  'src/compute/metering.ts',
  // Community hosts: the share a host earns, its earnings and its payouts (docs/marketplace.md).
  'src/marketplace',
];

/** Scanned under `--all` for the weaker rules. */
const WIDE_DIRS = ['src', 'scripts', 'test'];

const ALLOW = 'money-guard:allow';

type Finding = { file: string; line: number; rule: string; text: string; why: string };

type Rule = {
  id: string;
  /** `strict` applies only in the money directories. */
  scope: 'strict' | 'wide';
  test: (line: string) => boolean;
  why: string;
};

/*
 * A numeric literal with a fractional part.
 *
 * The lookbehind excludes an identifier (`a1.5`) or a property access without excluding
 * the digits and underscores that make up the number itself. `_` is a word character and
 * money constants in this repository are underscore-separated, so all of these match:
 *
 *     const chargeTotalUc = 2.5;
 *     const amountUc = 5_000_000.5;
 *     const rate_uc_per_hour = 210_000.25;
 *     const exp_uc = 1_000e3;
 */
const DECIMAL_LITERAL = /(?<![\w.$])\d[\d_]*\.\d/;
const EXPONENT_LITERAL = /(?<![\w.$])\d[\d_]*(\.[\d_]+)?e[+-]?\d/i;

const RULES: Rule[] = [
  {
    id: 'decimal-literal',
    scope: 'strict',
    test: (l) => DECIMAL_LITERAL.test(l),
    why: 'a decimal literal in money code — amounts are integer micro-credits (spec/ledger.md §2)',
  },
  {
    id: 'exponent-literal',
    scope: 'strict',
    test: (l) => EXPONENT_LITERAL.test(l),
    why: 'an exponent literal is a float — write the integer out, or use a named constant',
  },
  {
    id: 'to-fixed',
    scope: 'wide',
    test: (l) => /\.toFixed\s*\(/.test(l),
    why: 'toFixed produces a string from a float — format with formatUc (spec/ledger.md §12)',
  },
  {
    id: 'parse-float',
    scope: 'wide',
    test: (l) => /\b(Number\.)?parseFloat\s*\(/.test(l),
    why: 'parseFloat anywhere near money is a defect — parse integers',
  },
  {
    id: 'math-round',
    scope: 'wide',
    test: (l) => /\bMath\.round\s*\(/.test(l),
    why: 'money never rounds: floor() to charge, ceil() to credit (spec/ledger.md §3)',
  },
  {
    id: 'math-trunc',
    scope: 'strict',
    test: (l) => /\bMath\.trunc\s*\(/.test(l),
    why: 'trunc rounds toward zero, which is upward for a negative — use floor',
  },
  {
    id: 'number-cast-of-amount',
    scope: 'wide',
    test: (l) => /\bNumber\s*\(\s*[A-Za-z_$][\w.$]*(?:_uc|Uc|UcPerHour|UcPerUnit)\b/.test(l),
    why: 'casting an amount with Number() hides a type problem — validate with assertUc',
  },
  {
    id: 'float-division-stored',
    scope: 'strict',
    /*
     * The left operand may be a bare numeric literal as well as an identifier:
     *
     *     const fee_uc = 1_000 / 7;
     *     const quote_uc = 500 / 3;
     */
    test: (l) =>
      /(?:_uc|Uc)\s*[:=]\s*[^;]*[A-Za-z_$0-9][\w.$]*\s*\/\s*[A-Za-z_$0-9]/.test(l) &&
      !/(chargeAmount|creditAmount|costAmount|Math\.floor|Math\.ceil)/.test(l),
    why: 'a division assigned to a money field must go through chargeAmount/creditAmount/costAmount',
  },
  {
    id: 'percent-float',
    scope: 'strict',
    test: (l) => /\b(markup|discount|margin|rate)\b[^\n]*[:=]\s*0?\.\d/.test(l),
    why: 'a ratio as a decimal — express it as integer basis points (spec/ledger.md §4.3)',
  },
];

function walk(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, out);
    else if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(entry)) out.push(full);
  }
  return out;
}

/** Strips comments and string bodies, so prose explaining the ban is not a violation. */
function strip(line: string): string {
  const withoutComment = line.replace(/\/\/.*$/, '').replace(/\/\*.*?\*\//g, '');
  return withoutComment
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/`(?:[^`\\]|\\.)*`/g, '``');
}

function scan(files: string[], strict: boolean): Finding[] {
  const findings: Finding[] = [];
  for (const file of files) {
    const lines = readFileSync(file, 'utf8').split('\n');
    let inBlockComment = false;
    lines.forEach((raw, index) => {
      // Skip block comments wholesale: a doc comment that names Math.round in order to
      // forbid it is not a violation of the rule it is documenting.
      const trimmed = raw.trim();
      if (inBlockComment) {
        if (trimmed.includes('*/')) inBlockComment = false;
        return;
      }
      if (trimmed.startsWith('/*')) {
        if (!trimmed.includes('*/')) inBlockComment = true;
        return;
      }
      if (trimmed.startsWith('*') || trimmed.startsWith('//')) return;
      if (raw.includes(ALLOW)) return;

      const code = strip(raw);
      if (code.trim() === '') return;

      for (const rule of RULES) {
        if (rule.scope === 'strict' && !strict) continue;
        if (rule.test(code)) {
          findings.push({
            file: relative(ROOT, file),
            line: index + 1,
            rule: rule.id,
            text: trimmed.slice(0, 120),
            why: rule.why,
          });
        }
      }
    });
  }
  return findings;
}

/**
 * Every scannable file under each target, where a target may be a file or a directory.
 *
 * `statSync` is deliberately not wrapped: a configured path that does not exist must
 * crash the guard. `walk` answers a directory it cannot read with an empty list, so
 * without this a mistyped entry in `MONEY_DIRS` would be reported as clean without a
 * line being read. Both the configured list and command-line paths come through here.
 */
function resolveTargets(args: string[]): string[] {
  const files: string[] = [];
  for (const arg of args) {
    const full = isAbsolute(arg) ? arg : join(ROOT, arg);
    const stat = statSync(full);
    if (stat.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

function main(): number {
  const args = process.argv.slice(2);
  const all = args.includes('--all');
  const explicit = args.filter((a) => !a.startsWith('--'));

  if (explicit.length > 0) {
    const findings = scan(resolveTargets(explicit), true);
    return report(findings, explicit.length, explicit.join(', '));
  }

  const moneyFiles = resolveTargets(MONEY_DIRS);
  const wideFiles = all
    ? resolveTargets(WIDE_DIRS).filter(
        (f) => !moneyFiles.includes(f) && !f.includes(`${sep}fixtures${sep}`),
      )
    : [];

  const findings = [...scan(moneyFiles, true), ...scan(wideFiles, false)];
  return report(findings, moneyFiles.length + wideFiles.length, all ? 'the repository' : 'the money directories');
}

function report(findings: Finding[], scanned: number, where: string): number {
  if (findings.length === 0) {
    console.log(
      scanned === 0
        ? `money guard: nothing to scan in ${where}`
        : `money guard: ${scanned} file(s) clean in ${where}`,
    );
    return 0;
  }

  console.error(`money guard: ${findings.length} violation(s) of spec/ledger.md §2.2\n`);
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line}  [${f.rule}]`);
    console.error(`    ${f.text}`);
    console.error(`    ${f.why}\n`);
  }
  console.error(
    `If one of these is genuinely not a money value, say so on the line:\n` +
      `    // ${ALLOW} <reason>\n` +
      `That comment is reviewable. Removing the guard is not.`,
  );
  return 1;
}

process.exit(main());
