-- Undo 006_store_indents.sql: indents, their lines, issues and returns.
DROP TABLE IF EXISTS st_returns, st_issues, st_indent_lines, st_indents CASCADE;
DROP FUNCTION IF EXISTS st_indent_fixed();
