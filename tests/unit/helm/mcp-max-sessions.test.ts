/**
 * Unit Test: mcp.maxSessions renders as MCP_MAX_SESSIONS on the server container (GitHub #438, OpenSpec change
 * harden-mcp-session-handling, design D3).
 *
 * The cap on held MCP sessions is read from MCP_MAX_SESSIONS. The chart sets it from `mcp.maxSessions`, default 10000, the
 * same default the server uses, so the default render adds one env entry (one pod-template change) and no behaviour change.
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

function render(args: string[] = []): string {
  return helmTemplateText({ release: 'test-max-sessions', args });
}

function serverEnv(args: string[] = []): EnvEntry[] {
  const text = render(args);
  const docs = parseYamlDocs(text) as Resource[];
  const containers = docs
    .filter(doc => doc.kind === 'Deployment')
    .flatMap(doc => doc.spec?.template?.spec?.containers ?? [])
    .filter(container => container.name === 'mcp-server');
  expect(containers).toHaveLength(1);
  return containers[0].env ?? [];
}

const maxSessions = (env: EnvEntry[]): EnvEntry[] => env.filter(entry => entry.name === 'MCP_MAX_SESSIONS');

describe('MCP_MAX_SESSIONS on the server container (#438)', () => {
  test('the default render sets it to 10000, once', () => {
    expect(maxSessions(serverEnv())).toEqual([{ name: 'MCP_MAX_SESSIONS', value: '10000' }]);
  });

  test('mcp.maxSessions overrides it', () => {
    expect(maxSessions(serverEnv(['--set', 'mcp.maxSessions=500']))).toEqual([{ name: 'MCP_MAX_SESSIONS', value: '500' }]);
  });

  test('a large value is rendered as a string, not in scientific notation', () => {
    expect(maxSessions(serverEnv(['--set', 'mcp.maxSessions=2000000']))[0].value).toBe('2000000');
  });

  test('more than one replica keeps the stateless fallback and still sets the cap once', () => {
    const names = serverEnv(['--set', 'replicaCount=2', '--set', 'postgres.enabled=true']).map(entry => entry.name);
    expect(names).toContain('MCP_STATELESS_FALLBACK');
    expect(names.filter(name => name === 'MCP_MAX_SESSIONS')).toHaveLength(1);
  });

  // The chart refuses a value the server would read differently from what the operator wrote: `int64` truncates 2.5 to 2 and
  // turns `10k` into 0 before the server's own strict parse and warning could see them (review CR-002).
  test.each([
    ['2.5', ['--set', 'mcp.maxSessions=2.5']],
    ['0.9', ['--set', 'mcp.maxSessions=0.9']],
    ['0', ['--set', 'mcp.maxSessions=0']],
    ['-5', ['--set', 'mcp.maxSessions=-5']],
    ['10k', ['--set', 'mcp.maxSessions=10k']],
    ['a quoted number', ['--set-string', 'mcp.maxSessions=500x']],
    ['null', ['--set', 'mcp.maxSessions=null']],
  ])('a value of %s fails the render and names mcp.maxSessions', (_label, args) => {
    expect(() => render(args)).toThrow(/mcp\.maxSessions/);
  });

  test('a whole number given as a string of digits is accepted, as replicaCount is', () => {
    expect(maxSessions(serverEnv(['--set-string', 'mcp.maxSessions=500']))).toEqual([{ name: 'MCP_MAX_SESSIONS', value: '500' }]);
  });

  // A string of digits is read as decimal, as the server reads it. `int64` would read a leading zero as octal (review CR-006).
  test.each([
    ['010', '10'],
    ['0010000', '10000'],
    ['08', '8'],
    ['007', '7'],
    ['0500', '500'],
  ])('the digit string %s renders as the decimal %s', (written, rendered) => {
    expect(maxSessions(serverEnv(['--set-string', `mcp.maxSessions=${written}`]))).toEqual([{ name: 'MCP_MAX_SESSIONS', value: rendered }]);
  });

  test('a string of zeros is refused', () => {
    expect(() => render(['--set-string', 'mcp.maxSessions=000'])).toThrow(/mcp\.maxSessions/);
  });
});
