# trAInsact Go-Live Checklist

This document separates **what is already implemented in code** from **what you must set up externally** before moving real customer money.

---

## 1. Already Hardened in This Codebase

- **Session Authentication (`apps/api/src/security/session.ts`, `apps/api/src/server.ts`)**:
  - `/api/auth/register` and `/api/auth/login` issue HMAC-SHA256 signed Bearer tokens (`v1.<payload>.<sig>`).
  - `/api/auth/logout` revokes active tokens.
  - All user-facing `/api/*` routes enforce Bearer authentication when `REQUIRE_AUTH` is enabled (default outside `NODE_ENV=test`), and bind every `userId` / `employerUserId` / `senderUserId` in both query strings and JSON bodies to the authenticated session user (`403 Forbidden` on cross-account access).
- **Operational Admin Gating (`ADMIN_API_KEY`)**:
  - `/api/audit-logs`, `/api/dead-letters`, `/api/reconciliation/run`, `/api/webhooks/retries/run`, `/api/sagas/timeouts/sweep`, `/api/mandates/execute-due`, and `/api/cards/authorize` require `X-Admin-Key`.
- **CORS, Security Headers & Body Limits (`apps/api/src/server.ts`)**:
  - Strict origin allowlist (`CORS_ALLOWED_ORIGINS`), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on API responses, `X-Request-Id` tracing, and a 1 MB request body cap (`413 Payload Too Large`).
- **Rate Limiting (`apps/api/src/security/rate-limit.ts`)**:
  - Sliding-window rate limiter protecting auth routes (`RATE_LIMIT_AUTH_PER_MINUTE`, default 10/min) and general API routes (`RATE_LIMIT_PER_MINUTE`, default 300/min).
- **Production Boot Guard (`apps/api/src/config/runtime.ts`)**:
  - In `NODE_ENV=production`, `assertProductionReadiness()` refuses to boot if secrets look like placeholders, if `SESSION_SECRET === ACTION_PLAN_SECRET`, if `DATABASE_URL` is not an external PostgreSQL URI (PGlite is blocked), if `ADMIN_API_KEY` or `CORS_ALLOWED_ORIGINS` are missing, or if `ENABLE_LABS=true`.
  - `/api/deposit/mock` and `seedDefaultDemoUsers()` are hard-disabled in production.

---

## 2. What You Must Do Externally Before Going Live

### A. Legal, Licensing & Banking Structure (Start First)
1. **Incorporate & engage fintech legal counsel** in your launch jurisdiction (e.g., Nigeria first, then Ghana/Kenya).
2. **Choose a regulated licensing path**:
   - **Partner / BaaS model (fastest to launch)**: Partner with a CBN-licensed bank/MMO/PSP (e.g., Providus, Anchor, Monnify, Paystack, Flutterwave) to hold customer Naira deposits and issue virtual NUBAN accounts.
   - **Own licence (12–24+ months)**: CBN PSP/MMO/Switching licence and SEC Nigeria Digital Asset licence.
3. **Compliance & Data Protection**:
   - Appoint a Money Laundering Reporting Officer (MLRO / Compliance Officer).
   - Register under NDPA (Nigeria Data Protection Act) / GDPR as applicable.
   - Draft AML/CFT, KYC/KYB, Terms of Service, and Privacy Policy.

### B. Replace Mock Adapters with Live Partner Integrations
Each mock adapter in `apps/api/src/modules/` implements an interface ready for a live partner:
1. **NGN Funding & Payouts**: Wire Paystack / Flutterwave / Monnify / Anchor into `IProviderAdapter` (virtual NUBAN deposits, NIBSS NIP bank transfers, and real webhook signature verification).
2. **FX & Stablecoin Liquidity**: Sign a partner agreement with Yellow Card, Circle, Bridge, or Kotani and replace `yellowcard.adapter.ts` / `mock-fx-crypto.adapter.ts` with verified live endpoints, mTLS/OAuth headers, and live quote expiry.
3. **Identity (KYC/KYB) & Sanctions**: Replace `MockSmileIdentityAdapter` in `apps/api/src/modules/kyc/kyc.adapter.ts` with Smile ID, Dojah, or Prembly (BVN/NIN + liveness) and ComplyAdvantage / Sumsub for real sanctions/PEP screening.
4. **Real Wallets & Custody**: Replace simulated wallet generation in `apps/api/src/modules/wallets/wallet.service.ts` with an MPC/custodial provider (Fireblocks, Turnkey, Privy, or Dfns), chain deposit watchers, reorg handling, and daily on-chain proof-of-reserves reconciliation.
5. **Virtual Cards & Equities (Phase 2 / Optional)**: Partner with Sudo/Stripe Issuing/Lithic for cards and Alpaca/DriveWealth for equities before enabling those modules.

### C. Production Infrastructure & Operations
1. **Managed PostgreSQL**: Provision RDS / Cloud SQL / Neon / Supabase Postgres with TLS, automated daily backups, and point-in-time recovery, and set `DATABASE_URL`.
2. **Shared Redis**: Move the in-memory rate limiter (`RateLimiter`) and revoked-token map (`revoked` in `session.ts`) to Redis before running more than one API instance.
3. **Secrets & KMS/HSM**: Store `ACTION_PLAN_SECRET`, `SESSION_SECRET`, `ADMIN_API_KEY`, and partner API keys in AWS Secrets Manager / GCP Secret Manager / HashiCorp Vault with rotation.
4. **WAF, TLS & Monitoring**: Put Cloudflare or AWS ALB/WAF in front of the API (`TRUST_PROXY=true`), enforce HTTPS, and ship structured logs + alerts (Sentry, Datadog/Grafana).
5. **External Penetration Test & Audit**: Run an independent security pentest on the API, WebAuthn/passkey enrollment, and ledger invariants before onboarding public users.
6. **Treasury & Support Ops**: Set up daily float/liquidity management across NGN and USDC settlement accounts, plus customer support & dispute handling workflows.
