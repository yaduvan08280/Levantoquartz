-- Undo 010_store_gate.sql: the gate register and receipts. Stock movements
-- already recorded for receipts stay (they are the stock).
ALTER TABLE IF EXISTS st_gate_entries DROP CONSTRAINT IF EXISTS st_gate_entries_receipt_fk;
DROP TABLE IF EXISTS st_receipt_lines, st_receipts, st_gate_lines, st_gate_figures, st_gate_entries CASCADE;
DROP FUNCTION IF EXISTS st_gate_figures_fixed();
