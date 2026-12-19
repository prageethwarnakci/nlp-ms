/**
 * Unit Test: postgres.instances and the plugin port fail at render time unless they are whole numbers in range (GitHub #488)
 *
 * After #437 the chart passed both values through `int`, which turns `abc`, a null `postgres.instances` and a `--set` decimal into 0
 * and truncates a float in a values file (`2.7` -> 2, `8080.5` -> 8080): a silently wrong value. Both values must stay unquoted numbers in
 * the render, so the chart now checks them (one shared helper, the one `mcp.maxSessions` uses) and fails the render with a message that
 * names the value.
 *
 *   - postgres.instances: a whole number of at least 1. Null (or absent) omits the field: the CNPG Cluster CRD defaults
 *     `spec.instances` to 1, which is what a null rendered before #437 (an empty field, pruned by the API server).
 *   - plugins.<name>.port: a whole number from 1 to 65535. Null is refused (a plugin with an image needs a port).
 *   - A float is refused from a values file and from `--set`; a string of digits (`--set-string`, a quoted value) is accepted and read as
 *     decimal, a leading zero included, as for `mcp.maxSessions`.
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateText, parseYamlDocs } from './_helpers/helm-template';

/** Where a value comes from: `--set`/`--set-string` arguments, or the text of a values file (read from stdin). */
interface Setting {
  args?: string[];
  file?: string;
}

interface Resource {
  kind?: string;
  metadata?: { name?: string };
  spec?: {
    instances?: number;
    ports?: { port: number; targetPort: number }[];
    template?: { spec?: { containers?: { name: string; ports?: { containerPort: number }[]; env?: { name: string; value?: string }[] }[] } };
  };
}

function renderText({ args, file }: Setting = {}): string {
  return helmTemplateText({ release: 'test-whole-numbers', args, values: file });
}

const render = (setting: Setting = {}): Resource[] => parseYamlDocs(renderText(setting)) as Resource[];

const clusterSpec = (setting: Setting) => render(setting).find(doc => doc.kind === 'Cluster')?.spec;

/** Every place the agentic-tools port is rendered: container port, Service port and target port, and each URL built for the plugin. */
function agenticToolsPorts(setting: Setting) {
  const text = renderText(setting);
  const docs = parseYamlDocs(text) as Resource[];
  const deployment = docs.find(doc => doc.kind === 'Deployment' && doc.metadata?.name === 'test-whole-numbers-agentic-tools');
  const service = docs.find(doc => doc.kind === 'Service' && doc.metadata?.name === 'test-whole-numbers-agentic-tools');
  return {
    container: deployment?.spec?.template?.spec?.containers?.[0]?.ports?.map(p => p.containerPort),
    service: service?.spec?.ports?.map(p => [p.port, p.targetPort]),
    urls: [...new Set([...text.matchAll(/http:\/\/test-whole-numbers-agentic-tools[^"\s]*:(\d+)/g)].map(match => match[1]))],
  };
}

const instancesFile = (value: string): Setting => ({ file: `postgres:\n  instances: ${value}\n` });
const portFile = (value: string): Setting => ({ file: `plugins:\n  agentic-tools:\n    port: ${value}\n` });
const portArgs = (flag: string, value: string): Setting => ({ args: [flag, `plugins.agentic-tools.port=${value}`] });
const instancesArgs = (flag: string, value: string): Setting => ({ args: [flag, `postgres.instances=${value}`] });

describe('postgres.instances (#488)', () => {
  test('the default render keeps instances: 1, as a number', () => {
    expect(clusterSpec({})?.instances).toBe(1);
  });

  test.each([
    ['3 with --set', instancesArgs('--set', '3'), 3],
    ['3 in a values file', instancesFile('3'), 3],
    ['"3" with --set-string', instancesArgs('--set-string', '3'), 3],
    ['"02" with --set-string, read as decimal', instancesArgs('--set-string', '02'), 2],
    ['"02" quoted in a values file, read as decimal', instancesFile('"02"'), 2],
  ])('accepts %s', (_label, setting, expected) => {
    expect(clusterSpec(setting)?.instances).toBe(expected);
  });

  // The CRD defaults spec.instances to 1 (minimum 1), and a null rendered an empty field before #437, so null omits the field.
  test.each([
    ['null with --set', { args: ['--set', 'postgres.instances=null'] }],
    ['null in a values file', instancesFile('null')],
  ])('%s omits the field, so the CNPG default of one instance applies', (_label, setting) => {
    const spec = clusterSpec(setting);
    expect(spec).toBeDefined();
    expect(spec).not.toHaveProperty('instances');
  });

  test.each([
    ['abc with --set', instancesArgs('--set', 'abc')],
    ['abc in a values file', instancesFile('abc')],
    ['0 with --set', instancesArgs('--set', '0')],
    ['-1 with --set', instancesArgs('--set', '-1')],
    ['2.7 with --set', instancesArgs('--set', '2.7')],
    ['2.7 in a values file', instancesFile('2.7')],
    ['"2.7" with --set-string', instancesArgs('--set-string', '2.7')],
    ['an empty string in a values file', instancesFile('""')],
    ['"000" with --set-string', instancesArgs('--set-string', '000')],
    ['true in a values file', instancesFile('true')],
  ])('refuses %s and names postgres.instances', (_label, setting) => {
    expect(() => render(setting)).toThrow(/postgres\.instances is .*must be a whole number of at least 1/s);
  });
});

describe('plugin port (#488)', () => {
  test('the default render keeps port 8080 in every place, as a number', () => {
    expect(agenticToolsPorts({})).toEqual({ container: [8080], service: [[8080, 8080]], urls: ['8080'] });
  });

  test.each([
    ['8081 with --set', portArgs('--set', '8081'), 8081],
    ['8081 in a values file', portFile('8081'), 8081],
    ['"8082" with --set-string', portArgs('--set-string', '8082'), 8082],
    ['"8082" quoted in a values file', portFile('"8082"'), 8082],
    ['65535, the highest port', portArgs('--set', '65535'), 65535],
    ['08080 in a values file, which YAML reads as the number 8080', portFile('08080'), 8080],
    ['08080 with --set, read as decimal like mcp.maxSessions', portArgs('--set', '08080'), 8080],
  ])('accepts %s and renders it unquoted everywhere', (_label, setting, port) => {
    expect(agenticToolsPorts(setting)).toEqual({ container: [port], service: [[port, port]], urls: [String(port)] });
  });

  test.each([
    ['abc with --set', portArgs('--set', 'abc')],
    ['abc with --set-string', portArgs('--set-string', 'abc')],
    ['abc in a values file', portFile('abc')],
    ['0 with --set', portArgs('--set', '0')],
    ['-1 with --set', portArgs('--set', '-1')],
    ['8080.5 with --set', portArgs('--set', '8080.5')],
    ['8080.5 in a values file', portFile('8080.5')],
    ['"8080.5" with --set-string', portArgs('--set-string', '8080.5')],
    ['70000 with --set', portArgs('--set', '70000')],
    ['65536 in a values file', portFile('65536')],
    ['"0000" with --set-string', portArgs('--set-string', '0000')],
    ['true in a values file', portFile('true')],
  ])('refuses %s and names plugins.agentic-tools.port', (_label, setting) => {
    expect(() => render(setting)).toThrow(/plugins\.agentic-tools\.port is .*must be a whole number from 1 to 65535/s);
  });

  test('a null port is refused and names the plugin', () => {
    expect(() => render(portFile('null'))).toThrow(/plugins\.agentic-tools\.port/);
  });

  test('a second plugin with an image is checked too, and the message names that plugin', () => {
    const plugin = (port: string) => ({
      args: [
        '--set', 'plugins.my-tools.enabled=true',
        '--set', 'plugins.my-tools.image.repository=ghcr.io/x/my-tools',
        '--set', 'plugins.my-tools.image.tag=1.0.0',
        '--set', `plugins.my-tools.port=${port}`,
      ],
    });
    expect(() => render(plugin('9090.5'))).toThrow(/plugins\.my-tools\.port is .*must be a whole number from 1 to 65535/s);
    const docs = render(plugin('9090'));
    const service = docs.find(doc => doc.kind === 'Service' && doc.metadata?.name === 'test-whole-numbers-my-tools');
    expect(service?.spec?.ports).toEqual([expect.objectContaining({ port: 9090, targetPort: 9090 })]);
  });

  test('an external plugin (endpoint only) has no port to check', () => {
    const args = ['--set', 'plugins.ext.enabled=true', '--set', 'plugins.ext.endpoint=http://ext:9000/mcp'];
    expect(() => render({ args })).not.toThrow();
  });
});
