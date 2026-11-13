# trAInsact — Unified Money & AI Money Guide

> **trAInsact** (pronounced *transact*, stylized with *AI*): One balance. Any currency. Any asset.
> Normal currency in, global finance out — completely abstracted from chains, gas, wallets, and seed phrases.

---

## 1. System Architecture

```
┌────────────────────────────────────────────────────────────┐
│  CLIENT LAYER                                              │
│  Mobile App & Web Interface (Tailwind + Responsive Shell)  │
│  Unified Balance · Chat Guide · Signed Action Plan Card    │
└───────────────────────────┬────────────────────────────────┘
                            │ HTTPS / REST
┌───────────────────────────▼────────────────────────────────┐
│  API GATEWAY, AUTH & COMPLIANCE                            │
│  JWT/Session Auth · Constant-Time PIN Verification         │
│  Tiered Limits (Tier 0-3) · Sanctions / PEP Screening      │
└───────────────────────────┬────────────────────────────────┘
                            │
┌───────────────────────────▼────────────────────────────────┐
│  AI AGENT MONEY GUIDE LAYER                                │
│  ┌──────────────┐ ┌──────────────┐ ┌────────────────────┐  │
│  │ Intent       │ │ Route &      │ │ Risk & Return      │  │
│  │ Parser       │→│ Quote Finder │→│ Disclosure Engine  │  │
│  └──────────────┘ └──────┬───────┘ └────────────────────┘  │
│                          │ produces                        │
│                 ┌────────▼─────────┐                       │
│                 │ ACTION PLAN      │ HMAC-SHA256 Signed,   │
│                 │ (not executed)   │ 60-Second TTL         │
│                 └────────┬─────────┘                       │
└──────────────────────────┼─────────────────────────────────┘
                           │ User Confirms (PIN / Biometric)
┌──────────────────────────▼─────────────────────────────────┐
│  SAGA EXECUTION ORCHESTRATION ENGINE                       │
│  Idempotent State Machine with Forward Steps & Rollbacks   │
│  Step 1: Escrow Hold ⇄ Step 2: Rail Swap ⇄ Step 3: Settle  │
└───────┬──────────────┬───────────────┬─────────────┬───────┘
        │              │               │             │
┌───────▼─────┐ ┌──────▼──────┐ ┌──────▼─────┐ ┌─────▼──────┐
│ LEDGER      │ │ COMPLIANCE  │ │ PROVIDERS  │ │ AUDIT LOG  │
│ Multi-ccy   │ │ Tier Limits │ │ Mock Bank  │ │ Append-only│
│ Double-entry│ │ Sanctions   │ │ Mock FX    │ │ SHA-256    │
│ minor units │ │ KYC Records │ │ Mock Payout│ │ hashed logs│
└─────────────┘ └─────────────┘ └────────────┘ └────────────┘
```

---

## 2. Core Tenets & Technical Guarantees

1. **Money-First UX**: The user holds ordinary fiat currencies (NGN, USD). Crypto is an invisible settlement detail.
2. **AI Proposes, User Confirms, System Executes**: The AI agent is strictly limited to read-only and plan-producing tools. It has zero capability to move money or execute transfers.
3. **Double-Entry Ledger as Source of Truth**:
   - Stored in strict integer minor units (kobo, cents, satoshis). No floats.
   - For every transaction, $\sum \text{Debits} \equiv \sum \text{Credits}$ per currency.
   - Asset overdraft protection: accounts cannot drop below zero.
4. **Cryptographically Signed Action Plans**:
   - Route, fees, rate, and steps are canonicalized and signed using HMAC-SHA256 with a 60-second quote expiry.
   - Tampered payloads or expired quotes are rejected server-side.
5. **Saga Execution with Automated Compensation**:
   - Multi-step execution across liquidity rails and ledger accounts.
   - If a downstream partner rail fails, compensations run in reverse, 100% refunding user escrow funds back to their wallet.
6. **Built-in Compliance & Auditing**:
   - Tiered single and daily transaction limits (Tier 1 to Tier 3).
   - Sanctions and PEP screening checks before execution.
   - Immutable audit logs with SHA-256 payload hashes.

---

## 3. Monorepo Structure & Dependency Inventory

The repository is organized as an `npm` workspace monorepo using native Node.js 24 ESM (`--experimental-strip-types`):

```
trAInsact/
├── apps/
│   ├── api/                           # Backend API, Double-Entry PostgreSQL Ledger & Sagas
│   │   ├── src/
│   │   │   ├── db/                    # PGlite embedded PostgreSQL + Kysely typed schema
│   │   │   ├── modules/               # Auth, Ledger, Sagas, Compliance, Providers, Agent
│   │   │   └── server.ts              # HTTP API, Static Web UI & Store router
│   │   └── tests/                     # 17 comprehensive test suites (Postgres triggers, sagas, MCP)
│   │
│   └── mobile/                        # Responsive Fintech Web & Mobile Client
│       └── public/
│           ├── index.html             # Banknote Card, 3D ATM Card, AI Chat, P2P Transfers
│           └── store.html             # trAInsact Bazaar online store simulation (/store)
│
├── packages/
│   └── shared/                        # Shared domain types, BigInt math & WebCrypto passkeys
│       └── src/
│           ├── types/                 # ActionPlan, Ledger, User, IConversionProvider interfaces
│           ├── currency.ts            # Fixed-point minor unit integer arithmetic & formatters
│           └── crypto.ts              # Canonical JSON, HMAC-SHA256, Ed25519 & ECDSA P-256
└── package.json                       # Monorepo workspaces configuration
```

### Exact Runtime & Development Dependencies

| Package | Version | Type | Architectural Purpose |
|---|---|---|---|
| `@electric-sql/pglite` | `0.5.16` | Runtime | Embedded real PostgreSQL engine compiled to WASM/Node with disk persistence (`PGDATA_DIR`). Guarantees real SQL triggers, deferred balance constraints, and transactions without requiring external database daemon setup. |
| `kysely` | `0.29.8` | Runtime | Zero-overhead, type-safe SQL query builder and dialect interface for PostgreSQL queries and transactional locks (`FOR UPDATE`). |
| `pg` | `8.23.1` | Runtime | Official node-postgres driver used when `DATABASE_URL` is configured to target an external production PostgreSQL cluster. |
| `@trainsact/shared` | `*` | Runtime (Internal) | Local monorepo shared package for integer minor-unit arithmetic, WebCrypto passkey verification, and domain schemas. |
| `fast-check` | `4.10.2` | Dev | Property-based testing framework used in `ledger-property.test.ts` to mathematically verify double-entry invariants across hundreds of randomized transaction permutations. |
| `@types/pg` | `8.23.1` | Dev | TypeScript type definitions for node-postgres. |

---

## 4. Integration Verification & Partner Status

- **Yellow Card Payments API (`yellowcard.adapter.ts`)**: **`UNVERIFIED` (SANDBOX / MOCK ONLY)**. Built against structural sandbox assumptions for African local rail settlement. Production endpoint contracts, live auth headers, and production webhook verification remain unverified pending partner credentials and are strictly blocked in production (`isVerified = false`).
- **Internal Treasury Conversion (`conversion.provider.ts`)**: **`SIMULATION ONLY`**. Internal treasury rebalancing (`SYS:TREASURY:<ccy>`) provides zero-slippage BigInt rational FX in sandbox environments. In production, the `IConversionProvider` seam must be connected to a licensed liquidity provider.
- **Burner Cards & Labs Gating**: One-time disposable burner cards, options trading, and tax reporting are experimental prototypes strictly gated behind `ENABLE_LABS=false` by default.

---

## 5. Test Suite Verification

Run the complete test suite across all monorepo packages:

```bash
npm test
```

### Test Coverage Highlights:
- **88 automated tests** passing across **19 test suites** (0 failures, 0 skipped, 0 cancelled).
- **PostgreSQL Database Constraints**: SQL triggers enforce balanced commits (`trg_ledger_entries_balanced`), immutable entries (`trg_ledger_entries_immutable`), non-negative asset balances (`chk_asset_balance_non_negative`), and 18-decimal `NUMERIC(78, 0)` precision.
- **Hardware Passkeys & WebCrypto**: Proves device-bound signatures (ECDSA P-256 / Ed25519) are strictly required for confirmation and invalidates any tampered conversion fields.
- **Auto-Sourcing Consent**: Proves foreign wallets are untouched until the user explicitly opts in per currency, producing explicit `CONVERT` steps with rate, spread, and expiry.
- **Resilient Sagas & Reconciliation**: Proves idempotent webhook deduplication, exponential retry queues, and suspense balance reconciliation.

---

## 5. Quickstart: Running the App

### Start the API Server & Web UI
```bash
node --experimental-strip-types apps/api/src/server.ts
```
The server will start on `http://localhost:3001`.

Open **`http://localhost:3001`** in your browser to experience the complete interactive mobile application:
1. **View Unified Balance**: Initial pre-funded balance of ₦500,000.00.
2. **Chat with AI Guide**: Tap prompt chips such as *"🚀 New to crypto?"* or *"🛡️ Protect ₦200k from inflation"*.
3. **Inspect Action Plan**: Review the transparent steps, fees (0.25%), exchange rate, and risk disclosures.
4. **Authorize with PIN**: Tap **Confirm & Execute Transfer** and enter demo PIN `1234`.
5. **Watch the Ledger Settle**: Real-time balance updates from ₦500,000 to ₦300,000 NGN and +$131.27 USDC, verified in the double-entry transaction drawer!
