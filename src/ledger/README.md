# `src/ledger` — the credits ledger

Implements [`spec/ledger.md`](../../spec/ledger.md) exactly. **`charge()` and `refund()`
live here and nowhere else.**

If this directory and the spec disagree, the spec is right and this is a bug. Four places
where that was not possible are listed under [Where the spec could not be followed](#where-the-spec-could-not-be-followed).

## For a caller: what you need and nothing more

```ts
import { charge, refund, hold, releaseHold, Pool } from '#src/ledger/index.ts';
```

You need this file, [`types.ts`](./types.ts) and `spec/ledger.md`. You do not need to read
the implementation.

| Caller | Call | Idempotency key (§6.5) |
|---|---|---|
| Compute, metering a tick | `charge` | `meter:<instance_id>:<tick_seq>` |
| Compute, the final tick | `charge` | `meter:<instance_id>:final` |
| Compute, starting a machine | `hold`, then `releaseHold` on the first tick | — |
| Outputs, charging an output | `charge` | `output:<output_id>` |
| Outputs, a failed or blocked output | `refund` | `output-refund:<output_id>` |
| Payments, crediting a deposit | `creditDeposit` | `deposit:<chain_id>:<tx_hash>:<log_index>` |
| Payments, an x402 credit | `creditDeposit` | `x402:<payer>:<nonce>` |
| Payments, debiting a payout | `debitPayout` | `payout:<payout_id>` |
| Payments, a payout that failed on chain | `reversePayout` | `payout-reversal:<payout_id>` |
| Payments, a deposit that reorged out | `reverseDeposit` | `deposit-reversal:<deposit_id>:of:<credit_entry_id>` |
| An operator, by hand | `refund` with `kind: 'goodwill'` and an `actor` | anything stable |

`refund()` reverses a charge only. It refuses a payout or a deposit entry; use
`reversePayout` and `reverseDeposit` for those.

**Derive the key from the work, not from the attempt.** A key regenerated per retry
provides no protection at all.

### Three things to know before you call

**1. `spend_cap_exceeded` and `insufficient_balance` charge nothing.** The checks run
inside the transaction before any posting is written, so the rollback leaves the balance
row identical to before your call. If you catch one of these, there is nothing to undo.
`charge.test.ts` asserts the balance row is unchanged field by field.

**2. A refund gives back the balance, never the budget.** `api_key_daily_spend.spent_uc`
is never decremented, so a key with a $1 cap spends exactly $1 in a day however many
outputs fail. Your balance comes back; the day's budget does not.

**3. A charge of `0` writes no entry.** `ChargeResult.entryId` is `null` and no
`ledger_entries` row exists. It still writes a receipt, so a user can see that a free
thing happened, and it records no spend against the cap. A non-zero amount always writes
an entry, however small — one micro-credit gets a row.

### If you own the transaction

The output sequence needs its `outputs` row rolled back together with a refused charge,
so that a 402 leaves no orphaned `quoted` row. Use `inTransaction`:

```ts
import { transaction } from '#src/ledger/db.ts';
import { inTransaction } from '#src/ledger/index.ts';

await transaction(pool, async (tx) => {
  await tx.query('INSERT INTO outputs ...');
  const charged = await inTransaction.charge(tx, { ... });  // a 402 takes the row with it
  await tx.query('UPDATE outputs SET state = $2 ...', [id, 'queued']);
});
```

You then own the retry policy too. `transaction()` retries a serialisation failure three
times with jitter by default, which is safe because the idempotency key makes the whole
call replay-safe.

### Amounts arrive truncated

`charge()` does not decide a price. Truncate before you call, with the helper that matches
who benefits:

```ts
import { chargeAmount, creditAmount, costAmount, owed, tickDeltaUc } from '#src/ledger/index.ts';
```

- `chargeAmount` floors — what the user pays.
- `creditAmount` ceils — what the user receives.
- `costAmount` ceils — what we admit a unit cost us, so margin is never overstated.

There is no `roundAmount`. If one appears, that is the bug.

For a meter, use `tickDeltaUc(rate, secondsBefore, secondsAfter)` and not `owed()` of the
delta. Flooring each tick independently favours the user, so nothing fails, but the
per-tick charges then sum to less than the charge for the whole duration and the public
books drift from the ledger.

## What is in here

| File | What it is |
|---|---|
| `index.ts` | The public surface. Start here. |
| `types.ts` | `ChargeRequest`, `RefundRequest` and friends, copied from §7 and §9. |
| `money.ts` | §2 and §3, re-implemented. `money.test.ts` proves it agrees with `test/harness/money.ts` on 20,000 random inputs per function. |
| `charge.ts` | §7.1's fourteen steps, in order and numbered. |
| `refund.ts` | §9.1. Credits a balance. **Not a payout.** |
| `settlement.ts` | Deposits, payouts and grants — the other three shapes of §4.2. |
| `holds.ts` | §10. A hold writes no entry and is never charged. |
| `postings.ts` | The five posting shapes, each checked to sum to zero at construction. |
| `receipts.ts` | §8, and the leaf hash from `data-model.md` §7.1. |
| `idempotency.ts` | §6, including the part where errors replay too. |
| `outbox.ts` | The transactional outbox and the eight events the ledger and auth produce. |
| `reconcile.ts` | §11.1. Runs `scripts/reconcile.sql` hourly, reports, and **repairs nothing**. |
| `rows.ts` | The third `assertUc` boundary. The only way to read a `*_uc` out of a row. |
| `read.ts` | `GET /v1/balance` and `GET /v1/ledger`. |
| `property.test.ts` | The hard requirement: thousands of concurrent operations, I1–I14. |
| `testing.ts` | Database fixtures for the tests here. Not a mock — a real throwaway database. |

## Testing against this

You need PostgreSQL 16. `spec/ledger.md` §5.2 freezes it for every environment including
tests, and a property test against an engine production does not use proves nothing.

```
DATABASE_URL=postgresql://watt:watt@localhost:5432/watt npm test
```

Nothing in `test/harness/**` needs a database. Only the ledger's tests, the public books'
aggregations and the end-to-end run do.

The property test scales with `WATT_PROPERTY_OPS`, `WATT_PROPERTY_CONCURRENCY` and
`WATT_PROPERTY_SEED`. A failure prints its seed; the same seed replays it.

## Where the spec could not be followed

Each of these is commented at the code and covered by a test that asserts the behaviour
actually shipped.

1. **§4.3's margin query does not run as printed.** It selects a bare `amount_uc` while
   joining `ledger_postings` to `ledger_entries`, and both tables have that column, so
   PostgreSQL answers `42702 column reference "amount_uc" is ambiguous`. The landing
   page's `LAST 24H`, `PAID OUT` and `KEPT` are specified to come from that query.
   Qualifying the column as `p.amount_uc` is the whole fix, and consumers take the
   qualified form.

2. **§7.1 step 8's `source === 'balance'` gate cannot be honoured.**
   `balances_held_range` requires `held_uc <= balance_uc`, so a charge that drops the
   balance below the held amount is refused by the database whatever its source, and the
   caller would get a constraint violation instead of a code from the taxonomy. The
   available-balance check therefore runs for every source. This is also what §10 wants: a
   hold exists so balance is not spendable elsewhere, and an x402 output is elsewhere.

3. **`events.md` §2's `ref.type` omits `adjustment`.** `ledger_entries` permits it, §11.1
   requires adjustment entries as the correction mechanism, and a grant has the same
   shape. Added as a tenth value rather than sending a `wallet` ref a consumer would act
   on wrongly.

4. **`ledger_entries.seq` is `bigserial`, so it is monotonic but not gapless**, and §3.2
   calls it "a gapless monotonic counter". A sequence does not roll back, and
   `insufficient_balance` and `spend_cap_exceeded` roll back by design, so gaps are normal
   and expected. Nothing here depends on gaplessness; **a reconciliation checkpoint that
   assumed it would be wrong.**
