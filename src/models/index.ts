/**
 * The model registry: a price per output and a provider cost per output, so margin is
 * known per unit and the public books can publish it.
 *
 * | You want | Call |
 * |---|---|
 * | the model for a slug, refusing unknown and retired | `requireModel` |
 * | what `GET /v1/models` serves | `listed` then `modelView` |
 * | the price of a request | `unitCountFor` then `quoteFor` |
 * | the provider cost of a request | `providerCostFor` |
 * | per-unit margin, for the public books | `marginView` |
 *
 * Nothing in here opens a database connection or reads a clock.
 */

export type {
  ModelKind,
  ModelMarginView,
  ModelRecord,
  ModelState,
  ModelUnit,
  ModelView,
} from './types.ts';

export {
  DbModelRegistry,
  StaticModelRegistry,
  marginView,
  modelView,
  requireModel,
  rowToModel,
  type ModelRegistry,
} from './registry.ts';

export {
  WORDS_PER_VOICE_UNIT,
  marginBasisPoints,
  marginUcPerUnit,
  providerCostFor,
  quoteFor,
  unitCountFor,
  unitsForWords,
  wordsIn,
} from './pricing.ts';
