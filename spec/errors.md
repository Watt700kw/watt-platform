# WATT — error taxonomy

**Status:** stable contract. Every module uses these codes, and no module invents a new
one. Adding a code is a change to this document.

Related: [`openapi.yaml`](./openapi.yaml) · [`ledger.md`](./ledger.md) ·
[`data-model.md`](./data-model.md) · [`events.md`](./events.md)

---

## 1. The envelope

Every non-2xx response from every endpoint has exactly this body. There is no second
error shape anywhere in the product.

```json
{
  "error": {
    "code": "insufficient_balance",
    "message": "Your balance is $0.42 and this costs $2.16.",
    "details": {
      "balance_uc": 420000,
      "required_uc": 2162000
    },
    "request_id": "req_01JDPQ7W8Z4X0V9M3K2YT6B5AC",
    "retry_after_seconds": null,
    "docs": "https://watt.locker/docs/errors#insufficient_balance"
  }
}
```

| Field | Type | Rules |
|---|---|---|
| `code` | string | `^[a-z][a-z0-9_]{2,63}$`. From the tables below and nowhere else. **Stable forever.** Clients switch on this. |
| `message` | string | ≤ 240 chars. Plain language, second person, present tense. Safe to render to a user verbatim. Never contains a stack trace, SQL, a provider name, an internal host, or a key. |
| `details` | object \| null | Machine-readable specifics. The shape per code is fixed in the tables below. Amounts in `details` are **always integer micro-credits** with a `_uc` suffix. |
| `request_id` | string | Always present, including on 500. Prefix `req_` + ULID. Echoed in the `X-Request-Id` response header. |
| `retry_after_seconds` | integer \| null | Non-null only when retrying can succeed. Mirrors the `Retry-After` header. |
| `docs` | string \| null | Optional stable deep link. |

### 1.1 Rules that bind every module

1. **`code` drives behaviour, `message` drives display.** No client parses `message`.
2. **One code per failure.** Never return a generic code when a specific one exists.
3. **`422 validation_failed` is the only code that may list multiple problems**, in
   `details.fields`.
4. **The message never leaks.** No provider names, no upstream error text, no addresses
   other than the caller's own, no internal identifiers the caller did not supply.
5. **`internal_error` carries no `details`.** Ever. Log the detail, return the
   `request_id`.

---

## 2. The money guarantee (read this before the tables)

This is the part with teeth. For every code below, the **Ledger** column states what the
ledger did. There are exactly three values:

| Value | Meaning | Enforced by |
|---|---|---|
| **none** | Zero postings were written. The caller's balance is byte-identical to before the call. | The transaction rolled back, or the check ran before `charge()`. |
| **charged** | A charge was committed and stands. | `charge()` succeeded, then something later failed. |
| **reversed** | A charge was committed and a matching `refund()` was committed. Net zero to the user, provider cost retained. | `refund()` in the same or a later transaction. See [`ledger.md` §7](./ledger.md). |

**A code marked `none` is a promise to the user, not a hope.** The four cases the build
plan calls out by name:

| Case | Code | Ledger | The rule |
|---|---|---|---|
| Daily spend cap would be crossed | `spend_cap_exceeded` | **none** | The cap check runs **inside** the `charge()` transaction, before any posting. A call that would cross the cap charges nothing. Not "charges and refunds" — charges nothing. |
| Balance too low | `insufficient_balance` | **none** | Same transaction, same rule. |
| Machine never answered | `instance_start_failed` | **none** | The meter starts at `instances.answered_at`. If the machine never answers, `answered_at` is null, no tick ever runs, and no entry exists. There is nothing to refund because nothing happened. |
| Output failed after charge | `output_failed` | **reversed** | Outputs are charged at quote time so the price on the button is the price paid. If the work then fails, `refund()` runs automatically and unconditionally. The provider cost entry **stays**, and the public books publish it. |

An implementation that cannot make a code's Ledger column true is defective.

---

## 3. Authentication and identity

| Code | HTTP | Ledger | When | `details` |
|---|---|---|---|---|
| `unauthenticated` | 401 | none | No credential, or a credential that does not parse. | `{ "credentials": ["session", "api_key", "x402"] }` |
| `session_expired` | 401 | none | Session token was valid and is past `expires_at`. | `{ "expired_at": "<rfc3339>" }` |
| `session_revoked` | 401 | none | Signed out, or revoked by the owning wallet. | null |
| `invalid_signature` | 401 | none | The signed sign-in message does not recover to the claimed address. | null |
| `nonce_unknown` | 401 | none | Nonce not issued by us, or already garbage-collected. | null |
| `nonce_expired` | 401 | none | Nonce past `expires_at` (120 s). | `{ "expired_at": "<rfc3339>" }` |
| `nonce_already_used` | 409 | none | Replay of a consumed nonce. | `{ "consumed_at": "<rfc3339>" }` |
| `api_key_invalid` | 401 | none | No key with that hash. Also returned for a well-formed key that was deleted. | null |
| `api_key_disabled` | 403 | none | **The kill switch is down.** Only the owning wallet can raise it. | `{ "disabled_at": "<rfc3339>" }` |
| `api_key_scope_insufficient` | 403 | none | Key is valid but lacks the scope this route needs, **and that scope can be granted.** | `{ "required_scope": "outputs:write", "granted_scopes": ["outputs:read"] }` |
| `session_required` | 403 | none | Key is valid, and this operation cannot be reached with a key **at any scope.** The twenty-three operations whose contract security block is `sessionAuth` alone. | `{ "required_credential": "session" }` — and **never** `required_scope` or `granted_scopes` |
| `wallet_frozen` | 403 | none | Wallet frozen by safety. All mutating calls fail; reads of own data still work. | `{ "frozen_at": "<rfc3339>", "contact": "abuse@watt.locker" }` |
| `wallet_sanctioned` | 403 | none | Sanctions screening hit. Deposits and payouts both blocked. | null |
| `forbidden` | 403 | none | Authenticated, authorised credential type, but not the owner of this resource. | null |

**Note on `api_key_disabled` vs `api_key_invalid`:** a disabled key must report
`api_key_disabled`, not `api_key_invalid`. An agent operator needs to tell "my key is
wrong" from "the human pulled the switch". The agent layer's error handling depends on
this.

**Note on `session_required` vs `api_key_scope_insufficient`:** this is the same rule as
the note above. The two codes differ in
the *remedy they imply*, which is the only thing a refusal is for.
`api_key_scope_insufficient` means **go and grant that scope**; `session_required` means
**stop: no key will ever do this.** A code that implies the wrong remedy sends the reader
on a trip that cannot end.

§2.4 forbids any key from holding `keys:write` or `payouts:write`, and `assertScopes`
makes such a key impossible to store. A refusal that named `keys:write` as the missing
scope would send an operator to request a scope that can never be granted: a key cannot
mint another key or move money off the platform. Both require a session.

**The honest sentence already existed. It was one refusal too late.** `session_required`
exists so the first refusal says it, and that is why the `details` column forbids
`required_scope`: naming a scope *is* the defect, not a missing nicety beside it.

**And no `granted_scopes` either.** A list of scopes in the body of a refusal implies
scope-insufficiency: the body would say *no scope matters here* and *here are your
scopes* at once, and a reader seeing scopes next to a 403 asks which one is missing. So
the two 403s differ in **shape** as well as code: one is a diff against a grantable
scope, and the other is not a diff at all.

---

## 4. Request shape

| Code | HTTP | Ledger | When | `details` |
|---|---|---|---|---|
| `bad_request` | 400 | none | Unparseable body, bad JSON, wrong primitive type where no field-level report is possible. | null |
| `validation_failed` | 422 | none | Body parsed, one or more fields are wrong. **The only multi-problem code.** | `{ "fields": [{ "path": "amount_uc", "code": "below_minimum", "message": "...", "min": 5000000 }] }` |
| `unsupported_media_type` | 415 | none | Body is not `application/json` where JSON is required. | `{ "expected": ["application/json"] }` |
| `not_found` | 404 | none | No such resource, **or** a resource the caller may not see. Never distinguish the two. | null |
| `method_not_allowed` | 405 | none | Path exists, method does not. | `{ "allow": ["GET", "POST"] }` |
| `conflict` | 409 | none | Generic state conflict with no specific code. Prefer a specific code. | null |
| `precondition_failed` | 412 | none | `If-Match` / `If-Unmodified-Since` did not hold. | `{ "current_etag": "..." }` |
| `payload_too_large` | 413 | none | Body over the route's limit. | `{ "max_bytes": 65536 }` |

**`details.credentials`, not `details.accepts`.** `accepts` belongs to the x402 challenge
and holds an array of payment requirement *objects* (§6.1). Using the same key for an
array of credential *names* would give one field two types in one envelope, and an agent
parsing `details.accepts` to work out how to pay would be handed
`["session", "api_key", "x402"]` by a `401` and fall over. `accepts` is an x402 protocol
name and not ours to rename; this one is ours, so it is `credentials`.

The collision was found by `test/harness/conformance.ts` rather than by review, which is
the argument for typing `details.accepts` on the shared envelope in `openapi.yaml`
instead of leaving the whole of `details` free-form.

`validation_failed` field codes, fixed set: `required`, `unknown_field`, `wrong_type`,
`malformed`, `too_short`, `too_long`, `below_minimum`, `above_maximum`, `not_an_integer`,
`not_in_enum`, `not_unique`.

**`not_an_integer` exists because money is integers.** A client sending `"amount_uc":
2.5` gets `not_an_integer`, never a silently truncated charge.

---

## 5. Idempotency

See [`ledger.md` §6](./ledger.md). **Fourteen of the twenty-five mutating operations
require an `Idempotency-Key`**, and which fourteen is not a judgement call — it is in the
contract, and `test/harness/conformance.ts` asserts the exact set.

The rule: **an operation requires a key when a repeat of it could move money twice or
create a second billable thing** — or, for a host, a second host, a second token or a
second payout request. The eleven that do not require one are naturally idempotent or
already single-use:

| Operation | Why no key |
|---|---|
| `POST /v1/auth/nonce` | Unauthenticated, so there is no wallet to scope a key to, and a second nonce costs nothing. |
| `POST /v1/auth/verify` | **The nonce *is* the single-use token.** A replay gets `nonce_already_used`, which is stronger protection than a key the client chooses. |
| `POST /v1/auth/logout` | Idempotent. Revoking a revoked session returns `204`. |
| `DELETE /v1/keys/{key_id}` | Idempotent by HTTP semantics; returns `204` either way. |
| `DELETE /v1/ssh-keys/{ssh_key_id}` | Same. |
| `DELETE /v1/host/tokens/{token_id}` | Same: revoking a revoked token returns `204`. |
| `POST /v1/host/machines/{machine_id}/drain`, `…/resume` | Idempotent: each sets a state, and setting it twice changes nothing. |
| `POST /v1/host/agent/register`, `POST /v1/host/agent/heartbeat`, `POST /v1/host/agent/jobs/{job_id}/events` | **The host agent's own sequence number.** Every request carries `seq`, greater than the last the platform accepted; a stale one is `host_seq_stale` and changes nothing. A repeated report is harmless by state, not by a key: a heartbeat states the whole machine, and an event the job's state no longer allows is `conflict`. `docs/marketplace.md` §7.1. |

### 5.1 The order of checks, where it is visible

On `POST /v1/outputs` the x402 challenge comes **before** the idempotency check. A caller
with no credential and no payment gets `402 payment_required` with the price, not
`400 idempotency_key_required`. Telling someone who has not been told the price that
their header is missing is the wrong answer to the wrong question, and an agent
discovering the endpoint needs the price first.

The full order on that route: x402 → authentication → the idempotency key → the body →
the model registry → prompt screening → `charge()`. Each step assumes the ones before it
have passed, which is what makes the money guarantees in §2 hold.

Note that `POST /v1/instances/{instance_id}/stop` **does** require a key, even though it is
idempotent and returns `200` on a repeat. Stopping a machine writes the final meter tick,
which is money, and the key is what makes the two attempts one charge rather than a race
the tick-sequence index has to win on its own.

| Code | HTTP | Ledger | When | `details` |
|---|---|---|---|---|
| `idempotency_key_required` | 400 | none | Mutating endpoint called without the header. | `{ "header": "Idempotency-Key" }` |
| `idempotency_key_malformed` | 400 | none | Not `^[A-Za-z0-9_.:-]{8,255}$`. | null |
| `idempotency_key_reuse` | 409 | none | Same key, **different** request. The first result is not returned — reusing a key for different work is a client bug and is surfaced as one. | `{ "first_seen_at": "<rfc3339>", "original_request_digest": "sha256:..." }` |
| `idempotency_request_in_flight` | 409 | none | Same key, same request, first attempt still running. Retry. | `{ "retry_after_seconds": 2 }` |

A replay of the **same key with the same request** is **not an error**. It returns the
stored response byte-for-byte with `Idempotent-Replay: true`. That includes stored
*error* responses: if the first attempt returned `422 validation_failed`, so does the
replay.

---

## 6. Money

| Code | HTTP | Ledger | When | `details` |
|---|---|---|---|---|
| `insufficient_balance` | 402 | **none** | Available balance (`balance_uc − held_uc`) is below the amount. | `{ "balance_uc": 420000, "held_uc": 0, "available_uc": 420000, "required_uc": 2162000 }` |
| `spend_cap_exceeded` | 402 | **none** | This charge would push the API key's UTC-day spend past its cap. | `{ "api_key_id": "key_...", "daily_cap_uc": 1000000, "spent_today_uc": 940000, "requested_uc": 120000, "remaining_uc": 60000, "resets_at": "2026-11-28T00:00:00Z" }` |
| `amount_below_minimum` | 422 | none | Top-up under $5. | `{ "minimum_uc": 5000000, "requested_uc": 2000000 }` |
| `amount_above_maximum` | 422 | none | Top-up over $1,000. | `{ "maximum_uc": 1000000000, "requested_uc": 2000000000 }` |
| `payment_required` | 402 | none | x402 challenge on an unauthenticated output request. **Not a failure** — it is the first half of the protocol. Carries `details.accepts`. | see §6.1 |
| `payment_invalid` | 402 | none | `X-Payment` present but the authorisation does not verify, is for the wrong amount, asset, chain or recipient, or is expired. | `{ "reason": "amount_mismatch", "expected_amount": "3000", "presented_amount": "1000" }` |
| `payment_already_used` | 409 | none | That authorisation nonce already settled. Credited exactly once, here and forever. | `{ "settled_at": "<rfc3339>", "deposit_id": "dep_..." }` |
| `payout_blocked_machine_running` | 409 | none | A payout was requested while an instance is `running` or `stopping`. | `{ "instance_ids": ["ins_..."] }` |
| `payout_exceeds_refundable` | 422 | none | Requested more than `balances.refundable_uc`. Granted credits are not refundable. | `{ "refundable_uc": 1500000, "granted_uc": 500000, "requested_uc": 2000000 }` |
| `payout_asset_unavailable` | 409 | none | Nothing was ever deposited in the asset the payout asks for. Payouts return the asset that paid in. | `{ "available_assets": ["USDG"] }` |
| `payout_already_in_flight` | 409 | none | One payout at a time per wallet. | `{ "payout_id": "pay_..." }` |
| `payout_below_network_fee` | 422 | none | The amount does not cover the cost of sending it, so the payout nets to zero or less. See §9.1. | `{ "requested_uc": 3000, "network_fee_uc": 41000, "net_uc": -38000 }` |
| `payout_funds_not_final` | 409 | none | The balance is there, but some of it is from a deposit that has not reached confirmation depth. Retrying succeeds once it does, so `retry_after_seconds` is set. | `{ "withdrawable_uc": 1500000, "requested_uc": 2000000, "confirmations": 4, "required": 12 }` |
| `asset_unsupported` | 422 | none | Asset is not `USDG` or `ETH`. | `{ "supported": ["USDG", "ETH"] }` |
| `topup_intent_expired` | 409 | none | Intent past `expires_at` (15 min). Create a new one. | `{ "expired_at": "<rfc3339>" }` |
| `topup_intent_already_settled` | 409 | none | Intent already produced a deposit. | `{ "deposit_id": "dep_..." }` |
| `ledger_entry_immutable` | 409 | none | Something tried to mutate a committed entry. This should be unreachable; if it fires, it is a bug worth paging someone about. | null |

### 6.1 `payment_required` — the x402 challenge

The one 402 that is a protocol step rather than a failure. It uses the standard envelope
so no client needs a second parser.

```json
{
  "error": {
    "code": "payment_required",
    "message": "This output costs $0.003. Pay and retry.",
    "details": {
      "accepts": [
        {
          "scheme": "exact",
          "network": "eip155:4663",
          "asset": "USDG",
          "asset_address": "0x...",
          "amount": "3000",
          "amount_decimals": 6,
          "pay_to": "0x...",
          "resource": "/v1/outputs",
          "description": "picture · wide",
          "max_timeout_seconds": 120,
          "nonce": "0x...",
          "quote_uc": 3000,
          "expires_at": "2026-11-27T14:04:11Z"
        }
      ]
    },
    "request_id": "req_...",
    "retry_after_seconds": null,
    "docs": "https://watt.locker/docs/x402"
  }
}
```

The response also carries `WWW-Authenticate: X-Payment realm="watt", scheme="exact"`.
The client retries the identical request with the `X-Payment` header set. On success the
response is the normal 201 for that route.

**`asset` is `USDG` on this path, and only `USDG`.** The schema's type lists the assets the
product knows; a challenge only ever names this one, and the settlement path refuses
anything else with `asset_unsupported`. The distinction matters: a client written from
the schema alone will accept an ETH challenge, which means it is willing to **sign an ETH
authorisation in answer to a challenge only a wrong or hostile server would send.** A
client should refuse any `accepts` entry whose asset is not `USDG`.

**There is no server-side spending limit on the x402 path, and that is a property of the
path rather than a gap.** In `charge()` ([`ledger.md` §7.1](./ledger.md)), step 7's daily-cap check is conditional on an
`apiKeyId` and step 8's balance check on `source === 'balance'`, and an x402 payer has
neither — no account, no key, no balance with us. **The limits are the payer's own balance
and their control of the signer.** A per-payer cap was considered and declined: rotating
payer addresses costs nothing, so a cap would not bind, and a limit that does not bind is
worse than none because it reads as protection. Anything that needs a cap to hold needs an
account, which is what an API key is.

---

## 7. Machines

| Code | HTTP | Ledger | When | `details` |
|---|---|---|---|---|
| `machine_class_unknown` | 404 | none | No such class slug, or the class is `retired`. | `{ "slug": "h200-141" }` |
| `machine_unavailable` | 409 | none | Class exists, nothing free right now on any provider. | `{ "machine_class_id": "mcl_...", "retry_after_seconds": 60 }` |
| `machine_auto_no_fit` | 409 | none | `watt/auto` with a memory floor nothing satisfies. | `{ "min_memory_gb": 192, "largest_available_gb": 141 }` |
| `instance_start_failed` | 409 | **none** | The machine was allocated and never answered, on the first attempt and on the one retry. **Charged nothing.** | `{ "attempts": [{ "provider_id": "prv_...", "machine_class_id": "mcl_...", "failed_at": "<rfc3339>", "reason": "no_answer_within_timeout" }], "charged_uc": 0 }` |
| `instance_limit_reached` | 409 | none | The wallet already has as many live machines as it may: one, or its $WATT tier's limit. | `{ "limit": 1, "running_instance_ids": ["ins_..."] }` |
| `instance_not_running` | 409 | none | An operation that needs a live machine on one that is not. | `{ "state": "stopped" }` |
| `instance_access_not_ready` | 409 | none | Access details requested before the machine answered. | `{ "state": "starting" }` |
| `ssh_key_required` | 422 | none | Rent attempted with no SSH key on the wallet. | `{ "ssh_key_count": 0 }` |
| `ssh_key_limit_reached` | 409 | none | Ten keys per wallet. | `{ "limit": 10 }` |
| `ssh_key_invalid` | 422 | none | Not a parseable OpenSSH public key, or an algorithm we refuse. | `{ "accepted_algorithms": ["ssh-ed25519", "ecdsa-sha2-nistp256", "ssh-rsa"], "min_rsa_bits": 3072 }` |
| `ssh_key_duplicate` | 409 | none | Same fingerprint already on this wallet. | `{ "ssh_key_id": "ssh_...", "fingerprint": "SHA256:..." }` |
| `provider_unavailable` | 503 | none | Every provider for the class is unreachable. Distinct from `machine_unavailable`, which means *we asked and there is none free*. | `{ "retry_after_seconds": 30 }` |

**`instance_stop` is idempotent.** Stopping a stopped instance returns `200` with the
instance's terminal state. There is no `instance_already_stopped` code, deliberately: a
client retrying a stop must never see an error, because the alternative is a client that
stops retrying while a meter runs.

---

## 8. Outputs

| Code | HTTP | Ledger | When | `details` |
|---|---|---|---|---|
| `model_unknown` | 404 | none | No such model slug, or state is `retired`. | `{ "slug": "picture-wide" }` |
| `model_unavailable` | 503 | none | Model exists, provider is down. | `{ "retry_after_seconds": 30 }` |
| `prompt_too_long` | 422 | none | Over `models.max_prompt_chars`. | `{ "max_chars": 2000, "chars": 4211 }` |
| `prompt_empty` | 422 | none | Empty or whitespace-only prompt. | null |
| `prompt_rejected` | 422 | **none** | Safety content screening rejected the **prompt**, before any work. Nothing was spent, ours or the provider's. | `{ "category": "..." }` |
| `output_blocked` | 451 | **reversed** | The output was made and screening rejected it. The user is **not** charged. The provider cost **stands**. | `{ "output_id": "out_...", "category": "...", "charged_uc": 0, "refunded_uc": 3000 }` |
| `output_failed` | 502 | **reversed** | Provider failed, timed out, or returned something unusable. Refunded automatically. | `{ "output_id": "out_...", "refunded_uc": 3000, "refund_entry_id": "led_..." }` |
| `output_not_ready` | 409 | charged | Read before the work finished. Not a failure; poll or use the event. | `{ "state": "running" }` |
| `output_expired` | 410 | charged | Past the 24-hour retention window. The bytes are gone; the receipt is not. | `{ "expired_at": "<rfc3339>", "receipt_id": "rcp_..." }` |
| `output_unit_count_invalid` | 422 | none | `unit_count` outside the model's bounds. | `{ "min": 1, "max": 12, "requested": 40 }` |
| `output_params_invalid` | 422 | none | `params` failed the model's schema. | `{ "fields": [ ... ] }` |

**`output_blocked` and `output_failed` both read `reversed`, not `none`.** Outputs charge
at quote time so that the price on the button is the price charged, which means the
charge happens before the risk. In return the reversal is automatic, unconditional, and
tested by a failure-injection suite. A user left out of pocket on a failed output is a
critical bug.

---

## 9. Chain and settlement

| Code | HTTP | Ledger | When | `details` |
|---|---|---|---|---|
| `authorization_invalid` | 422 | none | EIP-3009 authorisation fails verification: bad signature, wrong `to`, wrong value, wrong chain, outside its validity window. | `{ "reason": "wrong_recipient" }` |
| `authorization_replayed` | 409 | none | That `(authorizer, nonce)` pair already settled. | `{ "deposit_id": "dep_...", "settled_at": "<rfc3339>" }` |
| `transaction_reverted` | 409 | none | On-chain call reverted. | `{ "tx_hash": "0x..." }` |
| `chain_unavailable` | 503 | none | No healthy RPC. | `{ "retry_after_seconds": 15 }` |
| `seal_not_written` | 409 | none | Proof requested for an hour whose root is not on chain yet. | `{ "hour": "2026-11-27T14", "state": "pending" }` |
| `receipt_not_sealable` | 409 | none | Proof requested for a receipt still `open`. | `{ "state": "open" }` |

**Waiting for confirmations is not an error code.** A deposit below `REORG_WATCH_DEPTH`
is not failing — it is in a state, and the state is readable. `GET /v1/topups/{intent_id}`
returns the deposit with its `confirmations` count against the depth frozen in
[`data-model.md` §8.2](./data-model.md), so a client polls a number rather than catching a
409. There is no `confirmation_pending` code: a code in this table that no operation
returns would be a promise about behaviour that does not exist.

**Reorgs are not an error code.** A reorged deposit is handled by the ledger
(`deposit.reorged` → a compensating entry, see [`events.md`](./events.md)), not by
returning an error to a caller who is no longer there.

### 9.1 A payout is net of the cost of sending it

**The amount that leaves is the amount requested, less the gas cost of the transfer. A
payout that nets to zero or less is refused with `payout_below_network_fee`.**

Without netting, payouts are an attack on the treasury. `amount_uc` has `minimum: 1` (one
micro-credit, $0.000001), the treasury pays the gas, a wallet costs nothing to create,
and `payout_already_in_flight` is per wallet, so it does not bound anything done in
parallel. Pay one x402 quote, let the output fail, withdraw the refunded fraction of a
cent, and the platform makes an on-chain transfer and pays for it. A single $5 top-up is
five million of those.

A `$1` minimum would also close this, but it would contradict the published promise to
"take back what you do not spend" by stranding the change of anybody with forty cents
left. Netting keeps the promise (what you did not spend, less the cost of sending it)
and the attacker pays for the transfer they are forcing.

The fee is quoted at request time and recorded on the payout, so the user is told what
the transfer costs before they agree to it, and so the public books can show the
difference between what was taken off the balance and what arrived.

**And `payout_funds_not_final` is not `confirmation_pending` under another name.** Refusing a payout
*is* a refusal — the caller asked to move funds off the platform and was declined, so
there has to be something to return. Refusing to *read* a deposit that is still
confirming would be the orphan.

---

## 10. Rate limiting, abuse and system

| Code | HTTP | Ledger | When | `details` |
|---|---|---|---|---|
| `rate_limited` | 429 | none | Per-wallet, per-key, per-IP, per-x402-payer or per-host-token limit (`scope: "host_token"` on the host agent's routes). | `{ "scope": "api_key", "limit": 60, "window_seconds": 60, "retry_after_seconds": 12 }` |
| `concurrency_limited` | 429 | none | Too many in-flight requests for this credential: on the host agent's routes, more than two requests, or two job-feed long-polls, at once for one host token. | `{ "limit": 4, "retry_after_seconds": 1 }` |
| `abuse_detected` | 403 | none | Safety's detection fired on a rented machine or a usage pattern. | `{ "incident_id": "inc_...", "contact": "abuse@watt.locker" }` |
| `terms_violation` | 403 | none | Mining or scanning detected on a rented machine; the machine was killed. | `{ "incident_id": "inc_...", "instance_id": "ins_..." }` |
| `internal_error` | 500 | see below | Anything unhandled. **No `details`, ever.** | null |
| `service_unavailable` | 503 | none | Shedding load, or starting up. | `{ "retry_after_seconds": 5 }` |
| `dependency_unavailable` | 503 | none | A named-internally, unnamed-externally dependency is down. | `{ "retry_after_seconds": 10 }` |
| `not_implemented` | 501 | none | Route is in the contract and this deployment does not serve it yet. | null |

**`internal_error` and the ledger.** A 500 says nothing about the ledger, which is why no
guarantee is printed. The guarantee that *does* hold is structural: every money write is
one transaction (see [`ledger.md` §5](./ledger.md)), so a 500 leaves the ledger either
fully applied or not applied at all — never half. A client that gets a 500 on a mutating
call **retries with the same `Idempotency-Key`** and learns which it was.

---

## 11. HTTP status usage, fixed

| Status | Used for | Never used for |
|---|---|---|
| 200 | Successful read; successful idempotent no-op (e.g. stopping a stopped instance). | Creating a resource. |
| 201 | Resource created. `Location` header set. | Accepted-but-not-created. |
| 202 | Accepted, work continues asynchronously (output queued, payout submitted). | Anything synchronous. |
| 204 | Successful delete with no body. | Anything with a body. |
| 400 | Malformed request. | Business-rule failure. |
| 401 | No or bad credential. | Valid credential, wrong permission. |
| 402 | Money: balance, cap, x402. | Any non-money failure. |
| 403 | Valid credential, not allowed. | Missing credential. |
| 404 | Not found, or not visible. | A resource that exists and is forbidden — that is also 404. |
| 405 | Wrong method. | — |
| 409 | State conflict. | Validation failure. |
| 410 | Gone on purpose (expired output). | Not found. |
| 412 | Failed precondition header. | — |
| 413 | Body too large. | Prompt too long — that is 422. |
| 415 | Wrong content type. | — |
| 422 | Semantically wrong field. | Malformed JSON (400). |
| 429 | Rate limited. | Spend cap (402). |
| 451 | Screened out for legal/policy reasons. | Any other refusal. |
| 500 | Unhandled. | Anything you can name. |
| 501 | In the contract, not deployed. | Not in the contract (404). |
| 503 | Temporary, retry. | Permanent. |

**`spend_cap_exceeded` is 402, not 429.** A cap is money, not traffic. An agent with a $1
cap that tries to spend $5 must end the day having spent exactly $1, which depends on it
telling "out of budget" from "slow down".

---

## 12. Implementation notes for the error middleware

1. One module exports one `WattError` type and one factory per code. Nothing throws a
   bare `Error` across a route boundary.
2. The middleware maps unknown throws to `internal_error`, logs with the `request_id`,
   and never serialises the cause into the body.
3. `X-Request-Id` is set on **every** response, including 2xx, and is accepted as a
   request header for correlation (regenerated if it is not a plausible id).
4. A table-driven test asserts, for every code in this document, that the status matches
   column 2. That test is what keeps this file true.
5. Codes are additive-only. Removing or renumbering one is a breaking change to every
   client.

---

## 13. Community hosts

A host owns the GPU, its agent authenticates with a host token (`wh_…`), and the host is
paid a share of what customers are charged (`docs/marketplace.md`). Every code here is
refused before anything moves.

| Code | HTTP | Ledger | When | `details` |
|---|---|---|---|---|
| `host_token_invalid` | 401 | none | No live host token with that digest, or not a host token's shape. | null |
| `host_token_revoked` | 403 | none | The host revoked it. Distinct from invalid for `api_key_disabled`'s reason: "wrong token" and "the host pulled it" need different remedies. | `{ "revoked_at": "<rfc3339>" }` |
| `host_suspended` | 403 | none | The host, or this machine, is suspended, closed or retired. | `{ "reason": "…", "contact": "contact@watt.locker" }` |
| `host_machine_unregistered` | 409 | none | A heartbeat, a job feed or an event from a token never bound to a machine. Register first. | null |
| `host_agent_outdated` | 409 | none | Registration from an agent older than the platform accepts. Heartbeats and events for jobs it already has are still accepted. | `{ "agent_version": "0.0.9", "min_agent_version": "0.1.0" }` |
| `host_machine_busy` | 409 | none | The address, the port range or the GPU set changed while a job is open. | `{ "job_count": 1 }` |
| `host_seq_stale` | 409 | none | The request's `seq` is not greater than the last accepted. Resynchronise from it. | `{ "last_seq": 18234 }` |
| `host_requirements_unmet` | 422 | none | The machine does not meet the host requirements. Nothing is created and the token stays unbound. | `{ "unmet": [ { "requirement": "cuda_version", "found": "12.2", "required": ">=12.4" } ] }` |
| `host_payout_below_minimum` | 422 | none | Less than the payout minimum. | `{ "minimum_uc": 20000000, "requested_uc": 5000000 }` |
| `host_payout_exceeds_payable` | 422 | none | More than is payable now: what is owed, less what is still maturing, held under dispute or already requested. | `{ "payable_uc": 0, "maturing_uc": 0, "held_uc": 0, "requested_uc": 0 }` |
| `host_payout_in_flight` | 409 | none | The host already has a payout request open. | `{ "payout_request_id": "hpr_..." }` |
| `community_invite_required` | 403 | none | Hosting, or renting a community-hosted machine, is invite-only and this wallet is not invited. | `{ "role": "host" }` |
| `community_notice_required` | 422 | none | A wallet's first community-hosted rental did not name the notice it acknowledged. | `{ "notice_version": "2026-12-01" }` |
| `promotional_credit_not_accepted` | 402 | none | A community-hosted rental while the wallet holds granted credit. About money, so 402 (§11). | `{ "granted_uc": 3000000 }` |

`details.credentials` (§3) gains the value `host_token`: an agent route called with a
session or an API key is `401 unauthenticated` with `{ "credentials": ["host_token"] }`,
and a host token on any other route is `401 unauthenticated` naming the three it does
accept.
