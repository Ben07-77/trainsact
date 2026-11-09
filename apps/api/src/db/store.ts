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
  ReconciliationReport,
  VirtualCard,
  MarketOrder,
  TaxLot,
  TaxDisposalEvent,
  UserAiConfig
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

export interface OutboxEvent {
  id: string;
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  payload: unknown;
  status: 'PENDING' | 'PUBLISHED' | 'FAILED';
  retryCount: number;
  createdAt: string;
  publishedAt?: string | null;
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
  outboxEvents: OutboxEvent[] = [];
  
  actionPlans = new Map<string, ActionPlan>();
  sagaExecutions = new Map<string, SagaExecutionRecord>();
  auditLogs: AuditLogRecord[] = [];
  kycRecords: KycRecord[] = [];

  webhookEvents = new Map<string, WebhookEvent>();
  webhookEventsByProviderEventId = new Map<string, string>(); // providerEventId -> eventId
  payees = new Map<string, Payee>();
  userPayees = new Map<string, Set<string>>(); // userId -> Set<payeeId>
  reconciliationReports = new Map<string, ReconciliationReport>();

  virtualCards = new Map<string, VirtualCard>();
  userCards = new Map<string, Set<string>>(); // userId -> Set<cardId>
  marketOrders = new Map<string, MarketOrder>();
  taxLots = new Map<string, TaxLot>();
  taxDisposals: TaxDisposalEvent[] = [];
  userAiConfigs = new Map<string, UserAiConfig>();

  clear(): void {
    this.users.clear();
    this.usersByEmail.clear();
    this.accounts.clear();
    this.accountsByCode.clear();
    this.userAccounts.clear();
    this.journalEntries = [];
    this.transactions.clear();
    this.idempotencyRecords.clear();
    this.outboxEvents = [];
    this.actionPlans.clear();
    this.sagaExecutions.clear();
    this.auditLogs = [];
    this.kycRecords = [];
    this.webhookEvents.clear();
    this.webhookEventsByProviderEventId.clear();
    this.payees.clear();
    this.userPayees.clear();
    this.reconciliationReports.clear();
    this.virtualCards.clear();
    this.userCards.clear();
    this.marketOrders.clear();
    this.taxLots.clear();
    this.taxDisposals = [];
    this.userAiConfigs.clear();
  }
}

export const db = new MemoryStore();
