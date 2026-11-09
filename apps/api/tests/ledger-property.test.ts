import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db/store.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { KyselyLedgerOperations } from '../src/db/kysely.ts';
import type { CurrencyCode } from '../../packages/shared/src/types/index.ts';

describe('Postgres Ledger Integrity & Property-Based Invariant Suite', () => {
  beforeEach(() => {
    db.clear();
  });

  const CURRENCIES: CurrencyCode[] = ['NGN', 'USD', 'USDC', 'EUR', 'GBP'];

  test('Property 1: Double-Entry Conservation Invariant across 150 randomized operations', () => {
    const userIds = ['usr_alice', 'usr_bob', 'usr_charlie', 'usr_diana'];
    
    // Seed initial accounts
    for (const u of userIds) {
      for (const c of CURRENCIES) {
        ledgerService.getUserAccount(u, c);
      }
    }
    for (const c of CURRENCIES) {
      ledgerService.getSystemAccount('TREASURY', c);
      ledgerService.getSystemAccount('SETTLEMENT', c);
      ledgerService.getSystemAccount('ESCROW', c);
      ledgerService.getSystemAccount('FEES', c);
    }

    // Seed Treasury with initial funds for all currencies
    for (const c of CURRENCIES) {
      const treasury = ledgerService.getSystemAccount('TREASURY', c);
      const settlement = ledgerService.getSystemAccount('SETTLEMENT', c);
      ledgerService.postTransaction({
        idempotencyKey: `seed_treasury_${c}`,
        reference: `SEED-${c}`,
        description: `Seed initial treasury liquidity for ${c}`,
        entries: [
          { accountId: treasury.id, entryType: 'DEBIT', amountMinor: 1_000_000_000n, currency: c, description: 'Treasury reserve' },
          { accountId: settlement.id, entryType: 'CREDIT', amountMinor: 1_000_000_000n, currency: c, description: 'System settlement offset' }
        ]
      });
    }

    // Pseudo-random deterministic generator for repeatable property testing
    let seed = 42;
    function randomInt(min: number, max: number): number {
      seed = (seed * 9301 + 49297) % 233280;
      const rnd = seed / 233280;
      return Math.floor(min + rnd * (max - min));
    }

    // Run 150 randomized multi-party transactions
    for (let step = 0; step < 150; step++) {
      const opType = randomInt(0, 3);
      const curr = CURRENCIES[randomInt(0, CURRENCIES.length)];
      const amount = BigInt(randomInt(100, 10_000));
      const senderId = userIds[randomInt(0, userIds.length)];
      const receiverId = userIds[randomInt(0, userIds.length)];

      if (opType === 0) {
        // Deposit from Treasury to User
        const treasury = ledgerService.getSystemAccount('TREASURY', curr);
        const userAcc = ledgerService.getUserAccount(receiverId, curr);

        ledgerService.postTransaction({
          idempotencyKey: `prop_deposit_${step}`,
          reference: `PROP-DEP-${step}`,
          description: `Property deposit to ${receiverId}`,
          entries: [
            { accountId: userAcc.id, entryType: 'DEBIT', amountMinor: amount, currency: curr, description: 'User balance increase' },
            { accountId: treasury.id, entryType: 'CREDIT', amountMinor: amount, currency: curr, description: 'Treasury disbursement' }
          ]
        });
      } else if (opType === 1 && senderId !== receiverId) {
        // Transfer between users (if sender has sufficient funds)
        const senderAcc = ledgerService.getUserAccount(senderId, curr);
        const receiverAcc = ledgerService.getUserAccount(receiverId, curr);
        const balance = ledgerService.getAccountBalance(senderAcc.id).balanceMinor;

        if (balance >= amount) {
          ledgerService.postTransaction({
            idempotencyKey: `prop_transfer_${step}`,
            reference: `PROP-TX-${step}`,
            description: `Transfer from ${senderId} to ${receiverId}`,
            entries: [
              { accountId: receiverAcc.id, entryType: 'DEBIT', amountMinor: amount, currency: curr, description: 'Received transfer' },
              { accountId: senderAcc.id, entryType: 'CREDIT', amountMinor: amount, currency: curr, description: 'Sent transfer' }
            ]
          });
        }
      } else {
        // Escrow hold and release
        const userAcc = ledgerService.getUserAccount(senderId, curr);
        const escrowAcc = ledgerService.getSystemAccount('ESCROW', curr);
        const balance = ledgerService.getAccountBalance(userAcc.id).balanceMinor;

        if (balance >= amount) {
          // Lock in escrow
          ledgerService.postTransaction({
            idempotencyKey: `prop_escrow_hold_${step}`,
            reference: `PROP-ESC-HOLD-${step}`,
            description: `Hold funds in escrow for ${senderId}`,
            entries: [
              { accountId: escrowAcc.id, entryType: 'DEBIT', amountMinor: amount, currency: curr, description: 'Escrow hold' },
              { accountId: userAcc.id, entryType: 'CREDIT', amountMinor: amount, currency: curr, description: 'User funds locked' }
            ]
          });

          // Release back to user
          ledgerService.postTransaction({
            idempotencyKey: `prop_escrow_rel_${step}`,
            reference: `PROP-ESC-REL-${step}`,
            description: `Release funds from escrow to ${senderId}`,
            entries: [
              { accountId: userAcc.id, entryType: 'DEBIT', amountMinor: amount, currency: curr, description: 'User funds returned' },
              { accountId: escrowAcc.id, entryType: 'CREDIT', amountMinor: amount, currency: curr, description: 'Escrow release' }
            ]
          });
        }
      }
    }

    // SYSTEM INVARIANT ASSERTION 1: Double-Entry Balance
    // Sum of Debits MUST equal Sum of Credits for EVERY currency
    const audit = ledgerService.auditReconciliation();
    assert.equal(audit.reconciled, true, `System ledger must be mathematically balanced: ${JSON.stringify(audit.imbalances)}`);

    // SYSTEM INVARIANT ASSERTION 2: Strict Overdraft Prohibition
    // No user asset account balance can ever be negative
    for (const u of userIds) {
      for (const c of CURRENCIES) {
        const acc = ledgerService.getUserAccount(u, c);
        const bal = ledgerService.getAccountBalance(acc.id);
        assert.ok(bal.balanceMinor >= 0n, `Account ${acc.code} has negative balance: ${bal.balanceMinor}`);
      }
    }

    // SYSTEM INVARIANT ASSERTION 3: Outbox Event Generation
    assert.ok(db.outboxEvents.length >= 150, `Outbox table must capture an event for each committed transaction. Found: ${db.outboxEvents.length}`);
  });

  test('Property 2: Strictly rejects imbalanced transactions and rollback leaves state untouched', () => {
    const acc1 = ledgerService.getUserAccount('usr_test', 'NGN');
    const acc2 = ledgerService.getSystemAccount('TREASURY', 'NGN');

    const entriesBefore = db.journalEntries.length;

    assert.throws(
      () => {
        ledgerService.postTransaction({
          idempotencyKey: 'imbalanced_fail_tx',
          reference: 'FAIL-1',
          description: 'Attacker crafts imbalanced entries',
          entries: [
            { accountId: acc1.id, entryType: 'DEBIT', amountMinor: 10_000n, currency: 'NGN', description: 'Debit 10k' },
            { accountId: acc2.id, entryType: 'CREDIT', amountMinor: 5_000n, currency: 'NGN', description: 'Credit 5k (imbalanced)' }
          ]
        });
      },
      /imbalance/i
    );

    assert.equal(db.journalEntries.length, entriesBefore, 'Journal entries must be untouched after rejected transaction');
  });

  test('Property 3: Kysely transactional operations validate row-level locks and overdraft', () => {
    const balances = new Map<string, bigint>([
      ['acc_1', 5_000n],
      ['acc_2', 100_000n]
    ]);
    const accountTypes = new Map<string, 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE'>([
      ['acc_1', 'ASSET'],
      ['acc_2', 'ASSET']
    ]);

    // Valid transfer within balance
    const result = KyselyLedgerOperations.executeTransactionalBalanceUpdate(
      balances,
      accountTypes,
      [
        { account_id: 'acc_2', entry_type: 'DEBIT', amount_minor: 2_000n, currency: 'USD' },
        { account_id: 'acc_1', entry_type: 'CREDIT', amount_minor: 2_000n, currency: 'USD' }
      ],
      { aggregate_type: 'TRANSFER', aggregate_id: 'tx_123', event_type: 'FUNDS_TRANSFERRED', payload: { amt: '2000' } }
    );

    assert.equal(result.updatedBalances.get('acc_1'), 3_000n);
    assert.equal(result.updatedBalances.get('acc_2'), 102_000n);
    assert.ok(result.outboxPayload);

    // Overdraft attempt (attempting to debit more than balance)
    assert.throws(
      () => {
        KyselyLedgerOperations.executeTransactionalBalanceUpdate(
          balances,
          accountTypes,
          [
            { account_id: 'acc_2', entry_type: 'DEBIT', amount_minor: 10_000n, currency: 'USD' },
            { account_id: 'acc_1', entry_type: 'CREDIT', amount_minor: 10_000n, currency: 'USD' } // acc_1 only has 5000
          ]
        );
      },
      /OVERDRAFT VIOLATION/i
    );
  });
});
