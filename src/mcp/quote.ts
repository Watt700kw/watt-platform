/**
 * Quoting an output, and the checks that run before anything is charged.
 *
 * The order mirrors `spec/errors.md` §5.1, which fixes the order of checks on
 * `POST /v1/outputs`: the body, then the model registry, then (on the server) prompt
 * screening, then `charge()`. Every check in this file runs before a request is sent, so
 * every failure it raises has charged nothing.
 *
 * The price is `price_uc_per_unit * unit_count` (`spec/ledger.md` §3.2). It is a
 * multiplication with no division and no truncation, so the number quoted to an agent is
 * the number charged.
 */

import { gatewayError } from './errors.ts';
import { formatUc } from './format.ts';
import type { Model, OutputCreateRequest } from './client.ts';

export type Quote = {
  model: Model;
  unitCount: number;
  quoteUc: number;
  /** Plain language for the price line, e.g. `picture · wide`. */
  what: string;
};

/** `quote_uc = price_uc_per_unit * unit_count`. No division. `spec/ledger.md` §3.2. */
export function quoteUc(priceUcPerUnit: number, unitCount: number): number {
  if (!Number.isInteger(priceUcPerUnit) || priceUcPerUnit < 0) {
    throw gatewayError('internal_error', 'A model price is not a non-negative integer.');
  }
  if (!Number.isInteger(unitCount) || unitCount < 1) {
    throw gatewayError('validation_failed', 'unit_count must be an integer of at least 1.', {
      fields: [{ path: 'unit_count', code: 'not_an_integer', message: 'An integer of at least 1.' }],
    });
  }
  const total = priceUcPerUnit * unitCount;
  if (!Number.isSafeInteger(total)) {
    throw gatewayError('validation_failed', 'That many units prices out past the safe integer range.', {
      fields: [{ path: 'unit_count', code: 'above_maximum', message: 'Too many units.' }],
    });
  }
  return total;
}

/**
 * `ceil(words / 100)`. The unit count rounds up because it counts units of work, not
 * money: a 101-word request is two hundred-word units and is priced as two.
 * `spec/ledger.md` §3.2.
 *
 * Zero words is refused rather than priced at nothing. `ceil(0 / 100)` is `0`, and the
 * contract gives `unit_count` a `minimum` of `1`, so a zero-word request has no valid
 * unit count. `test/harness/money.ts` refuses it on the same grounds, and `money.test.ts`
 * checks that the two agree.
 */
export function voiceUnitCount(words: number): number {
  if (!Number.isInteger(words) || words < 1) {
    throw gatewayError('validation_failed', 'words must be a positive integer.', {
      fields: [{ path: 'words', code: 'below_minimum', message: 'At least one word.', min: 1 }],
    });
  }
  return Math.ceil(words / 100);
}

/**
 * `owed(S) = floor(rate_uc_per_hour * S / 3600)`: one floor over the whole elapsed time,
 * in the charging direction. `spec/ledger.md` §3.1.
 *
 * The agent layer never charges a meter tick; the compute service does. This is used only
 * to tell an agent what a span of machine time will cost before it rents.
 */
export function owedUc(rateUcPerHour: number, seconds: number): number {
  if (!Number.isInteger(rateUcPerHour) || rateUcPerHour < 0) {
    throw gatewayError('internal_error', 'A machine rate is not a non-negative integer.');
  }
  if (!Number.isInteger(seconds) || seconds < 0) {
    throw gatewayError('validation_failed', 'seconds must be a non-negative integer.', {
      fields: [{ path: 'seconds', code: 'not_an_integer', message: 'A non-negative integer.' }],
    });
  }
  return Math.floor((rateUcPerHour * seconds) / 3600);
}

/** The model, or `model_unknown` / `model_unavailable`. `spec/errors.md` §8. */
export function resolveModel(models: readonly Model[], slug: string): Model {
  const found = models.find((m) => m.slug === slug);
  if (found === undefined) {
    throw gatewayError('model_unknown', `There is no model called "${slug}".`, { slug });
  }
  if (!found.available) {
    throw gatewayError('model_unavailable', `${found.display_name} is not available right now.`, {
      retry_after_seconds: 30,
    });
  }
  return found;
}

/**
 * Validate a request against the model and price it.
 *
 * `max_price_uc` is checked here, before anything is sent. The contract says an agent
 * should always send it, and that exceeding it is `validation_failed` with field code
 * `above_maximum` on `max_price_uc` and nothing charged. This raises that error in that
 * shape.
 */
export function priceOutput(models: readonly Model[], request: OutputCreateRequest): Quote {
  const prompt = request.prompt;
  if (typeof prompt !== 'string' || prompt.trim() === '') {
    throw gatewayError('prompt_empty', 'The prompt is empty. Say what you want made.');
  }

  const model = resolveModel(models, request.model);

  if (prompt.length > model.max_prompt_chars) {
    throw gatewayError(
      'prompt_too_long',
      `${model.display_name} takes at most ${model.max_prompt_chars} characters and this prompt is ${prompt.length}.`,
      { max_chars: model.max_prompt_chars, chars: prompt.length },
    );
  }

  const unitCount = request.unit_count ?? 1;
  if (!Number.isInteger(unitCount) || unitCount < model.min_unit_count || unitCount > model.max_unit_count) {
    throw gatewayError(
      'output_unit_count_invalid',
      `${model.display_name} takes between ${model.min_unit_count} and ${model.max_unit_count} units, and you asked for ${unitCount}.`,
      { min: model.min_unit_count, max: model.max_unit_count, requested: unitCount },
    );
  }

  const total = quoteUc(model.price_uc_per_unit, unitCount);

  const ceiling = request.max_price_uc;
  if (ceiling !== undefined) {
    if (!Number.isInteger(ceiling) || ceiling < 0) {
      throw gatewayError('validation_failed', 'max_price_uc must be a non-negative integer of micro-credits.', {
        fields: [
          { path: 'max_price_uc', code: 'not_an_integer', message: 'Integer micro-credits.' },
        ],
      });
    }
    if (total > ceiling) {
      throw gatewayError(
        'validation_failed',
        `This costs ${formatUc(total)} and your ceiling is ${formatUc(ceiling)}. Nothing was charged.`,
        {
          fields: [
            {
              path: 'max_price_uc',
              code: 'above_maximum',
              message: 'The quote is above the ceiling you set.',
              maximum: ceiling,
            },
          ],
          quote_uc: total,
          max_price_uc: ceiling,
        },
      );
    }
  }

  return { model, unitCount, quoteUc: total, what: model.display_name };
}
