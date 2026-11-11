import './test-env.ts';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { getDb } from '../src/db/kysely.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { actionPlanService } from '../src/modules/action-plan/action-plan.service.ts';
import { sagaEngine } from '../src/modules/execution/saga.engine.ts';
import { mockAsyncAdapter } from '../src/modules/providers/mock-async.adapter.ts';
import { webhookInboxService } from '../src/modules/providers/webhook-inbox.service.ts';
import { reconciliationService } from '../src/modules/ledger/reconciliation.service.ts';

async function setupFundedAsyncScenario(emailTag: string, initialNgnMinor = 300_000_00n) {
  const user = await authService.createUser({
    email: `${emailTag}@example.com`,
    phone: `+234801${String(Math.floor(Math.random() * 9000000 + 1000000))}`,
    fullName: `Async Tester ${emailTag}`,
    pin: '1234'
  });

  const userNgn = await ledgerService.getUserAccount(user.id, 'NGN');
  const settlementNgn = await ledgerService.getSystemAccount('SETTLEMENT', 'NGN');
  await ledgerService.postTransaction({
    idempotencyKey: `fund_ngn_${emailTag}`,
    reference: `DEP-${emailTag}`,
    description: 'Fund NGN test balance',
    entries: [
      { accountId: userNgn.id, entryType: 'DEBIT', amountMinor: initialNgnMinor, currency: 'NGN', description: 'Deposit' },
      { accountId: settlementNgn.id, entryType: 'CREDIT', amountMinor: initialNgnMinor, currency: 'NGN', description: 'Offset' }
    ]
  });

  const treasuryUsdc = await ledgerService.getSystemAccount('TREASURY', 'USDC');
  const settlementUsdc = await ledgerService.getSystemAccount('SETTLEMENT', 'USDC');
  await ledgerService.postTransaction({
    idempotencyKey: `fund_treasury_usdc_${emailTag}`,
    reference: `TRES-${emailTag}`,
    description: 'Fund USDC treasury reserve',
    entries: [
      { accountId: treasuryUsdc.id, entryType: 'DEBIT', amountMinor: 5_000_000n, currency: 'USDC', description: 'Reserve' },
      { accountId: settlementUsdc.id, entryType: 'CREDIT', amountMinor: 5_000_000n, currency: 'USDC', description: 'Offset' }
    ]
  });

  return { user, userNgn };
}

async function createAsyncConversionPlan(userId: string, ngnAmountMinor = 100_000_00n, usdcOutMinor = 65_00n) {
  return actionPlanService.createPlan({
    userId,
    intent: 'BUY_CRYPTO',
    title: 'Async Convert NGN to USDC',
    summary: 'Async route via MockAsyncProvider',
    fromCurrency: 'NGN',
    fromAmountMinor: ngnAmountMinor,
    toCurrency: 'USDC',
    toAmountEstimatedMinor: usdcOutMinor,
    totalFeeMinor: 250_00n,
    feeCurrency: 'NGN',
    effectiveRateDisplay: '1 USD = ₦1,520.00',
    estimatedSettlementSeconds: 30,
    steps: [
      {
        stepNumber: 1,
        title: 'Hold NGN',
        description: 'Escrow hold',
        type: 'HOLD_FUNDS',
        fromCurrency: 'NGN',
        fromAmountMinor: ngnAmountMinor,
        providerId: 'internal-ledger',
        estimatedDurationSeconds: 1
      },
      {
        stepNumber: 2,
        title: 'Dispatch via MockAsyncProvider',
        description: 'External async rail',
        type: 'EXECUTE_CONVERSION',
        fromCurrency: 'NGN',
        fromAmountMinor: ngnAmountMinor,
        toCurrency: 'USDC',
        toAmountMinor: usdcOutMinor,
        providerId: 'mock-async-rail',
        estimatedDurationSeconds: 30
      },
      {
        stepNumber: 3,
        title: 'Settle USDC',
        description: 'Credit USDC balance',
        type: 'TRANSFER_SETTLE',
        fromCurrency: 'USDC',
        fromAmountMinor: usdcOutMinor,
        providerId: 'internal-ledger',
        estimatedDurationSeconds: 1
      }
    ],
    risks: []
  });
}

describe('Task 4: Async Provider Resilience, Webhooks, Suspense Clearing & Reconciliation (PostgreSQL)', () => {
  beforeEach(async () => {
    await db.clear();
    mockAsyncAdapter.reset();
  });

  test('MockAsyncProvider handles duplicate and out-of-order webhooks without double-counting or corrupting ledger', async () => {
    const { user, userNgn } = await setupFundedAsyncScenario('dup_ooo');
    const plan = await createAsyncConversionPlan(user.id, 100_000_00n, 65_00n);

    const saga = await sagaEngine.executePlan(plan, 'ik_dup_ooo_1');
    assert.equal(saga.status, 'WAITING_EXTERNAL_EVENT');
    const ref = saga.waitingForEventRef!;
    assert.ok(ref.startsWith('async_tx_'));

    const dispatch = async (pRef: string, st: any, pl: Record<string, unknown>) => {
      await sagaEngine.resumeSagaByProviderRef(pRef, st, pl);
    };

    // Out-of-order: COMPLETED arrives BEFORE PROCESSING
    const completedWh = mockAsyncAdapter.createSignedWebhook(ref, 'COMPLETED', {
      providerEventId: 'evt_ooo_complete_1'
    });
    const resComplete = await webhookInboxService.ingestWebhook(
      'mock-async-rail',
      completedWh.rawBody,
      completedWh.signature,
      completedWh.event.providerEventId,
      completedWh.event.eventType,
      completedWh.event.payload,
      { dispatchHandler: dispatch }
    );
    assert.equal(resComplete.accepted, true);
    assert.equal(resComplete.duplicate, false);

    // Duplicate exact COMPLETED delivery (same providerEventId)
    const resDup = await webhookInboxService.ingestWebhook(
      'mock-async-rail',
      completedWh.rawBody,
      completedWh.signature,
      completedWh.event.providerEventId,
      completedWh.event.eventType,
      completedWh.event.payload,
      { dispatchHandler: dispatch }
    );
    assert.equal(resDup.duplicate, true);

    // Late out-of-order PROCESSING arrival after COMPLETED (distinct providerEventId)
    const lateProcessingWh = mockAsyncAdapter.createSignedWebhook(ref, 'PROCESSING', {
      providerEventId: 'evt_ooo_processing_late'
    });
    const resLateProc = await webhookInboxService.ingestWebhook(
      'mock-async-rail',
      lateProcessingWh.rawBody,
      lateProcessingWh.signature,
      lateProcessingWh.event.providerEventId,
      lateProcessingWh.event.eventType,
      lateProcessingWh.event.payload,
      { dispatchHandler: dispatch }
    );
    assert.equal(resLateProc.accepted, true);

    // Conflicting late FAILED webhook after COMPLETED -> logged as dead-letter conflict, does NOT double-credit user
    const lateConflictWh = mockAsyncAdapter.createSignedWebhook(ref, 'FAILED', {
      providerEventId: 'evt_ooo_conflict_fail',
      reason: 'Late partner reversal notice'
    });
    await webhookInboxService.ingestWebhook(
      'mock-async-rail',
      lateConflictWh.rawBody,
      lateConflictWh.signature,
      lateConflictWh.event.providerEventId,
      lateConflictWh.event.eventType,
      lateConflictWh.event.payload,
      { dispatchHandler: dispatch }
    );

    const userUsdc = await ledgerService.getUserAccount(user.id, 'USDC');
    const clearingNgn = await ledgerService.getSystemAccount('CLEARING', 'NGN');
    const suspenseNgn = await ledgerService.getSystemAccount('SUSPENSE', 'NGN');

    assert.equal((await ledgerService.getAccountBalance(userNgn.id)).balanceMinor, 200_000_00n);
    assert.equal((await ledgerService.getAccountBalance(userUsdc.id)).balanceMinor, 65_00n);
    assert.equal((await ledgerService.getAccountBalance(clearingNgn.id)).balanceMinor, 0n);
    assert.equal((await ledgerService.getAccountBalance(suspenseNgn.id)).balanceMinor, 0n);

    const conflicts = await webhookInboxService.getDeadLetters('OPEN');
    assert.equal(conflicts.length, 1);
    assert.equal(conflicts[0].sourceType, 'LATE_WEBHOOK_CONFLICT');

    const audit = await ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });

  test('REQUIRES_REVIEW holds funds safely in CLEARING without settling or refunding until resolution', async () => {
    const { user } = await setupFundedAsyncScenario('review_flow');
    mockAsyncAdapter.configure({ scenarioMode: 'IMMEDIATE_REVIEW' });

    const plan = await createAsyncConversionPlan(user.id, 80_000_00n, 52_00n);
    const saga = await sagaEngine.executePlan(plan, 'ik_review_1');
    assert.equal(saga.status, 'REQUIRES_REVIEW');

    const ref = saga.waitingForEventRef!;
    const clearingNgn = await ledgerService.getSystemAccount('CLEARING', 'NGN');
    const userUsdc = await ledgerService.getUserAccount(user.id, 'USDC');

    assert.equal((await ledgerService.getAccountBalance(clearingNgn.id)).balanceMinor, 80_000_00n);
    assert.equal((await ledgerService.getAccountBalance(userUsdc.id)).balanceMinor, 0n);

    // Out-of-order PROCESSING event must not downgrade REQUIRES_REVIEW
    const procRes = await sagaEngine.resumeSagaByProviderRef(ref, 'PROCESSING');
    assert.equal(procRes?.status, 'REQUIRES_REVIEW');

    // Manual/partner approval arrives as COMPLETED
    const finalRes = await sagaEngine.resumeSagaByProviderRef(ref, 'COMPLETED');
    assert.equal(finalRes?.status, 'COMPLETED');
    assert.equal((await ledgerService.getAccountBalance(clearingNgn.id)).balanceMinor, 0n);
    assert.equal((await ledgerService.getAccountBalance(userUsdc.id)).balanceMinor, 52_00n);

    const audit = await ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });

  test('Timeout moves funds CLEARING -> SUSPENSE + dead-letter; late-success settles cleanly from SUSPENSE without double-counting', async () => {
    const { user, userNgn } = await setupFundedAsyncScenario('timeout_late_success');
    mockAsyncAdapter.configure({ scenarioMode: 'TIMEOUT_STUCK' });

    const plan = await createAsyncConversionPlan(user.id, 100_000_00n, 65_00n);
    const initialSaga = await sagaEngine.executePlan(plan, 'ik_timeout_succ_1', { timeoutMs: 1000 });
    assert.equal(initialSaga.status, 'WAITING_EXTERNAL_EVENT');

    const clearingNgn = await ledgerService.getSystemAccount('CLEARING', 'NGN');
    const suspenseNgn = await ledgerService.getSystemAccount('SUSPENSE', 'NGN');
    const userUsdc = await ledgerService.getUserAccount(user.id, 'USDC');

    assert.equal((await ledgerService.getAccountBalance(clearingNgn.id)).balanceMinor, 100_000_00n);
    assert.equal((await ledgerService.getAccountBalance(suspenseNgn.id)).balanceMinor, 0n);

    // Advance past timeout -> DEAD_LETTER + funds moved CLEARING -> SUSPENSE
    const afterTimeoutIso = new Date(Date.now() + 60_000).toISOString();
    const sweep = await sagaEngine.expireTimedOutSagas(afterTimeoutIso);
    assert.equal(sweep.expiredCount, 1);
    assert.deepEqual(sweep.sagaIds, [initialSaga.id]);

    assert.equal((await ledgerService.getAccountBalance(clearingNgn.id)).balanceMinor, 0n);
    assert.equal((await ledgerService.getAccountBalance(suspenseNgn.id)).balanceMinor, 100_000_00n);
    assert.equal((await ledgerService.getAccountBalance(userNgn.id)).balanceMinor, 200_000_00n);
    assert.equal((await ledgerService.getAccountBalance(userUsdc.id)).balanceMinor, 0n);

    // Daily reconciliation MUST flag open SUSPENSE_HOLD + dead letter WITHOUT auto-fixing
    const reconBefore = await reconciliationService.runDailyReconciliation('mock-async-rail', []);
    assert.equal(reconBefore.reconciled, false);
    assert.ok(reconBefore.discrepancies.some((d) => d.type === 'SUSPENSE_HOLD'));
    assert.equal(reconBefore.openDeadLettersCount, 1);
    assert.equal((await ledgerService.getAccountBalance(suspenseNgn.id)).balanceMinor, 100_000_00n);

    // Late COMPLETED webhook arrives via inbox -> settles SUSPENSE -> SETTLEMENT + credits user USDC once
    const ref = initialSaga.waitingForEventRef!;
    const lateWh = mockAsyncAdapter.createSignedWebhook(ref, 'COMPLETED', {
      providerEventId: 'evt_late_succ_1'
    });
    await webhookInboxService.ingestWebhook(
      'mock-async-rail',
      lateWh.rawBody,
      lateWh.signature,
      lateWh.event.providerEventId,
      lateWh.event.eventType,
      lateWh.event.payload,
      {
        dispatchHandler: async (pRef, st, pl) => {
          await sagaEngine.resumeSagaByProviderRef(pRef, st, pl);
        }
      }
    );

    assert.equal((await ledgerService.getAccountBalance(suspenseNgn.id)).balanceMinor, 0n);
    assert.equal((await ledgerService.getAccountBalance(userUsdc.id)).balanceMinor, 65_00n);
    assert.equal((await ledgerService.getAccountBalance(userNgn.id)).balanceMinor, 200_000_00n);

    const openDeadLetters = await webhookInboxService.getDeadLetters('OPEN');
    assert.equal(openDeadLetters.length, 0);
    const resolvedDeadLetters = await webhookInboxService.getDeadLetters('RESOLVED_COMPLETED');
    assert.equal(resolvedDeadLetters.length, 1);

    const audit = await ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });

  test('Timeout -> SUSPENSE followed by late-failure webhook refunds user cleanly from SUSPENSE', async () => {
    const { user, userNgn } = await setupFundedAsyncScenario('timeout_late_fail', 250_000_00n);
    mockAsyncAdapter.configure({ scenarioMode: 'TIMEOUT_STUCK' });

    const plan = await createAsyncConversionPlan(user.id, 90_000_00n, 58_00n);
    const initialSaga = await sagaEngine.executePlan(plan, 'ik_timeout_fail_1', { timeoutMs: 500 });
    const ref = initialSaga.waitingForEventRef!;

    const sweep = await sagaEngine.expireTimedOutSagas(new Date(Date.now() + 60_000).toISOString());
    assert.equal(sweep.expiredCount, 1);

    const suspenseNgn = await ledgerService.getSystemAccount('SUSPENSE', 'NGN');
    assert.equal((await ledgerService.getAccountBalance(suspenseNgn.id)).balanceMinor, 90_000_00n);
    assert.equal((await ledgerService.getAccountBalance(userNgn.id)).balanceMinor, 160_000_00n);

    // Late FAILED webhook arrives -> refunds 90,000 NGN back from SUSPENSE to user
    const lateFailWh = mockAsyncAdapter.createSignedWebhook(ref, 'FAILED', {
      providerEventId: 'evt_late_fail_1',
      reason: 'Beneficiary bank rejected late payout'
    });
    await webhookInboxService.ingestWebhook(
      'mock-async-rail',
      lateFailWh.rawBody,
      lateFailWh.signature,
      lateFailWh.event.providerEventId,
      lateFailWh.event.eventType,
      lateFailWh.event.payload,
      {
        dispatchHandler: async (pRef, st, pl) => {
          await sagaEngine.resumeSagaByProviderRef(pRef, st, pl);
        }
      }
    );

    assert.equal((await ledgerService.getAccountBalance(suspenseNgn.id)).balanceMinor, 0n);
    assert.equal((await ledgerService.getAccountBalance(userNgn.id)).balanceMinor, 250_000_00n);

    const refundedDlq = await webhookInboxService.getDeadLetters('RESOLVED_REFUNDED');
    assert.equal(refundedDlq.length, 1);

    const audit = await ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });

  test('Webhook Inbox retries transient failures with exponential backoff and moves exhausted events to dead-letter', async () => {
    const { user } = await setupFundedAsyncScenario('retry_backoff');
    const plan = await createAsyncConversionPlan(user.id, 50_000_00n, 32_00n);
    const saga = await sagaEngine.executePlan(plan, 'ik_retry_1');
    const ref = saga.waitingForEventRef!;

    // 1. Invalid signature must be rejected without entering inbox
    const badWh = mockAsyncAdapter.createSignedWebhook(ref, 'COMPLETED', {
      providerEventId: 'evt_bad_sig'
    });
    const badRes = await webhookInboxService.ingestWebhook(
      'mock-async-rail',
      badWh.rawBody,
      '00'.repeat(32),
      badWh.event.providerEventId,
      badWh.event.eventType,
      badWh.event.payload
    );
    assert.equal(badRes.accepted, false);
    assert.equal(await webhookInboxService.getEventByProviderEventId('evt_bad_sig'), undefined);

    // 2. Fail twice then succeed on 3rd attempt via exponential backoff
    mockAsyncAdapter.configure({ transientWebhookFailuresRemaining: 2 });
    const retryWh = mockAsyncAdapter.createSignedWebhook(ref, 'COMPLETED', {
      providerEventId: 'evt_retry_success'
    });

    const t0 = 1_794_320_000_000;
    const t0Iso = new Date(t0).toISOString();
    const dispatch = async (pRef: string, st: any, pl: Record<string, unknown>) => {
      await sagaEngine.resumeSagaByProviderRef(pRef, st, pl);
    };

    const firstAttempt = await webhookInboxService.ingestWebhook(
      'mock-async-rail',
      retryWh.rawBody,
      retryWh.signature,
      retryWh.event.providerEventId,
      retryWh.event.eventType,
      retryWh.event.payload,
      { baseBackoffMs: 1000, nowIso: t0Iso, dispatchHandler: dispatch }
    );
    assert.equal(firstAttempt.retryScheduled, true);

    // Raw payload stored in Postgres
    const kysely = await getDb();
    const rawRow = await kysely
      .selectFrom('webhook_inbox')
      .select(['raw_body', 'attempts', 'next_retry_at', 'status'])
      .where('id', '=', firstAttempt.eventId!)
      .executeTakeFirstOrThrow();
    assert.equal(rawRow.raw_body, retryWh.rawBody);
    assert.equal(rawRow.attempts, 1);
    assert.equal(rawRow.status, 'RETRY_SCHEDULED');
    assert.equal(new Date(rawRow.next_retry_at!).getTime(), t0 + 1000);

    // Before backoff expires -> 0 retries run
    const tooEarly = await webhookInboxService.processRetriesWithBackoff(new Date(t0 + 500).toISOString(), {
      baseBackoffMs: 1000,
      dispatchHandler: dispatch
    });
    assert.equal(tooEarly.attempted, 0);

    // Attempt 2 at t0 + 1000 -> fails again, backoff doubles to 2000ms (t0 + 3000)
    const secondRun = await webhookInboxService.processRetriesWithBackoff(new Date(t0 + 1000).toISOString(), {
      baseBackoffMs: 1000,
      dispatchHandler: dispatch
    });
    assert.equal(secondRun.attempted, 1);
    assert.equal(secondRun.rescheduled, 1);

    const rowAfter2 = await kysely
      .selectFrom('webhook_inbox')
      .select(['attempts', 'next_retry_at'])
      .where('id', '=', firstAttempt.eventId!)
      .executeTakeFirstOrThrow();
    assert.equal(rowAfter2.attempts, 2);
    assert.equal(new Date(rowAfter2.next_retry_at!).getTime(), t0 + 3000);

    // Attempt 3 at t0 + 3000 -> succeeds and settles saga!
    const thirdRun = await webhookInboxService.processRetriesWithBackoff(new Date(t0 + 3000).toISOString(), {
      baseBackoffMs: 1000,
      dispatchHandler: dispatch
    });
    assert.equal(thirdRun.processed, 1);
    const userUsdc = await ledgerService.getUserAccount(user.id, 'USDC');
    assert.equal((await ledgerService.getAccountBalance(userUsdc.id)).balanceMinor, 32_00n);

    // 3. Exhausted webhook moves to DEAD_LETTER after maxAttempts=2
    mockAsyncAdapter.configure({ transientWebhookFailuresRemaining: 10 });
    const deadWh = mockAsyncAdapter.createSignedWebhook(ref, 'PROCESSING', {
      providerEventId: 'evt_exhausted'
    });
    const dead1 = await webhookInboxService.ingestWebhook(
      'mock-async-rail',
      deadWh.rawBody,
      deadWh.signature,
      deadWh.event.providerEventId,
      deadWh.event.eventType,
      deadWh.event.payload,
      { maxAttempts: 2, baseBackoffMs: 100, nowIso: t0Iso }
    );
    assert.equal(dead1.retryScheduled, true);

    const dead2 = await webhookInboxService.processRetriesWithBackoff(new Date(t0 + 200).toISOString(), {
      baseBackoffMs: 100
    });
    assert.equal(dead2.deadLettered, 1);
    const storedExhausted = await webhookInboxService.getEventById(dead1.eventId!);
    assert.equal(storedExhausted?.status, 'DEAD_LETTER');
    const dlq = await webhookInboxService.getDeadLetters('OPEN');
    assert.ok(dlq.some((d) => d.sourceType === 'WEBHOOK_EXHAUSTED'));
  });

  test('Daily Reconciliation compares MockAsyncProvider statements, detects breaks without auto-fixing', async () => {
    const { user } = await setupFundedAsyncScenario('recon_breaks');
    const plan = await createAsyncConversionPlan(user.id, 100_000_00n, 65_00n);
    const saga = await sagaEngine.executePlan(plan, 'ik_recon_1');
    const ref = saga.waitingForEventRef!;
    await sagaEngine.resumeSagaByProviderRef(ref, 'COMPLETED');

    const userUsdc = await ledgerService.getUserAccount(user.id, 'USDC');
    const balBefore = (await ledgerService.getAccountBalance(userUsdc.id)).balanceMinor;

    // Statement has amount mismatch + unknown external tx
    const report = await reconciliationService.runDailyReconciliation('mock-async-rail', [
      {
        providerRef: ref,
        amountMinor: 99_500_00n, // disagrees with 100,000.00 NGN
        currency: 'NGN',
        status: 'COMPLETED',
        timestamp: new Date().toISOString()
      },
      {
        providerRef: 'async_tx_unknown_999',
        amountMinor: 10_000_00n,
        currency: 'NGN',
        status: 'COMPLETED',
        timestamp: new Date().toISOString()
      }
    ]);

    assert.equal(report.reconciled, false);
    assert.ok(report.discrepancies.some((d) => d.type === 'AMOUNT_MISMATCH' && d.providerRef === ref));
    assert.ok(report.discrepancies.some((d) => d.type === 'MISSING_IN_LEDGER'));

    // Balance untouched (no auto-fixing!)
    assert.equal((await ledgerService.getAccountBalance(userUsdc.id)).balanceMinor, balBefore);
  });
});
