# WATT — data model

**Status:** stable contract. Every table and every field.

**Implementation:** `src/db/**`. Modules read these tables and write only the ones they
own. Nothing writes `ledger_entries`, `ledger_postings` or `balances` except
`src/ledger`.

Related: [`ledger.md`](./ledger.md) · [`errors.md`](./errors.md) ·
[`openapi.yaml`](./openapi.yaml) · [`events.md`](./events.md)

---

## 1. Conventions that apply to every table

### 1.1 Identifiers

Every primary key is a **prefixed ULID**: a three- or four-letter type prefix, an
underscore, and a 26-character Crockford base32 ULID.

```
wal_01JDPQ7W8Z4X0V9M3K2YT6B5AC
```

ULIDs sort by creation time, which makes cursor pagination a plain `WHERE id > :cursor`
with no secondary sort key. The prefix means a misrouted id is caught by a type check
rather than by a wrong answer.

| Prefix | Table | Prefix | Table |
|---|---|---|---|
| `wal_` | `wallets` | `rcp_` | `receipts` |
| `ses_` | `sessions` | `sel_` | `seals` |
| `key_` | `api_keys` | `dep_` | `deposits` |
| `led_` | `ledger_entries` | `tui_` | `topup_intents` |
| `pst_` | `ledger_postings` | `pay_` | `payouts` |
| `hld_` | `holds` | `x4p_` | `x402_payments` |
| `idk_` | `idempotency_keys` | `pce_` | `provider_cost_entries` |
| `prv_` | `providers` | `evt_` | `event_outbox` |
| `mcl_` | `machine_classes` | `aud_` | `audit_log` |
| `mof_` | `machine_offers` | `inc_` | `incidents` |
| `ins_` | `instances` | `bkg_` | `bookings` *(reserved)* |
| `tck_` | `metering_ticks` | `mdl_` | `models` |
| `ssh_` | `ssh_keys` | `out_` | `outputs` |
| `hst_` | `hosts` | `hjb_` | `host_jobs` |
| `htk_` | `host_tokens` | `hck_` | `host_checks` |
| `hmc_` | `host_machines` | `hev_` | `host_events` |
| `hgm_` | `host_gpu_models` | `hdp_` | `host_disputes` |
| `hgp_` | `host_gpus` | `hpr_` | `host_payout_requests` |
| `cal_` | `community_allowlist` | `hpx_` | *no table:* the receipt subject of a withdrawn host payout's release mirror (§13.6) |

Public-facing short numbers (the `#0a41f7` on the hero receipt, the `#4192` on the
booking) are **display derivations**, not keys: the first six hex characters of the
receipt's `leaf_hash`. They are not unique and nothing looks anything up by them.

### 1.2 Time

| Rule | Detail |
|---|---|
| Storage | UTC timestamp with millisecond precision. Postgres `timestamptz(3)`. |
| Wire format | RFC 3339 with milliseconds and `Z`: `2026-11-27T14:02:20.118Z`. |
| Hour buckets | A string column, `char(13)`, formatted `YYYY-MM-DDTHH`, e.g. `2026-11-27T14`. A string, not a timestamp, so a seal's identity is unambiguous and indexable. |
| Day buckets | A `date` column holding the **UTC** date. Spend caps reset at UTC midnight. |
| `*_at` suffix | Every timestamp column ends `_at`. A column that does not end `_at` is not a time. |
| Clocks | Domain code never reads the clock inside a ledger transaction. `occurredAt` is always an argument. See [`ledger.md` §7.2](./ledger.md). |

### 1.3 Integers only — the explicit list

**These columns are integers and a float in one of them is a defect, not a rounding
quirk.** The rule is mechanical: a column whose name ends in any of the following is a
64-bit signed integer, and nothing else in the schema holds a quantity.

| Suffix | Unit | Example |
|---|---|---|
| `_uc` | micro-credits (1e-6 USD) | `amount_uc`, `daily_cap_uc`, `balance_uc` |
| `_uc_per_hour` | micro-credits per hour | `rate_uc_per_hour` |
| `_uc_per_unit` | micro-credits per output unit | `price_uc_per_unit` |
| `_seconds` | whole seconds | `metered_seconds` |
| `_ms` | whole milliseconds | `duration_ms` |
| `_gb` | whole gibibytes | `memory_gb`, `disk_gb` |
| `_count` | a count | `leaf_count`, `unit_count` |
| `_bytes` | bytes | `bytes` |
| `_seq` | monotonic sequence | `tick_seq` |
| `_decimals` | token decimal places | `asset_decimals` |
| `_bits` | key size | — |
| `_bps` | basis points, ten-thousandths of a whole | `share_bps` |
| `_per_mille` | thousandths of a whole | `utilization_per_mille` |

Plus, by name: `seq`, `version`, `block_number`, `log_index`, `confirmations`, `vcpus`,
`chain_id`, `hours`, `attempt_count`, `limit`, `width`, `height`, `priority`.

**There is no `numeric`, `decimal`, `real`, `double precision` or `money` column anywhere
in this schema.** A migration that adds one fails review, and
`test/harness/schema.test.ts` asserts it against the live catalog so review is not the
only guard.

> **A `bigint` column is not a defence against a float.** PostgreSQL silently rounds
> `2.5` to `3` on its way into one, half away from zero, which is upward in magnitude —
> the direction [`ledger.md` §3](./ledger.md) forbids. The only thing standing between a
> client sending `"amount_uc": 2.5` and a user being charged three micro-credits for two
> and a half is the request-edge check in `ledger.md` §2.1. Read that section before
> assuming the column type has you covered; it is measured, not asserted.

### 1.4 On-chain amounts are strings

A token amount is stored as **`text` holding a decimal integer of base units**, with its
decimal count in a sibling `*_decimals` column.

```
asset = 'USDG',  asset_amount = '3000',               asset_decimals = 6     -- 0.003 USDG
asset = 'ETH',   asset_amount = '1000000000000000',   asset_decimals = 18    -- 0.001 ETH
```

Why text and not a big integer column: 18-decimal values exceed 64 bits for large
amounts, the value is only ever compared for equality or handed to a chain library that
wants a string, and a `numeric` column invites someone to do arithmetic on it in SQL.
`CHECK (asset_amount ~ '^[0-9]{1,78}$')` keeps it honest.

### 1.5 Enumerations

No database `ENUM` types, and no TypeScript `enum` (Node's type stripping cannot erase
one — see `tsconfig.json`). Every enumerated column is `text` with a `CHECK` constraint
listing the values, and a matching `const` object plus union type in TypeScript. Adding a
value is a migration plus a one-line type change, and both show up in a diff.

### 1.6 Addresses and hashes

| Kind | Column type | Normalisation |
|---|---|---|
| EVM address | `char(42)` | `0x` + 40 **lowercase** hex. Checksummed input is accepted and lowercased on write. `CHECK (address ~ '^0x[0-9a-f]{40}$')`. |
| Transaction / block hash | `char(66)` | `0x` + 64 lowercase hex. |
| Secret digest | `char(64)` | Lowercase hex SHA-256. **A secret is never stored, only its digest.** |
| Merkle root / leaf | `char(66)` | `0x` + 64 lowercase hex. |
| SSH fingerprint | `varchar(64)` | `SHA256:` + base64, as `ssh-keygen -lf` prints it. |

### 1.7 Soft delete

Only three tables soft-delete, and they say so: `ssh_keys`, `api_keys`, `outputs`. Rows
with `deleted_at IS NOT NULL` are invisible to every API read. Nothing else deletes;
nothing in the ledger deletes under any circumstances.

### 1.8 Required on every table

Every table carries this column:

```text
created_at  timestamptz(3) NOT NULL DEFAULT now()
```

(That fence is `text`, not `sql`, on purpose: it is an illustration rather than a
statement, and `scripts/check-schema.ts` extracts every `sql` block in this document and
applies it to a real PostgreSQL instance. A fragment that is not a statement would break
that check, and the check is what stops this document drifting from something that can
actually be created.)

`updated_at` only where a row is actually mutated. A table with no `updated_at` is making
a claim: its rows are append-only.

---

## 2. Identity

### 2.1 `wallets`

```sql
CREATE TABLE wallets (
  id                  text         PRIMARY KEY,
  address             char(42)     NOT NULL,
  chain_id            bigint       NOT NULL,
  status              text         NOT NULL DEFAULT 'active',
  kind                text         NOT NULL DEFAULT 'user',
  sanctions_status    text         NOT NULL DEFAULT 'unchecked',
  sanctions_checked_at timestamptz(3),
  frozen_at           timestamptz(3),
  frozen_reason       text,
  first_seen_at       timestamptz(3) NOT NULL,
  last_seen_at        timestamptz(3),
  created_at          timestamptz(3) NOT NULL DEFAULT now(),
  updated_at          timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT wallets_address_fmt  CHECK (address ~ '^0x[0-9a-f]{40}$'),
  CONSTRAINT wallets_status_vals  CHECK (status IN ('active','frozen','closed')),
  CONSTRAINT wallets_kind_vals    CHECK (kind IN ('user','x402_payer','treasury','system')),
  CONSTRAINT wallets_sanctions_vals
    CHECK (sanctions_status IN ('unchecked','clear','flagged','blocked'))
);
CREATE UNIQUE INDEX wallets_address_chain ON wallets (address, chain_id);
```

| Field | Notes |
|---|---|
| `kind` | `x402_payer` is a wallet created implicitly by an x402 payment with no sign-in. It gets a real balance and real ledger entries — there is one ledger, not two. It has no sessions and no API keys. |
| `kind` upgrade | When the holder of an `x402_payer` address later signs in, the wallet's `kind` becomes `user` and its balance, ledger and receipts come with it. There is no second row and no transfer. This is what happens to the credit when an agent's x402 output fails: the refund lands on that wallet, and it is spendable by the next x402 call from the same address and claimable by signing in. Without this rule a refunded x402 payment would be money nobody can reach. |
| `status = 'frozen'` | Set by safety. All mutating calls → `wallet_frozen`. Reads of own data still work. |
| `sanctions_status = 'blocked'` | Deposits and payouts both refuse. Set by safety. |
| `sanctions_status = 'unchecked'` | **The default, and the reason the order of operations is not free.** Every wallet starts here and the column can only leave this value once something screens the address. So a cached determination read *before* a live screen refuses every first-time user, forever — the cache has nothing to return and `'unchecked'` is not `'clear'`. Screen, record, then read. The sequence, the six-hour inbound cache and why a payout never reuses one are in [`src/safety/policy.md`](../src/safety/policy.md) §5.2 and §5.2.1, which is where the pipeline lives; this column is only the record it writes. |

### 2.2 `auth_nonces`

```sql
CREATE TABLE auth_nonces (
  nonce          char(32)       PRIMARY KEY,      -- 128 bits, hex
  address        char(42)       NOT NULL,
  chain_id       bigint         NOT NULL,
  statement      text           NOT NULL,         -- the exact message presented for signing
  issued_at      timestamptz(3) NOT NULL,
  expires_at     timestamptz(3) NOT NULL,
  consumed_at    timestamptz(3),
  consumed_by_session_id text,
  created_at     timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT auth_nonces_address_fmt CHECK (address ~ '^0x[0-9a-f]{40}$')
);
CREATE INDEX auth_nonces_expiry ON auth_nonces (expires_at) WHERE consumed_at IS NULL;
```

Lifetime **120 seconds**. `statement` is stored because the signature is only meaningful
against the exact bytes presented; verification re-derives the message from this row and
never from client input. Consumed and expired rows are swept after 24 hours.

### 2.3 `sessions`

```sql
CREATE TABLE sessions (
  id             text           PRIMARY KEY,
  wallet_id      text           NOT NULL REFERENCES wallets(id),
  token_digest   char(64)       NOT NULL,          -- sha256 of the bearer token
  issued_at      timestamptz(3) NOT NULL,
  expires_at     timestamptz(3) NOT NULL,
  last_used_at   timestamptz(3),
  revoked_at     timestamptz(3),
  revoked_reason text,
  ip_digest      char(64),                         -- sha256(ip + daily salt); never the ip
  user_agent_digest char(64),
  created_at     timestamptz(3) NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sessions_token ON sessions (token_digest);
CREATE INDEX sessions_wallet ON sessions (wallet_id, expires_at DESC);
```

Session lifetime **30 days**, sliding on use by at most once per hour (so `last_used_at`
is not a write per request). The raw token is returned once, at sign-in, and never
stored. `ip_digest` is salted per day so the table is not a reverse-lookupable IP log.

### 2.4 `api_keys`

```sql
CREATE TABLE api_keys (
  id              text           PRIMARY KEY,
  wallet_id       text           NOT NULL REFERENCES wallets(id),
  label           varchar(64)    NOT NULL,
  key_prefix      varchar(16)    NOT NULL,         -- 'wk_' + first 8 chars, shown in lists
  key_digest      char(64)       NOT NULL,
  scopes          text           NOT NULL,         -- comma-separated, sorted; see below
  daily_cap_uc    bigint         NOT NULL,
  enabled         boolean        NOT NULL DEFAULT true,
  disabled_at     timestamptz(3),
  disabled_by     text,                            -- 'owner' | 'operator' | 'system'
  last_used_at    timestamptz(3),
  created_by_session_id text     REFERENCES sessions(id),
  deleted_at      timestamptz(3),
  created_at      timestamptz(3) NOT NULL DEFAULT now(),
  updated_at      timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT api_keys_cap_range CHECK (daily_cap_uc >= 0 AND daily_cap_uc <= 1000000000),
  CONSTRAINT api_keys_prefix_fmt CHECK (key_prefix LIKE 'wk\_%')
);
CREATE UNIQUE INDEX api_keys_digest ON api_keys (key_digest);
CREATE INDEX api_keys_wallet ON api_keys (wallet_id) WHERE deleted_at IS NULL;
```

| Field | Notes |
|---|---|
| Key format | `wk_` + 32 Crockford base32 characters. Returned **once**, at creation. Only the digest is stored. |
| `scopes` | Sorted comma-separated list from the fixed set: `balance:read`, `outputs:read`, `outputs:write`, `machines:read`, `machines:write`, `keys:read`, `receipts:read`, `ssh:read`, `ssh:write`. A key **can never** hold `keys:write` or `payouts:write` — an API key cannot mint another key or move money off the platform. That is a deliberate blast-radius limit. |
| `daily_cap_uc` | `0` means the key can read but never spend. Maximum $1,000/day. |
| `enabled` | **The kill switch.** Only the owning wallet, authenticated by a *session* (not by a key), may flip it. See `openapi.yaml` `POST /v1/keys/{id}/disable`. |
| `daily_cap_uc` changes | Take effect immediately, including mid-day, and apply against the **already-accumulated** `spent_uc`. Lowering a cap below today's spend blocks further spend today; it does not claw anything back. |

### 2.5 `api_key_daily_spend`

```sql
CREATE TABLE api_key_daily_spend (
  api_key_id   text    NOT NULL REFERENCES api_keys(id),
  utc_date     date    NOT NULL,
  spent_uc     bigint  NOT NULL DEFAULT 0,
  charge_count bigint  NOT NULL DEFAULT 0,
  updated_at   timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (api_key_id, utc_date),
  CONSTRAINT akds_nonneg CHECK (spent_uc >= 0)
);
```

The row is created on first spend of the day. It is **never decremented** — a refund does
not return budget. See [`ledger.md` §9.1 step 7](./ledger.md) for why, and tell users so
in the docs. This table plus `api_keys.daily_cap_uc` is the entire mechanism behind an
agent's daily spending cap.

### 2.6 `ssh_keys`

```sql
CREATE TABLE ssh_keys (
  id              text           PRIMARY KEY,
  wallet_id       text           NOT NULL REFERENCES wallets(id),
  label           varchar(64)    NOT NULL,
  algorithm       text           NOT NULL,
  public_key      text           NOT NULL,         -- full OpenSSH authorized_keys line
  fingerprint     varchar(64)    NOT NULL,         -- 'SHA256:...'
  deleted_at      timestamptz(3),
  created_at      timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT ssh_alg_vals CHECK (algorithm IN
    ('ssh-ed25519','ecdsa-sha2-nistp256','ecdsa-sha2-nistp384','ssh-rsa'))
);
CREATE UNIQUE INDEX ssh_keys_fp ON ssh_keys (wallet_id, fingerprint) WHERE deleted_at IS NULL;
```

Ten live keys per wallet, enforced in the API (`ssh_key_limit_reached`). `ssh-rsa` is
accepted only at 3072 bits or more.

---

## 3. The ledger

### 3.1 `balances`

```sql
CREATE TABLE balances (
  wallet_id      text    PRIMARY KEY REFERENCES wallets(id),
  balance_uc     bigint  NOT NULL DEFAULT 0,
  held_uc        bigint  NOT NULL DEFAULT 0,
  refundable_uc  bigint  NOT NULL DEFAULT 0,
  lifetime_charged_uc  bigint NOT NULL DEFAULT 0,
  lifetime_credited_uc bigint NOT NULL DEFAULT 0,
  low_notified_at timestamptz(3),
  version        bigint  NOT NULL DEFAULT 0,
  updated_at     timestamptz(3) NOT NULL DEFAULT now(),
  created_at     timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT balances_nonneg      CHECK (balance_uc >= 0),
  CONSTRAINT balances_held_range   CHECK (held_uc >= 0 AND held_uc <= balance_uc),
  CONSTRAINT balances_refundable_range
    CHECK (refundable_uc >= 0 AND refundable_uc <= balance_uc)
);
```

**This table is a cache.** `ledger_postings` is the truth. The three `CHECK` constraints
are the last line of defence: a bug that would overdraw an account fails the insert rather
than producing a negative balance. Invariants I1–I3 and I5 in
[`ledger.md` §11](./ledger.md) are about this table.

`version` increments on every write and is returned as the balance `ETag`, so the
dashboard can show a meter that never goes backwards.

### 3.2 `ledger_entries`

```sql
CREATE TABLE ledger_entries (
  id                 text           PRIMARY KEY,
  seq                bigserial      NOT NULL,
  wallet_id          text           NOT NULL REFERENCES wallets(id),
  kind               text           NOT NULL,
  direction          text           NOT NULL,
  amount_uc          bigint         NOT NULL,
  provider_cost_uc   bigint         NOT NULL DEFAULT 0,
  balance_after_uc   bigint         NOT NULL,
  product_line       text,
  source             text           NOT NULL DEFAULT 'balance',
  ref_type           text           NOT NULL,
  ref_id             text           NOT NULL,
  receipt_id         text           NOT NULL REFERENCES receipts(id),
  api_key_id         text           REFERENCES api_keys(id),
  idempotency_key_id text           REFERENCES idempotency_keys(id),
  reverses_entry_id  text           REFERENCES ledger_entries(id),
  booking_id         text,                          -- reserved for bookings
  cost_basis         jsonb          NOT NULL,
  occurred_at        timestamptz(3) NOT NULL,
  created_at         timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT le_kind_vals CHECK (kind IN
    ('machine_meter','output','deposit','payout','grant',
     'output_failed','output_blocked','instance_dropped','meter_correction',
     'payment_reversal','goodwill','adjustment')),
  CONSTRAINT le_direction_vals CHECK (direction IN ('debit_user','credit_user')),
  CONSTRAINT le_amount_positive CHECK (amount_uc > 0),
  CONSTRAINT le_cost_nonneg     CHECK (provider_cost_uc >= 0),
  CONSTRAINT le_source_vals     CHECK (source IN ('balance','x402','booking','grant')),
  CONSTRAINT le_ref_type_vals   CHECK (ref_type IN
    ('instance','output','deposit','payout','adjustment')),
  CONSTRAINT le_product_line_vals CHECK (product_line IS NULL
    OR product_line IN ('machine','output'))
);
CREATE UNIQUE INDEX ledger_entries_seq ON ledger_entries (seq);
CREATE INDEX ledger_entries_wallet_time ON ledger_entries (wallet_id, occurred_at DESC, id DESC);
CREATE INDEX ledger_entries_ref ON ledger_entries (ref_type, ref_id);
CREATE INDEX ledger_entries_receipt ON ledger_entries (receipt_id);
CREATE INDEX ledger_entries_occurred ON ledger_entries (occurred_at);
```

| Field | Notes |
|---|---|
| `amount_uc` | **Always positive.** The direction is in `direction`, not in the sign. A signed amount column is how you end up with a `-0` and an argument. |
| `direction` | `debit_user` reduces `balances.balance_uc`; `credit_user` increases it. |
| `amount_uc > 0` | Enforced by constraint. Zero-value charges write no entry at all — [`ledger.md` §4.4](./ledger.md). |
| `seq` | A gapless monotonic counter, used as the stable ordering for the public meter and for reconciliation checkpoints. |
| `cost_basis` | The `CostBasis` from `charge()`, verbatim: `{"unit":"second","rate_uc_per_hour":210000,"seconds_from":0,"seconds_to":9}`. This is what lets the public books recompute any charge from first principles and what lets a user check their own line. |
| `reverses_entry_id` | Set on refunds. The target of invariant I10. |
| **Immutability** | `ledger_entries` is **append-only**. No `UPDATE`, no `DELETE`, no `updated_at`. Enforce it with a database rule or trigger, not a code convention. A correction is a new entry. |

### 3.3 `ledger_postings`

```sql
CREATE TABLE ledger_postings (
  id          text    PRIMARY KEY,
  entry_id    text    NOT NULL REFERENCES ledger_entries(id),
  leg         smallint NOT NULL,                   -- 0..3, position within the entry
  account     text    NOT NULL,
  account_ref text,
  amount_uc   bigint  NOT NULL,                   -- positive = debit, negative = credit
  occurred_at timestamptz(3) NOT NULL,
  created_at  timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT lp_account_vals CHECK (account IN
    ('user_balance','revenue','provider_cost','provider_payable',
     'deposits_clearing','payouts_clearing','promotions','writeoffs')),
  CONSTRAINT lp_nonzero CHECK (amount_uc <> 0)
);
CREATE UNIQUE INDEX ledger_postings_leg ON ledger_postings (entry_id, leg);
CREATE INDEX ledger_postings_account ON ledger_postings (account, account_ref, occurred_at);
CREATE INDEX ledger_postings_entry ON ledger_postings (entry_id);
```

Posting shapes are fixed in [`ledger.md` §4.2](./ledger.md). `Σ amount_uc = 0` per entry
is invariant I4; it is asserted in the property test and in the nightly reconciliation,
and it cannot be a column constraint because it spans rows.

`occurred_at` is denormalised from the entry so the public books' aggregations touch one table.

### 3.4 `provider_cost_entries`

```sql
CREATE TABLE provider_cost_entries (
  id           text    PRIMARY KEY,
  entry_id     text    NOT NULL REFERENCES ledger_entries(id),
  provider_id  text    NOT NULL REFERENCES providers(id),
  ref_type     text    NOT NULL,
  ref_id       text    NOT NULL,
  cost_uc      bigint  NOT NULL,
  basis        text    NOT NULL,
  basis_detail jsonb   NOT NULL,
  occurred_at  timestamptz(3) NOT NULL,
  created_at   timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT pce_cost_positive CHECK (cost_uc > 0),
  CONSTRAINT pce_basis_vals CHECK (basis IN ('actual','estimated','reconciled'))
);
CREATE UNIQUE INDEX provider_cost_entries_entry ON provider_cost_entries (entry_id);
CREATE INDEX provider_cost_entries_provider ON provider_cost_entries (provider_id, occurred_at);
```

One row per charge entry with a cost. Invariant I7. `basis`:

- `estimated` — from the catalog or the model registry. The normal case at charge time.
- `actual` — the provider told us this unit's cost.
- `reconciled` — adjusted later against a provider invoice, which writes a *new*
  `ledger_entries` row of kind `adjustment`; this row's `basis` is updated to
  `reconciled` and `basis_detail` records both figures.

This is the only table in the ledger family that is ever updated, and only on that one
field. The public books publish margin on the `estimated` figures and label them, rather
than wait for invoices: a number that moves slightly when an invoice lands is accurate,
and a blank is not.

### 3.5 `holds`

```sql
CREATE TABLE holds (
  id           text    PRIMARY KEY,
  wallet_id    text    NOT NULL REFERENCES wallets(id),
  amount_uc    bigint  NOT NULL,
  reason       text    NOT NULL,
  ref_type     text    NOT NULL,
  ref_id       text    NOT NULL,
  state        text    NOT NULL DEFAULT 'active',
  expires_at   timestamptz(3) NOT NULL,
  released_at  timestamptz(3),
  created_at   timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT holds_amount_positive CHECK (amount_uc > 0),
  CONSTRAINT holds_state_vals CHECK (state IN ('active','released','expired')),
  CONSTRAINT holds_reason_vals CHECK (reason IN ('instance_start','payout_pending'))
);
CREATE INDEX holds_wallet_active ON holds (wallet_id) WHERE state = 'active';
CREATE INDEX holds_expiry ON holds (expires_at) WHERE state = 'active';
```

A hold writes **no ledger entry** — it is not a money movement. See
[`ledger.md` §10](./ledger.md). `balances.held_uc` is the sum of active holds; that
equality is invariant I2's companion and is checked nightly.

### 3.6 `idempotency_keys`

```sql
CREATE TABLE idempotency_keys (
  id                text           PRIMARY KEY,
  scope             text           NOT NULL,       -- wallet id, or 'x402:0x…'
  key               varchar(255)   NOT NULL,
  method            varchar(8)     NOT NULL,
  path              varchar(255)   NOT NULL,
  request_digest    char(64)       NOT NULL,
  state             text           NOT NULL DEFAULT 'in_flight',
  response_status   smallint,
  response_body     text,                          -- the exact bytes sent
  response_headers  jsonb,
  entry_id          text           REFERENCES ledger_entries(id),
  expires_at        timestamptz(3) NOT NULL,
  completed_at      timestamptz(3),
  created_at        timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT idk_state_vals CHECK (state IN ('in_flight','completed')),
  CONSTRAINT idk_key_fmt CHECK (key ~ '^[A-Za-z0-9_.:-]{8,255}$')
);
CREATE UNIQUE INDEX idempotency_unique ON idempotency_keys (scope, method, path, key);
CREATE INDEX idempotency_expiry ON idempotency_keys (expires_at);
```

Retention **7 days** (`expires_at = created_at + 7 days`). `response_body` holds the exact
serialised bytes so a replay writes them out rather than re-serialising. Statuses `>= 500`
and `429` are never stored — [`ledger.md` §6.3](./ledger.md).

The unique index is what makes the in-flight race safe: a concurrent duplicate loses the
insert and gets `idempotency_request_in_flight`.

---

## 4. Providers and the machine catalog

### 4.1 `providers`

```sql
CREATE TABLE providers (
  id            text    PRIMARY KEY,
  slug          varchar(32) NOT NULL,
  display_name  varchar(64) NOT NULL,
  kind          text    NOT NULL,
  enabled       boolean NOT NULL DEFAULT true,
  priority      integer NOT NULL DEFAULT 100,      -- lower is tried first
  settlement    text    NOT NULL DEFAULT 'fiat_invoice',
  created_at    timestamptz(3) NOT NULL DEFAULT now(),
  updated_at    timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT providers_kind_vals CHECK (kind IN ('compute','model')),
  CONSTRAINT providers_settlement_vals CHECK (settlement IN ('fiat_invoice','prepaid','on_chain'))
);
CREATE UNIQUE INDEX providers_slug ON providers (slug);
```

`slug` never appears in an API response or an error message. Which vendor served a
machine is not the customer's business and naming it in an error leaks a commercial
relationship. The harness provider has slug `fake`.

### 4.2 `machine_classes`

The published catalog. One row per machine type we sell, independent of who supplies it.

```sql
CREATE TABLE machine_classes (
  id                       text        PRIMARY KEY,
  slug                     varchar(32) NOT NULL,   -- 'rtx4090-24', 'h100-80'
  display_name             varchar(64) NOT NULL,   -- 'rtx 4090'
  memory_gb                integer     NOT NULL,
  vcpus                    integer     NOT NULL,
  ram_gb                   integer     NOT NULL,
  disk_gb                  integer     NOT NULL,
  rate_uc_per_hour         bigint      NOT NULL,
  provider_cost_uc_per_hour bigint     NOT NULL,
  state                    text        NOT NULL DEFAULT 'listed',
  sort_order               integer     NOT NULL DEFAULT 0,
  rate_updated_at          timestamptz(3) NOT NULL,
  created_at               timestamptz(3) NOT NULL DEFAULT now(),
  updated_at               timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT mc_rate_positive CHECK (rate_uc_per_hour > 0),
  CONSTRAINT mc_cost_nonneg   CHECK (provider_cost_uc_per_hour >= 0),
  CONSTRAINT mc_memory_positive CHECK (memory_gb > 0),
  CONSTRAINT mc_state_vals CHECK (state IN ('listed','hidden','retired'))
);
CREATE UNIQUE INDEX machine_classes_slug ON machine_classes (slug);
CREATE INDEX machine_classes_listed ON machine_classes (sort_order) WHERE state = 'listed';
```

| Field | Notes |
|---|---|
| `rate_uc_per_hour` | The **published** price. Integer micro-credits per hour; `$0.21/hr` is `210000`. The per-second figure on the site is a display derivation, never a stored or computed money value. |
| `provider_cost_uc_per_hour` | The best current cost figure, from the cheapest enabled offer. Feeds `provider_cost_entries.basis = 'estimated'`. |
| `state = 'retired'` | `machine_class_unknown` on lookup. Existing instances keep running at their locked rate. |
| Rate changes | Never affect a running instance. `instances.rate_uc_per_hour` is locked at start. |
| `memory_gb` | What `watt/auto` matches against. |

There is **no** `min_billable_seconds` column, on purpose. Billing granularity is one
second with no minimum, because "nine seconds or nine hours, same rate, no rounding up to
the hour" is a product promise and a column that could hold `60` is an invitation.

### 4.3 `machine_offers`

Per-provider availability and cost. Catalog sync writes here; `machine_classes` is derived.

```sql
CREATE TABLE machine_offers (
  id                       text        PRIMARY KEY,
  machine_class_id         text        NOT NULL REFERENCES machine_classes(id),
  provider_id              text        NOT NULL REFERENCES providers(id),
  provider_sku             varchar(128) NOT NULL,
  region                   varchar(32),
  available                boolean     NOT NULL DEFAULT false,
  available_count          integer     NOT NULL DEFAULT 0,
  provider_cost_uc_per_hour bigint     NOT NULL,
  observed_at              timestamptz(3) NOT NULL,
  created_at               timestamptz(3) NOT NULL DEFAULT now(),
  updated_at               timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT mo_cost_nonneg CHECK (provider_cost_uc_per_hour >= 0),
  CONSTRAINT mo_count_nonneg CHECK (available_count >= 0)
);
CREATE UNIQUE INDEX machine_offers_sku ON machine_offers (provider_id, provider_sku, region);
CREATE INDEX machine_offers_class ON machine_offers (machine_class_id, available, provider_cost_uc_per_hour);
```

An offer older than **10 minutes** (`observed_at`) is treated as unavailable regardless of
the flag, so a dead sync job fails closed rather than selling capacity that is gone.

---

## 5. Instances and metering

### 5.1 `instances`

```sql
CREATE TABLE instances (
  id                   text           PRIMARY KEY,
  wallet_id            text           NOT NULL REFERENCES wallets(id),
  api_key_id           text           REFERENCES api_keys(id),
  machine_class_id     text           NOT NULL REFERENCES machine_classes(id),
  provider_id          text           REFERENCES providers(id),
  provider_instance_id varchar(128),
  requested            jsonb          NOT NULL,
  state                text           NOT NULL DEFAULT 'requested',
  rate_uc_per_hour     bigint         NOT NULL,
  hold_id              text           REFERENCES holds(id),
  booking_id           text,                        -- reserved for bookings
  attempt_count        integer        NOT NULL DEFAULT 0,
  requested_at         timestamptz(3) NOT NULL,
  answered_at          timestamptz(3),
  stopped_at           timestamptz(3),
  stop_reason          text,
  metered_seconds      bigint         NOT NULL DEFAULT 0,
  charged_uc           bigint         NOT NULL DEFAULT 0,
  provider_cost_uc     bigint         NOT NULL DEFAULT 0,
  last_tick_seq        bigint         NOT NULL DEFAULT 0,
  last_tick_at         timestamptz(3),
  low_balance_notified_at timestamptz(3),
  access               jsonb,
  created_at           timestamptz(3) NOT NULL DEFAULT now(),
  updated_at           timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT ins_state_vals CHECK (state IN
    ('requested','provisioning','starting','running','stopping','stopped','failed')),
  CONSTRAINT ins_stop_reason_vals CHECK (stop_reason IS NULL OR stop_reason IN
    ('user','balance_exhausted','provider_dropped','never_answered',
     'terms_violation','operator','expired')),
  CONSTRAINT ins_rate_positive CHECK (rate_uc_per_hour > 0),
  CONSTRAINT ins_metered_nonneg CHECK (metered_seconds >= 0),
  CONSTRAINT ins_charged_nonneg CHECK (charged_uc >= 0),
  -- a machine that never answered can never have been metered
  CONSTRAINT ins_never_answered_never_charged
    CHECK (answered_at IS NOT NULL OR (metered_seconds = 0 AND charged_uc = 0))
);
CREATE INDEX instances_wallet ON instances (wallet_id, requested_at DESC);
CREATE UNIQUE INDEX instances_one_running ON instances (wallet_id)
  WHERE state IN ('requested','provisioning','starting','running','stopping');
CREATE INDEX instances_live ON instances (state) WHERE state IN ('running','starting','stopping');
```

Two constraints here are doing real work:

- **`ins_never_answered_never_charged`** is the promise "a machine that never
  answered is never charged", written as a thing the database refuses rather than a thing
  the code remembers. Invariant I13.
- **`instances_one_running`** is "one running machine per wallet at launch", as a partial
  unique index. A race produces a unique violation, which the API maps to
  `instance_limit_reached`. It is not a `SELECT count(*)` followed by an insert.

**More than one machine per wallet (`0004`).** A wallet that holds enough $WATT may run
more than one machine at once (`docs/token/TIERS.md`). The limit stays a unique index
rather than becoming a count: each live machine takes a numbered slot, the index refuses
two live machines of one wallet in one slot, and the API hands out the lowest free slot
up to the wallet's limit. A wallet with no tier is only ever offered slot 1, which is the
rule above unchanged.

**A key that cannot pay (`0005`).** A machine rented with an API key is stopped when that
key reaches its daily cap (`spend_cap_reached`) or is disabled or deleted
(`key_disabled`), because a machine that cannot be billed must not keep running. Two
stop reasons say so.

```sql migration=0005
ALTER TABLE instances DROP CONSTRAINT ins_stop_reason_vals;
ALTER TABLE instances ADD CONSTRAINT ins_stop_reason_vals CHECK (stop_reason IS NULL OR stop_reason IN
    ('user','balance_exhausted','provider_dropped','never_answered',
     'terms_violation','operator','expired','spend_cap_reached','key_disabled'));
```

```sql migration=0004
ALTER TABLE instances ADD COLUMN live_slot smallint NOT NULL DEFAULT 1;
ALTER TABLE instances ADD CONSTRAINT ins_live_slot_range CHECK (live_slot BETWEEN 1 AND 8);
DROP INDEX instances_one_running;
CREATE UNIQUE INDEX instances_one_running ON instances (wallet_id, live_slot)
  WHERE state IN ('requested','provisioning','starting','running','stopping');
```

| Field | Notes |
|---|---|
| `requested` | The original ask, verbatim: `{"class":"rtx4090-24"}` or `{"auto":true,"min_memory_gb":24}`. Kept so a retry onto a different class is explicable. |
| `answered_at` | **The meter's zero.** Set when the machine answers, not when it is allocated. |
| `state = 'failed'` | The machine never answered on either attempt. `answered_at` stays null. The API returns `instance_start_failed` with `charged_uc: 0`. |
| `attempt_count` | `1` or `2`. "Retry once on the next cheapest machine with at least the same memory." A retry may land on a different `machine_class_id`; `rate_uc_per_hour` is then re-locked to the new class's rate **before** the meter starts, and never after. |
| `access` | `{"ssh":{"host":"…","port":22,"user":"root"},"tunnel":{"url":"…","expires_at":"…"}}`. Returned only through `GET /v1/instances/{id}/access`, never in a list. |
| `charged_uc` | A denormalised sum of this instance's ticks, for display. The ledger is still the truth; a nightly job compares them. |

### 5.2 `metering_ticks`

```sql
CREATE TABLE metering_ticks (
  id                 text           PRIMARY KEY,
  instance_id        text           NOT NULL REFERENCES instances(id),
  wallet_id          text           NOT NULL REFERENCES wallets(id),
  tick_seq           bigint         NOT NULL,
  cumulative_seconds bigint         NOT NULL,
  seconds_delta      bigint         NOT NULL,
  rate_uc_per_hour   bigint         NOT NULL,
  amount_uc          bigint         NOT NULL,
  provider_cost_uc   bigint         NOT NULL DEFAULT 0,
  receipt_id         text           NOT NULL REFERENCES receipts(id),
  ledger_entry_id    text           REFERENCES ledger_entries(id),
  booking_id         text,                           -- reserved for bookings
  through_at         timestamptz(3) NOT NULL,
  is_final           boolean        NOT NULL DEFAULT false,
  created_at         timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT mt_nonneg CHECK (cumulative_seconds >= 0 AND seconds_delta >= 0
                              AND amount_uc >= 0 AND provider_cost_uc >= 0),
  -- a zero tick must not point at an entry, because no entry was written for it
  CONSTRAINT mt_zero_has_no_entry CHECK (amount_uc > 0 OR ledger_entry_id IS NULL)
);
CREATE UNIQUE INDEX metering_ticks_seq ON metering_ticks (instance_id, tick_seq);
CREATE INDEX metering_ticks_instance ON metering_ticks (instance_id, tick_seq);
```

`metering_ticks_seq` is what makes a duplicate or late provider stop harmless: the tick
loop computes `tick_seq` from `instances.last_tick_seq + 1` inside the same transaction,
and a second arrival for the same sequence loses the insert.

`amount_uc` is the **delta**, computed by `tickDeltaUc()` in
[`ledger.md` §3.1](./ledger.md). `cumulative_seconds` is stored so the identity
`Σ seconds_delta = cumulative_seconds` of the final tick is checkable from the table
alone, which is how compute proves the meter cannot run after the instance ended.

`mt_zero_has_no_entry` encodes [`ledger.md` §4.4](./ledger.md): a zero tick is recorded
and writes no money, so it must not claim an entry.

**The converse is deliberately not a constraint**, and the reason is worth understanding
before anyone tightens it. [`ledger.md` §7.3](./ledger.md) requires the tick row to be
written **before** `charge()` runs, because the tick is the idempotency anchor —
`meter:<instance_id>:<tick_seq>` — and the sequence number has to exist to be in the key.
So a tick with `amount_uc > 0` and `ledger_entry_id IS NULL` is a legal, transient state,
and a crash in that window leaves one behind. A `CHECK` requiring the entry id would make
the sequence in §7.3 impossible, and PostgreSQL cannot defer a `CHECK` to the end of a
transaction.

What resolves it is not a constraint but a sweeper: `scripts/reconcile.sql` reports any
tick older than five minutes that still has no entry, and the fix is to call `charge()`
again with the same key, which either completes the charge or returns the one that
already happened. The transient state is visible rather than forbidden, which is the
correct trade when the alternative is a charge that nothing can find.

**There is no row after `is_final = true`.** A tick loop that wakes after the final tick
reads `is_final` and exits. Combined with `instances.stopped_at` being set in the same
transaction as the final tick, that is the "meter cannot run after the instance ended"
guarantee, including a provider that reports the stop late or twice.

---

## 6. Models and outputs

### 6.1 `models`

```sql
CREATE TABLE models (
  id                        text        PRIMARY KEY,
  slug                      varchar(48) NOT NULL,   -- 'picture-wide', 'clip-5s', 'voice-100w'
  display_name              varchar(64) NOT NULL,
  kind                      text        NOT NULL,
  what_you_get              varchar(96) NOT NULL,   -- 'one image, 1024 x 1024'
  unit                      text        NOT NULL,
  price_uc_per_unit         bigint      NOT NULL,
  provider_cost_uc_per_unit bigint      NOT NULL,
  provider_id               text        NOT NULL REFERENCES providers(id),
  provider_model_ref        varchar(128) NOT NULL,
  max_prompt_chars          integer     NOT NULL DEFAULT 2000,
  min_unit_count            integer     NOT NULL DEFAULT 1,
  max_unit_count            integer     NOT NULL DEFAULT 1,
  params_schema             jsonb       NOT NULL DEFAULT '{}',
  output_content_type       varchar(64) NOT NULL,
  state                     text        NOT NULL DEFAULT 'listed',
  sort_order                integer     NOT NULL DEFAULT 0,
  created_at                timestamptz(3) NOT NULL DEFAULT now(),
  updated_at                timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT models_kind_vals CHECK (kind IN ('image','clip','voice')),
  CONSTRAINT models_unit_vals CHECK (unit IN ('image','five_seconds','hundred_words')),
  CONSTRAINT models_price_positive CHECK (price_uc_per_unit > 0),
  CONSTRAINT models_cost_nonneg CHECK (provider_cost_uc_per_unit >= 0),
  CONSTRAINT models_state_vals CHECK (state IN ('listed','hidden','retired')),
  CONSTRAINT models_unit_count_range CHECK (min_unit_count >= 1
    AND max_unit_count >= min_unit_count)
);
CREATE UNIQUE INDEX models_slug ON models (slug);
```

`what_you_get` is plain language for the price table — "one image, 1024 × 1024", never a
model name. `provider_model_ref` never leaves the server.

**Margin is known per unit** because both `price_uc_per_unit` and
`provider_cost_uc_per_unit` are required and positive-or-zero on the same row. The public
books depend on that, and it is enforced by `NOT NULL`.

### 6.2 `outputs`

```sql
CREATE TABLE outputs (
  id               text           PRIMARY KEY,
  wallet_id        text           NOT NULL REFERENCES wallets(id),
  api_key_id       text           REFERENCES api_keys(id),
  model_id         text           NOT NULL REFERENCES models(id),
  kind             text           NOT NULL,
  unit_count       integer        NOT NULL,
  quoted_uc        bigint         NOT NULL,
  charged_uc       bigint         NOT NULL DEFAULT 0,
  refunded_uc      bigint         NOT NULL DEFAULT 0,
  provider_cost_uc bigint         NOT NULL DEFAULT 0,
  state            text           NOT NULL DEFAULT 'quoted',
  failure_code     text,
  prompt_digest    char(64)       NOT NULL,
  prompt_chars     integer        NOT NULL,
  prompt           text,
  params           jsonb          NOT NULL DEFAULT '{}',
  screening_state  text           NOT NULL DEFAULT 'pending',
  screening_at     timestamptz(3),
  screening_detail jsonb,
  storage_key      varchar(255),
  content_type     varchar(64),
  bytes            bigint,
  width            integer,
  height           integer,
  duration_ms      bigint,
  receipt_id       text           REFERENCES receipts(id),
  ledger_entry_id  text           REFERENCES ledger_entries(id),
  refund_entry_id  text           REFERENCES ledger_entries(id),
  x402_payment_id  text,
  source           text           NOT NULL DEFAULT 'balance',
  started_at       timestamptz(3),
  completed_at     timestamptz(3),
  expires_at       timestamptz(3) NOT NULL,
  deleted_at       timestamptz(3),
  created_at       timestamptz(3) NOT NULL DEFAULT now(),
  updated_at       timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT out_kind_vals CHECK (kind IN ('image','clip','voice')),
  CONSTRAINT out_state_vals CHECK (state IN
    ('quoted','queued','running','screening','ready','failed','blocked','expired','deleted')),
  CONSTRAINT out_screening_vals CHECK (screening_state IN
    ('pending','clear','rejected')),
  CONSTRAINT out_source_vals CHECK (source IN ('balance','x402')),
  CONSTRAINT out_amounts_nonneg CHECK (quoted_uc > 0 AND charged_uc >= 0
    AND refunded_uc >= 0 AND provider_cost_uc >= 0),
  CONSTRAINT out_refund_le_charge CHECK (refunded_uc <= charged_uc),
  -- a terminal failure must leave the user whole
  CONSTRAINT out_failed_is_free CHECK (
    state NOT IN ('failed','blocked') OR refunded_uc = charged_uc),
  -- an output the user can fetch was screened, and the screen came back clear
  CONSTRAINT out_delivered_was_screened CHECK (
    state <> 'ready' OR screening_state = 'clear')
);
CREATE INDEX outputs_wallet ON outputs (wallet_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX outputs_expiry ON outputs (expires_at) WHERE state = 'ready';
CREATE INDEX outputs_state ON outputs (state) WHERE state IN ('queued','running','screening');
```

| Field | Notes |
|---|---|
| `quoted_uc` | `price_uc_per_unit × unit_count`, locked when the output is created. **The number on the button.** A later price change never touches it. |
| `prompt` | Nullable. Retained only for the 24-hour window, then nulled by the same sweep that deletes the bytes. `prompt_digest` outlives it, so a repeated abusive prompt is still recognisable to safety without us keeping everybody's text. |
| `expires_at` | `created_at + 24 hours`. The sweep sets `state = 'expired'`, nulls `prompt`, and deletes the stored object. **The receipt survives** — the money record is permanent, the content is not. |
| `out_failed_is_free` | "A failed output is free, enforced in the ledger, not in the UI" — as a constraint. A `failed` or `blocked` row with an unrefunded charge cannot exist. |
| `source = 'x402'` | The payer has an `x402_payer` wallet; the ledger path is identical. |
| `out_delivered_was_screened` | `ready` is the one state in which a user can fetch the bytes, and it is reachable only through a `clear` screen. It is in the schema rather than in the screening pipeline because a new code path can bypass a pipeline and cannot bypass a `CHECK`, which is also why `out_failed_is_free` lives here. |
| no `'skipped'` | `screening_state` has three values, and "we did not screen this one" is not among them. A delivered output carrying such a value would mean something bypassed the screen. The value is **absent rather than constrained around**: a value that exists only to be forbidden reads as available to whoever adds the next path. |

---

## 7. Receipts and seals

### 7.1 `receipts`

```sql
CREATE TABLE receipts (
  id               text           PRIMARY KEY,
  wallet_id        text           NOT NULL REFERENCES wallets(id),
  kind             text           NOT NULL,
  ref_type         text           NOT NULL,
  ref_id           text           NOT NULL,
  hour             char(13)       NOT NULL,         -- 'YYYY-MM-DDTHH', UTC
  amount_uc        bigint         NOT NULL DEFAULT 0,
  provider_cost_uc bigint         NOT NULL DEFAULT 0,
  entry_count      integer        NOT NULL DEFAULT 0,
  direction        text           NOT NULL,
  state            text           NOT NULL DEFAULT 'open',
  line             jsonb          NOT NULL,
  leaf_hash        char(66),
  seal_hour        char(13)       REFERENCES seals(hour),
  leaf_index       integer,
  opened_at        timestamptz(3) NOT NULL,
  finalized_at     timestamptz(3),
  sealed_at        timestamptz(3),
  created_at       timestamptz(3) NOT NULL DEFAULT now(),
  updated_at       timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT rcp_kind_vals CHECK (kind IN
    ('machine','output','deposit','payout','refund','grant','adjustment')),
  CONSTRAINT rcp_direction_vals CHECK (direction IN ('debit_user','credit_user')),
  CONSTRAINT rcp_state_vals CHECK (state IN ('open','final','sealed')),
  CONSTRAINT rcp_hour_fmt CHECK (hour ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}$'),
  CONSTRAINT rcp_final_has_hash CHECK (state = 'open' OR leaf_hash IS NOT NULL),
  CONSTRAINT rcp_sealed_has_seal CHECK (state <> 'sealed' OR seal_hour IS NOT NULL)
);
CREATE UNIQUE INDEX receipts_subject_hour ON receipts (ref_type, ref_id, hour, kind);
CREATE INDEX receipts_wallet ON receipts (wallet_id, opened_at DESC);
CREATE INDEX receipts_hour_state ON receipts (hour, state);
CREATE INDEX receipts_seal ON receipts (seal_hour, leaf_index);
```

One receipt per `(subject, UTC hour, kind)`. See [`ledger.md` §8](./ledger.md) for why a
30-hour machine produces 30 receipts, and for the lifecycle `open → final → sealed`.

`line` is the canonical user-visible record, and it is **what gets hashed**. Fixing its
shape here is what makes the standalone verifier possible:

```json
{
  "v": 1,
  "receipt_id": "rcp_01JD…",
  "wallet": "0x4f…c1",
  "kind": "machine",
  "what": "rtx 4090 · 9s",
  "hour": "2026-11-27T14",
  "from": "2026-11-27T14:02:11.004Z",
  "to": "2026-11-27T14:02:20.118Z",
  "metered_seconds": 9,
  "amount_uc": 525,
  "basis": { "unit": "second", "rate_uc_per_hour": 210000, "seconds_from": 0, "seconds_to": 9 }
}
```

**`line.what` is part of the hash, so its format is fixed here**, not left to whoever
writes the first renderer. One format per kind, lowercase, with a middle dot and spaces
around it:

| Kind | Format | Example |
|---|---|---|
| `machine` | `<machine_classes.display_name> · <duration>` | `rtx 4090 · 9s`, `h100 · 1h 12m 04s` |
| `output`, image | `<models.display_name>`, and `<display_name> × <unit_count>` above one | `picture · wide`, `picture · wide × 3` |
| `output`, clip | `<display_name> · <duration of 5 × unit_count seconds>` | `clip · 5s`, `clip · 15s` |
| `output`, voice | `<display_name> · <duration of the recording>` | `voice · 22s` |
| `deposit` | `top-up · <asset>` | `top-up · USDG` |
| `payout` | `payout · <asset>` | `payout · USDG` |
| `refund` | `refund · <the original receipt's what>` | `refund · picture · wide` |
| `grant` | `credit · <campaign, or "launch">` | `credit · launch` |
| `adjustment` | `adjustment · <reason>` | `adjustment · provider invoice` |

A clip and a voice recording have a length, and that length is what the buyer recognises
on their own receipt. A picture does not, so its line carries the count instead. Both
`clip · 5s` and `voice · 22s` appear on the landing page's public meter.

`<duration>` has exactly three forms, chosen by magnitude, with no other variant:

```
seconds < 60        Ns              9s
seconds < 3600      Mm SSs          1m 12s      (seconds padded to two digits)
otherwise           Hh MMm SSs      1h 12m 04s  (minutes and seconds both padded)
```

The padding is what makes `h100 · 1h 12m 04s` on the landing page correct and
`h100 · 1h 12m 4s` wrong. `test/harness/receipt.ts` is the reference implementation, and
its test asserts both published strings, so a renderer that disagrees fails CI rather
than producing an unverifiable receipt.

#### `basis`, per kind — and the payout fee

`basis` is the kind-specific arithmetic, and it is **inside the hash**, so its shape is
fixed here too. Every kind but two carries `{ "unit": "none" }`:

| Kind | `basis` |
|---|---|
| `machine` | `{ "unit": "second", "rate_uc_per_hour": <int>, "seconds_from": <int>, "seconds_to": <int> }` |
| `payout` | `{ "unit": "transfer", "asset": "<symbol>", "network_fee_uc": <int>, "net_uc": <int> }` |
| everything else | `{ "unit": "none" }` |

**The payout line carries the fee and the net.** [`errors.md` §9.1](./errors.md) requires
that the difference between what came off the balance and what arrived be showable, so
the hashed, user-verifiable record states both, as the `payouts` row does. With
`{ "unit": "none" }`, a payout of 50,000 uc with a 41,000 uc fee would produce a receipt
indistinguishable from one where 50,000 arrived.

```json
{
  "v": 1,
  "receipt_id": "rcp_01JD…",
  "wallet": "0x4f…c1",
  "kind": "payout",
  "what": "payout · USDG",
  "hour": "2026-11-27T14",
  "from": "2026-11-27T14:31:02.771Z",
  "to": "2026-11-27T14:31:02.771Z",
  "metered_seconds": null,
  "amount_uc": 50000,
  "basis": { "asset": "USDG", "net_uc": 9000, "network_fee_uc": 41000, "unit": "transfer" }
}
```

**The key set is global; `basis` is the only thing that varies by kind.** All eleven keys
of `RECEIPT_LINE_KEY_ORDER` are present on every line of every kind, and a key that does
not apply is `null`. `canonicalValue(null)` is the string `null`, so a null is canonical
rather than an omission, which is why `metered_seconds: null` is written out above.

**Both figures, not just the fee.** The user's question is how much arrived, and `net_uc`
is the only number on the line they can compare against the outside world: it is what
their wallet balance moved by.

**The verifier checks the subtraction.** `net_uc == amount_uc - basis.network_fee_uc`,
exactly, or the proof is refused with that named as the failing check. `payouts.net_uc`
is `GENERATED ALWAYS AS (amount_uc - network_fee_uc) STORED` so that the stored figure
cannot be written wrongly; in a JSON line it is writable, so the guarantee is
re-established where the line is read. A redundant figure inside a hash is safe only when
something compares it.

Three consequences:

- **The fee is a pass-through and the line must not imply otherwise.** `what` stays
  `payout · USDG`, and `account_ref = 'payout_fee'` is excluded from the published margin
  for the same reason: the platform did not keep it.
- **The known-field set for a payout line grows by these four.** A line with an extra
  field is refused rather than hashed differently, so the verifier's allowlist is
  per-kind, not global, and `test/harness/receipt.ts` is where that is asserted.
- **A payout reversal changes nothing here.** It is `kind: 'adjustment'` with
  `{ "unit": "none" }`, and it reverses the **gross**, because a transfer that never
  happened cost no gas. `reversePayoutInTransaction` reads the legs from the postings
  being reversed rather than from its arguments, so a reversal cannot reverse more fee
  than was posted.

#### A basis states the arithmetic of `amount_uc`, or it states nothing

A basis whose fields can contradict the amount beside them must be checked against it:

> **Either a basis determines `amount_uc` and the line must prove it, or the basis is
> `{ "unit": "none" }` and there is nothing to disagree.** There is no third kind.

`assertLineArithmetic` in `src/ledger/receipts.ts` enforces that, and it takes the
**line** rather than the inputs. `line.amount_uc` is `priorAmountUc + args.amountUc`, the
receipt's accumulated total, while `basis` is whatever the latest call passed. A second
entry landing on a payout receipt therefore makes the sum disagree with a basis
describing only that call, and the line refuses to hash. The convention that callers
pass a cumulative basis is enforced, not merely documented.

| Basis | The identity the line must satisfy |
|---|---|
| `transfer` | `net_uc == amount_uc - network_fee_uc` |
| `second` | `amount_uc == owed(rate, seconds_to) - owed(rate, seconds_from)` |
| `none` | nothing: the basis makes no claim about the amount |

`charge()` takes the amount and the basis as independent arguments and stores the basis
verbatim, so without the line-level check a caller could pass a basis beside an amount it
does not explain, and the pair would be hashed and sealed.

#### The `second` basis carries its window

```
{ "unit": "second", "rate_uc_per_hour": 210000, "seconds_from": 3600, "seconds_to": 4200 }
```

with two identities on the line:

```
amount_uc       == owed(rate_uc_per_hour, seconds_to) - owed(rate_uc_per_hour, seconds_from)
metered_seconds == seconds_to - seconds_from
```

The first is invariant I12 ([`ledger.md`](./ledger.md) §11): `tickDeltaUc` is exactly
that subtraction, and it is checkable from the line alone, for any tick cadence, at every
hour of a rental. For example, `owed(4200) - owed(3600) == 35000`.

The window is needed because a receipt and its subject accumulate over different spans.
`line.amount_uc` accumulates the entries on that receipt, while seconds counted from when
the instance started cover its whole life. §8 gives a 30-hour machine thirty receipts, so
a basis carrying only cumulative seconds would compare one hour's charge against the
instance's total from the second hour onward:

```
rate 210000/hour
hour 1 receipt   seconds 0..3600      amount 210000   owed(3600) - owed(0)    210000
hour 2 receipt   seconds 3600..4200   amount  35000   owed(4200) - owed(3600)  35000
```

The second identity makes `metered_seconds` the receipt's seconds rather than the
instance's, so the user-visible line cannot show the whole rental's seconds beside one
hour's charge.

This is compute's metering contract as much as a line shape. It is a hashed shape for
`machine`: changing it after the first seal would need a branch on `v`.

`charge()` does not derive `amountUc` from the basis; the line-level check makes a
disagreement unrepresentable at the point where it would become permanent.

`leaf_hash = '0x' + sha256(canonical_json(line))`. **`provider_cost_uc` is not in
`line`.** A user's receipt proves what they were charged; our cost is published in
aggregate on the books page and does not belong in a per-user leaf.

#### Canonical JSON, and the test vector that settles it

Four rules, all of which are needed to reproduce a leaf hash.

1. **Top-level keys in the order printed above**, not sorted. A fixed order means the
   standalone verifier needs no canonicaliser — it can emit the bytes by hand.
2. **No insignificant whitespace, integers with no exponent**, and no fractional numbers
   at all: money is integer micro-credits, and the canonicaliser throws on a fraction
   rather than rounding one.
3. **Nested objects serialise with their keys sorted lexicographically.** `basis` is the
   only nested object. Rule 1 holds for the top level and the opposite holds one level
   down.
4. **Strings carry non-ASCII as raw UTF-8**, with only JSON's mandatory escapes. Every
   `what` carries `·` because the format table above requires it, and the image form
   carries `×`. A serialiser that escapes them — `json.dumps` does, by default, since
   `ensure_ascii=True` — hashes different bytes and produces a different leaf for every
   receipt.

So that none of the four has to be taken on trust, here is the exact byte string and its
hash. `test/harness/chain.test.ts` regenerates both from the implementation and asserts
this document matches, so the vector cannot drift from the code:

```
line
{"v":1,"receipt_id":"rcp_01JDPQ7W8Z4X0V9M3K2YT6B5AC","wallet":"0x4f3a9c1b2d5e6f7081920a3b4c5d6e7f8091a2c1","kind":"machine","what":"rtx 4090 · 9s","hour":"2026-11-27T14","from":"2026-11-27T14:02:11.004Z","to":"2026-11-27T14:02:20.118Z","metered_seconds":9,"amount_uc":525,"basis":{"rate_uc_per_hour":210000,"seconds_from":0,"seconds_to":9,"unit":"second"}}

357 bytes of UTF-8 — 356 characters, and the `·` is two of them.

leaf_hash
0xbd8b498f92a7493fd1189c8057a4e876c5cee50af5542fa6c44eb7881c2d6285
```

If your implementation produces
`0x6c3a3952ad344912a7b9b50a1ae7703685aca97de90884f8c427470a0d1b031a`, it escaped the
middle dot: that is rule 4, and it is the most likely way to get this wrong.

**Why a vector.** Prose describing a hash cannot be checked until somebody reimplements
it; a vector fails the moment it disagrees. The page tells a visitor they can check their
own receipt against the published root, and the vector is what lets them do that with an
independent implementation in any language.

#### A note for whoever bumps `v`

There is **no domain separation** between a leaf hash and an internal-node hash: a leaf is
`sha256(canonical_json)` and a node is `sha256(left ‖ right)`, with no prefix byte. In most
Merkle designs that is the second-preimage hole.

It is not exploitable here, and the reasons are structural rather than lucky: a leaf
preimage must also be a valid eleven-field canonical line in fixed key order, a node
preimage is exactly 64 bytes, and no such line is 64 bytes. `scripts/verify-receipt.ts`
also hashes the line itself rather than trusting the `leaf_hash` it was handed, so the leaf
is never attacker-supplied.

It is not worth invalidating issued proofs for. It is worth a prefix byte when the line
format is next versioned, and `v` is already in the line for that purpose.

### 7.2 `seals`

```sql
CREATE TABLE seals (
  hour          char(13)       PRIMARY KEY,
  merkle_root   char(66)       NOT NULL,
  leaf_count    integer        NOT NULL,
  payload       text           NOT NULL,      -- 'watt:receipts:v1:2026-11-27T14:0x…'
  state         text           NOT NULL DEFAULT 'pending',
  tx_hash       char(66),
  block_number  bigint,
  confirmations integer        NOT NULL DEFAULT 0,
  submitted_at  timestamptz(3),
  confirmed_at  timestamptz(3),
  superseded_by char(66),                     -- the replacement tx after a reorg
  created_at    timestamptz(3) NOT NULL DEFAULT now(),
  updated_at    timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT seals_state_vals CHECK (state IN
    ('pending','submitted','confirmed','reorged','failed')),
  CONSTRAINT seals_leaf_count_positive CHECK (leaf_count > 0),
  CONSTRAINT seals_hour_fmt CHECK (hour ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}$')
);
```

One row per UTC hour that had at least one `final` receipt. The tree is built over leaves
ordered by `receipts.leaf_index`, assigned by `(opened_at, id)` ascending, so the ordering
is reproducible from the data by anyone. Odd nodes are promoted unchanged (no duplication
of the last leaf — the duplication trick allows two distinct leaf sets to produce the same
root, and the standalone verifier is the whole point of this table).

A reorg sets `state = 'reorged'` and resubmits; the root does not change, because the root
is a function of the receipts and the receipts are immutable.

---

## 8. Deposits, intents, payouts, x402

### 8.1 `topup_intents`

```sql
CREATE TABLE topup_intents (
  id               text           PRIMARY KEY,
  wallet_id        text           NOT NULL REFERENCES wallets(id),
  asset            text           NOT NULL,
  requested_uc     bigint,                          -- set for USDG; null for ETH
  asset_amount     text           NOT NULL,
  asset_decimals   integer        NOT NULL,
  to_sign          jsonb          NOT NULL,         -- EIP-712 typed data, verbatim
  authorization_nonce char(66),
  valid_after      timestamptz(3),
  valid_before     timestamptz(3),
  state            text           NOT NULL DEFAULT 'open',
  deposit_id       text,
  expires_at       timestamptz(3) NOT NULL,
  created_at       timestamptz(3) NOT NULL DEFAULT now(),
  updated_at       timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT ti_asset_vals CHECK (asset IN ('USDG','ETH')),
  CONSTRAINT ti_state_vals CHECK (state IN ('open','submitted','settled','expired','failed')),
  CONSTRAINT ti_amount_fmt CHECK (asset_amount ~ '^[0-9]{1,78}$'),
  CONSTRAINT ti_usdg_has_uc CHECK (asset <> 'USDG' OR requested_uc IS NOT NULL),
  CONSTRAINT ti_range CHECK (requested_uc IS NULL
    OR (requested_uc >= 5000000 AND requested_uc <= 1000000000))
);
CREATE INDEX topup_intents_wallet ON topup_intents (wallet_id, created_at DESC);
CREATE UNIQUE INDEX topup_intents_nonce ON topup_intents (authorization_nonce)
  WHERE authorization_nonce IS NOT NULL;
```

Intents expire after **15 minutes**. `requested_uc` is null for ETH because the credit is
priced when the transfer confirms, not when the intent is made — the row that records the
rate is the deposit, not the intent.

### 8.2 `deposits`

```sql
CREATE TABLE deposits (
  id                 text           PRIMARY KEY,
  wallet_id          text           NOT NULL REFERENCES wallets(id),
  intent_id          text           REFERENCES topup_intents(id),
  asset              text           NOT NULL,
  asset_amount       text           NOT NULL,
  asset_decimals     integer        NOT NULL,
  credited_uc        bigint         NOT NULL,
  rate_uc_per_whole_unit bigint     NOT NULL,       -- uc per 1 USDG / 1 ETH
  rate_source        varchar(32)    NOT NULL,
  rate_at            timestamptz(3) NOT NULL,
  method             text           NOT NULL,
  chain_id           bigint         NOT NULL,
  tx_hash            char(66),
  log_index          integer,
  block_number       bigint,
  confirmations      integer        NOT NULL DEFAULT 0,
  authorizer         char(42),
  authorization_nonce char(66),
  state              text           NOT NULL DEFAULT 'detected',
  ledger_entry_id    text           REFERENCES ledger_entries(id),
  receipt_id         text           REFERENCES receipts(id),
  reorged_at         timestamptz(3),
  reversal_entry_id  text           REFERENCES ledger_entries(id),
  detected_at        timestamptz(3) NOT NULL,
  confirmed_at       timestamptz(3),
  credited_at        timestamptz(3),
  created_at         timestamptz(3) NOT NULL DEFAULT now(),
  updated_at         timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT dep_asset_vals CHECK (asset IN ('USDG','ETH')),
  CONSTRAINT dep_method_vals CHECK (method IN ('eip3009','transfer','x402')),
  CONSTRAINT dep_state_vals CHECK (state IN
    ('detected','confirming','credited','reorged','failed')),
  CONSTRAINT dep_credited_positive CHECK (credited_uc > 0),
  CONSTRAINT dep_rate_positive CHECK (rate_uc_per_whole_unit > 0),
  CONSTRAINT dep_amount_fmt CHECK (asset_amount ~ '^[0-9]{1,78}$')
);
CREATE UNIQUE INDEX deposits_log ON deposits (chain_id, tx_hash, log_index)
  WHERE tx_hash IS NOT NULL;
CREATE UNIQUE INDEX deposits_authorization ON deposits (authorizer, authorization_nonce)
  WHERE authorization_nonce IS NOT NULL;
CREATE INDEX deposits_wallet ON deposits (wallet_id, detected_at DESC);
CREATE INDEX deposits_confirming ON deposits (state) WHERE state IN ('detected','confirming');
```

The two unique indexes are the replay protection, in the database rather than in a code
path. `deposits_log` makes "a double-spent authorisation credits exactly once" a
constraint violation rather than a race. `deposits_authorization` catches the same
authorisation submitted through a different transaction.

| Field | Notes |
|---|---|
| `credited_uc` | `creditAmount(asset_base_units × rate_uc_per_whole_unit, 10^asset_decimals)` — rounded **up**, in the user's favour. |
| `rate_uc_per_whole_unit` | For USDG this is `1_000_000` (1 USDG = 1 credit = $1) unless the oracle says otherwise. For ETH it is the rate at `rate_at`. Stored forever: a deposit's credit is never recomputed. |
| `rate_source` | e.g. `fixed:usdg`, `oracle:chainlink`, `twap:dex`. The public books show it. |
| `state = 'reorged'` | A compensating `payment_reversal` refund entry is written (negative to the user) via `refund()`'s mirror path and `reversal_entry_id` is set. The original entry is **not** deleted — the ledger is append-only. |
| Confirmation depth | **12 blocks**, fixed here so payments and the public books agree. `confirmations` is updated by the watcher. Credit happens at depth, not on detection. |
| Reorg watch depth | **64 blocks.** How far back the watcher keeps checking a credited deposit for a reorg, which is deeper than the credit depth on purpose: 12 blocks is where the risk of crediting becomes acceptable, not where it becomes zero. The figure is stated here because the public books' reconciliation has to agree about how long a deposit can still be reversed. |
| x402 credits **on relay** | The one documented divergence from the depth above: an x402 payer is holding an HTTP connection open and twelve blocks makes the protocol pointless. The exposure is bounded by one quote, `deposits.method = 'x402'` keeps the two paths distinguishable, and a reorg is handled rather than assumed away — reversed cleanly when the credit is unspent, and raised as a critical `payment_anomaly` when it is not. That last case is a real risk, bounded and surfaced. |

### 8.3 `payouts`

"Take back what you did not spend." A **debit** of the balance and a transfer out.
Distinct from `refund()`, which credits. See [`ledger.md` §9](./ledger.md).

```sql
CREATE TABLE payouts (
  id                  text           PRIMARY KEY,
  wallet_id           text           NOT NULL REFERENCES wallets(id),
  asset               text           NOT NULL,
  amount_uc           bigint         NOT NULL,
  network_fee_uc      bigint         NOT NULL,
  net_uc              bigint         GENERATED ALWAYS AS (amount_uc - network_fee_uc) STORED,
  asset_amount        text           NOT NULL,
  asset_decimals      integer        NOT NULL,
  rate_uc_per_whole_unit bigint      NOT NULL,
  rate_at             timestamptz(3) NOT NULL,
  destination_address char(42)       NOT NULL,
  state               text           NOT NULL DEFAULT 'requested',
  blocked_reason      text,
  chain_id            bigint         NOT NULL,
  tx_hash             char(66),
  block_number        bigint,
  confirmations       integer        NOT NULL DEFAULT 0,
  hold_id             text           REFERENCES holds(id),
  ledger_entry_id     text           REFERENCES ledger_entries(id),
  receipt_id          text           REFERENCES receipts(id),
  requested_at        timestamptz(3) NOT NULL,
  submitted_at        timestamptz(3),
  confirmed_at        timestamptz(3),
  failed_at           timestamptz(3),
  created_at          timestamptz(3) NOT NULL DEFAULT now(),
  updated_at          timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT pay_asset_vals CHECK (asset IN ('USDG','ETH')),
  CONSTRAINT pay_state_vals CHECK (state IN
    ('requested','blocked','submitted','confirmed','failed','cancelled')),
  CONSTRAINT pay_amount_positive CHECK (amount_uc > 0),
  CONSTRAINT pay_fee_nonneg CHECK (network_fee_uc >= 0),
  CONSTRAINT pay_net_positive CHECK (net_uc > 0),
  CONSTRAINT pay_dest_fmt CHECK (destination_address ~ '^0x[0-9a-f]{40}$'),
  CONSTRAINT pay_blocked_has_reason CHECK (state <> 'blocked' OR blocked_reason IS NOT NULL)
);
CREATE UNIQUE INDEX payouts_one_in_flight ON payouts (wallet_id)
  WHERE state IN ('requested','submitted');
CREATE INDEX payouts_wallet ON payouts (wallet_id, requested_at DESC);
```

| Rule | Where it lives |
|---|---|
| Payouts go to the wallet that paid in, in the asset it paid with. | `destination_address` is set from the wallet's own address, never from request input. |
| Blocked while a machine runs. | API check → `payout_blocked_machine_running`. |
| Only the refundable portion. | `payout_exceeds_refundable` against `balances.refundable_uc`. Granted credit never leaves. |
| One at a time. | `payouts_one_in_flight`, a partial unique index. |
| The balance is debited when the payout is **submitted**, not when it confirms. | Otherwise the same balance funds two payouts. A failed payout is reversed with `refund(kind='payment_reversal')`. |
| What leaves is net of the gas cost of sending it. | `network_fee_uc` is quoted when the payout is requested and stored on the row, so the figure the user agreed to is the figure that was used. [`errors.md` §9.1](./errors.md). |
| `net_uc` cannot disagree with the two numbers it comes from. | It is `GENERATED ALWAYS AS (amount_uc - network_fee_uc) STORED`, not a column somebody writes. A derived money figure that can be written is a derived money figure that will eventually be wrong, and this one is what the user reads as *the amount that arrived*. |
| A payout that nets to zero or less does not exist. | `pay_net_positive`. The API refuses it with `payout_below_network_fee` before it gets this far; the constraint is what makes that refusal a property of the system rather than of one code path. |

### 8.4 `x402_payments`

```sql
CREATE TABLE x402_payments (
  id               text           PRIMARY KEY,
  payer_address    char(42)       NOT NULL,
  wallet_id        text           NOT NULL REFERENCES wallets(id),  -- kind 'x402_payer'
  scheme           varchar(32)    NOT NULL DEFAULT 'exact',
  network          varchar(32)    NOT NULL,
  asset            text           NOT NULL,
  asset_amount     text           NOT NULL,
  asset_decimals   integer        NOT NULL,
  quote_uc         bigint         NOT NULL,
  nonce            char(66)       NOT NULL,
  resource         varchar(255)   NOT NULL,
  state            text           NOT NULL DEFAULT 'presented',
  deposit_id       text           REFERENCES deposits(id),
  output_id        text           REFERENCES outputs(id),
  tx_hash          char(66),
  expires_at       timestamptz(3) NOT NULL,
  settled_at       timestamptz(3),
  created_at       timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT x4_state_vals CHECK (state IN
    ('presented','verified','settled','rejected','expired')),
  CONSTRAINT x4_payer_fmt CHECK (payer_address ~ '^0x[0-9a-f]{40}$'),
  CONSTRAINT x4_tx_fmt CHECK (tx_hash IS NULL OR tx_hash ~ '^0x[0-9a-f]{64}$')
);
CREATE UNIQUE INDEX x402_nonce ON x402_payments (payer_address, nonce);
```

An x402 payment becomes a **deposit** and then an ordinary **charge**. There is one
ledger. `x402_nonce` is what makes `payment_already_used` a constraint.

`tx_hash` exists for the one failure that cannot be resolved without it: the relay broadcasts, the connection drops, and the transfer may or may not have landed.
Without the hash there is nothing to ask the chain about, so the payment sits in
`presented` and a human has to find it by address and amount. It is nullable because it is
unknown until broadcast, and it is **not** unique — a reorg can replace a hash for the same
authorisation, and `(payer_address, nonce)` is what makes a payment singular.

x402 applies to **outputs only, never machine rental** — a per-second meter has no
up-front price to put in a 402 challenge. The API enforces this by only emitting the
challenge on `POST /v1/outputs`.

---

## 9. Events, audit, incidents

### 9.1 `event_outbox`

```sql
CREATE TABLE event_outbox (
  id            text           PRIMARY KEY,
  name          varchar(48)    NOT NULL,
  version       integer        NOT NULL DEFAULT 1,
  wallet_id     text           REFERENCES wallets(id),
  ref_type      text,
  ref_id        text,
  payload       jsonb          NOT NULL,
  occurred_at   timestamptz(3) NOT NULL,
  published_at  timestamptz(3),
  attempts      integer        NOT NULL DEFAULT 0,
  last_error    text,
  created_at    timestamptz(3) NOT NULL DEFAULT now()
);
CREATE INDEX event_outbox_unpublished ON event_outbox (id) WHERE published_at IS NULL;
CREATE INDEX event_outbox_name_time ON event_outbox (name, occurred_at DESC);
```

Written **in the same transaction as the state change it describes**. That is the whole
reason this table exists rather than a direct emit. See [`events.md`](./events.md).
Published rows are swept after 7 days.

### 9.2 `audit_log`

```sql
CREATE TABLE audit_log (
  id           text           PRIMARY KEY,
  actor_type   text           NOT NULL,
  actor_id     text,
  action       varchar(64)    NOT NULL,
  target_type  text           NOT NULL,
  target_id    text           NOT NULL,
  before       jsonb,
  after        jsonb,
  request_id   varchar(40),
  ip_digest    char(64),
  occurred_at  timestamptz(3) NOT NULL,
  created_at   timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT audit_actor_vals CHECK (actor_type IN ('wallet','api_key','operator','system'))
);
CREATE INDEX audit_target ON audit_log (target_type, target_id, occurred_at DESC);
```

Append-only. Required for: the kill switch, cap changes, freezes, goodwill refunds,
operator stops. "Only the owning wallet can flip it" is a claim that needs a record.

### 9.3 `incidents`

Written by safety; declared here so the foreign key in error `details` resolves.

```sql
CREATE TABLE incidents (
  id          text           PRIMARY KEY,
  kind        text           NOT NULL,
  wallet_id   text           REFERENCES wallets(id),
  ref_type    text,
  ref_id      text,
  severity    text           NOT NULL,
  state       text           NOT NULL DEFAULT 'open',
  detail      jsonb          NOT NULL,
  opened_at   timestamptz(3) NOT NULL,
  closed_at   timestamptz(3),
  created_at  timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT inc_kind_vals CHECK (kind IN
    ('content_rejected','mining_detected','scanning_detected','rate_abuse',
     'sanctions_hit','payment_anomaly','ledger_divergence')),
  CONSTRAINT inc_severity_vals CHECK (severity IN ('low','medium','high','critical')),
  CONSTRAINT inc_state_vals CHECK (state IN ('open','acknowledged','closed'))
);
```

`ledger_divergence` is the one the nightly reconciliation opens. It is `critical` by
definition.

---

## 10. Reserved for bookings — created empty, not yet used

Created in the **first** migration so that bookings need no breaking change, and left
empty. The reasoning is in [`ledger.md` §13](./ledger.md).

```sql
CREATE TABLE bookings (
  id                text           PRIMARY KEY,
  token_id          text,                            -- ERC-1155 id, decimal string
  wallet_id         text           NOT NULL REFERENCES wallets(id),
  machine_class_id  text           NOT NULL REFERENCES machine_classes(id),
  hours             integer        NOT NULL,
  hours_consumed    integer        NOT NULL DEFAULT 0,
  rate_uc_per_hour  bigint         NOT NULL,
  window_start      timestamptz(3) NOT NULL,
  window_end        timestamptz(3) NOT NULL,
  staked_watt       text           NOT NULL,         -- base units, decimal string
  burned_watt       text           NOT NULL DEFAULT '0',
  state             text           NOT NULL DEFAULT 'active',
  created_at        timestamptz(3) NOT NULL DEFAULT now(),
  updated_at        timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT bkg_hours_positive CHECK (hours > 0),
  CONSTRAINT bkg_consumed_range CHECK (hours_consumed >= 0 AND hours_consumed <= hours),
  CONSTRAINT bkg_rate_positive CHECK (rate_uc_per_hour > 0),
  CONSTRAINT bkg_window CHECK (window_end > window_start),
  CONSTRAINT bkg_state_vals CHECK (state IN ('active','exhausted','expired','transferred'))
);
```

Plus, in the first migration: `instances.booking_id`, `metering_ticks.booking_id`,
`ledger_entries.booking_id` — all nullable, all unconstrained by a foreign key until
bookings exist (so the table can be dropped and redesigned if their threat model demands
it), and all rejected by `charge()` with `not_implemented` until then.

**Nothing reads or writes this table yet.** It exists so that adding the booking
market is an additive migration rather than a reshaping of `instances` and the ledger.

---

## 11. Migrations

### 11.1 The mechanism

```
src/db/migrations/0001_initial.sql
src/db/migrations/0002_<short_name>.sql
...
```

| Rule | Detail |
|---|---|
| Forward-only | There are no `down` migrations. A mistake is fixed by `0003`, not by reversing `0002`. Down migrations are tested less than they are trusted. |
| Numbered, four digits, gapless | The number is the order, so two migrations never share one. |
| One transaction per file | The runner wraps each file in a transaction. A file that cannot run transactionally (a concurrent index build) is split out and says so in a header comment. |
| Recorded | `schema_migrations (version text primary key, checksum char(64), applied_at timestamptz(3))`. |
| Immutable once applied | The runner compares the checksum and **refuses to start** on a mismatch. Editing an applied migration is the single most common way to corrupt a ledger, so it is a hard failure rather than a warning. |
| No data migration in a schema file | Backfills are separate scripts under `scripts/`, idempotent, and they go through `charge()`/`refund()` if they touch money. A backfill that writes `ledger_entries` directly is forbidden by rule 6 of `ledger.md`, with no exception for "it is just a script". |

### 11.2 Changing a column

Expand and contract, in separate migrations and separate deployments:

1. Add the new column, nullable. Deploy.
2. Write both. Backfill. Deploy.
3. Read the new one. Deploy.
4. Drop the old one. Deploy.

**Never** on a ledger table. `ledger_entries`, `ledger_postings` and
`provider_cost_entries` are append-only and their columns do not change shape; a new need
is a new column or a new table.

### 11.3 `0001_initial.sql`, and what this document is

`0001_initial.sql` is **generated** from sections 2 through 10, not transcribed from
them — `node scripts/check-schema.ts --migration` emits it, including the empty
`bookings` table, the three reserved nullable columns and the `schema_migrations`
bookkeeping. One migration, one transaction, one fixed starting point.
Generated rather than copied because a transcription error in a money schema is silent,
and because it means this document and the first migration cannot disagree.

The DDL above is presented in dependency-readable order for a human, not in executable
order: `ledger_entries.receipt_id` points at `receipts`, and `receipts.seal_hour` points
at `seals`. The generator therefore creates every table first and adds the foreign keys
afterwards, in one transaction, rather than trying to find a linear ordering that does
not exist.

**This document describes the schema as it is meant to be now. `0001` describes it as it
was when `0001` was applied.** `0001` is applied and checksummed, so it cannot be edited
(§11.1) — regenerating it from a changed document produces a file whose checksum no longer
matches the recorded one and the runner refuses to start, which is the designed behaviour
and not something to work around. A change here reaches an existing database as the next
numbered migration.

**A block that a later migration creates names that migration in its fence**: the info
string is `sql migration=0003` where every other block's is `sql`.
`scripts/check-schema.ts --migration` leaves such a block out, so the generated `0001`
stays byte for byte the file production applied, while `--print` and the default check
put it in, so this document still describes and applies the whole schema. A tagged block
may also hold `ALTER TABLE` statements — a later migration changing a table `0001`
created — which the checker applies after its three passes; an untagged block holds only
tables and indexes. `0003_community_hosts.sql` (§13) is the first.

**The guard this arrangement needs is `src/db/schema.test.ts`.** It applies `0001` and
every later migration to one throwaway database and this document to another, and
compares the two catalogs: tables, columns, constraints, indexes, foreign-key edges,
sequences and triggers. A migration that creates something other than what its fenced
block says fails there, which is what makes a hand-written later migration as safe as the
generated first one. Triggers are the one deliberate difference: the document states them
in prose, and the test names each one a migration adds.

### 11.4 Seed data

`scripts/seed-dev.ts` loads `providers` (the `fake` provider), `machine_classes` and
`models` from `test/harness/fixtures/catalog.json`, which is also what the fake provider
serves. Development, test and the landing page's example figures therefore agree by
construction rather than by somebody remembering to update three places.

---

## 12. What the public books read, and what they must never read

| The public books need | Source |
|---|---|
| Collected, paid out, kept | `ledger_postings` aggregated by account — [`ledger.md` §4.3](./ledger.md) |
| Per product line | `ledger_postings.account_ref` on `revenue` |
| Outputs made | `COUNT(*)` on `outputs WHERE state = 'ready'` |
| Machine-seconds metered | `SUM(seconds_delta)` on `metering_ticks` |
| Receipts written, hours sealed | `receipts`, `seals` |
| Buyback history, supply, burns | On-chain, via the chain reader (once the token is live) |

**The public books must not** read `balances` to compute revenue: a balance is a
liability, not income, and a user topping up $100 is not $100 of revenue. The nightly
reconciliation job compares the published aggregates against a fresh recomputation from
`ledger_postings`, and opens
an `incidents` row of kind `ledger_divergence` on any difference, down to one
micro-credit.

---

## 13. Community hosts

People who own a GPU install the host agent, list the GPU, and are paid a share of every
metered second a customer uses it (`docs/marketplace.md` is the design). Everything here
is created by `0003_community_hosts.sql`, which is why every block in this section is
fenced `sql migration=0003` (§11.3).

### 13.1 Hosts, machines, tokens and GPUs

```sql migration=0003
CREATE TABLE hosts (
  id                text           PRIMARY KEY,
  wallet_id         text           NOT NULL REFERENCES wallets(id),
  payee_provider_id text           NOT NULL REFERENCES providers(id),
  state             text           NOT NULL DEFAULT 'active',
  terms_version     varchar(32)    NOT NULL,
  terms_accepted_at timestamptz(3) NOT NULL,
  suspended_at      timestamptz(3),
  suspended_reason  text,
  closed_at         timestamptz(3),
  created_at        timestamptz(3) NOT NULL DEFAULT now(),
  updated_at        timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hosts_state_vals CHECK (state IN ('active','suspended','closed')),
  CONSTRAINT hosts_suspended_has_reason CHECK (state <> 'suspended'
    OR (suspended_at IS NOT NULL AND suspended_reason IS NOT NULL)),
  CONSTRAINT hosts_closed_has_time CHECK (state <> 'closed' OR closed_at IS NOT NULL)
);
CREATE UNIQUE INDEX hosts_wallet ON hosts (wallet_id);
CREATE UNIQUE INDEX hosts_payee ON hosts (payee_provider_id);

CREATE TABLE host_gpu_models (
  id               text           PRIMARY KEY,
  model_name       varchar(96)    NOT NULL,     -- exactly as the driver reports it
  machine_class_id text           NOT NULL REFERENCES machine_classes(id),
  min_memory_bytes bigint         NOT NULL,
  bench_max_ms     bigint         NOT NULL,     -- the reference workload's ceiling, timed outside
  enabled          boolean        NOT NULL DEFAULT true,
  created_at       timestamptz(3) NOT NULL DEFAULT now(),
  updated_at       timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hgm_memory_positive CHECK (min_memory_bytes > 0),
  CONSTRAINT hgm_bench_positive CHECK (bench_max_ms > 0)
);
CREATE UNIQUE INDEX host_gpu_models_name ON host_gpu_models (model_name);

CREATE TABLE host_machines (
  id                  text           PRIMARY KEY,
  host_id             text           NOT NULL REFERENCES hosts(id),
  label               varchar(64)    NOT NULL,
  state               text           NOT NULL DEFAULT 'verifying',
  public_ipv4         inet           NOT NULL,
  ssh_port_first      integer        NOT NULL,
  ssh_port_last       integer        NOT NULL,
  agent_version       varchar(32)    NOT NULL,
  boot_id             varchar(64)    NOT NULL,
  prior_boot_id       varchar(64),                  -- the boot it replaced; seen again, two agents
  kernel_version      varchar(64)    NOT NULL,
  driver_version      varchar(32)    NOT NULL,
  cuda_version        varchar(16)    NOT NULL,
  engine_version      varchar(32)    NOT NULL,
  gpu_toolkit_version varchar(32)    NOT NULL,
  storage_quota       boolean        NOT NULL,
  live_restore        boolean        NOT NULL,
  userns_remap        boolean        NOT NULL,
  vcpus               integer        NOT NULL,
  ram_gb              integer        NOT NULL,
  disk_free_gb        integer        NOT NULL,
  reserve_vcpus       integer        NOT NULL,
  reserve_ram_gb      integer        NOT NULL,
  images_present      jsonb          NOT NULL DEFAULT '[]',
  last_seq            bigint         NOT NULL DEFAULT 0,
  jobs_version        bigint         NOT NULL DEFAULT 0,
  last_heartbeat_at   timestamptz(3),
  online_at           timestamptz(3),               -- when it last came online
  verified_at         timestamptz(3),
  draining_at         timestamptz(3),
  offline_at          timestamptz(3),
  suspended_reason    text,
  registered_at       timestamptz(3) NOT NULL,
  retired_at          timestamptz(3),
  created_at          timestamptz(3) NOT NULL DEFAULT now(),
  updated_at          timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hm_state_vals CHECK (state IN ('verifying','online','offline','suspended','retired')),
  CONSTRAINT hm_ipv4 CHECK (family(public_ipv4) = 4 AND masklen(public_ipv4) = 32),
  -- a public address, in the schema: no code path can list a machine on a private one
  CONSTRAINT hm_ipv4_public CHECK (NOT (
       public_ipv4 << inet '0.0.0.0/8'       OR public_ipv4 << inet '10.0.0.0/8'
    OR public_ipv4 << inet '100.64.0.0/10'   OR public_ipv4 << inet '127.0.0.0/8'
    OR public_ipv4 << inet '169.254.0.0/16'  OR public_ipv4 << inet '172.16.0.0/12'
    OR public_ipv4 << inet '192.0.0.0/24'    OR public_ipv4 << inet '192.0.2.0/24'
    OR public_ipv4 << inet '192.168.0.0/16'  OR public_ipv4 << inet '198.18.0.0/15'
    OR public_ipv4 << inet '198.51.100.0/24' OR public_ipv4 << inet '203.0.113.0/24'
    OR public_ipv4 << inet '224.0.0.0/4'     OR public_ipv4 << inet '240.0.0.0/4')),
  CONSTRAINT hm_port_range CHECK (ssh_port_first >= 1024 AND ssh_port_last <= 65535
    AND ssh_port_last >= ssh_port_first),
  CONSTRAINT hm_sizes CHECK (vcpus > 0 AND ram_gb > 0 AND disk_free_gb >= 0
    AND reserve_vcpus >= 0 AND reserve_ram_gb >= 0),
  CONSTRAINT hm_seq_nonneg CHECK (last_seq >= 0 AND jobs_version >= 0),
  CONSTRAINT hm_images_is_array CHECK (jsonb_typeof(images_present) = 'array'),
  CONSTRAINT hm_suspended_has_reason CHECK (state <> 'suspended' OR suspended_reason IS NOT NULL),
  CONSTRAINT hm_retired_has_time CHECK (state <> 'retired' OR retired_at IS NOT NULL)
);
CREATE UNIQUE INDEX host_machines_ipv4 ON host_machines (public_ipv4) WHERE state <> 'retired';
CREATE INDEX host_machines_host ON host_machines (host_id);
CREATE INDEX host_machines_online ON host_machines (last_heartbeat_at) WHERE state = 'online';

CREATE TABLE host_tokens (
  id                    text           PRIMARY KEY,
  host_id               text           NOT NULL REFERENCES hosts(id),
  label                 varchar(64)    NOT NULL,
  token_prefix          varchar(16)    NOT NULL,
  token_digest          char(64)       NOT NULL,
  machine_id            text           REFERENCES host_machines(id),
  bound_at              timestamptz(3),
  rotates_token_id      text           REFERENCES host_tokens(id),
  created_by_session_id text           REFERENCES sessions(id),
  last_used_at          timestamptz(3),
  revoked_at            timestamptz(3),
  revoked_reason        text,
  created_at            timestamptz(3) NOT NULL DEFAULT now(),
  updated_at            timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT host_tokens_prefix_fmt CHECK (token_prefix LIKE 'wh\_%'),
  CONSTRAINT host_tokens_digest_fmt CHECK (token_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT host_tokens_bound_together CHECK ((machine_id IS NULL) = (bound_at IS NULL)),
  CONSTRAINT host_tokens_revoked_has_reason CHECK (revoked_at IS NULL OR revoked_reason IS NOT NULL)
);
CREATE UNIQUE INDEX host_tokens_digest ON host_tokens (token_digest);
CREATE UNIQUE INDEX host_tokens_one_live_per_machine ON host_tokens (machine_id)
  WHERE machine_id IS NOT NULL AND revoked_at IS NULL;
CREATE UNIQUE INDEX host_tokens_one_pending_rotation ON host_tokens (rotates_token_id)
  WHERE rotates_token_id IS NOT NULL AND machine_id IS NULL AND revoked_at IS NULL;
CREATE INDEX host_tokens_host ON host_tokens (host_id) WHERE revoked_at IS NULL;

CREATE TABLE host_gpus (
  id                    text           PRIMARY KEY,
  machine_id            text           NOT NULL REFERENCES host_machines(id),
  gpu_index             integer        NOT NULL,
  gpu_uuid              varchar(64)    NOT NULL,
  model_id              text           NOT NULL REFERENCES host_gpu_models(id),
  machine_class_id      text           NOT NULL REFERENCES machine_classes(id),
  memory_bytes          bigint         NOT NULL,
  pci_bus_id            varchar(32)    NOT NULL,
  state                 text           NOT NULL DEFAULT 'unverified',
  verified_at           timestamptz(3),
  unhealthy_reason      text,
  hardware_faults_count bigint         NOT NULL DEFAULT 0,   -- the agent's count last seen
  created_at            timestamptz(3) NOT NULL DEFAULT now(),
  updated_at            timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hg_state_vals CHECK (state IN ('unverified','ready','unhealthy','retired')),
  CONSTRAINT hg_index_nonneg CHECK (gpu_index >= 0),
  CONSTRAINT hg_memory_positive CHECK (memory_bytes > 0),
  CONSTRAINT hg_faults_nonneg CHECK (hardware_faults_count >= 0),
  CONSTRAINT hg_ready_was_verified CHECK (state <> 'ready' OR verified_at IS NOT NULL),
  CONSTRAINT hg_unhealthy_has_reason CHECK (state <> 'unhealthy' OR unhealthy_reason IS NOT NULL)
);
CREATE UNIQUE INDEX host_gpus_uuid ON host_gpus (gpu_uuid) WHERE state <> 'retired';
CREATE UNIQUE INDEX host_gpus_slot ON host_gpus (machine_id, gpu_index) WHERE state <> 'retired';
CREATE INDEX host_gpus_ready ON host_gpus (machine_class_id) WHERE state = 'ready';
```

| Rule | Where it lives |
|---|---|
| One host per wallet | `hosts_wallet`. The payout address is that wallet's own address. |
| A host's earnings post against its own payee | `hosts.payee_provider_id`: a `providers` row with slug `host-` + the host id's ULID in lowercase, `kind 'compute'`, `settlement 'on_chain'`, `enabled false`. It never routes a rental and has no offers; it exists so the host's share is `provider_cost` / `provider_payable` like any supplier's. |
| A machine is on a public address | `hm_ipv4_public`: no code path can list a machine on a private, shared, loopback, link-local, documentation or multicast address. |
| One machine per address | `host_machines_ipv4`, over every machine not retired. |
| A token is shown once | Only `token_digest` (SHA-256, hex) is stored. `wh_` + 32 Crockford base32 characters; `token_prefix` is `wh_` + the first 8. |
| A token is bound to one machine for good | `host_tokens_one_live_per_machine`, and a trigger in `0003` refusing any update that changes a bound `machine_id`, the digest, the host or the rotation, or that un-revokes a token. Tokens are never deleted. |
| A rotation binds on first use | `rotates_token_id`; `host_tokens_one_pending_rotation` allows one pending rotation per token. |
| One GPU, one listing | `host_gpus_uuid` over every GPU not retired. |

### 13.2 Jobs

```sql migration=0003
CREATE TABLE host_jobs (
  id                   text           PRIMARY KEY,
  kind                 text           NOT NULL,
  instance_id          text           REFERENCES instances(id),
  host_id              text           NOT NULL REFERENCES hosts(id),
  machine_id           text           NOT NULL REFERENCES host_machines(id),
  gpu_id               text           NOT NULL REFERENCES host_gpus(id),
  state                text           NOT NULL DEFAULT 'assigned',
  desired_state        text           NOT NULL DEFAULT 'running',
  share_bps            integer,
  ssh_port             integer        NOT NULL,
  image_ref            varchar(255)   NOT NULL,
  public_keys          text           NOT NULL,
  vcpus                integer        NOT NULL,
  ram_gb               integer        NOT NULL,
  disk_gb              integer        NOT NULL,
  check_nonce          char(32)       NOT NULL,
  container_id         varchar(128),
  earning_base_uc      bigint         NOT NULL DEFAULT 0,
  probe_failures_count bigint         NOT NULL DEFAULT 0,
  unconfirmed_ms       bigint         NOT NULL DEFAULT 0,   -- gaps the platform never bills
  assigned_at          timestamptz(3) NOT NULL,
  accept_by            timestamptz(3) NOT NULL,
  running_by           timestamptz(3) NOT NULL,
  accepted_at          timestamptz(3),
  started_at           timestamptz(3),
  probe_ok_at          timestamptz(3),
  last_probe_at        timestamptz(3),
  last_bad_at          timestamptz(3),                       -- last not-good observation
  last_good_at         timestamptz(3),
  stop_ordered_at      timestamptz(3),
  ended_at             timestamptz(3),
  end_reason           text,
  removed_at           timestamptz(3),
  created_at           timestamptz(3) NOT NULL DEFAULT now(),
  updated_at           timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hj_kind_vals CHECK (kind IN ('rental','verification')),
  CONSTRAINT hj_rental_has_instance CHECK ((kind = 'rental') = (instance_id IS NOT NULL)),
  CONSTRAINT hj_rental_has_share CHECK ((kind = 'rental') = (share_bps IS NOT NULL)),
  CONSTRAINT hj_share_range CHECK (share_bps IS NULL OR (share_bps >= 0 AND share_bps <= 10000)),
  CONSTRAINT hj_state_vals CHECK (state IN
    ('assigned','accepted','starting','running','stopping','removed','failed','lost')),
  CONSTRAINT hj_desired_vals CHECK (desired_state IN ('running','removed')),
  CONSTRAINT hj_port_range CHECK (ssh_port BETWEEN 1024 AND 65535),
  CONSTRAINT hj_sizes_positive CHECK (vcpus > 0 AND ram_gb > 0 AND disk_gb > 0),
  CONSTRAINT hj_counters_nonneg CHECK (earning_base_uc >= 0 AND probe_failures_count >= 0
    AND unconfirmed_ms >= 0),
  CONSTRAINT hj_nonce_fmt CHECK (check_nonce ~ '^[0-9a-f]{32}$'),
  -- the meter's cap never precedes the container it describes
  CONSTRAINT hj_good_after_start CHECK (last_good_at IS NULL
    OR (started_at IS NOT NULL AND last_good_at >= started_at)),
  -- a GPU and a port are released only by a state that says the container is gone
  CONSTRAINT hj_removed_is_terminal CHECK (removed_at IS NULL OR state IN ('removed','failed','lost')),
  CONSTRAINT hj_ended_has_reason CHECK ((ended_at IS NULL) = (end_reason IS NULL)),
  -- 'instance_stopped': the lifecycle stopped it, and instances.stop_reason says why
  CONSTRAINT hj_end_reason_vals CHECK (end_reason IS NULL OR end_reason IN
    ('instance_stopped','host_lost','probe_failed','container_exited','accept_timeout',
     'start_timeout','check_failed','start_failed','verification_done',
     'unconfirmed','gpu_fault'))
);
CREATE UNIQUE INDEX host_jobs_instance ON host_jobs (instance_id) WHERE instance_id IS NOT NULL;
CREATE UNIQUE INDEX host_jobs_gpu_occupied ON host_jobs (gpu_id) WHERE removed_at IS NULL;
CREATE UNIQUE INDEX host_jobs_port_occupied ON host_jobs (machine_id, ssh_port) WHERE removed_at IS NULL;
CREATE INDEX host_jobs_open ON host_jobs (machine_id) WHERE removed_at IS NULL;

CREATE TABLE host_checks (
  id           text           PRIMARY KEY,
  machine_id   text           NOT NULL REFERENCES host_machines(id),
  gpu_id       text           NOT NULL REFERENCES host_gpus(id),
  job_id       text           NOT NULL REFERENCES host_jobs(id),
  kind         text           NOT NULL,
  nonce        char(32)       NOT NULL,
  state        text           NOT NULL DEFAULT 'pending',
  bench_ms     bigint,
  results      jsonb,
  failure_code text,
  issued_at    timestamptz(3) NOT NULL,
  completed_at timestamptz(3),
  created_at   timestamptz(3) NOT NULL DEFAULT now(),
  updated_at   timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hck_kind_vals CHECK (kind IN ('full','pre_rental')),
  CONSTRAINT hck_state_vals CHECK (state IN ('pending','passed','failed','expired')),
  CONSTRAINT hck_nonce_fmt CHECK (nonce ~ '^[0-9a-f]{32}$'),
  CONSTRAINT hck_bench_nonneg CHECK (bench_ms IS NULL OR bench_ms >= 0),
  CONSTRAINT hck_failed_has_code CHECK (state <> 'failed' OR failure_code IS NOT NULL),
  CONSTRAINT hck_done_has_time CHECK ((state = 'pending') = (completed_at IS NULL))
);
CREATE INDEX host_checks_gpu ON host_checks (gpu_id, issued_at DESC);
CREATE UNIQUE INDEX host_checks_job ON host_checks (job_id, kind);

CREATE TABLE host_events (
  id          text           PRIMARY KEY,
  host_id     text           NOT NULL REFERENCES hosts(id),
  machine_id  text           REFERENCES host_machines(id),
  gpu_id      text           REFERENCES host_gpus(id),
  job_id      text           REFERENCES host_jobs(id),
  kind        text           NOT NULL,
  detail      jsonb          NOT NULL DEFAULT '{}',
  occurred_at timestamptz(3) NOT NULL,
  created_at  timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hev_kind_vals CHECK (kind IN
    ('machine_registered','machine_online','machine_offline','machine_drained','machine_retired',
     'check_passed','check_failed','rental_started','rental_completed','rental_dropped',
     'rental_start_failed','removal_unconfirmed','probe_failed','token_conflict',
     'token_revoked','gpu_unhealthy','host_suspended','host_reinstated',
     'dispute_opened','dispute_upheld','dispute_rejected',
     'payout_requested','payout_approved','payout_paid','payout_withdrawn','payout_rejected')),
  CONSTRAINT hev_detail_is_object CHECK (jsonb_typeof(detail) = 'object')
);
CREATE INDEX host_events_machine ON host_events (machine_id, occurred_at DESC);
CREATE INDEX host_events_host ON host_events (host_id, occurred_at DESC);

CREATE TABLE host_disputes (
  id            text           PRIMARY KEY,
  job_id        text           NOT NULL REFERENCES host_jobs(id),
  instance_id   text           NOT NULL REFERENCES instances(id),
  wallet_id     text           NOT NULL REFERENCES wallets(id),
  host_id       text           NOT NULL REFERENCES hosts(id),
  reason        text           NOT NULL,
  state         text           NOT NULL DEFAULT 'open',
  held_uc       bigint         NOT NULL,
  refunded_uc   bigint         NOT NULL DEFAULT 0,
  reversed_uc   bigint         NOT NULL DEFAULT 0,
  opened_by     text           NOT NULL,
  decided_by    text,
  decision_note varchar(500),
  opened_at     timestamptz(3) NOT NULL,
  decided_at    timestamptz(3),
  created_at    timestamptz(3) NOT NULL DEFAULT now(),
  updated_at    timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hdp_reason_vals CHECK (reason IN
    ('could_not_connect','not_as_described','interrupted','interference','other')),
  CONSTRAINT hdp_state_vals CHECK (state IN ('open','upheld','rejected')),
  CONSTRAINT hdp_amounts_nonneg CHECK (held_uc >= 0 AND refunded_uc >= 0 AND reversed_uc >= 0),
  CONSTRAINT hdp_reversed_le_held CHECK (reversed_uc <= held_uc),
  CONSTRAINT hdp_open_is_undecided CHECK ((state = 'open') = (decided_at IS NULL)),
  CONSTRAINT hdp_rejected_moves_nothing CHECK (state <> 'rejected' OR (refunded_uc = 0 AND reversed_uc = 0))
);
CREATE UNIQUE INDEX host_disputes_one_open ON host_disputes (job_id) WHERE state = 'open';
CREATE INDEX host_disputes_host ON host_disputes (host_id) WHERE state = 'open';

CREATE TABLE host_payout_requests (
  id             text           PRIMARY KEY,
  host_id        text           NOT NULL REFERENCES hosts(id),
  amount_uc      bigint         NOT NULL,
  state          text           NOT NULL DEFAULT 'requested',
  payout_id      text           REFERENCES payouts(id),
  approved_block bigint,                       -- the chain head at approval: scans start here
  requested_at   timestamptz(3) NOT NULL,
  decided_at     timestamptz(3),
  decided_by     text,
  decision_note  varchar(500),
  withdrawn_at   timestamptz(3),
  created_at     timestamptz(3) NOT NULL DEFAULT now(),
  updated_at     timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT hpr_amount_positive CHECK (amount_uc > 0),
  CONSTRAINT hpr_state_vals CHECK (state IN
    ('requested','approved','paid','withdrawn','rejected','cancelled')),
  CONSTRAINT hpr_approved_has_payout CHECK
    ((state IN ('approved','paid','withdrawn')) = (payout_id IS NOT NULL)),
  CONSTRAINT hpr_approved_has_block CHECK (payout_id IS NULL OR approved_block IS NOT NULL),
  CONSTRAINT hpr_withdrawn_has_time CHECK ((state = 'withdrawn') = (withdrawn_at IS NOT NULL)),
  CONSTRAINT hpr_open_is_undecided CHECK ((state = 'requested') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX host_payout_requests_one_open ON host_payout_requests (host_id)
  WHERE state IN ('requested','approved');
CREATE UNIQUE INDEX host_payout_requests_payout ON host_payout_requests (payout_id)
  WHERE payout_id IS NOT NULL;

CREATE TABLE community_acknowledgements (
  wallet_id       text           PRIMARY KEY REFERENCES wallets(id),
  notice_version  varchar(32)    NOT NULL,
  acknowledged_at timestamptz(3) NOT NULL,
  created_at      timestamptz(3) NOT NULL DEFAULT now()
);

CREATE TABLE community_allowlist (
  id         text           PRIMARY KEY,
  role       text           NOT NULL,
  address    char(42)       NOT NULL,
  note       varchar(200),
  added_by   text           NOT NULL,
  added_at   timestamptz(3) NOT NULL,
  removed_at timestamptz(3),
  created_at timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT cal_role_vals CHECK (role IN ('host','customer')),
  CONSTRAINT cal_address_fmt CHECK (address ~ '^0x[0-9a-f]{40}$')
);
CREATE UNIQUE INDEX community_allowlist_live ON community_allowlist (role, address)
  WHERE removed_at IS NULL;
```

| Rule | Where it lives |
|---|---|
| One container per GPU and per port, under any race | `host_jobs_gpu_occupied`, `host_jobs_port_occupied`: a job occupies both until `removed_at`, when the agent has confirmed no container exists. |
| A GPU is released only by a state that says the container is gone | `hj_removed_is_terminal`. |
| The meter's cap never precedes the container | `hj_good_after_start`. |
| A gap the platform could not confirm is never billed | `unconfirmed_ms`, which only grows; the meter bills `floor((min(through_at, last_good_at) − answered_at − unconfirmed_ms) / 1000)` seconds at most. |
| `host_events` is evidence | A trigger in `0003` refuses `UPDATE` and `DELETE`: a correction is a new event. |
| A rejected dispute moves no money | `hdp_rejected_moves_nothing`. |
| An approved payout request stays open until it is paid or withdrawn | `host_payout_requests_one_open` over `requested` and `approved`, so a host cannot ask again while a transfer may be in flight. |
| An acknowledgement is per wallet | `community_acknowledgements` holds the version of the notice the customer acknowledged before their first community rental. |
| The allowlist is the invitation | `community_allowlist`: role `host` may become a host; role `customer` may rent a community GPU while the network is invite-only. A removal is `removed_at`, never a delete. |

### 13.3 Changes to existing tables

Neither is a ledger table, so §11.2's "never on a ledger table" is not engaged.

```sql migration=0003
ALTER TABLE payouts ADD COLUMN method text NOT NULL DEFAULT 'treasury';
ALTER TABLE payouts ADD COLUMN log_index integer;
ALTER TABLE payouts ADD COLUMN approved_by text;
ALTER TABLE payouts ADD CONSTRAINT pay_method_vals CHECK (method IN ('treasury','operator'));
ALTER TABLE payouts ADD CONSTRAINT pay_operator_has_approver
  CHECK (method <> 'operator' OR approved_by IS NOT NULL);
-- one on-chain transfer settles one payout, however many times somebody records it
CREATE UNIQUE INDEX payouts_transfer ON payouts (chain_id, tx_hash, log_index)
  WHERE tx_hash IS NOT NULL AND log_index IS NOT NULL;

ALTER TABLE incidents DROP CONSTRAINT inc_kind_vals;
ALTER TABLE incidents ADD CONSTRAINT inc_kind_vals CHECK (kind IN
  ('content_rejected','mining_detected','scanning_detected','rate_abuse',
   'sanctions_hit','payment_anomaly','ledger_divergence','host_anomaly'));
```

`payouts.method` separates a payout the operator sends by hand from one the treasury
signer will send, so a future automatic sender never picks up a row a person is about to
send; `log_index` and `payouts_transfer` make one on-chain transfer settle at most one
payout. `host_anomaly` is the incident a token used by two agents at once opens.

**Rows, not DDL:** the `community` provider (`slug 'community'`, `kind 'compute'`,
`settlement 'on_chain'`, created **disabled**) and one `community` offer per listed class
(`provider_sku` the class slug) are created by the community provider at boot if missing,
and never re-enabled by it; `host_gpu_models` rows are the operator's, added with
`scripts/host-ops.ts`.
