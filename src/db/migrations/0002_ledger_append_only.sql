-- 0002_ledger_append_only.sql
--
-- The ledger tables refuse to be edited, enforced by the database.
--
-- spec/data-model.md §3.2: "ledger_entries is **append-only**. No UPDATE, no DELETE, no
-- updated_at. Enforce it with a database rule or trigger, not a code convention. A
-- correction is a new entry."
--
-- ## Why this is 0002 and not part of 0001
--
-- 0001_initial.sql is generated verbatim by `node scripts/check-schema.ts --migration`
-- from spec/data-model.md, and its own header says to regenerate rather than edit it. The
-- generator emits the document's `sql` blocks, and the document states the append-only
-- rule in prose rather than as DDL — so there is nothing for the generator to emit, and
-- hand-editing its output would put this file's content somewhere that the next
-- regeneration silently deletes.
--
-- ## Why ledger_postings too
--
-- An entry nobody can change whose legs anybody can is not immutable. An edited posting
-- would let an entry stop summing to zero after it was committed, which is invariant I4,
-- and I4 cannot be a column constraint because it spans rows.
--
-- ## Why provider_cost_entries is different
--
-- §3.4 wants that one mutable on exactly two columns: `basis` moves to 'reconciled' when
-- a provider invoice lands and `basis_detail` records both figures. It is "the only table
-- in the ledger family that is ever updated, and only on that one field", so its trigger
-- permits those two and refuses the other eight.
--
-- All three raise with `ledger_entry_immutable` in the message, which is the code
-- spec/errors.md §6 reserves for exactly this and calls "a bug worth paging someone
-- about".

BEGIN;

CREATE FUNCTION ledger_append_only() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entry_immutable: % on %.% is refused; the ledger is append-only and a correction is a new entry (spec/data-model.md 3.2)',
    TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME
    USING ERRCODE = 'P0001';
END;
$$;

CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();

CREATE TRIGGER ledger_postings_append_only
  BEFORE UPDATE OR DELETE ON ledger_postings
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();

CREATE FUNCTION provider_cost_entries_reconcile_only() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'ledger_entry_immutable: DELETE on provider_cost_entries is refused (spec/data-model.md 3.4)'
      USING ERRCODE = 'P0001';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.entry_id IS DISTINCT FROM OLD.entry_id
     OR NEW.provider_id IS DISTINCT FROM OLD.provider_id
     OR NEW.ref_type IS DISTINCT FROM OLD.ref_type
     OR NEW.ref_id IS DISTINCT FROM OLD.ref_id
     OR NEW.cost_uc IS DISTINCT FROM OLD.cost_uc
     OR NEW.occurred_at IS DISTINCT FROM OLD.occurred_at
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'ledger_entry_immutable: only basis and basis_detail may change on provider_cost_entries (spec/data-model.md 3.4)'
      USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER provider_cost_entries_reconcile_only
  BEFORE UPDATE OR DELETE ON provider_cost_entries
  FOR EACH ROW EXECUTE FUNCTION provider_cost_entries_reconcile_only();

COMMIT;
