import type {
  CurrencyCode,
  IConversionProvider,
  ConversionQuote,
  ConversionQuoteRequest
} from '../../../../../packages/shared/src/types/index.ts';
import { MINOR_TO_USD_RATIO } from './unified-balance.service.ts';
import { formatCurrency } from '../../../../../packages/shared/src/currency.ts';

/**
 * ============================================================================
 * INTERNAL TREASURY CONVERSION PROVIDER — STATUS: SIMULATION ONLY
 * ============================================================================
 * Implements IConversionProvider using trAInsact internal treasury accounts
 * (SYS:TREASURY:<from> and SYS:TREASURY:<to>).
 *
 * NOTICE (SECURITY.md):
 * - In a local/sandbox environment, this provides zero-slippage BigInt rational FX.
 * - In production, this seam MUST be replaced with a licensed liquidity partner
 *   (e.g., Circle, Yellow Card, Bridge, or a licensed FX brokerage).
 * ============================================================================
 */
export class InternalTreasuryConversionProvider implements IConversionProvider {
  readonly providerId = 'internal-treasury-sim';
  readonly name = 'Internal Treasury Conversion (Simulation Seam)';
  readonly isSimulation = true;

  async quote(request: ConversionQuoteRequest): Promise<ConversionQuote> {
    const { fromCurrency, toCurrency, amountMinor } = request;

    if (fromCurrency === toCurrency) {
      return {
        quoteId: `q_sim_${Date.now()}`,
        fromCurrency,
        fromAmountMinor: amountMinor,
        toCurrency,
        toAmountMinor: amountMinor,
        rateDisplay: `1 ${fromCurrency} = 1 ${toCurrency}`,
        spreadBasisPoints: 0,
        feeMinor: 0n,
        expiresAt: new Date(Date.now() + 60_000).toISOString()
      };
    }

    const rFrom = MINOR_TO_USD_RATIO[fromCurrency];
    const rTo = MINOR_TO_USD_RATIO[toCurrency];

    if (!rFrom || !rTo) {
      throw new Error(`Unsupported conversion pair: ${fromCurrency} -> ${toCurrency}`);
    }

    // Exact floor conversion: (amountMinor * from.num * to.den) / (from.den * to.num)
    const toAmountMinor = (amountMinor * rFrom.num * rTo.den) / (rFrom.den * rTo.num);

    const fromSample = 100n; // 1 unit sample
    const sampleConverted = (fromSample * rFrom.num * rTo.den) / (rFrom.den * rTo.num);
    const rateDisplay = `1 ${fromCurrency} ≈ ${formatCurrency(sampleConverted, toCurrency)}`;

    return {
      quoteId: `q_sim_${Date.now()}`,
      fromCurrency,
      fromAmountMinor: amountMinor,
      toCurrency,
      toAmountMinor,
      rateDisplay,
      spreadBasisPoints: 0,
      feeMinor: 0n,
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
  }
}

export const internalTreasuryConversionProvider = new InternalTreasuryConversionProvider();
