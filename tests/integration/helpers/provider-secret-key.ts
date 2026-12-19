/**
 * Which entries of the nlp-ms-secrets Secret hold the AI key of the configured provider (GitHub issue #709).
 *
 * The integration runner (run-integration-tests.sh, test_secret_entries) writes the AI key as `ai-provider-key`,
 * `anthropic-api-key` from ANTHROPIC_API_KEY, and the embeddings key as `openai-api-key` (or
 * `custom-embeddings-api-key`). The chart gives the server the first two as AI_PROVIDER_KEY and ANTHROPIC_API_KEY, and
 * `openai-api-key` as OPENAI_API_KEY. The server reads them as AIProviderFactory.createFromEnv does
 * (src/core/ai-provider-factory.ts), and the runner accepts a run by the same rules (validate_environment):
 *  - an Anthropic provider (anthropic, anthropic_opus, anthropic_haiku, or AI_PROVIDER unset): ANTHROPIC_API_KEY,
 *    then AI_PROVIDER_KEY;
 *  - openai: AI_PROVIDER_KEY, then OPENAI_API_KEY (the legacy key, which is also the embeddings key);
 *  - every other provider (copilot, deepseek, custom, host, amazon_bedrock, ...): AI_PROVIDER_KEY only. host and
 *    amazon_bedrock ignore it on the server, but the runner requires it for them, so the Secret holds it;
 *  - an openrouter.ai AI_PROVIDER_BASE_URL makes the server use openrouter, whatever AI_PROVIDER says.
 * tests/unit/ci/provider-secret-key.test.ts runs these rules against the Secret the runner writes, case by case
 * through the table that pins validate_environment, so the two cannot drift apart unseen.
 *
 * Pure: it reads no cluster and no environment of its own, so it is unit-tested. An entry counts only with a value:
 * a base64 value is empty exactly when the decoded one is, so `ai-provider-key=` (what the runner writes for a
 * provider that has no key) is not a key.
 */

const ANTHROPIC_PROVIDERS = ['anthropic', 'anthropic_opus', 'anthropic_haiku'];

/** The two settings that select the provider, as the runner exports them to the test process. */
export interface ProviderEnv {
  AI_PROVIDER?: string;
  AI_PROVIDER_BASE_URL?: string;
}

export interface ProviderKeyCheck {
  /** The provider the server uses for these settings. */
  provider: string;
  /** The Secret entries the server reads for it, in the order it reads them. */
  acceptedKeys: string[];
  /** Those of them that hold a value. The check passes when this is not empty. */
  presentKeys: string[];
}

/** The provider the server uses: an openrouter.ai base URL wins, else AI_PROVIDER, else anthropic. */
function effectiveProvider(env: ProviderEnv): string {
  if ((env.AI_PROVIDER_BASE_URL ?? '').includes('openrouter.ai')) return 'openrouter';
  return env.AI_PROVIDER || 'anthropic';
}

/** The Secret entries the server reads the AI key from for the provider these settings select, in reading order. */
export function providerSecretKeys(env: ProviderEnv): string[] {
  const provider = effectiveProvider(env);
  if (ANTHROPIC_PROVIDERS.includes(provider)) return ['anthropic-api-key', 'ai-provider-key'];
  if (provider === 'openai') return ['ai-provider-key', 'openai-api-key'];
  return ['ai-provider-key'];
}

/**
 * Which entries of `secretData` (the `.data` of the Secret, base64 values) hold the key the server reads for the
 * provider `env` selects. Names only: a value is never returned, so a failure message cannot print a key.
 */
export function checkProviderSecretKey(
  secretData: Record<string, unknown> | null | undefined,
  env: ProviderEnv
): ProviderKeyCheck {
  const acceptedKeys = providerSecretKeys(env);
  const presentKeys = acceptedKeys.filter((name) => {
    const value = secretData?.[name];
    return typeof value === 'string' && value.length > 0;
  });
  return { provider: effectiveProvider(env), acceptedKeys, presentKeys };
}
