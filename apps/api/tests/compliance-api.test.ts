import './test-env.ts';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createApiServer } from '../src/server.ts';
import { db } from '../src/db/store.ts';
import { generateDeviceKeyPair, signPlanWithDeviceKey } from '../../../packages/shared/src/crypto.ts';
import type { Server } from 'node:http';

describe('Compliance Hooks, Tiered Limits & End-to-End API Flow (PostgreSQL + Device Key)', () => {
  let server: Server;
  let baseUrl: string;

  beforeEach(async () => {
    await db.clear();
    server = createApiServer();
    await new Promise<void>((resolve) => {
      server.listen(0, () => {
        const addr = server.address();
        if (typeof addr === 'object' && addr !== null) {
          baseUrl = `http://localhost:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test('enforces Tier 1 limits, blocks over-limit transactions, and permits upon Tier 2 upgrade', async () => {
    const deviceKeys = generateDeviceKeyPair();

    // 1. Register user with registered device enclave key (default Tier 1)
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'limit.test@example.com',
        phone: '+2348011112222',
        fullName: 'Kolawole Sanwo',
        pin: '1234',
        initialDevicePublicKey: deviceKeys.publicKey
      })
    });
    const { user } = await regRes.json();
    assert.equal(user.kycTier, 1);
    const deviceKeyId = user.deviceKeys[0].id;

    // 2. Fund user with ₦500,000
    await fetch(`${baseUrl}/api/deposit/mock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        amountMinor: '50000000',
        currency: 'NGN'
      })
    });

    // 3. Request Action Plan for ₦200,000 (exceeds Tier 1 single tx max of ₦50,000)
    const chatRes = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        message: 'Protect my savings from inflation with 200,000 NGN in USDC'
      })
    });
    const chatData = await chatRes.json();
    assert.ok(chatData.actionPlan);
    const planId = chatData.actionPlan.planId;
    const planHash = chatData.actionPlan.planHash;

    // 4. Confirm with device key signature -> MUST be blocked by Tier 1 compliance limits
    const confirmRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        planId,
        pin: '1234',
        clientAuth: {
          planId,
          planHash,
          deviceKeyId,
          clientSignature: signPlanWithDeviceKey(planHash, deviceKeys.privateKey)
        }
      })
    });

    assert.equal(confirmRes.status, 403);
    const confirmErr = await confirmRes.json();
    assert.match(confirmErr.error, /exceeds your Tier 1 single-transaction limit/);

    // 5. Upgrade KYC to Tier 2 using BVN
    const kycRes = await fetch(`${baseUrl}/api/user/kyc/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        country: 'NG',
        documentType: 'BVN',
        documentNumber: '22446688001'
      })
    });
    const kycData = await kycRes.json();
    assert.equal(kycData.user.kycTier, 2);

    // 6. Generate fresh plan and confirm with device key -> now succeeds!
    const chatRes2 = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        message: 'Protect my savings from inflation with 200,000 NGN in USDC'
      })
    });
    const chatData2 = await chatRes2.json();
    const planId2 = chatData2.actionPlan.planId;
    const planHash2 = chatData2.actionPlan.planHash;

    const confirmRes2 = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        planId: planId2,
        pin: '1234',
        clientAuth: {
          planId: planId2,
          planHash: planHash2,
          deviceKeyId,
          clientSignature: signPlanWithDeviceKey(planHash2, deviceKeys.privateKey)
        }
      })
    });

    assert.equal(confirmRes2.status, 200);
    const successData = await confirmRes2.json();
    assert.equal(successData.success, true);
    assert.equal(successData.saga.status, 'COMPLETED');
    assert.ok(successData.updatedBalances.USDC.includes('131.'));
  });

  test('end-to-end flow: registration, AI guide, device-key plan confirmation, and audit logs', async () => {
    const deviceKeys = generateDeviceKeyPair();

    // 1. Register
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'e2e.flow@example.com',
        phone: '+2348099887766',
        fullName: 'Folake Adeyemi',
        pin: '4321',
        initialDevicePublicKey: deviceKeys.publicKey
      })
    });
    const { user } = await regRes.json();
    const deviceKeyId = user.deviceKeys[0].id;

    // 2. Deposit ₦30,000 (within Tier 1 limits)
    await fetch(`${baseUrl}/api/deposit/mock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        amountMinor: '3000000',
        currency: 'NGN'
      })
    });

    // 3. Ask AI Guide: "I want to invest in crypto but I'm new"
    const guideRes = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        message: "I want to invest in crypto but I'm new. Where do I start?"
      })
    });
    const guideData = await guideRes.json();
    assert.ok(guideData.options.length >= 3);
    assert.ok(guideData.message.includes('Goal'));

    // 4. Generate plan for ₦25,000
    const planRes = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        message: 'Protect my savings from inflation with 25,000 NGN in USDC'
      })
    });
    const planData = await planRes.json();
    assert.ok(planData.actionPlan);
    const planId = planData.actionPlan.planId;
    const planHash = planData.actionPlan.planHash;

    // 5. Attempt confirm with wrong PIN -> fails
    const badPinRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        planId,
        pin: '9999',
        clientAuth: {
          planId,
          planHash,
          deviceKeyId,
          clientSignature: signPlanWithDeviceKey(planHash, deviceKeys.privateKey)
        }
      })
    });
    assert.equal(badPinRes.status, 401);

    // 6. Confirm with correct PIN + valid device-key signature
    const goodConfirmRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        planId,
        pin: '4321',
        clientAuth: {
          planId,
          planHash,
          deviceKeyId,
          clientSignature: signPlanWithDeviceKey(planHash, deviceKeys.privateKey)
        }
      })
    });
    assert.equal(goodConfirmRes.status, 200);

    // 7. Verify ledger transactions endpoint returns record from PostgreSQL
    const txRes = await fetch(`${baseUrl}/api/transactions?userId=${user.id}`);
    const { transactions } = await txRes.json();
    assert.ok(transactions.length >= 2);

    // 8. Verify audit logs persisted in PostgreSQL
    const auditRes = await fetch(`${baseUrl}/api/audit-logs`);
    const { logs } = await auditRes.json();
    assert.ok(logs.length >= 4);
    assert.ok(logs.some((l: any) => l.action === 'ACTION_PLAN_CONFIRMED_AND_EXECUTED'));
  });
});
