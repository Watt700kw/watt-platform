/**
 * EIP-3009 `TransferWithAuthorization`: build it, and verify one before relaying it.
 *
 * This is why a WATT top-up costs the user no gas. The user signs an authorisation
 * naming the treasury as recipient; the server relays it and pays the gas. The
 * signature is the whole authority, so every field in it is checked before it is
 * relayed, against the values the server decided and never against what the request
 * body claims.
 *
 * `verifyAuthorization` returns the reasons `spec/errors.md` §9 names for
 * `authorization_invalid`: a bad signature, the wrong `to`, the wrong value, the wrong
 * chain, or a time outside the validity window. Each is a distinct reason so a wallet
 * can tell "you signed the wrong thing" from "you signed it too late".
 */

import { randomBytes } from 'node:crypto';

import { settlementError, type SettlementError } from '../payments/errors.ts';
import { CHAIN_ID, isEvmAddress, isHex32, normalizeAddress, type Asset } from './constants.ts';
import type { Authorization, SignatureVerifier, TypedData } from './ports.ts';

/** A signature is 65 bytes: r, s, v. */
const SIGNATURE = /^0x[0-9a-fA-F]{130}$/;

export type AuthorizationInvalidReason =
  | 'signature_mismatch'
  | 'wrong_authorizer'
  | 'wrong_recipient'
  | 'amount_mismatch'
  | 'wrong_chain'
  | 'wrong_asset'
  | 'nonce_mismatch'
  | 'malformed'
  | 'not_yet_valid'
  | 'expired';

export function authorizationInvalid(reason: AuthorizationInvalidReason): SettlementError {
  return settlementError(
    'authorization_invalid',
    'That authorisation does not check out. Start the top-up again.',
    { reason },
  );
}

/**
 * A fresh 32-byte authorisation nonce.
 *
 * Unpredictable, not sequential. An EIP-3009 nonce is an arbitrary 32-byte value the
 * token contract remembers, and a guessable one lets anybody who can see a pending
 * authorisation pre-empt it. It comes from `randomBytes`, not a hash of the intent,
 * because an intent id is public.
 */
export function newAuthorizationNonce(): string {
  return `0x${randomBytes(32).toString('hex')}`;
}

export type BuildAuthorizationArgs = {
  /** The wallet that will sign. Its own address, never one from a request body. */
  from: string;
  /** The treasury. Where the funds land. */
  to: string;
  /** Base units, decimal string. */
  value: string;
  /** Integer milliseconds. The intent's own window, not a clock read. */
  validAfterMs: number;
  validBeforeMs: number;
  nonce?: string;
};

/**
 * Build the authorisation an intent asks the wallet to sign.
 *
 * Unix seconds, because that is what the token contract compares against
 * `block.timestamp`. Both `validAfter` and `validBefore` floor: they are compared with
 * `>=` / `<` on chain, and flooring `validBefore` can only shorten the window. A window
 * one second longer than the intent is a second in which an expired intent is still
 * spendable.
 */
export function buildAuthorization(args: BuildAuthorizationArgs): Authorization {
  const from = normalizeAddress(args.from, 'from');
  const to = normalizeAddress(args.to, 'to');
  if (!/^[0-9]{1,78}$/.test(args.value)) {
    throw new Error('value must be a decimal string of base units');
  }
  if (!Number.isInteger(args.validAfterMs) || !Number.isInteger(args.validBeforeMs)) {
    throw new Error('validity window must be integer milliseconds');
  }
  if (args.validBeforeMs <= args.validAfterMs) {
    throw new Error('an authorisation whose window has already closed cannot be signed');
  }
  const nonce = args.nonce ?? newAuthorizationNonce();
  if (!isHex32(nonce)) throw new Error('nonce must be 32 bytes of lowercase hex');
  return {
    from,
    to,
    value: args.value,
    validAfter: Math.floor(args.validAfterMs / 1000),
    validBefore: Math.floor(args.validBeforeMs / 1000),
    nonce,
  };
}

export type VerifyAuthorizationArgs = {
  authorization: unknown;
  signature: unknown;
  /**
   * What the server decided, read from its own row. Never from the request that carried
   * the authorisation.
   *
   * `from` is optional:
   *
   *   - a top-up is bound to one wallet, so `from` is that wallet's address and an
   *     authorisation signed by anybody else is `wrong_authorizer`;
   *   - an x402 payment may arrive from any payer, so there is nothing to compare `from`
   *     against, and the address in the authorisation identifies the payer and keys
   *     their `x402_payer` wallet.
   *
   * Everything else (`to`, `value`, `nonce`, chain) is the server's in both cases.
   */
  expected: {
    from?: string;
    to: string;
    value: string;
    nonce: string;
    asset: Asset;
    tokenAddress: string;
    chainId?: number;
  };
  /** Integer milliseconds. Supplied, never read from a clock in here. */
  nowMs: number;
  verifier: SignatureVerifier;
  typedData: (auth: Authorization, tokenAddress: string) => TypedData;
};

/**
 * Check an authorisation against the intent that produced it, then check the signature.
 *
 * The cheap structural checks run before the recovery, so a malformed or mismatched
 * authorisation never reaches a verifier and an attacker cannot use the cost of
 * recovery as a lever.
 *
 * Every comparison is against `expected`, which comes from the server's own
 * `topup_intents` row. Verifying an authorisation against the numbers in the request
 * body that carried it would only check that the request agrees with itself.
 */
export async function verifyAuthorization(args: VerifyAuthorizationArgs): Promise<Authorization> {
  const { expected, nowMs } = args;
  if (typeof args.signature !== 'string' || !SIGNATURE.test(args.signature)) {
    throw authorizationInvalid('malformed');
  }
  const auth = args.authorization;
  if (typeof auth !== 'object' || auth === null) throw authorizationInvalid('malformed');
  const candidate = auth as Record<string, unknown>;
  if (
    typeof candidate['from'] !== 'string' ||
    typeof candidate['to'] !== 'string' ||
    typeof candidate['value'] !== 'string' ||
    !Number.isInteger(candidate['validAfter']) ||
    !Number.isInteger(candidate['validBefore']) ||
    typeof candidate['nonce'] !== 'string' ||
    !/^0x[0-9a-fA-F]{64}$/.test(candidate['nonce']) ||
    !/^[0-9]{1,78}$/.test(candidate['value'] as string) ||
    !isEvmAddress(candidate['from']) ||
    !isEvmAddress(candidate['to'])
  ) {
    throw authorizationInvalid('malformed');
  }

  const normalized: Authorization = {
    from: (candidate['from'] as string).toLowerCase(),
    to: (candidate['to'] as string).toLowerCase(),
    value: candidate['value'] as string,
    validAfter: candidate['validAfter'] as number,
    validBefore: candidate['validBefore'] as number,
    // Lowercased before comparison: a nonce presented in upper-case hex is the same
    // 32 bytes, and `deposits_authorization` is unique on the stored form. If the two
    // spellings compared unequal here, one authorisation could be presented twice.
    nonce: (candidate['nonce'] as string).toLowerCase(),
  };

  if ((expected.chainId ?? CHAIN_ID) !== CHAIN_ID) throw authorizationInvalid('wrong_chain');
  if (expected.from !== undefined && normalized.from !== normalizeAddress(expected.from, 'from')) {
    throw authorizationInvalid('wrong_authorizer');
  }
  if (normalized.to !== normalizeAddress(expected.to, 'to')) {
    throw authorizationInvalid('wrong_recipient');
  }
  // Decimal strings of base units, compared as integers: "0300" and "300" are the same
  // amount and a string compare would call them different.
  if (BigInt(normalized.value) !== BigInt(expected.value)) {
    throw authorizationInvalid('amount_mismatch');
  }
  if (normalized.nonce !== expected.nonce.toLowerCase()) {
    throw authorizationInvalid('nonce_mismatch');
  }

  if (!Number.isInteger(nowMs)) throw new Error('nowMs must be integer milliseconds');
  const nowSeconds = Math.floor(nowMs / 1000);
  if (nowSeconds < normalized.validAfter) throw authorizationInvalid('not_yet_valid');
  if (nowSeconds >= normalized.validBefore) throw authorizationInvalid('expired');

  const ok = await args.verifier.verifySignature(
    normalized.from,
    args.typedData(normalized, normalizeAddress(expected.tokenAddress, 'token_address')),
    args.signature,
  );
  if (!ok) throw authorizationInvalid('signature_mismatch');

  return normalized;
}

/** `(authorizer, nonce)` — the pair `deposits_authorization` is unique on. */
export function authorizationKey(authorizer: string, nonce: string): string {
  return `${normalizeAddress(authorizer, 'authorizer')}:${nonce}`;
}
