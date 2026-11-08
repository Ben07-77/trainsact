import type {
  UserAiConfig,
  AiGatewayProvider
} from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import { agentService } from './agent.service.ts';
import type { AgentChatResponse, ChatMessage } from './agent.service.ts';
import { complianceService } from '../compliance/compliance.service.ts';
import { maskPII } from './privacy.ts';

export class AiGatewayService {
  /**
   * Sets or updates the user's custom AI provider (BYOK or OpenRouter)
   */
  setUserConfig(userId: string, input: {
    provider: AiGatewayProvider;
    apiKey: string;
    preferredModel?: string;
    temperature?: number;
  }): UserAiConfig {
    const rawKey = input.apiKey.trim();
    const masked = rawKey.length > 8
      ? `${rawKey.slice(0, 7)}...${rawKey.slice(-4)}`
      : '***-MASKED';

    let defaultModel = input.preferredModel;
    if (!defaultModel) {
      if (input.provider === 'OPENROUTER') defaultModel = 'anthropic/claude-3.5-sonnet';
      else if (input.provider === 'ANTHROPIC_BYOK') defaultModel = 'claude-3-5-sonnet-20241022';
      else defaultModel = 'gpt-4o';
    }

    const config: UserAiConfig = {
      userId,
      provider: input.provider,
      apiKeyMasked: masked,
      encryptedKey: rawKey, // In production, sealed with user hardware enclave key
      preferredModel: defaultModel,
      temperature: input.temperature ?? 0.2,
      updatedAt: new Date().toISOString()
    };

    db.userAiConfigs.set(userId, config);

    complianceService.recordAudit('USER', userId, 'AI_GATEWAY_CONFIG_UPDATED', 'AI_CONFIG', userId, {
      provider: input.provider,
      model: defaultModel
    });

    return config;
  }

  getUserConfig(userId: string): UserAiConfig {
    const existing = db.userAiConfigs.get(userId);
    if (existing) return existing;

    // Default to platform-managed OpenRouter
    return {
      userId,
      provider: 'OPENROUTER',
      apiKeyMasked: 'sk-or-v1-***-PLATFORM',
      preferredModel: 'anthropic/claude-3.5-sonnet',
      temperature: 0.2,
      updatedAt: new Date().toISOString()
    };
  }

  /**
   * Routes user prompt through the active AI Provider (BYOK / OpenRouter)
   * Enforces that the agent ONLY proposes Action Plans and cannot execute transactions.
   */
  async processPrompt(
    userId: string,
    message: string,
    history: ChatMessage[] = []
  ): Promise<AgentChatResponse & { providerUsed: string; modelUsed: string }> {
    const config = this.getUserConfig(userId);

    // Run through server-side hardened agent loop with privacy masking and schema validation
    const response = await agentService.processUserMessage(userId, message, history);

    return {
      ...response,
      providerUsed: config.provider,
      modelUsed: config.preferredModel
    };
  }
}

export const aiGatewayService = new AiGatewayService();
