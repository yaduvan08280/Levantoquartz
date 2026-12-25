-- Store module, phase 6: the guard's gate register, the store's receipts, and
-- invoices.
--
-- The guard's figures (dealer, material, quantity, invoice number) are kept
-- apart from the gate pass itself. Nothing a store person can call reads
-- them: the store sees that a gate pass exists, and nothing more.
-- Undo: migrations/down/010_store_gate.sql

CREATE TABLE IF NOT EXISTS st_gate_entries (
  id          serial PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  guard_id    integer NOT NULL REFERENCES st_people(id),
  at          timestamptz NOT NULL DEFAULT now(),
  -- 'store': a delivery the store has to receive. 'other': anything else that came in (say why).
  kind        text NOT NULL DEFAULT 'store' CHECK (kind IN ('store','other')),
  note        text NOT NULL DEFAULT '',
  no_invoice  boolean NOT NULL DEFAULT false,
  receipt_id  integer,
  closed_at   timestamptz,
  flagged_at  timestamptz,
  CHECK (kind = 'store' OR length(btrim(note)) > 0)
);
CREATE INDEX IF NOT EXISTS st_gate_entries_open_idx ON st_gate_entries (at) WHERE closed_at IS NULL;
DROP TRIGGER IF EXISTS st_gate_entries_keep ON st_gate_entries;
CREATE TRIGGER st_gate_entries_keep BEFORE DELETE ON st_gate_entries FOR EACH ROW EXECUTE FUNCTION st_forbid();

-- What the guard wrote down. Read only by the guard who wrote it and by the top level.
CREATE TABLE IF NOT EXISTS st_gate_figures (
  gate_id      integer PRIMARY KEY REFERENCES st_gate_entries(id),
  invoice_no   text NOT NULL DEFAULT '',
  vendor_id    integer REFERENCES st_vendors(id),
  dealer_text  text NOT NULL DEFAULT '',
  vehicle_no   text NOT NULL DEFAULT '',
  CHECK (vendor_id IS NOT NULL OR length(btrim(dealer_text)) > 0)
);
CREATE TABLE IF NOT EXISTS st_gate_lines (
  id             serial PRIMARY KEY,
  gate_id        integer NOT NULL REFERENCES st_gate_entries(id),
  item_id        integer REFERENCES st_items(id),
  material_text  text NOT NULL DEFAULT '',
  qty            numeric(14,3) NOT NULL CHECK (qty > 0),
  CHECK (item_id IS NOT NULL OR length(btrim(material_text)) > 0)
);
CREATE INDEX IF NOT EXISTS st_gate_lines_gate_idx ON st_gate_lines (gate_id);
DROP TRIGGER IF EXISTS st_gate_lines_keep ON st_gate_lines;
CREATE TRIGGER st_gate_lines_keep BEFORE UPDATE OR DELETE ON st_gate_lines FOR EACH ROW EXECUTE FUNCTION st_forbid();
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
DROP TRIGGER IF EXISTS st_gate_figures_fixed ON st_gate_figures;
CREATE TRIGGER st_gate_figures_fixed BEFORE UPDATE OR DELETE ON st_gate_figures FOR EACH ROW EXECUTE FUNCTION st_gate_figures_fixed();

CREATE TABLE IF NOT EXISTS st_receipts (
  id                serial PRIMARY KEY,
  code              text NOT NULL UNIQUE,
  order_id          integer NOT NULL REFERENCES st_orders(id),
  gate_id           integer REFERENCES st_gate_entries(id),
  received_by       integer NOT NULL REFERENCES st_people(id),
  at                timestamptz NOT NULL DEFAULT now(),
  -- The invoice: its photo, or the date it is expected by.
  invoice_file_id   text REFERENCES st_files(id),
  invoice_expected  date,
  invoice_at        timestamptz,
  reminded_on       date,
  flagged_at        timestamptz,
  CHECK (invoice_file_id IS NOT NULL OR invoice_expected IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS st_receipts_gate_key ON st_receipts (gate_id) WHERE gate_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS st_receipts_order_idx ON st_receipts (order_id);
DROP TRIGGER IF EXISTS st_receipts_keep ON st_receipts;
CREATE TRIGGER st_receipts_keep BEFORE DELETE ON st_receipts FOR EACH ROW EXECUTE FUNCTION st_forbid();
ALTER TABLE st_gate_entries DROP CONSTRAINT IF EXISTS st_gate_entries_receipt_fk;
ALTER TABLE st_gate_entries ADD CONSTRAINT st_gate_entries_receipt_fk FOREIGN KEY (receipt_id) REFERENCES st_receipts(id);

CREATE TABLE IF NOT EXISTS st_receipt_lines (
  id             serial PRIMARY KEY,
  receipt_id     integer NOT NULL REFERENCES st_receipts(id),
  order_line_id  integer NOT NULL REFERENCES st_order_lines(id),
  item_id        integer NOT NULL REFERENCES st_items(id),
  qty            numeric(14,3) NOT NULL CHECK (qty > 0),
  movement_id    bigint NOT NULL REFERENCES st_movements(id)
);
CREATE INDEX IF NOT EXISTS st_receipt_lines_receipt_idx ON st_receipt_lines (receipt_id);
DROP TRIGGER IF EXISTS st_receipt_lines_keep ON st_receipt_lines;
CREATE TRIGGER st_receipt_lines_keep BEFORE UPDATE OR DELETE ON st_receipt_lines FOR EACH ROW EXECUTE FUNCTION st_forbid();
