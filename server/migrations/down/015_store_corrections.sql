-- Undo 015_store_corrections.sql: entries can no longer be corrected. What
-- was corrected stays as it was corrected, and stays in the log.
DROP TRIGGER IF EXISTS st_movement_correct ON st_movements;
DROP FUNCTION IF EXISTS st_movement_correct();
CREATE OR REPLACE FUNCTION st_forbid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'st: % on % is not allowed', TG_OP, TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;
CREATE OR REPLACE FUNCTION st_gate_figures_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'st: gate figures are never removed'; END IF;
  -- Only the invoice number may be filled in later; the rest stands as first written.
  IF NEW.gate_id <> OLD.gate_id OR NEW.vendor_id IS DISTINCT FROM OLD.vendor_id OR NEW.dealer_text <> OLD.dealer_text OR NEW.vehicle_no <> OLD.vehicle_no
     OR (OLD.invoice_no <> '' AND NEW.invoice_no <> OLD.invoice_no) THEN
    RAISE EXCEPTION 'st: gate figures cannot be changed';
  END IF;
  RETURN NEW;
END $$;
