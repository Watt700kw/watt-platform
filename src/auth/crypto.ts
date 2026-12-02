/**
 * The two cryptographic primitives wallet sign-in needs, from `@noble/*`.
 *
 * `keccak256` and secp256k1 public-key recovery. `node:crypto` knows the curve but offers
 * no way to recover a public key from a signature, which is the one operation sign-in and
 * an x402 payment both need.
 *
 * ## Why a library
 *
 * A hash or curve implementation can be wrong invisibly. A Keccak with one mis-indexed
 * rotation offset still produces a deterministic, avalanching 32-byte digest and passes
 * every structural test; only a published vector exposes it. A mishandled point at
 * infinity would not crash either: it would accept a forged signature on the path that
 * moves money in. These primitives therefore come from an audited, zero-dependency
 * library, and `test/harness/crypto.test.ts` checks that library against published
 * vectors.
 *
 * Constant-time arithmetic is not the reason. Sign-in only recovers: the inputs are a
 * message hash and a signature, both public, and the output is a public key, so a timing
 * leak would leak nothing. There is no secret scalar anywhere in `src/`. The only signing
 * in this repository is `signDigest` below, reached by tests and the conformance fixture,
 * and the treasury key is delegated to a KMS through `TREASURY_SIGNER` and never enters
 * the process. The library's constant-time property matters only if server-side code
 * ever holds a key.
 *
 * ## Two details that parse cleanly and give the wrong answer
 *
 * 1. `sign()` prehashes with SHA-256 by default. Ethereum signs a digest that is already
 *    final (`keccak256` of the EIP-191 message, or of the EIP-712 struct), so the default
 *    signs `sha256(keccak256(...))`, which no wallet agrees with. Every call here passes
 *    `prehash: false`, and a test pins it.
 *
 * 2. The library's recovered signature is `recovery ‖ r ‖ s`. A wallet's is `r ‖ s ‖ v`,
 *    with `v` last and offset by 27. The wrong order parses and recovers somebody else's
 *    address, so the conversion happens in exactly one place, `recoveredBytes`.
 */

import { secp256k1 } from '@noble/curves/secp256k1.js';
import { keccak_256 } from '@noble/hashes/sha3.js';

/** Keccak-256 (FIPS 202), not SHA3-256: the padding differs, `0x01` not `0x06`. */
export function keccak256(input: Uint8Array): Buffer {
  return Buffer.from(keccak_256(input));
}

export function keccak256Utf8(input: string): Buffer {
  return keccak256(Buffer.from(input, 'utf8'));
}

/**
 * Anything wrong with a signature, an address or a key.
 *
 * There is one class, defined here. `sessions.ts` uses
 * `error instanceof SignatureError` to decide whether a sign-in is a 401 or a 500, so
 * every module must throw this class and not a second one of the same name.
 */
export class SignatureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SignatureError';
  }
}

/** The curve order, and half of it, for the low-s rule. */
const N = secp256k1.Point.Fn.ORDER;
const HALF_N = N / 2n;

export type ParsedSignature = {
  r: bigint;
  s: bigint;
  /** The recovery id, 0 or 1. */
  recovery: number;
};

/**
 * Splits a 65-byte `r ‖ s ‖ v` signature, the form a wallet produces.
 *
 * `v` is accepted as 0/1 or as 27/28: wallets send 27 or 28, as `eth_sign` does, and
 * some libraries send the raw recovery id. A chain-id-encoded `v` (EIP-155) belongs to a
 * transaction, not to a signed message, and is refused.
 */
export function parseSignature(hex: string): ParsedSignature {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (!/^[0-9a-fA-F]{130}$/.test(clean)) {
    throw new SignatureError('a signature is 65 bytes: r (32) + s (32) + v (1)');
  }
  const bytes = Buffer.from(clean, 'hex');
  const r = BigInt(`0x${bytes.subarray(0, 32).toString('hex')}`);
  const s = BigInt(`0x${bytes.subarray(32, 64).toString('hex')}`);
  const raw = bytes[64]!;

  const recovery = raw === 27 || raw === 28 ? raw - 27 : raw;
  if (recovery !== 0 && recovery !== 1) {
    throw new SignatureError(
      `the recovery byte is ${raw}; a signed message uses 0, 1, 27 or 28 ` +
        '(a chain-encoded v belongs to a transaction, not a message)',
    );
  }

  if (r <= 0n || r >= N) throw new SignatureError('r is not in [1, n-1]');
  if (s <= 0n || s >= N) throw new SignatureError('s is not in [1, n-1]');

  return { r, s, recovery };
}

/**
 * Refuses a signature with `s > n/2`.
 *
 * ECDSA signatures come in pairs: `(r, s)` and `(r, n − s)` are both valid for the same
 * key and message. Accepting both means one signed message has two valid encodings, and a
 * nonce consumed by one of them could be replayed with the other if anything downstream
 * deduplicated on the signature bytes rather than on the nonce.
 *
 * Sign-in does not depend on this, because `auth_nonces.consumed_at` makes a sign-in
 * single-use and is keyed on the nonce. Wallets and modern libraries produce low-s, so
 * refusing high-s rejects no legitimate signature.
 */
export function assertLowS(signature: ParsedSignature): void {
  if (signature.s > HALF_N) {
    throw new SignatureError('s is in the upper half of the order; use the canonical low-s form');
  }
}

/**
 * `r ‖ s ‖ v` to the library's `recovery ‖ r ‖ s`. Detail 2 in the header.
 */
function recoveredBytes(signature: ParsedSignature): Uint8Array {
  const out = new Uint8Array(65);
  out[0] = signature.recovery;
  out.set(Buffer.from(signature.r.toString(16).padStart(64, '0'), 'hex'), 1);
  out.set(Buffer.from(signature.s.toString(16).padStart(64, '0'), 'hex'), 33);
  return out;
}

/**
 * The 64-byte uncompressed public key that signed `messageHash`, without the `0x04` tag.
 *
 * `messageHash` is already final, so `prehash: false`. Detail 1 in the header.
 */
export function recoverPublicKeyBytes(
  messageHash: Uint8Array,
  signature: ParsedSignature,
): Buffer {
  let compressed: Uint8Array;
  try {
    compressed = secp256k1.recoverPublicKey(recoveredBytes(signature), messageHash, {
      prehash: false,
    });
  } catch (error: unknown) {
    // A signature whose r is not an x-coordinate on the curve has no public key to
    // recover. That is a malformed signature, not an internal failure.
    throw new SignatureError(
      `no public key recovers from that signature: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return Buffer.from(secp256k1.Point.fromBytes(compressed).toBytes(false)).subarray(1);
}

/** `0x` + 40 lowercase hex: the last 20 bytes of the keccak of the 64-byte key. §1.6. */
export function addressFromPublicKeyBytes(uncompressed: Uint8Array): string {
  if (uncompressed.length !== 64) {
    throw new SignatureError(`a public key is 64 bytes without its tag, got ${uncompressed.length}`);
  }
  return `0x${keccak256(uncompressed).subarray(12).toString('hex')}`;
}

/** The address a private key controls. For fixtures and tests, never for a user's key. */
export function addressFromPrivateKey(privateKey: Uint8Array): string {
  const uncompressed = secp256k1.Point.fromBytes(secp256k1.getPublicKey(privateKey)).toBytes(
    false,
  );
  return addressFromPublicKeyBytes(uncompressed.subarray(1));
}

/**
 * Signs an already-final digest, returning the wallet's `0x` + `r ‖ s ‖ v` form.
 *
 * There is no signing on any production path, and no private key anywhere in `src`
 * outside a test fixture: a wallet signs, and this server only recovers. This exists so
 * the test suites and the conformance fixture can produce a real signature from one
 * shared function.
 *
 * `prehash: false` because `digest` is final (detail 1). The library returns low-s, which
 * `assertLowS` requires on the way back in.
 */
export function signDigest(privateKey: Uint8Array, digest: Uint8Array): string {
  const recovered = secp256k1.sign(digest, privateKey, { format: 'recovered', prehash: false });
  const v = recovered[0]!;
  const rs = Buffer.from(recovered.subarray(1)).toString('hex');
  return `0x${rs}${(27 + v).toString(16).padStart(2, '0')}`;
}

/** A private key from a bigint scalar, for the fixtures that start from one. */
export function privateKeyFromScalar(scalar: bigint): Uint8Array {
  if (scalar <= 0n || scalar >= N) {
    throw new SignatureError('a private key is a scalar in [1, n-1]');
  }
  return Buffer.from(scalar.toString(16).padStart(64, '0'), 'hex');
}

export { N as CURVE_ORDER, HALF_N as CURVE_HALF_ORDER };

/** The 64-byte uncompressed public key a private key controls, without its `0x04` tag. */
export function publicKeyBytesOf(privateKey: Uint8Array): Buffer {
  const uncompressed = secp256k1.Point.fromBytes(secp256k1.getPublicKey(privateKey)).toBytes(
    false,
  );
  return Buffer.from(uncompressed).subarray(1);
}
