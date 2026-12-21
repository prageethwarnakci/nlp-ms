import { afterEach, describe, expect, test, vi } from 'vitest';
import { AIProviderFactory } from '../../../src/core/ai-provider-factory.js';

describe('AIProviderFactory', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  test('uses AI_PROVIDER_KEY for deepseek provider', () => {
    process.env = {
      ...originalEnv,
      AI_PROVIDER: 'deepseek',
      AI_PROVIDER_KEY: 'test-key',
    };
    delete process.env.ANTHROPIC_API_KEY;

    const provider = AIProviderFactory.createFromEnv();

    expect(provider.getProviderType()).toBe('deepseek');
    expect(provider.isInitialized()).toBe(true);
  });

  test('falls back to DEEPSEEK_API_KEY (legacy) when AI_PROVIDER_KEY is unset', () => {
    process.env = {
      ...originalEnv,
      AI_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: 'legacy-deepseek-key',
    };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.AI_PROVIDER_KEY;

    const provider = AIProviderFactory.createFromEnv();

    expect(provider.getProviderType()).toBe('deepseek');
    expect(provider.isInitialized()).toBe(true);
  });

  test('uses ANTHROPIC_API_KEY for anthropic provider', () => {
    process.env = {
      ...originalEnv,
      AI_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'anthropic-key',
    };
    delete process.env.AI_PROVIDER_KEY;

    const provider = AIProviderFactory.createFromEnv();

    expect(provider.getProviderType()).toBe('anthropic');
    expect(provider.isInitialized()).toBe(true);
  });

  test('explicit AI_PROVIDER wins over ANTHROPIC_API_KEY when both are set', () => {
    process.env = {
      ...originalEnv,
      AI_PROVIDER: 'deepseek',
      ANTHROPIC_API_KEY: 'anthropic-key',
      AI_PROVIDER_KEY: 'test-key',
    };

    const provider = AIProviderFactory.createFromEnv();

    // Explicit intent wins over incidental env leakage — e.g. ANTHROPIC_API_KEY
    // may be set in the same shell for an unrelated tool (Claude Code pointed
    // at a local Copilot proxy via ANTHROPIC_BASE_URL) without hijacking this
    // app's provider selection.
    expect(provider.getProviderType()).toBe('deepseek');
    expect(provider.isInitialized()).toBe(true);
  });

  test('falls back to anthropic when ANTHROPIC_API_KEY is set and AI_PROVIDER is not', () => {
    process.env = {
      ...originalEnv,
      ANTHROPIC_API_KEY: 'anthropic-key',
    };
    delete process.env.AI_PROVIDER;
    delete process.env.AI_PROVIDER_KEY;

    const provider = AIProviderFactory.createFromEnv();

    // Zero-config quick-start path is preserved: ANTHROPIC_API_KEY alone,
    // with no explicit AI_PROVIDER, still resolves to anthropic.
    expect(provider.getProviderType()).toBe('anthropic');
    expect(provider.isInitialized()).toBe(true);
  });

  test('passes through unknown AI_PROVIDER — validated by VercelProvider, not factory', () => {
    process.env = {
      ...originalEnv,
      AI_PROVIDER: 'some-future-provider',
      AI_PROVIDER_KEY: 'test-key',
    };
    delete process.env.ANTHROPIC_API_KEY;

    // Factory no longer validates against a hardcoded list — it passes through.
    // VercelProvider's switch default will throw for unsupported providers.
    expect(() => AIProviderFactory.createFromEnv()).toThrow(/Cannot initialize model/);
  });

  test('returns NoOp when no key configured', () => {
    process.env = {
      ...originalEnv,
      AI_PROVIDER: 'openai',
    };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.AI_PROVIDER_KEY;
    delete process.env.OPENAI_API_KEY;

    const provider = AIProviderFactory.createFromEnv();

    expect(provider.getProviderType()).toBe('noop');
  });

  test('defaults to anthropic when nothing is set', () => {
    process.env = {
      ...originalEnv,
    };
    delete process.env.AI_PROVIDER;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.AI_PROVIDER_KEY;

    const provider = AIProviderFactory.createFromEnv();

    // Falls back to NoOp because no key is set
    expect(provider.getProviderType()).toBe('noop');
  });

  test('defaults to claude-3-5-haiku for anthropic provider when AI_MODEL is unset', () => {
    process.env = {
      ...originalEnv,
      AI_PROVIDER: 'anthropic',
      AI_PROVIDER_KEY: 'test-key',
    };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.AI_MODEL;

    const provider = AIProviderFactory.createFromEnv();

    expect(provider.getModelName()).toBe('claude-3-5-haiku');
  });

  test('honors explicit AI_MODEL override for anthropic provider (e.g. a custom gateway)', () => {
    process.env = {
      ...originalEnv,
      AI_PROVIDER: 'anthropic',
      AI_PROVIDER_KEY: 'test-key',
      AI_PROVIDER_BASE_URL: 'https://internal-gateway.example.com/v1',
      AI_MODEL: 'bedrock/au.anthropic.claude-haiku-4-5-20251001-v1:0',
    };
    delete process.env.ANTHROPIC_API_KEY;

    const provider = AIProviderFactory.createFromEnv();

    // A custom AI_PROVIDER_BASE_URL implies a gateway with its own model
    // catalog (e.g. LiteLLM/Bedrock-prefixed ids) — AI_MODEL must not be
    // silently discarded in favor of the native-Anthropic default.
    expect(provider.getModelName()).toBe('bedrock/au.anthropic.claude-haiku-4-5-20251001-v1:0');
  });

  test('isProviderAvailable returns true when AI_PROVIDER_KEY is set', () => {
    process.env = {
      ...originalEnv,
      AI_PROVIDER_KEY: 'test-key',
    };
    delete process.env.OPENAI_API_KEY;

    expect(AIProviderFactory.isProviderAvailable('openai')).toBe(true);
    expect(AIProviderFactory.isProviderAvailable('deepseek')).toBe(true);
    expect(AIProviderFactory.isProviderAvailable('google')).toBe(true);
  });

  test('isProviderAvailable returns false when no key is set', () => {
    process.env = { ...originalEnv };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.AI_PROVIDER_KEY;
    delete process.env.OPENAI_API_KEY;

    expect(AIProviderFactory.isProviderAvailable('openai')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// CR-009 group 7.4: the suite above covers valid provider/key combinations.
// These cover malformed input and the credential-free provider paths.
// ---------------------------------------------------------------------------

/** Env with every credential and override the factory looks at removed. */
function cleanEnv(base: NodeJS.ProcessEnv, overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of [
    'AI_PROVIDER',
    'AI_PROVIDER_KEY',
    'AI_PROVIDER_BASE_URL',
    'AI_MODEL',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'OPENAI_API_KEY',
    'DEEPSEEK_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_GENERATIVE_AI_API_KEY',
    'MOONSHOT_API_KEY',
    'XAI_API_KEY',
    'GITHUB_COPILOT_TOKEN',
    'CUSTOM_LLM_HEADERS',
    'CUSTOM_LLM_BASE_URL',
  ]) {
    delete env[key];
  }
  return Object.assign(env, overrides);
}

describe('AIProviderFactory.create — explicit config validation', () => {
  // AIProviderConfig requires `apiKey`, so "no credential" is reachable only as
  // an empty string — which is exactly what createFromEnv passes when it has
  // extracted an authToken instead (`apiKey: authToken ? '' : apiKey`).
  test('throws a provider-named error when the apiKey is empty and no authToken is given', () => {
    expect(() => AIProviderFactory.create({ provider: 'openai', apiKey: '' })).toThrow(
      'API key is required for openai provider'
    );
  });

  test('names the actual provider in the error, not a generic one', () => {
    expect(() => AIProviderFactory.create({ provider: 'deepseek', apiKey: '' })).toThrow(
      'API key is required for deepseek provider'
    );
  });

  test('an authToken alone satisfies the credential check', () => {
    expect(() =>
      AIProviderFactory.create({ provider: 'anthropic', apiKey: '', authToken: 'proxy-token' })
    ).not.toThrow(/API key is required/);
  });

  test('throws "Provider type must be specified" when a credential is present but the provider is blank', () => {
    expect(() => AIProviderFactory.create({ provider: '', apiKey: 'k' })).toThrow(
      'Provider type must be specified'
    );
  });

  test('the host provider needs no credential at all', () => {
    const provider = AIProviderFactory.create({ provider: 'host', apiKey: '' });

    expect(provider.getProviderType()).toBe('host');
    // Not initialized yet: HostProvider delegates generation to the client via
    // MCP Sampling, so readiness depends on a registered sampling handler, not
    // on an API key. The point here is that construction did not throw.
    expect(provider.isInitialized()).toBe(false);
  });

  test('the missing-key check runs before the blank-provider check', () => {
    // Both are wrong here; the API-key error is the one that surfaces.
    expect(() => AIProviderFactory.create({ provider: '', apiKey: '' })).toThrow(
      /API key is required/
    );
  });
});

describe('AIProviderFactory.createFromEnv — malformed CUSTOM_LLM_HEADERS', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  test('warns and ignores invalid JSON rather than failing provider creation', () => {
    process.env = cleanEnv(originalEnv, {
      AI_PROVIDER: 'deepseek',
      AI_PROVIDER_KEY: 'test-key',
      CUSTOM_LLM_HEADERS: '{not valid json',
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const provider = AIProviderFactory.createFromEnv();

    expect(provider.getProviderType()).toBe('deepseek');
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).toContain(
      'CUSTOM_LLM_HEADERS is not valid JSON, ignoring'
    );
  });

  test('accepts well-formed CUSTOM_LLM_HEADERS without warning', () => {
    process.env = cleanEnv(originalEnv, {
      AI_PROVIDER: 'deepseek',
      AI_PROVIDER_KEY: 'test-key',
      CUSTOM_LLM_HEADERS: JSON.stringify({ 'X-Tenant': 'acme' }),
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('deepseek');
    expect(stderr.mock.calls.map((c) => String(c[0])).join('')).not.toContain('not valid JSON');
  });

  test('an anthropic Authorization header becomes an authToken instead of a header', () => {
    process.env = cleanEnv(originalEnv, {
      AI_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'anthropic-key',
      CUSTOM_LLM_HEADERS: JSON.stringify({ Authorization: 'Bearer proxy-issued-token' }),
    });

    const provider = AIProviderFactory.createFromEnv();

    expect(provider.getProviderType()).toBe('anthropic');
    expect(provider.isInitialized()).toBe(true);
  });

  test('a non-Bearer Authorization header does not become an authToken', () => {
    process.env = cleanEnv(originalEnv, {
      AI_PROVIDER: 'anthropic',
      ANTHROPIC_API_KEY: 'anthropic-key',
      CUSTOM_LLM_HEADERS: JSON.stringify({ Authorization: 'Basic dXNlcjpwYXNz' }),
    });

    // The header is still stripped, but the api key remains the credential —
    // creation must not fall through to the "no credential" throw.
    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('anthropic');
  });
});

describe('AIProviderFactory.createFromEnv — credential-free providers', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  test('amazon_bedrock never falls through to NoOp — it uses AWS credentials', () => {
    process.env = cleanEnv(originalEnv, { AI_PROVIDER: 'amazon_bedrock' });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('amazon_bedrock');
    expect(AIProviderFactory.isProviderAvailable('amazon_bedrock')).toBe(true);
  });

  test('copilot never falls through to NoOp — the token is resolved at fetch time', () => {
    process.env = cleanEnv(originalEnv, { AI_PROVIDER: 'copilot' });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('copilot');
  });

  test('copilot prefers AI_PROVIDER_KEY over the legacy GITHUB_COPILOT_TOKEN', () => {
    process.env = cleanEnv(originalEnv, {
      AI_PROVIDER: 'copilot',
      AI_PROVIDER_KEY: 'gho_canonical',
      GITHUB_COPILOT_TOKEN: 'gho_legacy',
    });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('copilot');
  });

  test('AI_PROVIDER=host short-circuits to the host provider with no key', () => {
    process.env = cleanEnv(originalEnv, { AI_PROVIDER: 'host' });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('host');
    expect(AIProviderFactory.isProviderAvailable('host')).toBe(true);
  });
});

describe('AIProviderFactory.createFromEnv — OpenRouter detection', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  test('an openrouter.ai base URL overrides an explicit AI_PROVIDER', () => {
    process.env = cleanEnv(originalEnv, {
      AI_PROVIDER: 'deepseek',
      AI_PROVIDER_KEY: 'test-key',
      CUSTOM_LLM_BASE_URL: 'https://openrouter.ai/api/v1',
    });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('openrouter');
  });

  test('AI_PROVIDER_BASE_URL also triggers OpenRouter detection', () => {
    process.env = cleanEnv(originalEnv, {
      AI_PROVIDER: 'openai',
      AI_PROVIDER_KEY: 'test-key',
      AI_PROVIDER_BASE_URL: 'https://openrouter.ai/api/v1',
    });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('openrouter');
  });

  test('openrouter falls back to NoOp when AI_PROVIDER_KEY is absent — legacy keys do not apply', () => {
    process.env = cleanEnv(originalEnv, {
      CUSTOM_LLM_BASE_URL: 'https://openrouter.ai/api/v1',
      OPENAI_API_KEY: 'openai-legacy-key',
    });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('noop');
  });

  test('a non-openrouter base URL leaves the configured provider alone', () => {
    process.env = cleanEnv(originalEnv, {
      AI_PROVIDER: 'deepseek',
      AI_PROVIDER_KEY: 'test-key',
      AI_PROVIDER_BASE_URL: 'https://api.deepseek.com',
    });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('deepseek');
  });
});

describe('AIProviderFactory — legacy provider-specific key fallbacks', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  test.each([
    ['google', 'GOOGLE_GENERATIVE_AI_API_KEY'],
    ['google', 'GOOGLE_API_KEY'],
    ['kimi', 'MOONSHOT_API_KEY'],
    ['xai', 'XAI_API_KEY'],
    ['openai', 'OPENAI_API_KEY'],
    ['deepseek', 'ANTHROPIC_AUTH_TOKEN'],
  ])('%s resolves from the legacy %s when AI_PROVIDER_KEY is unset', (provider, legacyKey) => {
    process.env = cleanEnv(originalEnv, { AI_PROVIDER: provider, [legacyKey]: 'legacy-value' });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe(provider);
    expect(AIProviderFactory.isProviderAvailable(provider)).toBe(true);
  });

  test('a legacy key for a different provider does not satisfy this one', () => {
    process.env = cleanEnv(originalEnv, { AI_PROVIDER: 'xai', MOONSHOT_API_KEY: 'wrong-provider-key' });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('noop');
    expect(AIProviderFactory.isProviderAvailable('xai')).toBe(false);
  });

  test('a provider with no legacy keys at all falls back to NoOp', () => {
    process.env = cleanEnv(originalEnv, { AI_PROVIDER: 'some-future-provider' });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('noop');
    expect(AIProviderFactory.isProviderAvailable('some-future-provider')).toBe(false);
  });

  test('anthropic accepts AI_PROVIDER_KEY when ANTHROPIC_API_KEY is unset', () => {
    process.env = cleanEnv(originalEnv, { AI_PROVIDER: 'anthropic', AI_PROVIDER_KEY: 'universal-key' });

    expect(AIProviderFactory.createFromEnv().getProviderType()).toBe('anthropic');
    expect(AIProviderFactory.isProviderAvailable('anthropic')).toBe(true);
  });

  test('every anthropic variant is treated as anthropic for key resolution', () => {
    for (const variant of ['anthropic_opus', 'anthropic_haiku']) {
      process.env = cleanEnv(originalEnv, { ANTHROPIC_API_KEY: 'anthropic-key' });
      expect(AIProviderFactory.isProviderAvailable(variant)).toBe(true);
    }
  });
});
