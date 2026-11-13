-- Migration 004: Spending Tickets (Delegated Allowance Vouchers) and Redemptions
CREATE TABLE IF NOT EXISTS tickets (
    id VARCHAR(64) PRIMARY KEY,
    grantor_user_id VARCHAR(64) NOT NULL REFERENCES users(id),
    grantee_identifier VARCHAR(128) NOT NULL,
    grantee_user_id VARCHAR(64) REFERENCES users(id),
    currency VARCHAR(8) NOT NULL,
    amount_minor NUMERIC(78, 0) NOT NULL,
    remaining_minor NUMERIC(78, 0) NOT NULL,
    purpose VARCHAR(256) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
    expires_at TIMESTAMPTZ NOT NULL,
    anti_scam_warning_acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
    cooling_off_until TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ,
    revocation_reason VARCHAR(256),
    CONSTRAINT chk_ticket_amount_positive CHECK (amount_minor > 0),
    CONSTRAINT chk_ticket_remaining_non_negative CHECK (remaining_minor >= 0),
    CONSTRAINT chk_ticket_status CHECK (status IN ('ACTIVE', 'REDEEMED', 'REVOKED', 'EXPIRED'))
);

CREATE INDEX IF NOT EXISTS idx_tickets_grantor ON tickets (grantor_user_id);
CREATE INDEX IF NOT EXISTS idx_tickets_grantee_user ON tickets (grantee_user_id);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON tickets (status);
CREATE INDEX IF NOT EXISTS idx_tickets_expires_at ON tickets (expires_at);

CREATE TABLE IF NOT EXISTS ticket_redemptions (
    id VARCHAR(64) PRIMARY KEY,
    ticket_id VARCHAR(64) NOT NULL REFERENCES tickets(id),
    grantee_user_id VARCHAR(64) NOT NULL REFERENCES users(id),
    amount_minor NUMERIC(78, 0) NOT NULL,
    currency VARCHAR(8) NOT NULL,
    payout_method VARCHAR(32) NOT NULL DEFAULT 'INTERNAL_LEDGER',
    destination_account VARCHAR(64),
    idempotency_key VARCHAR(128) UNIQUE NOT NULL,
    ledger_tx_id VARCHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_redemption_amount_positive CHECK (amount_minor > 0),
    CONSTRAINT chk_redemption_method CHECK (payout_method IN ('INTERNAL_LEDGER', 'BANK_PAYOUT'))
);

CREATE INDEX IF NOT EXISTS idx_redemptions_ticket ON ticket_redemptions (ticket_id);
CREATE INDEX IF NOT EXISTS idx_redemptions_grantee ON ticket_redemptions (grantee_user_id);
