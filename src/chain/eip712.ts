/**
 * The `SignatureVerifier` adapter over the EIP-712 encoder in `src/auth/eip712.ts`.
 *
 * There is one encoder for one digest. It lives in `src/auth` beside the `crypto.ts`
 * that does the recovery, and this file only adapts it to the port.
 *
 * The general encoder's own tests do not cover the `TransferWithAuthorization` shape, so
 * `eip712.test.ts` here is the cross-check from the consumer's side: each of the six
 * authorisation fields invalidates the signature when changed, the same authorisation is
 * refused on another token and another chain, and a fractional `uint256` is refused
 * rather than rounded.
 *
 * The `bytes32` nonce needs care: `bytesN` is left-aligned where every numeric type is
 * right-aligned, and there is no published vector for it.
 */

import { verifyTypedData } from '../auth/eip712.ts';
import type { SignatureVerifier, TypedData } from './ports.ts';

/**
 * The production `SignatureVerifier`. Local recovery: no chain call, no network.
 *
 * Returns `false` rather than throwing on a malformed signature. The port is a predicate
 * and `eip3009.ts` already distinguishes the reasons a signature can fail
 * (`signature_mismatch`, `malformed`, `wrong_authorizer`) from its own checks. A throw
 * here would turn a caller's bad input into a 500 on a path that must refuse it with a
 * 422. `verifyTypedData` makes the same choice, so this is a straight delegation.
 */
export function signatureVerifier(): SignatureVerifier {
  return {
    verifySignature: (address, typedData, signature) =>
      verifyTypedData(typedData as TypedData, signature, address),
  };
}

/** Re-exported so this directory's callers need not reach into `src/auth`. */
export { eip712Digest } from '../auth/eip712.ts';
