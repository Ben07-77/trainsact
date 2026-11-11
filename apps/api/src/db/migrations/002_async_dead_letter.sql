-- Migration 002: Async Provider Retry Scheduling & Dead-Letter Recovery (Task 4)

ALTER TABLE webhook_inbox
    ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS max_attempts INT NOT NULL DEFAULT 5,
    ADD COLUMN IF NOT EXISTS provider_ref VARCHAR(128),
    ADD COLUMN IF NOT EXISTS raw_body TEXT;

CREATE INDEX IF NOT EXISTS idx_webhook_retry
    ON webhook_inbox(next_retry_at)
    WHERE status IN ('UNPROCESSED', 'RETRY_SCHEDULED');

CREATE INDEX IF NOT EXISTS idx_saga_dead_letter_waiting
    ON saga_executions(timeout_at)
    WHERE status IN ('WAITING_EXTERNAL_EVENT', 'REQUIRES_REVIEW');

CREATE TABLE IF NOT EXISTS saga_dead_letters (
    id VARCHAR(64) PRIMARY KEY,
    source_type VARCHAR(32) NOT NULL,
    saga_id VARCHAR(64),
    plan_id VARCHAR(64),
    provider_id VARCHAR(64),
    provider_ref VARCHAR(128),
    currency VARCHAR(12),
    amount_minor BIGINT,
    reason TEXT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'OPEN',
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    resolved_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_dead_letters_status ON saga_dead_letters(status);
CREATE INDEX IF NOT EXISTS idx_dead_letters_ref ON saga_dead_letters(provider_ref);
