-- 006_idempotency_records.sql
--
-- Persisted idempotency records for run creation.
--
-- When run persistence is enabled, the idempotency key, the request
-- fingerprint, and the run reference are stored transactionally so that a
-- retry is deduplicated after a restart or across replicas.
--
-- Retention: persisted idempotency keys are retained for a bounded period of
-- 24 hours by default (configurable via the application's idempotency
-- retention setting). Records whose `expires_at` has passed are pruned in
-- bounded, idempotent batches by the application; expired records no longer
-- deduplicate requests. Run reports are not affected by this retention.

-- Up migration

CREATE TABLE IF NOT EXISTS idempotency_records (
    idempotency_key TEXT PRIMARY KEY,
    request_fingerprint TEXT NOT NULL,
    run_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

-- Supports bounded, idempotent pruning of expired records.
CREATE INDEX IF NOT EXISTS idempotency_records_expires_at_idx
    ON idempotency_records (expires_at);

-- Allow the application role to read, insert, and prune idempotency records.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'sorolink_application') THEN
        GRANT SELECT, INSERT, DELETE ON TABLE idempotency_records TO sorolink_application;
    END IF;
END
$$;

-- Down migration

-- DROP TABLE IF EXISTS idempotency_records;