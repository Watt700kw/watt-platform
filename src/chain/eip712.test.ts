/**
 * EIP-3009 authorisations through the EIP-712 encoder in `src/auth/eip712.ts`.
 *
 * The encoder's own tests are anchored on EIP-712's published values and the
 * `TopupIntent` shape. They do not cover `TransferWithAuthorization`, the authorisation
 * this product relays, so this file is the cross-check from the consumer's side.
 *
 * A round trip (sign here, recover here) passes for an encoder that is wrong but
 * self-consistent: sorting the type set instead of primary-type-first, padding a string
 * instead of hashing it, folding an absent `salt` in as zero bytes. Each gives a stable
 * digest no wallet agrees with. So these tests assert what must be false: a changed
 * field, a different signer, another token, another chain. A signature that still
 * verified after any of those would cover something the user did not agree to.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { eip712Digest, signatureVerifier } from './eip712.ts';
import { CHAIN_ID } from './constants.ts';
import { buildAuthorization, newAuthorizationNonce } from './eip3009.ts';
import { addressFromPrivateKey, privateKeyFromScalar, signDigest } from '../auth/crypto.ts';
import { ChainStub } from '../../test/harness/chain.ts';
import { testClock } from '../../test/harness/clock.ts';

describe('EIP-712 for a USDG authorisation', () => {
  const key = privateKeyFromScalar(0x5f3a9c1bn);
  const signer = addressFromPrivateKey(key);
  const chain = new ChainStub({ clock: testClock() });
  const token = '0x' + 'ab'.repeat(20);

  function authorizationTypedData() {
    const auth = buildAuthorization({
      from: signer,
      to: '0x' + 'cd'.repeat(20),
      value: '25000000',
      nonce: newAuthorizationNonce(),
      validAfterMs: Date.parse('2026-11-27T14:00:00.000Z'),
      validBeforeMs: Date.parse('2026-11-27T14:15:00.000Z'),
    });
    return { auth, typedData: chain.authorizationTypedData(auth, token) };
  }

  test('a real signature over the real typed data verifies', () => {
    const { typedData } = authorizationTypedData();
    const signature = signDigest(key, eip712Digest(typedData));
    assert.equal(signatureVerifier().verifySignature(signer, typedData, signature), true);
  });

  test('a signature from another key does not', () => {
    const { typedData } = authorizationTypedData();
    const other = privateKeyFromScalar(0x99n);
    const signature = signDigest(other, eip712Digest(typedData));
    assert.equal(signatureVerifier().verifySignature(signer, typedData, signature), false);
    // And it verifies for the key that actually signed, so this is a mismatch rather
    // than a broken encoder.
    assert.equal(
      signatureVerifier().verifySignature(addressFromPrivateKey(other), typedData, signature),
      true,
    );
  });

  test('one changed field in the message invalidates it', () => {
    // The authorisation is what the user agreed to. Every field has to be covered by the
    // digest, or a relay could alter the one the user did not look at.
    const { typedData } = authorizationTypedData();
    const signature = signDigest(key, eip712Digest(typedData));
    for (const field of ['from', 'to', 'value', 'validAfter', 'validBefore', 'nonce'] as const) {
      const tampered = {
        ...typedData,
        message: {
          ...typedData.message,
          [field]:
            field === 'value'
              ? '25000001'
              : field === 'validAfter' || field === 'validBefore'
                ? Number(typedData.message[field]) + 1
                : field === 'nonce'
                  ? newAuthorizationNonce()
                  : '0x' + 'ef'.repeat(20),
        },
      };
      assert.equal(
        signatureVerifier().verifySignature(signer, tampered, signature),
        false,
        `tampering with "${field}" still verified`,
      );
    }
  });

  test('the same authorisation on another chain or token does not verify', () => {
    // The domain binds a signature to this chain and this token. Without it the same
    // signed authorisation would be replayable against any USDG deployment.
    const { auth } = authorizationTypedData();
    const here = chain.authorizationTypedData(auth, token);
    const signature = signDigest(key, eip712Digest(here));

    const otherToken = chain.authorizationTypedData(auth, '0x' + '12'.repeat(20));
    assert.equal(signatureVerifier().verifySignature(signer, otherToken, signature), false);

    const otherChain = {
      ...here,
      domain: { ...here.domain, chainId: CHAIN_ID + 1 },
    };
    assert.equal(signatureVerifier().verifySignature(signer, otherChain, signature), false);
  });

  test('nonsense is false, not a throw', () => {
    // The port is a predicate and `eip3009.ts` owns the reasons. A throw here would turn
    // a caller's bad input into a 500 on a path that must refuse it with a 422.
    const { typedData } = authorizationTypedData();
    const verifier = signatureVerifier();
    for (const bad of ['', '0x', 'not a signature', `0x${'00'.repeat(65)}`, `0x${'ff'.repeat(65)}`]) {
      assert.equal(verifier.verifySignature(signer, typedData, bad), false, `threw or passed: ${bad}`);
    }
  });

  test('a fractional number in a uint256 field is refused rather than rounded', () => {
    // A fraction that reaches a 32-byte word is rounded by whatever converts it, and the
    // signature then covers a number the user never agreed to.
    const { typedData } = authorizationTypedData();
    assert.throws(
      () =>
        eip712Digest({
          ...typedData,
          // money-guard:allow the fractional value IS the test — asserted to be refused
          message: { ...typedData.message, validAfter: 1.5 },
        }),
      /not an integer/,
    );
  });
});
