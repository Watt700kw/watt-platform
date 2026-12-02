# `src/db` — the schema, the migrations and the PostgreSQL client

See [`spec/data-model.md`](../../spec/data-model.md).

## The engine

**PostgreSQL 16 or later, in every environment including tests.** `spec/ledger.md` §5.2
freezes this: two engines would mean two dialects, two sets of `CHECK` semantics, two
isolation models, and a class of bug that only appears in production, on the money path.

`DATABASE_URL` is the only configuration. Without it, the tests that need a database skip
and say so.

## The client

`pool.ts` is a thin adapter over the `pg` driver. It adds what the driver does not do by
default and the money path needs:

- `bigint` columns decode to safe JavaScript integers, and a value beyond
  `Number.MAX_SAFE_INTEGER` throws rather than being rounded.
- `numeric`, `float4` and `float8` decode to strings, so nothing can do float arithmetic
  on money. The schema has no such columns.
- Timestamps stay as text, and every session pins `TimeZone` to UTC and `DateStyle` to ISO.
- A non-integer `number` parameter is refused before it is sent, because PostgreSQL would
  round it on its way into a `bigint` column.
- A connection always returns to the pool idle. The driver's `release()` does not roll
  back.

| File | What it is |
|---|---|
| `pool.ts` | The pool, the decoding rules, `transaction()`, and §5.1's lock order and retry policy. |
| `migrate.ts` | §11.1: forward-only, four digits, gapless, checksummed. |
| `migrations/0001_initial.sql` | §2 through §10. 29 tables, 51 indexes, 53 foreign keys. |
| `migrations/0002_ledger_append_only.sql` | The append-only triggers on the ledger tables. |
| `migrations/0003_community_hosts.sql` | The host marketplace tables, §13. |
| `migrations/0004_machine_slots.sql` | Numbered live-machine slots per wallet. |

## Isolation

Money transactions run at **`READ COMMITTED` plus `SELECT … FOR UPDATE`**, which is a
third configuration beyond the two §5.1 offers. §5.1's requirement is that two concurrent
charges must not both read the same balance and both succeed, and this satisfies it.
`pool.test.ts` shows why the spec's `REPEATABLE READ` option is worse in practice:
PostgreSQL implements it by aborting the second transaction with `40001` rather than
letting it wait, and §5.1 also fixes the retry budget at three. Sixteen concurrent charges
on one wallet, such as a meter tick racing an output, exhaust that budget and return an
error to a caller whose charge was valid.

Under `READ COMMITTED` the same `FOR UPDATE` blocks and re-reads the committed row, so the
charges queue instead of failing. The requirement holds because **every money path takes
the `balances` row lock first**, so all movement for one wallet is serialised behind that
one lock. The retry policy is unchanged. `MONEY_ISOLATION` in `pool.ts` documents this at
the code.

## Migrations

```
DATABASE_URL=... node src/db/migrate.ts            # apply
DATABASE_URL=... node src/db/migrate.ts --status   # show what is applied
```

Migrations are numbered in sequence with four digits, and the runner refuses a gap.

A migration is immutable once applied: the runner compares checksums and refuses to start
on a mismatch, because §11.1 calls editing an applied migration "the single most common way
to corrupt a ledger".

`schema_migrations` is not in `0001`. It has to exist before the first migration can be
recorded as applied, so the runner creates it.

## The ledger tables refuse to be edited

§3.2 says `ledger_entries` is append-only and to "enforce it with a database rule or
trigger, not a code convention". `0002_ledger_append_only.sql` installs triggers that
refuse `UPDATE` and `DELETE` on `ledger_entries` and on `ledger_postings`. Postings are
covered too, because an edited posting would let an entry stop summing to zero after the
fact.

`provider_cost_entries` is the one ledger table §3.4 wants mutable, on exactly two columns
when a provider invoice lands. Its trigger permits `basis` and `basis_detail` and refuses
the other eight.

All three raise with `ledger_entry_immutable` in the message, the code `errors.md` §6
reserves for this.

## Keeping the schema honest

`schema.test.ts` applies the migrations to one database and `spec/data-model.md`'s own
extraction (via `scripts/check-schema.ts --print`) to another, and compares the catalogs
PostgreSQL ends up with: every column, type, nullability, default, check constraint, index
definition and foreign-key edge. A divergence between the migrations and the document
fails CI.

Foreign keys compare as edges rather than names: `check-schema.ts` generates ordinal names
because it is extracting from a document, and the migration gives them readable ones.
