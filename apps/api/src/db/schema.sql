-- trAInsact PostgreSQL Production Ledger & Compliance Schema (Phase 2)
-- Enforces double-entry financial integrity, immutability triggers, and auditability

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- 1. Users & Hardware Device Enclave Keys
CREATE TABLE users (
    id VARCHAR(64) PRIMARY KEY,
    email VARCHAR(255) NOT NULL UNIQUE,
    phone VARCHAR(32) NOT NULL,
    full_name VARCHAR(255) NOT NULL,
    country VARCHAR(8) NOT NULL DEFAULT 'NG',
    kyc_tier SMALLINT NOT NULL DEFAULT 1,
    kyc_status VARCHAR(32) NOT NULL DEFAULT 'VERIFIED',
    risk_profile VARCHAR(32) NOT NULL DEFAULT 'MODERATE',
    pin_hash VARCHAR(255) NOT NULL,
    failed_pin_attempts INT NOT NULL DEFAULT 0,
    locked_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE device_keys (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key TEXT NOT NULL,
    algorithm VARCHAR(32) NOT NULL DEFAULT 'ED25519',
    device_name VARCHAR(128) NOT NULL,
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_device_keys_user ON device_keys(user_id);

-- 2. Ledger Accounts & Derived Balances
CREATE TYPE account_type_enum AS ENUM ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE');

CREATE TABLE accounts (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) REFERENCES users(id),
    code VARCHAR(128) NOT NULL UNIQUE,
    name VARCHAR(255) NOT NULL,
    type account_type_enum NOT NULL,
    currency VARCHAR(12) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE account_balances (
    account_id VARCHAR(64) PRIMARY KEY REFERENCES accounts(id),
    currency VARCHAR(12) NOT NULL,
    balance_minor BIGINT NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_positive_asset_balance CHECK (balance_minor >= 0)
);

-- 3. Transactions & Immutable Ledger Entries
CREATE TABLE transactions (
    id VARCHAR(64) PRIMARY KEY,
    idempotency_key VARCHAR(128) NOT NULL UNIQUE,
    reference VARCHAR(64) NOT NULL,
    description TEXT NOT NULL,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TYPE entry_type_enum AS ENUM ('DEBIT', 'CREDIT');

CREATE TABLE ledger_entries (
    id VARCHAR(64) PRIMARY KEY,
    transaction_id VARCHAR(64) NOT NULL REFERENCES transactions(id),
    account_id VARCHAR(64) NOT NULL REFERENCES accounts(id),
    entry_type entry_type_enum NOT NULL,
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    currency VARCHAR(12) NOT NULL,
    description TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_ledger_entries_tx ON ledger_entries(transaction_id);
CREATE INDEX idx_ledger_entries_acc ON ledger_entries(account_id);

-- IMMUTABILITY ENFORCEMENT: Revoke UPDATE and DELETE, and enforce via trigger
REVOKE UPDATE, DELETE ON ledger_entries FROM PUBLIC;

CREATE OR REPLACE FUNCTION prevent_ledger_modification()
RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'CRITICAL AUDIT VIOLATION: Ledger entries are append-only. UPDATE and DELETE operations are forbidden.';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_ledger_entries_immutable
BEFORE UPDATE OR DELETE ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION prevent_ledger_modification();

-- DEFERRED DOUBLE-ENTRY BALANCE CONSTRAINT TRIGGER
-- Enforces debits = credits per transaction per currency at commit
CREATE OR REPLACE FUNCTION check_transaction_balanced()
RETURNS TRIGGER AS $$
DECLARE
    unbalanced_count INT;
BEGIN
    SELECT COUNT(*) INTO unbalanced_count
    FROM (
        SELECT currency,
               SUM(CASE WHEN entry_type = 'DEBIT' THEN amount_minor ELSE -amount_minor END) as net
        FROM ledger_entries
        WHERE transaction_id = NEW.transaction_id
        GROUP BY currency
        HAVING SUM(CASE WHEN entry_type = 'DEBIT' THEN amount_minor ELSE -amount_minor END) <> 0
    ) unbalanced;

    IF unbalanced_count > 0 THEN
        RAISE EXCEPTION 'CRITICAL AUDIT VIOLATION: Transaction % is imbalanced. Debits must equal credits per currency at commit.', NEW.transaction_id;
    END IF;

    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_ledger_entries_balanced
AFTER INSERT ON ledger_entries
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION check_transaction_balanced();

-- 4. Action Plans & Cryptographic Hashes
CREATE TABLE action_plans (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id),
    intent VARCHAR(64) NOT NULL,
    title VARCHAR(255) NOT NULL,
    summary TEXT NOT NULL,
    from_currency VARCHAR(12) NOT NULL,
    from_amount_minor BIGINT NOT NULL,
    to_currency VARCHAR(12) NOT NULL,
    to_amount_estimated_minor BIGINT NOT NULL,
    total_fee_minor BIGINT NOT NULL,
    fee_currency VARCHAR(12) NOT NULL,
    plan_hash VARCHAR(64) NOT NULL,
    hmac_signature VARCHAR(64) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    execution_id VARCHAR(64),
    payload JSONB NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_action_plans_user ON action_plans(user_id);
CREATE INDEX idx_action_plans_status ON action_plans(status);

-- 5. Saga Workflow Engine & Async State Machine
CREATE TABLE saga_executions (
    id VARCHAR(64) PRIMARY KEY,
    plan_id VARCHAR(64) NOT NULL REFERENCES action_plans(id),
    status VARCHAR(32) NOT NULL DEFAULT 'RUNNING',
    current_step_index INT NOT NULL DEFAULT 0,
    total_steps INT NOT NULL,
    waiting_for_event_ref VARCHAR(128),
    step_results JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_saga_waiting_ref ON saga_executions(waiting_for_event_ref) WHERE status = 'WAITING_EXTERNAL_EVENT';

-- 6. Outbox Job Queue & Events for Async Workflows & Reconciliation
CREATE TABLE outbox_jobs (
    id VARCHAR(64) PRIMARY KEY,
    job_type VARCHAR(64) NOT NULL,
    payload JSONB NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    attempts INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 5,
    next_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_outbox_pending ON outbox_jobs(next_run_at) WHERE status = 'PENDING';

CREATE TABLE outbox_events (
    id VARCHAR(64) PRIMARY KEY,
    aggregate_type VARCHAR(64) NOT NULL,
    aggregate_id VARCHAR(64) NOT NULL,
    event_type VARCHAR(64) NOT NULL,
    payload JSONB NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    retry_count INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    published_at TIMESTAMPTZ
);

CREATE INDEX idx_outbox_events_pending ON outbox_events(created_at) WHERE status = 'PENDING';

-- 7. Webhook Inbox (Signature-Verified & Deduplicated)
CREATE TABLE webhook_inbox (
    id VARCHAR(64) PRIMARY KEY,
    provider_id VARCHAR(64) NOT NULL,
    provider_event_id VARCHAR(128) NOT NULL UNIQUE,
    event_type VARCHAR(64) NOT NULL,
    payload JSONB NOT NULL,
    signature TEXT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'UNPROCESSED',
    received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    processed_at TIMESTAMPTZ
);

CREATE INDEX idx_webhook_status ON webhook_inbox(status) WHERE status = 'UNPROCESSED';

-- 8. Payees & Travel Rule Address Book (with 24h Cooling-Off)
CREATE TABLE payees (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id),
    recipient_name VARCHAR(255) NOT NULL,
    account_or_address VARCHAR(255) NOT NULL,
    bank_or_vasp_name VARCHAR(255) NOT NULL,
    rail VARCHAR(64) NOT NULL,
    currency VARCHAR(12) NOT NULL,
    compliance_status VARCHAR(32) NOT NULL DEFAULT 'PASSED',
    cooling_off_until TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_payees_user ON payees(user_id);

-- 9. Immutable Audit Log Trail
CREATE TABLE audit_logs (
    id VARCHAR(64) PRIMARY KEY,
    actor_type VARCHAR(32) NOT NULL,
    actor_id VARCHAR(64) NOT NULL,
    action VARCHAR(64) NOT NULL,
    entity_type VARCHAR(64) NOT NULL,
    entity_id VARCHAR(64) NOT NULL,
    payload_hash VARCHAR(64) NOT NULL,
    details JSONB NOT NULL,
    ip_address VARCHAR(64),
    timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_logs_entity ON audit_logs(entity_type, entity_id);
