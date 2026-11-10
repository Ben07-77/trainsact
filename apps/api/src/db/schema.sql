-- Reference Schema (Canonical Migration Source: apps/api/src/db/migrations/001_initial_schema.sql)
-- Executed via Kysely + real PostgreSQL migration runner.

CREATE TABLE IF NOT EXISTS schema_migrations (
    id VARCHAR(128) PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS users (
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
    lockout_level INT NOT NULL DEFAULT 0,
    locked_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS device_keys (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    public_key TEXT NOT NULL,
    algorithm VARCHAR(32) NOT NULL DEFAULT 'ED25519',
    device_name VARCHAR(128) NOT NULL,
    last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
    CREATE TYPE account_type_enum AS ENUM ('ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS accounts (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) REFERENCES users(id),
    code VARCHAR(128) NOT NULL UNIQUE,
    name VARCHAR(255) NOT NULL,
    type account_type_enum NOT NULL,
    currency VARCHAR(12) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS account_balances (
    account_id VARCHAR(64) PRIMARY KEY REFERENCES accounts(id),
    account_type account_type_enum NOT NULL,
    currency VARCHAR(12) NOT NULL,
    balance_minor BIGINT NOT NULL DEFAULT 0,
    balance_numeric NUMERIC(78, 0) NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_asset_balance_non_negative CHECK (
        account_type <> 'ASSET' OR (balance_minor >= 0 AND balance_numeric >= 0)
    )
);

CREATE TABLE IF NOT EXISTS transactions (
    id VARCHAR(64) PRIMARY KEY,
    idempotency_key VARCHAR(128) NOT NULL UNIQUE,
    reference VARCHAR(64) NOT NULL,
    description TEXT NOT NULL,
    metadata JSONB DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $$ BEGIN
    CREATE TYPE entry_type_enum AS ENUM ('DEBIT', 'CREDIT');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE TABLE IF NOT EXISTS ledger_entries (
    id VARCHAR(64) PRIMARY KEY,
    transaction_id VARCHAR(64) NOT NULL REFERENCES transactions(id),
    account_id VARCHAR(64) NOT NULL REFERENCES accounts(id),
    entry_type entry_type_enum NOT NULL,
    amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
    amount_numeric NUMERIC(78, 0) NOT NULL DEFAULT 0,
    currency VARCHAR(12) NOT NULL,
    ticket_id VARCHAR(64),
    description TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

REVOKE UPDATE, DELETE ON ledger_entries FROM PUBLIC;

CREATE OR REPLACE FUNCTION prevent_ledger_modification() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION 'CRITICAL AUDIT VIOLATION: Ledger entries are append-only. UPDATE and DELETE operations are forbidden.';
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION check_transaction_balanced() RETURNS TRIGGER AS $$
DECLARE unbalanced_count INT;
BEGIN
    SELECT COUNT(*) INTO unbalanced_count FROM (
        SELECT currency FROM ledger_entries WHERE transaction_id = NEW.transaction_id
        GROUP BY currency
        HAVING SUM(CASE WHEN entry_type = 'DEBIT' THEN amount_minor ELSE -amount_minor END) <> 0
            OR SUM(CASE WHEN entry_type = 'DEBIT' THEN amount_numeric ELSE -amount_numeric END) <> 0
    ) unbalanced;
    IF unbalanced_count > 0 THEN
        RAISE EXCEPTION 'CRITICAL AUDIT VIOLATION: Transaction % is imbalanced. Debits must equal credits per currency at commit.', NEW.transaction_id;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;
