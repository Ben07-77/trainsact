import './test-env.ts';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { db } from '../src/db/store.ts';
import { executeRawSql } from '../src/db/kysely.ts';
import { ledgerService } from '../src/modules/ledger/ledger.service.ts';
import { authService } from '../src/modules/auth/auth.service.ts';
import type { CurrencyCode } from '../../../packages/shared/src/types/index.ts';

const USERS = ['prop_alice', 'prop_bob', 'prop_carol'] as const;
const CURRENCIES: readonly CurrencyCode[] = ['NGN', 'USD', 'USDC'];

type PropOp =
  | { kind: 'deposit'; userIdx: number; currency: CurrencyCode; amountMinor: bigint }
  | { kind: 'transfer'; fromIdx: number; toIdx: number; currency: CurrencyCode; amountMinor: bigint }
  | { kind: 'escrow_lock'; userIdx: number; currency: CurrencyCode; amountMinor: bigint }
  | { kind: 'escrow_release'; toIdx: number; currency: CurrencyCode; amountMinor: bigint }
  | { kind: 'forced_overdraft'; userIdx: number; currency: CurrencyCode; extraMinor: bigint };

const opArb: fc.Arbitrary<PropOp> = fc.oneof(
  fc.record({
    kind: fc.constant('deposit' as const),
    userIdx: fc.integer({ min: 0, max: USERS.length - 1 }),
    currency: fc.constantFrom(...CURRENCIES),
    amountMinor: fc.bigInt({ min: 100n, max: 500_000n })
  }),
  fc.record({
    kind: fc.constant('transfer' as const),
    fromIdx: fc.integer({ min: 0, max: USERS.length - 1 }),
    toIdx: fc.integer({ min: 0, max: USERS.length - 1 }),
    currency: fc.constantFrom(...CURRENCIES),
    amountMinor: fc.bigInt({ min: 1n, max: 300_000n })
  }),
  fc.record({
    kind: fc.constant('escrow_lock' as const),
    userIdx: fc.integer({ min: 0, max: USERS.length - 1 }),
    currency: fc.constantFrom(...CURRENCIES),
    amountMinor: fc.bigInt({ min: 1n, max: 200_000n })
  }),
  fc.record({
    kind: fc.constant('escrow_release' as const),
    toIdx: fc.integer({ min: 0, max: USERS.length - 1 }),
    currency: fc.constantFrom(...CURRENCIES),
    amountMinor: fc.bigInt({ min: 1n, max: 150_000n })
  }),
  fc.record({
    kind: fc.constant('forced_overdraft' as const),
    userIdx: fc.integer({ min: 0, max: USERS.length - 1 }),
    currency: fc.constantFrom(...CURRENCIES),
    extraMinor: fc.bigInt({ min: 1n, max: 50_000n })
  })
);

describe('Property-Based PostgreSQL Ledger Invariants (fast-check)', () => {
  test('arbitrary operation sequences preserve debits == credits per currency and non-negative ASSET balances in Postgres', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 4, maxLength: 18 }), async (ops) => {
        await db.clear();

        const userIds: string[] = [];
        for (let i = 0; i < USERS.length; i++) {
          const u = await authService.createUser({
            email: `${USERS[i]}@example.com`,
            phone: `+234800000010${i}`,
            fullName: `Property ${USERS[i]}`,
            pin: '1234'
          });
          userIds.push(u.id);
        }

        const expectedUserBal = new Map<string, bigint>();
        const expectedEscrowBal = new Map<CurrencyCode, bigint>();
        for (const c of CURRENCIES) {
          expectedEscrowBal.set(c, 0n);
          for (const u of userIds) {
            expectedUserBal.set(`${u}:${c}`, 0n);
          }
        }

        let seq = 0;
        for (const op of ops) {
          seq += 1;

          if (op.kind === 'deposit') {
            const userId = userIds[op.userIdx];
            const userAcc = await ledgerService.getUserAccount(userId, op.currency);
            const settlement = await ledgerService.getSystemAccount('SETTLEMENT', op.currency);

            await ledgerService.postTransaction({
              idempotencyKey: `fc_dep_${seq}`,
              reference: `FC-DEP-${seq}`,
              description: `Property deposit ${op.amountMinor} ${op.currency}`,
              entries: [
                { accountId: userAcc.id, entryType: 'DEBIT', amountMinor: op.amountMinor, currency: op.currency, description: 'Deposit credit' },
                { accountId: settlement.id, entryType: 'CREDIT', amountMinor: op.amountMinor, currency: op.currency, description: 'Settlement offset' }
              ]
            });

            const key = `${userId}:${op.currency}`;
            expectedUserBal.set(key, (expectedUserBal.get(key) ?? 0n) + op.amountMinor);
          } else if (op.kind === 'transfer') {
            if (op.fromIdx === op.toIdx) continue;
            const fromUser = userIds[op.fromIdx];
            const toUser = userIds[op.toIdx];
            const fromAcc = await ledgerService.getUserAccount(fromUser, op.currency);
            const toAcc = await ledgerService.getUserAccount(toUser, op.currency);
            const fromKey = `${fromUser}:${op.currency}`;
            const toKey = `${toUser}:${op.currency}`;
            const curBal = expectedUserBal.get(fromKey) ?? 0n;

            const txReq = {
              idempotencyKey: `fc_xfer_${seq}`,
              reference: `FC-XFER-${seq}`,
              description: `Property transfer ${op.amountMinor} ${op.currency}`,
              entries: [
                { accountId: fromAcc.id, entryType: 'CREDIT' as const, amountMinor: op.amountMinor, currency: op.currency, description: 'Sender debit' },
                { accountId: toAcc.id, entryType: 'DEBIT' as const, amountMinor: op.amountMinor, currency: op.currency, description: 'Recipient credit' }
              ]
            };

            if (curBal >= op.amountMinor) {
              await ledgerService.postTransaction(txReq);
              expectedUserBal.set(fromKey, curBal - op.amountMinor);
              expectedUserBal.set(toKey, (expectedUserBal.get(toKey) ?? 0n) + op.amountMinor);
            } else {
              await assert.rejects(() => ledgerService.postTransaction(txReq));
            }
          } else if (op.kind === 'escrow_lock') {
            const userId = userIds[op.userIdx];
            const userAcc = await ledgerService.getUserAccount(userId, op.currency);
            const escrowAcc = await ledgerService.getSystemAccount('ESCROW', op.currency);
            const userKey = `${userId}:${op.currency}`;
            const curBal = expectedUserBal.get(userKey) ?? 0n;

            const txReq = {
              idempotencyKey: `fc_lock_${seq}`,
              reference: `FC-LOCK-${seq}`,
              description: `Escrow lock ${op.amountMinor} ${op.currency}`,
              entries: [
                { accountId: userAcc.id, entryType: 'CREDIT' as const, amountMinor: op.amountMinor, currency: op.currency, description: 'User lock debit' },
                { accountId: escrowAcc.id, entryType: 'DEBIT' as const, amountMinor: op.amountMinor, currency: op.currency, description: 'Escrow pool credit' }
              ]
            };

            if (curBal >= op.amountMinor) {
              await ledgerService.postTransaction(txReq);
              expectedUserBal.set(userKey, curBal - op.amountMinor);
              expectedEscrowBal.set(op.currency, (expectedEscrowBal.get(op.currency) ?? 0n) + op.amountMinor);
            } else {
              await assert.rejects(() => ledgerService.postTransaction(txReq));
            }
          } else if (op.kind === 'escrow_release') {
            const curEscrow = expectedEscrowBal.get(op.currency) ?? 0n;
            if (curEscrow < op.amountMinor) continue;

            const toUser = userIds[op.toIdx];
            const escrowAcc = await ledgerService.getSystemAccount('ESCROW', op.currency);
            const toAcc = await ledgerService.getUserAccount(toUser, op.currency);
            const toKey = `${toUser}:${op.currency}`;

            await ledgerService.postTransaction({
              idempotencyKey: `fc_rel_${seq}`,
              reference: `FC-REL-${seq}`,
              description: `Escrow release ${op.amountMinor} ${op.currency}`,
              entries: [
                { accountId: escrowAcc.id, entryType: 'CREDIT', amountMinor: op.amountMinor, currency: op.currency, description: 'Escrow release' },
                { accountId: toAcc.id, entryType: 'DEBIT', amountMinor: op.amountMinor, currency: op.currency, description: 'Beneficiary credit' }
              ]
            });

            expectedEscrowBal.set(op.currency, curEscrow - op.amountMinor);
            expectedUserBal.set(toKey, (expectedUserBal.get(toKey) ?? 0n) + op.amountMinor);
          } else if (op.kind === 'forced_overdraft') {
            const userId = userIds[op.userIdx];
            const userAcc = await ledgerService.getUserAccount(userId, op.currency);
            const settlement = await ledgerService.getSystemAccount('SETTLEMENT', op.currency);
            const curBal = expectedUserBal.get(`${userId}:${op.currency}`) ?? 0n;
            const overdraftAmt = curBal + op.extraMinor;

            await assert.rejects(() =>
              ledgerService.postTransaction({
                idempotencyKey: `fc_od_${seq}`,
                reference: `FC-OD-${seq}`,
                description: 'Forced overdraft attempt',
                entries: [
                  { accountId: userAcc.id, entryType: 'CREDIT', amountMinor: overdraftAmt, currency: op.currency, description: 'Overdraft attempt' },
                  { accountId: settlement.id, entryType: 'DEBIT', amountMinor: overdraftAmt, currency: op.currency, description: 'Settlement' }
                ]
              })
            );
          }
        }

        // 1. Verify expected user balances match PostgreSQL account_balances
        for (const u of userIds) {
          for (const c of CURRENCIES) {
            const acc = await ledgerService.getUserAccount(u, c);
            const bal = await ledgerService.getAccountBalance(acc.id);
            assert.equal(bal.balanceMinor, expectedUserBal.get(`${u}:${c}`) ?? 0n);
          }
        }

        // 2. Verify SQL ledger conservation directly in PostgreSQL per currency
        const sumRes = await executeRawSql(`
          SELECT currency,
                 COALESCE(SUM(CASE WHEN entry_type = 'DEBIT' THEN amount_minor ELSE 0 END), 0)::text AS debits,
                 COALESCE(SUM(CASE WHEN entry_type = 'CREDIT' THEN amount_minor ELSE 0 END), 0)::text AS credits
          FROM ledger_entries
          GROUP BY currency
        `);
        for (const row of sumRes.rows) {
          assert.equal(
            BigInt(row.debits),
            BigInt(row.credits),
            `SQL ledger imbalance in ${row.currency}: debits=${row.debits} credits=${row.credits}`
          );
        }

        // 3. Verify no negative ASSET balances in Postgres account_balances
        const assetRes = await executeRawSql(`
          SELECT account_id, balance_minor::text AS balance_minor, balance_numeric::text AS balance_numeric
          FROM account_balances
          WHERE account_type = 'ASSET'
        `);
        for (const row of assetRes.rows) {
          assert.ok(
            BigInt(row.balance_minor) >= 0n && BigInt(row.balance_numeric) >= 0n,
            `Negative ASSET balance detected on ${row.account_id}: ${row.balance_minor}`
          );
        }

        const audit = await ledgerService.auditReconciliation();
        assert.equal(audit.reconciled, true);
        assert.deepEqual(audit.imbalances, {});
      }),
      { numRuns: 20 }
    );
  });
});
