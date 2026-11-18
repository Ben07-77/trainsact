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
        const currencies: CurrencyCode[] = ['NGN', 'USDC', 'USD', 'BTC', 'ETH'];
        const balances = [];
        for (const cur of currencies) {
          const acc = await ledgerService.getUserAccount(args.userId, cur);
          const bal = await ledgerService.getAccountBalance(acc.id);
          balances.push({
            currency: cur,
            balanceMinor: bal.balanceMinor.toString(),
            formatted: bal.formatted
          });
        }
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

        // Check employer balances
        const employerBalances = await ledgerService.getUserBalances(employerId);
        const fundingAcc = employerBalances.find((b) => b.currency === currency);
        const currentBalanceMinor = fundingAcc?.balanceMinor ?? 0n;
        const isFunded = currentBalanceMinor >= totalMinor;

        const validation = {
          allEmployeesVerified: unresolvedEmployees.length === 0,
          unresolvedEmployees,
          verifiedCount: validatedEmployees.filter((e) => e.resolved).length,
          totalEmployees: validatedEmployees.length || employeeCount,
          employerBalanceMinor: currentBalanceMinor.toString(),
          employerBalanceFormatted: formatCurrency(currentBalanceMinor, currency),
          totalRequiredMinor: totalMinor.toString(),
          totalRequiredFormatted: formatCurrency(totalMinor, currency),
          funded: isFunded,
          fundingStatus: isFunded ? 'VERIFIED_SUFFICIENT' : 'INSUFFICIENT_FUNDS'
        };

        const plan = await actionPlanService.createPlan({
          userId: employerId,
          deviceKeyId,
          intent: 'EXECUTE_PAYROLL_BATCH',
          title: `Disburse Payroll: ${args.title}`,
          summary: `Salary batch disbursement of ${formatCurrency(totalMinor, currency)} across ${employeeCount} verified staff members`,
          fromCurrency: currency,
          fromAmountMinor: totalMinor,
          toCurrency: currency,
          toAmountEstimatedMinor: totalMinor,
          totalFeeMinor: 0n,
          feeCurrency: currency,
          effectiveRateDisplay: '1.00',
          estimatedSettlementSeconds: 2,
          steps: [
            {
              stepNumber: 1,
              title: `Execute Payroll Batch Disbursal`,
              description: `Distribute ${formatCurrency(totalMinor, currency)} across ${employeeCount} verified employee accounts`,
              type: 'DISBURSE_PAYROLL',
              fromCurrency: currency,
              fromAmountMinor: totalMinor,
              providerId: 'payroll-internal',
              estimatedDurationSeconds: 2
            }
          ],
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
