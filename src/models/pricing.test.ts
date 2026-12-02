/**
 * Pricing: the quote, the unit count, and the margin.
 *
 * What each group asserts:
 *
 *   - the price on the button is the price charged, because the quote is one
 *     multiplication with no denominator;
 *   - a voice script is priced per hundred words, rounded up, so a 101-word script is
 *     two units;
 *   - margin is derivable per unit from the registry alone, including when it is
 *     negative.
 *
 * `$0.003` for a picture is pinned here, because it is printed on the landing page.
 * Provider costs are read from the catalog fixture, because they are not published and
 * a change to them should not fail a test in this file.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { catalog } from '#harness/catalog';
import { isWattError } from '../api/errors.ts';
import {
  marginBasisPoints,
  marginUcPerUnit,
  providerCostFor,
  quoteFor,
  unitCountFor,
  unitsForWords,
  wordsIn,
} from './pricing.ts';
import { seedModelRecord } from './testing.ts';

function codeOf(error: unknown): string | null {
  return isWattError(error) ? error.code : null;
}

describe('the quote', () => {
  test('is one multiplication, so the button and the charge cannot disagree', () => {
    const wide = seedModelRecord('picture-wide');
    assert.equal(quoteFor(wide, 1), wide.priceUcPerUnit);
    assert.equal(quoteFor(wide, 4), wide.priceUcPerUnit * 4);
  });

  test('a wide picture is $0.003 — the figure on the landing page', () => {
    // Pinned on purpose. This number is published, so this test should fail if it moves.
    assert.equal(seedModelRecord('picture-wide').priceUcPerUnit, 3000);
    assert.equal(quoteFor(seedModelRecord('picture-wide'), 1), 3000);
  });

  test('the quote is never truncated', () => {
    // For every listed model and every count it permits, the quote is exactly divisible
    // by the unit price.
    for (const seed of catalog.models) {
      const model = seedModelRecord(seed.slug);
      for (let count = model.minUnitCount; count <= model.maxUnitCount; count += 1) {
        const quote = quoteFor(model, count);
        assert.equal(
          quote % model.priceUcPerUnit,
          0,
          `${model.slug} × ${String(count)} is not a whole number of units`,
        );
        assert.equal(quote, model.priceUcPerUnit * count);
      }
    }
  });

  test('refuses a count that is not a positive integer', () => {
    const wide = seedModelRecord('picture-wide');
    assert.throws(() => quoteFor(wide, 0));
    assert.throws(() => quoteFor(wide, -1));
  });
});

describe('words to units', () => {
  test('a hundred words is one unit and a hundred and one is two', () => {
    assert.equal(unitsForWords(1), 1);
    assert.equal(unitsForWords(100), 1);
    assert.equal(unitsForWords(101), 2);
    assert.equal(unitsForWords(200), 2);
    assert.equal(unitsForWords(201), 3);
  });

  test('an empty script is still one unit, not zero', () => {
    // A zero-unit output would quote zero, and `quoted_uc > 0` is a database constraint
    // (`out_amounts_nonneg`). `prompt_empty` refuses an empty prompt earlier; the floor
    // keeps this function from producing an unstorable quote.
    assert.equal(unitsForWords(0), 1);
  });

  test('counts whitespace-separated runs, so a caller can reproduce the price', () => {
    assert.equal(wordsIn('one two three'), 3);
    assert.equal(wordsIn('  one   two  '), 2);
    assert.equal(wordsIn('one\ntwo\tthree'), 3);
    assert.equal(wordsIn('   '), 0);
    assert.equal(wordsIn(''), 0);
  });
});

describe('the unit count for a request', () => {
  test('image and clip take the caller’s count, defaulting to one', () => {
    const wide = seedModelRecord('picture-wide');
    assert.equal(unitCountFor(wide, { requested: undefined, prompt: 'a harbour' }), 1);
    assert.equal(unitCountFor(wide, { requested: 3, prompt: 'a harbour' }), 3);
  });

  test('a count outside the model’s range is output_unit_count_invalid', () => {
    const wide = seedModelRecord('picture-wide');
    try {
      unitCountFor(wide, { requested: wide.maxUnitCount + 1, prompt: 'a harbour' });
      assert.fail('expected a refusal');
    } catch (error: unknown) {
      assert.equal(codeOf(error), 'output_unit_count_invalid');
      assert.deepEqual(isWattError(error) ? error.details : null, {
        min: wide.minUnitCount,
        max: wide.maxUnitCount,
        requested: wide.maxUnitCount + 1,
      });
    }
  });

  test('voice derives the count from the script', () => {
    const voice = seedModelRecord('voice-100w');
    const hundredAndOne = Array.from({ length: 101 }, (_v, i) => `w${String(i)}`).join(' ');
    assert.equal(unitCountFor(voice, { requested: undefined, prompt: hundredAndOne }), 2);
  });

  test('voice refuses a count that disagrees with the script, rather than re-pricing', () => {
    /* If a caller sent `unit_count: 1` for a 500-word script and five units were charged
     * silently, the price paid would differ from the price shown. */
    const voice = seedModelRecord('voice-100w');
    const fiveHundred = Array.from({ length: 500 }, (_v, i) => `w${String(i)}`).join(' ');
    try {
      unitCountFor(voice, { requested: 1, prompt: fiveHundred });
      assert.fail('expected a refusal');
    } catch (error: unknown) {
      assert.equal(codeOf(error), 'output_unit_count_invalid');
      // min === max === the one count this script can have, in the fixed details shape of
      // `spec/errors.md` §8.
      assert.deepEqual(isWattError(error) ? error.details : null, { min: 5, max: 5, requested: 1 });
    }
  });

  test('a script longer than the model allows is refused with the model’s range', () => {
    const voice = seedModelRecord('voice-100w');
    const tooMany = Array.from(
      { length: voice.maxUnitCount * 100 + 1 },
      (_v, i) => `w${String(i)}`,
    ).join(' ');
    try {
      unitCountFor(voice, { requested: undefined, prompt: tooMany });
      assert.fail('expected a refusal');
    } catch (error: unknown) {
      assert.equal(codeOf(error), 'output_unit_count_invalid');
      assert.deepEqual(isWattError(error) ? error.details : null, {
        min: voice.minUnitCount,
        max: voice.maxUnitCount,
        requested: voice.maxUnitCount + 1,
      });
    }
  });

  test('a clip is priced per five seconds', () => {
    const clip = seedModelRecord('clip-5s');
    assert.equal(clip.unit, 'five_seconds');
    assert.equal(quoteFor(clip, 2), clip.priceUcPerUnit * 2);
  });
});

describe('margin, per unit', () => {
  test('is derivable from the registry alone for every seeded model', () => {
    // A property over the whole catalog rather than one row.
    for (const seed of catalog.models) {
      const model = seedModelRecord(seed.slug);
      assert.equal(
        marginUcPerUnit(model),
        model.priceUcPerUnit - model.providerCostUcPerUnit,
        `${model.slug}`,
      );
      assert.ok(Number.isInteger(marginUcPerUnit(model)));
    }
  });

  test('is reported negative rather than clamped', () => {
    /* A refunded output has negative margin (`test/harness/provider.ts`), and the public
     * books publish it. Clamping at zero would overstate margin. */
    const underwater = seedModelRecord('picture-wide', {
      priceUcPerUnit: 1000,
      providerCostUcPerUnit: 2097,
    });
    assert.equal(marginUcPerUnit(underwater), -1097);
    assert.ok((marginBasisPoints(underwater) ?? 0) < 0);
  });

  test('basis points floor, so a published margin is never overstated', () => {
    const model = seedModelRecord('picture-wide', {
      priceUcPerUnit: 3000,
      providerCostUcPerUnit: 2097,
    });
    // (3000 − 2097) × 10000 / 2097 = 4306.15…, floored to 4306.
    assert.equal(marginBasisPoints(model), 4306);
    assert.ok((903 * 10_000) / 2097 > 4306, 'the true ratio is above the published one');
  });

  test('basis points are null when the provider cost is zero', () => {
    const free = seedModelRecord('picture-wide', { providerCostUcPerUnit: 0 });
    assert.equal(marginBasisPoints(free), null);
    assert.equal(marginUcPerUnit(free), free.priceUcPerUnit);
  });
});

describe('the provider cost of a request', () => {
  test('is the per-unit cost times the count, with no division', () => {
    const wide = seedModelRecord('picture-wide');
    assert.equal(providerCostFor(wide, 1), wide.providerCostUcPerUnit);
    assert.equal(providerCostFor(wide, 4), wide.providerCostUcPerUnit * 4);
  });

  test('a zero provider cost is permitted', () => {
    assert.equal(providerCostFor(seedModelRecord('picture-wide', { providerCostUcPerUnit: 0 }), 2), 0);
  });
});
