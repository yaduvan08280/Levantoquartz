-- Undo 009_store_orders.sql: orders, quotations, dispatch, price history.
-- Lines of sent purchase lists go back to "not ordered yet".
DROP TABLE IF EXISTS st_prices, st_dispatches, st_tg_pending, st_tg_messages, st_quotation_lines CASCADE;
ALTER TABLE IF EXISTS st_orders DROP CONSTRAINT IF EXISTS st_orders_quotation_fk;
DROP TABLE IF EXISTS st_quotations, st_order_lines, st_orders CASCADE;
DROP FUNCTION IF EXISTS st_quotation_locked();
UPDATE st_purchase_list_lines SET ordered = 0, status = CASE WHEN dropped >= qty THEN 'cancelled' ELSE 'pending' END WHERE ordered <> 0 OR status IN ('ordered','received');
