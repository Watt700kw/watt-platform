#!/usr/bin/env node
/**
 * Emit the seed catalog as portable SQL.
 *
 * `test/harness/fixtures/catalog.json` is the one source for the machine classes, the
 * offers and the model registry, and it carries the exact figures published on the
 * landing page. This turns it into `INSERT` statements so development, test and the site
 * agree by construction.
 *
 *     node scripts/seed-dev.ts > seed.sql
 *     node scripts/seed-dev.ts --check      validate the fixture and print a summary
 *
 * The SQL is deliberately engine-neutral: no `ON CONFLICT`, no `RETURNING`, no vendor
 * types (`spec/ledger.md` §5.2). Ids are generated here so the output is deterministic
 * and a re-run produces a byte-identical file.
 */

import { idFactory } from '../test/harness/ids.ts';
import { formatUc, owed } from '../test/harness/money.ts';
import type { SeedCatalog } from '../test/harness/catalog.ts';

/**
 * The catalog is imported **dynamically**, after the environment check below.
 *
 * `test/harness/catalog.ts` throws at import time when WATT_ENV is production or
 * staging, so nothing can import the fixture there. This script checks the environment
 * first and prints a sentence rather than a stack trace. Both locks still hold.
 */
let catalog: SeedCatalog;

const ids = idFactory({ seed: 20_261_127 });
const NOW = '2026-11-27T14:00:00.000Z';

function q(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function row(table: string, columns: Record<string, string | number | boolean | null>): string {
  const keys = Object.keys(columns);
  const values = keys.map((k) => {
    const v = columns[k] ?? null;
    if (v === null) return 'NULL';
    if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
    if (typeof v === 'number') {
      if (!Number.isInteger(v)) throw new Error(`${table}.${k} is not an integer: ${v}`);
      return String(v);
    }
    return q(v);
  });
  return `INSERT INTO ${table} (${keys.join(', ')}) VALUES (${values.join(', ')});`;
}

function validate(): string[] {
  const problems: string[] = [];

  /** Classes the fixture declares as deliberately sold under cost. */

  const lossLeaders: Record<string, string> =

    (catalog as unknown as { _loss_leaders?: { classes?: Record<string, string> } })._loss_leaders

      ?.classes ?? {};


  for (const m of catalog.machine_classes) {
    if (!Number.isInteger(m.rate_uc_per_hour) || m.rate_uc_per_hour <= 0) {
      problems.push(`${m.slug}: rate_uc_per_hour must be a positive integer`);
    }
    if (!Number.isInteger(m.provider_cost_uc_per_hour) || m.provider_cost_uc_per_hour < 0) {
      problems.push(`${m.slug}: provider_cost_uc_per_hour must be a non-negative integer`);
    }
    if (m.provider_cost_uc_per_hour >= m.rate_uc_per_hour) {
      /* Unless it is a decision. `_loss_leaders` names the classes an owner chose to
       * sell under cost, each with the per-hour figure, under the same rule as the
       * guard. */
      if (lossLeaders[m.slug] === undefined) {
        problems.push(`${m.slug}: provider cost is not below the published rate — that is a loss per hour`);
      }
    }
    if (!catalog.machine_offers.some((o) => o.machine_class_slug === m.slug)) {
      problems.push(`${m.slug}: no offer, so nothing can ever be rented`);
    }
  }

  for (const o of catalog.machine_offers) {
    if (!catalog.machine_classes.some((m) => m.slug === o.machine_class_slug)) {
      problems.push(`offer ${o.provider_sku}: no such machine class ${o.machine_class_slug}`);
    }
    if (!catalog.providers.some((p) => p.slug === o.provider_slug)) {
      problems.push(`offer ${o.provider_sku}: no such provider ${o.provider_slug}`);
    }
  }

  for (const m of catalog.models) {
    if (!Number.isInteger(m.price_uc_per_unit) || m.price_uc_per_unit <= 0) {
      problems.push(`${m.slug}: price_uc_per_unit must be a positive integer`);
    }
    if (m.provider_cost_uc_per_unit >= m.price_uc_per_unit) {
      problems.push(`${m.slug}: provider cost is not below the price — that is a loss per output`);
    }
    if (!catalog.providers.some((p) => p.slug === m.provider_slug)) {
      problems.push(`${m.slug}: no such provider ${m.provider_slug}`);
    }
    if (m.max_unit_count < m.min_unit_count) {
      problems.push(`${m.slug}: max_unit_count is below min_unit_count`);
    }
  }

  // The specimen receipt must still be what the arithmetic produces. It is a specimen of
  // a product artifact, not a record of a charge, but the figure it illustrates has to be
  // one the meter would produce.
  const receipt = catalog.published_examples.specimen_receipt;
  const named = catalog.machine_classes.find(
    (m) => m.slug === receipt.specimen_machine_class_slug,
  );
  if (named === undefined) {
    problems.push(`specimen_receipt names ${receipt.specimen_machine_class_slug}, which is not a class`);
    return problems;
  }
  const rate = named.rate_uc_per_hour;
  if (rate !== receipt.specimen_rate_uc_per_hour) {
    problems.push(
      `specimen_receipt says ${receipt.specimen_rate_uc_per_hour} uc/hr but ` +
        `${receipt.specimen_machine_class_slug} is ${rate}`,
    );
  }
  if (owed(rate, receipt.specimen_metered_seconds) !== receipt.specimen_charged_uc) {
    problems.push('the specimen receipt figure no longer matches spec/ledger.md §3.1');
  }

  return problems;
}

function emit(): string {
  const out: string[] = [];
  out.push('-- WATT seed data. Generated by scripts/seed-dev.ts from');
  out.push('-- test/harness/fixtures/catalog.json. Do not edit by hand; edit the fixture.');
  out.push('--');
  out.push('-- ######################################################################');
  out.push('-- #  EVERY PROVIDER COST BELOW IS INVENTED.                            #');
  out.push('-- #                                                                    #');
  out.push('-- #  All six machine classes sit at exactly 4300 basis points over      #');
  out.push('-- #  cost. Real provider cost varies per card. Do not load this into    #');
  out.push('-- #  anything whose numbers anyone will read: the public books publish #');
  out.push('-- #  margin on a page whose whole claim is that the figures are        #');
  out.push('-- #  checkable.                                                        #');
  out.push('-- #                                                                    #');
  out.push('-- #  Replace them with measured figures before any release.            #');
  out.push('-- ######################################################################');
  out.push('--');
  out.push('-- Every money value here is an integer number of micro-credits.');
  out.push('-- Engine-neutral on purpose: this script does not presume a database engine.');
  out.push('');
  out.push('BEGIN;');
  out.push('');

  const providerIds = new Map<string, string>();
  out.push('-- providers');
  for (const p of catalog.providers) {
    const id = ids.next('provider');
    providerIds.set(p.slug, id);
    out.push(
      row('providers', {
        id,
        slug: p.slug,
        display_name: p.display_name,
        kind: p.kind,
        enabled: p.enabled,
        priority: p.priority,
        settlement: p.settlement,
        created_at: NOW,
        updated_at: NOW,
      }),
    );
  }

  const classIds = new Map<string, string>();
  out.push('');
  out.push('-- machine classes: the published catalog');
  for (const m of catalog.machine_classes) {
    const id = ids.next('machineClass');
    classIds.set(m.slug, id);
    out.push(
      `-- ${m.display_name}: ${formatUc(m.rate_uc_per_hour, 2)}/hour, cost ${formatUc(m.provider_cost_uc_per_hour, 6)}/hour`,
    );
    out.push(
      row('machine_classes', {
        id,
        slug: m.slug,
        display_name: m.display_name,
        memory_gb: m.memory_gb,
        vcpus: m.vcpus,
        ram_gb: m.ram_gb,
        disk_gb: m.disk_gb,
        rate_uc_per_hour: m.rate_uc_per_hour,
        provider_cost_uc_per_hour: m.provider_cost_uc_per_hour,
        state: m.state,
        sort_order: m.sort_order,
        rate_updated_at: NOW,
        created_at: NOW,
        updated_at: NOW,
      }),
    );
  }

  out.push('');
  out.push('-- offers: per-provider availability and cost');
  for (const o of catalog.machine_offers) {
    out.push(
      row('machine_offers', {
        id: ids.next('machineOffer'),
        machine_class_id: classIds.get(o.machine_class_slug) ?? null,
        provider_id: providerIds.get(o.provider_slug) ?? null,
        provider_sku: o.provider_sku,
        region: o.region,
        available: o.available,
        available_count: o.available_count,
        provider_cost_uc_per_hour: o.provider_cost_uc_per_hour,
        observed_at: NOW,
        created_at: NOW,
        updated_at: NOW,
      }),
    );
  }

  out.push('');
  out.push('-- models: price per output and provider cost per output, so margin is known per unit');
  for (const m of catalog.models) {
    out.push(`-- ${m.display_name}: ${formatUc(m.price_uc_per_unit, 4)} per ${m.unit}`);
    out.push(
      row('models', {
        id: ids.next('model'),
        slug: m.slug,
        display_name: m.display_name,
        kind: m.kind,
        what_you_get: m.what_you_get,
        unit: m.unit,
        price_uc_per_unit: m.price_uc_per_unit,
        provider_cost_uc_per_unit: m.provider_cost_uc_per_unit,
        provider_id: providerIds.get(m.provider_slug) ?? null,
        provider_model_ref: m.provider_model_ref,
        max_prompt_chars: m.max_prompt_chars,
        min_unit_count: m.min_unit_count,
        max_unit_count: m.max_unit_count,
        params_schema: JSON.stringify(m.params_schema),
        output_content_type: m.output_content_type,
        state: m.state,
        sort_order: m.sort_order,
        created_at: NOW,
        updated_at: NOW,
      }),
    );
  }

  out.push('');
  out.push('COMMIT;');
  out.push('');
  return out.join('\n');
}

async function main(): Promise<number> {
  // Checked before the dynamic import, so the reader gets a sentence rather than a
  // stack trace. Seeding is the step that would actually put invented provider costs
  // into a database, so this is the lock that matters most of the three.
  const environment = (process.env['WATT_ENV'] ?? '').toLowerCase();
  if (['production', 'prod', 'staging'].includes(environment)) {
    console.error(
      `seed-dev: refusing to run with WATT_ENV="${environment}".\n\n` +
        `  Every provider cost in test/harness/fixtures/catalog.json is invented — all six\n` +
        `  machine classes sit at exactly 4300 basis points over cost. The public books\n` +
        `  publish margin on a page whose whole claim is that the numbers are checkable, so\n` +
        `  this data must not be seeded anywhere real.`,
    );
    return 1;
  }

  ({ catalog } = await import('../test/harness/catalog.ts'));

  const problems = validate();
  if (problems.length > 0) {
    console.error(`seed-dev: the catalog fixture has ${problems.length} problem(s)\n`);
    for (const p of problems) console.error(`  ${p}`);
    return 1;
  }

  if (process.argv.includes('--check')) {
    console.log('seed-dev: catalog fixture is valid');
    console.log(`  providers        ${catalog.providers.length}`);
    console.log(`  machine classes  ${catalog.machine_classes.length}`);
    console.log(`  offers           ${catalog.machine_offers.length}`);
    console.log(`  models           ${catalog.models.length}`);
    console.log('');
    for (const m of catalog.machine_classes) {
      const marginBps = ((m.rate_uc_per_hour - m.provider_cost_uc_per_hour) * 10_000) / m.rate_uc_per_hour;
      console.log(
        `  ${m.slug.padEnd(14)} ${formatUc(m.rate_uc_per_hour, 2).padStart(8)}/hr  ` +
          `${String(m.memory_gb).padStart(3)} gb  margin ${Math.floor(marginBps)} bps`,
      );
    }
    return 0;
  }

  /**
   * `--apply` runs the SQL against `$DATABASE_URL` instead of printing it.
   *
   * Printing is right for review and for a migration you want to read before it runs.
   * `--apply` is for a container shell on a hosting platform, where there is no `psql`
   * and no way to pipe a file in.
   *
   * It refuses under `WATT_ENV=production` for the same reason
   * `test/harness/catalog.ts` does: every provider cost in the fixture is invented and
   * the file says so in its own first field. A demo deployment is not production and
   * says so by not setting the variable.
   */
  if (process.argv.includes('--apply')) {
    const env = (process.env['WATT_ENV'] ?? '').toLowerCase();
    if (['production', 'prod', 'staging'].includes(env)) {
      console.error(
        `seed-dev: refusing to apply invented provider costs with WATT_ENV=${env}. ` +
          'See the _placeholder block in test/harness/fixtures/catalog.json.',
      );
      return 1;
    }
    const url = process.env['DATABASE_URL'];
    if (url === undefined || url === '') {
      console.error('seed-dev: --apply needs DATABASE_URL.');
      return 1;
    }
    const { Pool } = await import('../src/ledger/db.ts');
    const pool = Pool.fromUrl(url, { max: 2 });
    try {
      await pool.query(emit());
      const models = await pool.one<{ n: number }>('SELECT count(*)::int AS n FROM models');
      const classes = await pool.one<{ n: number }>('SELECT count(*)::int AS n FROM machine_classes');
      console.log(`seed-dev: applied. ${models?.n ?? 0} models, ${classes?.n ?? 0} machine classes.`);
    } finally {
      await pool.end();
    }
    return 0;
  }

  process.stdout.write(emit());
  return 0;
}

process.exit(await main());
