import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  toMinorUnits,
  fromMinorUnits,
  formatCurrency,
  calculateFeeBasisPoints,
  convertMinorUnits,
  RATE_SCALE
} from '../src/currency.ts';

describe('Currency and Minor Unit Arithmetic', () => {
  test('converts decimal amounts to minor units accurately', () => {
    assert.equal(toMinorUnits(150.50, 'NGN'), 15050n);
    assert.equal(toMinorUnits('200000.00', 'NGN'), 20000000n);
    assert.equal(toMinorUnits(12.34, 'USD'), 1234n);
    assert.equal(toMinorUnits(0.00054321, 'BTC'), 54321n);
  });

  test('converts minor units back to decimal strings without rounding issues', () => {
    assert.equal(fromMinorUnits(15050n, 'NGN'), '150.50');
    assert.equal(fromMinorUnits(20000000n, 'NGN'), '200000.00');
    assert.equal(fromMinorUnits(1234n, 'USD'), '12.34');
    assert.equal(fromMinorUnits(54321n, 'BTC'), '0.00054321');
  });

  test('formats currencies with appropriate regional symbols', () => {
    assert.equal(formatCurrency(20000000n, 'NGN'), '₦200,000.00');
    assert.equal(formatCurrency(13125n, 'USDC'), 'USDC 131.25');
    assert.equal(formatCurrency(1234n, 'USD'), '$12.34');
  });

  test('calculates basis points fees correctly', () => {
    // 50 basis points (0.5%) on ₦200,000.00 (20,000,000 kobo)
    const amount = 20_000_000n;
    const fee = calculateFeeBasisPoints(amount, 50); // 0.5%
    assert.equal(fee, 100_000n); // ₦1,000.00 = 100,000 kobo
  });

  test('converts minor units using scaled exchange rates', () => {
    // Suppose 1 USD = 1500 NGN. Rate scaled is (1 / 1500) * 1,000,000 = ~666n
    // Let's test 150,000 NGN -> USD (at 1 NGN = 0.00066666 USD)
    // In kobo: 15,000,000 kobo.
    // If rate is 1 NGN = 0.000666 USD => rateScaled = 666n
    const ngnAmountMinor = 15_000_000n; // ₦150,000
    // Rate: 1 NGN = 0.000650 USD => 650n per 1,000,000
    const rateScaled = 650n;
    const usdCents = convertMinorUnits(ngnAmountMinor, 'NGN', 'USD', rateScaled);
    // 15,000,000 * 650 / 1,000,000 = 9750 cents ($97.50)
    assert.equal(usdCents, 9750n);
  });
});
