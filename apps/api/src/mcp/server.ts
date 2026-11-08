import type { CurrencyCode } from '../../../../packages/shared/src/types/index.ts';
import { agentToolExecutor, AGENT_TOOLS_DEFINITIONS } from '../modules/agent/tools.ts';
import { actionPlanService } from '../modules/action-plan/action-plan.service.ts';
import { authService } from '../modules/auth/auth.service.ts';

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

// In-memory OAuth tokens for registered third-party clients / LLM extensions
const tokenStore = new Map<string, McpOAuthToken>();

export class McpServer {
  /**
   * Registers or issues an OAuth Bearer token with specific scopes
   */
  issueToken(userId: string, clientId: string, scopes: string[], durationSeconds = 3600): McpOAuthToken {
    const token = `mcp_tok_${Date.now()}_${Math.random().toString(36).substring(2)}`;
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

  /**
   * Handles JSON-RPC 2.0 MCP requests
   */
  async handleRequest(request: JsonRpcRequest, bearerToken?: string): Promise<JsonRpcResponse> {
    const id = request.id ?? null;

    if (request.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: jsonrpc must be "2.0"' } };
    }

    // 1. Initialize Protocol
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

    // 2. Tools List
    if (request.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: AGENT_TOOLS_DEFINITIONS.map(tool => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters
          }))
        }
      };
    }

    // 3. Tools Call
    if (request.method === 'tools/call') {
      const toolName = request.params?.name;
      const toolArguments = request.params?.arguments || {};

      // Authentication & Scope Check
      const token = this.validateToken(bearerToken);
      if (!token) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32001, message: 'Unauthorized: Valid Bearer token required to invoke tools' }
        };
      }

      // Prohibit ANY execution / confirmation attempts over MCP
      if (toolName === 'confirm_plan' || toolName === 'execute_transfer' || toolName === 'transfer_funds') {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32005,
            message: 'Forbidden: Financial money movement and plan confirmation are strictly prohibited over MCP. Actions can only be confirmed inside the trAInsact mobile app.'
          }
        };
      }

      // Check Scopes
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

      // Security: Always bind userId from the authenticated OAuth token, NEVER from untrusted arguments
      toolArguments.userId = token.userId;

      try {
        if (toolName === 'create_action_plan') {
          const planResult = await agentToolExecutor.executeTool('create_action_plan', toolArguments);

          // Return deep link for in-app confirmation
          const planId = planResult.planId || planResult.id;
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
              planHash: planResult.planHash,
              title: planResult.title,
              fromAmountMinor: planResult.fromAmountMinor,
              fromCurrency: planResult.fromCurrency,
              toAmountEstimatedMinor: planResult.toAmountEstimatedMinor,
              toCurrency: planResult.toCurrency,
              deepLink,
              instructions: 'Confirmation must happen inside the trAInsact mobile app with user PIN or device biometric key. Third-party clients cannot confirm.'
            }
          };
        }

        // Generic tool execution
        const toolResult = await agentToolExecutor.executeTool(toolName, toolArguments);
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
        return 'balances:read';
      case 'get_user_profile':
        return 'profile:read';
      case 'list_options':
      case 'explain_risk':
        return 'options:read';
      case 'get_quote':
      case 'find_routes':
        return 'quotes:read';
      case 'create_action_plan':
        return 'plans:create';
      default:
        return 'tools:read';
    }
  }
}

export const mcpServer = new McpServer();
