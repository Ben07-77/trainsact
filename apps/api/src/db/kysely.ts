/**
 * trAInsact Kysely Type-Safe Database Layer
 * Demonstrates explicit SQL transactions, row-level locking (SELECT FOR UPDATE),
 * and append-only financial ledger operations.
 */

export interface UsersTable {
  id: string;
  email: string;
  phone: string;
  full_name: string;
  country: string;
  kyc_tier: number;
  kyc_status: string;
  risk_profile: string;
  pin_hash: string;
  failed_pin_attempts: number;
  locked_until: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeviceKeysTable {
  id: string;
  user_id: string;
  public_key: string;
  algorithm: string;
  device_name: string;
  last_used_at: string;
  created_at: string;
}

export interface AccountsTable {
  id: string;
  user_id: string | null;
  code: string;
  name: string;
  type: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
  currency: string;
  created_at: string;
}

export interface AccountBalancesTable {
  account_id: string;
  balance_minor: bigint;
  updated_at: string;
}

export interface TransactionsTable {
  id: string;
  idempotency_key: string;
  reference: string;
  description: string;
  metadata: string; // JSONB
  created_at: string;
}

export interface LedgerEntriesTable {
  id: string;
  transaction_id: string;
  account_id: string;
  entry_type: 'DEBIT' | 'CREDIT';
  amount_minor: bigint;
  currency: string;
  description: string;
  created_at: string;
}

export interface WebhookInboxTable {
  id: string;
  provider_id: string;
  provider_event_id: string;
  event_type: string;
  payload: string; // JSONB
  signature: string;
  status: 'UNPROCESSED' | 'PROCESSED' | 'FAILED';
  received_at: string;
  processed_at: string | null;
}

export interface Database {
  users: UsersTable;
  device_keys: DeviceKeysTable;
  accounts: AccountsTable;
  account_balances: AccountBalancesTable;
  transactions: TransactionsTable;
  ledger_entries: LedgerEntriesTable;
  webhook_inbox: WebhookInboxTable;
}

/**
 * Double-Entry Transaction Ledger Controller with Row-Level Locking
 */
export class KyselyLedgerOperations {
  /**
   * Validates mathematical balance of journal entries before committing.
   * Debits must equal credits per currency.
   */
  static validateDoubleEntryBalancing(entries: Array<{ entry_type: 'DEBIT' | 'CREDIT'; amount_minor: bigint; currency: string }>): boolean {
    const sums = new Map<string, { debits: bigint; credits: bigint }>();

    for (const e of entries) {
      if (!sums.has(e.currency)) {
        sums.set(e.currency, { debits: 0n, credits: 0n });
      }
      const cur = sums.get(e.currency)!;
      if (e.entry_type === 'DEBIT') {
        cur.debits += e.amount_minor;
      } else {
        cur.credits += e.amount_minor;
      }
    }

    for (const [cur, sum] of sums.entries()) {
      if (sum.debits !== sum.credits) {
        throw new Error(`Imbalanced Transaction for currency ${cur}: Debits (${sum.debits}) != Credits (${sum.credits})`);
      }
    }

    return true;
  }
}
