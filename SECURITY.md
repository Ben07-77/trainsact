# trAInsact Security Architecture & Gate 0 Guarantees

> **Important Status Notice:** trAInsact operates in **Test mode: no real money**. External payment rails, identity verifiers, custody reserves, and market quotes remain mocked or sandbox-only until partner integrations are wired and audited.

---

## 1. Execution Authority & Device-Bound Signing

- **AI layer has zero execution authority**: The agent and MCP server only expose read-only context tools (`get_user_profile`, `get_balances`, `list_options`, `get_quote`, `find_routes`, `explain_risk`) plus plan drafting (`create_action_plan`).
- **Strict Plan Confirmation**: `/api/action-plans/confirm` requires:
  1. Valid user PIN verification (`scrypt` salted hash verification in `authService.verifyUserPinResult`), and
  2. Cryptographic signature verification from a registered user device key (`ED25519` or browser WebCrypto `ECDSA_P256`) over the canonical SHA-256 `planHash` covering `userId`, `deviceKeyId`, `complianceDecision`, `quoteExpiry`, `amounts`, `fees`, and the ordered `steps` array (`packages/shared/src/crypto.ts`).
  - PIN-only bypass execution without `clientAuth` signature is rejected with HTTP `401`.
- **High-Value Step-Up Thresholds**: Configurable via `STEP_UP_THRESHOLD_NGN_MINOR` (default `50000000` kobo = ₦500,000) and `STEP_UP_THRESHOLD_USD_MINOR` (default `35000` cents = $350).

## 2. Database Integrity & Secret Management

- **Secret Hygiene**: `ACTION_PLAN_SECRET` has **no hardcoded fallback in source code**. Calling `getActionPlanSecret()` or signing an Action Plan without a `>= 16`-character `ACTION_PLAN_SECRET` environment variable throws a security error. See `.env.example`.
- **Persistent Security Lockout**: `users.failed_pin_attempts`, `users.lockout_level`, and `users.locked_until` are stored in PostgreSQL (`apps/api/src/db/migrations/001_initial_schema.sql`), surviving server restarts. Five consecutive failed PIN attempts trigger tiered exponential lockout (`Tier 1: 5m`, escalating across levels).
- **Database-Enforced Double-Entry Invariants**:
  - `ledger_entries` is append-only (`REVOKE UPDATE, DELETE` plus `trg_ledger_entries_immutable`).
  - `trg_ledger_entries_balanced` (`DEFERRABLE INITIALLY DEFERRED` constraint trigger) enforces `SUM(DEBIT) = SUM(CREDIT)` per transaction per currency at `COMMIT`.
  - `account_balances` uses `SELECT ... FOR UPDATE` inside Kysely transactions ordered deterministically by `account_id`, with `chk_asset_balance_non_negative` enforcing `balance_minor >= 0 AND balance_numeric >= 0` on all `ASSET` accounts.
  - `transactions.idempotency_key` carries a PostgreSQL `UNIQUE` constraint to guarantee idempotent execution.
  - Exact integer storage: `BIGINT` (`balance_minor`, `amount_minor`) for fiat minor units and `NUMERIC(78, 0)` (`balance_numeric`, `amount_numeric`) for 18-decimal assets—no floats.

## 3. Data Privacy, BYOK AI Gateway & MCP Audit

### PII Redaction (`apps/api/src/modules/agent/privacy.ts`)
- `maskPII()` redacts 16-digit card numbers, 11-digit BVN/NIN numbers, 10-digit account numbers, email addresses, and explicit PIN/passcode/OTP phrases before prompt dispatch.
- `sanitizeUserProfileForAgent()` strips `fullName`, `phone`, `email`, and identity numbers, passing only `userIdAlias`, `country`, `kycTier`, and `riskProfile`.

### BYOK / Third-Party AI Gateway (`apps/api/src/modules/agent/ai-gateway.service.ts`)
- **Disabled by default (`ENABLE_BYOK_AI=false`)**: `POST /api/ai/config` returns HTTP `403 BYOK_DISABLED`, and `getUserConfig()` returns `SERVER_MANAGED` with zero third-party API key egress.
- Even when explicitly enabled (`ENABLE_BYOK_AI=true`), plaintext keys are never returned or exposed in plaintext (`apiKeyMasked` only), and no execution or signing authority is granted.

### MCP Server (`apps/api/src/mcp/server.ts`)
- **Strict Scope Enforcement & Read/Draft Only**: Exposes only the 7 read-only / plan-drafting tools (`get_user_profile`, `get_balances`, `list_options`, `get_quote`, `find_routes`, `create_action_plan`, `explain_risk`). Execution and confirmation tools are explicitly blocked (`-32005 Forbidden`).
- **Session Binding & Audit**: `userId` is bound strictly from the authenticated OAuth Bearer token (`mcp_tok_...` generated via `crypto.randomBytes(24)`), rate-limited to 60 requests/minute per `clientId:userId`, and every invocation writes an `audit_logs` record in PostgreSQL.
- **Data Leaving via MCP**: Scoped tool outputs only (`balances` formatted/minor totals, public simulated quotes/routes/options, `ActionPlan` draft + `trainsact://action-plans/<planId>` deep link, and `get_user_profile` without `fullName`, `phone`, `email`, or `pinHash`).

## 4. Scope Freeze (`ENABLE_LABS=false` by Default)

Simulated features sitting in high-regulation domains without live licensed partner integrations are frozen behind `ENABLE_LABS=false` (`GET /api/config/features`):
- One-time virtual burner cards & embedded SIM/eSE card endpoints (`/api/cards*` -> HTTP `403 LABS_DISABLED`)
- Options chain/Greeks & simulated stock/crypto market order execution (`/api/markets/options`, `/api/markets/order` -> HTTP `403 LABS_DISABLED`)
- W-8BEN tax withholding & FIFO lot disposal reporting (`/api/tax/*` -> HTTP `403 LABS_DISABLED`)
- Hidden from primary navigation (`apps/mobile/public/index.html`) when `enableLabs === false`.
- Yield/reserve descriptions and agent outputs label returns as **`Illustrative (simulated)`** with explicit **counterparty**, **de-peg**, and **liquidity** risk disclosures—never fixed or guaranteed APYs.

## 5. Treasury Conversion Seam & Counterparty Architecture

- **Internal Treasury Conversion is a SIMULATION**: In the local and test environments, cross-currency auto-sourcing routes funds through internal accounts (`SYS:TREASURY:<from>` and `SYS:TREASURY:<to>`) using pure `BigInt` rational math.
- **Production Counterparty Requirement**: In a production environment with real capital, internal treasury routing CANNOT be used without holding a custodial FX/money transmitter license. A licensed liquidity partner (e.g. Circle, Yellow Card, Bridge, or licensed commercial FX desks) must serve as the real-world conversion counterparty.
- **Adapter Seam (`IConversionProvider`)**: The codebase introduces the `IConversionProvider` interface (`packages/shared/src/types/index.ts`) implemented by `InternalTreasuryConversionProvider` (`apps/api/src/modules/ledger/conversion.provider.ts`). In production, this adapter seam is swapped with partner SDKs without modifying ledger or action plan cryptographic core logic.

