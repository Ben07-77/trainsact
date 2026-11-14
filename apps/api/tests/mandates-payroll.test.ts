import './test-env.ts';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { resetTestDatabase, getDb } from '../src/db/kysely.ts';
import { createApiServer } from '../src/server.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { mandatesService } from '../src/modules/mandates/mandates.service.ts';
import { agentToolExecutor } from '../src/modules/agent/tools.ts';
import { sagaEngine } from '../src/modules/execution/saga.engine.ts';
import { generateDeviceKeyPair, signPlanWithDeviceKey } from '../../../packages/shared/src/crypto.ts';

describe('Recurring Mandates & Business Payroll Engine (Standing Orders & Batch Disbursals)', () => {
  let server: Server;
  let baseUrl: string;
  let employer: any;
  let employee1: any;
  let employee2: any;
  let employerKeyId: string;
  let employerKeys: any;

  beforeEach(async () => {
    await resetTestDatabase();
    employerKeys = generateDeviceKeyPair();

    // 1. Create Employer / Payer (Kolawole) funded with ₦500,000 NGN (50000000 minor)
    employer = await authService.createUser({
      email: 'kolawole.employer@example.com',
      phone: '+2348011119999',
      fullName: 'Kolawole Enterprises',
      username: 'kolawole_ceo',
      accountNumber: '3020009901',
      country: 'NG',
      pin: '1234'
    });
    const db = await getDb();
    await db.updateTable('users').set({ kyc_tier: 2 }).where('id', '=', employer.id).execute();
    employer = (await authService.getUserById(employer.id))!;
    const devKey = await authService.registerDeviceKey(employer.id, employerKeys.publicKey, 'Secure Enclave Alpha');
    employerKeyId = devKey.id;

    const employerAccount = await ledgerService.getUserAccount(employer.id, 'NGN');
    const sysTreasury = await ledgerService.getSystemAccount('TREASURY', 'NGN');
    await ledgerService.postTransaction({
      idempotencyKey: `fund_employer_${Date.now()}`,
      reference: 'FUND-EMPLOYER',
      description: 'Treasury capitalisation for employer',
      entries: [
        {
          accountId: sysTreasury.id,
          entryType: 'CREDIT',
          amountMinor: 50_000_000n, // ₦500,000.00
          currency: 'NGN',
          description: 'Treasury disbursement'
        },
        {
          accountId: employerAccount.id,
          entryType: 'DEBIT',
          amountMinor: 50_000_000n,
          currency: 'NGN',
          description: 'Employer operational funding'
        }
      ]
    });

    // 2. Create Employee 1 (Amaka) with @username: amaka_dev, account number: 3020009902
    employee1 = await authService.createUser({
      email: 'amaka.dev@example.com',
      phone: '+2348022221111',
      fullName: 'Amaka Developer',
      username: 'amaka_dev',
      accountNumber: '3020009902',
      country: 'NG',
      pin: '2345'
    });

    // 3. Create Employee 2 (Kwame) with @username: kwame_ops, account number: 3020009903
    employee2 = await authService.createUser({
      email: 'kwame.ops@example.com',
      phone: '+2348033332222',
      fullName: 'Kwame Operations',
      username: 'kwame_ops',
      accountNumber: '3020009903',
      country: 'NG',
      pin: '3456'
    });

    // 4. Start API Server
    server = createApiServer();
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('Test 1: Creates recurring mandate by @username and by 10-digit account number', async () => {
    // Mandate 1: By @username
    const mandate1 = await mandatesService.createMandate({
      userId: employer.id,
      beneficiaryIdentifier: '@amaka_dev',
      currency: 'NGN',
      amountMinor: 2_500_000n, // ₦25,000.00
      purpose: 'Monthly retainer - Dev',
      frequency: 'MONTHLY'
    });

    assert.equal(mandate1.userId, employer.id);
    assert.equal(mandate1.beneficiaryUserId, employee1.id);
    assert.equal(mandate1.beneficiaryIdentifier, '@amaka_dev');
    assert.equal(mandate1.amountMinor, 2_500_000n);
    assert.equal(mandate1.frequency, 'MONTHLY');
    assert.equal(mandate1.status, 'ACTIVE');
    assert.equal(mandate1.totalExecuted, 0);

    // Mandate 2: By 10-digit account number
    const mandate2 = await mandatesService.createMandate({
      userId: employer.id,
      beneficiaryIdentifier: '3020009903',
      currency: 'NGN',
      amountMinor: 1_000_000n, // ₦10,000.00
      purpose: 'Weekly stipend - Ops',
      frequency: 'WEEKLY',
      maxExecutions: 4
    });

    assert.equal(mandate2.userId, employer.id);
    assert.equal(mandate2.beneficiaryUserId, employee2.id);
    assert.equal(mandate2.amountMinor, 1_000_000n);
    assert.equal(mandate2.frequency, 'WEEKLY');
    assert.equal(mandate2.maxExecutions, 4);
    assert.equal(mandate2.status, 'ACTIVE');

    const list = await mandatesService.getUserMandates(employer.id);
    assert.equal(list.created.length, 2);
  });

  test('Test 2: Executes due mandate cycle via double-entry ledger settlement', async () => {
    const mandate = await mandatesService.createMandate({
      userId: employer.id,
      beneficiaryIdentifier: '@amaka_dev',
      currency: 'NGN',
      amountMinor: 5_000_000n, // ₦50,000.00
      purpose: 'Consulting retainer',
      frequency: 'MONTHLY',
      maxExecutions: 2
    });

    const employerBalBefore = (await ledgerService.getUserBalances(employer.id)).find((b) => b.currency === 'NGN');
    const employeeBalBefore = (await ledgerService.getUserBalances(employee1.id)).find((b) => b.currency === 'NGN');
    assert.equal(employerBalBefore?.balanceMinor, 50_000_000n);
    assert.equal(employeeBalBefore?.balanceMinor ?? 0n, 0n);

    // Execute Cycle 1
    const cycle1 = await mandatesService.executeMandateCycle(mandate.id);
    assert.equal(cycle1.success, true);
    assert.ok(cycle1.txId);

    const employerBal1 = (await ledgerService.getUserBalances(employer.id)).find((b) => b.currency === 'NGN');
    const employeeBal1 = (await ledgerService.getUserBalances(employee1.id)).find((b) => b.currency === 'NGN');
    assert.equal(employerBal1?.balanceMinor, 45_000_000n);
    assert.equal(employeeBal1?.balanceMinor, 5_000_000n);

    // Check mandate state updated
    const userMandates = await mandatesService.getUserMandates(employer.id);
    const updatedMandate1 = userMandates.created.find((m) => m.id === mandate.id)!;
    assert.equal(updatedMandate1.totalExecuted, 1);
    assert.equal(updatedMandate1.status, 'ACTIVE');
    assert.ok(updatedMandate1.lastExecutedAt);

    // Execute Cycle 2 (final cycle -> maxExecutions = 2)
    const cycle2 = await mandatesService.executeMandateCycle(mandate.id);
    assert.equal(cycle2.success, true);

    const employerBal2 = (await ledgerService.getUserBalances(employer.id)).find((b) => b.currency === 'NGN');
    const employeeBal2 = (await ledgerService.getUserBalances(employee1.id)).find((b) => b.currency === 'NGN');
    assert.equal(employerBal2?.balanceMinor, 40_000_000n);
    assert.equal(employeeBal2?.balanceMinor, 10_000_000n);

    const userMandatesAfter2 = await mandatesService.getUserMandates(employer.id);
    const completedMandate = userMandatesAfter2.created.find((m) => m.id === mandate.id)!;
    assert.equal(completedMandate.totalExecuted, 2);
    assert.equal(completedMandate.status, 'COMPLETED');
  });

  test('Test 3: Insufficient balance records error and leaves ledger intact', async () => {
    // Empty payer with ₦0 balance
    const brokeUser = await authService.createUser({
      email: 'broke.user@example.com',
      phone: '+2348099990000',
      fullName: 'Broke User',
      username: 'broke_user',
      accountNumber: '3020009999',
      country: 'NG',
      pin: '0000'
    });

    const mandate = await mandatesService.createMandate({
      userId: brokeUser.id,
      beneficiaryIdentifier: '@amaka_dev',
      currency: 'NGN',
      amountMinor: 5_000_000n, // ₦50,000.00
      purpose: 'Rent subsidy',
      frequency: 'MONTHLY'
    });

    const cycle = await mandatesService.executeMandateCycle(mandate.id);
    assert.equal(cycle.success, false);
    assert.ok(cycle.error);
    assert.match(cycle.error, /insufficient funds/i);

    const list = await mandatesService.getUserMandates(brokeUser.id);
    const m = list.created[0];
    assert.equal(m.status, 'ACTIVE'); // Stays active for retry
    assert.equal(m.totalExecuted, 0);
    assert.match(m.lastError || '', /insufficient funds/i);

    const employeeBal = (await ledgerService.getUserBalances(employee1.id)).find((b) => b.currency === 'NGN');
    assert.equal(employeeBal?.balanceMinor ?? 0n, 0n);
  });

  test('Test 4: Payer cancels recurring mandate and blocks subsequent cycles', async () => {
    const mandate = await mandatesService.createMandate({
      userId: employer.id,
      beneficiaryIdentifier: '@kwame_ops',
      currency: 'NGN',
      amountMinor: 3_000_000n,
      purpose: 'Utility stipend',
      frequency: 'MONTHLY'
    });

    // Payer cancels
    const cancelled = await mandatesService.cancelMandate(mandate.id, employer.id, 'Switching providers');
    assert.equal(cancelled.status, 'CANCELLED');
    assert.equal(cancelled.cancellationReason, 'Switching providers');
    assert.ok(cancelled.cancelledAt);

    // Attempting to execute returns false
    const cycle = await mandatesService.executeMandateCycle(mandate.id);
    assert.equal(cycle.success, false);
    assert.match(cycle.error || '', /Mandate is not ACTIVE/i);

    // Non-owner cannot cancel
    await assert.rejects(
      async () => mandatesService.cancelMandate(mandate.id, employee1.id, 'Unauthorized'),
      /Only the mandate owner can cancel/i
    );
  });

  test('Test 5: Creates multi-employee payroll batch with mixed identifiers', async () => {
    const batch = await mandatesService.createPayrollBatch({
      employerUserId: employer.id,
      title: 'November 2026 Core Engineering Disbursal',
      currency: 'NGN',
      items: [
        {
          employeeIdentifier: '@amaka_dev',
          amountMinor: 15_000_000n, // ₦150,000.00
          currency: 'NGN',
          designation: 'Senior Backend Engineer'
        },
        {
          employeeIdentifier: '3020009903', // Kwame via 10-digit account number
          amountMinor: 10_000_000n, // ₦100,000.00
          currency: 'NGN',
          designation: 'DevOps Lead'
        }
      ]
    });

    assert.equal(batch.employerUserId, employer.id);
    assert.equal(batch.title, 'November 2026 Core Engineering Disbursal');
    assert.equal(batch.employeeCount, 2);
    assert.equal(batch.totalAmountMinor, 25_000_000n); // ₦250,000.00
    assert.equal(batch.status, 'DRAFT');
    assert.equal(batch.items.length, 2);

    const item1 = batch.items.find((i) => i.employeeUserId === employee1.id)!;
    const item2 = batch.items.find((i) => i.employeeUserId === employee2.id)!;
    assert.equal(item1.amountMinor, 15_000_000n);
    assert.equal(item1.designation, 'Senior Backend Engineer');
    assert.equal(item2.amountMinor, 10_000_000n);
    assert.equal(item2.designation, 'DevOps Lead');
  });

  test('Test 6: Executes payroll batch via double-entry ledger with zero floating-point loss', async () => {
    const batch = await mandatesService.createPayrollBatch({
      employerUserId: employer.id,
      title: 'Mid-Month Bonus Batch',
      currency: 'NGN',
      items: [
        {
          employeeIdentifier: '@amaka_dev',
          amountMinor: 8_000_000n, // ₦80,000.00
          currency: 'NGN',
          designation: 'Performance Bonus'
        },
        {
          employeeIdentifier: '3020009903',
          amountMinor: 12_000_000n, // ₦120,000.00
          currency: 'NGN',
          designation: 'Sprint Reward'
        }
      ]
    });

    const execution = await mandatesService.executePayrollBatch(batch.id);
    assert.equal(execution.successfulDisbursements, 2);
    assert.equal(execution.failedDisbursements, 0);
    assert.equal(execution.batch.status, 'COMPLETED');

    // Verify Employer deducted: ₦500,000 - ₦200,000 = ₦300,000
    const employerBal = (await ledgerService.getUserBalances(employer.id)).find((b) => b.currency === 'NGN');
    assert.equal(employerBal?.balanceMinor, 30_000_000n);

    // Verify Employee 1 credited ₦80,000
    const emp1Bal = (await ledgerService.getUserBalances(employee1.id)).find((b) => b.currency === 'NGN');
    assert.equal(emp1Bal?.balanceMinor, 8_000_000n);

    // Verify Employee 2 credited ₦120,000
    const emp2Bal = (await ledgerService.getUserBalances(employee2.id)).find((b) => b.currency === 'NGN');
    assert.equal(emp2Bal?.balanceMinor, 12_000_000n);

    // Double-entry ledger audit
    const employerTxs = await ledgerService.getUserTransactions(employer.id);
    assert.ok(employerTxs.length >= 3); // Initial funding + 2 debits
  });

  test('Test 7: Agent tools draft mandate and payroll plans and execute via saga engine', async () => {
    // 7A: Draft mandate plan via AI agent tool
    const mandatePlanResult = await agentToolExecutor.executeTool('draft_mandate_plan', {
      userId: employer.id,
      beneficiaryIdentifier: '@amaka_dev',
      amountMinor: '2000000',
      currency: 'NGN',
      frequency: 'MONTHLY',
      purpose: 'Monthly equipment allowance'
    });
    assert.ok(mandatePlanResult.planId);
    assert.equal(mandatePlanResult.actionPlan.intent, 'CREATE_MANDATE');
    assert.equal(mandatePlanResult.actionPlan.steps[0].type, 'SETUP_MANDATE');

    // Device key signature & Saga execution via HTTP /api/action-plans/confirm
    const sig1 = signPlanWithDeviceKey(mandatePlanResult.planHash, employerKeys.privateKey);
    const confirmRes1 = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: employer.id,
        planId: mandatePlanResult.planId,
        pin: '1234',
        clientAuth: {
          planId: mandatePlanResult.planId,
          planHash: mandatePlanResult.planHash,
          deviceKeyId: employerKeyId,
          clientSignature: sig1
        },
        idempotencyKey: `saga_mandate_${Date.now()}`
      })
    });
    assert.equal(confirmRes1.status, 200);
    const confirmData1 = await confirmRes1.json();
    assert.equal(confirmData1.success, true);
    assert.equal(confirmData1.saga?.status, 'COMPLETED');

    // 7B: Draft payroll plan via AI agent tool
    const payrollPlanResult = await agentToolExecutor.executeTool('draft_payroll_plan', {
      employerUserId: employer.id,
      title: 'Agent Automated Weekly Payout',
      currency: 'NGN',
      disbursements: [
        {
          employeeIdentifier: '3020009903',
          amountMinor: '5000000',
          designation: 'Infrastructure Engineer'
        }
      ]
    });
    assert.ok(payrollPlanResult.planId);
    assert.equal(payrollPlanResult.actionPlan.intent, 'EXECUTE_PAYROLL_BATCH');
    assert.equal(payrollPlanResult.actionPlan.steps[0].type, 'DISBURSE_PAYROLL');

    const sig2 = signPlanWithDeviceKey(payrollPlanResult.planHash, employerKeys.privateKey);
    const confirmRes2 = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: employer.id,
        planId: payrollPlanResult.planId,
        pin: '1234',
        clientAuth: {
          planId: payrollPlanResult.planId,
          planHash: payrollPlanResult.planHash,
          deviceKeyId: employerKeyId,
          clientSignature: sig2
        },
        idempotencyKey: `saga_payroll_${Date.now()}`
      })
    });
    assert.equal(confirmRes2.status, 200);
    const confirmData2 = await confirmRes2.json();
    assert.equal(confirmData2.success, true);
    assert.equal(confirmData2.saga?.status, 'COMPLETED');
    assert.ok(confirmData2.saga?.id);
  });

  test('Test 8: HTTP REST Endpoints for Mandates and Payroll Batches', async () => {
    // 8A. POST /api/mandates/create with PIN validation
    const createMandateRes = await fetch(`${baseUrl}/api/mandates/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: employer.id,
        beneficiaryIdentifier: '@kwame_ops',
        currency: 'NGN',
        amountMinor: 1_500_000,
        purpose: 'Weekly cloud infrastructure stipend',
        frequency: 'WEEKLY',
        pin: '1234'
      })
    });
    assert.equal(createMandateRes.status, 201);
    const createMandateData = await createMandateRes.json();
    assert.equal(createMandateData.success, true);
    assert.ok(createMandateData.mandate.id);
    const createdMandateId = createMandateData.mandate.id;

    // 8B. GET /api/mandates?userId=...
    const getMandatesRes = await fetch(`${baseUrl}/api/mandates?userId=${employer.id}`);
    assert.equal(getMandatesRes.status, 200);
    const mandatesData = await getMandatesRes.json();
    assert.equal(mandatesData.success, true);
    assert.ok(mandatesData.created.some((m: any) => m.id === createdMandateId));

    // 8C. POST /api/mandates/cancel
    const cancelRes = await fetch(`${baseUrl}/api/mandates/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mandateId: createdMandateId,
        userId: employer.id,
        reason: 'Restructuring stipends'
      })
    });
    assert.equal(cancelRes.status, 200);
    const cancelData = await cancelRes.json();
    assert.equal(cancelData.mandate.status, 'CANCELLED');

    // 8D. POST /api/payroll/create
    const createPayrollRes = await fetch(`${baseUrl}/api/payroll/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        employerUserId: employer.id,
        title: 'Executive End-of-Month Payroll',
        currency: 'NGN',
        items: [
          {
            employeeIdentifier: '@amaka_dev',
            amountMinor: 20_000_000,
            designation: 'Lead Architect'
          }
        ],
        pin: '1234'
      })
    });
    assert.equal(createPayrollRes.status, 201);
    const payrollData = await createPayrollRes.json();
    assert.equal(payrollData.success, true);
    const createdBatchId = payrollData.batch.id;

    // 8E. GET /api/payroll/batches/detail?batchId=...
    const getBatchRes = await fetch(`${baseUrl}/api/payroll/batches/detail?batchId=${createdBatchId}`);
    assert.equal(getBatchRes.status, 200);
    const detailData = await getBatchRes.json();
    assert.equal(detailData.batch.id, createdBatchId);
    assert.equal(detailData.batch.status, 'DRAFT');

    // 8F. POST /api/payroll/execute
    const executeBatchRes = await fetch(`${baseUrl}/api/payroll/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        batchId: createdBatchId,
        employerUserId: employer.id,
        pin: '1234'
      })
    });
    assert.equal(executeBatchRes.status, 200);
    const executeData = await executeBatchRes.json();
    assert.equal(executeData.success, true);
    assert.equal(executeData.batch.status, 'COMPLETED');
    assert.equal(executeData.successfulDisbursements, 1);
  });
});
