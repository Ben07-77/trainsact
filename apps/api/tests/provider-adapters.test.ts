import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { providerRegistry } from '../src/modules/providers/registry.ts';
import { MockBankDepositAdapter } from '../src/modules/providers/mock-bank-deposit.adapter.ts';
import { MockFxCryptoSwapAdapter } from '../src/modules/providers/mock-fx-crypto.adapter.ts';
import { MockBankWithdrawalAdapter } from '../src/modules/providers/mock-bank-withdrawal.adapter.ts';

describe('Provider Adapter Layer & Rail Mocks', () => {
  test('MockBankDepositAdapter quotes and executes deposit properly', async () => {
    const depositAdapter = new MockBankDepositAdapter();
    const quote = await depositAdapter.quote({
      fromCurrency: 'NGN',
      toCurrency: 'NGN',
      amountMinor: 20_000_000n, // ₦200,000
      userId: 'usr_test_1'
    });

    assert.equal(quote.fromAmountMinor, 20_000_000n);
    assert.equal(quote.feeMinor, 5_000n); // ₦50 nominal fee
    assert.equal(quote.toAmountMinor, 19_995_000n);

    const result = await depositAdapter.execute({
      transactionId: 'txn_dep_1',
      quoteId: quote.quoteId,
      idempotencyKey: 'idemp_dep_1',
      userId: 'usr_test_1'
    });

    assert.equal(result.status, 'SUCCESS');
    assert.ok(result.providerRef.startsWith('dep_ref_'));

    const status = await depositAdapter.status(result.providerRef);
    assert.equal(status.status, 'SUCCESS');
  });

  test('MockFxCryptoSwapAdapter computes exchange rate, fees, and enforces 60s TTL', async () => {
    const swapAdapter = new MockFxCryptoSwapAdapter();
    const quote = await swapAdapter.quote({
      fromCurrency: 'NGN',
      toCurrency: 'USDC',
      amountMinor: 20_000_000n, // ₦200,000
      userId: 'usr_test_1'
    });

    assert.equal(quote.fromCurrency, 'NGN');
    assert.equal(quote.toCurrency, 'USDC');
    // Fee: 25 bps = 0.25% of 20,000,000 = 50,000 kobo (₦500.00)
    assert.equal(quote.feeMinor, 50_000n);
    assert.ok(quote.toAmountMinor > 0n);
    assert.equal(quote.rateDisplay, '1 USD = ₦1,520.00');

    // TTL check: between 55 and 61 seconds in future
    const ttlSeconds = (new Date(quote.expiresAt).getTime() - Date.now()) / 1000;
    assert.ok(ttlSeconds >= 55 && ttlSeconds <= 61, `TTL was ${ttlSeconds}s`);

    // Execution before expiry
    const execResult = await swapAdapter.execute({
      transactionId: 'txn_swap_1',
      quoteId: quote.quoteId,
      idempotencyKey: 'idemp_swap_1',
      userId: 'usr_test_1'
    });

    assert.equal(execResult.status, 'SUCCESS');
    assert.ok(execResult.providerRef.startsWith('fx_swap_'));
  });

  test('MockFxCryptoSwapAdapter rejects expired quotes', async () => {
    const swapAdapter = new MockFxCryptoSwapAdapter();
    const quote = await swapAdapter.quote({
      fromCurrency: 'NGN',
      toCurrency: 'USDC',
      amountMinor: 5_000_000n,
      userId: 'usr_test_1'
    });

    // Artificially expire quote
    (quote as any).expiresAt = new Date(Date.now() - 5000).toISOString();

    const execResult = await swapAdapter.execute({
      transactionId: 'txn_expired',
      quoteId: quote.quoteId,
      idempotencyKey: 'idemp_expired',
      userId: 'usr_test_1'
    });

    assert.equal(execResult.status, 'FAILED');
    assert.match(execResult.failureReason || '', /expired/i);
  });

  test('MockBankWithdrawalAdapter calculates payout fee and executes settlement', async () => {
    const withdrawalAdapter = new MockBankWithdrawalAdapter();
    const quote = await withdrawalAdapter.quote({
      fromCurrency: 'NGN',
      toCurrency: 'NGN',
      amountMinor: 10_000_000n, // ₦100,000
      userId: 'usr_test_1'
    });

    assert.equal(quote.feeMinor, 10_000n); // ₦100 fee
    assert.equal(quote.toAmountMinor, 9_990_000n);

    const execResult = await withdrawalAdapter.execute({
      transactionId: 'txn_wdr_1',
      quoteId: quote.quoteId,
      idempotencyKey: 'idemp_wdr_1',
      userId: 'usr_test_1'
    });

    assert.equal(execResult.status, 'SUCCESS');
    assert.ok(execResult.providerRef.startsWith('wdr_nip_'));
  });

  test('ProviderRegistry resolves registered adapters for supported corridors', () => {
    const depAdapter = providerRegistry.findAdapterForPair('NGN', 'NGN', 'DEPOSIT');
    assert.equal(depAdapter.providerId, 'mock-bank-deposit');

    const wdrAdapter = providerRegistry.findAdapterForPair('NGN', 'NGN', 'WITHDRAW');
    assert.equal(wdrAdapter.providerId, 'mock-bank-withdrawal');

    const fxAdapter = providerRegistry.findAdapterForPair('NGN', 'USDC');
    assert.equal(fxAdapter.providerId, 'mock-fx-swap');
  });
});
