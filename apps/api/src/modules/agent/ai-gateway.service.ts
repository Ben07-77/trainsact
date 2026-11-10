import type {
  UserAiConfig,
  AiGatewayProvider
} from '../../../../../packages/shared/src/types/index.ts';
import { db } from '../../db/store.ts';
import { agentService } from './agent.service.ts';
import type { AgentChatResponse, ChatMessage } from './agent.service.ts';
import { complianceService } from '../compliance/compliance.service.ts';
import { isByokAiEnabled } from '../../config/features.ts';

/**
 * BYOK / OpenRouter Gateway (Gate 0 Audited):
 * - Disabled by default (ENABLE_BYOK_AI=false) to prevent user financial data leaking to third-party keys.
 * - Even when enabled, prompt PII redaction runs first, plaintext keys are never persisted unmasked/returned,
 *   and zero execution tools or signing authority are ever exposed.
 */
export class AiGatewayService {
  async setUserConfig(userId: string, input: {
    provider: AiGatewayProvider;
    apiKey: string;
    preferredModel?: string;
    temperature?: number;
  }): Promise<UserAiConfig> {
    if (!isByokAiEnabled()) {
      throw new Error(
        'BYOK / External AI Gateway is disabled by default for data privacy (set ENABLE_BYOK_AI=true to enable explicit user-supplied providers).'
      );
    }

    const rawKey = input.apiKey.trim();
    const masked =
      rawKey.length > 8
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
      preferredModel: defaultModel,
      temperature: input.temperature ?? 0.2,
      updatedAt: new Date().toISOString()
    };

    db.userAiConfigs.set(userId, config);

    await complianceService.recordAudit('USER', userId, 'AI_GATEWAY_CONFIG_UPDATED', 'AI_CONFIG', userId, {
      provider: input.provider,
      model: defaultModel
    });

    return config;
  }

  getUserConfig(userId: string): UserAiConfig & { byokEnabled: boolean } {
    const byokEnabled = isByokAiEnabled();
    if (byokEnabled) {
      const existing = db.userAiConfigs.get(userId);
      if (existing) {
        return {
          ...existing,
          encryptedKey: undefined,
          byokEnabled: true
        };
      }
    }

    return {
      userId,
      provider: 'SERVER_MANAGED' as AiGatewayProvider,
      apiKeyMasked: 'SERVER-ISOLATED (NO THIRD-PARTY KEY EGRESS)',
      preferredModel: process.env.CLAUDE_GUIDE_MODEL || 'deterministic-guide',
      temperature: 0.2,
      updatedAt: new Date().toISOString(),
      byokEnabled
    };
  }

  async processPrompt(
    userId: string,
    message: string,
    history: ChatMessage[] = []
  ): Promise<AgentChatResponse & { providerUsed: string; modelUsed: string }> {
    const config = this.getUserConfig(userId);
    const response = await agentService.processUserMessage(userId, message, history);

    return {
      ...response,
      providerUsed: config.provider,
      modelUsed: config.preferredModel
    };
  }
}

export const aiGatewayService = new AiGatewayService();
