/**
 * Runtime / deployment configuration and production-readiness guards.
 *
 * Philosophy: the app must be impossible to mistake for "real" when it is not.
 * In NODE_ENV=production the server REFUSES TO BOOT unless every safety
 * requirement below is satisfied.
 */

const PLACEHOLDER_PATTERNS = [/replace-with/i, /your-.*-here/i, /changeme/i, /example/i, /test-only/i];

export function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

function looksLikePlaceholder(value: string): boolean {
  return PLACEHOLDER_PATTERNS.some((p) => p.test(value));
}

/**
 * Whether API routes require a valid session token.
 * - REQUIRE_AUTH=true  -> always on
 * - REQUIRE_AUTH=false -> off (rejected at boot in production)
 * - unset              -> ON everywhere except NODE_ENV=test (legacy unit tests post userId directly)
 */
export function isAuthEnforced(): boolean {
  const v = process.env.REQUIRE_AUTH;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return process.env.NODE_ENV !== 'test';
}

export function getCorsAllowedOrigins(): string[] {
  const configured = (process.env.CORS_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (configured.length > 0) return configured;
  if (isProduction()) return [];
  return [
    'http://localhost:3000',
    'http://localhost:3001',
    'http://127.0.0.1:3000',
    'http://127.0.0.1:3001'
  ];
}

/** Simulated deposits mint money from nothing. Never available in production. */
export function areMockDepositsEnabled(): boolean {
  if (isProduction()) return false;
  return process.env.ENABLE_MOCK_DEPOSITS !== 'false';
}

/** Demo users (known PIN, free balances) must never be seeded in production. */
export function shouldSeedDemoData(): boolean {
  if (isProduction()) return false;
  return process.env.SEED_DEMO_DATA !== 'false';
}

export function shouldTrustProxy(): boolean {
  return process.env.TRUST_PROXY === 'true';
}

export function getAdminApiKey(): string | undefined {
  const key = process.env.ADMIN_API_KEY;
  return key && key.length >= 32 ? key : undefined;
}

export function getSessionTtlSeconds(): number {
  const n = Number(process.env.SESSION_TTL_SECONDS);
  return Number.isFinite(n) && n >= 60 ? Math.floor(n) : 8 * 60 * 60;
}

/**
 * Returns the list of blocking problems for a production boot.
 * Empty array means the configuration is acceptable.
 */
export function getProductionReadinessProblems(env: NodeJS.ProcessEnv = process.env): string[] {
  const problems: string[] = [];

  const planSecret = env.ACTION_PLAN_SECRET || '';
  if (planSecret.length < 32 || looksLikePlaceholder(planSecret)) {
    problems.push('ACTION_PLAN_SECRET must be a real random value of at least 32 characters.');
  }

  const sessionSecret = env.SESSION_SECRET || '';
  if (sessionSecret.length < 32 || looksLikePlaceholder(sessionSecret)) {
    problems.push('SESSION_SECRET must be a real random value of at least 32 characters.');
  } else if (sessionSecret === planSecret) {
    problems.push('SESSION_SECRET must differ from ACTION_PLAN_SECRET.');
  }

  const dbUrl = env.DATABASE_URL || '';
  if (!(dbUrl.startsWith('postgres://') || dbUrl.startsWith('postgresql://'))) {
    problems.push('DATABASE_URL must point to a managed PostgreSQL instance (embedded PGlite is not allowed in production).');
  }

  const adminKey = env.ADMIN_API_KEY || '';
  if (adminKey.length < 32 || looksLikePlaceholder(adminKey)) {
    problems.push('ADMIN_API_KEY must be set (min 32 chars) to protect operational endpoints.');
  }

  if (!(env.CORS_ALLOWED_ORIGINS || '').trim()) {
    problems.push('CORS_ALLOWED_ORIGINS must list your real front-end origin(s).');
  }

  if (env.REQUIRE_AUTH === 'false') {
    problems.push('REQUIRE_AUTH=false is forbidden in production.');
  }

  if (env.ALLOW_MOCK_PROVIDERS !== 'true') {
    // All payment, FX, KYC and custody adapters are currently simulated. Until live
    // adapters are wired, a production boot would pretend to move money.
    problems.push(
      'Mock payment/KYC/custody providers are still the only registered adapters. Wire live providers (see docs/GO_LIVE_CHECKLIST.md) before running with NODE_ENV=production.'
    );
  }

  if (env.ENABLE_LABS === 'true') {
    problems.push('ENABLE_LABS=true exposes simulated features and is forbidden in production.');
  }

  return problems;
}

export function assertProductionReadiness(): void {
  if (!isProduction()) return;
  const problems = getProductionReadinessProblems();
  if (problems.length > 0) {
    throw new Error(
      `PRODUCTION READINESS CHECK FAILED:\n${problems.map((p) => `  - ${p}`).join('\n')}`
    );
  }
}
