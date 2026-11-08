import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { yellowCardAdapter } from '../src/modules/providers/yellowcard.adapter.ts';
import { webhookInboxService } from '../src/modules/providers/webhook-inbox.service.ts';
import { sagaEngine } from '../src/modules/execution/saga.engine.ts';
import { actionPlanService } from '../src/modules/action-plan/action-plan.service.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { reconciliationService } from '../src/modules/ledger/reconciliation.service.ts';
import { payeesService } from '../src/modules/compliance/payees.service.ts';
import { complianceService } from '../src/modules/compliance/compliance.service.ts';

describe('Phase 2: Async Adapters, Webhook Inbox, Suspense & Reconciliation', () => {
  beforeEach(() => {
    db.clear();
  });

  test('Yellow Card Payments adapter quotes African corridors and generates verified webhook signatures', async () => {
    const quote = await yellowCardAdapter.quote({
      fromCurrency: 'NGN',
      toCurrency: 'USDC',
      amountMinor: 100_000_00n // ₦100,000.00
    });

    assert.equal(quote.fromCurrency, 'NGN');
    assert.equal(quote.toCurrency, 'USDC');
    assert.ok(quote.toAmountMinor > 0n);
    assert.ok(quote.feeMinor > 0n);

    // Test webhook signature generation & verification
    const sim = yellowCardAdapter.generateSimulatedWebhook('yc_tx_sample_123', 'COMPLETED');
    const isValid = yellowCardAdapter.verifyWebhookSignature(sim.rawBody, sim.signature);
    assert.equal(isValid, true);

    const isTampered = yellowCardAdapter.verifyWebhookSignature(sim.rawBody + 'tamper', sim.signature);
    assert.equal(isTampered, false);
  });

  test('Webhook Inbox verifies signatures, deduplicates by providerEventId, and idempotently returns existing status', async () => {
    const sim = yellowCardAdapter.generateSimulatedWebhook('yc_tx_999', 'COMPLETED');

    // First ingestion
    const res1 = await webhookInboxService.ingestWebhook(
      'yellow-card',
      sim.rawBody,
      sim.signature,
      sim.event.providerEventId,
      sim.event.eventType,
      sim.event.payload as any
    );

    assert.equal(res1.accepted, true);
    assert.equal(res1.duplicate, false);

    // Duplicate ingestion with same providerEventId
    const res2 = await webhookInboxService.ingestWebhook(
      'yellow-card',
      sim.rawBody,
      sim.signature,
      sim.event.providerEventId,
      sim.event.eventType,
      sim.event.payload as any
    );

    assert.equal(res2.accepted, true);
    assert.equal(res2.duplicate, true);
    assert.equal(res2.eventId, res1.eventId);
  });

  test('Async Saga transitions to WAITING_EXTERNAL_EVENT, transits funds to CLEARING, and completes upon Webhook arrival', async () => {
    const user = authService.createUser({
      email: 'async.user@example.com',
      phone: '+2348033334444',
      fullName: 'Emeka Eze',
      pin: '1234'
    });

    // Fund user wallet with ₦200,000
    const userNgn = ledgerService.getUserAccount(user.id, 'NGN');
    const sysSettlement = ledgerService.getSystemAccount('SETTLEMENT', 'NGN');
    ledgerService.postTransaction({
      idempotencyKey: 'init_dep_async',
      reference: 'INIT-DEP',
      description: 'Funding',
      entries: [
        { accountId: userNgn.id, entryType: 'DEBIT', amountMinor: 200_000_00n, currency: 'NGN', description: 'Credit' },
        { accountId: sysSettlement.id, entryType: 'CREDIT', amountMinor: 200_000_00n, currency: 'NGN', description: 'Settlement' }
      ]
    });

    // Fund Treasury with USDC
    const treasuryUsdc = ledgerService.getSystemAccount('TREASURY', 'USDC');
    const usdcSettlement = ledgerService.getSystemAccount('SETTLEMENT', 'USDC');
    ledgerService.postTransaction({
      idempotencyKey: 'init_treasury_usdc',
      reference: 'INIT-USDC',
      description: 'Treasury reserve',
      entries: [
        { accountId: treasuryUsdc.id, entryType: 'DEBIT', amountMinor: 5_000_000n, currency: 'USDC', description: 'Reserve' },
        { accountId: usdcSettlement.id, entryType: 'CREDIT', amountMinor: 5_000_000n, currency: 'USDC', description: 'Settlement' }
      ]
    });

    // Create an Action Plan routed through Yellow Card
    const plan = actionPlanService.createPlan({
      userId: user.id,
      intent: 'BUY_CRYPTO',
      title: 'Convert ₦100,000 to USDC via Yellow Card',
      summary: 'Instant African bank rail conversion',
      fromCurrency: 'NGN',
      fromAmountMinor: 100_000_00n,
      toCurrency: 'USDC',
      toAmountEstimatedMinor: 65_00n, // ~ $65.00
      totalFeeMinor: 300_00n,
      feeCurrency: 'NGN',
      effectiveRateDisplay: '1 USD = ₦1,520',
      estimatedSettlementSeconds: 30,
      steps: [
        {
          stepNumber: 1,
          title: 'Hold NGN in Escrow',
          description: 'Debit wallet',
          type: 'HOLD_FUNDS',
          fromCurrency: 'NGN',
          fromAmountMinor: 100_000_00n,
          providerId: 'internal-ledger',
          estimatedDurationSeconds: 1
        },
        {
          stepNumber: 2,
          title: 'Disburse via Yellow Card Rail',
          description: 'Transfer NGN',
          type: 'EXECUTE_CONVERSION',
          fromCurrency: 'NGN',
          fromAmountMinor: 100_000_00n,
          toCurrency: 'USDC',
          toAmountMinor: 65_00n,
          providerId: 'yellow-card',
          estimatedDurationSeconds: 25
        },
        {
          stepNumber: 3,
          title: 'Settle USDC',
          description: 'Deliver USDC',
          type: 'HOLD_FUNDS',
          fromCurrency: 'USDC',
          fromAmountMinor: 65_00n,
          providerId: 'internal-ledger',
          estimatedDurationSeconds: 2
        }
      ],
      risks: [],
      disclaimers: []
    });

    // Mark plan as async rail
    (plan as any)._asyncRail = true;

    // 1. Initial execution starts saga
    const initialSaga = await sagaEngine.executePlan(plan, 'async_exec_001');
    assert.equal(initialSaga.status, 'WAITING_EXTERNAL_EVENT');
    assert.ok(initialSaga.waitingForEventRef);
    assert.ok(initialSaga.waitingForEventRef.startsWith('yc_tx_'));

    // Check funds in CLEARING account (money in flight)
    const clearingAccount = ledgerService.getSystemAccount('CLEARING', 'NGN');
    const clearingBal = ledgerService.getAccountBalance(clearingAccount.id);
    assert.equal(clearingBal.balanceMinor, 100_000_00n);

    // 2. Simulate Webhook arrival with COMPLETED status
    const resumedSaga = await sagaEngine.resumeSagaByProviderRef(
      initialSaga.waitingForEventRef,
      'COMPLETED',
      { status: 'COMPLETED' }
    );

    assert.ok(resumedSaga);
    assert.equal(resumedSaga.status, 'COMPLETED');

    // Verify User USDC account received the funds
    const userUsdc = ledgerService.getUserAccount(user.id, 'USDC');
    const userUsdcBal = ledgerService.getAccountBalance(userUsdc.id);
    assert.equal(userUsdcBal.balanceMinor, 65_00n);

    // Verify Clearing account is cleared to 0
    const clearingBalAfter = ledgerService.getAccountBalance(clearingAccount.id);
    assert.equal(clearingBalAfter.balanceMinor, 0n);
  });

  test('Daily Reconciliation Engine detects discrepancies: amount mismatch and missing transactions', () => {
    // Run reconciliation on an artificial statement with mismatches
    const report = reconciliationService.runDailyReconciliation('yellow-card', [
      {
        providerRef: 'yc_unknown_ref_404',
        amountMinor: 50_000_00n,
        currency: 'NGN',
        status: 'COMPLETED',
        timestamp: new Date().toISOString()
      }
    ]);

    assert.equal(report.reconciled, false);
    assert.ok(report.discrepancies.length > 0);
    assert.equal(report.discrepancies[0].type, 'MISSING_IN_LEDGER');
  });

  test('3-Stage Sanctions screening: blocks sanctioned creation, flags cooling-off, and catches fuzzy spelling matches', () => {
    const user = authService.createUser({
      email: 'sanctions.user@example.com',
      phone: '+2348088889999',
      fullName: 'Aisha Bello',
      pin: '1234'
    });

    // 1. Exact match block
    assert.throws(() => {
      payeesService.createPayee({
        userId: user.id,
        recipientName: 'Vladimir Lazarev',
        accountOrAddress: '0123456789',
        bankOrVaspName: 'First Bank',
        rail: 'NIP',
        currency: 'NGN'
      });
    }, /Sanctions Compliance Block/);

    // 2. Fuzzy match block (typo in sanctioned name)
    const fuzzyCheck = complianceService.screenSanctions('Vladimyr Lazarev'); // 1 character difference
    assert.equal(fuzzyCheck.passed, false);
    assert.ok(fuzzyCheck.fuzzyDistance !== undefined && fuzzyCheck.fuzzyDistance <= 2);

    // 3. Valid payee creation with 24-hour cooling-off
    const { payee, coolingOffUntil } = payeesService.createPayee({
      userId: user.id,
      recipientName: 'Fatima Mohammed',
      accountOrAddress: '9876543210',
      bankOrVaspName: 'Zenith Bank',
      rail: 'NIP',
      currency: 'NGN'
    });

    assert.equal(payee.complianceStatus, 'PASSED');
    assert.ok(new Date(coolingOffUntil).getTime() > Date.now());

    // 4. Transfer validation during cooling-off: small transfer (< ₦50k) allowed
    const smallCheck = payeesService.validatePayeeTransfer(payee.id, 20_000_00n, 'NGN');
    assert.equal(smallCheck.allowed, true);
    assert.equal(smallCheck.inCoolingOff, true);

    // High transfer (>= ₦50k) blocked during cooling-off
    const largeCheck = payeesService.validatePayeeTransfer(payee.id, 150_000_00n, 'NGN');
    assert.equal(largeCheck.allowed, false);
    assert.ok(largeCheck.reason?.includes('cooling-off'));

    // 5. Travel Rule payload generation with privacy masking
    const travelPayload = payeesService.generateTravelRulePayload(user, payee, 100_000_00n, 'NGN');
    assert.equal(travelPayload.originator.fullName, 'Aisha Bello');
    assert.ok(travelPayload.originator.nationalIdOrBvnMasked.startsWith('***-***-'));
    assert.equal(travelPayload.beneficiary.fullName, 'Fatima Mohammed');
  });
});
