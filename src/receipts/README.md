# `src/receipts` — hashing, the hourly root, the seal, the proof

| File | What it does |
|---|---|
| `reference.ts` | The one seam onto the hashing and rendering modules. Read it first. |
| `merkle.ts` | The leaf hash, the hourly tree and the on-chain payload. **Canonical.** |
| `what.ts` | `line.what`, which is **inside** that hash. **Canonical.** |
| `line.ts` | The receipt line's hash, and the check that keeps an unreproducible leaf out of a root. |
| `sealing.ts` | One UTC hour's Merkle root, written on chain as `watt:receipts:v1:HOUR:ROOT`. |
| `proof.ts` | `GET /v1/receipts/{id}/proof`, rebuilt from the stored leaf set every time. |
| `ports.ts` | The `receipts` and `seals` row shapes, and what the sealer does to them. |

## Why a 30-hour machine produces 30 receipts

`spec/ledger.md` §8.1. A receipt is one per billable subject **per UTC hour**, so every
line is sealed in the hour it happened. One receipt per instance would leave a
long-running machine's charges unsealed and unverifiable until it stopped. The published
statement is "every hour, those lines are sealed", and it has to hold for every line,
including the ones still accruing.

The dashboard and the public meter group by `ref_id`, which is how one
`h100 · 1h 12m 04s` line is rendered from however many receipts back it.

## One implementation of the hash

Visitors are told they can check their own receipt against the on-chain root themselves.
That holds only if the sealer and `scripts/verify-receipt.ts` agree.

`merkle.ts` is the canonical implementation of the leaf hash, the tree and the payload,
and `what.ts` is the canonical renderer of `line.what`, which is inside the hash.
`test/harness/merkle.ts` and `test/harness/receipt.ts` re-export them, so the sealer, the
verifier script and the test harness share one definition and production code never
imports from the test tree.

`what.test.ts` asserts the renderer against `spec/data-model.md` §7.1: the boundaries at
60 and 3600 seconds, the padding, and the separator, which is a middle dot (U+00B7) and
not an ASCII substitute. Changing any of these would change every leaf hash.

`sealing.test.ts` runs the verifier script in a separate process against a real sealed
hour. A one-micro-credit edit to a line fails it.

## Rules

Two rules from `spec/data-model.md` §7.2:

- **An odd node is promoted unchanged, never duplicated.** Duplicating the last leaf lets
  two different leaf sets produce the same root, which makes every proof worthless.
- **A reorg does not change the root.** The root is a function of the receipts and the
  receipts are immutable, so a reorged seal is resubmitted with the same root. If a
  rebuild produced a different root for the same hour, the first root was wrong.

And one rule of this directory: **a leaf that cannot be reproduced does not go into a
root.** `line.ts` recomputes every leaf hash from its own stored `line` before the tree is
built. A mismatch is quarantined: left out of the tree, named in a `critical`
`ledger_divergence` incident, and left `final` with `seal_hour` null, so its owner gets an
accurate `seal_not_written`.

The receipt is quarantined rather than the hour halted. A diverged receipt will not start
matching by itself, so refusing the hour would refuse the next one too, and one bad row
would stop every seal from then on. The incident recurs each hour until a human resolves
it. Nothing is repaired, per `spec/ledger.md` §11.1: a job that fixes what it finds
destroys the evidence of how it broke.

**An hour's seal covers the backlog, not only that hour.** `receipts.hour` and
`receipts.seal_hour` are separate columns because a receipt that becomes `final` a second
after its hour's root is already on chain joins the next root instead, keeping `hour` and
gaining a later `seal_hour`. Sealing only `hour = :hour` would leave such a receipt with
nothing able to advance it.

## A known limitation

**`seal.written` carries the treasury's wallet.** `spec/events.md` §2 allows a null
`wallet_id` only for `catalog.updated`, and `test/harness/events.ts` enforces it, but one
hour's root covers every wallet charged in that hour and belongs to none. The event
carries the treasury's wallet (`wallets.kind = 'treasury'`) rather than an arbitrary
user's.
