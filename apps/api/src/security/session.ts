import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { getActionPlanSecret } from '../config/features.ts';
import { getSessionTtlSeconds } from '../config/runtime.ts';

/**
 * Stateless HMAC-SHA256 signed session tokens.
 *
 * Format: v1.<base64url(payload)>.<base64url(signature)>
 * Payload: { sub: userId, iat, exp, jti }
 *
 * NOTE: the revocation list is in-process memory. With more than one API instance
 * move it to Redis (listed in docs/GO_LIVE_CHECKLIST.md).
 */

export interface SessionClaims {
  sub: string;
  iat: number;
  exp: number;
  jti: string;
}

const revoked = new Map<string, number>(); // jti -> exp (seconds)

function getSessionSecret(): string {
  const explicit = process.env.SESSION_SECRET;
  if (explicit && explicit.length >= 32) return explicit;
  // Dev/test fallback: derive a domain-separated key from the plan secret so the two
  // uses never share raw key material. Production requires an explicit SESSION_SECRET.
  return createHmac('sha256', getActionPlanSecret()).update('trainsact:session:v1').digest('hex');
}

function b64url(buf: Buffer): string {
  return buf.toString('base64url');
}

function sign(data: string): Buffer {
  return createHmac('sha256', getSessionSecret()).update(data).digest();
}

export function issueSessionToken(userId: string, ttlSeconds: number = getSessionTtlSeconds()): {
  token: string;
  expiresAt: string;
} {
  const now = Math.floor(Date.now() / 1000);
  const claims: SessionClaims = { sub: userId, iat: now, exp: now + ttlSeconds, jti: randomUUID() };
  const payload = b64url(Buffer.from(JSON.stringify(claims), 'utf8'));
  const body = `v1.${payload}`;
  const token = `${body}.${b64url(sign(body))}`;
  return { token, expiresAt: new Date(claims.exp * 1000).toISOString() };
}

export function verifySessionToken(token: string | undefined | null): SessionClaims | null {
  if (!token) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return null;

  const body = `${parts[0]}.${parts[1]}`;
  const expected = sign(body);
  let provided: Buffer;
  try {
    provided = Buffer.from(parts[2], 'base64url');
  } catch {
    return null;
  }
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;

  let claims: SessionClaims;
  try {
    claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!claims || typeof claims.sub !== 'string' || typeof claims.exp !== 'number' || typeof claims.jti !== 'string') {
    return null;
  }
  const now = Math.floor(Date.now() / 1000);
  if (claims.exp <= now) return null;
  if (revoked.has(claims.jti)) return null;
  return claims;
}

export function revokeSessionToken(token: string | undefined | null): void {
  const claims = verifySessionToken(token);
  if (!claims) return;
  revoked.set(claims.jti, claims.exp);
  // Opportunistic cleanup of expired entries
  const now = Math.floor(Date.now() / 1000);
  for (const [jti, exp] of revoked) {
    if (exp <= now) revoked.delete(jti);
  }
}

export function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  const header = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1] : null;
}
