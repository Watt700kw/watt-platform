/**
 * The seed catalog: machine classes, offers and models.
 *
 * Loaded from `fixtures/catalog.json`, which is also what `scripts/seed-dev.ts` loads
 * and what the figures on the landing page are drawn from. One source, so the site, the
 * seeded database and the tests cannot drift apart.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import type { ProviderOffer } from './provider.ts';

const here = dirname(fileURLToPath(import.meta.url));

export type SeedProvider = {
  slug: string;
  display_name: string;
  kind: 'compute' | 'model';
  enabled: boolean;
  priority: number;
  settlement: 'fiat_invoice' | 'prepaid' | 'on_chain';
};

export type SeedMachineClass = {
  slug: string;
  display_name: string;
  memory_gb: number;
  vcpus: number;
  ram_gb: number;
  disk_gb: number;
  rate_uc_per_hour: number;
  provider_cost_uc_per_hour: number;
  rate_uc_per_second_display: string;
  state: 'listed' | 'hidden' | 'retired';
  sort_order: number;
};

export type SeedMachineOffer = {
  provider_slug: string;
  machine_class_slug: string;
  provider_sku: string;
  region: string | null;
  available: boolean;
  available_count: number;
  provider_cost_uc_per_hour: number;
};

export type SeedModel = {
  slug: string;
  display_name: string;
  kind: 'image' | 'clip' | 'voice';
  what_you_get: string;
  unit: 'image' | 'five_seconds' | 'hundred_words';
  price_uc_per_unit: number;
  provider_cost_uc_per_unit: number;
  provider_slug: string;
  provider_model_ref: string;
  max_prompt_chars: number;
  min_unit_count: number;
  max_unit_count: number;
  output_content_type: string;
  state: 'listed' | 'hidden' | 'retired';
  sort_order: number;
  params_schema: Record<string, unknown>;
};

export type PlaceholderNotice = {
  is_placeholder?: boolean;
  reason?: string[];
  blocking_decision?: string;
  what_to_do?: string[];
  uniform_markup_basis_points?: number;
};

export type SpecimenReceipt = {
  _not_a_record: string[];
  specimen_display_number: string;
  specimen_machine: string;
  specimen_started_at: string;
  specimen_stopped_at: string;
  specimen_metered: string;
  specimen_charged: string;
  specimen_sealed_hour: string;
  specimen_proof_truncated: string;
  specimen_proof_note: string;
  specimen_machine_class_slug: string;
  specimen_metered_seconds: number;
  specimen_rate_uc_per_hour: number;
  specimen_charged_uc: number;
};

export type SpecimenMeterRow = {
  _not_a_record: string[];
  specimen_what: string;
  specimen_machine_class_slug: string;
  specimen_metered_seconds: number;
  specimen_charged_uc: number;
  specimen_displayed_as: string;
};

export type SpecimenTopup = {
  _not_a_record: string[];
  specimen_amount: string;
  specimen_amount_uc: number;
  specimen_credited: string;
  specimen_credited_uc: number;
};

export type SpecimenAgentBudget = {
  _not_a_record: string[];
  specimen_budget_per_day: string;
  specimen_budget_per_day_uc: number;
  specimen_budget_shown_as: string;
  specimen_spent_today: string;
  specimen_spent_today_uc: number;
  specimen_spent_today_is_n_pictures: number;
};

export type SpecimenReservation = {
  _not_a_record: string[];
  specimen_machine_class_slug: string;
  specimen_machine: string;
  specimen_hours: number;
  specimen_rate_locked: string;
  specimen_locked_uc_per_hour: number;
  specimen_going_rate: string;
  specimen_going_rate_uc_per_hour: number;
};

/**
 * The kinds of figure the page may show.
 *
 * A **price** is true today: it comes from `machine_classes` or `models`, or it is a term
 * of the product fixed in the spec (`minimum_topup_uc`, `spec/ledger.md` §2). A
 * **specimen** is an illustration of a product artifact, prefixed `specimen_`, declaring
 * each figure twice: as micro-credits and as the exact string the page prints, which
 * `check-site.ts` recomputes with `formatUc`, so a hand-typed display cannot drift from
 * its own amount.
 *
 * `check-site.ts` §6 enforces the division from the page side: every money figure in
 * the rendered text must be a price, a declared specimen, a declared target, or zero.
 *
 * Operating history (collected, paid out, kept) is never a fixture. A page rendering
 * such figures would agree with the fixture and pass the guard. The public books derive
 * them from `ledger_postings`.
 */
/**
 * A price intended and not yet charged, declared in `published_examples._scope`. A
 * machine table headed "Target prices until the first machine runs", with every row
 * reading "Coming soon", is neither a price (not true today) nor a specimen (it
 * illustrates no artifact). The display is declared beside the amount and must recompute
 * from it, exactly as a specimen's does.
 */
export type TargetMachine = {
  label: string;
  memory: string;
  target_uc: number;
  target_displayed_as: string;
  per_second_displayed_as: string;
};

export type PublishedExamples = {
  _scope: string[];
  /** Absent until a lineup is declared; deleted when real prices land in machine_classes. */
  target_machines?: { _comment: string[]; rows: TargetMachine[] };
  target_voice_uc?: number;
  cheapest_machine_uc_per_hour: number;
  one_picture_uc: number;
  /** The product's minimum top-up. Normative: `spec/ledger.md` §2 and `errors.md` §6. */
  minimum_topup_uc: number;
  specimen_receipt: SpecimenReceipt;
  specimen_meter_row: SpecimenMeterRow;
  specimen_meter_seal: { _not_a_record: string[]; specimen_seal_truncated: string };
  specimen_buybacks: { _not_a_record: string[]; rows: unknown[] };
  specimen_topup: SpecimenTopup;
  specimen_agent_budget: SpecimenAgentBudget;
  specimen_reservation: SpecimenReservation;
};

export type SeedCatalog = {
  _placeholder?: PlaceholderNotice;
  providers: SeedProvider[];
  machine_classes: SeedMachineClass[];
  machine_offers: SeedMachineOffer[];
  models: SeedModel[];
  published_examples: PublishedExamples;
};

/**
 * Environments where this fixture must never be loaded.
 *
 * Its provider costs are placeholders, every class sits at the same markup, and the
 * public books publish margin. Refusing to load is the second of three locks; the others
 * are `scripts/guard-placeholder.ts`, which refuses a release while the data is
 * synthetic, and `scripts/seed-dev.ts`, which refuses to emit SQL here.
 */
const FORBIDDEN_ENVIRONMENTS = ['production', 'prod', 'staging'];

export class PlaceholderCatalogRefused extends Error {
  constructor(environment: string) {
    super(
      `The seed catalog is placeholder data and WATT_ENV is "${environment}". ` +
        `Every provider cost in test/harness/fixtures/catalog.json is invented — all six ` +
        `machine classes sit at exactly 4300 basis points over cost — and the public books ` +
        `publish margin on a page whose whole claim is that the numbers are checkable. ` +
        `Load real figures from the provider adapters and the model registry instead. ` +
        `See the _placeholder block in the fixture.`,
    );
    this.name = 'PlaceholderCatalogRefused';
  }
}

export function loadCatalog(path = join(here, 'fixtures', 'catalog.json')): SeedCatalog {
  const environment = (process.env['WATT_ENV'] ?? '').toLowerCase();
  if (FORBIDDEN_ENVIRONMENTS.includes(environment)) {
    throw new PlaceholderCatalogRefused(environment);
  }
  return JSON.parse(readFileSync(path, 'utf8')) as SeedCatalog;
}

/**
 * The seed catalog.
 *
 * Importing this module throws in production or staging, so that placeholder provider
 * costs cannot reach a page that publishes margin. See `PlaceholderCatalogRefused`.
 */
export const catalog: SeedCatalog = loadCatalog();

/** The placeholder notice, or null once the figures are real. */
export function placeholderNotice(): PlaceholderNotice | null {
  return catalog._placeholder?.is_placeholder === true ? catalog._placeholder : null;
}

export function machineClass(slug: string): SeedMachineClass {
  const found = catalog.machine_classes.find((m) => m.slug === slug);
  if (!found) throw new Error(`no machine class ${slug} in the seed catalog`);
  return found;
}

export function model(slug: string): SeedModel {
  const found = catalog.models.find((m) => m.slug === slug);
  if (!found) throw new Error(`no model ${slug} in the seed catalog`);
  return found;
}

/** Offers in the shape `FakeComputeProvider` serves them. */
export function offersFor(providerSlug: string, observedAt: string): ProviderOffer[] {
  return catalog.machine_offers
    .filter((o) => o.provider_slug === providerSlug)
    .map((o) => ({
      providerSku: o.provider_sku,
      machineClassSlug: o.machine_class_slug,
      region: o.region,
      available: o.available,
      availableCount: o.available_count,
      providerCostUcPerHour: o.provider_cost_uc_per_hour,
      observedAt,
    }));
}

/**
 * `watt/auto`: the cheapest listed class with at least `minMemoryGb`. Returns null when
 * nothing fits, which the API reports as `machine_auto_no_fit`.
 */
export function cheapestThatFits(minMemoryGb: number): SeedMachineClass | null {
  const candidates = catalog.machine_classes
    .filter((m) => m.state === 'listed' && m.memory_gb >= minMemoryGb)
    .sort((a, b) => a.rate_uc_per_hour - b.rate_uc_per_hour);
  return candidates[0] ?? null;
}

/**
 * The retry target after a machine never answers: the next cheapest with at least the
 * same memory as the one that failed.
 */
export function nextCheapestAtLeast(failedSlug: string): SeedMachineClass | null {
  const failed = machineClass(failedSlug);
  const candidates = catalog.machine_classes
    .filter(
      (m) =>
        m.state === 'listed' &&
        m.slug !== failed.slug &&
        m.memory_gb >= failed.memory_gb &&
        m.rate_uc_per_hour >= failed.rate_uc_per_hour,
    )
    .sort((a, b) => a.rate_uc_per_hour - b.rate_uc_per_hour);
  return candidates[0] ?? null;
}
