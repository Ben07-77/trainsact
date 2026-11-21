import './test-env.ts';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { resetTestDatabase } from '../src/db/kysely.ts';
import { createApiServer } from '../src/server.ts';
import { issueSessionToken, verifySessionToken, revokeSessionToken } from '../src/security/session.ts';
import { getProductionReadinessProblems, areMockDepositsEnabled, shouldSeedDemoData } from '../src/config/runtime.ts';

describe('Production Hardening: Auth Sessions, Admin Gating, Rate Limits, CORS & Boot Guards', () => {
  let server: Server;
  let baseUrl: string;
  const origAdminKey = process.env.ADMIN_API_KEY;
  const origCors = process.env.CORS_ALLOWED_ORIGINS;

  beforeEach(async () => {
    await resetTestDatabase();
    process.env.ADMIN_API_KEY = 'super-secure-admin-api-key-minimum-32-chars';
    process.env.CORS_ALLOWED_ORIGINS = 'https://app.trainsact.com';
    server = createApiServer({
      enforceAuth: true,
      rateLimit: { perMinute: 20, authPerMinute: 4 }
    });
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (origAdminKey === undefined) delete process.env.ADMIN_API_KEY;
    else process.env.ADMIN_API_KEY = origAdminKey;
    if (origCors === undefined) delete process.env.CORS_ALLOWED_ORIGINS;
    else process.env.CORS_ALLOWED_ORIGINS = origCors;
  });

  test('1. Session tokens verify cleanly and reject tampered or revoked tokens', () => {
    const { token } = issueSessionToken('usr_test_123', 3600);
    const claims = verifySessionToken(token);
    assert.ok(claims);
    assert.equal(claims.sub, 'usr_test_123');

    // Tampered signature
    const tampered = `${token.slice(0, -4)}XXXX`;
    assert.equal(verifySessionToken(tampered), null);

    // Revoked token
    revokeSessionToken(token);
    assert.equal(verifySessionToken(token), null);
  });

  test('2. Enforces Bearer authentication and prevents cross-user IDOR access (401 / 403)', async () => {
    // Register User A and User B
    const regA = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'alice.hardened@trainsact.com',
        phone: '+2348011110001',
        fullName: 'Alice Hardened',
        username: 'aliceh',
        pin: '1234'
      })
    });
    assert.equal(regA.status, 201);
    const dataA = await regA.json();
    assert.ok(dataA.token, 'Register must issue a session token');

    const regB = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'bob.hardened@trainsact.com',
        phone: '+2348011110002',
        fullName: 'Bob Hardened',
        username: 'bobh',
        pin: '1234'
      })
    });
    assert.equal(regB.status, 201);
    const dataB = await regB.json();

    // Missing token -> 401
    const unauth = await fetch(`${baseUrl}/api/balances?userId=${dataA.user.id}`);
    assert.equal(unauth.status, 401);

    // Alice trying to read Bob's balances -> 403
    const crossRead = await fetch(`${baseUrl}/api/balances?userId=${dataB.user.id}`, {
      headers: { Authorization: `Bearer ${dataA.token}` }
    });
    assert.equal(crossRead.status, 403);

    // Alice trying to POST a chat with Bob's userId -> 403
    const crossPost = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${dataA.token}`
      },
      body: JSON.stringify({ userId: dataB.user.id, message: 'Check my balance' })
    });
    assert.equal(crossPost.status, 403);

    // Alice reading her own balances -> 200
    const ownRead = await fetch(`${baseUrl}/api/balances?userId=${dataA.user.id}`, {
      headers: { Authorization: `Bearer ${dataA.token}` }
    });
    assert.equal(ownRead.status, 200);

    // Logout revokes Alice's token -> subsequent request fails with 401
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${dataA.token}` }
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await fetch(`${baseUrl}/api/balances?userId=${dataA.user.id}`, {
      headers: { Authorization: `Bearer ${dataA.token}` }
    });
    assert.equal(afterLogout.status, 401);
  });

  test('3. Operational routes require X-Admin-Key and reject normal user tokens', async () => {
    const { token } = issueSessionToken('usr_normal', 3600);

    const noAdmin = await fetch(`${baseUrl}/api/audit-logs`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(noAdmin.status, 401);

    const withAdmin = await fetch(`${baseUrl}/api/audit-logs`, {
      headers: { 'X-Admin-Key': 'super-secure-admin-api-key-minimum-32-chars' }
    });
    assert.equal(withAdmin.status, 200);
  });

  test('4. Security headers, strict CORS allowlist, rate limiting (429), and 1MB body limit (413)', async () => {
    // Allowed origin receives CORS header + security headers
    const okRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://app.trainsact.com' }
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get('access-control-allow-origin'), 'https://app.trainsact.com');
    assert.equal(okRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(okRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(okRes.headers.get('cache-control'), 'no-store');
    assert.ok(okRes.headers.get('x-request-id'));

    // Disallowed origin does NOT receive Access-Control-Allow-Origin
    const badCors = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evil.example.com' }
    });
    assert.equal(badCors.headers.get('access-control-allow-origin'), null);

    // Oversized body > 1MB -> 413
    const hugeBody = JSON.stringify({ email: 'a@b.com', pad: 'x'.repeat(1_050_000) });
    const bigRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: hugeBody
    });
    assert.equal(bigRes.status, 413);

    // Auth rate limit (configured to 4/min above; 1 already used for login -> 3 more allowed, 5th returns 429)
    for (let i = 0; i < 3; i++) {
      await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@trainsact.com', pin: '1234' })
      });
    }
    const limited = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'nobody@trainsact.com', pin: '1234' })
    });
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get('retry-after'));
  });

  test('5. Production readiness guard catches missing/placeholder secrets, PGlite, and disables mock deposits', () => {
    const problems = getProductionReadinessProblems({
      NODE_ENV: 'production',
      ACTION_PLAN_SECRET: 'replace-with-32-byte-hex-secret',
      SESSION_SECRET: 'short',
      DATABASE_URL: '',
      ADMIN_API_KEY: '',
      CORS_ALLOWED_ORIGINS: '',
      REQUIRE_AUTH: 'false',
      ENABLE_LABS: 'true'
    } as any);

    assert.ok(problems.some((p) => p.includes('ACTION_PLAN_SECRET')));
    assert.ok(problems.some((p) => p.includes('SESSION_SECRET')));
    assert.ok(problems.some((p) => p.includes('DATABASE_URL')));
    assert.ok(problems.some((p) => p.includes('ADMIN_API_KEY')));
    assert.ok(problems.some((p) => p.includes('CORS_ALLOWED_ORIGINS')));
    assert.ok(problems.some((p) => p.includes('REQUIRE_AUTH=false')));
    assert.ok(problems.some((p) => p.includes('ENABLE_LABS=true')));

    // Mock deposits and demo seeding are forced off in NODE_ENV=production
    const prevNodeEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = 'production';
      assert.equal(areMockDepositsEnabled(), false);
      assert.equal(shouldSeedDemoData(), false);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});
