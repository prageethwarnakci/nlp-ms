/**
 * Unit Test: which AI key run-integration-tests.sh's validate_environment accepts for which AI_PROVIDER (GitHub issue #419).
 *
 * AIProviderFactory.createFromEnv (src/core/ai-provider-factory.ts) reads ANTHROPIC_API_KEY only for the three
 * Anthropic provider names (anthropic, anthropic_opus, anthropic_haiku); every other provider reads AI_PROVIDER_KEY,
 * then its legacy key (firstLegacyKey). The runner used to accept AI_PROVIDER_KEY or ANTHROPIC_API_KEY for any
 * provider, so AI_PROVIDER=deepseek with only ANTHROPIC_API_KEY passed and the deployed server then started without
 * AI (NoOpAIProvider). The table of providers, keys and base URLs the runner and the dev deploy must judge alike is
 * in _helpers/ai-key-provider-cases.ts (it explains each rule); this file runs it against the runner and adds what
 * only the runner does: it also needs an embeddings key, and it accepts AI_PROVIDER unset with only AI_PROVIDER_KEY
 * (the deploy step needs AI_PROVIDER and AI_MODEL itself). effective_ai_provider, is_anthropic_provider and
 * validate_environment are the runner's own text, run in bash; every key here is a made-up fixture.
 */

import { describe, expect, test } from 'vitest';
import {
  ANTHROPIC_API_KEY,
  describeAiKeyCases,
  EMBEDDINGS_API_KEY,
  Env,
  runScriptFunctions,
} from './_helpers/ai-key-provider-cases';

const RUNNER_PATH = 'tests/integration/infrastructure/run-integration-tests.sh';

/** What validate_environment prints when nothing is missing. */
const OK_OUTPUT = '[INFO] Validating environment...\n[INFO] ✅ Environment variables OK\n';
const EMBEDDINGS_MISSING = 'OPENAI_API_KEY (or both EMBEDDINGS_API_KEY and EMBEDDINGS_BASE_URL)';
/** An embeddings key that is not OPENAI_API_KEY, so a run that must not have OPENAI_API_KEY set still has one. */
const FALLBACK_EMBEDDINGS = { EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL: 'https://embeddings.example.test' };

/** Run the runner's validate_environment with `env`, and an embeddings key unless `env` has OPENAI_API_KEY: status and output. */
function validate(env: Env, embeddings: Env = FALLBACK_EMBEDDINGS) {
  return runScriptFunctions({
    scriptPath: RUNNER_PATH,
    functions: ['is_anthropic_provider', 'effective_ai_provider', 'validate_environment'],
    prelude: ['set -e', 'log_info() { echo "[INFO] $1"; }', 'log_error() { echo "[ERROR] $1"; }'],
    call: ['validate_environment'],
    env: { ...('OPENAI_API_KEY' in env ? {} : embeddings), ...env },
  });
}

describeAiKeyCases('run-integration-tests.sh validate_environment: the AI key it accepts for each provider (GitHub issue #419)', {
  script: 'runner',
  validate: (env) => validate(env),
  messages: {
    needsKey: (provider) =>
      `AI_PROVIDER_KEY (AI_PROVIDER=${provider} needs it: ANTHROPIC_API_KEY is read only for anthropic, anthropic_opus and anthropic_haiku)`,
    anthropicMissing: () => 'AI_PROVIDER_KEY (or ANTHROPIC_API_KEY for the Anthropic provider)',
    openrouter: () =>
      'AI_PROVIDER_KEY (AI_PROVIDER_BASE_URL is on openrouter.ai, so the server uses provider openrouter, which reads only AI_PROVIDER_KEY, whatever AI_PROVIDER says)',
    keyless: (provider) =>
      `AI_PROVIDER_KEY (the server ignores it for AI_PROVIDER=${provider}, but this check requires it: any dummy value passes)`,
  },
  expectAccepted: (run) => expect(run.output).toBe(OK_OUTPUT),
  expectRefusedToo: (run) => {
    expect(run.output).toContain('[ERROR] Missing required environment variables:');
    expect(run.output).not.toContain('Environment variables OK');
  },
});

describe('run-integration-tests.sh validate_environment: what only the runner does (GitHub issue #419)', () => {
  test('a missing AI key and a missing embeddings key are both reported', () => {
    const run = validate({ AI_PROVIDER: 'deepseek', ANTHROPIC_API_KEY }, {});

    expect(run.status).toBe(1);
    expect(run.output).toContain('AI_PROVIDER=deepseek needs it');
    expect(run.output).toContain(EMBEDDINGS_MISSING);
  });
});
