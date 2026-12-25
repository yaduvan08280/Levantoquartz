-- Store module, phase 4: the store person's purchase list (a cart), the lists
-- sent to purchase, and vendors.
-- Undo: migrations/down/008_store_purchase.sql

-- The cart: what one store person is putting together. Emptied when sent.
CREATE TABLE IF NOT EXISTS st_cart_lines (
  person_id  integer NOT NULL REFERENCES st_people(id),
  item_id    integer NOT NULL REFERENCES st_items(id),
  qty        numeric(14,3) CHECK (qty IS NULL OR qty > 0),
  source     text NOT NULL DEFAULT 'manual' CHECK (source IN ('heart','recommended','scan','manual')),
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (person_id, item_id)
);

CREATE TABLE IF NOT EXISTS st_purchase_lists (
  id       serial PRIMARY KEY,
  code     text NOT NULL UNIQUE,
  sent_by  integer NOT NULL REFERENCES st_people(id),
  sent_at  timestamptz NOT NULL DEFAULT now(),
  note     text NOT NULL DEFAULT ''
);
DROP TRIGGER IF EXISTS st_purchase_lists_keep ON st_purchase_lists;
CREATE TRIGGER st_purchase_lists_keep BEFORE UPDATE OR DELETE ON st_purchase_lists FOR EACH ROW EXECUTE FUNCTION st_forbid();

-- Every line of a sent list is followed to its end: ordered, received, or
-- cancelled with a reason. None can simply disappear.
CREATE TABLE IF NOT EXISTS st_purchase_list_lines (
  id             serial PRIMARY KEY,
  list_id        integer NOT NULL REFERENCES st_purchase_lists(id),
  item_id        integer NOT NULL REFERENCES st_items(id),
  qty            numeric(14,3) NOT NULL CHECK (qty > 0),
  ordered        numeric(14,3) NOT NULL DEFAULT 0 CHECK (ordered >= 0),
  -- The part that will not be bought after all (with the reason below).
  dropped        numeric(14,3) NOT NULL DEFAULT 0 CHECK (dropped >= 0),
  status         text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','ordered','received','cancelled')),
  cancelled_by   integer REFERENCES st_people(id),
  cancel_reason  text,
  UNIQUE (list_id, item_id),
  CHECK (ordered + dropped <= qty),
  CHECK (dropped = 0 OR (cancelled_by IS NOT NULL AND length(btrim(cancel_reason)) > 0)),
  CHECK (status <> 'cancelled' OR (cancelled_by IS NOT NULL AND length(btrim(cancel_reason)) > 0))
);
CREATE INDEX IF NOT EXISTS st_purchase_list_lines_status_idx ON st_purchase_list_lines (status);
CREATE OR REPLACE FUNCTION st_list_line_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.list_id <> OLD.list_id OR NEW.item_id <> OLD.item_id OR NEW.qty <> OLD.qty THEN
    RAISE EXCEPTION 'st: a sent purchase list cannot be changed';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS st_list_line_fixed ON st_purchase_list_lines;
CREATE TRIGGER st_list_line_fixed BEFORE UPDATE ON st_purchase_list_lines FOR EACH ROW EXECUTE FUNCTION st_list_line_fixed();
DROP TRIGGER IF EXISTS st_purchase_list_lines_keep ON st_purchase_list_lines;
CREATE TRIGGER st_purchase_list_lines_keep BEFORE DELETE ON st_purchase_list_lines FOR EACH ROW EXECUTE FUNCTION st_forbid();

CREATE TABLE IF NOT EXISTS st_vendor_categories (
  id    serial PRIMARY KEY,
  name  text NOT NULL UNIQUE
);
INSERT INTO st_vendor_categories(name)
SELECT x FROM unnest(ARRAY['Hardware','Electrical','Chemicals','Tools','Spares','Safety','Packing','Stationery','Other']) AS x
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS st_vendors (
  id             serial PRIMARY KEY,
  name           text NOT NULL,
  location       text NOT NULL DEFAULT '',
  gst            boolean NOT NULL DEFAULT false,
  gst_no         text NOT NULL DEFAULT '',
  category_id    integer REFERENCES st_vendor_categories(id),
  active         boolean NOT NULL DEFAULT true,
  cancel_reason  text,
  created_by     integer REFERENCES st_people(id),
  created_at     timestamptz NOT NULL DEFAULT now(),
  CHECK (NOT gst OR length(btrim(gst_no)) > 0),
  CHECK (active OR length(btrim(cancel_reason)) > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS st_vendors_name_key ON st_vendors (lower(name), lower(location));
DROP TRIGGER IF EXISTS st_vendors_keep ON st_vendors;
CREATE TRIGGER st_vendors_keep BEFORE DELETE ON st_vendors FOR EACH ROW EXECUTE FUNCTION st_forbid();

CREATE TABLE IF NOT EXISTS st_vendor_items (
  vendor_id  integer NOT NULL REFERENCES st_vendors(id),
  item_id    integer NOT NULL REFERENCES st_items(id),
  PRIMARY KEY (vendor_id, item_id)
);
CREATE INDEX IF NOT EXISTS st_vendor_items_item_idx ON st_vendor_items (item_id);
