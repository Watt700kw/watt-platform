/**
 * The model registry's types, from `spec/data-model.md` §6.1.
 *
 * One row per thing that can be bought per piece. `priceUcPerUnit` and
 * `providerCostUcPerUnit` are both `NOT NULL` in the schema, which is what makes margin
 * known per unit rather than estimated at the end of a month.
 *
 * In-process identifiers are camelCase and wire fields are `snake_case`, per
 * `spec/ledger.md` §2.1. A `ModelRecord` never crosses a boundary. `modelView()` in
 * `registry.ts` produces the object that does, in snake_case like `openapi.yaml`'s
 * `Model` schema.
 */

/** `models_kind_vals`. */
export type ModelKind = 'image' | 'clip' | 'voice';

/**
 * `models_unit_vals`. The unit a price is quoted per: an image, five seconds of clip, or
 * a hundred words of voice. The three shapes of image are three models sharing one unit.
 */
export type ModelUnit = 'image' | 'five_seconds' | 'hundred_words';

/**
 * `models_state_vals`.
 *
 * `listed` appears in `GET /v1/models` and can be bought. `hidden` can be bought by slug
 * and is not advertised, so `requireModel` does not refuse it. `retired` is
 * `model_unknown` (`spec/errors.md` §8), the same code as a slug that never existed, so
 * the two are indistinguishable.
 */
export type ModelState = 'listed' | 'hidden' | 'retired';

export type ModelRecord = {
  readonly id: string;
  readonly slug: string;
  readonly displayName: string;
  readonly kind: ModelKind;
  /** Plain language for the price table, such as "one image, 1024 x 1024". Never a model name. */
  readonly whatYouGet: string;
  readonly unit: ModelUnit;
  /** Integer micro-credits. The number on the button. */
  readonly priceUcPerUnit: number;
  /**
   * Integer micro-credits. What one unit costs the platform.
   *
   * Never served to a caller. `modelView()` omits it. `marginView()` exposes it for the
   * public books, which publish margin deliberately.
   */
  readonly providerCostUcPerUnit: number;
  readonly providerId: string;
  /** `spec/data-model.md` §6.1: `provider_model_ref` never leaves the server. */
  readonly providerModelRef: string;
  readonly maxPromptChars: number;
  readonly minUnitCount: number;
  readonly maxUnitCount: number;
  readonly paramsSchema: Readonly<Record<string, unknown>>;
  readonly outputContentType: string;
  readonly state: ModelState;
  readonly sortOrder: number;
};

/** The `Model` schema in `openapi.yaml`. Snake_case: it crosses the wire. */
export type ModelView = {
  slug: string;
  display_name: string;
  kind: ModelKind;
  what_you_get: string;
  unit: ModelUnit;
  price_uc_per_unit: number;
  min_unit_count: number;
  max_unit_count: number;
  max_prompt_chars: number;
  params_schema: Record<string, unknown>;
  available: boolean;
};

/**
 * Per-unit economics, for the public books.
 *
 * Derived from the price and the provider cost, not stored: a stored margin could
 * disagree with the two numbers it comes from.
 *
 * `margin_basis_points` is `null` when the provider cost is zero, because a ratio
 * against zero is undefined. A zero cost is legitimate, for example a self-hosted
 * model, so it is not an error.
 */
export type ModelMarginView = {
  slug: string;
  kind: ModelKind;
  unit: ModelUnit;
  price_uc_per_unit: number;
  provider_cost_uc_per_unit: number;
  /** `price − cost`. May be negative, and the public books publish it as such. */
  margin_uc_per_unit: number;
  /** Integer basis points of markup over cost, floored. `null` when cost is 0. */
  margin_basis_points: number | null;
};
