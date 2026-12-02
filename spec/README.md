# `/spec`: the contract

These documents define the shapes every part of the system builds against. Where code
and one of these files disagree, the file is the authority; change the file deliberately,
because a change here affects every module.

| File | What it decides | Implemented in |
|---|---|---|
| [`openapi.yaml`](./openapi.yaml) | Every endpoint, request, response and error. | `src/api` and the modules behind it |
| [`ledger.md`](./ledger.md) | The money. `charge()`, `refund()`, holds, idempotency, double entry, truncation, and the invariants the property test must assert. | `src/ledger`; every module that moves money calls it |
| [`data-model.md`](./data-model.md) | Every table and every field, with types and constraints. Which columns are integers. The migration strategy. | `src/db` |
| [`errors.md`](./errors.md) | The complete error taxonomy, with HTTP status and, per code, **what the ledger did**. | every module |
| [`events.md`](./events.md) | The 21 internal event names and payloads that cross a module boundary. | every module |

## The specs are executable, not just readable

These checks keep the documents true, and `npm run check` runs all of them:

| Check | What it would catch |
|---|---|
| `npm run lint:spec` | `openapi.yaml` is not valid OpenAPI 3.1, or trips a Redocly rule. Zero warnings is the bar. |
| `npm run check:schema` | **Every `sql` block in `data-model.md` applied to a real PostgreSQL**, with `scripts/reconcile.sql` required to plan against the result. A column type that does not exist, a `CHECK` that does not parse, an index on a missing column, a foreign key pointing nowhere. |
| `test/harness/schema.test.ts` | The constraints that carry product promises, by **trying to insert the row each one must refuse**. A machine that never answered cannot be charged; one running machine per wallet; a failed output cannot keep a charge. |
| `test/harness/conformance.ts` | **Point it at any server claiming to implement the contract.** Missing routes, a body that does not match its schema, an undeclared status, a missing `X-Request-Id`, a float in a money field, a broken idempotency replay, an unauthenticated call that was answered. |
| `test/harness/jsonschema.test.ts` | The validator that verdict rests on — including that it **rejects**, and that an unknown keyword throws rather than quietly passing. |
| `test/harness/contract.test.ts` | An error code the API names that `errors.md` does not define; an event name the bus and the document disagree on; a money field typed as a float in any document. |
| `test/harness/money.test.ts` | The arithmetic in `ledger.md` §3 **against the figures printed on the landing page**. |
| `npm run guard:money` | A decimal literal, a `toFixed`, a `Math.round`, or a division assigned to a money field in the money directories. |

The database-backed checks skip, visibly and with their reason, when `DATABASE_URL` is
unset, so `npm test` still runs with only the in-memory harness. Under CI a missing
database is a failure.

These checks catch defects that `redocly lint` passes clean, such as a detail field with
two types, an unstated order of checks, or DDL that does not apply.

## Building a client without the API

`test/harness/mock.ts` is a mock server generated from `openapi.yaml`. A client such as
the agent layer or the dashboard needs a server that answers as the contract says, and
this is one.

```ts
const mock = await startMock();
const res = await fetch(`${mock.url}/v1/machines`);
```

It has no ledger, no provider and no chain, and it is not an implementation.
`test/harness/README.md` has the detail.

## The four things that matter most

1. **Money is integer micro-credits, everywhere, at every layer.** One micro-credit is
   `$0.000001`. No float ever holds a money value: not in the database, not in JSON, not
   in a variable. `eslint.config.js` and `scripts/guard-money.ts` enforce it.
2. **Truncation is always in the user's favour.** Charges `floor`. Credits to the user
   `ceil`. Provider cost `ceil`. There is no `round`.
3. **`charge()` and `refund()` are the only paths money moves through.** Nothing else
   writes `ledger_entries`, `ledger_postings` or `balances`, including migrations and
   backfill scripts.
4. **Every call that could move money twice takes an idempotency key, and a replay
   returns the first response byte-for-byte**, including when that response was an error.
   `errors.md` §5 says which mutating operations are exempt and why.

> **A `bigint` column is not a defence against a float.** PostgreSQL silently rounds `2.5`
> to `3` on the way into one, which is the direction rule 2 forbids. The request-edge
> check in [`ledger.md`](./ledger.md) §2.2 is therefore the only defence. This is measured
> in `test/harness/schema.test.ts`.

## Reading order

Implementing an endpoint: `openapi.yaml` for the shape, `errors.md` for every failure,
`ledger.md` if money moves, `events.md` if another module needs to know.

New to the codebase: start with `errors.md` §2 (the money guarantee table) and
`ledger.md` §1 (the six rules).

## Testing against the contract

`test/harness/` exists so that no test needs real credentials or real money:

- `test/harness/provider.ts`: a fake compute provider with controllable failure modes,
  including a machine that is allocated and never answers.
- `test/harness/chain.ts`: a local chain stub with EIP-3009 authorisations,
  confirmations, reorgs, and seal writes.
- `test/harness/events.ts`: the event bus from `events.md`, with a recorder.
- `test/harness/fixtures/catalog.json`: the machine classes and models, carrying the
  exact figures published on the landing page. Development, tests and the site agree by
  construction.

## Keeping these files true

`npm run check` runs, in order: the OpenAPI lint, the money guard, eslint, typecheck, the
schema check, and the tests. CI runs the same checks on every push. A spec that lints is
not necessarily true, so the harness carries contract tests that fail when an
implementation and a document disagree.
