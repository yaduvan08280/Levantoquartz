-- Store module, phase 8: consumption alerts. The plant-wide threshold is a
-- setting (st_settings); an item can have its own here.
-- Undo: migrations/down/012_store_alerts.sql
CREATE TABLE IF NOT EXISTS st_usage_rules (
  item_id     integer PRIMARY KEY REFERENCES st_items(id),
  factor      numeric(8,2) NOT NULL CHECK (factor > 1),
  min_above   numeric(14,3) NOT NULL DEFAULT 0 CHECK (min_above >= 0),
  updated_by  integer REFERENCES st_people(id),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
-- What each plant section used of each item, week by week (issues less returns).
CREATE OR REPLACE VIEW st_usage_weekly AS
SELECT item_id, section_id, date_trunc('week', at) AS week, sum(-qty) AS used
  FROM st_movements WHERE kind IN ('issue','return') AND section_id IS NOT NULL
 GROUP BY item_id, section_id, date_trunc('week', at);
