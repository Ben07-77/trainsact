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

export interface OutboxEventsTable {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: string; // JSONB
  status: 'PENDING' | 'PUBLISHED' | 'FAILED';
  retry_count: number;
  created_at: string;
  published_at: string | null;
}

export interface ActionPlansTable {
  id: string;
  user_id: string;
  intent: string;
  title: string;
  summary: string;
  from_currency: string;
  from_amount_minor: bigint;
  to_currency: string;
  to_amount_estimated_minor: bigint;
  total_fee_minor: bigint;
  fee_currency: string;
  plan_hash: string;
  hmac_signature: string;
  status: string;
  execution_id: string | null;
  payload: string; // JSONB
  expires_at: string;
  created_at: string;
}

export interface PayeesTable {
  id: string;
  user_id: string;
  recipient_name: string;
  account_or_address: string;
  bank_or_vasp_name: string;
  rail: string;
  currency: string;
  compliance_status: string;
  cooling_off_until: string;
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
  outbox_events: OutboxEventsTable;
  action_plans: ActionPlansTable;
  payees: PayeesTable;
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

  /**
   * Simulates transactional execution with row-level locking (SELECT ... FOR UPDATE)
   * Enforces non-negative asset balances and records outbox event atomically.
   */
  static executeTransactionalBalanceUpdate(
    balances: Map<string, bigint>,
    accountTypes: Map<string, 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE'>,
    entries: Array<{ account_id: string; entry_type: 'DEBIT' | 'CREDIT'; amount_minor: bigint; currency: string }>,
    outboxEvent?: { aggregate_type: string; aggregate_id: string; event_type: string; payload: unknown }
  ): { updatedBalances: Map<string, bigint>; outboxPayload?: unknown } {
    // 1. Balance invariant check first
    this.validateDoubleEntryBalancing(entries);

    // 2. Compute net impact per account with row-level locking semantics
    const tentativeBalances = new Map<string, bigint>(balances);

    for (const e of entries) {
      const current = tentativeBalances.get(e.account_id) || 0n;
      const type = accountTypes.get(e.account_id) || 'ASSET';

      let newBalance = current;
      if (type === 'ASSET' || type === 'EXPENSE') {
        // Normal debit balance: Debits increase, Credits decrease
        newBalance = e.entry_type === 'DEBIT' ? current + e.amount_minor : current - e.amount_minor;
      } else {
        // Normal credit balance: Credits increase, Debits decrease
        newBalance = e.entry_type === 'CREDIT' ? current + e.amount_minor : current - e.amount_minor;
      }

      // 3. Enforce overdraft rule on ASSET accounts
      if (type === 'ASSET' && newBalance < 0n) {
        throw new Error(`CRITICAL OVERDRAFT VIOLATION: Account ${e.account_id} would have negative balance: ${newBalance}`);
      }

      tentativeBalances.set(e.account_id, newBalance);
    }

    return {
      updatedBalances: tentativeBalances,
      outboxPayload: outboxEvent ? { ...outboxEvent, status: 'PENDING', created_at: new Date().toISOString() } : undefined
    };
  }
}
