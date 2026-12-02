# `test/harness`

Nothing in here touches a network, a credential or real money, so every module can be
tested in isolation.

| Module | What it is for |
|---|---|
| `money.ts` | The truncation rules from [`spec/ledger.md`](../../spec/ledger.md) §2–§3, as executable spec. Not a ledger: no balance, no database. |
| `merkle.ts` | The receipt leaf hash and the hourly tree from [`spec/data-model.md`](../../spec/data-model.md) §7, re-exported from `src/receipts`. The seal writer and `scripts/verify-receipt.ts` share it. |
| `receipt.ts` | The receipt line's `what` string, which is inside that hash. One definition, because two renderers that disagree produce two leaf hashes for one charge. |
| `provider.ts` | `FakeComputeProvider` and `FakeModelProvider`, with scripted failure modes. |
| `chain.ts` | `ChainStub`: EIP-3009 authorisations, blocks, confirmation depth, reorgs, seal writes. |
| `events.ts` | The bus and envelope from [`spec/events.md`](../../spec/events.md), with a recorder and `expectEvent`. |
| `catalog.ts` | The seed catalog, carrying the figures published on the landing page. Throws on import when `WATT_ENV` is production or staging; see below. |
| `clock.ts` | A clock you control. Money code never reads the wall clock inside a transaction, so pass this instead of `Date.now`. |
| `contract.ts` | `spec/openapi.yaml` loaded as data: operations, schemas, and path matching. No YAML parser: `@redocly/cli` is already a dependency for the lint and can emit JSON. |
| `jsonschema.ts` | A JSON Schema validator scoped to what the contract uses. An unknown keyword throws rather than passing. |
| `mock.ts` | A contract mock server, generated from the contract, for building a client without the real API. |
| `conformance.ts` | Point it at any server claiming to implement the contract; it reports where they disagree. |
| `site.ts` | The landing page's figures. Prices against the catalog, from the rendered DOM; operating figures against what has actually happened, from the shipped source. |
| `ids.ts` | Prefixed ULIDs, deterministic by default so a failing test prints the same ids every run. |

## The seed catalog is placeholder data, and that is enforced

Every provider cost in `fixtures/catalog.json` is a placeholder. The public books publish
margin on a page whose claim is that the numbers are checkable, so this data must never
reach a real deployment. It is locked in three places:

| Lock | What it does |
|---|---|
| `scripts/guard-placeholder.ts --release` | Exits non-zero while the costs are synthetic. CI's `release-gate` job runs it, and any deploy workflow must depend on that job. |
| `test/harness/catalog.ts` | Throws at import when `WATT_ENV` is `production`, `prod` or `staging`. |
| `scripts/seed-dev.ts` | Refuses to emit SQL in those environments, and puts the warning inside the SQL it does emit, so it survives being piped to a file. |

The guard measures the data, not the `_placeholder` flag. Deleting that block does not
silence it; `test/harness/placeholder.test.ts` checks both that removing the flag changes
nothing and that giving the classes plausibly varying costs makes the guard pass.

`machine_offers.available_count` is placeholder data too. A deployment's catalog sync
replaces it.

### A specimen is not a record

An illustrative specimen of a product artifact is fine; a fabricated record presented as
something that happened is not. A specimen receipt may show a truncated hash as
typography. It may not link, and it may not carry a tick implying a verification that
never ran.

The fixture carries the specimens a page may render, named so they cannot be mistaken for
records:

| Block | What it is |
|---|---|
| `specimen_receipt` | The hero receipt's fields. Every value prefixed `specimen_`, the proof hash truncated on purpose. |
| `specimen_meter_seal` | A truncated root, for the public meter's `SEAL` column. |
| `specimen_buybacks` | Deliberately empty until the token is live. There is no honest specimen of a financial record: a row with a truncated hash still asserts a purchase happened. |

Every block leads with the same sentence, `NOT A RECORD.` The guard fails, always and not
only on release, when a full-length hash or address appears outside a `specimen_` key: a
truncated hash is typography, and a full one looks resolvable. A test injects a
`buyback_tx_hash` and asserts the guard catches it.

## `#harness/*`

```ts
import { testClock, EventBus, catalog, owed } from '#harness/index';
import { assertIntegerFields } from '#harness/money';
```

The `imports` map in `package.json` makes these resolve. Use the extensionless form:
`#harness/money.ts` resolves at runtime too, but a `.ts` extension on a non-relative
specifier fails `tsc` with TS2877.

`environment.test.ts` extracts every `#harness/…` specifier this documentation shows,
resolves each one, and imports two of them, in the same way that `money.test.ts` extracts
and runs the `formatUc` snippet below.

## What a check needs from the machine it runs on

Three things in this directory come from outside npm. A missing one is a skip on a
developer's machine and a failure in CI (`environment.ts`), because a gate that silently
cannot run reports success:

| Needs | Used by | In CI | Without it |
| --- | --- | --- | --- |
| a browser | `check-site.ts`, `site.test.ts` | `playwright` pinned exactly, browser installed and cached in both `checks` and `release-gate` | exit 2 and a skip locally; exit 1 and a failed suite in CI |
| `psql` + `DATABASE_URL` | `check-schema.ts`, `schema.test.ts` | `postgres:16` service, client preinstalled on the runner | the same |
| `git` | `environment.test.ts` | always present on the runner | the test throws, which fails anywhere |

Install the browser once with `npx playwright install --with-deps chromium`.

`pg` is a pinned runtime dependency (`8.23.1`). `schema.test.ts` checks the two things
the money path needs from a driver: a `bigint` comes back as a string (`9007199254740993`
survives; as a JS number the last digit is lost), and the engine rounds `2.5` into a
`bigint` through this driver exactly as it does through `psql`, which is why the only
defence is the check at the request edge.

`environment.test.ts` reads the sources and the workflow to check that the list above is
complete: every binary the harness runs must be `node`, something `npm ci` installs, or
named above, and every job that runs the page gate must install both dependencies and a
browser.

## Use it like this

```ts
import {
  testClock, FakeComputeProvider, ChainStub, EventBus,
  catalog, machineClass, owed, tickDeltaUc,
} from '#harness/index';

const clock = testClock();
const provider = new FakeComputeProvider({ clock }).script(
  { kind: 'never_answers' },   // first machine is allocated and never comes up
  { kind: 'answers' },         // the retry works
);
```

## The failure modes

| Behaviour | What it lets you test |
|---|---|
| `never_answers` | A machine that never answers is never charged. The hardest case to arrange against a real provider and the one with a product promise attached. |
| `drops_after` | A provider killing a running machine. |
| `wrong_size` | Delivered less memory than advertised; the full rental is refunded. |
| `start_throws` / `unavailable` | A dead provider must surface as `provider_unavailable`, not a 500. |
| `reportLateStop()` | A provider reporting a stop ten minutes late. The meter must bill to the reported time. |
| Calling `stop()` twice | A doubled stop must not extend the meter by one micro-credit. |
| `ChainStub.reorg()` | A credited deposit falling out of the canonical chain, including the case where the balance has already been spent. |
| `FakeModelProvider` returning `providerCostUc` on a failure | A refunded output has negative margin, and the public books publish that. |

## The tests in here are contract tests

They fail when a document and an implementation disagree:

| File | What it keeps true |
|---|---|
| `money.test.ts` | The arithmetic in `spec/ledger.md` §3 and the figures printed on the landing page. |
| `provider.test.ts` | The meter starts at the answer; a doubled or late stop cannot extend it; `watt/auto` picks the cheapest that fits. |
| `chain.test.ts` | Replay protection, confirmation depth at 12, reorgs, and the Merkle rules, including why an odd node is promoted rather than duplicated. |
| `events.test.ts` | A fixture payload for every one of the 21 event names, asserted to carry the fields `spec/events.md` documents. |
| `contract.test.ts` | Cross-document consistency: every code the API names exists in `errors.md`, every event name matches the bus, and no money field anywhere is a float. |
| `guards.test.ts` | The money guard itself. |
| `verifier.test.ts` | `scripts/verify-receipt.ts`, run as a separate process against a real sealed hour. A one-micro-credit lie fails. |

Run them with `npm test`, or one file with `node --test test/harness/money.test.ts`.

## The conformance suite

`runConformance` checks a server against the contract:

```ts
import { runConformance, formatReport } from '#harness/index';

const report = await runConformance({
  baseUrl: 'http://127.0.0.1:8787',
  sessionToken,
  apiKey,
  allowMutations: true,   // off by default, so this cannot spend money by accident
});
assert.deepEqual(report.failures, [], formatReport(report));
```

### The product promises

Three claims on the website are checked against the running server, and a broken one is a
failure:

| Promise | How it is checked |
|---|---|
| **A non-integer in a money field is refused, never rounded** | Mandatory, always run. The suite walks the contract for every quantity-named field any request body accepts, POSTs `2.5` into each, and requires the documented refusal. A `bigint` column does not refuse a decimal (PostgreSQL rounds `2.5` to `3`, silently), so the request edge is the only defence. |
| **A machine that never answered was charged nothing** | Pass `scenarios.neverStartedInstanceId`. The suite reads the instance and requires `answered_at` null with `charged_uc` and `metered_seconds` both zero. |
| **A failed output left the user whole** | Pass `scenarios.failedOutputId`. The suite requires `refunded_uc` to equal `charged_uc`. |

The last two need a state the suite cannot create from outside, since it cannot make a
provider fail to answer, so the caller supplies the id. Omitting it does not quietly skip
the check: the report marks the promise `unchecked`, and `requirePromises` (or
`--require-promises`) turns that into a failure.

Pointing the suite at the wrong id does not give a false pass either: a resource that is
not in the claimed state reports `unchecked` with the state it actually found.

```bash
node scripts/conformance.ts --base http://127.0.0.1:8787 --session "$TOKEN" \
  --mutations --require-promises \
  --never-started ins_… --failed-output out_…
```

The mock serves two fixed scenario resources (`SCENARIO_IDS`) so these checks can be
exercised, and `conformance.test.ts` breaks each promise on purpose and asserts the suite
catches it.

### The rest of the suite

It checks seven things:

1. Every declared operation exists. A `404` on a contract path means a missing route.
2. Every response body validates against its declared schema, error bodies included:
   `errors.md` §1 says there is one envelope in the product.
3. `X-Request-Id` is on every response, including errors. It is the only thing a user can
   quote in a bug report.
4. The status code is one the operation declares.
5. Money fields are integers.
6. The idempotency contract: a missing key is refused where required, and a replay returns
   the first body byte-for-byte with `Idempotent-Replay: true`.
7. Unauthenticated access is refused where a credential is required.

`allowMutations` is off by default. Pointed at production with it on, this would create
instances and charge money. Turn it on against a disposable environment.

### Why it is not a closed loop

The suite runs against `mock.ts`, and both come from the contract, so on its own a green
run proves little. `conformance.test.ts` therefore breaks the mock on purpose, six ways,
and asserts the suite catches each: a float in a money field, a missing `X-Request-Id`, an
undeclared status, a body that does not match, a protected endpoint answering an anonymous
call, and a body that is not JSON at all.

Running the suite against the mock also checks the contract itself. Three properties it
holds:

- `details.accepts` has one type. The x402 challenge uses it for payment requirement
  objects; the `unauthenticated` error names credentials in `details.credentials`.
- `errors.md` states which mutating endpoints need an idempotency key and why the others
  do not.
- On `POST /v1/outputs` the x402 challenge comes before the idempotency check: a caller
  who has not been told the price is told the price, not that a header is missing.

## The mock server

```ts
const mock = await startMock();
const res = await fetch(`${mock.url}/v1/machines`);
await mock.stop();
```

Every body is generated from the contract's own schemas and examples, so the figures it
serves are the ones published on the landing page. It holds a little state, keyed by
resource type, so a lifecycle reads coherently: create an instance, read it back, stop it.

It is not an implementation. It has no ledger, no provider and no chain. It reports that a
machine started because the contract says what a started machine looks like. It never
says what a charge should be; that is `spec/ledger.md` and the ledger.

`POST /v1/outputs` declares `security: [session, key, {}]`, and that `{}` means x402, not
anonymous. With no credential and no `X-Payment`, the mock answers `402` with the price.
Reading the `{}` as an open endpoint would make it an open image endpoint with no
account, which is a serious legal and safety risk.

## Two kinds of figure on the page, and opposite guards

| Kind | Example | Guard | Read from |
|---|---|---|---|
| **What we charge** | `$0.07 / hr`, `$0.003`, the price tables | True today. Assert it against the catalog. | the rendered DOM: what a visitor sees |
| **What has happened** | `METERED, LAST 24H $18,402.17`, `PAID OUT $11,205.40`, machines free now, the meter table's rows | Before any business has happened it must be zero. | the shipped source: what the page publishes |

What makes a figure a false claim is being presented as history, not being clickable.

### Why the second check reads the source

A figure the page fills from `/v1/public/books/summary` at runtime is a claim the API
makes. A figure in the markup, or as a literal in the script, is shipped with the page and
served to a visitor with no network.

This invariant also holds after launch: real numbers come from the API and the markup
still ships zeros, so the check is not gated on an environment variable.

### What a specimen may and may not do

An illustrative specimen is permitted and a fabricated record is not. The guard enforces
three further rules: no tick beside a hash (it implies a verification that never ran), no
link out of a specimen (a proof link that does not resolve is worse than none), and no
full-length hash (it looks resolvable).

An unmarked meter table fails: timestamped rows under that heading assert that charges
happened today. The fix is a phrase saying what the rows are, and a test checks that one
marker is enough.

The subject is any mono card that renders a record (an id, a time, a charge, a rate, a
window or a hash), and each card carries its own marker, not the section's: once one card
says "example", an unmarked card beside it reads as real by contrast. The hero receipt is
held to the same rule, with no exception. A `SPECIMEN` line in the receipt's own label
style does not weaken the card.

Because the guard reads the page's own vocabulary (`slip`, `card`), renaming those classes
would hide every card. Finding no record-bearing card is therefore "could not run", not
"nothing wrong", for the same reason `readSiteFigures` throws when it cannot see two price
tables.

## The page's figures against the catalog

```bash
npm run check:site                        # uses site/index.html
node scripts/check-site.ts path/to/page   # or one elsewhere
```

`money.test.ts` asserts the arithmetic. This asserts that the page prints the result.

The catalog is the source of truth for every number on the site, and a figure absent from
the catalog is a gap in the catalog rather than something a page author may invent. A
finding names the page figure, the catalog figure, and which to doubt: normally the page,
but a machine the page shows and the catalog does not could be either.

It reads the page with a real browser rather than a regex over the source, because a
regex would pass on a figure that sits in the markup and is replaced by script. Exit 0
agrees, 1 disagrees, 2 could not run; a missing page is not a failure locally.

```bash
node scripts/check-site.ts --release     # also refuses fabricated history
```

`--release` is what CI's `release-gate` job runs. Without it the operating figures are
reported and not failed; with it the page is held from publication. Any deploy path that
skips that job skips the gate.

The page's `DATA SOURCE` script block is not parsed for prices. Prices render in the
markup, so the page shows them with JavaScript off, and they are read from the DOM. The
block is read for the operating literals, because a non-zero starting value for a live
counter is a claim the page ships. The hero receipt names a machine, and that is checked
too: the prices table is not the only place the page quotes hardware.

### Three clauses

1. Every **price** on the page matches the catalog. Read from the rendered DOM, because
   what matters is what a visitor sees.
2. The **specimens** match their declarations, recomputed. A specimen declares each figure
   twice, as micro-credits and as the string the page prints, and the check reformats the
   amount with `formatUc` rather than believing the string.
3. **No undeclared figure is rendered on the page at all.**

Clause 2 walks the page, not the fixture: a row the page shows must be a declared
specimen, and no specimen has to be shown. Taking a figure off the page is always allowed.
Putting one on requires declaring it.

Clauses 1 and 2 each walk something the catalog knows about and ask whether the page
agrees, so a figure in a place nobody listed passes both. Clause 3 walks the page's own
money and asks of each token which kind it is: a price, a declared specimen, a declared
target, or zero. Zero is permitted because it does not claim that anything happened.

Specimens have their arithmetic checked as well: the agent transcript's `$1.4820` is
exactly 494 wide pictures, the reservation slip's going rate must equal the class's real
rate, and the locked rate must be below it. A specimen may illustrate something that never
happened; it may not illustrate arithmetic the product could not produce.

One clause guards the other direction: the two rate cells must still show a price. Every
other check refuses a figure that is not real and none refuses a missing one, so blanking
the strip would pass them all. A price page has to show prices.

### How the tests are built

The price check drives a browser while the history guard reads the source, and the
negative tests mutate a copy of the real page instead of a string.

The history tests measure the guard against a page built to reproduce the defect, not
against the shipped page, so they do not depend on the shipped page being broken. Whether
the shipped page is clean is `check-site.ts`'s verdict in `release-gate`.

## The dollar formatter, to copy

The page and the app must print money the way the ledger computes it. One formatter,
truncating, no `toFixed`: `toFixed` rounds half away from zero, so `$0.00005` becomes
`$0.0001` and the page quotes a price fractionally above the one that will be charged.

`formatUc` in `money.ts` is the original. The copy below is what a page or a component
pastes in, and `money.test.ts` extracts this fenced block from this README and asserts it
agrees with `formatUc` across the cases that separate truncation from rounding, so the
copy cannot drift from the original.

```js
// watt:usd-snippet — the one dollar formatter. Copied from test/harness/money.ts formatUc.
// uc is an integer number of micro-credits (1 credit = $1 = 1_000_000 uc). dp is 0 to 6.
// It TRUNCATES. Never use toFixed: it rounds, and a rounded price is a price we did not
// quote. See spec/ledger.md §2.
function usd(uc, dp = 4) {
  if (!Number.isSafeInteger(uc)) throw new Error(`not an integer number of uc: ${uc}`);
  const sign = uc < 0 ? '-' : '';
  const abs = Math.abs(uc);
  const whole = Math.floor(abs / 1000000);
  const groups = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  if (dp === 0) return `${sign}$${groups}`;
  const frac = String(abs % 1000000).padStart(6, '0').slice(0, dp);
  return `${sign}$${groups}.${frac}`;
}
```

`check-site.ts` checks the same thing again against the rendered page.

## If you need something that is not here

Add it to the harness rather than writing a local mock, so that every module tests
against the same interface.
