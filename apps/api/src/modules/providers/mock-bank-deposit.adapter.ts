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

export class MockBankDepositAdapter implements IProviderAdapter {
  readonly providerId = 'mock-bank-deposit';
  readonly name = 'Instant Bank Transfer Rail (Mock NIP/ACH)';
  readonly supportedPairs: Array<{ from: CurrencyCode; to: CurrencyCode }> = [
    { from: 'NGN', to: 'NGN' },
    { from: 'USD', to: 'USD' }
  ];

  private transactions = new Map<string, { status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'CANCELLED'; details: unknown }>();

  async quote(request: QuoteRequest): Promise<ProviderQuote> {
    const quoteId = `q_dep_${randomUUID()}`;
    // Zero or flat nominal fee for bank deposit (e.g. ₦50 for NGN, $0 for USD)
    const feeMinor = request.fromCurrency === 'NGN' ? 5_000n : 0n; // ₦50.00 = 5000 kobo
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString(); // 15 mins for bank deposits

    return {
      quoteId,
      providerId: this.providerId,
      fromCurrency: request.fromCurrency,
      toCurrency: request.toCurrency,
      fromAmountMinor: request.amountMinor,
      toAmountMinor: request.amountMinor - feeMinor,
      feeMinor,
      feeCurrency: request.fromCurrency,
      rateScaled: 1_000_000n, // 1:1
      rateDisplay: '1:1 Nominal Deposit',
      estimatedDurationSeconds: 15,
      expiresAt
    };
  }

  async execute(request: ExecuteRequest): Promise<ProviderExecutionResult> {
    const providerRef = `dep_ref_${randomUUID().substring(0, 8)}`;
    this.transactions.set(providerRef, { status: 'SUCCESS', details: request });

    return {
      providerRef,
      status: 'SUCCESS',
      settledAt: new Date().toISOString()
    };
  }

  async status(providerRef: string): Promise<ProviderStatusResult> {
    const record = this.transactions.get(providerRef);
    if (!record) {
      return { providerRef, status: 'FAILED', details: { reason: 'Reference not found' } };
    }
    return {
      providerRef,
      status: record.status === 'CANCELLED' ? 'FAILED' : record.status,
      details: record.details as Record<string, unknown>
    };
  }

  async cancel(providerRef: string): Promise<ProviderCancelResult> {
    const record = this.transactions.get(providerRef);
    if (!record) return { providerRef, cancelled: false, reason: 'Reference not found' };
    if (record.status === 'SUCCESS') return { providerRef, cancelled: false, reason: 'Already settled' };

    record.status = 'CANCELLED';
    return { providerRef, cancelled: true };
  }
}
