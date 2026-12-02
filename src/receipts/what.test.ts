/**
 * The `what` renderer, asserted against `spec/data-model.md` §7.1.
 *
 * The hashing is pinned elsewhere: `test/harness/chain.test.ts` regenerates the byte
 * string and leaf-hash vector of §7.1 from the implementation and asserts that the
 * document matches. This file covers the renderer.
 *
 * `what` is inside the hashed receipt line. Two renderings that differ by one space
 * are two different leaf hashes for the same charge, and one of them fails to verify
 * against the root on chain, so a formatting change here would invalidate every
 * receipt already issued. The boundaries are where that is most likely: the form
 * changes at 60 seconds and at 3600, and the padding differs between the two.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { duration, machineWhat, outputWhat } from './what.ts';

describe('the what renderer', () => {
  test('renders the two strings printed in §7.1, padding included', () => {
    // Verbatim from the document. `1h 12m 4s` would be a different leaf hash for the
    // same charge.
    assert.equal(machineWhat('rtx 4090', 9), 'rtx 4090 · 9s');
    assert.equal(machineWhat('h100', 4324), 'h100 · 1h 12m 04s');
  });

  test('switches form at exactly 60 and 3600 seconds', () => {
    // 59 is still bare seconds, 60 is the minute form with padded seconds, 3599 is
    // still minutes, and 3600 is the hour form.
    assert.equal(duration(59), '59s');
    assert.equal(duration(60), '1m 00s');
    assert.equal(duration(3599), '59m 59s');
    assert.equal(duration(3600), '1h 00m 00s');
  });

  test('pads seconds inside the minute form and minutes inside the hour form', () => {
    assert.equal(duration(0), '0s');
    assert.equal(duration(72), '1m 12s');
    assert.equal(duration(3661), '1h 01m 01s');
    assert.equal(duration(86_400), '24h 00m 00s');
  });

  test('refuses a duration it cannot render', () => {
    // A fractional or negative duration on a receipt line is a bug upstream. Rounding
    // it would produce a line indistinguishable from a correct one.
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) { // money-guard:allow the fractional duration IS the test — asserted to be refused
      assert.throws(() => duration(bad), /duration/, `rendered ${bad}`);
    }
  });

  test('separates with U+00B7, not a hyphen or a bullet', () => {
    // Asserted by code point, because an editor or a linter replacing the separator
    // would change every leaf hash while looking like a typography change. §7.1 rule 4
    // adds that it is carried as raw UTF-8: a serialiser that escapes it produces a
    // different leaf for every receipt.
    const line = machineWhat('x', 1);
    assert.equal(line, 'x · 1s');
    assert.equal(line.codePointAt(2), 0x00b7, 'the separator is U+00B7 itself');
    assert.ok(!line.includes('-'), 'not a hyphen');
    assert.ok(!line.includes('•'), 'not a bullet');
  });

  test('carries × raw in the image form', () => {
    // §7.1 rule 4 names this character alongside the middle dot.
    const what = outputWhat('picture', { unitCount: 2 });
    assert.ok(what.includes('×'), `expected a raw multiplication sign in ${what}`);
    assert.ok(!what.includes('x2') && !what.includes('*'), 'not an ASCII substitute');
  });
});
