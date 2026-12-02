# `src/models` — the model registry

What can be bought per piece, what it costs the customer, and what it costs the platform.
The registry holds a price per output and a provider cost per output, so margin is known
per unit and the public books can publish it.

| Model | Unit | Price |
|---|---|---|
| `picture-square`, `picture-wide`, `picture-tall` | one image | `$0.003` |
| `clip-5s` | five seconds | per five-second block |
| `voice-100w` | a hundred words | per hundred words |

`$0.003` is printed on the landing page, so it is a published number: a test that
hard-codes it should fail if the figure moves. Provider costs are not published, so tests
read them from `test/harness/fixtures/catalog.json` and a change to them does not fail a
test here.

---

## Margin is known per unit, and it is derived rather than stored

`spec/data-model.md` §6.1 makes both `price_uc_per_unit` and `provider_cost_uc_per_unit`
`NOT NULL` on the same row. `marginView()` derives the rest:

```ts
margin_uc_per_unit  = price_uc_per_unit − provider_cost_uc_per_unit
margin_basis_points = floor((price − cost) × 10_000 / cost)    // null when cost is 0
```

Three rules follow, each tested in `pricing.test.ts`:

- **Derived, never stored.** A stored margin would be a third number that could disagree
  with the two it comes from.
- **Negative is reported, not clamped.** A refunded output has negative margin
  (`test/harness/provider.ts`), and the public books publish it. Clamping at zero would
  overstate margin.
- **Basis points floor.** As `spec/ledger.md` §3 requires of money, a published margin is
  never overstated. It is `null` for a zero cost, because a ratio against zero is
  undefined and a self-hosted model legitimately costs nothing.

---

## The quote has no denominator

`openapi.yaml` `listModels` defines `quote_uc = price_uc_per_unit * unit_count`, with no
division and therefore no truncation anywhere in an output's price. The number shown on
the button is the number charged.

`pricing.ts` therefore calls no `chargeAmount`, `creditAmount` or `costAmount` on the quote
path. Those divide, and a division needs a truncation rule. `quoteFor` delegates the
multiplication to the ledger's `quoteUc`, so the quote and the charge share one
implementation.

### Voice divides a count of words, not money

`unitsForWords(words) = max(1, ceil(words / 100))`. A 101-word script is two units. The
contract states the ceiling.

For voice the count is derived from the script, not taken from the caller, because the
unit is a hundred words and the server has the words. A caller who sends a `unit_count`
that disagrees receives `output_unit_count_invalid` rather than a silent re-price, which
would make the price paid differ from the price shown. The refusal reports `min` and `max`
both equal to the required count, using the fixed details shape of `spec/errors.md` §8.

---

## Two fields never leave the server

`provider_cost_uc_per_unit` and `provider_model_ref` (§6.1) are never served.
`modelView()` builds its object field by field rather than spreading the record and
deleting keys, so a new column cannot leak by default. `read.test.ts` asserts the absence
against the serialised response.

`available` is `state === 'listed'`. A provider outage is reported as `model_unavailable`
on the create path, with a retry hint, rather than as `false` here, because clients cache
the registry read and provider health changes faster than that.

---

## `state`: `retired` and `hidden`

| State | In `GET /v1/models` | Buyable by slug |
|---|---|---|
| `listed` | yes | yes |
| `hidden` | no | yes |
| `retired` | no | no: `model_unknown` |

`requireModel` raises `model_unknown` both for a slug that does not exist and for one that
is `retired`, as the contract specifies. Distinguishing them would reveal which slugs were
once sold.

---

## What is in here

| File | What it is |
|---|---|
| `types.ts` | `ModelRecord`, the wire `ModelView`, and the per-unit `ModelMarginView`. |
| `pricing.ts` | The quote, the unit count, the provider cost, the margin. |
| `registry.ts` | The `models` table, `requireModel`, `modelView`, `marginView`. |
| `testing.ts` | Records built from the seed catalog. Test support. |

Nothing here opens a database connection or reads a clock. The reads take the ledger's
`Queryable`, which comes from `src/db/pool.ts`. That import installs the driver's type
parsers. Without them an `int8` arrives as a string, and `price_uc_per_unit * unit_count`
would not be a price.
