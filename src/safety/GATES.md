# WATT — safety merge gates

These are the grounds on which a change can be blocked for safety reasons. They are
written down in advance so that a block is never a surprise and never an opinion.

Related: [`policy.md`](./policy.md) · [`terms.md`](./terms.md) · [`runbook.md`](./runbook.md)

---

## 1. How to use this

Every gate names **the subsystem that owns it** and **one check that either passes or
does not**. A gate is not satisfied by intending to do it, by a comment, or by a ticket.

Three kinds:

| Kind | Meaning |
|---|---|
| **Code-enforced** | Something in this repository fails if the gate is unmet. No human has to remember. |
| **Merge gate** | A reviewer checks it on the change before merge. |
| **Launch gate** | Not merge-blocking, but the product does not go live without it. |

**Prefer code-enforced.** Where a gate can be turned into a failing test, that is the
better version of it, and converting one is always a welcome change.

---

## 1.1 The reviewer's checklist

The underlying question is: **who calls this, and is that caller reached on the real
path?**

Five questions follow, each with a concrete instance of the failure it catches.

### Q1. Who *writes* the state this check reads?

> **`wallets.sanctions_status`** is read by guards in payments, auth and the ledger. If
> nothing writes it, it stays at its default of `'unchecked'` for the life of a wallet,
> and guards that accept `'unchecked'` then pass every wallet. Several correct
> enforcement points, with nothing to enforce.

A check against stored state is half a control. Find the writer. If there is no writer,
the enforcement does nothing however many places perform it, and the number of
enforcement points makes it look thorough.

#### Q1 applies to a test suite too

> A sanctions test whose setup runs through the **real top-up handler** has its address
> screened by that handler. The payout under test is then answered from a cached
> `clear`. **The test exercises the cache and reports the gate**, and it passes with the
> gate removed.

A test that builds its preconditions by calling real handlers can end up testing
nothing, because the handlers do work, including the work under test. Ask the same
question of the assertion: *who wrote the state this is reading?* If the answer is "a
handler called during setup", the test may be asserting that the setup happened.

Seed the state directly, and test one thing.

### Q2. Who *calls* this function on the real path?

> **`readTreasuryConfig`** refuses three ways, is tested and is exported. A guard like
> that protects nothing if its only caller is its own test: the failure it exists to
> stop, a key pasted into a `.env` to unblock a deploy, still works until the start-up
> path calls it.

Search for callers, then exclude test files from the result. If what remains is empty,
the guard is a well-tested no-op. Note that `export *` hides a function from a naive
search for its name in the barrel; check reachability, not mention.

### Q3. Does this check have an exemption, and is the exempted case the one that matters?

> **`runConformance`** checks that an unauthenticated call is refused: `if (!op.public)`.
> `createOutput` is `public`, because its security includes `{}` for x402. So the one
> operation in the product where serving an anonymous caller is a legal problem is the
> single operation the suite never asks about. A server generating images for anybody
> gets `1/1 operations pass`.

An exemption is where the interesting case hides, because the exemption exists for the
case that did not fit the general rule. Follow each exemption through, and point the
check at a deliberately broken server.

### Q4. Would this check deadlock the case it is meant to permit?

> **`'unchecked'` is every new wallet's default, so a cached check placed before the
> live screen refuses every first-time user, permanently.** The column can only stop
> being `'unchecked'` once something screens the wallet, and the cached check runs first
> and refuses. **Screen, record, then read.**

A control that refuses everybody on their first attempt is a control somebody switches
off, and then it is not a control. The mining detector killing legitimate overnight
training runs is the same failure: the correct behaviour on the *hostile* case, applied
to a population that is overwhelmingly not hostile.

Ask what the check does to a brand new, entirely legitimate caller. If the answer is
"refuses them", the ordering is wrong even when every individual rule is right.

### Q5. Does the property hold structurally, or only because two checks both hold?

> A receipt verifier that recomputes the leaf, compares it, and then verifies the path
> against the leaf it was *handed* is sound only while every check must pass. Reorder
> the checks, demote one to a warning, or copy that line somewhere on its own, and the
> verifier stops asking "is this receipt in the tree" and starts asking "is this 32-byte
> string in the tree", to which an internal node is a valid answer. No test fails.

Conjunction decays, because nothing records that the two checks were load-bearing
together. Prefer the form that cannot come apart: pass the computed value, make the field
required, let the screen own the call it guards.

---

## 1.2 Rank the gates by whether their absence is loud or silent

Then spend the attention on the silent ones. This is the rule for deciding which gate to
chase when there is not time for all of them.

A control whose absence is **loud** is close to self-enforcing. It fails on the first
request, in front of whoever deployed it, and gets fixed in minutes. The screening
pipeline is this kind: the shipped stub refuses every generated artefact, so a deployment
with no vendor cannot serve a single image.

A control whose absence is **silent** needs somebody whose job is to ask, because nothing
else will bring it up. It does not fail. Traffic flows, tests pass, and the system looks
exactly as it does when the control is working.

| | Absence is | Who notices |
|---|---|---|
| Screening vendor unwired (G-3) | **Loud** | The first request |
| Incident store unwired (G-10) | **Loud** | The first refusal |
| Sanctions status never written (G-2) | **Silent** | Nobody. Every guard reads it and every guard passes. |
| Treasury key guard never called (G-29) | **Silent** | Nobody, until a key is in a `.env` |
| Open-endpoint probe never run (G-19) | **Silent** | Nobody. The conformance suite goes green. |
| Telemetry never emitted (G-4) | **Silent** | Nobody. The detector returns `none` on an empty sample set. |
| Published spec can't reproduce the hash (G-33) | **Silent to us, loud to a stranger** | The first outside reader who tries to verify a receipt |

The last row is the sharpest case. A gap that is silent to the operator can be loud to
the first outsider who tries what the public page invites them to do, and by then they
have already drawn a conclusion.

---

---

## 2. Launch blockers, ranked

What must be in place before launch, from most to least important. The argument for each
is in §4.

| # | Gate | Why it is at this rank |
|---|---|---|
| **1** | **G-19** — outputs and the agent layer run the open-endpoint probe in CI | Without it, an open image, video and voice generation endpoint reachable with no account can ship and the conformance suite will report success. This is the largest legal and moral risk in the product and the gate costs one CI step. |
| **2** | **G-3** — a real screening vendor, and outputs and the agent layer call the pipeline | Everything in `policy.md` rests on this. Partly self-enforcing: the shipped stub cannot screen generated bytes, so an unconfigured deployment cannot deliver. What is *not* self-enforcing is somebody replacing the stub with something permissive, or re-implementing screening inside `src/outputs`. |
| **3** | **G-1** — legal hold and a quarantine store for Tier 1 | A 24-hour deletion sweep with no exception **destroys material the operator may be legally required to preserve and report**. Refusing delivery is not enough; the material must also be preserved. The exposure is not reputational. |
| **3=** | **G-29** — the treasury-key guard must actually run | A guard that is built and tested but not called at start-up does not stop a key pasted into a `.env` to unblock a deploy. The guard lives in the chain module and the start-up path in the API, so the wiring crosses two subsystems. |
| **4** | **G-2** — sanctions screened before **relay** | After settlement the schema's own constraint forces a refund to a sanctioned address; there is no correct behaviour available at that point. Enforcement of a `blocked` status protects nothing unless something writes that status. |
| **5** | **G-21** — a named human owns `abuse@watt.locker` | The address is in three error bodies, so the promise is already made. An unmonitored address manufactures a record of notice without action, which is a worse position than having none. |
| **6** | **G-12** — a `ready` output cannot carry an unscreened `screening_state` | Defence in depth behind 1 and 2. The schema enforces "a failed output is free"; it should equally enforce "a delivered output was screened". One `CHECK` constraint. |
| **7** | **G-18** — the sanctions list is actually loaded | `DenylistProvider` ships empty on purpose. An empty list answers `clear` to everything, so without this G-2's ordering protects nothing. |
| **8** | **G-5** — granted credits cannot buy machine rental | Cheap to do early, expensive to retrofit after a promotion ships. Free input turns the one abuse the economics currently defeat into the one that pays best. |
| **8½** | **G-10** — a real `IncidentStore` | Largely self-enforcing: `NullIncidentStore` throws, so a deployment without one fails loudly on its first refusal rather than delivering. Still has to exist. |
| **9** | **G-28** — a payout has no minimum and the operator pays the gas | A contract-level defect. Needs no reorg and parallelises across free wallets, so the attacker's cost per iteration is a fraction of the operator's. |
| **10** | **G-15** — a shared rate-limit store, *if* more than one instance runs | Conditional. On one instance the in-process limiter is correct and this is not a gate at all. |
| — | **G-27** — credited-on-relay value must not leave before finality | Not a launch blocker. Bounded to one quote on the failure path only, and the gas costs more than the amount, so not a theft vector. Fix it; do not block launch on it. |

### 2.1 What is deliberately **not** a launch blocker

A blocker list that includes everything blocks nothing.

| Gate | Why not |
|---|---|
| **G-4** — compute telemetry and the kill path | Machine rental can launch with contractual terms and a manual response path. What must not happen is **claiming** detection that does not exist: until G-4 is met, rented-machine abuse is undetected, and no public page may imply otherwise. It is a blocker on the claim, not on the launch. |
| **G-7** — the reviewer console | At launch volume a SQL query against `incidents` is a console. The `policy.md` §7.2 protections must hold in whatever a reviewer actually uses, including a query. |
| **G-6** — provenance labelling | A real gap, but unlabelled synthetic media is the industry's current state rather than a WATT defect. It belongs in the public terms, not in the launch gate. |
| **G-11** — threshold calibration | Needs production traffic to do honestly. The default thresholds are defensible, and `policy.md` §3.3 says plainly they are chosen rather than measured. |
| **G-16** — crediting the x402 challenge budget | Not a safety gate. Getting it wrong throttles paying agents, which is a product bug and will be noticed in a day. |

---

## 3. By subsystem

| Subsystem | Gates |
|---|---|
| **The contract and test harness** | G-1 (schema), G-12, G-13, G-20, G-28 (spec), G-30, **G-31**, **G-32**, **G-33**, G-5 (product rule) |
| **API, auth and ledger** | **G-29** (start-up), G-10, G-22, G-23, G-5 (ledger side) |
| **Compute** | G-4 |
| **Outputs** | **G-19**, G-3, G-1 (sweep), G-16, G-24 |
| **Payments and the chain** | **G-2**, G-27, **G-28** (with the contract), G-17, G-18, G-16 |
| **The agent layer** | **G-19**, G-3, G-22 |
| **The dashboard** | G-25 |
| **The public books** | G-9 |
| **The landing site** | G-26 |
| **Safety** | G-7, G-11, G-14, V-1, V-2 |
| **The operator** | G-21 |

---

## 4. The gates

### G-1 — Tier 1 legal hold and quarantine *(schema, outputs sweep)*

**Launch blocker, rank 3.**

`spec/data-model.md` §6 says the 24-hour sweep sets `state = 'expired'`, nulls `prompt`
and deletes the stored object. `policy.md` §4.1 needs the opposite for Tier 1 material:
preserved, out of the delivery path, retained per counsel.

Needs three things:

1. A way to mark a row exempt from the sweep — a `legal_hold` column, or an equivalent.
2. A quarantine store the delivery path cannot read from.
3. The sweep skipping held rows, with a test that proves it.

`ScreeningOutcome.legalHold` is set by the pipeline and tested there.

**Check:** a test proving a held output survives the sweep with its prompt intact, and
that nothing in the delivery path can read the quarantine store.

### G-2 — Sanctions screened before **relay** *(payments)*

**Launch blocker, rank 4.** `policy.md` §5.2 for the full argument.

"Before settlement" is not precise enough on the x402 path, because that path credits on
relay rather than at depth, so relay and credit are effectively the same instant. The
irreversible step is **the relay** (`src/payments/x402.ts`): once the treasury has
relayed a `TransferWithAuthorization` from a sanctioned address, the operator has
received funds from a sanctioned party and paid gas to do it. Screening between relay
and credit would be too late.

So the screen goes **before the relay, not before the credit.** `screenThenSettle` wraps
whatever function it is given, so the payments module passes it a function covering
relay and credit together.

Three further requirements follow from §1.1:

1. **Something must write `sanctions_status`.** Enforcement of `'blocked'` protects
   nothing if the column stays at its default. `WalletSanctionsStore` in
   `src/safety/sanctions/screener.ts` is the port for persisting a finding. It never
   writes `'unchecked'`, so a vendor outage cannot overwrite a good `'clear'`.
2. **`'unchecked'` must not pass a money guard.** `decide()` in
   `src/safety/sanctions/types.ts` refuses money movement on `'unchecked'` for the
   reason in `policy.md` §5.2, and holds `'flagged'` on a payout.
3. **Top-ups and payouts are screened live as well.** A top-up is the larger-value
   path, `$5`–`$1,000` against a `$0.003` quote, with the same irreversible relay. A
   cached column covers a wallet somebody already screened and says nothing about a
   first-seen address.

**Check:** the x402 path calls `screenThenSettle` from
`src/safety/sanctions/screener.ts` with a `settle` closure that includes the relay. A
test asserting a sanctioned payer's relay is never attempted — not merely that the credit
is withheld. No other call site relays a payment. The screener is a required field of
the settlement context, not an optional one.

#### The cache on the outbound path

A determination cached for `cacheTtlMs` means a sanctions-list update is not instant: an
address listed after it was last screened could still take value off the platform until
the entry expired.

**`payout` reads no cache at all.** `NEVER_CACHED` in
`src/safety/sanctions/screener.ts`.

The asymmetry is reversibility, the same reason `decide()` refuses `flagged` on a payout
and nowhere else, and the same reason behind G-27. Accepting funds from a newly listed
address is bad and **recoverable**: the operator holds the money, so it can be frozen
and reported. Sending funds to one is **not**.

The costs are one vendor call per payout, and a payout refused while the screening vendor
is down. Both are acceptable here and would not be on the x402 path: a payout is already
asynchronous (`202`, submitted, confirmed at twelve blocks), so a delay is an
inconvenience, where a vendor call on the x402 hot path would defeat the protocol. And
`decide('unchecked', 'payout')` already refuses, so the cache agrees with the matrix
instead of overriding it with a stale `clear`.

Six hours stands for the inbound direction, where G-17's list-update invalidation is what
bounds it in practice. A payout screen still **writes** the cache; it only declines to
read it.

### G-3 — A real screening vendor, and the pipeline is the only screener *(outputs, the agent layer)*

**Launch blocker, rank 2.**

Two halves:

- **The vendor.** `StubScreeningProvider` declares no support for the result gate, so it
  refuses every generated artefact. That half is code-enforced: no vendor, no delivery.
- **The call site.** Outputs and the agent layer must call
  `createScreener(...).screenPrompt` and `screenResult` and must not re-implement, cache,
  short-circuit or conditionally skip either. There must be no "trusted caller" path, no
  skip on retry, and no skip when the provider is slow.

**Check:** `src/outputs/**` and `src/mcp/**` contain no classification logic of their own;
the prompt gate runs before `charge()` and the result gate before any `storage_key` is
set; and no call site branches on credential type to decide whether to screen.

### G-4 — Instance telemetry and the kill path *(compute)*

**Not a launch blocker; a blocker on claiming detection.** §2.1.

**Check:** `src/compute/**` implements `TelemetrySource` and `InstanceKiller` from
`src/safety/abuse/telemetry.ts`, emitting samples at an agreed cadence. Until then, no
public page may imply rented-machine abuse is detected.

### G-5 — Granted credits cannot buy machine rental *(product rule, ledger enforcement)*

**Launch blocker, rank 8.** `terms.md` §4.3.

`balances.granted_uc` exists and sign-in is one signed message with no email and no gas,
so **wallet creation is free and unlimited**. Granted credits spendable on machine rental
make farming them trivially profitable, and the `$0.07` class maximises machines per
granted dollar.

**Check:** either granted credits are spendable on outputs only, or machine rental
requires a wallet with a confirmed non-grant deposit. A test either way.

### G-6 — Provenance labelling *(outputs, deferred)*

Not a blocker. `policy.md` §8. Must appear in the public terms as a stated limitation
rather than being silently absent.

### G-7 — The reviewer console *(safety)*

Not a launch blocker. The `policy.md` §7.2 protections — metadata first, content view
separate and logged, Tier 1 routed away, reversal first-class, no volume quota — hold in
whatever a reviewer uses, including a SQL query.

### G-8 — Voice cloning is a new product review *(outputs, conditional)*

If reference-audio voice cloning is ever added, it does not ship as a routine feature.
Consent attestation, a provenance watermark and a per-voice rate limit at minimum.
`policy.md` §4.4. Written down now because it will otherwise arrive as a small change.

### G-9 — Publish the false-positive and appeal-reversal rates *(the public books)*

`terms.md` §3.1 gives the operator a financial interest in detecting violations, since
metered time up to a kill is charged. The only control with teeth is publishing how often
a kill is wrong, on the same page as the revenue.

**Check:** the books page carries terms kills, appeals, appeals sustained, and content
refusals reversed on review.

### G-10 — A real `IncidentStore` *(API)*

**Launch blocker, rank 9.** A Postgres adapter for the interface in
`src/safety/incidents.ts`, writing `incidents` rows **in the transaction of the state
change they record** where one exists.

**Check:** `NullIncidentStore` is not reachable in a production configuration.

### G-11 — Threshold calibration *(safety)*

Not a blocker. `screening/thresholds.ts` values are chosen by tier, not measured.
Calibrate against a labelled set once traffic exists; bump `THRESHOLD_VERSION`.

### G-12 — A delivered output must have been screened *(schema)*

**Launch blocker, rank 6.**

`out_failed_is_free` makes "a failed output is free" true in the schema rather than in
the code. "A delivered output was screened" needs the same treatment, because
`out_screening_vals` permits `'skipped'`, and without a constraint
`state = 'ready', screening_state = 'skipped'` — or `'pending'` — is storable.

The pipeline never emits `'skipped'` (asserted in `pipeline.test.ts`). The gate asks for
the constraint that makes a bypass unstorable rather than merely absent:

```sql
CONSTRAINT out_delivered_was_screened CHECK (
  state <> 'ready' OR screening_state = 'clear')
```

**Check:** the constraint exists, and a test proving the insert fails. If `'skipped'` has
no legitimate use, removing it from the enum is better than constraining around it.

### G-13 — Two missing incident kinds *(schema)*

`inc_kind_vals` has no value for:

1. **Screening unavailable.** A `decision === 'error'` is currently recorded as
   `content_rejected`, which is wrong — nothing was rejected for its content, the screener
   failed. One is a user doing something, the other is a vendor being down, and a review
   queue that cannot tell them apart is reading two different problems as one.
2. **Compute-shape-only suspicion.** Currently `rate_abuse`, which is also wrong.
   `mining_detected` would be a false determination, so the detector picks the least wrong
   option available.

**Check:** `screening_unavailable` and something like `compute_shape_anomaly` added to the
enum, and the safety module switched to them.

### G-14 — A public-figure name list *(safety)*

Not a blocker. The lexicon cannot recognise a public figure without one, so that pattern
scores to `escalate` and a human sees it. Named so nobody mistakes the pattern for
working.

### G-15 — A shared rate-limit store, if multi-instance *(API or safety)*

Conditional launch blocker, rank 10. `ratelimit/README.md` §1. *N* instances multiply
every limit by *N*, and the x402 dimension is the only ceiling on x402 volume.

**Check:** either one instance, or a shared `LimitStore` with `storeMayFail: true`.

### G-16 — Credit the x402 challenge budget on settlement *(outputs, payments)*

Not a safety gate. `ratelimit/README.md` §2. Without the credit, paying agents are
throttled at the challenge rate.

**Check:** `Limiter.credit(subject, 'x402_challenge')` is called when an x402 payment
settles.

### G-17 — Sanctions list updates invalidate the cache *(payments)*

Determinations are cached for 6 hours. An address added to a list is unscreened for up to
that long.

**Check:** the list loader calls `SanctionsScreener.invalidate()` on update.

### G-18 — The sanctions list is loaded *(payments)*

**Launch blocker, rank 7.** `DenylistProvider` ships empty and `isEmpty()` reports it.

**Check:** a startup assertion that `isEmpty()` is false in production, and a
`listVersion` that is not `'empty'`. Also note what the denylist is *not*: indirect
exposure needs V-2 and is not screened at all by the stub.

### G-19 — Run the open-endpoint probe in CI *(outputs, the agent layer)*

**Launch blocker, rank 1.**

`src/safety/verify/open-endpoint.ts`, pointed at the subsystem's own server. It needs
only a base URL — no vendor key, no database, no funded wallet — so it can run from the
first commit.

The reason it is rank 1 is in that file's header: `runConformance` classifies
`createOutput` as `public` because its security includes `{}`, and therefore skips the
anonymous-access check for the one endpoint where serving an anonymous call is a legal
problem. A server that returns `201` to an anonymous call with no payment passes the
conformance suite.

**Check:** `verifyPaidEndpointsAreGated` runs in CI with zero failures.

### G-20 — Three-way security classification in the harness *(test harness)*

The better fix for G-19's root cause. `Operation.public` is a boolean over three real
cases:

| Case | Anonymous call must get | Examples |
|---|---|---|
| `open` | 2xx | `listModels`, `getBooksSummary` |
| `protected` | 401/403 | everything with a credential |
| `paid` | 402 with a challenge, never 2xx | `createOutput` |

With that, `runConformance` could cover the paid case itself and the probe would become
a supplement rather than the only check. `conformance.test.ts`'s
`assert.ok(op.public, 'x402 means it accepts no credential as well')` would become an
assertion that `createOutput` is `paid`.

**Check:** `runConformance` fails against a server that serves `createOutput`
anonymously. The probe stays either way — it covers credential- and payment-presence
bypasses that a security-classification check would not.

### G-21 — A named human owns `abuse@watt.locker` *(the operator)*

**Launch blocker, rank 5.** `runbook.md` §1. The address is in three error bodies.
Either somebody reads it, or it comes out of the error bodies. There is no third option.

**Check:** a named owner, a rotation that can be paged for `critical`, and a named legal
contact for Tier 1 reachable out of hours.

### G-22 — The MCP path is the same path *(the agent layer, API)*

The MCP tools must reach outputs through the same handler as `POST /v1/outputs`, with the
same gate order from `policy.md` §5.3. A second code path to the same capability is a
second place to forget to screen.

**Check:** the MCP output tool calls the same function as the HTTP route; the
open-endpoint probe runs against the MCP surface too.

### G-23 — `wallet_frozen` is enforced on every mutating call *(API)*

`spec/errors.md` §3 declares it and `runbook.md` §7.1 depends on it. A freeze that only
blocks some routes is not a freeze.

**Check:** a test enumerating every mutating operation in the contract and asserting each
returns `403 wallet_frozen` for a frozen wallet — and that reads of own data still work,
because a frozen user must be able to see what they are appealing.

### G-27 — Credited-on-relay value must not leave before finality *(payments)*

**Not a launch blocker: fix it, do not block launch on it.**

The chain of facts:

1. An x402 payment **credits on relay**, before the 12-block depth
   (`src/payments/x402.ts` module header).
2. That credit is **refundable in full**, and rightly: if the output fails, this is the
   money that goes back, and a payer who cannot get it back has been robbed.
3. A payout gated only on "no machine running" and `amountUc <= refundableUc` has **no
   precondition that the deposit backing that refundable balance has reached
   confirmation depth.**

Without that precondition, refundable balance arising from an unconfirmed x402 deposit
can be paid out. "The exposure is one quote" is true of the **spend** path and not of the
**payout** path: refundability converts an unconfirmed inbound credit into a withdrawable
one, and a reorg then leaves the operator having sent real funds against a transfer that
never finalised. Rotating x402 payer addresses is free, so a per-wallet limit does not
bind it.

This is not an argument against crediting on relay. Credit-on-relay is safe only while
the credited value cannot **leave** before finality.

**Check:** a payout may not draw on refundable balance whose backing deposit is below
`CONFIRMATION_DEPTH`. Either track confirmed-refundable separately, or make x402-sourced
credit non-withdrawable until its deposit confirms while keeping it spendable and
refundable on-platform — which preserves point 2 in full, since a failed output's refund
stays on the wallet either way.

**The trap in doing that check.** `confirmed_at` is **set at relay time** for an x402
deposit, so a natural `confirmed_at IS NOT NULL` guard would pass and look correct.
`deposits.state` has no value distinguishing credited-at-depth from credited-on-relay
either — the enum is `detected, confirming, credited, reorged, failed`. The field that
works is **`deposits.confirmations`**, which is populated with a real value at insert
and maintained by the watcher.

#### Severity

- In the **normal** x402 flow the credit is immediately charged, so `refundable_uc`
  returns to zero and **no payout is possible at all**.
- Only the **failure** flow leaves a refundable balance, and it is exactly one quote —
  `3_000` uc for an image, `40_000` for a clip.
- `payout_already_in_flight` serialises payouts per wallet.
- **The gas spent sending it exceeds the amount withdrawn.**

So this is not a theft vector. It is a correctness defect: a reorg after a payout leaves
funds sent that cannot be recalled. The distinction between the spend path and the payout
path is **reversibility, not size**. The reorg handling turns a spent credit into a
visible receivable plus a `payment_anomaly` incident (`chain/watcher.ts`), and it can do
nothing about an on-chain transfer that has already left.

**G-28 is the same root cause with better economics for the attacker, and it ranks
above this one.**

### G-28 — A payout has no minimum, and the operator pays the gas *(contract, payments enforcement)*

**Ranks above G-27: it needs no reorg, it is cheaper to run, and it parallelises.**

**This is a contract-level defect**: a `PayoutCreateRequest.amount_uc` whose only floor
is `minimum: 1`.

The four facts that combine:

1. A payout may be **one micro-credit** — `$0.000001`. Top-ups have a `$5` floor
   (`assertTopupRange`); payouts have none.
2. **The operator pays the gas.** The treasury submits the transfer.
3. **Wallet creation is free and unlimited** — one signed message, no gas, no email.
4. `payout_already_in_flight` is **per wallet**, so it does not bound a parallel attack
   across many wallets.

So: pay one x402 quote (`$0.003`), let the output fail, withdraw the refunded `$0.003`.
The operator makes an on-chain USDG transfer and pays gas for it. Repeat in parallel
across as many free addresses as you like. **The attacker spends a fraction of a cent per
iteration and the operator spends more than that in gas.**

This needs no reorg and no exploit. It is the system working as specified, which is why
it is a contract gate rather than a bug report.

The rate-limit dimension that binds it is not the per-wallet one, because the wallets are
free and distinct. It is the **IP** dimension on the `money` route class, which is the
argument of `policy.md` §6.3 and a reason G-15 matters.

**Check:** a minimum payout amount that exceeds the gas cost of sending it, in the spec
and enforced; **or** the gas netted out of the payout amount; **or** payouts batched. Any
of the three closes it.

### G-29 — The treasury-key guard must actually run *(API start-up, chain guard)*

**Launch blocker, rank 3 (joint with G-1).**

The requirement is a treasury key that is never in the repository and never in an
environment variable in plaintext.

`readTreasuryConfig` in `src/chain/treasury.ts` refuses three ways — a forbidden variable
present at all, a `TREASURY_SIGNER` that is not a `scheme://` reference, and any
treasury-related variable whose *value* is shaped like a private key or a mnemonic. Its
header states the point:

> A rule like that is worth nothing as a sentence in a document, because the way it gets
> broken is somebody pasting a key into a `.env` on a Friday to unblock a deploy. So it
> is a check that runs at start-up and refuses.

The guard protects only if the start-up path calls it. The start-up path already refuses
to boot without `IP_DIGEST_SALT`, because "a predictable salt makes `sessions.ip_digest`
a reverse-lookupable IP log"; the treasury guard belongs in the same place. The guard and
the start-up path live in different subsystems, so this wiring is easy to leave undone.

**Check:** the start-up path calls `readTreasuryConfig(process.env)` before it listens,
and fails the boot on `TreasuryKeyError` the way it fails on a missing `IP_DIGEST_SALT`.
A test that boot refuses when `TREASURY_PRIVATE_KEY` is set.

### G-30 — `.env.example` names `TREASURY_SIGNER` *(the contract)*

This compounds G-29. If the file a person copies from has `TREASURY_ADDRESS=` and no
`TREASURY_SIGNER=`, nothing tells them that the variable naming where the key lives
exists. There must be **no** `TREASURY_PRIVATE_KEY=` line inviting a paste.

**Check:** `TREASURY_SIGNER=` present with a commented example of each accepted scheme.

### G-31 — The verifier must verify the leaf it computed, not the one it was handed *(scripts)*

**Not a launch blocker. A small change that makes a sound property structural.**

`scripts/verify-receipt.ts` recomputes the leaf from the receipt line and compares it to
the stated `leaf_hash`. If the path were then verified against **`proof.leaf_hash`**, the
untrusted input, rather than against the computed leaf, the verifier would be sound only
*by conjunction*: because every check must pass and the first check catches any mismatch.

That is the pattern that decays. Reorder the checks, demote the first to a warning, or
copy the path check somewhere on its own, and the verifier silently stops asking "is this
receipt in the tree" and starts asking "is this 32-byte string in the tree" — to which an
internal node of the tree is a valid answer.

**Check:** `verifyProof(computedLeaf, …)`. The equality check stays as a diagnostic
rather than as the load-bearing check.

### G-32 — The hashing reference must live where production can rely on it *(receipts, test harness)*

**Pre-launch.**

The public claim is that a visitor can check their own receipt against the on-chain root,
and it holds only while the sealer and the verifier agree. Two implementations agree
while a test keeps them agreeing; one implementation cannot disagree with itself. So the
sealer and `scripts/verify-receipt.ts` share a single implementation of the leaf hash,
the tree and the payload format.

That implementation must not live under `test/`. While the whole repository is the
deployment artifact, an import from `src/` into `test/` resolves and everything works.
**The day anybody adds a `.dockerignore`, a `files` field or an `npm prune --omit=dev`,
`src/receipts` fails to load in production while every test still passes**, because the
tests are what was pruned. A packaging change is a routine act by somebody who has no
reason to know that the receipts module depends on the test directory.

So this is not module hygiene. It is an outage waiting for an ordinary change, on the
code path behind a published promise.

**Check:** the hashing reference lives under `src/receipts/`, and
`test/harness/merkle.ts` re-exports *from* it. Same single implementation, same
guarantee, with the dependency pointing the way that survives packaging.

### G-33 — The published spec must be sufficient to reimplement the leaf hash *(the contract)*

**Pre-launch. It concerns the public claim rather than money.**

The site tells a visitor they can check their own receipt against the on-chain root
themselves. `spec/data-model.md` §7.1 fixes the line shape, the key order, the `what`
format and the duration padding so that this is possible, and the fixed key order was
chosen over sorted keys for this reason. Two further rules change the hash and must be
stated in the spec.

#### 1. Nested objects are hashed with sorted keys

The canonicaliser **sorts nested object keys** (`basis` is the only nested object), so
what is hashed is:

```
"basis":{"rate_uc_per_hour":210000,"seconds":9,"unit":"second"}
```

"Keys in the order printed above (not sorted)" is true of the top level and the opposite
of what happens one level down. The rule is sound — small, machine-generated, three keys
a verifier can sort without a library — but the spec must say so, and a printed example
must not contradict it.

#### 2. Non-ASCII characters are hashed raw

Every `what` string contains `·` (U+00B7) — the format table mandates "a middle dot and
spaces around it" for every kind — and the `output` image form also contains `×` (U+00D7).
The canonical form holds them as raw UTF-8. A reimplementation in Python using
`json.dumps` defaults emits `·` instead, because `ensure_ascii=True` is the default:

```
raw UTF-8   (ours)        0x4f5148da9aa501e90880fd5f9789050ab3af1a378453c46928e18339cb407420
\u-escaped  (py default)  0x1cf612f857966376a435c552d65e903fa71a590eee04bee53b14c9fcaf9aa562
```

That is not an edge case. It fails on **every receipt**, in the most likely language
somebody would reach for.

#### Why this is a safety gate and not a documentation nit

Nothing here can be forged and no money moves. What breaks is the claim: a visitor who
does exactly what the page invites them to do, in another language, gets "this receipt is
not in the sealed hour as presented" for a receipt that is perfectly sealed, and
concludes the operator is lying.

#### Check

A **published test vector**: §7.1 prints the exact canonical bytes for the example line
and its `leaf_hash`, so a reimplementer can check their own work instead of trusting
prose. The spec also states that nested objects are serialised with keys sorted
lexicographically, and that strings carry non-ASCII characters as raw UTF-8 with only
JSON's mandatory escapes.

### G-24 — Screening runs before the charge, and the refund is unconditional *(outputs)*

**Check:** a test proving `prompt_rejected` writes zero postings, and one proving a
result-gate refusal leaves `refunded_uc = charged_uc`. The second is partly enforced by
`out_failed_is_free`; the first is enforced only by the test.

### G-25 — The refusal surface does not become an oracle *(the dashboard)*

`policy.md` §3.1: a caller cannot tell `refuse` from `escalate`. The web app must not
leak the distinction either — no "under review" state, no category shown, no score.

**Check:** the blocked-output UI shows one message for both.

### G-26 — The landing page does not claim controls that do not exist *(the landing site)*

Not about tone. If the page says outputs are screened, that is true and provable. If it
implies rented machines are monitored for abuse, that is **not** true until G-4, and the
public books page is the one place where a wrong claim costs more than the feature.

**Check:** no safety claim on the page that a gate here has not satisfied.

---

## 5. Decisions for the operator

### V-1 — The content screening vendor

**The decision that most needs making.** Everything in `policy.md` is behind
`ScreeningProvider`, and the stub cannot screen generated bytes, so the product cannot
deliver a generated artefact until this is chosen.

What the choice has to cover:

| Requirement | Note |
|---|---|
| Image, video **and** audio | A vendor covering two of three leaves a modality that `supports()` refuses — correct, and it means that modality cannot ship. |
| Tier 1 detection, with the reporting workflow | The categories in `policy.md` §4.1 are not ones to build in-house. |
| **Document and identity-artefact detection** | `policy.md` §4.2 argues this is the highest-volume realistic abuse of a cheap image endpoint. Many vendors treat it as an afterthought. Worth weighting heavily and worth testing before signing. |
| Scores, not verdicts | A vendor returning only "blocked" makes refusals unauditable and unreproducible across threshold changes. |
| Latency at the 99th percentile | A refusal is the failure mode, so this is a conversion number as well as a safety one. |
| A second vendor behind the same interface | `runbook.md` §7.3 has no failover today. The interface already supports it. |

**Recommendation:** a primary vendor covering all three modalities with Tier 1 handling,
plus a second for images only as failover, since images will be the volume. Weight
document and identity-artefact detection above general adult-content accuracy when
comparing — the second is where vendor marketing concentrates and the first is where this
product's actual exposure is.

### V-2 — The chain-analytics vendor

`DenylistProvider` does direct list matching, which is a real control and is **half the
product**. Indirect exposure — hops to a sanctioned entity, mixer proximity, flagged
exchange origin — needs an analytics vendor and is not screened at all today.

**Recommendation:** start with the direct list only (G-18), which is cheap and covers the
legally clearest case, and add analytics before payout volume is material. The asymmetry
in `policy.md`'s decision matrix is built for this: a `flagged` determination only ever
holds a payout, so the analytics vendor's false positives cost a delay rather than a
refused sale.

### Tuning decisions the operator owns

| Decision | Where | Recommendation |
|---|---|---|
| Clip frame sample rate | `policy.md` §2.2 | Higher than images. Costs money per clip; the alternative is a known gap. |
| Screening timeout | `SCREENER_DEFAULTS.timeoutMs`, 4 s | A refusal is the failure mode, so this trades conversion against availability. |
| Tier 3 permissiveness | `policy.md` §4.3 | Currently refused for want of age assurance, **not** because it is impermissible. Changing it is a threshold plus an age-assurance control, not a policy rewrite. |
| Metered time on a terms kill | `terms.md` §3.1 | Charged and not refunded, with a published false-positive rate as the counterweight. If G-9 is not published, reconsider the charge. |
