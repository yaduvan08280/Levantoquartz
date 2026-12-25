-- Undo 007_store_maintenance.sql: breakdowns, logged maintenance, reservations.
-- Red and yellow slips lose their link; the slips themselves stay.
DROP TABLE IF EXISTS st_reservations CASCADE;
DROP FUNCTION IF EXISTS st_reservation_apply();
ALTER TABLE st_stock DISABLE TRIGGER st_stock_guard;
UPDATE st_stock SET reserved = 0 WHERE reserved <> 0;
ALTER TABLE st_stock ENABLE TRIGGER st_stock_guard;
ALTER TABLE st_indents DROP CONSTRAINT IF EXISTS st_indents_slip_link;
ALTER TABLE st_indents DROP CONSTRAINT IF EXISTS st_indents_breakdown_fk;
ALTER TABLE st_indents DROP CONSTRAINT IF EXISTS st_indents_maintenance_fk;
DROP TABLE IF EXISTS st_maintenance, st_breakdowns CASCADE;
