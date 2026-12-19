/**
 * Unit Test: the chart sets PORT on every plugin container it deploys (GitHub #505, with #486)
 *
 * `plugins.<name>.port` fed the containerPort, the probes, the Service and the plugin URL, but the plugin process listens on
 * `process.env.PORT || 8080` (packages/agentic-tools/src/index.ts), so any port other than 8080 sent probes and the Service to a
 * port nothing listened on. The chart now sets `PORT` from the same validated whole number (`nlp-ms.pluginPort`, #488).
 *
 *   - A `PORT` in the plugin's own `env` wins: the chart emits no second `PORT`, so the rendered list has no duplicate name.
 *   - `envFrom` cannot be read at render time. Kubernetes lets `env` win over `envFrom`, so the chart's `PORT` wins over a `PORT`
 *     from an `envFrom` source, which keeps the process on the port the probes and the Service use.
 *   - #486: `plugins.agentic-tools.env` used to fail the render (a YAML indent mismatch with QDRANT_URL); every `env` entry now shares one indent.
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateDocs } from './_helpers/helm-template';

interface EnvVar {
  name: string;
  value?: string;
}
interface Container {
  name: string;
  env?: EnvVar[];
  envFrom?: unknown[];
  ports?: { containerPort: number }[];
}
interface Doc {
  kind: string;
  metadata: { name: string };
  spec?: { template?: { spec?: { containers?: Container[] } } };
}

const RELEASE = 'test-plugin-port';
/** A custom plugin with an image, on `port`, followed by `rest` (more keys of the same plugin, indented four spaces). */
const myTools = (rest = '', port = '9090') =>
  `plugins:\n  my-tools:\n    enabled: true\n    image: { repository: ghcr.io/x/my-tools, tag: "1.0.0" }\n    port: ${port}\n${rest}`;

/** Renders the chart with a values file (read from stdin). */
const render = (values: string): Doc[] => helmTemplateDocs<Doc>({ release: RELEASE, values });

/** Renders the chart with a values file and returns the container of the plugin Deployment named `plugin`. */
function pluginContainer(values: string, plugin = 'agentic-tools'): Container {
  const deployment = render(values).find(doc => doc.kind === 'Deployment' && doc.metadata.name === `${RELEASE}-${plugin}`);
  const container = deployment?.spec?.template?.spec?.containers?.[0];
  if (!container) throw new Error(`no ${plugin} plugin Deployment rendered`);
  return container;
}

const portEntries = (container: Container) => (container.env ?? []).filter(entry => entry.name === 'PORT');

/**
 * The two credentials the built-in plugin reads (GitHub #619, OpenSpec change authenticate-plugin-execute-calls): a default render
 * gives agentic-tools both, from the chart Secret, right after QDRANT_URL and before the plugin's own `env`, so a user entry
 * still comes last. A custom plugin gets neither (the chart wires agentic-tools only). The wiring itself is pinned in
 * plugin-auth-wiring.test.ts; this file only keeps its list of names exact.
 */
const AGENTIC_TOOLS_TOKEN_ENV = ['AGENTIC_TOOLS_SERVER_TOKEN', 'AGENTIC_TOOLS_WORKER_TOKEN'];
/** The plugin's request body limit (GitHub #643), between QDRANT_URL and the credentials; pinned in plugin-body-limit.test.ts. */
const BODY_LIMIT_ENV = 'AGENTIC_TOOLS_MAX_BODY_BYTES';

describe('the chart sets PORT from plugins.<name>.port (#505)', () => {
  test('the default port 8080 renders PORT=8080, next to QDRANT_URL and the plugin credentials (#619)', () => {
    const container = pluginContainer('');
    expect(portEntries(container)).toEqual([{ name: 'PORT', value: '8080' }]);
    expect(container.env?.map(entry => entry.name)).toEqual(['PORT', 'QDRANT_URL', BODY_LIMIT_ENV, ...AGENTIC_TOOLS_TOKEN_ENV]);
  });

  test.each([
    ['9090', 9090],
    ['"9091"', 9091],
    ['65535', 65535],
  ])('port %s renders PORT (a string, as Kubernetes requires) and the containerPort as the number %s', (port, expected) => {
    const container = pluginContainer(`plugins:\n  agentic-tools:\n    port: ${port}\n`);
    expect(portEntries(container)).toEqual([{ name: 'PORT', value: String(expected) }]);
    expect(container.ports).toEqual([expect.objectContaining({ containerPort: expected })]);
  });

  test('a custom plugin image gets PORT too, not only agentic-tools', () => {
    const container = pluginContainer(myTools(), 'my-tools');
    expect(container.env).toEqual([{ name: 'PORT', value: '9090' }]);
  });

  test('a PORT in the plugin env wins and is not duplicated, for agentic-tools and for a custom plugin', () => {
    const env = '    env:\n      - { name: PORT, value: "7000" }\n      - { name: FOO, value: bar }\n';
    expect(pluginContainer(`plugins:\n  agentic-tools:\n    port: 9090\n${env}`).env).toEqual([
      expect.objectContaining({ name: 'QDRANT_URL' }),
      expect.objectContaining({ name: BODY_LIMIT_ENV }),
      ...AGENTIC_TOOLS_TOKEN_ENV.map(name => expect.objectContaining({ name })),
      { name: 'PORT', value: '7000' },
      { name: 'FOO', value: 'bar' },
    ]);
    expect(pluginContainer(myTools(env), 'my-tools').env).toEqual([
      { name: 'PORT', value: '7000' },
      { name: 'FOO', value: 'bar' },
    ]);
  });

  test('a PORT from envFrom does not stop the chart setting its own, which wins over envFrom in Kubernetes', () => {
    const container = pluginContainer('plugins:\n  agentic-tools:\n    port: 9090\n    envFrom:\n      - configMapRef: { name: agentic-tools-port }\n');
    expect(portEntries(container)).toEqual([{ name: 'PORT', value: '9090' }]);
    expect(container.envFrom).toEqual([{ configMapRef: { name: 'agentic-tools-port' } }]);
  });

  test('a variable named like PORT but not PORT (PORTAL, MY_PORT) does not stop the chart setting PORT', () => {
    const container = pluginContainer(myTools('    env:\n      - { name: PORTAL, value: "1" }\n      - { name: MY_PORT, value: "2" }\n'), 'my-tools');
    expect(portEntries(container)).toEqual([{ name: 'PORT', value: '9090' }]);
  });

  test('only the exact, case-sensitive name PORT counts: port, Port and PORT_ in env do not stop the chart setting PORT', () => {
    // Linux env names are case-sensitive and the plugin reads process.env.PORT, so a lower-case `port` is a different variable.
    const env = '    env:\n      - { name: port, value: "1" }\n      - { name: Port, value: "2" }\n      - { name: PORT_, value: "3" }\n';
    const container = pluginContainer(myTools(env), 'my-tools');
    expect(portEntries(container)).toEqual([{ name: 'PORT', value: '9090' }]);
    expect(container.env?.map(entry => entry.name)).toEqual(['PORT', 'port', 'Port', 'PORT_']);
  });

  test('a user env entry that reads PORT from a Secret (valueFrom) still wins', () => {
    const env = '    env:\n      - name: PORT\n        valueFrom:\n          secretKeyRef: { name: s, key: p }\n';
    const container = pluginContainer(myTools(env), 'my-tools');
    expect(container.env).toEqual([{ name: 'PORT', valueFrom: { secretKeyRef: { name: 's', key: 'p' } } }]);
  });
});

describe('only a plugin with an image and enabled is deployed, so only it gets PORT (boundaries of #505)', () => {
  const deployments = (values: string): string[] =>
    render(values)
      .filter(doc => doc.kind === 'Deployment')
      .map(doc => doc.metadata.name);

  test('an endpoint-only (external) plugin gets no Deployment, even with an env block', () => {
    const names = deployments('plugins:\n  ext:\n    enabled: true\n    endpoint: http://ext.example.com:9000\n    env:\n      - { name: FOO, value: bar }\n');
    expect(names).not.toContain(`${RELEASE}-ext`);
  });

  test('a disabled plugin with an image gets no Deployment', () => {
    const names = deployments(myTools().replace('enabled: true', 'enabled: false'));
    expect(names).not.toContain(`${RELEASE}-my-tools`);
  });

  test('a plugin with both an endpoint and an image gets a Deployment with PORT', () => {
    const values = myTools('    endpoint: http://my-tools.example.com:9090\n');
    expect(deployments(values)).toContain(`${RELEASE}-my-tools`);
    expect(pluginContainer(values, 'my-tools').env).toEqual([{ name: 'PORT', value: '9090' }]);
  });
});

describe('plugin env entries share one indent with the built-in ones (#486)', () => {
  test('plugins.agentic-tools.env renders next to QDRANT_URL', () => {
    const container = pluginContainer('plugins:\n  agentic-tools:\n    env:\n      - { name: FOO, value: bar }\n');
    expect(container.env?.map(entry => entry.name)).toEqual(['PORT', 'QDRANT_URL', BODY_LIMIT_ENV, ...AGENTIC_TOOLS_TOKEN_ENV, 'FOO']);
  });

  test('plugins.<other>.env still renders', () => {
    const container = pluginContainer(myTools('    env:\n      - { name: FOO, value: bar }\n'), 'my-tools');
    expect(container.env?.map(entry => entry.name)).toEqual(['PORT', 'FOO']);
  });
});

describe('an invalid port still fails the render (#488)', () => {
  test.each(['abc', '0', '65536', '8080.5', 'null', 'true'])('refuses %s and names the plugin', port => {
    expect(() => pluginContainer(`plugins:\n  agentic-tools:\n    port: ${port}\n`)).toThrow(/plugins\.agentic-tools\.port/);
  });

  test('a custom plugin with a bad port fails too, even with its own PORT in env', () => {
    const env = '    env:\n      - { name: PORT, value: "7000" }\n';
    expect(() => pluginContainer(myTools(env, '70000'), 'my-tools')).toThrow(/plugins\.my-tools\.port/);
  });
});
