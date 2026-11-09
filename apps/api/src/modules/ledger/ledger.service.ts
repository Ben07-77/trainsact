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
import { db } from '../../db/store.ts';

export interface PostEntryInput {
  accountId: string;
  entryType: 'DEBIT' | 'CREDIT';
  amountMinor: bigint;
  currency: CurrencyCode;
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
  /**
   * Creates or gets a ledger account.
   */
  getOrCreateAccount(
    code: string,
    currency: CurrencyCode,
    type: AccountType,
    name: string,
    userId?: string | null
  ): LedgerAccount {
    const existingId = db.accountsByCode.get(code);
    if (existingId) {
      const existing = db.accounts.get(existingId);
      if (existing) return existing;
    }

    const accountId = `acc_${randomUUID()}`;
    const account: LedgerAccount = {
      id: accountId,
      userId: userId || null,
      code,
      name,
      type,
      currency,
      createdAt: new Date().toISOString()
    };

    db.accounts.set(accountId, account);
    db.accountsByCode.set(code, accountId);

    if (userId) {
      if (!db.userAccounts.has(userId)) {
        db.userAccounts.set(userId, new Set());
      }
      db.userAccounts.get(userId)!.add(accountId);
    }

    return account;
  }

  /**
   * Helper to get or create standard user wallet accounts.
   */
  getUserAccount(userId: string, currency: CurrencyCode): LedgerAccount {
    const code = `USER:${userId}:${currency}`;
    return this.getOrCreateAccount(code, currency, 'ASSET', `User ${currency} Wallet`, userId);
  }

  /**
   * Helper to get or create system holding/escrow/treasury/clearing/suspense accounts.
   */
  getSystemAccount(name: 'SETTLEMENT' | 'ESCROW' | 'FEES' | 'TREASURY' | 'CLEARING' | 'SUSPENSE', currency: CurrencyCode): LedgerAccount {
    const code = `SYS:${name}:${currency}`;
    const type: AccountType = name === 'FEES' ? 'REVENUE' : (name === 'SUSPENSE' || name === 'CLEARING' ? 'ASSET' : 'LIABILITY');
    return this.getOrCreateAccount(code, currency, type, `System ${name} ${currency}`, null);
  }

  /**
   * Computes the exact real-time balance of an account from immutable journal entries.
   * For ASSET and EXPENSE accounts: Balance = Debits - Credits
   * For LIABILITY, EQUITY, and REVENUE accounts: Balance = Credits - Debits
   */
  getAccountBalance(accountId: string): AccountBalance {
    const account = db.accounts.get(accountId);
    if (!account) throw new Error(`Account ${accountId} not found`);

    let totalDebits = 0n;
    let totalCredits = 0n;

    for (const entry of db.journalEntries) {
      if (entry.accountId === accountId) {
        if (entry.entryType === 'DEBIT') {
          totalDebits += entry.amountMinor;
        } else {
          totalCredits += entry.amountMinor;
        }
      }
    }

    let balanceMinor = 0n;
    if (account.type === 'ASSET' || account.type === 'EXPENSE') {
      balanceMinor = totalDebits - totalCredits;
    } else {
      balanceMinor = totalCredits - totalDebits;
    }

    return {
      accountId,
      userId: account.userId,
      currency: account.currency,
      balanceMinor,
      formatted: formatCurrency(balanceMinor, account.currency)
    };
  }

  /**
   * Posts an atomic multi-entry transaction enforcing double-entry rules and idempotency.
   */
  postTransaction(input: PostTransactionInput): LedgerTransaction {
    // 1. Idempotency Check
    const cachedRecord = db.idempotencyRecords.get(input.idempotencyKey);
    if (cachedRecord) {
      return cachedRecord.response as LedgerTransaction;
    }

    if (!input.entries || input.entries.length < 2) {
      throw new Error('A double-entry transaction must contain at least 2 entries');
    }

    // 2. Validate Currencies & Double-Entry Invariant (Debits == Credits per currency)
    const currencyTotals = new Map<CurrencyCode, { debits: bigint; credits: bigint }>();

    for (const entry of input.entries) {
      if (entry.amountMinor <= 0n) {
        throw new Error(`Entry amount must be positive, received ${entry.amountMinor}`);
      }

      const account = db.accounts.get(entry.accountId);
      if (!account) {
        throw new Error(`Account ${entry.accountId} does not exist`);
      }
      if (account.currency !== entry.currency) {
        throw new Error(`Entry currency ${entry.currency} does not match account currency ${account.currency}`);
      }

      if (!currencyTotals.has(entry.currency)) {
        currencyTotals.set(entry.currency, { debits: 0n, credits: 0n });
      }

      const totals = currencyTotals.get(entry.currency)!;
      if (entry.entryType === 'DEBIT') {
        totals.debits += entry.amountMinor;
      } else {
        totals.credits += entry.amountMinor;
      }
    }

    // Check each currency balances to 0
    for (const [currency, totals] of currencyTotals.entries()) {
      if (totals.debits !== totals.credits) {
        throw new Error(
          `Double-entry imbalance in ${currency}: Total Debits (${totals.debits}) != Total Credits (${totals.credits})`
        );
      }
    }

    // 3. Pre-flight Overdraft Check on ASSET accounts
    // Calculate prospective impact on each account
    const prospectiveDeltas = new Map<string, bigint>();
    for (const entry of input.entries) {
      const account = db.accounts.get(entry.accountId)!;
      if (account.type === 'ASSET') {
        // Debits increase asset balance, Credits decrease asset balance
        const delta = entry.entryType === 'DEBIT' ? entry.amountMinor : -entry.amountMinor;
        const currentDelta = prospectiveDeltas.get(entry.accountId) || 0n;
        prospectiveDeltas.set(entry.accountId, currentDelta + delta);
      }
    }

    for (const [accountId, delta] of prospectiveDeltas.entries()) {
      if (delta < 0n) {
        const currentBalance = this.getAccountBalance(accountId);
        if (currentBalance.balanceMinor + delta < 0n) {
          throw new Error(
            `Insufficient funds in account ${accountId}: Current ${currentBalance.formatted}, requested decrease of ${formatCurrency(-delta, currentBalance.currency)}`
          );
        }
      }
    }

    // 4. Commit Transaction & Journal Entries Atomically
    const transactionId = `txn_${randomUUID()}`;
    const timestamp = new Date().toISOString();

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

    const transaction: LedgerTransaction = {
      id: transactionId,
      idempotencyKey: input.idempotencyKey,
      reference: input.reference,
      description: input.description,
      entries: createdEntries,
      metadata: input.metadata,
      createdAt: timestamp
    };

    // Append to ledger journal
    for (const entry of createdEntries) {
      db.journalEntries.push(entry);
    }
    db.transactions.set(transactionId, transaction);

    // Cache idempotency response
    db.idempotencyRecords.set(input.idempotencyKey, {
      key: input.idempotencyKey,
      response: transaction,
      createdAt: Date.now()
    });

    // Enqueue outbox event for reliable post-commit event publishing
    db.outboxEvents.push({
      id: `outbox_${randomUUID()}`,
      aggregateType: 'TRANSACTION',
      aggregateId: transactionId,
      eventType: 'TRANSACTION_COMMITTED',
      payload: {
        transactionId,
        idempotencyKey: input.idempotencyKey,
        reference: input.reference,
        entryCount: createdEntries.length,
        timestamp
      },
      status: 'PENDING',
      retryCount: 0,
      createdAt: timestamp,
      publishedAt: null
    });

    return transaction;
  }

  /**
   * System-wide ledger audit: verifies that across all journal entries,
   * sum(Debits) === sum(Credits) for every currency in the system.
   */
  auditReconciliation(): { reconciled: boolean; imbalances: Record<CurrencyCode, { debits: string; credits: string }> } {
    const totals: Record<string, { debits: bigint; credits: bigint }> = {};

    for (const entry of db.journalEntries) {
      if (!totals[entry.currency]) {
        totals[entry.currency] = { debits: 0n, credits: 0n };
      }
      if (entry.entryType === 'DEBIT') {
        totals[entry.currency].debits += entry.amountMinor;
      } else {
        totals[entry.currency].credits += entry.amountMinor;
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
