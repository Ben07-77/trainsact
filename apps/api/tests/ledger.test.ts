import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';

describe('Double-Entry Ledger Engine & Financial Integrity', () => {
  beforeEach(() => {
    db.clear();
  });

  test('creates accounts and records a balanced deposit transaction', () => {
    const userNgnAccount = ledgerService.getUserAccount('user_1', 'NGN');
    const sysSettlement = ledgerService.getSystemAccount('SETTLEMENT', 'NGN');

    // Deposit ₦500,000.00 (50,000,000 kobo)
    // In accounting: Asset account is DEBITED to increase balance.
    // Settlement Liability/Clearing account is CREDITED.
    const txn = ledgerService.postTransaction({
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

    const userBalance = ledgerService.getAccountBalance(userNgnAccount.id);
    assert.equal(userBalance.balanceMinor, 50_000_000n);
    assert.equal(userBalance.formatted, '₦500,000.00');

    const audit = ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
  });

  test('strictly rejects imbalanced transactions (debits != credits)', () => {
    const userNgnAccount = ledgerService.getUserAccount('user_1', 'NGN');
    const sysSettlement = ledgerService.getSystemAccount('SETTLEMENT', 'NGN');

    assert.throws(
      () => {
        ledgerService.postTransaction({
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
              amountMinor: 8_000n, // Mismatch!
              currency: 'NGN',
              description: 'Credit 80 NGN'
            }
          ]
        });
      },
      /Double-entry imbalance in NGN/
    );
  });

  test('strictly rejects attempts to overdraft asset accounts', () => {
    const userNgnAccount = ledgerService.getUserAccount('user_1', 'NGN');
    const sysSettlement = ledgerService.getSystemAccount('SETTLEMENT', 'NGN');

    // Deposit ₦10,000 (1,000,000 kobo)
    ledgerService.postTransaction({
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

    // Attempt to spend ₦15,000 (1,500,000 kobo)
    assert.throws(
      () => {
        ledgerService.postTransaction({
          idempotencyKey: 'idemp_overdraft',
          reference: 'OVERDRAFT-001',
          description: 'Spend more than balance',
          entries: [
            {
              accountId: userNgnAccount.id,
              entryType: 'CREDIT',
              amountMinor: 1_500_000n, // Would reduce balance to -₦5,000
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

    // Verify balance remains exactly ₦10,000
    const balance = ledgerService.getAccountBalance(userNgnAccount.id);
    assert.equal(balance.balanceMinor, 1_000_000n);
  });

  test('enforces idempotency so duplicate requests are idempotent and balance is untouched', () => {
    const userNgnAccount = ledgerService.getUserAccount('user_1', 'NGN');
    const sysSettlement = ledgerService.getSystemAccount('SETTLEMENT', 'NGN');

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

    const firstRun = ledgerService.postTransaction(txInput);
    const secondRun = ledgerService.postTransaction(txInput); // Duplicate call with same idempotency key

    assert.equal(firstRun.id, secondRun.id);
    const balance = ledgerService.getAccountBalance(userNgnAccount.id);
    assert.equal(balance.balanceMinor, 5_000_000n, 'Balance should only be credited once');
    assert.equal(db.journalEntries.length, 2, 'Only 2 journal entries should exist');
  });

  test('reconciles multi-leg cross-currency conversions and audit passes', () => {
    const userNgn = ledgerService.getUserAccount('user_1', 'NGN');
    const userUsdc = ledgerService.getUserAccount('user_1', 'USDC');
    const escrowNgn = ledgerService.getSystemAccount('ESCROW', 'NGN');
    const treasuryUsdc = ledgerService.getSystemAccount('TREASURY', 'USDC');

    // Step 1: User deposits ₦200,000
    const sysSettlementNgn = ledgerService.getSystemAccount('SETTLEMENT', 'NGN');
    ledgerService.postTransaction({
      idempotencyKey: 'tx_dep_200k',
      reference: 'DEP-200K',
      description: 'Initial deposit',
      entries: [
        { accountId: userNgn.id, entryType: 'DEBIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'Deposit' },
        { accountId: sysSettlementNgn.id, entryType: 'CREDIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'Settlement' }
      ]
    });

    // Also fund treasury with $1,000 USDC
    const sysSettlementUsdc = ledgerService.getSystemAccount('SETTLEMENT', 'USDC');
    ledgerService.postTransaction({
      idempotencyKey: 'tx_fund_treasury',
      reference: 'FUND-TREASURY',
      description: 'Capitalize treasury',
      entries: [
        { accountId: treasuryUsdc.id, entryType: 'DEBIT', amountMinor: 100_000n, currency: 'USDC', description: 'Treasury reserve' },
        { accountId: sysSettlementUsdc.id, entryType: 'CREDIT', amountMinor: 100_000n, currency: 'USDC', description: 'Settlement' }
      ]
    });

    // Step 2: Swap ₦200,000 for $131.25 USDC (13,125 cents)
    // Leg 1 (NGN): User NGN (Credit 20M) -> Escrow NGN (Debit 20M)
    // Leg 2 (USDC): Treasury USDC (Credit 13,125) -> User USDC (Debit 13,125)
    ledgerService.postTransaction({
      idempotencyKey: 'tx_swap_ngn_usdc',
      reference: 'SWAP-001',
      description: 'Swap NGN to USDC',
      entries: [
        // NGN leg
        { accountId: userNgn.id, entryType: 'CREDIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'Deduct NGN' },
        { accountId: escrowNgn.id, entryType: 'DEBIT', amountMinor: 20_000_000n, currency: 'NGN', description: 'Escrow NGN' },
        // USDC leg
        { accountId: treasuryUsdc.id, entryType: 'CREDIT', amountMinor: 13_125n, currency: 'USDC', description: 'Deduct from Treasury' },
        { accountId: userUsdc.id, entryType: 'DEBIT', amountMinor: 13_125n, currency: 'USDC', description: 'Credit User USDC' }
      ]
    });

    // Balances check
    assert.equal(ledgerService.getAccountBalance(userNgn.id).balanceMinor, 0n);
    assert.equal(ledgerService.getAccountBalance(userUsdc.id).balanceMinor, 13_125n);
    assert.equal(ledgerService.getAccountBalance(userUsdc.id).formatted, 'USDC 131.25');

    // Whole system audit check
    const audit = ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true);
    assert.deepEqual(audit.imbalances, {});
  });
});
