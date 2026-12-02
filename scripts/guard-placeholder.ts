#!/usr/bin/env node
/**
 * Refuses a release while the seed catalog's provider costs are placeholders.
 *
 * `test/harness/fixtures/catalog.json` is a fixture, and its provider costs are not
 * measured: every machine class sits at exactly 4300 basis points over cost. That is
 * correct for a fixture and wrong for anything else, because the public books publish
 * margin on a page whose claim is that the numbers are checkable.
 *
 *     node scripts/guard-placeholder.ts             report, exit 0
 *     node scripts/guard-placeholder.ts --release   exit 1 while the data is synthetic
 *
 * It also fails without `--release` when `WATT_ENV` is `production` or `staging`, so a
 * deploy that forgets the flag still trips it.
 *
 * It measures the data, not the `_placeholder` flag. Deleting that block does not
 * silence the guard; replacing the numbers does.
 *
 * ## It also refuses fabricated records
 *
 * An illustrative specimen of a product artifact is fine; a fabricated record presented
 * as something that happened is not. A specimen receipt may show a truncated hash as
 * typography. It may not link, and it may not carry a tick implying a verification that
 * never ran.
 *
 * So this guard fails, always and not only on release, when a full-length hash or
 * address appears in the fixture outside a `specimen_`-prefixed key. A full-length hash
 * looks resolvable.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const CATALOG = join(process.cwd(), 'test', 'harness', 'fixtures', 'catalog.json');

/** Markups within this many basis points of each other count as identical. */
const UNIFORMITY_TOLERANCE_BPS = 2;

type Catalog = {
  _placeholder?: { is_placeholder?: boolean; blocking_decision?: string };
  /**
   * Classes knowingly sold below cost, each with the figure that makes it a decision.
   *
   * The check below refuses a rate that does not cover its cost, which is how a mistyped
   * price is caught. An owner may choose to sell under cost, so the price is permitted
   * when the class is named here, with a line in the fixture that says what the loss is
   * per hour.
   */
  _loss_leaders?: { classes?: Record<string, string> };
  published_examples?: Record<string, unknown>;
  machine_classes: Array<{ slug: string; rate_uc_per_hour: number; provider_cost_uc_per_hour: number }>;
  models: Array<{ slug: string; price_uc_per_unit: number; provider_cost_uc_per_unit: number }>;
};

/** Integer basis points of markup over cost. No floats; see spec/ledger.md §2. */
function markupBps(price: number, cost: number): number | null {
  if (cost <= 0) return null;
  return Math.floor(((price - cost) * 10_000) / cost);
}

type Finding = { what: string; detail: string };

/** A 32-byte hash or an EVM address at full length — something that looks resolvable. */
const RESOLVABLE = /^0x[0-9a-fA-F]{40}$|^0x[0-9a-fA-F]{64}$/;

/**
 * Walks the fixture for strings that look like a real hash or address.
 *
 * A key path containing a `specimen_` segment is exempt, because a specimen is declared
 * as one. Everything else is a fabricated record waiting to be rendered with a link.
 */
function fabricatedRecords(node: unknown, path = '', out: string[] = []): string[] {
  if (typeof node === 'string') {
    if (RESOLVABLE.test(node) && !path.split('.').some((part) => part.startsWith('specimen_'))) {
      out.push(`${path} = ${node}`);
    }
    return out;
  }
  if (Array.isArray(node)) {
    node.forEach((item, i) => fabricatedRecords(item, `${path}[${i}]`, out));
    return out;
  }
  if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      fabricatedRecords(value, path === '' ? key : `${path}.${key}`, out);
    }
  }
  return out;
}

function analyse(catalog: Catalog): { findings: Finding[]; markups: Array<{ slug: string; bps: number }> } {
  const findings: Finding[] = [];
  const markups: Array<{ slug: string; bps: number }> = [];

  /* A price that does not cover its cost, before anything about whether the costs look
   * like placeholders.
   *
   * Every sale of such a row loses money, and nothing else refuses the sale: the
   * registry would list it and the negative margin would be published.
   *
   * Equal is a finding too. A sale at cost earns nothing and pays for no refund, no
   * failed generation and no support. */
  const declaredLosses = catalog._loss_leaders?.classes ?? {};
  for (const m of catalog.machine_classes) {
    if (m.rate_uc_per_hour <= m.provider_cost_uc_per_hour && declaredLosses[m.slug] === undefined) {
      findings.push({
        what: m.slug,
        detail:
          `rate is ${m.rate_uc_per_hour} uc/hour against a provider cost of ` +
          `${m.provider_cost_uc_per_hour} uc/hour. Every hour sold loses money.`,
      });
    }
  }
  for (const m of catalog.models) {
    if (m.price_uc_per_unit <= m.provider_cost_uc_per_unit) {
      findings.push({
        what: m.slug,
        detail:
          `price is ${m.price_uc_per_unit} uc against a provider cost of ` +
          `${m.provider_cost_uc_per_unit} uc. Every unit sold loses money.`,
      });
    }
  }

  for (const m of catalog.machine_classes) {
    const bps = markupBps(m.rate_uc_per_hour, m.provider_cost_uc_per_hour);
    if (bps === null) {
      findings.push({ what: m.slug, detail: 'provider cost is zero, so margin is unmeasurable' });
      continue;
    }
    markups.push({ slug: m.slug, bps });
  }

  if (markups.length >= 2) {
    const values = markups.map((m) => m.bps);
    const spread = Math.max(...values) - Math.min(...values);
    if (spread <= UNIFORMITY_TOLERANCE_BPS) {
      findings.push({
        what: 'uniform markup across every machine class',
        detail:
          `all ${markups.length} classes sit within ${spread} basis point(s) of ${values[0]} bps. ` +
          `Provider cost varies per card; a markup identical to four significant figures ` +
          `across ${markups.length} different cards only happens in synthetic data.`,
      });
    }
  }

  const modelMarkups = catalog.models
    .map((m) => ({ slug: m.slug, bps: markupBps(m.price_uc_per_unit, m.provider_cost_uc_per_unit) }))
    .filter((m): m is { slug: string; bps: number } => m.bps !== null);
  if (modelMarkups.length >= 2) {
    const values = modelMarkups.map((m) => m.bps);
    const spread = Math.max(...values) - Math.min(...values);
    if (spread <= 10) {
      findings.push({
        what: 'near-uniform markup across every model',
        detail: `all ${modelMarkups.length} models sit within ${spread} basis points of each other`,
      });
    }
  }

  if (catalog._placeholder?.is_placeholder === true) {
    findings.push({
      what: 'the fixture declares itself a placeholder',
      detail: catalog._placeholder.blocking_decision ?? 'see _placeholder in the fixture',
    });
  }

  const fabricated = fabricatedRecords(catalog);
  if (fabricated.length > 0) {
    findings.push({
      what: 'a full-length hash or address outside a specimen_ key',
      detail:
        `${fabricated.join('; ')}. A specimen may show a TRUNCATED hash as typography; a ` +
        `full-length one looks resolvable. Prefix the key specimen_, or truncate the value.`,
    });
  }

  /*
   * Books belong to the ledger, not to a file.
   *
   * No figure anywhere in `published_examples` may claim business that happened,
   * whatever its key is called. A page rendering such a figure would agree with the
   * fixture and pass every comparison. The public books derive these figures from
   * `ledger_postings` (spec/data-model.md §12).
   */
  const BOOKKEEPING = /margin|collected|paid_out|payout|kept|revenue|books|balance|volume/i;
  const bookkeeping: string[] = [];
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, i) => walk(item, `${path}[${i}]`));
      return;
    }
    if (value === null || typeof value !== 'object') return;
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      // A `_`-prefixed key is prose: the comment blocks in the fixture explain why these
      // figures are forbidden, and the guard must not flag its own explanation.
      if (key.startsWith('_')) continue;
      if (BOOKKEEPING.test(key) && (inner === null || typeof inner !== 'object')) {
        bookkeeping.push(`${path}.${key} = ${JSON.stringify(inner)}`);
      }
      walk(inner, `${path}.${key}`);
    }
  };
  walk(catalog.published_examples ?? {}, 'published_examples');
  if (bookkeeping.length > 0) {
    findings.push({
      what: 'published_examples carries a figure about business that happened',
      detail:
        `${bookkeeping.join('; ')}. A page rendering such a figure as history would agree ` +
        `with the fixture and pass every comparison. The public books derive these from ` +
        `ledger_postings and never from this file. See spec/data-model.md §12 and the ` +
        `_scope block in the fixture.`,
    });
  }

  return { findings, markups };
}

function main(): number {
  const releasing =
    process.argv.includes('--release') ||
    ['production', 'staging', 'prod'].includes((process.env['WATT_ENV'] ?? '').toLowerCase());

  let catalog: Catalog;
  try {
    catalog = JSON.parse(readFileSync(CATALOG, 'utf8')) as Catalog;
  } catch (error: unknown) {
    console.error(`placeholder guard: cannot read the seed catalog — ${(error as Error).message}`);
    return 2;
  }

  const { findings, markups } = analyse(catalog);

  const fabrications = findings.filter((f) => f.what.includes('outside a specimen_ key'));
  if (fabrications.length > 0) {
    // Not release-only. A fabricated record can be rendered as soon as something reads
    // the fixture, which is long before anything is released.
    console.error('placeholder guard: the seed catalog holds a fabricated record.');
    console.error('');
    for (const f of fabrications) {
      console.error(`  - ${f.what}`);
      console.error(`    ${f.detail}`);
    }
    return 1;
  }

  if (findings.length === 0) {
    console.log('placeholder guard: the seed catalog looks measured — markups differ per class.');
    return 0;
  }

  const heading = releasing
    ? 'placeholder guard: REFUSING THIS RELEASE. The seed catalog is invented data.'
    : 'placeholder guard: the seed catalog is invented data. Fine for development, never for a release.';

  const out = releasing ? console.error : console.log;
  out(heading);
  out('');
  for (const f of findings) {
    out(`  - ${f.what}`);
    out(`    ${f.detail}`);
  }
  out('');
  out('  markup per class:');
  for (const m of markups) out(`    ${m.slug.padEnd(14)} ${m.bps} bps`);
  out('');
  out(
    '  Fix: replace provider_cost_uc_per_hour per class and provider_cost_uc_per_unit per\n' +
      '  model with measured figures from the provider adapters and the model registry,\n' +
      '  then delete the _placeholder block. This guard measures the data, so deleting the\n' +
      '  block on its own changes nothing.',
  );

  if (releasing) {
    console.error('');
    console.error(
      '  The real markup is a business decision. Until it is made, this is the gate that\n' +
        '  stops a fabricated margin reaching a page whose whole claim is that its numbers\n' +
        '  are checkable.',
    );
    return 1;
  }
  return 0;
}

process.exit(main());
