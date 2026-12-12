import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

// Local dev convenience only — CI sets AI_PROVIDER/AI_PROVIDER_KEY/etc. directly via
// GitHub Actions secrets and has no .env file, so this is a no-op there. Without this,
// `npm run test:unit` silently skips the live Copilot e2e smoke tests (they gate on
// AI_PROVIDER_KEY/GITHUB_COPILOT_TOKEN being present) unless the developer remembers to
// `source .env` in the exact same shell invocation first.
const envPath = join(process.cwd(), '.env');

if (existsSync(envPath)) {
  const lines = readFileSync(envPath, 'utf-8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim().replace(/^export\s+/, '');
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    // Never override a value already set in the real environment (CI, shell exports).
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}
