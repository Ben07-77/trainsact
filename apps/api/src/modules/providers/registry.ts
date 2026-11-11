import type { CurrencyCode, IProviderAdapter } from './interfaces.ts';
import { MockBankDepositAdapter } from './mock-bank-deposit.adapter.ts';
import { MockFxCryptoSwapAdapter } from './mock-fx-crypto.adapter.ts';
import { MockBankWithdrawalAdapter } from './mock-bank-withdrawal.adapter.ts';
import { yellowCardAdapter } from './yellowcard.adapter.ts';
import { mockAsyncAdapter } from './mock-async.adapter.ts';

export class ProviderRegistry {
  private adapters = new Map<string, IProviderAdapter>();

  constructor() {
    this.register(new MockBankDepositAdapter());
    this.register(new MockFxCryptoSwapAdapter());
    this.register(new MockBankWithdrawalAdapter());
    this.register(yellowCardAdapter);
    this.register(mockAsyncAdapter);
  }

  register(adapter: IProviderAdapter): void {
    this.adapters.set(adapter.providerId, adapter);
  }

  getAdapter(providerId: string): IProviderAdapter {
    const adapter = this.adapters.get(providerId);
    if (!adapter) throw new Error(`Provider adapter ${providerId} not found in registry`);
    return adapter;
  }

  findAdapterForPair(
    from: CurrencyCode,
    to: CurrencyCode,
    intent?: 'DEPOSIT' | 'WITHDRAW' | 'SWAP'
  ): IProviderAdapter {
    if (intent === 'DEPOSIT') {
      return this.getAdapter('mock-bank-deposit');
    }
    if (intent === 'WITHDRAW') {
      return this.getAdapter('mock-bank-withdrawal');
    }

    // Default to FX / Crypto Swap
    const swap = this.getAdapter('mock-fx-swap');
    const supports = swap.supportedPairs.some(p => p.from === from && p.to === to);
    if (supports) return swap;

    for (const adapter of this.adapters.values()) {
      if (adapter.supportedPairs.some(p => p.from === from && p.to === to)) {
        return adapter;
      }
    }

    throw new Error(`No provider adapter found supporting route ${from} -> ${to}`);
  }
}

export const providerRegistry = new ProviderRegistry();
