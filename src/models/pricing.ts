/**
 * Pricing one output.
 *
 * `openapi.yaml` `listModels` defines `quote_uc = price_uc_per_unit * unit_count`, with
 * no division and therefore no truncation anywhere in an output's price. The number
 * shown on the button is the number charged.
 *
 * That is why nothing here calls `chargeAmount`: it divides, and a division needs a
 * truncation rule. An output's price has no denominator, so the price quoted and the
 * price charged are the same integer by construction.
 *
 * The one count derived by division is voice, where the unit is a hundred words. That
 * division is over words, not money. See `unitsForWords`.
 */

import { assertNonNegativeUc, quoteUc } from '../ledger/money.ts';
import { errors, type WattError } from '../api/errors.ts';
import type { ModelRecord } from './types.ts';

/** `spec/data-model.md` §6.1: the voice unit is a hundred words. */
export const WORDS_PER_VOICE_UNIT = 100;

/** `openapi.yaml` `OutputCreateRequest.unit_count`: for voice, `ceil(words / 100)`. */
export function unitsForWords(words: number): number {
  if (!Number.isInteger(words) || words < 0) {
    throw new Error(`words must be a non-negative integer, got ${String(words)}`);
  }
  // Ceiling, not floor: a 101-word script is two units. The contract states the ceiling,
  // and rounding down would give away part of a unit, the direction `spec/ledger.md` §3
  // does not permit.
  return Math.max(1, Math.ceil(words / WORDS_PER_VOICE_UNIT));
}

/**
 * How many words a voice script has.
 *
 * Whitespace-separated runs. The count decides a price, so the rule is simple enough
 * for a caller to reproduce.
 */
export function wordsIn(prompt: string): number {
  const trimmed = prompt.trim();
  if (trimmed === '') return 0;
  return trimmed.split(/\s+/u).length;
}

/**
 * The unit count this request is for, given the model and the prompt.
 *
 * For `image` and `clip` the caller says how many: images, or five-second blocks.
 *
 * For `voice` the count is derived from the script, because the unit is a hundred words
 * and the server has the words. A caller who omits `unit_count` gets the derived figure.
 * A caller who sends a different one gets `output_unit_count_invalid` rather than a
 * silent re-price, which would make the price paid differ from the price shown.
 *
 * The refusal reports `min` and `max` both equal to the required count. `spec/errors.md`
 * §8 fixes that code's details as `{ min, max, requested }`, and for one script the set
 * of valid counts is a single value.
 */
export function unitCountFor(
  model: ModelRecord,
  args: { requested: number | undefined; prompt: string },
): number {
  if (model.unit === 'hundred_words') {
    const required = unitsForWords(wordsIn(args.prompt));
    if (required < model.minUnitCount || required > model.maxUnitCount) {
      // The script is too long for this model. The valid range is the model's, and
      // `requested` is what the script needs.
      throw unitCountInvalid(model.minUnitCount, model.maxUnitCount, required);
    }
    if (args.requested !== undefined && args.requested !== required) {
      throw unitCountInvalid(required, required, args.requested);
    }
    return required;
  }

  const requested = args.requested ?? 1;
  if (!Number.isInteger(requested)) {
    // Unreachable through the HTTP edge, where `assertIntegerFields` checks `unit_count`
    // before any handler runs. Checked here as well because tests and the MCP pre-flight
    // call this function directly.
    throw errors.output_unit_count_invalid('That unit count is not a whole number.', {
      details: { min: model.minUnitCount, max: model.maxUnitCount, requested },
    });
  }
  if (requested < model.minUnitCount || requested > model.maxUnitCount) {
    throw unitCountInvalid(model.minUnitCount, model.maxUnitCount, requested);
  }
  return requested;
}

function unitCountInvalid(min: number, max: number, requested: number): WattError {
  return errors.output_unit_count_invalid(
    min === max
      ? `This asks for ${String(min)} unit${min === 1 ? '' : 's'}.`
      : `Ask for between ${String(min)} and ${String(max)} units.`,
    { details: { min, max, requested } },
  );
}

/**
 * The quote: `price_uc_per_unit × unit_count`, and nothing else.
 *
 * Delegates the multiplication to the ledger's `quoteUc`, so the quote and the charge
 * share one implementation.
 */
export function quoteFor(model: ModelRecord, unitCount: number): number {
  return quoteUc(model.priceUcPerUnit, unitCount);
}

/**
 * What the provider will bill for this request.
 *
 * A multiplication with no division, so no truncation, and `costAmount` is not called.
 * The figure is an estimate until the provider reports. That distinction travels as
 * `providerCostBasis: 'estimated' | 'actual'` on the charge.
 */
export function providerCostFor(model: ModelRecord, unitCount: number): number {
  assertNonNegativeUc(model.providerCostUcPerUnit, 'provider_cost_uc_per_unit');
  if (!Number.isInteger(unitCount) || unitCount < 1) {
    throw new Error(`unit_count must be a positive integer, got ${String(unitCount)}`);
  }
  return assertNonNegativeUc(model.providerCostUcPerUnit * unitCount, 'provider_cost_uc');
}

/** `price − cost` for one unit. May be negative, and the public books publish it as such. */
export function marginUcPerUnit(model: ModelRecord): number {
  return model.priceUcPerUnit - model.providerCostUcPerUnit;
}

/**
 * Markup over cost, in integer basis points, floored.
 *
 * `null` when the provider cost is zero: a ratio against zero is undefined, and a model
 * with no provider cost is legitimate. Floored rather than rounded so that a published
 * margin is never overstated, the same direction `spec/ledger.md` §3 applies to money.
 */
export function marginBasisPoints(model: ModelRecord): number | null {
  const cost = model.providerCostUcPerUnit;
  if (cost === 0) return null;
  return Math.floor((marginUcPerUnit(model) * 10_000) / cost);
}
