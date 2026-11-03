import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { ActionPlanPayload } from './types/index.ts';

/**
 * Creates a deterministic canonical string representation of an object (sorted keys, BigInts converted to strings)
 */
export function canonicalizeJson(obj: unknown): string {
  if (obj === null || typeof obj !== 'object') {
    if (typeof obj === 'bigint') return obj.toString();
    return JSON.stringify(obj);
  }
  
  if (Array.isArray(obj)) {
    return '[' + obj.map(item => canonicalizeJson(item)).join(',') + ']';
  }

  const sortedKeys = Object.keys(obj as Record<string, unknown>).sort();
  const entries = sortedKeys.map(key => {
    const val = (obj as Record<string, unknown>)[key];
    return `${JSON.stringify(key)}:${canonicalizeJson(val)}`;
  });
  return '{' + entries.join(',') + '}';
}

/**
 * Signs an ActionPlan payload using HMAC-SHA256
 */
export function signActionPlan(payload: ActionPlanPayload, secretKey: string): string {
  const canonical = canonicalizeJson(payload);
  return createHmac('sha256', secretKey).update(canonical).digest('hex');
}

/**
 * Verifies an ActionPlan's HMAC-SHA256 signature against its payload
 */
export function verifyActionPlanSignature(
  payload: ActionPlanPayload,
  signature: string,
  secretKey: string
): boolean {
  if (!signature || typeof signature !== 'string') return false;
  const expected = signActionPlan(payload, secretKey);
  try {
    const expectedBuf = Buffer.from(expected, 'hex');
    const actualBuf = Buffer.from(signature, 'hex');
    if (expectedBuf.length !== actualBuf.length) return false;
    return timingSafeEqual(expectedBuf, actualBuf);
  } catch {
    return false;
  }
}

/**
 * Generates an SHA-256 hash of arbitrary content (useful for audit log payload hashes)
 */
export function sha256Hash(content: unknown): string {
  const canonical = canonicalizeJson(content);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Generates an idempotency key
 */
export function generateIdempotencyKey(prefix = 'idemp'): string {
  return `${prefix}_${Date.now()}_${randomBytes(8).toString('hex')}`;
}
