import type {
  CurrencyCode,
  AgentInvestmentOption,
  RiskDisclosure,
  ActionPlan
} from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import { authService } from '../auth/auth.service.ts';
import { ledgerService } from '../ledger/ledger.service.ts';
import { providerRegistry } from '../providers/registry.ts';
import { actionPlanService } from '../action-plan/action-plan.service.ts';
import { formatCurrency, fromMinorUnits } from '../../../../../packages/shared/src/currency.ts';

export const AGENT_TOOLS_DEFINITIONS = [
  {
    name: 'get_user_profile',
    description: 'Retrieves user KYC tier, verification status, country, and risk profile (read-only)',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'The unique user ID' }
      },
      required: ['userId']
    }
  },
  {
    name: 'get_balances',
    description: 'Retrieves all account balances for the user across currencies (read-only)',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'The unique user ID' }
      },
      required: ['userId']
    }
  },
  {
    name: 'list_options',
    description: 'Lists vetted participation options (stablecoin savings, major assets, cross-border payments) with return ranges, lockups, and risks',
    parameters: {
      type: 'object',
      properties: {
        goal: { type: 'string', enum: ['GROWTH', 'SAVINGS_INFLATION', 'GLOBAL_PAYMENT', 'YIELD'], description: 'Primary financial objective' },
        country: { type: 'string', description: 'User country code (e.g. NG)' }
      },
      required: ['goal']
    }
  },
  {
    name: 'get_quote',
    description: 'Fetches live exchange rates, platform fees, and estimated settlement duration for a currency pair (read-only)',
    parameters: {
      type: 'object',
      properties: {
        fromCurrency: { type: 'string', description: 'Source currency code' },
        toCurrency: { type: 'string', description: 'Destination currency code' },
        amountMinor: { type: 'string', description: 'Amount in minor units (e.g. kobo/cents)' },
        userId: { type: 'string', description: 'User ID' }
      },
      required: ['fromCurrency', 'toCurrency', 'amountMinor', 'userId']
    }
  },
  {
    name: 'find_routes',
    description: 'Finds and scores feasible execution routes based on cost, speed, and country availability',
    parameters: {
      type: 'object',
      properties: {
        intent: { type: 'string' },
        fromCurrency: { type: 'string' },
        toCurrency: { type: 'string' },
        amountMinor: { type: 'string' }
      },
      required: ['intent', 'fromCurrency', 'toCurrency', 'amountMinor']
    }
  },
  {
    name: 'create_action_plan',
    description: 'Builds an immutable, cryptographically signed Action Plan ready for user confirmation in the app. DOES NOT EXECUTE.',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string' },
        intent: { type: 'string', enum: ['BUY_CRYPTO', 'DOLLAR_SAVINGS', 'INTERNATIONAL_PAYOUT', 'WITHDRAW'] },
        title: { type: 'string' },
        summary: { type: 'string' },
        fromCurrency: { type: 'string' },
        fromAmountMinor: { type: 'string' },
        toCurrency: { type: 'string' },
        estimatedTargetMinor: { type: 'string' },
        feeMinor: { type: 'string' }
      },
      required: ['userId', 'intent', 'title', 'summary', 'fromCurrency', 'fromAmountMinor', 'toCurrency']
    }
  },
  {
    name: 'explain_risk',
    description: 'Provides plain-language risk breakdowns (volatility, counterparty, smart contract, liquidity) for a product or asset',
    parameters: {
      type: 'object',
      properties: {
        assetOrProduct: { type: 'string' }
      },
      required: ['assetOrProduct']
    }
  }
];

export const INVESTMENT_OPTIONS: AgentInvestmentOption[] = [
  {
    id: 'opt_usdc_savings',
    title: 'USD Stablecoin Savings (Inflation Protection)',
    shortDescription: 'Hold digital US Dollars (USDC) backed 1:1 by cash and short-dated US Treasuries in audited US banks.',
    suitableForBeginner: true,
    targetCurrency: 'USDC',
    typicalReturnRange: '0% - 5.0% APY on savings (variable)',
    lockUpPeriod: 'None (Instant liquidity)',
    minimumAmountMinor: 100_000n, // ₦1,000
    risks: [
      {
        category: 'PLATFORM',
        severity: 'LOW',
        headline: 'Issuer Solvency',
        description: 'USDC is issued by Circle, regulated in the US and audited monthly by Deloitte.'
      }
    ]
  },
  {
    id: 'opt_major_basket',
    title: 'Long-term Core Crypto (Bitcoin & Ethereum)',
    shortDescription: 'Dollar-cost average into the two largest, most established decentralized digital assets.',
    suitableForBeginner: true,
    targetCurrency: 'BTC',
    typicalReturnRange: 'Variable; historical multi-year growth with high volatility (-50% to +100% ranges)',
    lockUpPeriod: 'None (Recommended 3+ year horizon)',
    minimumAmountMinor: 500_000n, // ₦5,000
    risks: [
      {
        category: 'VOLATILITY',
        severity: 'HIGH',
        headline: 'Market Volatility',
        description: 'High price fluctuations. Short-term declines can be steep.'
      }
    ]
  },
  {
    id: 'opt_defi_yield',
    title: 'DeFi Lending Protocols (Aave/Compound)',
    shortDescription: 'Supply liquidity to decentralized lending protocols to earn variable borrower interest.',
    suitableForBeginner: false,
    unsuitableReason: 'Smart contract bugs, liquidation cascades, and complex mechanics make this unsuitable for first-time participants.',
    targetCurrency: 'USDC',
    typicalReturnRange: '4% - 10% variable APY',
    lockUpPeriod: 'Flexible with network withdrawal latency',
    minimumAmountMinor: 5_000_000n, // ₦50,000
    risks: [
      {
        category: 'REGULATORY',
        severity: 'HIGH',
        headline: 'Smart Contract & Liquidation Risk',
        description: 'Protocol vulnerabilities can lead to partial or complete loss of supplied capital.'
      }
    ]
  }
];

export class AgentToolExecutor {
  async executeTool(name: string, args: Record<string, any>): Promise<any> {
    switch (name) {
      case 'get_user_profile': {
        const user = authService.getUserById(args.userId);
        if (!user) return { error: 'User not found' };
        return {
          id: user.id,
          fullName: user.fullName,
          country: user.country,
          kycTier: user.kycTier,
          kycStatus: user.kycStatus,
          riskProfile: user.riskProfile
        };
      }

      case 'get_balances': {
        const currencies: CurrencyCode[] = ['NGN', 'USDC', 'USD', 'BTC', 'ETH'];
        const balances = currencies.map(cur => {
          const acc = ledgerService.getUserAccount(args.userId, cur);
          const bal = ledgerService.getAccountBalance(acc.id);
          return {
            currency: cur,
            balanceMinor: bal.balanceMinor.toString(),
            formatted: bal.formatted
          };
        });
        return { userId: args.userId, balances };
      }

      case 'list_options': {
        return this.getInvestmentOptions(args.goal);
      }

      case 'get_quote': {
        const adapter = providerRegistry.findAdapterForPair(
          args.fromCurrency as CurrencyCode,
          args.toCurrency as CurrencyCode
        );
        const quote = await adapter.quote({
          fromCurrency: args.fromCurrency as CurrencyCode,
          toCurrency: args.toCurrency as CurrencyCode,
          amountMinor: BigInt(args.amountMinor),
          userId: args.userId
        });
        return {
          quoteId: quote.quoteId,
          fromCurrency: quote.fromCurrency,
          toCurrency: quote.toCurrency,
          fromAmountMinor: quote.fromAmountMinor.toString(),
          toAmountMinor: quote.toAmountMinor.toString(),
          feeMinor: quote.feeMinor.toString(),
          rateDisplay: quote.rateDisplay,
          estimatedDurationSeconds: quote.estimatedDurationSeconds,
          expiresAt: quote.expiresAt
        };
      }

      case 'create_action_plan': {
        const fromMinor = BigInt(args.fromAmountMinor);
        const adapter = providerRegistry.findAdapterForPair(
          args.fromCurrency as CurrencyCode,
          args.toCurrency as CurrencyCode
        );
        const quote = await adapter.quote({
          fromCurrency: args.fromCurrency as CurrencyCode,
          toCurrency: args.toCurrency as CurrencyCode,
          amountMinor: fromMinor,
          userId: args.userId
        });

        const risks: RiskDisclosure[] = this.getRisksForPair(args.fromCurrency, args.toCurrency);

        const plan = actionPlanService.createPlan({
          userId: args.userId,
          intent: args.intent,
          title: args.title || `Exchange ${args.fromCurrency} for ${args.toCurrency}`,
          summary: args.summary || `Convert ${formatCurrency(fromMinor, args.fromCurrency)} to ${formatCurrency(quote.toAmountMinor, args.toCurrency)}`,
          fromCurrency: args.fromCurrency,
          fromAmountMinor: fromMinor,
          toCurrency: args.toCurrency,
          toAmountEstimatedMinor: quote.toAmountMinor,
          totalFeeMinor: quote.feeMinor,
          feeCurrency: args.fromCurrency,
          effectiveRateDisplay: quote.rateDisplay,
          estimatedSettlementSeconds: quote.estimatedDurationSeconds,
          steps: [
            {
              stepNumber: 1,
              title: `Reserve ${formatCurrency(fromMinor, args.fromCurrency)} in Escrow`,
              description: 'Funds are securely locked while the settlement route is prepared',
              type: 'HOLD_FUNDS',
              fromCurrency: args.fromCurrency,
              fromAmountMinor: fromMinor,
              providerId: 'ledger-internal',
              estimatedDurationSeconds: 2
            },
            {
              stepNumber: 2,
              title: `Execute Swap to ${args.toCurrency}`,
              description: `Instant partner conversion at ${quote.rateDisplay}`,
              type: 'EXECUTE_CONVERSION',
              fromCurrency: args.fromCurrency,
              fromAmountMinor: fromMinor,
              toCurrency: args.toCurrency,
              toAmountMinor: quote.toAmountMinor,
              providerId: adapter.providerId,
              estimatedDurationSeconds: quote.estimatedDurationSeconds
            }
          ],
          risks,
          ttlSeconds: 60
        });

        return {
          planId: plan.id,
          title: plan.title,
          summary: plan.summary,
          fromCurrency: plan.fromCurrency,
          fromAmount: fromMinorUnits(plan.fromAmountMinor, plan.fromCurrency),
          toCurrency: plan.toCurrency,
          toAmountEstimated: fromMinorUnits(plan.toAmountEstimatedMinor, plan.toCurrency),
          fee: fromMinorUnits(plan.totalFeeMinor, plan.feeCurrency),
          rate: plan.effectiveRateDisplay,
          expiresAt: plan.expiresAt,
          planHash: plan.planHash,
          signature: plan.hmacSignature,
          status: plan.status,
          steps: plan.steps,
          risks: plan.risks,
          disclaimers: plan.disclaimers,
          fromAmountMinor: plan.fromAmountMinor.toString(),
          toAmountEstimatedMinor: plan.toAmountEstimatedMinor.toString(),
          actionPlan: plan
        };
      }

      case 'explain_risk': {
        return {
          asset: args.assetOrProduct,
          disclosures: [
            {
              category: 'VOLATILITY',
              severity: 'HIGH',
              headline: 'Price Fluctuation Risk',
              description: 'Crypto asset prices are driven by market demand and can fall sharply. Only allocate what you are prepared to hold through downturns.'
            },
            {
              category: 'PLATFORM',
              severity: 'LOW',
              headline: 'Custody & Regulatory Oversight',
              description: 'Assets are held through licensed, regulated custody partners with 1:1 audited backing.'
            }
          ],
          mandatoryNotice: 'Bridge/trAInsact provides educational information and smart routing. This is not individualized investment advice. Capital is at risk.'
        };
      }

      default:
        throw new Error(`Tool ${name} is not recognized or not permitted`);
    }
  }

  private getInvestmentOptions(goal?: string): AgentInvestmentOption[] {
    return INVESTMENT_OPTIONS;
  }

  private getRisksForPair(from: string, to: string): RiskDisclosure[] {
    if (to === 'USDC' || to === 'USD') {
      return [
        {
          category: 'PLATFORM',
          severity: 'LOW',
          headline: 'Custodial & Reserve Risk',
          description: 'Stablecoin reserves are held by licensed financial institutions.'
        },
        {
          category: 'REGULATORY',
          severity: 'LOW',
          headline: 'Foreign Exchange Rates',
          description: 'Local fiat currency exchange rates fluctuate continuously.'
        }
      ];
    }

    return [
      {
        category: 'VOLATILITY',
        severity: 'HIGH',
        headline: 'Asset Price Volatility',
        description: 'Crypto assets can experience rapid price swings. Value can drop below initial cost.'
      },
      {
        category: 'LIQUIDITY',
        severity: 'MEDIUM',
        headline: 'Market Liquidity',
        description: 'Extreme market conditions may impact instant execution spreads.'
      }
    ];
  }
}

export const agentToolExecutor = new AgentToolExecutor();
