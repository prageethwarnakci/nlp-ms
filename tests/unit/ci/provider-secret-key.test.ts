/**
 * Unit Test: which entry of nlp-ms-secrets holds the AI key of the configured provider (GitHub issue #709).
 *
 * tests/integration/infrastructure/infrastructure.test.ts used to accept only `anthropic-api-key` or `openai-api-key`.
 * run-integration-tests.sh writes the AI key as `ai-provider-key` (and `anthropic-api-key` only for an Anthropic
 * provider), and `openai-api-key` is the embeddings key, so on a host whose provider is neither Anthropic nor OpenAI
 * (AI_PROVIDER=copilot, no OPENAI_API_KEY, embeddings through EMBEDDINGS_API_KEY) the batch failed on a correct
 * Secret. The reverse also held: with OPENAI_API_KEY set for embeddings the old check passed whatever the provider
 * key was, even empty.
 *
 * tests/integration/helpers/provider-secret-key.ts decides it now, without a cluster. This file pins it twice:
 *  - by hand, on Secrets built here: the key present, empty, missing, only ai-provider-key, only anthropic-api-key,
 *    and the embeddings key that must not stand in for another provider's key;
 *  - against the runner: every case of the shared AI key table (_helpers/ai-key-provider-cases.ts, the one that pins
 *    validate_environment) is run through the runner's own select_test_embeddings_credentials and
 *    test_secret_entries, and the helper must accept the Secret that comes out exactly when validate_environment
 *    accepts the run. A key name or a rule that drifts on one side fails here.
 * Every key value here is a made-up fixture; the bash prints only whether each entry has a value.
 */

import { describe, expect, test } from 'vitest';
import { checkProviderSecretKey, providerSecretKeys } from '../../integration/helpers/provider-secret-key';
import {
  AI_PROVIDER_KEY,
  EMBEDDINGS_API_KEY,
  Env,
  keyCases,
  runScriptFunctions,
} from './_helpers/ai-key-provider-cases';

const RUNNER_PATH = 'tests/integration/infrastructure/run-integration-tests.sh';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1';
const SET = 'a-value';

/** The `.data` of a Secret as `kubectl get secret -o jsonpath='{.data}'` prints it: every value base64, empty stays empty. */
function secretData(entries: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, Buffer.from(value).toString('base64')]));
}

/** The check the test had before #709, for the demonstration that it refused a correct Secret. */
function oldCheckAccepts(data: Record<string, string>): boolean {
  return Boolean(data['anthropic-api-key'] || data['openai-api-key']);
}

describe('providerSecretKeys: the Secret entries the server reads for a provider', () => {
  test.each([
    ['anthropic', ['anthropic-api-key', 'ai-provider-key']],
    ['anthropic_opus', ['anthropic-api-key', 'ai-provider-key']],
    ['anthropic_haiku', ['anthropic-api-key', 'ai-provider-key']],
    [undefined, ['anthropic-api-key', 'ai-provider-key']],
    ['', ['anthropic-api-key', 'ai-provider-key']],
    ['openai', ['ai-provider-key', 'openai-api-key']],
    ['copilot', ['ai-provider-key']],
    ['deepseek', ['ai-provider-key']],
    ['host', ['ai-provider-key']],
    ['amazon_bedrock', ['ai-provider-key']],
    ['custom', ['ai-provider-key']],
    ['openrouter', ['ai-provider-key']],
  ])('AI_PROVIDER=%s reads %j', (provider, expected) => {
    expect(providerSecretKeys({ AI_PROVIDER: provider })).toEqual(expected);
  });

  test('an openrouter.ai base URL selects openrouter over any AI_PROVIDER, as the server does', () => {
    for (const provider of [undefined, 'anthropic', 'openai', 'host']) {
      expect(providerSecretKeys({ AI_PROVIDER: provider, AI_PROVIDER_BASE_URL: OPENROUTER_URL })).toEqual(['ai-provider-key']);
    }
  });

  test('another base URL changes nothing', () => {
    expect(providerSecretKeys({ AI_PROVIDER: 'anthropic', AI_PROVIDER_BASE_URL: 'https://llm.example.test/v1' })).toEqual([
      'anthropic-api-key',
      'ai-provider-key',
    ]);
  });
});

describe('checkProviderSecretKey: accepts a Secret that holds the configured provider key', () => {
  test('deepseek with ai-provider-key set', () => {
    const check = checkProviderSecretKey(secretData({ 'ai-provider-key': SET }), { AI_PROVIDER: 'deepseek' });

    expect(check.presentKeys).toEqual(['ai-provider-key']);
  });

  test('anthropic with only anthropic-api-key set (ai-provider-key is empty, as the runner writes it)', () => {
    const check = checkProviderSecretKey(secretData({ 'ai-provider-key': '', 'anthropic-api-key': SET }), { AI_PROVIDER: 'anthropic_haiku' });

    expect(check.presentKeys).toEqual(['anthropic-api-key']);
  });

  test('anthropic with only ai-provider-key set: the server reads it for the Anthropic providers too', () => {
    const check = checkProviderSecretKey(secretData({ 'ai-provider-key': SET, 'anthropic-api-key': '' }), { AI_PROVIDER: 'anthropic' });

    expect(check.presentKeys).toEqual(['ai-provider-key']);
  });

  test.each([undefined, ''])('AI_PROVIDER=%j is anthropic: only anthropic-api-key set', (provider) => {
    const check = checkProviderSecretKey(secretData({ 'anthropic-api-key': SET }), { AI_PROVIDER: provider });

    expect(check.presentKeys).toEqual(['anthropic-api-key']);
  });

  test('openai with only openai-api-key set: the factory falls back to it and the chart gives it to the server', () => {
    const check = checkProviderSecretKey(secretData({ 'ai-provider-key': '', 'openai-api-key': SET }), { AI_PROVIDER: 'openai' });

    expect(check.presentKeys).toEqual(['openai-api-key']);
  });

  test('openrouter URL with anthropic and ai-provider-key set', () => {
    const check = checkProviderSecretKey(secretData({ 'ai-provider-key': SET }), { AI_PROVIDER: 'anthropic', AI_PROVIDER_BASE_URL: OPENROUTER_URL });

    expect(check.presentKeys).toEqual(['ai-provider-key']);
  });
});

describe('checkProviderSecretKey: refuses a Secret without the configured provider key', () => {
  test('the key is empty: ai-provider-key is there with no value', () => {
    const check = checkProviderSecretKey(secretData({ 'ai-provider-key': '' }), { AI_PROVIDER: 'deepseek' });

    expect(check.presentKeys).toEqual([]);
    expect(check.acceptedKeys).toEqual(['ai-provider-key']);
  });

  test('the key is missing: the Secret has no ai-provider-key entry', () => {
    const check = checkProviderSecretKey(secretData({ 'auth-token': SET }), { AI_PROVIDER: 'deepseek' });

    expect(check.presentKeys).toEqual([]);
  });

  test('the Secret has no data at all', () => {
    expect(checkProviderSecretKey({}, { AI_PROVIDER: 'copilot' }).presentKeys).toEqual([]);
    expect(checkProviderSecretKey(null, { AI_PROVIDER: 'copilot' }).presentKeys).toEqual([]);
    expect(checkProviderSecretKey(undefined, { AI_PROVIDER: 'copilot' }).presentKeys).toEqual([]);
  });

  test('an entry that is not a string counts as no value', () => {
    expect(checkProviderSecretKey({ 'ai-provider-key': 5 }, { AI_PROVIDER: 'copilot' }).presentKeys).toEqual([]);
    expect(checkProviderSecretKey({ 'ai-provider-key': null }, { AI_PROVIDER: 'copilot' }).presentKeys).toEqual([]);
  });

  test('only anthropic-api-key set for a provider that does not read it', () => {
    const check = checkProviderSecretKey(secretData({ 'ai-provider-key': '', 'anthropic-api-key': SET }), { AI_PROVIDER: 'deepseek' });

    expect(check.presentKeys).toEqual([]);
  });

  test('the embeddings key openai-api-key does not stand in for the key of a provider other than openai', () => {
    for (const provider of ['copilot', 'deepseek', 'anthropic', 'host', undefined]) {
      const check = checkProviderSecretKey(secretData({ 'ai-provider-key': '', 'anthropic-api-key': '', 'openai-api-key': SET }), { AI_PROVIDER: provider });

      expect(check.presentKeys, `AI_PROVIDER=${provider}`).toEqual([]);
    }
  });

  test('anthropic with no key at all', () => {
    expect(checkProviderSecretKey(secretData({ 'ai-provider-key': '', 'anthropic-api-key': '' }), { AI_PROVIDER: 'anthropic' }).presentKeys).toEqual([]);
  });

  test('openrouter URL with anthropic and only anthropic-api-key: the server reads only ai-provider-key then', () => {
    const check = checkProviderSecretKey(secretData({ 'ai-provider-key': '', 'anthropic-api-key': SET }), { AI_PROVIDER: 'anthropic', AI_PROVIDER_BASE_URL: OPENROUTER_URL });

    expect(check.presentKeys).toEqual([]);
  });
});

/** An embeddings key that is not OPENAI_API_KEY, as the runner's own AI key test gives a run that has none. */
const FALLBACK_EMBEDDINGS: Env = { EMBEDDINGS_API_KEY, EMBEDDINGS_BASE_URL: 'https://embeddings.example.test' };

/**
 * The nlp-ms-secrets Secret the runner would write for `env`, as `.data`: the runner's own select_test_embeddings_credentials
 * and test_secret_entries, run in bash, which prints each entry's name and whether it has a value, never the value.
 */
function runnerSecret(env: Env): Record<string, string> {
  const run = runScriptFunctions({
    scriptPath: RUNNER_PATH,
    functions: ['select_test_embeddings_credentials', 'test_secret_entries'],
    prelude: ['set -e', 'log_info() { :; }'],
    call: [
      'select_test_embeddings_credentials',
      'test_secret_entries',
      'for entry in "${TEST_SECRET_ENTRIES[@]}"; do value="${entry#*=}"; printf "%s=%s\\n" "${entry%%=*}" "${value:+set}"; done',
    ],
    env: { ...('OPENAI_API_KEY' in env ? {} : FALLBACK_EMBEDDINGS), ...env },
  });
  expect(run.status, run.output).toBe(0);
  const entries: Record<string, string> = {};
  for (const line of run.output.split('\n').filter((l) => l !== '')) {
    const separator = line.indexOf('=');
    expect(separator, `unexpected runner output line: ${line}`).toBeGreaterThan(0);
    entries[line.slice(0, separator)] = line.slice(separator + 1) === 'set' ? SET : '';
  }
  return secretData(entries);
}

describe('checkProviderSecretKey against the Secret the runner writes (GitHub issue #709)', () => {
  test('the host of the issue: copilot, AI_PROVIDER_KEY, no ANTHROPIC_API_KEY and no OPENAI_API_KEY', () => {
    const data = runnerSecret({ AI_PROVIDER: 'copilot', AI_PROVIDER_KEY });

    expect(Object.keys(data)).toContain('ai-provider-key');
    expect(oldCheckAccepts(data)).toBe(false);
    expect(checkProviderSecretKey(data, { AI_PROVIDER: 'copilot' }).presentKeys).toEqual(['ai-provider-key']);
  });
});

describe('checkProviderSecretKey judges the runner Secret as validate_environment judges the run', () => {
  const cases = keyCases().filter((kase) => kase.skip !== 'runner');

  test.each(cases.map((kase) => [kase.name, kase] as const))('%s', (_name, kase) => {
    const data = runnerSecret(kase.env);
    const check = checkProviderSecretKey(data, { AI_PROVIDER: kase.env.AI_PROVIDER, AI_PROVIDER_BASE_URL: kase.env.AI_PROVIDER_BASE_URL });

    expect(check.presentKeys.length > 0).toBe(!kase.refusal);
  });
});
