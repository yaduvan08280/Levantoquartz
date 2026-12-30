-- The Claude connector (server/src/connector): who is connected, and what
-- was changed through it. Nothing here is plant data, and none of it is in a
-- full backup: a sign-in is never restored from a file.

-- An app that asked to connect (Claude registers itself the first time).
CREATE TABLE IF NOT EXISTS connector_clients (
  client_id     text PRIMARY KEY,
  name          text NOT NULL DEFAULT '',
  redirect_uris jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz
);

-- One row per connection a person approved. Only hashes of the keys are
-- kept, so a copy of this table opens nothing.
CREATE TABLE IF NOT EXISTS connector_sessions (
  id                 text PRIMARY KEY,
  username           text NOT NULL,
  client_id          text NOT NULL,
  client_name        text NOT NULL DEFAULT '',
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_used_at       timestamptz,
  last_ip            text,
  calls              integer NOT NULL DEFAULT 0,
  access_hash        text,
  access_expires     timestamptz,
  refresh_hash       text,
  prev_refresh_hash  text,
  prev_refresh_until timestamptz,
  refresh_expires    timestamptz,
  ended_at           timestamptz,
  ended_by           text
);
CREATE INDEX IF NOT EXISTS connector_sessions_access_idx ON connector_sessions (access_hash);
CREATE INDEX IF NOT EXISTS connector_sessions_refresh_idx ON connector_sessions (refresh_hash);

-- Every batch of cells changed through the connector, with what each cell
-- held before and after, so the batch can be undone as a whole.
CREATE TABLE IF NOT EXISTS connector_batches (
  id          text PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  actor       text NOT NULL,
  session_id  text,
  book        text NOT NULL,
  tab         text NOT NULL,
  note        text NOT NULL DEFAULT '',
  cells       jsonb NOT NULL,
  anchors     jsonb NOT NULL DEFAULT '{}'::jsonb,
  status      text NOT NULL DEFAULT 'pending',
  undo_of     text,
  undone_at   timestamptz,
  undone_by   text,
  undone_in   text
);
CREATE INDEX IF NOT EXISTS connector_batches_at_idx ON connector_batches (at DESC);
