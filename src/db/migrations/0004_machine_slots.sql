-- 0004_machine_slots.sql
--
-- A wallet that holds enough $WATT may run more than one machine at once. The limit
-- stays a unique index: each live machine takes a numbered slot, and the index refuses two
-- live machines of one wallet in one slot. spec/data-model.md, the block fenced
-- `sql migration=0004`; these are its statements, unchanged.
--
-- Every existing row gets slot 1, so nothing changes for a wallet with no tier: it is
-- only ever offered slot 1, and a second live machine is refused as before.

BEGIN;

ALTER TABLE instances ADD COLUMN live_slot smallint NOT NULL DEFAULT 1;
ALTER TABLE instances ADD CONSTRAINT ins_live_slot_range CHECK (live_slot BETWEEN 1 AND 8);
DROP INDEX instances_one_running;
CREATE UNIQUE INDEX instances_one_running ON instances (wallet_id, live_slot)
  WHERE state IN ('requested','provisioning','starting','running','stopping');

COMMIT;
