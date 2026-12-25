-- Undo 005_store_items.sql: the item master, shelves, sections, stock and movements.
DROP VIEW IF EXISTS st_stock_drift;
DROP TABLE IF EXISTS st_movements, st_stock, st_items, st_shelves, st_sections CASCADE;
DROP FUNCTION IF EXISTS st_stock_guard();
DROP FUNCTION IF EXISTS st_movement_apply();
DROP FUNCTION IF EXISTS st_item_stock_row();
