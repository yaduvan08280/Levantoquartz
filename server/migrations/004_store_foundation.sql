-- Store module, phase 0: people and roles, sign-ins, the change log, in-app
-- notifications, files, flags, readable numbering.
--
-- The store module keeps its data in tables of its own (all named st_*), not
-- in workbook tabs: its rules (stock never below zero, a log nobody can
-- change) are enforced here, by the database, whatever the app does.
-- Undo: migrations/down/004_store_foundation.sql

-- Refuses the change. Used on tables whose rows may only ever be added.
CREATE OR REPLACE FUNCTION st_forbid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'st: % on % is not allowed', TG_OP, TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;

-- One row per person who has ever used the store module. Records point here,
-- not at a username, and keep working when the account is switched off.
CREATE TABLE IF NOT EXISTS st_people (
  id          serial PRIMARY KEY,
  username    text NOT NULL UNIQUE,
  name        text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now()
);
DROP TRIGGER IF EXISTS st_people_keep ON st_people;
CREATE TRIGGER st_people_keep BEFORE DELETE ON st_people FOR EACH ROW EXECUTE FUNCTION st_forbid();

CREATE TABLE IF NOT EXISTS st_person_roles (
  person_id   integer NOT NULL REFERENCES st_people(id),
  role        text NOT NULL CHECK (role IN ('indent','maintenance','store','store_manager','purchase','guard','approver')),
  granted_by  integer REFERENCES st_people(id),
  granted_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (person_id, role)
);

CREATE TABLE IF NOT EXISTS st_sessions (
  token_hash  text PRIMARY KEY,
  person_id   integer NOT NULL REFERENCES st_people(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  ended_at    timestamptz
);
CREATE INDEX IF NOT EXISTS st_sessions_person_idx ON st_sessions (person_id);

CREATE TABLE IF NOT EXISTS st_settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  integer REFERENCES st_people(id)
);

CREATE TABLE IF NOT EXISTS st_counters (
  kind  text PRIMARY KEY,
  n     bigint NOT NULL DEFAULT 0
);

-- Every change: who, when, what it was, what it became. Rows are only ever
-- added. Each carries a fingerprint of the row before it, so a line taken out
-- or altered behind the app's back breaks the chain from there on.
CREATE TABLE IF NOT EXISTS st_log (
  id         bigserial PRIMARY KEY,
  at         timestamptz NOT NULL DEFAULT now(),
  person_id  integer REFERENCES st_people(id),
  actor      text NOT NULL,
  action     text NOT NULL,
  entity     text NOT NULL,
  entity_id  text NOT NULL DEFAULT '',
  ref        text NOT NULL DEFAULT '',
  old_val    jsonb,
  new_val    jsonb,
  note       text,
  prev_hash  text NOT NULL DEFAULT '',
  hash       text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS st_log_entity_idx ON st_log (entity, entity_id);
CREATE INDEX IF NOT EXISTS st_log_ref_idx ON st_log (ref);

CREATE OR REPLACE FUNCTION st_log_chain() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE prev text;
BEGIN
  PERFORM pg_advisory_xact_lock(72650012);            -- one writer at a time, so the chain has one order
  SELECT hash INTO prev FROM st_log ORDER BY id DESC LIMIT 1;
  NEW.at := clock_timestamp();
  NEW.prev_hash := COALESCE(prev, '');
  NEW.hash := encode(sha256(convert_to(
    NEW.prev_hash || '|' || NEW.id || '|' || to_char(NEW.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || '|' ||
    COALESCE(NEW.person_id::text, '') || '|' || NEW.actor || '|' || NEW.action || '|' || NEW.entity || '|' || NEW.entity_id || '|' || NEW.ref || '|' ||
    COALESCE(NEW.old_val::text, '') || '|' || COALESCE(NEW.new_val::text, '') || '|' || COALESCE(NEW.note, ''), 'UTF8')), 'hex');
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS st_log_chain ON st_log;
CREATE TRIGGER st_log_chain BEFORE INSERT ON st_log FOR EACH ROW EXECUTE FUNCTION st_log_chain();
DROP TRIGGER IF EXISTS st_log_keep ON st_log;
CREATE TRIGGER st_log_keep BEFORE UPDATE OR DELETE ON st_log FOR EACH ROW EXECUTE FUNCTION st_forbid();
DROP TRIGGER IF EXISTS st_log_keep_all ON st_log;
CREATE TRIGGER st_log_keep_all BEFORE TRUNCATE ON st_log FOR EACH STATEMENT EXECUTE FUNCTION st_forbid();

-- Is the chain whole? Returns the id of the first row that does not fit, or NULL.
CREATE OR REPLACE FUNCTION st_log_broken_at() RETURNS bigint LANGUAGE plpgsql STABLE AS $$
DECLARE r st_log%ROWTYPE; prev text := ''; want text;
BEGIN
  FOR r IN SELECT * FROM st_log ORDER BY id LOOP
    want := encode(sha256(convert_to(
      prev || '|' || r.id || '|' || to_char(r.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') || '|' ||
      COALESCE(r.person_id::text, '') || '|' || r.actor || '|' || r.action || '|' || r.entity || '|' || r.entity_id || '|' || r.ref || '|' ||
      COALESCE(r.old_val::text, '') || '|' || COALESCE(r.new_val::text, '') || '|' || COALESCE(r.note, ''), 'UTF8')), 'hex');
    IF r.prev_hash <> prev OR r.hash <> want THEN RETURN r.id; END IF;
    prev := r.hash;
  END LOOP;
  RETURN NULL;
END $$;

CREATE TABLE IF NOT EXISTS st_notifications (
  id          bigserial PRIMARY KEY,
  person_id   integer NOT NULL REFERENCES st_people(id),
  title       text NOT NULL,
  body        text NOT NULL DEFAULT '',
  link        text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  read_at     timestamptz
);
CREATE INDEX IF NOT EXISTS st_notifications_person_idx ON st_notifications (person_id, id DESC);
DROP TRIGGER IF EXISTS st_notifications_keep ON st_notifications;
CREATE TRIGGER st_notifications_keep BEFORE DELETE ON st_notifications FOR EACH ROW EXECUTE FUNCTION st_forbid();

-- Photos, videos and invoices. Served only to someone signed in.
CREATE TABLE IF NOT EXISTS st_files (
  id          text PRIMARY KEY,
  person_id   integer NOT NULL REFERENCES st_people(id),
  kind        text NOT NULL CHECK (kind IN ('indent','quotation','invoice','other')),
  name        text NOT NULL,
  mime        text NOT NULL,
  size        integer NOT NULL,
  path        text NOT NULL,
  entity      text NOT NULL DEFAULT '',
  entity_id   text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS st_files_entity_idx ON st_files (entity, entity_id);
DROP TRIGGER IF EXISTS st_files_keep ON st_files;
CREATE TRIGGER st_files_keep BEFORE DELETE ON st_files FOR EACH ROW EXECUTE FUNCTION st_forbid();

-- Things that need looking into: a gate mismatch, a price that went up, an
-- issue nobody confirmed. A flag is closed with a note, never removed.
CREATE TABLE IF NOT EXISTS st_flags (
  id          bigserial PRIMARY KEY,
  kind        text NOT NULL,
  title       text NOT NULL,
  detail      jsonb NOT NULL DEFAULT '{}'::jsonb,
  entity      text NOT NULL DEFAULT '',
  entity_id   text NOT NULL DEFAULT '',
  ref         text NOT NULL DEFAULT '',
  dedupe      text UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  closed_at   timestamptz,
  closed_by   integer REFERENCES st_people(id),
  close_note  text,
  CHECK (closed_at IS NULL OR (closed_by IS NOT NULL AND length(btrim(close_note)) > 0))
);
CREATE INDEX IF NOT EXISTS st_flags_open_idx ON st_flags (kind) WHERE closed_at IS NULL;
DROP TRIGGER IF EXISTS st_flags_keep ON st_flags;
CREATE TRIGGER st_flags_keep BEFORE DELETE ON st_flags FOR EACH ROW EXECUTE FUNCTION st_forbid();

-- A save that reaches the server twice (a weak connection, the app trying
-- again) is carried out once: the second time gets the first answer.
CREATE TABLE IF NOT EXISTS st_requests (
  id         text PRIMARY KEY,
  person_id  integer NOT NULL,
  at         timestamptz NOT NULL DEFAULT now(),
  status     integer,
  body       jsonb
);
CREATE INDEX IF NOT EXISTS st_requests_at_idx ON st_requests (at);

-- Telegram messages waiting to go out, sent in the background.
CREATE TABLE IF NOT EXISTS st_outbox (
  id          bigserial PRIMARY KEY,
  chat_id     text NOT NULL,
  method      text NOT NULL DEFAULT 'sendMessage',
  payload     jsonb NOT NULL,
  note        text NOT NULL DEFAULT '',
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz,
  tries       integer NOT NULL DEFAULT 0,
  error       text
);
CREATE INDEX IF NOT EXISTS st_outbox_waiting_idx ON st_outbox (id) WHERE sent_at IS NULL;
