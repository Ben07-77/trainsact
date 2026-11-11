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
} from './interfaces.ts';
import {
  calculateFeeBasisPoints,
  convertMinorUnits
} from '../../../../../packages/shared/src/currency.ts';

export type MockAsyncScenario =
  | 'NORMAL_DELAY'
  | 'IMMEDIATE_REVIEW'
  | 'LATE_FAILURE'
  | 'TIMEOUT_STUCK';

export interface SignedWebhookBundle {
  rawBody: string;
  signature: string;
  event: WebhookEvent<Record<string, unknown>>;
}

interface MockAsyncTxRecord {
  providerRef: string;
  quoteId: string;
  userId: string;
  status: ProviderTransactionStatus;
  timeline: ProviderTransactionStatus[];
  timelineCursor: number;
  failureReason?: string;
  requiresReviewReason?: string;
  updatedAt: string;
}

export class MockAsyncProvider implements IProviderAdapter {
  readonly providerId = 'mock-async-rail';
  readonly name = 'Mock Async External Rail Simulator (Task 4)';
  readonly isAsync = true;

  readonly supportedPairs: Array<{ from: CurrencyCode; to: CurrencyCode }> = [
    { from: 'NGN', to: 'USDC' },
    { from: 'USDC', to: 'NGN' },
    { from: 'NGN', to: 'USD' },
    { from: 'NGN', to: 'GBP' },
    { from: 'NGN', to: 'GHS' },
    { from: 'NGN', to: 'KES' },
    { from: 'USD', to: 'USDC' },
    { from: 'USDC', to: 'USD' },
    { from: 'EUR', to: 'USDC' }
  ];

  private readonly rates: Record<string, { rateScaled: bigint; display: string }> = {
    'NGN:USDC': { rateScaled: 658n, display: '1 USD = ₦1,520.00' },
    'USDC:NGN': { rateScaled: 1_515_000_000n, display: '1 USDC = ₦1,515.00' },
    'NGN:USD': { rateScaled: 658n, display: '1 USD = ₦1,520.00' },
    'NGN:GBP': { rateScaled: 514n, display: '1 GBP = ₦1,945.00' },
    'NGN:GHS': { rateScaled: 10_390n, display: '1 GHS = ₦96.25' },
    'NGN:KES': { rateScaled: 85_500n, display: '1 KES = ₦11.70' },
    'USD:USDC': { rateScaled: 1_000_000n, display: '1 USD = 1.00 USDC' },
    'USDC:USD': { rateScaled: 1_000_000n, display: '1 USDC = 1.00 USD' },
    'EUR:USDC': { rateScaled: 1_080_000n, display: '1 EUR = 1.08 USDC' }
  };

  private readonly webhookSecret: string;
  private scenarioMode: MockAsyncScenario = 'NORMAL_DELAY';
  private simulatedDelayMs = 0;
  private transientWebhookFailuresRemaining = 0;
  private activeQuotes = new Map<string, ProviderQuote>();
  private transactions = new Map<string, MockAsyncTxRecord>();

  constructor(webhookSecret = process.env.MOCK_ASYNC_WEBHOOK_SECRET || 'mock_async_rail_webhook_secret_v1') {
    this.webhookSecret = webhookSecret;
  }

  configure(options: {
    scenarioMode?: MockAsyncScenario;
    simulatedDelayMs?: number;
    transientWebhookFailuresRemaining?: number;
  }): void {
    if (options.scenarioMode !== undefined) {
      this.scenarioMode = options.scenarioMode;
    }
    if (options.simulatedDelayMs !== undefined) {
      this.simulatedDelayMs = Math.max(0, options.simulatedDelayMs);
    }
    if (options.transientWebhookFailuresRemaining !== undefined) {
      this.transientWebhookFailuresRemaining = Math.max(0, options.transientWebhookFailuresRemaining);
    }
  }

  reset(): void {
    this.scenarioMode = 'NORMAL_DELAY';
    this.simulatedDelayMs = 0;
    this.transientWebhookFailuresRemaining = 0;
    this.activeQuotes.clear();
    this.transactions.clear();
  }

  async quote(request: QuoteRequest): Promise<ProviderQuote> {
    const pairKey = `${request.fromCurrency}:${request.toCurrency}`;
    const rate = this.rates[pairKey];
    if (!rate) {
      throw new Error(`Corridor ${pairKey} not supported by ${this.providerId}`);
    }

    const quoteId = `async_q_${Date.now()}_${randomBytes(3).toString('hex')}`;
    const feeMinor = calculateFeeBasisPoints(request.amountMinor, 25);
    const toAmountMinor = convertMinorUnits(
      request.amountMinor - feeMinor,
      request.fromCurrency,
      request.toCurrency,
      rate.rateScaled
    );

    const quote: ProviderQuote = {
      quoteId,
      providerId: this.providerId,
      fromCurrency: request.fromCurrency,
      toCurrency: request.toCurrency,
      fromAmountMinor: request.amountMinor,
      toAmountMinor,
      feeMinor,
      feeCurrency: request.fromCurrency,
      rateScaled: rate.rateScaled,
      rateDisplay: rate.display,
      estimatedDurationSeconds: 30,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      createdAt: new Date().toISOString()
    };

    this.activeQuotes.set(quoteId, quote);
    return quote;
  }

  async execute(request: ExecuteRequest): Promise<ProviderExecutionResult> {
    if (this.simulatedDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.simulatedDelayMs));
    }

    const scenario =
      (request.metadata?.scenario as MockAsyncScenario | undefined) || this.scenarioMode;
    const customTimeline = Array.isArray(request.metadata?.statusTimeline)
      ? (request.metadata!.statusTimeline as ProviderTransactionStatus[])
      : undefined;

    const providerRef = `async_tx_${Date.now()}_${randomBytes(4).toString('hex')}`;

    let initialStatus: ProviderTransactionStatus = 'PENDING';
    let timeline: ProviderTransactionStatus[] = customTimeline || ['PENDING', 'PROCESSING', 'COMPLETED'];
    let requiresReviewReason: string | undefined;

    if (scenario === 'IMMEDIATE_REVIEW') {
      initialStatus = 'REQUIRES_REVIEW';
      requiresReviewReason = 'Simulated partner compliance queue inspection';
      timeline = customTimeline || ['REQUIRES_REVIEW'];
    } else if (scenario === 'LATE_FAILURE') {
      initialStatus = 'PENDING';
      timeline = customTimeline || ['PENDING', 'PROCESSING', 'FAILED'];
    } else if (scenario === 'TIMEOUT_STUCK') {
      initialStatus = 'PENDING';
      timeline = ['PENDING'];
    }

    this.transactions.set(providerRef, {
      providerRef,
      quoteId: request.quoteId,
      userId: request.userId,
      status: initialStatus,
      timeline,
      timelineCursor: 0,
      requiresReviewReason,
      updatedAt: new Date().toISOString()
    });

    return {
      providerRef,
      status: initialStatus,
      requiresReviewReason
    };
  }

  async status(providerRef: string): Promise<ProviderStatusResult> {
    const tx = this.transactions.get(providerRef);
    if (!tx) {
      return {
        providerRef,
        status: 'FAILED',
        details: { error: `Unknown async providerRef ${providerRef}` }
      };
    }

    // Advance along scripted timeline when polled if more steps remain
    if (tx.timelineCursor + 1 < tx.timeline.length) {
      tx.timelineCursor += 1;
      tx.status = tx.timeline[tx.timelineCursor];
      tx.updatedAt = new Date().toISOString();
      if (tx.status === 'FAILED') {
        tx.failureReason = tx.failureReason || 'Simulated async partner disbursement rejection';
      }
    }

    return {
      providerRef,
      status: tx.status,
      details: {
        updatedAt: tx.updatedAt,
        error: tx.failureReason,
        requiresReviewReason: tx.requiresReviewReason
      }
    };
  }

  async cancel(providerRef: string): Promise<ProviderCancelResult> {
    const tx = this.transactions.get(providerRef);
    if (!tx) {
      return { providerRef, cancelled: false, reason: 'Transaction reference not found' };
    }
    if (tx.status === 'COMPLETED') {
      return { providerRef, cancelled: false, reason: 'Transaction already settled externally' };
    }
    tx.status = 'FAILED';
    tx.failureReason = 'Cancelled during compensation';
    tx.updatedAt = new Date().toISOString();
    return { providerRef, cancelled: true };
  }

  setTransactionStatus(providerRef: string, status: ProviderTransactionStatus, reason?: string): void {
    const tx = this.transactions.get(providerRef);
    if (!tx) return;
    tx.status = status;
    if (status === 'FAILED') tx.failureReason = reason || 'External failure';
    if (status === 'REQUIRES_REVIEW') tx.requiresReviewReason = reason || 'Manual review flagged';
    tx.updatedAt = new Date().toISOString();
  }

  verifyWebhookSignature(rawBody: string, signature: string): boolean {
    if (!rawBody || !signature) return false;
    const expected = createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex');
    const actualBuf = Buffer.from(signature.toLowerCase(), 'utf8');
    const expectedBuf = Buffer.from(expected.toLowerCase(), 'utf8');
    if (actualBuf.length !== expectedBuf.length) return false;
    return timingSafeEqual(actualBuf, expectedBuf);
  }

  async processWebhookEvent(
    event: WebhookEvent
  ): Promise<{ handled: boolean; providerRef: string; status: ProviderTransactionStatus }> {
    const payload = (event.payload || {}) as {
      providerRef?: string;
      status?: ProviderTransactionStatus;
      simulateTransientError?: boolean;
      error?: string;
    };

    if (this.transientWebhookFailuresRemaining > 0) {
      this.transientWebhookFailuresRemaining -= 1;
      throw new Error('Simulated transient provider webhook processing error');
    }

    if (payload.simulateTransientError) {
      throw new Error('Transient downstream timeout while decoding provider webhook');
    }

    const providerRef = payload.providerRef || '';
    if (!providerRef) {
      return { handled: false, providerRef: '', status: 'FAILED' };
    }

    const status: ProviderTransactionStatus =
      payload.status ||
      (event.eventType === 'payment.completed'
        ? 'COMPLETED'
        : event.eventType === 'payment.failed'
          ? 'FAILED'
          : event.eventType === 'payment.review'
            ? 'REQUIRES_REVIEW'
            : event.eventType === 'payment.pending'
              ? 'PENDING'
              : 'PROCESSING');

    this.setTransactionStatus(providerRef, status, payload.error);
    return { handled: true, providerRef, status };
  }

  createSignedWebhook(
    providerRef: string,
    status: ProviderTransactionStatus,
    options?: {
      providerEventId?: string;
      eventType?: string;
      reason?: string;
      simulateTransientError?: boolean;
    }
  ): SignedWebhookBundle {
    const eventType =
      options?.eventType ||
      (status === 'COMPLETED'
        ? 'payment.completed'
        : status === 'FAILED'
          ? 'payment.failed'
          : status === 'REQUIRES_REVIEW'
            ? 'payment.review'
            : status === 'PENDING'
              ? 'payment.pending'
              : 'payment.processing');

    const payload: Record<string, unknown> = {
      event: eventType,
      providerRef,
      status,
      ...(options?.reason ? { error: options.reason } : {}),
      ...(options?.simulateTransientError ? { simulateTransientError: true } : {}),
      timestamp: new Date().toISOString()
    };

    const rawBody = JSON.stringify(payload);
    const signature = createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex');
    const providerEventId = options?.providerEventId || `async_evt_${Date.now()}_${randomBytes(3).toString('hex')}`;

    return {
      rawBody,
      signature,
      event: {
        id: `ev_async_${randomBytes(4).toString('hex')}`,
        providerId: this.providerId,
        providerEventId,
        eventType,
        payload,
        signature,
        receivedAt: new Date().toISOString(),
        status: 'UNPROCESSED',
        providerRef
      }
    };
  }
}

export const mockAsyncAdapter = new MockAsyncProvider();
