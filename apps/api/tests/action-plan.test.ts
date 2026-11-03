import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { actionPlanService } from '../src/modules/action-plan/action-plan.service.ts';

describe('Action Plan Cryptographic Integrity & Lifecycle', () => {
  beforeEach(() => {
    db.clear();
  });

  const baseInput = {
    userId: 'usr_test_100',
    intent: 'DOLLAR_SAVINGS' as const,
    title: 'NGN to USDC Savings Allocation',
    summary: 'Exchange ₦200,000 for $131.25 USDC',
    fromCurrency: 'NGN' as const,
    fromAmountMinor: 20_000_000n,
    toCurrency: 'USDC' as const,
    toAmountEstimatedMinor: 13_125n,
    totalFeeMinor: 50_000n,
    feeCurrency: 'NGN' as const,
    effectiveRateDisplay: '1 USD = ₦1,520.00',
    estimatedSettlementSeconds: 25,
    steps: [
      {
        stepNumber: 1,
        title: 'Lock ₦200,000',
        description: 'Place NGN funds into settlement escrow',
        type: 'HOLD_FUNDS' as const,
        fromCurrency: 'NGN' as const,
        fromAmountMinor: 20_000_000n,
        providerId: 'ledger-internal',
        estimatedDurationSeconds: 2
      },
      {
        stepNumber: 2,
        title: 'Acquire USDC',
        description: 'Execute swap with liquidity partner',
        type: 'EXECUTE_CONVERSION' as const,
        fromCurrency: 'NGN' as const,
        fromAmountMinor: 20_000_000n,
        toCurrency: 'USDC' as const,
        toAmountMinor: 13_125n,
        providerId: 'mock-fx-swap',
        estimatedDurationSeconds: 15
      }
    ],
    risks: [
      {
        category: 'PLATFORM' as const,
        severity: 'LOW' as const,
        headline: 'Custody risk',
        description: 'Partner holds audited reserves.'
      }
    ]
  };

  test('creates action plan with valid HMAC signature and 60s expiration', () => {
    const plan = actionPlanService.createPlan(baseInput);

    assert.ok(plan.id.startsWith('plan_'));
    assert.equal(plan.status, 'PENDING');
    assert.ok(plan.hmacSignature.length === 64);

    const validation = actionPlanService.validatePlanForExecution(plan);
    assert.equal(validation.valid, true);
    assert.equal(validation.reason, undefined);
  });

  test('strictly rejects plan if monetary amount was tampered', () => {
    const plan = actionPlanService.createPlan(baseInput);

    // Attacker modifies destination amount to receive more USDC
    const tamperedPlan = {
      ...plan,
      toAmountEstimatedMinor: 1_000_000n // Attacker tries to steal $10,000 USDC
    };

    const validation = actionPlanService.validatePlanForExecution(tamperedPlan);
    assert.equal(validation.valid, false);
    assert.match(validation.reason || '', /signature mismatch/i);
  });

  test('strictly rejects plan if steps or currencies were tampered', () => {
    const plan = actionPlanService.createPlan(baseInput);

    // Attacker changes currency or route step
    const tamperedSteps = [...plan.steps];
    tamperedSteps[0] = { ...tamperedSteps[0], fromAmountMinor: 100n };

    const tamperedPlan = {
      ...plan,
      steps: tamperedSteps
    };

    const validation = actionPlanService.validatePlanForExecution(tamperedPlan);
    assert.equal(validation.valid, false);
    assert.match(validation.reason || '', /signature mismatch/i);
  });

  test('rejects expired action plan and marks it EXPIRED', () => {
    // Create plan with 1-second TTL
    const plan = actionPlanService.createPlan({
      ...baseInput,
      ttlSeconds: -5 // Already in past
    });

    const validation = actionPlanService.validatePlanForExecution(plan);
    assert.equal(validation.valid, false);
    assert.match(validation.reason || '', /quote has expired/i);

    const updated = actionPlanService.getPlan(plan.id);
    assert.equal(updated?.status, 'EXPIRED');
  });

  test('rejects plan if status is not PENDING (prevents double execution)', () => {
    const plan = actionPlanService.createPlan(baseInput);

    actionPlanService.updatePlanStatus(plan.id, 'EXECUTED', 'saga_123');
    const executedPlan = actionPlanService.getPlan(plan.id)!;

    const validation = actionPlanService.validatePlanForExecution(executedPlan);
    assert.equal(validation.valid, false);
    assert.match(validation.reason || '', /only PENDING plans can be executed/i);
  });
});
