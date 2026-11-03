import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { actionPlanService } from '../src/modules/action-plan/action-plan.service.ts';
import { sagaEngine } from '../src/modules/execution/saga.engine.ts';

describe('Saga Execution Engine with Compensation Rollback', () => {
  beforeEach(() => {
    db.clear();
  });

  const setupUserAndTreasury = () => {
    const userId = 'usr_saga_test';
    const userNgn = ledgerService.getUserAccount(userId, 'NGN');
    const userUsdc = ledgerService.getUserAccount(userId, 'USDC');
    const sysSettlementNgn = ledgerService.getSystemAccount('SETTLEMENT', 'NGN');
    const sysSettlementUsdc = ledgerService.getSystemAccount('SETTLEMENT', 'USDC');
    const treasuryUsdc = ledgerService.getSystemAccount('TREASURY', 'USDC');

    // Deposit ₦200,000 into user's NGN account
    ledgerService.postTransaction({
      idempotencyKey: 'seed_dep_user_ngn',
      reference: 'SEED-NGN',
      description: 'Initial deposit',
      entries: [
        { accountId: userNgn.id, entryType: 'DEBIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'User fund' },
        { accountId: sysSettlementNgn.id, entryType: 'CREDIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'Clearing offset' }
      ]
    });

    // Capitalize Treasury with $10,000 USDC
    ledgerService.postTransaction({
      idempotencyKey: 'seed_treasury_usdc',
      reference: 'SEED-USDC',
      description: 'Capitalize treasury',
      entries: [
        { accountId: treasuryUsdc.id, entryType: 'DEBIT', amountMinor: 1_000_000n, currency: 'USDC', description: 'Reserve' },
        { accountId: sysSettlementUsdc.id, entryType: 'CREDIT', amountMinor: 1_000_000n, currency: 'USDC', description: 'Offset' }
      ]
    });

    return { userId, userNgn, userUsdc };
  };

  test('successfully executes multi-step saga: hold funds -> partner rail -> settle asset', async () => {
    const { userId, userNgn, userUsdc } = setupUserAndTreasury();

    // Create Action Plan: ₦200,000 -> $131.25 USDC
    const plan = actionPlanService.createPlan({
      userId,
      intent: 'DOLLAR_SAVINGS',
      title: 'Dollar Savings Allocation',
      summary: 'Convert ₦200,000 to $131.25 USDC',
      fromCurrency: 'NGN',
      fromAmountMinor: 20_000_000n,
      toCurrency: 'USDC',
      toAmountEstimatedMinor: 13_125n,
      totalFeeMinor: 50_000n,
      feeCurrency: 'NGN',
      effectiveRateDisplay: '1 USD = ₦1,520.00',
      estimatedSettlementSeconds: 30,
      steps: [
        {
          stepNumber: 1,
          title: 'Hold ₦200,000',
          description: 'Place in escrow',
          type: 'HOLD_FUNDS',
          fromCurrency: 'NGN',
          fromAmountMinor: 20_000_000n,
          providerId: 'ledger-internal',
          estimatedDurationSeconds: 2
        },
        {
          stepNumber: 2,
          title: 'Partner Rail Conversion',
          description: 'Execute swap with provider',
          type: 'EXECUTE_CONVERSION',
          fromCurrency: 'NGN',
          fromAmountMinor: 20_000_000n,
          toCurrency: 'USDC',
          toAmountMinor: 13_125n,
          providerId: 'mock-fx-swap',
          estimatedDurationSeconds: 15
        }
      ],
      risks: []
    });

    // Execute plan via Saga Engine
    const sagaResult = await sagaEngine.executePlan(plan, 'idemp_saga_success');

    assert.equal(sagaResult.status, 'COMPLETED');
    assert.equal(sagaResult.stepResults.length, 3);
    assert.equal(sagaResult.stepResults.every(s => s.status === 'SUCCESS'), true);

    // Verify Action Plan is now EXECUTED
    const updatedPlan = actionPlanService.getPlan(plan.id);
    assert.equal(updatedPlan?.status, 'EXECUTED');

    // Verify Balances
    const ngnBal = ledgerService.getAccountBalance(userNgn.id);
    assert.equal(ngnBal.balanceMinor, 0n);

    const usdcBal = ledgerService.getAccountBalance(userUsdc.id);
    assert.equal(usdcBal.balanceMinor, 13_125n);
    assert.equal(usdcBal.formatted, 'USDC 131.25');

    // Verify System Ledger Reconciles
    const audit = ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });

  test('compensates and fully restores user funds when provider step fails', async () => {
    const { userId, userNgn, userUsdc } = setupUserAndTreasury();

    // Create Action Plan with simulated provider rail failure flag
    const plan = actionPlanService.createPlan({
      userId,
      intent: 'BUY_CRYPTO',
      title: 'Failed Purchase Plan',
      summary: 'Convert ₦200,000 to USDC (will fail downstream)',
      fromCurrency: 'NGN',
      fromAmountMinor: 20_000_000n,
      toCurrency: 'USDC',
      toAmountEstimatedMinor: 13_125n,
      totalFeeMinor: 50_000n,
      feeCurrency: 'NGN',
      effectiveRateDisplay: '1 USD = ₦1,520.00',
      estimatedSettlementSeconds: 30,
      steps: [
        {
          stepNumber: 1,
          title: 'Hold ₦200,000',
          description: 'Place in escrow',
          type: 'HOLD_FUNDS',
          fromCurrency: 'NGN',
          fromAmountMinor: 20_000_000n,
          providerId: 'ledger-internal',
          estimatedDurationSeconds: 2
        },
        {
          stepNumber: 2,
          title: 'Partner Rail Conversion',
          description: 'Execute swap with provider',
          type: 'EXECUTE_CONVERSION',
          fromCurrency: 'NGN',
          fromAmountMinor: 20_000_000n,
          toCurrency: 'USDC',
          toAmountMinor: 13_125n,
          providerId: 'mock-fx-swap',
          estimatedDurationSeconds: 15
        }
      ],
      risks: []
    });

    // Inject simulated downstream failure flag
    (plan as any)._simulateProviderFailure = true;

    // Execute plan via Saga Engine
    const sagaResult = await sagaEngine.executePlan(plan, 'idemp_saga_failure');

    assert.equal(sagaResult.status, 'COMPENSATED');
    const failedStep = sagaResult.stepResults.find(s => s.status === 'FAILED');
    assert.ok(failedStep);
    assert.match(failedStep.error || '', /connectivity timeout/i);

    // Verify Action Plan is marked FAILED
    const updatedPlan = actionPlanService.getPlan(plan.id);
    assert.equal(updatedPlan?.status, 'FAILED');

    // CRITICAL INVARIANT: User funds must be completely refunded back to NGN wallet!
    const ngnBal = ledgerService.getAccountBalance(userNgn.id);
    assert.equal(ngnBal.balanceMinor, 20_000_000n, 'User funds must be 100% restored after compensation');

    const usdcBal = ledgerService.getAccountBalance(userUsdc.id);
    assert.equal(usdcBal.balanceMinor, 0n, 'User should not have received target asset');

    // Ledger must still reconcile perfectly!
    const audit = ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });
});
