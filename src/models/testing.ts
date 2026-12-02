/**
 * Model fixtures for the model layer's tests.
 *
 * The figures come from `test/harness/fixtures/catalog.json`, not from literals here. A
 * provider cost is not published and is what a pricing review changes, so hard-coding
 * it would turn a pricing decision into a failing test. Published figures, such as
 * `3000` uc for a picture (the `$0.003` on the landing page), are pinned only in the
 * tests that assert them.
 */

import { catalog, type SeedModel } from '#harness/catalog';
import { newId } from '../ledger/ids.ts';
import type { ModelKind, ModelRecord, ModelState, ModelUnit } from './types.ts';

/** Deterministic, so a failing test prints the same ids every run. */
const MODEL_IDS = new Map<string, string>();

function idFor(slug: string): string {
  const existing = MODEL_IDS.get(slug);
  if (existing !== undefined) return existing;
  const id = newId('model');
  MODEL_IDS.set(slug, id);
  return id;
}

const PROVIDER_IDS = new Map<string, string>();

export function providerIdFor(slug: string): string {
  const existing = PROVIDER_IDS.get(slug);
  if (existing !== undefined) return existing;
  const id = newId('provider');
  PROVIDER_IDS.set(slug, id);
  return id;
}

/** One catalog row as a `ModelRecord`. */
export function recordFromSeed(seed: SeedModel, overrides: Partial<ModelRecord> = {}): ModelRecord {
  return {
    id: idFor(seed.slug),
    slug: seed.slug,
    displayName: seed.display_name,
    kind: seed.kind as ModelKind,
    whatYouGet: seed.what_you_get,
    unit: seed.unit as ModelUnit,
    priceUcPerUnit: seed.price_uc_per_unit,
    providerCostUcPerUnit: seed.provider_cost_uc_per_unit,
    providerId: providerIdFor(seed.provider_slug),
    providerModelRef: seed.provider_model_ref,
    maxPromptChars: seed.max_prompt_chars,
    minUnitCount: seed.min_unit_count,
    maxUnitCount: seed.max_unit_count,
    paramsSchema: seed.params_schema,
    outputContentType: seed.output_content_type,
    state: seed.state as ModelState,
    sortOrder: seed.sort_order,
    ...overrides,
  };
}

/** Every model in the seed catalog, as records. */
export function seedModelRecords(): ModelRecord[] {
  return catalog.models.map((seed) => recordFromSeed(seed));
}

/** One by slug. Throws rather than returning undefined: a typo in a test is a bug. */
export function seedModelRecord(slug: string, overrides: Partial<ModelRecord> = {}): ModelRecord {
  const seed = catalog.models.find((model) => model.slug === slug);
  if (seed === undefined) {
    throw new Error(
      `no model "${slug}" in the seed catalog; it has ${catalog.models
        .map((m) => m.slug)
        .join(', ')}`,
    );
  }
  return recordFromSeed(seed, overrides);
}
