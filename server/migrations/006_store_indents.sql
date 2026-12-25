-- Store module, phase 2: indents (slips), what was issued against them, and
-- what came back.
--
-- What a person asked for is kept exactly as asked: who raised it, which item
-- and how many can never be changed afterwards. What the store gives instead
-- sits beside it.
-- Undo: migrations/down/006_store_indents.sql

CREATE TABLE IF NOT EXISTS st_indents (
  id              serial PRIMARY KEY,
  code            text NOT NULL UNIQUE,
  slip            text NOT NULL CHECK (slip IN ('green','red','yellow')),
  raised_by       integer NOT NULL REFERENCES st_people(id),
  section_id      integer NOT NULL REFERENCES st_sections(id),
  purpose         text NOT NULL CHECK (length(btrim(purpose)) > 0),
  breakdown_id    integer,
  maintenance_id  integer,
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open','fulfilled','closed','cancelled')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  fulfilled_at    timestamptz,
  closed_at       timestamptz,
  cancelled_by    integer REFERENCES st_people(id),
  cancel_reason   text,
  CHECK (status <> 'cancelled' OR (cancelled_by IS NOT NULL AND length(btrim(cancel_reason)) > 0))
);
CREATE INDEX IF NOT EXISTS st_indents_status_idx ON st_indents (status, slip);
CREATE INDEX IF NOT EXISTS st_indents_raised_idx ON st_indents (raised_by, id DESC);

CREATE TABLE IF NOT EXISTS st_indent_lines (
  id             serial PRIMARY KEY,
  indent_id      integer NOT NULL REFERENCES st_indents(id),
  -- As asked. Never changed.
  asked_item_id  integer REFERENCES st_items(id),
  asked_desc     text NOT NULL DEFAULT '',
  asked_qty      numeric(14,3) NOT NULL CHECK (asked_qty > 0),
  -- As the store will give it.
  item_id        integer REFERENCES st_items(id),
  qty            numeric(14,3) NOT NULL CHECK (qty >= 0),
  remark         text NOT NULL DEFAULT '',
  changed_by     integer REFERENCES st_people(id),
  changed_at     timestamptz,
  issued         numeric(14,3) NOT NULL DEFAULT 0 CHECK (issued >= 0),
  returned       numeric(14,3) NOT NULL DEFAULT 0 CHECK (returned >= 0),
  status         text NOT NULL DEFAULT 'open' CHECK (status IN ('open','done')),
  CHECK (asked_item_id IS NOT NULL OR length(btrim(asked_desc)) > 0),
  CONSTRAINT st_indent_lines_issue_limit CHECK (issued <= qty),
  CONSTRAINT st_indent_lines_return_limit CHECK (returned <= issued)
);
CREATE INDEX IF NOT EXISTS st_indent_lines_indent_idx ON st_indent_lines (indent_id);
CREATE INDEX IF NOT EXISTS st_indent_lines_item_idx ON st_indent_lines (item_id);

CREATE OR REPLACE FUNCTION st_indent_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'st_indents' THEN
    IF NEW.raised_by <> OLD.raised_by OR NEW.code <> OLD.code OR NEW.slip <> OLD.slip OR NEW.created_at <> OLD.created_at
       OR NEW.purpose <> OLD.purpose OR NEW.section_id <> OLD.section_id
       OR NEW.breakdown_id IS DISTINCT FROM OLD.breakdown_id OR NEW.maintenance_id IS DISTINCT FROM OLD.maintenance_id THEN
      RAISE EXCEPTION 'st: who raised an indent, and what for, cannot be changed';
    END IF;
  ELSE
    IF NEW.indent_id <> OLD.indent_id OR NEW.asked_item_id IS DISTINCT FROM OLD.asked_item_id
       OR NEW.asked_desc <> OLD.asked_desc OR NEW.asked_qty <> OLD.asked_qty THEN
      RAISE EXCEPTION 'st: what was asked for cannot be changed';
    END IF;
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS st_indents_fixed ON st_indents;
CREATE TRIGGER st_indents_fixed BEFORE UPDATE ON st_indents FOR EACH ROW EXECUTE FUNCTION st_indent_fixed();
DROP TRIGGER IF EXISTS st_indent_lines_fixed ON st_indent_lines;
CREATE TRIGGER st_indent_lines_fixed BEFORE UPDATE ON st_indent_lines FOR EACH ROW EXECUTE FUNCTION st_indent_fixed();
DROP TRIGGER IF EXISTS st_indents_keep ON st_indents;
CREATE TRIGGER st_indents_keep BEFORE DELETE ON st_indents FOR EACH ROW EXECUTE FUNCTION st_forbid();
DROP TRIGGER IF EXISTS st_indent_lines_keep ON st_indent_lines;
CREATE TRIGGER st_indent_lines_keep BEFORE DELETE ON st_indent_lines FOR EACH ROW EXECUTE FUNCTION st_forbid();

CREATE TABLE IF NOT EXISTS st_issues (
  id            serial PRIMARY KEY,
  indent_id     integer NOT NULL REFERENCES st_indents(id),
  line_id       integer NOT NULL REFERENCES st_indent_lines(id),
  item_id       integer NOT NULL REFERENCES st_items(id),
  qty           numeric(14,3) NOT NULL CHECK (qty > 0),
  issued_by     integer NOT NULL REFERENCES st_people(id),
  issued_at     timestamptz NOT NULL DEFAULT now(),
  movement_id   bigint NOT NULL REFERENCES st_movements(id),
  -- The person who raised the indent says, on their own phone, that it reached them.
  confirmed_at  timestamptz,
  confirmed_by  integer REFERENCES st_people(id),
  got_qty       numeric(14,3),
  got_note      text,
  flagged_at    timestamptz
);
CREATE INDEX IF NOT EXISTS st_issues_indent_idx ON st_issues (indent_id);
CREATE INDEX IF NOT EXISTS st_issues_waiting_idx ON st_issues (issued_at) WHERE confirmed_at IS NULL;
DROP TRIGGER IF EXISTS st_issues_keep ON st_issues;
CREATE TRIGGER st_issues_keep BEFORE DELETE ON st_issues FOR EACH ROW EXECUTE FUNCTION st_forbid();

CREATE TABLE IF NOT EXISTS st_returns (
  id           serial PRIMARY KEY,
  indent_id    integer NOT NULL REFERENCES st_indents(id),
  line_id      integer NOT NULL REFERENCES st_indent_lines(id),
  item_id      integer NOT NULL REFERENCES st_items(id),
  qty          numeric(14,3) NOT NULL CHECK (qty > 0),
  reason       text NOT NULL CHECK (length(btrim(reason)) > 0),
  taken_by     integer NOT NULL REFERENCES st_people(id),
  at           timestamptz NOT NULL DEFAULT now(),
  movement_id  bigint NOT NULL REFERENCES st_movements(id)
);
CREATE INDEX IF NOT EXISTS st_returns_indent_idx ON st_returns (indent_id);
DROP TRIGGER IF EXISTS st_returns_keep ON st_returns;
CREATE TRIGGER st_returns_keep BEFORE UPDATE OR DELETE ON st_returns FOR EACH ROW EXECUTE FUNCTION st_forbid();
