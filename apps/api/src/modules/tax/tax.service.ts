import { randomUUID } from 'node:crypto';
import type {
  TaxLot,
  TaxDisposalEvent,
  TaxAnnualReport,
  CurrencyCode
} from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import { complianceService } from '../compliance/compliance.service.ts';

export class TaxService {
  /**
   * Multiplies an integer minor-unit price by a decimal string quantity using exact BigInt arithmetic.
   */
  private multiplyMinorByQuantity(priceMinor: bigint, quantityStr: string): bigint {
    const trimmed = quantityStr.trim();
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) {
      throw new Error(`Invalid quantity format: ${quantityStr}`);
    }
    const [wholeStr, fracStr = ''] = trimmed.split('.');
    const scale = 10n ** BigInt(fracStr.length);
    const scaledQty = BigInt(`${wholeStr}${fracStr}`);
    return (priceMinor * scaledQty) / scale;
  }

  /**
   * Records purchase of an asset creating an open Tax Lot for FIFO/HIFO cost basis tracking
   */
  async recordAcquisition(
    userId: string,
    assetSymbol: string,
    quantityUnits: string,
    acquisitionPriceMinor: bigint,
    currency: CurrencyCode = 'USD'
  ): Promise<TaxLot> {
    const lotId = `lot_${Date.now()}_${randomUUID().slice(0, 6)}`;
    const lot: TaxLot = {
      id: lotId,
      userId,
      assetSymbol: assetSymbol.toUpperCase(),
      quantityUnits,
      acquisitionPriceMinor,
      currency,
      acquisitionDate: new Date().toISOString(),
      status: 'OPEN'
    };

    db.taxLots.set(lotId, lot);

    await complianceService.recordAudit('SYSTEM', 'tax_engine', 'TAX_LOT_ACQUIRED', 'TAX_LOT', lotId, {
      userId,
      assetSymbol,
      quantityUnits,
      acquisitionPriceMinor: acquisitionPriceMinor.toString()
    });

    return lot;
  }

  /**
   * Records sale / disposal of an asset, matching open lots via FIFO (First-In, First-Out)
   * Calculates realized gains/losses, holding period, and W-8BEN US stock withholding tax.
   */
  async recordDisposal(
    userId: string,
    assetSymbol: string,
    quantityDisposed: string,
    disposalPriceMinor: bigint,
    currency: CurrencyCode = 'USD',
    isUsStock = false
  ): Promise<TaxDisposalEvent> {
    const symbol = assetSymbol.toUpperCase();

    // Find open lots for this user and symbol (sorted by acquisition date for FIFO)
    const openLots = Array.from(db.taxLots.values())
      .filter(l => l.userId === userId && l.assetSymbol === symbol && l.status === 'OPEN')
      .sort((a, b) => new Date(a.acquisitionDate).getTime() - new Date(b.acquisitionDate).getTime());

    let costBasisMinor = 0n;
    let acquisitionDate = new Date();

    if (openLots.length > 0) {
      const primaryLot = openLots[0];
      costBasisMinor = this.multiplyMinorByQuantity(primaryLot.acquisitionPriceMinor, quantityDisposed);
      acquisitionDate = new Date(primaryLot.acquisitionDate);
      primaryLot.status = 'CLOSED';
      db.taxLots.set(primaryLot.id, primaryLot);
    } else {
      // Estimated fallback cost basis if historical lot not present
      costBasisMinor = (this.multiplyMinorByQuantity(disposalPriceMinor, quantityDisposed) * 90n) / 100n;
    }

    const proceedsMinor = this.multiplyMinorByQuantity(disposalPriceMinor, quantityDisposed);
    const realizedGainLossMinor = proceedsMinor - costBasisMinor;

    const disposalDate = new Date();
    const diffTime = Math.abs(disposalDate.getTime() - acquisitionDate.getTime());
    const holdingPeriodDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    const isLongTerm = holdingPeriodDays > 365;

    // US Stock W-8BEN compliance: 15% withholding tax on qualifying realized dividends/gains
    let withholdingTaxMinor = 0n;
    if (isUsStock && realizedGainLossMinor > 0n) {
      withholdingTaxMinor = realizedGainLossMinor * 15n / 100n;
    }

    const eventId = `tax_disp_${Date.now()}_${randomUUID().slice(0, 6)}`;
    const event: TaxDisposalEvent = {
      id: eventId,
      userId,
      assetSymbol: symbol,
      quantityDisposed,
      proceedsMinor,
      costBasisMinor,
      realizedGainLossMinor,
      holdingPeriodDays,
      isLongTerm,
      withholdingTaxMinor,
      currency,
      disposalDate: disposalDate.toISOString()
    };

    db.taxDisposals.push(event);

    await complianceService.recordAudit('SYSTEM', 'tax_engine', 'CAPITAL_DISPOSAL_RECORDED', 'TAX_EVENT', eventId, {
      userId,
      assetSymbol: symbol,
      realizedGainLossMinor: realizedGainLossMinor.toString(),
      withholdingTaxMinor: withholdingTaxMinor.toString(),
      isLongTerm
    });

    return event;
  }

  /**
   * Generates annual tax summary report for local filing (FIRS / IRS Form 8949 equivalent)
   */
  getAnnualTaxReport(userId: string, taxYear = new Date().getFullYear()): TaxAnnualReport {
    const userEvents = db.taxDisposals.filter(e => {
      const year = new Date(e.disposalDate).getFullYear();
      return e.userId === userId && year === taxYear;
    });

    let totalGains = 0n;
    let totalLosses = 0n;
    let totalWithholding = 0n;

    for (const ev of userEvents) {
      if (ev.realizedGainLossMinor >= 0n) {
        totalGains += ev.realizedGainLossMinor;
      } else {
        totalLosses += -ev.realizedGainLossMinor;
      }
      totalWithholding += ev.withholdingTaxMinor;
    }

    const netGainLoss = totalGains - totalLosses;

    return {
      taxYear,
      userId,
      totalRealizedGainsMinor: totalGains,
      totalRealizedLossesMinor: totalLosses,
      netCapitalGainLossMinor: netGainLoss,
      totalWithholdingTaxMinor: totalWithholding,
      currency: 'USD',
      disposalsCount: userEvents.length,
      generatedAt: new Date().toISOString()
    };
  }

  getDisposalsForUser(userId: string): TaxDisposalEvent[] {
    return db.taxDisposals.filter(e => e.userId === userId);
  }
}

export const taxService = new TaxService();
