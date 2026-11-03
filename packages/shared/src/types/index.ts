export type CurrencyCode = 'NGN' | 'USD' | 'USDC' | 'BTC' | 'ETH' | 'EUR' | 'GHS' | 'KES';

export const CURRENCY_DECIMALS: Record<CurrencyCode, number> = {
  NGN: 2,   // 100 kobo = 1 NGN
  USD: 2,   // 100 cents = 1 USD
  USDC: 2,  // 100 cents = 1 USDC
  EUR: 2,   // 100 cents = 1 EUR
  GHS: 2,   // 100 pesewas = 1 GHS
  KES: 2,   // 100 cents = 1 KES
  BTC: 8,   // 100,000,000 satoshis = 1 BTC
  ETH: 8,   // Scaled to 8 decimals for minor units in app ledger
};

export type KycTier = 0 | 1 | 2 | 3; // 0=Unverified, 1=Basic, 2=Verified, 3=Enhanced
export type KycStatus = 'UNVERIFIED' | 'PENDING' | 'VERIFIED' | 'REJECTED';
export type RiskProfile = 'CONSERVATIVE' | 'MODERATE' | 'AGGRESSIVE';

export interface User {
  id: string;
  email: string;
  phone: string;
  fullName: string;
  country: string;
  kycTier: KycTier;
  kycStatus: KycStatus;
  riskProfile: RiskProfile;
  pinHash?: string;
  createdAt: string;
  updatedAt: string;
}

export type AccountType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';

export interface LedgerAccount {
  id: string;
  userId?: string | null; // null for system clearing/settlement accounts
  code: string; // e.g. "USER:user123:NGN", "SYS:SETTLEMENT:NGN"
  name: string;
  type: AccountType;
  currency: CurrencyCode;
  createdAt: string;
}

export type EntryType = 'DEBIT' | 'CREDIT';

export interface JournalEntry {
  id: string;
  transactionId: string;
  accountId: string;
  entryType: EntryType;
  amountMinor: bigint;
  currency: CurrencyCode;
  description: string;
  createdAt: string;
}

export interface LedgerTransaction {
  id: string;
  idempotencyKey: string;
  reference: string;
  description: string;
  entries: JournalEntry[];
  metadata?: Record<string, unknown>;
  createdAt: string;
}

export interface AccountBalance {
  accountId: string;
  userId?: string | null;
  currency: CurrencyCode;
  balanceMinor: bigint;
  formatted: string;
}

// Provider Adapter Interfaces
export interface QuoteRequest {
  fromCurrency: CurrencyCode;
  toCurrency: CurrencyCode;
  amountMinor: bigint;
  userId: string;
}

export interface ProviderQuote {
  quoteId: string;
  providerId: string;
  fromCurrency: CurrencyCode;
  toCurrency: CurrencyCode;
  fromAmountMinor: bigint;
  toAmountMinor: bigint;
  feeMinor: bigint;
  feeCurrency: CurrencyCode;
  rateScaled: bigint; // Scaled by 1,000,000
  rateDisplay: string;
  estimatedDurationSeconds: number;
  expiresAt: string;
}

export interface ExecuteRequest {
  transactionId: string;
  quoteId: string;
  idempotencyKey: string;
  userId: string;
  metadata?: Record<string, unknown>;
}

export interface ProviderExecutionResult {
  providerRef: string;
  status: 'PENDING' | 'SUCCESS' | 'FAILED';
  settledAt?: string;
  failureReason?: string;
}

export interface ProviderStatusResult {
  providerRef: string;
  status: 'PENDING' | 'SUCCESS' | 'FAILED';
  details?: Record<string, unknown>;
}

export interface ProviderCancelResult {
  providerRef: string;
  cancelled: boolean;
  reason?: string;
}

export interface IProviderAdapter {
  readonly providerId: string;
  readonly name: string;
  readonly supportedPairs: Array<{ from: CurrencyCode; to: CurrencyCode }>;

  quote(request: QuoteRequest): Promise<ProviderQuote>;
  execute(request: ExecuteRequest): Promise<ProviderExecutionResult>;
  status(providerRef: string): Promise<ProviderStatusResult>;
  cancel(providerRef: string): Promise<ProviderCancelResult>;
}

// Action Plan
export type ActionPlanStatus = 'PENDING' | 'CONFIRMED' | 'EXECUTING' | 'EXECUTED' | 'FAILED' | 'EXPIRED' | 'CANCELLED';

export interface RiskDisclosure {
  category: 'VOLATILITY' | 'PLATFORM' | 'COUNTERPARTY' | 'REGULATORY' | 'LIQUIDITY';
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  headline: string;
  description: string;
}

export interface ActionPlanStep {
  stepNumber: number;
  title: string;
  description: string;
  type: 'HOLD_FUNDS' | 'EXECUTE_CONVERSION' | 'TRANSFER_SETTLE' | 'PAYOUT';
  fromCurrency: CurrencyCode;
  fromAmountMinor: bigint;
  toCurrency?: CurrencyCode;
  toAmountMinor?: bigint;
  providerId: string;
  estimatedDurationSeconds: number;
}

export interface ActionPlanPayload {
  id: string;
  userId: string;
  intent: 'BUY_CRYPTO' | 'DOLLAR_SAVINGS' | 'INTERNATIONAL_PAYOUT' | 'DEPOSIT' | 'WITHDRAW';
  title: string;
  summary: string;
  fromCurrency: CurrencyCode;
  fromAmountMinor: bigint;
  toCurrency: CurrencyCode;
  toAmountEstimatedMinor: bigint;
  totalFeeMinor: bigint;
  feeCurrency: CurrencyCode;
  effectiveRateDisplay: string;
  estimatedSettlementSeconds: number;
  steps: ActionPlanStep[];
  risks: RiskDisclosure[];
  disclaimers: string[];
  expiresAt: string; // ISO 8601
  createdAt: string;
}

export interface ActionPlan extends ActionPlanPayload {
  hmacSignature: string;
  status: ActionPlanStatus;
  executionId?: string;
}

// Saga Engine Types
export type SagaStatus = 'PENDING' | 'RUNNING' | 'COMPLETED' | 'COMPENSATING' | 'COMPENSATED' | 'FAILED';

export interface SagaStepContext {
  plan: ActionPlan;
  idempotencyKey: string;
  stepData: Record<string, unknown>;
}

export interface SagaStepDefinition {
  name: string;
  execute: (context: SagaStepContext) => Promise<{ success: boolean; data?: unknown; error?: string }>;
  compensate: (context: SagaStepContext) => Promise<{ compensated: boolean; error?: string }>;
}

export interface SagaExecutionRecord {
  id: string;
  planId: string;
  status: SagaStatus;
  currentStepIndex: number;
  totalSteps: number;
  stepResults: Array<{ stepName: string; status: 'SUCCESS' | 'FAILED'; error?: string }>;
  createdAt: string;
  updatedAt: string;
}

// Compliance & Audit
export interface TierLimit {
  tier: KycTier;
  singleTransactionLimitMinor: bigint;
  dailyLimitMinor: bigint;
  currency: CurrencyCode;
}

export interface SanctionsCheckResult {
  passed: boolean;
  score: number;
  matchedName?: string;
  reason?: string;
}

export interface AuditLogRecord {
  id: string;
  actorType: 'USER' | 'SYSTEM' | 'AI_AGENT';
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  payloadHash: string;
  details: Record<string, unknown>;
  ipAddress?: string;
  timestamp: string;
}

// AI Agent Types
export interface AgentInvestmentOption {
  id: string;
  title: string;
  shortDescription: string;
  suitableForBeginner: boolean;
  unsuitableReason?: string;
  targetCurrency: CurrencyCode;
  typicalReturnRange: string;
  lockUpPeriod: string;
  minimumAmountMinor: bigint;
  risks: RiskDisclosure[];
}
