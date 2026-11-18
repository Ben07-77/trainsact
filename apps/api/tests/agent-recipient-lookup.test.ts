import './test-env.ts';
import test, { describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase, closeDatabase } from '../src/db/kysely.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { agentToolExecutor, AGENT_TOOLS_DEFINITIONS } from '../src/modules/agent/tools.ts';
import { agentService } from '../src/modules/agent/agent.service.ts';
import type { User, CurrencyCode } from '../../../../packages/shared/src/types/index.ts';

describe('AI Agent Recipient Verification & Conversational Payroll Assistant (PostgreSQL)', () => {
  let senderUser: User;
  let ogumekpoUser: User;
  let amakaUser: User;

  before(async () => {
    await initDatabase();

    // 1. Create Sender (Employer) with ₦1,000,000 balance
    senderUser = await authService.createUser({
      email: 'test_sender@trainsact.com',
      phone: '+2348011112222',
      fullName: 'Sender Employer',
      username: 'sender_corp',
      accountNumber: '3020009001',
      pin: '1234',
      country: 'NG'
    });
    const senderNgn = await ledgerService.getUserAccount(senderUser.id, 'NGN');
    const reserveNgn = await ledgerService.getSystemAccount('SETTLEMENT', 'NGN');
    await ledgerService.postTransaction({
      idempotencyKey: `fund_sender_${Date.now()}`,
      reference: 'FUND-SENDER',
      description: 'Funding Sender Balance',
      entries: [
        {
          accountId: senderNgn.id,
          entryType: 'DEBIT',
          amountMinor: 100_000_000n, // ₦1,000,000
          currency: 'NGN',
          description: 'Funding Sender'
        },
        {
          accountId: reserveNgn.id,
          entryType: 'CREDIT',
          amountMinor: 100_000_000n,
          currency: 'NGN',
          description: 'Settlement offset'
        }
      ]
    });

    // 2. Create Odumodu Ogumekpo
    ogumekpoUser = await authService.createUser({
      email: 'test_ogumekpo@trainsact.com',
      phone: '+2348055667788',
      fullName: 'Odumodu Ogumekpo',
      username: 'ogumekpo',
      accountNumber: '3020001005',
      pin: '1234',
      country: 'NG'
    });

    // 3. Create Amaka Okafor
    amakaUser = await authService.createUser({
      email: 'test_amaka_staff@trainsact.com',
      phone: '+2348029876543',
      fullName: 'Amaka Okafor',
      username: 'amaka',
      accountNumber: '3020001002',
      pin: '1234',
      country: 'NG'
    });
  });

  after(async () => {
    await closeDatabase();
  });

  test('directory search resolves recipient by partial name, full name, @username, and account number without leaking secrets', async () => {
    // 1. Partial name "ogumekpo"
    const byPartialName = await authService.searchPublicDirectory('ogumekpo');
    assert.ok(byPartialName.length > 0);
    assert.equal(byPartialName[0].fullName, 'Odumodu Ogumekpo');
    assert.equal(byPartialName[0].username, 'ogumekpo');
    assert.equal(byPartialName[0].accountNumber, '3020001005');

    // 2. Full name "Odumodu Ogumekpo"
    const byFullName = await authService.searchPublicDirectory('Odumodu Ogumekpo');
    assert.ok(byFullName.length > 0);
    assert.equal(byFullName[0].fullName, 'Odumodu Ogumekpo');

    // 3. Handle "@ogumekpo"
    const byHandle = await authService.searchPublicDirectory('@ogumekpo');
    assert.ok(byHandle.length > 0);
    assert.equal(byHandle[0].id, ogumekpoUser.id);

    // 4. 10-digit account number "3020001005"
    const byAccount = await authService.searchPublicDirectory('3020001005');
    assert.ok(byAccount.length > 0);
    assert.equal(byAccount[0].id, ogumekpoUser.id);

    // 5. Zero secrets leaked
    const entry = byPartialName[0] as any;
    assert.equal(entry.pin_hash, undefined);
    assert.equal(entry.pin, undefined);
    assert.equal(entry.salt, undefined);
    assert.equal(entry.deviceKeys, undefined);
  });

  test('lookup_recipient tool returns verified details for existing users and not-found for unknown users', async () => {
    // 1. Existing user
    const res = await agentToolExecutor.executeTool('lookup_recipient', {
      query: 'odumodu ogumekpo'
    });
    assert.equal(res.found, true);
    assert.ok(res.matches.length >= 1);
    assert.equal(res.matches[0].fullName, 'Odumodu Ogumekpo');
    assert.equal(res.matches[0].username, '@ogumekpo');
    assert.equal(res.matches[0].accountNumber, '3020001005');
    assert.equal(res.matches[0].verified, true);

    // 2. Non-existent user
    const unknown = await agentToolExecutor.executeTool('lookup_recipient', {
      query: 'non_existent_ghost_user_99999'
    });
    assert.equal(unknown.found, false);
    assert.equal(unknown.matches.length, 0);
    assert.ok(unknown.message.includes('No user found'));
  });

  test('AI agent answers user asking "Can I send my friend Odumodu Ogumekpo some money?" by verifying account', async () => {
    const chat = await agentService.processUserMessage(
      senderUser.id,
      'Can I send my friend Odumodu Ogumekpo some money?'
    );

    assert.ok(chat.toolCallsExecuted.includes('lookup_recipient'));
    assert.ok(chat.message.includes('Recipient Account Verified'));
    assert.ok(chat.message.includes('Odumodu Ogumekpo'));
    assert.ok(chat.message.includes('@ogumekpo'));
    assert.ok(chat.message.includes('3020001005'));
    assert.ok(chat.message.includes('Yes, you can send them money!'));
  });

  test('AI agent answers user asking "Send ₦5,000 to Ogumekpo" by verifying recipient and creating Action Plan', async () => {
    const chat = await agentService.processUserMessage(
      senderUser.id,
      'Send ₦5,000 to Ogumekpo'
    );

    assert.ok(chat.toolCallsExecuted.includes('lookup_recipient'));
    assert.ok(chat.toolCallsExecuted.includes('create_action_plan'));
    assert.ok(chat.message.includes('Recipient Account Verified'));
    assert.ok(chat.message.includes('Odumodu Ogumekpo'));
    assert.ok(chat.actionPlan);
    assert.ok(chat.actionPlan.planId);
    assert.equal(chat.actionPlan.fromCurrency, 'NGN');
    assert.equal(chat.actionPlan.toCurrency, 'NGN');
    assert.equal(chat.actionPlan.status, 'PENDING');
  });

  test('draft_payroll_plan tool validates staff accounts, detects unknown handles, and checks balance funding', async () => {
    const payrollRes = await agentToolExecutor.executeTool('draft_payroll_plan', {
      employerUserId: senderUser.id,
      title: 'November 2026 Core Staff Disbursal',
      currency: 'NGN',
      disbursements: [
        { employeeIdentifier: '@amaka', amountMinor: '7500000', designation: 'Lead Engineer' }, // ₦75,000
        { employeeIdentifier: '3020001005', amountMinor: '5000000', designation: 'Operations Manager' }, // ₦50,000 (Ogumekpo)
        { employeeIdentifier: '@unknown_employee_xyz', amountMinor: '3000000', designation: 'Contractor' } // ₦30,000
      ]
    });

    assert.ok(payrollRes.planId);
    assert.equal(payrollRes.title, 'Disburse Payroll: November 2026 Core Staff Disbursal');
    assert.ok(payrollRes.validation);
    assert.equal(payrollRes.validation.verifiedCount, 2);
    assert.equal(payrollRes.validation.allEmployeesVerified, false);
    assert.ok(payrollRes.validation.unresolvedEmployees.includes('@unknown_employee_xyz'));
    assert.equal(payrollRes.validation.funded, true); // Sender has ₦1,000,000, needed ₦155,000
  });

  test('AI agent converses about payroll: checks employee directory, verifies balance, and returns staged Action Plan', async () => {
    const chat = await agentService.processUserMessage(
      senderUser.id,
      'Help me check and draft payroll for my team'
    );

    assert.ok(chat.toolCallsExecuted.includes('draft_payroll_plan'));
    assert.ok(chat.message.includes('Payroll Batch Verified & Drafted'));
    assert.ok(chat.message.includes('Amaka Okafor'));
    assert.ok(chat.message.includes('Odumodu Ogumekpo'));
    assert.ok(chat.message.includes('Funding Status'));
    assert.ok(chat.message.includes('Fully Funded ✅'));
    assert.ok(chat.actionPlan);
    assert.ok(chat.actionPlan.planId);
    assert.equal(chat.actionPlan.status, 'PENDING');
  });

  test('streaming streamUserMessage emits tool_started and text_delta with verified recipient details', async () => {
    const events: Array<{ event: string; data: any }> = [];

    await agentService.streamUserMessage(
      senderUser.id,
      'Can I send my friend Odumodu Ogumekpo some money?',
      [],
      (event, data) => {
        events.push({ event, data });
      }
    );

    assert.ok(events.some((e) => e.event === 'tool_started' && e.data.tool === 'lookup_recipient'));
    assert.ok(events.some((e) => e.event === 'text_delta' && e.data.delta.includes('Odumodu Ogumekpo')));
    assert.ok(events.some((e) => e.event === 'done'));
  });
});
