-- Undo 014_store_quotations.sql. Orders that were split into parts stay as the
-- separate orders they became; only the note of where a part came from goes.
ALTER TABLE IF EXISTS st_tg_messages DROP CONSTRAINT IF EXISTS st_tg_messages_kind;
ALTER TABLE IF EXISTS st_tg_messages DROP COLUMN IF EXISTS body;
ALTER TABLE IF EXISTS st_tg_messages DROP COLUMN IF EXISTS kind;
ALTER TABLE IF EXISTS st_tg_messages DROP COLUMN IF EXISTS bot;
ALTER TABLE IF EXISTS st_outbox DROP COLUMN IF EXISTS bot;
DROP INDEX IF EXISTS st_orders_parent_idx;
ALTER TABLE IF EXISTS st_orders DROP COLUMN IF EXISTS parent_id;
ALTER TABLE IF EXISTS st_quotations DROP CONSTRAINT IF EXISTS st_quotations_gst;
ALTER TABLE IF EXISTS st_quotations DROP COLUMN IF EXISTS gst_pct;
ALTER TABLE IF EXISTS st_quotations DROP COLUMN IF EXISTS gst_mode;
