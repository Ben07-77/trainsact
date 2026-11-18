import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import {
  Kysely,
  PostgresDialect,
  sql
} from 'kysely';
import { PGliteDialect } from './pglite-dialect.ts';

// Ensure node-pg returns BIGINT (oid 20) and NUMERIC (oid 1700) as exact strings so BigInt precision is never lost
pg.types.setTypeParser(20, (val: string) => val);
pg.types.setTypeParser(1700, (val: string) => val);

export interface UsersTable {
  id: string;
  email: string;
  phone: string;
  full_name: string;
  username: string | null;
  account_number: string | null;
  evm_address: string | null;
  solana_address: string | null;
  country: string;
  kyc_tier: number;
  kyc_status: string;
  risk_profile: string;
  pin_hash: string;
  failed_pin_attempts: number;
  lockout_level: number;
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
  account_type: 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
  currency: string;
  balance_minor: string; // BIGINT returned as exact string
  balance_numeric: string; // NUMERIC(78, 0) returned as exact string
  updated_at: string;
}

export interface TransactionsTable {
  id: string;
  idempotency_key: string;
  reference: string;
  description: string;
  metadata: unknown;
  created_at: string;
}

export interface LedgerEntriesTable {
  id: string;
  transaction_id: string;
  account_id: string;
  entry_type: 'DEBIT' | 'CREDIT';
  amount_minor: string; // BIGINT exact string
  amount_numeric: string; // NUMERIC(78, 0) exact string
  currency: string;
  ticket_id: string | null;
  description: string;
  created_at: string;
}

export interface ActionPlansTable {
  id: string;
  user_id: string;
  device_key_id: string | null;
  intent: string;
  title: string;
  summary: string;
  from_currency: string;
  from_amount_minor: string;
  to_currency: string;
  to_amount_estimated_minor: string;
  total_fee_minor: string;
  fee_currency: string;
  plan_hash: string;
  hmac_signature: string;
  status: string;
  execution_id: string | null;
  payload: unknown;
  client_authorization: unknown | null;
  expires_at: string;
  created_at: string;
}

export interface SagaExecutionsTable {
  id: string;
  plan_id: string;
  status: string;
  current_step_index: number;
  total_steps: number;
  waiting_for_event_ref: string | null;
  step_results: unknown;
  context_data: unknown;
  timeout_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OutboxEventsTable {
  id: string;
  aggregate_type: string;
  aggregate_id: string;
  event_type: string;
  payload: unknown;
  status: 'PENDING' | 'PUBLISHED' | 'FAILED';
  retry_count: number;
  created_at: string;
  published_at: string | null;
}

export interface OutboxJobsTable {
  id: string;
  job_type: string;
  payload: unknown;
  status: string;
  attempts: number;
  max_attempts: number;
  next_run_at: string;
  last_error: string | null;
  created_at: string;
}

export interface WebhookInboxTable {
  id: string;
  provider_id: string;
  provider_event_id: string;
  event_type: string;
  payload: unknown;
  signature: string;
  status: 'UNPROCESSED' | 'RETRY_SCHEDULED' | 'PROCESSED' | 'FAILED' | 'DEAD_LETTER';
  attempts: number;
  max_attempts: number;
  next_retry_at: string | null;
  provider_ref: string | null;
  raw_body: string | null;
  last_error: string | null;
  received_at: string;
  processed_at: string | null;
}

export interface SagaDeadLettersTable {
  id: string;
  source_type: string;
  saga_id: string | null;
  plan_id: string | null;
  provider_id: string | null;
  provider_ref: string | null;
  currency: string | null;
  amount_minor: string | null;
  reason: string;
  status: 'OPEN' | 'RESOLVED_COMPLETED' | 'RESOLVED_REFUNDED';
  payload: unknown;
  created_at: string;
  resolved_at: string | null;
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

export interface KycRecordsTable {
  id: string;
  user_id: string;
  provider: string;
  provider_ref: string;
  target_tier: number;
  status: string;
  document_type: string;
  verified_at: string | null;
  notes: string | null;
  created_at: string;
}

export interface AuditLogsTable {
  id: string;
  actor_type: string;
  actor_id: string;
  action: string;
  entity_type: string;
  entity_id: string;
  payload_hash: string;
  details: unknown;
  ip_address: string | null;
  timestamp: string;
}

export interface ReconciliationReportsTable {
  id: string;
  reconciliation_date: string;
  provider_id: string;
  reconciled: boolean;
  report_data: unknown;
  created_at: string;
}

export interface TicketsTable {
  id: string;
  grantor_user_id: string;
  grantee_identifier: string;
  grantee_user_id: string | null;
  currency: string;
  amount_minor: string;
  remaining_minor: string;
  purpose: string;
  status: 'ACTIVE' | 'REDEEMED' | 'REVOKED' | 'EXPIRED';
  expires_at: string;
  anti_scam_warning_acknowledged: boolean;
  cooling_off_until: string | null;
  created_at: string;
  revoked_at: string | null;
  revocation_reason: string | null;
}

export interface TicketRedemptionsTable {
  id: string;
  ticket_id: string;
  grantee_user_id: string;
  amount_minor: string;
  currency: string;
  payout_method: 'INTERNAL_LEDGER' | 'BANK_PAYOUT';
  destination_account: string | null;
  idempotency_key: string;
  ledger_tx_id: string;
  created_at: string;
}

export interface MandatesTable {
  id: string;
  user_id: string;
  beneficiary_identifier: string;
  beneficiary_user_id: string | null;
  currency: string;
  amount_minor: string;
  purpose: string;
  frequency: 'DAILY' | 'WEEKLY' | 'MONTHLY';
  next_execution_at: string;
  max_executions: number | null;
  total_executed: number;
  status: 'ACTIVE' | 'PAUSED' | 'CANCELLED' | 'COMPLETED';
  created_plan_id: string | null;
  device_key_id: string | null;
  last_executed_at: string | null;
  last_error: string | null;
  created_at: string;
  cancelled_at: string | null;
  cancellation_reason: string | null;
}

export interface PayrollBatchesTable {
  id: string;
  employer_user_id: string;
  title: string;
  currency: string;
  total_amount_minor: string;
  employee_count: number;
  status: 'DRAFT' | 'PENDING_CONFIRM' | 'EXECUTING' | 'COMPLETED' | 'FAILED';
  idempotency_key: string;
  created_plan_id: string | null;
  created_at: string;
  confirmed_at: string | null;
  completed_at: string | null;
}

export interface PayrollItemsTable {
  id: string;
  batch_id: string;
  employee_identifier: string;
  employee_user_id: string | null;
  amount_minor: string;
  currency: string;
  designation: string | null;
  status: 'PENDING' | 'PAID' | 'FAILED';
  ledger_tx_id: string | null;
  error_message: string | null;
  created_at: string;
  paid_at: string | null;
}

export interface WalletsTable {
  id: string;
  user_id: string;
  wallet_type: 'EMBEDDED' | 'IMPORTED' | 'CONNECTED';
  chain_type: 'EVM' | 'SOLANA' | 'MULTI_CHAIN';
  address: string;
  label: string;
  is_primary: boolean;
  created_at: string;
  updated_at: string;
}

export interface Database {
  schema_migrations: { id: string; applied_at: string };
  users: UsersTable;
  device_keys: DeviceKeysTable;
  wallets: WalletsTable;
  accounts: AccountsTable;
  account_balances: AccountBalancesTable;
  transactions: TransactionsTable;
  ledger_entries: LedgerEntriesTable;
  action_plans: ActionPlansTable;
  saga_executions: SagaExecutionsTable;
  outbox_events: OutboxEventsTable;
  outbox_jobs: OutboxJobsTable;
  webhook_inbox: WebhookInboxTable;
  saga_dead_letters: SagaDeadLettersTable;
  payees: PayeesTable;
  kyc_records: KycRecordsTable;
  audit_logs: AuditLogsTable;
  reconciliation_reports: ReconciliationReportsTable;
  tickets: TicketsTable;
  ticket_redemptions: TicketRedemptionsTable;
  mandates: MandatesTable;
  payroll_batches: PayrollBatchesTable;
  payroll_items: PayrollItemsTable;
}

let activeDb: Kysely<Database> | null = null;
let activePglite: PGlite | null = null;
let activePgPool: pg.Pool | null = null;
let activeMode: 'external-postgres' | 'embedded-pglite' | null = null;
let initPromise: Promise<Kysely<Database>> | null = null;

function getMigrationsDir(): string {
  const currentFileDir = dirname(fileURLToPath(import.meta.url));
  const candidate = join(currentFileDir, 'migrations');
  if (existsSync(candidate)) return candidate;
  return join(process.cwd(), 'apps', 'api', 'src', 'db', 'migrations');
}

async function runMigrations(
  execSql: (sqlStatement: string) => Promise<void>,
  kysely: Kysely<Database>
): Promise<void> {
  const migrationsDir = getMigrationsDir();
  if (!existsSync(migrationsDir)) {
    throw new Error(`Migrations directory not found at ${migrationsDir}`);
  }

  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  await execSql(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id VARCHAR(128) PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  const appliedRows = await kysely
    .selectFrom('schema_migrations')
    .select('id')
    .execute();
  const applied = new Set(appliedRows.map((r) => r.id));

  for (const file of files) {
    if (applied.has(file)) continue;
    const migrationSql = readFileSync(join(migrationsDir, file), 'utf8');
    await execSql(migrationSql);
    await kysely
      .insertInto('schema_migrations')
      .values({ id: file })
      .onConflict((oc) => oc.column('id').doNothing())
      .execute();
  }
}

/**
 * Initializes Kysely connected to real PostgreSQL:
 * - External PostgreSQL via `pg` when `databaseUrl` (or `process.env.DATABASE_URL`) starts with postgres://
 * - Genuine embedded PostgreSQL via `@electric-sql/pglite` when local
 */
export async function initDatabase(options?: {
  dataDir?: string;
  databaseUrl?: string;
}): Promise<Kysely<Database>> {
  const databaseUrl = options?.databaseUrl ?? process.env.DATABASE_URL;
  const isExternalPg = Boolean(
    databaseUrl && (databaseUrl.startsWith('postgres://') || databaseUrl.startsWith('postgresql://'))
  );

  if (activeDb) {
    await closeDatabase();
  }

  if (isExternalPg && databaseUrl) {
    const pool = new pg.Pool({ connectionString: databaseUrl });
    const kysely = new Kysely<Database>({
      dialect: new PostgresDialect({ pool })
    });
    activePgPool = pool;
    activeDb = kysely;
    activeMode = 'external-postgres';

    await runMigrations(async (stmt) => {
      await pool.query(stmt);
    }, kysely);

    return kysely;
  }

  // Real embedded PostgreSQL (@electric-sql/pglite) with exact BIGINT & NUMERIC parsers
  const runningUnderTest =
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    process.execArgv.some((arg) => arg === '--test');

  const defaultDir =
    options?.dataDir !== undefined
      ? options.dataDir
      : process.env.PGDATA_DIR !== undefined
        ? process.env.PGDATA_DIR
        : runningUnderTest
          ? 'memory://'
          : join(process.cwd(), 'data', 'pgdata');

  const isMemory = !defaultDir || defaultDir === 'memory://' || defaultDir === ':memory:';
  if (!isMemory && !existsSync(defaultDir)) {
    mkdirSync(defaultDir, { recursive: true });
  }

  const pgliteOptions = {
    parsers: {
      20: (val: string) => val, // INT8 / BIGINT -> exact decimal string
      1700: (val: string) => val // NUMERIC -> exact decimal string
    }
  };

  const pglite = isMemory
    ? new PGlite(pgliteOptions)
    : new PGlite(defaultDir, pgliteOptions);

  await pglite.waitReady;

  const kysely = new Kysely<Database>({
    dialect: new PGliteDialect(pglite)
  });

  activePglite = pglite;
  activeDb = kysely;
  activeMode = 'embedded-pglite';

  await runMigrations(async (stmt) => {
    await pglite.exec(stmt);
  }, kysely);

  return kysely;
}

export async function getDb(): Promise<Kysely<Database>> {
  if (activeDb) return activeDb;
  if (!initPromise) {
    initPromise = initDatabase().finally(() => {
      initPromise = null;
    });
  }
  return initPromise;
}

export async function closeDatabase(): Promise<void> {
  if (activeDb) {
    await activeDb.destroy();
    activeDb = null;
  }
  activePglite = null;
  activePgPool = null;
  activeMode = null;
}

/**
 * Ephemeral clean real-Postgres reset for fast isolated test suites (~85ms).
 * Note: Never issues DELETE on ledger_entries because ledger_entries is immutable.
 */
export async function resetTestDatabase(): Promise<Kysely<Database>> {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('CRITICAL SECURITY GUARD: resetTestDatabase cannot run in production');
  }

  if (activeDb && activePglite) {
    await activePglite.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await runMigrations(async (stmt) => {
      await activePglite!.exec(stmt);
    }, activeDb);
    return activeDb;
  }

  if (activeDb && activePgPool) {
    await activePgPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await runMigrations(async (stmt) => {
      await activePgPool!.query(stmt);
    }, activeDb);
    return activeDb;
  }

  return initDatabase({ dataDir: 'memory://' });
}

export async function executeRawSql(sqlText: string, params: unknown[] = []): Promise<{ rows: any[] }> {
  await getDb();
  const sanitized = params.map((p) => (typeof p === 'bigint' ? p.toString() : p));
  if (activePglite) {
    if (sanitized.length === 0 && sqlText.includes(';')) {
      const results = await activePglite.exec(sqlText);
      const last = results[results.length - 1];
      return { rows: last?.rows || [] };
    }
    const r = await activePglite.query(sqlText, sanitized);
    return { rows: r.rows || [] };
  }
  if (activePgPool) {
    const r = await activePgPool.query(sqlText, sanitized);
    return { rows: r.rows || [] };
  }
  throw new Error('Database not initialized');
}

export function getDatabaseEngineInfo(): { mode: string; isRealPostgres: boolean } {
  return {
    mode: activeMode || 'uninitialized',
    isRealPostgres: activeMode === 'external-postgres' || activeMode === 'embedded-pglite'
  };
}

/**
 * Legacy helper retained for compatibility with pure invariant checks
 */
export class KyselyLedgerOperations {
  static validateDoubleEntryBalancing(
    entries: Array<{ entry_type: 'DEBIT' | 'CREDIT'; amount_minor: bigint; currency: string }>
  ): boolean {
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

  static executeTransactionalBalanceUpdate(
    balances: Map<string, bigint>,
    accountTypes: Map<string, 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE'>,
    entries: Array<{ account_id: string; entry_type: 'DEBIT' | 'CREDIT'; amount_minor: bigint; currency: string }>,
    outboxEvent?: { aggregate_type: string; aggregate_id: string; event_type: string; payload: unknown }
  ): { updatedBalances: Map<string, bigint>; outboxPayload?: unknown } {
    this.validateDoubleEntryBalancing(entries);
    const tentativeBalances = new Map<string, bigint>(balances);

    for (const e of entries) {
      const current = tentativeBalances.get(e.account_id) || 0n;
      const type = accountTypes.get(e.account_id) || 'ASSET';

      const newBalance =
        type === 'ASSET' || type === 'EXPENSE'
          ? e.entry_type === 'DEBIT'
            ? current + e.amount_minor
            : current - e.amount_minor
          : e.entry_type === 'CREDIT'
            ? current + e.amount_minor
            : current - e.amount_minor;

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

export { sql };
