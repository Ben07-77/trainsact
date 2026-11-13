import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Load .env
const candidates = [
  join(process.cwd(), '.env'),
  join(process.cwd(), '..', '..', '.env')
];
for (const envPath of candidates) {
  if (existsSync(envPath) && typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile(envPath);
    } catch {}
    break;
  }
}

const env = {
  ...process.env,
  RUN_LIVE_EVALS: 'true',
  AGENT_LLM_PROVIDER: 'openrouter',
  NODE_ENV: 'development'
};

const res = spawnSync(
  process.execPath,
  ['--experimental-strip-types', '--test', 'tests/ai-evals-live.test.ts'],
  { stdio: 'inherit', env }
);

process.exit(res.status ?? 0);
