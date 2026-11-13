import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Loads local .env file if present (never overrides explicitly exported env vars)
 */
export function loadLocalEnv(): void {
  const existingNodeEnv = process.env.NODE_ENV;
  const candidates = [
    join(process.cwd(), '.env'),
    join(process.cwd(), '..', '..', '.env')
  ];
  for (const envPath of candidates) {
    if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
      try {
        process.loadEnvFile(envPath);
        if (existingNodeEnv) {
          process.env.NODE_ENV = existingNodeEnv;
        }
      } catch {
        // Ignore malformed optional local .env
      }
      break;
    }
  }
}

export function isLabsEnabled(): boolean {
  return process.env.ENABLE_LABS === 'true';
}

export function isByokAiEnabled(): boolean {
  return process.env.ENABLE_BYOK_AI === 'true';
}

export function getActionPlanSecret(): string {
  const secret = process.env.ACTION_PLAN_SECRET;
  if (!secret || secret.trim().length < 16) {
    throw new Error(
      'SECURITY ERROR: ACTION_PLAN_SECRET environment variable must be set (min 16 characters, see .env.example). Hardcoded secrets are forbidden.'
    );
  }
  return secret;
}

export function getStepUpThresholdMinor(currency: string): bigint {
  if (currency === 'NGN') {
    const val = process.env.STEP_UP_THRESHOLD_NGN_MINOR;
    return val ? BigInt(val) : 50_000_000n; // ₦500,000 default
  }
  const val = process.env.STEP_UP_THRESHOLD_USD_MINOR;
  return val ? BigInt(val) : 35_000n; // $350 default
}

export function getFeatureFlagsSummary() {
  const hasOpenRouter = Boolean(process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.startsWith('sk-or-'));
  return {
    enableLabs: isLabsEnabled(),
    enableByokAi: isByokAiEnabled(),
    agentProvider: hasOpenRouter ? 'openrouter' : (process.env.AGENT_LLM_PROVIDER || 'deterministic'),
    agentModel: hasOpenRouter ? (process.env.CLAUDE_GUIDE_MODEL || 'anthropic/claude-sonnet-4.5') : 'deterministic-guide',
    isOpenRouterActive: hasOpenRouter,
    testMode: true
  };
}
