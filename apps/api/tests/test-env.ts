// Test-only environment setup — never imported by apps/api/src runtime
if (!process.env.ACTION_PLAN_SECRET) {
  process.env.ACTION_PLAN_SECRET = 'test-only-hmac-secret-minimum-32-chars-2026';
}
process.env.NODE_ENV = 'test';

export const TEST_PLAN_SECRET = process.env.ACTION_PLAN_SECRET;
