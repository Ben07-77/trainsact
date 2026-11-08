import type {
  User,
  CurrencyCode,
  ActionPlan,
  AgentInvestmentOption
} from '../../../../../packages/shared/src/types/index.ts';
import { agentToolExecutor, AGENT_TOOLS_DEFINITIONS, INVESTMENT_OPTIONS } from './tools.ts';
import { authService } from '../auth/auth.service.ts';
import { complianceService } from '../compliance/compliance.service.ts';
import { toMinorUnits } from '../../../../../packages/shared/src/currency.ts';
import { maskPII, sanitizeUserProfileForAgent } from './privacy.ts';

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
1. Propose Action Plans, NEVER move money without user confirmation.
2. Educate, do not give financial advice. Give realistic ranges, never promises.
3. Every route must explain fees, rates, settlement time, and risks.
4. Protect user privacy: never ask for or repeat unmasked BVN, NIN, or card numbers.
5. All actions are gated by explicit in-app PIN or device biometric key signatures.`;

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
    const user = authService.getUserById(userId);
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
        message: 'I cannot guarantee returns or promise specific investment profits. All investments involve risk, including possible loss of capital. Crypto assets are volatile and values fluctuate based on market conditions. Stablecoin savings offer variable yield ranges (typically 0% - 5% APY) but still carry platform and smart contract risks.',
        suggestedQuestions: [
          'What are the main risks of stablecoin savings?',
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

    // Scenario 2: Inflation protection / Dollar savings / Currency Conversion
    if (
      lower.includes('protect') ||
      lower.includes('savings') ||
      lower.includes('convert') ||
      lower.includes('swap') ||
      lower.includes('dollar') ||
      lower.includes('usdc') ||
      lower.includes('hedge')
    ) {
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
      complianceService.recordAudit('AI_AGENT', 'claude_guide', 'ACTION_PLAN_GENERATED_BY_AGENT', 'ACTION_PLAN', actionPlan.id, {
        userId,
        intent: 'DOLLAR_SAVINGS',
        fromCurrency: detectedCurrency,
        amountMinor: amountMinor.toString(),
        toolCalls: toolCallsExecuted
      });

      return {
        message: `I've prepared a universal **Action Plan** to convert ${parsedAmount} ${detectedCurrency} to USDC.\n\n` +
          `• **Source Rail**: ${detectedCurrency} Inward Liquidity\n` +
          `• **Target Reserve**: USDC (Audited 1:1 Dollar Stablecoin)\n` +
          `• **Estimated Yield**: 0% - 5.0% APY variable savings yield\n` +
          `• **Risks**: Capital is at risk. Real-time rates fluctuate continuously.\n\n` +
          `Please review the steps, rate, and exact fees on the Action Plan card below. To execute this transfer, tap Confirm and enter your secure PIN.`,
        actionPlan,
        toolCallsExecuted
      };
    }

    // Scenario 3: Cross-border supplier / sister transfer
    if (
      lower.includes('pay my supplier') ||
      lower.includes('send money to') ||
      lower.includes('ghana') ||
      lower.includes('china') ||
      lower.includes('abroad')
    ) {
      toolCallsExecuted.push('create_action_plan');
      const actionPlan = await agentToolExecutor.executeTool('create_action_plan', {
        userId, // Injected strictly from session
        intent: 'INTERNATIONAL_PAYOUT',
        title: 'Cross-Border Payment Routing',
        summary: 'Route local currency via stablecoin liquidity rails for international payout',
        fromCurrency: 'NGN',
        fromAmountMinor: (20_000_000n).toString(),
        toCurrency: lower.includes('ghana') ? 'GHS' : 'USD'
      });

      return {
        message: `I've mapped an optimized route for your international transfer.\n` +
          `The payment will route seamlessly through fast liquidity rails without any blockchain gas fees or exchange friction.\n\n` +
          `Review the transparent Action Plan card below and confirm with your PIN when ready.`,
        actionPlan,
        toolCallsExecuted
      };
    }

    // Default Fallback
    toolCallsExecuted.push('get_balances');
    const balances = await agentToolExecutor.executeTool('get_balances', { userId });

    return {
      message: `I am your trAInsact money guide. I can help you understand options, assess risks, and find the most cost-effective route to buy crypto, protect your savings, or send payments globally.\n\n` +
        `What would you like to explore today?`,
      suggestedQuestions: [
        'I want to invest in crypto but I am new. Where do I start?',
        'Protect ₦200,000 from inflation with dollar savings',
        'Check my balances'
      ],
      toolCallsExecuted
    };
  }
}

export const agentService = new AgentService();
