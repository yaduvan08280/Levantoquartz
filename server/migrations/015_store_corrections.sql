-- Corrections: an entry already made can be put right.
--
-- Until now a movement, a return, a receipt line, a price, a scrap sale or a
-- guard's figure could never be changed once written. The top administrators
-- may now correct one from the Store workbook in Raw data. The correction
-- code says so for the length of its own transaction:
--     SET LOCAL st.correcting = 'on'
-- and only then is an UPDATE of those rows let through. Nothing else changes:
--   * rows are still never removed, with or without it;
--   * the log can still not be changed at all, so every correction stays on
--     record with who made it and what the figure was before;
--   * stock still only moves with its movements: a corrected quantity moves
--     the stock by the difference, in the same statement.
-- Undo: migrations/down/015_store_corrections.sql

CREATE OR REPLACE FUNCTION st_forbid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND TG_TABLE_NAME <> 'st_log' AND current_setting('st.correcting', true) = 'on' THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'st: % on % is not allowed', TG_OP, TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;

-- A movement whose quantity is corrected takes the stock with it. It keeps
-- its item and its kind: those are never corrected, a wrong one is offset by
-- a movement of its own.
CREATE OR REPLACE FUNCTION st_movement_correct() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('st.correcting', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'st: UPDATE on st_movements is not allowed' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.item_id <> OLD.item_id OR NEW.kind <> OLD.kind OR NEW.id <> OLD.id THEN
    RAISE EXCEPTION 'st: a movement keeps its item and its kind';
  END IF;
  IF NEW.qty IS DISTINCT FROM OLD.qty THEN
    UPDATE st_stock SET on_hand = on_hand + (NEW.qty - OLD.qty) WHERE item_id = NEW.item_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'st: no stock row for item %', NEW.item_id; END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS st_movement_correct ON st_movements;
CREATE TRIGGER st_movement_correct BEFORE UPDATE ON st_movements FOR EACH ROW EXECUTE FUNCTION st_movement_correct();

-- What the guard wrote: the invoice number and the vehicle can be corrected;
-- which entry it belongs to and the dealer stand as first written.
CREATE OR REPLACE FUNCTION st_gate_figures_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'st: gate figures are never removed'; END IF;
  IF current_setting('st.correcting', true) = 'on' THEN
    IF NEW.gate_id <> OLD.gate_id OR NEW.vendor_id IS DISTINCT FROM OLD.vendor_id OR NEW.dealer_text <> OLD.dealer_text THEN
      RAISE EXCEPTION 'st: gate figures cannot be changed';
    END IF;
    RETURN NEW;
  END IF;
  -- Only the invoice number may be filled in later; the rest stands as first written.
  IF NEW.gate_id <> OLD.gate_id OR NEW.vendor_id IS DISTINCT FROM OLD.vendor_id OR NEW.dealer_text <> OLD.dealer_text OR NEW.vehicle_no <> OLD.vehicle_no
     OR (OLD.invoice_no <> '' AND NEW.invoice_no <> OLD.invoice_no) THEN
    RAISE EXCEPTION 'st: gate figures cannot be changed';
  END IF;
  RETURN NEW;
END $$;
