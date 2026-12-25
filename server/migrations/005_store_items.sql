-- Store module, phase 1: the item master, shelves, plant sections, stock and
-- its movements.
--
-- Stock changes in one way only: a row added to st_movements. The balance in
-- st_stock is kept by the database from those rows, cannot be set directly,
-- and cannot go below zero (or below what is reserved for breakdowns).
-- Undo: migrations/down/005_store_items.sql

CREATE TABLE IF NOT EXISTS st_sections (
  id          serial PRIMARY KEY,
  name        text NOT NULL UNIQUE,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
INSERT INTO st_sections(name)
SELECT x FROM unnest(ARRAY['Batching','Resin','Mixer','Pressing','Oven','Vacuum','Trolley','Calibration','Polishing','Q.C.','Dispatch','Utilities','Store','Office']) AS x
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS st_shelves (
  id          serial PRIMARY KEY,
  code        text NOT NULL UNIQUE,
  name        text NOT NULL DEFAULT '',
  barcode     text NOT NULL UNIQUE,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS st_items (
  id               serial PRIMARY KEY,
  item_no          text NOT NULL UNIQUE,
  name             text NOT NULL,
  slang            text NOT NULL DEFAULT '',
  unit             text NOT NULL DEFAULT 'pcs',
  decimals         boolean NOT NULL DEFAULT false,
  min_qty          numeric(14,3) NOT NULL DEFAULT 0 CHECK (min_qty >= 0),
  max_qty          numeric(14,3) NOT NULL DEFAULT 0 CHECK (max_qty >= 0),
  lead_days        integer NOT NULL DEFAULT 0 CHECK (lead_days >= 0),
  -- What the label's 2D code holds: a long random code, not the item number,
  -- so it cannot be typed from memory.
  barcode          text NOT NULL UNIQUE,
  needs_quotation  boolean NOT NULL DEFAULT true,
  scrap_item_id    integer,
  shelf_id         integer REFERENCES st_shelves(id),
  active           boolean NOT NULL DEFAULT true,
  cancel_reason    text,
  created_by       integer REFERENCES st_people(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CHECK (active OR length(btrim(cancel_reason)) > 0)
);
CREATE INDEX IF NOT EXISTS st_items_search_idx ON st_items (lower(item_no), lower(name), lower(slang));

CREATE TABLE IF NOT EXISTS st_stock (
  item_id   integer PRIMARY KEY REFERENCES st_items(id),
  on_hand   numeric(14,3) NOT NULL DEFAULT 0,
  reserved  numeric(14,3) NOT NULL DEFAULT 0,
  CONSTRAINT st_stock_not_negative CHECK (on_hand >= 0),
  CONSTRAINT st_stock_reserved_not_negative CHECK (reserved >= 0),
  CONSTRAINT st_stock_reserved_fits CHECK (reserved <= on_hand)
);

CREATE OR REPLACE FUNCTION st_item_stock_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO st_stock(item_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS st_item_stock_row ON st_items;
CREATE TRIGGER st_item_stock_row AFTER INSERT ON st_items FOR EACH ROW EXECUTE FUNCTION st_item_stock_row();

CREATE TABLE IF NOT EXISTS st_movements (
  id          bigserial PRIMARY KEY,
  item_id     integer NOT NULL REFERENCES st_items(id),
  kind        text NOT NULL CHECK (kind IN ('opening','issue','return','receipt','manual','audit')),
  qty         numeric(14,3) NOT NULL CHECK (qty <> 0),
  balance     numeric(14,3) NOT NULL DEFAULT 0,
  ref         text NOT NULL DEFAULT '',
  ref_type    text NOT NULL DEFAULT '',
  ref_id      bigint,
  section_id  integer REFERENCES st_sections(id),
  person_id   integer NOT NULL REFERENCES st_people(id),
  reason      text,
  at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT st_movements_direction CHECK (
    (kind = 'issue' AND qty < 0) OR (kind IN ('return','receipt','opening') AND qty > 0) OR kind IN ('manual','audit')),
  CONSTRAINT st_movements_reason CHECK (kind NOT IN ('manual','return') OR length(btrim(reason)) > 0)
);
CREATE INDEX IF NOT EXISTS st_movements_item_idx ON st_movements (item_id, id);
CREATE INDEX IF NOT EXISTS st_movements_at_idx ON st_movements (at);
CREATE INDEX IF NOT EXISTS st_movements_ref_idx ON st_movements (ref_type, ref_id);

-- A movement changes the balance, and records what the balance became.
CREATE OR REPLACE FUNCTION st_movement_apply() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE st_stock SET on_hand = on_hand + NEW.qty WHERE item_id = NEW.item_id RETURNING on_hand INTO NEW.balance;
  IF NOT FOUND THEN RAISE EXCEPTION 'st: no stock row for item %', NEW.item_id; END IF;
  NEW.at := clock_timestamp();
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS st_movement_apply ON st_movements;
CREATE TRIGGER st_movement_apply BEFORE INSERT ON st_movements FOR EACH ROW EXECUTE FUNCTION st_movement_apply();
DROP TRIGGER IF EXISTS st_movements_keep ON st_movements;
CREATE TRIGGER st_movements_keep BEFORE UPDATE OR DELETE ON st_movements FOR EACH ROW EXECUTE FUNCTION st_forbid();
DROP TRIGGER IF EXISTS st_movements_keep_all ON st_movements;
CREATE TRIGGER st_movements_keep_all BEFORE TRUNCATE ON st_movements FOR EACH STATEMENT EXECUTE FUNCTION st_forbid();

-- The balance may only move because a movement moved it.
CREATE OR REPLACE FUNCTION st_stock_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'st: stock rows are never removed'; END IF;
  IF NEW.on_hand IS DISTINCT FROM OLD.on_hand AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'st: stock changes only through a recorded movement';
  END IF;
  IF NEW.reserved IS DISTINCT FROM OLD.reserved AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'st: reserved stock changes only through a reservation';
  END IF;
  IF NEW.item_id <> OLD.item_id THEN RAISE EXCEPTION 'st: a stock row stays with its item'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS st_stock_guard ON st_stock;
CREATE TRIGGER st_stock_guard BEFORE UPDATE OR DELETE ON st_stock FOR EACH ROW EXECUTE FUNCTION st_stock_guard();

DROP TRIGGER IF EXISTS st_items_keep ON st_items;
CREATE TRIGGER st_items_keep BEFORE DELETE ON st_items FOR EACH ROW EXECUTE FUNCTION st_forbid();
DROP TRIGGER IF EXISTS st_shelves_keep ON st_shelves;
CREATE TRIGGER st_shelves_keep BEFORE DELETE ON st_shelves FOR EACH ROW EXECUTE FUNCTION st_forbid();
DROP TRIGGER IF EXISTS st_sections_keep ON st_sections;
CREATE TRIGGER st_sections_keep BEFORE DELETE ON st_sections FOR EACH ROW EXECUTE FUNCTION st_forbid();

-- Items whose balance is not the sum of their movements. Always empty unless
-- someone went around the app.
CREATE OR REPLACE VIEW st_stock_drift AS
SELECT s.item_id, s.on_hand, COALESCE(m.total, 0) AS movements
  FROM st_stock s LEFT JOIN (SELECT item_id, sum(qty) AS total FROM st_movements GROUP BY item_id) m ON m.item_id = s.item_id
 WHERE s.on_hand <> COALESCE(m.total, 0);
