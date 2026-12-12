/**
 * Unit Test: AI_PROVIDER Helm Chart Conditional (Issue #474)
 *
 * Verifies the chart conditionally emits the AI_PROVIDER env var so the
 * runtime provider fallback remains reachable when ai.provider is empty,
 * while explicitly configured provider values are forwarded unchanged.
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateDocs } from './_helpers/helm-template';

interface DeploymentResource {
  apiVersion: string;
  kind: 'Deployment';
  metadata: { name: string };
  spec: {
    template: {
      spec: {
        containers: Array<{
          name: string;
          env?: Array<{ name: string; value?: string }>;
        }>;
      };
    };
  };
}

describe.concurrent(
  'AI_PROVIDER Conditional Helm Rendering (Issue #474)',
  () => {
    const render = (set: string[] = []): unknown[] =>
      helmTemplateDocs({ release: 'test-ai', set });

    function getMcpServerEnv(
      deployment: DeploymentResource,
      name: string
    ): { name: string; value?: string } | undefined {
      const container = deployment.spec.template.spec.containers.find(
        c => c.name === 'mcp-server'
      );
      return container?.env?.find(e => e.name === name);
    }

    function getDeployment(docs: unknown[]): DeploymentResource {
      const deployment = docs.find(
        d =>
          typeof d === 'object' &&
          d !== null &&
          'kind' in d &&
          d.kind === 'Deployment' &&
          'metadata' in d &&
          typeof (d as any).metadata?.name === 'string' &&
          (d as any).metadata.name === 'test-ai-nlp-ms'
      ) as DeploymentResource | undefined;
      expect(deployment).toBeDefined();
      return deployment!;
    }

    test('omits AI_PROVIDER env var by default', () => {
      const docs = render();
      const deployment = getDeployment(docs);

      const aiProvider = getMcpServerEnv(deployment, 'AI_PROVIDER');
      expect(aiProvider).toBeUndefined();
    });

    test('emits AI_PROVIDER=custom when ai.provider=custom', () => {
      const docs = render([
        'ai.provider=custom',
        'ai.customEndpoint.enabled=true',
        'ai.customEndpoint.baseURL=https://my.custom.llm/v1',
      ]);
      const deployment = getDeployment(docs);

      const aiProvider = getMcpServerEnv(deployment, 'AI_PROVIDER');
      expect(aiProvider?.value).toBe('custom');
    });

    test('emits AI_PROVIDER=anthropic when explicitly configured', () => {
      const docs = render(['ai.provider=anthropic']);
      const deployment = getDeployment(docs);

      const aiProvider = getMcpServerEnv(deployment, 'AI_PROVIDER');
      expect(aiProvider?.value).toBe('anthropic');
    });
  }
);
