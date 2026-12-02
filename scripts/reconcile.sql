-- WATT — ledger reconciliation.
--
-- Read-only. PostgreSQL. Returns **one row per divergence**, so an empty result is a
-- clean run. Each row carries the invariant's number from spec/ledger.md §11, the
-- subject, and the two figures that disagree.
--
--   psql "$DATABASE_URL" -f scripts/reconcile.sql
--
-- Written as queries rather than as code so that it can be run by a job, in CI, or by
-- hand without deploying anything.
--
-- Schedule (spec/ledger.md §11.1): hourly, and in CI after the property test. The
-- public books run their own comparison against the ledger, and provider invoices are
-- reconciled monthly.
--
-- This script repairs nothing. A reconciliation job that fixes what it finds destroys
-- the evidence of how it broke. On any row returned here, open an `incidents` row of
-- kind `ledger_divergence`, severity `critical`, and let a human decide the correcting
-- `adjustment` entry, which goes through charge() or refund() like every other money
-- movement.

\set ON_ERROR_STOP on

WITH

-- I5  balances.balance_uc = -SUM(user_balance postings)
--     The cache against the truth. This is the one that catches a hand-written UPDATE.
invariant_5 AS (
  SELECT
    'I5' AS invariant,
    'balance cache disagrees with the postings' AS problem,
    b.wallet_id AS subject,
    b.balance_uc AS recorded,
    COALESCE(-SUM(p.amount_uc), 0) AS computed
  FROM balances b
  LEFT JOIN ledger_postings p
    ON p.account = 'user_balance' AND p.account_ref = b.wallet_id
  GROUP BY b.wallet_id, b.balance_uc
  HAVING b.balance_uc <> COALESCE(-SUM(p.amount_uc), 0)
),

-- I4  SUM(amount_uc) = 0 over the postings of every entry
--     Double entry, as arithmetic. Cannot be a column constraint: it spans rows.
invariant_4 AS (
  SELECT
    'I4' AS invariant,
    'entry postings do not sum to zero' AS problem,
    p.entry_id AS subject,
    0::bigint AS recorded,
    SUM(p.amount_uc) AS computed
  FROM ledger_postings p
  GROUP BY p.entry_id
  HAVING SUM(p.amount_uc) <> 0
),

-- I2  held_uc equals the sum of the wallet's active holds
invariant_2 AS (
  SELECT
    'I2' AS invariant,
    'held_uc disagrees with the active holds' AS problem,
    b.wallet_id AS subject,
    b.held_uc AS recorded,
    COALESCE(SUM(h.amount_uc), 0) AS computed
  FROM balances b
  LEFT JOIN holds h
    ON h.wallet_id = b.wallet_id AND h.state = 'active'
  GROUP BY b.wallet_id, b.held_uc
  HAVING b.held_uc <> COALESCE(SUM(h.amount_uc), 0)
),

-- I6  No value is created and none is destroyed.
--     deposits - charges + refunds - payouts + grants = the sum of all balances.
--     Expressed over the accounts, which is the same statement and one scan.
money_in_out AS (
  SELECT
    COALESCE(SUM(CASE WHEN account = 'user_balance' THEN -amount_uc ELSE 0 END), 0) AS owed_to_users
  FROM ledger_postings
),
balances_total AS (
  SELECT COALESCE(SUM(balance_uc), 0) AS total FROM balances
),
invariant_6 AS (
  SELECT
    'I6' AS invariant,
    'the sum of all balances disagrees with the sum of all user_balance postings' AS problem,
    'all wallets' AS subject,
    bt.total AS recorded,
    mio.owed_to_users AS computed
  FROM balances_total bt, money_in_out mio
  WHERE bt.total <> mio.owed_to_users
),

-- I7  Every charge with a provider cost has exactly one provider_cost_entries row
invariant_7 AS (
  SELECT
    'I7' AS invariant,
    'charge with a provider cost has no matching cost entry' AS problem,
    e.id AS subject,
    e.provider_cost_uc AS recorded,
    COALESCE(SUM(pce.cost_uc), 0) AS computed
  FROM ledger_entries e
  LEFT JOIN provider_cost_entries pce ON pce.entry_id = e.id
  WHERE e.provider_cost_uc > 0
  GROUP BY e.id, e.provider_cost_uc
  HAVING COUNT(pce.id) <> 1 OR COALESCE(SUM(pce.cost_uc), 0) <> e.provider_cost_uc
),

-- I10  The refunds against a charge never exceed it.
--      There is no path to refunding more than was charged; this proves none appeared.
invariant_10 AS (
  SELECT
    'I10' AS invariant,
    'refunds against a charge exceed the charge' AS problem,
    c.id AS subject,
    c.amount_uc AS recorded,
    SUM(r.amount_uc) AS computed
  FROM ledger_entries c
  JOIN ledger_entries r ON r.reverses_entry_id = c.id
  GROUP BY c.id, c.amount_uc
  HAVING SUM(r.amount_uc) > c.amount_uc
),

-- I11  receipts.amount_uc = the sum of its entries
invariant_11 AS (
  SELECT
    'I11' AS invariant,
    'receipt total disagrees with its entries' AS problem,
    rc.id AS subject,
    rc.amount_uc AS recorded,
    COALESCE(SUM(e.amount_uc), 0) AS computed
  FROM receipts rc
  LEFT JOIN ledger_entries e ON e.receipt_id = rc.id
  GROUP BY rc.id, rc.amount_uc
  HAVING rc.amount_uc <> COALESCE(SUM(e.amount_uc), 0)
),

-- I12  SUM(tick deltas) = floor(rate * metered_seconds / 3600)
--
--      Flooring each tick independently favours the user, so no balance goes wrong and
--      no test fails. The only symptom is the public books' totals drifting a few
--      micro-credits from the ledger over time. This query is the only thing that
--      catches it.
invariant_12_tick_sum AS (
  SELECT
    'I12' AS invariant,
    'the tick deltas do not sum to the closed-form amount' AS problem,
    i.id AS subject,
    COALESCE(SUM(t.amount_uc), 0) AS recorded,
    (i.rate_uc_per_hour * i.metered_seconds) / 3600 AS computed
  FROM instances i
  LEFT JOIN metering_ticks t ON t.instance_id = i.id
  GROUP BY i.id, i.rate_uc_per_hour, i.metered_seconds
  HAVING COALESCE(SUM(t.amount_uc), 0) <> (i.rate_uc_per_hour * i.metered_seconds) / 3600
),

-- I12b  SUM(seconds_delta) = the final cumulative_seconds, and both = metered_seconds
invariant_12_seconds AS (
  SELECT
    'I12' AS invariant,
    'the tick seconds do not sum to the instance metered_seconds' AS problem,
    i.id AS subject,
    i.metered_seconds AS recorded,
    COALESCE(SUM(t.seconds_delta), 0) AS computed
  FROM instances i
  LEFT JOIN metering_ticks t ON t.instance_id = i.id
  GROUP BY i.id, i.metered_seconds
  HAVING i.metered_seconds <> COALESCE(SUM(t.seconds_delta), 0)
),

-- I13  No instance with answered_at IS NULL has any ledger entry.
--      The database already refuses the row via ins_never_answered_never_charged. This
--      catches an entry written around it.
invariant_13 AS (
  SELECT
    'I13' AS invariant,
    'a machine that never answered has a ledger entry' AS problem,
    i.id AS subject,
    0::bigint AS recorded,
    COALESCE(SUM(e.amount_uc), 0) AS computed
  FROM instances i
  JOIN ledger_entries e ON e.ref_type = 'instance' AND e.ref_id = i.id
  WHERE i.answered_at IS NULL
  GROUP BY i.id
),

-- A tick with money and no ledger entry, older than the in-flight window.
--
-- spec/ledger.md §7.3 writes the tick before the charge, because the tick is the
-- idempotency anchor. That makes `amount_uc > 0 AND ledger_entry_id IS NULL` a legal
-- transient state, which is why it is not a CHECK. A crash in that window leaves one
-- behind, and the fix is to call charge() again with the same key — which either
-- completes it or returns the charge that already happened.
--
-- Five minutes of grace, so a tick that is simply in flight is not reported.
orphaned_ticks AS (
  SELECT
    'I12' AS invariant,
    'a tick has an amount but no ledger entry — re-run charge() with its key' AS problem,
    t.id AS subject,
    t.amount_uc AS recorded,
    0::bigint AS computed
  FROM metering_ticks t
  WHERE t.amount_uc > 0
    AND t.ledger_entry_id IS NULL
    AND t.created_at < now() - interval '5 minutes'
),

-- A failed or blocked output must leave the user whole.
-- out_failed_is_free enforces it; this catches a row written around the constraint.
failed_outputs_are_free AS (
  SELECT
    'S3' AS invariant,
    'a failed or blocked output is not fully refunded' AS problem,
    o.id AS subject,
    o.charged_uc AS recorded,
    o.refunded_uc AS computed
  FROM outputs o
  WHERE o.state IN ('failed', 'blocked') AND o.refunded_uc <> o.charged_uc
),

-- A refund does not give daily-cap budget back (spec/ledger.md §9.1 step 7), so
-- spent_uc must never fall. A decrease means something wrote this table directly.
spend_never_decreases AS (
  SELECT
    'I9' AS invariant,
    'daily spend is below the charges recorded against the key that day' AS problem,
    d.api_key_id || ' ' || d.utc_date::text AS subject,
    d.spent_uc AS recorded,
    COALESCE(SUM(e.amount_uc), 0) AS computed
  FROM api_key_daily_spend d
  LEFT JOIN ledger_entries e
    ON e.api_key_id = d.api_key_id
   AND e.direction = 'debit_user'
   AND e.kind IN ('machine_meter', 'output')
   AND (e.occurred_at AT TIME ZONE 'UTC')::date = d.utc_date
  GROUP BY d.api_key_id, d.utc_date, d.spent_uc
  HAVING d.spent_uc < COALESCE(SUM(e.amount_uc), 0)
),

-- Sealed receipts must have a leaf hash and belong to a confirmed seal, or the claim
-- that anyone can check their own line is not true for that line.
sealed_receipts_are_provable AS (
  SELECT
    'S4' AS invariant,
    'a sealed receipt has no leaf hash or no confirmed seal' AS problem,
    rc.id AS subject,
    0::bigint AS recorded,
    1::bigint AS computed
  FROM receipts rc
  LEFT JOIN seals s ON s.hour = rc.seal_hour
  WHERE rc.state = 'sealed'
    AND (rc.leaf_hash IS NULL OR s.hour IS NULL OR s.state <> 'confirmed')
),

-- A seal's leaf_count must match the receipts that point at it, or the tree was built
-- over a different set than the one we can show.
seal_leaf_counts AS (
  SELECT
    'S4' AS invariant,
    'a seal leaf_count disagrees with the receipts in that hour' AS problem,
    s.hour AS subject,
    s.leaf_count::bigint AS recorded,
    COUNT(rc.id)::bigint AS computed
  FROM seals s
  LEFT JOIN receipts rc ON rc.seal_hour = s.hour
  GROUP BY s.hour, s.leaf_count
  HAVING s.leaf_count <> COUNT(rc.id)
),

-- I15  A community host's share of a charge never exceeds the charge.
--      The host is paid out of what the customer was charged, never on top of it.
invariant_15 AS (
  SELECT
    'I15' AS invariant,
    'a host share exceeds the charge it came from' AS problem,
    pce.entry_id AS subject,
    e.amount_uc AS recorded,
    pce.cost_uc AS computed
  FROM provider_cost_entries pce
  JOIN hosts h ON h.payee_provider_id = pce.provider_id
  JOIN ledger_entries e ON e.id = pce.entry_id
  WHERE pce.cost_uc > e.amount_uc
),

-- I16  A rental's accrued host share = ceil(earning_base_uc * share_bps / 10000).
--      Cumulative, then difference: the share is rounded once over the whole rental, so
--      a cadence of ticks cannot round in the host's favour.
invariant_16 AS (
  SELECT
    'I16' AS invariant,
    'a rental''s accrued host share is not the share of what was charged' AS problem,
    j.id AS subject,
    COALESCE(SUM(pce.cost_uc), 0)::bigint AS recorded,
    ((j.earning_base_uc * j.share_bps + 9999) / 10000)::bigint AS computed
  FROM host_jobs j
  JOIN hosts h ON h.id = j.host_id
  LEFT JOIN provider_cost_entries pce
    ON pce.ref_type = 'instance' AND pce.ref_id = j.instance_id AND pce.provider_id = h.payee_provider_id
  WHERE j.kind = 'rental'
  GROUP BY j.id, j.earning_base_uc, j.share_bps
  HAVING COALESCE(SUM(pce.cost_uc), 0) <> (j.earning_base_uc * j.share_bps + 9999) / 10000
),

-- I17  No community second billed that the platform did not confirm.
--      floor((last_good_at - answered_at - unconfirmed_ms) / 1000), and zero before the
--      first good heartbeat. The tick's through_at is the real instant and not compared.
invariant_17 AS (
  SELECT
    'I17' AS invariant,
    'a community rental billed seconds the platform did not confirm' AS problem,
    i.id AS subject,
    i.metered_seconds::bigint AS recorded,
    CASE WHEN j.last_good_at IS NULL THEN 0
         ELSE GREATEST(0, FLOOR((EXTRACT(EPOCH FROM (j.last_good_at - i.answered_at)) * 1000 - j.unconfirmed_ms) / 1000))
    END::bigint AS computed
  FROM host_jobs j
  JOIN instances i ON i.id = j.instance_id
  WHERE j.kind = 'rental' AND i.answered_at IS NOT NULL
    AND i.metered_seconds > CASE WHEN j.last_good_at IS NULL THEN 0
         ELSE GREATEST(0, FLOOR((EXTRACT(EPOCH FROM (j.last_good_at - i.answered_at)) * 1000 - j.unconfirmed_ms) / 1000))
    END
),

-- I18  Every approved, paid or withdrawn host payout request has a release of its amount.
invariant_18 AS (
  SELECT
    'I18' AS invariant,
    'a host payout request has no release of its amount' AS problem,
    r.id AS subject,
    r.amount_uc AS recorded,
    COALESCE(SUM(e.amount_uc), 0)::bigint AS computed
  FROM host_payout_requests r
  LEFT JOIN ledger_entries e
    ON e.ref_type = 'adjustment' AND e.ref_id = r.id AND e.kind = 'adjustment' AND e.direction = 'credit_user'
  WHERE r.state IN ('approved', 'paid', 'withdrawn')
  GROUP BY r.id, r.amount_uc
  HAVING r.amount_uc <> COALESCE(SUM(e.amount_uc), 0)
),

divergences AS (
  SELECT * FROM invariant_2
  UNION ALL SELECT * FROM invariant_4
  UNION ALL SELECT * FROM invariant_5
  UNION ALL SELECT * FROM invariant_6
  UNION ALL SELECT * FROM invariant_7
  UNION ALL SELECT * FROM invariant_10
  UNION ALL SELECT * FROM invariant_11
  UNION ALL SELECT * FROM invariant_12_tick_sum
  UNION ALL SELECT * FROM invariant_12_seconds
  UNION ALL SELECT * FROM invariant_13
  UNION ALL SELECT * FROM orphaned_ticks
  UNION ALL SELECT * FROM failed_outputs_are_free
  UNION ALL SELECT * FROM spend_never_decreases
  UNION ALL SELECT * FROM sealed_receipts_are_provable
  UNION ALL SELECT * FROM seal_leaf_counts
  UNION ALL SELECT * FROM invariant_15
  UNION ALL SELECT * FROM invariant_16
  UNION ALL SELECT * FROM invariant_17
  UNION ALL SELECT * FROM invariant_18
)

SELECT
  invariant,
  problem,
  subject,
  recorded,
  computed,
  computed - recorded AS difference
FROM divergences
ORDER BY invariant, subject;
