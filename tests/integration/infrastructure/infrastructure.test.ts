/**
 * Integration Test: Infrastructure Validation
 *
 * Tests that the cluster infrastructure is properly set up:
 * - Required secrets exist
 * - Git token is configured for GitKnowledgeSource sync
 * - Namespaces are created
 */

import { describe, test, expect } from 'vitest';
import { execSync } from 'child_process';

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

  test('should have anthropic-api-key or openai-api-key in nlp-ms-secrets', () => {
    const secretData = kubectl(
      "--namespace nlp-ms get secret nlp-ms-secrets -o jsonpath='{.data}'"
    );
    const parsed = JSON.parse(secretData);
    const hasAnthropic = parsed['anthropic-api-key'];
    const hasOpenAI = parsed['openai-api-key'];
    expect(hasAnthropic || hasOpenAI).toBeTruthy();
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
