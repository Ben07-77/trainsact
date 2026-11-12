import {
  createHmac,
  createHash,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  generateKeyPairSync,
  sign,
  verify
} from 'node:crypto';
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

  const sortedKeys = Object.keys(obj as Record<string, unknown>)
    .filter((key) => (obj as Record<string, unknown>)[key] !== undefined)
    .sort();
  const entries = sortedKeys.map(key => {
    const val = (obj as Record<string, unknown>)[key];
    return `${JSON.stringify(key)}:${canonicalizeJson(val)}`;
  });
  return '{' + entries.join(',') + '}';
}

/**
 * Calculates SHA-256 hash of an ActionPlan payload (covers userId, complianceDecision, quoteExpiry, amounts)
 */
export function calculatePlanHash(payload: ActionPlanPayload): string {
  const canonical = canonicalizeJson(payload);
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Signs an ActionPlan payload using HMAC-SHA256 on its canonical representation
 */
export function signActionPlan(payload: ActionPlanPayload, secretKey: string): string {
  const planHash = calculatePlanHash(payload);
  return createHmac('sha256', secretKey).update(planHash).digest('hex');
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
 * Generates a local device keypair simulating hardware Secure Enclave / Passkey
 */
export function generateDeviceKeyPair(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  return { publicKey, privateKey };
}

/**
 * Signs a plan hash with the device's private key (unlocked by PIN/biometrics)
 */
export function signPlanWithDeviceKey(planHash: string, privateKeyPem: string): string {
  const signature = sign(null, Buffer.from(planHash, 'utf8'), privateKeyPem);
  return signature.toString('hex');
}

/**
 * Verifies the device-key signature on the server against the registered public key.
 * Supports Ed25519 (native / Secure Enclave) and ECDSA P-256 (WebCrypto / Passkeys).
 */
export function verifyDeviceKeySignature(
  planHash: string,
  signatureHex: string,
  publicKeyPemOrJwk: string,
  algorithm: 'ED25519' | 'ECDSA_P256' = 'ED25519'
): boolean {
  try {
    const signature = Buffer.from(signatureHex, 'hex');
    const data = Buffer.from(planHash, 'utf8');

    if (algorithm === 'ECDSA_P256') {
      const keyObj = publicKeyPemOrJwk.trim().startsWith('{')
        ? createPublicKey({ key: JSON.parse(publicKeyPemOrJwk), format: 'jwk' })
        : createPublicKey(publicKeyPemOrJwk);
      // WebCrypto signs with IEEE P1363 encoding (64 bytes for P-256); also try DER fallback
      if (signature.length === 64) {
        return verify('sha256', data, { key: keyObj, dsaEncoding: 'ieee-p1363' }, signature);
      }
      return verify('sha256', data, keyObj, signature);
    }

    return verify(null, data, publicKeyPemOrJwk, signature);
  } catch {
    return false;
  }
}

/**
 * Safe JSON serialization converting BigInt values to decimal strings
 */
export function safeJsonStringify(obj: unknown): string {
  return JSON.stringify(obj, (_key, value) => (typeof value === 'bigint' ? value.toString() : value));
}

/**
 * Generates an SHA-256 hash of arbitrary content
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
