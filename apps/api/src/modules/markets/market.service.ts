import { randomUUID } from 'node:crypto';
import type {
  MarketQuote,
  OptionContract,
  MarketOrder,
  MarketAssetType,
  CurrencyCode
} from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import { authService } from '../auth/auth.service.ts';
import { ledgerService } from '../ledger/ledger.service.ts';
import { complianceService } from '../compliance/compliance.service.ts';
import { taxService } from '../tax/tax.service.ts';

export class MarketService {
  // Real-time market prices in minor units (e.g. cents for USD)
  private quotes: Record<string, MarketQuote> = {
    // US Stocks
    'AAPL': {
      symbol: 'AAPL',
      name: 'Apple Inc.',
      assetType: 'US_STOCK',
      currentPriceMinor: 228_50n, // $228.50
      currency: 'USD',
      change24hPercent: 1.45,
      bidMinor: 228_40n,
      askMinor: 228_60n,
      volume24h: 48_500_000n,
      high24hMinor: 230_10n,
      low24hMinor: 226_80n,
      marketCapMinor: 3_450_000_000_000_00n
    },
    'NVDA': {
      symbol: 'NVDA',
      name: 'NVIDIA Corporation',
      assetType: 'US_STOCK',
      currentPriceMinor: 142_20n, // $142.20
      currency: 'USD',
      change24hPercent: 3.12,
      bidMinor: 142_15n,
      askMinor: 142_25n,
      volume24h: 92_000_000n,
      high24hMinor: 144_50n,
      low24hMinor: 139_80n
    },
    'TSLA': {
      symbol: 'TSLA',
      name: 'Tesla, Inc.',
      assetType: 'US_STOCK',
      currentPriceMinor: 248_10n, // $248.10
      currency: 'USD',
      change24hPercent: -0.85,
      bidMinor: 248_00n,
      askMinor: 248_20n,
      volume24h: 65_000_000n,
      high24hMinor: 252_00n,
      low24hMinor: 245_50n
    },
    'SPY': {
      symbol: 'SPY',
      name: 'SPDR S&P 500 ETF Trust',
      assetType: 'US_STOCK',
      currentPriceMinor: 585_00n, // $585.00
      currency: 'USD',
      change24hPercent: 0.65,
      bidMinor: 584_95n,
      askMinor: 585_05n,
      volume24h: 75_000_000n,
      high24hMinor: 586_20n,
      low24hMinor: 583_40n
    },
    // Crypto
    'BTC': {
      symbol: 'BTC',
      name: 'Bitcoin Core',
      assetType: 'CRYPTO',
      currentPriceMinor: 91_500_00n, // $91,500.00
      currency: 'USD',
      change24hPercent: 2.80,
      bidMinor: 91_490_00n,
      askMinor: 91_510_00n,
      volume24h: 38_000_000_000_00n,
      high24hMinor: 92_400_00n,
      low24hMinor: 89_200_00n
    },
    'ETH': {
      symbol: 'ETH',
      name: 'Ethereum',
      assetType: 'CRYPTO',
      currentPriceMinor: 3_250_00n, // $3,250.00
      currency: 'USD',
      change24hPercent: 1.95,
      bidMinor: 3_249_00n,
      askMinor: 3_251_00n,
      volume24h: 18_000_000_000_00n,
      high24hMinor: 3_310_00n,
      low24hMinor: 3_180_00n
    }
  };

  // Stock Option Contracts Matrix
  private optionChains: OptionContract[] = [
    {
      contractSymbol: 'AAPL261218C00230000',
      underlyingSymbol: 'AAPL',
      strikePriceMinor: 230_00n, // $230 Strike
      expiryDate: '2026-12-18',
      optionType: 'CALL',
      premiumMinor: 6_45n, // $6.45
      delta: 0.54,
      gamma: 0.032,
      theta: -0.045,
      vega: 0.18,
      impliedVolatilityPercent: 24.5,
      openInterest: 14200
    },
    {
      contractSymbol: 'AAPL261218P00225000',
      underlyingSymbol: 'AAPL',
      strikePriceMinor: 225_00n, // $225 Strike
      expiryDate: '2026-12-18',
      optionType: 'PUT',
      premiumMinor: 4_80n, // $4.80
      delta: -0.42,
      gamma: 0.029,
      theta: -0.041,
      vega: 0.16,
      impliedVolatilityPercent: 26.0,
      openInterest: 9800
    },
    {
      contractSymbol: 'NVDA261218C00150000',
      underlyingSymbol: 'NVDA',
      strikePriceMinor: 150_00n, // $150 Strike
      expiryDate: '2026-12-18',
      optionType: 'CALL',
      premiumMinor: 5_20n, // $5.20
      delta: 0.48,
      gamma: 0.041,
      theta: -0.062,
      vega: 0.22,
      impliedVolatilityPercent: 38.2,
      openInterest: 26500
    },
    {
      contractSymbol: 'SPY261218C00590000',
      underlyingSymbol: 'SPY',
      strikePriceMinor: 590_00n, // $590 Strike
      expiryDate: '2026-12-18',
      optionType: 'CALL',
      premiumMinor: 7_10n, // $7.10
      delta: 0.51,
      gamma: 0.021,
      theta: -0.038,
      vega: 0.28,
      impliedVolatilityPercent: 14.8,
      openInterest: 45000
    }
  ];

  getAllQuotes(): MarketQuote[] {
    return Object.values(this.quotes);
  }

  getQuote(symbol: string): MarketQuote | undefined {
    return this.quotes[symbol.toUpperCase()];
  }

  getOptionChain(underlyingSymbol: string): OptionContract[] {
    return this.optionChains.filter(c => c.underlyingSymbol.toUpperCase() === underlyingSymbol.toUpperCase());
  }

  /**
   * Curated Simulated Baskets (Gate 0 Scope Freeze compliant: labelled Illustrative (simulated) with full risk list)
   */
  getSimpleBaskets() {
    return [
      {
        id: 'basket_tech_titans',
        name: 'US Tech Index Basket (Simulated)',
        description: 'Illustrative (simulated) fractional basket exposure to major US technology equities. Market value fluctuates daily.',
        riskScore: 3,
        historicalReturn1y: 'Illustrative (simulated) — variable market return',
        risks: ['Market volatility risk', 'Counterparty & custodian risk', 'Liquidity risk'],
        allocation: [{ symbol: 'AAPL', weight: 35 }, { symbol: 'NVDA', weight: 40 }, { symbol: 'TSLA', weight: 25 }],
        minimumAmountUsd: 10
      },
      {
        id: 'basket_inflation_shield',
        name: 'Digital USD Reserve (Simulated)',
        description: 'Illustrative (simulated): Digital US Dollar (USDC) liquidity reserve. Variable rate, never guaranteed. Carries counterparty, de-peg, and liquidity risks.',
        riskScore: 1,
        historicalReturn1y: 'Illustrative (simulated) — variable (not guaranteed)',
        risks: ['Counterparty risk', 'Stablecoin de-peg risk', 'Liquidity & redemption risk'],
        allocation: [{ symbol: 'USDC', weight: 100 }],
        minimumAmountUsd: 5
      },
      {
        id: 'basket_core_crypto',
        name: 'Core Digital Asset DCA (Simulated)',
        description: 'Illustrative (simulated) recurring Bitcoin and Ethereum allocation. High volatility; capital is at risk.',
        riskScore: 4,
        historicalReturn1y: 'Illustrative (simulated) — high volatility',
        risks: ['Extreme volatility risk', 'Counterparty & custody risk', 'Liquidity risk'],
        allocation: [{ symbol: 'BTC', weight: 70 }, { symbol: 'ETH', weight: 30 }],
        minimumAmountUsd: 10
      }
    ];
  }

  /**
   * Places and fills an order in the market (Shares or Options — LABS simulated)
   */
  async placeOrder(input: {
    userId: string;
    symbol: string;
    assetType: MarketAssetType;
    side: 'BUY' | 'SELL';
    orderType: 'MARKET' | 'LIMIT';
    quantity: number;
    limitPriceMinor?: bigint;
    currency?: CurrencyCode;
  }): Promise<MarketOrder> {
    const user = await authService.getUserById(input.userId);
    if (!user) throw new Error('User not found');

    const quote = this.getQuote(input.symbol);
    const option = input.assetType === 'OPTION' ? this.optionChains.find(c => c.contractSymbol === input.symbol) : undefined;

    if (!quote && !option) {
      throw new Error(`Symbol ${input.symbol} not available in market routing`);
    }

    const priceMinor = option ? option.premiumMinor : quote!.currentPriceMinor;
    const scaledQty = BigInt(Math.max(1, Math.round(input.quantity * 10_000)));
    const totalAmountMinor = (priceMinor * scaledQty) / 10_000n;
    const currency: CurrencyCode = input.currency || 'USD';

    const userCashAccount = await ledgerService.getUserAccount(input.userId, currency);
    const balance = await ledgerService.getAccountBalance(userCashAccount.id);

    if (input.side === 'BUY' && balance.balanceMinor < totalAmountMinor) {
      throw new Error(`Insufficient funds: Order requires ${totalAmountMinor} ${currency}, available balance is ${balance.balanceMinor} ${currency}`);
    }

    const orderId = `ord_${Date.now()}_${randomUUID().slice(0, 6)}`;
    const brokerSettlement = await ledgerService.getSystemAccount('SETTLEMENT', currency);

    const entries: any[] = input.side === 'BUY' ? [
      { accountId: userCashAccount.id, entryType: 'CREDIT', amountMinor: totalAmountMinor, currency, description: `${input.symbol} purchase cash debit` },
      { accountId: brokerSettlement.id, entryType: 'DEBIT', amountMinor: totalAmountMinor, currency, description: 'Brokerage market clearing' }
    ] : [
      { accountId: brokerSettlement.id, entryType: 'CREDIT', amountMinor: totalAmountMinor, currency, description: 'Asset sale proceeds' },
      { accountId: userCashAccount.id, entryType: 'DEBIT', amountMinor: totalAmountMinor, currency, description: 'Asset sale proceeds credit' }
    ];

    // If buying/selling a ledger-tracked crypto asset (BTC / ETH), settle the crypto leg atomically too
    const symUpper = input.symbol.toUpperCase();
    if (symUpper === 'BTC' || symUpper === 'ETH') {
      const cryptoCurr = symUpper as CurrencyCode;
      const cryptoMinor = BigInt(Math.max(1, Math.round(input.quantity * 100_000_000)));
      const userCryptoAcc = await ledgerService.getUserAccount(input.userId, cryptoCurr);
      const cryptoSettlement = await ledgerService.getSystemAccount('SETTLEMENT', cryptoCurr);
      if (input.side === 'BUY') {
        entries.push(
          { accountId: userCryptoAcc.id, entryType: 'DEBIT', amountMinor: cryptoMinor, currency: cryptoCurr, description: `Settle ${symUpper} purchase` },
          { accountId: cryptoSettlement.id, entryType: 'CREDIT', amountMinor: cryptoMinor, currency: cryptoCurr, description: `${symUpper} inventory clearing` }
        );
      } else {
        entries.push(
          { accountId: userCryptoAcc.id, entryType: 'CREDIT', amountMinor: cryptoMinor, currency: cryptoCurr, description: `Debit ${symUpper} sale` },
          { accountId: cryptoSettlement.id, entryType: 'DEBIT', amountMinor: cryptoMinor, currency: cryptoCurr, description: `${symUpper} inventory clearing` }
        );
      }
    }

    await ledgerService.postTransaction({
      idempotencyKey: `trade_${orderId}`,
      reference: `MKT-${input.symbol}-${input.side}`,
      description: `${input.side} ${input.quantity} ${input.symbol} at ${priceMinor} ${currency}`,
      entries
    });

    if (input.side === 'BUY') {
      await taxService.recordAcquisition(input.userId, input.symbol, input.quantity.toString(), priceMinor, currency);
    } else {
      await taxService.recordDisposal(input.userId, input.symbol, input.quantity.toString(), priceMinor, currency, input.assetType === 'US_STOCK');
    }

    const order: MarketOrder = {
      id: orderId,
      userId: input.userId,
      symbol: input.symbol,
      assetType: input.assetType,
      side: input.side,
      orderType: input.orderType,
      quantityFormatted: input.quantity.toString(),
      filledPriceMinor: priceMinor,
      totalAmountMinor,
      currency,
      status: 'FILLED',
      createdAt: new Date().toISOString()
    };

    db.marketOrders.set(orderId, order);

    await complianceService.recordAudit('USER', input.userId, 'MARKET_ORDER_FILLED', 'MARKET_ORDER', orderId, {
      symbol: input.symbol,
      side: input.side,
      totalAmountMinor: totalAmountMinor.toString(),
      currency
    });

    return order;
  }
}

export const marketService = new MarketService();
