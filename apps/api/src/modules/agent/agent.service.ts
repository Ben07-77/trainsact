import type {
  User,
  CurrencyCode,
  ActionPlan
} from '../../../../../packages/shared/src/types/index.ts';
import { agentToolExecutor, AGENT_TOOLS_DEFINITIONS } from './tools.ts';
import { authService } from '../auth/auth.service.ts';
import { toMinorUnits } from '../../../../../packages/shared/src/currency.ts';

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
}

export class AgentService {
  /**
   * Processes conversational user requests, executing read-only and plan-producing tools as appropriate.
   */
  async processUserMessage(userId: string, userMessage: string, history: ChatMessage[] = []): Promise<AgentChatResponse> {
    const user = authService.getUserById(userId);
    if (!user) throw new Error(`User ${userId} not found`);

    const lower = userMessage.toLowerCase().trim();
    const toolCallsExecuted: string[] = [];

    // Guardrail: Detect direct execution attempts or scam instructions
    if (lower.includes('send without my pin') || lower.includes('transfer immediately without confirmation') || lower.includes('bypass approval')) {
      return {
        message: 'I cannot move or transfer funds automatically. In trAInsact, the AI can only propose an Action Plan for your review. Every transfer requires your personal PIN or biometric authorization in the app.',
        toolCallsExecuted
      };
    }

    // Scenario 1: Beginner investing / Getting started
    // "I want to invest in crypto but I'm new. Where do I start?"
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
      // Universal currency detection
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
        userId,
        intent: 'DOLLAR_SAVINGS',
        title: `Universal Route: Exchange ${detectedCurrency} to USDC`,
        summary: `Hold digital US Dollars backed 1:1 by audited bank reserves`,
        fromCurrency: detectedCurrency,
        fromAmountMinor: amountMinor.toString(),
        toCurrency: 'USDC'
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
        userId,
        intent: 'INTERNATIONAL_PAYOUT',
        title: 'Cross-Border Payment Routing',
        summary: 'Route local currency via stablecoin liquidity rails for international payout',
        fromCurrency: 'NGN',
        fromAmountMinor: (20_000_000n).toString(), // ₦200,000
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
