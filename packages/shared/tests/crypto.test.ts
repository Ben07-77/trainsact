import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  signActionPlan,
  verifyActionPlanSignature,
  canonicalizeJson,
  generateIdempotencyKey
} from '../src/crypto.ts';
import type { ActionPlanPayload } from '../src/types/index.ts';

describe('Cryptographic Signing and Action Plan Integrity', () => {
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
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    createdAt: new Date().toISOString()
  };

  test('generates valid HMAC signature for plan', () => {
    const signature = signActionPlan(samplePlan, secretKey);
    assert.ok(signature && signature.length === 64, 'Signature should be 64-char hex string');
  });

  test('verifies genuine signature correctly', () => {
    const signature = signActionPlan(samplePlan, secretKey);
    const isValid = verifyActionPlanSignature(samplePlan, signature, secretKey);
    assert.equal(isValid, true);
  });

  test('rejects tampered amount or destination in payload', () => {
    const signature = signActionPlan(samplePlan, secretKey);
    
    // Attacker tampers with the destination amount
    const tamperedPlan: ActionPlanPayload = {
      ...samplePlan,
      toAmountEstimatedMinor: 50_000_00n // Attacker tries to get $5,000 instead of $131.25
    };

    const isValid = verifyActionPlanSignature(tamperedPlan, signature, secretKey);
    assert.equal(isValid, false, 'Tampered plan must be rejected');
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
    assert.ok(k1.startsWith('idemp_'));
  });
});
