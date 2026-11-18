import { randomBytes } from 'node:crypto';
import { agentToolExecutor, AGENT_TOOLS_DEFINITIONS } from '../modules/agent/tools.ts';
import { complianceService } from '../modules/compliance/compliance.service.ts';

export interface McpOAuthToken {
  token: string;
  userId: string;
  clientId: string;
  scopes: string[]; // e.g. ['balances:read', 'plans:create', 'quotes:read', 'profile:read']
  expiresAt: number;
}

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: string | number;
  method: string;
  params?: Record<string, any>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number;
  result?: any;
  error?: {
    code: number;
    message: string;
    data?: any;
  };
}

const tokenStore = new Map<string, McpOAuthToken>();
const rateLimitCounters = new Map<string, { count: number; windowStart: number }>();
const MAX_REQUESTS_PER_MINUTE = 60;

export class McpServer {
  issueToken(userId: string, clientId: string, scopes: string[], durationSeconds = 3600): McpOAuthToken {
    const token = `mcp_tok_${randomBytes(24).toString('hex')}`;
    const oauthToken: McpOAuthToken = {
      token,
      userId,
      clientId,
      scopes,
      expiresAt: Date.now() + durationSeconds * 1000
    };
    tokenStore.set(token, oauthToken);
    return oauthToken;
  }

  validateToken(bearerToken?: string): McpOAuthToken | null {
    if (!bearerToken) return null;
    const tokenKey = bearerToken.replace(/^Bearer\s+/i, '').trim();
    const token = tokenStore.get(tokenKey);
    if (!token) return null;
    if (Date.now() > token.expiresAt) {
      tokenStore.delete(tokenKey);
      return null;
    }
    return token;
  }

  private checkRateLimit(clientKey: string): boolean {
    const now = Date.now();
    const windowMs = 60_000;
    const rec = rateLimitCounters.get(clientKey);
    if (!rec || now - rec.windowStart > windowMs) {
      rateLimitCounters.set(clientKey, { count: 1, windowStart: now });
      return true;
    }
    if (rec.count >= MAX_REQUESTS_PER_MINUTE) {
      return false;
    }
    rec.count++;
    return true;
  }

  async handleRequest(request: JsonRpcRequest, bearerToken?: string): Promise<JsonRpcResponse> {
    const id = request.id ?? null;

    if (request.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } };
    }

    if (request.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          serverInfo: {
            name: 'trainsact-mcp-server',
            version: '2.0.0'
          },
          capabilities: {
            tools: {
              listChanged: false
            }
          }
        }
      };
    }

    if (request.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: AGENT_TOOLS_DEFINITIONS.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters
          }))
        }
      };
    }

    if (request.method === 'tools/call') {
      const toolName = request.params?.name;
      const toolArguments = { ...(request.params?.arguments || {}) };

      const token = this.validateToken(bearerToken);
      if (!token) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32001, message: 'Unauthorized: Valid Bearer token required to invoke tools' }
        };
      }

      if (!this.checkRateLimit(`${token.clientId}:${token.userId}`)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32029, message: 'Rate limit exceeded: Too many MCP tool requests per minute' }
        };
      }

      // Strictly whitelist only read-only / plan-drafting tools
      const allowedNames = new Set(AGENT_TOOLS_DEFINITIONS.map((t) => t.name));
      if (!allowedNames.has(toolName) || toolName === 'confirm_plan' || toolName === 'execute_transfer' || toolName === 'transfer_funds') {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32005,
            message: 'Forbidden: Financial money movement and plan confirmation are strictly prohibited over MCP. Actions can only be confirmed inside the trAInsact mobile app.'
          }
        };
      }

      const requiredScope = this.getRequiredScopeForTool(toolName);
      if (!token.scopes.includes(requiredScope) && !token.scopes.includes('*')) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32003,
            message: `Forbidden: Token lacks required scope "${requiredScope}" to execute tool "${toolName}"`
          }
        };
      }

      // Security: Inject userId from authenticated OAuth token ONLY (never trust argument userId)
      toolArguments.userId = token.userId;

      await complianceService.recordAudit('USER', token.userId, 'MCP_TOOL_INVOKED', 'MCP_TOOL', toolName, {
        clientId: token.clientId,
        scopeUsed: requiredScope
      });

      try {
        const toolResult = await agentToolExecutor.executeTool(toolName, toolArguments);

        // If an Action Plan was drafted, wrap with mobile confirmation deepLink
        const planId = toolResult?.planId || toolResult?.actionPlan?.id;
        if (planId && (toolName === 'create_action_plan' || toolName.startsWith('draft_'))) {
          const deepLink = `trainsact://action-plans/${planId}`;
          return {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: `Action Plan created successfully. Plan ID: ${planId}. Status: PENDING_USER_CONFIRMATION.`
                }
              ],
              planId,
              planHash: toolResult.planHash,
              title: toolResult.title,
              fromAmountMinor: toolResult.fromAmountMinor,
              fromCurrency: toolResult.fromCurrency,
              toAmountEstimatedMinor: toolResult.toAmountEstimatedMinor,
              toCurrency: toolResult.toCurrency,
              deepLink,
              instructions: 'Confirmation must happen inside the trAInsact mobile app with user PIN and device biometric key. Third-party clients cannot confirm.',
              data: toolResult
            }
          };
        }

        // Strip PII fullName if returned in profile lookup over MCP
        if (toolName === 'get_user_profile' && toolResult && typeof toolResult === 'object') {
          delete toolResult.fullName;
        }

        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(toolResult, null, 2)
              }
            ],
            data: toolResult
          }
        };
      } catch (err: any) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32000, message: err.message || 'Tool execution failed' }
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method "${request.method}" not found` }
    };
  }

  private getRequiredScopeForTool(toolName: string): string {
    switch (toolName) {
      case 'get_balances':
      case 'get_user_cards':
      case 'get_user_wallets':
        return 'balances:read';
      case 'get_user_profile':
      case 'lookup_recipient':
        return 'profile:read';
      case 'list_options':
      case 'explain_risk':
        return 'options:read';
      case 'get_quote':
      case 'get_market_quote':
      case 'find_routes':
        return 'quotes:read';
      case 'create_action_plan':
      case 'draft_transfer_plan':
      case 'draft_card_plan':
      case 'draft_market_order_plan':
      case 'draft_ticket_plan':
      case 'draft_mandate_plan':
      case 'draft_payroll_plan':
        return 'plans:create';
      default:
        return 'tools:read';
    }
  }
}

export const mcpServer = new McpServer();
