# `test/e2e`

The whole journey, in one run: top up, rent a machine whose first allocation never
answers, meter it by the second across an hour boundary, stop it, make an output, fail
one, seal the hour on chain, and verify a receipt with the standalone verifier.

```bash
npm run e2e
```

`journey.test.ts` drives the harness; `delivery.test.ts` drives the real server over a
socket.

## What the journey shows

It drives the harness: the fake provider, the chain stub, the money reference and the
Merkle reference. The metering rule, the hour-bucket receipt rule, the leaf hash, the
Merkle tree and the verifier are each specified separately, and this runs them against
each other in one sequence. Stage 7 shows a machine crossing an hour producing two
receipts, with the earlier hour sealed by its own job rather than waiting for the machine
to stop.

The assertions are written against observable promises rather than internals, so the
same nine stages can be pointed at the real services.

It is not a ledger. The running balance is the scenario's own expectation, computed from
`spec/ledger.md`'s arithmetic. Nothing here is importable as an implementation.

## The nine stages

| # | Stage | The rule it holds |
|---|---|---|
| 1 | Top up $25 in USDG, no gas paid by the user | A deposit credits at 12 confirmations, not on detection, and the same authorisation credits exactly once. |
| 2 | Rent: the first machine never answers | **A machine allocated and billed to us, charged to the user: nothing.** The retry lands on the next cheapest machine with at least the same memory. |
| 3 | Meter by the second, across an hour boundary | `Σ tickDeltaUc(...) === owed(rate, total)`, invariant I12. A violation favours the user, so it shows only as the public books' totals drifting from the ledger. |
| 4 | Stop, then stop again harmlessly | A doubled or late stop is a zero delta, so it cannot extend the meter. |
| 5 | Make an output | The price on the button is the price charged; `quote = price × units` with no division. |
| 6 | Fail an output | **The balance ends exactly where it started.** The provider still billed us, so the unit's margin is negative, and it is published. |
| 7 | Build the hour's receipts | One per subject per UTC hour. The earlier hour is sealed by its own job. |
| 8 | Seal the hour on chain | `watt:receipts:v1:HOUR:ROOT`, confirmed, readable back. |
| 9 | Verify a receipt | `scripts/verify-receipt.ts`, in a **separate process**, passes a real proof and refuses a one-micro-credit lie. Then the books reconcile: balance = deposits − charges + refunds. |

## The failure output

A run that fails with `expected 525 to equal 530` says little. `stage.ts` makes it say
which stage, what it expected, what it found, where the rule is written, and the
transcript of everything that passed first:

```
stage "meter by the second, across an hour boundary" failed
  expected  the ticks to span two UTC hours, so the hour-bucket rule is exercised
  found     they span 2026-11-27T14
  see       spec/ledger.md §8.1 — a receipt is one per subject per UTC hour

journey transcript:
  ok   1/9  top up $25 in USDG, with no gas paid by the user  (2ms)
         balance $25.00 after one EIP-3009 transfer, gas paid by us
  ok   2/9  rent a machine — the first one never answers  (1ms)
         rtx4090-24 allocated and billed to us, charged to the user: $0.0000
  FAIL 3/9  meter by the second, across an hour boundary
```
