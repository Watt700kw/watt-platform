# `src/outputs` — image, clip and voice

One line of text in, one output back.

> **The price is known and shown before the work starts. A failed output is free, enforced
> in the ledger, not in the UI.**

| Route | Operation | File |
|---|---|---|
| `GET /v1/models` | `listModels` | [`read.ts`](./read.ts) |
| `POST /v1/outputs` | `createOutput` | [`create.ts`](./create.ts) |
| `GET /v1/outputs` | `listOutputs` | [`read.ts`](./read.ts) |
| `GET /v1/outputs/{id}` | `getOutput` | [`read.ts`](./read.ts) |
| `GET /v1/outputs/{id}/file` | `getOutputFile` | [`read.ts`](./read.ts) |

The registry behind the prices is next door, in [`src/models`](../models/README.md).

---

## Five invariants

**1. There is one handler, which is what makes screening enforceable.**
`createOutputHandler` is the only implementation of output creation in the product. The
MCP layer is an HTTP client of `POST /v1/outputs` and does not call into this directory,
so `GATES.md` G-22 holds structurally: "a second code path to the same capability is a
second place to forget to screen", and there is no second path. `mcp-path.test.ts` points
the real MCP tool host at this server and counts the screening calls on the server side.

**2. The quote is one multiplication, with no denominator.** `quote_uc =
price_uc_per_unit × unit_count`. The pricing path does not call `chargeAmount`, because
`chargeAmount` divides and division requires a truncation decision. An output's price
involves no such decision, so the price quoted and the price charged are the same integer
by construction.

**3. `markTerminalFailure` is the only writer of `failed` and `blocked`, and it computes
`refunded_uc` from the row it locked.** It does not take the amount as an argument, which
a caller could pass wrongly. The `out_failed_is_free` constraint is the backstop under it,
not the mechanism.

**4. The empty security requirement on `createOutput` means x402, not anonymous.** A
request with neither a credential nor a payment is always refused, and the refusal carries
the price. `open-endpoint.test.ts` runs the open-endpoint probe (G-19) against this
server, including against a deployment configured with no x402 at all, where the answer
is `401` and never a `201`.

**5. The quarantine store has no reader.** `QuarantineStore` declares `preserve` and
nothing else, so "nothing in the delivery path can read the quarantine store" (G-1) is a
property of the interface rather than a convention. There is no method to call.

---

## The order of checks

`spec/errors.md` §5.1 and `src/safety/policy.md` §5.3 fix the order. Several steps are
correct only in their position.

```
 1. rate limit, IP dimension, before any credential      → 429
 2. resolve the credential: session | api_key | X-Payment
 3. neither a credential nor a payment                   → 402 payment_required
 4. the payment authorisation validated, NOT settled     → 402 payment_invalid
 5. sanctions screen on the payer                        → 403   [nothing settled]
 6. frozen / sanctioned wallet                           → 403
 7. rate limit, wallet | api_key | x402_payer            → 429
 8. idempotency                                          → 400 / 409 / replay
 9. the body, then the model registry                    → 422 / 404
10. the prompt gate                                      → 422 prompt_rejected  [nothing charged]
11. settle the payment (x402)                            → a deposit
12. charge()                                             → 402   [nothing charged]
13. generation
14. the result gate                                      → 451 + refund()  [reversed]
15. deliver
```

### Step 10 comes before step 11

§5.1 gives the order as "x402 → authentication → the idempotency key → the body → the
model registry → prompt screening → `charge()`", which could be read as settling first.
Settlement cannot come first. `spec/errors.md` §8 marks `prompt_rejected` Ledger **none**
("Nothing was spent, ours or the provider's"), and settling writes a deposit credit, which
is a posting. Screening after settlement would break that promise for every x402 payer.

The "x402" of §5.1 is therefore the gate (a credential or a payment, otherwise the
price), and settlement sits between the prompt gate and the charge. `x402.test.ts` pins
it: a rejected prompt on the x402 path leaves `port.settlements` at zero and the payer's
postings untouched.

### The body is read before the key on one path only

A challenge quotes a price, and the price is `price_uc_per_unit × unit_count` for the
model the caller asked for, so the body must be read to produce a challenge. On the
credentialed path the key is checked first, which is why the `idempotent` wrapper is
applied to the continuation inside `createOutputHandler` rather than around the whole
handler.

### No `Idempotency-Key` on the x402 path

The HTTP claim is scoped to `(wallet, method, path)`, and an x402 payer has no wallet
until settlement creates one. A claim scoped to "anonymous" would put unrelated payers in
one key space, where one payer's key could replay another's response. The payment is the
single-use token instead: `x402_payments` has a unique index on the nonce, a replay is
`payment_already_used`, and `spec/errors.md` §5 applies the same reasoning to
`POST /v1/auth/verify`. The contract marks the header `required: true` for the operation
as a whole and does not describe this path.

---

## What is in here

| File | What it is |
|---|---|
| `create.ts` | `POST /v1/outputs`, the whole sequence above. |
| `read.ts` | The four reads, and the three states that have their own code. |
| `routes.ts` | The five operations as routes on the API server. |
| `db.ts` | The `outputs` table. One writer of a terminal failure. |
| `sweep.ts` | The 24-hour deletion, and the legal hold that overrides it. |
| `params.ts` | `models.params_schema`, validated. Throws on a keyword it cannot check. |
| `store.ts` | Object storage, the quarantine store, and `prompt_digest`. |
| `disk-store.ts` | An object store on a persistent directory. |
| `views.ts` | The `Output` wire shape, built field by field. |
| `x402.ts` | The x402 seam, and the error translation. |
| `x402-settlement.ts` | That seam over the payments module. The only file here that imports it. |
| `context.ts` | Everything injected. The screener and the quarantine store are not optional. |
| `wiring.ts` | The context a running deployment uses. |
| `ports.ts` | The provider, the stores, the clock. |
| `testing/` | Test support, not production code. `gates.test.ts` asserts that nothing here imports it. |

---

## The gates, and where each one is tested

| Gate | Where |
|---|---|
| **G-19** — the open-endpoint probe in CI | `open-endpoint.test.ts`. Zero failures across 12 check groups, plus a suite that stands up an open server and expects the probe to fail it. |
| **G-3** — the pipeline is the only screener | `gates.test.ts`. The loud half through the real stub; the merge-gate half reads the source and is itself tested against planted defects. |
| **G-24** — zero postings, and `refunded_uc = charged_uc` | `create.test.ts`, counted from `ledger_postings` against a real PostgreSQL. |
| **G-22** — the MCP path is the same path | `mcp-path.test.ts`. The real MCP tool host, with screening counted server-side. |
| **G-1** — a Tier 1 hit survives the sweep | `sweep.test.ts`, including the same row swept once the hold is removed. |
| **G-16** — the challenge budget credited on settlement | `x402.test.ts`. |

Run them with `npm run check`, or one file with
`node --test src/outputs/create.test.ts`. The database-backed files skip without
`DATABASE_URL`; CI always sets it.

---

## Two known limitations

**`src/outputs` and `src/models` are not in the money guard's strict directories.**
This directory computes a price, a provider cost and a margin, but it is not listed in
`MONEY_DIRS` in `scripts/guard-money.ts`, so the float ban does not apply here by
default. `gates.test.ts` runs the guard on these two directories under the strict rules
and fails if a decimal appears. The same gap covers `src/compute` outside `metering`, and
`src/mcp`, which prices an output client-side.

**The legal hold is a `jsonb` key, not a column.** G-1 permits "a `legal_hold` column,
**or an equivalent**". The equivalent is `screening_detail->>'legal_hold'`, which this
module writes and the sweep reads. It is weaker than a column in two ways: it is not
indexable, and a later `screening_detail` write could overwrite it.
