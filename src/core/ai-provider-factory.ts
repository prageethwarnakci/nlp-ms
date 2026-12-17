/**
 * AI Provider Factory
 *
 * Creates AI provider instances based on environment variables.
 * Uses a simple, universal configuration model:
 *
 *   AI_PROVIDER          — which provider (default: 'anthropic')
 *   AI_PROVIDER_KEY      — API key (universal; all non-Anthropic providers)
 *   AI_PROVIDER_BASE_URL — optional base URL override
 *   AI_MODEL             — optional model override
 *
 * When AI_PROVIDER is set it wins, whatever ANTHROPIC_API_KEY holds;
 * ANTHROPIC_API_KEY never selects a provider over it. With AI_PROVIDER unset
 * the provider is 'anthropic' (with or without ANTHROPIC_API_KEY). The key
 * is read as ANTHROPIC_API_KEY, then AI_PROVIDER_KEY, only for the three
 * Anthropic provider names. For other providers it is AI_PROVIDER_KEY first,
 * then that provider's legacy key (OPENAI_API_KEY, DEEPSEEK_API_KEY, etc.) as
 * a fallback for backward compatibility; 'host', 'amazon_bedrock' and
 * 'copilot' have their own key rules (see createFromEnv).
 * A base URL on openrouter.ai selects 'openrouter' before any of this.
 * See "AI provider selection" in docs/dev/dev-environment.md.
 */

import {
  AIProvider,
  AIProviderConfig
} from './ai-provider.interface';
import { VercelProvider } from './providers/vercel-provider';
import { HostProvider } from './providers/host-provider';
import { NoOpAIProvider } from './providers/noop-provider';
import { AI_SERVICE_ERROR_TEMPLATES } from './constants';
import { CURRENT_MODELS } from './model-config';

/**
 * Convenience function — create AI provider from environment.
 * (Module-level export for backward compat with existing callers.)
 */
export function createAIProvider(): AIProvider {
  return AIProviderFactory.createFromEnv();
}

// ---------------------------------------------------------------------------
// Legacy provider-specific API key env vars — kept for backward compat only.
// AI_PROVIDER_KEY is the canonical key for ALL non-Anthropic providers.
// ---------------------------------------------------------------------------
const LEGACY_PROVIDER_KEYS: Record<string, string[]> = {
  anthropic:        ['ANTHROPIC_API_KEY'],
  anthropic_opus:   ['ANTHROPIC_API_KEY'],
  anthropic_haiku:  ['ANTHROPIC_API_KEY'],
  openai:           ['OPENAI_API_KEY'],
  google:           ['GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_API_KEY'],
  google_flash:     ['GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_API_KEY'],
  kimi:             ['MOONSHOT_API_KEY'],
  kimi_thinking:    ['MOONSHOT_API_KEY'],
  xai:              ['XAI_API_KEY'],
  deepseek:         ['DEEPSEEK_API_KEY', 'ANTHROPIC_AUTH_TOKEN'],
};

function getLegacyKeys(provider: string): string[] {
  return LEGACY_PROVIDER_KEYS[provider] || [];
}

function firstLegacyKey(provider: string): string | undefined {
  for (const envVar of getLegacyKeys(provider)) {
    const value = process.env[envVar];
    if (value) return value;
  }
  return undefined;
}

function isAnthropicProvider(provider: string): boolean {
  return provider === 'anthropic' || provider === 'anthropic_opus' || provider === 'anthropic_haiku';
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------
export class AIProviderFactory {
  /**
   * Create an AI provider instance with explicit configuration.
   * Validation (unsupported provider, missing key) happens inside the provider itself.
   */
  static create(config: AIProviderConfig): AIProvider {
    if (config.provider === CURRENT_MODELS.host) {
      return new HostProvider();
    }

    if (!config.apiKey && !config.authToken) {
      throw new Error(AI_SERVICE_ERROR_TEMPLATES.API_KEY_REQUIRED(config.provider));
    }

    if (!config.provider) {
      throw new Error('Provider type must be specified');
    }

    // No hardcoded provider list — the provider itself validates support.
    return new VercelProvider(config);
  }

  /**
   * Create provider from environment variables.
   *
   * Provider priority:
   *   1. A base URL on openrouter.ai → 'openrouter'
   *   2. AI_PROVIDER, when set — it wins even when ANTHROPIC_API_KEY is set
   *   3. Otherwise 'anthropic' (ANTHROPIC_API_KEY alone is the zero-config
   *      quick start)
   *
   * API key: for the Anthropic names, ANTHROPIC_API_KEY then AI_PROVIDER_KEY;
   * for other providers AI_PROVIDER_KEY, then the provider's legacy key.
   */
  static createFromEnv(): AIProvider {
    // ── Parse CUSTOM_LLM_HEADERS ──────────────────────────────────────
    let customHeaders: Record<string, string> | undefined;
    const rawHeaders = process.env.CUSTOM_LLM_HEADERS;
    if (rawHeaders) {
      try {
        customHeaders = JSON.parse(rawHeaders) as Record<string, string>;
      } catch {
        process.stderr.write('WARNING: CUSTOM_LLM_HEADERS is not valid JSON, ignoring\n');
      }
    }

    // ── Base URL (CUSTOM_LLM_BASE_URL takes priority) ─────────────────
    const baseURL = process.env.CUSTOM_LLM_BASE_URL || process.env.AI_PROVIDER_BASE_URL || undefined;

    // ── OpenRouter detection ──────────────────────────────────────────
    const isOpenRouter = !!(baseURL && baseURL.includes('openrouter.ai'));

    // ── Determine effective provider type ─────────────────────────────
    // Pattern: explicit AI_PROVIDER always wins (even over ANTHROPIC_API_KEY's
    // presence) — so ANTHROPIC_API_KEY can be set in the same shell for an
    // unrelated tool (e.g. Claude Code pointed at a local Copilot proxy via
    // ANTHROPIC_BASE_URL) without silently hijacking this app's provider
    // selection. ANTHROPIC_API_KEY alone, with no AI_PROVIDER set, remains
    // the zero-config quick-start path and still resolves to anthropic.
    let providerType: string;
    if (isOpenRouter) {
      providerType = 'openrouter';
    } else if (process.env.AI_PROVIDER) {
      providerType = process.env.AI_PROVIDER;
    } else if (process.env.ANTHROPIC_API_KEY) {
      providerType = 'anthropic';
    } else {
      // Default to anthropic for backward compatibility
      providerType = 'anthropic';
    }

    // ── Resolve API key ───────────────────────────────────────────────
    let apiKey: string;

    if (providerType === 'amazon_bedrock') {
      apiKey = 'bedrock-uses-aws-credentials';
    } else if (providerType === 'copilot') {
      // PRD #587: AI_PROVIDER_KEY is canonical (same as every other provider) —
      // set it to a gho_*/ghu_* GitHub token. GITHUB_COPILOT_TOKEN is kept as a
      // fallback for existing deployments (e.g. the Helm chart still wires it),
      // followed by GH_TOKEN/GITHUB_TOKEN re-read live inside VercelProvider's
      // copilotFetch on every request. apiKey here is only an optional override
      // passed through to the resolver — never required, so it always resolves
      // to a non-empty value to avoid falling through to NoOpAIProvider.
      apiKey = process.env.AI_PROVIDER_KEY || process.env.GITHUB_COPILOT_TOKEN || 'copilot-resolves-at-fetch-time';
    } else if (providerType === CURRENT_MODELS.host) {
      return new HostProvider();
    } else if (isAnthropicProvider(providerType)) {
      apiKey = process.env.ANTHROPIC_API_KEY || process.env.AI_PROVIDER_KEY || '';
    } else if (providerType === 'custom' || providerType === 'openrouter') {
      // For custom/OpenRouter providers, use AI_PROVIDER_KEY (canonical)
      apiKey = process.env.AI_PROVIDER_KEY || '';
    } else {
      // AI_PROVIDER_KEY is canonical; legacy keys are last-resort fallback
      apiKey = process.env.AI_PROVIDER_KEY || firstLegacyKey(providerType) || '';
    }

    if (!apiKey) {
      process.stderr.write(
        'INFO: AI_PROVIDER_KEY not configured. ' +
        'AI features will be unavailable. ' +
        'Tools that don\'t require AI (prompts, project-setup) will still work.\n'
      );
      return new NoOpAIProvider();
    }

    // ── Extract Anthropic authToken from Authorization header ─────────
    let authToken: string | undefined;
    if (isAnthropicProvider(providerType) && customHeaders) {
      const authKey = Object.keys(customHeaders).find(k => k.toLowerCase() === 'authorization');
      if (authKey) {
        const authValue = customHeaders[authKey];
        if (authValue.startsWith('Bearer ')) {
          authToken = authValue.slice('Bearer '.length);
        }
        customHeaders = { ...customHeaders };
        delete customHeaders[authKey];
      }
    }

    // ── Model resolution ──────────────────────────────────────────────
    // Explicit AI_MODEL always wins — an anthropic-typed provider still may
    // point at a custom AI_PROVIDER_BASE_URL (e.g. an internal LiteLLM/Bedrock
    // gateway) whose model catalog uses different ids than the native
    // Anthropic API. Only fall back to the native claude-3-5-haiku default
    // for the zero-config quick-start path (no AI_MODEL set).
    let model: string | undefined;
    if (isAnthropicProvider(providerType)) {
      model = process.env.AI_MODEL || 'claude-3-5-haiku';
    } else {
      model = process.env.AI_MODEL;
      // Allow undefined model; provider-specific logic will handle defaults
    }

    const debugMode = process.env.DEBUG_NLP_MS === 'true';

    return this.create({
      provider: providerType,
      apiKey: authToken ? '' : apiKey,
      model,
      debugMode,
      baseURL,
      customHeaders,
      authToken,
    });
  }

  /**
   * Convenience — create AI provider from environment.
   */
  static createAIProvider(): AIProvider {
    return this.createFromEnv();
  }

  /** Check if a provider has an API key configured. */
  static isProviderAvailable(provider: string): boolean {
    if (provider === CURRENT_MODELS.host) return true;
    if (provider === 'amazon_bedrock') return true;
    if (isAnthropicProvider(provider)) {
      return !!(process.env.ANTHROPIC_API_KEY || process.env.AI_PROVIDER_KEY);
    }
    return !!(process.env.AI_PROVIDER_KEY || firstLegacyKey(provider));
  }
}
