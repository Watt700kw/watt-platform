/**
 * The arithmetic the agent layer does with money: the cap, the quote, the display, and
 * the idempotency key.
 *
 * Every figure is checked against `test/harness/money.ts`, the executable form of
 * `spec/ledger.md` §2–§3, wherever the harness has an equivalent, so this layer and the
 * money reference cannot disagree without a failure.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  chargeAmount,
  formatUc as referenceFormatUc,
  owed as referenceOwed,
  quoteUc as referenceQuoteUc,
  voiceUnitCount as referenceVoiceUnitCount,
} from '../../test/harness/money.ts';

import { formatUc, nextUtcMidnight, utcDate } from './format.ts';
import {
  budgetFromMe,
  remainingUc,
  spendCapExceeded,
  withUsage,
  wouldExceedCap,
  type Budget,
} from './budget.ts';
import { owedUc, priceOutput, quoteUc, voiceUnitCount } from './quote.ts';
import { canonicalJson, deriveKey, isValidIdempotencyKey } from './idempotency.ts';
import { isWattError } from './errors.ts';
import type { ApiKeyUsage, Me, Model } from './client.ts';

const NOW = '2026-11-27T14:02:20.118Z';

function keyBudget(over: Partial<Budget> = {}): Budget {
  return {
    credential: 'api_key',
    apiKeyId: 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    dailyCapUc: 1_000_000,
    spentTodayUc: 0,
    remainingTodayUc: 1_000_000,
    resetsAt: '2026-11-28T00:00:00.000Z',
    ...over,
  };
}

describe('the display formatter', () => {
  it('matches the reference in test/harness/money.ts', () => {
    for (const uc of [0, 1, 525, 3_000, 40_000, 999_999, 1_000_000, 2_162_000, 4_199_475]) {
      for (const dp of [0, 2, 4, 6] as const) {
        assert.equal(formatUc(uc, dp), referenceFormatUc(uc, dp), `${uc} at ${dp} dp`);
      }
    }
  });

  it('truncates rather than rounding, so nobody is shown money they do not have', () => {
    assert.equal(formatUc(1_999_999, 2), '$1.99');
    assert.equal(formatUc(1_999_999, 4), '$1.9999');
  });
});

describe('the UTC day', () => {
  it('resets a cap at the start of the next day, not 24 hours later', () => {
    assert.equal(nextUtcMidnight(NOW), '2026-11-28T00:00:00.000Z');
    assert.equal(nextUtcMidnight('2026-11-27T00:00:00.000Z'), '2026-11-28T00:00:00.000Z');
    assert.equal(nextUtcMidnight('2026-12-31T23:59:59.999Z'), '2027-01-01T00:00:00.000Z');
  });

  it('names the day a spend lands in', () => {
    assert.equal(utcDate(NOW), '2026-11-27');
    assert.equal(utcDate('2026-11-27T23:59:59.999Z'), '2026-11-27');
    assert.equal(utcDate('2026-11-28T00:00:00.000Z'), '2026-11-28');
  });
});

describe('what is left of the cap', () => {
  it('prefers what the server said over arithmetic', () => {
    assert.equal(remainingUc(keyBudget({ remainingTodayUc: 60_000, dailyCapUc: 1_000_000, spentTodayUc: 0 })), 60_000);
  });

  it('computes it from the monotonic day spend when the server did not say', () => {
    assert.equal(remainingUc(keyBudget({ remainingTodayUc: null, spentTodayUc: 940_000 })), 60_000);
  });

  it('is unknown, not zero, when nothing is known', () => {
    assert.equal(remainingUc(keyBudget({ remainingTodayUc: null, spentTodayUc: null, dailyCapUc: null })), null);
  });

  it('never goes negative, even if a server reports spend past its own cap', () => {
    assert.equal(remainingUc(keyBudget({ remainingTodayUc: null, spentTodayUc: 1_200_000 })), 0);
  });
});

describe('whether a charge would cross the cap', () => {
  it('allows a charge that lands exactly on the cap', () => {
    // The comparison is `spent + amount > cap`, so a $1 cap spends exactly $1.
    // spec/ledger.md §7.1 step 7.
    const budget = keyBudget({ remainingTodayUc: 40_000 });
    assert.equal(wouldExceedCap(budget, 40_000), false);
    assert.equal(wouldExceedCap(budget, 40_001), true);
  });

  it('never refuses a zero charge, because a zero charge records no spend', () => {
    // spec/ledger.md §7.1 step 6 skips the cap entirely for a zero amount.
    assert.equal(wouldExceedCap(keyBudget({ remainingTodayUc: 0 }), 0), false);
  });

  it('refuses everything once the budget is gone', () => {
    assert.equal(wouldExceedCap(keyBudget({ remainingTodayUc: 0 }), 1), true);
  });

  it('stands down when the budget is unknown, rather than refusing everything', () => {
    const unknown = keyBudget({ remainingTodayUc: null, spentTodayUc: null, dailyCapUc: null });
    assert.equal(wouldExceedCap(unknown, 1_000_000_000), false);
  });

  it('does not apply to a session, which has no cap', () => {
    const session: Budget = {
      credential: 'session',
      apiKeyId: null,
      dailyCapUc: null,
      spentTodayUc: null,
      remainingTodayUc: null,
      resetsAt: '2026-11-28T00:00:00.000Z',
    };
    assert.equal(wouldExceedCap(session, 5_000_000), false);
  });
});

describe('a refund does not return budget', () => {
  /**
   * The rule from `spec/ledger.md` §9.1 step 7, as the agent layer must model it: the
   * day's spend comes from `spent_uc`, which never decreases, and never from the
   * balance. Four failed outputs must not buy a fifth.
   */
  it('leaves the remaining budget where it was after a refunded charge', () => {
    const capUc = 1_000_000;
    const chargeUc = 250_000;
    let spent = 0;

    // Four charges, all four refunded by a failing provider.
    for (let i = 0; i < 4; i += 1) spent += chargeUc;
    const afterRefunds = withUsage(
      keyBudget({ remainingTodayUc: null }),
      { api_key_id: 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC', daily_cap_uc: capUc, days: [{ utc_date: utcDate(NOW), spent_uc: spent, charge_count: 4 }] },
      NOW,
    );

    assert.equal(afterRefunds.spentTodayUc, 1_000_000);
    assert.equal(remainingUc(afterRefunds), 0);
    assert.equal(wouldExceedCap(afterRefunds, chargeUc), true, 'a fifth attempt must be refused');
  });
});

describe('reading the budget off the API', () => {
  it('treats the optional fields on /v1/me as absent until proven present', () => {
    // `credential` requires only `type` in the contract, so a conformant server may send
    // neither the cap nor the remaining budget. Assuming otherwise would compute NaN,
    // and a comparison against NaN never refuses.
    const me: Me = {
      wallet: { id: 'wal_x', address: '0x0', chain_id: 4663, status: 'active', created_at: NOW },
      credential: { type: 'api_key', api_key_id: 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC' },
    };
    const budget = budgetFromMe(me, NOW);
    assert.equal(budget.dailyCapUc, null);
    assert.equal(budget.remainingTodayUc, null);
    assert.equal(remainingUc(budget), null);
  });

  it('recomputes remaining from the usage response rather than trusting a stale figure', () => {
    const usage: ApiKeyUsage = {
      api_key_id: 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
      daily_cap_uc: 1_000_000,
      days: [{ utc_date: '2026-11-27', spent_uc: 940_000, charge_count: 7 }],
    };
    const budget = withUsage(keyBudget({ remainingTodayUc: 999_999 }), usage, NOW);
    assert.equal(budget.remainingTodayUc, 60_000);
  });

  it('treats a missing row for today as nothing spent, not as unknown', () => {
    const usage: ApiKeyUsage = {
      api_key_id: 'key_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
      daily_cap_uc: 1_000_000,
      days: [{ utc_date: '2026-11-26', spent_uc: 900_000, charge_count: 3 }],
    };
    const budget = withUsage(keyBudget(), usage, NOW);
    assert.equal(budget.spentTodayUc, 0);
    assert.equal(budget.remainingTodayUc, 1_000_000);
  });

  it('refuses a non-integer amount from a server', () => {
    assert.throws(
      () =>
        budgetFromMe(
          {
            wallet: { id: 'wal_x', address: '0x0', chain_id: 4663, status: 'active', created_at: NOW },
            // spec/ledger.md §2.2 forbids a float in a money field.
            credential: { type: 'api_key', daily_cap_uc: 1_000_000.5 },
          } as Me,
          NOW,
        ),
      /integer micro-credits/,
    );
  });
});

describe('the 402 the pre-flight check raises', () => {
  it('is indistinguishable from the server’s', () => {
    const error = spendCapExceeded(keyBudget({ remainingTodayUc: 0, spentTodayUc: 1_000_000 }), 40_000);
    assert.equal(error.code, 'spend_cap_exceeded');
    assert.equal(error.status, 402);
    assert.equal(error.details?.['requested_uc'], 40_000);
    assert.equal(error.details?.['remaining_uc'], 0);
    assert.equal(error.details?.['daily_cap_uc'], 1_000_000);
    assert.equal(error.details?.['resets_at'], '2026-11-28T00:00:00.000Z');
    assert.equal(error.retry.retryable, false);
  });

  it('says nothing was charged, because nothing was sent', () => {
    assert.equal(spendCapExceeded(keyBudget({ remainingTodayUc: 0 }), 1).origin, 'gateway');
  });
});

describe('pricing an output', () => {
  const models: Model[] = [
    {
      slug: 'picture-wide',
      display_name: 'picture · wide',
      kind: 'image',
      what_you_get: 'one image, 1344 x 768',
      unit: 'image',
      price_uc_per_unit: 3_000,
      min_unit_count: 1,
      max_unit_count: 4,
      max_prompt_chars: 2_000,
      available: true,
    },
    {
      slug: 'clip-5s',
      display_name: 'clip · 5s',
      kind: 'clip',
      what_you_get: 'five seconds',
      unit: 'five_seconds',
      price_uc_per_unit: 40_000,
      min_unit_count: 1,
      max_unit_count: 6,
      max_prompt_chars: 2_000,
      available: true,
    },
    {
      slug: 'retired-thing',
      display_name: 'retired',
      kind: 'image',
      what_you_get: 'nothing',
      unit: 'image',
      price_uc_per_unit: 1,
      min_unit_count: 1,
      max_unit_count: 1,
      max_prompt_chars: 10,
      available: false,
    },
  ];

  it('multiplies, so there is no division and no truncation', () => {
    assert.equal(quoteUc(3_000, 1), 3_000);
    assert.equal(quoteUc(40_000, 5), 200_000);
    // The reference in the harness is the same arithmetic.
    assert.equal(quoteUc(40_000, 5), referenceQuoteUc(40_000, 5));
    assert.equal(quoteUc(2_200, 20), referenceQuoteUc(2_200, 20));
  });

  it('rounds voice units up, so 101 words is two units', () => {
    for (const words of [1, 99, 100, 101, 200, 201]) {
      assert.equal(voiceUnitCount(words), referenceVoiceUnitCount(words), `${words} words`);
    }
    assert.equal(voiceUnitCount(101), 2);
  });

  it('refuses zero words rather than pricing them at nothing', () => {
    // ceil(0/100) is 0, and the contract gives unit_count a minimum of 1. The money
    // reference refuses it too.
    assert.throws(() => voiceUnitCount(0), (error: unknown) => isWattError(error));
    assert.throws(() => referenceVoiceUnitCount(0));
  });

  it('prices what the landing page publishes', () => {
    const quote = priceOutput(models, { model: 'picture-wide', prompt: 'a lighthouse' });
    assert.equal(quote.quoteUc, 3_000);
    assert.equal(formatUc(quote.quoteUc, 4), '$0.0030');
  });

  it('refuses a model that is not in the registry, before anything is sent', () => {
    assert.throws(
      () => priceOutput(models, { model: 'picture-widee', prompt: 'x' }),
      (error: unknown) => isWattError(error) && error.code === 'model_unknown' && error.status === 404,
    );
  });

  it('refuses a model that is in the registry and unavailable', () => {
    assert.throws(
      () => priceOutput(models, { model: 'retired-thing', prompt: 'x' }),
      (error: unknown) => isWattError(error) && error.code === 'model_unavailable',
    );
  });

  it('refuses an empty prompt before it looks the model up', () => {
    assert.throws(
      () => priceOutput(models, { model: 'nope-at-all', prompt: '   ' }),
      (error: unknown) => isWattError(error) && error.code === 'prompt_empty',
    );
  });

  it('refuses a prompt over the model’s limit, and says by how much', () => {
    assert.throws(
      () => priceOutput(models, { model: 'picture-wide', prompt: 'x'.repeat(2_001) }),
      (error: unknown) =>
        isWattError(error) &&
        error.code === 'prompt_too_long' &&
        error.details?.['max_chars'] === 2_000 &&
        error.details?.['chars'] === 2_001,
    );
  });

  it('refuses a unit count outside the model’s bounds', () => {
    assert.throws(
      () => priceOutput(models, { model: 'picture-wide', prompt: 'x', unit_count: 40 }),
      (error: unknown) =>
        isWattError(error) && error.code === 'output_unit_count_invalid' && error.details?.['max'] === 4,
    );
  });

  it('refuses a quote above max_price_uc with the field code the contract names', () => {
    assert.throws(
      () => priceOutput(models, { model: 'clip-5s', prompt: 'x', unit_count: 6, max_price_uc: 100_000 }),
      (error: unknown) => {
        if (!isWattError(error)) return false;
        const fields = error.details?.['fields'] as Array<Record<string, unknown>>;
        return (
          error.code === 'validation_failed' &&
          error.status === 422 &&
          fields[0]?.['path'] === 'max_price_uc' &&
          fields[0]?.['code'] === 'above_maximum'
        );
      },
    );
  });

  it('allows a quote that equals max_price_uc exactly', () => {
    const quote = priceOutput(models, { model: 'clip-5s', prompt: 'x', unit_count: 5, max_price_uc: 200_000 });
    assert.equal(quote.quoteUc, 200_000);
  });
});

describe('what a span of machine time costs', () => {
  it('matches the three equalities spec/ledger.md §3.1 requires', () => {
    assert.equal(owedUc(210_000, 9), 525);
    assert.equal(owedUc(210_000, 3_600), 210_000);
    assert.equal(owedUc(1_800_000, 4_324), 2_162_000);
  });

  it('matches the reference, including where it floors', () => {
    for (const rate of [70_000, 210_000, 480_000, 1_290_000, 1_800_000]) {
      for (const seconds of [0, 1, 7, 9, 600, 3_599, 3_600, 4_324]) {
        assert.equal(owedUc(rate, seconds), referenceOwed(rate, seconds), `${rate} for ${seconds}s`);
      }
    }
    assert.equal(owedUc(210_000, 1), chargeAmount(210_000 * 1, 3_600));
  });
});

describe('idempotency keys derived from the work', () => {
  it('sorts keys so two equivalent bodies derive the same key', () => {
    assert.equal(
      canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } }),
      '{"a":{"c":[3,{"e":5,"f":4}],"d":2},"b":1}',
    );
    const one = deriveKey('out', { model: 'picture-wide', prompt: 'a lighthouse', unit_count: 1 });
    const two = deriveKey('out', { unit_count: 1, prompt: 'a lighthouse', model: 'picture-wide' });
    assert.equal(one, two);
  });

  it('derives a different key for different work', () => {
    const one = deriveKey('out', { model: 'picture-wide', prompt: 'a lighthouse' });
    const two = deriveKey('out', { model: 'picture-wide', prompt: 'a lighthouse at dusk' });
    assert.notEqual(one, two);
  });

  it('derives a key the contract will accept', () => {
    const key = deriveKey('out', { model: 'clip-5s', prompt: 'x'.repeat(8_000) });
    assert.ok(isValidIdempotencyKey(key), key);
    assert.match(key, /^mcp\.out\.[0-9a-f]{32}$/);
  });

  it('drops undefined members rather than letting them change the digest', () => {
    assert.equal(
      deriveKey('out', { model: 'picture-wide', prompt: 'x', params: undefined }),
      deriveKey('out', { model: 'picture-wide', prompt: 'x' }),
    );
  });

  it('rejects the keys the contract rejects', () => {
    assert.equal(isValidIdempotencyKey('short'), false);
    assert.equal(isValidIdempotencyKey('has spaces in it'), false);
    assert.equal(isValidIdempotencyKey('x'.repeat(256)), false);
    assert.equal(isValidIdempotencyKey('output:01JDPQ7W8Z4X0V9M3K2YT6B5AC'), true);
  });
});
