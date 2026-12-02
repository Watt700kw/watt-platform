-- 0003_community_hosts.sql
--
-- People who own a GPU list it, and are paid a share of every metered second a customer
-- uses it. spec/data-model.md §13; the design is docs/marketplace.md.
--
-- ## Where this comes from
--
-- spec/data-model.md §13 is the source, in blocks fenced `sql migration=0003`. The
-- tables, indexes and alters below are those blocks, unchanged, in an order PostgreSQL can
-- create: every table here refers only to tables that already exist or are created above
-- it. They are not generated, because 0001 is the only generated migration and it is
-- applied and checksummed in production. src/db/schema.test.ts applies 0001, 0002 and this
-- file to one database and the document to another and compares the catalogs, so a
-- statement here that drifts from §13 fails there rather than in production.
--
-- ## What the document cannot say
--
-- Two triggers, at the end. The document states both rules in prose, because the
-- generator emits tables and indexes only; schema.test.ts names them as the triggers this
-- migration adds.

BEGIN;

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

-- host_events is evidence: the reliability record and a dispute are decided on it, so a
-- correction is a new event and never an edit.
CREATE FUNCTION host_events_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'host_events is append-only: % is refused; a correction is a new event (spec/data-model.md 13.2)',
    TG_OP
    USING ERRCODE = 'P0001';
END;
$$;

CREATE TRIGGER host_events_append_only
  BEFORE UPDATE OR DELETE ON host_events
  FOR EACH ROW EXECUTE FUNCTION host_events_append_only();

-- A token is bound to one machine for good, its digest and host never change, a revoked
-- token stays revoked, and no token is deleted: a CHECK cannot see the old row.
CREATE FUNCTION host_tokens_bind_once() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'host_tokens: a token is never deleted; revoke it (spec/data-model.md 13.1)'
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.host_id IS DISTINCT FROM OLD.host_id
     OR NEW.token_digest IS DISTINCT FROM OLD.token_digest
     OR NEW.token_prefix IS DISTINCT FROM OLD.token_prefix
     OR NEW.rotates_token_id IS DISTINCT FROM OLD.rotates_token_id THEN
    RAISE EXCEPTION 'host_tokens: a token''s digest, host and rotation never change (spec/data-model.md 13.1)'
      USING ERRCODE = 'P0001';
  END IF;
  IF OLD.machine_id IS NOT NULL AND NEW.machine_id IS DISTINCT FROM OLD.machine_id THEN
    RAISE EXCEPTION 'host_tokens: a token is bound to one machine for good (spec/data-model.md 13.1)'
      USING ERRCODE = 'P0001';
  END IF;
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'host_tokens: a revoked token stays revoked (spec/data-model.md 13.1)'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER host_tokens_bind_once
  BEFORE UPDATE OR DELETE ON host_tokens
  FOR EACH ROW EXECUTE FUNCTION host_tokens_bind_once();

COMMIT;
