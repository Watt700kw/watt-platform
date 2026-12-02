/**
 * The landing page's figures, checked against the seal catalog.
 *
 * `money.test.ts` asserts the arithmetic behind `$0.0005`. This checks the other half:
 * that the number on the page is the number that arithmetic produced.
 *
 * The catalog is the source of truth for every number on the site, and a figure absent
 * from the catalog is a gap in the catalog rather than something a page author may
 * invent. When the two disagree the page is normally what is wrong, except for a machine
 * the page shows and the catalog does not, which could be either, and the finding says
 * so.
 */

import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { catalog } from './catalog.ts';
import { owed, quoteUc, formatUc } from './money.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const DEFAULT_SITE_PATH = join(repoRoot, 'site', 'index.html');

export function sitePath(): string {
  const fromEnv = process.env['WATT_SITE_PATH'];
  return fromEnv === undefined || fromEnv === '' ? DEFAULT_SITE_PATH : resolve(fromEnv);
}

export function siteExists(path = sitePath()): boolean {
  return existsSync(path);
}

/** Everything the page renders that the catalog has an opinion about. */
export type SiteFigures = {
  /** `[display_name, memory, per hour, per second]` from the machines table. */
  machines: string[][];
  /** `[display_name, what you get, price]` from the outputs table. */
  outputs: string[][];
  /** The cheapest-machine figure in the live strip. */
  cheapestStrip: string;
  /** The one-picture figure in the live strip. */
  picStrip: string;
  /** Rows of the public meter table. */
  meter: string[][];
  /** The hero receipt's right-hand values, flat. */
  hero: string[];
  /** The hero receipt as `label -> value`, so its machine can be checked by name. */
  heroFields: Record<string, string>;
  /**
   * Every money-shaped token in the page's visible text, in order, duplicates included.
   *
   * Walking the catalog and the specimens can only find figures somebody described.
   * Walking the page's own money makes the check general: each token has to be a price,
   * a declared specimen, or zero.
   */
  moneyOnPage: string[];
  /**
   * The page as shipped.
   *
   * The price comparisons read the rendered DOM, because what matters is what a visitor
   * sees. The historical-figure guard reads the source: a number filled in at runtime
   * from the API is not a claim the page makes, and a number in the markup is. See
   * `findFabricatedHistory`.
   */
  source: string;
};

/**
 * The slice of Playwright this file uses.
 *
 * Declared locally rather than imported: Playwright is loaded through `require` (see
 * `readSiteFigures`), so there are no types to import.
 */
type Browserish = {
  chromium: {
    launch(): Promise<{
      newContext(options: { viewport: { width: number; height: number } }): Promise<{
        newPage(): Promise<PageIsh>;
      }>;
      close(): Promise<void>;
    }>;
  };
};

type PageIsh = {
  goto(url: string): Promise<unknown>;
  evaluate<T>(script: string): Promise<T>;
  content(): Promise<string>;
  waitForTimeout(ms: number): Promise<void>;
};

/**
 * The browser-side scraper, as a string.
 *
 * A string rather than a function so the project's `lib` stays free of `dom` and server
 * code cannot reference `document`. The snippet is checked by the test that runs it.
 */
const SCRAPE = `(() => {
  const rows = (table) => table === undefined ? []
    : [...table.querySelectorAll('tbody tr')].map((tr) => [...tr.children].map((td) => (td.textContent || '').trim()));
  const tables = [...document.querySelectorAll('#prices table')];
  const text = (selector) => {
    const node = document.querySelector(selector);
    return node === null ? '' : (node.textContent || '').trim();
  };
  return {
    machines: rows(tables[0]),
    outputs: rows(tables[1]),
    cheapestStrip: text('#v-cheap'),
    picStrip: text('#v-pic'),
    meter: [...document.querySelectorAll('#receipts tbody tr')].map((tr) => [...tr.children].map((td) => (td.textContent || '').trim())),
    hero: [...document.querySelectorAll('.hero-slip .slip-r')].map((d) => (d.textContent || '').trim()),
    moneyOnPage: ((document.body.innerText || '').match(/\\$[0-9][0-9,]*(?:\\.[0-9]+)?/g) || []),
    heroFields: [...document.querySelectorAll('.hero-slip .slip-r')].reduce((acc, row) => {
      const dt = row.querySelector('dt');
      const dd = row.querySelector('dd');
      if (dt !== null && dd !== null) {
        acc[(dt.textContent || '').trim().toLowerCase()] = (dd.textContent || '').trim();
      }
      return acc;
    }, {}),
  };
})()`;

const OPEN_DETAILS = `(() => {
  document.querySelectorAll('details').forEach((d) => { d.open = true; });
  return document.querySelectorAll('#prices table').length;
})()`;

/**
 * Scrapes the page with a real browser.
 *
 * A browser rather than a regex over the source, because the figures that matter are the
 * ones a visitor sees after the page renders. A regex would pass on a number that sits
 * in the markup and is replaced by script.
 */
export async function readSiteFigures(path = sitePath()): Promise<SiteFigures> {
  // Playwright resolves through CommonJS and not through an ESM specifier, so
  // `createRequire` is the bridge, and `require` is why there are no types to import,
  // hence `Browserish` above.
  const playwright = createRequire(import.meta.url)('playwright') as Browserish;
  const browser = await playwright.chromium.launch();
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto(`file://${path}`);

    // The questions are inside <details>; open them so their figures render.
    const tableCount = await page.evaluate<number>(OPEN_DETAILS);
    if (tableCount < 2) {
      throw new Error(
        `site check: expected two tables under #prices, found ${tableCount}. ` +
          `Either the page's structure changed or this check is pointed at the wrong file (${path}).`,
      );
    }
    await page.waitForTimeout(250);

    const scraped = await page.evaluate<Omit<SiteFigures, 'source'>>(SCRAPE);
    return { ...scraped, source: readFileSync(path, 'utf8') };
  } finally {
    await browser.close();
  }
}

/**
 * The literals in the page's script, by name.
 *
 * Not used to compare prices: figures render in the markup, so the page shows its prices
 * with JavaScript off, and the price comparisons read the rendered DOM.
 *
 * The script block holds the two live counters as literals, and a literal operating
 * figure is a claim the page ships. The historical-figure guard reads it, along with the
 * markup.
 */
export function parseScriptLiterals(source: string): Record<string, number> {
  const match = /const DATA = \{([\s\S]*?)\};/.exec(source);
  if (match === null) return {};
  const out: Record<string, number> = {};
  for (const line of match[1]!.split('\n')) {
    const entry = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([0-9_]+)/.exec(line);
    if (entry !== null) out[entry[1]!] = Number(entry[2]!.replace(/_/g, ''));
  }
  return out;
}

/** The literal text of an element, by id, from the markup rather than the rendered DOM. */
export function markupValue(source: string, id: string): string | null {
  const pattern = new RegExp(`id="${id}"[^>]*>([^<]*)<`);
  const match = pattern.exec(source);
  return match === null ? null : match[1]!.trim();
}

export type SiteFinding = {
  /** What was compared, in the words a reader needs. */
  what: string;
  /** What the page shows. */
  page: string;
  /** What the catalog says. */
  catalogSays: string;
  /**
   * Which one to doubt. The catalog is the source of truth, so normally the page — but a
   * machine the page shows and the catalog does not could be either.
   */
  suspect: 'the page' | 'the catalog' | 'either';
  see: string;
};

/**
 * The expected rendering of an amount: the ledger's formatter, which truncates.
 *
 * The page formats with `toFixed`, which rounds. The two agree for every figure the
 * catalog holds today, but they differ at the cut point: `1_999_999` micro-credits is
 * `$1.99` truncated and `$2.00` rounded, and `spec/ledger.md` §12 forbids showing a user
 * more money than they have. This comparison therefore uses the ledger's formatter, so a
 * page whose rounding produces a different string is a finding.
 */
function usd(uc: number, dp: 0 | 1 | 2 | 3 | 4 | 5 | 6): string {
  return formatUc(uc, dp);
}

/**
 * Compares the page against the catalog and returns every disagreement, the
 * cheapest-machine figure first.
 */
export function compareWithCatalog(figures: SiteFigures): SiteFinding[] {
  const findings: SiteFinding[] = [];
  const examples = catalog.published_examples;
  const listed = catalog.machine_classes.map((m) => m.display_name);

  const add = (f: SiteFinding): void => {
    findings.push(f);
  };

  /* 1. The cheapest machine. */

  const cheapestUc = Math.min(...catalog.machine_classes.map((m) => m.rate_uc_per_hour));
  if (cheapestUc !== examples.cheapest_machine_uc_per_hour) {
    add({
      what: 'the catalog disagrees with itself about the cheapest machine',
      page: '(not the page)',
      catalogSays: `machine_classes minimum is ${usd(cheapestUc, 2)} but published_examples says ${usd(examples.cheapest_machine_uc_per_hour, 2)}`,
      suspect: 'the catalog',
      see: 'published_examples.cheapest_machine_uc_per_hour is kept deliberately redundant with min(machine_classes) — asserting they agree is the test',
    });
  }
  // A declared target row is a machine the page advertises as intended, not sold. Its
  // lineup may differ from `machine_classes`, so a name found here is declared, not
  // invented, and the rest of the row is checked against the target.
  const targetRows = (examples as unknown as {
    target_machines?: { rows?: Array<Record<string, unknown>> };
  }).target_machines?.rows;
  const targetByLabel = new Map<string, Record<string, unknown>>();
  if (Array.isArray(targetRows)) {
    for (const r of targetRows) targetByLabel.set(String(r['label'] ?? ''), r);
  }

  // The strip's expectation follows the declared target lineup where there is one. The
  // catalog's cheapest class may be a machine the page does not offer, and asserting it
  // would demand a price for a card nobody is advertising.
  const targetCheapest = (() => {
    const rows = (examples as unknown as {
      target_machines?: { rows?: Array<Record<string, unknown>> };
    }).target_machines?.rows;
    if (!Array.isArray(rows) || rows.length === 0) return null;
    const ucs = rows.map((r) => r['target_uc']).filter((u): u is number => typeof u === 'number');
    return ucs.length === 0 ? null : Math.min(...ucs);
  })();
  // The strip must match the cheapest machine the page is actually showing. A page whose
  // table lists declared targets is held to the cheapest target; a page listing catalog
  // classes is held to the cheapest class. Accepting either lineup regardless of the
  // table would let `$0.21 / hr` stand beside a catalog whose cheapest class is `$0.07`.
  const pageShowsTargets =
    targetCheapest !== null &&
    figures.machines.length > 0 &&
    figures.machines.every(([name]) => name !== undefined && targetByLabel.has(name));
  const expectedStrip = `${usd(pageShowsTargets ? targetCheapest : cheapestUc, 2)} / hr`;
  // An absent strip is not a blanked cell: "the section does not exist" is reported
  // differently from "a price was replaced with a dash".
  if (figures.cheapestStrip !== '' && figures.cheapestStrip !== expectedStrip) {
    add({
      what: 'the cheapest machine in the live strip',
      page: figures.cheapestStrip,
      catalogSays: expectedStrip,
      suspect: 'the page',
      see: 'the strip must show the cheapest machine in the lineup the page lists',
    });
  }

  /* 2. Every machine row, and nothing invented. */

  for (const row of figures.machines) {
    const [name, memory, perHour, perSecond] = row;
    if (name === undefined) continue;
    const target = targetByLabel.get(name);
    if (target !== undefined) {
      if (memory !== target['memory']) {
        add({
          what: `${name} memory`,
          page: String(memory),
          catalogSays: String(target['memory']),
          suspect: 'either',
          see: 'published_examples.target_machines — a declared target states its own memory',
        });
      }
      if (perHour !== target['target_displayed_as']) {
        add({
          what: `${name} per hour`,
          page: String(perHour),
          catalogSays: String(target['target_displayed_as']),
          suspect: 'either',
          see: 'published_examples.target_machines — the page and the declaration must agree',
        });
      }
      if (perSecond !== target['per_second_displayed_as']) {
        add({
          what: `${name} per second`,
          page: String(perSecond),
          catalogSays: String(target['per_second_displayed_as']),
          suspect: 'either',
          see: 'published_examples.target_machines — the page and the declaration must agree',
        });
      }
      continue;
    }
    const found = catalog.machine_classes.find((m) => m.display_name === name);
    if (found === undefined) {
      add({
        what: `the machine "${name}" on the page`,
        page: name,
        catalogSays: `neither a class in the catalog (${listed.join(', ')}) nor a declared target in published_examples.target_machines`,
        suspect: 'either',
        see: 'a figure absent from the catalog is a gap in the catalog, not something a page author may invent. So either the page invented this machine or the catalog is missing it.',
      });
      continue;
    }
    if (memory !== `${found.memory_gb} gb`) {
      add({ what: `${name} memory`, page: String(memory), catalogSays: `${found.memory_gb} gb`, suspect: 'the page', see: 'machine_classes.memory_gb' });
    }
    if (perHour !== usd(found.rate_uc_per_hour, 2)) {
      add({ what: `${name} per hour`, page: String(perHour), catalogSays: usd(found.rate_uc_per_hour, 2), suspect: 'the page', see: 'machine_classes.rate_uc_per_hour' });
    }
    if (perSecond !== `$${found.rate_uc_per_second_display}`) {
      add({ what: `${name} per second`, page: String(perSecond), catalogSays: `$${found.rate_uc_per_second_display}`, suspect: 'the page', see: 'machine_classes.rate_uc_per_second_display — display only, never computed from' });
    }
  }

  /* 3. The specimen receipt and the specimen meter row.
   *
   * This walks the page, not the fixture: every figure shown has to be a declared
   * specimen, and no specimen has to be shown. Taking a figure off the page is always
   * allowed. Putting one on requires declaring it.
   */

  const receipt = examples.specimen_receipt;
  const specimenClass = catalog.machine_classes.find(
    (m) => m.slug === receipt.specimen_machine_class_slug,
  );
  if (specimenClass === undefined) {
    add({
      what: 'the machine the specimen receipt names',
      page: '(not the page)',
      catalogSays: `${receipt.specimen_machine_class_slug} is not a machine class; the catalog lists ${listed.join(', ')}`,
      suspect: 'the catalog',
      see: 'published_examples.specimen_receipt.specimen_machine_class_slug',
    });
  } else {
    // Recomputed, not trusted: a fixture carrying its own answer agrees with itself.
    const recomputed = owed(specimenClass.rate_uc_per_hour, receipt.specimen_metered_seconds);
    if (specimenClass.rate_uc_per_hour !== receipt.specimen_rate_uc_per_hour) {
      add({
        what: "the specimen receipt's rate",
        page: '(not the page)',
        catalogSays: `${receipt.specimen_machine_class_slug} is ${specimenClass.rate_uc_per_hour} uc/hr, the specimen says ${receipt.specimen_rate_uc_per_hour}`,
        suspect: 'the catalog',
        see: 'machine_classes.rate_uc_per_hour',
      });
    }
    if (recomputed !== receipt.specimen_charged_uc) {
      add({
        what: 'the amount the specimen receipt illustrates',
        page: '(not the page)',
        catalogSays: `owed(${specimenClass.rate_uc_per_hour}, ${receipt.specimen_metered_seconds}) is ${recomputed}, the specimen says ${receipt.specimen_charged_uc}`,
        suspect: 'the catalog',
        see: "spec/ledger.md §3.1 — a specimen may illustrate nothing that happened, but it may not illustrate arithmetic the meter would never produce",
      });
    }
    if (formatUc(receipt.specimen_charged_uc, 4) !== receipt.specimen_charged) {
      add({
        what: "the specimen receipt's own display string",
        page: '(not the page)',
        catalogSays: `${receipt.specimen_charged_uc} uc formats as ${formatUc(receipt.specimen_charged_uc, 4)}, the specimen prints ${receipt.specimen_charged}`,
        suspect: 'the catalog',
        see: 'test/harness/money.ts formatUc — the one formatter, so the page and the ledger round the same way',
      });
    }
  }

  /* The slip as rendered. Only the three fields a wrong figure could hide in: the machine,
   * because an invented card in the slip would otherwise pass (the prices table is not the
   * only place the page quotes hardware), the metered seconds, because the charge is
   * derived from them, and the charge itself. The timestamps and the truncated hash are
   * typography, and `findFabricatedProof` governs what a specimen may do with them. */

  const slipChecks: Array<[string, string, string]> = [
    ['machine', receipt.specimen_machine, 'specimen_machine'],
    ['charged', receipt.specimen_charged, 'specimen_charged'],
  ];
  for (const [label, expected, key] of slipChecks) {
    const shown = figures.heroFields[label];
    if (shown === undefined) continue;
    if (shown.toLowerCase() !== expected.toLowerCase()) {
      const named = shown.split('·')[0]?.trim() ?? shown;
      const known =
        label !== 'machine' || catalog.machine_classes.some((m) => m.display_name === named);
      add({
        what: `the ${label} on the specimen receipt`,
        page: shown,
        catalogSays: known ? expected : `"${named}" is not in the catalog, which lists ${listed.join(', ')}`,
        suspect: known ? 'the page' : 'either',
        see: known
          ? `published_examples.specimen_receipt.${key}`
          : 'a figure absent from the catalog is a gap in the catalog, not something a page author may invent',
      });
    }
  }

  const heroMetered = figures.heroFields['metered'];
  if (heroMetered !== undefined && !heroMetered.startsWith(`${receipt.specimen_metered_seconds} `)) {
    add({
      what: 'the metered seconds on the specimen receipt',
      page: heroMetered,
      catalogSays: `${receipt.specimen_metered_seconds} seconds`,
      suspect: 'the page',
      see: 'published_examples.specimen_receipt.specimen_metered_seconds — the charge is derived from it',
    });
  }

  /* Every meter row the page shows, against the one declared specimen. Page-driven: a
   * page with no meter rows is fine by this check, a page with a row nobody declared is
   * not. */

  const specimenRow = examples.specimen_meter_row;
  for (const row of figures.meter) {
    const what = (row[1] ?? '').trim();
    const shown = (row[3] ?? '').trim();
    if (what === '' && shown === '') continue;
    if (what !== specimenRow.specimen_what || shown !== specimenRow.specimen_displayed_as) {
      add({
        what: `the meter row "${what || '(blank)'}"`,
        page: `${what} ${shown}`,
        catalogSays: `${specimenRow.specimen_what} ${specimenRow.specimen_displayed_as} is the only declared specimen row`,
        suspect: 'the page',
        see: 'published_examples.specimen_meter_row — the page may show that row, or none; every row it does show must be a declared specimen',
      });
    }
  }

  /* 4. Every output row. */

  for (const row of figures.outputs) {
    const [name, whatYouGet, price] = row;
    if (name === undefined) continue;
    const found = catalog.models.find((m) => m.display_name === name);
    if (found === undefined) {
      add({
        what: `the output "${name}" on the page`,
        page: name,
        catalogSays: `not in the catalog, which lists ${catalog.models.map((m) => m.display_name).join(', ')}`,
        suspect: 'either',
        see: 'the catalog is the source of truth for every figure on the site',
      });
      continue;
    }
    // The page may render × where the fixture writes x.
    if ((whatYouGet ?? '').split('×').join('x') !== found.what_you_get) {
      add({ what: `${name} what-you-get`, page: String(whatYouGet), catalogSays: found.what_you_get, suspect: 'the page', see: 'models.what_you_get' });
    }
    if (price !== usd(found.price_uc_per_unit, 4)) {
      add({ what: `${name} price`, page: String(price), catalogSays: usd(found.price_uc_per_unit, 4), suspect: 'the page', see: 'models.price_uc_per_unit' });
    }
  }

  /* 3b. The other three specimens the page renders: a top-up, an agent's daily budget,
   * and a reservation slip. Each declares every figure twice — as micro-credits and as the
   * string the page prints — and each string is recomputed here with `formatUc`. A
   * specimen is allowed to illustrate something that never happened. It is not allowed to
   * illustrate arithmetic the product could not produce, or to print a display its own
   * amount does not format to. */

  const display = (uc: number, dp: 0 | 1 | 2 | 3 | 4 | 5 | 6, shown: string, key: string): void => {
    if (formatUc(uc, dp) === shown) return;
    add({
      what: `the display string on ${key}`,
      page: '(not the page)',
      catalogSays: `${uc} uc formats as ${formatUc(uc, dp)}, the specimen prints ${shown}`,
      suspect: 'the catalog',
      see: 'test/harness/money.ts formatUc — the one formatter, so a hand-typed display cannot drift from its own amount',
    });
  };

  const topup = examples.specimen_topup;
  display(topup.specimen_amount_uc, 0, topup.specimen_amount, 'specimen_topup.specimen_amount');
  display(topup.specimen_credited_uc, 0, topup.specimen_credited, 'specimen_topup.specimen_credited');
  if (topup.specimen_credited_uc !== topup.specimen_amount_uc) {
    add({
      what: 'the top-up specimen',
      page: '(not the page)',
      catalogSays: `it takes ${topup.specimen_amount_uc} uc and credits ${topup.specimen_credited_uc}`,
      suspect: 'the catalog',
      see: 'spec/ledger.md §1 — one credit is one US dollar. "Dollars, not points" is the claim the page makes, and this is the arithmetic of it',
    });
  }
  if (topup.specimen_amount_uc < examples.minimum_topup_uc) {
    add({
      what: 'the top-up specimen',
      page: '(not the page)',
      catalogSays: `${formatUc(topup.specimen_amount_uc, 2)} is below the ${formatUc(examples.minimum_topup_uc, 2)} minimum it illustrates`,
      suspect: 'the catalog',
      see: 'spec/ledger.md §2 — minimum top-up',
    });
  }

  const budget = examples.specimen_agent_budget;
  display(budget.specimen_budget_per_day_uc, 2, budget.specimen_budget_per_day, 'specimen_agent_budget.specimen_budget_per_day');
  display(budget.specimen_budget_per_day_uc, 4, budget.specimen_budget_shown_as, 'specimen_agent_budget.specimen_budget_shown_as');
  display(budget.specimen_spent_today_uc, 4, budget.specimen_spent_today, 'specimen_agent_budget.specimen_spent_today');
  if (budget.specimen_spent_today_uc > budget.specimen_budget_per_day_uc) {
    add({
      what: "the agent transcript's day's spend",
      page: '(not the page)',
      catalogSays: `${budget.specimen_spent_today} spent against a ${budget.specimen_budget_per_day} budget`,
      suspect: 'the catalog',
      see: 'spec/ledger.md §8 — a budget that has been exceeded is a bug on a page arguing the budget holds',
    });
  }
  const pictures = budget.specimen_spent_today_is_n_pictures;
  if (quoteUc(examples.one_picture_uc, pictures) !== budget.specimen_spent_today_uc) {
    add({
      what: "the agent transcript's day's spend",
      page: '(not the page)',
      catalogSays: `${pictures} pictures at ${formatUc(examples.one_picture_uc, 4)} is ${formatUc(quoteUc(examples.one_picture_uc, pictures), 4)}, the specimen says ${budget.specimen_spent_today}`,
      suspect: 'the catalog',
      see: 'published_examples.specimen_agent_budget — a day\'s spend that no number of real outputs adds up to is a fabrication with extra steps',
    });
  }

  const reservation = examples.specimen_reservation;
  display(reservation.specimen_locked_uc_per_hour, 3, reservation.specimen_rate_locked, 'specimen_reservation.specimen_rate_locked');
  display(reservation.specimen_going_rate_uc_per_hour, 3, reservation.specimen_going_rate, 'specimen_reservation.specimen_going_rate');
  const reserved = catalog.machine_classes.find(
    (m) => m.slug === reservation.specimen_machine_class_slug,
  );
  if (reserved === undefined) {
    add({
      what: 'the machine the reservation slip names',
      page: '(not the page)',
      catalogSays: `${reservation.specimen_machine_class_slug} is not a machine class; the catalog lists ${listed.join(', ')}`,
      suspect: 'the catalog',
      see: 'published_examples.specimen_reservation.specimen_machine_class_slug',
    });
  } else if (reserved.rate_uc_per_hour !== reservation.specimen_going_rate_uc_per_hour) {
    add({
      what: "the reservation slip's going rate",
      page: '(not the page)',
      catalogSays: `${reservation.specimen_machine_class_slug} is ${formatUc(reserved.rate_uc_per_hour, 3)}/hr, the slip says ${reservation.specimen_going_rate}/hr`,
      suspect: 'the catalog',
      see: 'machine_classes.rate_uc_per_hour — a slip may illustrate a rate nobody locked, but not a going rate we do not charge',
    });
  }
  if (reservation.specimen_locked_uc_per_hour >= reservation.specimen_going_rate_uc_per_hour) {
    add({
      what: "the reservation slip's locked rate",
      page: '(not the page)',
      catalogSays: `${reservation.specimen_rate_locked}/hr locked against a ${reservation.specimen_going_rate}/hr going rate`,
      suspect: 'the catalog',
      see: 'published_examples.specimen_reservation — a reservation that locked a worse rate than anyone can get today illustrates a product nobody would buy',
    });
  }

  /* 5. The rate cells must still show a price.
   *
   * Every check above and below refuses a figure that is not real; none of them refuses
   * a missing figure, so blanking the strip would pass them all. A price page has to
   * show prices. */

  const rateCells: Array<[string, string, string]> = [
    ['the cheapest machine in the live strip', figures.cheapestStrip, '#v-cheap'],
    ['one picture in the live strip', figures.picStrip, '#v-pic'],
  ];
  let blanked = false;
  for (const [what, value, selector] of rateCells) {
    if (/\$[0-9]/.test(value)) continue;
    blanked = true;
    add({
      what,
      page: value === '' ? '(empty)' : value,
      catalogSays: 'a price. This cell may not be blanked, zeroed or dashed out',
      suspect: 'the page',
      see: `${selector} — the fix for a fabricated figure is the true figure or no row, never a blanked price. A price page shows prices.`,
    });
  }

  if (!blanked && figures.picStrip !== usd(examples.one_picture_uc, 3)) {
    add({
      what: 'one picture in the live strip',
      page: figures.picStrip,
      catalogSays: usd(examples.one_picture_uc, 3),
      suspect: 'the page',
      see: 'published_examples.one_picture_uc',
    });
  }

  /* 6. And no figure outside a `specimen_` key is rendered on the page at all.
   *
   * Sections 1 to 5 each walk something the catalog knows about and ask whether the page
   * agrees, so they cannot see a figure nobody listed. This walks the page's own money
   * and asks of each token which of the permitted kinds it is: a price from the catalog,
   * a declared `specimen_`, or zero.
   *
   * Zero is permitted because it does not claim that anything happened. Everything else
   * is refused, wherever on the page it sits.
   */

  const permitted = new Map<string, string>();
  const permit = (token: string, why: string): void => {
    if (!permitted.has(token)) permitted.set(token, why);
  };
  const everyPrecision = (uc: number, why: string): void => {
    for (const dp of [0, 1, 2, 3, 4, 5, 6] as const) permit(usd(uc, dp), why);
  };
  for (const m of catalog.machine_classes) {
    everyPrecision(m.rate_uc_per_hour, `${m.slug} per hour`);
    permit(`$${m.rate_uc_per_second_display}`, `${m.slug} per second`);
  }
  for (const m of catalog.models) everyPrecision(m.price_uc_per_unit, `${m.slug} per ${m.unit}`);
  everyPrecision(examples.cheapest_machine_uc_per_hour, 'cheapest_machine_uc_per_hour');
  everyPrecision(examples.one_picture_uc, 'one_picture_uc');
  // A term of the product, fixed in spec/ledger.md §2, and as true today as a price: the
  // page prints it as $5, $5.00 and $5.0000 in different places.
  everyPrecision(examples.minimum_topup_uc, 'minimum_topup_uc');
  // The third kind. A target is a price intended and not yet charged, shown under a
  // heading such as "Target prices until the first machine runs" with "Coming soon" in
  // every row. `published_examples._scope` states the rule.
  //
  // As with a specimen, the display is declared beside the amount and must recompute
  // from it, so a hand-typed table cannot drift from its own figures. An undeclared
  // figure still fails.
  const targets = (examples as unknown as { target_machines?: { rows?: Array<Record<string, unknown>> } })
    .target_machines?.rows;
  if (Array.isArray(targets)) {
    for (const row of targets) {
      const uc = row['target_uc'];
      const shown = row['target_displayed_as'];
      const perSecond = row['per_second_displayed_as'];
      const label = String(row['label'] ?? 'a target');
      if (typeof uc === 'number' && typeof shown === 'string') {
        const dpRaw = String(shown).split('.')[1]?.length ?? 2;
        const dp = (dpRaw > 6 ? 6 : dpRaw) as 0 | 1 | 2 | 3 | 4 | 5 | 6;
        const recomputed = usd(uc, dp);
        if (recomputed !== shown) {
          add({
            what: `the target for ${label}`,
            page: shown,
            catalogSays: `${uc} uc, which formatUc renders as ${recomputed}`,
            suspect: 'the catalog',
            see: 'a declared target states its amount and its display, and the two must agree',
          });
        }
        everyPrecision(uc, `${label} target per hour`);
      }
      if (typeof perSecond === 'string') permit(perSecond, `${label} target per second`);
    }
  }
  const targetVoice = (examples as unknown as { target_voice_uc?: number }).target_voice_uc;
  if (typeof targetVoice === 'number') everyPrecision(targetVoice, 'target_voice_uc');

  permit(examples.specimen_receipt.specimen_charged, 'specimen_receipt.specimen_charged');
  permit(examples.specimen_meter_row.specimen_displayed_as, 'specimen_meter_row.specimen_displayed_as');
  permit(examples.specimen_topup.specimen_amount, 'specimen_topup.specimen_amount');
  permit(examples.specimen_topup.specimen_credited, 'specimen_topup.specimen_credited');
  permit(examples.specimen_agent_budget.specimen_budget_per_day, 'specimen_agent_budget');
  permit(examples.specimen_agent_budget.specimen_budget_shown_as, 'specimen_agent_budget');
  permit(examples.specimen_agent_budget.specimen_spent_today, 'specimen_agent_budget');
  permit(examples.specimen_reservation.specimen_rate_locked, 'specimen_reservation');
  permit(examples.specimen_reservation.specimen_going_rate, 'specimen_reservation');

  const undeclared = new Set<string>();
  for (const token of figures.moneyOnPage) {
    if (permitted.has(token)) continue;
    // Zero, at any precision and with any separators, is nothing-has-happened.
    if (Number(token.slice(1).split(',').join('')) === 0) continue;
    undeclared.add(token);
  }
  for (const token of undeclared) {
    add({
      what: `the figure ${token} rendered on the page`,
      page: token,
      catalogSays:
        'nothing. It is not a price in machine_classes or models, it is not a declared ' +
        'specimen_ key, it is not a declared target_ figure, and it is not zero',
      suspect: 'the page',
      see:
        'published_examples._scope — there are three kinds of figure and only three. If this ' +
        'is a price it belongs in the catalog; if it illustrates an artifact it belongs in ' +
        'a specimen_ key; if it is a price we intend and do not yet charge it belongs in a ' +
        'target_ key, beside an explicit not-yet marker; if it claims something happened it ' +
        'has to come from the API at runtime and ship as zero. A figure that is none of ' +
        'those four may not render.',
    });
  }

  return findings;
}

/** A report whose failure message a reader can act on without this conversation. */
export function formatSiteFindings(findings: SiteFinding[]): string {
  if (findings.length === 0) return 'every figure on the page agrees with the catalog';
  const lines = [`${findings.length} figure(s) disagree with the catalog:`, ''];
  for (const f of findings) {
    lines.push(`  ${f.what}`);
    lines.push(`    page        ${f.page}`);
    lines.push(`    catalog     ${f.catalogSays}`);
    lines.push(`    suspect     ${f.suspect}`);
    lines.push(`    see         ${f.see}`);
    lines.push('');
  }
  lines.push(
    'The catalog is the source of truth for every number on the site.',
  );
  return lines.join('\n');
}

/* -------------------------------------------------------------------------- */
/*  What has happened, as distinct from what we charge                        */
/* -------------------------------------------------------------------------- */

/**
 * The page's operating figures: numbers that assert a quantity of business that has
 * occurred.
 *
 * The split matters because the two kinds of figure need opposite guards:
 *
 * | Kind | Example | Guard |
 * |---|---|---|
 * | **What we charge** | `$0.07 / hr`, `$0.003` | True today. Assert it against the catalog. |
 * | **What has happened** | `METERED, LAST 24H $18,402.17`, `PAID OUT $11,205.40` | We have metered nothing and paid nobody. It must be zero. |
 *
 * This is a release gate: such figures sit under the heading "The meter is public",
 * which is the page's central promise. What makes a figure a false claim is being
 * presented as history, not being clickable.
 */
const OPERATING_FIGURES: Array<{ id: string; label: string; why: string }> = [
  {
    id: 'v-free',
    label: 'Machines free now',
    why: 'a count of inventory available this second — nothing is listed yet',
  },
  {
    id: 'v-met',
    label: 'Metered, last 24h',
    why: 'revenue metered in the last day. We have metered nothing.',
  },
  {
    id: 'v-met2',
    label: 'Last 24h, in the books box',
    why: 'the same claim, under the heading "The books are on screen"',
  },
  {
    id: 'v-paid',
    label: 'Paid out',
    why: 'money paid to providers. We have paid nobody.',
  },
  {
    id: 'v-kept',
    label: 'Kept',
    why: 'margin on business that has not happened — on the page whose claim is that the numbers are checkable',
  },
];

/** Literals in the script that are operating figures rather than prices. */
const OPERATING_LITERALS = ['machinesFree', 'collectedUc', 'paidOutUc', 'keptUc'];

/**
 * A value that asserts nothing. The markup may ship any of these and fill the real figure
 * from the API at runtime.
 */
const NEUTRAL = new Set(['', '—', '–', '-', '0', '$0', '$0.00', '$0.0000', '…', 'n/a', '—/hr']);

function assertsAQuantity(value: string): boolean {
  const trimmed = value.trim();
  if (NEUTRAL.has(trimmed)) return false;
  // Anything with a non-zero digit in it is a quantity.
  return /[1-9]/.test(trimmed);
}

export type HistoryFinding = {
  figure: string;
  shows: string;
  why: string;
  where: 'the markup' | 'the script';
};

/**
 * Operating figures the page **ships** as non-zero literals.
 *
 * It reads the source rather than the rendered DOM. A figure the page fills from
 * `/v1/public/books/summary` at runtime is a claim the API makes. A figure in the markup
 * or in a script literal is shipped with the page and served to a visitor with no
 * network.
 *
 * This invariant also holds after launch: real numbers come from the API, and the markup
 * still ships zeros.
 */
/**
 * How many of the operating slots this page actually has, by the vocabulary above.
 *
 * Zero means the guard looked at nothing, not that the page is clean, and the caller
 * must treat that as "could not run", as `check-site.ts` does for `monoCards`. A page
 * that names its operating figures with ids and literals outside this vocabulary would
 * otherwise return no findings while shipping non-zero counters.
 */
export function countOperatingSlots(source: string): number {
  const literals = parseScriptLiterals(source);
  return (
    OPERATING_FIGURES.filter((figure) => markupValue(source, figure.id) !== null).length +
    OPERATING_LITERALS.filter((name) => literals[name] !== undefined).length
  );
}

export function findFabricatedHistory(source: string): HistoryFinding[] {
  const findings: HistoryFinding[] = [];

  for (const figure of OPERATING_FIGURES) {
    const value = markupValue(source, figure.id);
    if (value === null) continue; // the figure is not on the page at all, which is fine
    if (assertsAQuantity(value)) {
      findings.push({ figure: figure.label, shows: value, why: figure.why, where: 'the markup' });
    }
  }

  const literals = parseScriptLiterals(source);
  for (const name of OPERATING_LITERALS) {
    const value = literals[name];
    if (value !== undefined && value !== 0) {
      findings.push({
        figure: `${name}, in the script`,
        shows: name.endsWith('Uc') ? formatUc(value, 2) : String(value),
        why:
          'a starting value for a live counter. Start it at zero and let the API be the ' +
          'first thing that claims a number.',
        where: 'the script',
      });
    }
  }

  return findings;
}

/**
 * A specimen artifact, such as the hero receipt or the meter table, is permitted. It may
 * not link, and it may not carry a tick implying a verification that never ran. A
 * truncated hash is typography; a hash that resolves, or a tick beside one, is a claim
 * that something was checked.
 */
export function findFabricatedProof(source: string): HistoryFinding[] {
  const findings: HistoryFinding[] = [];

  const blocks: Array<{ name: string; pattern: RegExp }> = [
    { name: 'the hero receipt', pattern: /<div class="hero-slip">[\s\S]*?<\/div>\s*<\/div>/ },
    { name: 'the public meter table', pattern: /<table[\s\S]*?<\/table>/g },
  ];

  for (const block of blocks) {
    for (const match of source.matchAll(new RegExp(block.pattern.source, 'g'))) {
      const text = match[0];
      // Only the blocks that actually show a seal or proof hash are in scope.
      if (!/0x[0-9a-f]{2}/i.test(text)) continue;

      for (const tick of ['✓', '✔', '✅']) {
        if (text.includes(tick)) {
          findings.push({
            figure: block.name,
            shows: `a "${tick}" beside a hash`,
            why: 'a tick implies a verification that never ran. A specimen may show a truncated hash as typography and nothing more.',
            where: 'the markup',
          });
        }
      }

      const links = [...text.matchAll(/<a [^>]*href="([^"]+)"/g)].map((m) => m[1]!);
      for (const href of links) {
        if (/0x[0-9a-f]{8}/i.test(href) || /explorer|etherscan|tx\//i.test(href)) {
          findings.push({
            figure: block.name,
            shows: `a link to ${href}`,
            why: 'a specimen may not link. A proof link that does not resolve is worse than no link on a page arguing that proof resolves.',
            where: 'the markup',
          });
        }
      }

      if (/0x[0-9a-f]{40,}/i.test(text)) {
        findings.push({
          figure: block.name,
          shows: 'a full-length hash',
          why: 'a full-length hash looks resolvable. Truncate it, as the specimens in the catalog fixture do.',
          where: 'the markup',
        });
      }
    }
  }

  return findings;
}

export function formatHistoryFindings(findings: HistoryFinding[]): string {
  if (findings.length === 0) {
    return 'the page claims nothing about business that has not happened';
  }
  const lines = [
    `${findings.length} figure(s) on the page claim something that has not happened:`,
    '',
  ];
  for (const f of findings) {
    lines.push(`  ${f.figure}`);
    lines.push(`    shows       ${f.shows}`);
    lines.push(`    in          ${f.where}`);
    lines.push(`    why it is a claim  ${f.why}`);
    lines.push('');
  }
  lines.push(
    'These are claims about the world, not about our price list. Prices are true today\n' +
      'and are checked against the catalog; these are not. Ship a neutral value in the\n' +
      'markup and let the API be the first thing that claims a number — which is also why\n' +
      'this check reads the source and not the rendered page.',
  );
  return lines.join('\n');
}

/**
 * Records shown without saying they are examples.
 *
 * An illustrative specimen is permitted; a fabricated record presented as something that
 * happened is not. What separates the two is not what the card contains (a specimen
 * receipt legitimately shows a time, a charge and a truncated hash) but whether its
 * frame says so.
 *
 * The subject is any mono card that renders a record: an id, a time, a money amount, a
 * rate, a window or a hash. Each such card carries its own marker, not the section's,
 * because once one card says "example" an unmarked card beside it reads as real by
 * contrast.
 *
 * The meter table has its own clause: it is rows rather than a card, and one phrase in
 * that section is enough because the rows are visibly one list.
 */
const MARKER = /example|specimen|illustrat|not live|sample|what (a|one) .{0,20}looks like|for now/i;

/** What makes a block a record rather than decoration. */
const RECORD_KINDS: Array<{ shows: string; pattern: RegExp }> = [
  { shows: 'a time', pattern: /\d{1,2}:\d{2}/ },
  { shows: 'an id', pattern: /#[0-9a-f]{4,}/i },
  { shows: 'a hash', pattern: /0x[0-9a-f]{2,}/i },
  { shows: 'a charge', pattern: /\$\d/ },
  { shows: 'a rate', pattern: /\/\s?hr\b/ },
  { shows: 'a window', pattern: /\b20\d{2}\b/ },
];

export type MonoCard = {
  /** The class attribute, so a finding can name the card a reader has to find. */
  classes: string;
  /** The card's markup, outermost element included. */
  html: string;
  /** Its text, tags stripped. */
  text: string;
  /** Which record kinds it renders, in the order listed above. Empty means decoration. */
  shows: string[];
};

/**
 * The page's mono cards — the framed `slip` blocks the page shows artifacts in.
 *
 * Outermost only: a receipt is one card, not one card per row. This is coupled to the
 * page's own vocabulary (`slip`, `card`): renaming the class would hide every card from
 * this guard. `check-site.ts` therefore refuses to report success when it finds no
 * record-bearing card at all, as `readSiteFigures` throws when it cannot find two price
 * tables.
 */
export function monoCards(source: string): MonoCard[] {
  const cards: MonoCard[] = [];
  let searchFrom = 0;

  for (const open of source.matchAll(/<(div|figure|aside)\b[^>]*class="([^"]*)"/g)) {
    const index = open.index;
    if (index < searchFrom) continue; // inside a card already taken
    const classes = open[2] ?? '';
    if (!/\bslip|\bcard/.test(classes)) continue;

    const tag = open[1] ?? 'div';
    const html = blockOf(source, index, tag);
    const text = html
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    cards.push({
      classes,
      html,
      text,
      shows: RECORD_KINDS.filter((k) => k.pattern.test(text)).map((k) => k.shows),
    });
    searchFrom = index + html.length;
  }

  return cards;
}

/** The markup of one element, from its opening tag to the matching close. */
function blockOf(source: string, from: number, tag: string): string {
  const tags = new RegExp(`<${tag}\\b|</${tag}>`, 'g');
  tags.lastIndex = from;
  let depth = 0;
  let match = tags.exec(source);
  while (match !== null) {
    if (match[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) return source.slice(from, match.index + match[0].length);
    } else {
      depth += 1;
    }
    match = tags.exec(source);
  }
  // An unclosed tag: take the rest, so a malformed page is reported rather than skipped.
  return source.slice(from);
}

export function findUnmarkedRecords(source: string): HistoryFinding[] {
  const findings: HistoryFinding[] = [];

  // The public meter's section, from its heading to the end of its table.
  const meterSection = /The meter is public[\s\S]*?<\/table>/.exec(source);
  if (meterSection !== null) {
    const section = meterSection[0];
    const rows = [...section.matchAll(/<tr><th scope="row">\d{2}:\d{2}:\d{2}<\/th>/g)].length;
    if (rows > 0 && !MARKER.test(section)) {
      findings.push({
        figure: 'the public meter table',
        shows: `${rows} timestamped charge(s), unmarked`,
        why:
          'each row asserts that a charge happened at a time and was sealed. Nothing has ' +
          'been metered. The fix is to say what the rows ' +
          'are — one phrase matching "example" or "specimen" in the section is enough.',
        where: 'the markup',
      });
    }
  }

  for (const card of monoCards(source)) {
    if (card.shows.length === 0) continue;
    if (MARKER.test(card.html)) continue;
    findings.push({
      figure: `the mono card ${JSON.stringify(card.classes)}`,
      shows: `${card.shows.join(', ')}, unmarked`,
      why:
        'a framed card showing a record reads as a record that happened, and this one does ' +
        'not say otherwise. The marker goes in the card itself, not in the section: once ' +
        'one card says example, an unmarked card beside it reads as the real one by ' +
        'contrast, which is the whole reason both are marked. SPECIMEN in the card\'s own ' +
        'mono-label vocabulary reads more like a true artifact format, not less.',
      where: 'the markup',
    });
  }

  return findings;
}

