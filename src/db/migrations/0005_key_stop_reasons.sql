-- 0005_key_stop_reasons.sql
--
-- Two more reasons a machine stops: the API key that rented it reached its daily cap, or
-- was disabled or deleted. A machine that cannot be billed must not keep running, and the
-- stop needs a true reason to record. spec/data-model.md, the block fenced
-- `sql migration=0005`; these are its statements, unchanged.

BEGIN;

ALTER TABLE instances DROP CONSTRAINT ins_stop_reason_vals;
ALTER TABLE instances ADD CONSTRAINT ins_stop_reason_vals CHECK (stop_reason IS NULL OR stop_reason IN
    ('user','balance_exhausted','provider_dropped','never_answered',
     'terms_violation','operator','expired','spend_cap_reached','key_disabled'));

COMMIT;
