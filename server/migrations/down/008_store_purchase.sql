-- Undo 008_store_purchase.sql: carts, sent purchase lists, vendors.
DROP TABLE IF EXISTS st_vendor_items, st_vendors, st_vendor_categories, st_purchase_list_lines, st_purchase_lists, st_cart_lines CASCADE;
DROP FUNCTION IF EXISTS st_list_line_fixed();
