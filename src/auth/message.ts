/**
 * The message a wallet signs, and the address that comes back out of the signature.
 *
 * ## The statement is stored, not sent back
 *
 * `openapi.yaml`: "Verification re-derives the signed message from the stored nonce,
 * never from what the client sends back, so altering `statement` fails rather than
 * signing something we did not intend." `auth_nonces.statement` holds it
 * (`spec/data-model.md` §2.2).
 *
 * If verification hashed a statement the client supplied, a site could present "Transfer
 * all my credits to 0xattacker", collect the signature, and send "Sign in to WATT" to
 * verify against. Because the message is re-derived from the server's own row, the
 * signature either matches the bytes the server chose or does not match at all.
 */

import {
  addressFromPublicKeyBytes,
  assertLowS,
  keccak256,
  parseSignature,
  recoverPublicKeyBytes,
  SignatureError,
} from './crypto.ts';

/** `openapi.yaml`: Robinhood Chain is 4663. Any other value is rejected at launch. */
export const SIGN_IN_CHAIN_ID = 4663;

export const SIGN_IN_DOMAIN = 'watt.locker';

/**
 * EIP-191 version `0x45`, the `personal_sign` prefix.
 *
 * `"\x19Ethereum Signed Message:\n" + length + message`, then keccak256. The prefix stops
 * a signed login message being replayable as a transaction: a transaction's hash is
 * computed over RLP with no such prefix, and `\x19` is not a valid RLP first byte for a
 * transaction.
 */
export function eip191Hash(message: string): Buffer {
  const body = Buffer.from(message, 'utf8');
  const prefix = Buffer.from(`\x19Ethereum Signed Message:\n${body.length}`, 'utf8');
  return keccak256(Buffer.concat([prefix, body]));
}

export type StatementArgs = {
  address: string;
  chainId: number;
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  domain?: string;
  uri?: string;
};

/**
 * The exact text presented for signing.
 *
 * Shaped after EIP-4361 ("Sign-In with Ethereum") so a wallet renders readable text
 * rather than a hex blob. The wording is plain because a user has to be able to read
 * what they approve.
 *
 * It says "This will not cost you any gas and will not move any funds" because that is
 * true and is what a user wants to know when a wallet prompt appears.
 */
export function buildStatement(args: StatementArgs): string {
  const domain = args.domain ?? SIGN_IN_DOMAIN;
  const uri = args.uri ?? `https://${domain}`;
  return [
    `${domain} wants you to sign in with your Ethereum account:`,
    /* EIP-55 checksummed, as EIP-4361 requires of this line. Wallets parse the message
     * as Sign-In with Ethereum, and a parser following the spec may refuse a lowercase
     * address before it ever shows the request. The server stores and compares
     * addresses lowercase; this line is only what the wallet reads. */
    toChecksumAddress(args.address),
    '',
    'Sign in to WATT. This will not cost you any gas and will not move any funds.',
    '',
    `URI: ${uri}`,
    'Version: 1',
    `Chain ID: ${args.chainId}`,
    `Nonce: ${args.nonce}`,
    `Issued At: ${args.issuedAt}`,
    `Expiration Time: ${args.expiresAt}`,
  ].join('\n');
}

/** `0x` + 40 lowercase hex. `spec/data-model.md` §1.6. */
/**
 * The domain a sign-in message names, chosen from the hosts the request arrived on.
 *
 * A wallet reading the message as EIP-4361 compares its first line with the origin of
 * the page asking for the signature, and Phantom refuses a mismatch. The page can be
 * served from more than one host (a platform host or a custom domain), so a single
 * constant would be wrong for some of them.
 *
 * The domain is taken only from the allowlist. The binding exists so that a phishing
 * page cannot get a user to sign in to this service from another origin: the wallet sees
 * the phishing origin and a message naming ours, and warns. Echoing any `Host` would let
 * a page that proxies this API name itself in the message and pass that check. A host
 * that is not on the allowlist is ignored, and the caller falls back to the canonical
 * domain.
 *
 * `x-forwarded-host` is read first, because behind a platform's edge it is the host the
 * browser used, and only its first value, because a chain of proxies appends. Matches
 * are exact and lowercase: a port is part of an origin, so `localhost:8787` and
 * `localhost` differ.
 */
export function signInDomainFrom(
  hosts: readonly (string | undefined)[],
  allowed: readonly string[],
): string | undefined {
  const permitted = new Set(allowed.map((domain) => domain.trim().toLowerCase()).filter((domain) => domain !== ''));
  for (const raw of hosts) {
    const host = (raw ?? '').split(',')[0]?.trim().toLowerCase() ?? '';
    if (host !== '' && permitted.has(host)) return host;
  }
  return undefined;
}

export { addressFromPublicKeyBytes, addressFromPrivateKey } from './crypto.ts';

/**
 * The address that signed `message`, or a `SignatureError`.
 *
 * Returns a lowercase address, because `wallets_address_fmt` requires lowercase and
 * §1.6 says checksummed input is accepted and lowercased on write.
 */
export function recoverSigner(message: string, signatureHex: string): string {
  const signature = parseSignature(signatureHex);
  assertLowS(signature);
  return addressFromPublicKeyBytes(recoverPublicKeyBytes(eip191Hash(message), signature));
}

/**
 * Whether `signatureHex` over `message` recovers to `expectedAddress`.
 *
 * Case-insensitive on the address so a checksummed address from a client compares
 * equal, which §1.6 requires.
 */
export function verifySignature(
  message: string,
  signatureHex: string,
  expectedAddress: string,
): boolean {
  try {
    return recoverSigner(message, signatureHex) === expectedAddress.toLowerCase();
  } catch (error: unknown) {
    if (error instanceof SignatureError) return false;
    throw error;
  }
}

/** Normalises an address for storage, and rejects anything that is not one. */
export function normalizeAddress(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new SignatureError('an address is 0x followed by 40 hex characters');
  }
  return value.toLowerCase();
}

/**
 * EIP-55 checksumming, for display only.
 *
 * Addresses are stored and compared lowercase. Wallets display the mixed-case form,
 * whose capitalisation carries a checksum.
 */
export function toChecksumAddress(address: string): string {
  const lower = normalizeAddress(address).slice(2);
  const hash = keccak256(Buffer.from(lower, 'utf8')).toString('hex');
  let out = '0x';
  for (let i = 0; i < lower.length; i += 1) {
    out += parseInt(hash[i]!, 16) >= 8 ? lower[i]!.toUpperCase() : lower[i]!;
  }
  return out;
}

export { SignatureError };
