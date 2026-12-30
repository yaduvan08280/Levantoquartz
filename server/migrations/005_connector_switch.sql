-- The Claude connector's own settings: today, whether it is switched on.
-- Kept in a table of its own, not with the app's other settings, so that
-- restoring a full backup can never switch the connector back on.
CREATE TABLE IF NOT EXISTS connector_settings (
  key    text PRIMARY KEY,
  value  text NOT NULL
);
