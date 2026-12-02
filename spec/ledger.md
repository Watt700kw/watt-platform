# WATT — the ledger

**Status:** stable contract. This document defines how money moves. If an implementation
disagrees with it, the implementation is wrong.

**Implementation:** `src/ledger/**`.
**Callers:** compute (metering), the outputs module, payments (deposits, payouts, x402)
and the agent layer.
**Reader:** the public books, which derive every published number from the tables defined
here.

Related: [`data-model.md`](./data-model.md) · [`errors.md`](./errors.md) ·
[`events.md`](./events.md) · [`openapi.yaml`](./openapi.yaml)

---

## 1. The six rules

1. **Integer micro-credits. Everywhere, at every layer.** No float ever holds a money
   value — not in the database, not in a JSON body, not in a variable, not for a second.
2. **Truncation at the last micro-credit, always in the user's favour.** Charges floor.
   Credits to the user ceil. Nothing rounds half-up, anywhere.
3. **Every mutating call carries an idempotency key.** A replay returns the first
   response byte-for-byte.
4. **Double entry.** Every entry's postings sum to zero, and every user charge has a
   matching provider-cost posting, so margin is derivable from the ledger alone.
5. **One ledger write per state change, inside one transaction, or it did not happen.**
6. **`charge()` and `refund()` are the only paths money moves through.** Nothing else
   writes `ledger_entries`, `ledger_postings` or `balances` directly, including
   migrations and backfill scripts.

---

## 2. The unit

```
1 credit        = 1 USD
1 micro-credit  = 1/1,000,000 credit = $0.000001
```

`uc` is the suffix on every money field and every money variable. A field without the
`_uc` suffix does not hold money.

| Property | Value |
|---|---|
| Representation in the database | 64-bit signed integer |
| Representation in TypeScript | `number`, constrained to a safe integer |
| Representation in JSON | JSON number, integer-valued, never a string, never a decimal |
| Maximum permitted magnitude | `MAX_UC = 9_007_199_254_740_991` (`Number.MAX_SAFE_INTEGER`) ≈ $9.007 billion |
| Minimum top-up | `5_000_000` uc ($5) |
| Maximum top-up | `1_000_000_000` uc ($1,000) |

### 2.1 Why `number` and not `bigint`

`MAX_UC` is $9.007 billion in a product whose maximum single top-up is $1,000. Every
sum that could approach it is an aggregate computed in the database, not in JavaScript.
`number` keeps JSON serialisation honest — a `bigint` cannot be `JSON.stringify`'d, which
in practice means somebody writes `Number(x)` or `x.toString()` at the boundary and the
discipline leaks. So: `number`, plus a hard guard.

```ts
const MAX_UC = Number.MAX_SAFE_INTEGER;

export function assertUc(v: unknown, field: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    throw badRequest('not_an_integer', field);
  }
  if (Math.abs(v) > MAX_UC) throw badRequest('above_maximum', field);
  return v;
}
```

`assertUc` runs at **three** boundaries, not one: on every money field entering the API,
on every argument to `charge()` and `refund()`, and on every money value read out of a
database row. The third is not paranoia — it is what catches a bad migration.

#### The first boundary, normatively

The guards in `eslint.config.js` and `scripts/guard-money.ts` read source code. They
cannot see a float that arrives over HTTP, and `JSON.parse('{"amount_uc": 2.5}')` is a
perfectly good JSON number. So the API edge needs a check of its own, and it is specified
here rather than left to each route:

**Before any route handler runs, every request body is walked and every field whose name
ends `_uc`, `_uc_per_hour`, `_uc_per_unit`, `_seconds`, `_ms`, `_gb`, `_count`, `_bytes`,
`_seq`, `_decimals`, or is one of `seq`, `version`, `block_number`, `log_index`,
`confirmations`, `vcpus`, `chain_id`, `hours`, `unit_count`, `words`, `limit`, is
asserted to be an integer.** Nested objects and arrays included. A violation is
`422 validation_failed` with field code `not_an_integer` and the field's JSON path, and
the handler never runs.

```ts
// test/harness/money.ts — the reference. The ledger mounts this as middleware.
assertIntegerFields(body);   // throws MoneyError('not_an_integer', '<path>')
```

Three properties of that rule:

- **Deny by name, not by schema.** A schema-driven check only guards fields the schema
  knows about. The naming rule in
  `data-model.md` §1.3 is mechanical, so a check on the name covers fields nobody has
  written yet.
- **It runs before the handler, not inside it.** A money value that has reached business
  logic has already been copied, logged and compared.
- **It rejects, it does not coerce.** `2.5` is not `2`. A client sending a decimal has a
  bug, and truncating it silently turns their bug into our wrong charge.
- **And it is not defeatable by a rename.** Deny-by-name has one failure mode: a check
  that knows `rate_uc_per_hour` and not the same field in camelCase lets a decimal through
  under the other spelling, into a `jsonb` column that keeps it as a float, from which
  the public books recompute charges. Two things follow, and both are normative.

  **A field that crosses a boundary is `snake_case`.** A request body, a `jsonb` value, an
  event payload, the hashed receipt leaf. `data-model.md` §1.3 is the naming rule.

  **An in-process identifier is not a field** and keeps the language's convention:
  function names, parameter lists, local variables. `charge({ amountUc })`, `assertUc`,
  `formatUc` and `meteredSeconds` all sit on that side of the line.

  The test is whether the thing **can disagree with something.** A wire name can disagree
  with a check name, which is how a decimal could reach a `jsonb` column. An argument
  list that never leaves the process has nothing to disagree with, so making it match the
  wire buys nothing.

  This is a **category** rule, not an exemption for particular names: an exemption says
  *this field is special*, and a category says *this kind of thing cannot have the
  defect*.

  **`isQuantityField` covers both spellings permanently.** A camelCase money field can
  still arrive from a provider payload or an SDK, and the check has to hold when it
  does.

### 2.2 The float ban, stated so it can be enforced

Banned in `src/ledger/**`, `src/payments/**`, `src/receipts/**`, `src/books/**` and
`src/compute/metering/**`:

- `parseFloat`, `Number.parseFloat`
- `Math.round`, `Math.trunc` (use `Math.floor` / `Math.ceil`, which are directional)
- `toFixed` on a money value
- any decimal literal in a money expression
- `/` producing a non-integer that is then stored or returned

`eslint.config.js` enforces the first three. `scripts/guard-money.ts` enforces the rest
with a file scan and fails CI. The escape hatch is a single comment,
`// money-guard:allow <reason>`, which is reviewable in a diff. Display formatting is
exempt and lives outside those directories — see §12.

#### The engine will not save you

It is tempting to assume a `bigint` column is the last line of defence, and that a float
reaching the database would be refused. **It is not, and it would not be.** Measured
against PostgreSQL 16, into a `bigint NOT NULL CHECK (amount_uc >= 0)` column:

```sql
INSERT INTO t (amount_uc) VALUES (2.5);   -- stores 3
INSERT INTO t (amount_uc) VALUES (0.4);   -- stores 0
SELECT (-2.5)::bigint;                    -- -3
```

PostgreSQL rounds half away from zero, silently, and does it **upward in magnitude** —
the one direction §3 forbids. A client that sends `"amount_uc": 2.5` and a server that
passes it through would charge a user three micro-credits for two and a half, and no
constraint, no type and no test of the schema would notice.

Three consequences, and they are the reason the rules above are written the way they are:

1. **The request-edge check in §2.1 is not belt-and-braces. It is the only defence.**
   Nothing downstream can tell `3` that was always `3` from `3` that was `2.5`.
2. **The third `assertUc` boundary cannot catch this one.** By the time a value is read
   back out of a row it is already a well-formed integer. That boundary catches a bad
   migration; it does not catch a bad request.
3. **Every money value bound into a statement must already be a JS integer**, which is
   what `assertUc` on the arguments of `charge()` and `refund()` guarantees. A money
   value that reaches SQL without passing through one of those two functions has skipped
   the only check there is.

`test/harness/schema.test.ts` asserts this behaviour against a real server rather than
describing it, so nobody has to take the paragraph on trust.

### 2.3 Asset amounts are not micro-credits

On-chain amounts (USDG, ETH) are **not** money in this sense and never share a unit with
credits. They are held as **decimal strings of base units** (`"3000"` for 0.003 USDG at
6 decimals; `"1000000000000000"` for 0.001 ETH at 18 decimals) with the decimal count
stored alongside. Never a JS `number`, never a float, never a scaled decimal. The
conversion to micro-credits happens once, at credit time, and the rate used is stored on
the deposit row forever. See [`data-model.md` §9](./data-model.md).

---

## 3. Truncation, stated as a rule a test can check

There are exactly three directions, and which one applies is decided by **who benefits**,
never by what reads nicer.

| Quantity | Direction | Helper | Why |
|---|---|---|---|
| Anything the user pays | **down** (`floor`) | `chargeAmount()` | The user never pays a fraction of a micro-credit they did not use. |
| Anything credited to the user | **up** (`ceil`) | `creditAmount()` | A refund never leaves a fraction behind. A top-up never loses one. |
| Provider cost we record | **up** (`ceil`) | `costAmount()` | Our cost is never understated, so published margin is never overstated. |

```ts
/** What the user pays. Rounds down, always. */
export function chargeAmount(numerator: number, denominator: number): number {
  return Math.floor(numerator / denominator);
}

/** What the user receives. Rounds up, always. */
export function creditAmount(numerator: number, denominator: number): number {
  return Math.ceil(numerator / denominator);
}

/** What we admit a unit cost us. Rounds up, always. */
export function costAmount(numerator: number, denominator: number): number {
  return Math.ceil(numerator / denominator);
}
```

**There is no `roundAmount`.** If someone adds one, that is the bug.

### 3.1 Metering, exactly

A machine's rate is an integer in micro-credits per hour, locked on
`instances.rate_uc_per_hour` when the instance is created and never changed for the life
of that instance. The amount owed after `S` metered seconds is:

```
owed(S) = floor(rate_uc_per_hour × S / 3600)
```

One `floor`, over the whole elapsed time. Worked from the hero receipt on the landing
page: `rtx 4090 · 24 gb` at `$0.21/hr` is `210_000` uc/hr.

```
owed(9)    = floor(210000 × 9    / 3600) =      525 uc = $0.000525
owed(3600) = floor(210000 × 3600 / 3600) =   210000 uc = $0.210000
```

And the `h100 · 1h 12m 04s` line, `$1.80/hr` = `1_800_000` uc/hr, 4324 seconds:

```
owed(4324) = floor(1800000 × 4324 / 3600) = 2162000 uc = $2.162000
```

Both match the published figures. **These three equalities are a required unit test in
compute.** An implementation that disagrees with them quotes a customer a wrong price.

#### The tick rule — cumulative, then difference

A meter charges repeatedly while a machine runs. Flooring each tick separately loses up
to one micro-credit per tick (in the user's favour, so it is *safe*, but it makes the
total disagree with `owed(S)` and breaks the public books' reconciliation). So:

```
tick n covers cumulative seconds S_n
delta_n = owed(S_n) − owed(S_{n−1})        with owed(0) = 0
```

```ts
// camelCase parameters, snake_case fields, per the category rule in §2.1: a parameter
// list never leaves the process, so it has nothing to disagree with. The field these
// numbers come from is `rate_uc_per_hour` and that spelling is the normative one.
export function tickDeltaUc(
  rateUcPerHour: number,
  cumulativeSecondsBefore: number,
  cumulativeSecondsAfter: number,
): number {
  const before = chargeAmount(rateUcPerHour * cumulativeSecondsBefore, 3600);
  const after = chargeAmount(rateUcPerHour * cumulativeSecondsAfter, 3600);
  return after - before;   // always >= 0; seconds never go backwards
}
```

`Σ delta_n = owed(S_total)` exactly, for any tick cadence. **This identity is a required
property test in compute**, fuzzed over random rates and random tick boundaries.

A delta of `0` is legal and common at short cadences. **A zero delta still writes a
tick row, and writes no ledger entry.** See §4.4.

`cumulativeSeconds` is computed as
`floor((through_at − instances.answered_at) / 1000)` in integer milliseconds. The meter
never uses a wall clock difference computed in floating-point seconds.

### 3.2 Outputs, exactly

An output's price is an integer per unit, read from `models.price_uc_per_unit` and
**locked into the quote** before the work starts. The quoted amount is:

```
quote_uc = price_uc_per_unit × unit_count
```

No division, so no truncation. A price change on the model registry never changes a quote
already issued. From the landing page: `picture · wide` is `3_000` uc, `clip` is `40_000`
uc per five seconds, `voice` is priced per hundred words.

For voice, `unit_count = ceil(words / 100)` for `words >= 1` — the unit count rounds
**up** because it is a count of units of work, not a money amount, and a 101-word request
really is two hundred-word units. Say this on the button, so the price shown is the price
charged.

**`words >= 1` is a precondition, not a rounding case.** Zero words gives
`unit_count = 0`, which `openapi.yaml` forbids with `minimum: 1`, so a zero-word
request is refused at the edge as `validation_failed` on `words` rather than quoted as
free. The reference throws for it (`test/harness/money.ts`, `voiceUnitCount`). An empty
prompt is a client bug, and it is reported as one rather than served as a free output.

---

## 4. The chart of accounts and the posting convention

### 4.1 Convention

Every posting has a signed `amount_uc`.

```
positive = debit        negative = credit        Σ per entry = 0
```

| Account | Type | Natural balance | `account_ref` |
|---|---|---|---|
| `user_balance` | liability | credit (negative) | wallet id |
| `revenue` | income | credit (negative) | product line (`machine`, `output`) |
| `provider_cost` | expense | debit (positive) | provider id |
| `provider_payable` | liability | credit (negative) | provider id |
| `deposits_clearing` | asset | debit (positive) | asset (`USDG`, `ETH`) |
| `payouts_clearing` | asset | credit (negative) | asset |
| `promotions` | expense | debit (positive) | campaign id, or `null` |
| `writeoffs` | expense | debit (positive) | reason code |

`balances.balance_uc` is the **positive** number the user sees. The invariant is:

```sql
balances.balance_uc = -SUM(ledger_postings.amount_uc)
  WHERE account = 'user_balance' AND account_ref = <wallet_id>
```

A nightly job asserts this for every wallet. A divergence is a page, not a ticket.

### 4.2 The five shapes, and the sixth

Everything the product does is one of these five, and one more since community hosts:
*Release*, at the end of this section. There is no seventh.

**Charge** — 525 uc for 9 seconds of a machine that cost us 300 uc:

```
user_balance        / wal_x    +525
revenue             / machine  -525
provider_cost       / prv_a    +300
provider_payable    / prv_a    -300
                               ────
                                  0
```

**Refund** (reversing that charge; the provider cost is **not** reversed, we ate it):

```
user_balance        / wal_x    -525
revenue             / machine  +525
                               ────
                                  0
```

**Deposit** — $1.00 of USDG credited:

```
deposits_clearing   / USDG    +1000000
user_balance        / wal_x   -1000000
                              ────────
                                     0
```

**Payout** — $0.40 taken back, 41000 uc of gas, $0.359 arrives:

```
user_balance        / wal_x    +400000      the gross, off the balance
payouts_clearing    / USDG     -359000      the net, which is what leaves
revenue             / payout    -41000      the gas, recovered
                               ────────
                                      0
```

Three legs in **one** entry, not a payout entry and a separate `charge()` for the fee.
The deciding argument was the crash: between two entries there is a moment where the
balance is debited net and the fee is not charged, and that intermediate state looks
consistent to everything that reads it. The same shape of bug turned up three separate
times in one day on this project. One entry, three legs, atomic.

`revenue / payout` is **cost recovery, not margin** — see §4.3, which excludes it for
that reason.

**Grant** — $0.05 of promotional credit (never refundable):

```
promotions          / launch   +50000
user_balance        / wal_x     -50000
                               ───────
                                     0
```

**Release** — $25.00 a community host earned, released onto the host's own balance when
the operator approves its payout (`docs/marketplace.md` §12.4):

```
provider_payable    / prv_h   +25000000     what was owed to the host, settled
user_balance        / wal_h   -25000000     onto the host's own balance
                              ─────────
                                      0
```

The **Deposit** shape with `provider_payable` where `deposits_clearing` stands, and the
first entry that **debits** `provider_payable`: every supplier before a host was paid
off-ledger, by invoice, so that account had only ever accumulated. A release is always
followed, in the same transaction, by an ordinary **Payout** of the same amount, so the
host's balance ends where it began and the money leaves through `payouts_clearing` like
any other. It needs no new kind, direction, reference type or receipt kind:
`kind = 'adjustment'`, `direction = 'credit_user'`, `ref = (adjustment, hpr_…)`, the
payout request. An approval withdrawn before its transfer exists is the release's mirror
— the same two legs reversed, under a receipt subject of its own, `hpx_…` — beside the
payout's ordinary reversal, so what was owed is owed again and the balance is unchanged.

**The refund bound counts a release as money in.** A host that is also a customer keeps
its own deposits refundable: the release adds to what the wallet may take back exactly as
a deposit does, and its payout spends it at once, so the deposit underneath is untouched.

### 4.3 Margin is derivable, which is the point

The public books publish margin publicly. It must come out of the ledger with no second source of
truth, no spreadsheet, and no hand-maintained cost table:

```sql
-- for any window, any product line
SELECT
  -COALESCE(SUM(CASE WHEN account = 'revenue' AND account_ref <> 'payout'
                     THEN amount_uc END), 0) AS collected_uc,
   COALESCE(SUM(CASE WHEN account = 'provider_cost' THEN amount_uc END), 0) AS paid_out_uc,
  -COALESCE(SUM(CASE WHEN account = 'revenue' AND account_ref <> 'payout'
                     THEN amount_uc END), 0)
   - COALESCE(SUM(CASE WHEN account = 'provider_cost' THEN amount_uc END), 0) AS kept_uc
FROM ledger_postings p
JOIN ledger_entries e ON e.id = p.entry_id
WHERE e.occurred_at >= :from AND e.occurred_at < :to;
```

**Why `account_ref <> 'payout'` is in that query.** The gas leg of a payout (§4.2) posts
to `revenue`, and it is not revenue in the sense this page means. We paid the gas; the
user reimbursed it; nothing was kept. Counting it would add the whole of every payout's
gas to the `KEPT` figure on a public page, and the matching expense is not in this ledger
to cancel it — the gas leaves as the chain's native token, not as micro-credits.

That is conservative in the one direction that matters: when the quote is higher than the
gas actually spent, the difference really is ours and this query does not claim it.
Overstating what we keep on a page that says *"the margin is on the page"* is the failure
worth avoiding; understating it is not.

Those three numbers are the three on the landing page (`LAST 24H`, `PAID OUT`, `KEPT`).
They come from here and nowhere else.

**Per-unit margin** is `receipts.amount_uc − receipts.provider_cost_uc` on any single
receipt. The outputs module's model registry and compute's catalog must therefore always supply a provider
cost, even when it is an estimate; an estimate recorded with
`provider_cost_entries.basis = 'estimated'` is honest, a zero is not.

### 4.4 Entries are not written for zero

A charge of `0` uc writes **no `ledger_entries` row and no postings**. It is not a
money event. It does write whatever domain row records that the work happened (a
`metering_ticks` row with `amount_uc = 0`, an `outputs` row with `charged_uc = 0`), and it
does produce a receipt line so the user can see a free thing happened.

The reason is the public books: a million zero entries per day would make
`ledger_entries` a meter log rather than a ledger, and would make the reconciliation job
unusable. The counter-rule: **a non-zero amount always writes an entry, however small.
One micro-credit gets a row.**

---

## 5. Transactions

Every call to `charge()` or `refund()` runs inside exactly one database transaction, and
that transaction contains **all** of:

1. the idempotency record,
2. the `ledger_entries` row,
3. every `ledger_postings` row,
4. the `provider_cost_entries` row, when there is a provider cost,
5. the `balances` update,
6. the `api_key_daily_spend` update, when an API key was used,
7. the receipt create-or-append,
8. the outbox row for the event.

If any of those fails, none of them happened. **There is no "write the entry then update
the balance" anywhere in this product.**

### 5.1 Isolation and locking

| Requirement | Why |
|---|---|
| Serialisable, or repeatable-read plus `SELECT ... FOR UPDATE` on the `balances` row | Two concurrent charges must not both read the same balance and both succeed. |
| `balances` row locked **first**, before any read of `api_key_daily_spend` | A fixed lock order. Charges and payouts take the same locks in the same order, so there is no deadlock cycle. |
| Lock order, fixed and global: `balances` → `api_key_daily_spend` → `holds` → everything else | One order, stated once, so every caller takes the same locks in the same sequence. |
| Retry on serialisation failure, up to 3 times, with jitter | Under the property test's concurrency this will happen. A retry is safe because the idempotency key makes the whole call replay-safe. |

### 5.2 The storage engine — PostgreSQL, frozen

**PostgreSQL 16 or later, in every environment, including tests.** Not SQLite in
development with PostgreSQL in production.

The four requirements this had to meet:

| Requirement | Why it is not negotiable |
|---|---|
| 64-bit signed integers with no silent coercion to a float | §2. A `bigint` that quietly becomes a double is the failure this whole document exists to prevent. |
| `SERIALIZABLE`, or `REPEATABLE READ` plus `SELECT … FOR UPDATE` | §5.1. Two concurrent charges must not both read the same balance and both succeed. |
| `CHECK` constraints enforced, not advisory | `balances_nonneg`, `ins_never_answered_never_charged` and `out_failed_is_free` carry product promises. An advisory constraint carries nothing. |
| A unique index that rejects a duplicate insert under real concurrency | `deposits_log`, `metering_ticks_seq`, `instances_one_running` and `idempotency_unique` are the replay and race guards. |

**Why one engine and not two.** Two engines means two dialects, two sets of `CHECK`
semantics, two isolation models, and a class of bug that only appears in production, on
the money path. The ledger's property test throws thousands of concurrent interleaved
operations at the ledger, and that test is worth nothing if it runs against an engine
production does not use. The cost is that a test run needs a database, which is one
container.

**What this does not change.** Nothing in `test/harness/**` touches a database: the fake
provider, the chain stub, the event bus and the money reference are all in memory. Only
the ledger's own tests, the public books' aggregations, and the end-to-end run need
PostgreSQL.

**Two consequences:**

1. `scripts/reconcile.sql` (see §11.1) is written in PostgreSQL, because a
   reconciliation query cannot be engine-neutral.
2. The environment needs `DATABASE_URL`.

---

## 6. Idempotency

### 6.1 The contract

- An endpoint requires an `Idempotency-Key` header when a repeat of it could move money
  twice or create a second billable thing — eleven of the sixteen mutating operations.
  Missing → `idempotency_key_required`. The five exceptions and why they are exceptions
  are in [`errors.md` §5](./errors.md); the contract is authoritative and
  `test/harness/conformance.ts` asserts the exact set.
- Keys are scoped to `(wallet_id, method, path)`. The same key on a different route is a
  different key. An x402 caller with no wallet is scoped by payer address.
- Keys are stored with a digest of the **canonical request**: method, path, sorted query,
  and the body with keys sorted and insignificant whitespace removed, SHA-256.
- Retention: **7 days.** A replay after 7 days is treated as a new request, which is why
  the window is documented rather than guessed at.

### 6.2 The three outcomes

| Situation | Outcome |
|---|---|
| Key unseen | Insert `idempotency_keys` with `state = 'in_flight'` **in the same transaction that does the work**. On commit, update to `completed` with the stored response. |
| Key seen, same digest, `state = 'completed'` | Return the stored status, body and selected headers **byte-for-byte**, plus `Idempotent-Replay: true`. No work is redone. No new entry. |
| Key seen, same digest, `state = 'in_flight'` | `409 idempotency_request_in_flight`, `Retry-After: 2`. |
| Key seen, **different** digest | `409 idempotency_key_reuse`. The stored response is **not** returned. |

### 6.3 Replays of errors are replayed too

If the first attempt returned `402 insufficient_balance`, the replay returns `402
insufficient_balance`, identically. This is the part people get wrong. "Replays return the
first result byte-for-byte" has no exception for unhappy results.

The one exception, stated so it is not discovered by accident: a response with status
`>= 500` is **not** stored. A 500 is not a result, it is an absence of one, and a client
retrying after a 500 must get a real attempt. `503` and `429` are likewise not stored.

### 6.4 Byte-for-byte, defined

The stored response is the exact serialised body. On replay the server writes those bytes
out unchanged — it does not re-serialise an object. Consequences worth stating:

- `request_id` inside a replayed error body is the **original** request's id. The
  `X-Request-Id` **header** is the current request's. Both are correct; they differ on
  purpose, and the dashboard and the agent layer must not assert they match.
- Timestamps in a replayed body are the original ones.
- Headers replayed: `Content-Type`, `Location`, `ETag`. Headers not replayed:
  `X-Request-Id`, `Date`, rate-limit headers.

### 6.5 Keys the callers must use

Idempotency only helps if the key is derived from the work, not generated per attempt.
Fixed here so every caller uses the same scheme:

| Caller | Key |
|---|---|
| Compute, meter tick | `meter:<instance_id>:<tick_seq>` |
| Compute, final tick at stop | `meter:<instance_id>:final` |
| The outputs module, output charge | `output:<output_id>` |
| The outputs module, automatic refund | `output-refund:<output_id>` |
| Payments, deposit credit | `deposit:<chain_id>:<tx_hash>:<log_index>` |
| Payments, x402 credit | `x402:<payer>:<nonce>` |
| Payments, payout debit | `payout:<payout_id>` |
| The dashboard and the agent layer (client-originated) | A client-chosen key, echoed in the response. |

Note the deposit key: keyed on the **log**, not the transaction, so two transfers in one
transaction credit twice and one transfer retried credits once. This is the key that
makes "a double-spent authorisation credits exactly once" true.

---

## 7. `charge()`

```ts
export type ChargeKind =
  | 'machine_meter'
  | 'output'
  | 'adjustment';

/**
 * Stored verbatim in `ledger_entries.cost_basis` (jsonb) and hashed into the receipt
 * leaf, so these keys are **data, not identifiers**, and the spelling is snake_case like
 * every other field that crosses a boundary.
 *
 * A decimal in the rate must be refused at the request edge, which is the only defence
 * there is (§2.2): a jsonb column keeps it as a float, and the public books recompute
 * charges from this value. `isQuantityField` covers the camelCase spelling of these
 * keys as well, so the edge check cannot be defeated by a rename.
 */
export type CostBasis =
  | { unit: 'second'; rate_uc_per_hour: number; seconds_from: number; seconds_to: number }
  | { unit: 'output'; price_uc_per_unit: number; unit_count: number }
  | { unit: 'none' };

export type ChargeRequest = {
  /** Required. See §6.5 for the key each caller must use. */
  idempotencyKey: string;
  walletId: string;
  /** The key that authorised this spend, or null for a session-authenticated call. */
  apiKeyId: string | null;
  kind: ChargeKind;
  /** Integer micro-credits, >= 0, already truncated by the caller with chargeAmount(). */
  amountUc: number;
  /** Integer micro-credits, >= 0, already truncated by the caller with costAmount(). */
  providerCostUc: number;
  /** Required when providerCostUc > 0. */
  providerId: string | null;
  /** How amountUc was derived. Stored for the receipt and for the public books. */
  costBasis: CostBasis;
  /** Whether providerCostUc is a measured figure or a registry estimate. */
  providerCostBasis: 'actual' | 'estimated';
  /** What this charge is for. Drives the receipt line. */
  ref: { type: 'instance' | 'output' | 'adjustment'; id: string };
  /**
   * Plain language for the receipt's `what`, exactly as the public meter prints it:
   * `rtx 4090 · 9s`, `picture · wide`. Format fixed in `data-model.md` §7.1. The caller
   * supplies it because only the caller knows it, and `charge()` is the only thing that
   * writes a receipt.
   */
  receiptWhat: string;
  /** The period the receipt line covers. For an output, requested-to-completed. */
  receiptWindow: { from: string; to: string };
  /** Product line for the revenue posting. */
  productLine: 'machine' | 'output';
  /** Where the money comes from. 'booking' is reserved for bookings and rejected until then. */
  source: 'balance' | 'x402' | 'booking';
  /** Reserved for bookings. Must be null until bookings exist. */
  bookingId: string | null;
  /** RFC3339 with milliseconds. Decides the receipt's hour bucket. Caller-supplied so a
   *  late-delivered provider stop does not land in the wrong hour. */
  occurredAt: string;
};

export type ChargeResult = {
  /** Null when amountUc was 0 — no entry is written for zero. See §4.4. */
  entryId: string | null;
  receiptId: string;
  chargedUc: number;
  balanceAfterUc: number;
  availableAfterUc: number;
  /** True when this was a replay. The rest of the fields are the original values. */
  replay: boolean;
};
```

### 7.1 Order of operations, normative

Inside one transaction, in this order. The order is the contract, because it is what makes
`spend_cap_exceeded` and `insufficient_balance` cost nothing.

1. `assertUc(amountUc)`, `assertUc(providerCostUc)`; reject negatives with
   `validation_failed`. Reject `source === 'booking'` with `not_implemented` until bookings.
   Reject `providerCostUc > 0 && providerId === null` with `validation_failed`.
2. Look up the idempotency key. Handle the three outcomes in §6.2. If `completed`,
   return the stored result and stop.
3. Insert the idempotency record as `in_flight`. A unique-violation here means a
   concurrent first attempt: return `idempotency_request_in_flight`.
4. `SELECT ... FOR UPDATE` the `balances` row for `walletId`. Create it at zero if absent.
5. If the wallet is `frozen` → `wallet_frozen`. If `sanctioned` → `wallet_sanctioned`.
6. If `amountUc === 0`: skip to step 11. No entry, no postings, no balance change, no
   spend recorded against the cap.
7. If `apiKeyId` is set: lock and read `api_key_daily_spend` for
   `(apiKeyId, utc_date_of(occurredAt))`. If the key is disabled → `api_key_disabled`.
   If `spent_uc + amountUc > daily_cap_uc` → **`spend_cap_exceeded`**, with
   `remaining_uc = daily_cap_uc − spent_uc` in `details`. Roll back. Nothing is charged.
8. If `source === 'balance'` and `amountUc > balance_uc − held_uc` →
   **`insufficient_balance`**. Roll back. Nothing is charged.
9. Write the entry and its postings per §4.2, the `provider_cost_entries` row when
   `providerCostUc > 0`, and decrement `balances.balance_uc` by `amountUc`. Decrement
   `balances.refundable_uc` by `min(amountUc, refundable_uc)` — granted credit is spent
   last, so the refundable portion survives as long as possible, in the user's favour.
10. Increment `api_key_daily_spend.spent_uc` by `amountUc`.
11. Create or append the receipt for `(ref, hour_of(occurredAt))`. See §8.
12. Insert the outbox rows: `ledger.charged` (skipped when `amountUc === 0`),
    `balance.changed`, and `balance.low` or `balance.exhausted` if the thresholds in §10
    are crossed.
13. Mark the idempotency record `completed` with the serialised response.
14. Commit.

### 7.2 What `charge()` does not do

- It does not decide a price. Callers arrive with an integer.
- It does not call a provider, an RPC, an HTTP endpoint or a clock. `occurredAt` is an
  argument. This is what makes it testable and what makes the transaction short.
- It does not screen content, check rate limits or enforce the instance limit. Those are
  safety's and compute's, before the call.
- It does not retry. The caller retries with the same key.

---

### 7.3 The two sequences callers must follow

`charge()` is precise about what happens inside it. The order **around** it matters just
as much, and these two sequences are the ones every money path uses. They are normative.

#### An output — the outputs module

```
1  Validate against the model registry. Reject before anything else.
2  Screen the prompt (safety). Rejected -> prompt_rejected, nothing spent.
3  quote_uc = price_uc_per_unit * unit_count.
4  INSERT the `outputs` row with state 'quoted', quoted_uc set, charged_uc 0.
   This is before the charge, because the charge's idempotency key is
   `output:<output_id>` and the id has to exist to be in the key.
5  charge({ idempotencyKey: `output:${outputId}`, amountUc: quote_uc, ... }).
   Refused by the cap or the balance -> 402, and the `outputs` row is rolled back
   with it. There is no orphaned 'quoted' row for a charge that never happened.
6  UPDATE the row to 'queued', charged_uc = quote_uc, and run the provider.
7  Screen the result. Rejected -> refund(kind 'output_blocked'), state 'blocked', 451.
8  Provider failed -> refund(kind 'output_failed'), state 'failed', 502.
9  Store the bytes, state 'ready', expires_at = created_at + 24h, emit `output.ready`.
```

Steps 7 and 8 are **not** conditional on anything. There is no code path from a
`failed` or `blocked` output to an unrefunded charge, and
`outputs.out_failed_is_free` in `data-model.md` §6.2 refuses the row if one is
attempted.

#### A meter tick — compute

```
1  Read the instance. is_final set, or state not 'running' -> exit the loop. Do not
   charge.
2  answered_at is null -> exit. A machine that never answered has no meter.
3  cumulative = meteredSeconds(answered_at, through_at).
4  delta = tickDeltaUc(rate_uc_per_hour, instance.metered_seconds, cumulative).
5  In one transaction: INSERT the tick at tick_seq = last_tick_seq + 1 (a unique
   violation here means a concurrent or duplicated tick — swallow it and exit), and
   UPDATE the instance's metered_seconds, last_tick_seq and last_tick_at.
6  delta is 0 -> stop here. No entry, per §4.4.
7  charge({ idempotencyKey: `meter:${instanceId}:${tickSeq}`, amountUc: delta, ... }).
8  On the final tick, set is_final and stopped_at in the same transaction as the
   tick, and emit `meter.stopped`.
```

Step 5 before step 7 is deliberate: the tick row is the idempotency anchor, so a crash
between the two leaves a tick with `ledger_entry_id` null and `amount_uc` recorded, which
the sweeper resolves by calling `charge()` with the same key. The reverse order would
leave a charge with no tick, which nothing can find.

## 8. Receipts

A **receipt** is the user-visible line on the landing page's public meter and in the dashboard. A
**ledger entry** is the money movement. They are not one-to-one, and conflating them is
the mistake this section exists to prevent.

| | Ledger entry | Receipt |
|---|---|---|
| Granularity | One per money movement | One per billable thing, per UTC hour |
| Count for a 9-second machine | 1 | 1 |
| Count for a 30-hour machine metered every 10 s | ~10,800 | 30 |
| Count for one output | 1 (2 if refunded) | 1 |
| Sealed on chain | no | yes, via its hour's Merkle root |

### 8.1 The hour-bucket rule

`receipts` are keyed `(ref_type, ref_id, hour)` where `hour` is the UTC hour of
`occurredAt`, formatted `YYYY-MM-DDTHH`.

A receipt is `open` while more can be added to it. It becomes `final` at the **earlier**
of its hour ending or its subject ending (instance stopped, output resolved). A `final`
receipt is immutable, gets its `leaf_hash`, and is eligible for the next hourly seal.

**This is why a 30-hour machine produces 30 receipts.** The alternative — one receipt per
instance — leaves a receipt open across many hourly seals, which means a long-running
machine's charges are unsealed and unverifiable until it stops. "Every hour those lines
are sealed" has to be true for every line, including the ones still accruing.

The dashboard and the public meter group receipts by `ref_id` for display, which is how the landing
page's single `h100 · 1h 12m 04s` line is rendered from however many receipts back it.

### 8.2 Required invariant

```
receipts.amount_uc        = Σ amount_uc of the entries attached to that receipt
receipts.provider_cost_uc = Σ provider cost of those same entries
```

A refund attaches to **its own** receipt (kind `refund`), never by mutating the original.
A `final` receipt is never edited. This is what makes a seal mean something.

---

## 9. `refund()`

`refund()` **credits micro-credits back to a wallet balance.** It reverses a charge.

**It is not a withdrawal.** Taking money off the platform and back on chain is a
**payout**: the `/v1/payouts` resource, a *debit* of the balance, handled by payments.
The two move money in opposite directions, so they have different names here and the API
uses `payouts`.

```ts
export type RefundKind =
  | 'output_failed'            // provider broke it
  | 'output_blocked'           // screening rejected the result
  | 'instance_dropped'         // provider killed a running machine
  | 'meter_correction'         // a late or duplicate provider stop over-metered
  | 'payment_reversal'         // a deposit reorged out
  | 'goodwill';                // a human decided; requires an actor in metadata

export type RefundRequest = {
  idempotencyKey: string;
  walletId: string;
  kind: RefundKind;
  /** Integer micro-credits, > 0. Truncated with creditAmount() if it was divided. */
  amountUc: number;
  /** The entry being reversed. Required for every kind except 'goodwill'. */
  chargeEntryId: string | null;
  /** Almost always 0: a provider that broke an output still bills us. Non-zero only
   *  when the provider credited us back, and then it must be evidenced. */
  providerCostReversalUc: number;
  ref: { type: 'instance' | 'output' | 'deposit' | 'adjustment'; id: string };
  receiptWhat: string;
  receiptWindow: { from: string; to: string };
  productLine: 'machine' | 'output';
  /** Required when kind is 'goodwill'. Who decided, and why. */
  actor: { type: 'operator' | 'system'; id: string; reason: string } | null;
  occurredAt: string;
};

export type RefundResult = {
  entryId: string;
  receiptId: string;
  refundedUc: number;
  balanceAfterUc: number;
  replay: boolean;
};
```

### 9.1 Order of operations, normative

1. Validate as in §7.1 step 1. Reject `amountUc <= 0` — a zero refund is a caller bug,
   not a no-op.
2. Idempotency, as §6.2.
3. `SELECT ... FOR UPDATE` the `balances` row.
4. If `chargeEntryId` is set:
   - the entry must exist, belong to `walletId`, and be a charge;
   - `Σ` of refunds already against it, plus `amountUc`, must not exceed its `amount_uc`.
     Over-refunding is `validation_failed` with `{ "already_refunded_uc": n,
     "charge_uc": m }`. **There is no path to refunding more than was charged.**
5. Write the entry and postings per §4.2 (Refund). Credit
   `balances.balance_uc += amountUc`.
6. `balances.refundable_uc += amountUc`, capped so it never exceeds `balance_uc`. A
   refund of a charge that was paid for with granted credit restores refundable balance
   only up to what was actually deposited — the cap is what enforces that without
   tracking lots.
7. **Do not** decrement `api_key_daily_spend`. A refund does not give budget back. If it
   did, a key with a $1 cap could spend $5 by failing four outputs. State this to the
   user in the cap's documentation; it is a deliberate, conservative choice.
8. Create the refund receipt (`kind = 'refund'`, its own row, §8.2).
9. Outbox: `ledger.refunded`, `balance.changed`.
10. Mark idempotency `completed`. Commit.

### 9.2 Refunds never reverse the provider cost by default

`providerCostReversalUc` defaults to `0` because a provider that failed an output still
charges us for the attempt. So a refunded output has **negative margin** on the public
books. That is correct. The public books publish it. Hiding it would mean the margin number is not
the margin number.

---

## 10. Holds

A hold reserves balance. **A hold is not a money movement** — it writes no entry and no
posting, which is why it does not violate rule 6.

```
available_uc = balance_uc − held_uc
```

| Operation | Effect |
|---|---|
| `hold({ walletId, amountUc, ref, expiresAt, idempotencyKey })` | `held_uc += amountUc` if `available_uc >= amountUc`, else `insufficient_balance`. |
| `releaseHold({ holdId })` | `held_uc -= amountUc`. Idempotent. |

Holds exist for one reason: a machine must not start unless there is enough balance to run
it for a useful minimum, and that balance must not be spendable elsewhere while it runs.

**Frozen policy for compute:** on `POST /v1/instances`, place a hold of
`max(60_000, owed(600))` — the greater of $0.06 and ten minutes at the locked rate.
Release it on the first successful tick. An expired hold is swept by a job; a swept hold
on a running instance is a bug and raises an alert.

A hold is never charged. Metering charges against the balance in the ordinary way; the
hold only stops that balance being paid out or spent on a second thing in the meantime.

### 10.1 Low-balance thresholds

Fixed here because more than one module needs the same number:

| Threshold | Value | Event |
|---|---|---|
| Warn | `available_uc < owed(600)` for the running instance's rate — ten minutes left | `balance.low` |
| Stop | `available_uc <= 0` | `balance.exhausted`, and compute stops the instance cleanly |

`balance.low` fires **once** per instance per crossing, not per tick. The ledger records the last
threshold state on the instance so a balance hovering at the line does not emit a
thousand events.

---

## 11. The invariants, as the property test must assert them

The ledger's hard requirement is a property test throwing thousands of concurrent interleaved
charges, refunds, holds, deposits and payouts at the ledger. These are the assertions it
must make. Each one is a separate named assertion so a failure says which rule broke.

| # | Invariant |
|---|---|
| I1 | `balance_uc >= 0` for every wallet, at every observable moment. |
| I2 | `held_uc >= 0` and `held_uc <= balance_uc` for every wallet. |
| I3 | `refundable_uc >= 0` and `refundable_uc <= balance_uc` for every wallet. |
| I4 | `Σ amount_uc = 0` over the postings of every entry. |
| I5 | `balance_uc = -Σ(user_balance postings)` for every wallet. |
| I6 | Σ of all deposits − Σ of all charges + Σ of all refunds − Σ of all payouts + Σ of all grants = Σ of all balances. No value is created and none is destroyed. |
| I7 | Every charge entry with `provider_cost_uc > 0` has exactly one `provider_cost_entries` row. |
| I8 | Replaying any committed request with its original key returns an identical status and body. |
| I9 | No key is ever charged past `daily_cap_uc` within one UTC day, under any interleaving. |
| I10 | Σ refunds against any charge ≤ that charge's `amount_uc`. |
| I11 | `receipts.amount_uc` = Σ of its entries' amounts, for every receipt. |
| I12 | `Σ tickDeltaUc(...)` over any tick sequence = `owed(total_seconds)`. |
| I13 | No instance with `answered_at IS NULL` has any ledger entry. |
| I14 | Every money column in every row read back is an integer. |
| I15 | A community host's share of a charge never exceeds the charge. |
| I16 | A rental's accrued host share is exactly `ceil(earning_base_uc × share_bps / 10000)`: the share of its deposit-funded charge, rounded once. |
| I17 | No community-hosted second is billed that the platform did not confirm: `metered_seconds ≤ floor((last_good_at − answered_at − unconfirmed_ms) / 1000)`, and zero before the first good heartbeat. |
| I18 | Every approved, paid or withdrawn host payout request has a release of exactly its amount. |

I6 and I9 are the two that find real bugs. I13 is the promise that a machine that never
answered is never charged. I15–I18
are the community hosts' (`docs/marketplace.md` §12.6), and all four are in
`scripts/reconcile.sql`.

### 11.1 Reconciliation — who runs it, and what it checks

Nine of the fourteen invariants are checkable against a live database with nothing but
SQL. A property test proves the ledger is right under the interleavings it happened to
try; reconciliation proves it is still right after everything that actually happened. The
second one is the one that catches a bad migration, a backfill somebody ran by hand, and
a crash between two writes.

**`scripts/reconcile.sql` ships with this spec.** It is read-only, it is PostgreSQL, and
it returns one row per divergence with the invariant's number, the subject, and the two
figures that disagree. An empty result is a clean run. It is written as queries rather
than as code so that it can be run by hand or by a job, without deploying anything.

**Who runs what:**

| Scope | Owner | Frequency |
|---|---|---|
| Ledger-internal: I2, I4, I5, I6, I7, I10, I11, I12, I14, and the holds sum | **The ledger.** It owns the tables and it is the only thing that writes them. | Hourly in production, and in CI after the property test. |
| Dashboard against ledger: every figure the public books publish, recomputed from `ledger_postings` | **The public books.** The queries they compare against are in §4.3. | Nightly, and on every cache rebuild. |
| Provider invoices against `provider_cost_entries` | **Payments**, once invoices exist. Writes an `adjustment` entry, never an edit. | Monthly. |

**On any divergence**, down to one micro-credit: open an `incidents` row of kind
`ledger_divergence`, severity `critical`, with the offending rows in `detail`. Do not
attempt a repair. A reconciliation job that fixes what it finds destroys the evidence of
how it broke, and a ledger that silently heals is a ledger nobody can audit. **The
correction is a new `adjustment` entry through `charge()` or `refund()`, decided by a
human.**

**I12, the tick identity, is the one to watch.** Flooring each tick independently is
*safe* — it favours the user — so no balance goes wrong and no test fails, and the only
symptom is that the public books' totals drift a few micro-credits from the ledger a month later. The
check is in `scripts/reconcile.sql` as `invariant_12_tick_sum`, and it compares
`Σ metering_ticks.amount_uc` against `floor(rate × metered_seconds / 3600)` per instance.
It costs one query and it is the only thing that catches the mistake.

---

## 12. Display formatting — outside the ledger, deliberately

The ledger returns integers. Formatting happens in the dashboard and the landing site, in
a shared helper that
lives **outside** the money directories so the float ban is not weakened by it.

```ts
/** 2162000 -> "$2.1620". Never used to compute anything. */
export function formatUc(uc: number, dp: 0 | 1 | 2 | 3 | 4 | 5 | 6 = 4): string {
  const sign = uc < 0 ? '-' : '';
  const abs = Math.abs(uc);
  const whole = Math.floor(abs / 1_000_000);
  const frac = String(abs % 1_000_000).padStart(6, '0').slice(0, dp);
  return `${sign}$${whole.toLocaleString('en-US')}${dp ? '.' + frac : ''}`;
}
```

String slicing, not division. **Display truncates too** — a balance of 1,999,999 uc shows
as `$1.9999`, never `$2.00`. A display must never show a user more money than they have.

`dp` is `0` to `6`, and the reference in `test/harness/money.ts` implements the full
range. The page needs `0` for `$5`, `2` for a rate, `3` for a per-picture price and `4`
for a charge. The harness README publishes the function as a copyable snippet that
`money.test.ts` extracts and runs against the original.

---

## 13. Reserved for bookings — do not implement, do not remove

The booking market is not built yet. Three hooks exist from the first migration so that
bookings need no breaking change, and all three are inert until then:

1. `ledger_entries.source` accepts `'booking'`. `charge()` rejects it with
   `not_implemented` until bookings ship.
2. `instances.booking_id` and `metering_ticks.booking_id` are nullable foreign keys to a
   `bookings` table created empty in the first migration.
3. `instances.rate_uc_per_hour` is already a per-instance locked rate, not a lookup
   through to the class. A booked instance locks the booking's rate instead of the
   catalog's, and nothing else changes.

The economic consequence bookings must preserve: hours metered against a booking **burn the staked $WATT behind them** and do **not** debit
`user_balance`. So a booked charge posts `revenue` against `bookings_deferred` rather
than `user_balance`, and the deferred account was funded when the booking was sold. The
chart of accounts in §4.1 gains one account at that point and no existing posting shape
changes.
