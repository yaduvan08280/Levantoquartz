-- Quotations: GST, a quotation for only some of an order's items, parts of an
-- order approved separately, and a Telegram bot of their own.
-- Undo: migrations/down/014_store_quotations.sql

-- The rates of a quotation either include GST, or are without it and name the slab.
ALTER TABLE st_quotations ADD COLUMN IF NOT EXISTS gst_mode text NOT NULL DEFAULT 'incl';
ALTER TABLE st_quotations ADD COLUMN IF NOT EXISTS gst_pct numeric(5,2) NOT NULL DEFAULT 0;
ALTER TABLE st_quotations DROP CONSTRAINT IF EXISTS st_quotations_gst;
ALTER TABLE st_quotations ADD CONSTRAINT st_quotations_gst
  CHECK (gst_mode IN ('incl','excl') AND gst_pct >= 0 AND gst_pct <= 100 AND (gst_mode = 'excl' OR gst_pct = 0));

-- A quotation may cover only some items. When such a quotation is approved,
-- its items leave the order as an order of their own for that vendor (dispatch,
-- the gate and receiving work one vendor at a time); the rest stays behind,
-- still waiting. parent_id says which order a part came out of.
ALTER TABLE st_orders ADD COLUMN IF NOT EXISTS parent_id integer REFERENCES st_orders(id);
CREATE INDEX IF NOT EXISTS st_orders_parent_idx ON st_orders (parent_id) WHERE parent_id IS NOT NULL;

-- Which bot a message leaves from ('store', or 'quote': the quotations' own
-- bot), and what each quotation message said, so it can be brought up to date
-- as text or as a photo's caption.
ALTER TABLE st_outbox ADD COLUMN IF NOT EXISTS bot text NOT NULL DEFAULT 'store';
ALTER TABLE st_tg_messages ADD COLUMN IF NOT EXISTS bot text NOT NULL DEFAULT 'store';
ALTER TABLE st_tg_messages ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'text';
ALTER TABLE st_tg_messages ADD COLUMN IF NOT EXISTS body text NOT NULL DEFAULT '';
ALTER TABLE st_tg_messages DROP CONSTRAINT IF EXISTS st_tg_messages_kind;
ALTER TABLE st_tg_messages ADD CONSTRAINT st_tg_messages_kind CHECK (kind IN ('text','photo'));
