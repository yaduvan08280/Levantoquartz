-- Undo 004_store_foundation.sql. Removes the store module's foundation tables
-- and everything in them. Nothing outside the st_* tables is touched.
DROP TABLE IF EXISTS st_outbox, st_requests, st_flags, st_files, st_notifications, st_log, st_counters, st_settings, st_sessions, st_person_roles, st_people CASCADE;
DROP FUNCTION IF EXISTS st_log_broken_at();
DROP FUNCTION IF EXISTS st_log_chain();
DROP FUNCTION IF EXISTS st_forbid();
