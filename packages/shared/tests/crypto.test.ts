import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  signActionPlan,
  verifyActionPlanSignature,
  canonicalizeJson,
  generateIdempotencyKey,
  calculatePlanHash,
  generateDeviceKeyPair,
  signPlanWithDeviceKey,
  verifyDeviceKeySignature
} from '../src/crypto.ts';
import type { ActionPlanPayload } from '../src/types/index.ts';

describe('Cryptographic Signing, Widened Payloads & Device Key Authorization', () => {
  const secretKey = 'test-secret-hmac-key-for-trainsact';

  const samplePlan: ActionPlanPayload = {
    id: 'plan_12345',
    userId: 'user_999',
    intent: 'DOLLAR_SAVINGS',
    title: 'Convert NGN to USDC Stablecoin Savings',
    summary: 'Exchange ₦200,000 for $131.25 USDC with 0.25% fee',
    fromCurrency: 'NGN',
    fromAmountMinor: 20_000_000n,
    toCurrency: 'USDC',
    toAmountEstimatedMinor: 13_125n,
    totalFeeMinor: 50_000n,
    feeCurrency: 'NGN',
    effectiveRateDisplay: '1 USD = 1,520 NGN',
    estimatedSettlementSeconds: 30,
    steps: [
      {
        stepNumber: 1,
        title: 'Lock NGN Funds in Escrow',
        description: 'Reserve ₦200,000 in your local balance',
        type: 'HOLD_FUNDS',
        fromCurrency: 'NGN',
        fromAmountMinor: 20_000_000n,
        providerId: 'ledger-internal',
        estimatedDurationSeconds: 2
      },
      {
        stepNumber: 2,
        title: 'Convert to USDC via Partner Rails',
        description: 'Instant settlement swap with liquidity partner',
        type: 'EXECUTE_CONVERSION',
        fromCurrency: 'NGN',
        fromAmountMinor: 20_000_000n,
        toCurrency: 'USDC',
        toAmountMinor: 13_125n,
        providerId: 'mock-fx-swap',
        estimatedDurationSeconds: 15
      }
    ],
    risks: [
      {
        category: 'PLATFORM',
        severity: 'LOW',
        headline: 'Custody & Liquidity Risk',
        description: 'Partner holds USDC in audited bank reserves.'
      }
    ],
    disclaimers: ['Past performance does not guarantee future results. Currency values fluctuate.'],
    complianceDecision: {
      passed: true,
      score: 0.01,
      screenedAt: '2026-11-08T10:00:00Z',
      policyVersion: 'v2.0-travel-rule',
      sanctionsMatch: false,
      tierLimitAllowed: true
    },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    createdAt: new Date().toISOString()
  };

  test('calculates deterministic plan hash and HMAC signature', () => {
    const hash = calculatePlanHash(samplePlan);
    assert.equal(hash.length, 64);

    const signature = signActionPlan(samplePlan, secretKey);
    assert.equal(signature.length, 64);
    assert.equal(verifyActionPlanSignature(samplePlan, signature, secretKey), true);
  });

  test('rejects tampered compliance decision or user_id in widened payload', () => {
    const signature = signActionPlan(samplePlan, secretKey);

    // Attacker tries to forge the plan for another user
    const tamperedUser: ActionPlanPayload = {
      ...samplePlan,
      userId: 'user_attacker'
    };
    assert.equal(verifyActionPlanSignature(tamperedUser, signature, secretKey), false);

    // Attacker tampers with the compliance decision
    const tamperedCompliance: ActionPlanPayload = {
      ...samplePlan,
      complianceDecision: {
        ...samplePlan.complianceDecision,
        sanctionsMatch: true // if someone forged/flipped compliance
      }
    };
    assert.equal(verifyActionPlanSignature(tamperedCompliance, signature, secretKey), false);
  });

  test('authenticates device-key signatures (Hardware Enclave / Passkey simulation)', () => {
    const { publicKey, privateKey } = generateDeviceKeyPair();
    const planHash = calculatePlanHash(samplePlan);

    // Client signs plan hash with private key
    const clientSignature = signPlanWithDeviceKey(planHash, privateKey);
    assert.ok(clientSignature.length > 0);

    // Server verifies client signature against registered public key
    const verified = verifyDeviceKeySignature(planHash, clientSignature, publicKey);
    assert.equal(verified, true);

    // Fails on tampered hash
    const fakeHash = '0000000000000000000000000000000000000000000000000000000000000000';
    const badVerify = verifyDeviceKeySignature(fakeHash, clientSignature, publicKey);
    assert.equal(badVerify, false);
  });

  test('canonicalizes JSON deterministically irrespective of key ordering', () => {
    const objA = { z: 1, a: 'hello', m: { b: 2, a: 1 } };
    const objB = { a: 'hello', m: { a: 1, b: 2 }, z: 1 };
    assert.equal(canonicalizeJson(objA), canonicalizeJson(objB));
  });

  test('generates unique idempotency keys', () => {
    const k1 = generateIdempotencyKey();
    const k2 = generateIdempotencyKey();
    assert.notEqual(k1, k2);
  });
});
