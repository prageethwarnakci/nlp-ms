/**
 * Unit Test: the chart no longer sets the dead SESSION_MODE env on the server container (GitHub issue #434)
 *
 * `SESSION_MODE=stateful` was set by the chart, but nothing in the server reads it: the stateless session mode it selected
 * was removed in #394. The variable only suggested that the chart chose a session mode. The default render keeps every other
 * server env entry, in order, and no other resource of the render mentions SESSION_MODE.
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateText, parseYamlDocs } from './_helpers/helm-template';

interface EnvEntry {
  name: string;
  value?: string;
}

interface Resource {
  kind?: string;
  spec?: {
    template?: {
      spec?: { containers?: { name: string; env?: EnvEntry[] }[] };
    };
  };
}

function render(args: string[] = []): { text: string; docs: Resource[] } {
  const text = helmTemplateText({ release: 'test-session-mode', args });
  return { text, docs: parseYamlDocs(text) as Resource[] };
}

function serverEnv(docs: Resource[]): EnvEntry[] {
  const containers = docs
    .filter(doc => doc.kind === 'Deployment')
    .flatMap(doc => doc.spec?.template?.spec?.containers ?? [])
    .filter(container => container.name === 'mcp-server');
  expect(containers).toHaveLength(1);
  return containers[0].env ?? [];
}

describe('server Deployment env: no dead SESSION_MODE (#434)', () => {
  test('the default render has no SESSION_MODE anywhere', () => {
    const { text, docs } = render();
    expect(serverEnv(docs).map(e => e.name)).not.toContain('SESSION_MODE');
    expect(text).not.toContain('SESSION_MODE');
  });

  test('the transport entries around the removed one are unchanged and in order', () => {
    const names = serverEnv(render().docs).map(e => e.name);
    const start = names.indexOf('TRANSPORT_TYPE');
    expect(names.slice(start, start + 3)).toEqual([
      'TRANSPORT_TYPE',
      'PORT',
      'HOST',
    ]);
    expect(names[start + 3]).toBe('KNOWLEDGE_INGESTION_MODE');
  });

  test('more than one replica adds MCP_STATELESS_FALLBACK and still no SESSION_MODE', () => {
    const { text, docs } = render([
      '--set',
      'replicaCount=2',
      '--set',
      'postgres.enabled=true',
    ]);
    const names = serverEnv(docs).map(e => e.name);
    expect(names).toContain('MCP_STATELESS_FALLBACK');
    expect(text).not.toContain('SESSION_MODE');
  });
});
