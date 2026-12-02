/**
 * The chain stub: replay protection, confirmation depth, reorgs and seals.
 *
 * Payments require a replay attack test, a reorg test, and a test that a double-spent
 * authorisation credits exactly once. These are the harness-level versions, showing the
 * stub can express all three.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ChainStub,
  ChainError,
  CHAIN_ID,
  CAIP2,
  CONFIRMATION_DEPTH,
  ASSET_DECIMALS,
  testWallet,
  type Authorization,
} from './chain.ts';
import { testClock } from './clock.ts';
import { creditForDeposit } from './money.ts';
import {
  buildTree,
  buildProof,
  verifyProof,
  leafHash,
  canonicalReceiptJson,
  sealPayload,
  parseSealPayload,
  type ReceiptLine,
} from './merkle.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const TOKEN = '0x00000000000000000000000000000000000000dd';
const TREASURY = '0x00000000000000000000000000000000000000ee';

function setup() {
  const clock = testClock();
  const chain = new ChainStub({ clock });
  const payer = chain.register(testWallet('payer-one'));
  chain.fund(payer.address, 'USDG', '100000000'); // 100 USDG
  return { clock, chain, payer };
}

function authorization(chain: ChainStub, from: string, value: string, nonce: string, clock: { nowMs(): number }): Authorization {
  const nowSeconds = Math.floor(clock.nowMs() / 1000);
  return {
    from,
    to: TREASURY,
    value,
    validAfter: nowSeconds - 1,
    validBefore: nowSeconds + 3600,
    nonce,
  };
}

describe('chain identity', () => {
  test('is Robinhood Chain, and USDG settles, not USDC', () => {
    assert.equal(CHAIN_ID, 4663);
    assert.equal(CAIP2, 'eip155:4663');
    assert.equal(ASSET_DECIMALS.USDG, 6);
    assert.equal(ASSET_DECIMALS.ETH, 18);
  });

  test('confirmation depth is frozen at 12', () => {
    assert.equal(CONFIRMATION_DEPTH, 12);
  });
});

describe('EIP-3009 — the user signs and pays no gas', () => {
  test('a valid authorisation moves the tokens', () => {
    const { chain, payer, clock } = setup();
    const auth = authorization(chain, payer.address, '25000000', '0x' + '01'.repeat(32), clock);
    const signature = chain.sign(payer, chain.authorizationTypedData(auth, TOKEN));

    const tx = chain.submitTransferWithAuthorization({ authorization: auth, signature, asset: 'USDG', tokenAddress: TOKEN });

    assert.equal(tx.kind, 'transfer_with_authorization');
    assert.equal(chain.balanceOf(TREASURY, 'USDG'), '25000000');
    assert.equal(chain.balanceOf(payer.address, 'USDG'), '75000000');
    assert.equal(creditForDeposit(tx.value, 6, 1_000_000), 25_000_000, '25 USDG is $25 of credit');
  });

  test('a replayed authorisation is refused — credited exactly once', () => {
    const { chain, payer, clock } = setup();
    const auth = authorization(chain, payer.address, '25000000', '0x' + '02'.repeat(32), clock);
    const signature = chain.sign(payer, chain.authorizationTypedData(auth, TOKEN));

    chain.submitTransferWithAuthorization({ authorization: auth, signature, asset: 'USDG', tokenAddress: TOKEN });

    assert.throws(
      () => chain.submitTransferWithAuthorization({ authorization: auth, signature, asset: 'USDG', tokenAddress: TOKEN }),
      (e: unknown) => {
        assert.ok(e instanceof ChainError);
        assert.equal(e.reason, 'authorization_replayed');
        return true;
      },
    );
    assert.equal(chain.balanceOf(TREASURY, 'USDG'), '25000000', 'exactly once');
  });

  test('a signature from the wrong wallet is refused', () => {
    const { chain, payer, clock } = setup();
    const other = chain.register(testWallet('attacker'));
    const auth = authorization(chain, payer.address, '5000000', '0x' + '03'.repeat(32), clock);
    const wrong = chain.sign(other, chain.authorizationTypedData(auth, TOKEN));

    assert.throws(
      () => chain.submitTransferWithAuthorization({ authorization: auth, signature: wrong, asset: 'USDG', tokenAddress: TOKEN }),
      (e: unknown) => {
        assert.ok(e instanceof ChainError);
        assert.equal(e.reason, 'authorization_invalid');
        return true;
      },
    );
  });

  test('an authorisation outside its window is refused', () => {
    const { chain, payer, clock } = setup();
    const auth = authorization(chain, payer.address, '5000000', '0x' + '04'.repeat(32), clock);
    const signature = chain.sign(payer, chain.authorizationTypedData(auth, TOKEN));

    clock.advance(3_601_000);
    assert.throws(
      () => chain.submitTransferWithAuthorization({ authorization: auth, signature, asset: 'USDG', tokenAddress: TOKEN }),
      (e: unknown) => {
        assert.ok(e instanceof ChainError);
        assert.equal(e.reason, 'authorization_invalid');
        return true;
      },
    );
  });

  test('a transfer the payer cannot cover reverts', () => {
    const { chain, payer, clock } = setup();
    const auth = authorization(chain, payer.address, '999000000', '0x' + '05'.repeat(32), clock);
    const signature = chain.sign(payer, chain.authorizationTypedData(auth, TOKEN));

    assert.throws(
      () => chain.submitTransferWithAuthorization({ authorization: auth, signature, asset: 'USDG', tokenAddress: TOKEN }),
      (e: unknown) => {
        assert.ok(e instanceof ChainError);
        assert.equal(e.reason, 'transaction_reverted');
        return true;
      },
    );
  });
});

describe('confirmation depth', () => {
  test('a deposit is not creditable until twelve blocks deep', () => {
    const { chain, payer, clock } = setup();
    const auth = authorization(chain, payer.address, '10000000', '0x' + '06'.repeat(32), clock);
    const signature = chain.sign(payer, chain.authorizationTypedData(auth, TOKEN));
    const tx = chain.submitTransferWithAuthorization({ authorization: auth, signature, asset: 'USDG', tokenAddress: TOKEN });

    assert.equal(chain.confirmations(tx.hash), 1);
    assert.equal(chain.isConfirmed(tx.hash), false);

    chain.mine(10);
    assert.equal(chain.confirmations(tx.hash), 11);
    assert.equal(chain.isConfirmed(tx.hash), false, 'eleven is not twelve');

    chain.mine(1);
    assert.equal(chain.confirmations(tx.hash), 12);
    assert.equal(chain.isConfirmed(tx.hash), true);
  });
});

describe('reorgs', () => {
  test('a reorged transfer is gone and its authorisation becomes reusable', () => {
    const { chain, payer, clock } = setup();
    const auth = authorization(chain, payer.address, '25000000', '0x' + '07'.repeat(32), clock);
    const signature = chain.sign(payer, chain.authorizationTypedData(auth, TOKEN));
    const tx = chain.submitTransferWithAuthorization({ authorization: auth, signature, asset: 'USDG', tokenAddress: TOKEN });

    chain.confirm();
    assert.equal(chain.isConfirmed(tx.hash), true);

    const { droppedTransactions } = chain.reorg(tx.blockNumber);

    assert.equal(droppedTransactions.length, 1);
    assert.equal(chain.getTransaction(tx.hash), null, 'the transaction is not on the canonical chain');
    assert.equal(chain.confirmations(tx.hash), 0);
    assert.equal(chain.balanceOf(TREASURY, 'USDG'), '0', 'the tokens came back');

    // On the new chain the authorisation never happened, so it can be submitted again.
    // The schema's unique index is the second guard, and it is the one that has to hold.
    const again = chain.submitTransferWithAuthorization({ authorization: auth, signature, asset: 'USDG', tokenAddress: TOKEN });
    assert.notEqual(again.hash, tx.hash);
  });

  test('a reorg cannot remove every block', () => {
    const { chain } = setup();
    assert.throws(() => chain.reorg(1), ChainError);
  });
});

describe('payouts', () => {
  test('a plain transfer moves value and can revert', () => {
    const { chain } = setup();
    chain.fund(TREASURY, 'USDG', '50000000');
    const recipient = chain.register(testWallet('recipient'));

    const tx = chain.submitTransfer({ from: TREASURY, to: recipient.address, asset: 'USDG', value: '1500000' });
    assert.equal(tx.kind, 'transfer');
    assert.equal(chain.balanceOf(recipient.address, 'USDG'), '1500000');

    assert.throws(
      () => chain.submitTransfer({ from: recipient.address, to: TREASURY, asset: 'USDG', value: '9900000000' }),
      ChainError,
    );
  });
});

describe('seals', () => {
  const line = (id: string, amountUc: number): ReceiptLine => ({
    v: 1,
    receipt_id: id,
    wallet: '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1',
    kind: 'machine',
    what: 'rtx 4090 · 9s',
    hour: '2026-11-27T14',
    from: '2026-11-27T14:02:11.004Z',
    to: '2026-11-27T14:02:20.118Z',
    metered_seconds: 9,
    amount_uc: amountUc,
    basis: { unit: 'second', rate_uc_per_hour: 210000, seconds_from: 0, seconds_to: 9 },
  });

  test('the canonical JSON has a fixed key order and no whitespace', () => {
    const json = canonicalReceiptJson(line('rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC', 525));
    assert.ok(json.startsWith('{"v":1,"receipt_id":'));
    assert.ok(json.includes('"amount_uc":525'));
    // A space inside a string value is content. What must not appear is formatting
    // whitespace between tokens, because the verifier emits these bytes by hand.
    assert.equal(json.includes('": '), false);
    assert.equal(json.includes(', "'), false);
    assert.equal(json.includes('\n'), false);
    assert.equal(leafHash(line('rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC', 525)).length, 66);
  });

  test('the leaf hash is stable and sensitive to every field', () => {
    const a = leafHash(line('rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC', 525));
    const b = leafHash(line('rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC', 525));
    const c = leafHash(line('rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC', 526));
    assert.equal(a, b);
    assert.notEqual(a, c, 'one micro-credit changes the hash');
  });

  test('a receipt line with an unexpected field is refused', () => {
    const bad = { ...line('rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC', 525), provider_cost_uc: 300 };
    assert.throws(() => canonicalReceiptJson(bad as unknown as ReceiptLine), /not in the contract/);
  });

  test('a fractional amount cannot be hashed at all', () => {
    const bad = { ...line('rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC', 525), amount_uc: 525.5 };
    assert.throws(() => canonicalReceiptJson(bad as unknown as ReceiptLine), /fractional/);
  });

  test('every leaf in a tree verifies against the root', () => {
    for (const count of [1, 2, 3, 4, 5, 7, 8, 9, 17, 100, 1842]) {
      const leaves = Array.from({ length: count }, (_, i) =>
        leafHash(line(`rcp_${String(i).padStart(26, '0').toUpperCase().replace(/0/g, '0')}`, 500 + i)),
      );
      const tree = buildTree(leaves);
      for (let i = 0; i < count; i += 1) {
        assert.ok(verifyProof(leaves[i]!, buildProof(tree, i), tree.root), `count=${count} i=${i}`);
      }
    }
  });

  test('a tampered leaf fails verification', () => {
    const leaves = [0, 1, 2, 3, 4].map((i) => leafHash(line(`rcp_${'0'.repeat(25)}${i}`, 500 + i)));
    const tree = buildTree(leaves);
    const tampered = leafHash(line(`rcp_${'0'.repeat(25)}0`, 999));
    assert.equal(verifyProof(tampered, buildProof(tree, 0), tree.root), false);
  });

  test('two different leaf sets never share a root', () => {
    // The reason an odd node is promoted rather than duplicated: with duplication,
    // [a, b, c] and [a, b, c, c] produce the same root, and a proof proves nothing.
    const l = (n: number) => leafHash(line(`rcp_${'0'.repeat(25)}${n}`, 500 + n));
    const three = buildTree([l(1), l(2), l(3)]);
    const four = buildTree([l(1), l(2), l(3), l(3)]);
    assert.notEqual(three.root, four.root);
  });

  test('an hour with no final receipts is not sealed', () => {
    assert.throws(() => buildTree([]), /not sealed/);
  });

  test('the on-chain payload round-trips', () => {
    const leaves = [leafHash(line('rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC', 525))];
    const tree = buildTree(leaves);
    const payload = sealPayload('2026-11-27T14', tree.root);

    assert.ok(payload.startsWith('watt:receipts:v1:2026-11-27T14:0x'));
    assert.deepEqual(parseSealPayload(payload), { hour: '2026-11-27T14', root: tree.root });
  });

  test('a seal is written on chain and readable back', () => {
    const { chain } = setup();
    const leaves = [leafHash(line('rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC', 525))];
    const payload = sealPayload('2026-11-27T14', buildTree(leaves).root);

    const tx = chain.writeSeal({ from: TREASURY, payload });
    chain.confirm();

    const seals = chain.getSeals();
    assert.equal(seals.length, 1);
    assert.equal(seals[0]!.payload, payload);
    assert.equal(chain.isConfirmed(tx.hash), true);
  });

  test('a payload that is not a WATT seal is refused', () => {
    const { chain } = setup();
    assert.throws(() => chain.writeSeal({ from: TREASURY, payload: 'hello' }), ChainError);
  });

  test('a reorged seal can be rewritten with the same root', () => {
    const { chain } = setup();
    const payload = sealPayload('2026-11-27T14', buildTree([leafHash(line('rcp_x', 525))]).root);
    const first = chain.writeSeal({ from: TREASURY, payload });
    chain.confirm();

    chain.reorg(first.blockNumber);
    assert.equal(chain.getSeals().length, 0);

    // The root is a function of immutable receipts, so resubmitting is the whole of the
    // recovery.
    const second = chain.writeSeal({ from: TREASURY, payload });
    assert.equal(chain.getSeals()[0]!.payload, payload);
    assert.notEqual(second.hash, first.hash);
  });
});


describe('the published test vector, regenerated from the implementation', () => {
  /*
   * `spec/data-model.md` §7.1 prints the exact canonical bytes and the leaf hash for one
   * receipt line. Two serialisation rules change every hash and are easy to get wrong
   * from prose alone:
   *
   *   - nested objects serialise with their keys sorted, while the top level keeps a
   *     fixed order (`basis` is the only nested object in the line);
   *   - strings carry non-ASCII as raw UTF-8. Every `what` has a `·` in it, and
   *     `json.dumps` escapes it by default.
   *
   * This test regenerates both the bytes and the hash and asserts the document still
   * matches, so the published vector cannot drift from the code.
   */
  const dataModel = readFileSync(join(repoRoot, 'spec', 'data-model.md'), 'utf8');

  /** The line the document publishes the vector for. Complete values, no ellipses. */
  const VECTOR_LINE: ReceiptLine = {
    v: 1,
    receipt_id: 'rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC',
    wallet: '0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1',
    kind: 'machine',
    what: 'rtx 4090 · 9s',
    hour: '2026-11-27T14',
    from: '2026-11-27T14:02:11.004Z',
    to: '2026-11-27T14:02:20.118Z',
    metered_seconds: 9,
    amount_uc: 525,
    basis: { unit: 'second', rate_uc_per_hour: 210_000, seconds_from: 0, seconds_to: 9 },
  };

  test('the canonical bytes in the document are the bytes the code produces', () => {
    const canonical = canonicalReceiptJson(VECTOR_LINE);
    assert.ok(
      dataModel.includes(canonical),
      `spec/data-model.md §7.1 does not carry these exact bytes:\n${canonical}`,
    );
  });

  test('and the leaf hash beside them is the hash of those bytes', () => {
    assert.ok(
      dataModel.includes(leafHash(VECTOR_LINE)),
      `the published leaf_hash is not ${leafHash(VECTOR_LINE)}`,
    );
  });

  test('the byte count the document states is the byte count', () => {
    const canonical = canonicalReceiptJson(VECTOR_LINE);
    const bytes = Buffer.byteLength(canonical, 'utf8');
    assert.equal(bytes, 357);
    assert.equal(canonical.length, 356, 'and one character of it is two bytes');
    assert.ok(dataModel.includes(`${bytes} bytes of UTF-8`), 'the document states a stale count');
  });

  test('a serialiser that escapes the middle dot gets the other hash, as the document warns', () => {
    // The failure mode named in §7.1, reproduced: this is what Python's default
    // `json.dumps` would hash.
    const canonical = canonicalReceiptJson(VECTOR_LINE);
    const escaped = canonical.replace(
      /[\u0080-￿]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
    assert.notEqual(escaped, canonical, 'the vector line must contain a non-ASCII character');
    const wrong = `0x${createHash('sha256').update(Buffer.from(escaped, 'utf8')).digest('hex')}`;
    assert.notEqual(wrong, leafHash(VECTOR_LINE));
    assert.ok(
      dataModel.includes(wrong),
      `§7.1 should name ${wrong} as the hash you get when you escape the dot`,
    );
  });

  test('the four canonical rules are each stated, not only demonstrated', () => {
    // The vector proves the rules; the rules tell a reader what to implement.
    for (const rule of [
      /Top-level keys in the order printed above/,
      /No insignificant whitespace, integers with no exponent/,
      /Nested objects serialise with their keys sorted lexicographically/,
      /Strings carry non-ASCII as raw UTF-8/,
    ]) {
      assert.match(dataModel, rule);
    }
  });

  test('nested keys really are sorted, and the top level really is not', () => {
    // The property behind rules 1 and 3, asserted directly so the vector is not the only
    // thing holding them.
    const canonical = canonicalReceiptJson(VECTOR_LINE);
    assert.ok(canonical.startsWith('{"v":1,"receipt_id":'), 'top level is in document order');
    assert.ok(
      canonical.includes(
        '"basis":{"rate_uc_per_hour":210000,"seconds_from":0,"seconds_to":9,"unit":"second"}',
      ),
      'basis is sorted, whatever order it was written in',
    );

    // Same object, keys written in a different order: same bytes out.
    const shuffled: ReceiptLine = {
      ...VECTOR_LINE,
      basis: { seconds_to: 9, unit: 'second', seconds_from: 0, rate_uc_per_hour: 210_000 } as ReceiptLine['basis'],
    };
    assert.equal(canonicalReceiptJson(shuffled), canonical);
  });
});
