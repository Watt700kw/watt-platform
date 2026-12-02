/**
 * The landing page's figures against the catalog.
 *
 * `money.test.ts` asserts that `owed(210000, 9)` is `525`. This asserts that the page
 * says `$0.0005`.
 *
 * Skips with a reason when there is no page. Point it at a page elsewhere with
 * `WATT_SITE_PATH`.
 *
 * The second half of the file mutates copies of the page to show that each comparison
 * fires, for example against a page with an invented machine on it.
 */

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { formatUc } from './money.ts';
import {
  readSiteFigures,
  compareWithCatalog,
  formatSiteFindings,
  countOperatingSlots,
  findFabricatedHistory,
  findFabricatedProof,
  findUnmarkedRecords,
  monoCards,
  formatHistoryFindings,
  parseScriptLiterals,
  markupValue,
  siteExists,
  sitePath,
  type SiteFigures,
} from './site.ts';
import { catalog, machineClass } from './catalog.ts';
import { canResolve, skipOrFail } from './environment.ts';

/**
 * Skipped with a reason when the check cannot run, except under CI, where it fails.
 *
 * A skip on a developer's machine is right: work on the ledger should not be blocked for
 * want of a browser. A skip in CI would leave the check running nowhere.
 */
const skip = siteExists()
  ? canResolve('playwright', import.meta)
    ? false
    : skipOrFail(
        'playwright does not resolve, so the page cannot be scraped with a browser',
        'npm ci (it is a pinned devDependency) and `npx playwright install --with-deps chromium`',
      )
  : skipOrFail(
      `no page at ${sitePath()}`,
      'the page is in site/index.html on main. Set WATT_SITE_PATH to check one elsewhere.',
    );

let figures: SiteFigures;
let scratch = '';

before(async () => {
  if (skip) return;
  // Mutated copies live here. The directory is left behind on purpose: the OS clears its
  // own temp, and this test avoids recursive deletion.
  scratch = mkdtempSync(join(tmpdir(), 'watt-site-'));
  figures = await readSiteFigures();
});

/** A copy of the page with one substitution applied, and the findings against it. */
async function pageWith(from: string, to: string) {
  const copy = join(scratch, `mutated-${Math.random().toString(36).slice(2)}.html`);
  copyFileSync(sitePath(), copy);
  const source = readFileSync(copy, 'utf8');
  assert.ok(source.includes(from), `the page does not contain ${JSON.stringify(from)} to mutate`);
  writeFileSync(copy, source.replace(from, to));
  const mutated = await readSiteFigures(copy);
  return compareWithCatalog(mutated);
}

describe('the page agrees with the catalog', { skip }, () => {
  test('every figure, with nothing left over', () => {
    const findings = compareWithCatalog(figures);
    assert.deepEqual(findings, [], formatSiteFindings(findings));
  });

  test('and the page actually rendered — a blank page must not pass vacuously', () => {
    assert.equal(
      figures.machines.length,
      catalog.machine_classes.length,
      'one row per machine class',
    );
    assert.equal(figures.outputs.length, catalog.models.length, 'one row per model');
    // The fixture is not a list of rows the page owes. The page may show the declared
    // specimen row or none, and `compareWithCatalog` refuses any other row. This only
    // asserts that the scrape found the page.
    assert.ok(figures.moneyOnPage.length > 0, 'the page rendered money of some kind');
    assert.ok(figures.hero.length > 0, 'the hero receipt rendered');
    assert.notEqual(figures.cheapestStrip, '', 'the live strip rendered');
  });

  test('the page as shipped was captured, so the history guard has something to read', () => {
    assert.ok(figures.source.includes('<html'), 'the source should be the page itself');
    assert.ok(figures.source.length > 10_000, 'and the whole of it');
  });
});

describe('the catalog agrees with itself', () => {
  // These need no page, so they run everywhere. published_examples is deliberately
  // redundant with machine_classes, and these assert the two agree.
  test('the cheapest machine in published_examples is the cheapest machine', () => {
    const cheapest = Math.min(...catalog.machine_classes.map((m) => m.rate_uc_per_hour));
    assert.equal(cheapest, catalog.published_examples.cheapest_machine_uc_per_hour);
  });

  test('every published_examples key is a price, a specimen or a target, and nothing else', () => {
    // The permitted kinds of figure are closed: a price, a specimen, and a target (a
    // price intended and not yet charged). Adding another kind fails here before
    // anything renders it.
    const prices = ['cheapest_machine_uc_per_hour', 'one_picture_uc', 'minimum_topup_uc'];
    for (const key of Object.keys(catalog.published_examples)) {
      if (key.startsWith('_') || prices.includes(key)) continue;
      assert.ok(
        key.startsWith('specimen_') || key.startsWith('target_'),
        `${key} is not a price, a specimen_ key or a target_ key`,
      );
    }
  });

  /**
   * The anti-drift rule a specimen has, applied to the target kind.
   *
   * The fixture currently declares no targets. The count is pinned, because a loop over
   * an empty array passes while checking nothing. Re-adding a target table has to change
   * this line, and the rule below then applies to it.
   */
  const DECLARED_TARGETS = 0;

  test('a declared target states an amount and a display that recompute to each other', () => {
    const rows = catalog.published_examples.target_machines?.rows ?? [];
    assert.equal(
      rows.length,
      DECLARED_TARGETS,
      'the target lineup changed size; machine_classes is the price list, not this',
    );
    for (const row of rows) {
      const raw = row.target_displayed_as.split('.')[1]?.length ?? 2;
      const dp = (raw > 6 ? 6 : raw) as 0 | 1 | 2 | 3 | 4 | 5 | 6;
      assert.equal(
        formatUc(row.target_uc, dp),
        row.target_displayed_as,
        `${row.label}: ${row.target_uc} uc does not render as ${row.target_displayed_as}`,
      );
    }
  });

  test('parseScriptLiterals reads the shape the page declares, and tolerates its absence', () => {
    assert.deepEqual(
      parseScriptLiterals('const DATA = {\n  machinesFree: 30,\n  collectedUc: 18_402_170_000\n};'),
      { machinesFree: 30, collectedUc: 18402170000 },
    );
    assert.deepEqual(parseScriptLiterals('<html>no block here</html>'), {});
  });

  test('markupValue reads the shipped literal, not a rendered value', () => {
    assert.equal(markupValue('<b class="live" id="v-met">$18,402.17</b>', 'v-met'), '$18,402.17');
    assert.equal(markupValue('<b id="v-met">—</b>', 'v-met'), '—');
    assert.equal(markupValue('<b id="other">1</b>', 'v-met'), null);
  });
});

/**
 * The mutations below need a figure that IS on the page and one that is not.
 *
 * Both are derived from the catalog rather than typed, because a typed figure stops
 * matching when the catalog is repriced, and a mutation test that mutates nothing passes
 * while testing nothing. The two extra cents make a figure no class charges.
 */
const RATE_4090 = machineClass('rtx4090-24').rate_uc_per_hour;
const ON_PAGE = formatUc(RATE_4090, 2);
const OFF_PAGE = formatUc(RATE_4090 + 20_000, 2);
/** A money string as a regex literal: `$` and `.` both mean something to a regex. */
const lit = (value: string) => value.replace(/[.$]/g, (c) => `\\${c}`);

describe('the check catches a page that drifts', { skip }, () => {
  test('a changed per-hour price', async () => {
    const findings = await pageWith(ON_PAGE, OFF_PAGE);
    const found = findings.find((f) => f.what.includes('per hour'));
    assert.ok(found, formatSiteFindings(findings));
    assert.equal(found.page, OFF_PAGE);
    assert.equal(found.catalogSays, ON_PAGE);
    assert.equal(found.suspect, 'the page');
  });

  test('a machine the catalog does not list, in the prices table', async () => {
    // Neither an rtx 5090 nor an h200 exists in the catalog. A page that quotes prices
    // must not name hardware the catalog does not list.
    const findings = await pageWith(
      '<th scope="row">rtx 4090</th>',
      '<th scope="row">rtx 5090</th>',
    );
    const found = findings.find((f) => f.what.includes('rtx 5090'));
    assert.ok(found, formatSiteFindings(findings));
    assert.equal(
      found.suspect,
      'either',
      'it is either an invented machine or a gap in the catalog',
    );
    assert.match(found.catalogSays, /neither a class in the catalog/);
    assert.match(found.see, /gap in the catalog/);
  });

  test('a machine the catalog does not list, on the hero receipt', async () => {
    // The prices table is not the only place the page names hardware, and the hero
    // receipt is the first thing a visitor reads.
    const findings = await pageWith('<dd>rtx 4090 · 24 gb</dd>', '<dd>rtx 5090 · 32 gb</dd>');
    const found = findings.find((f) => f.what === 'the machine on the specimen receipt');
    assert.ok(found, formatSiteFindings(findings));
    assert.equal(found.page, 'rtx 5090 · 32 gb');
    assert.equal(found.suspect, 'either');
    assert.match(found.catalogSays, /"rtx 5090" is not in the catalog/);
  });

  test('a wrong memory size on the hero receipt, for a machine that does exist', async () => {
    const findings = await pageWith('<dd>rtx 4090 · 24 gb</dd>', '<dd>rtx 4090 · 48 gb</dd>');
    const found = findings.find((f) => f.what === 'the machine on the specimen receipt');
    assert.ok(found, formatSiteFindings(findings));
    assert.equal(found.suspect, 'the page', 'the machine exists, so only the page can be wrong');
    assert.equal(found.catalogSays, 'rtx 4090 · 24 gb');
  });

  test('a changed metered figure on the hero receipt', async () => {
    const findings = await pageWith('<dd>9 seconds</dd>', '<dd>11 seconds</dd>');
    const found = findings.find((f) => f.what.includes('metered seconds on the specimen'));
    assert.ok(found, formatSiteFindings(findings));
    assert.equal(found.page, '11 seconds');
    assert.match(found.see, /the charge is derived from it/);
  });

  test('a changed cheapest-machine figure in the live strip', async () => {
    const cheapest = Math.min(...catalog.machine_classes.map((m) => m.rate_uc_per_hour));
    /* `formatUc`, not `toFixed`. The page truncates and `toFixed` rounds; the two differ
     * at $0.096000 (`$0.09 / hr` against `$0.10 / hr`), and a mismatch here would mean
     * nothing was mutated. */
    const shown = `${formatUc(cheapest, 2)} / hr`;
    const findings = await pageWith(shown, '$0.21 / hr');
    const found = findings.find((f) => f.what.includes('cheapest machine in the live strip'));
    assert.ok(found, formatSiteFindings(findings));
    // The strip says one price and the catalog's cheapest machine says another.
    assert.equal(found.page, '$0.21 / hr');
    assert.match(found.see, /cheapest machine in the lineup the page lists/);
  });

  test('a meter row that is not the declared specimen', async () => {
    // Page-driven: the page may show the declared specimen or nothing, and any other row
    // is refused, so a row added to the page is caught without being in the fixture.
    const findings = await pageWith('rtx 4090 · 9s', 'rtx 4090 · 11s');
    const found = findings.find((f) => f.what.includes('meter row'));
    assert.ok(found, formatSiteFindings(findings));
    const declared = catalog.published_examples.specimen_meter_row.specimen_displayed_as;
    assert.match(
      found.catalogSays,
      new RegExp(`rtx 4090 · 9s ${lit(declared)} is the only declared specimen row`),
    );
  });

  test('a figure nobody listed, in a place no comparison covers', async () => {
    // Every other check in this file walks something the catalog knows about and asks
    // whether the page agrees, so a figure in a place nobody listed passes them all.
    // This figure is in a paragraph of prose, which no comparison above reads.
    const findings = await pageWith(
      '</main>',
      '<p>We collected $1,234.56 this week.</p></main>',
    );
    const found = findings.find((f) => f.what.includes('$1,234.56'));
    assert.ok(found, formatSiteFindings(findings));
    assert.match(
      found.catalogSays,
      /not a price .* not a declared specimen_ key, it is not a declared target_ figure, and it is not zero/,
    );
    assert.match(found.see, /three kinds of figure and only three/);
  });

  test('and a zero in that same place is not a finding', async () => {
    // Zero is not a claim that something happened, and it is what the markup must ship.
    // Measured as a difference, not an absolute: whatever else the shipped page is
    // failed for, adding a zero adds nothing to it.
    const undeclared = (fs: Array<{ what: string }>) =>
      fs.filter((f) => f.what.includes('rendered on the page')).map((f) => f.what);
    const before = undeclared(compareWithCatalog(figures));
    const after = undeclared(await pageWith('</main>', '<p>We have collected $0.00 so far.</p></main>'));
    assert.deepEqual(after, before);
  });

  test('a blanked rate cell is refused as loudly as a fabricated one', async () => {
    // Every other check refuses a figure that is not real; none of them refuses a
    // missing one, so blanking the strip would pass them all. A price page has to show
    // prices. Renaming the id is how a cell gets blanked in practice: the script stops
    // filling it and nothing renders.
    const blankedOut = await pageWith('id="v-pic"', 'id="v-pic-gone"');
    const found = blankedOut.find((f) => f.what.includes('one picture in the live strip'));
    assert.ok(found, formatSiteFindings(blankedOut));
    assert.equal(found.page, '(empty)');
    assert.match(found.catalogSays, /may not be blanked, zeroed or dashed out/);
    assert.match(found.see, /A price page shows prices/);
  });

  test('a changed price in the outputs table', async () => {
    const findings = await pageWith(
      '<th scope="row">picture · wide</th><td>one image, 1344 × 768</td><td class="num">$0.0030</td>',
      '<th scope="row">picture · wide</th><td>one image, 1344 × 768</td><td class="num">$0.0035</td>',
    );
    const found = findings.find((f) => f.what === 'picture · wide price');
    assert.ok(found, formatSiteFindings(findings));
    assert.equal(found.page, '$0.0035');
    assert.equal(found.catalogSays, '$0.0030');
  });

  // The page's operating figures are not compared against the fixture: a fabricated
  // figure that agreed with a fabricated fixture would pass. They are governed by
  // findFabricatedHistory below, which asks whether the page claims them at all.

  test('the failure message names the page figure, the catalog figure and which is suspect', async () => {
    const findings = await pageWith(ON_PAGE, OFF_PAGE);
    const text = formatSiteFindings(findings);
    assert.match(text, new RegExp(`page\\s+${lit(OFF_PAGE)}`));
    assert.match(text, new RegExp(`catalog\\s+${lit(ON_PAGE)}`));
    assert.match(text, /suspect\s+the page/);
    assert.match(text, /see\s+machine_classes\.rate_uc_per_hour/);
    // The message has to explain the finding on its own.
    assert.match(text, /The catalog is the source of truth for every number on the site/);
  });
});

/**
 * A page that ships fabricated operating figures.
 *
 * Built here rather than read from `site/index.html`, so these tests measure the guard
 * against a page that reproduces the defect and do not depend on the shipped page being
 * broken. Whether the shipped page is clean is `scripts/check-site.ts`'s verdict in
 * release-gate.
 */
const PAGE_AS_MERGED =
  '<section><h2>The meter is public</h2>' +
  '<b class="live" id="v-free">30</b>' +
  '<b class="live" id="v-met">$18,402.17</b>' +
  '<b class="live" id="v-met2">$18,402.17</b>' +
  '<b class="live" id="v-paid">$11,205.40</b>' +
  '<b class="live" id="v-kept">$7,196.77</b>' +
  '<b class="live" id="v-cheap">$0.07 / hr</b>' +
  '<b class="live" id="v-pic">$0.003</b>' +
  '<script>const DATA = {\n  machinesFree: 30,\n  collectedUc: 18_402_170_000,\n' +
  '  paidOutUc: 11_205_400_000,\n  keptUc: 7_196_770_000\n};</script>' +
  '<table><tbody>' +
  '<tr><th scope="row">14:02:20</th><td>rtx 4090 · 9s</td><td>0x4f…c1</td><td>$0.0005</td></tr>' +
  '<tr><th scope="row">14:02:31</th><td>picture · wide</td><td>0x4f…c1</td><td>$0.0030</td></tr>' +
  '</tbody></table></section>' +
  '<section><div class="hero-slip"><div class="slip">' +
  '<div class="slip-r"><dt>Charged</dt><dd>$0.0005</dd></div>' +
  '<div class="slip-r"><dt>Proof</dt><dd>rh · 0x4f…c1</dd></div>' +
  '</div>\n</div></section>';

describe('what has happened, as distinct from what we charge', () => {
  test('all five operating figures are caught', () => {
    const findings = findFabricatedHistory(PAGE_AS_MERGED);
    const named = ['Machines free now', 'Metered, last 24h', 'Last 24h, in the books box', 'Paid out', 'Kept'];
    for (const figure of named) {
      assert.ok(
        findings.some((f) => f.figure === figure),
        `${figure} was not caught. ${formatHistoryFindings(findings)}`,
      );
    }
  });

  test('and so are the script literals that feed them', () => {
    const findings = findFabricatedHistory(PAGE_AS_MERGED);
    for (const literal of ['machinesFree', 'collectedUc', 'paidOutUc', 'keptUc']) {
      assert.ok(
        findings.some((f) => f.figure.startsWith(literal)),
        `${literal} was not caught`,
      );
    }
  });

  test('nine findings on that page, and the count is the point', () => {
    // Five figures and the four literals that feed them. Zeroing the rendered values
    // while the literals still ship would still serve them to a visitor with no network.
    assert.equal(findFabricatedHistory(PAGE_AS_MERGED).length, 9);
  });

  test('both unmarked cards are caught — the meter table and the hero receipt', () => {
    // The hero receipt is held to the same rule as every other card: the test is
    // whether the frame says "example".
    const findings = findUnmarkedRecords(PAGE_AS_MERGED);
    assert.ok(findings.some((f) => f.figure === 'the public meter table'), formatHistoryFindings(findings));
    assert.ok(
      findings.some((f) => f.figure.includes('hero-slip')),
      formatHistoryFindings(findings),
    );
  });

  test('and a marker in each card is what makes it pass', () => {
    const marked = PAGE_AS_MERGED
      .replace('<h2>The meter is public</h2>', '<h2>The meter is public</h2><p>Examples of the lines.</p>')
      .replace('<dt>Charged</dt>', '<dt>SPECIMEN</dt><dd>not a record</dd></div><div class="slip-r"><dt>Charged</dt>');
    assert.deepEqual(findUnmarkedRecords(marked), []);
  });

  test('no ticks and no links — and a truncated hash is typography, not proof', () => {
    // A tick implies a verification that never ran, and a link that does not resolve is
    // worse than no link on a page arguing that proof resolves.
    assert.deepEqual(findFabricatedProof(PAGE_AS_MERGED), []);
  });

  test('a price figure is never mistaken for a claim about the world', () => {
    const findings = findFabricatedHistory(PAGE_AS_MERGED);
    for (const priced of ['v-cheap', 'v-pic']) {
      assert.equal(
        findings.some((f) => f.figure.includes(priced)),
        false,
        `${priced} is a price, true today, and must not be flagged as history`,
      );
    }
  });

  test('the failure says why a number there is a claim, not just that it differs', () => {
    const text = formatHistoryFindings(findFabricatedHistory(PAGE_AS_MERGED));
    assert.match(text, /We have metered nothing/);
    assert.match(text, /claims about the world, not about our price list/);
    assert.match(text, /let the API be the first thing that claims a number/);
  });

  test('the shipped page is read as source, not as a rendered DOM', { skip }, () => {
    // The one thing here that needs the real file: that `readSiteFigures` captured the
    // page as shipped, so the guard above has something to read in CI.
    const source = readFileSync(sitePath(), 'utf8');
    assert.equal(figures.source, source);
    assert.ok(source.includes('<html'));
  });
});

describe('the history guard measures the page, not a flag', () => {
  // These need no page: they are about the rule, so they run everywhere.

  test('a neutral markup value asserts nothing and passes', () => {
    for (const neutral of ['—', '', '0', '$0.00', '…']) {
      const page = `<b class="live" id="v-met">${neutral}</b><b id="v-paid">—</b>`;
      assert.deepEqual(findFabricatedHistory(page), [], `${JSON.stringify(neutral)} should pass`);
    }
  });

  test('any non-zero quantity is a claim', () => {
    for (const shown of ['$18,402.17', '30', '$0.01', '1']) {
      const page = `<b class="live" id="v-met">${shown}</b>`;
      const findings = findFabricatedHistory(page);
      assert.equal(findings.length, 1, `${shown} should be caught`);
      assert.equal(findings[0]?.shows, shown);
    }
  });

  test('a figure absent from the page is not a finding', () => {
    assert.deepEqual(findFabricatedHistory('<html><body>no figures</body></html>'), []);
  });

  test('a zero in the script passes; a non-zero does not', () => {
    const zeroed = 'const DATA = {\n  machinesFree: 0,\n  collectedUc: 0,\n  paidOutUc: 0,\n  keptUc: 0\n};';
    assert.deepEqual(findFabricatedHistory(zeroed), []);
    const live = 'const DATA = {\n  machinesFree: 0,\n  collectedUc: 1,\n  paidOutUc: 0,\n  keptUc: 0\n};';
    assert.equal(findFabricatedHistory(live).length, 1);
  });

  test('this is the right invariant permanently, not only until launch', () => {
    // The end state is zeros in the markup and the API filling them in, which is why the
    // check reads the source instead of the rendered page.
    const shipped =
      '<b class="live" id="v-met">—</b>' +
      'const DATA = {\n  collectedUc: 0\n};' +
      '<script>fetch("/v1/public/books/summary")</script>';
    assert.deepEqual(findFabricatedHistory(shipped), []);
  });

  test('a tick beside a hash is caught, in the hero or the meter table', () => {
    const page =
      '<div class="hero-slip"><div class="slip"><dd>rh · 0x4f…c1 ✓</dd></div>\n</div>';
    const findings = findFabricatedProof(page);
    assert.ok(findings.some((f) => f.shows.includes('✓')), formatHistoryFindings(findings));
    assert.match(findings[0]?.why ?? '', /verification that never ran/);
  });

  test('a link out of a specimen is caught', () => {
    const page =
      '<table><tr><td><a href="https://explorer.example/tx/0xabcdef12">0x4f…c1</a></td></tr></table>';
    const findings = findFabricatedProof(page);
    assert.ok(findings.some((f) => f.shows.includes('link')), formatHistoryFindings(findings));
    assert.match(findings[0]?.why ?? '', /may not link/);
  });

  test('a full-length hash in a specimen is caught, a truncated one is not', () => {
    const full = `<table><tr><td>0x${'ab'.repeat(32)}</td></tr></table>`;
    assert.ok(findFabricatedProof(full).some((f) => f.shows.includes('full-length')));
    const truncated = '<table><tr><td>0x4f…c1</td></tr></table>';
    assert.deepEqual(findFabricatedProof(truncated), []);
  });

  test('marking the meter table is what makes it pass', () => {
    const rows = '<tr><th scope="row">14:02:20</th><td>rtx 4090 · 9s</td></tr>';
    const unmarked = `The meter is public</h2><table><tbody>${rows}</tbody></table>`;
    assert.equal(findUnmarkedRecords(unmarked).length, 1);

    // One phrase, and five rows stop asserting that five charges happened today.
    const marked = `The meter is public</h2><p>An example of what the lines look like.</p><table><tbody>${rows}</tbody></table>`;
    assert.deepEqual(findUnmarkedRecords(marked), []);
  });

  test('an empty meter table passes without a marker', () => {
    const empty = 'The meter is public</h2><table><tbody></tbody></table>';
    assert.deepEqual(findUnmarkedRecords(empty), []);
  });

  test('the clause reaches the card next to the receipt', () => {
    // Every card that carries a record needs its own marker, not only the receipt:
    //
    //   page intact                   exit 0
    //   receipt marker removed        exit 1
    //   booking marker removed        exit 1
    //
    // Once one card says "example", an unmarked card beside it reads as the real one.
    const booking =
      '<div class="watt-slip"><div class="slip">' +
      '<div class="slip-h"><span class="label">Example booking</span><span>#4192</span></div>' +
      '<div class="slip-r"><dt>Rate locked</dt><dd>$0.166 / hr</dd></div>' +
      '<div class="slip-r"><dt>Window</dt><dd>jan → mar 2027</dd></div>' +
      '</div></div>';
    assert.deepEqual(findUnmarkedRecords(booking), []);

    const unmarked = booking.replace('Example booking', 'Booking');
    const findings = findUnmarkedRecords(unmarked);
    assert.equal(findings.length, 1, formatHistoryFindings(findings));
    assert.match(findings[0]?.figure ?? '', /watt-slip/);
    assert.match(findings[0]?.shows ?? '', /a rate/);
    assert.match(findings[0]?.why ?? '', /reads as the real one by\s+contrast/);
  });

  test('the marker has to be in the card, not three cards away in the section', () => {
    // A phrase in the section does not tell a reader which of three cards is the
    // example, so the marker is per card.
    const section =
      '<section><p>The cards below are examples.</p>' +
      '<div class="slip"><div class="slip-r"><dt>Charged</dt><dd>$0.0005</dd></div></div>' +
      '</section>';
    assert.equal(findUnmarkedRecords(section).length, 1);
  });

  test('a card with no record in it is decoration, and is left alone', () => {
    const plain =
      '<div class="slip"><div class="slip-r"><dt>Machine</dt><dd>rtx 4090 · 24 gb</dd></div></div>';
    assert.deepEqual(monoCards(plain)[0]?.shows, []);
    assert.deepEqual(findUnmarkedRecords(plain), []);
  });

  test('a receipt is one card, not one card per row', () => {
    // Outermost only. Per-row, the guard would demand the word "example" inside every
    // <dt>.
    const cards = monoCards(PAGE_AS_MERGED);
    assert.equal(cards.length, 1, cards.map((c) => c.classes).join(', '));
    assert.equal(cards[0]?.classes, 'hero-slip');
    assert.ok((cards[0]?.shows ?? []).includes('a charge'));
  });

  test('every record kind is recognised as a record', () => {
    const kinds: Array<[string, string]> = [
      ['a time', '<div class="slip">14:02:11 utc</div>'],
      ['an id', '<div class="slip">#0a41f7</div>'],
      ['a hash', '<div class="slip">0x4f…c1</div>'],
      ['a charge', '<div class="slip">$0.0005</div>'],
      ['a rate', '<div class="slip">$0.166 / hr</div>'],
      ['a window', '<div class="slip">jan → mar 2027</div>'],
    ];
    for (const [kind, markup] of kinds) {
      // Inclusion, not equality: `$0.166 / hr` is a charge and a rate, and a card may
      // show two kinds of record.
      assert.ok(monoCards(markup)[0]?.shows.includes(kind), `${markup} does not show ${kind}`);
      assert.equal(findUnmarkedRecords(markup).length, 1, `${kind} should need a marker`);
    }
  });

  test('an unmarked receipt card is a failure, not a note', () => {
    // There is no separate notes channel: every finding is a failure.
    const card =
      '<section><div class="hero-slip"><div class="slip">' +
      '<div class="slip-r"><dt>Charged</dt><dd>$0.0005</dd></div>' +
      '</div>\n</div></section>';
    const findings = findUnmarkedRecords(card);
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.figure, 'the mono card "hero-slip"');
    assert.match(findings[0]?.shows ?? '', /a charge, unmarked/);
    assert.match(findings[0]?.why ?? '', /does not say otherwise|reads as a record/);
    assert.match(findings[0]?.why ?? '', /SPECIMEN in the card's own\s+mono-label/);
  });
});

/**
 * A guard that inspects nothing must not report a clean page.
 *
 * `findFabricatedHistory` enumerates five element ids and four script literals. A page
 * that names its operating figures differently (`live-free`, `live-metered`,
 * `books-rev`, `books-paid`, `books-kept`, `metered24h`, `paidOut24h`) yields zero
 * findings whatever it shows, so `check-site.ts` refuses to run rather than pass on
 * that, as it does for `monoCards`.
 */
describe('the operating-figure clause refuses an empty search', () => {
  test('counts the slots it can actually see', () => {
    assert.ok(countOperatingSlots(PAGE_AS_MERGED) > 0, 'the fixture uses the known vocabulary');
  });

  test('a page using other names counts zero, which is "could not run" and not "clean"', () => {
    // A page using the other vocabulary, with a non-zero figure. The assertion is on the
    // slot count, not the figure.
    const renamed =
      '<div><span class="v mono live" id="live-free">412</span>' +
      '<span class="v mono live" id="live-metered">$18,402.17</span></div>' +
      '<script>var DATA = { machinesFree: 412, metered24h: 18402.17 };</script>';
    assert.equal(countOperatingSlots(renamed), 0);
    assert.deepEqual(
      findFabricatedHistory(renamed),
      [],
      'this is the silence that shipped: zero findings on an animated fabrication',
    );
  });
});
