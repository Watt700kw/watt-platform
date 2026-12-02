/**
 * The model registry: what can be bought per piece, and what each piece costs.
 *
 * `spec/data-model.md` §6.1 is the table. This module is strict about two things:
 *
 * `provider_model_ref` never leaves the server (§6.1), and neither does
 * `provider_cost_uc_per_unit` on this path. `modelView()` is the only way a model
 * reaches a caller, and it builds the object field by field rather than spreading the
 * record, so a new column cannot leak by default.
 *
 * Margin is known per unit. `marginView()` derives it from the two columns the schema
 * makes `NOT NULL`. It is never stored, because a stored margin could disagree with the
 * two numbers it comes from, and the public books publish it as a checkable figure.
 *
 * The reads go through the ledger's `Queryable`, which comes from `src/db/pool.ts`.
 * Nothing here opens a pool. That import installs the driver's type parsers, and without
 * them an `int8` arrives as a string, so `price_uc_per_unit * unit_count` would not be a
 * price.
 */

import { errors } from '../api/errors.ts';
import type { Queryable } from '../ledger/db.ts';
import { assertNonNegativeUc, assertPositiveUc } from '../ledger/money.ts';
import { marginBasisPoints, marginUcPerUnit } from './pricing.ts';
import type {
  ModelKind,
  ModelMarginView,
  ModelRecord,
  ModelState,
  ModelUnit,
  ModelView,
} from './types.ts';

const COLUMNS = `id, slug, display_name, kind, what_you_get, unit,
  price_uc_per_unit, provider_cost_uc_per_unit, provider_id, provider_model_ref,
  max_prompt_chars, min_unit_count, max_unit_count, params_schema,
  output_content_type, state, sort_order`;

/**
 * What a caller of this module needs.
 *
 * An interface rather than the class, so a test can pass `createOutput` three models
 * without a database, and the MCP pre-flight, which reads the registry over HTTP, can
 * satisfy the same shape.
 */
export type ModelRegistry = {
  /** Any state, including `retired`. The caller decides what to do about the state. */
  bySlug: (slug: string) => Promise<ModelRecord | null>;
  /** `state = 'listed'`, in `sort_order`. What `GET /v1/models` serves. */
  listed: (filter?: { kind?: ModelKind | undefined }) => Promise<readonly ModelRecord[]>;
};

/**
 * The third `assertUc` boundary of `spec/ledger.md` §2.1: every money value read out of
 * a database row. It catches a bad migration, which on this table would mean a wrong
 * price on every output.
 */
export function rowToModel(row: Record<string, unknown>): ModelRecord {
  return {
    id: text(row, 'id'),
    slug: text(row, 'slug'),
    displayName: text(row, 'display_name'),
    kind: enumOf<ModelKind>(row, 'kind', ['image', 'clip', 'voice']),
    whatYouGet: text(row, 'what_you_get'),
    unit: enumOf<ModelUnit>(row, 'unit', ['image', 'five_seconds', 'hundred_words']),
    priceUcPerUnit: assertPositiveUc(row['price_uc_per_unit'], 'price_uc_per_unit'),
    providerCostUcPerUnit: assertNonNegativeUc(
      row['provider_cost_uc_per_unit'],
      'provider_cost_uc_per_unit',
    ),
    providerId: text(row, 'provider_id'),
    providerModelRef: text(row, 'provider_model_ref'),
    maxPromptChars: count(row, 'max_prompt_chars'),
    minUnitCount: count(row, 'min_unit_count'),
    maxUnitCount: count(row, 'max_unit_count'),
    paramsSchema: objectOf(row, 'params_schema'),
    outputContentType: text(row, 'output_content_type'),
    state: enumOf<ModelState>(row, 'state', ['listed', 'hidden', 'retired']),
    sortOrder: integer(row, 'sort_order'),
  };
}

export class DbModelRegistry implements ModelRegistry {
  readonly #db: Queryable;

  constructor(db: Queryable) {
    this.#db = db;
  }

  async bySlug(slug: string): Promise<ModelRecord | null> {
    const row = await this.#db.one(`SELECT ${COLUMNS} FROM models WHERE slug = $1`, [slug]);
    return row === null ? null : rowToModel(row);
  }

  async listed(filter: { kind?: ModelKind | undefined } = {}): Promise<readonly ModelRecord[]> {
    const kind = filter.kind;
    const result =
      kind === undefined
        ? await this.#db.query(
            `SELECT ${COLUMNS} FROM models WHERE state = 'listed' ORDER BY sort_order, slug`,
          )
        : await this.#db.query(
            `SELECT ${COLUMNS} FROM models WHERE state = 'listed' AND kind = $1
             ORDER BY sort_order, slug`,
            [kind],
          );
    return result.rows.map(rowToModel);
  }
}

/** A registry over records already in memory, for tests and for the sweep's dry runs. */
export class StaticModelRegistry implements ModelRegistry {
  readonly #models: readonly ModelRecord[];

  constructor(models: readonly ModelRecord[]) {
    this.#models = models;
  }

  async bySlug(slug: string): Promise<ModelRecord | null> {
    return this.#models.find((model) => model.slug === slug) ?? null;
  }

  async listed(filter: { kind?: ModelKind | undefined } = {}): Promise<readonly ModelRecord[]> {
    const kind = filter.kind;
    return this.#models
      .filter((model) => model.state === 'listed' && (kind === undefined || model.kind === kind))
      .toSorted((a, b) => a.sortOrder - b.sortOrder || a.slug.localeCompare(b.slug));
  }
}

/**
 * The registry step of the order of checks (`spec/errors.md` §5.1).
 *
 * `model_unknown` both for a slug that does not exist and for one that is `retired`, as
 * the contract specifies: distinguishing them would reveal which slugs were once sold.
 * `hidden` is buyable; it is only not advertised.
 */
export async function requireModel(
  registry: ModelRegistry,
  slug: unknown,
): Promise<ModelRecord> {
  if (typeof slug !== 'string' || slug === '') {
    throw errors.validation_failed('model: a model slug is required.', {
      details: {
        fields: [{ path: 'model', code: 'required', message: 'a model slug is required' }],
      },
    });
  }
  const model = await registry.bySlug(slug);
  if (model === null || model.state === 'retired') {
    throw errors.model_unknown('There is no model with that name.', { details: { slug } });
  }
  return model;
}

/**
 * The wire shape, built field by field (see the module header).
 *
 * `available` is `state === 'listed'`. A provider outage is `model_unavailable` on the
 * create path (503, with a retry hint) rather than `false` here, because clients cache
 * the registry read and provider health changes faster than that.
 */
export function modelView(model: ModelRecord): ModelView {
  return {
    slug: model.slug,
    display_name: model.displayName,
    kind: model.kind,
    what_you_get: model.whatYouGet,
    unit: model.unit,
    price_uc_per_unit: model.priceUcPerUnit,
    min_unit_count: model.minUnitCount,
    max_unit_count: model.maxUnitCount,
    max_prompt_chars: model.maxPromptChars,
    params_schema: { ...model.paramsSchema },
    available: model.state === 'listed',
  };
}

/** Per-unit economics for the public books. Derived from the two `NOT NULL` columns, never stored. */
export function marginView(model: ModelRecord): ModelMarginView {
  return {
    slug: model.slug,
    kind: model.kind,
    unit: model.unit,
    price_uc_per_unit: model.priceUcPerUnit,
    provider_cost_uc_per_unit: model.providerCostUcPerUnit,
    margin_uc_per_unit: marginUcPerUnit(model),
    margin_basis_points: marginBasisPoints(model),
  };
}

/* ------------------------------------------------------------------ row readers */

function text(row: Record<string, unknown>, field: string): string {
  const value = row[field];
  if (typeof value !== 'string') {
    throw new Error(`models.${field} is ${typeof value}, expected a string`);
  }
  return value;
}

function integer(row: Record<string, unknown>, field: string): number {
  const value = row[field];
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new Error(`models.${field} is ${String(value)}, expected an integer`);
  }
  return value;
}

function count(row: Record<string, unknown>, field: string): number {
  const value = integer(row, field);
  if (value < 1) throw new Error(`models.${field} is ${String(value)}, expected at least 1`);
  return value;
}

function enumOf<T extends string>(
  row: Record<string, unknown>,
  field: string,
  permitted: readonly T[],
): T {
  const value = text(row, field);
  if (!(permitted as readonly string[]).includes(value)) {
    throw new Error(`models.${field} is "${value}", expected one of ${permitted.join(', ')}`);
  }
  return value as T;
}

function objectOf(row: Record<string, unknown>, field: string): Record<string, unknown> {
  const value = row[field];
  if (value === null || value === undefined) return {};
  if (typeof value === 'string') {
    // `jsonb` arrives decoded through `src/db/pool.ts`. A string here means a pool was
    // opened without that import, and the next line would silently produce `{}`, so this
    // throws.
    throw new Error(
      `models.${field} arrived as a string. Import src/db/pool.ts, which parses integer columns.`,
    );
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`models.${field} is not a JSON object`);
  }
  return value as Record<string, unknown>;
}
