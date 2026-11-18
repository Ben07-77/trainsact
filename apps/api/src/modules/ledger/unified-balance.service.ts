import type { CurrencyCode } from '../../../../../packages/shared/src/types/index.ts';
import { formatCurrency } from '../../../../../packages/shared/src/currency.ts';
import { ledgerService } from './ledger.service.ts';

export interface UsdRatio {
  num: bigint;
  den: bigint;
}

/**
 * Exact BigInt USD valuation ratio per 1 minor unit of each currency:
 * 1 minor unit = (num / den) USD.
 * Zero floating-point arithmetic.
 */
export const MINOR_TO_USD_RATIO: Record<CurrencyCode, UsdRatio> = {
  USD: { num: 1n, den: 100n },               // $1 = 100 cents
  USDC: { num: 1n, den: 100n },              // 1 USDC = 100 cents
  USDT: { num: 1n, den: 100n },              // 1 USDT = 100 cents
  NGN: { num: 1n, den: 152_000n },           // $1 = 1,520.00 NGN (152,000 kobo)
  EUR: { num: 10n, den: 925n },              // $1 = 0.925 EUR (92.5 EUR cents)
  GBP: { num: 10n, den: 781n },              // $1 = 0.781 GBP (78.1 pence)
  GHS: { num: 1n, den: 1_580n },             // $1 = 15.80 GHS (1,580 pesewas)
  KES: { num: 1n, den: 13_000n },            // $1 = 130.00 KES (13,000 cents)
  ZAR: { num: 1n, den: 1_820n },             // $1 = 18.20 ZAR (1,820 cents)
  BTC: { num: 95_000n, den: 100_000_000n },  // 1 BTC (1e8 sat) = $95,000
  ETH: { num: 3_200n, den: 100_000_000n }    // 1 ETH (1e8 wei-scaled) = $3,200
};

export const UNIFIED_CURRENCIES: CurrencyCode[] = [
  'NGN', 'USDC', 'USDT', 'USD', 'GHS', 'EUR', 'GBP', 'KES', 'ZAR', 'BTC', 'ETH'
];

const WATERFALL_ORDER: CurrencyCode[] = [
  'USD', 'USDC', 'USDT', 'NGN', 'EUR', 'GBP', 'GHS', 'KES', 'ZAR', 'BTC', 'ETH'
];

export interface FundingLeg {
  sourceCurrency: CurrencyCode;
  sourceAmountMinor: bigint;
  sourceFormatted: string;
  targetCurrency: CurrencyCode;
  targetCoveredMinor: bigint;
  targetCoveredFormatted: string;
  isConversion: boolean;
  rateDisplay?: string;
  spreadBasisPoints?: number;
  feeMinor?: bigint;
  rateExpiresAt?: string;
}

export interface UnifiedFundingPlan {
  sufficient: boolean;
  targetCurrency: CurrencyCode;
  targetAmountMinor: bigint;
  totalUnifiedAvailableTargetMinor: bigint;
  totalUnifiedFormatted: string;
  legs: FundingLeg[];
  shortfallTargetMinor: bigint;
}

export class UnifiedBalanceService {
  private userAutoConvertPreferences = new Map<string, Set<CurrencyCode>>();

  setUserAutoConvertConsent(userId: string, currencies: CurrencyCode[]): void {
    this.userAutoConvertPreferences.set(userId, new Set(currencies));
  }

  getUserAutoConvertConsent(userId: string): CurrencyCode[] {
    const set = this.userAutoConvertPreferences.get(userId);
    return set !== undefined ? Array.from(set) : [...UNIFIED_CURRENCIES];
  }

  convertFloor(amountMinor: bigint, from: CurrencyCode, to: CurrencyCode): bigint {
    if (amountMinor <= 0n) return 0n;
    if (from === to) return amountMinor;
    const rFrom = MINOR_TO_USD_RATIO[from];
    const rTo = MINOR_TO_USD_RATIO[to];
    return (amountMinor * rFrom.num * rTo.den) / (rFrom.den * rTo.num);
  }

  convertCeil(amountMinor: bigint, from: CurrencyCode, to: CurrencyCode): bigint {
    if (amountMinor <= 0n) return 0n;
    if (from === to) return amountMinor;
    const rFrom = MINOR_TO_USD_RATIO[from];
    const rTo = MINOR_TO_USD_RATIO[to];
    const num = amountMinor * rFrom.num * rTo.den;
    const den = rFrom.den * rTo.num;
    return (num + den - 1n) / den;
  }

  async getAllUserBalances(userId: string): Promise<Array<{ currency: CurrencyCode; balanceMinor: bigint; formatted: string }>> {
    const results: Array<{ currency: CurrencyCode; balanceMinor: bigint; formatted: string }> = [];
    for (const currency of UNIFIED_CURRENCIES) {
      const acc = await ledgerService.getUserAccount(userId, currency);
      const bal = await ledgerService.getAccountBalance(acc.id);
      results.push({ currency, balanceMinor: bal.balanceMinor, formatted: bal.formatted });
    }
    return results;
  }

  async planFunding(
    userId: string,
    targetCurrency: CurrencyCode,
    targetAmountMinor: bigint,
    explicitConsentCurrencies?: CurrencyCode[]
  ): Promise<UnifiedFundingPlan> {
    const balances = await this.getAllUserBalances(userId);
    const balMap = new Map(balances.map((b) => [b.currency, b.balanceMinor]));

    const userConsent = explicitConsentCurrencies !== undefined
      ? explicitConsentCurrencies
      : this.getUserAutoConvertConsent(userId);

    let totalUnifiedAvailableTargetMinor = 0n;
    for (const b of balances) {
      if (b.currency === targetCurrency || userConsent.includes(b.currency)) {
        totalUnifiedAvailableTargetMinor += this.convertFloor(b.balanceMinor, b.currency, targetCurrency);
      }
    }

    const priority: CurrencyCode[] = [
      targetCurrency,
      ...WATERFALL_ORDER.filter((c) => c !== targetCurrency)
    ];

    const legs: FundingLeg[] = [];
    let remainingTarget = targetAmountMinor;

    for (const srcCurr of priority) {
      if (remainingTarget <= 0n) break;
      const availSource = balMap.get(srcCurr) || 0n;
      if (availSource <= 0n) continue;

      if (srcCurr === targetCurrency) {
        const takeSource = availSource >= remainingTarget ? remainingTarget : availSource;
        legs.push({
          sourceCurrency: srcCurr,
          sourceAmountMinor: takeSource,
          sourceFormatted: formatCurrency(takeSource, srcCurr),
          targetCurrency,
          targetCoveredMinor: takeSource,
          targetCoveredFormatted: formatCurrency(takeSource, targetCurrency),
          isConversion: false
        });
        remainingTarget -= takeSource;
        continue;
      }

      // Check explicit user consent to tap this foreign wallet
      if (!userConsent.includes(srcCurr)) {
        continue;
      }

      const rFrom = MINOR_TO_USD_RATIO[srcCurr];
      const rTo = MINOR_TO_USD_RATIO[targetCurrency];
      const sampleRate = (100n * rFrom.num * rTo.den) / (rFrom.den * rTo.num);
      const rateDisplay = `1 ${srcCurr} ≈ ${formatCurrency(sampleRate, targetCurrency)}`;
      const rateExpiresAt = new Date(Date.now() + 60_000).toISOString();

      const maxTargetFromSource = this.convertFloor(availSource, srcCurr, targetCurrency);
      if (maxTargetFromSource <= 0n) continue;

      if (maxTargetFromSource <= remainingTarget) {
        legs.push({
          sourceCurrency: srcCurr,
          sourceAmountMinor: availSource,
          sourceFormatted: formatCurrency(availSource, srcCurr),
          targetCurrency,
          targetCoveredMinor: maxTargetFromSource,
          targetCoveredFormatted: formatCurrency(maxTargetFromSource, targetCurrency),
          isConversion: true,
          rateDisplay,
          spreadBasisPoints: 0,
          feeMinor: 0n,
          rateExpiresAt
        });
        remainingTarget -= maxTargetFromSource;
      } else {
        let neededSource = this.convertCeil(remainingTarget, targetCurrency, srcCurr);
        if (neededSource > availSource) neededSource = availSource;
        legs.push({
          sourceCurrency: srcCurr,
          sourceAmountMinor: neededSource,
          sourceFormatted: formatCurrency(neededSource, srcCurr),
          targetCurrency,
          targetCoveredMinor: remainingTarget,
          targetCoveredFormatted: formatCurrency(remainingTarget, targetCurrency),
          isConversion: true,
          rateDisplay,
          spreadBasisPoints: 0,
          feeMinor: 0n,
          rateExpiresAt
        });
        remainingTarget = 0n;
      }
    }

    return {
      sufficient: remainingTarget === 0n,
      targetCurrency,
      targetAmountMinor,
      totalUnifiedAvailableTargetMinor,
      totalUnifiedFormatted: formatCurrency(totalUnifiedAvailableTargetMinor, targetCurrency),
      legs,
      shortfallTargetMinor: remainingTarget
    };
  }
}

export const unifiedBalanceService = new UnifiedBalanceService();
