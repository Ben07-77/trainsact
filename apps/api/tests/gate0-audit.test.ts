import './test-env.ts';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { db } from '../src/db/store.ts';
import { createApiServer } from '../src/server.ts';
import { getActionPlanSecret } from '../src/config/features.ts';
import { ActionPlanService } from '../src/modules/action-plan/action-plan.service.ts';
import { marketService } from '../src/modules/markets/market.service.ts';
import { agentToolExecutor } from '../src/modules/agent/tools.ts';
import { maskPII, sanitizeUserProfileForAgent } from '../src/modules/agent/privacy.ts';
import { generateDeviceKeyPair, safeJsonStringify } from '../../../packages/shared/src/crypto.ts';

describe('Gate 0 Security, Privacy, Feature Gates & Scope Freeze Audits', () => {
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

  test('refuses to sign Action Plans when ACTION_PLAN_SECRET is missing or shorter than 16 chars', async () => {
    const prevSecret = process.env.ACTION_PLAN_SECRET;
    try {
      delete process.env.ACTION_PLAN_SECRET;
      assert.throws(() => getActionPlanSecret(), /ACTION_PLAN_SECRET/);

      const svcNoSecret = new ActionPlanService();
      await assert.rejects(
        () =>
          svcNoSecret.createPlan({
            userId: 'usr_secret_test',
            intent: 'DOLLAR_SAVINGS',
            title: 'Test Plan',
            summary: 'Missing secret check',
            fromCurrency: 'NGN',
            fromAmountMinor: 100_000n,
            toCurrency: 'USDC',
            toAmountEstimatedMinor: 65n,
            totalFeeMinor: 500n,
            feeCurrency: 'NGN',
            effectiveRateDisplay: '1538',
            estimatedSettlementSeconds: 10,
            steps: [
              {
                order: 1,
                actionType: 'LEDGER_TRANSFER',
                providerId: 'mock_fx',
                description: 'Step 1',
                fromCurrency: 'NGN',
                fromAmountMinor: 100_000n
              }
            ],
            risks: []
          }),
        /ACTION_PLAN_SECRET/
      );

      process.env.ACTION_PLAN_SECRET = 'too-short';
      assert.throws(() => getActionPlanSecret(), /ACTION_PLAN_SECRET/);
    } finally {
      process.env.ACTION_PLAN_SECRET = prevSecret;
    }
  });

  test('/api/action-plans/confirm rejects PIN-only execution missing valid clientAuth device signature', async () => {
    const deviceKeys = generateDeviceKeyPair();
    const regRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'sig.only@example.com',
        phone: '+2348012340001',
        fullName: 'Sig Required',
        pin: '1234',
        initialDevicePublicKey: deviceKeys.publicKey
      })
    });
    const { user } = await regRes.json();

    await fetch(`${baseUrl}/api/deposit/mock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        amountMinor: '5000000',
        currency: 'NGN'
      })
    });

    const chatRes = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        message: 'Convert 10000 NGN to USDC'
      })
    });
    const chatData = await chatRes.json();
    assert.ok(chatData.actionPlan?.planId);

    // Attempt confirm with valid PIN only (no clientAuth) -> must be rejected with 401
    const pinOnlyRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: user.id,
        planId: chatData.actionPlan.planId,
        pin: '1234'
      })
    });

    assert.equal(pinOnlyRes.status, 401);
    const errBody = await pinOnlyRes.json();
    assert.match(errBody.error || '', /device-bound|signature/i);
  });

  test('ENABLE_LABS=false by default: gates cards, options, market trading, and tax routes with HTTP 403', async () => {
    const prevLabs = process.env.ENABLE_LABS;
    delete process.env.ENABLE_LABS;
    try {
      const cfgRes = await fetch(`${baseUrl}/api/config/features`);
      assert.equal(cfgRes.status, 200);
      const cfg = await cfgRes.json();
      assert.equal(cfg.enableLabs, false);
      assert.equal(cfg.enableByokAi, false);
      assert.equal(cfg.testMode, true);

      const gatedRequests: Array<[string, RequestInit]> = [
        [`${baseUrl}/api/cards?userId=usr_1`, { method: 'GET' }],
        [
          `${baseUrl}/api/cards/create`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'usr_1' }) }
        ],
        [`${baseUrl}/api/markets/options?underlying=AAPL`, { method: 'GET' }],
        [
          `${baseUrl}/api/markets/order`,
          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'usr_1', symbol: 'AAPL' }) }
        ],
        [`${baseUrl}/api/tax/report?userId=usr_1`, { method: 'GET' }]
      ];

      for (const [url, init] of gatedRequests) {
        const res = await fetch(url, init);
        assert.equal(res.status, 403, `Expected 403 LABS_DISABLED for ${url}, got ${res.status}`);
        const data = await res.json();
        assert.match(data.error || '', /LABS_DISABLED/i);
      }
    } finally {
      if (prevLabs !== undefined) process.env.ENABLE_LABS = prevLabs;
    }
  });

  test('ENABLE_BYOK_AI=false by default: blocks BYOK credential submission with HTTP 403', async () => {
    const prevByok = process.env.ENABLE_BYOK_AI;
    delete process.env.ENABLE_BYOK_AI;
    try {
      const getCfg = await fetch(`${baseUrl}/api/ai/config?userId=usr_1`);
      assert.equal(getCfg.status, 200);
      const current = await getCfg.json();
      assert.equal(current.config?.provider, 'SERVER_MANAGED');

      const postCfg = await fetch(`${baseUrl}/api/ai/config`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: 'usr_1',
          provider: 'OPENAI_BYOK',
          apiKey: 'sk-proj-forbidden1234567890'
        })
      });
      assert.equal(postCfg.status, 403);
      const errData = await postCfg.json();
      assert.match(errData.error || '', /BYOK_DISABLED/i);
    } finally {
      if (prevByok !== undefined) process.env.ENABLE_BYOK_AI = prevByok;
    }
  });

  test('PII redaction strips name, email, phone, PIN, BVN/NIN, bank account, and card numbers', () => {
    const raw =
      'Email is tobi@example.com, BVN 22334455667, Acct 0123456789, Card 4111 2222 3333 4444, my PIN is 9876';
    const masked = maskPII(raw);

    assert.ok(!masked.includes('tobi@example.com'));
    assert.ok(!masked.includes('22334455667'));
    assert.ok(!masked.includes('0123456789'));
    assert.ok(!masked.includes('4111'));
    assert.ok(!masked.includes('9876'));
    assert.match(masked, /\[REDACTED_EMAIL\]/);
    assert.match(masked, /\[REDACTED_SECRET\]/);

    const sanitizedProfile = sanitizeUserProfileForAgent({
      id: 'usr_9876543210',
      country: 'NG',
      kycTier: 2,
      riskProfile: 'MODERATE',
      // Simulate extra PII properties passed at runtime
      fullName: 'Tobi Adewale',
      phone: '+2348012345678',
      email: 'tobi@example.com',
      bvn: '22334455667'
    } as any);

    const serialized = JSON.stringify(sanitizedProfile);
    assert.ok(!serialized.includes('Tobi Adewale'));
    assert.ok(!serialized.includes('+2348012345678'));
    assert.ok(!serialized.includes('tobi@example.com'));
    assert.ok(!serialized.includes('22334455667'));
    assert.equal(sanitizedProfile.userIdAlias, 'usr_543210');
  });

  test('yield copy states Illustrative (simulated) with counterparty, de-peg, and liquidity risks and zero fixed APYs', async () => {
    const baskets = marketService.getSimpleBaskets();
    const stableBasket = baskets.find((b) => b.id === 'basket_inflation_shield');
    assert.ok(stableBasket);
    assert.match(stableBasket.description, /Illustrative \(simulated\)/i);
    assert.match(stableBasket.historicalReturn1y, /Illustrative \(simulated\)/i);
    assert.ok(!/\d+(?:\.\d+)?%\s*APY/i.test(JSON.stringify(baskets)));

    const risksText = stableBasket.risks.join(' ').toLowerCase();
    assert.match(risksText, /counterparty/);
    assert.match(risksText, /de-peg/);
    assert.match(risksText, /liquidity/);

    const options = await agentToolExecutor.executeTool('list_options', { goal: 'YIELD', country: 'NG' });
    const serializedOpts = safeJsonStringify(options);
    assert.match(serializedOpts, /Illustrative \(simulated\)/i);
    assert.ok(!/\d+(?:\.\d+)?%\s*APY/i.test(serializedOpts));
    assert.match(serializedOpts.toLowerCase(), /counterparty/);
    assert.match(serializedOpts.toLowerCase(), /de-peg/);
    assert.match(serializedOpts.toLowerCase(), /liquidity/);
  });
});
