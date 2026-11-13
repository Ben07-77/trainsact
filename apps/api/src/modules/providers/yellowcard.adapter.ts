import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  CurrencyCode,
  QuoteRequest,
  ProviderQuote,
  ExecuteRequest,
  ProviderExecutionResult,
  ProviderStatusResult,
  ProviderCancelResult,
  IProviderAdapter,
  WebhookEvent,
  ProviderTransactionStatus
} from '../../../../../packages/shared/src/types/index.ts';
import {
  calculateFeeBasisPoints,
  convertMinorUnits
} from '../../../../../packages/shared/src/currency.ts';

/**
 * ============================================================================
 * YELLOW CARD PAYMENTS ADAPTER — STATUS: UNVERIFIED (SANDBOX / MOCK ONLY)
 * ============================================================================
 * Built against: Structural sandbox assumptions for Yellow Card Payments API
 * (Africa On/Off-Ramp Corridors: NGN, GHS, KES, ZAR <-> USDC).
 *
 * UNVERIFIED NOTICE:
 * - Live HTTP endpoint paths, mTLS/OAuth auth headers, and production webhook
 *   signature formats have NOT been verified against live Yellow Card partner credentials.
 * - This adapter is strictly restricted to sandbox / mock execution. It MUST NOT
 *   be enabled in production until official partner API documentation and production
 *   credentials are confirmed.
 * ============================================================================
 */
export class YellowCardPaymentsAdapter implements IProviderAdapter {
  readonly providerId = 'yellow-card';
  readonly name = 'Yellow Card Payments API (Africa Local Rail & Treasury)';
  readonly isAsync = true;
  readonly isVerified = false; // UNVERIFIED pending live partner documentation & credentials
  
  readonly supportedPairs: Array<{ from: CurrencyCode; to: CurrencyCode }> = [
    { from: 'NGN', to: 'USDC' },
    { from: 'USDC', to: 'NGN' },
    { from: 'GHS', to: 'USDC' },
    { from: 'USDC', to: 'GHS' },
    { from: 'KES', to: 'USDC' },
    { from: 'USDC', to: 'KES' },
    { from: 'ZAR', to: 'USDC' },
    { from: 'USDC', to: 'ZAR' },
    { from: 'NGN', to: 'USD' },
    { from: 'USD', to: 'NGN' }
  ];

  // African Corridor Market Rates scaled to 1,000,000
  private rates: Record<string, { rateScaled: bigint; display: string }> = {
    'NGN:USDC': { rateScaled: 658n, display: '1 USD = ₦1,520.00' },
    'USDC:NGN': { rateScaled: 1_515_000_000n, display: '1 USDC = ₦1,515.00' },
    'GHS:USDC': { rateScaled: 63_291n, display: '1 USD = GH₵15.80' },
    'USDC:GHS': { rateScaled: 15_800_000n, display: '1 USDC = GH₵15.80' },
    'KES:USDC': { rateScaled: 7_692n, display: '1 USD = KSh 130.00' },
    'USDC:KES': { rateScaled: 130_000_000n, display: '1 USDC = KSh 130.00' },
    'ZAR:USDC': { rateScaled: 54_054n, display: '1 USD = R 18.50' },
    'USDC:ZAR': { rateScaled: 18_500_000n, display: '1 USDC = R 18.50' },
    'USD:NGN': { rateScaled: 1_515_000_000n, display: '1 USD = ₦1,515.00' },
    'NGN:USD': { rateScaled: 658n, display: '1 USD = ₦1,520.00' }
  };

  private webhookSecret: string;
  private activeQuotes = new Map<string, ProviderQuote>();
  private transactions = new Map<string, {
    status: ProviderTransactionStatus;
    quoteId: string;
    userId: string;
    createdAt: string;
    updatedAt: string;
    details: Record<string, unknown>;
  }>();

  constructor(webhookSecret = 'yc_webhook_secret_trainsact_2026') {
    this.webhookSecret = webhookSecret;
  }

  async quote(request: QuoteRequest): Promise<ProviderQuote> {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'UNVERIFIED_PARTNER_ERROR: YellowCardPaymentsAdapter is UNVERIFIED and forbidden outside sandbox/mock environments.'
      );
    }
    const pairKey = `${request.fromCurrency}:${request.toCurrency}`;
    const rateInfo = this.rates[pairKey];
    if (!rateInfo) {
      throw new Error(`Corridor ${pairKey} not supported by Yellow Card Payments API`);
    }

    const quoteId = `yc_q_${Date.now()}_${randomBytes(3).toString('hex')}`;
    // 30 bps (0.30%) institutional routing and bank rail fee
    const feeMinor = calculateFeeBasisPoints(request.amountMinor, 30);
    const amountAfterFee = request.amountMinor - feeMinor;

    const toAmountMinor = convertMinorUnits(
      amountAfterFee,
      request.fromCurrency,
      request.toCurrency,
      rateInfo.rateScaled
    );

    const now = Date.now();
    const expiresAt = new Date(now + 60_000).toISOString();

    const quote: ProviderQuote = {
      quoteId,
      providerId: this.providerId,
      fromCurrency: request.fromCurrency,
      fromAmountMinor: request.amountMinor,
      toCurrency: request.toCurrency,
      toAmountMinor,
      rateScaled: rateInfo.rateScaled,
      rateDisplay: rateInfo.display,
      feeMinor,
      feeCurrency: request.fromCurrency,
      estimatedDurationSeconds: 30,
      expiresAt,
      createdAt: new Date(now).toISOString()
    };

    this.activeQuotes.set(quoteId, quote);
    return quote;
  }

  async execute(request: ExecuteRequest): Promise<ProviderExecutionResult> {
    if (process.env.NODE_ENV === 'production') {
      throw new Error(
        'UNVERIFIED_PARTNER_ERROR: YellowCardPaymentsAdapter is UNVERIFIED and forbidden outside sandbox/mock environments.'
      );
    }
    const providerRef = `yc_tx_${Date.now()}_${randomBytes(4).toString('hex')}`;

    // Yellow Card asynchronous flow initiates payment in PROCESSING status
    const initialStatus: ProviderTransactionStatus = 'PROCESSING';
    this.transactions.set(providerRef, {
      status: initialStatus,
      quoteId: request.quoteId,
      userId: request.userId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      details: {
        idempotencyKey: request.idempotencyKey,
        destination: request.destinationAddressOrAccount || 'settlement_pool',
        disbursementMethod: 'BANK_TRANSFER'
      }
    });

    return {
      providerRef,
      status: 'SUCCESS', // Initial submission success
      requiresReviewReason: undefined,
      failureReason: undefined
    };
  }

  async status(providerRef: string): Promise<ProviderStatusResult> {
    const tx = this.transactions.get(providerRef);
    if (!tx) {
      return {
        providerRef,
        status: 'FAILED',
        details: { error: 'Transaction reference not found at Yellow Card' }
      };
    }

    return {
      providerRef,
      status: tx.status,
      details: {
        ...tx.details,
        updatedAt: tx.updatedAt
      }
    };
  }

  async cancel(providerRef: string): Promise<ProviderCancelResult> {
    const tx = this.transactions.get(providerRef);
    if (!tx) {
      return { providerRef, cancelled: false, reason: 'Transaction reference not found' };
    }

    if (tx.status === 'COMPLETED') {
      return { providerRef, cancelled: false, reason: 'Transaction has already settled and cannot be cancelled' };
    }

    tx.status = 'FAILED';
    tx.updatedAt = new Date().toISOString();
    return { providerRef, cancelled: true };
  }

  verifyWebhookSignature(rawBody: string, signature: string): boolean {
    if (!rawBody || !signature) return false;
    const computed = createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex');
    const a = Buffer.from(computed.toLowerCase(), 'utf8');
    const b = Buffer.from(signature.toLowerCase(), 'utf8');
    if (a.length !== b.length) return false;
    return timingSafeEqual(a, b);
  }

  async processWebhookEvent(event: WebhookEvent): Promise<{ handled: boolean; providerRef: string; status: ProviderTransactionStatus }> {
    const payload = event.payload as {
      id?: string;
      providerRef?: string;
      status?: ProviderTransactionStatus;
      event?: string;
      amountMinor?: string;
      currency?: CurrencyCode;
    };

    const providerRef = payload.providerRef || payload.id;
    if (!providerRef) {
      return { handled: false, providerRef: '', status: 'FAILED' };
    }

    const tx = this.transactions.get(providerRef);
    if (tx) {
      const targetStatus: ProviderTransactionStatus = payload.status ||
        (event.eventType === 'payment.completed' ? 'COMPLETED' :
         event.eventType === 'payment.failed' ? 'FAILED' :
         event.eventType === 'payment.flagged' ? 'REQUIRES_REVIEW' : 'PROCESSING');
      
      tx.status = targetStatus;
      tx.updatedAt = new Date().toISOString();
      return { handled: true, providerRef, status: targetStatus };
    }

    return { handled: false, providerRef, status: 'FAILED' };
  }

  /**
   * Test/Sandbox utility to simulate an asynchronous webhook event arriving from Yellow Card
   */
  generateSimulatedWebhook(providerRef: string, status: ProviderTransactionStatus = 'COMPLETED'): {
    rawBody: string;
    signature: string;
    event: WebhookEvent;
  } {
    const eventPayload = {
      event: status === 'COMPLETED' ? 'payment.completed' : status === 'FAILED' ? 'payment.failed' : 'payment.review',
      providerRef,
      status,
      timestamp: new Date().toISOString()
    };
    const rawBody = JSON.stringify(eventPayload);
    const signature = createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex');

    const event: WebhookEvent = {
      id: `ev_yc_${randomBytes(4).toString('hex')}`,
      providerId: this.providerId,
      providerEventId: `yc_evt_${Date.now()}_${randomBytes(2).toString('hex')}`,
      eventType: eventPayload.event,
      payload: eventPayload,
      signature,
      receivedAt: new Date().toISOString(),
      status: 'UNPROCESSED'
    };

    return { rawBody, signature, event };
  }
}

export const yellowCardAdapter = new YellowCardPaymentsAdapter();
