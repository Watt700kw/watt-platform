# `src/payments` — top-ups, payouts and x402

| Endpoint | File |
|---|---|
| `POST /v1/topups/intents`, `GET …/{id}`, `POST …/{id}/submit` | [`topups.ts`](./topups.ts) |
| top-ups by plain USDG transfer | [`transfer-topups.ts`](./transfer-topups.ts) |
| `GET /v1/deposits`, `GET /v1/deposits/{id}` | [`receipts-api.ts`](./receipts-api.ts) |
| `POST /v1/payouts`, `GET /v1/payouts`, `GET /v1/payouts/{id}` | [`payouts.ts`](./payouts.ts) |
| the `402` on `POST /v1/outputs`, and the signed retry | [`x402.ts`](./x402.ts) |
| `GET /v1/receipts/{id}/proof`, `GET /v1/public/seals` | [`receipts-api.ts`](./receipts-api.ts) |

Sealing and hashing are in [`src/receipts`](../receipts/README.md). Chain reads and
writes are in [`src/chain`](../chain/README.md).

## What to know before changing anything here

**1. Nothing in this directory moves money.** Under `spec/ledger.md` rule 6 the ledger's
operations are the only paths money moves through. No file here writes `ledger_entries`,
`ledger_postings` or `balances`. Every amount goes through
[`ledger-port.ts`](./ledger-port.ts), which the ledger implements.

**2. A payout is not a refund.** A payout moves value off the platform and debits a
balance; a refund reverses a charge and credits one. The resource is `payouts`, the codes
are `payout_blocked_machine_running`, `payout_exceeds_refundable`,
`payout_asset_unavailable` and `payout_already_in_flight`, and nothing here calls a payout
a refund. A failed payout is reversed with `reversePayout`, never with `refund()`, which
would post to revenue.

**3. A `bigint` column is not a defence against a float.** Measured against PostgreSQL
16, `INSERT INTO t (amount_uc) VALUES (2.5)` stores 3, silently, rounding upward in
magnitude, which is the direction `spec/ledger.md` §3 forbids. The request-edge check in
[`money.ts`](./money.ts) is the only defence. It runs on every body and on every decoded
x402 payload, where the amount arrives from an unknown payer.

**4. Credited value cannot leave before it is final.** An x402 payment credits on relay,
before confirmation depth, and that credit is refundable in full, because a failed
output's refund must be reachable. `assertFinalityClearsPayout` in
[`payouts.ts`](./payouts.ts) stops that unfinalised credit being paid out. The general
rule: credit-on-relay is only safe while the credited value cannot leave before finality.
The credit stays spendable and refundable on the platform; only leaving is held.

**5. Screening: screen first, then read the cached column.** The screener writes
`wallets.sanctions_status` on every screen, refusals included, through the adapter in
[`sanctions.ts`](./sanctions.ts). `'unchecked'` is every new wallet's default and the
decision matrix refuses it for money movement, so a cached check placed before the live
screen would refuse every first-time user. The x402 path is the one exception and
explains why in place.

**6. The screen owns the relay, not just the credit.** The irreversible step on both
relay paths is the relay. Once the treasury has relayed a transfer from a sanctioned
address it has received funds from a sanctioned party and paid gas to do it, and no later
refusal undoes either. Returning the funds is not a remedy, because sending value to a
sanctioned address is itself the violation.

On x402, relay and credit happen together, so `screenThenSettle` wraps both. On top-ups
the relay sits inside `screenThenMove`, which is `screenThenSettle` with the action as a
parameter. Each request screens once, at the point that owns the irreversible step:
screening twice files a flagged depositor twice, because the matrix allows that deposit
and opens an incident.

`/v1/payouts` screens with a check, not a closure, because the debit and the send are in
the same function. `wallets.sanctions_status` is a cached column and says nothing about
an address seen for the first time, which an x402 payer always is.

**7. Replay protection lives in the database, not in a code path.** `deposits_log`,
`deposits_authorization`, `x402_nonce` and `payouts_one_in_flight` are unique indexes, and
this code inserts and handles the violation instead of checking first. A `SELECT` then an
`INSERT` is a race that two concurrent submissions of one authorisation win together.

## Testing

`testing/` is test support and is not exported from `index.ts`:

| File | What it is |
|---|---|
| `testing/harness.ts` | One call that wires payments against the harness chain stub, event bus and clock. `ChainStub` satisfies the ports with no adapter. |
| `testing/stores.ts` | In-memory stores that enforce every unique index and `CHECK` from `spec/data-model.md`, by name. |
| `testing/ledger.ts` | A stand-in ledger behind `LedgerPort`: double entry asserted on every write, the three `balances` constraints, idempotency, receipts created or appended, and `assertInvariants()` for I1–I5, I10, I11 and I14. Its request and result types are imported from `src/ledger`, so the two cannot drift. |

`testing/ledger.ts` is single-threaded and proves nothing about interleavings. Where a
race must be safe, the guarantee comes from a unique index. `reorg.test.ts`,
`transfer-topups.test.ts` and `pg/stores.test.ts` run against a real PostgreSQL and need
`DATABASE_URL`.

## Known limitations

1. **ETH top-ups do not use `/submit`.** ETH has no `transferWithAuthorization`, so the
   user sends a plain transfer and the watcher creates the deposit at confirmation. See
   the header of [`topups.ts`](./topups.ts).
2. **An x402 payment credits on relay, not at twelve confirmations.** See the header of
   [`x402.ts`](./x402.ts) and item 4 above.
3. **A sanctions finding is cached for the screener's TTL on the way in.** An address
   added to a list after it was last screened can still deposit until the entry expires
   or is invalidated (`src/safety/GATES.md` G-17). Payouts are always screened live.
4. **`x402_payments` has no `tx_hash` column**, so a relay that fails ambiguously (the
   transaction was broadcast, the connection dropped, the transfer may have landed)
   cannot be reconciled automatically. The payment is left `presented` with a
   `payment_anomaly` incident, and settling it needs a human. There is no sweeper for
   these.
5. **The ETH top-up band is enforced at intent time**, against the rate then, because
   that is the only moment a refusal costs the user nothing. The rate may drift by
   confirmation, so the final credit can fall slightly outside $5–$1,000.
6. **Nothing reclaims an idempotency record left `in_flight` by a crash**, so that key
   answers `409 idempotency_request_in_flight` until the 7-day retention expires.
   [`idempotency.ts`](./idempotency.ts) implements `spec/ledger.md` §6 against an
   `IdempotencyPort` because two endpoints here mutate state without calling the ledger.
7. **Three ports have no production implementation in this repository**: a treasury
   signer, a `ChainClient` that can write, and a fee oracle. Relayed top-ups, payouts and
   x402 settlement need them. Top-ups by plain transfer do not. See
   [`pg/context.ts`](./pg/context.ts).
