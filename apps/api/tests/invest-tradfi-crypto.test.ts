import './test-env.ts';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { resetTestDatabase, getDb } from '../src/db/kysely.ts';
import { createApiServer } from '../src/server.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { db as memDb } from '../src/db/store.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { agentService } from '../src/modules/agent/agent.service.ts';
import { generateDeviceKeyPair, signPlanWithDeviceKey } from '../../../packages/shared/src/crypto.ts';

describe('Conversational TradFi & Crypto Investing with Unified NGN Auto-Sourcing (PostgreSQL)', () => {
  let server: Server;
  let baseUrl: string;
  let user: any;
  let keys: any;
  let keyId: string;

  beforeEach(async () => {
    await resetTestDatabase();
    keys = generateDeviceKeyPair();

    user = await authService.createUser({
      email: 'investor.ngn@trainsact.com',
      phone: '+2348099112233',
      fullName: 'Chidi Investor',
      username: 'chidi',
      accountNumber: '3020007701',
      country: 'NG',
      pin: '1234'
    });

    const db = await getDb();
    await db.updateTable('users').set({ kyc_tier: 2 }).where('id', '=', user.id).execute();
    user = (await authService.getUserById(user.id))!;

    const devKey = await authService.registerDeviceKey(user.id, keys.publicKey, 'Test Enclave');
    keyId = devKey.id;

    // Fund user ONLY with local currency: ₦300,000 NGN ($0 USD, 0 BTC)
    const userNgn = await ledgerService.getUserAccount(user.id, 'NGN');
    const treasuryNgn = await ledgerService.getSystemAccount('TREASURY', 'NGN');
    await ledgerService.postTransaction({
      idempotencyKey: `fund_ngn_${Date.now()}`,
      reference: 'FUND-NGN-ONLY',
      description: 'Fund local NGN balance only',
      entries: [
        { accountId: treasuryNgn.id, entryType: 'CREDIT', amountMinor: 30_000_000n, currency: 'NGN', description: 'Treasury reserve' },
        { accountId: userNgn.id, entryType: 'DEBIT', amountMinor: 30_000_000n, currency: 'NGN', description: 'User NGN deposit' }
      ]
    });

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

  test('1. "I am bored, I want to invest" -> asks category -> "Traditional finance" stages low-risk SPY & executes from NGN', async () => {
    // Step 1: Discovery prompt
    const step1 = await agentService.processUserMessage(user.id, "I'm bored and I want to invest in something");
    assert.equal(step1.actionPlan, undefined, 'Discovery should ask category before drafting');
    assert.ok(step1.message.includes('Traditional Finance'));
    assert.ok(step1.message.includes('Digital Dollar'));
    assert.ok(step1.message.includes('Crypto'));

    // Step 2: User chooses Traditional Finance -> AI selects low-risk SPY, checks safety & NGN funding, and stages Action Plan
    const step2 = await agentService.processUserMessage(user.id, 'Traditional finance — find a low-risk option');
    assert.ok(step2.message.includes('Safety Check Passed'));
    assert.ok(step2.message.includes('SPY'));
    assert.ok(step2.actionPlan, 'Must stage Action Plan for approval');
    assert.equal(step2.actionPlan.tradeDetails.symbol, 'SPY');
    assert.equal(step2.actionPlan.safetyCheck.passed, true);
    assert.equal(step2.actionPlan.safetyCheck.fundedViaUnifiedBalance, true);
    assert.equal(step2.actionPlan.status, 'PENDING');

    // Step 3: User approves with PIN + Device Passkey -> executes using unified NGN -> USD auto-sourcing!
    const plan = step2.actionPlan;
    const sig = signPlanWithDeviceKey(plan.planHash, keys.privateKey);
    const confirmRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        planId: plan.planId,
        pin: '1234',
        clientAuth: {
          planId: plan.planId,
          planHash: plan.planHash,
          deviceKeyId: keyId,
          clientSignature: sig
        },
        idempotencyKey: `tradfi_spy_${Date.now()}`
      })
    });
    assert.equal(confirmRes.status, 200);
    const confirmData = await confirmRes.json();
    assert.equal(confirmData.success, true);
    assert.equal(confirmData.saga.status, 'COMPLETED');

    const orders = Array.from(memDb.marketOrders.values()).filter((o) => o.userId === user.id);
    assert.ok(orders.some((o) => o.symbol === 'SPY' && o.status === 'FILLED'));
  });

  test('2. Crypto investment ("Buy $50 of BTC") auto-sources NGN and credits real BTC balance in PostgreSQL', async () => {
    const chat = await agentService.processUserMessage(user.id, 'Buy $50 of BTC');
    assert.ok(chat.actionPlan);
    assert.equal(chat.actionPlan.tradeDetails.symbol, 'BTC');
    assert.equal(chat.actionPlan.tradeDetails.assetType, 'CRYPTO');
    assert.equal(chat.actionPlan.safetyCheck.fundedViaUnifiedBalance, true);

    const plan = chat.actionPlan;
    const sig = signPlanWithDeviceKey(plan.planHash, keys.privateKey);
    const confirmRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        planId: plan.planId,
        pin: '1234',
        clientAuth: {
          planId: plan.planId,
          planHash: plan.planHash,
          deviceKeyId: keyId,
          clientSignature: sig
        },
        idempotencyKey: `crypto_btc_${Date.now()}`
      })
    });
    assert.equal(confirmRes.status, 200);
    const data = await confirmRes.json();
    assert.equal(data.success, true);
    assert.equal(data.saga.status, 'COMPLETED');

    // Verify user's BTC ledger account actually received BTC!
    const btcAcc = await ledgerService.getUserAccount(user.id, 'BTC');
    const btcBal = await ledgerService.getAccountBalance(btcAcc.id);
    assert.ok(btcBal.balanceMinor > 0n, `Expected positive BTC balance, got ${btcBal.balanceMinor}`);
  });
});
