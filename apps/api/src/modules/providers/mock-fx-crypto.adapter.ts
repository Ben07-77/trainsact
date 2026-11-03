import { randomUUID } from 'node:crypto';
import type {
  CurrencyCode,
  QuoteRequest,
  ProviderQuote,
  ExecuteRequest,
  ProviderExecutionResult,
  ProviderStatusResult,
  ProviderCancelResult,
  IProviderAdapter
} from './interfaces.ts';
import {
  calculateFeeBasisPoints,
  convertMinorUnits,
  RATE_SCALE
} from '../../../../../packages/shared/src/currency.ts';

export class MockFxCryptoSwapAdapter implements IProviderAdapter {
  readonly providerId = 'mock-fx-swap';
  readonly name = 'Global Liquidity & FX Routing Engine (Mock)';
  readonly supportedPairs: Array<{ from: CurrencyCode; to: CurrencyCode }> = [
    { from: 'NGN', to: 'USDC' },
    { from: 'USDC', to: 'NGN' },
    { from: 'USD', to: 'USDC' },
    { from: 'USDC', to: 'USD' },
    { from: 'NGN', to: 'BTC' },
    { from: 'USDC', to: 'BTC' },
    { from: 'NGN', to: 'ETH' },
    { from: 'NGN', to: 'GHS' },
    { from: 'NGN', to: 'KES' }
  ];

  // Market rates (scaled to 1,000,000)
  // For NGN -> USDC: 1 NGN = 0.00065789 USD => 658n per 1M
  // For USDC -> NGN: 1 USDC = 1515 NGN => 1,515,000,000n per 1M
  private rates: Record<string, { rateScaled: bigint; display: string }> = {
    'NGN:USDC': { rateScaled: 658n, display: '1 USD = ₦1,520.00' },
    'USDC:NGN': { rateScaled: 1_515_000_000n, display: '1 USDC = ₦1,515.00' },
    'USD:USDC': { rateScaled: 1_000_000n, display: '1 USD = 1.00 USDC' },
    'USDC:USD': { rateScaled: 1_000_000n, display: '1 USDC = 1.00 USD' },
    'USDC:BTC': { rateScaled: 11n, display: '1 BTC = $90,000.00' }, // 1 USD = 0.00001111 BTC
    'NGN:BTC': { rateScaled: 7n, display: '1 BTC = ₦136,800,000.00' },
    'NGN:ETH': { rateScaled: 240n, display: '1 ETH = ₦4,166,000.00' },
    'NGN:GHS': { rateScaled: 9_800n, display: '1 GHS = ₦102.00' },
    'NGN:KES': { rateScaled: 84_000n, display: '1 KES = ₦11.90' }
  };

  private activeQuotes = new Map<string, ProviderQuote>();
  private executions = new Map<string, { status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'CANCELLED'; details: unknown }>();

  async quote(request: QuoteRequest): Promise<ProviderQuote> {
    const pairKey = `${request.fromCurrency}:${request.toCurrency}`;
    const rateInfo = this.rates[pairKey];
    if (!rateInfo) {
      throw new Error(`Trading pair ${pairKey} not supported by ${this.providerId}`);
    }

    const quoteId = `q_fx_${randomUUID()}`;
    // 25 basis points (0.25%) platform & routing spread
    const feeMinor = calculateFeeBasisPoints(request.amountMinor, 25);
    const amountAfterFee = request.amountMinor - feeMinor;

    const toAmountMinor = convertMinorUnits(
      amountAfterFee,
      request.fromCurrency,
      request.toCurrency,
      rateInfo.rateScaled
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
      rateScaled: rateInfo.rateScaled,
      rateDisplay: rateInfo.display,
      estimatedDurationSeconds: 15,
      expiresAt: new Date(Date.now() + 60 * 1000).toISOString() // Exact 60s quote TTL
    };

    this.activeQuotes.set(quoteId, quote);
    return quote;
  }

  async execute(request: ExecuteRequest): Promise<ProviderExecutionResult> {
    const quote = this.activeQuotes.get(request.quoteId);
    if (!quote) {
      return {
        providerRef: '',
        status: 'FAILED',
        failureReason: `Quote ${request.quoteId} not found`
      };
    }

    if (new Date(quote.expiresAt).getTime() < Date.now()) {
      return {
        providerRef: '',
        status: 'FAILED',
        failureReason: `Quote ${request.quoteId} has expired`
      };
    }

    const providerRef = `fx_swap_${randomUUID().substring(0, 10)}`;
    this.executions.set(providerRef, { status: 'SUCCESS', details: { request, quote } });

    return {
      providerRef,
      status: 'SUCCESS',
      settledAt: new Date().toISOString()
    };
  }

  async status(providerRef: string): Promise<ProviderStatusResult> {
    const record = this.executions.get(providerRef);
    if (!record) return { providerRef, status: 'FAILED', details: { reason: 'Ref not found' } };
    return {
      providerRef,
      status: record.status === 'CANCELLED' ? 'FAILED' : record.status,
      details: record.details as Record<string, unknown>
    };
  }

  async cancel(providerRef: string): Promise<ProviderCancelResult> {
    const record = this.executions.get(providerRef);
    if (!record) return { providerRef, cancelled: false, reason: 'Ref not found' };
    if (record.status === 'SUCCESS') return { providerRef, cancelled: false, reason: 'Already settled' };

    record.status = 'CANCELLED';
    return { providerRef, cancelled: true };
  }
}
