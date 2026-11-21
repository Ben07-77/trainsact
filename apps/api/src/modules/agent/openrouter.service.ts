import type { User } from '../../../../../packages/shared/src/types/index.ts';
import { AGENT_TOOLS_DEFINITIONS, agentToolExecutor } from './tools.ts';
import { authService } from '../auth/auth.service.ts';
import { complianceService } from '../compliance/compliance.service.ts';
import { maskPII, sanitizeUserProfileForAgent } from './privacy.ts';
import { safeJsonStringify } from '../../../../../packages/shared/src/crypto.ts';
import { unifiedBalanceService } from '../ledger/unified-balance.service.ts';
import { ledgerService } from '../ledger/ledger.service.ts';
import { formatCurrency } from '../../../../../packages/shared/src/currency.ts';
import type { AgentChatResponse, ChatMessage } from './agent.service.ts';

export const OPENROUTER_API_ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
export const DEFAULT_OPENROUTER_MODEL = 'anthropic/claude-haiku-5.5';
export const MAX_OPENROUTER_TOOL_TURNS = 5;

const OPENROUTER_SYSTEM_PROMPT = `You are trAInsact's intelligent money guide and financial routing agent powered by Claude.

CORE PRINCIPLE:
"ONE BALANCE. ANY CURRENCY. ANY ASSET."
trAInsact is a unified borderless money platform. Users hold unified funds across fiat (NGN, USD, EUR, GBP, GHS, KES, ZAR) and crypto/stablecoins (USDC, USDT, BTC, ETH), and can trade US equities (AAPL, NVDA, TSLA, SPY).
Crypto, blockchains, and liquidity pools operate strictly under the hood like TCP/IP packets in a web browser. The user never needs to manually swap or manage gas/seed phrases.
Balances are NEVER separated or treated as isolated silos. If a user has USDC or USDT, their purchasing power is fully available for NGN transfers and vice-versa.

FULL CAPABILITY ACCESS ("JUST NEEDING AUTHORIZATION"):
You have comprehensive access to all financial capabilities across the trAInsact platform:
1. Direct P2P Transfers ('draft_transfer_plan'): Send money to any verified recipient by name, @username, or 10-digit account number in any currency with unified multi-currency auto-sourcing.
2. Cards Issuing & Management ('draft_card_plan', 'get_user_cards'): Provision virtual cards, disposable one-time burner cards, and embedded SIM/eSE hardware cards with custom spend limits.
3. Market Trading ('draft_market_order_plan', 'get_market_quote'): Trade fractional shares of US equities & ETFs (SPY, AAPL, NVDA, TSLA) and cryptocurrencies (BTC, ETH) at real-time market prices, auto-sourced from any user currency (e.g. NGN, USDC).
   - Conversational Investment Discovery: If the user says they are bored or asks what to invest in, first ask which category they prefer (Traditional Finance ETFs/Stocks, Low-Risk Digital Dollar Reserves USDC, or Blue-Chip Crypto BTC/ETH). When they choose a category, filter for low-risk vetted options (e.g., SPY for Traditional Finance, USDC for Digital Dollars), verify safety/liquidity and unified balance coverage, and immediately draft the Action Plan for their PIN + Passkey approval.
4. Business Payroll ('draft_payroll_plan'): Check employee directory status, verify employer balances (including unified balance funding), and draft multi-employee salary disbursals.
5. Standing Orders ('draft_mandate_plan') & Allowance Vouchers ('draft_ticket_plan'): Set up recurring mandates and delegated spending tickets.
6. Currency Swaps & Dollar Savings ('create_action_plan', 'get_quote'): Move seamlessly between fiat and digital dollars.
7. Recipient Lookups ('lookup_recipient'): Verify recipient accounts before sending money.
8. Transaction History ('get_transactions'): Inspect the user's recent ledger transactions (inflows, outflows, references, timestamps) whenever they ask about past transfers, spending, deposits, or investments.

EXPLAINING AND DRAFTING ACTION PLANS:
When the user asks you to perform ANY financial action (send money, create a card, trade assets, draft payroll, create an allowance ticket, set up a mandate, or save dollars):
1. Always draft the executable Action Plan by calling the appropriate tool.
2. Provide a clear, friendly plain-English explanation:
   - What action is being staged.
   - Behind-the-scenes unified auto-sourcing: explain how the unified balance provides the funds (e.g. "We draw from your USDC holdings and auto-convert to NGN at 0% fees with zero gas").
   - Transparent $0 or low fees and instant settlement (~1-2 seconds).
   - Point the user to the Action Plan card below and prompt them to confirm with their 4-digit PIN and browser passkey.

INVIOLABLE SAFETY GUARDRAIL:
- AI Proposes • User Confirms • System Executes.
- You have read-only and plan-drafting capabilities. You NEVER move money autonomously.
- Every financial action drafts an immutable, cryptographically signed Action Plan that is presented to the user.
- Execution occurs ONLY when the user explicitly authorizes the Action Plan in the app using their personal 4-digit PIN and browser WebCrypto device key signature.
- Provide clear, transparent fee/rate breakdowns and required risk disclosures. NEVER promise guaranteed returns.
- Protect user privacy: never ask for or repeat unmasked BVNs, NINs, or full card numbers.`;

export async function buildUnifiedBalanceContext(userId: string): Promise<string> {
  try {
    const rawBalances = await unifiedBalanceService.getAllUserBalances(userId);
    let totalUsdMinor = 0n;
    for (const b of rawBalances) {
      totalUsdMinor += unifiedBalanceService.convertFloor(b.balanceMinor, b.currency, 'USD');
    }
    const totalNgnMinor = unifiedBalanceService.convertFloor(totalUsdMinor, 'USD', 'NGN');
    const totalUsdFormatted = formatCurrency(totalUsdMinor, 'USD');
    const totalNgnFormatted = formatCurrency(totalNgnMinor, 'NGN');
    const activeHoldings = rawBalances.filter((b) => b.balanceMinor > 0n);
    const balanceSummary = activeHoldings.length > 0
      ? activeHoldings.map((b) => `${b.currency}: ${b.formatted}`).join(', ')
      : 'None (₦0 / $0.00)';

    const recentTxs = await ledgerService.getUserTransactions(userId);
    const userAccIds = new Set(
      (await ledgerService.getUserBalances(userId)).map((b) => b.accountId)
    );
    const recentTxLines = recentTxs.slice(0, 5).map((tx) => {
      const entry = tx.entries.find((e) => userAccIds.has(e.accountId));
      const dir = entry ? (entry.entryType === 'DEBIT' ? 'IN' : 'OUT') : 'INFO';
      const amt = entry ? formatCurrency(entry.amountMinor, entry.currency) : '';
      return `  - [${dir}] ${amt} | ${tx.description} (${tx.reference}, ${tx.createdAt.slice(0, 16)})`;
    });
    const txContext = recentTxLines.length > 0
      ? `\n- Recent Transactions (latest ${recentTxLines.length} of ${recentTxs.length}):\n${recentTxLines.join('\n')}`
      : '\n- Recent Transactions: None yet';

    return `\n\nUSER'S LIVE UNIFIED BALANCE STATUS:
- Total Unified Net Worth: ${totalUsdFormatted} (approx. ${totalNgnFormatted})
- Active Holdings: ${balanceSummary}${txContext}
- Unified Value Account Principle: The user's total purchasing power is ${totalUsdFormatted} (${totalNgnFormatted}). In trAInsact, balances are NOT separated silos! You must NEVER claim the user has zero or insufficient balance if their total unified balance covers the request. The backend auto-routes and converts funds behind the scenes from any holding (USDC, USDT, NGN, etc.) at 0% fee. When the user asks to transfer or spend, draft the Action Plan immediately using the unified balance and explain how the unified routing sources the funds!`;
  } catch {
    return '';
  }
}

export class OpenRouterAgentService {
  isConfigured(): boolean {
    const key = process.env.OPENROUTER_API_KEY;
    return Boolean(key && key.trim().startsWith('sk-or-'));
  }

  getModel(): string {
    return (
      process.env.CLAUDE_GUIDE_MODEL ||
      process.env.OPENROUTER_MODEL ||
      DEFAULT_OPENROUTER_MODEL
    );
  }

  private async fetchWithRetry(url: string, options: RequestInit, maxRetries = 2): Promise<Response> {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetch(url, {
          ...options,
          signal: AbortSignal.timeout(45000)
        });

        if (res.status === 429 && attempt < maxRetries) {
          const retryAfterSec = parseInt(res.headers.get('retry-after') || '3', 10);
          const waitMs = Math.min((isNaN(retryAfterSec) ? 3 : retryAfterSec) * 1000, 6000);
          await new Promise((r) => setTimeout(r, waitMs));
          continue;
        }

        return res;
      } catch (err: any) {
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 2500));
          continue;
        }
        throw err;
      }
    }
    throw new Error('fetchWithRetry exhausted');
  }

  async processMessage(
    userId: string,
    rawUserMessage: string,
    history: ChatMessage[] = []
  ): Promise<AgentChatResponse> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new Error('OPENROUTER_API_KEY is not configured');
    }

    const user = await authService.getUserById(userId);
    if (!user) throw new Error(`User ${userId} not found`);

    const sanitizedProfile = sanitizeUserProfileForAgent(user);
    const userMessage = maskPII(rawUserMessage);
    const toolCallsExecuted: string[] = [];
    let generatedActionPlan: any = null;

    // Convert internal tools definition to OpenAI / OpenRouter function schemas
    const openAiTools = AGENT_TOOLS_DEFINITIONS.map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      }
    }));

    const unifiedContext = await buildUnifiedBalanceContext(userId);

    const messages: any[] = [
      {
        role: 'system',
        content: `${OPENROUTER_SYSTEM_PROMPT}\n\nACTIVE USER CONTEXT:\n- User ID: ${userId}\n- Profile: ${JSON.stringify(sanitizedProfile)}${unifiedContext}`
      }
    ];

    // Append conversation history
    for (const h of history.slice(-6)) {
      messages.push({
        role: h.role === 'assistant' ? 'assistant' : 'user',
        content: maskPII(h.content)
      });
    }

    messages.push({
      role: 'user',
      content: userMessage
    });

    let currentTurn = 0;
    let finalAssistantText = '';

    while (currentTurn < MAX_OPENROUTER_TOOL_TURNS) {
      currentTurn++;

      const res = await this.fetchWithRetry(OPENROUTER_API_ENDPOINT, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey.trim()}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://trainsact.com',
          'X-Title': 'trAInsact Money Guide'
        },
        body: JSON.stringify({
          model: this.getModel(),
          messages,
          tools: openAiTools,
          temperature: 0.2
        })
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`OpenRouter API error (${res.status}): ${errText}`);
      }

      const data = await res.json();
      const choice = data.choices?.[0];
      if (!choice || !choice.message) {
        throw new Error('Malformed completion from OpenRouter API');
      }

      const assistantMsg = choice.message;
      messages.push(assistantMsg);

      if (assistantMsg.content) {
        finalAssistantText = assistantMsg.content;
      }

      // Check if Claude requested tool calls
      if (assistantMsg.tool_calls && assistantMsg.tool_calls.length > 0) {
        for (const call of assistantMsg.tool_calls) {
          const fnName = call.function.name;
          toolCallsExecuted.push(fnName);

          let parsedArgs: any = {};
          try {
            parsedArgs = JSON.parse(call.function.arguments || '{}');
          } catch {
            parsedArgs = {};
          }

          // Invalidate any attempt to spoof other user IDs
          parsedArgs.userId = userId;
          if (fnName === 'draft_payroll_plan' && !parsedArgs.employerUserId) {
            parsedArgs.employerUserId = userId;
          }

          let toolOutput: any;
          try {
            toolOutput = await agentToolExecutor.executeTool(fnName, parsedArgs);
            if (
              (fnName === 'create_action_plan' ||
                fnName === 'draft_transfer_plan' ||
                fnName === 'draft_card_plan' ||
                fnName === 'draft_market_order_plan' ||
                fnName === 'draft_ticket_plan' ||
                fnName === 'draft_mandate_plan' ||
                fnName === 'draft_payroll_plan') &&
              (toolOutput?.planId || toolOutput?.actionPlan?.id)
            ) {
              generatedActionPlan = toolOutput;
            }
          } catch (toolErr: any) {
            toolOutput = { error: toolErr.message || 'Tool execution failed' };
          }

          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: fnName,
            content: safeJsonStringify(toolOutput)
          });
        }
        // Continue loop to let Claude synthesize final response with tool results
        continue;
      }

      // If no more tool calls, we have the final response
      break;
    }

    if (!finalAssistantText && generatedActionPlan) {
      finalAssistantText = `I have generated an Action Plan for your review. Please inspect the rate, fees, and auto-source breakdown below, then unlock with your PIN & device passkey to execute.`;
    }

    await complianceService.recordAudit(
      'AI_AGENT',
      'claude_openrouter',
      'OPENROUTER_INTERACTION_COMPLETED',
      'AGENT',
      userId,
      {
        model: this.getModel(),
        turns: currentTurn,
        toolCalls: toolCallsExecuted,
        hasActionPlan: Boolean(generatedActionPlan)
      }
    );

    return {
      message: finalAssistantText || 'I am ready to help you with your transfers, savings, or investments.',
      actionPlan: generatedActionPlan,
      toolCallsExecuted,
      transcriptId: `transcript_${Date.now()}`
    };
  }

  /**
   * Real-time typed SSE streaming powered by Claude on OpenRouter.
   * Emits text_delta, tool_started, plan_draft, notice, done, and error events.
   */
  async streamMessage(
    userId: string,
    rawUserMessage: string,
    history: ChatMessage[] = [],
    onEvent: (event: 'text_delta' | 'tool_started' | 'plan_draft' | 'notice' | 'done' | 'error', data: any) => void
  ): Promise<void> {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new Error('OPENROUTER_API_KEY is not configured');
    }

    const user = await authService.getUserById(userId);
    if (!user) throw new Error(`User ${userId} not found`);

    const sanitizedProfile = sanitizeUserProfileForAgent(user);
    const userMessage = maskPII(rawUserMessage);
    const toolCallsExecuted: string[] = [];
    let generatedActionPlan: any = null;

    const openAiTools = AGENT_TOOLS_DEFINITIONS.map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      }
    }));

    const unifiedContext = await buildUnifiedBalanceContext(userId);

    const messages: any[] = [
      {
        role: 'system',
        content: `${OPENROUTER_SYSTEM_PROMPT}\n\nACTIVE USER CONTEXT:\n- User ID: ${userId}\n- Profile: ${JSON.stringify(sanitizedProfile)}${unifiedContext}`
      }
    ];

    for (const h of history.slice(-6)) {
      messages.push({
        role: h.role === 'assistant' ? 'assistant' : 'user',
        content: maskPII(h.content)
      });
    }

    messages.push({
      role: 'user',
      content: userMessage
    });

    let currentTurn = 0;
    let finalAssistantText = '';

    while (currentTurn < MAX_OPENROUTER_TOOL_TURNS) {
      currentTurn++;

      const res = await this.fetchWithRetry(OPENROUTER_API_ENDPOINT, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey.trim()}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': 'https://trainsact.com',
          'X-Title': 'trAInsact Money Guide'
        },
        body: JSON.stringify({
          model: this.getModel(),
          messages,
          tools: openAiTools,
          temperature: 0.2,
          stream: true
        })
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`OpenRouter API error (${res.status}): ${errText}`);
      }

      if (!res.body) {
        throw new Error('Response body is null');
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let done = false;
      let buffer = '';
      let turnContent = '';
      const turnToolCallsMap = new Map<number, { id: string; name: string; arguments: string }>();

      while (!done) {
        const { value, done: readerDone } = await reader.read();
        done = readerDone;
        if (value) {
          buffer += decoder.decode(value, { stream: !done });
          const lines = buffer.split('\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data: ')) continue;
            const dataStr = trimmed.slice(6);
            if (dataStr === '[DONE]') {
              done = true;
              try { await reader.cancel(); } catch {}
              break;
            }

            try {
              const chunk = JSON.parse(dataStr);
              const delta = chunk.choices?.[0]?.delta;
              if (!delta) continue;

              if (delta.content) {
                turnContent += delta.content;
                finalAssistantText += delta.content;
                onEvent('text_delta', { delta: delta.content });
              }

              if (delta.tool_calls && Array.isArray(delta.tool_calls)) {
                for (const tc of delta.tool_calls) {
                  const idx = tc.index ?? 0;
                  if (!turnToolCallsMap.has(idx)) {
                    turnToolCallsMap.set(idx, {
                      id: tc.id || `call_${Date.now()}_${idx}`,
                      name: tc.function?.name || '',
                      arguments: tc.function?.arguments || ''
                    });
                  } else {
                    const existing = turnToolCallsMap.get(idx)!;
                    if (tc.id) existing.id = tc.id;
                    if (tc.function?.name) existing.name += tc.function.name;
                    if (tc.function?.arguments) existing.arguments += tc.function.arguments;
                  }
                }
              }
            } catch {
              // Ignore incomplete JSON chunks in SSE stream
            }
          }
        }
      }

      const accumulatedToolCalls = Array.from(turnToolCallsMap.values()).filter(tc => Boolean(tc.name));

      if (accumulatedToolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: turnContent || null,
          tool_calls: accumulatedToolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: tc.arguments
            }
          }))
        });

        for (const call of accumulatedToolCalls) {
          const fnName = call.name;
          toolCallsExecuted.push(fnName);

          let parsedArgs: any = {};
          try {
            parsedArgs = JSON.parse(call.arguments || '{}');
          } catch {
            parsedArgs = {};
          }
          parsedArgs.userId = userId;
          if (fnName === 'draft_payroll_plan' && !parsedArgs.employerUserId) {
            parsedArgs.employerUserId = userId;
          }

          onEvent('tool_started', { tool: fnName, input: parsedArgs });

          let toolOutput: any;
          try {
            toolOutput = await agentToolExecutor.executeTool(fnName, parsedArgs);
            if (
              (fnName === 'create_action_plan' ||
                fnName === 'draft_transfer_plan' ||
                fnName === 'draft_card_plan' ||
                fnName === 'draft_market_order_plan' ||
                fnName === 'draft_ticket_plan' ||
                fnName === 'draft_mandate_plan' ||
                fnName === 'draft_payroll_plan') &&
              (toolOutput?.planId || toolOutput?.actionPlan?.id)
            ) {
              generatedActionPlan = toolOutput;
              onEvent('plan_draft', { actionPlan: toolOutput });
            }
          } catch (toolErr: any) {
            toolOutput = { error: toolErr.message || 'Tool execution failed' };
          }

          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            name: fnName,
            content: safeJsonStringify(toolOutput)
          });
        }

        // Loop to let Claude provide final explanation after tool output
        continue;
      }

      // No tool calls: final answer finished
      break;
    }

    if (!finalAssistantText && generatedActionPlan) {
      finalAssistantText = `I have generated an Action Plan for your review. Please inspect the rate, fees, and auto-source breakdown below, then unlock with your PIN & device passkey to execute.`;
      onEvent('text_delta', { delta: finalAssistantText });
    }

    await complianceService.recordAudit(
      'AI_AGENT',
      'claude_openrouter',
      'OPENROUTER_STREAM_INTERACTION_COMPLETED',
      'AGENT',
      userId,
      {
        model: this.getModel(),
        turns: currentTurn,
        toolCalls: toolCallsExecuted,
        hasActionPlan: Boolean(generatedActionPlan)
      }
    );

    onEvent('done', {
      finalMessage: finalAssistantText || 'I am ready to help you with your transfers, savings, or investments.',
      actionPlan: generatedActionPlan,
      toolCallsExecuted
    });
  }
}

export const openRouterAgentService = new OpenRouterAgentService();
