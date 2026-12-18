-- 006_run_history_filter_indexes.sql
-- Forward migration: indexes for bounded run-history filters.
--
-- Immutable migration policy: this file is append-only once merged. Never edit
-- it in place; any correction must ship as a new, higher-numbered migration.
--
-- Scope (evidence-driven only):
--   1. idx_runs_history_order
--        Composite index on runs(created_at DESC, run_id DESC) backing the
--        documented run-history list ordering and keyset pagination
--        (WHERE created_at < $1 OR (created_at = $1 AND run_id < $2)).
--        Measured with EXPLAIN (ANALYZE, BUFFERS) in
--        benchmarks/run-history-explain.md: removes the Sort node and keeps
--        the scan bounded to LIMIT rows as report volume grows.
--   2. idx_runs_history_status_created_at
--        Partial composite index on runs(created_at DESC, run_id DESC)
--        WHERE status IN ('pending', 'running', 'failed') backing the
--        documented status-filtered history view and retention sweeps.
--        Measured in the same benchmark file: replaces a full-table scan with
--        an index-only/bitmap scan over the filtered subset.
--
-- No speculative indexes are added here. Any additional index must be
-- justified by a recorded EXPLAIN plan for a documented filter first.
--
-- Rollback guidance:
--   * Do not delete or rewrite this migration to roll back.
--   * Ship a new forward migration (e.g. 007_...) containing the matching
--     DROP INDEX statements below, and keep this file intact so that
--     environments that already applied 006 remain consistent.
--   * The matching down migration (006_run_history_filter_indexes.down.sql)
--     is provided for local/CI reset tooling only; production rollback goes
--     through a new forward migration.
--   * Both indexes are non-unique and non-constraining, so dropping them is
--     safe and does not affect data integrity.

BEGIN;

-- 1. Ordering / keyset pagination for the run-history list.
CREATE INDEX IF NOT EXISTS idx_runs_history_order
    ON runs (created_at DESC, run_id DESC);

-- 2. Partial index for the documented status filters and retention sweeps.
CREATE INDEX IF NOT EXISTS idx_runs_history_status_created_at
    ON runs (created_at DESC, run_id DESC)
    WHERE status IN ('pending', 'running', 'failed');

COMMIT;

-- Rollback (for reference; execute via a new forward migration, not by
-- editing this file):
--   DROP INDEX IF EXISTS idx_runs_history_status_created_at;
--   DROP INDEX IF EXISTS idx_runs_history_order;
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>