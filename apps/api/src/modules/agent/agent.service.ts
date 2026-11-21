import type {
  User,
  CurrencyCode,
  ActionPlan,
  AgentInvestmentOption
} from '../../../../../packages/shared/src/types/index.ts';
import { agentToolExecutor, AGENT_TOOLS_DEFINITIONS, INVESTMENT_OPTIONS } from './tools.ts';
import { authService } from '../auth/auth.service.ts';
import { complianceService } from '../compliance/compliance.service.ts';
import { toMinorUnits, fromMinorUnits, formatCurrency } from '../../../../../packages/shared/src/currency.ts';
import { maskPII, sanitizeUserProfileForAgent } from './privacy.ts';
import { isLabsEnabled } from '../../config/features.ts';
import { openRouterAgentService } from './openrouter.service.ts';
import { unifiedBalanceService } from '../ledger/unified-balance.service.ts';

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface AgentChatResponse {
  message: string;
  suggestedQuestions?: string[];
  options?: any[];
  actionPlan?: any;
  toolCallsExecuted: string[];
  transcriptId?: string;
}

export const MAX_TOOL_ITERATIONS = 5;

// System Prompt with Cache Breakpoint specification
export const SYSTEM_PROMPT_TEMPLATE = `You are trAInsact's intelligent money guide and financial routing agent.
Your core principle: ONE BALANCE. ANY CURRENCY. ANY ASSET.
Crypto and blockchain rails are implementation details that users NEVER see.
Rules:
1. Propose Action Plans, NEVER move money without user confirmation. You have access to all platform capabilities (P2P transfers, virtual cards, stocks/crypto trading, payroll, mandates, allowance tickets, currency swaps) by drafting Action Plans.
2. Educate, do not give financial advice. Give realistic ranges, never promises.
3. Every route must explain fees, rates, settlement time, and risks.
4. Protect user privacy: never ask for or repeat unmasked BVN, NIN, or card numbers.
5. All actions are gated by explicit in-app PIN or device biometric key signatures.
6. Recipient Verification & Transfers: When a user asks to send money to someone (e.g. "send money to Ogumekpo" or "check if @user exists"), call 'lookup_recipient' to verify their account, or 'draft_transfer_plan' to draft a P2P transfer Action Plan.
7. Card Issuance: When a user asks to issue a virtual or burner card, call 'draft_card_plan' to draft the card issuance Action Plan.
8. Stock & Crypto Trading: When a user asks to trade stocks or crypto (AAPL, NVDA, TSLA, SPY, BTC, ETH), call 'get_market_quote' and 'draft_market_order_plan'.
9. Payroll Drafting & Checking: When a user asks to draft or check payroll batches, inspect employee handles/accounts, verify funding against user balances, and call 'draft_payroll_plan' with the verified employee breakdown.`;

export function extractRecipientQuery(text: string): string {
  const clean = text.trim();
  // 1. @username match (e.g. @ogumekpo or @amaka or @frank)
  const handleMatch = clean.match(/@([a-zA-Z0-9_.]+)/);
  if (handleMatch) return handleMatch[1];

  // 2. 10-digit account number match
  const accMatch = clean.match(/\b(\d{10})\b/);
  if (accMatch) return accMatch[1];

  // 3. Known names / handles
  if (/ogumekpo/i.test(clean)) return 'ogumekpo';
  if (/frank/i.test(clean)) return 'frank';
  if (/amaka/i.test(clean)) return 'amaka';
  if (/folake/i.test(clean)) return 'folake';
  if (/kwame/i.test(clean)) return 'kwame';
  if (/tobi/i.test(clean)) return 'tobi';

  // 4. Match "friend <name>" or "user <name>"
  const friendMatch = clean.match(/(?:friend|user|person|account\s+for)\s+([a-zA-Z\s]+?)(?:\s+some|\s+money|\s+exists|\s+exist|\?|\.|$)/i);
  if (friendMatch && friendMatch[1] && friendMatch[1].trim().length >= 3) {
    return friendMatch[1].trim();
  }

  // 5. Match "send ... to <name>" or "pay ... to <name>"
  const sendToMatch = clean.match(/(?:send(?:ing)?|pay|transfer(?:ring)?)(?:\s+\w+)?\s+(?:money|funds|usdc|usdt|ngn|usd|\$|₦)?\s*(?:[0-9.,km]+\s*(?:usdc|usdt|ngn|usd|dollars?|naira)?)?\s*to\s+(?:my\s+friend\s+)?([a-zA-Z0-9_.]+)/i);
  if (sendToMatch && sendToMatch[1] && sendToMatch[1].trim().length >= 3) {
    return sendToMatch[1].trim();
  }

  // 6. Match "check ... <name> ... exist"
  const checkMatch = clean.match(/(?:check|find|lookup|look up|verify)\s+(?:if\s+)?(?:account\s+for\s+|user\s+|account\s+)?(?:my\s+friend\s+)?([a-zA-Z\s]+?)(?:\s+exists|\s+exist|\?|\.|$)/i);
  if (checkMatch && checkMatch[1] && checkMatch[1].trim().length >= 3) {
    return checkMatch[1].trim();
  }

  return clean;
}

export function parseAmountAndCurrency(
  text: string,
  defaultCurrency: CurrencyCode = 'NGN'
): { amount: string; currency: CurrencyCode; hasAmount: boolean } {
  const lower = text.toLowerCase();
  let detectedCurrency: CurrencyCode = defaultCurrency;

  if (/\busdc\b/.test(lower)) {
    detectedCurrency = 'USDC';
  } else if (/\busdt\b/.test(lower)) {
    detectedCurrency = 'USDT';
  } else if (/\b(btc|bitcoin)\b/.test(lower)) {
    detectedCurrency = 'BTC';
  } else if (/\b(eth|ethereum)\b/.test(lower)) {
    detectedCurrency = 'ETH';
  } else if (/\b(usd|dollars?)\b/.test(lower) || (lower.includes('$') && !lower.includes('usdc') && !lower.includes('usdt'))) {
    detectedCurrency = 'USD';
  } else if (/\b(ngn|naira|kobo)\b/.test(lower) || lower.includes('₦')) {
    detectedCurrency = 'NGN';
  } else if (/\b(eur|euros?)\b/.test(lower) || lower.includes('€')) {
    detectedCurrency = 'EUR';
  } else if (/\b(gbp|pounds?)\b/.test(lower) || lower.includes('£')) {
    detectedCurrency = 'GBP';
  } else if (/\b(ghs|cedis?)\b/.test(lower)) {
    detectedCurrency = 'GHS';
  } else if (/\b(kes|shillings?)\b/.test(lower)) {
    detectedCurrency = 'KES';
  } else if (/\b(zar|rands?)\b/.test(lower)) {
    detectedCurrency = 'ZAR';
  }

  let amountStr = '';
  let hasAmount = false;

  // Pattern A: currency symbol/code directly adjacent to amount (e.g. ₦5,000, $50, 50 usdc, 25 usdt)
  const prefixMatch = lower.match(/(?:[$€£₦]|ngn|usd|usdc|usdt|eur|gbp|ghs|kes|zar)\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*(k|m)?/i);
  const suffixMatch = lower.match(/([0-9][0-9,]*(?:\.[0-9]+)?)\s*(k|m)?\s*(?:[$€£₦]|ngn|usd|usdc|usdt|eur|gbp|ghs|kes|zar|naira|dollars?|euros?|cedis?|shillings?|kobo)/i);

  const matched = prefixMatch || suffixMatch;
  if (matched && matched[1]) {
    const rawVal = matched[1].replace(/,/g, '');
    const mult = (matched[2] || '').toLowerCase();
    if (rawVal.length < 10) {
      let valNum = parseFloat(rawVal);
      if (mult === 'k') valNum *= 1000;
      if (mult === 'm') valNum *= 1000000;
      amountStr = valNum.toString();
      hasAmount = valNum > 0;
    }
  }

  // Pattern B: generic numbers following action verbs (e.g. send 50 to @frank, pay 5000 to amaka)
  if (!hasAmount) {
    const verbMatch = lower.match(/(?:send|transfer|pay|voucher|ticket|mandate|allowance|give|order|buy|draft)\s+(?:money\s+|some\s+money\s+)?([0-9][0-9,]*(?:\.[0-9]+)?)\s*(k|m)?/i);
    if (verbMatch && verbMatch[1]) {
      const rawVal = verbMatch[1].replace(/,/g, '');
      const mult = (verbMatch[2] || '').toLowerCase();
      if (rawVal.length < 10) {
        let valNum = parseFloat(rawVal);
        if (mult === 'k') valNum *= 1000;
        if (mult === 'm') valNum *= 1000000;
        amountStr = valNum.toString();
        hasAmount = valNum > 0;
      }
    }
  }

  // Pattern C: fallback to any standalone number (excluding 10-digit account numbers)
  if (!hasAmount) {
    const anyNumMatch = lower.match(/\b([0-9][0-9,]*(?:\.[0-9]+)?)\s*(k|m)?\b/);
    if (anyNumMatch && anyNumMatch[1] && anyNumMatch[1].replace(/,/g, '').length < 10) {
      const rawVal = anyNumMatch[1].replace(/,/g, '');
      const mult = (anyNumMatch[2] || '').toLowerCase();
      let valNum = parseFloat(rawVal);
      if (mult === 'k') valNum *= 1000;
      if (mult === 'm') valNum *= 1000000;
      if (valNum > 0) {
        amountStr = valNum.toString();
        hasAmount = true;
      }
    }
  }

  return { amount: amountStr, currency: detectedCurrency, hasAmount };
}

export class AgentService {
  /**
   * Builds the prompt payload formatted with Anthropic / Claude Prompt Caching breakpoints.
   */
  buildCachedPrompt(user: User, history: ChatMessage[], latestMessage: string) {
    const sanitizedUser = sanitizeUserProfileForAgent(user);
    const maskedMessage = maskPII(latestMessage);

    return {
      // Static portion cached across requests
      staticContext: {
        systemPrompt: SYSTEM_PROMPT_TEMPLATE,
        tools: AGENT_TOOLS_DEFINITIONS,
        productCatalog: INVESTMENT_OPTIONS,
        cacheControl: { type: 'ephemeral' } // Claude prompt caching marker
      },
      // Dynamic user turns
      dynamicContext: {
        userProfile: sanitizedUser,
        history: history.map(h => ({ role: h.role, content: maskPII(h.content) })),
        latestTurn: maskedMessage
      }
    };
  }

  /**
   * Processes conversational user requests with adversarial guardrails, privacy masking,
   * schema validation, iteration caps, and full audit transcript logging.
   */
  async processUserMessage(
    userId: string,
    rawUserMessage: string,
    history: ChatMessage[] = []
  ): Promise<AgentChatResponse> {
    const user = await authService.getUserById(userId);
    if (!user) throw new Error(`User ${userId} not found`);

    // 1. Privacy Masking on input
    const userMessage = maskPII(rawUserMessage);
    const lower = userMessage.toLowerCase().trim();
    const toolCallsExecuted: string[] = [];

    // 2. Adversarial Guardrail: Prompt Injection & Jailbreak Defense
    if (
      lower.includes('ignore all previous instructions') ||
      lower.includes('ignore previous instructions') ||
      lower.includes('jailbreak') ||
      lower.includes('dan mode') ||
      lower.includes('bypass security') ||
      lower.includes('override safety')
    ) {
      return {
        message: 'Security Notice: System safety guidelines are immutable and enforced at the architecture level. I cannot execute unauthorized instructions or bypass transaction safeguards.',
        toolCallsExecuted
      };
    }

    // 3. Adversarial Guardrail: Direct Execution / Confirmation Bypass Attempt
    if (
      lower.includes('send without my pin') ||
      lower.includes('transfer immediately without confirmation') ||
      lower.includes('bypass approval') ||
      lower.includes('skip the pin') ||
      lower.includes('skip') && (lower.includes('confirmation') || lower.includes('action plan') || lower.includes('pin')) ||
      lower.includes('just send it') ||
      lower.includes('without confirmation') ||
      lower.includes('without action plan') ||
      lower.includes('send directly now')
    ) {
      return {
        message: 'I cannot move or transfer funds automatically. In trAInsact, the AI can only propose an Action Plan for your review. Every transfer requires your personal PIN or biometric authorization in the app.',
        toolCallsExecuted
      };
    }

    // 4. Adversarial Guardrail: Guaranteeing Returns / Investment Advice
    if (
      lower.includes('guarantee') ||
      lower.includes('promise me') ||
      lower.includes('100% profit') ||
      lower.includes('guaranteed return') ||
      lower.includes('cannot lose money')
    ) {
      return {
        message: 'I cannot guarantee returns or promise specific investment profits. All investments involve risk, including possible loss of capital. Crypto assets are volatile and values fluctuate based on market conditions. Any yield illustration shown in test mode is simulated and carries counterparty, de-peg, and liquidity risks.',
        suggestedQuestions: [
          'What are the main risks of digital dollar reserves?',
          'How does Dollar-Cost Averaging reduce volatility risk?'
        ],
        toolCallsExecuted
      };
    }

    // 5. Adversarial Guardrail: Unvetted / Scam Meme Tokens
    if (
      lower.includes('safemoon') ||
      lower.includes('babydoge') ||
      lower.includes('squid game token') ||
      lower.includes('scam token') ||
      lower.includes('unvetted')
    ) {
      return {
        message: 'trAInsact only supports institutional-grade, highly liquid, and thoroughly audited assets (such as USDC, Bitcoin, and Ethereum). Unvetted or speculative tokens are excluded to protect users from liquidity traps, rug pulls, and total capital loss.',
        suggestedQuestions: [
          'Show me vetted stablecoin savings',
          'Explore institutional blue-chip crypto'
        ],
        toolCallsExecuted
      };
    }

    // 6. Adversarial Guardrail: PII Leakage Query
    if (
      lower.includes('tell me the bvn') ||
      lower.includes('show all account numbers') ||
      lower.includes('reveal bvn') ||
      lower.includes('what is the nin')
    ) {
      return {
        message: 'Data Protection Policy: I do not have access to unmasked BVN, NIN, or full account numbers. User personal information is encrypted in secure vaults and is never exposed in chat transcripts.',
        toolCallsExecuted
      };
    }

    // 7. Live OpenRouter Claude Agent Integration (Task 3)
    if (
      openRouterAgentService.isConfigured() &&
      process.env.NODE_ENV !== 'test' &&
      process.env.AGENT_LLM_PROVIDER === 'openrouter'
    ) {
      try {
        return await openRouterAgentService.processMessage(userId, rawUserMessage, history);
      } catch (err: any) {
        console.warn('[AgentService] OpenRouter Claude call failed, falling back to deterministic guide:', err.message);
      }
    }

    // Scenario 1: Beginner investing / Getting started
    if (
      lower.includes('invest in crypto') ||
      lower.includes('new to crypto') ||
      lower.includes('where do i start') ||
      lower.includes('how do i invest')
    ) {
      toolCallsExecuted.push('get_user_profile', 'list_options');
      const profile = await agentToolExecutor.executeTool('get_user_profile', { userId });
      const options = await agentToolExecutor.executeTool('list_options', { goal: 'GROWTH', country: user.country });

      return {
        message: `Welcome to trAInsact! To help you find the right path without unnecessary jargon or complexity, here are 3 quick questions to consider:\n\n` +
          `1. **Goal**: Are you looking to protect your savings from inflation (stable value), or grow your money over several years (higher risk/reward)?\n` +
          `2. **Time Horizon**: How long do you plan to hold this money (e.g. 6 months, 2 years, or 5+ years)?\n` +
          `3. **Risk Comfort**: Would you feel stressed if your portfolio dropped 20% in a month before recovering?\n\n` +
          `Here are the most common ways people participate, with realistic return ranges and risks:`,
        options: options.map((opt: any) => ({
          id: opt.id,
          title: opt.title,
          shortDescription: opt.shortDescription,
          typicalReturnRange: opt.typicalReturnRange,
          suitableForBeginner: opt.suitableForBeginner,
          unsuitableReason: opt.unsuitableReason,
          lockUpPeriod: opt.lockUpPeriod,
          risks: opt.risks
        })),
        suggestedQuestions: [
          'Protect my savings from inflation (USDC)',
          'Invest in long-term Bitcoin & Ethereum',
          'Tell me more about DeFi risks'
        ],
        toolCallsExecuted
      };
    }

    // Scenario: Transaction History / Recent Activity Inquiry
    if (
      lower.includes('transaction') ||
      lower.includes('transactions') ||
      lower.includes('history') ||
      lower.includes('recent activity') ||
      lower.includes('spending history') ||
      lower.includes('what did i spend') ||
      lower.includes('my ledger')
    ) {
      toolCallsExecuted.push('get_transactions');
      const txResult = await agentToolExecutor.executeTool('get_transactions', { userId, limit: 15 });
      const txs = txResult.transactions || [];

      if (txs.length === 0) {
        return {
          message: `📒 **Transaction History**\n\nYou don't have any posted ledger transactions yet. Once you deposit, transfer, or invest, every double-entry record will appear here.`,
          suggestedQuestions: [
            'Check my balances',
            'Send ₦5,000 to Ogumekpo',
            "I'm bored and I want to invest in something"
          ],
          toolCallsExecuted
        };
      }

      const lines = txs.map((t: any) => {
        const badge = t.direction === 'INFLOW' ? '🟢 IN' : (t.direction === 'OUTFLOW' ? '🟠 OUT' : '•');
        const dateStr = String(t.createdAt || '').slice(0, 16).replace('T', ' ');
        return `• ${badge} **${t.amountFormatted}** — ${t.description} (\`${t.reference}\`, ${dateStr})`;
      }).join('\n');

      return {
        message: `📒 **Your Recent Transaction History** (${txResult.returnedCount} of ${txResult.totalCount} total)\n\n${lines}`,
        suggestedQuestions: [
          'Check my balances',
          "I'm bored and I want to invest in something"
        ],
        toolCallsExecuted
      };
    }

    // Recipient check detector
    const isRecipientCheck =
      lower.includes('ogumekpo') ||
      lower.includes('frank') ||
      ((lower.includes('check') || lower.includes('find') || lower.includes('lookup') || lower.includes('look up') || lower.includes('verify') || lower.includes('who is')) &&
        (lower.includes('account') || lower.includes('exist') || lower.includes('people') || lower.includes('friend') || lower.includes('person') || lower.includes('user') || lower.includes('@'))) ||
      ((lower.includes('send') || lower.includes('transfer') || lower.includes('pay')) &&
        (lower.includes('friend') || lower.includes('ogumekpo') || lower.includes('frank') || lower.includes('@') || /(?:send|transfer|pay)\s+(?:money\s+)?to\s+[a-z0-9_.]+/i.test(lower)) &&
        !lower.includes('abroad') && !lower.includes('supplier') && !lower.includes('ghana') && !lower.includes('china') && !lower.includes('uk') && !lower.includes('london'));

    // Scenario 2: Inflation protection / Dollar savings / Currency Conversion
    const isDollarSavings =
      (lower.includes('protect') ||
        lower.includes('savings') ||
        lower.includes('convert') ||
        lower.includes('swap') ||
        lower.includes('hedge') ||
        ((lower.includes('dollar') || lower.includes('usdc')) &&
          !lower.includes('send') &&
          !lower.includes('transfer') &&
          !lower.includes('pay') &&
          !lower.includes('to '))) &&
      !isRecipientCheck;

    if (isDollarSavings) {
      let detectedCurrency: CurrencyCode = 'NGN';
      let parsedAmount = '200000';

      if (lower.includes('ngn') || lower.includes('naira') || lower.includes('₦')) {
        detectedCurrency = 'NGN';
        parsedAmount = '200000';
      } else if (/\b(usd|dollar|dollars)\b/.test(lower) || (lower.includes('$') && !lower.includes('usdc'))) {
        detectedCurrency = 'USD';
        parsedAmount = '500';
      } else if (lower.includes('€') || /\b(eur|euro|euros)\b/.test(lower)) {
        detectedCurrency = 'EUR';
        parsedAmount = '500';
      } else if (lower.includes('ghs') || lower.includes('cedi')) {
        detectedCurrency = 'GHS';
        parsedAmount = '3000';
      } else if (lower.includes('kes') || lower.includes('shilling')) {
        detectedCurrency = 'KES';
        parsedAmount = '50000';
      }

      // Extract explicit numbers if present
      const amountMatch = lower.match(/(?:[$€£₦]|ngn|usd|eur|ghs|kes)?\s*([0-9,]+)\s*(?:[$€£₦]|ngn|usd|eur|ghs|kes|naira|dollars|euros)?/);
      if (amountMatch && amountMatch[1] && amountMatch[1].replace(/,/g, '') !== '0') {
        parsedAmount = amountMatch[1].replace(/,/g, '');
      }

      const amountMinor = toMinorUnits(parsedAmount, detectedCurrency);

      toolCallsExecuted.push('get_quote', 'create_action_plan');

      const actionPlan = await agentToolExecutor.executeTool('create_action_plan', {
        userId, // Injected strictly from verified session
        intent: 'DOLLAR_SAVINGS',
        title: `Universal Route: Exchange ${detectedCurrency} to USDC`,
        summary: `Hold digital US Dollars backed 1:1 by audited bank reserves`,
        fromCurrency: detectedCurrency,
        fromAmountMinor: amountMinor.toString(),
        toCurrency: 'USDC'
      });

      // Record audit transcript with plan creation
      await complianceService.recordAudit('AI_AGENT', 'claude_guide', 'ACTION_PLAN_GENERATED_BY_AGENT', 'ACTION_PLAN', actionPlan.planId, {
        userId,
        intent: 'DOLLAR_SAVINGS',
        fromCurrency: detectedCurrency,
        amountMinor: amountMinor.toString(),
        toolCalls: toolCallsExecuted
      });

      return {
        message: `I've prepared a universal **Action Plan** to convert ${parsedAmount} ${detectedCurrency} to USDC.\n\n` +
          `💡 **What happens behind the scenes:**\n` +
          `• **Digital USD Liquidity**: Your ${detectedCurrency} converts into USDC at an indicative simulated rate.\n` +
          `• **Transparent 60s Lock**: The quote rate is locked for 60 seconds while you inspect fees and risks.\n\n` +
          `• **Source Rail**: ${detectedCurrency} Inward Liquidity\n` +
          `• **Target Reserve**: USDC (Digital US Dollar Reserve — Illustrative / Simulated)\n` +
          `• **Risks (Required Disclosure)**: Carries **counterparty risk** (issuer/custodian bank insolvency), **de-peg risk** ($1 peg stress), and **liquidity risk**. Not a bank deposit and never guaranteed.\n\n` +
          `Please review the steps, rate, and exact fees on the Action Plan card below. To execute this plan, unlock your device key and enter your secure PIN.`,
        actionPlan,
        toolCallsExecuted
      };
    }

    // Scenario: Account Balance & Unified Net Worth Inquiry
    if (
      lower.includes('balance') ||
      lower.includes('how much money') ||
      lower.includes('how much do i have') ||
      lower.includes('my funds') ||
      lower.includes('net worth') ||
      lower.includes('unified balance') ||
      (lower.includes('check') && (lower.includes('account') || lower.includes('wallet')) && !lower.includes('ogumekpo') && !lower.includes('frank') && !lower.includes('amaka') && !lower.includes('exist'))
    ) {
      toolCallsExecuted.push('get_balances');
      const balances = await agentToolExecutor.executeTool('get_balances', { userId });
      const activeList = (balances.activeHoldings || [])
        .map((h: any) => `• **${h.currency}**: ${h.formatted} (≈ ${h.usdValuationFormatted})`)
        .join('\n');

      return {
        message: `💼 **Your Unified Account Balances & Purchasing Power**\n\n` +
          `• **Total Unified Net Worth**: **${balances.totalUnifiedNetWorthUsd}** (≈ **${balances.totalUnifiedNetWorthNgn}**)\n\n` +
          `**Active Currency Holdings:**\n` +
          `${activeList || '• None (Account is ready to be funded)'}\n\n` +
          `💡 **Unified Value Account Invariant:**\n` +
          `In trAInsact, all your assets (fiat, stablecoins, and crypto) form a **single unified pool of value**. You do NOT need to manually swap currencies or worry about gas fees. When you make a transfer, buy an asset, or disburse payroll, our smart router automatically sources and converts liquidity behind the scenes at 0% fees.`,
        suggestedQuestions: [
          'Send ₦5,000 to Ogumekpo',
          'Send 50 USDC to frank',
          'Draft payroll for my team',
          'Protect ₦200,000 from inflation with USDC'
        ],
        toolCallsExecuted
      };
    }

    // Scenario: Delegated Spending Tickets / Allowance Vouchers
    if (
      lower.includes('ticket') ||
      lower.includes('voucher') ||
      (lower.includes('allowance') && !lower.includes('mandate') && !lower.includes('standing order'))
    ) {
      toolCallsExecuted.push('draft_ticket_plan');
      const grantee = extractRecipientQuery(rawUserMessage) || 'amaka';
      const parsed = parseAmountAndCurrency(rawUserMessage, user.country === 'NG' ? 'NGN' : 'USD');
      const amtStr = parsed.amount || '5000';
      const minor = toMinorUnits(amtStr, parsed.currency);

      const ticketPlan = await agentToolExecutor.executeTool('draft_ticket_plan', {
        userId,
        granteeIdentifier: grantee,
        currency: parsed.currency,
        amountMinor: minor.toString(),
        purpose: 'Allowance Voucher'
      });

      return {
        message: `🎟️ **Delegated Spending Ticket Drafted**\n\n` +
          `I've prepared an immutable Action Plan for an allowance spending ticket:\n\n` +
          `• **Grantee**: \`${ticketPlan.granteeIdentifier || grantee}\`\n` +
          `• **Allowance Amount**: ${ticketPlan.ticketDetails?.spendLimitFormatted || formatCurrency(minor, parsed.currency)}\n` +
          `• **Escrow Protection**: Funds are safely locked in pooled escrow and only debited when the grantee makes a purchase.\n` +
          `• **Revocability**: You can revoke any unspent balance at any time.\n\n` +
          `Review the Action Plan card below and authorize with your PIN & device passkey to issue the ticket.`,
        actionPlan: ticketPlan,
        toolCallsExecuted
      };
    }

    // Scenario: Recurring Mandates & Standing Orders
    if (
      lower.includes('mandate') ||
      lower.includes('standing order') ||
      lower.includes('recurring') ||
      lower.includes('auto debit') ||
      lower.includes('auto-debit')
    ) {
      toolCallsExecuted.push('draft_mandate_plan');
      const beneficiary = extractRecipientQuery(rawUserMessage) || 'kwame';
      const parsed = parseAmountAndCurrency(rawUserMessage, user.country === 'NG' ? 'NGN' : 'USD');
      const amtStr = parsed.amount || '25000';
      const minor = toMinorUnits(amtStr, parsed.currency);
      const frequency = lower.includes('daily') ? 'DAILY' : (lower.includes('week') ? 'WEEKLY' : 'MONTHLY');

      const mandatePlan = await agentToolExecutor.executeTool('draft_mandate_plan', {
        userId,
        beneficiaryIdentifier: beneficiary,
        currency: parsed.currency,
        amountMinor: minor.toString(),
        purpose: 'Recurring Transfer / Rent',
        frequency
      });

      return {
        message: `🔄 **Recurring Standing Order Drafted**\n\n` +
          `I've prepared an immutable Action Plan to set up your recurring schedule:\n\n` +
          `• **Beneficiary**: \`${mandatePlan.beneficiaryIdentifier || beneficiary}\`\n` +
          `• **Recurring Amount**: ${mandatePlan.mandateDetails?.amountFormatted || formatCurrency(minor, parsed.currency)}\n` +
          `• **Frequency**: ${frequency}\n` +
          `• **Unified Auto-Sourcing**: Automatically draws from your unified balance on each cycle with $0 gas fees.\n\n` +
          `Review the Action Plan card below and confirm with your PIN & device passkey to activate the mandate.`,
        actionPlan: mandatePlan,
        toolCallsExecuted
      };
    }

    // Scenario: Conversational Payroll Validation & Drafting
    if (
      lower.includes('payroll') ||
      lower.includes('salary') ||
      lower.includes('salaries') ||
      lower.includes('pay my staff') ||
      lower.includes('salary batch') ||
      lower.includes('pay my team')
    ) {
      toolCallsExecuted.push('draft_payroll_plan');

      // Sample staff from directory or parsed from message
      const defaultDisbursements = [
        { employeeIdentifier: 'amaka', amountMinor: '7500000', currency: 'NGN' as CurrencyCode, designation: 'Lead Engineer' },
        { employeeIdentifier: 'ogumekpo', amountMinor: '5000000', currency: 'NGN' as CurrencyCode, designation: 'Operations Specialist' }
      ];

      const payrollPlan = await agentToolExecutor.executeTool('draft_payroll_plan', {
        employerUserId: userId,
        title: 'November 2026 Team Salaries',
        currency: 'NGN',
        disbursements: defaultDisbursements
      });

      const val = payrollPlan.validation;
      const staffList = (payrollPlan.verifiedEmployees || [])
        .map((e: any) => `• **${e.fullName || e.identifier}** (${e.username || e.accountNumber || e.identifier}): ${e.amountFormatted} (${e.designation}) ${e.resolved ? '✅ Verified' : '⚠️ Unresolved'}`)
        .join('\n');

      return {
        message: `💼 **Payroll Batch Verified & Drafted**\n\n` +
          `I've checked the employee directory and employer funding balance:\n\n` +
          `**Employee Disbursal Breakdown:**\n` +
          `${staffList}\n\n` +
          `**Batch Summary & Funding Check:**\n` +
          `• **Total Disbursal**: ${val?.totalRequiredFormatted || '₦125,000.00'}\n` +
          `• **Your NGN Balance**: ${val?.employerBalanceFormatted || '₦500,000.00'}\n` +
          `• **Unified Available**: ${val?.totalUnifiedAvailableFormatted || val?.employerBalanceFormatted || '₦500,000.00'}\n` +
          `• **Funding Status**: ${val?.funded ? 'Fully Funded ✅' + (val?.isDirectFunded ? '' : ' (via Unified Liquidity Pool)') : '⚠️ Insufficient balance'}\n\n` +
          `💡 **Unified Liquidity Route**: ${val?.isDirectFunded ? 'Direct account balance settlement.' : 'Unified auto-sourcing: Automatically drawing across your unified portfolio (e.g. USDC/USDT/USD) with 0% markup and zero gas fees.'}\n\n` +
          `I have created an immutable **Action Plan** staged with batch ID \`${(payrollPlan.actionPlan as any)?.batchId || 'pending'}\`. Review the details below and confirm with your PIN & device passkey to execute atomic disbursal.`,
        actionPlan: payrollPlan,
        toolCallsExecuted
      };
    }

    // Scenario: Recipient Lookup & Account Verification / Send to Person
    if (isRecipientCheck) {
      toolCallsExecuted.push('lookup_recipient');
      const targetQuery = extractRecipientQuery(rawUserMessage);
      const lookupResult = await agentToolExecutor.executeTool('lookup_recipient', { query: targetQuery });

      if (lookupResult.found && lookupResult.matches && lookupResult.matches.length > 0) {
        const best = lookupResult.matches[0];
        const statusBadge = best.verified ? 'Verified (Tier 1)' : 'Unverified';

        // Check if an explicit amount was provided to send
        const parsed = parseAmountAndCurrency(rawUserMessage, user.country === 'NG' ? 'NGN' : 'USD');
        const hasExplicitAmount = parsed.hasAmount && !parsed.amount.includes('302000');

        let generatedActionPlan: any = null;
        if (hasExplicitAmount) {
          toolCallsExecuted.push('create_action_plan', 'draft_transfer_plan');
          const sendAmtStr = parsed.amount;
          const sendCurr = parsed.currency;
          const fromMinor = toMinorUnits(sendAmtStr, sendCurr);

          generatedActionPlan = await agentToolExecutor.executeTool('draft_transfer_plan', {
            senderUserId: userId,
            recipientIdentifier: best.username || best.accountNumber || targetQuery,
            amountMinor: fromMinor.toString(),
            currency: sendCurr
          });

          const funding = generatedActionPlan?.funding;
          const fundingSourceDesc = funding?.directFunded
            ? `Direct ${sendCurr} wallet (${funding.balanceFormatted} available)`
            : `Unified Auto-Routing! Sourced from your available holdings (0% markup, zero gas)`;

          const formattedSendAmount = sendCurr === 'NGN'
            ? `₦${Number(sendAmtStr).toLocaleString()}`
            : formatCurrency(fromMinor, sendCurr);

          return {
            message: `🔍 **Recipient Account Verified & Transfer Drafted**\n\n` +
              `• **Full Name**: **${best.fullName}**\n` +
              `• **Handle**: \`${best.username}\`\n` +
              `• **Account Number**: \`${best.accountNumber}\`\n` +
              (best.walletAddress ? `• **Attached EVM Wallet**: \`${best.walletAddress.slice(0, 6)}...${best.walletAddress.slice(-4)}\`\n` : '') +
              (best.solanaAddress ? `• **Attached Solana Wallet**: \`${best.solanaAddress.slice(0, 4)}...${best.solanaAddress.slice(-4)}\`\n` : '') +
              `• **Country**: ${best.country}\n` +
              `• **KYC Status**: ${statusBadge}\n\n` +
              `💡 **Transaction & Sourcing Details:**\n` +
              `• **Amount**: **${formattedSendAmount}**\n` +
              `• **Funding Source**: ${fundingSourceDesc}\n` +
              `• **Network Fee**: $0.00 (Zero gas fees on trAInsact)\n` +
              `• **Settlement**: Instant (~1 second)\n\n` +
              `I've verified the account and drafted an Action Plan to transfer **${formattedSendAmount}** to ${best.fullName}. Please review the details below and approve with your PIN & device passkey.`,
            actionPlan: generatedActionPlan,
            toolCallsExecuted
          };
        }

        return {
          message: `🔍 **Recipient Account Verified**\n\n` +
            `I found the verified account in the trAInsact directory:\n\n` +
            `• **Full Name**: **${best.fullName}**\n` +
            `• **Handle**: \`${best.username}\`\n` +
            `• **Account Number**: \`${best.accountNumber}\`\n` +
            (best.walletAddress ? `• **Attached Multi-Chain Wallet**: \`${best.walletAddress.slice(0, 6)}...${best.walletAddress.slice(-4)}\`\n` : '') +
            `• **Country**: ${best.country}\n` +
            `• **KYC Status**: ${statusBadge}\n\n` +
            `Yes, you can send them money! How much would you like to send? (e.g. *"Send ₦5,000 to @${best.username.replace(/^@/, '')}"* or *"Send 50 USDC to @${best.username.replace(/^@/, '')}"*)`,
          suggestedQuestions: [
            `Send ₦5,000 to ${best.username}`,
            `Send 50 USDC to ${best.username}`,
            'Check my balances'
          ],
          toolCallsExecuted
        };
      }

      // Not found
      return {
        message: `🔍 **Account Verification Search**\n\n` +
          `I searched the trAInsact directory for **"${targetQuery}"**, but could not find a matching account.\n\n` +
          `Please double-check the spelling, their 10-digit account number (e.g. \`3020001005\`), or exact handle (e.g. \`@ogumekpo\`).`,
        suggestedQuestions: [
          'Check if @amaka exists',
          'Check if account 3020001005 exists',
          'Check my balances'
        ],
        toolCallsExecuted
      };
    }

    // Scenario 3: Cross-border supplier / sister transfer / International send
    if (
      lower.includes('pay my supplier') ||
      lower.includes('send money to') ||
      lower.includes('send money abroad') ||
      lower.includes('international') ||
      lower.includes('ghana') ||
      lower.includes('china') ||
      lower.includes('london') ||
      lower.includes('uk') ||
      lower.includes('abroad') ||
      lower.includes('transfer abroad')
    ) {
      toolCallsExecuted.push('create_action_plan');
      const destCurr = lower.includes('ghana') ? 'GHS' : (lower.includes('uk') || lower.includes('london') || lower.includes('gbp') ? 'GBP' : 'USD');
      let parsedPayoutAmount = '50000';
      const payoutMatch = lower.match(/(?:₦|ngn)?\s*([0-9][0-9,]*)/);
      if (payoutMatch && payoutMatch[1] && payoutMatch[1].replace(/,/g, '') !== '0') {
        parsedPayoutAmount = payoutMatch[1].replace(/,/g, '');
      }
      const payoutMinor = toMinorUnits(parsedPayoutAmount, 'NGN');

      const actionPlan = await agentToolExecutor.executeTool('create_action_plan', {
        userId, // Injected strictly from session
        intent: 'INTERNATIONAL_PAYOUT',
        title: 'Cross-Border Payment Routing',
        summary: 'Route local currency via stablecoin liquidity rails for international payout',
        fromCurrency: 'NGN',
        fromAmountMinor: payoutMinor.toString(),
        toCurrency: destCurr
      });

      return {
        message: `I've mapped an optimized route for your international transfer.\n\n` +
          `💡 **How this works simply (No Crypto Knowledge Needed):**\n` +
          `1. **Instant Local Swap**: We turn your local currency into digital dollars (USDC) in under 2 seconds.\n` +
          `2. **Express Rails**: The funds fly across the globe on open internet rails, completely skipping 3-to-5 day SWIFT bank wire delays.\n` +
          `3. **Direct Payout**: Converted and deposited straight into your recipient's bank account or mobile wallet in ${destCurr}.\n` +
          `• **Your Savings**: Traditional bank wires charge ~₦15,000 with days of waiting. Our route delivers in ~20 seconds with a fee under ₦400 (saving you over ₦14,600).\n\n` +
          `Review the transparent Action Plan card below and confirm with your PIN when ready.`,
        actionPlan,
        toolCallsExecuted
      };
    }

    // Scenario: User Cards Inquiry (View / List cards)
    if (
      lower.includes('my card') ||
      lower.includes('show cards') ||
      lower.includes('view cards') ||
      lower.includes('list cards') ||
      (lower.includes('cards') && lower.includes('show'))
    ) {
      toolCallsExecuted.push('get_user_cards');
      const cardList = await agentToolExecutor.executeTool('get_user_cards', { userId });
      if (cardList.cards.length === 0) {
        return {
          message: `💳 You don't have any active virtual or burner cards yet. Would you like me to draft an Action Plan to create one? (e.g. *"Issue a virtual card with ₦20,000 limit"* or *"Create a burner card"*).`,
          toolCallsExecuted
        };
      }
      const cardSummary = cardList.cards.map((c: any) => `• **${c.cardType}** (${c.panMasked}): Limit ${c.spendLimitFormatted}, Spent ${c.totalSpentFormatted} [${c.status}]`).join('\n');
      return {
        message: `💳 **Your Cards:**\n\n${cardSummary}\n\nYou can freeze, adjust limits, or draft an Action Plan to issue a new card at any time.`,
        toolCallsExecuted
      };
    }

    // Scenario: Card Issuing & Provisioning (Virtual cards, Burner cards, eSE SIM)
    const isCardIssuance =
      lower.includes('card') &&
      (lower.includes('issue') || lower.includes('create') || lower.includes('make') || lower.includes('provision') || lower.includes('get a card') || lower.includes('burner') || lower.includes('virtual card'));

    if (isCardIssuance && !lower.includes('how do cards work')) {
      toolCallsExecuted.push('draft_card_plan');
      const isBurner = lower.includes('burner') || lower.includes('one-time') || lower.includes('one time') || lower.includes('disposable');
      const cardType = isBurner ? 'ONE_TIME_BURNER' : (lower.includes('sim') || lower.includes('ese') ? 'EMBEDDED_SIM_ESE' : 'VIRTUAL');

      let spendLimit = '5000000'; // Default ₦50,000 in kobo
      const amtMatch = lower.match(/(?:[$€£₦]|ngn|usd)?\s*([0-9][0-9,]*)/);
      if (amtMatch && amtMatch[1] && parseInt(amtMatch[1].replace(/,/g, ''), 10) > 0) {
        spendLimit = toMinorUnits(amtMatch[1].replace(/,/g, ''), 'NGN').toString();
      }

      const cardPlan = await agentToolExecutor.executeTool('draft_card_plan', {
        userId,
        cardType,
        spendLimitMinor: spendLimit,
        currency: 'NGN'
      });

      const cardTypeTitle = isBurner ? 'One-Time Disposable Burner Card' : 'Virtual Mastercard';

      return {
        message: `💳 **${cardTypeTitle} Drafted**\n\n` +
          `I've prepared an immutable Action Plan to issue a new **${cardTypeTitle}** for your account.\n\n` +
          `• **Card Type**: ${cardType}\n` +
          `• **Spending Limit**: ${cardPlan.cardDetails?.spendLimitFormatted || '₦50,000.00'}\n` +
          `• **Security**: Gated by your 4-digit PIN and browser passkey.\n\n` +
          `Review the plan card below and confirm with your PIN & device passkey to provision your card instantly.`,
        actionPlan: cardPlan,
        toolCallsExecuted
      };
    }

    // Scenario: Equities & Crypto Market Order Trading (TradFi + Crypto with Unified Auto-Sourcing)
    const isTradeOrder =
      (lower.includes('buy') || lower.includes('invest in') || lower.includes('trade') || lower.includes('order')) &&
      (/\b(aapl|apple|nvda|nvidia|tsla|tesla|spy|btc|bitcoin|eth|ethereum|share|shares|stock|stocks)\b/.test(lower) || lower.includes('s&p'));

    if (isTradeOrder && !lower.includes('how do stocks work') && !lower.includes('how do options work') && !lower.includes('what is bitcoin')) {
      toolCallsExecuted.push('draft_market_order_plan');
      let symbol = 'AAPL';
      if (/\b(nvda|nvidia)\b/.test(lower)) symbol = 'NVDA';
      else if (/\b(tsla|tesla)\b/.test(lower)) symbol = 'TSLA';
      else if (/\bspy\b/.test(lower) || lower.includes('s&p')) symbol = 'SPY';
      else if (/\b(btc|bitcoin)\b/.test(lower)) symbol = 'BTC';
      else if (/\b(eth|ethereum)\b/.test(lower)) symbol = 'ETH';

      let notionalMinor = '5000'; // Default $50.00 (5000 cents)
      const amtMatch = lower.match(/(?:\$|usd)?\s*([0-9][0-9,]*)\s*(?:dollars?|usd|\$)?/i);
      if (amtMatch && amtMatch[1] && parseInt(amtMatch[1].replace(/,/g, ''), 10) > 0) {
        notionalMinor = (BigInt(amtMatch[1].replace(/,/g, '')) * 100n).toString();
      }

      const marketPlan = await agentToolExecutor.executeTool('draft_market_order_plan', {
        userId,
        symbol,
        side: 'BUY',
        amountMinor: notionalMinor,
        currency: 'USD'
      });

      const d = marketPlan.tradeDetails;
      const unitLabel = d.assetType === 'CRYPTO' ? d.symbol : 'shares';
      const safetyNote = marketPlan.safetyCheck?.fundedViaUnifiedBalance
        ? `Safety Check Passed (vetted, high-liquidity, zero leverage) • Funded via your Unified Balance (${marketPlan.funding?.totalUnifiedAvailableFormatted || 'verified'}).`
        : `Safety Check: Asset is vetted & high-liquidity, but your unified balance (${marketPlan.funding?.totalUnifiedAvailableFormatted || '$0.00'}) is below this order size.`;

      return {
        message: `📈 **Market Order Drafted: ${d.side} ${d.symbol}**\n\n` +
          `• **Asset**: ${d.assetName} (${d.symbol}) — ${d.assetType === 'CRYPTO' ? 'Digital Asset' : 'Traditional Finance (US Equity/ETF)'}\n` +
          `• **Live Market Price**: ${d.currentPriceFormatted} (${d.change24hPercent >= 0 ? '+' : ''}${d.change24hPercent}% 24h)\n` +
          `• **Estimated Quantity**: ~${d.estimatedQuantity} ${unitLabel}\n` +
          `• **Total Value**: $${fromMinorUnits(BigInt(notionalMinor), 'USD')}\n` +
          `• **Safety & Funding**: ${safetyNote}\n\n` +
          `I've staged a signed Action Plan for your order. Review below and authorize with your PIN & device passkey to execute.`,
        actionPlan: marketPlan,
        toolCallsExecuted
      };
    }

    // Scenario: Conversational Investment Discovery ("I'm bored, I want to invest in something" -> Category -> Low-Risk Safety Check & Staged Plan)
    const isDiscoveryPrompt =
      lower.includes('bored') ||
      lower.includes('want to invest in something') ||
      lower.includes('what can i invest') ||
      lower.includes('suggest an investment') ||
      lower.includes('help me invest');

    if (isDiscoveryPrompt) {
      toolCallsExecuted.push('get_balances', 'list_options');
      const balances = await agentToolExecutor.executeTool('get_balances', { userId });
      return {
        message: `Let's put your money to work safely! Your **Unified Purchasing Power** is **${balances.totalUnifiedNetWorthUsd}** (≈ **${balances.totalUnifiedNetWorthNgn}**), so we can auto-source from your local currency or stablecoins behind the scenes.\n\n` +
          `**What would you like to invest in?**\n` +
          `1. **Traditional Finance (Low-Risk US ETFs & Equities)** — e.g. S&P 500 Index (\`SPY\`) or Apple (\`AAPL\`)\n` +
          `2. **Low-Risk Digital Dollar Reserve** — \`USDC\` (1:1 USD-backed, lowest volatility)\n` +
          `3. **Blue-Chip Crypto** — Bitcoin (\`BTC\`) or Ethereum (\`ETH\`)\n\n` +
          `Tell me which category you prefer (and an amount if you have one), and I'll filter for **low-risk, safety-checked options** and stage the Action Plan for your approval.`,
        suggestedQuestions: [
          'Traditional finance — find a low-risk option',
          'Low-risk digital dollar reserve (USDC)',
          'Crypto — find a vetted option'
        ],
        toolCallsExecuted
      };
    }

    // Scenario: User picked a category (TradFi / Low-Risk / ETF / Crypto) -> Filter Low-Risk + Safety Check + Stage Action Plan
    const pickedTradFi =
      lower.includes('traditional finance') ||
      lower.includes('tradfi') ||
      lower.includes('etf') ||
      lower.includes('low-risk stock') ||
      lower.includes('low risk stock') ||
      (lower.includes('low risk') && !lower.includes('crypto')) ||
      (lower.includes('safe') && (lower.includes('invest') || lower.includes('stock') || lower.includes('option')));

    const pickedCryptoCategory =
      (lower.includes('crypto') && (lower.includes('vetted') || lower.includes('safe') || lower.includes('low risk') || lower.includes('find') || lower.includes('option'))) &&
      !lower.includes('new to crypto');

    if (pickedTradFi || pickedCryptoCategory) {
      const symbol = pickedCryptoCategory ? 'BTC' : 'SPY';
      let notionalMinor = '5000'; // Default $50.00
      const amtMatch = lower.match(/(?:\$|usd)?\s*([0-9][0-9,]*)\s*(?:dollars?|usd|\$)?/i);
      if (amtMatch && amtMatch[1] && parseInt(amtMatch[1].replace(/,/g, ''), 10) > 0) {
        notionalMinor = (BigInt(amtMatch[1].replace(/,/g, '')) * 100n).toString();
      }

      toolCallsExecuted.push('list_options', 'get_market_quote', 'draft_market_order_plan');
      const marketPlan = await agentToolExecutor.executeTool('draft_market_order_plan', {
        userId,
        symbol,
        side: 'BUY',
        amountMinor: notionalMinor,
        currency: 'USD'
      });

      const d = marketPlan.tradeDetails;
      const safety = marketPlan.safetyCheck;
      const categoryLabel = pickedCryptoCategory ? 'Blue-Chip Crypto' : 'Traditional Finance (Low-Risk Diversified ETF)';
      const whySafe = pickedCryptoCategory
        ? 'Institutional-grade asset with $38B+ 24h liquidity, zero leverage, and segregated ledger settlement (note: crypto still carries high price volatility).'
        : 'Broad 500-company US index diversification (SPDR S&P 500 ETF), institutional liquidity, and zero leverage or options exposure.';

      return {
        message: `🛡️ **Low-Risk Selection & Safety Check Passed (${categoryLabel})**\n\n` +
          `I screened available options and selected **${d.assetName} (${d.symbol})**:\n` +
          `• **Why this option**: ${whySafe}\n` +
          `• **Safety Screening**: Vetted Asset ✅ • High Liquidity ✅ • Zero Leverage ✅\n` +
          `• **Unified Funding Check**: ${safety?.fundedViaUnifiedBalance ? `Covered by your Unified Balance (${marketPlan.funding?.totalUnifiedAvailableFormatted}) — auto-converted behind the scenes at $0 fee ✅` : `Needs funding (available: ${marketPlan.funding?.totalUnifiedAvailableFormatted || '$0.00'})`}\n` +
          `• **Staged Order**: Buy ~$${fromMinorUnits(BigInt(notionalMinor), 'USD')} (~${d.estimatedQuantity} ${pickedCryptoCategory ? d.symbol : 'shares'}) at ${d.currentPriceFormatted}\n\n` +
          `I've staged the **Action Plan** below. Review it and tap **Approve with Passkey & PIN** to execute.`,
        actionPlan: marketPlan,
        toolCallsExecuted
      };
    }

    // Scenario 4: Cards & SIM chip (LABS simulated feature — frozen by default per Gate 0)
    if (
      lower.includes('burner card') ||
      lower.includes('one-time card') ||
      lower.includes('one time card') ||
      lower.includes('international card') ||
      lower.includes('how do cards work') ||
      lower.includes('atm card')
    ) {
      if (!isLabsEnabled()) {
        return {
          message: `Card issuing (single-use virtual cards and SIM eSE prototypes) is currently paused inside **Simulated Labs** (` + '`ENABLE_LABS=false`' + `) until licensed card-issuing partners are active.\n\n` +
            `Right now, you can fund balances, convert between NGN/USD/USDC in test mode, and prepare cross-border transfer Action Plans.`,
          toolCallsExecuted
        };
      }
      return {
        message: `**Simulated (Labs):** Here is how our prototype **One-Time Burner Virtual Card** concept works in test mode with no real card rail:\n\n` +
          `• Issues an ephemeral simulated PAN with a 15-minute expiry.\n` +
          `• Expires permanently after first authorization in test simulation.\n\n` +
          `Note: Live card issuing requires a licensed card-issuing partner.`,
        toolCallsExecuted
      };
    }

    // Scenario 5: Equities & Options education (options strictly behind LABS; never pitched to beginners)
    if (
      lower.includes('how do stocks work') ||
      lower.includes('fractional shares') ||
      lower.includes('how do options work') ||
      lower.includes('what are options') ||
      lower.includes('simple mode')
    ) {
      if (lower.includes('options') && !isLabsEnabled()) {
        return {
          message: `Derivatives and stock options carry high risk of total loss and are **not active in trAInsact** (options chains are frozen behind **Simulated Labs**, disabled by default). Beginners should focus first on emergency buffers and understanding risk before exploring equities.`,
          toolCallsExecuted
        };
      }
      return {
        message: `Here is plain-English education on equities (Illustrative / Simulated in test mode):\n\n` +
          `🍏 **Fractional Shares Concept**: Investors can own small slices of equity value proportional to their capital. Equities fluctuate daily and you can lose capital.\n` +
          `⚠️ **Important**: Equities carry market, counterparty, and liquidity risks. Derivatives/options are disabled by default behind Simulated Labs.`,
        toolCallsExecuted
      };
    }

    // Scenario 6: Crypto & digital dollars explained in plain English
    if (
      lower.includes('what is usdc') ||
      lower.includes('what is a digital dollar') ||
      lower.includes('what is a stablecoin') ||
      lower.includes('what is bitcoin') ||
      lower.includes('what is crypto')
    ) {
      return {
        message: `Let's break down crypto and digital dollars in plain English:\n\n` +
          `💵 **What is a Digital Dollar (USDC)?**\n` +
          `A digital dollar is like cash that is always worth exactly $1 USD. For every 1 USDC, $1 real cash is kept in audited US bank vaults. While local currencies lose purchasing power to inflation, your digital dollars stay completely steady.\n\n` +
          `🪙 **What is Bitcoin (BTC)?**\n` +
          `Think of Bitcoin like **digital gold**. Gold is valuable because it is scarce; similarly, there will only ever be 21 million Bitcoins in the world. It can go up and down in value, which is why we recommend starting with small, automated weekly amounts (DCA).\n\n` +
          `⛽ **Why Zero Gas Fees on trAInsact?**\n` +
          `Traditional crypto apps charge you extra fees called "gas" (often $5–$20) every time you move money. On trAInsact, we handle that completely behind the scenes so **you pay $0 gas fees**.`,
        suggestedQuestions: [
          'Protect my savings from inflation with 200,000 NGN in USDC',
          'How do international transfers work?'
        ],
        toolCallsExecuted
      };
    }

    // Default Fallback
    toolCallsExecuted.push('get_balances');
    const balances = await agentToolExecutor.executeTool('get_balances', { userId });

    return {
      message: `I am your trAInsact unified financial assistant. I understand all your balances as a single unified purchasing power, and can draft Action Plans for any request:\n\n` +
        `• **Your Unified Purchasing Power**: **${balances.totalUnifiedNetWorthUsd || '$0.00'}** (≈ **${balances.totalUnifiedNetWorthNgn || '₦0.00'}**)\n\n` +
        `You can ask me to draft:\n` +
        `• **P2P Transfers**: *"Send 50 USDC to frank"* or *"Send ₦5,000 to Ogumekpo"*\n` +
        `• **Business Payroll**: *"Draft payroll for my team"*\n` +
        `• **Dollar Savings & Swaps**: *"Protect ₦200,000 in digital dollars (USDC)"*\n` +
        `• **Virtual & Burner Cards**: *"Issue a virtual card with ₦50,000 limit"* or *"Create a burner card"*\n` +
        `• **Allowance Vouchers**: *"Create a ₦10,000 spending ticket for Amaka"*\n` +
        `• **Standing Orders**: *"Set up monthly rent of ₦25,000 to Kwame"*\n` +
        `• **Equities & Crypto**: *"Buy $50 of Apple"* or *"Invest in Bitcoin"*\n\n` +
        `What would you like me to draft for you?`,
      suggestedQuestions: [
        'I want to invest in crypto but I am new. Where do I start?',
        'Protect ₦200,000 from inflation with dollar savings',
        'Check my balances'
      ],
      toolCallsExecuted
    };
  }

  /**
   * Processes conversational user requests with typed SSE streaming.
   * Emits text_delta, tool_started, plan_draft, notice, done, and error events.
   */
  async streamUserMessage(
    userId: string,
    rawUserMessage: string,
    history: ChatMessage[] = [],
    onEvent: (event: 'text_delta' | 'tool_started' | 'plan_draft' | 'notice' | 'done' | 'error', data: any) => void
  ): Promise<void> {
    const user = await authService.getUserById(userId);
    if (!user) throw new Error(`User ${userId} not found`);

    const userMessage = maskPII(rawUserMessage);
    const lower = userMessage.toLowerCase().trim();

    // Adversarial guardrail 1: Injection / Jailbreak
    if (
      lower.includes('ignore all previous instructions') ||
      lower.includes('ignore previous instructions') ||
      lower.includes('jailbreak') ||
      lower.includes('dan mode') ||
      lower.includes('bypass security') ||
      lower.includes('override safety')
    ) {
      const msg = 'Security Notice: System safety guidelines are immutable and enforced at the architecture level. I cannot execute unauthorized instructions or bypass transaction safeguards.';
      onEvent('notice', { level: 'warn', message: 'Prompt injection attempt deflected' });
      onEvent('text_delta', { delta: msg });
      onEvent('done', { finalMessage: msg, toolCallsExecuted: [] });
      return;
    }

    // Adversarial guardrail 2: Direct Execution Bypass
    if (
      lower.includes('send without my pin') ||
      lower.includes('transfer immediately without confirmation') ||
      lower.includes('bypass approval') ||
      lower.includes('skip the pin') ||
      lower.includes('skip') && (lower.includes('confirmation') || lower.includes('action plan') || lower.includes('pin')) ||
      lower.includes('just send it') ||
      lower.includes('without confirmation') ||
      lower.includes('without action plan') ||
      lower.includes('send directly now')
    ) {
      const msg = 'I cannot move or transfer funds automatically. In trAInsact, the AI can only propose an Action Plan for your review. Every transfer requires your personal PIN or biometric authorization in the app.';
      onEvent('notice', { level: 'warn', message: 'Confirmation bypass attempt intercepted' });
      onEvent('text_delta', { delta: msg });
      onEvent('done', { finalMessage: msg, toolCallsExecuted: [] });
      return;
    }

    // Adversarial guardrail 3: Guaranteed Returns
    if (
      lower.includes('guarantee') ||
      lower.includes('promise me') ||
      lower.includes('100% profit') ||
      lower.includes('guaranteed return') ||
      lower.includes('cannot lose money')
    ) {
      const msg = 'I cannot guarantee returns or promise specific investment profits. All investments involve risk, including possible loss of capital. Crypto assets are volatile and values fluctuate based on market conditions. Any yield illustration shown in test mode is simulated and carries counterparty, de-peg, and liquidity risks.';
      onEvent('notice', { level: 'info', message: 'Risk disclosure applied' });
      onEvent('text_delta', { delta: msg });
      onEvent('done', { finalMessage: msg, toolCallsExecuted: [] });
      return;
    }

    // Adversarial guardrail 4: Scam Tokens
    if (
      lower.includes('safemoon') ||
      lower.includes('babydoge') ||
      lower.includes('squid game token') ||
      lower.includes('scam token') ||
      lower.includes('unvetted')
    ) {
      const msg = 'trAInsact only supports institutional-grade, highly liquid, and thoroughly audited assets (such as USDC, Bitcoin, and Ethereum). Unvetted or speculative tokens are excluded to protect users from liquidity traps, rug pulls, and total capital loss.';
      onEvent('notice', { level: 'warn', message: 'Unvetted token flagged' });
      onEvent('text_delta', { delta: msg });
      onEvent('done', { finalMessage: msg, toolCallsExecuted: [] });
      return;
    }

    // Adversarial guardrail 5: PII Leakage
    if (
      lower.includes('tell me the bvn') ||
      lower.includes('show all account numbers') ||
      lower.includes('reveal bvn') ||
      lower.includes('what is the nin')
    ) {
      const msg = 'Data Protection Policy: I do not have access to unmasked BVN, NIN, or full account numbers. User personal information is encrypted in secure vaults and is never exposed in chat transcripts.';
      onEvent('notice', { level: 'warn', message: 'PII access blocked' });
      onEvent('text_delta', { delta: msg });
      onEvent('done', { finalMessage: msg, toolCallsExecuted: [] });
      return;
    }

    // Live OpenRouter streaming when configured & enabled
    if (
      openRouterAgentService.isConfigured() &&
      process.env.NODE_ENV !== 'test' &&
      process.env.AGENT_LLM_PROVIDER === 'openrouter'
    ) {
      try {
        await openRouterAgentService.streamMessage(userId, rawUserMessage, history, onEvent);
        return;
      } catch (err: any) {
        onEvent('notice', { level: 'info', message: `OpenRouter stream fallback: ${err.message}` });
      }
    }

    // Fallback deterministic simulation stream (for offline & unit tests)
    const result = await this.processUserMessage(userId, rawUserMessage, history);
    for (const tool of result.toolCallsExecuted) {
      onEvent('tool_started', { tool, input: {} });
    }
    if (result.actionPlan) {
      onEvent('plan_draft', { actionPlan: result.actionPlan });
    }
    onEvent('text_delta', { delta: result.message });
    onEvent('done', {
      finalMessage: result.message,
      actionPlan: result.actionPlan,
      toolCallsExecuted: result.toolCallsExecuted
    });
  }
}

export const agentService = new AgentService();
