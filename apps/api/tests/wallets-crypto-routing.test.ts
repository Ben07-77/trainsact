import './test-env.ts';
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { resetTestDatabase, getDb } from '../src/db/kysely.ts';
import { createApiServer } from '../src/server.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { walletService } from '../src/modules/wallets/wallet.service.ts';
import { unifiedBalanceService } from '../src/modules/ledger/unified-balance.service.ts';
import { agentToolExecutor } from '../src/modules/agent/tools.ts';
import { actionPlanService } from '../src/modules/action-plan/action-plan.service.ts';
import { generateDeviceKeyPair, signPlanWithDeviceKey } from '../../../packages/shared/src/crypto.ts';

describe('Multi-Chain Attached Wallets & Unified Value Crypto Routing', () => {
  let server: Server;
  let baseUrl: string;
  let senderUser: any;
  let frankUser: any;
  let ogumekpoUser: any;
  let senderKeys: any;
  let senderKeyId: string;
  let frankKeys: any;
  let frankKeyId: string;

  beforeEach(async () => {
    await resetTestDatabase();
    senderKeys = generateDeviceKeyPair();
    frankKeys = generateDeviceKeyPair();

    // 1. Create Sender (Babatunde)
    senderUser = await authService.createUser({
      email: 'babatunde.sender@example.com',
      phone: '+2348011223344',
      fullName: 'Babatunde Sender',
      username: 'babatunde',
      accountNumber: '3020008801',
      country: 'NG',
      pin: '1234'
    });

    const db = await getDb();
    await db.updateTable('users').set({ kyc_tier: 2 }).where('id', '=', senderUser.id).execute();
    senderUser = (await authService.getUserById(senderUser.id))!;

    const devKeySender = await authService.registerDeviceKey(senderUser.id, senderKeys.publicKey, 'MacBook Secure Enclave');
    senderKeyId = devKeySender.id;

    // Capitalize Sender with 100 USDC and 100 USDT
    const senderUsdc = await ledgerService.getUserAccount(senderUser.id, 'USDC');
    const senderUsdt = await ledgerService.getUserAccount(senderUser.id, 'USDT');
    const reserveUsdc = await ledgerService.getSystemAccount('SETTLEMENT', 'USDC');
    const reserveUsdt = await ledgerService.getSystemAccount('SETTLEMENT', 'USDT');

    await ledgerService.postTransaction({
      idempotencyKey: `fund_sender_usdc_${Date.now()}`,
      reference: 'FUND-SENDER-USDC',
      description: 'Capitalize sender USDC',
      entries: [
        { accountId: reserveUsdc.id, entryType: 'CREDIT', amountMinor: 10_000n, currency: 'USDC', description: 'Settlement' },
        { accountId: senderUsdc.id, entryType: 'DEBIT', amountMinor: 10_000n, currency: 'USDC', description: 'Deposit' }
      ]
    });

    await ledgerService.postTransaction({
      idempotencyKey: `fund_sender_usdt_${Date.now()}`,
      reference: 'FUND-SENDER-USDT',
      description: 'Capitalize sender USDT',
      entries: [
        { accountId: reserveUsdt.id, entryType: 'CREDIT', amountMinor: 10_000n, currency: 'USDT', description: 'Settlement' },
        { accountId: senderUsdt.id, entryType: 'DEBIT', amountMinor: 10_000n, currency: 'USDT', description: 'Deposit' }
      ]
    });

    // 2. Create Frank Okonjo (@frank)
    frankUser = await authService.createUser({
      email: 'frank@trainsact.com',
      phone: '+2348077889900',
      fullName: 'Frank Okonjo',
      username: 'frank',
      accountNumber: '3020001006',
      country: 'NG',
      pin: '1234'
    });
    await db.updateTable('users').set({ kyc_tier: 2 }).where('id', '=', frankUser.id).execute();
    frankUser = (await authService.getUserById(frankUser.id))!;

    const devKeyFrank = await authService.registerDeviceKey(frankUser.id, frankKeys.publicKey, 'iPhone Secure Enclave');
    frankKeyId = devKeyFrank.id;

    // 3. Create Odumodu Ogumekpo (@ogumekpo)
    ogumekpoUser = await authService.createUser({
      email: 'ogumekpo.routing@example.com',
      phone: '+2348055667788',
      fullName: 'Odumodu Ogumekpo',
      username: 'ogumekpo',
      accountNumber: '3020001005',
      country: 'NG',
      pin: '1234'
    });

    // 4. Start local API server on dynamic port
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

  test('1. Account creation automatically provisions primary multi-chain embedded wallet', async () => {
    assert.ok(frankUser.evmAddress, 'Frank should have an evmAddress');
    assert.match(frankUser.evmAddress, /^0x[a-fA-F0-9]{40}$/, 'Frank evmAddress must be a valid 42-character 0x hex');
    assert.ok(frankUser.solanaAddress, 'Frank should have a solanaAddress');

    // Verify wallets table record
    const wallets = await walletService.getWalletsForUser(frankUser.id);
    assert.ok(wallets.length >= 1, 'Should have at least 1 wallet');
    const primary = wallets.find(w => w.isPrimary);
    assert.ok(primary, 'Must have a primary wallet');
    assert.equal(primary.walletType, 'EMBEDDED');
    assert.equal(primary.chainType, 'MULTI_CHAIN');
    assert.equal(primary.address, frankUser.evmAddress);
  });

  test('2. Web3 Wallet Management APIs: Sub-wallet creation, private key/seed import, and external connection', async () => {
    // 2a. Query wallets and summary
    const resGet = await fetch(`${baseUrl}/api/wallets?userId=${senderUser.id}`);
    assert.equal(resGet.status, 200);
    const dataGet = await resGet.json();
    assert.ok(dataGet.success);
    assert.ok(Array.isArray(dataGet.wallets));
    assert.ok(Array.isArray(dataGet.summary));

    // 2b. Create Embedded Sub-Wallet
    const resSub = await fetch(`${baseUrl}/api/wallets/create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: senderUser.id, label: 'DeFi Trading Sub' })
    });
    assert.equal(resSub.status, 201);
    const dataSub = await resSub.json();
    assert.ok(dataSub.success);
    assert.equal(dataSub.wallet.walletType, 'EMBEDDED');
    assert.equal(dataSub.wallet.label, 'DeFi Trading Sub');
    assert.match(dataSub.wallet.address, /^0x[a-fA-F0-9]{40}$/);

    // 2c. Import Wallet Key (Hex Private Key)
    const resImp = await fetch(`${baseUrl}/api/wallets/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: senderUser.id,
        privateKeyOrSeed: '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
        label: 'My Hardware Key'
      })
    });
    assert.equal(resImp.status, 201);
    const dataImp = await resImp.json();
    assert.ok(dataImp.success);
    assert.equal(dataImp.wallet.walletType, 'IMPORTED');
    assert.match(dataImp.wallet.address, /^0x[a-fA-F0-9]{40}$/);

    // 2d. Connect External Web3 Wallet (e.g. MetaMask)
    const externalMetaMask = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
    const resConn = await fetch(`${baseUrl}/api/wallets/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: senderUser.id,
        address: externalMetaMask,
        chainType: 'EVM',
        label: 'MetaMask Mobile'
      })
    });
    assert.equal(resConn.status, 201);
    const dataConn = await resConn.json();
    assert.ok(dataConn.success);
    assert.equal(dataConn.wallet.walletType, 'CONNECTED');
    assert.equal(dataConn.wallet.address.toLowerCase(), externalMetaMask.toLowerCase());

    // 2e. Resolve recipient wallet by @handle
    const resRes = await fetch(`${baseUrl}/api/wallets/resolve?identifier=@frank`);
    assert.equal(resRes.status, 200);
    const dataRes = await resRes.json();
    assert.ok(dataRes.success);
    assert.equal(dataRes.recipient.user.username, 'frank');
    assert.equal(dataRes.recipient.wallet.address, frankUser.evmAddress);
  });

  test('3. AI resolves attached wallet for @frank and drafts 50 USDC transfer plan without sender needing 0x address', async () => {
    // 3a. AI Tool: lookup_recipient
    const lookupResult = await agentToolExecutor.executeTool(
      'lookup_recipient',
      { query: '@frank' },
      senderUser.id
    );
    assert.equal(lookupResult.found, true);
    assert.equal(lookupResult.bestMatch.username, '@frank');
    assert.equal(lookupResult.bestMatch.walletAddress, frankUser.evmAddress);

    // 3b. AI Tool: draft_transfer_plan with 50 USDC to @frank
    const draftResult = await agentToolExecutor.executeTool(
      'draft_transfer_plan',
      { userId: senderUser.id, recipientIdentifier: '@frank', amountMinor: '5000', currency: 'USDC' },
      senderUser.id
    );
    assert.ok(draftResult.actionPlan || draftResult.planId);
    const plan = draftResult.actionPlan || (await actionPlanService.getPlan(draftResult.planId))!;
    assert.equal(plan.fromCurrency, 'USDC');
    assert.equal(plan.toCurrency, 'USDC');
    assert.equal(plan.fromAmountMinor, 5000n); // 50 USDC * 100

    // Ensure recipient wallet resolution step is attached
    const walletStep = plan.steps.find((s: any) => s.type === 'RESOLVE_RECIPIENT_WALLET');
    assert.ok(walletStep, 'Action Plan should have RESOLVE_RECIPIENT_WALLET step');
    assert.equal(walletStep.recipientAddress, frankUser.evmAddress);
    assert.equal(walletStep.recipientUserId, frankUser.id);
  });

  test('4. Gated Execution: 50 USDC is sent to @frank strictly upon PIN + Passkey authorization and credited to Frank', async () => {
    // 4a. Draft the 50 USDC transfer plan
    const draft = await agentToolExecutor.executeTool(
      'draft_transfer_plan',
      { userId: senderUser.id, recipientIdentifier: '@frank', amountMinor: '5000', currency: 'USDC' },
      senderUser.id
    );

    const plan = draft.actionPlan || (await actionPlanService.getPlan(draft.planId))!;
    const planHash = plan.planHash;

    // 4b. Reject execution with invalid PIN
    const resBadPin = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: senderUser.id,
        planId: plan.id,
        pin: '9999'
      })
    });
    assert.equal(resBadPin.status, 401);

    // 4c. Reject execution with missing Device Passkey
    const resNoPasskey = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: senderUser.id,
        planId: plan.id,
        pin: '1234'
      })
    });
    assert.equal(resNoPasskey.status, 401);

    // 4d. Authorize with valid PIN + Browser Enclave Passkey Signature
    const clientSig = signPlanWithDeviceKey(planHash, senderKeys.privateKey);
    const clientAuth = {
      planId: plan.id,
      planHash,
      deviceKeyId: senderKeyId,
      clientSignature: clientSig
    };

    const resConfirm = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: senderUser.id,
        planId: plan.id,
        pin: '1234',
        clientAuth
      })
    });
    assert.equal(resConfirm.status, 200);
    const dataConfirm = await resConfirm.json();
    assert.equal(dataConfirm.success, true);
    assert.equal(dataConfirm.saga.status, 'COMPLETED');

    // 4e. Verify Frank received 50 USDC
    const frankUsdcAcc = await ledgerService.getUserAccount(frankUser.id, 'USDC');
    const frankBal = await ledgerService.getAccountBalance(frankUsdcAcc.id);
    assert.equal(frankBal.balanceMinor, 5000n, 'Frank should have 5000 minor units of USDC (50 USDC)');

    // Verify Sender debited 50 USDC (started with 100 USDC = 10000 minor units)
    const senderUsdcAcc = await ledgerService.getUserAccount(senderUser.id, 'USDC');
    const senderBal = await ledgerService.getAccountBalance(senderUsdcAcc.id);
    assert.equal(senderBal.balanceMinor, 5000n, 'Sender should have 5000 minor units remaining');
  });

  test('5. Unified Value Account: Frank receives 50 USDC/USDT and instantly transfers out as Naira (NGN) without manual swaps or gas fees', async () => {
    // 5a. Deposit 50 USDT to Frank (in addition to 50 USDC)
    const frankUsdtAcc = await ledgerService.getUserAccount(frankUser.id, 'USDT');
    const reserveUsdt = await ledgerService.getSystemAccount('SETTLEMENT', 'USDT');
    await ledgerService.postTransaction({
      idempotencyKey: `fund_frank_usdt_${Date.now()}`,
      reference: 'FUND-FRANK-USDT',
      description: 'Deposit 50 USDT to Frank',
      entries: [
        { accountId: reserveUsdt.id, entryType: 'CREDIT', amountMinor: 5000n, currency: 'USDT', description: 'Reserve' },
        { accountId: frankUsdtAcc.id, entryType: 'DEBIT', amountMinor: 5000n, currency: 'USDT', description: 'Deposit' }
      ]
    });

    // Frank has 0 NGN cash!
    const frankNgnAcc = await ledgerService.getUserAccount(frankUser.id, 'NGN');
    const frankNgnBalBefore = await ledgerService.getAccountBalance(frankNgnAcc.id);
    assert.equal(frankNgnBalBefore.balanceMinor, 0n, 'Frank has 0 NGN cash');

    // 5b. Verify Frank Unified Value Portfolio recognizes the USDT and USDC holdings in NGN
    const fundingPlan = await unifiedBalanceService.planFunding(frankUser.id, 'NGN', 3_000_000n); // ₦30,000 NGN (minor = 3,000,000)
    assert.equal(fundingPlan.sufficient, true, 'Funding must be sufficient from Frank crypto holdings');
    assert.ok(fundingPlan.totalUnifiedAvailableTargetMinor > 70_000_00n, 'Frank unified portfolio recognises USDT value in NGN');
    assert.ok(fundingPlan.legs.length > 0, 'Must have auto-source conversion leg');
    assert.ok(fundingPlan.legs.some((l: any) => l.isConversion && (l.sourceCurrency === 'USDT' || l.sourceCurrency === 'USDC')));

    // 5c. Draft Transfer Plan for Frank to send ₦30,000 NGN to Ogumekpo
    const frankTransferDraft = await agentToolExecutor.executeTool(
      'draft_transfer_plan',
      { userId: frankUser.id, recipientIdentifier: '@ogumekpo', amountMinor: '3000000', currency: 'NGN' },
      frankUser.id
    );
    assert.ok(frankTransferDraft.actionPlan || frankTransferDraft.planId);
    const plan = frankTransferDraft.actionPlan || (await actionPlanService.getPlan(frankTransferDraft.planId))!;
    assert.equal(plan.toCurrency, 'NGN');

    // Verify auto-conversion step is included in the plan
    const convertStep = plan.steps.find((s: any) => s.isConversion || (s.fromCurrency !== s.toCurrency && s.type !== 'RESOLVE_RECIPIENT_WALLET'));
    assert.ok(convertStep, 'Plan should contain conversion leg to auto-convert crypto to NGN');
    assert.equal(convertStep.fromCurrency, 'USDT');
    assert.equal(convertStep.toCurrency, 'NGN');

    // 5d. Frank executes transfer with PIN + Passkey signature
    const frankSig = signPlanWithDeviceKey(plan.planHash, frankKeys.privateKey);
    const frankAuth = {
      planId: plan.id,
      planHash: plan.planHash,
      deviceKeyId: frankKeyId,
      clientSignature: frankSig
    };

    const resFrankExec = await fetch(`${baseUrl}/api/action-plans/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: frankUser.id,
        planId: plan.id,
        pin: '1234',
        clientAuth: frankAuth
      })
    });
    assert.equal(resFrankExec.status, 200);
    const dataFrankExec = await resFrankExec.json();
    assert.equal(dataFrankExec.success, true);
    assert.equal(dataFrankExec.saga.status, 'COMPLETED');

    // 5e. Verify Odumodu Ogumekpo received ₦30,000 NGN!
    const ogumekpoNgnAcc = await ledgerService.getUserAccount(ogumekpoUser.id, 'NGN');
    const ogumekpoBal = await ledgerService.getAccountBalance(ogumekpoNgnAcc.id);
    assert.equal(ogumekpoBal.balanceMinor, 3_000_000n, 'Ogumekpo should have received ₦30,000 NGN');

    // Verify Frank USDT was debited accordingly
    const frankUsdtBalAfter = await ledgerService.getAccountBalance(frankUsdtAcc.id);
    assert.ok(frankUsdtBalAfter.balanceMinor < 5000n, 'Frank USDT should be debited to cover the NGN transfer');
  });
});
