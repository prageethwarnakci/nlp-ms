/**
 * Unit Test: intent.toolLoop.maxIterations Helm rendering
 *
 * Verifies INTENT_TOOL_LOOP_MAX_ITERATIONS is wired from values.yaml into
 * the mcp-server container's env, with the documented default (8) and a
 * working --set override.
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

const helmTemplate = (setValues: string[] = []): unknown[] => helmTemplateDocs({ set: setValues });

function findResourcesByKind<T>(docs: unknown[], kind: string): T[] {
  return docs.filter(
    (doc: unknown) =>
      typeof doc === 'object' &&
      doc !== null &&
      (doc as Record<string, unknown>).kind === kind
  ) as T[];
}

function getMcpServerEnv(docs: unknown[]) {
  const deployments = findResourcesByKind<DeploymentResource>(docs, 'Deployment');
  const mainDeploy = deployments.find(
    d => !d.metadata.name.includes('plugin') && !d.metadata.name.includes('dex') && !d.metadata.name.includes('local-embeddings')
  );
  expect(mainDeploy).toBeDefined();
  const container = mainDeploy!.spec.template.spec.containers.find(c => c.name === 'mcp-server');
  expect(container).toBeDefined();
  return container!.env || [];
}

describe.concurrent('Intent tool-loop maxIterations Helm rendering', () => {
  test('renders the documented default (8) with no overrides', () => {
    const docs = helmTemplate();
    const env = getMcpServerEnv(docs);
    const entries = env.filter(e => e.name === 'INTENT_TOOL_LOOP_MAX_ITERATIONS');

    expect(entries).toHaveLength(1);
    expect(entries[0].value).toBe('8');
  });

  test('renders a custom value when set via --set', () => {
    const docs = helmTemplate(['intent.toolLoop.maxIterations=12']);
    const env = getMcpServerEnv(docs);
    const entries = env.filter(e => e.name === 'INTENT_TOOL_LOOP_MAX_ITERATIONS');

    expect(entries).toHaveLength(1);
    expect(entries[0].value).toBe('12');
  });
});
