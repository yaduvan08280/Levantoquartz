-- Store module, phase 3: breakdowns, logged maintenance, and the stock held
-- back for red slips.
-- Undo: migrations/down/007_store_maintenance.sql

CREATE TABLE IF NOT EXISTS st_breakdowns (
  id             serial PRIMARY KEY,
  code           text NOT NULL UNIQUE,
  section_id     integer NOT NULL REFERENCES st_sections(id),
  note           text NOT NULL DEFAULT '',
  reported_by    integer NOT NULL REFERENCES st_people(id),
  reported_at    timestamptz NOT NULL DEFAULT now(),
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','attending','resolved','cancelled')),
  attended_by    integer REFERENCES st_people(id),
  attended_at    timestamptz,
  resolved_by    integer REFERENCES st_people(id),
  resolved_at    timestamptz,
  resolve_note   text,
  cancelled_by   integer REFERENCES st_people(id),
  cancel_reason  text,
  CHECK (status <> 'cancelled' OR (cancelled_by IS NOT NULL AND length(btrim(cancel_reason)) > 0)),
  CHECK (status <> 'resolved' OR (resolved_by IS NOT NULL AND length(btrim(resolve_note)) > 0))
);
CREATE INDEX IF NOT EXISTS st_breakdowns_status_idx ON st_breakdowns (status);
DROP TRIGGER IF EXISTS st_breakdowns_keep ON st_breakdowns;
CREATE TRIGGER st_breakdowns_keep BEFORE DELETE ON st_breakdowns FOR EACH ROW EXECUTE FUNCTION st_forbid();

CREATE TABLE IF NOT EXISTS st_maintenance (
  id                serial PRIMARY KEY,
  code              text NOT NULL UNIQUE,
  section_id        integer NOT NULL REFERENCES st_sections(id),
  about             text NOT NULL CHECK (length(btrim(about)) > 0),
  planned_for       timestamptz NOT NULL,
  -- How long the plant will be shut down. No shutdown has to be said, not left blank.
  shutdown          boolean NOT NULL,
  shutdown_minutes  integer NOT NULL DEFAULT 0,
  logged_by         integer NOT NULL REFERENCES st_people(id),
  logged_at         timestamptz NOT NULL DEFAULT now(),
  status            text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','done','cancelled')),
  done_by           integer REFERENCES st_people(id),
  done_at           timestamptz,
  done_note         text,
  cancelled_by      integer REFERENCES st_people(id),
  cancel_reason     text,
  CHECK ((shutdown AND shutdown_minutes > 0) OR (NOT shutdown AND shutdown_minutes = 0)),
  CHECK (status <> 'cancelled' OR (cancelled_by IS NOT NULL AND length(btrim(cancel_reason)) > 0))
);
CREATE INDEX IF NOT EXISTS st_maintenance_status_idx ON st_maintenance (status, planned_for);
DROP TRIGGER IF EXISTS st_maintenance_keep ON st_maintenance;
CREATE TRIGGER st_maintenance_keep BEFORE DELETE ON st_maintenance FOR EACH ROW EXECUTE FUNCTION st_forbid();

-- A red slip belongs to a breakdown, a yellow slip to logged maintenance, a green slip to neither.
ALTER TABLE st_indents DROP CONSTRAINT IF EXISTS st_indents_breakdown_fk;
ALTER TABLE st_indents ADD CONSTRAINT st_indents_breakdown_fk FOREIGN KEY (breakdown_id) REFERENCES st_breakdowns(id);
ALTER TABLE st_indents DROP CONSTRAINT IF EXISTS st_indents_maintenance_fk;
ALTER TABLE st_indents ADD CONSTRAINT st_indents_maintenance_fk FOREIGN KEY (maintenance_id) REFERENCES st_maintenance(id);
ALTER TABLE st_indents DROP CONSTRAINT IF EXISTS st_indents_slip_link;
ALTER TABLE st_indents ADD CONSTRAINT st_indents_slip_link CHECK (
  (slip = 'green'  AND breakdown_id IS NULL     AND maintenance_id IS NULL) OR
  (slip = 'red'    AND breakdown_id IS NOT NULL AND maintenance_id IS NULL) OR
  (slip = 'yellow' AND breakdown_id IS NULL     AND maintenance_id IS NOT NULL));

-- Stock held back for one line of a red slip. The total per item is kept on
-- st_stock.reserved by the database, which refuses to let on-hand stock drop
-- below it: reserved stock cannot be issued to any other indent.
CREATE TABLE IF NOT EXISTS st_reservations (
  line_id  integer PRIMARY KEY REFERENCES st_indent_lines(id),
  item_id  integer NOT NULL REFERENCES st_items(id),
  qty      numeric(14,3) NOT NULL CHECK (qty > 0),
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS st_reservations_item_idx ON st_reservations (item_id);

CREATE OR REPLACE FUNCTION st_reservation_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP IN ('UPDATE','DELETE') THEN
    UPDATE st_stock SET reserved = reserved - OLD.qty WHERE item_id = OLD.item_id;
  END IF;
  IF TG_OP IN ('INSERT','UPDATE') THEN
    UPDATE st_stock SET reserved = reserved + NEW.qty WHERE item_id = NEW.item_id;
    RETURN NEW;
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS st_reservation_apply ON st_reservations;
CREATE TRIGGER st_reservation_apply AFTER INSERT OR UPDATE OR DELETE ON st_reservations FOR EACH ROW EXECUTE FUNCTION st_reservation_apply();
