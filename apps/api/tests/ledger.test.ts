import './test-env.ts';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { getDb } from '../src/db/kysely.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { authService } from '../src/modules/auth/auth.service.ts';

describe('Double-Entry Ledger Engine & Financial Integrity (PostgreSQL)', () => {
  let userId: string;

  beforeEach(async () => {
    await db.clear();
    const user = await authService.createUser({
      email: 'ledger.test@example.com',
      phone: '+2348000001001',
      fullName: 'Ledger Test User',
      pin: '1234'
    });
    userId = user.id;
  });

  test('creates accounts and records a balanced deposit transaction', async () => {
    const userNgnAccount = await ledgerService.getUserAccount(userId, 'NGN');
    const sysSettlement = await ledgerService.getSystemAccount('SETTLEMENT', 'NGN');

    const txn = await ledgerService.postTransaction({
      idempotencyKey: 'idemp_dep_001',
      reference: 'DEP-2026-0001',
      description: 'Bank transfer deposit ₦500,000',
      entries: [
        {
          accountId: userNgnAccount.id,
          entryType: 'DEBIT',
          amountMinor: 50_000_000n,
          currency: 'NGN',
          description: 'User wallet deposit credit'
        },
        {
          accountId: sysSettlement.id,
          entryType: 'CREDIT',
          amountMinor: 50_000_000n,
          currency: 'NGN',
          description: 'Clearing settlement credit'
        }
      ]
    });

    assert.ok(txn.id.startsWith('txn_'));
    assert.equal(txn.entries.length, 2);

    const userBalance = await ledgerService.getAccountBalance(userNgnAccount.id);
    assert.equal(userBalance.balanceMinor, 50_000_000n);
    assert.equal(userBalance.formatted, '₦500,000.00');

    const audit = await ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });

  test('strictly rejects imbalanced transactions (debits != credits)', async () => {
    const userNgnAccount = await ledgerService.getUserAccount(userId, 'NGN');
    const sysSettlement = await ledgerService.getSystemAccount('SETTLEMENT', 'NGN');

    await assert.rejects(
      async () => {
        await ledgerService.postTransaction({
          idempotencyKey: 'idemp_err_001',
          reference: 'ERR-001',
          description: 'Broken transaction',
          entries: [
            {
              accountId: userNgnAccount.id,
              entryType: 'DEBIT',
              amountMinor: 10_000n,
              currency: 'NGN',
              description: 'Debit 100 NGN'
            },
            {
              accountId: sysSettlement.id,
              entryType: 'CREDIT',
              amountMinor: 8_000n,
              currency: 'NGN',
              description: 'Credit 80 NGN'
            }
          ]
        });
      },
      /Double-entry imbalance in NGN/
    );
  });

  test('strictly rejects attempts to overdraft asset accounts', async () => {
    const userNgnAccount = await ledgerService.getUserAccount(userId, 'NGN');
    const sysSettlement = await ledgerService.getSystemAccount('SETTLEMENT', 'NGN');

    await ledgerService.postTransaction({
      idempotencyKey: 'idemp_init',
      reference: 'INIT-001',
      description: 'Initial deposit',
      entries: [
        {
          accountId: userNgnAccount.id,
          entryType: 'DEBIT',
          amountMinor: 1_000_000n,
          currency: 'NGN',
          description: 'Fund wallet'
        },
        {
          accountId: sysSettlement.id,
          entryType: 'CREDIT',
          amountMinor: 1_000_000n,
          currency: 'NGN',
          description: 'Offset'
        }
      ]
    });

    await assert.rejects(
      async () => {
        await ledgerService.postTransaction({
          idempotencyKey: 'idemp_overdraft',
          reference: 'OVERDRAFT-001',
          description: 'Spend more than balance',
          entries: [
            {
              accountId: userNgnAccount.id,
              entryType: 'CREDIT',
              amountMinor: 1_500_000n,
              currency: 'NGN',
              description: 'Attempted withdrawal'
            },
            {
              accountId: sysSettlement.id,
              entryType: 'DEBIT',
              amountMinor: 1_500_000n,
              currency: 'NGN',
              description: 'Payout offset'
            }
          ]
        });
      },
      /Insufficient funds/
    );

    const balance = await ledgerService.getAccountBalance(userNgnAccount.id);
    assert.equal(balance.balanceMinor, 1_000_000n);
  });

  test('enforces idempotency so duplicate requests are idempotent and balance is untouched', async () => {
    const userNgnAccount = await ledgerService.getUserAccount(userId, 'NGN');
    const sysSettlement = await ledgerService.getSystemAccount('SETTLEMENT', 'NGN');

    const txInput = {
      idempotencyKey: 'idemp_dup_test',
      reference: 'DUP-001',
      description: 'Deposit ₦50,000',
      entries: [
        {
          accountId: userNgnAccount.id,
          entryType: 'DEBIT' as const,
          amountMinor: 5_000_000n,
          currency: 'NGN' as const,
          description: 'Wallet credit'
        },
        {
          accountId: sysSettlement.id,
          entryType: 'CREDIT' as const,
          amountMinor: 5_000_000n,
          currency: 'NGN' as const,
          description: 'Offset'
        }
      ]
    };

    const firstRun = await ledgerService.postTransaction(txInput);
    const secondRun = await ledgerService.postTransaction(txInput);

    assert.equal(firstRun.id, secondRun.id);
    const balance = await ledgerService.getAccountBalance(userNgnAccount.id);
    assert.equal(balance.balanceMinor, 5_000_000n, 'Balance should only be credited once');

    const kysely = await getDb();
    const entries = await kysely.selectFrom('ledger_entries').selectAll().execute();
    assert.equal(entries.length, 2, 'Only 2 journal entries should exist in Postgres');
  });

  test('reconciles multi-leg cross-currency conversions and audit passes', async () => {
    const userNgn = await ledgerService.getUserAccount(userId, 'NGN');
    const userUsdc = await ledgerService.getUserAccount(userId, 'USDC');
    const escrowNgn = await ledgerService.getSystemAccount('ESCROW', 'NGN');
    const treasuryUsdc = await ledgerService.getSystemAccount('TREASURY', 'USDC');
    const sysSettlementNgn = await ledgerService.getSystemAccount('SETTLEMENT', 'NGN');
    const sysSettlementUsdc = await ledgerService.getSystemAccount('SETTLEMENT', 'USDC');

    await ledgerService.postTransaction({
      idempotencyKey: 'tx_dep_200k',
      reference: 'DEP-200K',
      description: 'Initial deposit',
      entries: [
        { accountId: userNgn.id, entryType: 'DEBIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'Deposit' },
        { accountId: sysSettlementNgn.id, entryType: 'CREDIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'Settlement' }
      ]
    });

    await ledgerService.postTransaction({
      idempotencyKey: 'tx_fund_treasury',
      reference: 'FUND-TREASURY',
      description: 'Capitalize treasury',
      entries: [
        { accountId: treasuryUsdc.id, entryType: 'DEBIT', amountMinor: 100_000n, currency: 'USDC', description: 'Treasury reserve' },
        { accountId: sysSettlementUsdc.id, entryType: 'CREDIT', amountMinor: 100_000n, currency: 'USDC', description: 'Settlement' }
      ]
    });

    await ledgerService.postTransaction({
      idempotencyKey: 'tx_swap_ngn_usdc',
      reference: 'SWAP-001',
      description: 'Swap NGN to USDC',
      entries: [
        { accountId: userNgn.id, entryType: 'CREDIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'Deduct NGN' },
        { accountId: escrowNgn.id, entryType: 'DEBIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'Escrow NGN' },
        { accountId: treasuryUsdc.id, entryType: 'CREDIT', amountMinor: 13_125n, currency: 'USDC', description: 'Deduct from Treasury' },
        { accountId: userUsdc.id, entryType: 'DEBIT', amountMinor: 13_125n, currency: 'USDC', description: 'Credit User USDC' }
      ]
    });

    assert.equal((await ledgerService.getAccountBalance(userNgn.id)).balanceMinor, 0n);
    assert.equal((await ledgerService.getAccountBalance(userUsdc.id)).balanceMinor, 13_125n);
    assert.equal((await ledgerService.getAccountBalance(userUsdc.id)).formatted, 'USDC 131.25');

    const audit = await ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
    assert.deepEqual(audit.imbalances, {});
  });
});
