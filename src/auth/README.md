# `src/auth` — wallet sign-in and credentials

See [`openapi.yaml`](../../spec/openapi.yaml) `/v1/auth/*` and
[`spec/data-model.md`](../../spec/data-model.md) §2.

One signed message. No gas, no email, no password.

## The flow

1. **`POST /v1/auth/nonce`** issues a 128-bit nonce and the exact `statement` to sign.
   Valid 120 seconds, usable once.
2. **`POST /v1/auth/verify`** re-derives the message **from the stored nonce**, recovers
   the signer, and consumes the nonce in the same transaction that creates the session.

### The statement comes from our row, never from the client

`auth_nonces.statement` exists because "the signature is only meaningful against the exact
bytes presented" (§2.2), and verification never hashes anything a client sent back.

Without it, a site could present *"Transfer all my credits to 0xattacker"*, collect the
signature, and hand us a nonce to verify it against. `sign-in.test.ts` does exactly that
and asserts the sign-in is refused.

The nonce row is locked `FOR UPDATE`, so three concurrent verifies of one signature produce
one session and the rest get `nonce_already_used`.

## Nothing here stores a secret

A session token and an API key are returned once and only their SHA-256 digests are kept
(§1.6). A dump of `sessions` or `api_keys` lets nobody in. `sessions.ip_digest` is salted
per UTC day so the table is not a reverse-lookupable IP log, which is why `IP_DIGEST_SALT`
is **refused rather than defaulted** at startup.

## Credentials

`Authorization: Bearer <token>`, distinguished by prefix.

| Presented | Resolves to | Can |
|---|---|---|
| a session token | `SessionCredential` | everything, including key management and payouts |
| `wk_…` | `ApiKeyCredential` | its granted scopes, under a daily cap, with a kill switch |

A bad key is `401 api_key_invalid` and a bad session is `401 unauthenticated`, because an
operator debugging an agent needs to know which one it presented. A **disabled** key is
`403 api_key_disabled` and never `api_key_invalid`: "my key is wrong" and "a human pulled
the switch" are different problems.

## The blast-radius limit

**An API key can never hold `keys:write` or `payouts:write`.** A leaked key must not be
able to widen its own access, and a compromised agent must not be able to silence the
switch that stops it.

There are two mechanisms:

- `assertScopes` refuses both names, so such a key cannot be stored, not merely cannot be
  asked for.
- Every function that mutates a key takes a `SessionCredential`, not a `Credential`. A key
  cannot reach them, and the type refuses before the code does.

`sign-in.test.ts` walks a compromised key through all five key-management routes, then
flips the switch with the owner's session and asserts the key stops working. Every flip is
recorded in `audit_log` (§9.2).

## The cryptography, and how it is anchored

`node:crypto` has neither primitive this needs. Its `sha3-256` is **not** Keccak-256: it is
the same permutation with different padding, `0x06` against `0x01`, and produces
completely different digests. `createECDH('secp256k1')` knows the curve but cannot recover
a public key from a signature, which is the one operation sign-in needs.

Both come from `@noble/hashes` and `@noble/curves`, pinned, through `crypto.ts`. That file
is the only place in `src/auth` that touches a curve or a hash, and it handles two details
that parse cleanly and give the wrong answer if missed: `prehash: false` on everything,
because the library signs `sha256(keccak256(...))` by default and no wallet agrees with
that; and the library's recovered form is `recovery ‖ r ‖ s` where a wallet's is
`r ‖ s ‖ v`.

The library is checked against independent references:

| Link | Anchored by |
|---|---|
| Keccak-256 | published digests, including the empty string, the vector that distinguishes it from SHA3-256. In `test/harness/crypto.test.ts`. |
| the curve arithmetic | **OpenSSL.** `sign-in.test.ts` signs with the library and `node:crypto` verifies it; separately OpenSSL generates a keypair whose public point is re-derived from the private scalar. |
| recovery | that OpenSSL-verified signature, over twenty messages so both recovery parities are exercised. |
| the address | keccak of the public key, which the first link fixed. |

**There is no signing code on any production path in `src/`.** Sign-in only recovers: the
inputs are a message hash and a signature, both public, and the output is a public key.
The only signer is `signDigest` in `crypto.ts`, reached by the test suites and the
conformance fixture to make vectors. The treasury key is delegated to a KMS through
`TREASURY_SIGNER` and never enters the process.

A hash or curve implementation can be wrong while passing every structural test (length,
determinism, avalanche), so the primitives come from an audited library and are tested
against published vectors rather than against code written here.
