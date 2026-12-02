/**
 * The crypto dependency, checked against published vectors.
 *
 * Verifying an EIP-712 signature is `keccak256` plus `secp256k1` public-key recovery, and
 * `node:crypto` does neither: it knows the curve and offers no way to recover a public
 * key from a signature. `@noble/curves` and `@noble/hashes`, both pinned, provide the two
 * primitives: audited, zero-dependency and constant-time.
 *
 * The oracle is a standard rather than a second implementation, because published
 * vectors do not need maintaining and they catch real defects. A Keccak with the ρ
 * offsets indexed by destination instead of source produces a plausible hash that passes
 * every structural test and fails only the published empty-string digest.
 *
 * Every constant below is published: the Keccak-256 digests, SEC 2's curve parameters,
 * and the private key from EIP-155's own worked example with the address it is published
 * as producing.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';
import { sha256 } from '@noble/hashes/sha2.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

/** The last 20 bytes of the keccak of an uncompressed public key, minus its 0x04 prefix. */
function addressOf(publicKey64: Uint8Array): string {
  return `0x${hex(keccak_256(publicKey64)).slice(-40)}`;
}

/** The uncompressed public key for a private key, as the 64 bytes an address is taken over. */
function publicKey64(privateKey: Uint8Array): Uint8Array {
  return secp256k1.Point.fromBytes(secp256k1.getPublicKey(privateKey)).toBytes(false).subarray(1);
}

describe('keccak256, against the published digests', () => {
  test('the empty string, which is the vector a Keccak/SHA3 mix-up fails', () => {
    // SHA3-256 of "" is a7ffc6f8…; Keccak-256 of "" is c5d24601…. They differ only in the
    // padding byte. This vector also catches a wrong ρ offset.
    assert.equal(
      hex(keccak_256(new Uint8Array())),
      'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
    );
  });

  test('two more published inputs', () => {
    const vectors: Array<[string, string]> = [
      ['abc', '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45'],
      [
        'The quick brown fox jumps over the lazy dog',
        '4d741b6f1eb29cb2a9b9911c82f56fa8d73b04959d3d9d222895df6c0b28aa15',
      ],
    ];
    for (const [input, expected] of vectors) {
      assert.equal(hex(keccak_256(new TextEncoder().encode(input))), expected, input.slice(0, 16));
    }
  });

  test('and the block boundary is exercised, where a padding mistake stops being invisible', () => {
    // 136 bytes is exactly one Keccak-256 block. No published digest is pinned here; the
    // property is that one byte more must change the digest.
    const atBlock = keccak_256(new TextEncoder().encode('a'.repeat(136)));
    const overBlock = keccak_256(new TextEncoder().encode('a'.repeat(137)));
    assert.notEqual(hex(atBlock), hex(overBlock));
    assert.equal(atBlock.length, 32);
  });
});

describe('secp256k1, against SEC 2 and EIP-155', () => {
  test('the curve parameters are the published ones', () => {
    // SEC 2 §2.4.1.
    assert.equal(
      secp256k1.Point.BASE.toAffine().x.toString(16),
      '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
    );
    assert.equal(
      secp256k1.Point.BASE.toAffine().y.toString(16),
      '483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8',
    );
    assert.equal(
      secp256k1.Point.CURVE().n.toString(16),
      'fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141',
    );
  });

  test("EIP-155's own example key derives its published address", () => {
    /*
     * The worked example in EIP-155 signs with
     * 0x4646464646464646464646464646464646464646464646464646464646464646, and that key's
     * address is published as 0x9d8A62f656a8d1615C1294fd71e9CFb3E4855A4F.
     *
     * One assertion covering the whole path an x402 verifier walks: scalar multiplication
     * on the curve, the uncompressed encoding, keccak over the 64 bytes, and the last
     * twenty of it. Any one of them wrong and this fails.
     */
    const priv = Buffer.from(
      '4646464646464646464646464646464646464646464646464646464646464646',
      'hex',
    );
    assert.equal(addressOf(publicKey64(priv)), '0x9d8a62f656a8d1615c1294fd71e9cfb3e4855a4f');
  });

  test('a signature recovers the signer, over many keys and both parities', () => {
    // A property rather than a vector: whoever signed is who comes back. Both recovery
    // parities must occur, or the loop never exercised the branch that matters.
    const seen = new Set<number>();
    for (let i = 1; i <= 24; i++) {
      const priv = Buffer.alloc(32);
      priv[0] = i;
      priv[15] = (i * 37) & 0xff;
      priv[31] = ((i * 101) & 0xff) || 1;

      const digest = keccak_256(new TextEncoder().encode(`authorisation ${i}`));
      const recovered = secp256k1.sign(digest, priv, { format: 'recovered', prehash: false });
      const back = secp256k1.recoverPublicKey(recovered, digest, { prehash: false });

      assert.equal(hex(back), hex(secp256k1.getPublicKey(priv)), `signature ${i}`);
      seen.add(recovered[0] as number);
    }
    assert.deepEqual([...seen].sort(), [0, 1]);
  });

  test('a signature does not verify against a different message', () => {
    const priv = Buffer.alloc(32, 9);
    const digest = keccak_256(new TextEncoder().encode('pay 3000'));
    const other = keccak_256(new TextEncoder().encode('pay 300000'));
    const sig = secp256k1.sign(digest, priv, { format: 'compact', prehash: false });
    const pub = secp256k1.getPublicKey(priv);
    assert.equal(secp256k1.verify(sig, digest, pub, { prehash: false }), true);
    assert.equal(secp256k1.verify(sig, other, pub, { prehash: false }), false);
  });
});

describe('the two traps in this library, kept from when they cost a day', () => {
  test('sign() prehashes with SHA-256 by default, which is wrong for Ethereum', () => {
    /*
     * `secp256k1.sign(message, key)` hashes the message with SHA-256 first. Ethereum
     * signs a digest that is already final (keccak of the EIP-712 struct, or of the
     * EIP-191 prefixed message), so hashing it again produces a signature over
     * `sha256(keccak256(...))`, which no wallet agrees with. Pass `prehash: false` on
     * every call, signing and recovering alike.
     */
    const priv = Buffer.alloc(32, 7);
    const digest = keccak_256(new TextEncoder().encode('an already-final digest'));

    const correct = secp256k1.sign(digest, priv, { format: 'recovered', prehash: false });
    const prehashed = secp256k1.sign(digest, priv, { format: 'recovered' });
    assert.notEqual(hex(correct), hex(prehashed), 'the default must differ, or this test is moot');

    // The default's signature is over sha256(digest): it recovers the right key for *that*
    // message and the wrong one for the digest itself.
    assert.equal(
      hex(secp256k1.recoverPublicKey(prehashed, sha256(digest), { prehash: false })),
      hex(secp256k1.getPublicKey(priv)),
    );
    assert.notEqual(
      hex(secp256k1.recoverPublicKey(prehashed, digest, { prehash: false })),
      hex(secp256k1.getPublicKey(priv)),
    );
    assert.equal(
      hex(secp256k1.recoverPublicKey(correct, digest, { prehash: false })),
      hex(secp256k1.getPublicKey(priv)),
    );
  });

  test('the recovered format is `recovery ‖ r ‖ s`, not a wallet`s `r ‖ s ‖ v`', () => {
    // A wallet sends r ‖ s ‖ v with v in {27, 28}; this library puts the recovery id
    // first. The wrong order parses cleanly and recovers a different address.
    const priv = Buffer.alloc(32, 11);
    const digest = keccak_256(new TextEncoder().encode('byte order'));
    const recovered = secp256k1.sign(digest, priv, { format: 'recovered', prehash: false });
    const compact = secp256k1.sign(digest, priv, { format: 'compact', prehash: false });

    assert.equal(recovered.length, 65);
    assert.equal(hex(recovered.subarray(1)), hex(compact), 'bytes 1..65 are r ‖ s');
    assert.ok(recovered[0] === 0 || recovered[0] === 1, 'byte 0 is the recovery id');
  });
});

describe('the manifest says so', () => {
  test('both packages are pinned exactly, and resolve', async () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    for (const name of ['@noble/curves', '@noble/hashes']) {
      const pinned = pkg.dependencies[name];
      assert.ok(pinned, `${name} must be a runtime dependency`);
      assert.match(pinned, /^\d+\.\d+\.\d+$/, `pin ${name} exactly, got ${pinned}`);
    }
    const { secp256k1: curve } = await import('@noble/curves/secp256k1.js');
    assert.equal(typeof curve.sign, 'function');
  });

  test('viem is not a dependency, and this is the note saying why', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    assert.equal(pkg.dependencies['viem'], undefined);
    assert.equal(pkg.devDependencies['viem'], undefined);
  });

  test('this file imports no implementation from this repository', () => {
    // The oracle must stay the published vectors, not code that has to be maintained.
    const source = readFileSync(join(repoRoot, 'test/harness/crypto.test.ts'), 'utf8');
    const imports = source.match(/^import .*$/gm) ?? [];
    assert.ok(imports.length > 0);
    for (const line of imports) {
      assert.equal(
        /src\//.test(line),
        false,
        `the oracle must be the standard, not us: ${line}`,
      );
    }
  });
});
