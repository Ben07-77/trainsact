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

export class MockBankWithdrawalAdapter implements IProviderAdapter {
  readonly providerId = 'mock-bank-withdrawal';
  readonly name = 'Commercial Bank Clearing Rail (Mock NIP/ACH Payout)';
  readonly supportedPairs: Array<{ from: CurrencyCode; to: CurrencyCode }> = [
    { from: 'NGN', to: 'NGN' },
    { from: 'USD', to: 'USD' }
  ];

  private payouts = new Map<string, { status: 'PENDING' | 'SUCCESS' | 'FAILED' | 'CANCELLED'; details: unknown }>();

  async quote(request: QuoteRequest): Promise<ProviderQuote> {
    const quoteId = `q_wdr_${randomUUID()}`;
    // Nominal withdrawal fee: ₦100 for NGN (10,000 kobo), $1.00 for USD (100 cents)
    const feeMinor = request.fromCurrency === 'NGN' ? 10_000n : 100n;
    if (request.amountMinor <= feeMinor) {
      throw new Error(`Amount must be greater than withdrawal fee of ${feeMinor}`);
    }

    return {
      quoteId,
      providerId: this.providerId,
      fromCurrency: request.fromCurrency,
      toCurrency: request.toCurrency,
      fromAmountMinor: request.amountMinor,
      toAmountMinor: request.amountMinor - feeMinor,
      feeMinor,
      feeCurrency: request.fromCurrency,
      rateScaled: 1_000_000n,
      rateDisplay: '1:1 Payout',
      estimatedDurationSeconds: 45,
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    };
  }

  async execute(request: ExecuteRequest): Promise<ProviderExecutionResult> {
    const providerRef = `wdr_nip_${randomUUID().substring(0, 8)}`;
    this.payouts.set(providerRef, { status: 'SUCCESS', details: request });

    return {
      providerRef,
      status: 'SUCCESS',
      settledAt: new Date().toISOString()
    };
  }

  async status(providerRef: string): Promise<ProviderStatusResult> {
    const record = this.payouts.get(providerRef);
    if (!record) return { providerRef, status: 'FAILED', details: { reason: 'Payout ref not found' } };
    return {
      providerRef,
      status: record.status === 'CANCELLED' ? 'FAILED' : record.status,
      details: record.details as Record<string, unknown>
    };
  }

  async cancel(providerRef: string): Promise<ProviderCancelResult> {
    const record = this.payouts.get(providerRef);
    if (!record) return { providerRef, cancelled: false, reason: 'Ref not found' };
    if (record.status === 'SUCCESS') return { providerRef, cancelled: false, reason: 'Already disbursed' };

    record.status = 'CANCELLED';
    return { providerRef, cancelled: true };
  }
}
