import './test-env.ts';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { actionPlanService } from '../src/modules/action-plan/action-plan.service.ts';
import { sagaEngine } from '../src/modules/execution/saga.engine.ts';

describe('Saga Execution Engine with Compensation Rollback (PostgreSQL)', () => {
  beforeEach(async () => {
    await db.clear();
  });

  const setupUserAndTreasury = async () => {
    const user = await authService.createUser({
      email: 'saga.user@example.com',
      phone: '+2348011223344',
      fullName: 'Saga Tester',
      pin: '1234'
    });
    const userId = user.id;
    const userNgn = await ledgerService.getUserAccount(userId, 'NGN');
    const userUsdc = await ledgerService.getUserAccount(userId, 'USDC');
    const sysSettlementNgn = await ledgerService.getSystemAccount('SETTLEMENT', 'NGN');
    const sysSettlementUsdc = await ledgerService.getSystemAccount('SETTLEMENT', 'USDC');
    const treasuryUsdc = await ledgerService.getSystemAccount('TREASURY', 'USDC');

    await ledgerService.postTransaction({
      idempotencyKey: 'seed_dep_user_ngn',
      reference: 'SEED-NGN',
      description: 'Initial deposit',
      entries: [
        { accountId: userNgn.id, entryType: 'DEBIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'User fund' },
        { accountId: sysSettlementNgn.id, entryType: 'CREDIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'Clearing offset' }
      ]
    });

    await ledgerService.postTransaction({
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
    const { userId, userNgn, userUsdc } = await setupUserAndTreasury();

    const plan = await actionPlanService.createPlan({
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

    const sagaResult = await sagaEngine.executePlan(plan, 'idemp_saga_success');

    assert.equal(sagaResult.status, 'COMPLETED');
    assert.equal(sagaResult.stepResults.length, 3);
    assert.equal(sagaResult.stepResults.every((s) => s.status === 'SUCCESS'), true);

    const updatedPlan = await actionPlanService.getPlan(plan.id);
    assert.equal(updatedPlan?.status, 'EXECUTED');

    const ngnBal = await ledgerService.getAccountBalance(userNgn.id);
    assert.equal(ngnBal.balanceMinor, 0n);

    const usdcBal = await ledgerService.getAccountBalance(userUsdc.id);
    assert.equal(usdcBal.balanceMinor, 13_125n);
    assert.equal(usdcBal.formatted, 'USDC 131.25');

    const audit = await ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });

  test('compensates and fully restores user funds when provider step fails', async () => {
    const { userId, userNgn, userUsdc } = await setupUserAndTreasury();

    const plan = await actionPlanService.createPlan({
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

    (plan as any)._simulateProviderFailure = true;

    const sagaResult = await sagaEngine.executePlan(plan, 'idemp_saga_failure');

    assert.equal(sagaResult.status, 'COMPENSATED');
    const failedStep = sagaResult.stepResults.find((s) => s.status === 'FAILED');
    assert.ok(failedStep);
    assert.match(failedStep.error || '', /connectivity timeout/i);

    const updatedPlan = await actionPlanService.getPlan(plan.id);
    assert.equal(updatedPlan?.status, 'FAILED');

    const ngnBal = await ledgerService.getAccountBalance(userNgn.id);
    assert.equal(ngnBal.balanceMinor, 20_000_000n, 'User funds must be 100% restored after compensation');

    const usdcBal = await ledgerService.getAccountBalance(userUsdc.id);
    assert.equal(usdcBal.balanceMinor, 0n, 'User should not have received target asset');

    const audit = await ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });
});
