#!/usr/bin/env node
/**
 * The landing page, checked against the catalog and against what has actually happened.
 *
 *     node scripts/check-site.ts                     uses site/index.html
 *     node scripts/check-site.ts path/to/index.html  or a page elsewhere
 *     node scripts/check-site.ts --release           also refuse fabricated history
 *
 * Two checks, because the page carries two kinds of figure and they need opposite guards.
 *
 * **What we charge**: prices, rates, per-second figures. They are true today and come
 * from `test/harness/fixtures/catalog.json`. The check asserts the page against it,
 * reading the rendered DOM because what matters is what a visitor sees. The catalog is
 * the source of truth for every number on the site, and a figure absent from the catalog
 * is a gap in the catalog rather than something a page author may invent.
 *
 * **What has happened**: metered in the last 24h, machines free now, collected, paid out,
 * kept, the meter table's rows. Before any business has happened these must be zero.
 * What makes a figure a false claim is being presented as history, not being clickable.
 * This check reads the source, because a figure filled from the API at runtime is the
 * API's claim and a figure in the markup is the page's.
 *
 * Exit 0 when everything agrees, 1 when anything disagrees, 2 when the check could not
 * run; a missing page is not a failure on a developer's machine. Under CI, "could not
 * run" exits 1, because a gate that silently cannot run reports success. See
 * `test/harness/environment.ts`.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { couldNotRun } from '../test/harness/environment.ts';
import {
  monoCards,
  readSiteFigures,
  compareWithCatalog,
  formatSiteFindings,
  countOperatingSlots,
  findFabricatedHistory,
  findFabricatedProof,
  findUnmarkedRecords,
  formatHistoryFindings,
  siteExists,
  sitePath,
} from '../test/harness/site.ts';

async function main(): Promise<number> {
  const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const releasing =
    process.argv.includes('--release') ||
    ['production', 'prod', 'staging'].includes((process.env['WATT_ENV'] ?? '').toLowerCase());
  const path = positional[0] === undefined ? sitePath() : resolve(positional[0]);

  if (!siteExists(path)) {
    return couldNotRun(
      `check-site: no page at ${path}.`,
      'pass a path, or set WATT_SITE_PATH. On a developer machine a page that does not ' +
        'exist yet is not a failure and this exits 2; in CI the page is the thing being ' +
        'gated, so its absence fails.',
    );
  }

  /* ------------------------------------------------- what we charge */

  let priceFindings;
  try {
    priceFindings = compareWithCatalog(await readSiteFigures(path));
  } catch (error: unknown) {
    return couldNotRun(
      `check-site: could not read the page — ${(error as Error).message}`,
      'the check scrapes with a real browser, because a regex over the source passes on a ' +
        'figure that is painted over by script. Install one: ' +
        '`npx playwright install --with-deps chromium`. CI does this in both the `checks` ' +
        'and `release-gate` jobs.',
    );
  }

  if (priceFindings.length === 0) {
    console.log(`check-site: every price on ${path} agrees with the catalog`);
  } else {
    console.error(formatSiteFindings(priceFindings));
  }

  /* ---------------------------------------------- what has happened */

  const source = readFileSync(path, 'utf8');
  /*
   * The unmarked-record clause reads the page's own card vocabulary (`slip`, `card`), so
   * renaming a class would hide every card from it. Finding no card at all is therefore
   * "could not run" rather than "nothing wrong", for the same reason `readSiteFigures`
   * throws when it cannot find two price tables.
   */
  const records = monoCards(source).filter((c) => c.shows.length > 0);
  if (records.length === 0) {
    return couldNotRun(
      `check-site: found no mono card rendering a record on ${path}.`,
      'the page shows its artifacts in `slip` cards and the guard reads that vocabulary. ' +
        'If the markup was renamed, update monoCards() in test/harness/site.ts; if the ' +
        'cards are genuinely gone, delete this check rather than letting it pass on an ' +
        'empty search.',
    );
  }

  /**
   * The same refusal as for `monoCards` above. `findFabricatedHistory` enumerates five
   * element ids and four script literals, so a page that uses none of them yields zero
   * findings whatever figures it ships.
   */
  if (countOperatingSlots(source) === 0) {
    return couldNotRun(
      `check-site: found no operating-figure slot on ${path}.`,
      'findFabricatedHistory reads five element ids and four script literals from the ' +
        "page's own vocabulary. None of them is here, so it looked at nothing and would " +
        'have reported success. If the markup was renamed, update OPERATING_FIGURES and ' +
        'OPERATING_LITERALS in test/harness/site.ts; if the page genuinely shows no ' +
        'operating figures, say so there rather than letting this pass on an empty search.',
    );
  }

  const history = [
    ...findFabricatedHistory(source),
    ...findFabricatedProof(source),
    ...findUnmarkedRecords(source),
  ];

  if (history.length === 0) {
    console.log('check-site: the page claims nothing about business that has not happened');
  } else {
    const out = releasing ? console.error : console.log;
    out('');
    out(
      releasing
        ? 'check-site: REFUSING THIS RELEASE. The page claims business that has not happened.'
        : 'check-site: the page claims business that has not happened. Fine to iterate on; never to publish.',
    );
    out('');
    out(formatHistoryFindings(history));
  }

  if (priceFindings.length > 0) return 1;
  if (history.length > 0 && releasing) return 1;
  return 0;
}

process.exit(await main());
