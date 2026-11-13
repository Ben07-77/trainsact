import { randomUUID } from 'node:crypto';
import type {
  CurrencyCode,
  AccountType,
  LedgerAccount,
  JournalEntry,
  LedgerTransaction,
  AccountBalance
} from '../../../../../packages/shared/src/types/index.ts';
import { formatCurrency } from '../../../../../packages/shared/src/currency.ts';
import { safeJsonStringify } from '../../../../../packages/shared/src/crypto.ts';
import { getDb, sql } from '../../db/kysely.ts';

export interface PostEntryInput {
  accountId: string;
  entryType: 'DEBIT' | 'CREDIT';
  amountMinor: bigint;
  amountNumeric?: string; // Optional 18-decimal string (e.g. wei)
  currency: CurrencyCode;
  ticketId?: string | null;
  description: string;
}

export interface PostTransactionInput {
  idempotencyKey: string;
  reference: string;
  description: string;
  entries: PostEntryInput[];
  metadata?: Record<string, unknown>;
}

export class LedgerService {
  async getOrCreateAccount(
    code: string,
    currency: CurrencyCode,
    type: AccountType,
    name: string,
    userId?: string | null
  ): Promise<LedgerAccount> {
    const db = await getDb();
    const existing = await db
      .selectFrom('accounts')
      .selectAll()
      .where('code', '=', code)
      .executeTakeFirst();

    if (existing) {
      return {
        id: existing.id,
        userId: existing.user_id,
        code: existing.code,
        name: existing.name,
        type: existing.type,
        currency: existing.currency as CurrencyCode,
        createdAt: new Date(existing.created_at).toISOString()
      };
    }

    const accountId = `acc_${randomUUID()}`;
    const now = new Date().toISOString();

    await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('accounts')
        .values({
          id: accountId,
          user_id: userId || null,
          code,
          name,
          type,
          currency,
          created_at: now
        })
        .onConflict((oc) => oc.column('code').doNothing())
        .execute();

      const inserted = await trx
        .selectFrom('accounts')
        .selectAll()
        .where('code', '=', code)
        .executeTakeFirstOrThrow();

      await trx
        .insertInto('account_balances')
        .values({
          account_id: inserted.id,
          account_type: inserted.type,
          currency: inserted.currency,
          balance_minor: '0',
          balance_numeric: '0',
          updated_at: now
        })
        .onConflict((oc) => oc.column('account_id').doNothing())
        .execute();
    });

    const row = await db
      .selectFrom('accounts')
      .selectAll()
      .where('code', '=', code)
      .executeTakeFirstOrThrow();

    return {
      id: row.id,
      userId: row.user_id,
      code: row.code,
      name: row.name,
      type: row.type,
      currency: row.currency as CurrencyCode,
      createdAt: new Date(row.created_at).toISOString()
    };
  }

  async getUserAccount(userId: string, currency: CurrencyCode): Promise<LedgerAccount> {
    const code = `USER:${userId}:${currency}`;
    return this.getOrCreateAccount(code, currency, 'ASSET', `User ${currency} Wallet`, userId);
  }

  async getSystemAccount(
    name: 'SETTLEMENT' | 'ESCROW' | 'FEES' | 'TREASURY' | 'CLEARING' | 'SUSPENSE' | 'TICKET_ESCROW',
    currency: CurrencyCode
  ): Promise<LedgerAccount> {
    const code = `SYS:${name}:${currency}`;
    const type: AccountType =
      name === 'FEES'
        ? 'REVENUE'
        : name === 'SUSPENSE' || name === 'CLEARING' || name === 'TICKET_ESCROW'
          ? 'ASSET'
          : 'LIABILITY';
    return this.getOrCreateAccount(code, currency, type, `System ${name} ${currency}`, null);
  }

  async getAccountBalance(accountId: string): Promise<AccountBalance> {
    const db = await getDb();
    const row = await db
      .selectFrom('accounts')
      .leftJoin('account_balances', 'account_balances.account_id', 'accounts.id')
      .select([
        'accounts.id as id',
        'accounts.user_id as user_id',
        'accounts.currency as currency',
        'account_balances.balance_minor as balance_minor'
      ])
      .where('accounts.id', '=', accountId)
      .executeTakeFirst();

    if (!row) {
      throw new Error(`Account ${accountId} not found`);
    }

    const balanceMinor = BigInt(row.balance_minor ?? '0');
    const currency = row.currency as CurrencyCode;

    return {
      accountId: row.id,
      userId: row.user_id,
      currency,
      balanceMinor,
      formatted: formatCurrency(balanceMinor, currency)
    };
  }

  async getUserBalance(userId: string, currency: CurrencyCode): Promise<AccountBalance> {
    const account = await this.getUserAccount(userId, currency);
    return this.getAccountBalance(account.id);
  }

  async getUserBalances(userId: string): Promise<AccountBalance[]> {
    const db = await getDb();
    const rows = await db
      .selectFrom('accounts')
      .leftJoin('account_balances', 'account_balances.account_id', 'accounts.id')
      .select([
        'accounts.id as id',
        'accounts.user_id as user_id',
        'accounts.currency as currency',
        'account_balances.balance_minor as balance_minor'
      ])
      .where('accounts.user_id', '=', userId)
      .where('accounts.type', '=', 'ASSET')
      .execute();

    return rows.map((r) => {
      const balanceMinor = BigInt(r.balance_minor ?? '0');
      const currency = r.currency as CurrencyCode;
      return {
        accountId: r.id,
        userId: r.user_id,
        currency,
        balanceMinor,
        formatted: formatCurrency(balanceMinor, currency)
      };
    });
  }

  /**
   * Posts an atomic multi-entry transaction inside PostgreSQL via Kysely:
   * - Idempotency key uniqueness check
   * - Deterministic row-level locks (SELECT ... FOR UPDATE) on account_balances
   * - Deferred constraint trigger enforces Debits == Credits at COMMIT
   * - Database check constraint enforces non-negative ASSET balances
   * - Atomic outbox_events write in the same DB transaction
   */
  async postTransaction(input: PostTransactionInput): Promise<LedgerTransaction> {
    if (!input.entries || input.entries.length < 2) {
      throw new Error('A double-entry transaction must contain at least 2 entries');
    }

    const db = await getDb();

    return db.transaction().execute(async (trx) => {
      // 1. Idempotency Check
      const existingTx = await trx
        .selectFrom('transactions')
        .selectAll()
        .where('idempotency_key', '=', input.idempotencyKey)
        .executeTakeFirst();

      if (existingTx) {
        const existingEntries = await trx
          .selectFrom('ledger_entries')
          .selectAll()
          .where('transaction_id', '=', existingTx.id)
          .orderBy('id', 'asc')
          .execute();

        return {
          id: existingTx.id,
          idempotencyKey: existingTx.idempotency_key,
          reference: existingTx.reference,
          description: existingTx.description,
          entries: existingEntries.map((e) => ({
            id: e.id,
            transactionId: e.transaction_id,
            accountId: e.account_id,
            entryType: e.entry_type,
            amountMinor: BigInt(e.amount_minor),
            currency: e.currency as CurrencyCode,
            description: e.description,
            createdAt: new Date(e.created_at).toISOString()
          })),
          metadata:
            typeof existingTx.metadata === 'string'
              ? JSON.parse(existingTx.metadata)
              : ((existingTx.metadata as Record<string, unknown>) || undefined),
          createdAt: new Date(existingTx.created_at).toISOString()
        };
      }

      // 2. Lock involved accounts deterministically with SELECT ... FOR UPDATE
      const uniqueAccountIds = [...new Set(input.entries.map((e) => e.accountId))].sort();
      const accountRows = await trx
        .selectFrom('accounts')
        .selectAll()
        .where('id', 'in', uniqueAccountIds)
        .execute();

      const accountMap = new Map(accountRows.map((a) => [a.id, a]));
      for (const accId of uniqueAccountIds) {
        if (!accountMap.has(accId)) {
          throw new Error(`Account ${accId} does not exist`);
        }
      }

      const lockedBalances = await trx
        .selectFrom('account_balances')
        .selectAll()
        .where('account_id', 'in', uniqueAccountIds)
        .orderBy('account_id', 'asc')
        .forUpdate()
        .execute();

      const balanceMap = new Map<string, { minor: bigint; numeric: bigint; type: AccountType; currency: CurrencyCode }>();
      for (const row of lockedBalances) {
        balanceMap.set(row.account_id, {
          minor: BigInt(row.balance_minor),
          numeric: BigInt(row.balance_numeric ?? '0'),
          type: row.account_type,
          currency: row.currency as CurrencyCode
        });
      }

      // 3. Validate Currencies & Double-Entry Balance in TS (also enforced at COMMIT by PG deferred trigger)
      const currencyTotals = new Map<CurrencyCode, { debits: bigint; credits: bigint }>();

      for (const entry of input.entries) {
        if (entry.amountMinor <= 0n) {
          throw new Error(`Entry amount must be positive, received ${entry.amountMinor}`);
        }
        const account = accountMap.get(entry.accountId)!;
        if (account.currency !== entry.currency) {
          throw new Error(
            `Entry currency ${entry.currency} does not match account currency ${account.currency}`
          );
        }

        if (!currencyTotals.has(entry.currency)) {
          currencyTotals.set(entry.currency, { debits: 0n, credits: 0n });
        }
        const totals = currencyTotals.get(entry.currency)!;
        if (entry.entryType === 'DEBIT') totals.debits += entry.amountMinor;
        else totals.credits += entry.amountMinor;
      }

      for (const [currency, totals] of currencyTotals.entries()) {
        if (totals.debits !== totals.credits) {
          throw new Error(
            `Double-entry imbalance in ${currency}: Total Debits (${totals.debits}) != Total Credits (${totals.credits})`
          );
        }
      }

      // 4. Calculate new derived balances & enforce ASSET overdraft rule
      const updatedMinorMap = new Map<string, bigint>();
      const updatedNumericMap = new Map<string, bigint>();
      for (const [accId, info] of balanceMap.entries()) {
        updatedMinorMap.set(accId, info.minor);
        updatedNumericMap.set(accId, info.numeric);
      }

      for (const entry of input.entries) {
        const account = accountMap.get(entry.accountId)!;
        const currentMinor = updatedMinorMap.get(entry.accountId) ?? 0n;
        const currentNumeric = updatedNumericMap.get(entry.accountId) ?? 0n;
        const numericAmount = entry.amountNumeric ? BigInt(entry.amountNumeric) : 0n;

        const increasesWithDebit = account.type === 'ASSET' || account.type === 'EXPENSE';
        const sign =
          (increasesWithDebit && entry.entryType === 'DEBIT') ||
          (!increasesWithDebit && entry.entryType === 'CREDIT')
            ? 1n
            : -1n;

        updatedMinorMap.set(entry.accountId, currentMinor + sign * entry.amountMinor);
        updatedNumericMap.set(entry.accountId, currentNumeric + sign * numericAmount);
      }

      for (const [accId, newMinor] of updatedMinorMap.entries()) {
        const account = accountMap.get(accId)!;
        if (account.type === 'ASSET' && newMinor < 0n) {
          const prevBal = balanceMap.get(accId)?.minor ?? 0n;
          throw new Error(
            `Insufficient funds in account ${accId}: Current ${formatCurrency(prevBal, account.currency as CurrencyCode)}, requested reduction below zero`
          );
        }
      }

      // 5. Insert transaction, append-only ledger_entries, updated account_balances, and outbox_events
      const transactionId = `txn_${randomUUID()}`;
      const timestamp = new Date().toISOString();

      await trx
        .insertInto('transactions')
        .values({
          id: transactionId,
          idempotency_key: input.idempotencyKey,
          reference: input.reference,
          description: input.description,
          metadata: safeJsonStringify(input.metadata || {}),
          created_at: timestamp
        })
        .execute();

      const createdEntries: JournalEntry[] = input.entries.map((e, index) => ({
        id: `ent_${transactionId}_${index}`,
        transactionId,
        accountId: e.accountId,
        entryType: e.entryType,
        amountMinor: e.amountMinor,
        currency: e.currency,
        description: e.description,
        createdAt: timestamp
      }));

      for (let i = 0; i < input.entries.length; i++) {
        const e = input.entries[i];
        const ce = createdEntries[i];
        await trx
          .insertInto('ledger_entries')
          .values({
            id: ce.id,
            transaction_id: transactionId,
            account_id: e.accountId,
            entry_type: e.entryType,
            amount_minor: e.amountMinor.toString(),
            amount_numeric: e.amountNumeric || '0',
            currency: e.currency,
            ticket_id: e.ticketId || null,
            description: e.description,
            created_at: timestamp
          })
          .execute();
      }

      for (const accId of uniqueAccountIds) {
        await trx
          .updateTable('account_balances')
          .set({
            balance_minor: (updatedMinorMap.get(accId) ?? 0n).toString(),
            balance_numeric: (updatedNumericMap.get(accId) ?? 0n).toString(),
            updated_at: timestamp
          })
          .where('account_id', '=', accId)
          .execute();
      }

      await trx
        .insertInto('outbox_events')
        .values({
          id: `outbox_${randomUUID()}`,
          aggregate_type: 'TRANSACTION',
          aggregate_id: transactionId,
          event_type: 'TRANSACTION_COMMITTED',
          payload: safeJsonStringify({
            transactionId,
            idempotencyKey: input.idempotencyKey,
            reference: input.reference,
            entryCount: createdEntries.length,
            timestamp
          }),
          status: 'PENDING',
          retry_count: 0,
          created_at: timestamp,
          published_at: null
        })
        .execute();

      return {
        id: transactionId,
        idempotencyKey: input.idempotencyKey,
        reference: input.reference,
        description: input.description,
        entries: createdEntries,
        metadata: input.metadata,
        createdAt: timestamp
      };
    });
  }

  async getUserTransactions(userId?: string): Promise<LedgerTransaction[]> {
    const db = await getDb();
    let txRows;

    if (userId) {
      const userAccounts = await db
        .selectFrom('accounts')
        .select('id')
        .where('user_id', '=', userId)
        .execute();
      const accIds = userAccounts.map((a) => a.id);
      if (accIds.length === 0) return [];

      const matchingEntries = await db
        .selectFrom('ledger_entries')
        .select('transaction_id')
        .distinct()
        .where('account_id', 'in', accIds)
        .execute();
      const txIds = matchingEntries.map((m) => m.transaction_id);
      if (txIds.length === 0) return [];

      txRows = await db
        .selectFrom('transactions')
        .selectAll()
        .where('id', 'in', txIds)
        .orderBy('created_at', 'desc')
        .execute();
    } else {
      txRows = await db
        .selectFrom('transactions')
        .selectAll()
        .orderBy('created_at', 'desc')
        .execute();
    }

    const result: LedgerTransaction[] = [];
    for (const tx of txRows) {
      const entries = await db
        .selectFrom('ledger_entries')
        .selectAll()
        .where('transaction_id', '=', tx.id)
        .execute();

      result.push({
        id: tx.id,
        idempotencyKey: tx.idempotency_key,
        reference: tx.reference,
        description: tx.description,
        entries: entries.map((e) => ({
          id: e.id,
          transactionId: e.transaction_id,
          accountId: e.account_id,
          entryType: e.entry_type,
          amountMinor: BigInt(e.amount_minor),
          currency: e.currency as CurrencyCode,
          description: e.description,
          createdAt: new Date(e.created_at).toISOString()
        })),
        metadata:
          typeof tx.metadata === 'string'
            ? JSON.parse(tx.metadata)
            : ((tx.metadata as Record<string, unknown>) || undefined),
        createdAt: new Date(tx.created_at).toISOString()
      });
    }

    return result;
  }

  async auditReconciliation(): Promise<{
    reconciled: boolean;
    imbalances: Record<CurrencyCode, { debits: string; credits: string }>;
  }> {
    const db = await getDb();
    const rows = await db
      .selectFrom('ledger_entries')
      .select([
        'currency',
        'entry_type',
        sql<string>`COALESCE(SUM(amount_minor), 0)::text`.as('total')
      ])
      .groupBy(['currency', 'entry_type'])
      .execute();

    const totals: Record<string, { debits: bigint; credits: bigint }> = {};
    for (const row of rows) {
      if (!totals[row.currency]) {
        totals[row.currency] = { debits: 0n, credits: 0n };
      }
      if (row.entry_type === 'DEBIT') {
        totals[row.currency].debits += BigInt(row.total);
      } else {
        totals[row.currency].credits += BigInt(row.total);
      }
    }

    let reconciled = true;
    const imbalances: Record<string, { debits: string; credits: string }> = {};

    for (const [currency, stat] of Object.entries(totals)) {
      if (stat.debits !== stat.credits) {
        reconciled = false;
        imbalances[currency as CurrencyCode] = {
          debits: stat.debits.toString(),
          credits: stat.credits.toString()
        };
      }
    }

    return { reconciled, imbalances: imbalances as any };
  }
}

export const ledgerService = new LedgerService();
