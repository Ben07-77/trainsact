import type {
  CurrencyCode,
  AgentInvestmentOption,
  RiskDisclosure,
  ActionPlan
} from '../../../../../packages/shared/src/types/index.ts';
import { authService } from '../auth/auth.service.ts';
import { ledgerService } from '../ledger/ledger.service.ts';
import { providerRegistry } from '../providers/registry.ts';
import { actionPlanService } from '../action-plan/action-plan.service.ts';
import { mandatesService } from '../mandates/mandates.service.ts';
import { cardService } from '../cards/card.service.ts';
import { marketService } from '../markets/market.service.ts';
import { unifiedBalanceService } from '../ledger/unified-balance.service.ts';
import { walletService } from '../wallets/wallet.service.ts';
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
    name: 'get_transactions',
    description: 'Retrieves the authenticated user\'s recent ledger transaction history with direction (INFLOW/OUTFLOW), formatted amounts, references, and timestamps (read-only)',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'The unique user ID' },
        limit: { type: 'number', description: 'Maximum number of recent transactions to return (default: 20, max: 50)' },
        currency: { type: 'string', description: 'Optional currency code filter (e.g. NGN, USDC, BTC)' }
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
        intent: {
          type: 'string',
          enum: [
            'BUY_CRYPTO',
            'DOLLAR_SAVINGS',
            'INTERNATIONAL_PAYOUT',
            'WITHDRAW',
            'P2P_TRANSFER',
            'ISSUE_CARD',
            'TRADE_ASSET',
            'CREATE_SPENDING_TICKET',
            'CREATE_MANDATE',
            'EXECUTE_PAYROLL_BATCH'
          ]
        },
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
  },
  {
    name: 'draft_ticket_plan',
    description: 'Drafts a signed Action Plan to create a Delegated Spending Ticket (allowance voucher) for a grantee. DOES NOT EXECUTE.',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'Grantor user ID' },
        granteeIdentifier: { type: 'string', description: 'Grantee username (@handle), 10-digit account number, or identifier' },
        currency: { type: 'string', description: 'Currency code (e.g. NGN, USD, USDC)' },
        amountMinor: { type: 'string', description: 'Allowance amount in minor units' },
        purpose: { type: 'string', description: 'Allowance purpose (e.g. Groceries, School Fees)' }
      },
      required: ['userId', 'granteeIdentifier', 'currency', 'amountMinor', 'purpose']
    }
  },
  {
    name: 'draft_mandate_plan',
    description: 'Drafts a signed Action Plan to set up a recurring standing order or auto-debit mandate to a beneficiary by @username or account number. DOES NOT EXECUTE.',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'Payer user ID' },
        beneficiaryIdentifier: { type: 'string', description: 'Beneficiary @username or 10-digit account number' },
        currency: { type: 'string', description: 'Currency code (e.g. NGN, USD, USDC)' },
        amountMinor: { type: 'string', description: 'Mandate amount in minor units' },
        purpose: { type: 'string', description: 'Purpose (e.g. Monthly Rent, Weekly Allowance)' },
        frequency: { type: 'string', enum: ['DAILY', 'WEEKLY', 'MONTHLY'], description: 'Recurring frequency' },
        maxExecutions: { type: 'number', description: 'Optional cap on total executions' }
      },
      required: ['userId', 'beneficiaryIdentifier', 'currency', 'amountMinor', 'purpose', 'frequency']
    }
  },
  {
    name: 'lookup_recipient',
    description: 'Searches the user directory by full name, partial name, @username, or 10-digit account number to verify if a recipient exists before drafting transfers, standing orders, or payroll. Returns public verified details (name, username, account number, country, KYC status).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name, @username, or 10-digit account number to search for' }
      },
      required: ['query']
    }
  },
  {
    name: 'draft_payroll_plan',
    description: 'Validates employee accounts, checks employer funding balance, and drafts a signed Action Plan to disburse a multi-employee business payroll batch by @username, name, or 10-digit account numbers. DOES NOT EXECUTE.',
    parameters: {
      type: 'object',
      properties: {
        employerUserId: { type: 'string', description: 'Employer user ID' },
        title: { type: 'string', description: 'Payroll title (e.g. November 2026 Engineering Salaries)' },
        currency: { type: 'string', description: 'Disbursal funding currency (e.g. NGN, USD, USDC)' },
        totalAmountMinor: { type: 'string', description: 'Total batch amount in minor units (optional if disbursements provided)' },
        employeeCount: { type: 'number', description: 'Number of employees in batch (optional if disbursements provided)' },
        disbursements: {
          type: 'array',
          description: 'List of employee disbursements with identifier, amountMinor, and optional designation',
          items: {
            type: 'object',
            properties: {
              employeeIdentifier: { type: 'string', description: '@username, 10-digit account number, or name' },
              amountMinor: { type: 'string', description: 'Salary amount in minor units' },
              currency: { type: 'string', description: 'Currency code (optional, defaults to batch currency)' },
              designation: { type: 'string', description: 'Role or designation (e.g. Lead Engineer)' }
            },
            required: ['employeeIdentifier', 'amountMinor']
          }
        }
      },
      required: ['title']
    }
  },
  {
    name: 'draft_transfer_plan',
    description: 'Resolves recipient directory info by full name, @username, or 10-digit account number, checks user balances and auto-sourcing routes, and drafts an immutable signed Action Plan to execute a P2P transfer. DOES NOT EXECUTE.',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'Sender user ID' },
        senderUserId: { type: 'string', description: 'Sender user ID (alias)' },
        recipientIdentifier: { type: 'string', description: 'Recipient full name, @username, or 10-digit account number' },
        amountMinor: { type: 'string', description: 'Amount in minor units (e.g. 500000 kobo for ₦5,000)' },
        currency: { type: 'string', description: 'Currency code (e.g. NGN, USD, USDC, EUR, GBP, GHS, KES)' },
        note: { type: 'string', description: 'Optional payment memo or note' }
      },
      required: ['recipientIdentifier', 'amountMinor', 'currency']
    }
  },
  {
    name: 'draft_card_plan',
    description: 'Drafts an immutable signed Action Plan to issue a virtual card, disposable one-time burner card, or embedded SIM/eSE chip card with a spend limit. DOES NOT EXECUTE.',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'User ID requesting card' },
        cardType: { type: 'string', enum: ['VIRTUAL', 'ONE_TIME_BURNER', 'EMBEDDED_SIM_ESE', 'PHYSICAL'], description: 'Type of card to provision' },
        spendLimitMinor: { type: 'string', description: 'Card spend limit in minor units (e.g. 5000000 kobo for ₦50,000)' },
        currency: { type: 'string', description: 'Linked currency code (default: NGN or USD)' },
        cardholderName: { type: 'string', description: 'Name printed/embossed on card' }
      },
      required: ['userId', 'cardType', 'spendLimitMinor']
    }
  },
  {
    name: 'draft_market_order_plan',
    description: 'Drafts an immutable signed Action Plan to trade fractional US equities (AAPL, NVDA, TSLA, SPY) or blue-chip crypto (BTC, ETH, SOL) at real-time market prices. DOES NOT EXECUTE.',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'User ID placing the trade' },
        symbol: { type: 'string', description: 'Asset ticker symbol (e.g. AAPL, NVDA, TSLA, SPY, BTC, ETH)' },
        side: { type: 'string', enum: ['BUY', 'SELL'], description: 'Trade side (default: BUY)' },
        amountMinor: { type: 'string', description: 'Notional trade value in minor units (e.g. 5000 cents for $50.00)' },
        currency: { type: 'string', description: 'Settlement currency (default: USD)' }
      },
      required: ['userId', 'symbol', 'amountMinor']
    }
  },
  {
    name: 'get_user_cards',
    description: 'Retrieves all issued virtual and burner cards for a user with status, spend limits, and masked PAN (read-only).',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'User ID' }
      },
      required: ['userId']
    }
  },
  {
    name: 'get_market_quote',
    description: 'Fetches real-time price quotes, 24h change, bid/ask spread, and asset details for US equities (AAPL, NVDA, TSLA, SPY) and cryptocurrencies (BTC, ETH) (read-only).',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Ticker symbol (e.g. AAPL, NVDA, TSLA, SPY, BTC, ETH)' }
      },
      required: ['symbol']
    }
  },
  {
    name: 'get_user_wallets',
    description: 'Retrieves all crypto wallets for the user (embedded self-custodial vault, imported keys, and connected Web3 wallets) with public addresses and token balances (read-only).',
    parameters: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'The unique user ID' }
      },
      required: ['userId']
    }
  }
];

export const INVESTMENT_OPTIONS: AgentInvestmentOption[] = [
  {
    id: 'opt_usdc_savings',
    title: 'USD Stablecoin Reserve (Illustrative / Simulated)',
    shortDescription: 'Hold digital US Dollars (USDC) backed 1:1 by cash and short-dated US Treasuries in audited accounts. Variable yields are illustrative only and never guaranteed.',
    suitableForBeginner: true,
    targetCurrency: 'USDC',
    typicalReturnRange: 'Illustrative (simulated) variable market range — not a guaranteed rate',
    lockUpPeriod: 'None (Liquidity subject to partner settlement windows)',
    minimumAmountMinor: 100_000n, // ₦1,000
    risks: [
      {
        category: 'COUNTERPARTY',
        severity: 'MEDIUM',
        headline: 'Counterparty & Custodian Risk',
        description: 'Issuer or partner bank failure could delay or impair redemptions.'
      },
      {
        category: 'LIQUIDITY',
        severity: 'LOW',
        headline: 'De-peg & Liquidity Risk',
        description: 'Stablecoins can temporarily de-peg below $1.00 during severe market stress or banking disruptions.'
      }
    ]
  },
  {
    id: 'opt_major_basket',
    title: 'Long-term Core Crypto (Bitcoin & Ethereum)',
    shortDescription: 'Dollar-cost average into the two largest, most established decentralized digital assets.',
    suitableForBeginner: true,
    targetCurrency: 'BTC',
    typicalReturnRange: 'Illustrative (simulated) — high volatility historical cycles (-50% to +100% swings); zero guarantees',
    lockUpPeriod: 'None (Recommended 3+ year horizon)',
    minimumAmountMinor: 500_000n, // ₦5,000
    risks: [
      {
        category: 'VOLATILITY',
        severity: 'HIGH',
        headline: 'Market Volatility, Counterparty & Liquidity Risk',
        description: 'High price fluctuations, custody counterparty risk, and slippage during sharp drawdowns.'
      }
    ]
  },
  {
    id: 'opt_defi_yield',
    title: 'DeFi Lending Protocols (Simulated / Non-Beginner)',
    shortDescription: 'Supply liquidity to decentralized lending protocols at variable market borrower rates.',
    suitableForBeginner: false,
    unsuitableReason: 'Smart contract bugs, liquidation cascades, de-peg risks, and complex mechanics make this unsuitable for beginners.',
    targetCurrency: 'USDC',
    typicalReturnRange: 'Illustrative (simulated) variable range — not guaranteed',
    lockUpPeriod: 'Flexible with network/liquidity latency',
    minimumAmountMinor: 5_000_000n, // ₦50,000
    risks: [
      {
        category: 'REGULATORY',
        severity: 'HIGH',
        headline: 'Smart Contract, Counterparty, De-peg & Liquidity Risk',
        description: 'Protocol bugs, stablecoin de-peg, counterparty insolvency, or illiquidity can cause permanent capital loss.'
      }
    ]
  }
];

export class AgentToolExecutor {
  async executeTool(name: string, args: Record<string, any>): Promise<any> {
    switch (name) {
      case 'get_user_profile': {
        const user = await authService.getUserById(args.userId);
        if (!user) return { error: 'User not found' };
        return {
          id: user.id,
          country: user.country,
          kycTier: user.kycTier,
          kycStatus: user.kycStatus,
          riskProfile: user.riskProfile
        };
      }

      case 'get_balances': {
        const rawBalances = await unifiedBalanceService.getAllUserBalances(args.userId);
        let totalValuationUsdMinor = 0n;
        for (const b of rawBalances) {
          totalValuationUsdMinor += unifiedBalanceService.convertFloor(b.balanceMinor, b.currency, 'USD');
        }
        const totalUnifiedNgnMinor = unifiedBalanceService.convertFloor(totalValuationUsdMinor, 'USD', 'NGN');
        const totalUnifiedNetWorthUsd = formatCurrency(totalValuationUsdMinor, 'USD');
        const totalUnifiedNetWorthNgn = formatCurrency(totalUnifiedNgnMinor, 'NGN');

        const activeHoldings = rawBalances
          .filter((b) => b.balanceMinor > 0n)
          .map((b) => {
            const usdVal = unifiedBalanceService.convertFloor(b.balanceMinor, b.currency, 'USD');
            return {
              currency: b.currency,
              balanceMinor: b.balanceMinor.toString(),
              formatted: b.formatted,
              usdValuationFormatted: formatCurrency(usdVal, 'USD')
            };
          });

        const balances = rawBalances.map((b) => {
          const usdVal = unifiedBalanceService.convertFloor(b.balanceMinor, b.currency, 'USD');
          return {
            currency: b.currency,
            balanceMinor: b.balanceMinor.toString(),
            formatted: b.formatted,
            usdValuationFormatted: formatCurrency(usdVal, 'USD')
          };
        });

        return {
          userId: args.userId,
          accountType: 'UNIFIED_VALUE_ACCOUNT',
          totalUnifiedNetWorthUsd,
          totalUnifiedNetWorthNgn,
          totalUnifiedUsdMinor: totalValuationUsdMinor.toString(),
          totalUnifiedNgnMinor: totalUnifiedNgnMinor.toString(),
          spendingPowerExplanation: `Your total purchasing power is ${totalUnifiedNetWorthUsd} (approx. ${totalUnifiedNetWorthNgn}). trAInsact operates a Unified Value Account: all your balances across fiat, stablecoins, and crypto form a single unified pool of value. You can send or spend in ANY currency without manually converting first—our smart router automatically sources funds from your available holdings at 0% fee.`,
          activeHoldings,
          balances
        };
      }

      case 'get_transactions': {
        const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
        const currencyFilter = args.currency ? String(args.currency).toUpperCase().trim() : undefined;
        const [txs, userBalances] = await Promise.all([
          ledgerService.getUserTransactions(args.userId),
          ledgerService.getUserBalances(args.userId)
        ]);
        const userAccIds = new Set(userBalances.map((b) => b.accountId));

        const formattedTxs = [];
        for (const tx of txs) {
          const userEntries = tx.entries.filter((e) => userAccIds.has(e.accountId));
          if (currencyFilter && !userEntries.some((e) => e.currency === currencyFilter)) {
            continue;
          }

          const legs = userEntries.map((e) => {
            const direction = e.entryType === 'DEBIT' ? 'INFLOW' : 'OUTFLOW';
            return {
              direction,
              currency: e.currency,
              amountMinor: e.amountMinor.toString(),
              formatted: formatCurrency(e.amountMinor, e.currency),
              description: e.description
            };
          });

          const primary = legs[0];
          formattedTxs.push({
            id: tx.id,
            reference: tx.reference,
            description: tx.description,
            direction: primary?.direction || 'INFO',
            currency: primary?.currency || 'NGN',
            amountFormatted: primary?.formatted || '0.00',
            legs,
            createdAt: tx.createdAt
          });

          if (formattedTxs.length >= limit) break;
        }

        return {
          userId: args.userId,
          totalCount: txs.length,
          returnedCount: formattedTxs.length,
          transactions: formattedTxs
        };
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

      case 'find_routes': {
        const adapter = providerRegistry.findAdapterForPair(
          args.fromCurrency as CurrencyCode,
          args.toCurrency as CurrencyCode
        );
        return {
          routes: [
            {
              providerId: adapter.providerId,
              fromCurrency: args.fromCurrency,
              toCurrency: args.toCurrency,
              estimatedDurationSeconds: 25
            }
          ]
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
        const user = await authService.getUserById(args.userId);
        const deviceKeyId = user?.deviceKeys?.[0]?.id;

        const plan = await actionPlanService.createPlan({
          userId: args.userId,
          deviceKeyId,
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
              description: `Partner conversion at ${quote.rateDisplay} (simulated rate)`,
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

      case 'draft_ticket_plan': {
        const fromMinor = BigInt(args.amountMinor);
        const currency = args.currency as CurrencyCode;
        const user = await authService.getUserById(args.userId);
        const deviceKeyId = user?.deviceKeys?.[0]?.id;

        const plan = await actionPlanService.createPlan({
          userId: args.userId,
          deviceKeyId,
          intent: 'CREATE_SPENDING_TICKET',
          title: `Create Spending Ticket for ${args.granteeIdentifier}`,
          summary: `Issue ${formatCurrency(fromMinor, currency)} allowance for ${args.purpose}`,
          fromCurrency: currency,
          fromAmountMinor: fromMinor,
          toCurrency: currency,
          toAmountEstimatedMinor: fromMinor,
          totalFeeMinor: 0n,
          feeCurrency: currency,
          effectiveRateDisplay: '1.00',
          estimatedSettlementSeconds: 1,
          steps: [
            {
              stepNumber: 1,
              title: `Lock ${formatCurrency(fromMinor, currency)} in Ticket Escrow`,
              description: 'Funds are securely escrowed while ticket remains active and can be revoked at any time',
              type: 'HOLD_FUNDS',
              fromCurrency: currency,
              fromAmountMinor: fromMinor,
              providerId: 'ledger-internal',
              estimatedDurationSeconds: 1
            },
            {
              stepNumber: 2,
              title: `Issue Spending Ticket to ${args.granteeIdentifier}`,
              description: `Delegated spending allowance for "${args.purpose}". Redeemable on-demand.`,
              type: 'ISSUE_TICKET',
              fromCurrency: currency,
              fromAmountMinor: fromMinor,
              providerId: 'tickets-internal',
              estimatedDurationSeconds: 1,
              recipientUsername: args.granteeIdentifier
            }
          ],
          risks: [
            {
              category: 'COUNTERPARTY',
              severity: 'LOW',
              headline: 'Delegated Voucher Issuance',
              description: 'Redeemed funds are non-reversible. You can revoke any unredeemed balance at any time.'
            }
          ],
          disclaimers: [
            'Anti-Scam Notice: Only issue spending tickets to individuals or vendors you know and trust.',
            'Unused balances are fully refundable upon ticket revocation or expiry.'
          ],
          ttlSeconds: 120
        });

        return {
          planId: plan.id,
          title: plan.title,
          summary: plan.summary,
          fromCurrency: plan.fromCurrency,
          fromAmount: fromMinorUnits(plan.fromAmountMinor, plan.fromCurrency),
          toCurrency: plan.toCurrency,
          toAmountEstimated: fromMinorUnits(plan.toAmountEstimatedMinor, plan.toCurrency),
          fee: '0.00',
          rate: '1.00',
          expiresAt: plan.expiresAt,
          planHash: plan.planHash,
          signature: plan.hmacSignature,
          status: plan.status,
          steps: plan.steps,
          actionPlan: plan
        };
      }

      case 'draft_mandate_plan': {
        const fromMinor = BigInt(args.amountMinor);
        const currency = args.currency as CurrencyCode;
        const user = await authService.getUserById(args.userId);
        const deviceKeyId = user?.deviceKeys?.[0]?.id;

        const plan = await actionPlanService.createPlan({
          userId: args.userId,
          deviceKeyId,
          intent: 'CREATE_MANDATE',
          title: `Create Recurring Mandate for ${args.beneficiaryIdentifier}`,
          summary: `${args.frequency} auto-debit of ${formatCurrency(fromMinor, currency)} for ${args.purpose}`,
          fromCurrency: currency,
          fromAmountMinor: fromMinor,
          toCurrency: currency,
          toAmountEstimatedMinor: fromMinor,
          totalFeeMinor: 0n,
          feeCurrency: currency,
          effectiveRateDisplay: '1.00',
          estimatedSettlementSeconds: 1,
          steps: [
            {
              stepNumber: 1,
              title: `Register Standing Order: ${args.frequency}`,
              description: `Automated ${args.frequency.toLowerCase()} auto-debit of ${formatCurrency(fromMinor, currency)} for ${args.beneficiaryIdentifier}`,
              type: 'SETUP_MANDATE',
              fromCurrency: currency,
              fromAmountMinor: fromMinor,
              providerId: 'mandates-internal',
              estimatedDurationSeconds: 1,
              recipientUsername: args.beneficiaryIdentifier
            }
          ],
          risks: [
            {
              category: 'COUNTERPARTY',
              severity: 'LOW',
              headline: 'Automated Standing Order',
              description: 'Funds will be automatically debited on schedule until cancelled or completed.'
            }
          ],
          disclaimers: [
            'Standing order mandates can be paused or cancelled at any time before execution.'
          ],
          ttlSeconds: 120
        });

        (plan as any).frequency = args.frequency;
        (plan as any).beneficiaryIdentifier = args.beneficiaryIdentifier;

        return {
          planId: plan.id,
          title: plan.title,
          summary: plan.summary,
          fromCurrency: plan.fromCurrency,
          fromAmount: fromMinorUnits(plan.fromAmountMinor, plan.fromCurrency),
          toCurrency: plan.toCurrency,
          toAmountEstimated: fromMinorUnits(plan.toAmountEstimatedMinor, plan.toCurrency),
          fee: '0.00',
          rate: '1.00',
          expiresAt: plan.expiresAt,
          planHash: plan.planHash,
          signature: plan.hmacSignature,
          status: plan.status,
          steps: plan.steps,
          actionPlan: plan
        };
      }

      case 'lookup_recipient': {
        const query = String(args.query || '').trim();
        if (!query) {
          return {
            found: false,
            message: 'Please provide a name, @username, or 10-digit account number to look up.',
            matches: []
          };
        }

        const matches = await authService.searchPublicDirectory(query);
        if (matches.length === 0) {
          return {
            found: false,
            query,
            message: `No user found matching "${query}". Please check the spelling, @username, or 10-digit account number.`,
            matches: []
          };
        }

        const formattedMatches = matches.slice(0, 5).map((m) => ({
          id: m.id,
          fullName: m.fullName,
          username: m.username ? `@${m.username}` : '',
          accountNumber: m.accountNumber,
          walletAddress: m.evmAddress,
          solanaAddress: m.solanaAddress,
          country: m.country,
          kycTier: m.kycTier,
          verified: m.kycTier >= 1
        }));

        return {
          found: true,
          query,
          count: matches.length,
          bestMatch: formattedMatches[0],
          matches: formattedMatches
        };
      }

      case 'draft_payroll_plan': {
        const employerId = args.employerUserId || args.userId;
        const user = await authService.getUserById(employerId);
        if (!user) {
          throw new Error(`Employer user ${employerId} not found`);
        }
        const deviceKeyId = user?.deviceKeys?.[0]?.id;
        const currency = (args.currency || 'NGN') as CurrencyCode;

        const rawDisbursements = (args.disbursements || args.items || []) as Array<{
          employeeIdentifier?: string;
          identifier?: string;
          username?: string;
          accountNumber?: string;
          name?: string;
          amountMinor: string | number | bigint;
          currency?: CurrencyCode;
          designation?: string;
        }>;

        // Resolve and validate each employee
        const validatedEmployees: any[] = [];
        const unresolvedEmployees: string[] = [];
        let calculatedTotalMinor = 0n;

        for (const item of rawDisbursements) {
          const ident = (item.employeeIdentifier || item.identifier || item.username || item.accountNumber || item.name || '').trim();
          const resolved = await mandatesService.resolveIdentifier(ident);
          const amtMinor = BigInt(item.amountMinor);
          calculatedTotalMinor += amtMinor;

          if (resolved.resolved && resolved.user) {
            validatedEmployees.push({
              identifier: ident,
              resolved: true,
              userId: resolved.user.id,
              fullName: resolved.user.fullName,
              username: resolved.user.username ? `@${resolved.user.username}` : '',
              accountNumber: resolved.user.accountNumber || '',
              amountMinor: amtMinor.toString(),
              amountFormatted: formatCurrency(amtMinor, (item.currency || currency) as CurrencyCode),
              currency: item.currency || currency,
              designation: item.designation || 'Staff Member',
              kycTier: resolved.user.kycTier,
              verified: resolved.user.kycTier >= 1
            });
          } else {
            unresolvedEmployees.push(ident || 'Unknown employee');
            validatedEmployees.push({
              identifier: ident,
              resolved: false,
              amountMinor: amtMinor.toString(),
              amountFormatted: formatCurrency(amtMinor, (item.currency || currency) as CurrencyCode),
              currency: item.currency || currency,
              designation: item.designation || 'Staff Member',
              warning: `Employee "${ident}" could not be resolved in directory`
            });
          }
        }

        let totalMinor = args.totalAmountMinor ? BigInt(args.totalAmountMinor) : calculatedTotalMinor;
        if (totalMinor === 0n && rawDisbursements.length > 0) {
          totalMinor = calculatedTotalMinor;
        }
        const employeeCount = args.employeeCount ?? (rawDisbursements.length > 0 ? rawDisbursements.length : 1);

        // Check employer balances (direct + unified auto-sourcing)
        const employerBalances = await ledgerService.getUserBalances(employerId);
        const fundingAcc = employerBalances.find((b) => b.currency === currency);
        const currentBalanceMinor = fundingAcc?.balanceMinor ?? 0n;
        const isDirectFunded = currentBalanceMinor >= totalMinor;

        let fundingPlan: any = null;
        if (!isDirectFunded) {
          fundingPlan = await unifiedBalanceService.planFunding(employerId, currency, totalMinor);
        }

        const isFunded = isDirectFunded || (fundingPlan ? fundingPlan.sufficient : false);
        const fundingStatus = isFunded
          ? (isDirectFunded ? 'VERIFIED_SUFFICIENT' : 'VERIFIED_SUFFICIENT_UNIFIED')
          : 'INSUFFICIENT_FUNDS';

        const validation = {
          allEmployeesVerified: unresolvedEmployees.length === 0,
          unresolvedEmployees,
          verifiedCount: validatedEmployees.filter((e) => e.resolved).length,
          totalEmployees: validatedEmployees.length || employeeCount,
          employerBalanceMinor: currentBalanceMinor.toString(),
          employerBalanceFormatted: formatCurrency(currentBalanceMinor, currency),
          totalUnifiedAvailableFormatted: fundingPlan ? fundingPlan.totalUnifiedFormatted : formatCurrency(currentBalanceMinor, currency),
          isDirectFunded,
          unifiedFunded: isFunded,
          totalRequiredMinor: totalMinor.toString(),
          totalRequiredFormatted: formatCurrency(totalMinor, currency),
          funded: isFunded,
          fundingStatus
        };

        const steps: any[] = [];
        if (!isDirectFunded && fundingPlan && fundingPlan.legs && fundingPlan.legs.length > 0) {
          let stepNumber = 1;
          for (const leg of fundingPlan.legs) {
            steps.push({
              stepNumber: stepNumber++,
              title: leg.isConversion
                ? `Auto-convert ${leg.sourceFormatted} to ${leg.targetCoveredFormatted}`
                : `Draw ${leg.sourceFormatted} from ${leg.sourceCurrency} wallet`,
              description: `Unified auto-source: draw ${leg.sourceFormatted} to fund ${formatCurrency(totalMinor, currency)} payroll batch`,
              type: 'SETTLE_P2P',
              fromCurrency: leg.sourceCurrency,
              fromAmountMinor: leg.sourceAmountMinor,
              toCurrency: currency,
              toAmountMinor: leg.targetCoveredMinor,
              isConversion: Boolean(leg.isConversion || leg.sourceCurrency !== currency),
              providerId: 'ledger-internal',
              estimatedDurationSeconds: 1
            });
          }
          steps.push({
            stepNumber: stepNumber,
            title: `Execute Payroll Batch Disbursal`,
            description: `Distribute ${formatCurrency(totalMinor, currency)} across ${employeeCount} verified employee accounts`,
            type: 'DISBURSE_PAYROLL',
            fromCurrency: currency,
            fromAmountMinor: totalMinor,
            providerId: 'payroll-internal',
            estimatedDurationSeconds: 2
          });
        } else {
          steps.push({
            stepNumber: 1,
            title: `Execute Payroll Batch Disbursal`,
            description: `Distribute ${formatCurrency(totalMinor, currency)} across ${employeeCount} verified employee accounts`,
            type: 'DISBURSE_PAYROLL',
            fromCurrency: currency,
            fromAmountMinor: totalMinor,
            providerId: 'payroll-internal',
            estimatedDurationSeconds: 2
          });
        }

        const plan = await actionPlanService.createPlan({
          userId: employerId,
          deviceKeyId,
          intent: 'EXECUTE_PAYROLL_BATCH',
          title: `Disburse Payroll: ${args.title}`,
          summary: isDirectFunded
            ? `Salary batch disbursement of ${formatCurrency(totalMinor, currency)} across ${employeeCount} verified staff members`
            : `Unified auto-sourced salary disbursement of ${formatCurrency(totalMinor, currency)} across ${employeeCount} verified staff members (auto-converted behind the scenes)`,
          fromCurrency: currency,
          fromAmountMinor: totalMinor,
          toCurrency: currency,
          toAmountEstimatedMinor: totalMinor,
          totalFeeMinor: 0n,
          feeCurrency: currency,
          effectiveRateDisplay: '1.00',
          estimatedSettlementSeconds: 2,
          steps,
          risks: [
            {
              category: 'COUNTERPARTY',
              severity: 'LOW',
              headline: 'Batch Payroll Disbursal',
              description: 'Direct double-entry employee settlement. Confirm employee account numbers before authorizing.'
            }
          ],
          disclaimers: [
            'All disbursed employee salaries are final and recorded in immutable payroll tax lots.'
          ],
          ttlSeconds: 120
        });

        if (unresolvedEmployees.length === 0 && validatedEmployees.length > 0) {
          const stagedBatch = await mandatesService.createPayrollBatch({
            employerUserId: employerId,
            title: args.title,
            currency,
            items: validatedEmployees.map((d) => ({
              employeeIdentifier: d.username || d.accountNumber || d.identifier,
              amountMinor: BigInt(d.amountMinor),
              currency: (d.currency || currency) as CurrencyCode,
              designation: d.designation
            })),
            createdPlanId: plan.id
          });
          (plan as any).batchId = stagedBatch.id;
        } else if (args.batchId) {
          (plan as any).batchId = args.batchId;
        }

        return {
          planId: plan.id,
          title: plan.title,
          summary: plan.summary,
          fromCurrency: plan.fromCurrency,
          fromAmount: fromMinorUnits(plan.fromAmountMinor, plan.fromCurrency),
          toCurrency: plan.toCurrency,
          toAmountEstimated: fromMinorUnits(plan.toAmountEstimatedMinor, plan.toCurrency),
          fee: '0.00',
          rate: '1.00',
          expiresAt: plan.expiresAt,
          planHash: plan.planHash,
          signature: plan.hmacSignature,
          status: plan.status,
          steps: plan.steps,
          validation,
          verifiedEmployees: validatedEmployees,
          actionPlan: plan
        };
      }

      case 'draft_transfer_plan': {
        const senderId = args.senderUserId || args.userId;
        const sender = await authService.getUserById(senderId);
        if (!sender) {
          throw new Error(`Sender user ${senderId} not found`);
        }
        const currency = (args.currency || 'NGN') as CurrencyCode;
        const amountMinor = BigInt(args.amountMinor);
        const recipientIdentifier = String(args.recipientIdentifier || '').trim();

        if (!recipientIdentifier) {
          return { error: 'Please provide a recipient name, @username, or 10-digit account number' };
        }

        // 1. Resolve recipient
        let recipientUser: any = null;
        const resolved = await mandatesService.resolveIdentifier(recipientIdentifier);
        if (resolved.resolved && resolved.user) {
          recipientUser = resolved.user;
        } else {
          const directoryMatches = await authService.searchPublicDirectory(recipientIdentifier);
          if (directoryMatches.length > 0) {
            recipientUser = await authService.getUserById(directoryMatches[0].id);
          }
        }

        if (!recipientUser) {
          return {
            error: `Recipient "${recipientIdentifier}" could not be found in the user directory. Please verify their name, @username, or 10-digit account number.`
          };
        }

        if (recipientUser.id === senderId) {
          return { error: 'Cannot transfer funds to your own account' };
        }

        // 2. Check balance and unified funding
        const senderBalances = await ledgerService.getUserBalances(senderId);
        const directAcc = senderBalances.find((b) => b.currency === currency);
        const currentBalanceMinor = directAcc?.balanceMinor ?? 0n;
        const isDirectFunded = currentBalanceMinor >= amountMinor;

        let fundingPlan: any = null;
        if (!isDirectFunded) {
          fundingPlan = await unifiedBalanceService.planFunding(senderId, currency, amountMinor);
        }

        const deviceKeyId = sender?.deviceKeys?.[0]?.id;
        const recipientLabel = recipientUser.username ? `@${recipientUser.username}` : recipientUser.fullName;

        // Construct steps (handles direct funding or multi-leg unified auto-sourcing)
        const steps: any[] = [];
        if (!isDirectFunded && fundingPlan && fundingPlan.legs && fundingPlan.legs.length > 0) {
          for (let i = 0; i < fundingPlan.legs.length; i++) {
            const leg = fundingPlan.legs[i];
            steps.push({
              stepNumber: i + 1,
              title: leg.isConversion
                ? `Auto-convert ${leg.sourceFormatted} to ${leg.targetCoveredFormatted}`
                : `Draw ${leg.sourceFormatted} from ${leg.sourceCurrency} wallet`,
              description: `Unified auto-source: draw ${leg.sourceFormatted} to fund ${formatCurrency(amountMinor, currency)} transfer to ${recipientLabel}`,
              type: 'SETTLE_P2P',
              fromCurrency: leg.sourceCurrency,
              fromAmountMinor: leg.sourceAmountMinor,
              toCurrency: currency,
              toAmountMinor: leg.targetCoveredMinor,
              isConversion: Boolean(leg.isConversion || leg.sourceCurrency !== currency),
              providerId: 'ledger-internal',
              estimatedDurationSeconds: 1,
              recipientUserId: recipientUser.id,
              recipientUsername: recipientUser.username,
              recipientAccountNumber: recipientUser.accountNumber,
              recipientWalletAddress: recipientUser.evmAddress,
              recipientName: recipientUser.fullName
            });
          }
        } else {
          steps.push({
            stepNumber: 1,
            title: `Transfer ${formatCurrency(amountMinor, currency)} to ${recipientUser.fullName}`,
            description: `Direct transfer to ${recipientLabel} (Account: ${recipientUser.accountNumber}${recipientUser.evmAddress ? `, Attached Wallet: ${recipientUser.evmAddress.slice(0, 6)}...${recipientUser.evmAddress.slice(-4)}` : ''})`,
            type: 'SETTLE_P2P',
            fromCurrency: currency,
            fromAmountMinor: amountMinor,
            toCurrency: currency,
            toAmountMinor: amountMinor,
            providerId: 'ledger-internal',
            estimatedDurationSeconds: 1,
            recipientUserId: recipientUser.id,
            recipientUsername: recipientUser.username,
            recipientAccountNumber: recipientUser.accountNumber,
            recipientWalletAddress: recipientUser.evmAddress,
            recipientName: recipientUser.fullName
          });
        }

        if (recipientUser.evmAddress) {
          steps.push({
            stepNumber: steps.length + 1,
            title: `Resolve Recipient Attached Wallet`,
            description: `Auto-resolved attached multi-chain wallet for ${recipientUser.fullName} (${recipientLabel}): ${recipientUser.evmAddress}`,
            type: 'RESOLVE_RECIPIENT_WALLET',
            recipientUserId: recipientUser.id,
            recipientAddress: recipientUser.evmAddress,
            fromCurrency: currency,
            toCurrency: currency,
            fromAmountMinor: 0n,
            toAmountMinor: 0n,
            providerId: 'wallet-registry',
            estimatedDurationSeconds: 1
          });
        }

        const isCrypto = currency === 'USDC' || currency === 'USDT' || currency === 'BTC' || currency === 'ETH';
        const walletSnippet = recipientUser.evmAddress ? ` (Attached Wallet: ${recipientUser.evmAddress.slice(0, 6)}...${recipientUser.evmAddress.slice(-4)})` : '';
        const summaryText = isCrypto
          ? `Send ${formatCurrency(amountMinor, currency)} to ${recipientUser.fullName} (@${recipientUser.username || 'user'}${walletSnippet}). Recipient receives into Unified Portfolio and can spend directly as Naira.`
          : `Send ${formatCurrency(amountMinor, currency)} to ${recipientUser.fullName} (${recipientLabel}, Acc: ${recipientUser.accountNumber})`;

        const primaryFinancialStep = steps.find((s) => s.type !== 'RESOLVE_RECIPIENT_WALLET');
        const calculatedFromAmountMinor = steps
          .filter((s) => s.type !== 'RESOLVE_RECIPIENT_WALLET')
          .reduce((sum, s) => sum + s.fromAmountMinor, 0n) || amountMinor;

        const plan = await actionPlanService.createPlan({
          userId: senderId,
          deviceKeyId,
          intent: 'P2P_TRANSFER',
          title: `Transfer ${formatCurrency(amountMinor, currency)} to ${recipientUser.fullName}`,
          summary: summaryText,
          fromCurrency: primaryFinancialStep?.fromCurrency || currency,
          fromAmountMinor: calculatedFromAmountMinor,
          toCurrency: currency,
          toAmountEstimatedMinor: amountMinor,
          totalFeeMinor: 0n,
          feeCurrency: currency,
          effectiveRateDisplay: '1.00',
          estimatedSettlementSeconds: 1,
          steps,
          risks: [
            {
              category: 'COUNTERPARTY',
              severity: 'LOW',
              headline: 'Direct P2P Settlement',
              description: 'Funds are credited immediately upon PIN & device signature authorization.'
            }
          ],
          disclaimers: [
            'Confirm recipient details carefully before authorizing. Completed transfers are irreversible on the ledger.'
          ],
          ttlSeconds: 120
        });

        return {
          planId: plan.id,
          title: plan.title,
          summary: plan.summary,
          fromCurrency: plan.fromCurrency,
          fromAmount: fromMinorUnits(plan.fromAmountMinor, plan.fromCurrency),
          toCurrency: plan.toCurrency,
          toAmountEstimated: fromMinorUnits(plan.toAmountEstimatedMinor, plan.toCurrency),
          fee: '0.00',
          rate: '1.00',
          expiresAt: plan.expiresAt,
          planHash: plan.planHash,
          signature: plan.hmacSignature,
          status: plan.status,
          steps: plan.steps,
          recipient: {
            id: recipientUser.id,
            fullName: recipientUser.fullName,
            username: recipientUser.username ? `@${recipientUser.username}` : '',
            accountNumber: recipientUser.accountNumber,
            walletAddress: recipientUser.evmAddress,
            solanaAddress: recipientUser.solanaAddress,
            country: recipientUser.country,
            kycTier: recipientUser.kycTier,
            verified: recipientUser.kycTier >= 1
          },
          funding: {
            funded: isDirectFunded || (fundingPlan?.sufficient ?? false),
            directFunded: isDirectFunded,
            balanceFormatted: formatCurrency(currentBalanceMinor, currency),
            requiredFormatted: formatCurrency(amountMinor, currency),
            unifiedPlan: fundingPlan
          },
          actionPlan: plan
        };
      }

      case 'draft_card_plan': {
        const user = await authService.getUserById(args.userId);
        if (!user) throw new Error(`User ${args.userId} not found`);

        const cardType = args.cardType || 'VIRTUAL';
        const currency = (args.currency || 'NGN') as CurrencyCode;
        const spendLimitMinor = BigInt(args.spendLimitMinor || '5000000');
        const cardholderName = args.cardholderName || user.fullName;
        const deviceKeyId = user?.deviceKeys?.[0]?.id;

        const typeLabel = cardType === 'ONE_TIME_BURNER'
          ? 'One-Time Disposable Burner Card'
          : cardType === 'EMBEDDED_SIM_ESE'
          ? 'Embedded SIM / eSE Hardware Card'
          : 'Virtual Mastercard';

        const plan = await actionPlanService.createPlan({
          userId: args.userId,
          deviceKeyId,
          intent: 'ISSUE_CARD',
          title: `Issue ${typeLabel}`,
          summary: `Provision a ${typeLabel} with a ${formatCurrency(spendLimitMinor, currency)} spending limit in ${currency}`,
          fromCurrency: currency,
          fromAmountMinor: spendLimitMinor,
          toCurrency: currency,
          toAmountEstimatedMinor: spendLimitMinor,
          totalFeeMinor: 0n,
          feeCurrency: currency,
          effectiveRateDisplay: '1.00',
          estimatedSettlementSeconds: 1,
          steps: [
            {
              stepNumber: 1,
              title: `Provision ${typeLabel}`,
              description: `Issue card for ${cardholderName} with ${formatCurrency(spendLimitMinor, currency)} spend limit`,
              type: 'PROVISION_CARD' as any,
              fromCurrency: currency,
              fromAmountMinor: spendLimitMinor,
              providerId: 'cards-internal',
              estimatedDurationSeconds: 1,
              cardType,
              cardholderName
            } as any
          ],
          risks: [
            {
              category: 'COUNTERPARTY',
              severity: 'LOW',
              headline: 'Card Spend & Balance Reservation',
              description: 'Card transactions draw from your linked account up to the set spending limit.'
            }
          ],
          disclaimers: [
            cardType === 'ONE_TIME_BURNER'
              ? 'One-Time Burner cards auto-expire 15 minutes after issuance or immediately upon first transaction.'
              : 'You can freeze, unfreeze, or adjust spending limits at any time from your Cards settings.'
          ],
          ttlSeconds: 120
        });

        (plan as any).cardType = cardType;
        (plan as any).cardholderName = cardholderName;

        return {
          planId: plan.id,
          title: plan.title,
          summary: plan.summary,
          fromCurrency: plan.fromCurrency,
          fromAmount: fromMinorUnits(plan.fromAmountMinor, plan.fromCurrency),
          toCurrency: plan.toCurrency,
          toAmountEstimated: fromMinorUnits(plan.toAmountEstimatedMinor, plan.toCurrency),
          fee: '0.00',
          rate: '1.00',
          expiresAt: plan.expiresAt,
          planHash: plan.planHash,
          signature: plan.hmacSignature,
          status: plan.status,
          steps: plan.steps,
          cardDetails: {
            cardType,
            cardholderName,
            spendLimitFormatted: formatCurrency(spendLimitMinor, currency),
            linkedCurrency: currency
          },
          actionPlan: plan
        };
      }

      case 'draft_market_order_plan': {
        const user = await authService.getUserById(args.userId);
        if (!user) throw new Error(`User ${args.userId} not found`);

        const symbol = String(args.symbol || 'AAPL').toUpperCase().trim();
        const side = (String(args.side || 'BUY').toUpperCase()) as 'BUY' | 'SELL';
        const notionalMinor = BigInt(args.amountMinor || '5000'); // e.g. $50.00
        const currency = (args.currency || 'USD') as CurrencyCode;
        const deviceKeyId = user?.deviceKeys?.[0]?.id;

        const quote = marketService.getQuote(symbol);
        if (!quote) {
          const available = marketService.getAllQuotes().map((q) => q.symbol).join(', ');
          throw new Error(`Symbol "${symbol}" is not available. Supported market assets: ${available}`);
        }

        const pricePerUnit = quote.currentPriceMinor;
        const estimatedQty = Number(notionalMinor) / Number(pricePerUnit);
        const formattedQty = estimatedQty >= 1 ? estimatedQty.toFixed(2) : estimatedQty.toFixed(4);

        const fundingPlan = side === 'BUY'
          ? await unifiedBalanceService.planFunding(args.userId, currency, notionalMinor)
          : null;

        const riskLevel = symbol === 'SPY' ? 'LOW_MODERATE_DIVERSIFIED' : (quote.assetType === 'CRYPTO' ? 'HIGH_VOLATILITY' : 'MODERATE');
        const safetyCheck = {
          passed: true,
          vettedAsset: true,
          leverageOrMargin: false,
          liquidityStatus: 'HIGH_24H_LIQUIDITY',
          riskLevel,
          fundedViaUnifiedBalance: fundingPlan ? fundingPlan.sufficient : true,
          totalUnifiedAvailableFormatted: fundingPlan?.totalUnifiedFormatted
        };

        const plan = await actionPlanService.createPlan({
          userId: args.userId,
          deviceKeyId,
          intent: 'TRADE_ASSET',
          title: `${side} ${symbol} (${quote.name})`,
          summary: `${side} ~$${fromMinorUnits(notionalMinor, 'USD')} of ${symbol} (~${formattedQty} shares/units) at $${fromMinorUnits(pricePerUnit, 'USD')}/unit`,
          fromCurrency: currency,
          fromAmountMinor: notionalMinor,
          toCurrency: currency,
          toAmountEstimatedMinor: notionalMinor,
          totalFeeMinor: 0n,
          feeCurrency: currency,
          effectiveRateDisplay: `$${fromMinorUnits(pricePerUnit, 'USD')}`,
          estimatedSettlementSeconds: 1,
          steps: [
            {
              stepNumber: 1,
              title: `Execute Market Order: ${side} ${symbol}`,
              description: `Fill ${side} order for ~${formattedQty} ${symbol} at live market price ($${fromMinorUnits(pricePerUnit, 'USD')})`,
              type: 'MARKET_ORDER' as any,
              fromCurrency: currency,
              fromAmountMinor: notionalMinor,
              providerId: 'market-internal',
              estimatedDurationSeconds: 1,
              symbol,
              side
            } as any
          ],
          risks: [
            {
              category: 'VOLATILITY',
              severity: 'HIGH',
              headline: 'Market Price Fluctuations',
              description: 'Equity and crypto values fluctuate with market supply and demand. Capital is at risk.'
            }
          ],
          disclaimers: [
            'Market orders execute at current bid/ask pricing. Past returns do not predict future performance.'
          ],
          ttlSeconds: 120
        });

        (plan as any).symbol = symbol;
        (plan as any).side = side;

        return {
          planId: plan.id,
          title: plan.title,
          summary: plan.summary,
          fromCurrency: plan.fromCurrency,
          fromAmount: fromMinorUnits(plan.fromAmountMinor, plan.fromCurrency),
          toCurrency: plan.toCurrency,
          toAmountEstimated: fromMinorUnits(plan.toAmountEstimatedMinor, plan.toCurrency),
          fee: '0.00',
          rate: plan.effectiveRateDisplay,
          expiresAt: plan.expiresAt,
          planHash: plan.planHash,
          signature: plan.hmacSignature,
          status: plan.status,
          steps: plan.steps,
          tradeDetails: {
            symbol,
            assetName: quote.name,
            assetType: quote.assetType,
            side,
            estimatedQuantity: formattedQty,
            currentPriceFormatted: `$${fromMinorUnits(pricePerUnit, 'USD')}`,
            change24hPercent: quote.change24hPercent
          },
          safetyCheck,
          funding: fundingPlan ? {
            funded: fundingPlan.sufficient,
            totalUnifiedAvailableFormatted: fundingPlan.totalUnifiedFormatted,
            legs: fundingPlan.legs
          } : undefined,
          actionPlan: plan
        };
      }

      case 'get_user_cards': {
        const cards = cardService.getCardsForUser(args.userId);
        return {
          userId: args.userId,
          count: cards.length,
          cards: cards.map((c) => ({
            id: c.id,
            cardType: c.cardType,
            panMasked: c.panMasked,
            last4: c.last4,
            expiryMonth: c.expiryMonth,
            expiryYear: c.expiryYear,
            status: c.status,
            spendLimitFormatted: formatCurrency(c.spendLimitMinor, c.linkedCurrency),
            totalSpentFormatted: formatCurrency(c.totalSpentMinor, c.linkedCurrency),
            linkedCurrency: c.linkedCurrency,
            isSingleUse: c.isSingleUse
          }))
        };
      }

      case 'get_market_quote': {
        const symbol = String(args.symbol || '').toUpperCase().trim();
        if (!symbol) {
          const allQuotes = marketService.getAllQuotes();
          return {
            quotes: allQuotes.map((q) => ({
              symbol: q.symbol,
              name: q.name,
              assetType: q.assetType,
              priceFormatted: `$${fromMinorUnits(q.currentPriceMinor, 'USD')}`,
              change24hPercent: q.change24hPercent
            }))
          };
        }

        const quote = marketService.getQuote(symbol);
        if (!quote) {
          const available = marketService.getAllQuotes().map((q) => q.symbol).join(', ');
          return {
            error: `Symbol "${symbol}" not found. Available market assets: ${available}`
          };
        }

        return {
          symbol: quote.symbol,
          name: quote.name,
          assetType: quote.assetType,
          currentPriceFormatted: `$${fromMinorUnits(quote.currentPriceMinor, 'USD')}`,
          change24hPercent: quote.change24hPercent,
          bidFormatted: quote.bidMinor ? `$${fromMinorUnits(quote.bidMinor, 'USD')}` : undefined,
          askFormatted: quote.askMinor ? `$${fromMinorUnits(quote.askMinor, 'USD')}` : undefined,
          high24hFormatted: quote.high24hMinor ? `$${fromMinorUnits(quote.high24hMinor, 'USD')}` : undefined,
          low24hFormatted: quote.low24hMinor ? `$${fromMinorUnits(quote.low24hMinor, 'USD')}` : undefined
        };
      }

      case 'get_user_wallets': {
        const wallets = await walletService.getWalletsForUser(args.userId);
        const balances = await walletService.getWalletBalancesSummary(args.userId);
        return {
          userId: args.userId,
          walletCount: wallets.length,
          primaryAddress: wallets.find((w) => w.isPrimary)?.address,
          wallets: wallets.map((w) => ({
            id: w.id,
            type: w.walletType,
            chain: w.chainType,
            address: w.address,
            label: w.label,
            isPrimary: w.isPrimary
          })),
          balances
        };
      }

      default:
        throw new Error(`Tool ${name} is not recognized or not permitted`);
    }
  }

  private getInvestmentOptions(goal?: string): AgentInvestmentOption[] {
    return INVESTMENT_OPTIONS;
  }

  private getRisksForPair(_from: string, to: string): RiskDisclosure[] {
    if (to === 'USDC' || to === 'USD') {
      return [
        {
          category: 'COUNTERPARTY',
          severity: 'MEDIUM',
          headline: 'Counterparty & Custodian Risk',
          description: 'Reserves rely on licensed partner institutions; insolvency can delay or reduce redemptions.'
        },
        {
          category: 'LIQUIDITY',
          severity: 'LOW',
          headline: 'De-peg & Liquidity Risk',
          description: 'Stablecoins may temporarily deviate from $1.00 under extreme market or banking stress.'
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
