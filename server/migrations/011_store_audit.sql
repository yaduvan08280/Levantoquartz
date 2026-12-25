-- Store module, phase 7: the monthly audit, weekly spot checks, and scrap.
-- Undo: migrations/down/011_store_audit.sql

CREATE TABLE IF NOT EXISTS st_scrap_items (
  id          serial PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  unit        text NOT NULL DEFAULT 'pcs',
  -- Scrap is expected from this moment on: what is in the yard then is the opening quantity.
  opened_at   timestamptz NOT NULL DEFAULT now(),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS st_scrap_items_keep ON st_scrap_items;
CREATE TRIGGER st_scrap_items_keep BEFORE DELETE ON st_scrap_items FOR EACH ROW EXECUTE FUNCTION st_forbid();
ALTER TABLE st_items DROP CONSTRAINT IF EXISTS st_items_scrap_fk;
ALTER TABLE st_items ADD CONSTRAINT st_items_scrap_fk FOREIGN KEY (scrap_item_id) REFERENCES st_scrap_items(id);

-- Scrap that did not come from an issue: the opening quantity, a sale, a
-- count that found a difference. Rows are only added.
CREATE TABLE IF NOT EXISTS st_scrap_moves (
  id             bigserial PRIMARY KEY,
  scrap_item_id  integer NOT NULL REFERENCES st_scrap_items(id),
  kind           text NOT NULL CHECK (kind IN ('opening','sale','audit')),
  qty            numeric(14,3) NOT NULL CHECK (qty <> 0),
  ref            text NOT NULL DEFAULT '',
  person_id      integer NOT NULL REFERENCES st_people(id),
  reason         text,
  at             timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind = 'sale' AND qty < 0) OR (kind = 'opening' AND qty > 0) OR kind = 'audit')
);
CREATE INDEX IF NOT EXISTS st_scrap_moves_item_idx ON st_scrap_moves (scrap_item_id);
DROP TRIGGER IF EXISTS st_scrap_moves_keep ON st_scrap_moves;
CREATE TRIGGER st_scrap_moves_keep BEFORE UPDATE OR DELETE ON st_scrap_moves FOR EACH ROW EXECUTE FUNCTION st_forbid();

-- Expected scrap = opening + linked items issued - linked items returned - scrap sold (+/- counted differences).
CREATE OR REPLACE VIEW st_scrap_expected AS
SELECT s.id AS scrap_item_id,
       COALESCE((SELECT sum(m.qty) FROM st_scrap_moves m WHERE m.scrap_item_id = s.id), 0)
       + COALESCE((SELECT sum(-mv.qty) FROM st_movements mv JOIN st_items i ON i.id = mv.item_id
                    WHERE i.scrap_item_id = s.id AND mv.kind IN ('issue','return') AND mv.at >= s.opened_at), 0) AS expected
  FROM st_scrap_items s;

CREATE TABLE IF NOT EXISTS st_scrap_sales (
  id             serial PRIMARY KEY,
  code           text NOT NULL UNIQUE,
  scrap_item_id  integer NOT NULL REFERENCES st_scrap_items(id),
  buyer          text NOT NULL CHECK (length(btrim(buyer)) > 0),
  qty            numeric(14,3) NOT NULL CHECK (qty > 0),
  rate           numeric(14,2) NOT NULL CHECK (rate >= 0),
  total          numeric(16,2) GENERATED ALWAYS AS (round(qty * rate, 2)) STORED,
  guard_id       integer NOT NULL REFERENCES st_people(id),
  at             timestamptz NOT NULL DEFAULT now(),
  move_id        bigint NOT NULL REFERENCES st_scrap_moves(id)
);
DROP TRIGGER IF EXISTS st_scrap_sales_keep ON st_scrap_sales;
CREATE TRIGGER st_scrap_sales_keep BEFORE UPDATE OR DELETE ON st_scrap_sales FOR EACH ROW EXECUTE FUNCTION st_forbid();

-- The monthly audit: the 15th to the 15th.
CREATE TABLE IF NOT EXISTS st_audits (
  id            serial PRIMARY KEY,
  code          text NOT NULL UNIQUE,
  period_from   timestamptz NOT NULL,
  period_to     timestamptz NOT NULL,
  opened_at     timestamptz NOT NULL DEFAULT now(),
  status        text NOT NULL DEFAULT 'open' CHECK (status IN ('open','final')),
  finalised_by  integer REFERENCES st_people(id),
  finalised_at  timestamptz,
  -- The permanent report, as it stood when the audit was closed.
  report        jsonb
);
CREATE OR REPLACE FUNCTION st_audit_final() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.status = 'final' THEN RAISE EXCEPTION 'st: a closed audit cannot be changed'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS st_audit_final ON st_audits;
CREATE TRIGGER st_audit_final BEFORE UPDATE OR DELETE ON st_audits FOR EACH ROW EXECUTE FUNCTION st_audit_final();

CREATE TABLE IF NOT EXISTS st_audit_lines (
  audit_id     integer NOT NULL REFERENCES st_audits(id),
  kind         text NOT NULL CHECK (kind IN ('item','scrap')),
  ref_id       integer NOT NULL,
  -- App stock at the moment the count was typed, the count, and the difference between them.
  app_qty      numeric(14,3) NOT NULL,
  counted      numeric(14,3) NOT NULL CHECK (counted >= 0),
  diff         numeric(14,3) GENERATED ALWAYS AS (counted - app_qty) STORED,
  counted_by   integer NOT NULL REFERENCES st_people(id),
  counted_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (audit_id, kind, ref_id)
);

-- A surprise count of a few items, by someone other than the store person.
CREATE TABLE IF NOT EXISTS st_spot_checks (
  id         serial PRIMARY KEY,
  code       text NOT NULL UNIQUE,
  picked_at  timestamptz NOT NULL DEFAULT now(),
  status     text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  done_by    integer REFERENCES st_people(id),
  done_at    timestamptz
);
CREATE TABLE IF NOT EXISTS st_spot_check_lines (
  check_id  integer NOT NULL REFERENCES st_spot_checks(id),
  item_id   integer NOT NULL REFERENCES st_items(id),
  app_qty   numeric(14,3),
  counted   numeric(14,3) CHECK (counted IS NULL OR counted >= 0),
  PRIMARY KEY (check_id, item_id)
);
DROP TRIGGER IF EXISTS st_spot_checks_keep ON st_spot_checks;
CREATE TRIGGER st_spot_checks_keep BEFORE DELETE ON st_spot_checks FOR EACH ROW EXECUTE FUNCTION st_forbid();
DROP TRIGGER IF EXISTS st_spot_check_lines_keep ON st_spot_check_lines;
CREATE TRIGGER st_spot_check_lines_keep BEFORE DELETE ON st_spot_check_lines FOR EACH ROW EXECUTE FUNCTION st_forbid();
