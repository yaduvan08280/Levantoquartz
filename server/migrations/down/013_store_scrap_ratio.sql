-- Undo 013_store_scrap_ratio.sql: scrap goes back to one for one, worked out
-- from the link an item has today.
CREATE OR REPLACE VIEW st_scrap_expected AS
SELECT s.id AS scrap_item_id,
       COALESCE((SELECT sum(m.qty) FROM st_scrap_moves m WHERE m.scrap_item_id = s.id), 0)
       + COALESCE((SELECT sum(-mv.qty) FROM st_movements mv JOIN st_items i ON i.id = mv.item_id
                    WHERE i.scrap_item_id = s.id AND mv.kind IN ('issue','return') AND mv.at >= s.opened_at), 0) AS expected
  FROM st_scrap_items s;
DROP TRIGGER IF EXISTS st_movement_scrap ON st_movements;
DROP FUNCTION IF EXISTS st_movement_scrap();
ALTER TABLE IF EXISTS st_movements DROP COLUMN IF EXISTS scrap_qty;
ALTER TABLE IF EXISTS st_movements DROP COLUMN IF EXISTS scrap_item_id;
ALTER TABLE IF EXISTS st_items DROP CONSTRAINT IF EXISTS st_items_scrap_measure;
ALTER TABLE IF EXISTS st_items DROP COLUMN IF EXISTS scrap_per;
ALTER TABLE IF EXISTS st_items DROP COLUMN IF EXISTS scrap_out;
