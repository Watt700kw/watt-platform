# `src/chain` — Robinhood Chain

Reads and writes, confirmation depth, reorg detection, and the treasury key that never
lives here.

| File | What it holds |
|---|---|
| `constants.ts` | The frozen figures: `eip155:4663`, **USDG not USDC**, confirmation depth **12**, the $5–$1,000 top-up range. |
| `ports.ts` | `ChainClient`, `SignatureVerifier`, `TreasurySigner`, `TokenRegistry`, `RateOracle`. |
| `eip3009.ts` | Building and verifying a `TransferWithAuthorization`. |
| `eip712.ts` | The production `SignatureVerifier`, delegating to `src/auth/eip712.ts`. |
| `rpc.ts` | The JSON-RPC `ChainClient`. |
| `watcher.ts` | Crediting at depth, ingesting plain transfers, and reorg handling. |
| `treasury.ts` | The signer, and the guard that refuses key material in the environment. |
| `rates.ts` | `fixed:usdg`, the ETH oracle port, and the payout conversion. |
| `errors.ts` | What the chain says, mapped to `spec/errors.md` §9. |

Nothing here moves money in the ledger. It observes the chain and submits to it;
`src/payments` decides what a chain fact means for a balance.

## The ports are shaped like `test/harness/chain.ts`

`ChainStub` satisfies `ChainClient` and `SignatureVerifier` structurally, with no adapter.
An adapter is a place where the code under test and the code shipped can differ, and the
property these ports protect, "a double-spent authorisation credits exactly once", must
be tested on the real call path.

## The treasury key

The treasury key is never in the repository and never in an environment variable in
plaintext. That rule is enforced by a check that runs at start-up and refuses, because
the usual way such a rule is broken is a key pasted into a `.env` to unblock a deploy.

```
TREASURY_ADDRESS=0x…            public — it is the pay_to of every x402 challenge
TREASURY_SIGNER=kms://…         a reference to where the key lives, never the key
```

`readTreasuryConfig` refuses three ways: a forbidden variable **present at all**, a
`TREASURY_SIGNER` that is not a `scheme://…` reference, and any variable whose name
mentions the treasury and whose **value looks like** a private key or a mnemonic,
including a name nobody thought to forbid. No refusal ever includes the offending value:
an error message is a log line, and a secret in a log is a leaked secret.

## Signature verification

Verifying an EIP-712 signature is local `secp256k1` recovery: no chain call, no network.
`eip712.ts` binds `SignatureVerifier` to the encoder and recovery in `src/auth`. The chain
stub in `test/harness/chain.ts` uses deterministic digests rather than ECDSA, so the
tests split in two:

- `eip3009.ts` checks the recipient, the exact amount, the asset, the chain, the validity
  window, the nonce, and address and nonce normalisation against the typed data itself.
  These cheap checks run before any recovery, so a malformed authorisation never reaches
  a verifier.
- `eip712.test.ts` checks the real encoder and recovery against the `TransferWithAuthorization`
  shape.

## The reorg watch depth

`REORG_WATCH_DEPTH = 64` in `watcher.ts` is how long a credited deposit stays under reorg
watch. The spec freezes the credit depth at 12 and does not say when watching stops. A
watcher that re-reads every deposit ever made grows without bound, and one that stops at
12 would miss the only reorg that can still hurt. Sixty-four is about five times the
credit depth. The reasoning is in the constant's doc comment.
