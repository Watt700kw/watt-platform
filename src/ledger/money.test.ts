/**
 * The money rules, and their agreement with the reference implementation.
 *
 * `src/ledger/money.ts` re-implements `test/harness/money.ts`, so this file runs random
 * inputs through both and asserts they agree. Two implementations that agree on random
 * inputs are either both right or wrong in the same way, and the figures published on
 * the landing page pin down which.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import * as mine from './money.ts';
import * as reference from '../../test/harness/money.ts';
import { isWattError } from '../api/errors.ts';

/**
 * A deterministic generator, so a failure reproduces.
 *
 * `Math.random` is banned in the money directories by `eslint.config.js`, and a property
 * test must be replayable from its seed.
 */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    // xorshift32.
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x100000000;
  };
}

const ITERATIONS = 20_000;

describe('the published figures', () => {
  test('owed(9) at $0.21/hour is 525 uc — the hero receipt', () => {
    assert.equal(mine.owed(210000, 9), 525);
  });

  test('owed(3600) at $0.21/hour is exactly the hourly rate', () => {
    assert.equal(mine.owed(210000, 3600), 210000);
  });

  test('owed(4324) at $1.80/hour is 2162000 uc — the h100 line', () => {
    assert.equal(mine.owed(1800000, 4324), 2162000);
  });

  test('nine seconds or nine hours, same rate, no rounding up to the hour', () => {
    // There is no minimum billable period, so the per-second amount is linear in the
    // seconds and nothing jumps at a boundary.
    assert.equal(mine.owed(210000, 1), 58);
    assert.equal(mine.owed(210000, 2), 116);
    assert.equal(mine.owed(210000, 59), 3441);
    assert.equal(mine.owed(210000, 60), 3500);
  });

  test('an output quote is a multiplication, so it truncates nothing', () => {
    assert.equal(mine.quoteUc(3000, 1), 3000);
    assert.equal(mine.quoteUc(3000, 3), 9000);
    assert.equal(mine.quoteUc(40000, 1), 40000);
  });
});

describe('the two implementations agree', () => {
  test('chargeAmount floors, over random inputs', () => {
    const random = rng(0x5eed);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const numerator = Math.floor(random() * 1_000_000_000);
      const denominator = 1 + Math.floor(random() * 100000);
      assert.equal(
        mine.chargeAmount(numerator, denominator),
        reference.chargeAmount(numerator, denominator),
        `chargeAmount(${numerator}, ${denominator})`,
      );
    }
  });

  test('creditAmount and costAmount ceil, over random inputs', () => {
    const random = rng(0xc0ffee);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const numerator = Math.floor(random() * 1_000_000_000);
      const denominator = 1 + Math.floor(random() * 100000);
      assert.equal(
        mine.creditAmount(numerator, denominator),
        reference.creditAmount(numerator, denominator),
      );
      assert.equal(
        mine.costAmount(numerator, denominator),
        reference.costAmount(numerator, denominator),
      );
    }
  });

  test('owed agrees over random rates and durations', () => {
    const random = rng(0xbeef);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const rateUcPerHour = 1 + Math.floor(random() * 5_000_000);
      const seconds = Math.floor(random() * 200_000);
      assert.equal(
        mine.owed(rateUcPerHour, seconds),
        reference.owed(rateUcPerHour, seconds),
        `owed(${rateUcPerHour}, ${seconds})`,
      );
    }
  });

  test('tickDeltaUc agrees over random tick boundaries', () => {
    const random = rng(0xfeed);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const rateUcPerHour = 1 + Math.floor(random() * 5_000_000);
      const before = Math.floor(random() * 100_000);
      const after = before + Math.floor(random() * 10_000);
      assert.equal(
        mine.tickDeltaUc(rateUcPerHour, before, after),
        reference.tickDeltaUc(rateUcPerHour, before, after),
      );
    }
  });

  test('meteredSeconds agrees, including when the clock does not move', () => {
    const random = rng(0x1234);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const answeredAtMs = Math.floor(random() * 2_000_000_000_000);
      const throughAtMs = answeredAtMs + Math.floor(random() * 100_000) - 50_000;
      assert.equal(
        mine.meteredSeconds(answeredAtMs, throughAtMs),
        reference.meteredSeconds(answeredAtMs, throughAtMs),
      );
    }
  });

  test('quoteUc agrees', () => {
    const random = rng(0x4321);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const priceUcPerUnit = 1 + Math.floor(random() * 1_000_000);
      const unitCount = 1 + Math.floor(random() * 12);
      assert.equal(
        mine.quoteUc(priceUcPerUnit, unitCount),
        reference.quoteUc(priceUcPerUnit, unitCount),
      );
    }
  });

  test('hourBucket and utcDate agree over random instants', () => {
    const random = rng(0x9999);
    for (let i = 0; i < 5000; i += 1) {
      const iso = new Date(Math.floor(random() * 4_000_000_000_000)).toISOString();
      assert.equal(mine.hourBucket(iso), reference.hourBucket(iso));
      assert.equal(mine.utcDate(iso), reference.utcDate(iso));
    }
  });

  test('isQuantityField agrees on the snake_case names the schema uses', () => {
    const names = [
      'amount_uc',
      'balance_uc',
      'daily_cap_uc',
      'rate_uc_per_hour',
      'price_uc_per_unit',
      'rate_uc_per_whole_unit',
      'metered_seconds',
      'duration_ms',
      'memory_gb',
      'leaf_count',
      'unit_count',
      'bytes',
      'tick_seq',
      'asset_decimals',
      'seq',
      'version',
      'block_number',
      'log_index',
      'confirmations',
      'vcpus',
      'chain_id',
      'hours',
      'words',
      'limit',
      'width',
      'height',
      'attempt_count',
      'min_memory_gb',
      // and things that are not quantities
      'wallet_id',
      'asset_amount',
      'address',
      'what',
      'state',
      'uc_but_not_really',
    ];
    for (const name of names) {
      assert.equal(
        mine.isQuantityField(name),
        reference.isQuantityField(name),
        `isQuantityField(${name})`,
      );
    }
  });

  test('both guard the camelCase spellings', () => {
    // A decimal in a camelCase money field, such as `{"cost_basis":{"rateUcPerHour":2.5}}`,
    // must be refused by both implementations. `cost_basis` is a `jsonb` column that
    // would keep the float, and charges are recomputed from it.
    //
    // The camelCase cover is permanent. `CostBasis` is snake_case and §2.1 makes that
    // normative for every field that crosses a boundary, but a camelCase money field can
    // still arrive from a provider payload or an SDK, and a deny-by-name check must not
    // be defeatable by a rename.
    for (const name of ['rateUcPerHour', 'priceUcPerUnit', 'unitCount', 'amountUc']) {
      assert.equal(mine.isQuantityField(name), true, `${name} must be guarded here`);
      assert.equal(reference.isQuantityField(name), true, `${name} must be guarded in the harness`);
    }
  });

  test('both reject a non-integer, and both reject the same ones', () => {
    const values = [2.5, -2.5, 0.4, Number.NaN, Number.POSITIVE_INFINITY, '5', null, undefined, {}]; // money-guard:allow the decimal IS the test — it must be rejected, not stored
    for (const value of values) {
      const mineThrew = threw(() => mine.assertUc(value, 'amount_uc'));
      const referenceThrew = threw(() => reference.assertUc(value, 'amount_uc'));
      assert.equal(mineThrew, referenceThrew, `disagreement on ${String(value)}`);
      assert.equal(mineThrew, true, `${String(value)} must not be accepted as money`);
    }
  });

  test('both accept the same integers', () => {
    const random = rng(0xabcd);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const value = Math.floor(random() * Number.MAX_SAFE_INTEGER) * (random() < 0.5 ? -1 : 1); // money-guard:allow the decimal IS the test — it must be rejected, not stored
      assert.equal(mine.assertUc(value, 'amount_uc'), reference.assertUc(value, 'amount_uc'));
    }
  });
});

function threw(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

describe('the tick identity — invariant I12', () => {
  test('the sum of the deltas equals owed(total), for any cadence', () => {
    const random = rng(0x12345);
    for (let i = 0; i < 2000; i += 1) {
      const rateUcPerHour = 1 + Math.floor(random() * 3_000_000);
      const total = 1 + Math.floor(random() * 50_000);

      // A random, uneven cadence — which is the case that catches per-tick flooring.
      const boundaries: number[] = [];
      let at = 0;
      while (at < total) {
        at = Math.min(total, at + 1 + Math.floor(random() * 120));
        boundaries.push(at);
      }

      let sum = 0;
      let previous = 0;
      for (const boundary of boundaries) {
        sum += mine.tickDeltaUc(rateUcPerHour, previous, boundary);
        previous = boundary;
      }

      assert.equal(
        sum,
        mine.owed(rateUcPerHour, total),
        `Σ deltas ≠ owed(${total}) at ${rateUcPerHour}/hr over ${boundaries.length} ticks`,
      );
    }
  });

  test('flooring each tick separately gives a different total', () => {
    // The mistake §3.1 warns about: per-tick flooring favours the user, so nothing
    // fails, and the total disagrees with `owed(total)`.
    const rateUcPerHour = 210000;
    const ticks = [1, 2, 3, 4, 5, 6, 7, 8, 9];
    let naive = 0;
    let previous = 0;
    for (const second of ticks) {
      naive += mine.owed(rateUcPerHour, second - previous);
      previous = second;
    }
    assert.equal(naive, 522, 'nine one-second floors lose three micro-credits');
    assert.equal(mine.owed(rateUcPerHour, 9), 525, 'the closed form does not');
    assert.notEqual(naive, mine.owed(rateUcPerHour, 9));
  });

  test('a zero delta is legal and common at short cadences', () => {
    // §3.1: "A delta of 0 is legal and common at short cadences."
    assert.equal(mine.tickDeltaUc(210000, 0, 0), 0);
    assert.equal(mine.tickDeltaUc(1, 0, 1), 0, 'one micro-credit an hour owes nothing after a second');
  });

  test('a meter never runs backwards', () => {
    assert.throws(() => mine.tickDeltaUc(210000, 10, 9), (error: unknown) => isWattError(error));
  });
});

describe('truncation direction, which is decided by who benefits', () => {
  test('a charge of half a micro-credit is nothing', () => {
    // The user never pays a fraction they did not use.
    assert.equal(mine.chargeAmount(1, 2), 0);
    assert.equal(mine.chargeAmount(3, 2), 1);
  });

  test('a credit of half a micro-credit is one', () => {
    // A refund never leaves a fraction behind.
    assert.equal(mine.creditAmount(1, 2), 1);
    assert.equal(mine.creditAmount(3, 2), 2);
  });

  test('a cost of half a micro-credit is one, so margin is never overstated', () => {
    assert.equal(mine.costAmount(1, 2), 1);
  });

  test('the three directions disagree on the same input', () => {
    assert.equal(mine.chargeAmount(5, 2), 2);
    assert.equal(mine.creditAmount(5, 2), 3);
    assert.equal(mine.costAmount(5, 2), 3);
  });

  test('there is no roundAmount', () => {
    // §3: "There is no `roundAmount`. If someone adds one, that is the bug."
    assert.equal((mine as Record<string, unknown>)['roundAmount'], undefined);
    assert.equal((reference as Record<string, unknown>)['roundAmount'], undefined);
  });
});

describe('the request-edge integer check', () => {
  test('a decimal in a money field is rejected, with its path', () => {
    assert.throws(
      () => mine.assertIntegerFields({ amount_uc: 2.5 }), // money-guard:allow the decimal IS the test — it must be rejected, not stored
      (error: unknown) => {
        assert.ok(isWattError(error));
        assert.equal(error.code, 'validation_failed');
        const fields = error.details?.['fields'] as { path: string; code: string }[];
        assert.equal(fields[0]?.path, 'amount_uc');
        assert.equal(fields[0]?.code, 'not_an_integer');
        return true;
      },
    );
  });

  test('a GPU driver’s version is text the contract declares, not a quantity sent as a string', () => {
    // `driver.version` is a string in `HostAgentRegisterRequest`. A two-part driver version
    // such as 550.120 looks like a decimal and must still be accepted.
    mine.assertIntegerFields({ driver: { version: '550.120', cuda_version: '12.4' }, engine: { version: '27.3' } });
    // Everywhere else a `version` is a quantity, and a numeric string in it is still refused.
    assert.throws(() => mine.assertIntegerFields({ version: '7' }), /must be a JSON number/);
    assert.throws(() => mine.assertIntegerFields({ host: { driver: { version: '550.120' } } }), /must be a JSON number/);
    // And a decimal number in the exempt path is refused like any other.
    assert.throws(() => mine.assertIntegerFields({ driver: { version: 2.5 } }), /.*/); // money-guard:allow the decimal IS the test — it must be rejected, not stored
  });

  test('0.4 is rejected, which the column would have stored as 0', () => {
    assert.throws(() => mine.assertIntegerFields({ amount_uc: 0.4 }), /.*/); // money-guard:allow the decimal IS the test — it must be rejected, not stored
  });

  test('-2.5 is rejected, which the column would have stored as -3', () => {
    assert.throws(() => mine.assertIntegerFields({ amount_uc: -2.5 }), /.*/); // money-guard:allow the decimal IS the test — it must be rejected, not stored
  });

  test('a decimal nested in an object is rejected, with a nested path', () => {
    assert.throws(
      () => mine.assertIntegerFields({ outer: { inner: { daily_cap_uc: 1.5 } } }), // money-guard:allow the decimal IS the test — it must be rejected, not stored
      (error: unknown) => {
        const fields = (error as { details: { fields: { path: string }[] } }).details.fields;
        assert.equal(fields[0]?.path, 'outer.inner.daily_cap_uc');
        return true;
      },
    );
  });

  test('a decimal inside an array is rejected, with an indexed path', () => {
    assert.throws(
      () => mine.assertIntegerFields({ items: [{ amount_uc: 1 }, { amount_uc: 2.5 }] }), // money-guard:allow the decimal IS the test — it must be rejected, not stored
      (error: unknown) => {
        const fields = (error as { details: { fields: { path: string }[] } }).details.fields;
        assert.equal(fields[0]?.path, 'items[1].amount_uc');
        return true;
      },
    );
  });

  test('every money field name in the schema is covered', () => {
    // The names that actually appear as `*_uc` in spec/data-model.md, each tried with a
    // decimal. A field this check misses is a field a client can send 2.5 to.
    const moneyFields = [
      'amount_uc',
      'balance_uc',
      'held_uc',
      'refundable_uc',
      'lifetime_charged_uc',
      'lifetime_credited_uc',
      'daily_cap_uc',
      'spent_uc',
      'provider_cost_uc',
      'balance_after_uc',
      'cost_uc',
      'charged_uc',
      'quoted_uc',
      'refunded_uc',
      'credited_uc',
      'requested_uc',
      'rate_uc_per_hour',
      'provider_cost_uc_per_hour',
      'price_uc_per_unit',
      'provider_cost_uc_per_unit',
      'rate_uc_per_whole_unit',
      'available_uc',
      'granted_uc',
      'remaining_uc',
      'required_uc',
      'minimum_uc',
      'maximum_uc',
    ];
    for (const field of moneyFields) {
      assert.throws(
        () => mine.assertIntegerFields({ [field]: 2.5 }), // money-guard:allow the decimal IS the test — it must be rejected, not stored
        `${field} accepted a decimal`,
      );
    }
  });

  test('a camelCase money field is refused too', () => {
    // `assertIntegerFields({ cost_basis: { rateUcPerHour: 2.5, … } })` must throw. The
    // field would otherwise reach a jsonb column that stores it as a float and that
    // charges are recomputed from. `CostBasis` itself is snake_case, so this spelling is
    // not reachable through it; the check stays so that the edge check cannot be
    // defeated by a rename.
    for (const field of ['rateUcPerHour', 'priceUcPerUnit', 'unitCount', 'amountUc', 'providerCostUc']) {
      assert.throws(
        () => mine.assertIntegerFields({ cost_basis: { [field]: 2.5 } }), // money-guard:allow the decimal IS the test
        (error: unknown) => {
          assert.ok(isWattError(error));
          const fields = error.details?.['fields'] as { path: string; code: string }[];
          assert.equal(fields[0]?.path, `cost_basis.${field}`);
          assert.equal(fields[0]?.code, 'not_an_integer');
          return true;
        },
        `${field} accepted a decimal`,
      );
    }
  });

  test('a camelCase name that is not a quantity is left alone', () => {
    mine.assertIntegerFields({ userAgent: 'x', createdAt: 'y', someRatio: 'z' });
    assert.equal(mine.isQuantityField('userAgent'), false);
    assert.equal(mine.isQuantityField('createdAt'), false);
  });

  test('a quantity sent as a string is rejected too', () => {
    // §2: money on the wire is "a JSON number, integer-valued, never a string".
    assert.throws(() => mine.assertIntegerFields({ amount_uc: '525' }), /.*/);
    assert.throws(() => mine.assertIntegerFields({ amount_uc: '2.5' }), /.*/);
  });

  test('an on-chain amount is a string and is left alone', () => {
    // §2.3: asset amounts are decimal strings of base units and are not micro-credits.
    mine.assertIntegerFields({ asset_amount: '1000000000000000', asset_decimals: 18 });
  });

  test('an integer passes, and so does a body with no money in it', () => {
    mine.assertIntegerFields({ amount_uc: 525 });
    mine.assertIntegerFields({ label: 'agent one', scopes: ['outputs:write'] });
    mine.assertIntegerFields(null);
    mine.assertIntegerFields('a string');
    mine.assertIntegerFields([]);
  });

  test('it rejects rather than coerces — 2.5 does not become 2', () => {
    const body = { amount_uc: 2.5 }; // money-guard:allow the decimal IS the test — it must be rejected, not stored
    assert.throws(() => mine.assertIntegerFields(body), /.*/);
    assert.equal(body.amount_uc, 2.5, 'the body is not modified on the way through'); // money-guard:allow the decimal IS the test — it must be rejected, not stored
  });
});

describe('the boundaries of what the ledger can represent', () => {
  test('MAX_UC is Number.MAX_SAFE_INTEGER, about $9.007 billion', () => {
    assert.equal(mine.MAX_UC, Number.MAX_SAFE_INTEGER);
    assert.equal(mine.MAX_UC, reference.MAX_UC);
  });

  test('an amount past it is an error, not a rounded number', () => {
    assert.throws(() => mine.assertUc(Number.MAX_SAFE_INTEGER + 2, 'amount_uc'), /.*/);
  });

  test('the top-up limits match the document and the constraint', () => {
    assert.equal(mine.MIN_TOPUP_UC, 5_000_000);
    assert.equal(mine.MAX_TOPUP_UC, 1_000_000_000);
    assert.equal(mine.MIN_TOPUP_UC, reference.MIN_TOPUP_UC);
    assert.equal(mine.MAX_TOPUP_UC, reference.MAX_TOPUP_UC);
  });

  test('a zero denominator is an error rather than an Infinity', () => {
    assert.throws(() => mine.chargeAmount(1, 0), /.*/);
    assert.throws(() => mine.creditAmount(1, 0), /.*/);
  });
});

describe('time helpers', () => {
  test('the hour bucket is the UTC hour, as char(13)', () => {
    assert.equal(mine.hourBucket('2026-11-27T14:02:20.118Z'), '2026-11-27T14');
    assert.match(mine.hourBucket('2026-11-27T14:02:20.118Z'), /^\d{4}-\d{2}-\d{2}T\d{2}$/);
  });

  test('the spend date is the UTC date, because caps reset at UTC midnight', () => {
    assert.equal(mine.utcDate('2026-11-27T23:59:59.999Z'), '2026-11-27');
    assert.equal(mine.utcDate('2026-11-28T00:00:00.000Z'), '2026-11-28');
  });

  test('the next reset is the next UTC midnight', () => {
    assert.equal(mine.nextUtcMidnight('2026-11-27T14:02:20.118Z'), '2026-11-28T00:00:00.000Z');
    assert.equal(mine.nextUtcMidnight('2026-11-27T00:00:00.000Z'), '2026-11-28T00:00:00.000Z');
    assert.equal(mine.nextUtcMidnight('2026-12-31T23:59:59.999Z'), '2027-01-01T00:00:00.000Z');
  });

  test('the end of the hour is the next hour boundary', () => {
    assert.equal(mine.endOfUtcHour('2026-11-27T14:02:20.118Z'), '2026-11-27T15:00:00.000Z');
    assert.equal(mine.endOfUtcHour('2026-11-27T23:30:00.000Z'), '2026-11-28T00:00:00.000Z');
  });

  test('an invalid instant is an error', () => {
    assert.throws(() => mine.hourBucket('not a date'), /.*/);
    assert.throws(() => mine.utcDate(''), /.*/);
  });
});
