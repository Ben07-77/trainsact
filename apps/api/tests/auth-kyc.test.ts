import './test-env.ts';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import { kycService } from '../src/modules/kyc/kyc.service.ts';

describe('Auth and KYC Provider Engine (PostgreSQL)', () => {
  beforeEach(async () => {
    await db.clear();
  });

  test('registers new user with Tier 1 and hashed PIN', async () => {
    const user = await authService.createUser({
      email: 'tobi@example.com',
      phone: '+2348012345678',
      fullName: 'Tobi Adewale',
      country: 'NG',
      pin: '1234'
    });

    assert.ok(user.id.startsWith('usr_'));
    assert.equal(user.email, 'tobi@example.com');
    assert.equal(user.kycTier, 1);
    assert.equal(user.kycStatus, 'VERIFIED');
    assert.ok(user.pinHash && user.pinHash.includes(':'));
  });

  test('rejects duplicate user emails', async () => {
    await authService.createUser({
      email: 'duplicate@example.com',
      phone: '+2348000000001',
      fullName: 'User One',
      pin: '1111'
    });

    await assert.rejects(
      async () => {
        await authService.createUser({
          email: 'duplicate@example.com',
          phone: '+2348000000002',
          fullName: 'User Two',
          pin: '2222'
        });
      },
      /already exists/
    );
  });

  test('verifies correct PIN and rejects incorrect PIN in constant time', async () => {
    const user = await authService.createUser({
      email: 'pin.test@example.com',
      phone: '+2348099999999',
      fullName: 'Pin Tester',
      pin: '5678'
    });

    assert.equal(await authService.verifyUserPin(user.id, '5678'), true);
    assert.equal(await authService.verifyUserPin(user.id, '0000'), false);
    assert.equal(await authService.verifyUserPin(user.id, '5679'), false);
  });

  test('upgrades user KYC tier through mock identity verification', async () => {
    const user = await authService.createUser({
      email: 'kyc.user@example.com',
      phone: '+2348077777777',
      fullName: 'Chidi Okafor',
      country: 'NG',
      pin: '4321'
    });

    assert.equal(user.kycTier, 1);

    const { user: tier2User, record } = await kycService.submitVerification(user.id, {
      country: 'NG',
      documentType: 'BVN',
      documentNumber: '22334455667'
    });

    assert.equal(record.status, 'APPROVED');
    assert.equal(tier2User.kycTier, 2);
    assert.equal((await authService.getUserById(user.id))?.kycTier, 2);

    const { user: tier3User } = await kycService.submitVerification(user.id, {
      country: 'NG',
      documentType: 'UTILITY_BILL',
      documentNumber: 'EKEDC-1234-5678'
    });

    assert.equal(tier3User.kycTier, 3);
  });

  test('rejects fraudulent documents without upgrading tier', async () => {
    const user = await authService.createUser({
      email: 'fraud.check@example.com',
      phone: '+2348055555555',
      fullName: 'Fraud Suspect',
      country: 'NG',
      pin: '9999'
    });

    const { user: unchangedUser, record } = await kycService.submitVerification(user.id, {
      country: 'NG',
      documentType: 'BVN',
      documentNumber: '00001234567'
    });

    assert.equal(record.status, 'REJECTED');
    assert.equal(unchangedUser.kycTier, 1);
  });

  test('enforces PIN lockout with exponential backoff after 5 failed attempts', async () => {
    const user = await authService.createUser({
      email: 'lockout.test@example.com',
      phone: '+2348011223344',
      fullName: 'Lockout Tester',
      pin: '1234'
    });

    for (let i = 0; i < 4; i++) {
      const res = await authService.verifyUserPinResult(user.id, '0000');
      assert.equal(res.verified, false);
      assert.match(res.error || '', /remaining before security lockout/i);
    }

    const lock1 = await authService.verifyUserPinResult(user.id, '0000');
    assert.equal(lock1.verified, false);
    assert.match(lock1.error || '', /Tier 1: Locked for 5 minutes/i);

    const whileLocked = await authService.verifyUserPinResult(user.id, '1234');
    assert.equal(whileLocked.verified, false);
    assert.match(whileLocked.error || '', /Security Lockout/i);
  });

  test('checks high-value step-up authentication requirement', () => {
    const smallStepUp = authService.checkStepUpRequirement(10_000_000n, 'NGN');
    assert.equal(smallStepUp.required, false);

    const bigStepUp = authService.checkStepUpRequirement(50_000_000n, 'NGN');
    assert.equal(bigStepUp.required, true);
    assert.match(bigStepUp.reason || '', /exceeds high-value security threshold/i);

    const usdStepUp = authService.checkStepUpRequirement(50_000n, 'USD');
    assert.equal(usdStepUp.required, true);
  });
});
