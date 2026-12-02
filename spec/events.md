# WATT — internal events

**Status:** stable contract. Small on purpose.

These are the only names and payloads that cross a module boundary. Compute can signal
"the meter stopped" without importing payments, and payments can credit a deposit without
importing the ledger's internals.

Related: [`data-model.md` §9.1](./data-model.md) · [`ledger.md`](./ledger.md) ·
[`errors.md`](./errors.md)

---

## 1. Rules

1. **An event is a fact, past tense, already committed.** `meter.stopped`, not
   `stop.meter`. Never a request, never a command, never "please do X".
2. **Written to `event_outbox` in the same transaction as the state change it describes.**
   A transactional outbox, not a direct emit. If the transaction rolls back, the event
   never existed; if it commits, the event is guaranteed to be delivered. There is no
   window where the state changed and the event was lost, and none where the event fired
   and the state did not change.
3. **At-least-once delivery. Every consumer is idempotent on `id`.** A consumer that
   cannot be made idempotent is a consumer that needs redesigning.
4. **No ordering guarantee across names.** Within one `(ref_type, ref_id)` the outbox is
   drained in `id` order, and `id` is a ULID, so same-subject events arrive in order.
   Across subjects, assume nothing.
5. **A payload is self-sufficient.** A consumer never has to query back to understand it.
   Ids are included so it *can*, not so it *must*.
6. **Additive only.** New optional fields are fine. Removing a field, renaming an event,
   or changing a field's meaning is a `version` bump.
7. **Events never carry money decisions.** `output.failed` says the output failed. It does
   not say "refund $0.003". The consumer calls `refund()` and the ledger decides. An event
   that instructs a money movement would be a second path money moves through, and there
   is exactly one.
8. **No secrets, no prompts, no addresses other than the subject's own.** An outbox row is
   a log line that lives for a week.

### 1.1 Transport

An in-process poller drains the outbox. The **contract is the table and the
envelope**, not the transport, so it can become a queue later without touching a producer
or a consumer. A consumer registers a handler by event name; a handler that throws leaves
`published_at` null and the row is retried with backoff, up to 12 attempts, then
`last_error` is set and an `incidents` row of kind `ledger_divergence` is opened if the
event was one of the money-adjacent ones (`ledger.*`, `deposit.*`, `payout.*`).

---

## 2. The envelope

Every event, without exception:

```json
{
  "id": "evt_01JDPQ7W8Z4X0V9M3K2YT6B5AC",
  "name": "meter.stopped",
  "version": 1,
  "occurred_at": "2026-11-27T14:02:20.118Z",
  "wallet_id": "wal_01JD…",
  "ref": { "type": "instance", "id": "ins_01JD…" },
  "payload": { }
}
```

| Field | Rules |
|---|---|
| `id` | `evt_` + ULID. The idempotency key for every consumer. |
| `name` | From §3. Lowercase, dotted, `subject.verb_past_tense`. |
| `version` | Integer, starts at 1. Bumped only on a breaking payload change. |
| `occurred_at` | When the fact became true, **not** when the row was written. For a late provider stop, the provider's timestamp. |
| `wallet_id` | Null for `catalog.updated` and `seal.written`, which belong to no wallet. Every other event names the wallet it concerns. |
| `ref` | The subject. `type` is one of `instance`, `output`, `deposit`, `payout`, `receipt`, `seal`, `api_key`, `wallet`, `machine_class`. |
| `payload` | Fixed per name, below. Money is integer micro-credits with a `_uc` suffix, as everywhere. |

---

## 3. The events

Twenty-one names. Adding one is a change to this contract.

### 3.1 Ledger

| Name | Consumers | When |
|---|---|---|
| `ledger.charged` | books, payments | A charge entry committed. Not emitted for a zero-amount charge, which writes no entry. |
| `ledger.refunded` | books | A refund entry committed. |
| `balance.changed` | dashboard, compute | Any change to `balance_uc` or `held_uc`. The one event the dashboard's live meter listens to. |
| `balance.low` | compute, dashboard | Available balance fell below ten minutes at the running instance's rate. Fires **once per instance per crossing** — see [`ledger.md` §10.1](./ledger.md). |
| `balance.exhausted` | compute | Available balance reached zero. Compute stops the instance cleanly. |
| `receipt.finalized` | payments | A receipt became `final` and is eligible for the next hourly seal. |
| `apikey.cap_exceeded` | agents, dashboard, safety | A charge was refused by the daily cap. **Nothing was charged.** |
| `apikey.disabled` | agents, dashboard | The kill switch went down. |

```json
// ledger.charged
{
  "entry_id": "led_01JD…",
  "kind": "machine_meter",
  "amount_uc": 525,
  "provider_cost_uc": 300,
  "provider_id": "prv_01JD…",
  "product_line": "machine",
  "source": "balance",
  "receipt_id": "rcp_01JD…",
  "api_key_id": "key_01JD…",
  "balance_after_uc": 4199475,
  "cost_basis": { "unit": "second", "rate_uc_per_hour": 210000, "seconds_from": 0, "seconds_to": 9 }
}
```

```json
// ledger.refunded
{
  "entry_id": "led_01JD…",
  "reverses_entry_id": "led_01JC…",
  "kind": "output_failed",
  "amount_uc": 3000,
  "provider_cost_reversal_uc": 0,
  "product_line": "output",
  "receipt_id": "rcp_01JD…",
  "balance_after_uc": 4202475
}
```

```json
// balance.changed
{ "balance_uc": 4199475, "held_uc": 60000, "available_uc": 4139475, "version": 4812,
  "cause_entry_id": "led_01JD…" }
```

```json
// balance.low
{ "available_uc": 34125, "rate_uc_per_hour": 210000, "seconds_remaining": 585,
  "instance_id": "ins_01JD…", "threshold_seconds": 600 }
```

```json
// balance.exhausted
{ "available_uc": 0, "instance_ids": ["ins_01JD…"] }
```

```json
// receipt.finalized
{ "receipt_id": "rcp_01JD…", "hour": "2026-11-27T14", "kind": "machine",
  "amount_uc": 525, "leaf_hash": "0x4f…c1", "ref": { "type": "instance", "id": "ins_01JD…" } }
```

```json
// apikey.cap_exceeded
{ "api_key_id": "key_01JD…", "daily_cap_uc": 1000000, "spent_today_uc": 940000,
  "requested_uc": 120000, "remaining_uc": 60000, "resets_at": "2026-11-28T00:00:00.000Z",
  "charged_uc": 0 }
```

```json
// apikey.disabled
{ "api_key_id": "key_01JD…", "disabled_by": "owner", "disabled_at": "2026-11-27T14:03:00.000Z" }
```

`charged_uc: 0` is in `apikey.cap_exceeded` on purpose. It is the field a consumer reads
to confirm that a refused call cost nothing.

### 3.2 Compute

| Name | Consumers | When |
|---|---|---|
| `instance.answered` | dashboard, books | The machine answered. **This is the meter's zero.** |
| `instance.start_failed` | dashboard, safety | The machine never answered, after the first attempt and the one retry. Nothing was charged. |
| `meter.started` | payments, books | First tick written. |
| `meter.stopped` | payments, books, ledger | Final tick written and the instance is `stopped`. |
| `catalog.updated` | dashboard, books, site | Published rates changed. `wallet_id` is null. |

```json
// instance.answered
{ "instance_id": "ins_01JD…", "machine_class_id": "mcl_01JD…",
  "machine_class_slug": "rtx4090-24", "rate_uc_per_hour": 210000,
  "answered_at": "2026-11-27T14:02:11.004Z", "attempt_count": 1 }
```

```json
// instance.start_failed
{ "instance_id": "ins_01JD…", "attempt_count": 2, "charged_uc": 0,
  "reason": "no_answer_within_timeout",
  "attempts": [
    { "machine_class_slug": "rtx4090-24", "failed_at": "2026-11-27T14:01:40.000Z",
      "reason": "no_answer_within_timeout" },
    { "machine_class_slug": "a6000-48", "failed_at": "2026-11-27T14:02:55.000Z",
      "reason": "no_answer_within_timeout" }
  ] }
```

```json
// meter.started
{ "instance_id": "ins_01JD…", "rate_uc_per_hour": 210000,
  "started_at": "2026-11-27T14:02:11.004Z" }
```

```json
// meter.stopped
{ "instance_id": "ins_01JD…", "stop_reason": "user",
  "started_at": "2026-11-27T14:02:11.004Z", "stopped_at": "2026-11-27T14:02:20.118Z",
  "metered_seconds": 9, "charged_uc": 525, "provider_cost_uc": 300,
  "tick_count": 2, "final_tick_seq": 2,
  "receipt_ids": ["rcp_01JD…"] }
```

```json
// catalog.updated
{ "changed": [ { "machine_class_slug": "rtx4090-24",
                 "rate_uc_per_hour_before": 215000, "rate_uc_per_hour_after": 210000 } ],
  "listed_count": 6 }
```

`instance.start_failed` carries `charged_uc: 0` for the same reason: it is the assertion,
in the event, that a machine that never answered was charged nothing.

`meter.stopped` carries the whole summary because its consumers (payments sealing, the
public books aggregating) must not have to query back. `receipt_ids` is a list because a long instance
produces one receipt per hour — see [`ledger.md` §8.1](./ledger.md).

### 3.3 Outputs

| Name | Consumers | When |
|---|---|---|
| `output.ready` | dashboard, agents, books | Bytes stored, screening clear, deliverable. |
| `output.failed` | ledger, books, safety | Provider failed. The ledger is listed because the refund is a consequence — but the outputs module calls `refund()` itself, synchronously, before emitting. The event informs; it does not instruct. |
| `output.blocked` | safety, books, dashboard | Screening rejected the result. The user is not charged. |

```json
// output.ready
{ "output_id": "out_01JD…", "model_slug": "picture-wide", "kind": "image",
  "unit_count": 1, "charged_uc": 3000, "provider_cost_uc": 1100,
  "content_type": "image/png", "bytes": 1482301,
  "width": 1344, "height": 768, "duration_ms": null,
  "expires_at": "2026-11-28T14:02:20.118Z", "receipt_id": "rcp_01JD…" }
```

```json
// output.failed
{ "output_id": "out_01JD…", "model_slug": "picture-wide",
  "failure_code": "provider_timeout",
  "charged_uc": 3000, "refunded_uc": 3000, "refund_entry_id": "led_01JD…",
  "provider_cost_uc": 1100 }
```

```json
// output.blocked
{ "output_id": "out_01JD…", "model_slug": "picture-wide", "category": "…",
  "charged_uc": 3000, "refunded_uc": 3000, "refund_entry_id": "led_01JD…",
  "incident_id": "inc_01JD…" }
```

Both failure events carry `refunded_uc` **equal to** `charged_uc`. If they ever disagree,
`outputs.out_failed_is_free` in [`data-model.md` §6.2](./data-model.md) would already have
refused the row, so a disagreement here means somebody bypassed the constraint.

### 3.4 Settlement (produced by payments)

| Name | Consumers | When |
|---|---|---|
| `deposit.confirmed` | ledger, books, dashboard | At confirmation depth (12 blocks) and credited. |
| `deposit.reorged` | ledger, safety, books | A credited deposit fell out of the canonical chain. |
| `payout.settled` | ledger, dashboard, books | Terminal state reached: `confirmed` or `failed`. One event, with the outcome in the payload, so the dashboard has one thing to listen to. Carries `amount_uc`, `network_fee_uc` and `net_uc`, because [`errors.md` §9.1](./errors.md) requires that the public books can show the difference between what came off the balance and what arrived, and a consumer that is only told the gross cannot. `asset_amount` is the **net** in the asset's base units — it is what the transfer moved. |
| `seal.written` | dashboard, books, site | An hour's Merkle root is confirmed on chain. `wallet_id` is null: a seal covers every wallet with a receipt in that hour, so naming one of them would be false. The hour is the subject. |

```json
// deposit.confirmed
{ "deposit_id": "dep_01JD…", "asset": "USDG", "asset_amount": "25000000",
  "asset_decimals": 6, "credited_uc": 25000000,
  "rate_uc_per_whole_unit": 1000000, "rate_source": "fixed:usdg",
  "method": "eip3009", "tx_hash": "0x…", "log_index": 3, "block_number": 1842901,
  "entry_id": "led_01JD…", "receipt_id": "rcp_01JD…" }
```

```json
// deposit.reorged
{ "deposit_id": "dep_01JD…", "credited_uc": 25000000,
  "reversal_entry_id": "led_01JD…", "tx_hash": "0x…", "block_number": 1842901,
  "balance_after_uc": 120000 }
```

`deposit.reorged` can leave a wallet whose balance was already spent. The reversal is a
real debit and `balances.balance_uc >= 0` is a constraint, so a reversal that would
overdraw **fails**, the deposit is marked `reorged`, and an `incidents` row of kind
`payment_anomaly` is opened for a human. **The ledger never goes negative to resolve a
reorg.** That is a deliberate trade: we would rather owe ourselves money and know about it
than hold a negative balance nobody can reason about. Confirmation depth of 12 is what
makes this rare.

```json
// payout.settled
{ "payout_id": "pay_01JD…", "outcome": "confirmed", "asset": "USDG",
  "amount_uc": 1500000, "network_fee_uc": 41000, "net_uc": 1459000,
  "asset_amount": "1459000", "asset_decimals": 6,
  "destination_address": "0x4f…c1", "tx_hash": "0x…", "block_number": 1842950,
  "entry_id": "led_01JD…", "reversal_entry_id": null }
```

```json
// seal.written
{ "hour": "2026-11-27T14", "merkle_root": "0x4f…c1", "leaf_count": 1842,
  "payload": "watt:receipts:v1:2026-11-27T14:0x4f…c1",
  "tx_hash": "0x…", "block_number": 1842990 }
```

### 3.5 Safety

| Name | Consumers | When |
|---|---|---|
| `wallet.frozen` | ledger, compute, dashboard | A wallet was frozen or unfrozen. One event for both directions; `frozen` is a boolean in the payload. |

```json
// wallet.frozen
{ "frozen": true, "reason": "sanctions_hit", "incident_id": "inc_01JD…",
  "running_instance_ids": ["ins_01JD…"] }
```

Freezing a wallet with a running machine is compute's cue to stop it.
`running_instance_ids` is in the payload so compute does not have to query, and so the
event is a complete record of what the freeze implied at the moment it happened.

---

## 4. The producer/consumer matrix

One table, so nobody has to read the whole document to find out whether they need to
listen to something.

| Event | Ledger | Compute | Outputs | Payments | Agents | Dashboard | Books | Site | Safety |
|---|---|---|---|---|---|---|---|---|---|
| `ledger.charged` | **P** | | | C | | | C | | |
| `ledger.refunded` | **P** | | | | | | C | | |
| `balance.changed` | **P** | C | | | | C | | | |
| `balance.low` | **P** | C | | | | C | | | |
| `balance.exhausted` | **P** | C | | | | C | | | |
| `receipt.finalized` | **P** | | | C | | | | | |
| `apikey.cap_exceeded` | **P** | | | | C | C | | | C |
| `apikey.disabled` | **P** | | | | C | C | | | |
| `instance.answered` | | **P** | | | | C | C | | |
| `instance.start_failed` | | **P** | | | | C | | | C |
| `meter.started` | | **P** | | C | | | C | | |
| `meter.stopped` | C | **P** | | C | | C | C | | |
| `catalog.updated` | | **P** | | | | C | C | C | |
| `output.ready` | | | **P** | | C | C | C | | |
| `output.failed` | C | | **P** | | C | C | C | | C |
| `output.blocked` | | | **P** | | | C | C | | C |
| `deposit.confirmed` | C | | | **P** | | C | C | | |
| `deposit.reorged` | C | | | **P** | | | C | | C |
| `payout.settled` | C | | | **P** | | C | C | | |
| `seal.written` | | | | **P** | | C | C | C | |
| `wallet.frozen` | C | C | | | | C | | | **P** |

**P** = producer, **C** = consumer. Exactly one producer per event.

---

## 5. What is deliberately not an event

Listed so nobody adds them back.

| Not an event | Why |
|---|---|
| `instance.requested`, `instance.stopped` | Internal to compute. `instance.answered` and `meter.stopped` are the boundaries anybody else cares about. |
| `meter.ticked` | Thousands per minute per machine. The dashboard's live meter reads `balance.changed` and interpolates locally from `rate_uc_per_hour`; it does not need a server event per tick, and the outbox should not become a meter log. |
| `output.requested`, `output.queued` | The agent layer and the dashboard get the response body synchronously. |
| `wallet.created` | Nothing acts on it. Safety screens at first deposit, which is when it matters. |
| `receipt.sealed` | Implied by `seal.written`, which names the hour. A consumer that needs the receipt list queries by `seal_hour`. |
| Anything imperative | `stop.instance`, `refund.output`, `credit.balance`. These would be a second path money moves through. Rule 7. |

---

## 6. Testing the contract

`test/harness/events.ts` is an in-memory bus with the same envelope, plus a recorder with
`expectEvent(name, matcher)`. Tests use it rather than a hand-written mock event, so a
payload shape is checked against this contract.

The contract test that keeps this file true lives with the harness: for every name in §3,
a fixture payload is asserted to validate against the shape documented here. Changing a
payload breaks that test.
