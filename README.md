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

## 3. Monorepo Structure

```
trAInsact/
├── apps/
│   ├── api/                           # Backend API, Ledger & Saga Engine
│   │   ├── src/
│   │   │   ├── db/store.ts            # MemoryStore with full relational integrity
│   │   │   ├── modules/
│   │   │   │   ├── auth/              # Scrypt PIN hashing & constant-time auth
│   │   │   │   ├── kyc/               # Tiered KYC & Mock Smile Identity adapter
│   │   │   │   ├── ledger/            # Multi-currency double-entry ledger engine
│   │   │   │   ├── providers/         # IProviderAdapter (Bank, FX Swap, Withdrawal)
│   │   │   │   ├── action-plan/       # HMAC-SHA256 signing, validation & expiry
│   │   │   │   ├── execution/         # Saga engine with reverse compensation
│   │   │   │   ├── agent/             # AI Money Guide tools & guardrails
│   │   │   │   └── compliance/        # Tier limits, sanctions check & audit logger
│   │   │   └── server.ts              # Native HTTP API & static web server
│   │   └── tests/                     # 9 comprehensive test suites (38 tests)
│   │
│   └── mobile/                        # Responsive Fintech Web & Mobile Client
│       ├── public/index.html          # Unified Balance, AI Chat & Action Plan UI
│       └── serve.js                   # Static server
│
├── packages/
│   └── shared/                        # Shared types, math & crypto package
│       ├── src/
│       │   ├── types/                 # Domain interfaces (Ledger, Plan, Saga, User)
│       │   ├── currency.ts            # Fixed-point minor unit math & formatters
│       │   └── crypto.ts              # HMAC signing, canonical JSON & hashing
│       └── tests/                     # Currency & crypto unit tests
└── package.json                       # Monorepo workspaces
```

---

## 4. Test Suite Verification

Run all test suites across the monorepo:

```bash
# Run complete test suite (38 automated unit & integration tests)
node --experimental-strip-types --test packages/shared/tests/currency.test.ts packages/shared/tests/crypto.test.ts apps/api/tests/auth-kyc.test.ts apps/api/tests/ledger.test.ts apps/api/tests/provider-adapters.test.ts apps/api/tests/action-plan.test.ts apps/api/tests/saga-execution.test.ts apps/api/tests/ai-agent.test.ts apps/api/tests/compliance-api.test.ts
```

### Test Coverage Highlights:
- **Ledger Integrity**: Proves debits equal credits across all accounts, overdraft rejection, and idempotency protection.
- **Action Plan Security**: Proves HMAC signatures detect any tampered amount or destination and enforces 60s TTL.
- **Saga Compensation**: Proves that downstream partner timeouts trigger rollback, restoring 100% of escrowed funds.
- **AI Agent Guardrails**: Proves agent has zero execution tools, refuses bypass attempts, and formats realistic risk ranges with loss disclaimers.
- **Compliance & Limits**: Proves Tier 1 limits block excessive transfers until user upgrades with mock identity verification (BVN).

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
