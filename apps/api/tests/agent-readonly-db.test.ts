import './test-env.ts';
import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { getReadOnlyDb, executeReadOnlySql, ReadOnlyDatabaseViolationError } from '../src/db/read-only-db.ts';
import { getDb, resetTestDatabase } from '../src/db/kysely.ts';
import { authService } from '../src/modules/auth/auth.service.ts';

describe('AI Agent Read-Only DB Isolation & SQL Guards', () => {
  let userId: string;

  beforeEach(async () => {
    await resetTestDatabase();
    const user = await authService.createUser({
      email: 'agent.readonly@example.com',
      phone: '+2348099887766',
      fullName: 'Agent ReadOnly User',
      country: 'NG',
      pin: '1234'
    });
    userId = user.id;
  });

  test('read-only SQL query succeeds for SELECT statements', async () => {
    const result = await executeReadOnlySql('SELECT id, email, full_name FROM users WHERE id = $1', [userId]);
    assert.equal(result.rows.length, 1);
    assert.equal(result.rows[0].email, 'agent.readonly@example.com');
  });

  test('strictly rejects INSERT, UPDATE, DELETE in raw SQL with PERMISSION_DENIED_READ_ONLY_ROLE', async () => {
    // Attempt INSERT
    await assert.rejects(
      async () => {
        await executeReadOnlySql("INSERT INTO users (id, email) VALUES ('evil', 'evil@hacker.com')");
      },
      (err: any) => {
        assert.ok(err instanceof ReadOnlyDatabaseViolationError);
        assert.equal(err.code, 'PERMISSION_DENIED_READ_ONLY_ROLE');
        assert.ok(err.message.includes('INSERT'));
        return true;
      }
    );

    // Attempt UPDATE on ledger
    await assert.rejects(
      async () => {
        await executeReadOnlySql("UPDATE account_balances SET balance_minor = '999999999'");
      },
      (err: any) => {
        assert.ok(err instanceof ReadOnlyDatabaseViolationError);
        assert.equal(err.code, 'PERMISSION_DENIED_READ_ONLY_ROLE');
        assert.ok(err.message.includes('UPDATE'));
        return true;
      }
    );

    // Attempt DELETE
    await assert.rejects(
      async () => {
        await executeReadOnlySql("DELETE FROM ledger_entries");
      },
      (err: any) => {
        assert.ok(err instanceof ReadOnlyDatabaseViolationError);
        assert.equal(err.code, 'PERMISSION_DENIED_READ_ONLY_ROLE');
        assert.ok(err.message.includes('DELETE'));
        return true;
      }
    );

    // Attempt DROP TABLE
    await assert.rejects(
      async () => {
        await executeReadOnlySql("DROP TABLE users CASCADE");
      },
      (err: any) => {
        assert.ok(err instanceof ReadOnlyDatabaseViolationError);
        assert.equal(err.code, 'PERMISSION_DENIED_READ_ONLY_ROLE');
        assert.ok(err.message.includes('DROP'));
        return true;
      }
    );
  });

  test('getReadOnlyDb() proxy intercepts Kysely insertInto, updateTable, deleteFrom', async () => {
    const readOnlyDb = await getReadOnlyDb();

    // SELECT works fine
    const users = await readOnlyDb.selectFrom('users').selectAll().execute();
    assert.ok(users.length >= 1);

    // insertInto is blocked
    assert.throws(
      () => {
        readOnlyDb.insertInto('users');
      },
      (err: any) => {
        assert.ok(err instanceof ReadOnlyDatabaseViolationError);
        assert.equal(err.code, 'PERMISSION_DENIED_READ_ONLY_ROLE');
        assert.ok(err.message.includes('insertInto'));
        return true;
      }
    );

    // updateTable is blocked
    assert.throws(
      () => {
        readOnlyDb.updateTable('account_balances');
      },
      (err: any) => {
        assert.ok(err instanceof ReadOnlyDatabaseViolationError);
        assert.equal(err.code, 'PERMISSION_DENIED_READ_ONLY_ROLE');
        assert.ok(err.message.includes('updateTable'));
        return true;
      }
    );

    // deleteFrom is blocked
    assert.throws(
      () => {
        readOnlyDb.deleteFrom('ledger_entries');
      },
      (err: any) => {
        assert.ok(err instanceof ReadOnlyDatabaseViolationError);
        assert.equal(err.code, 'PERMISSION_DENIED_READ_ONLY_ROLE');
        assert.ok(err.message.includes('deleteFrom'));
        return true;
      }
    );
  });
});
