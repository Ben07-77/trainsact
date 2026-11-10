import './test-env.ts';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { db } from '../src/db/store.ts';
import {
  initDatabase,
  closeDatabase,
  executeRawSql,
  getDb,
  getDatabaseEngineInfo
} from '../src/db/kysely.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { authService } from '../src/modules/auth/auth.service.ts';

async function seedUser(tag: string): Promise<string> {
  const user = await authService.createUser({
    email: `${tag}@example.com`,
    phone: `+234800${String(Math.floor(Math.random() * 9000000 + 1000000))}`,
    fullName: `SQL Test ${tag}`,
    pin: '1234'
  });
  return user.id;
}

describe('PostgreSQL Engine Constraints, Triggers & Restart Persistence (Gate 0)', () => {
  beforeEach(async () => {
    await db.clear();
  });

  test('verifies runtime engine is real PostgreSQL (PGlite / Postgres, not MemoryStore)', () => {
    const info = getDatabaseEngineInfo();
    assert.equal(info.isRealPostgres, true);
    assert.ok(info.mode === 'embedded-pglite' || info.mode === 'external-postgres');
  });

  test('balanced SQL commit succeeds while imbalanced SQL transaction fails at COMMIT (trg_ledger_entries_balanced)', async () => {
    const userId = await seedUser('sql_bal_user');
    const userAcc = await ledgerService.getUserAccount(userId, 'NGN');
    const settlementAcc = await ledgerService.getSystemAccount('SETTLEMENT', 'NGN');
    const kysely = await getDb();

    // 1. Balanced SQL transaction commits cleanly via deferred trigger
    await kysely.transaction().execute(async (trx) => {
      await trx
        .insertInto('transactions')
        .values({
          id: 'txn_sql_ok',
          idempotency_key: 'idemp_sql_ok',
          reference: 'SQL-OK-1',
          description: 'Balanced SQL test'
        })
        .execute();

      await trx
        .insertInto('ledger_entries')
        .values([
          {
            id: 'le_sql_ok_1',
            transaction_id: 'txn_sql_ok',
            account_id: userAcc.id,
            entry_type: 'DEBIT',
            amount_minor: '25000',
            amount_numeric: '25000',
            currency: 'NGN',
            description: 'Credit user'
          },
          {
            id: 'le_sql_ok_2',
            transaction_id: 'txn_sql_ok',
            account_id: settlementAcc.id,
            entry_type: 'CREDIT',
            amount_minor: '25000',
            amount_numeric: '25000',
            currency: 'NGN',
            description: 'Offset settlement'
          }
        ])
        .execute();
    });

    // 2. Imbalanced transaction fails when deferred trigger fires at COMMIT
    await assert.rejects(
      async () => {
        await kysely.transaction().execute(async (trx) => {
          await trx
            .insertInto('transactions')
            .values({
              id: 'txn_sql_bad',
              idempotency_key: 'idemp_sql_bad',
              reference: 'SQL-BAD-1',
              description: 'Imbalanced SQL test'
            })
            .execute();

          await trx
            .insertInto('ledger_entries')
            .values({
              id: 'le_sql_bad_1',
              transaction_id: 'txn_sql_bad',
              account_id: userAcc.id,
              entry_type: 'DEBIT',
              amount_minor: '50000',
              amount_numeric: '50000',
              currency: 'NGN',
              description: 'Unbalanced single leg'
            })
            .execute();
        });
      },
      (err: Error) => /debits.*credits|imbalanced|constraint|trigger|balance/i.test(err.message)
    );
  });

  test('ledger_entries rejects UPDATE and DELETE (trg_ledger_entries_immutable)', async () => {
    const userId = await seedUser('sql_imm_user');
    const userAcc = await ledgerService.getUserAccount(userId, 'USD');
    const settlementAcc = await ledgerService.getSystemAccount('SETTLEMENT', 'USD');

    const txn = await ledgerService.postTransaction({
      idempotencyKey: 'idemp_imm_test',
      reference: 'IMM-1',
      description: 'Immutability test entry',
      entries: [
        { accountId: userAcc.id, entryType: 'DEBIT', amountMinor: 10_00n, currency: 'USD', description: 'Deposit' },
        { accountId: settlementAcc.id, entryType: 'CREDIT', amountMinor: 10_00n, currency: 'USD', description: 'Settlement' }
      ]
    });

    const entryId = txn.entries[0].id;

    await assert.rejects(
      () => executeRawSql(`UPDATE ledger_entries SET amount_minor = 99999 WHERE id = $1`, [entryId]),
      (err: Error) => /append-only|immutable|permission|denied|update/i.test(err.message)
    );

    await assert.rejects(
      () => executeRawSql(`DELETE FROM ledger_entries WHERE id = $1`, [entryId]),
      (err: Error) => /append-only|immutable|permission|denied|delete/i.test(err.message)
    );
  });

  test('account_balances rejects negative balance_minor on ASSET accounts (chk_asset_balance_non_negative)', async () => {
    const userId = await seedUser('sql_neg_user');
    const userAcc = await ledgerService.getUserAccount(userId, 'NGN');

    await assert.rejects(
      () =>
        executeRawSql(
          `UPDATE account_balances SET balance_minor = -1 WHERE account_id = $1`,
          [userAcc.id]
        ),
      (err: Error) => /chk_asset_balance_non_negative|check constraint|violates/i.test(err.message)
    );
  });

  test('transactions rejects duplicate idempotency_key at the PostgreSQL UNIQUE constraint level', async () => {
    const userId = await seedUser('sql_idemp_user');
    const userAcc = await ledgerService.getUserAccount(userId, 'USD');
    const settlementAcc = await ledgerService.getSystemAccount('SETTLEMENT', 'USD');

    await ledgerService.postTransaction({
      idempotencyKey: 'unique_sql_key_001',
      reference: 'UNQ-1',
      description: 'First write',
      entries: [
        { accountId: userAcc.id, entryType: 'DEBIT', amountMinor: 500n, currency: 'USD', description: 'Credit' },
        { accountId: settlementAcc.id, entryType: 'CREDIT', amountMinor: 500n, currency: 'USD', description: 'Offset' }
      ]
    });

    await assert.rejects(
      () =>
        executeRawSql(
          `INSERT INTO transactions (id, idempotency_key, reference, description) VALUES ($1, $2, $3, $4)`,
          ['txn_dup_sql', 'unique_sql_key_001', 'UNQ-DUP', 'Duplicate key write']
        ),
      (err: Error) => /duplicate key|unique constraint/i.test(err.message)
    );
  });

  test('preserves exact 18-decimal NUMERIC(78, 0) precision without floating-point rounding', async () => {
    const userId = await seedUser('sql_wei_user');
    const userUsdc = await ledgerService.getUserAccount(userId, 'USDC');
    const settlementUsdc = await ledgerService.getSystemAccount('SETTLEMENT', 'USDC');

    const exact18DecimalUnits = 1_000_000_000_000_000_001n; // 1.000000000000000001e18

    await ledgerService.postTransaction({
      idempotencyKey: 'idemp_wei_precision',
      reference: 'WEI-18DEC',
      description: '18-decimal precision round-trip',
      entries: [
        {
          accountId: userUsdc.id,
          entryType: 'DEBIT',
          amountMinor: 100n,
          amountNumeric: exact18DecimalUnits,
          currency: 'USDC',
          description: 'User wei credit'
        },
        {
          accountId: settlementUsdc.id,
          entryType: 'CREDIT',
          amountMinor: 100n,
          amountNumeric: exact18DecimalUnits,
          currency: 'USDC',
          description: 'Settlement wei offset'
        }
      ]
    });

    const kysely = await getDb();
    const balRow = await kysely
      .selectFrom('account_balances')
      .select(['balance_minor', 'balance_numeric'])
      .where('account_id', '=', userUsdc.id)
      .executeTakeFirstOrThrow();

    assert.equal(balRow.balance_minor.toString(), '100');
    assert.equal(balRow.balance_numeric.toString(), '1000000000000000001');
  });

  test('persists PIN lockout state in PostgreSQL on disk across full closeDatabase() and restart', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'trainsact-pg-persist-'));
    try {
      await closeDatabase();
      await initDatabase({ dataDir: tempDir });

      const user = await authService.createUser({
        email: 'persist.lockout@example.com',
        phone: '+2348090000001',
        fullName: 'Persist Tester',
        pin: '2468'
      });

      for (let i = 0; i < 5; i++) {
        const res = await authService.verifyUserPinResult(user.id, '0000');
        assert.equal(res.verified, false);
      }

      // Close Postgres instance completely and reboot from the same PGDATA directory
      await closeDatabase();
      await initDatabase({ dataDir: tempDir });

      const restartedUser = await authService.getUserById(user.id);
      assert.ok(restartedUser);
      assert.equal(restartedUser.failedPinAttempts, 5);
      assert.equal(restartedUser.lockoutLevel, 1);
      assert.ok(restartedUser.lockedUntil);

      const postRestartAttempt = await authService.verifyUserPinResult(user.id, '2468');
      assert.equal(postRestartAttempt.verified, false);
      assert.match(postRestartAttempt.error || '', /Security Lockout/i);
    } finally {
      await closeDatabase();
      rmSync(tempDir, { recursive: true, force: true });
      await initDatabase({ dataDir: 'memory://' });
    }
  });
});
