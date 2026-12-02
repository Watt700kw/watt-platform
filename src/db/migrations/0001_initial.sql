-- 0001_initial.sql
--
-- Generated from spec/data-model.md by `node scripts/check-schema.ts --migration`.
-- Regenerate it rather than editing it by hand: the spec is the source, and CI
-- applies the spec to a real PostgreSQL on every push.
--
-- Forward-only. There is no down migration (spec/data-model.md §11.1). Once this has
-- been applied anywhere, the runner refuses to start on a checksum mismatch, so a
-- correction is 0002 and never an edit to this file.
--
-- Every money column is a bigint holding integer micro-credits. Note well:
-- a bigint column does NOT refuse a float — PostgreSQL rounds 2.5 to 3 on the way
-- in, upward in magnitude. See spec/ledger.md §2.2; the request-edge check is the
-- only defence.
--
-- 29 tables, 51 indexes, 53 foreign keys.

BEGIN;

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    text           PRIMARY KEY,
  checksum   char(64)       NOT NULL,
  applied_at timestamptz(3) NOT NULL DEFAULT now()
);

-- Pass 1: every table. Inline REFERENCES are held back to pass 3, because the
-- tables reference each other in a cycle (ledger_entries -> receipts -> seals) and
-- no creatable linear ordering exists. See spec/data-model.md §11.3.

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

CREATE TABLE sessions (
  id             text           PRIMARY KEY,
  wallet_id      text           NOT NULL,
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

CREATE TABLE api_keys (
  id              text           PRIMARY KEY,
  wallet_id       text           NOT NULL,
  label           varchar(64)    NOT NULL,
  key_prefix      varchar(16)    NOT NULL,         -- 'wk_' + first 8 chars, shown in lists
  key_digest      char(64)       NOT NULL,
  scopes          text           NOT NULL,         -- comma-separated, sorted; see below
  daily_cap_uc    bigint         NOT NULL,
  enabled         boolean        NOT NULL DEFAULT true,
  disabled_at     timestamptz(3),
  disabled_by     text,                            -- 'owner' | 'operator' | 'system'
  last_used_at    timestamptz(3),
  created_by_session_id text,
  deleted_at      timestamptz(3),
  created_at      timestamptz(3) NOT NULL DEFAULT now(),
  updated_at      timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT api_keys_cap_range CHECK (daily_cap_uc >= 0 AND daily_cap_uc <= 1000000000),
  CONSTRAINT api_keys_prefix_fmt CHECK (key_prefix LIKE 'wk\_%')
);

CREATE TABLE api_key_daily_spend (
  api_key_id   text    NOT NULL,
  utc_date     date    NOT NULL,
  spent_uc     bigint  NOT NULL DEFAULT 0,
  charge_count bigint  NOT NULL DEFAULT 0,
  updated_at   timestamptz(3) NOT NULL DEFAULT now(),
  PRIMARY KEY (api_key_id, utc_date),
  CONSTRAINT akds_nonneg CHECK (spent_uc >= 0)
);

CREATE TABLE ssh_keys (
  id              text           PRIMARY KEY,
  wallet_id       text           NOT NULL,
  label           varchar(64)    NOT NULL,
  algorithm       text           NOT NULL,
  public_key      text           NOT NULL,         -- full OpenSSH authorized_keys line
  fingerprint     varchar(64)    NOT NULL,         -- 'SHA256:...'
  deleted_at      timestamptz(3),
  created_at      timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT ssh_alg_vals CHECK (algorithm IN
    ('ssh-ed25519','ecdsa-sha2-nistp256','ecdsa-sha2-nistp384','ssh-rsa'))
);

CREATE TABLE balances (
  wallet_id      text    PRIMARY KEY,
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

CREATE TABLE ledger_entries (
  id                 text           PRIMARY KEY,
  seq                bigserial      NOT NULL,
  wallet_id          text           NOT NULL,
  kind               text           NOT NULL,
  direction          text           NOT NULL,
  amount_uc          bigint         NOT NULL,
  provider_cost_uc   bigint         NOT NULL DEFAULT 0,
  balance_after_uc   bigint         NOT NULL,
  product_line       text,
  source             text           NOT NULL DEFAULT 'balance',
  ref_type           text           NOT NULL,
  ref_id             text           NOT NULL,
  receipt_id         text           NOT NULL,
  api_key_id         text,
  idempotency_key_id text,
  reverses_entry_id  text,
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

CREATE TABLE ledger_postings (
  id          text    PRIMARY KEY,
  entry_id    text    NOT NULL,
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

CREATE TABLE provider_cost_entries (
  id           text    PRIMARY KEY,
  entry_id     text    NOT NULL,
  provider_id  text    NOT NULL,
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

CREATE TABLE holds (
  id           text    PRIMARY KEY,
  wallet_id    text    NOT NULL,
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
  entry_id          text,
  expires_at        timestamptz(3) NOT NULL,
  completed_at      timestamptz(3),
  created_at        timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT idk_state_vals CHECK (state IN ('in_flight','completed')),
  CONSTRAINT idk_key_fmt CHECK (key ~ '^[A-Za-z0-9_.:-]{8,255}$')
);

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

CREATE TABLE machine_offers (
  id                       text        PRIMARY KEY,
  machine_class_id         text        NOT NULL,
  provider_id              text        NOT NULL,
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

CREATE TABLE instances (
  id                   text           PRIMARY KEY,
  wallet_id            text           NOT NULL,
  api_key_id           text,
  machine_class_id     text           NOT NULL,
  provider_id          text,
  provider_instance_id varchar(128),
  requested            jsonb          NOT NULL,
  state                text           NOT NULL DEFAULT 'requested',
  rate_uc_per_hour     bigint         NOT NULL,
  hold_id              text,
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

CREATE TABLE metering_ticks (
  id                 text           PRIMARY KEY,
  instance_id        text           NOT NULL,
  wallet_id          text           NOT NULL,
  tick_seq           bigint         NOT NULL,
  cumulative_seconds bigint         NOT NULL,
  seconds_delta      bigint         NOT NULL,
  rate_uc_per_hour   bigint         NOT NULL,
  amount_uc          bigint         NOT NULL,
  provider_cost_uc   bigint         NOT NULL DEFAULT 0,
  receipt_id         text           NOT NULL,
  ledger_entry_id    text,
  booking_id         text,                           -- reserved for bookings
  through_at         timestamptz(3) NOT NULL,
  is_final           boolean        NOT NULL DEFAULT false,
  created_at         timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT mt_nonneg CHECK (cumulative_seconds >= 0 AND seconds_delta >= 0
                              AND amount_uc >= 0 AND provider_cost_uc >= 0),
  -- a zero tick must not point at an entry, because no entry was written for it
  CONSTRAINT mt_zero_has_no_entry CHECK (amount_uc > 0 OR ledger_entry_id IS NULL)
);

CREATE TABLE models (
  id                        text        PRIMARY KEY,
  slug                      varchar(48) NOT NULL,   -- 'picture-wide', 'clip-5s', 'voice-100w'
  display_name              varchar(64) NOT NULL,
  kind                      text        NOT NULL,
  what_you_get              varchar(96) NOT NULL,   -- 'one image, 1024 x 1024'
  unit                      text        NOT NULL,
  price_uc_per_unit         bigint      NOT NULL,
  provider_cost_uc_per_unit bigint      NOT NULL,
  provider_id               text        NOT NULL,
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

CREATE TABLE outputs (
  id               text           PRIMARY KEY,
  wallet_id        text           NOT NULL,
  api_key_id       text,
  model_id         text           NOT NULL,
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
  receipt_id       text,
  ledger_entry_id  text,
  refund_entry_id  text,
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

CREATE TABLE receipts (
  id               text           PRIMARY KEY,
  wallet_id        text           NOT NULL,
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
  seal_hour        char(13),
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

CREATE TABLE topup_intents (
  id               text           PRIMARY KEY,
  wallet_id        text           NOT NULL,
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

CREATE TABLE deposits (
  id                 text           PRIMARY KEY,
  wallet_id          text           NOT NULL,
  intent_id          text,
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
  ledger_entry_id    text,
  receipt_id         text,
  reorged_at         timestamptz(3),
  reversal_entry_id  text,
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

CREATE TABLE payouts (
  id                  text           PRIMARY KEY,
  wallet_id           text           NOT NULL,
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
  hold_id             text,
  ledger_entry_id     text,
  receipt_id          text,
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

CREATE TABLE x402_payments (
  id               text           PRIMARY KEY,
  payer_address    char(42)       NOT NULL,
  wallet_id        text           NOT NULL,  -- kind 'x402_payer'
  scheme           varchar(32)    NOT NULL DEFAULT 'exact',
  network          varchar(32)    NOT NULL,
  asset            text           NOT NULL,
  asset_amount     text           NOT NULL,
  asset_decimals   integer        NOT NULL,
  quote_uc         bigint         NOT NULL,
  nonce            char(66)       NOT NULL,
  resource         varchar(255)   NOT NULL,
  state            text           NOT NULL DEFAULT 'presented',
  deposit_id       text,
  output_id        text,
  tx_hash          char(66),
  expires_at       timestamptz(3) NOT NULL,
  settled_at       timestamptz(3),
  created_at       timestamptz(3) NOT NULL DEFAULT now(),

  CONSTRAINT x4_state_vals CHECK (state IN
    ('presented','verified','settled','rejected','expired')),
  CONSTRAINT x4_payer_fmt CHECK (payer_address ~ '^0x[0-9a-f]{40}$'),
  CONSTRAINT x4_tx_fmt CHECK (tx_hash IS NULL OR tx_hash ~ '^0x[0-9a-f]{64}$')
);

CREATE TABLE event_outbox (
  id            text           PRIMARY KEY,
  name          varchar(48)    NOT NULL,
  version       integer        NOT NULL DEFAULT 1,
  wallet_id     text,
  ref_type      text,
  ref_id        text,
  payload       jsonb          NOT NULL,
  occurred_at   timestamptz(3) NOT NULL,
  published_at  timestamptz(3),
  attempts      integer        NOT NULL DEFAULT 0,
  last_error    text,
  created_at    timestamptz(3) NOT NULL DEFAULT now()
);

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

CREATE TABLE incidents (
  id          text           PRIMARY KEY,
  kind        text           NOT NULL,
  wallet_id   text,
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

CREATE TABLE bookings (
  id                text           PRIMARY KEY,
  token_id          text,                            -- ERC-1155 id, decimal string
  wallet_id         text           NOT NULL,
  machine_class_id  text           NOT NULL,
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

-- Pass 2: indexes.

CREATE UNIQUE INDEX wallets_address_chain ON wallets (address, chain_id);
CREATE INDEX auth_nonces_expiry ON auth_nonces (expires_at) WHERE consumed_at IS NULL;
CREATE UNIQUE INDEX sessions_token ON sessions (token_digest);
CREATE INDEX sessions_wallet ON sessions (wallet_id, expires_at DESC);
CREATE UNIQUE INDEX api_keys_digest ON api_keys (key_digest);
CREATE INDEX api_keys_wallet ON api_keys (wallet_id) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX ssh_keys_fp ON ssh_keys (wallet_id, fingerprint) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX ledger_entries_seq ON ledger_entries (seq);
CREATE INDEX ledger_entries_wallet_time ON ledger_entries (wallet_id, occurred_at DESC, id DESC);
CREATE INDEX ledger_entries_ref ON ledger_entries (ref_type, ref_id);
CREATE INDEX ledger_entries_receipt ON ledger_entries (receipt_id);
CREATE INDEX ledger_entries_occurred ON ledger_entries (occurred_at);
CREATE UNIQUE INDEX ledger_postings_leg ON ledger_postings (entry_id, leg);
CREATE INDEX ledger_postings_account ON ledger_postings (account, account_ref, occurred_at);
CREATE INDEX ledger_postings_entry ON ledger_postings (entry_id);
CREATE UNIQUE INDEX provider_cost_entries_entry ON provider_cost_entries (entry_id);
CREATE INDEX provider_cost_entries_provider ON provider_cost_entries (provider_id, occurred_at);
CREATE INDEX holds_wallet_active ON holds (wallet_id) WHERE state = 'active';
CREATE INDEX holds_expiry ON holds (expires_at) WHERE state = 'active';
CREATE UNIQUE INDEX idempotency_unique ON idempotency_keys (scope, method, path, key);
CREATE INDEX idempotency_expiry ON idempotency_keys (expires_at);
CREATE UNIQUE INDEX providers_slug ON providers (slug);
CREATE UNIQUE INDEX machine_classes_slug ON machine_classes (slug);
CREATE INDEX machine_classes_listed ON machine_classes (sort_order) WHERE state = 'listed';
CREATE UNIQUE INDEX machine_offers_sku ON machine_offers (provider_id, provider_sku, region);
CREATE INDEX machine_offers_class ON machine_offers (machine_class_id, available, provider_cost_uc_per_hour);
CREATE INDEX instances_wallet ON instances (wallet_id, requested_at DESC);
CREATE UNIQUE INDEX instances_one_running ON instances (wallet_id)
  WHERE state IN ('requested','provisioning','starting','running','stopping');
CREATE INDEX instances_live ON instances (state) WHERE state IN ('running','starting','stopping');
CREATE UNIQUE INDEX metering_ticks_seq ON metering_ticks (instance_id, tick_seq);
CREATE INDEX metering_ticks_instance ON metering_ticks (instance_id, tick_seq);
CREATE UNIQUE INDEX models_slug ON models (slug);
CREATE INDEX outputs_wallet ON outputs (wallet_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX outputs_expiry ON outputs (expires_at) WHERE state = 'ready';
CREATE INDEX outputs_state ON outputs (state) WHERE state IN ('queued','running','screening');
CREATE UNIQUE INDEX receipts_subject_hour ON receipts (ref_type, ref_id, hour, kind);
CREATE INDEX receipts_wallet ON receipts (wallet_id, opened_at DESC);
CREATE INDEX receipts_hour_state ON receipts (hour, state);
CREATE INDEX receipts_seal ON receipts (seal_hour, leaf_index);
CREATE INDEX topup_intents_wallet ON topup_intents (wallet_id, created_at DESC);
CREATE UNIQUE INDEX topup_intents_nonce ON topup_intents (authorization_nonce)
  WHERE authorization_nonce IS NOT NULL;
CREATE UNIQUE INDEX deposits_log ON deposits (chain_id, tx_hash, log_index)
  WHERE tx_hash IS NOT NULL;
CREATE UNIQUE INDEX deposits_authorization ON deposits (authorizer, authorization_nonce)
  WHERE authorization_nonce IS NOT NULL;
CREATE INDEX deposits_wallet ON deposits (wallet_id, detected_at DESC);
CREATE INDEX deposits_confirming ON deposits (state) WHERE state IN ('detected','confirming');
CREATE UNIQUE INDEX payouts_one_in_flight ON payouts (wallet_id)
  WHERE state IN ('requested','submitted');
CREATE INDEX payouts_wallet ON payouts (wallet_id, requested_at DESC);
CREATE UNIQUE INDEX x402_nonce ON x402_payments (payer_address, nonce);
CREATE INDEX event_outbox_unpublished ON event_outbox (id) WHERE published_at IS NULL;
CREATE INDEX event_outbox_name_time ON event_outbox (name, occurred_at DESC);
CREATE INDEX audit_target ON audit_log (target_type, target_id, occurred_at DESC);

-- Pass 3: the foreign keys. This pass is what proves every reference points at
-- something that exists.

ALTER TABLE sessions ADD CONSTRAINT fk_sessions_wallet_id_0 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE api_keys ADD CONSTRAINT fk_api_keys_wallet_id_1 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE api_keys ADD CONSTRAINT fk_api_keys_created_by_session_id_2 FOREIGN KEY (created_by_session_id) REFERENCES sessions(id);
ALTER TABLE api_key_daily_spend ADD CONSTRAINT fk_api_key_daily_spend_api_key_id_3 FOREIGN KEY (api_key_id) REFERENCES api_keys(id);
ALTER TABLE ssh_keys ADD CONSTRAINT fk_ssh_keys_wallet_id_4 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE balances ADD CONSTRAINT fk_balances_wallet_id_5 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE ledger_entries ADD CONSTRAINT fk_ledger_entries_wallet_id_6 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE ledger_entries ADD CONSTRAINT fk_ledger_entries_receipt_id_7 FOREIGN KEY (receipt_id) REFERENCES receipts(id);
ALTER TABLE ledger_entries ADD CONSTRAINT fk_ledger_entries_api_key_id_8 FOREIGN KEY (api_key_id) REFERENCES api_keys(id);
ALTER TABLE ledger_entries ADD CONSTRAINT fk_ledger_entries_idempotency_key_id_9 FOREIGN KEY (idempotency_key_id) REFERENCES idempotency_keys(id);
ALTER TABLE ledger_entries ADD CONSTRAINT fk_ledger_entries_reverses_entry_id_10 FOREIGN KEY (reverses_entry_id) REFERENCES ledger_entries(id);
ALTER TABLE ledger_postings ADD CONSTRAINT fk_ledger_postings_entry_id_11 FOREIGN KEY (entry_id) REFERENCES ledger_entries(id);
ALTER TABLE provider_cost_entries ADD CONSTRAINT fk_provider_cost_entries_entry_id_12 FOREIGN KEY (entry_id) REFERENCES ledger_entries(id);
ALTER TABLE provider_cost_entries ADD CONSTRAINT fk_provider_cost_entries_provider_id_13 FOREIGN KEY (provider_id) REFERENCES providers(id);
ALTER TABLE holds ADD CONSTRAINT fk_holds_wallet_id_14 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE idempotency_keys ADD CONSTRAINT fk_idempotency_keys_entry_id_15 FOREIGN KEY (entry_id) REFERENCES ledger_entries(id);
ALTER TABLE machine_offers ADD CONSTRAINT fk_machine_offers_machine_class_id_16 FOREIGN KEY (machine_class_id) REFERENCES machine_classes(id);
ALTER TABLE machine_offers ADD CONSTRAINT fk_machine_offers_provider_id_17 FOREIGN KEY (provider_id) REFERENCES providers(id);
ALTER TABLE instances ADD CONSTRAINT fk_instances_wallet_id_18 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE instances ADD CONSTRAINT fk_instances_api_key_id_19 FOREIGN KEY (api_key_id) REFERENCES api_keys(id);
ALTER TABLE instances ADD CONSTRAINT fk_instances_machine_class_id_20 FOREIGN KEY (machine_class_id) REFERENCES machine_classes(id);
ALTER TABLE instances ADD CONSTRAINT fk_instances_provider_id_21 FOREIGN KEY (provider_id) REFERENCES providers(id);
ALTER TABLE instances ADD CONSTRAINT fk_instances_hold_id_22 FOREIGN KEY (hold_id) REFERENCES holds(id);
ALTER TABLE metering_ticks ADD CONSTRAINT fk_metering_ticks_instance_id_23 FOREIGN KEY (instance_id) REFERENCES instances(id);
ALTER TABLE metering_ticks ADD CONSTRAINT fk_metering_ticks_wallet_id_24 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE metering_ticks ADD CONSTRAINT fk_metering_ticks_receipt_id_25 FOREIGN KEY (receipt_id) REFERENCES receipts(id);
ALTER TABLE metering_ticks ADD CONSTRAINT fk_metering_ticks_ledger_entry_id_26 FOREIGN KEY (ledger_entry_id) REFERENCES ledger_entries(id);
ALTER TABLE models ADD CONSTRAINT fk_models_provider_id_27 FOREIGN KEY (provider_id) REFERENCES providers(id);
ALTER TABLE outputs ADD CONSTRAINT fk_outputs_wallet_id_28 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE outputs ADD CONSTRAINT fk_outputs_api_key_id_29 FOREIGN KEY (api_key_id) REFERENCES api_keys(id);
ALTER TABLE outputs ADD CONSTRAINT fk_outputs_model_id_30 FOREIGN KEY (model_id) REFERENCES models(id);
ALTER TABLE outputs ADD CONSTRAINT fk_outputs_receipt_id_31 FOREIGN KEY (receipt_id) REFERENCES receipts(id);
ALTER TABLE outputs ADD CONSTRAINT fk_outputs_ledger_entry_id_32 FOREIGN KEY (ledger_entry_id) REFERENCES ledger_entries(id);
ALTER TABLE outputs ADD CONSTRAINT fk_outputs_refund_entry_id_33 FOREIGN KEY (refund_entry_id) REFERENCES ledger_entries(id);
ALTER TABLE receipts ADD CONSTRAINT fk_receipts_wallet_id_34 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE receipts ADD CONSTRAINT fk_receipts_seal_hour_35 FOREIGN KEY (seal_hour) REFERENCES seals(hour);
ALTER TABLE topup_intents ADD CONSTRAINT fk_topup_intents_wallet_id_36 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE deposits ADD CONSTRAINT fk_deposits_wallet_id_37 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE deposits ADD CONSTRAINT fk_deposits_intent_id_38 FOREIGN KEY (intent_id) REFERENCES topup_intents(id);
ALTER TABLE deposits ADD CONSTRAINT fk_deposits_ledger_entry_id_39 FOREIGN KEY (ledger_entry_id) REFERENCES ledger_entries(id);
ALTER TABLE deposits ADD CONSTRAINT fk_deposits_receipt_id_40 FOREIGN KEY (receipt_id) REFERENCES receipts(id);
ALTER TABLE deposits ADD CONSTRAINT fk_deposits_reversal_entry_id_41 FOREIGN KEY (reversal_entry_id) REFERENCES ledger_entries(id);
ALTER TABLE payouts ADD CONSTRAINT fk_payouts_wallet_id_42 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE payouts ADD CONSTRAINT fk_payouts_hold_id_43 FOREIGN KEY (hold_id) REFERENCES holds(id);
ALTER TABLE payouts ADD CONSTRAINT fk_payouts_ledger_entry_id_44 FOREIGN KEY (ledger_entry_id) REFERENCES ledger_entries(id);
ALTER TABLE payouts ADD CONSTRAINT fk_payouts_receipt_id_45 FOREIGN KEY (receipt_id) REFERENCES receipts(id);
ALTER TABLE x402_payments ADD CONSTRAINT fk_x402_payments_wallet_id_46 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE x402_payments ADD CONSTRAINT fk_x402_payments_deposit_id_47 FOREIGN KEY (deposit_id) REFERENCES deposits(id);
ALTER TABLE x402_payments ADD CONSTRAINT fk_x402_payments_output_id_48 FOREIGN KEY (output_id) REFERENCES outputs(id);
ALTER TABLE event_outbox ADD CONSTRAINT fk_event_outbox_wallet_id_49 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE incidents ADD CONSTRAINT fk_incidents_wallet_id_50 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE bookings ADD CONSTRAINT fk_bookings_wallet_id_51 FOREIGN KEY (wallet_id) REFERENCES wallets(id);
ALTER TABLE bookings ADD CONSTRAINT fk_bookings_machine_class_id_52 FOREIGN KEY (machine_class_id) REFERENCES machine_classes(id);

COMMIT;
