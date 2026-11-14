-- Migration 005: Recurring Mandates (Standing Orders) and Business Payroll Batches

CREATE TABLE IF NOT EXISTS mandates (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id),
    beneficiary_identifier VARCHAR(128) NOT NULL,
    beneficiary_user_id VARCHAR(64) REFERENCES users(id),
    currency VARCHAR(8) NOT NULL,
    amount_minor NUMERIC(78, 0) NOT NULL,
    purpose VARCHAR(256) NOT NULL,
    frequency VARCHAR(32) NOT NULL,
    next_execution_at TIMESTAMPTZ NOT NULL,
    max_executions INTEGER,
    total_executed INTEGER NOT NULL DEFAULT 0,
    status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
    created_plan_id VARCHAR(64),
    device_key_id VARCHAR(64),
    last_executed_at TIMESTAMPTZ,
    last_error VARCHAR(256),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    cancelled_at TIMESTAMPTZ,
    cancellation_reason VARCHAR(256),
    CONSTRAINT chk_mandate_amount_positive CHECK (amount_minor > 0),
    CONSTRAINT chk_mandate_status CHECK (status IN ('ACTIVE', 'PAUSED', 'CANCELLED', 'COMPLETED')),
    CONSTRAINT chk_mandate_frequency CHECK (frequency IN ('DAILY', 'WEEKLY', 'MONTHLY'))
);

CREATE INDEX IF NOT EXISTS idx_mandates_user ON mandates (user_id);
CREATE INDEX IF NOT EXISTS idx_mandates_beneficiary ON mandates (beneficiary_user_id);
CREATE INDEX IF NOT EXISTS idx_mandates_status_next ON mandates (status, next_execution_at);

CREATE TABLE IF NOT EXISTS payroll_batches (
    id VARCHAR(64) PRIMARY KEY,
    employer_user_id VARCHAR(64) NOT NULL REFERENCES users(id),
    title VARCHAR(256) NOT NULL,
    currency VARCHAR(8) NOT NULL,
    total_amount_minor NUMERIC(78, 0) NOT NULL,
    employee_count INTEGER NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'DRAFT',
    idempotency_key VARCHAR(128) UNIQUE NOT NULL,
    created_plan_id VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    confirmed_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    CONSTRAINT chk_payroll_total_positive CHECK (total_amount_minor > 0),
    CONSTRAINT chk_payroll_status CHECK (status IN ('DRAFT', 'PENDING_CONFIRM', 'EXECUTING', 'COMPLETED', 'FAILED'))
);

CREATE INDEX IF NOT EXISTS idx_payroll_employer ON payroll_batches (employer_user_id);
CREATE INDEX IF NOT EXISTS idx_payroll_status ON payroll_batches (status);

CREATE TABLE IF NOT EXISTS payroll_items (
    id VARCHAR(64) PRIMARY KEY,
    batch_id VARCHAR(64) NOT NULL REFERENCES payroll_batches(id),
    employee_identifier VARCHAR(128) NOT NULL,
    employee_user_id VARCHAR(64) REFERENCES users(id),
    amount_minor NUMERIC(78, 0) NOT NULL,
    currency VARCHAR(8) NOT NULL,
    designation VARCHAR(128),
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    ledger_tx_id VARCHAR(64),
    error_message VARCHAR(256),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    paid_at TIMESTAMPTZ,
    CONSTRAINT chk_payroll_item_amount_positive CHECK (amount_minor > 0),
    CONSTRAINT chk_payroll_item_status CHECK (status IN ('PENDING', 'PAID', 'FAILED'))
);

CREATE INDEX IF NOT EXISTS idx_payroll_items_batch ON payroll_items (batch_id);
CREATE INDEX IF NOT EXISTS idx_payroll_items_employee ON payroll_items (employee_user_id);
