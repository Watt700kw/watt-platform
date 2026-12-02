/**
 * The receipt line: its canonical bytes, and whether its own figures agree.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  assertLineArithmetic,
  canonicalReceiptJson,
  leafHash,
  transferBasis,
} from './receipts.ts';
import * as merkle from '../receipts/merkle.ts';
import type { ReceiptLine } from './types.ts';

/**
 * The write-side half of the payout line's redundant figure.
 *
 * `net_uc` is `amount_uc - network_fee_uc`. A redundant figure inside a hash is safe only
 * when something compares it. `scripts/verify-receipt.ts` compares it when a receipt is
 * verified; `assertLineArithmetic` compares it before the line is hashed, because by
 * verification time the leaf is already in a sealed tree.
 *
 * `payoutInTransaction` derives both figures from one subtraction and cannot trip the
 * guard. The guard covers a caller that supplies a fee from elsewhere, and the structural
 * case: `amount_uc` accumulates across the entries on a receipt while `basis` is
 * overwritten by the latest call, so a second entry on a payout receipt would otherwise
 * write a line whose own figures disagree.
 */
function transferLineFor(amountUc: number, feeUc: number, netUc: number): ReceiptLine {
  return {
    v: 1,
    receipt_id: 'rcp_01JD',
    wallet: '0x4f',
    kind: 'payout',
    what: 'payout · USDG',
    hour: '2026-11-27T14',
    from: '2026-11-27T14:31:02.771Z',
    to: '2026-11-27T14:31:02.771Z',
    metered_seconds: null,
    amount_uc: amountUc,
    basis: { unit: 'transfer', asset: 'USDG', network_fee_uc: feeUc, net_uc: netUc },
  } as unknown as ReceiptLine;
}

describe('a transfer basis must add up before it is hashed', () => {
  const transferLine = transferLineFor;

  test('the canonical form carries all four fields and sorts them', () => {
    const json = canonicalReceiptJson(transferLine(50_000, 41_000, 9_000));
    assert.match(
      json,
      /"basis":\{"asset":"USDG","net_uc":9000,"network_fee_uc":41000,"unit":"transfer"\}/,
      'nested keys are sorted, so a verifier can reproduce them without a library',
    );
    // `metered_seconds` stays in the line as null. The key order is global, and
    // `canonicalReceiptJson` throws on a missing key, so dropping it for non-machine
    // kinds would rehash every existing deposit, grant, refund and adjustment.
    assert.match(json, /"metered_seconds":null,"amount_uc":50000/);
  });

  test('a net that does not match the subtraction is refused, not hashed', () => {
    // This line would hash without error and claim 50,000 arrived when 9,000 did,
    // because the leaf is over whatever the line says.
    const lying = transferLine(50_000, 41_000, 50_000);
    assert.ok(leafHash(lying).startsWith('0x'), 'hashing itself cannot tell — that is the point');

    assert.throws(
      () => assertLineArithmetic(lying),
      /net_uc 50000 must equal amount_uc 50000 minus network_fee_uc 41000/,
    );
  });

  test('a zero fee adds up, so the shape does not need the fee to be non-zero', () => {
    assertLineArithmetic(transferLine(50_000, 0, 50_000));
  });

  test('every consistent basis passes, and `none` passes without being checked', () => {
    // Each basis is checked on its own terms (§2f's table). `none` is the only one that
    // passes by making no claim.
    const honest: ReceiptLine[] = [
      {
        ...transferLine(525, 0, 525),
        metered_seconds: 9,
        basis: { unit: 'second', rate_uc_per_hour: 210_000, seconds_from: 0, seconds_to: 9 },
      } as unknown as ReceiptLine,
      {
        ...transferLine(525, 0, 525),
        basis: { unit: 'output', price_uc_per_unit: 175, unit_count: 3 },
      } as unknown as ReceiptLine,
      { ...transferLine(12_345, 0, 12_345), basis: { unit: 'none' } } as unknown as ReceiptLine,
    ];
    for (const line of honest) assertLineArithmetic(line);

    // `none` is unexamined: an amount with no relationship to anything still passes,
    // which makes it the correct basis for a refund.
    assertLineArithmetic({
      ...transferLine(1, 0, 1),
      basis: { unit: 'none' },
    } as unknown as ReceiptLine);
  });

  test('a metered line stating the instance seconds instead of the hour is refused', () => {
    // `metered_seconds` must be the width of the window. Hour two of a rental with
    // `metered_seconds: 4200` beside a charge for 600 seconds is refused.
    assert.throws(
      () =>
        assertLineArithmetic({
          ...transferLine(35_000, 0, 35_000),
          metered_seconds: 4200,
          basis: {
            unit: 'second',
            rate_uc_per_hour: 210_000,
            seconds_from: 3600,
            seconds_to: 4200,
          },
        } as unknown as ReceiptLine),
      /metered_seconds 4200 must equal seconds_to 4200 - seconds_from 3600 = 600/,
    );
  });

  test('hour two of a rental passes', () => {
    // `owed(4200) - owed(3600) == 35000`. The identity is over the window, not over the
    // cumulative `owed(4200) = 245000`.
    assertLineArithmetic({
      ...transferLine(35_000, 0, 35_000),
      metered_seconds: 600,
      basis: { unit: 'second', rate_uc_per_hour: 210_000, seconds_from: 3600, seconds_to: 4200 },
    } as unknown as ReceiptLine);
  });
});

/**
 * There is one canonical form, and this asserts identity rather than agreement.
 *
 * `spec/data-model.md` §2e: the ledger imports `canonicalReceiptJson` and `leafHash` from
 * `src/receipts/merkle.ts`, the module the verifier uses. These tests assert `===` on the
 * function objects. An output-equality test would also pass against a second
 * implementation; identity cannot be satisfied by re-implementing.
 */
describe('the ledger does not have its own canonical form', () => {
  test('the hashing functions are the same objects, not copies that agree', () => {
    assert.equal(
      leafHash,
      merkle.leafHash,
      'a second implementation would pass an output test and fail this one',
    );
    assert.equal(canonicalReceiptJson, merkle.canonicalReceiptJson);
  });

  test('the writer and verifier produce the same bytes for the payout basis', () => {
    // The `transfer` basis is canonicalised by the one shared function, so the writer
    // and the verifier produce identical bytes for it.
    const line = transferLineFor(50_000, 41_000, 9_000);
    assert.equal(canonicalReceiptJson(line), merkle.canonicalReceiptJson(line));
    assert.equal(leafHash(line), merkle.leafHash(line));
  });
});

/**
 * `transferBasis` is the only constructor of the payout basis, so a test double can
 * derive the basis from it rather than restating the shape.
 */
describe('the payout basis has one constructor', () => {
  test('net_uc is derived, so a caller cannot pass a wrong one', () => {
    assert.deepEqual(transferBasis({ asset: 'USDG', amountUc: 50_000, networkFeeUc: 41_000 }), {
      unit: 'transfer',
      asset: 'USDG',
      network_fee_uc: 41_000,
      net_uc: 9_000,
    });
    // There is no `netUc` parameter to get wrong. The signature enforces that, so there
    // is no runtime assertion for it here.
  });

  test('whatever it builds satisfies the guard, for any fee including zero', () => {
    for (const [amountUc, feeUc] of [
      [50_000, 41_000],
      [50_000, 0],
      [1, 0],
      [Number.MAX_SAFE_INTEGER, 1],
    ] as const) {
      const basis = transferBasis({ asset: 'USDG', amountUc, networkFeeUc: feeUc });
      assertLineArithmetic({ ...transferLineFor(amountUc, feeUc, 0), basis } as never);
    }
  });
});

/**
 * `output`: `amount_uc == price_uc_per_unit × unit_count` — §2f.
 *
 * `quoteUc` does no division, so there is no truncation and the two sides must be equal.
 */
describe('an output basis must equal its own multiplication', () => {
  function outputLine(amountUc: number, priceUc: number, count: number): ReceiptLine {
    return {
      ...transferLineFor(amountUc, 0, amountUc),
      kind: 'output',
      what: 'picture · wide',
      basis: { unit: 'output', price_uc_per_unit: priceUc, unit_count: count },
    } as unknown as ReceiptLine;
  }

  test('an honest line passes, including above one unit', () => {
    assertLineArithmetic(outputLine(3000, 3000, 1));
    assertLineArithmetic(outputLine(525, 175, 3));
  });

  test('a partial amount against a full-price basis is refused', () => {
    // A partial refund must not carry the charge's basis: a 1,000 refund of a 3,000
    // charge would read "1 unit at 3,000".
    assert.throws(
      () => assertLineArithmetic(outputLine(1000, 3000, 1)),
      /amount_uc 1000 must equal price_uc_per_unit 3000 × unit_count 1 = 3000/,
    );
  });

  test('a wrong unit count is refused', () => {
    assert.throws(() => assertLineArithmetic(outputLine(525, 175, 2)), /= 350\./);
  });
});
