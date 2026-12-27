-- How much scrap a stock item leaves.
--
-- Until now one unit of a linked item given out counted as one unit of its
-- scrap. An item now says its own measure: every `scrap_per` of the item given
-- out leaves `scrap_out` of its scrap item (200 litres of oil leave 1 empty
-- drum; 1 can leaves 1 empty can).
--
-- What a movement did to the scrap yard is written on the movement when it
-- happens, so changing the measure or the link later does not rewrite what
-- was already counted. Movements are still never edited or removed.

ALTER TABLE st_items ADD COLUMN IF NOT EXISTS scrap_per numeric(14,3) NOT NULL DEFAULT 1;
ALTER TABLE st_items ADD COLUMN IF NOT EXISTS scrap_out numeric(14,3) NOT NULL DEFAULT 1;
ALTER TABLE st_items DROP CONSTRAINT IF EXISTS st_items_scrap_measure;
ALTER TABLE st_items ADD CONSTRAINT st_items_scrap_measure CHECK (scrap_per > 0 AND scrap_out > 0);

ALTER TABLE st_movements ADD COLUMN IF NOT EXISTS scrap_item_id integer REFERENCES st_scrap_items(id);
ALTER TABLE st_movements ADD COLUMN IF NOT EXISTS scrap_qty numeric(14,3);

-- Movements made before this file counted one for one, from the day their
-- scrap item was opened: they are given the same figures they already had.
ALTER TABLE st_movements DISABLE TRIGGER st_movements_keep;
UPDATE st_movements mv SET scrap_item_id = i.scrap_item_id, scrap_qty = -mv.qty
  FROM st_items i JOIN st_scrap_items s ON s.id = i.scrap_item_id
 WHERE i.id = mv.item_id AND mv.kind IN ('issue','return') AND mv.at >= s.opened_at AND mv.scrap_item_id IS NULL;
ALTER TABLE st_movements ENABLE TRIGGER st_movements_keep;

CREATE OR REPLACE FUNCTION st_movement_scrap() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.scrap_item_id := NULL;
  NEW.scrap_qty := NULL;
  IF NEW.kind IN ('issue','return') THEN
    -- an issue is a negative quantity and adds scrap; a return takes it out again
    SELECT i.scrap_item_id, round(-NEW.qty * i.scrap_out / i.scrap_per, 3)
      INTO NEW.scrap_item_id, NEW.scrap_qty
      FROM st_items i WHERE i.id = NEW.item_id AND i.scrap_item_id IS NOT NULL;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS st_movement_scrap ON st_movements;
CREATE TRIGGER st_movement_scrap BEFORE INSERT ON st_movements FOR EACH ROW EXECUTE FUNCTION st_movement_scrap();

-- Expected scrap = opening - sold (+/- counted differences) + what stock movements left.
CREATE OR REPLACE VIEW st_scrap_expected AS
SELECT s.id AS scrap_item_id,
       COALESCE((SELECT sum(m.qty) FROM st_scrap_moves m WHERE m.scrap_item_id = s.id), 0)
       + COALESCE((SELECT sum(mv.scrap_qty) FROM st_movements mv
                    WHERE mv.scrap_item_id = s.id AND mv.at >= s.opened_at), 0) AS expected
  FROM st_scrap_items s;
