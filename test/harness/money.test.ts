/**
 * The money rules, as tests.
 *
 * These assert `spec/ledger.md` §2 and §3 against the figures published on the landing
 * page. If one of these fails, either the meter is wrong or the landing page states a
 * wrong price.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  MAX_UC,
  snakeCase,
  MoneyError,
  assertUc,
  assertNonNegativeUc,
  chargeAmount,
  creditAmount,
  costAmount,
  owed,
  tickDeltaUc,
  meteredSeconds,
  quoteUc,
  voiceUnitCount,
  creditForDeposit,
  marginBasisPoints,
  formatUc,
  hourBucket,
  utcDate,
  assertIntegerFields,
  isQuantityField,
} from './money.ts';
import { catalog, machineClass, model } from './catalog.ts';
import {
  duration,
  machineWhat,
  outputWhat,
  clipWhat,
  voiceWhat,
  depositWhat,
  payoutWhat,
  refundWhat,
  grantWhat,
  adjustmentWhat,
} from './receipt.ts';

const here = dirname(fileURLToPath(import.meta.url));

describe('assertUc — the guard at three boundaries', () => {
  test('accepts integers', () => {
    assert.equal(assertUc(0, 'x'), 0);
    assert.equal(assertUc(525, 'x'), 525);
    assert.equal(assertUc(-525, 'x'), -525);
    assert.equal(assertUc(MAX_UC, 'x'), MAX_UC);
  });

  test('rejects a decimal rather than truncating it', () => {
    assert.throws(() => assertUc(2.5, 'amount_uc'), (e: unknown) => {
      assert.ok(e instanceof MoneyError);
      assert.equal(e.code, 'not_an_integer');
      assert.equal(e.field, 'amount_uc');
      return true;
    });
  });

  test('rejects a string, a bigint and NaN', () => {
    assert.throws(() => assertUc('525', 'x'), MoneyError);
    assert.throws(() => assertUc(525n, 'x'), MoneyError);
    assert.throws(() => assertUc(Number.NaN, 'x'), MoneyError);
    assert.throws(() => assertUc(Number.POSITIVE_INFINITY, 'x'), MoneyError);
  });

  test('rejects anything past the representable maximum', () => {
    assert.throws(() => assertUc(MAX_UC + 2, 'x'), MoneyError);
  });

  test('assertNonNegativeUc rejects a negative', () => {
    assert.throws(() => assertNonNegativeUc(-1, 'x'), MoneyError);
  });
});

describe('truncation direction — spec/ledger.md §3', () => {
  test('a charge rounds down', () => {
    assert.equal(chargeAmount(7, 2), 3);
    assert.equal(chargeAmount(1, 3), 0);
    assert.equal(chargeAmount(525, 1), 525);
  });

  test('a credit to the user rounds up', () => {
    assert.equal(creditAmount(7, 2), 4);
    assert.equal(creditAmount(1, 3), 1);
    assert.equal(creditAmount(6, 3), 2);
  });

  test('a provider cost rounds up, so margin is never overstated', () => {
    assert.equal(costAmount(7, 2), 4);
    assert.equal(costAmount(1, 1000), 1);
  });

  test('a charge never exceeds the credit for the same fraction', () => {
    for (let n = 0; n < 500; n += 1) {
      for (const d of [3, 7, 3600]) {
        assert.ok(chargeAmount(n, d) <= creditAmount(n, d), `n=${n} d=${d}`);
      }
    }
  });

  test('a zero denominator is an error, not an Infinity', () => {
    assert.throws(() => chargeAmount(1, 0), MoneyError);
    assert.throws(() => creditAmount(1, -1), MoneyError);
  });
});

describe('metering — the figures on the landing page', () => {
  // These are literals on purpose. Reading them from the fixture would only assert that
  // the fixture agrees with itself. An arithmetic case is written out in the test that
  // owns it, where changing it is visible in a diff.
  test('rtx 4090 at $0.56/hr for 9 seconds is 1400 micro-credits', () => {
    assert.equal(machineClass('rtx4090-24').rate_uc_per_hour, 560_000);
    assert.equal(owed(560_000, 9), 1400);
    assert.equal(formatUc(1400, 4), '$0.0014');
  });

  /**
   * The spec's worked example, kept at the spec's own rate.
   *
   * `owed(1800000, 4324) = 2162000` is `spec/ledger.md` §3.1, and the same figure is the
   * `required_uc` in `spec/errors.md`'s `insufficient_balance` example, so it must not
   * move when the catalog reprices. Catalog rates are tested separately.
   */
  test('the spec identity: 1h 12m 04s at $1.80/hr is $2.1620', () => {
    assert.equal(owed(1_800_000, 4324), 2_162_000);
    assert.equal(formatUc(2_162_000, 4), '$2.1620');
  });

  test('h100 at $1.82/hr for that same 1h 12m 04s is $2.1860', () => {
    assert.equal(machineClass('h100-80').rate_uc_per_hour, 1_820_000);
    assert.equal(owed(1_820_000, 4324), 2_186_022);
    assert.equal(formatUc(2_186_022, 4), '$2.1860');
  });

  test('a full hour is exactly the hourly rate', () => {
    for (const m of catalog.machine_classes) {
      assert.equal(owed(m.rate_uc_per_hour, 3600), m.rate_uc_per_hour, m.slug);
    }
  });

  test('every public meter figure matches the arithmetic', () => {
    // Five public meter lines, written as literals. The fixture carries only the one
    // captioned specimen the page shows.
    const cases: Array<[string, number, string]> = [
      ['rtx 4090 · 9s', owed(machineClass('rtx4090-24').rate_uc_per_hour, 9), '$0.0014'],
      ['picture · wide', quoteUc(model('picture-wide').price_uc_per_unit, 1), '$0.0030'],
      ['voice · 22s', quoteUc(model('voice-100w').price_uc_per_unit, 2), '$0.0044'],
      ['h100 · 1h 12m 04s', owed(machineClass('h100-80').rate_uc_per_hour, 4324), '$2.1860'],
      ['clip · 5s', quoteUc(model('clip-5s').price_uc_per_unit, 1), '$0.0400'],
    ];
    for (const [what, computed, displayed] of cases) {
      assert.equal(formatUc(computed, 4), displayed, what);
    }
  });

  test('the one specimen the fixture keeps is the one the page shows', () => {
    const row = catalog.published_examples.specimen_meter_row;
    const rate = machineClass(row.specimen_machine_class_slug).rate_uc_per_hour;
    assert.equal(owed(rate, row.specimen_metered_seconds), row.specimen_charged_uc);
    assert.equal(formatUc(row.specimen_charged_uc, 4), row.specimen_displayed_as);
    assert.equal(row.specimen_what, machineWhat(machineClass('rtx4090-24').display_name, 9));
  });

  test('nine seconds or nine hours, the same rate — no rounding up to the hour', () => {
    const rate = machineClass('rtx4090-24').rate_uc_per_hour;
    const short = owed(rate, 9);
    const long = owed(rate, 9 * 3600);
    // 3600x the seconds is 3600x the money, to the micro-credit.
    assert.equal(long, rate * 9);
    assert.ok(short < rate, 'nine seconds costs far less than an hour');
    // And a single second is billed, rather than snapped to a minute or an hour.
    assert.equal(owed(rate, 1), 155);
    /* The 4090 divides evenly into 3600 at $0.45, so it does not witness the truncation
     * on its own. The a6000 does: $0.37/hour is 102.77 uc a second and a second costs
     * 102, never 103. This line keeps a class that does not divide evenly. */
    assert.equal(owed(machineClass('a6000-48').rate_uc_per_hour, 1), 102);
  });

  test('the cheapest machine and one picture match the hero stats', () => {
    const cheapest = Math.min(...catalog.machine_classes.map((m) => m.rate_uc_per_hour));
    assert.equal(cheapest, catalog.published_examples.cheapest_machine_uc_per_hour);
    assert.equal(model('picture-wide').price_uc_per_unit, catalog.published_examples.one_picture_uc);
  });

  test('owed rejects a fractional second', () => {
    assert.throws(() => owed(210_000, 1.5), MoneyError);
  });
});

describe('the tick identity — spec/ledger.md §3.1', () => {
  const boundaries = (total: number, step: number): number[] => {
    const out: number[] = [];
    for (let s = step; s < total; s += step) out.push(s);
    out.push(total);
    return out;
  };

  test('the ticks sum to the closed form, for every cadence', () => {
    for (const m of catalog.machine_classes) {
      for (const total of [1, 9, 59, 60, 61, 3599, 3600, 3601, 4324, 86_400]) {
        for (const step of [1, 2, 5, 7, 10, 30, 60, 300]) {
          let previous = 0;
          let sum = 0;
          for (const s of boundaries(total, step)) {
            const delta = tickDeltaUc(m.rate_uc_per_hour, previous, s);
            assert.ok(delta >= 0, 'a tick never gives money back');
            sum += delta;
            previous = s;
          }
          assert.equal(sum, owed(m.rate_uc_per_hour, total), `${m.slug} total=${total} step=${step}`);
        }
      }
    }
  });

  test('the identity holds for random rates and random tick boundaries', () => {
    // Deterministic pseudo-random, so a failure reproduces exactly.
    let seed = 0x2f6e2b1;
    const next = (bound: number): number => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % bound;
    };
    for (let trial = 0; trial < 400; trial += 1) {
      const rate = 1 + next(5_000_000);
      const total = 1 + next(20_000);
      const cuts = new Set<number>([total]);
      for (let i = 0; i < 1 + next(40); i += 1) cuts.add(1 + next(total));
      const ordered = [...cuts].sort((a, b) => a - b);
      let previous = 0;
      let sum = 0;
      for (const s of ordered) {
        sum += tickDeltaUc(rate, previous, s);
        previous = s;
      }
      assert.equal(sum, owed(rate, total), `rate=${rate} total=${total}`);
    }
  });

  test('a zero-length tick charges zero', () => {
    assert.equal(tickDeltaUc(210_000, 100, 100), 0);
  });

  test('a short tick at a low rate can legitimately charge zero', () => {
    // $0.07/hr for one second is 19.44 uc; the first tick of a one-second cadence is 19,
    // and at a rate low enough, a one-second tick rounds to nothing.
    assert.equal(tickDeltaUc(1, 0, 1), 0);
    assert.equal(tickDeltaUc(70_000, 0, 1), 19);
  });

  test('a meter cannot run backwards', () => {
    assert.throws(() => tickDeltaUc(210_000, 100, 99), MoneyError);
  });
});

describe('meteredSeconds', () => {
  test('is a floor over integer milliseconds', () => {
    assert.equal(meteredSeconds(1000, 10_999), 9);
    assert.equal(meteredSeconds(1000, 11_000), 10);
    assert.equal(meteredSeconds(1000, 1000), 0);
    assert.equal(meteredSeconds(1000, 500), 0, 'a clock skew never produces a negative meter');
  });

  test('matches the hero receipt window', () => {
    const from = Date.parse('2026-11-27T14:02:11.004Z');
    const to = Date.parse('2026-11-27T14:02:20.118Z');
    assert.equal(meteredSeconds(from, to), 9);
    assert.equal(owed(210_000, meteredSeconds(from, to)), 525);
  });

  test('rejects fractional milliseconds', () => {
    assert.throws(() => meteredSeconds(1.5, 2), MoneyError);
  });
});

describe('outputs', () => {
  test('a quote is a multiplication, so there is no truncation to argue about', () => {
    assert.equal(quoteUc(3000, 1), 3000);
    assert.equal(quoteUc(40_000, 3), 120_000);
    assert.equal(quoteUc(2200, 2), 4400);
  });

  test('voice units round up, because 101 words really is two hundred-word units', () => {
    assert.equal(voiceUnitCount(1), 1);
    assert.equal(voiceUnitCount(100), 1);
    assert.equal(voiceUnitCount(101), 2);
    assert.equal(voiceUnitCount(200), 2);
    assert.equal(voiceUnitCount(201), 3);
  });

  test('a 101-word voice line is two units', () => {
    // 22 seconds of speech is about 101 words, and 101 words is two hundred-word units.
    assert.equal(voiceUnitCount(101), 2);
    assert.equal(quoteUc(model('voice-100w').price_uc_per_unit, 2), 4400);
  });

  test('every model carries a provider cost, so margin is known per unit', () => {
    for (const m of catalog.models) {
      assert.ok(Number.isInteger(m.provider_cost_uc_per_unit), m.slug);
      assert.ok(m.provider_cost_uc_per_unit >= 0, m.slug);
      assert.ok(m.price_uc_per_unit > 0, m.slug);
    }
  });

  test('a zero or fractional unit count is refused', () => {
    assert.throws(() => quoteUc(3000, 0), MoneyError);
    assert.throws(() => quoteUc(3000, 1.5), MoneyError);
  });
});

describe('deposits', () => {
  test('one USDG is one credit', () => {
    assert.equal(creditForDeposit('1000000', 6, 1_000_000), 1_000_000);
    assert.equal(creditForDeposit('25000000', 6, 1_000_000), 25_000_000);
  });

  test('a fractional credit rounds up, in the user\'s favour', () => {
    // 1 wei of ETH at $3,000/ETH is a vanishing amount; it credits one micro-credit,
    // not zero.
    assert.equal(creditForDeposit('1', 18, 3_000_000_000), 1);
  });

  test('an 18-decimal amount is handled exactly', () => {
    // 0.001 ETH at $3,000/ETH is $3.00.
    assert.equal(creditForDeposit('1000000000000000', 18, 3_000_000_000), 3_000_000);
  });

  test('a deposit larger than the ledger can represent is an error, not a silent loss', () => {
    assert.throws(() => creditForDeposit('1'.repeat(40), 0, 1_000_000), MoneyError);
  });

  test('a non-numeric asset amount is refused', () => {
    assert.throws(() => creditForDeposit('1.5', 6, 1_000_000), MoneyError);
    assert.throws(() => creditForDeposit('-1', 6, 1_000_000), MoneyError);
  });
});

describe('margin', () => {
  // Margin arithmetic, tested on numbers that are nobody's books. Operating history is
  // never a fixture: a page rendering it as what happened in the last 24 hours would
  // agree with the fixture.
  test('kept is collected less paid out, and the margin is the share kept', () => {
    const collected = 18_402_170_000;
    const paidOut = 11_205_400_000;
    assert.equal(collected - paidOut, 7_196_770_000);
    // 3910.82 basis points, truncated. A published margin rounds down for the same reason
    // a charge does.
    assert.equal(marginBasisPoints(collected, paidOut), 3910);
    assert.equal(marginBasisPoints(1_000_000, 570_000), 4300);
  });

  test('is null when nothing was collected', () => {
    assert.equal(marginBasisPoints(0, 0), null);
  });

  test('can be negative, and truncates toward zero when it is', () => {
    // A window where refunds exceeded margin. The public books publish this.
    assert.equal(marginBasisPoints(1000, 1500), -5000);
    assert.equal(marginBasisPoints(3, 4), -3333);
  });

  test('truncates toward zero when positive', () => {
    assert.equal(marginBasisPoints(3, 2), 3333);
  });
});

describe('formatUc — display truncates too', () => {
  test('never shows more money than there is', () => {
    assert.equal(formatUc(1_999_999, 4), '$1.9999');
    assert.equal(formatUc(1_999_999, 2), '$1.99');
    assert.equal(formatUc(999_999, 2), '$0.99');
  });

  test('groups thousands and keeps the sign', () => {
    assert.equal(formatUc(18_402_170_000, 2), '$18,402.17');
    assert.equal(formatUc(-525, 4), '-$0.0005');
    assert.equal(formatUc(7_196_770_000, 2), '$7,196.77');
    assert.equal(formatUc(11_205_400_000, 2), '$11,205.40');
  });

  test('zero decimal places drops the point entirely', () => {
    assert.equal(formatUc(18_402_170_000, 0), '$18,402');
  });

  test('it parts company with toFixed exactly where it matters', () => {
    // A page formatting with toFixed rounds; this truncates. The two agree for every
    // figure the catalog holds today, but at the cut point they differ, and the
    // difference is a page showing money that is not there.
    for (const uc of [1_999_999, 2_999_999, 209_999]) {
      const rounded = `$${(uc / 1_000_000).toFixed(2)}`;
      assert.notEqual(formatUc(uc, 2), rounded, `${uc} should expose the difference`);
    }
    assert.equal(formatUc(1_999_999, 2), '$1.99');
    assert.equal(`$${(1_999_999 / 1_000_000).toFixed(2)}`, '$2.00', 'what rounding would show');
  });

  test('every decimal place from none to six truncates', () => {
    assert.equal(formatUc(1_999_999, 1), '$1.9');
    assert.equal(formatUc(1_999_999, 3), '$1.999');
    assert.equal(formatUc(1_999_999, 5), '$1.99999');
    assert.equal(formatUc(1_999_999, 6), '$1.999999');
    assert.equal(formatUc(3000, 3), '$0.003', 'the figure the live strip shows for one picture');
  });
});

describe('time buckets', () => {
  test('an hour bucket is the UTC hour', () => {
    assert.equal(hourBucket('2026-11-27T14:02:20.118Z'), '2026-11-27T14');
    assert.equal(hourBucket('2026-11-27T14:59:59.999Z'), '2026-11-27T14');
    assert.equal(hourBucket('2026-11-27T15:00:00.000Z'), '2026-11-27T15');
  });

  test('a spend cap day is the UTC day, wherever the caller is', () => {
    assert.equal(utcDate('2026-11-27T23:59:59.999Z'), '2026-11-27');
    assert.equal(utcDate('2026-11-28T00:00:00.000Z'), '2026-11-28');
    // 19:00 in New York on the 27th is already the 28th in UTC.
    assert.equal(utcDate('2026-11-28T00:30:00.000Z'), '2026-11-28');
  });

  test('an invalid instant is an error', () => {
    assert.throws(() => hourBucket('yesterday'), MoneyError);
    assert.throws(() => utcDate('2026-13-45'), MoneyError);
  });
});

describe('the copy of the formatter a page pastes in', () => {
  /**
   * The snippet published in `README.md`, extracted and run.
   *
   * The page and the ledger have to print money the same way, and the page cannot import
   * from `test/harness`. So the formatter is published as a copyable snippet, and the
   * copy is executed here against the original so the two cannot drift apart.
   */
  const snippet = (): ((uc: number, dp?: number) => string) => {
    const readme = readFileSync(join(here, 'README.md'), 'utf8');
    const fence = /```js\n(\/\/ watt:usd-snippet[\s\S]*?)```/.exec(readme);
    assert.ok(fence, 'README.md no longer carries the watt:usd-snippet block');
    const source = fence[1] as string;
    assert.match(source, /function usd\(/);
    // `.toFixed(` as a call: the snippet's own comment says the word in order to warn
    // against it.
    assert.equal(
      /\.toFixed\s*\(/.test(source),
      false,
      'the published snippet must not call toFixed: it rounds, and a rounded price is a price we did not quote',
    );
    return new Function(`${source}\nreturn usd;`)() as (uc: number, dp?: number) => string;
  };

  test('agrees with formatUc wherever truncation and rounding differ', () => {
    const usd = snippet();
    const cases: Array<[number, 0 | 1 | 2 | 3 | 4 | 5 | 6]> = [
      [0, 2],
      [1, 6],
      [5, 4],
      [525, 4],
      [2_500, 3],
      [3_000, 4],
      [70_000, 2],
      [210_000, 3],
      [999_999, 2],
      [1_000_000, 0],
      [1_482_000, 4],
      [5_000_000, 0],
      [20_000_000, 0],
      [18_402_170_000, 2],
      [-525, 4],
      [-18_402_170_000, 2],
    ];
    for (const [uc, dp] of cases) {
      assert.equal(usd(uc, dp), formatUc(uc, dp), `${uc} at ${dp} dp`);
    }
  });

  test('and truncates where toFixed would have rounded up', () => {
    const usd = snippet();
    // Half a tenth of a cent rounds up under toFixed, and the page would quote a price
    // fractionally above the one charged.
    assert.equal(usd(50, 4), '$0.0000');
    assert.equal((50 / 1_000_000).toFixed(4), '0.0001'); // money-guard:allow this line IS the demonstration that toFixed rounds; the guard forbidding it is the point
    assert.equal(usd(999_999, 0), '$0');
    assert.equal(usd(-999_999, 2), '-$0.99');
  });

  test('every precision the page uses, against the original', () => {
    const usd = snippet();
    for (const dp of [0, 1, 2, 3, 4, 5, 6] as const) {
      for (const uc of [0, 1, 525, 166_000, 3_000, 5_000_000, 7_196_770_000]) {
        assert.equal(usd(uc, dp), formatUc(uc, dp), `${uc} at ${dp} dp`);
      }
    }
  });

  test('refuses a non-integer, exactly as the original does', () => {
    const usd = snippet();
    assert.throws(() => usd(2.5, 2));
    assert.throws(() => formatUc(2.5 as number, 2));
  });
});

describe('the edge check cannot be defeated by a rename', () => {
  /*
   * With a decimal in the rate, both spellings are refused:
   *
   *     cost_basis.rate_uc_per_hour = 2.5
   *     cost_basis.rateUcPerHour    = 2.5
   *
   * If `isQuantityField('rateUcPerHour')` were false, the decimal would pass the only
   * defence there is (a bigint column does not refuse it; PostgreSQL rounds 2.5 to 3,
   * silently) and reach a jsonb column that keeps it as a float, from which charges are
   * recomputed.
   *
   * The contract spells money fields in snake case. This check covers both spellings
   * regardless, because a camelCase money field can arrive from a provider payload or an
   * SDK.
   */
  test('a decimal rate is refused under both spellings', () => {
    assert.equal(isQuantityField('rate_uc_per_hour'), true);
    assert.equal(isQuantityField('rateUcPerHour'), true);
    assert.throws(
      () => assertIntegerFields({ cost_basis: { unit: 'second', rateUcPerHour: 2.5, seconds: 9 } }),
      MoneyError,
    );
    assert.throws(
      () => assertIntegerFields({ cost_basis: { unit: 'second', rate_uc_per_hour: 2.5, seconds: 9 } }),
      MoneyError,
    );
  });

  test('the field path in the error names the spelling that was sent', () => {
    // The caller reads the 422 and needs to find the field in their own payload.
    try {
      assertIntegerFields({ cost_basis: { rateUcPerHour: 2.5 } });
      assert.fail('a decimal was accepted');
    } catch (error: unknown) {
      assert.ok(error instanceof MoneyError);
      assert.equal(error.field, 'cost_basis.rateUcPerHour');
      assert.equal(error.code, 'not_an_integer');
    }
  });

  test('every quantity name the contract uses, in either spelling', () => {
    const pairs: Array<[string, string]> = [
      ['amount_uc', 'amountUc'],
      ['charged_uc', 'chargedUc'],
      ['refunded_uc', 'refundedUc'],
      ['metered_seconds', 'meteredSeconds'],
      ['price_uc_per_unit', 'priceUcPerUnit'],
      ['provider_cost_uc_per_hour', 'providerCostUcPerHour'],
      ['unit_count', 'unitCount'],
      ['tick_seq', 'tickSeq'],
      ['leaf_index', 'leafIndex'],
      ['block_number', 'blockNumber'],
      ['min_memory_gb', 'minMemoryGb'],
      ['memory_gb', 'memoryGb'],
    ];
    for (const [snake, camel] of pairs) {
      assert.equal(isQuantityField(snake), true, snake);
      assert.equal(isQuantityField(camel), true, camel);
      assert.equal(snakeCase(camel), snake, camel);
    }
  });

  test('and a field that holds no quantity is still left alone, in either spelling', () => {
    // The check must not reject decimals in fields that legitimately hold them.
    for (const name of ['name', 'walletId', 'wallet_id', 'createdAt', 'created_at', 'state', 'prompt']) {
      assert.equal(isQuantityField(name), false, name);
    }
    assert.doesNotThrow(() => assertIntegerFields({ temperature: 0.7, topP: 0.9 }));
  });

  test('snakeCase leaves a snake name alone and does not mangle digits', () => {
    assert.equal(snakeCase('rate_uc_per_hour'), 'rate_uc_per_hour');
    assert.equal(snakeCase('rtx4090Class'), 'rtx4090_class');
    assert.equal(snakeCase('uc'), 'uc');
    assert.equal(snakeCase(''), '');
  });
});

describe('the receipt line\'s `what` — part of the hash, so a fixed format', () => {
  test('matches both durations printed on the landing page', () => {
    assert.equal(machineWhat('rtx 4090', 9), 'rtx 4090 · 9s');
    assert.equal(machineWhat('h100', 4324), 'h100 · 1h 12m 04s');
  });

  test('the declared specimen row renders to the string the fixture prints', () => {
    const row = catalog.published_examples.specimen_meter_row;
    const name = machineClass(row.specimen_machine_class_slug).display_name;
    assert.equal(machineWhat(name, row.specimen_metered_seconds), row.specimen_what);
  });

  test('each kind renders its own way', () => {
    // A picture has no length, a clip's is five seconds per unit, and a voice
    // recording's is only known once it is made. These are written as literals.
    assert.equal(machineWhat(machineClass('h100-80').display_name, 4324), 'h100 · 1h 12m 04s');
    assert.equal(outputWhat(model('picture-wide').display_name, { unitCount: 1 }), 'picture · wide');
    assert.equal(clipWhat(model('clip-5s').display_name, 1), 'clip · 5s');
    assert.equal(voiceWhat(model('voice-100w').display_name, 22), 'voice · 22s');
  });

  test('the three duration forms, and nothing else', () => {
    assert.equal(duration(0), '0s');
    assert.equal(duration(1), '1s');
    assert.equal(duration(59), '59s');
    assert.equal(duration(60), '1m 00s');
    assert.equal(duration(72), '1m 12s');
    assert.equal(duration(3599), '59m 59s');
    assert.equal(duration(3600), '1h 00m 00s');
    assert.equal(duration(3661), '1h 01m 01s');
    assert.equal(duration(4324), '1h 12m 04s');
    assert.equal(duration(86_399), '23h 59m 59s');
    assert.equal(duration(90_000), '25h 00m 00s', 'hours are not wrapped into days');
  });

  test('padding is not optional — it is what makes the hash reproducible', () => {
    assert.notEqual(duration(4324), 'h100 · 1h 12m 4s');
    assert.equal(duration(4324).endsWith('04s'), true);
  });

  test('a fractional or negative duration is refused', () => {
    assert.throws(() => duration(1.5), /whole non-negative seconds/);
    assert.throws(() => duration(-1), /whole non-negative seconds/);
  });

  test('an output with a length shows the length, not the count', () => {
    assert.equal(clipWhat('clip', 1), 'clip · 5s');
    assert.equal(clipWhat('clip', 3), 'clip · 15s');
    assert.equal(voiceWhat('voice', 22), 'voice · 22s');
    assert.equal(voiceWhat('voice', 95), 'voice · 1m 35s');
  });

  test('an output with no length shows the count, and only above one', () => {
    assert.equal(outputWhat('picture · wide', { unitCount: 1 }), 'picture · wide');
    assert.equal(outputWhat('picture · wide', { unitCount: 3 }), 'picture · wide × 3');
    assert.throws(() => outputWhat('picture · wide', { unitCount: 0 }), /positive integer/);
  });

  test('the other kinds follow the one separator', () => {
    assert.equal(depositWhat('USDG'), 'top-up · USDG');
    assert.equal(payoutWhat('USDG'), 'payout · USDG');
    assert.equal(refundWhat('picture · wide'), 'refund · picture · wide');
    assert.equal(grantWhat(), 'credit · launch');
    assert.equal(adjustmentWhat('provider invoice'), 'adjustment · provider invoice');
  });
});

describe('the API edge — where a float would otherwise get in', () => {
  test('a decimal in a money field is rejected, with its path', () => {
    assert.throws(
      () => assertIntegerFields({ amount_uc: 2.5 }),
      (e: unknown) => {
        assert.ok(e instanceof MoneyError);
        assert.equal(e.code, 'not_an_integer');
        assert.equal(e.field, 'amount_uc');
        return true;
      },
    );
  });

  test('it is rejected, never coerced — 2.5 is not 2', () => {
    const body = { amount_uc: 2.5 };
    assert.throws(() => assertIntegerFields(body), MoneyError);
    assert.equal(body.amount_uc, 2.5, 'the body is not mutated on the way through');
  });

  test('a nested decimal is found, and the path says where', () => {
    assert.throws(
      () => assertIntegerFields({ outputs: [{ model: 'x' }, { quoted_uc: 0.5 }] }),
      (e: unknown) => {
        assert.ok(e instanceof MoneyError);
        assert.equal(e.field, 'outputs[1].quoted_uc');
        return true;
      },
    );
  });

  test('every quantity suffix in data-model.md §1.3 is covered', () => {
    for (const field of [
      'amount_uc',
      'daily_cap_uc',
      'rate_uc_per_hour',
      'price_uc_per_unit',
      'rate_uc_per_whole_unit',
      'metered_seconds',
      'duration_ms',
      'memory_gb',
      'unit_count',
      'leaf_count',
      'bytes',
      'tick_seq',
      'asset_decimals',
    ]) {
      assert.ok(isQuantityField(field), `${field} is not recognised as a quantity`);
      assert.throws(() => assertIntegerFields({ [field]: 1.5 }), MoneyError, field);
    }
  });

  test('a field nobody has written yet is covered, because the rule is on the name', () => {
    // This is why the check denies by name rather than by schema.
    assert.ok(isQuantityField('booking_stake_uc'));
    assert.ok(isQuantityField('slashed_uc'));
    assert.throws(() => assertIntegerFields({ booking_stake_uc: 0.1 }), MoneyError);
  });

  test('a quantity sent as a string is refused too', () => {
    assert.throws(
      () => assertIntegerFields({ amount_uc: '2500' }),
      (e: unknown) => {
        assert.ok(e instanceof MoneyError);
        assert.equal(e.code, 'wrong_type');
        return true;
      },
    );
  });

  test('on-chain amounts stay strings and are left alone', () => {
    // asset_amount is base units as a decimal string, by design — §2.3.
    assert.equal(isQuantityField('asset_amount'), false);
    assert.doesNotThrow(() =>
      assertIntegerFields({ asset_amount: '1000000000000000', asset_decimals: 18 }),
    );
  });

  test('integers, nulls, strings and nested objects pass', () => {
    assert.doesNotThrow(() =>
      assertIntegerFields({
        amount_uc: 525,
        provider_cost_uc: 0,
        metered_seconds: 9,
        stop_reason: null,
        prompt: 'a kettle, 2.5 litres',
        cost_basis: { unit: 'second', rate_uc_per_hour: 210_000, seconds_from: 0, seconds_to: 9 },
        receipt_ids: ['rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC'],
      }),
    );
  });

  test('a prompt containing a decimal is not a money field', () => {
    // The check is on field names, so prose is prose.
    assert.doesNotThrow(() => assertIntegerFields({ prompt: 'charge me 2.5 dollars' }));
  });

  test('a non-object body is not an error', () => {
    assert.doesNotThrow(() => assertIntegerFields(null));
    assert.doesNotThrow(() => assertIntegerFields('hello'));
    assert.doesNotThrow(() => assertIntegerFields(42));
  });
});
