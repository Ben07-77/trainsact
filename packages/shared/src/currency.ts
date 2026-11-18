import type { CurrencyCode } from './types/index.ts';
import { CURRENCY_DECIMALS } from './types/index.ts';

export const RATE_SCALE = 1_000_000n; // Scaling factor for fixed-point exchange rates

/**
 * Converts a standard float or decimal string into integer minor units (e.g. 150.50 NGN -> 15050 kobo).
 */
export function toMinorUnits(amount: number | string, currency: CurrencyCode): bigint {
  const decimals = CURRENCY_DECIMALS[currency];
  const numStr = typeof amount === 'number' ? amount.toFixed(decimals) : amount.trim();
  const [whole, fraction = ''] = numStr.split('.');
  const paddedFraction = fraction.padEnd(decimals, '0').slice(0, decimals);
  const sign = whole.startsWith('-') ? -1n : 1n;
  const cleanWhole = whole.replace(/^-/, '') || '0';
  return sign * (BigInt(cleanWhole) * (10n ** BigInt(decimals)) + BigInt(paddedFraction || '0'));
}

/**
 * Converts integer minor units into a human-readable decimal string.
 */
export function fromMinorUnits(amountMinor: bigint | number, currency: CurrencyCode): string {
  const decimals = CURRENCY_DECIMALS[currency];
  const minor = BigInt(amountMinor);
  const isNegative = minor < 0n;
  const absMinor = isNegative ? -minor : minor;
  
  const divisor = 10n ** BigInt(decimals);
  const whole = absMinor / divisor;
  const fraction = absMinor % divisor;
  
  const formattedFraction = fraction.toString().padStart(decimals, '0');
  const signStr = isNegative ? '-' : '';
  return `${signStr}${whole}.${formattedFraction}`;
}

/**
 * Formats minor units into local currency display format with symbol.
 */
export function formatCurrency(amountMinor: bigint | number, currency: CurrencyCode): string {
  const decimalStr = fromMinorUnits(amountMinor, currency);
  const [whole, fraction] = decimalStr.split('.');
  const withCommas = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  
  const symbols: Record<CurrencyCode, string> = {
    NGN: '₦',
    USD: '$',
    USDC: 'USDC ',
    USDT: 'USDT ',
    EUR: '€',
    GBP: '£',
    GHS: 'GH₵',
    KES: 'KSh ',
    ZAR: 'R ',
    BTC: '₿',
    ETH: 'Ξ'
  };

  const symbol = symbols[currency] || `${currency} `;
  return `${symbol}${withCommas}.${fraction}`;
}

/**
 * Calculates fee using basis points (1 bp = 0.01% = 1/10000).
 */
export function calculateFeeBasisPoints(amountMinor: bigint, basisPoints: number): bigint {
  if (amountMinor <= 0n || basisPoints <= 0) return 0n;
  return (amountMinor * BigInt(basisPoints)) / 10000n;
}

/**
 * Converts minor units between currencies using a scaled exchange rate.
 * targetAmount = (sourceAmount * rateScaled) / (RATE_SCALE * (10^(sourceDec - targetDec)))
 */
export function convertMinorUnits(
  sourceAmountMinor: bigint,
  sourceCurrency: CurrencyCode,
  targetCurrency: CurrencyCode,
  rateScaled: bigint
): bigint {
  const sourceDec = CURRENCY_DECIMALS[sourceCurrency];
  const targetDec = CURRENCY_DECIMALS[targetCurrency];
  
  // (sourceAmountMinor * rateScaled)
  let result = sourceAmountMinor * rateScaled;
  
  if (targetDec > sourceDec) {
    const scaleDiff = 10n ** BigInt(targetDec - sourceDec);
    result = (result * scaleDiff) / RATE_SCALE;
  } else if (sourceDec > targetDec) {
    const scaleDiff = 10n ** BigInt(sourceDec - targetDec);
    result = result / (RATE_SCALE * scaleDiff);
  } else {
    result = result / RATE_SCALE;
  }
  
  return result;
}
