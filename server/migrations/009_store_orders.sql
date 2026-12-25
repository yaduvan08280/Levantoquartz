-- Store module, phase 5: orders split out of a purchase list, quotations,
-- approval (in the app or on Telegram), dispatch, and the price of every purchase.
-- Undo: migrations/down/009_store_orders.sql

CREATE TABLE IF NOT EXISTS st_orders (
  id              serial PRIMARY KEY,
  code            text NOT NULL UNIQUE,
  created_by      integer NOT NULL REFERENCES st_people(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  vendor_id       integer REFERENCES st_vendors(id),
  needs_approval  boolean NOT NULL,
  status          text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','awaiting','sent_back','approved','dispatched','received','cancelled')),
  quotation_id    integer,
  decided_by      integer REFERENCES st_people(id),
  decided_at      timestamptz,
  sent_back_note  text,
  cancelled_by    integer REFERENCES st_people(id),
  cancel_reason   text,
  CHECK (status <> 'cancelled' OR (cancelled_by IS NOT NULL AND length(btrim(cancel_reason)) > 0)),
  CHECK (status NOT IN ('approved','dispatched','received') OR vendor_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS st_orders_status_idx ON st_orders (status);
DROP TRIGGER IF EXISTS st_orders_keep ON st_orders;
CREATE TRIGGER st_orders_keep BEFORE DELETE ON st_orders FOR EACH ROW EXECUTE FUNCTION st_forbid();

CREATE TABLE IF NOT EXISTS st_order_lines (
  id             serial PRIMARY KEY,
  order_id       integer NOT NULL REFERENCES st_orders(id),
  list_line_id   integer NOT NULL REFERENCES st_purchase_list_lines(id),
  item_id        integer NOT NULL REFERENCES st_items(id),
  qty            numeric(14,3) NOT NULL CHECK (qty > 0),
  rate           numeric(14,2) CHECK (rate IS NULL OR rate >= 0),
  -- What is actually being sent, entered at dispatch.
  revised_qty    numeric(14,3) CHECK (revised_qty IS NULL OR revised_qty >= 0),
  received       numeric(14,3) NOT NULL DEFAULT 0 CHECK (received >= 0),
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','received','cancelled')),
  cancelled_by   integer REFERENCES st_people(id),
  cancel_reason  text,
  UNIQUE (order_id, list_line_id),
  CONSTRAINT st_order_lines_receive_limit CHECK (received <= COALESCE(revised_qty, 0)),
  CHECK (status <> 'cancelled' OR (cancelled_by IS NOT NULL AND length(btrim(cancel_reason)) > 0))
);
CREATE INDEX IF NOT EXISTS st_order_lines_list_idx ON st_order_lines (list_line_id);
DROP TRIGGER IF EXISTS st_order_lines_keep ON st_order_lines;
CREATE TRIGGER st_order_lines_keep BEFORE DELETE ON st_order_lines FOR EACH ROW EXECUTE FUNCTION st_forbid();

CREATE TABLE IF NOT EXISTS st_quotations (
  id          serial PRIMARY KEY,
  order_id    integer NOT NULL REFERENCES st_orders(id),
  vendor_id   integer NOT NULL REFERENCES st_vendors(id),
  note        text NOT NULL DEFAULT '',
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open','selected','passed','withdrawn')),
  created_by  integer NOT NULL REFERENCES st_people(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS st_quotations_order_idx ON st_quotations (order_id);
CREATE TABLE IF NOT EXISTS st_quotation_lines (
  quotation_id   integer NOT NULL REFERENCES st_quotations(id),
  order_line_id  integer NOT NULL REFERENCES st_order_lines(id),
  rate           numeric(14,2) NOT NULL CHECK (rate >= 0),
  PRIMARY KEY (quotation_id, order_line_id)
);
ALTER TABLE st_orders DROP CONSTRAINT IF EXISTS st_orders_quotation_fk;
ALTER TABLE st_orders ADD CONSTRAINT st_orders_quotation_fk FOREIGN KEY (quotation_id) REFERENCES st_quotations(id);

-- Once an order is approved its quotations are locked: nothing about them can
-- be added, changed or removed.
CREATE OR REPLACE FUNCTION st_quotation_locked() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE oid integer; st text;
BEGIN
  IF TG_TABLE_NAME = 'st_quotations' THEN
    IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'st: quotations are never removed'; END IF;
    oid := NEW.order_id;
  ELSE
    SELECT order_id INTO oid FROM st_quotations WHERE id = COALESCE(NEW.quotation_id, OLD.quotation_id);
  END IF;
  SELECT status INTO st FROM st_orders WHERE id = oid;
  IF st IN ('approved','dispatched','received') THEN
    RAISE EXCEPTION 'st: this order is approved; its quotations are locked';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS st_quotation_locked ON st_quotations;
CREATE TRIGGER st_quotation_locked BEFORE INSERT OR UPDATE OR DELETE ON st_quotations FOR EACH ROW EXECUTE FUNCTION st_quotation_locked();
DROP TRIGGER IF EXISTS st_quotation_lines_locked ON st_quotation_lines;
CREATE TRIGGER st_quotation_lines_locked BEFORE INSERT OR UPDATE OR DELETE ON st_quotation_lines FOR EACH ROW EXECUTE FUNCTION st_quotation_locked();

-- The Telegram messages an order's quotations went out as, so each can be
-- brought up to date when the order is decided, wherever it was decided.
CREATE TABLE IF NOT EXISTS st_tg_messages (
  id          bigserial PRIMARY KEY,
  order_id    integer NOT NULL REFERENCES st_orders(id),
  person_id   integer NOT NULL REFERENCES st_people(id),
  chat_id     text NOT NULL,
  message_id  bigint NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS st_tg_messages_order_idx ON st_tg_messages (order_id);
-- An admin pressed "Send back" on Telegram and is being asked for the reason.
CREATE TABLE IF NOT EXISTS st_tg_pending (
  chat_id   text PRIMARY KEY,
  order_id  integer NOT NULL REFERENCES st_orders(id),
  at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS st_dispatches (
  order_id     integer PRIMARY KEY REFERENCES st_orders(id),
  expected_on  date NOT NULL,
  hub          text NOT NULL CHECK (hub IN ('dealer','jaipur')),
  vehicle_no   text NOT NULL DEFAULT '',
  created_by   integer NOT NULL REFERENCES st_people(id),
  at           timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS st_dispatches_keep ON st_dispatches;
CREATE TRIGGER st_dispatches_keep BEFORE DELETE ON st_dispatches FOR EACH ROW EXECUTE FUNCTION st_forbid();

-- The rate and vendor of every purchase of every item. Rows are only added.
CREATE TABLE IF NOT EXISTS st_prices (
  id         bigserial PRIMARY KEY,
  item_id    integer NOT NULL REFERENCES st_items(id),
  vendor_id  integer NOT NULL REFERENCES st_vendors(id),
  rate       numeric(14,2) NOT NULL CHECK (rate >= 0),
  qty        numeric(14,3) NOT NULL,
  order_id   integer NOT NULL REFERENCES st_orders(id),
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS st_prices_item_idx ON st_prices (item_id, id DESC);
DROP TRIGGER IF EXISTS st_prices_keep ON st_prices;
CREATE TRIGGER st_prices_keep BEFORE UPDATE OR DELETE ON st_prices FOR EACH ROW EXECUTE FUNCTION st_forbid();
