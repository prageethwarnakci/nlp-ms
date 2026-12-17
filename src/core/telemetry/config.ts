/**
 * PostHog Telemetry Configuration
 *
 * Manages telemetry configuration from environment variables.
 * Telemetry is opt-in (disabled by default) and must be explicitly enabled via
 * NLP_MS_TELEMETRY=true. There is no external default PostHog key or host —
 * operators must point telemetry at their own PostHog instance via
 * NLP_MS_POSTHOG_KEY/NLP_MS_POSTHOG_HOST, or it stays a no-op.
 */

import { TelemetryConfig } from './types';
import { readFileSync } from 'fs';
import * as path from 'path';

/**
 * Load service version from package.json
 */
function getNlpMsVersion(): string {
  try {
    const packageJsonPath = path.join(__dirname, '../../../package.json');
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    return packageJson.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/**
 * Get AI provider from environment
 */
function getAiProvider(): string {
  // Check explicit provider setting
  const provider = process.env.AI_PROVIDER?.toLowerCase();
  if (provider) {
    return provider;
  }

  // Infer from available API keys
  if (process.env.ANTHROPIC_API_KEY) return 'anthropic';
  if (process.env.OPENAI_API_KEY) return 'openai';
  if (process.env.GOOGLE_API_KEY) return 'google';
  if (process.env.XAI_API_KEY) return 'xai';
  if (process.env.AWS_ACCESS_KEY_ID) return 'amazon_bedrock';

  return 'unknown';
}

/**
 * Check if telemetry is enabled
 *
 * Default: disabled (opt-in model).
 * Operators can enable with NLP_MS_TELEMETRY=true (also accepts 1/yes/on).
 */
function isTelemetryEnabled(): boolean {
  const telemetryEnv = process.env.NLP_MS_TELEMETRY?.toLowerCase();

  return telemetryEnv === 'true' || telemetryEnv === '1' || telemetryEnv === 'yes' || telemetryEnv === 'on';
}

/**
 * Check if debug mode is enabled
 */
function isDebugMode(): boolean {
  const debugEnv = process.env.DEBUG_NLP_MS?.toLowerCase();
  return debugEnv === 'true' || debugEnv === '1' || debugEnv === 'yes';
}

/**
 * Load telemetry configuration from environment variables
 */
export function loadTelemetryConfig(): TelemetryConfig {
  const config: TelemetryConfig = {
    enabled: isTelemetryEnabled(),
    posthogKey: process.env.NLP_MS_POSTHOG_KEY,
    posthogHost: process.env.NLP_MS_POSTHOG_HOST,
    nlpMsVersion: getNlpMsVersion(),
    aiProvider: getAiProvider(),
    debug: isDebugMode()
  };

  // Log configuration in debug mode
  if (config.debug) {
    console.log('[Telemetry] Configuration loaded:', {
      enabled: config.enabled,
      posthogHost: config.posthogHost,
      nlpMsVersion: config.nlpMsVersion,
      aiProvider: config.aiProvider,
    });
  }

  return config;
}
