/**
 * EIP-712 hashing, against the standard's own published worked example.
 *
 * EIP-712 publishes the `Mail` message together with its type string, its domain
 * separator, its struct hash and the final digest, so the first tests check the encoder
 * against values that were not written here.
 *
 * An EIP-712 encoder has several places to be plausibly wrong: the type string's
 * ordering, left-aligned `bytesN` against right-aligned integers, which fields a domain
 * omits. Each mistake produces a well-formed digest that verifies against nothing, and a
 * structural test would not notice.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  domainSeparator,
  eip712Digest,
  encodeType,
  hashStruct,
  verifyTypedData,
  type TypedData,
} from './eip712.ts';
import { addressFromPrivateKey, privateKeyFromScalar, signDigest } from './crypto.ts';

/** The example from EIP-712 itself. */
const MAIL_TYPES = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' },
  ],
  Person: [
    { name: 'name', type: 'string' },
    { name: 'wallet', type: 'address' },
  ],
  Mail: [
    { name: 'from', type: 'Person' },
    { name: 'to', type: 'Person' },
    { name: 'contents', type: 'string' },
  ],
} as const;

const MAIL: TypedData = {
  domain: {
    name: 'Ether Mail',
    version: '1',
    chainId: 1,
    verifyingContract: '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC',
  },
  types: MAIL_TYPES as unknown as Record<string, { name: string; type: string }[]>,
  primaryType: 'Mail',
  message: {
    from: { name: 'Cow', wallet: '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826' },
    to: { name: 'Bob', wallet: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB' },
    contents: 'Hello, Bob!',
  },
};

const hex = (buffer: Buffer): string => `0x${buffer.toString('hex')}`;

describe("EIP-712's own worked example", () => {
  test('the type string, including the dependency ordering', () => {
    // "the primary type first, then the referenced types sorted alphabetically". A wrong
    // order changes the typeHash and therefore everything downstream.
    assert.equal(
      encodeType(MAIL.types, 'Mail'),
      'Mail(Person from,Person to,string contents)Person(string name,address wallet)',
    );
  });

  test('the domain separator', () => {
    assert.equal(
      hex(domainSeparator(MAIL.domain)),
      '0xf2cee375fa42b42143804025fc449deafd50cc031ca257e0b194a650a912090f',
    );
  });

  test('the struct hash of the message', () => {
    assert.equal(
      hex(hashStruct(MAIL.types, 'Mail', MAIL.message)),
      '0xc52c0ee5d84264471806290a3f2c4cecfc5490626bf912d01f240d7a274b371e',
    );
  });

  test('the digest a wallet signs', () => {
    assert.equal(
      hex(eip712Digest(MAIL)),
      '0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2',
    );
  });
});

describe('the encoding rules that are easy to get wrong', () => {
  test('a domain omits what it does not use, and the type string follows', () => {
    // The TopupIntent domain has no verifyingContract. Including an absent field
    // produces a different separator and a signature no wallet agrees with.
    const partial = { name: 'WATT', version: '1', chainId: 4663 };
    assert.notEqual(
      hex(domainSeparator(partial)),
      hex(domainSeparator({ ...partial, verifyingContract: `0x${'00'.repeat(20)}` })),
    );
    // The order is the standard's, not the object's.
    assert.equal(
      hex(domainSeparator(partial)),
      hex(domainSeparator({ chainId: 4663, version: '1', name: 'WATT' })),
    );
  });

  test('bytesN is left-aligned where an integer is right-aligned', () => {
    const types = { T: [{ name: 'a', type: 'bytes4' }, { name: 'b', type: 'uint32' }] };
    const encoded = hashStruct(types, 'T', { a: '0xdeadbeef', b: 0xdeadbeef });
    // Not a published vector, so this asserts the two differ rather than a value: if both
    // were aligned the same way the two fields would encode identically.
    const onlyBytes = hashStruct({ T: [{ name: 'a', type: 'bytes4' }] }, 'T', { a: '0xdeadbeef' });
    const onlyInt = hashStruct({ T: [{ name: 'a', type: 'uint32' }] }, 'T', { a: 0xdeadbeef });
    assert.notEqual(hex(onlyBytes), hex(onlyInt), 'bytes4 and uint32 must not encode alike');
    assert.equal(encoded.length, 32);
  });

  test('a missing field is refused rather than encoded as zero', () => {
    assert.throws(
      () => hashStruct(MAIL.types, 'Person', { name: 'Cow' }),
      /Person\.wallet is missing/,
    );
  });

  test('a fractional number in a signed struct is refused', () => {
    // §2.1: every quantity here is an integer, and a fraction in a signed authorisation
    // would hash to something the user never saw.
    assert.throws(
      () => hashStruct({ T: [{ name: 'n', type: 'uint256' }] }, 'T', { n: 2.5 }), // money-guard:allow the decimal IS the test — it must be refused, not hashed
      /not an integer/,
    );
  });

  test('an unsupported type throws by name', () => {
    assert.throws(
      () => hashStruct({ T: [{ name: 'f', type: 'fixed128x18' }] }, 'T', { f: '1' }),
      /unsupported type fixed128x18/,
    );
  });

  test('a stale EIP712Domain entry in types is ignored, not trusted', () => {
    // The separator is derived from the domain's own members. A `types` entry listing a
    // field the domain omits would otherwise produce a separator nothing agrees with.
    const withStaleTypes: TypedData = {
      ...MAIL,
      types: {
        ...MAIL.types,
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' },
          { name: 'salt', type: 'bytes32' },
        ],
      },
    };
    assert.equal(hex(eip712Digest(withStaleTypes)), hex(eip712Digest(MAIL)));
  });

  test('an address is checked for length, so a truncated one is not padded into a different one', () => {
    assert.throws(
      () => hashStruct(MAIL.types, 'Person', { name: 'Cow', wallet: '0xcd2a3d' }),
      /an address is 20 bytes/,
    );
  });
});

describe('verifyTypedData implements the SignatureVerifier port', () => {
  const key = privateKeyFromScalar(BigInt(`0x${'ab'.repeat(31)}cd`));
  const address = addressFromPrivateKey(key);

  /** The shape the top-up path signs, from `src/payments/topups.ts`. */
  const intent = (overrides: Record<string, unknown> = {}): TypedData => ({
    domain: { name: 'WATT', version: '1', chainId: 4663 },
    types: {
      TopupIntent: [
        { name: 'intentId', type: 'string' },
        { name: 'wallet', type: 'address' },
        { name: 'asset', type: 'string' },
        { name: 'assetAmount', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
      ],
    },
    primaryType: 'TopupIntent',
    message: {
      intentId: 'tpi_01JD',
      wallet: address,
      asset: 'ETH',
      assetAmount: '1000000000000000000',
      validAfter: 0,
      validBefore: 1800000000,
      ...overrides,
    },
  });

  test('a real signature over a real intent verifies', () => {
    const data = intent();
    const signature = signDigest(key, eip712Digest(data));
    assert.equal(verifyTypedData(data, signature, address), true);
    // And the checksummed form a client might send compares equal.
    assert.equal(verifyTypedData(data, signature, address.toUpperCase().replace('0X', '0x')), true);
  });

  test('a signature over a different message does not verify', () => {
    // One changed field changes the digest, and so the recovered address.
    const signature = signDigest(key, eip712Digest(intent()));
    assert.equal(
      verifyTypedData(intent({ assetAmount: '2000000000000000000' }), signature, address),
      false,
      'doubling the amount must not still verify',
    );
    assert.equal(verifyTypedData(intent({ validBefore: 1800000001 }), signature, address), false);
  });

  test('a signature by someone else does not verify', () => {
    const impostor = privateKeyFromScalar(BigInt(`0x${'ef'.repeat(31)}01`));
    const data = intent();
    const signature = signDigest(impostor, eip712Digest(data));
    assert.equal(verifyTypedData(data, signature, address), false);
  });

  test('a different chain id does not verify', () => {
    const data = intent();
    const signature = signDigest(key, eip712Digest(data));
    const otherChain: TypedData = { ...data, domain: { ...data.domain, chainId: 1 } };
    assert.equal(verifyTypedData(otherChain, signature, address), false);
  });

  test('a malformed signature is false, not a throw', () => {
    // As for `verifySignature` in `message.ts`: a bad signature means "did not verify",
    // not a server fault. Otherwise a malformed body would become a 500.
    const data = intent();
    for (const bad of ['0x', '0xdeadbeef', `0x${'1'.repeat(128)}25`]) {
      assert.equal(verifyTypedData(data, bad, address), false, bad);
    }
  });

  test('a high-s signature is refused as non-canonical', () => {
    const data = intent();
    const signature = signDigest(key, eip712Digest(data));
    const r = signature.slice(2, 66);
    const s = BigInt(`0x${signature.slice(66, 130)}`);
    const N = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
    const high = (N - s).toString(16).padStart(64, '0');
    assert.equal(verifyTypedData(data, `0x${r}${high}1b`, address), false);
  });
});
