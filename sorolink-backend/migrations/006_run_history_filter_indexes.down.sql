-- Rollback for migration 006_run_history_filter_indexes
--
-- Immutable migration policy: forward migrations are never edited or deleted.
-- This down migration is the only supported way to revert the indexes added by
-- 006_run_history_filter_indexes.sql. It drops ONLY the indexes introduced by
-- that forward migration and removes the corresponding schema_migrations row.
--
-- Guidance:
--   * Run this rollback only after confirming no deployed query plan depends on
--     these indexes (see benchmarks/run-history-filter-explain.md for the
--     measured EXPLAIN evidence that justified them).
--   * Dropping an index is non-destructive to row data, but it is not free:
--     it takes an ACCESS EXCLUSIVE lock on the table for the duration of the
--     DROP INDEX. Use CONCURRENTLY in production if the table is live.
--   * Re-applying the forward migration after a rollback is safe: the forward
--     migration uses IF NOT EXISTS for each index.

BEGIN;

-- Drop only the indexes introduced by 006_run_history_filter_indexes.sql.
-- IF EXISTS keeps the rollback idempotent if it is re-run after a partial
-- failure.
DROP INDEX IF EXISTS idx_runs_created_at_desc;
DROP INDEX IF EXISTS idx_runs_status_created_at_desc;
DROP INDEX IF EXISTS idx_runs_trigger_created_at_desc;

-- Remove the schema_migrations row recorded by the forward migration so the
-- migration can be re-applied cleanly.
DELETE FROM schema_migrations
WHERE version = '006_run_history_filter_indexes';

COMMIT;