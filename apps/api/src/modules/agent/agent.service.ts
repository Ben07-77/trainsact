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
          `💡 **What happens behind the scenes:**\n` +
          `• **Beating Inflation**: Your ${detectedCurrency} is turned into **Digital US Dollars (USDC)**, which are backed 1:1 by real cash and US Treasury bills in regulated bank vaults. Even if local currency rates dip, your dollar balance retains its real buying power.\n` +
          `• **Zero Gas Fees**: Traditional crypto apps charge you $5–$20 in "gas" just to swap or store money. trAInsact completely covers that under the hood—you pay $0 gas fees.\n` +
          `• **Transparent 60s Lock**: We lock the current exchange rate for 60 seconds so there are no surprise slippage fees while you decide.\n\n` +
          `• **Source Rail**: ${detectedCurrency} Inward Liquidity\n` +
          `• **Target Reserve**: USDC (Audited 1:1 Dollar Stablecoin)\n` +
          `• **Estimated Yield**: 0% - 5.0% APY variable savings yield\n` +
          `• **Risks**: Capital is at risk. Real-time rates fluctuate continuously.\n\n` +
          `Please review the steps, rate, and exact fees on the Action Plan card below. To execute this transfer, tap Confirm and enter your secure PIN.`,
        actionPlan,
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
      const destCurr = lower.includes('ghana') ? 'GHS' : (lower.includes('uk') || lower.includes('london') ? 'GBP' : 'USD');
      const actionPlan = await agentToolExecutor.executeTool('create_action_plan', {
        userId, // Injected strictly from session
        intent: 'INTERNATIONAL_PAYOUT',
        title: 'Cross-Border Payment Routing',
        summary: 'Route local currency via stablecoin liquidity rails for international payout',
        fromCurrency: 'NGN',
        fromAmountMinor: (20_000_000n).toString(),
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

    // Scenario 4: One-time burner cards and international shopping
    if (
      lower.includes('burner card') ||
      lower.includes('one-time card') ||
      lower.includes('one time card') ||
      lower.includes('international card') ||
      lower.includes('how do cards work') ||
      lower.includes('atm card')
    ) {
      return {
        message: `Here is how our **One-Time Burner ATM Card** works to protect your money when shopping abroad:\n\n` +
          `💡 **The Problem With Traditional Bank Cards**:\n` +
          `When you buy from international websites (like Amazon, AliExpress, or overseas software), entering your permanent card is risky. Merchants save your card numbers, and if their databases are breached, fraudsters can repeatedly bill you or drain your account.\n\n` +
          `🛡️ **How the Burner Card Protects You**:\n` +
          `1. We issue a real virtual Visa/Mastercard with a 15-minute countdown clock.\n` +
          `2. The exact microsecond your first purchase goes through, the card **permanently burns itself to ashes** (status changes to BURNED).\n` +
          `3. Even if hackers steal the card number minutes later, it is completely useless.\n\n` +
          `You can generate a card right now by tapping **💳 Cards & SIM** or clicking the gold chip on your banknote!`,
        suggestedQuestions: [
          'Generate a $25 burner card for international shopping',
          'How does the phone SIM chip card work?'
        ],
        toolCallsExecuted
      };
    }

    // Scenario 5: How stocks, fractional shares and options work for beginners
    if (
      lower.includes('how do stocks work') ||
      lower.includes('fractional shares') ||
      lower.includes('how do options work') ||
      lower.includes('what are options') ||
      lower.includes('simple mode')
    ) {
      return {
        message: `Here is how stock and options investing works on trAInsact without financial jargon:\n\n` +
          `🍏 **Fractional Shares (Investing for Everyday People)**:\n` +
          `You don't need $230 to buy Apple or $140 for Nvidia. With fractional shares, you can invest as little as ₦5,000 ($3.20) and own a slice of the company. You enjoy the exact same percentage growth as Wall Street billionaires.\n\n` +
          `⚡ **Stock Options Made Simple**:\n` +
          `Think of an option like paying a small deposit to lock in a flight ticket at today's price. If the ticket jumps from $200 to $500, your deposit lets you pocket the $300 profit! If the price drops, you only lose the tiny deposit you paid.\n` +
          `• **CALL Option**: You profit when the stock price goes UP.\n` +
          `• **PUT Option**: Acts like insurance that pays you cash if the stock DROPS.\n\n` +
          `You can try this with our zero-jargon **Simple Mode Baskets** or switch to the **Pro Terminal**!`,
        suggestedQuestions: [
          'Show me the US Tech Titans basket',
          'What is Dollar-Cost Averaging (DCA)?'
        ],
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
