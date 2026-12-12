/**
 * Unit Test: which AI key scripts/deploy-dev-complete.sh (`npm run dev:deploy`) accepts for which AI_PROVIDER (GitHub issue #419).
 *
 * AIProviderFactory.createFromEnv (src/core/ai-provider-factory.ts) reads ANTHROPIC_API_KEY only for the three
 * Anthropic provider names (anthropic, anthropic_opus, anthropic_haiku); every other provider reads AI_PROVIDER_KEY,
 * then its legacy key (firstLegacyKey). The deploy used to skip every AI check whenever ANTHROPIC_API_KEY was set, and
 * to fill in AI_PROVIDER and AI_MODEL, so AI_PROVIDER=deepseek with only ANTHROPIC_API_KEY deployed a server that
 * started without AI (NoOpAIProvider). validate_ai_provider_config now takes the ANTHROPIC_API_KEY path only when
 * AI_PROVIDER is unset or an Anthropic name. The table of providers, keys and base URLs the dev deploy and the test
 * runner must judge alike is in tests/unit/ci/_helpers/ai-key-provider-cases.ts (it explains each rule); this file
 * runs it against the deploy and adds what only the deploy does: it fills in AI_PROVIDER and AI_MODEL on the
 * ANTHROPIC_API_KEY path, asks for AI_PROVIDER and AI_MODEL, and, with AI_PROVIDER unset and only AI_PROVIDER_KEY,
 * stops although the server would run: it passes AI_PROVIDER to the chart explicitly.
 * effective_ai_provider, is_anthropic_provider and validate_ai_provider_config are the script's own text, run in bash
 * under the script's own `set -euo pipefail`; every key here is a made-up fixture.
 */

import { describe, expect, test } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  AI_PROVIDER_KEY,
  ANTHROPIC_API_KEY,
  ANTHROPIC_PROVIDERS,
  describeAiKeyCases,
  Env,
  OPENROUTER_URL,
  REPO_ROOT,
  runScriptFunctions,
} from '../ci/_helpers/ai-key-provider-cases';

const SCRIPT_PATH = 'scripts/deploy-dev-complete.sh';
const SCRIPT = fs.readFileSync(path.join(REPO_ROOT, SCRIPT_PATH), 'utf-8');
const SHARED_MODEL = 'some-model';

/**
 * Run the script's validate_ai_provider_config with only `env` set (plus AI_MODEL, unless `model` is false). Gives its
 * exit status, its output and the AI_PROVIDER and AI_MODEL it leaves behind.
 */
function validate(env: Env, model = true) {
  return runScriptFunctions({
    scriptPath: SCRIPT_PATH,
    functions: ['is_anthropic_provider', 'effective_ai_provider', 'validate_ai_provider_config'],
    prelude: ['set -euo pipefail', 'log_ok() { echo "[OK] $*"; }', 'log_error() { echo "[ERROR] $*"; }'],
    call: ['validate_ai_provider_config || exit 1', 'echo "provider=${AI_PROVIDER:-} model=${AI_MODEL:-}"'],
    env: { ...(model ? { AI_MODEL: SHARED_MODEL } : {}), ...env },
  });
}

describeAiKeyCases('deploy-dev-complete.sh validate_ai_provider_config: the AI key it accepts for each provider (GitHub issue #419)', {
  script: 'deploy',
  validate: (env) => validate(env),
  messages: {
    needsKey: (provider) =>
      `[ERROR] AI_PROVIDER_KEY env var not set (AI_PROVIDER=${provider} needs it: ANTHROPIC_API_KEY is read only for anthropic, anthropic_opus and anthropic_haiku)`,
    anthropicMissing: (provider) => `[ERROR] AI_PROVIDER_KEY env var not set. AI_PROVIDER=${provider} needs it or ANTHROPIC_API_KEY`,
    openrouter: (provider) =>
      `[ERROR] AI_PROVIDER_KEY env var not set (AI_PROVIDER_BASE_URL is on openrouter.ai, so the server uses provider openrouter, which reads only AI_PROVIDER_KEY, whatever AI_PROVIDER=${provider} says)`,
    keyless: (provider) =>
      `[ERROR] AI_PROVIDER_KEY env var not set (the server ignores it for AI_PROVIDER=${provider}, but this script requires it: any dummy value passes)`,
  },
  expectAccepted: (run, env) => expect(run.output).toContain(`provider=${env.AI_PROVIDER || 'anthropic'} model=${SHARED_MODEL}`),
  expectRefusedToo: (run) => expect(run.output).not.toContain('provider='),
});

describe('deploy-dev-complete.sh validate_ai_provider_config: what only the deploy does (GitHub issue #419)', () => {
  test.each(ANTHROPIC_PROVIDERS)('AI_PROVIDER=%s with only ANTHROPIC_API_KEY keeps the provider and defaults the model', (provider) => {
    const run = validate({ AI_PROVIDER: provider, ANTHROPIC_API_KEY }, false);

    expect(run.status).toBe(0);
    expect(run.output).toContain(`provider=${provider} model=claude-3-5-haiku`);
  });

  test.each([
    ['unset', {}],
    ['empty', { AI_PROVIDER: '' }],
  ])('AI_PROVIDER %s with only ANTHROPIC_API_KEY defaults to anthropic and claude-3-5-haiku (the zero-config path)', (_name, provider) => {
    const run = validate({ ...provider, ANTHROPIC_API_KEY }, false);

    expect(run.status).toBe(0);
    expect(run.output).toContain('provider=anthropic model=claude-3-5-haiku');
    expect(run.output).toContain('[OK] Using ANTHROPIC_API_KEY for AI_PROVIDER=anthropic');
  });

  test('a set AI_MODEL is kept on the ANTHROPIC_API_KEY path', () => {
    const run = validate({ AI_PROVIDER: 'anthropic', AI_MODEL: 'claude-test-model', ANTHROPIC_API_KEY });

    expect(run.status).toBe(0);
    expect(run.output).toContain('provider=anthropic model=claude-test-model');
  });

  test('AI_PROVIDER=deepseek with ANTHROPIC_API_KEY and no AI_MODEL does not get an AI_MODEL default: it asks for AI_MODEL', () => {
    const run = validate({ AI_PROVIDER: 'deepseek', ANTHROPIC_API_KEY }, false);

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] AI_MODEL env var not set. Required unless ANTHROPIC_API_KEY is set and AI_PROVIDER is unset, anthropic, anthropic_opus or anthropic_haiku (and AI_PROVIDER_BASE_URL is not on openrouter.ai)');
    expect(run.output).not.toContain('provider=');
  });

  test.each([
    ['AI_PROVIDER (with only AI_PROVIDER_KEY: the server would run it as anthropic)', { AI_PROVIDER_KEY }, 'AI_PROVIDER env var not set. Required unless ANTHROPIC_API_KEY is set and AI_PROVIDER_BASE_URL is not on openrouter.ai'],
    ['AI_PROVIDER (with an openrouter.ai base URL and only ANTHROPIC_API_KEY)', { ANTHROPIC_API_KEY, AI_PROVIDER_BASE_URL: OPENROUTER_URL }, 'AI_PROVIDER env var not set.'],
  ])('%s missing fails and names it', (_name, env, expected) => {
    const run = validate(env);

    expect(run.status).toBe(1);
    expect(run.output).toContain(`[ERROR] ${expected}`);
    expect(run.output).not.toContain('Using ANTHROPIC_API_KEY');
  });

  test('AI_MODEL missing with no ANTHROPIC_API_KEY fails and names it', () => {
    const run = validate({ AI_PROVIDER: 'deepseek', AI_PROVIDER_KEY }, false);

    expect(run.status).toBe(1);
    expect(run.output).toContain('[ERROR] AI_MODEL env var not set. Required unless ANTHROPIC_API_KEY is set');
  });

  test('the script calls validate_ai_provider_config and stops when it fails, before it picks the embeddings key', () => {
    const call = SCRIPT.indexOf('\nvalidate_ai_provider_config || exit 1\n');
    const embeddings = SCRIPT.indexOf('\nselect_embeddings_credentials || exit 1\n');

    expect(call).toBeGreaterThan(-1);
    expect(embeddings).toBeGreaterThan(call);
    expect(SCRIPT).not.toMatch(/^if \[\[ -n "\$\{ANTHROPIC_API_KEY:-\}" \]\]; then$/m); // the old, provider-blind check
  });
});
