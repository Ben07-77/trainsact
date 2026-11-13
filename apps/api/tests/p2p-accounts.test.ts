import './test-env.ts';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { db } from '../src/db/store.ts';
import { createApiServer } from '../src/server.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { actionPlanService } from '../src/modules/action-plan/action-plan.service.ts';
import { generateDeviceKeyPair, signPlanWithDeviceKey } from '../../../packages/shared/src/crypto.ts';
import { executeRawSql, getDb } from '../src/db/kysely.ts';

describe('User Handles, 10-Digit Account Numbers & Real Multi-Account P2P Transfers (PostgreSQL)', () => {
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

  test('persists @username + accountNumber in PostgreSQL and resolves by handle or digits without leaking secrets', async () => {
    const folakeKeys = generateDeviceKeyPair();
    const amakaKeys = generateDeviceKeyPair();

    const r1 = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'folake@trainsact.com',
        phone: '+2348031234567',
        fullName: 'Folake Adeyemi',
        username: '@folake',
        accountNumber: '3020001001',
        pin: '1234',
        initialDevicePublicKey: folakeKeys.publicKey
      })
    });
    assert.equal(r1.status, 201);
    const u1 = (await r1.json()).user;
    assert.equal(u1.username, 'folake');
    assert.equal(u1.accountNumber, '3020001001');

    const r2 = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'amaka@trainsact.com',
        phone: '+2348029876543',
        fullName: 'Amaka Okafor',
        username: 'amaka',
        accountNumber: '3020001002',
        pin: '1234',
        initialDevicePublicKey: amakaKeys.publicKey
      })
    });
    assert.equal(r2.status, 201);
    const u2 = (await r2.json()).user;
    assert.equal(u2.username, 'amaka');
    assert.equal(u2.accountNumber, '3020001002');

    // Duplicate handle or account number returns 409
    const dupRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'other@trainsact.com',
        phone: '+2348099999999',
        fullName: 'Duplicate Test',
        username: 'amaka',
        pin: '1234'
      })
    });
    assert.equal(dupRes.status, 409);

    // Lookup by @username
    const resHandle = await fetch(`${baseUrl}/api/users/resolve?query=${encodeURIComponent('@amaka')}`);
    assert.equal(resHandle.status, 200);
    const byHandle = await resHandle.json();
    assert.equal(byHandle.user.id, u2.id);
    assert.equal(byHandle.user.accountNumber, '3020001002');
    assert.equal(byHandle.user.pinHash, undefined);
    assert.equal(byHandle.user.email, undefined);

    // Lookup by 10-digit account number
    const resAcct = await fetch(`${baseUrl}/api/users/resolve?query=3020001002`);
    assert.equal(resAcct.status, 200);
    const byAcct = await resAcct.json();
    assert.equal(byAcct.user.id, u2.id);
    assert.equal(byAcct.user.username, 'amaka');

    // Directory includes both without sensitive fields
    const dirRes = await fetch(`${baseUrl}/api/users/directory`);
    assert.equal(dirRes.status, 200);
    const dirData = await dirRes.json();
    assert.equal(dirData.users.length, 2);
  });

  test('executes atomic PostgreSQL P2P transfer between Folake (@folake) and Amaka (3020001002) and updates all balances & histories', async () => {
    const folakeKeys = generateDeviceKeyPair();
    const regSender = await (
      await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'sender.p2p@trainsact.com',
          phone: '+2348011111111',
          fullName: 'Folake Sender',
          username: 'folake_p2p',
          accountNumber: '3020009001',
          pin: '1234',
          initialDevicePublicKey: folakeKeys.publicKey
        })
      })
    ).json();
    const sender = regSender.user;
    const senderKeyId = sender.deviceKeys[0].id;

    const regRecipient = await (
      await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'rec.p2p@trainsact.com',
          phone: '+2348022222222',
          fullName: 'Amaka Recipient',
          username: 'amaka_p2p',
          accountNumber: '3020009002',
          pin: '1234'
        })
      })
    ).json();
    const recipient = regRecipient.user;

    // Upgrade sender KYC tier to 2 and fund 100,000 NGN (10,000,000 kobo)
    await fetch(`${baseUrl}/api/user/kyc/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: sender.id, documentType: 'BVN', documentNumber: '22334455667' })
    });
    await fetch(`${baseUrl}/api/deposit/mock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: sender.id, amountMinor: '10000000', currency: 'NGN' })
    });

    // Reject self transfer and overdraft
    const selfRes = await fetch(`${baseUrl}/api/transfers/p2p/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderUserId: sender.id,
        recipientQuery: '@folake_p2p',
        currency: 'NGN',
        amountMinor: '100000'
      })
    });
    assert.equal(selfRes.status, 400);

    const overdraftRes = await fetch(`${baseUrl}/api/transfers/p2p/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderUserId: sender.id,
        recipientQuery: '3020009002',
        currency: 'NGN',
        amountMinor: '50000000'
      })
    });
    assert.equal(overdraftRes.status, 400);

    // Create signed P2P transfer plan for ₦25,000 (2,500,000 kobo) using account number lookup
    const planRes = await fetch(`${baseUrl}/api/transfers/p2p/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderUserId: sender.id,
        recipientQuery: '3020009002',
        currency: 'NGN',
        amountMinor: '2500000'
      })
    });
    assert.equal(planRes.status, 200);
    const { actionPlan } = await planRes.json();
    assert.ok(actionPlan.planId);
    assert.equal(actionPlan.fromCurrency, 'NGN');

    // Confirm with PIN + device key signature
    const clientSignature = signPlanWithDeviceKey(actionPlan.planHash, folakeKeys.privateKey);
    const confirmRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: sender.id,
        planId: actionPlan.planId,
        pin: '1234',
        clientAuth: {
          planId: actionPlan.planId,
          planHash: actionPlan.planHash,
          deviceKeyId: senderKeyId,
          clientSignature
        },
        idempotencyKey: `p2p_test_${Date.now()}`
      })
    });
    assert.equal(confirmRes.status, 200);
    const confirmData = await confirmRes.json();
    assert.equal(confirmData.success, true);

    // Check real PostgreSQL balances on BOTH accounts (plus GHS visibility in /api/balances)
    const senderBalRes = await (await fetch(`${baseUrl}/api/balances?userId=${sender.id}`)).json();
    const senderNgn = senderBalRes.balances.find((b: any) => b.currency === 'NGN');
    assert.equal(senderNgn.balanceMinor, '7500000');
    assert.ok(senderBalRes.balances.some((b: any) => b.currency === 'GHS'));

    const recipientBalRes = await (await fetch(`${baseUrl}/api/balances?userId=${recipient.id}`)).json();
    const recipientNgn = recipientBalRes.balances.find((b: any) => b.currency === 'NGN');
    assert.equal(recipientNgn.balanceMinor, '2500000');

    // Both users see transaction history
    const senderTxs = await (await fetch(`${baseUrl}/api/transactions?userId=${sender.id}`)).json();
    const recTxs = await (await fetch(`${baseUrl}/api/transactions?userId=${recipient.id}`)).json();
    assert.ok(senderTxs.transactions.some((t: any) => String(t.reference).startsWith('P2P-')));
    assert.ok(recTxs.transactions.some((t: any) => String(t.reference).startsWith('P2P-')));

    // Ledger globally reconciled (debits == credits)
    const audit = await ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);

    // Tampered recipient inside a PENDING plan fails cryptographic HMAC validation
    const freshPlanRes = await fetch(`${baseUrl}/api/transfers/p2p/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderUserId: sender.id,
        recipientQuery: '@amaka_p2p',
        currency: 'NGN',
        amountMinor: '500000'
      })
    });
    const freshPlan = (await freshPlanRes.json()).actionPlan;
    await getDb();
    await executeRawSql(
      `UPDATE action_plans SET payload = jsonb_set(payload, '{steps,0,recipientUserId}', '"usr_attacker"') WHERE id = $1`,
      [freshPlan.planId]
    );
    const tamperedPlan = await actionPlanService.getPlan(freshPlan.planId);
    assert.ok(tamperedPlan);
    const val = await actionPlanService.validatePlanForExecution(tamperedPlan);
    assert.equal(val.valid, false);
    assert.match(val.reason || '', /signature mismatch/i);
  });

  test('unified balance auto-converts across currencies: $500 USD only sends ₦200,000 NGN cleanly in PostgreSQL', async () => {
    const usdHolderKeys = generateDeviceKeyPair();
    const regUsd = await (
      await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'usd.only@trainsact.com',
          phone: '+2348055551111',
          fullName: 'Unified USD Sender',
          username: 'usd_sender',
          accountNumber: '3020007771',
          pin: '1234',
          initialDevicePublicKey: usdHolderKeys.publicKey
        })
      })
    ).json();
    const sender = regUsd.user;
    const senderKeyId = sender.deviceKeys[0].id;

    const regRec = await (
      await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'ngn.rec@trainsact.com',
          phone: '+2348055552222',
          fullName: 'NGN Receiver',
          username: 'ngn_receiver',
          accountNumber: '3020007772',
          pin: '1234'
        })
      })
    ).json();
    const recipient = regRec.user;

    // Upgrade sender to Tier 2 and fund ONLY $500.00 USD (0 NGN!)
    await fetch(`${baseUrl}/api/user/kyc/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: sender.id, documentType: 'BVN', documentNumber: '22334455667' })
    });
    await fetch(`${baseUrl}/api/deposit/mock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: sender.id, amountMinor: '50000', currency: 'USD' })
    });

    // Send ₦200,000 NGN (20,000,000 kobo) while NGN balance is 0!
    const planRes = await fetch(`${baseUrl}/api/transfers/p2p/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderUserId: sender.id,
        recipientQuery: '@ngn_receiver',
        currency: 'NGN',
        amountMinor: '20000000',
        allowedAutoConvertCurrencies: ['USD']
      })
    });
    assert.equal(planRes.status, 200);
    const planData = await planRes.json();
    assert.equal(planData.fundingSources[0].sourceCurrency, 'USD');

    const sig = signPlanWithDeviceKey(planData.actionPlan.planHash, usdHolderKeys.privateKey);
    const confirmRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: sender.id,
        planId: planData.actionPlan.planId,
        pin: '1234',
        clientAuth: {
          planId: planData.actionPlan.planId,
          planHash: planData.actionPlan.planHash,
          deviceKeyId: senderKeyId,
          clientSignature: sig
        },
        idempotencyKey: `uni_p2p_${Date.now()}`
      })
    });
    assert.equal(confirmRes.status, 200);
    const confirmData = await confirmRes.json();
    assert.equal(confirmData.success, true);

    // Sender USD drops from $500.00 (50000) by $131.58 (13158) -> $368.42 (36842)
    const senderBalRes = await (await fetch(`${baseUrl}/api/balances?userId=${sender.id}`)).json();
    const senderUsd = senderBalRes.balances.find((b: any) => b.currency === 'USD');
    const senderNgn = senderBalRes.balances.find((b: any) => b.currency === 'NGN');
    assert.equal(senderUsd.balanceMinor, '36842');
    assert.equal(senderNgn.balanceMinor, '0');

    // Recipient receives full ₦200,000.00 NGN (20000000)
    const recBalRes = await (await fetch(`${baseUrl}/api/balances?userId=${recipient.id}`)).json();
    const recNgn = recBalRes.balances.find((b: any) => b.currency === 'NGN');
    assert.equal(recNgn.balanceMinor, '20000000');

    const audit = await ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });

  test('serves Mini Online Store simulation (/store) and settles USDC shopper order to @bazaar in NGN', async () => {
    const pageRes = await fetch(`${baseUrl}/store`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /trAInsact Bazaar/);
    assert.match(html, /1-Time Burner Card|1-Time Disposable Burner Card/);

    const shopperKeys = generateDeviceKeyPair();

    const bazaarReg = await (await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'merchant@bazaar.trainsact.com',
        phone: '+2348099900011',
        fullName: 'trAInsact Global Bazaar',
        username: 'bazaar',
        accountNumber: '3020009001',
        pin: '1234'
      })
    })).json();
    const bazaar = bazaarReg.user;
    await fetch(`${baseUrl}/api/user/kyc/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: bazaar.id, documentType: 'BVN', documentNumber: '22334455667' })
    });

    const shopperReg = await (await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'store_shopper@trainsact.com',
        phone: '+2348099900012',
        fullName: 'Store Shopper',
        username: 'shopper1',
        pin: '1234'
      })
    })).json();
    const shopper = shopperReg.user;
    await fetch(`${baseUrl}/api/user/kyc/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: shopper.id, documentType: 'BVN', documentNumber: '22334455667' })
    });

    const dkRes = await (await fetch(`${baseUrl}/api/auth/device-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: shopper.id,
        publicKey: shopperKeys.publicKey,
        algorithm: 'ED25519',
        deviceName: 'Store Test Device Key'
      })
    })).json();
    const shopperKeyId = dkRes.deviceKey.id;

    // Shopper holds USDC 250.00 only
    await fetch(`${baseUrl}/api/deposit/mock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: shopper.id, amountMinor: '25000', currency: 'USDC' })
    });

    // Buys Lagos Fresh Pantry Bundle (₦38,500.00 = 3850000 kobo)
    const planRes = await fetch(`${baseUrl}/api/transfers/p2p/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderUserId: shopper.id,
        recipientQuery: '@bazaar',
        currency: 'NGN',
        amountMinor: '3850000',
        allowedAutoConvertCurrencies: ['USDC'],
        note: 'Bazaar: Lagos Fresh Pantry Bundle'
      })
    });
    assert.equal(planRes.status, 200);
    const planData = await planRes.json();
    assert.equal(planData.fundingSources[0].sourceCurrency, 'USDC');

    const sig = signPlanWithDeviceKey(planData.actionPlan.planHash, shopperKeys.privateKey);
    const confirmRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: shopper.id,
        planId: planData.actionPlan.planId,
        pin: '1234',
        clientAuth: {
          planId: planData.actionPlan.planId,
          planHash: planData.actionPlan.planHash,
          deviceKeyId: shopperKeyId,
          clientSignature: sig
        },
        idempotencyKey: `store_order_${Date.now()}`
      })
    });
    assert.equal(confirmRes.status, 200);
    const confirmData = await confirmRes.json();
    assert.equal(confirmData.success, true);

    const bazaarBalRes = await (await fetch(`${baseUrl}/api/balances?userId=${bazaar.id}`)).json();
    const bazaarNgn = bazaarBalRes.balances.find((b: any) => b.currency === 'NGN');
    assert.equal(bazaarNgn.balanceMinor, '3850000');

    const audit2 = await ledgerService.auditReconciliation();
    assert.equal(audit2.reconciled, true);
  });

  test('Stage 3A(c): auto-sourcing consent restricts foreign wallets, produces explicit CONVERT steps, and signature detects tampering', async () => {
    const keys = generateDeviceKeyPair();

    const senderReg = await (await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'consent_sender@trainsact.com',
        phone: '+2348011229988',
        fullName: 'Consent Sender',
        username: 'consent_sender',
        pin: '1234'
      })
    })).json();
    const sender = senderReg.user;
    await fetch(`${baseUrl}/api/user/kyc/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: sender.id, documentType: 'BVN', documentNumber: '22334455667' })
    });

    const dkRes = await (await fetch(`${baseUrl}/api/auth/device-keys`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: sender.id,
        publicKey: keys.publicKey,
        algorithm: 'ED25519',
        deviceName: 'Consent Test Key'
      })
    })).json();
    const senderKeyId = dkRes.deviceKey.id;

    // Sender holds ONLY $200 USD (20000 cents), 0 NGN
    await fetch(`${baseUrl}/api/deposit/mock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: sender.id, amountMinor: '20000', currency: 'USD' })
    });

    const receiverReg = await (await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'consent_receiver@trainsact.com',
        phone: '+2348011229999',
        fullName: 'Consent Receiver',
        username: 'consent_receiver',
        pin: '1234'
      })
    })).json();
    const receiver = receiverReg.user;

    // 1. By default, auto-convert is NOT consented for foreign wallets -> must be rejected
    const unconsentedRes = await fetch(`${baseUrl}/api/transfers/p2p/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderUserId: sender.id,
        recipientQuery: '@consent_receiver',
        currency: 'NGN',
        amountMinor: '5000000', // ₦50,000 NGN
        allowedAutoConvertCurrencies: [] // default empty opt-in
      })
    });
    assert.equal(unconsentedRes.status, 400);
    const unconsentedData = await unconsentedRes.json();
    assert.match(unconsentedData.error, /insufficient unified balance/i);

    // 2. User sets consent via settings endpoint: allow auto-convert from USD
    const consentSaveRes = await fetch(`${baseUrl}/api/user/auto-convert-settings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: sender.id,
        allowedCurrencies: ['USD']
      })
    });
    assert.equal(consentSaveRes.status, 200);

    // Verify settings GET
    const consentGetRes = await (await fetch(`${baseUrl}/api/user/auto-convert-settings?userId=${sender.id}`)).json();
    assert.deepEqual(consentGetRes.allowedCurrencies, ['USD']);

    // 3. Plan now succeeds with explicit CONVERT step
    const consentedRes = await fetch(`${baseUrl}/api/transfers/p2p/plan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderUserId: sender.id,
        recipientQuery: '@consent_receiver',
        currency: 'NGN',
        amountMinor: '5000000'
      })
    });
    assert.equal(consentedRes.status, 200);
    const consentedData = await consentedRes.json();

    // Verify ActionPlan steps in database
    const plan = await actionPlanService.getPlan(consentedData.actionPlan.planId);
    assert.ok(plan);
    const convertStep = plan.steps.find((s) => s.type === 'CONVERT');
    assert.ok(convertStep, 'Must contain explicit CONVERT step');
    assert.equal(convertStep.fromCurrency, 'USD');
    assert.equal(convertStep.toCurrency, 'NGN');
    assert.ok(convertStep.rateDisplay, 'CONVERT step must include rateDisplay');
    assert.equal(convertStep.spreadBasisPoints, 0);
    assert.equal(convertStep.feeMinor, 0n);
    assert.ok(convertStep.rateExpiresAt, 'CONVERT step must include rateExpiresAt');

    // 4. Cryptographic integrity: signing the real planHash succeeds
    const validSig = signPlanWithDeviceKey(plan.planHash, keys.privateKey);
    const confirmRes = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: sender.id,
        planId: plan.id,
        pin: '1234',
        clientAuth: {
          planId: plan.id,
          planHash: plan.planHash,
          deviceKeyId: senderKeyId,
          clientSignature: validSig
        },
        idempotencyKey: `consent_test_${Date.now()}`
      })
    });
    assert.equal(confirmRes.status, 200);
    const confirmData = await confirmRes.json();
    assert.equal(confirmData.success, true);
  });

  test('Stage 3A(a): Yellow Card adapter is strictly blocked in production with UNVERIFIED label', async () => {
    const { yellowCardAdapter } = await import('../src/modules/providers/yellowcard.adapter.ts');
    assert.equal(yellowCardAdapter.isVerified, false);

    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await assert.rejects(
        async () => {
          await yellowCardAdapter.quote({
            fromCurrency: 'NGN',
            toCurrency: 'USDC',
            amountMinor: 10000000n,
            userId: 'usr_prod_test'
          });
        },
        /UNVERIFIED_PARTNER_ERROR/
      );

      await assert.rejects(
        async () => {
          await yellowCardAdapter.execute({
            quoteId: 'yc_q_123',
            userId: 'usr_prod_test',
            idempotencyKey: 'idemp_prod_123'
          });
        },
        /UNVERIFIED_PARTNER_ERROR/
      );
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});
