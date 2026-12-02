# `/scripts`

Guards, checks and operator tools. Everything here that runs in `npm run check` runs on
every change.

| Script | What it does | Run by |
|---|---|---|
| `guard-money.ts` | Enforces the parts of [`spec/ledger.md`](../spec/ledger.md) §2.2 that a linter rule cannot express: a decimal literal in a money expression, `toFixed` on an amount, a division assigned to a `*_uc` field without going through `chargeAmount`/`creditAmount`/`costAmount`. | `npm run guard:money`, CI |
| `seed-dev.ts` | Validates `test/harness/fixtures/catalog.json` and emits engine-neutral `INSERT` statements for providers, machine classes, offers and models. `--check` prints a summary instead. | `node scripts/seed-dev.ts --check`, CI |
| `check-schema.ts` | Extracts every `sql` block from [`spec/data-model.md`](../spec/data-model.md) and applies it to a real PostgreSQL, then requires `reconcile.sql` to plan against the result. Skips with a reason when `DATABASE_URL` is unset. | `npm run check:schema`, CI |
| `reconcile.sql` | Read-only. Returns one row per divergence from the invariants in [`spec/ledger.md`](../spec/ledger.md) §11, so an empty result is a clean run. It repairs nothing. | hourly by the API, `npm run db:reconcile` |
| `conformance.ts` | Runs the conformance suite against a server from the command line. `--for compute` narrows it to one area's slice; `--mock` checks the contract mock so you can see what a passing run looks like. Exit 0 conformant, 1 non-conformant, 2 could not run. | CI, by hand |
| `dev-up.sh` | Brings a fresh container to where `npm test` runs: dependencies, the cluster the image ships but does not start, a `CREATEDB` role and an empty database. Idempotent, and deliberately applies no migration; see its header. | by hand, after a container rebuild |
| `verify-receipt.ts` | The standalone receipt verifier. Takes a proof from `GET /v1/receipts/{id}/proof` and checks the leaf hash, the Merkle path and the root, with no network calls. | by hand, and by `test/harness/verifier.test.ts` |

## The money guard's escape hatch

The guard is a text scan, which means it is occasionally over-eager. That is deliberate:
a false positive costs one comment, and a false negative costs a customer money. When a
line is not a money value, say so on the line:

```ts
const displayRate = 0.21; // money-guard:allow display copy for the price table, never computed
```

That comment shows up in a diff and can be reviewed. Annotate the line; do not remove
the guard.

## `verify-receipt.ts`

The seal writer and the chain reader are in `/src/receipts` and `/src/chain`. The
verifier is the reader's half: a pure function over a proof, with no server, no network
and no credentials. It and the sealer share one Merkle implementation
(`src/receipts/merkle.ts`), so they cannot disagree.

## Checking your own server

```bash
# the whole contract
node scripts/conformance.ts --base http://127.0.0.1:8787 --session "$TOKEN"

# only the compute operations
node scripts/conformance.ts --base http://127.0.0.1:8787 --session "$TOKEN" --for compute

# see what passing looks like, with no server of your own
node scripts/conformance.ts --mock --mutations
```

Three exit codes, so it drops into CI as one line: **0** conformant, **1** the server and
the contract disagree, **2** the run could not start. A server that is not listening is
`2`, not a list of findings, because the handlers were never reached.

`--mutations` is off by default. With it on, this creates instances and outputs and
charges for them, which against a real deployment is real money.

`--for` takes an area with a preset: `api`, `compute`, `outputs`, `payments`, `agents`,
`dashboard`, `books` or `hosts`. A test asserts that every tag in the contract belongs to
at least one area, so no route goes unchecked.

## Generating the first migration

```bash
node scripts/check-schema.ts --migration > src/db/migrations/0001_initial.sql
```

The migration is generated rather than transcribed because a transcription error in a
money schema is silent. Generating it means
[`spec/data-model.md`](../spec/data-model.md) and the migration cannot disagree, and
`test/harness/schema.test.ts` checks that the result applies to an empty database and
that a second run fails loudly.

## Why `reconcile.sql` is SQL and not code

It has to be runnable by a job, by CI, and by a person who does not want to deploy
anything, and a query file is all three. It also has to be read by whoever decides
whether a divergence is real, and SQL states exactly what is being compared. It is
PostgreSQL-specific ([`spec/ledger.md`](../spec/ledger.md) §5.2).

It repairs nothing. A job that fixes what it finds destroys the evidence of how it
broke. On any row it returns, open an `incidents` row of kind `ledger_divergence`,
severity `critical`, and let a human decide the correcting `adjustment` entry, which goes
through `charge()` or `refund()` like every other money movement.

## What is not here

No deployment, no migration runner, no secret handling. Migrations are applied by the
runner in `/src/db`; a backfill that touches money goes through `charge()` and `refund()`
like everything else, with no exception for scripts
([`spec/data-model.md`](../spec/data-model.md) §11.1).
