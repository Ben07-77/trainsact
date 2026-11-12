-- Migration 003: Unique Usernames (@handle) and 10-Digit Account Numbers on Users
ALTER TABLE users ADD COLUMN IF NOT EXISTS username VARCHAR(64);
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_number VARCHAR(20);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_unique
    ON users (LOWER(username))
    WHERE username IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_account_number_unique
    ON users (account_number)
    WHERE account_number IS NOT NULL;
