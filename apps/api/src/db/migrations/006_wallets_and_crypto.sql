-- Migration 006: Embedded Multi-Chain Wallets, External Import & Connect, and USDT Currency Support
ALTER TABLE users ADD COLUMN IF NOT EXISTS evm_address VARCHAR(42);
ALTER TABLE users ADD COLUMN IF NOT EXISTS solana_address VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_users_evm_address ON users (LOWER(evm_address)) WHERE evm_address IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_solana_address ON users (solana_address) WHERE solana_address IS NOT NULL;

CREATE TABLE IF NOT EXISTS wallets (
    id VARCHAR(64) PRIMARY KEY,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    wallet_type VARCHAR(32) NOT NULL, -- EMBEDDED, IMPORTED, CONNECTED
    chain_type VARCHAR(32) NOT NULL DEFAULT 'EVM', -- EVM, SOLANA, MULTI_CHAIN
    address VARCHAR(64) NOT NULL,
    label VARCHAR(128) NOT NULL,
    is_primary BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wallets_user_id ON wallets (user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_wallets_user_address ON wallets (user_id, LOWER(address));
