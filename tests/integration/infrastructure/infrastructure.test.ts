/**
 * Integration Test: Infrastructure Validation
 *
 * Tests that the cluster infrastructure is properly set up:
 * - Required secrets exist (the AI key of the configured provider among them)
 * - Git token is configured for GitKnowledgeSource sync
 * - Namespaces are created
 */

import { describe, test, expect } from 'vitest';
import { execSync } from 'child_process';
import { checkProviderSecretKey } from '../helpers/provider-secret-key.js';

describe('Infrastructure Setup', () => {
  const KUBECONFIG = process.env.KUBECONFIG || './kubeconfig-test.yaml';

  function kubectl(args: string): string {
    try {
      return execSync(`kubectl --kubeconfig=${KUBECONFIG} ${args}`, { encoding: 'utf-8' });
    } catch (error) {
      throw new Error(`kubectl failed: ${(error as Error).message}`);
    }
  }

  test('should have nlp-ms namespace created', () => {
    const output = kubectl('get namespace nlp-ms -o name');
    expect(output).toContain('nlp-ms');
  });

  test('should have nlp-ms-secrets secret in nlp-ms namespace', () => {
    const output = kubectl('--namespace nlp-ms get secret nlp-ms-secrets -o name');
    expect(output).toContain('nlp-ms-secrets');
  });

  test('should have git-token in nlp-ms-secrets', () => {
    const secretData = kubectl(
      "--namespace nlp-ms get secret nlp-ms-secrets -o jsonpath='{.data}'"
    );
    const parsed = JSON.parse(secretData);
    expect(parsed).toHaveProperty('git-token');
    expect(parsed['git-token']).toBeTruthy();
  });

  test('should have auth-token in nlp-ms-secrets', () => {
    const secretData = kubectl(
      "--namespace nlp-ms get secret nlp-ms-secrets -o jsonpath='{.data}'"
    );
    const parsed = JSON.parse(secretData);
    expect(parsed).toHaveProperty('auth-token');
  });

  // The key of the provider this run is configured for, not "an Anthropic or OpenAI key" (GitHub #709): the runner writes
  // the AI key as ai-provider-key, and openai-api-key is the embeddings key. AI_PROVIDER is exported by the runner,
  // AI_PROVIDER_BASE_URL only when the caller exported it; the rules are in helpers/provider-secret-key.ts. A key
  // that is absent or empty still fails, and the message names entries, never values.
  test('should have the AI key of the configured provider in nlp-ms-secrets', () => {
    const secretData = kubectl(
      "--namespace nlp-ms get secret nlp-ms-secrets -o jsonpath='{.data}'"
    );
    const parsed = JSON.parse(secretData);
    const { provider, acceptedKeys, presentKeys } = checkProviderSecretKey(parsed, {
      AI_PROVIDER: process.env.AI_PROVIDER,
      AI_PROVIDER_BASE_URL: process.env.AI_PROVIDER_BASE_URL,
    });
    expect(
      presentKeys,
      `AI_PROVIDER=${process.env.AI_PROVIDER ?? ''} (provider ${provider}): none of ${acceptedKeys.join(', ')} holds a value in nlp-ms-secrets`
    ).not.toHaveLength(0);
  });

  test('should have nlp-ms deployment running', () => {
    const output = kubectl('--namespace nlp-ms get deployment nlp-ms -o jsonpath="{.status.replicas}"');
    const replicas = parseInt(output, 10);
    expect(replicas).toBeGreaterThan(0);
  });

  test('should have stub-services namespace for M3 tests', () => {
    const output = kubectl('get namespace stub-services -o name');
    expect(output).toContain('stub-services');
  });
});
