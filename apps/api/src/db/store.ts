import type {
  User,
  LedgerAccount,
  JournalEntry,
  LedgerTransaction,
  ActionPlan,
  SagaExecutionRecord,
  AuditLogRecord,
  WebhookEvent,
  Payee,
  ReconciliationReport
} from '../../../../packages/shared/src/types/index.ts';

export interface KycRecord {
  id: string;
  userId: string;
  provider: string;
  providerRef: string;
  targetTier: number;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  documentType: string;
  verifiedAt?: string;
  notes?: string;
}

export class MemoryStore {
  users = new Map<string, User>();
  usersByEmail = new Map<string, string>(); // email -> userId
  
  accounts = new Map<string, LedgerAccount>();
  accountsByCode = new Map<string, string>(); // code -> accountId
  userAccounts = new Map<string, Set<string>>(); // userId -> Set<accountId>
  
  journalEntries: JournalEntry[] = [];
  transactions = new Map<string, LedgerTransaction>();
  idempotencyRecords = new Map<string, { key: string; response: unknown; createdAt: number }>();
  
  actionPlans = new Map<string, ActionPlan>();
  sagaExecutions = new Map<string, SagaExecutionRecord>();
  auditLogs: AuditLogRecord[] = [];
  kycRecords: KycRecord[] = [];

  webhookEvents = new Map<string, WebhookEvent>();
  webhookEventsByProviderEventId = new Map<string, string>(); // providerEventId -> eventId
  payees = new Map<string, Payee>();
  userPayees = new Map<string, Set<string>>(); // userId -> Set<payeeId>
  reconciliationReports = new Map<string, ReconciliationReport>();

  clear(): void {
    this.users.clear();
    this.usersByEmail.clear();
    this.accounts.clear();
    this.accountsByCode.clear();
    this.userAccounts.clear();
    this.journalEntries = [];
    this.transactions.clear();
    this.idempotencyRecords.clear();
    this.actionPlans.clear();
    this.sagaExecutions.clear();
    this.auditLogs = [];
    this.kycRecords = [];
    this.webhookEvents.clear();
    this.webhookEventsByProviderEventId.clear();
    this.payees.clear();
    this.userPayees.clear();
    this.reconciliationReports.clear();
  }
}

export const db = new MemoryStore();
