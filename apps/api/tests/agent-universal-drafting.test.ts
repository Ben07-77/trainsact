import './test-env.ts';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { initDatabase, closeDatabase, resetTestDatabase } from '../src/db/kysely.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { agentService } from '../src/modules/agent/agent.service.ts';
import { agentToolExecutor } from '../src/modules/agent/tools.ts';
import { unifiedBalanceService } from '../src/modules/ledger/unified-balance.service.ts';
import type { User } from '../../../../packages/shared/src/types/index.ts';

describe('AI Agent Universal Request Drafting & Unified Value Engine (PostgreSQL)', () => {
  let senderUser: User;
  let frankUser: User;
  let ogumekpoUser: User;
  let amakaUser: User;
  let kwameUser: User;

  before(async () => {
    await initDatabase();
    await resetTestDatabase();

    // 1. Create Sender (holds 500 USDC and 100 USDT, but ₦0 direct Naira)
    senderUser = await authService.createUser({
      email: 'unified.sender@trainsact.com',
      phone: '+2348011223399',
      fullName: 'Unified Sender',
      username: 'unified_boss',
      accountNumber: '3020009901',
      pin: '1234',
      country: 'NG'
    });

    const userUsdc = await ledgerService.getUserAccount(senderUser.id, 'USDC');
    const userUsdt = await ledgerService.getUserAccount(senderUser.id, 'USDT');
    const reserveUsdc = await ledgerService.getSystemAccount('SETTLEMENT', 'USDC');
    const reserveUsdt = await ledgerService.getSystemAccount('SETTLEMENT', 'USDT');

    // Fund with 500 USDC ($500.00 = 50,000 cents)
    await ledgerService.postTransaction({
      idempotencyKey: `fund_usdc_${Date.now()}`,
      reference: 'FUND-USDC',
      description: 'Capitalize USDC wallet',
      entries: [
        { accountId: userUsdc.id, entryType: 'DEBIT', amountMinor: 50_000n, currency: 'USDC', description: 'Credit user USDC' },
        { accountId: reserveUsdc.id, entryType: 'CREDIT', amountMinor: 50_000n, currency: 'USDC', description: 'Reserve offset' }
      ]
    });

    // Fund with 100 USDT ($100.00 = 10,000 cents)
    await ledgerService.postTransaction({
      idempotencyKey: `fund_usdt_${Date.now()}`,
      reference: 'FUND-USDT',
      description: 'Capitalize USDT wallet',
      entries: [
        { accountId: userUsdt.id, entryType: 'DEBIT', amountMinor: 10_000n, currency: 'USDT', description: 'Credit user USDT' },
        { accountId: reserveUsdt.id, entryType: 'CREDIT', amountMinor: 10_000n, currency: 'USDT', description: 'Reserve offset' }
      ]
    });

    // 2. Create Recipients
    frankUser = await authService.createUser({
      email: 'frank.test@trainsact.com',
      phone: '+2348099887766',
      fullName: 'Frank Ocean',
      username: 'frank',
      accountNumber: '3020002001',
      pin: '1234',
      country: 'NG'
    });

    ogumekpoUser = await authService.createUser({
      email: 'ogumekpo.test2@trainsact.com',
      phone: '+2348055667799',
      fullName: 'Odumodu Ogumekpo',
      username: 'ogumekpo',
      accountNumber: '3020001005',
      pin: '1234',
      country: 'NG'
    });

    amakaUser = await authService.createUser({
      email: 'amaka.test2@trainsact.com',
      phone: '+2348029876544',
      fullName: 'Amaka Okafor',
      username: 'amaka',
      accountNumber: '3020001002',
      pin: '1234',
      country: 'NG'
    });

    kwameUser = await authService.createUser({
      email: 'kwame.test@trainsact.com',
      phone: '+233201122334',
      fullName: 'Kwame Mensah',
      username: 'kwame',
      accountNumber: '3020003001',
      pin: '1234',
      country: 'GH'
    });
  });

  after(async () => {
    await closeDatabase();
  });

  test('1. AI understands balances as unified purchasing power (not separated silos)', async () => {
    // Sender holds 500 USDC + 100 USDT = $600 USD total (~₦912,000 NGN) and ₦0 direct NGN
    const res = await agentToolExecutor.executeTool('get_balances', { userId: senderUser.id });
    assert.equal(res.accountType, 'UNIFIED_VALUE_ACCOUNT');
    assert.equal(res.totalUnifiedNetWorthUsd, '$600.00');
    assert.ok(res.totalUnifiedNetWorthNgn.includes('₦'));
    assert.ok(res.spendingPowerExplanation.includes('Unified Value Account'));
    assert.ok(res.activeHoldings.some((h: any) => h.currency === 'USDC' && h.formatted === 'USDC 500.00' && h.usdValuationFormatted === '$500.00'));
    assert.ok(res.activeHoldings.some((h: any) => h.currency === 'USDT' && h.formatted === 'USDT 100.00' && h.usdValuationFormatted === '$100.00'));

    // Conversational check: AI reports unified purchasing power
    const chat = await agentService.processUserMessage(senderUser.id, 'Check my balance');
    assert.ok(chat.toolCallsExecuted.includes('get_balances'));
    assert.ok(chat.message.includes('$600.00'));
    assert.ok(chat.message.includes('Unified Value Account'));
    assert.ok(chat.message.includes('USDC'));
    assert.ok(chat.message.includes('USDT'));
  });

  test('2. AI drafts P2P transfer with USDC to @frank and resolves attached multi-chain wallet', async () => {
    const chat = await agentService.processUserMessage(senderUser.id, 'Send 50 USDC to frank');
    assert.ok(chat.toolCallsExecuted.includes('lookup_recipient'));
    assert.ok(chat.toolCallsExecuted.includes('draft_transfer_plan'));
    assert.ok(chat.message.includes('Recipient Account Verified & Transfer Drafted'));
    assert.ok(chat.message.includes('Frank Ocean'));
    assert.ok(chat.message.includes('@frank'));
    assert.ok(chat.message.includes('50.00 USDC') || chat.message.includes('$50.00') || chat.message.includes('USDC'));
    assert.ok(chat.actionPlan);
    assert.equal(chat.actionPlan.toCurrency, 'USDC');
    assert.equal(chat.actionPlan.status, 'PENDING');
  });

  test('3. AI drafts NGN transfer even when user only holds USDC via unified auto-sourcing', async () => {
    // User has ₦0 direct NGN, but holds $600 unified (~₦912,000)
    const chat = await agentService.processUserMessage(senderUser.id, 'Send ₦15,000 to Ogumekpo');
    assert.ok(chat.toolCallsExecuted.includes('lookup_recipient'));
    assert.ok(chat.toolCallsExecuted.includes('create_action_plan'));
    assert.ok(chat.message.includes('Recipient Account Verified'));
    assert.ok(chat.message.includes('Odumodu Ogumekpo'));
    assert.ok(chat.actionPlan);
    assert.equal(chat.actionPlan.toCurrency, 'NGN');
    assert.equal(chat.actionPlan.status, 'PENDING');
    // Unified funding plan is attached
    assert.ok(chat.actionPlan.funding);
    assert.equal(chat.actionPlan.funding.funded, true);
    assert.equal(chat.actionPlan.funding.directFunded, false); // Direct NGN was 0, auto-sourced!
  });

  test('4. AI drafts business payroll funded through unified liquidity pool', async () => {
    const chat = await agentService.processUserMessage(senderUser.id, 'Draft payroll for my team');
    assert.ok(chat.toolCallsExecuted.includes('draft_payroll_plan'));
    assert.ok(chat.message.includes('Payroll Batch Verified & Drafted'));
    assert.ok(chat.message.includes('Amaka Okafor'));
    assert.ok(chat.message.includes('Odumodu Ogumekpo'));
    assert.ok(chat.message.includes('Fully Funded ✅'));
    assert.ok(chat.actionPlan);
    assert.equal(chat.actionPlan.validation.funded, true);
    assert.equal(chat.actionPlan.validation.isDirectFunded, false); // Direct NGN was 0, funded from USDC!
    assert.equal(chat.actionPlan.validation.fundingStatus, 'VERIFIED_SUFFICIENT_UNIFIED');
  });

  test('5. AI drafts Delegated Spending Ticket (allowance voucher) with escrow explanation', async () => {
    const chat = await agentService.processUserMessage(senderUser.id, 'Create a spending ticket of ₦10,000 for Amaka');
    assert.ok(chat.toolCallsExecuted.includes('draft_ticket_plan'));
    assert.ok(chat.message.includes('Delegated Spending Ticket Drafted'));
    assert.ok(chat.message.includes('Escrow Protection'));
    assert.ok(chat.message.includes('Amaka') || chat.message.includes('amaka'));
    assert.ok(chat.actionPlan);
    assert.equal(chat.actionPlan.actionPlan.intent, 'CREATE_SPENDING_TICKET');
    assert.equal(chat.actionPlan.actionPlan.status, 'PENDING');
  });

  test('6. AI drafts Recurring Standing Order (mandate) with unified auto-sourcing schedule', async () => {
    const chat = await agentService.processUserMessage(senderUser.id, 'Set up a monthly standing order of ₦25,000 to Kwame for rent');
    assert.ok(chat.toolCallsExecuted.includes('draft_mandate_plan'));
    assert.ok(chat.message.includes('Recurring Standing Order Drafted'));
    assert.ok(chat.message.includes('Kwame') || chat.message.includes('kwame'));
    assert.ok(chat.message.includes('MONTHLY'));
    assert.ok(chat.message.includes('Unified Auto-Sourcing'));
    assert.ok(chat.actionPlan);
    assert.equal(chat.actionPlan.actionPlan.intent, 'CREATE_MANDATE');
    assert.equal(chat.actionPlan.actionPlan.status, 'PENDING');
  });

  test('7. AI explains what it is doing and provides interactive Action Plan card without executing autonomously', async () => {
    const chat = await agentService.processUserMessage(senderUser.id, 'Send 25 USDT to Ogumekpo');
    assert.ok(chat.toolCallsExecuted.includes('draft_transfer_plan'));
    assert.ok(chat.message.includes('Transaction & Sourcing Details'));
    assert.ok(chat.message.includes('Network Fee'));
    assert.ok(chat.message.includes('$0.00'));
    assert.ok(chat.message.includes('Instant'));
    assert.ok(chat.message.includes('approve with your PIN & device passkey'));
    assert.ok(chat.actionPlan);
    assert.equal(chat.actionPlan.status, 'PENDING');
  });

  test('8. AI can inspect the user\'s real ledger transaction history via get_transactions and chat', async () => {
    const toolRes = await agentToolExecutor.executeTool('get_transactions', { userId: senderUser.id, limit: 10 });
    assert.equal(toolRes.userId, senderUser.id);
    assert.ok(toolRes.totalCount >= 2);
    assert.ok(toolRes.transactions.some((t: any) => t.currency === 'USDC' && t.direction === 'INFLOW'));
    assert.ok(toolRes.transactions.some((t: any) => t.currency === 'USDT' && t.direction === 'INFLOW'));

    // Conversational query
    const chat = await agentService.processUserMessage(senderUser.id, 'Show my transaction history');
    assert.ok(chat.toolCallsExecuted.includes('get_transactions'));
    assert.ok(chat.message.includes('Recent Transaction History'));
    assert.ok(chat.message.includes('USDC 500.00'));
    assert.ok(chat.message.includes('USDT 100.00'));
  });
});
