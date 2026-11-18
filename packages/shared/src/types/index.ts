export type CurrencyCode = 'NGN' | 'USD' | 'USDC' | 'USDT' | 'BTC' | 'ETH' | 'EUR' | 'GHS' | 'KES' | 'GBP' | 'ZAR';

export const CURRENCY_DECIMALS: Record<CurrencyCode, number> = {
  NGN: 2,   // 100 kobo = 1 NGN
  USD: 2,   // 100 cents = 1 USD
  USDC: 2,  // 100 cents = 1 USDC
  USDT: 2,  // 100 cents = 1 USDT (Tether USD)
  EUR: 2,   // 100 cents = 1 EUR
  GBP: 2,   // 100 pence = 1 GBP
  GHS: 2,   // 100 pesewas = 1 GHS
  KES: 2,   // 100 cents = 1 KES
  ZAR: 2,   // 100 cents = 1 ZAR
  BTC: 8,   // 100,000,000 satoshis = 1 BTC
  ETH: 8,   // Scaled to 8 decimals for minor units in app ledger
};

export type KycTier = 0 | 1 | 2 | 3; // 0=Unverified, 1=Basic, 2=Verified, 3=Enhanced
export type KycStatus = 'UNVERIFIED' | 'PENDING' | 'VERIFIED' | 'REJECTED';
export type RiskProfile = 'CONSERVATIVE' | 'MODERATE' | 'AGGRESSIVE';

export type WalletType = 'EMBEDDED' | 'IMPORTED' | 'CONNECTED';
export type ChainType = 'EVM' | 'SOLANA' | 'MULTI_CHAIN';

export interface UserWallet {
  id: string;
  userId: string;
  walletType: WalletType;
  chainType: ChainType;
  address: string;
  label: string;
  isPrimary: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface User {
  id: string;
  email: string;
  phone: string;
  fullName: string;
  username?: string;
  accountNumber?: string;
  evmAddress?: string;
  solanaAddress?: string;
  wallets?: UserWallet[];
  country: string;
  kycTier: KycTier;
  kycStatus: KycStatus;
  riskProfile: RiskProfile;
  pinHash?: string;
  deviceKeys?: DeviceKey[];
  failedPinAttempts?: number;
  lockoutLevel?: number; // Tracks exponential backoff tier (1=5m, 2=15m, 3+=60m)
  lockedUntil?: string | null;
  createdAt: string;
  updatedAt: string;
}

// Device-Key Authentication (Hardware Enclave / Passkey)
export interface DeviceKey {
  id: string;
  userId: string;
  publicKey: string;
  algorithm: 'ED25519' | 'ECDSA_P256';
  deviceName: string;
  createdAt: string;
  lastUsedAt: string;
}

export interface ClientPlanAuthorization {
  planId: string;
  planHash: string;
  deviceKeyId: string;
  clientSignature: string;
  pinProof?: string;
  stepUpApproved?: boolean;
}

export interface SecurityLockout {
  userId: string;
  failedAttempts: number;
  lockedUntil?: string | null;
}

export interface StepUpRequirement {
  required: boolean;
  thresholdMinor: bigint;
  reason?: string;
}

export type AccountType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';

export interface LedgerAccount {
  id: string;
  userId?: string | null; // null for system clearing/settlement accounts
  code: string; // e.g. "USER:user123:NGN", "SYS:SETTLEMENT:NGN", "SYS:SUSPENSE:NGN"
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

// Provider Adapter Interfaces (Async + Webhooks)
export type ProviderTransactionStatus = 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'REQUIRES_REVIEW';
export type ProviderAdapterCompatStatus = ProviderTransactionStatus | 'SUCCESS';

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
  createdAt?: string;
}

export interface ExecuteRequest {
  transactionId: string;
  quoteId: string;
  idempotencyKey: string;
  userId: string;
  destinationAccount?: string;
  destinationAddressOrAccount?: string;
  beneficiaryName?: string;
  metadata?: Record<string, unknown>;
}

export interface ProviderExecutionResult {
  providerRef: string;
  status: ProviderAdapterCompatStatus;
  settledAt?: string;
  failureReason?: string;
  requiresReviewReason?: string;
}

export interface ProviderStatusResult {
  providerRef: string;
  status: ProviderAdapterCompatStatus;
  details?: Record<string, unknown>;
}

export interface ProviderCancelResult {
  providerRef: string;
  cancelled: boolean;
  reason?: string;
}

export interface WebhookEvent<T = unknown> {
  id: string;
  providerId: string;
  providerEventId: string;
  eventType: string;
  payload: T;
  signature: string;
  receivedAt: string;
  status: 'UNPROCESSED' | 'RETRY_SCHEDULED' | 'PROCESSED' | 'FAILED' | 'DEAD_LETTER';
  attempts?: number;
  maxAttempts?: number;
  nextRetryAt?: string;
  lastError?: string;
  providerRef?: string;
  processedAt?: string;
}

export interface IProviderAdapter {
  readonly providerId: string;
  readonly name: string;
  readonly isAsync?: boolean;
  readonly supportedPairs: Array<{ from: CurrencyCode; to: CurrencyCode }>;

  quote(request: QuoteRequest): Promise<ProviderQuote>;
  execute(request: ExecuteRequest): Promise<ProviderExecutionResult>;
  status(providerRef: string): Promise<ProviderStatusResult>;
  cancel(providerRef: string): Promise<ProviderCancelResult>;
  verifyWebhookSignature?(rawBody: string, signature: string): boolean;
  processWebhookEvent?(event: WebhookEvent): Promise<{ handled: boolean; providerRef: string; status: ProviderTransactionStatus }>;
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
  type: 'HOLD_FUNDS' | 'EXECUTE_CONVERSION' | 'CONVERT' | 'TRANSFER_SETTLE' | 'PAYOUT' | 'ISSUE_TICKET' | 'REDEEM_TICKET' | 'P2P_TRANSFER' | 'SETUP_MANDATE' | 'DISBURSE_PAYROLL';
  fromCurrency: CurrencyCode;
  fromAmountMinor: bigint;
  toCurrency?: CurrencyCode;
  toAmountMinor?: bigint;
  providerId: string;
  estimatedDurationSeconds: number;
  recipientUserId?: string;
  recipientUsername?: string;
  recipientAccountNumber?: string;
  recipientName?: string;
  rateDisplay?: string;
  spreadBasisPoints?: number;
  feeMinor?: bigint;
  rateExpiresAt?: string;
}

export interface ComplianceDecisionRecord {
  passed: boolean;
  score: number;
  screenedAt: string;
  policyVersion: string;
  sanctionsMatch: boolean;
  tierLimitAllowed: boolean;
  screeningReference?: string;
}

export interface ActionPlanPayload {
  id: string;
  userId: string;
  deviceKeyId?: string;
  intent: 'BUY_CRYPTO' | 'DOLLAR_SAVINGS' | 'INTERNATIONAL_PAYOUT' | 'DEPOSIT' | 'WITHDRAW' | 'P2P_TRANSFER' | 'CREATE_SPENDING_TICKET' | 'CREATE_MANDATE' | 'EXECUTE_PAYROLL_BATCH' | 'ISSUE_CARD' | 'TRADE_ASSET';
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
  complianceDecision: ComplianceDecisionRecord;
  expiresAt: string; // ISO 8601
  createdAt: string;
}

export type TicketStatus = 'ACTIVE' | 'REDEEMED' | 'REVOKED' | 'EXPIRED';

export interface SpendingTicket {
  id: string;
  grantorUserId: string;
  granteeIdentifier: string;
  granteeUserId?: string | null;
  currency: CurrencyCode;
  amountMinor: bigint;
  remainingMinor: bigint;
  purpose: string;
  status: TicketStatus;
  expiresAt: string;
  antiScamWarningAcknowledged: boolean;
  coolingOffUntil?: string | null;
  createdAt: string;
  revokedAt?: string | null;
  revocationReason?: string | null;
}

export interface TicketRedemption {
  id: string;
  ticketId: string;
  granteeUserId: string;
  amountMinor: bigint;
  currency: CurrencyCode;
  payoutMethod: 'INTERNAL_LEDGER' | 'BANK_PAYOUT';
  destinationAccount?: string | null;
  idempotencyKey: string;
  ledgerTxId: string;
  createdAt: string;
}

// Recurring Mandates (Standing Orders / Auto-Debit Rules)
export type MandateFrequency = 'DAILY' | 'WEEKLY' | 'MONTHLY';
export type MandateStatus = 'ACTIVE' | 'PAUSED' | 'CANCELLED' | 'COMPLETED';

export interface RecurringMandate {
  id: string;
  userId: string;
  beneficiaryIdentifier: string; // @username or 10-digit account number
  beneficiaryUserId?: string | null;
  currency: CurrencyCode;
  amountMinor: bigint;
  purpose: string;
  frequency: MandateFrequency;
  nextExecutionAt: string;
  maxExecutions?: number | null;
  totalExecuted: number;
  status: MandateStatus;
  createdPlanId?: string | null;
  deviceKeyId?: string | null;
  lastExecutedAt?: string | null;
  lastError?: string | null;
  createdAt: string;
  cancelledAt?: string | null;
  cancellationReason?: string | null;
}

// Business Payroll & Batch Split Disbursals
export type PayrollBatchStatus = 'DRAFT' | 'PENDING_CONFIRM' | 'EXECUTING' | 'COMPLETED' | 'FAILED';
export type PayrollItemStatus = 'PENDING' | 'PAID' | 'FAILED';

export interface PayrollItem {
  id: string;
  batchId: string;
  employeeIdentifier: string; // @username or 10-digit account number
  employeeUserId?: string | null;
  amountMinor: bigint;
  currency: CurrencyCode;
  designation?: string | null;
  status: PayrollItemStatus;
  ledgerTxId?: string | null;
  errorMessage?: string | null;
  createdAt: string;
  paidAt?: string | null;
}

export interface PayrollBatch {
  id: string;
  employerUserId: string;
  title: string;
  currency: CurrencyCode;
  totalAmountMinor: bigint;
  employeeCount: number;
  status: PayrollBatchStatus;
  idempotencyKey: string;
  createdPlanId?: string | null;
  items?: PayrollItem[];
  createdAt: string;
  confirmedAt?: string | null;
  completedAt?: string | null;
}

export interface ActionPlan extends ActionPlanPayload {
  planHash: string; // SHA-256 of canonical payload
  hmacSignature: string; // Server HMAC
  clientAuthorization?: ClientPlanAuthorization;
  status: ActionPlanStatus;
  executionId?: string;
}

// Saga Engine Types (with Async External Event Waiting, Timeouts & Dead Lettering)
export type SagaStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'WAITING_EXTERNAL_EVENT'
  | 'REQUIRES_REVIEW'
  | 'COMPLETED'
  | 'COMPENSATING'
  | 'COMPENSATED'
  | 'DEAD_LETTER'
  | 'FAILED';

export interface DeadLetterRecord {
  id: string;
  sourceType: 'SAGA_TIMEOUT' | 'WEBHOOK_EXHAUSTED' | 'LATE_WEBHOOK_CONFLICT';
  sagaId?: string;
  planId?: string;
  providerId?: string;
  providerRef?: string;
  currency?: CurrencyCode;
  amountMinor?: bigint;
  reason: string;
  status: 'OPEN' | 'RESOLVED_COMPLETED' | 'RESOLVED_REFUNDED';
  payload: Record<string, unknown>;
  createdAt: string;
  resolvedAt?: string;
}

export interface SagaStepContext {
  plan: ActionPlan;
  idempotencyKey: string;
  stepData: Record<string, unknown>;
}

export interface SagaStepDefinition {
  name: string;
  execute: (context: SagaStepContext) => Promise<{ success: boolean; data?: unknown; error?: string; waitingForEvent?: boolean; waitingForEventRef?: string }>;
  compensate: (context: SagaStepContext) => Promise<{ compensated: boolean; error?: string }>;
}

export interface SagaExecutionRecord {
  id: string;
  planId: string;
  status: SagaStatus;
  currentStepIndex: number;
  totalSteps: number;
  waitingForEventRef?: string;
  stepResults: Array<{ stepName: string; status: 'SUCCESS' | 'FAILED' | 'WAITING'; error?: string }>;
  createdAt: string;
  updatedAt: string;
}

// Compliance, Payee & Travel Rule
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
  fuzzyDistance?: number;
  reason?: string;
}

export interface Payee {
  id: string;
  userId: string;
  recipientName: string;
  accountOrAddress: string;
  bankOrVaspName: string;
  rail: string;
  currency: CurrencyCode;
  complianceStatus: 'PASSED' | 'FLAGGED' | 'BLOCKED';
  coolingOffUntil: string; // ISO 8601
  createdAt: string;
}

export interface TravelRulePayload {
  originator: {
    fullName: string;
    accountNumber: string;
    nationalIdOrBvnMasked: string;
    country: string;
  };
  beneficiary: {
    fullName: string;
    accountOrAddress: string;
    vaspOrBankName: string;
    country: string;
  };
  transactionAmountMinor: bigint;
  currency: CurrencyCode;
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

// Reconciliation
export interface ReconciliationReport {
  reconciliationDate: string;
  providerId?: string;
  totalLedgerTxCount: number;
  totalProviderTxCount: number;
  matchedCount: number;
  clearingBalanceByCurrency?: Record<string, string>;
  suspenseBalanceByCurrency?: Record<string, string>;
  openDeadLettersCount?: number;
  discrepancies: Array<{
    type:
      | 'AMOUNT_MISMATCH'
      | 'MISSING_IN_LEDGER'
      | 'MISSING_IN_PROVIDER'
      | 'STATUS_MISMATCH'
      | 'SUSPENSE_HOLD'
      | 'CLEARING_STALE';
    providerRef: string;
    ledgerTxId?: string;
    ledgerAmountMinor?: string;
    providerAmountMinor?: string;
    details: string;
  }>;
  reconciled: boolean;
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

// Phase 3: Cards, Markets, BYO-AI & Tax Systems

// 1. Virtual, Burner & Embedded SIM Chip Cards
export type CardType = 'ONE_TIME_BURNER' | 'REUSABLE_VIRTUAL' | 'PHYSICAL' | 'EMBEDDED_SIM_ESE';
export type CardStatus = 'ACTIVE' | 'BURNED' | 'FROZEN' | 'EXPIRED';

export interface VirtualCard {
  id: string;
  userId: string;
  cardType: CardType;
  cardholderName: string;
  last4: string;
  panMasked: string;
  fullPanEncrypted: string;
  cvv: string;
  expiryMonth: number;
  expiryYear: number;
  status: CardStatus;
  linkedCurrency: CurrencyCode;
  linkedAccountId: string;
  spendLimitMinor: bigint;
  totalSpentMinor: bigint;
  isSingleUse: boolean;
  expiresAt: string;
  createdAt: string;
  burnedAt?: string;
  chipData?: {
    iccid: string;
    atrCode: string;
    eSeToken: string;
    protocol: 'ISO_7816_EMV' | 'GSMA_ESIM_RSP';
  };
}

// 2. Markets, Stocks & Options
export type MarketAssetType = 'CRYPTO' | 'US_STOCK' | 'OPTION';

export interface MarketQuote {
  symbol: string;
  name: string;
  assetType: MarketAssetType;
  currentPriceMinor: bigint;
  currency: CurrencyCode;
  change24hPercent: number;
  bidMinor: bigint;
  askMinor: bigint;
  volume24h: bigint;
  high24hMinor: bigint;
  low24hMinor: bigint;
  marketCapMinor?: bigint;
}

export interface OptionContract {
  contractSymbol: string;
  underlyingSymbol: string;
  strikePriceMinor: bigint;
  expiryDate: string;
  optionType: 'CALL' | 'PUT';
  premiumMinor: bigint;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  impliedVolatilityPercent: number;
  openInterest: number;
}

export interface MarketOrder {
  id: string;
  userId: string;
  symbol: string;
  assetType: MarketAssetType;
  side: 'BUY' | 'SELL';
  orderType: 'MARKET' | 'LIMIT' | 'STOP_LOSS';
  quantityFormatted: string;
  limitPriceMinor?: bigint;
  filledPriceMinor?: bigint;
  totalAmountMinor: bigint;
  currency: CurrencyCode;
  status: 'PENDING' | 'FILLED' | 'CANCELLED';
  createdAt: string;
}

// 3. Automated Tax Engine
export interface TaxLot {
  id: string;
  userId: string;
  assetSymbol: string;
  quantityUnits: string;
  acquisitionPriceMinor: bigint;
  currency: CurrencyCode;
  acquisitionDate: string;
  status: 'OPEN' | 'CLOSED';
}

export interface TaxDisposalEvent {
  id: string;
  userId: string;
  assetSymbol: string;
  quantityDisposed: string;
  proceedsMinor: bigint;
  costBasisMinor: bigint;
  realizedGainLossMinor: bigint;
  holdingPeriodDays: number;
  isLongTerm: boolean;
  withholdingTaxMinor: bigint; // e.g. 15% or 30% W-8BEN for US stocks
  currency: CurrencyCode;
  disposalDate: string;
}

export interface TaxAnnualReport {
  taxYear: number;
  userId: string;
  totalRealizedGainsMinor: bigint;
  totalRealizedLossesMinor: bigint;
  netCapitalGainLossMinor: bigint;
  totalWithholdingTaxMinor: bigint;
  currency: CurrencyCode;
  disposalsCount: number;
  generatedAt: string;
}

// 4. Connect-Your-Own-AI & OpenRouter Configuration
export type AiGatewayProvider = 'ANTHROPIC_BYOK' | 'OPENAI_BYOK' | 'OPENROUTER';

export interface UserAiConfig {
  userId: string;
  provider: AiGatewayProvider;
  apiKeyMasked: string;
  encryptedKey?: string;
  preferredModel: string;
  temperature: number;
  updatedAt: string;
}

// 5. Liquidity & FX Conversion Provider Seam (Stage 3A Seam Architecture)
export interface ConversionQuoteRequest {
  fromCurrency: CurrencyCode;
  toCurrency: CurrencyCode;
  amountMinor: bigint;
  userId: string;
}

export interface ConversionQuote {
  quoteId: string;
  fromCurrency: CurrencyCode;
  fromAmountMinor: bigint;
  toCurrency: CurrencyCode;
  toAmountMinor: bigint;
  rateDisplay: string;
  spreadBasisPoints: number;
  feeMinor: bigint;
  expiresAt: string;
}

export interface IConversionProvider {
  readonly providerId: string;
  readonly name: string;
  readonly isSimulation: boolean;
  quote(request: ConversionQuoteRequest): Promise<ConversionQuote>;
}
