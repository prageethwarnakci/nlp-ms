/**
 * Unit Test: the plugin's request body limit follows the server's body cap (GitHub issue #643, OpenSpec change
 * limit-plugin-execute-body).
 *
 * The chart sets AGENTIC_TOOLS_MAX_BODY_BYTES on the agentic-tools plugin: the server's cap for the configured
 * knowledge.validation (requestBodyLimitBytes, src/interfaces/request-limits.ts) and 1 MiB for what the plugin call
 * adds to an ingest (the embedding and the payload fields), never below the plugin's own default of 65,011,712. So
 * whatever the server accepts fits in the plugin's calls, and raising the content limit raises both.
 */
import { describe, expect, test } from 'vitest';
import * as yaml from 'js-yaml';
import { requestBodyLimitBytes } from '../../../src/interfaces/request-limits';
import { helmTemplateDocs } from './_helpers/helm-template';

const ENV_NAME = 'AGENTIC_TOOLS_MAX_BODY_BYTES';
const CONTENT_MAX_ENV = 'KNOWLEDGE_CONTENT_MAX_LENGTH';
/** 6 × 10,485,760 + 2 × 1,048,576, the default of the plugin itself. */
const DEFAULT_LIMIT = '65011712';
const ONE_MIB = 1_048_576;

interface EnvEntry {
  name: string;
  value?: string;
}

interface K8sResource {
  kind: string;
  metadata: { name: string };
  spec?: { template?: { spec?: { containers?: Array<{ env?: EnvEntry[] }> } } };
}

/** Every env entry of the limit on the Deployment of `plugin`. */
function limitEntries(
  values: Record<string, unknown> = {},
  plugin = 'agentic-tools',
  args: string[] = []
): EnvEntry[] {
  const docs = helmTemplateDocs({
    values: yaml.dump(values),
    args,
  }) as K8sResource[];
  const deployment = docs.find(
    doc =>
      doc.kind === 'Deployment' &&
      doc.metadata.name === `test-release-${plugin}`
  );
  expect(
    deployment,
    `the Deployment of ${plugin} must be rendered`
  ).toBeDefined();
  const env = deployment!.spec!.template!.spec!.containers![0].env ?? [];
  return env.filter(entry => entry.name === ENV_NAME);
}

/** The content limit env of the server container, a later entry winning, as Kubernetes reads it. */
function serverContentEnv(
  values: Record<string, unknown>
): Record<string, string | undefined> {
  const docs = helmTemplateDocs({
    values: yaml.dump(values),
  }) as K8sResource[];
  const server = docs.find(
    doc =>
      doc.kind === 'Deployment' && doc.metadata.name === 'test-release-nlp-ms'
  );
  expect(server, 'the Deployment of the server must be rendered').toBeDefined();
  const env = server!.spec!.template!.spec!.containers![0].env ?? [];
  return Object.fromEntries(
    env
      .filter(entry => entry.name === CONTENT_MAX_ENV)
      .map(entry => [entry.name, entry.value])
  );
}

const withMaximum = (maxContentLength: unknown): Record<string, unknown> => ({
  knowledge: { validation: { maxContentLength } },
});

describe.concurrent('the plugin body limit the chart sets (#643)', () => {
  test('is 65011712 with the default values: the server cap and 1 MiB', () => {
    expect(limitEntries()).toEqual([{ name: ENV_NAME, value: DEFAULT_LIMIT }]);
    expect(Number(DEFAULT_LIMIT)).toBe(requestBodyLimitBytes({}) + ONE_MIB);
  });

  test('follows a raised content limit', () => {
    const expected =
      requestBodyLimitBytes({ KNOWLEDGE_CONTENT_MAX_LENGTH: '20000000' }) +
      ONE_MIB;

    expect(expected).toBe(122_097_152);
    expect(limitEntries(withMaximum(20_000_000))).toEqual([
      { name: ENV_NAME, value: String(expected) },
    ]);
  });

  test('stays at the default when the content limit is lowered, so no call is refused that was accepted before', () => {
    expect(limitEntries(withMaximum(1000))).toEqual([
      { name: ENV_NAME, value: DEFAULT_LIMIT },
    ]);
  });

  test('stays at the default for a content limit the server does not accept', () => {
    expect(limitEntries(withMaximum('10m'))).toEqual([
      { name: ENV_NAME, value: DEFAULT_LIMIT },
    ]);
  });

  test('does not fail a render that an absurd content limit passes today, with the ingress disabled', () => {
    expect(
      limitEntries({}, 'agentic-tools', [
        '--set-string',
        'knowledge.validation.maxContentLength=99999999999999999999',
      ])
    ).toEqual([{ name: ENV_NAME, value: '6000002097152' }]);
  });

  // extraEnv is appended last to the server's env, so it wins there (review CR-001).
  test.each<[string, number | undefined, string[]]>([
    ['raises it above knowledge.validation', undefined, ['20000000']],
    [
      'raises it, the last of two entries winning',
      40_000_000,
      ['20000000', '30000000'],
    ],
    ['lowers it, down to the plugin default', 40_000_000, ['1000']],
    ['gives a value the server does not accept', undefined, ['10m']],
  ])(
    'fits every ingest the server accepts when extraEnv %s',
    (_case, maximum, overrides) => {
      const extraEnv = overrides.map(value => ({
        name: CONTENT_MAX_ENV,
        value,
      }));
      const values = {
        ...(maximum === undefined ? {} : withMaximum(maximum)),
        extraEnv,
      };

      const serverEnv = serverContentEnv(values);

      expect(serverEnv[CONTENT_MAX_ENV]).toBe(overrides.at(-1));
      expect(limitEntries(values)).toEqual([
        {
          name: ENV_NAME,
          value: String(
            Math.max(
              Number(DEFAULT_LIMIT),
              requestBodyLimitBytes(serverEnv) + ONE_MIB
            )
          ),
        },
      ]);
    }
  );

  test.each<[string, Record<string, unknown>]>([
    [
      'a Secret reference',
      { valueFrom: { secretKeyRef: { name: 'limits', key: 'max' } } },
    ],
    ['a variable reference', { value: '$(CONTENT_MAX)' }],
  ])(
    'keeps the limit of knowledge.validation, and renders, when extraEnv sets the content limit from %s',
    (_case, source) => {
      const values = {
        ...withMaximum(20_000_000),
        extraEnv: [{ name: CONTENT_MAX_ENV, ...source }],
      };

      expect(limitEntries(values)).toEqual([
        { name: ENV_NAME, value: '122097152' },
      ]);
    }
  );

  test('is rendered with plugin authentication off as well', () => {
    expect(
      limitEntries({
        plugins: { 'agentic-tools': { auth: { enabled: false } } },
      })
    ).toEqual([{ name: ENV_NAME, value: DEFAULT_LIMIT }]);
  });

  test('gives way to the same name in plugins.agentic-tools.env, and is not repeated', () => {
    const env = [{ name: ENV_NAME, value: '1048576' }];

    expect(limitEntries({ plugins: { 'agentic-tools': { env } } })).toEqual(
      env
    );
  });

  test('is not given to another plugin', () => {
    const plugins = {
      other: {
        enabled: true,
        image: { repository: 'example.com/other', tag: '1' },
        port: 9090,
      },
    };

    expect(limitEntries({ plugins }, 'other')).toEqual([]);
  });
});
