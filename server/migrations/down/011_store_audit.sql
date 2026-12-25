-- Undo 011_store_audit.sql: audits, spot checks, scrap. Stock adjustments an
-- audit already made stay (they are movements).
DROP TABLE IF EXISTS st_spot_check_lines, st_spot_checks, st_audit_lines, st_audits, st_scrap_sales CASCADE;
DROP FUNCTION IF EXISTS st_audit_final();
DROP VIEW IF EXISTS st_scrap_expected;
DROP TABLE IF EXISTS st_scrap_moves CASCADE;
ALTER TABLE IF EXISTS st_items DROP CONSTRAINT IF EXISTS st_items_scrap_fk;
UPDATE st_items SET scrap_item_id = NULL WHERE scrap_item_id IS NOT NULL;
DROP TABLE IF EXISTS st_scrap_items CASCADE;
