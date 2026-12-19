/**
 * Unit Test: what the chart's pod specs hold that a reader of pods should not get (GitHub issues #717 and #660).
 *
 * #717: the plugin's ServiceAccount may `get` and `list` pods in the release namespace (GitHub #642), and a pod spec shows
 * every literal env `value`. The chart wrote two values that can hold credentials that way: the URL of an external Redis
 * (`cache.external.url`, a `rediss://` URI with basic-auth credentials) and the custom LLM headers
 * (`ai.customEndpoint.headers`, which can hold an API key). The server now takes both through a `secretKeyRef`: from a Secret
 * the chart renders for a value given in its values, or from a Secret of the operator's (`existingSecret`).
 *
 * #660: the server, Redis and local-embeddings pods never call the Kubernetes API and must not mount a ServiceAccount token.
 *
 * Validates Helm template rendering only (no live cluster); what an upgrade does on a real API server is in
 * tests/integration/infrastructure/chart-pod-credentials.test.ts. Every credential here is made up.
 */

import { describe, expect, test } from 'vitest';
import * as yaml from 'js-yaml';
import { helmTemplateDocs, runHelmTemplate, type HelmTemplateOptions } from './_helpers/helm-template';

interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } };
}

interface Container {
  name: string;
  env?: EnvVar[];
  args?: string[];
  command?: string[];
}

interface PodSpec {
  serviceAccountName?: string;
  automountServiceAccountToken?: boolean;
  containers: Container[];
  initContainers?: Container[];
}

interface PodTemplate {
  metadata?: { annotations?: Record<string, string> };
  spec: PodSpec;
}

interface Doc {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  data?: Record<string, string>;
  stringData?: Record<string, string>;
  spec?: { template?: PodTemplate; jobTemplate?: { spec: { template: PodTemplate } } };
}

const RELEASE = 'test-release';
const FULLNAME = `${RELEASE}-nlp-ms`;
/** The Secret the chart renders for the values that hold credentials and reach a pod only through it. */
const ENV_SECRET = `${FULLNAME}-env-credentials`;
const CHECKSUM_ANNOTATION = 'checksum/env-credentials';

const REDIS_URL = 'rediss://made-up-user:made-up-redis-password@managed-redis.example.internal:6379';
const HEADERS = '{"Authorization":"Bearer made-up-proxy-key","X-Tenant":"acme"}';
const EXTERNAL_REDIS = { cache: { enabled: false, external: { url: REDIS_URL } } };
const WITH_HEADERS = { ai: { customEndpoint: { enabled: true, baseURL: 'https://llm.example.internal/v1', headers: HEADERS } } };

/** Render with a values object on stdin, so no value goes through `--set`'s own parsing. */
function render(values: Record<string, unknown> = {}, options: HelmTemplateOptions = {}): Doc[] {
  return helmTemplateDocs<Doc>({ ...options, values: yaml.dump(values) });
}

const podTemplateOf = (doc: Doc): PodTemplate | undefined => doc.spec?.jobTemplate?.spec.template ?? doc.spec?.template;

const deployment = (docs: Doc[], name: string): Doc => {
  const found = docs.find(doc => doc.kind === 'Deployment' && doc.metadata.name === name);
  if (!found) throw new Error(`no Deployment ${name} in the render`);
  return found;
};

const server = (docs: Doc[]): PodTemplate => podTemplateOf(deployment(docs, FULLNAME)) as PodTemplate;

const serverEnv = (docs: Doc[], name: string): EnvVar[] => server(docs).spec.containers[0].env?.filter(entry => entry.name === name) ?? [];

const envSecret = (docs: Doc[]): Doc | undefined => docs.find(doc => doc.kind === 'Secret' && doc.metadata.name === ENV_SECRET);

const decoded = (secret: Doc | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(secret?.data ?? {}).map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf-8')]));

const checksumOf = (docs: Doc[]): string | undefined => server(docs).metadata?.annotations?.[CHECKSUM_ANNOTATION];

const reference = (name: string, key: string) => ({ valueFrom: { secretKeyRef: { name, key } } });

describe.concurrent('chart pod specs take credential-bearing values from a Secret (#717)', () => {
  test('the URL of an external Redis reaches the server through a Secret the chart renders, not as a literal', () => {
    const docs = render(EXTERNAL_REDIS);

    expect(serverEnv(docs, 'REDIS_URL')).toEqual([{ name: 'REDIS_URL', ...reference(ENV_SECRET, 'redis-url') }]);
    expect(decoded(envSecret(docs))).toEqual({ 'redis-url': REDIS_URL });
    expect(envSecret(docs)).not.toHaveProperty('stringData');
  });

  test('the custom LLM headers reach the server through the same kind of Secret', () => {
    const docs = render(WITH_HEADERS);

    expect(serverEnv(docs, 'CUSTOM_LLM_HEADERS')).toEqual([
      { name: 'CUSTOM_LLM_HEADERS', ...reference(ENV_SECRET, 'custom-llm-headers') },
    ]);
    expect(decoded(envSecret(docs))).toEqual({ 'custom-llm-headers': HEADERS });
    expect(envSecret(docs)).not.toHaveProperty('stringData');
  });

  test('both together are two keys of one Secret, and the bytes are those of the values', () => {
    const url = ' rediss://u:p"a\'s\\s$word-café@host:6379 ';
    const docs = render({ ...WITH_HEADERS, cache: { enabled: false, external: { url } } });

    expect(decoded(envSecret(docs))).toEqual({ 'redis-url': url, 'custom-llm-headers': HEADERS });
  });

  test('a Secret of the operator\'s is referred to, and the chart renders none of its own', () => {
    const docs = render({
      cache: { enabled: false, external: { existingSecret: { name: 'my-redis', key: 'uri' } } },
      ai: { customEndpoint: { enabled: true, headersExistingSecret: { name: 'my-llm', key: 'headers-json' } } },
    });

    expect(serverEnv(docs, 'REDIS_URL')).toEqual([{ name: 'REDIS_URL', ...reference('my-redis', 'uri') }]);
    expect(serverEnv(docs, 'CUSTOM_LLM_HEADERS')).toEqual([{ name: 'CUSTOM_LLM_HEADERS', ...reference('my-llm', 'headers-json') }]);
    expect(envSecret(docs)).toBeUndefined();
    expect(checksumOf(docs)).toBeUndefined();
  });

  test('the key of the operator\'s Secret defaults to redis-url and custom-llm-headers', () => {
    const docs = render({
      cache: { enabled: false, external: { existingSecret: { name: 'my-redis' } } },
      ai: { customEndpoint: { enabled: true, headersExistingSecret: { name: 'my-llm' } } },
    });

    expect(serverEnv(docs, 'REDIS_URL')).toEqual([{ name: 'REDIS_URL', ...reference('my-redis', 'redis-url') }]);
    expect(serverEnv(docs, 'CUSTOM_LLM_HEADERS')).toEqual([
      { name: 'CUSTOM_LLM_HEADERS', ...reference('my-llm', 'custom-llm-headers') },
    ]);
  });

  test('one value from the chart and one from the operator: the chart\'s Secret holds only the chart\'s', () => {
    const docs = render({ ...WITH_HEADERS, cache: { enabled: false, external: { existingSecret: { name: 'my-redis' } } } });

    expect(serverEnv(docs, 'REDIS_URL')).toEqual([{ name: 'REDIS_URL', ...reference('my-redis', 'redis-url') }]);
    expect(decoded(envSecret(docs))).toEqual({ 'custom-llm-headers': HEADERS });
  });

  test('values stored before the existingSecret keys existed (helm upgrade --reuse-values) still render', () => {
    // --reuse-values puts the old release's values in place of this chart's defaults, so the new keys are not there at all:
    // a null removes a default, which is the same to a template.
    const docs = helmTemplateDocs<Doc>({
      setJson: ['cache.external.existingSecret=null', 'ai.customEndpoint.headersExistingSecret=null'],
      values: yaml.dump({ ...EXTERNAL_REDIS, ...WITH_HEADERS }),
    });

    expect(serverEnv(docs, 'REDIS_URL')).toEqual([{ name: 'REDIS_URL', ...reference(ENV_SECRET, 'redis-url') }]);
    expect(serverEnv(docs, 'CUSTOM_LLM_HEADERS')).toEqual([
      { name: 'CUSTOM_LLM_HEADERS', ...reference(ENV_SECRET, 'custom-llm-headers') },
    ]);
  });

  test('the in-cluster Redis URL holds no credential and stays a literal, whatever cache.external holds', () => {
    const docs = render({ cache: { enabled: true, external: { url: REDIS_URL, existingSecret: { name: 'my-redis' } } } });

    expect(serverEnv(docs, 'REDIS_URL')).toEqual([
      { name: 'REDIS_URL', value: `redis://${FULLNAME}-audit-cache.default.svc.cluster.local:6379` },
    ]);
    expect(envSecret(docs)).toBeUndefined();
    expect(checksumOf(docs)).toBeUndefined();
  });

  test('with no URL and no Secret for an external Redis, REDIS_URL stays empty as before', () => {
    const docs = render({ cache: { enabled: false } });

    expect(serverEnv(docs, 'REDIS_URL')).toEqual([{ name: 'REDIS_URL', value: '' }]);
    expect(envSecret(docs)).toBeUndefined();
  });

  test('with the custom endpoint off, the headers are not rendered and not stored', () => {
    const docs = render({ ai: { customEndpoint: { enabled: false, headers: HEADERS, headersExistingSecret: { name: 'my-llm' } } } });

    expect(serverEnv(docs, 'CUSTOM_LLM_HEADERS')).toEqual([]);
    expect(envSecret(docs)).toBeUndefined();
  });

  test.each([
    {
      name: 'cache.external.url together with cache.external.existingSecret',
      values: { cache: { enabled: false, external: { url: REDIS_URL, existingSecret: { name: 'my-redis' } } } },
      says: /cache\.external\.url and cache\.external\.existingSecret\.name are both set/,
    },
    {
      name: 'headers together with headersExistingSecret',
      values: { ai: { customEndpoint: { enabled: true, headers: HEADERS, headersExistingSecret: { name: 'my-llm' } } } },
      says: /ai\.customEndpoint\.headers and ai\.customEndpoint\.headersExistingSecret\.name are both set/,
    },
    {
      name: 'an existingSecret that is not a map',
      values: { cache: { enabled: false, external: { existingSecret: 'my-redis' } } },
      says: /cache\.external\.existingSecret is a string, but it must be a map/,
    },
    {
      name: 'a headersExistingSecret that is not a map',
      values: { ai: { customEndpoint: { enabled: true, headersExistingSecret: ['my-llm'] } } },
      says: /ai\.customEndpoint\.headersExistingSecret is a slice, but it must be a map/,
    },
    {
      name: 'secrets.name taken by the chart\'s own env Secret',
      values: { ...EXTERNAL_REDIS, secrets: { name: ENV_SECRET } },
      says: /secrets\.name is "test-release-nlp-ms-env-credentials"/,
    },
    // The chart would render a Secret of the same name holding only the headers: the URL's key would be missing.
    {
      name: 'cache.external.existingSecret.name taken by the chart\'s env Secret, beside headers the chart stores',
      values: { ...WITH_HEADERS, cache: { enabled: false, external: { existingSecret: { name: ENV_SECRET } } } },
      says: /cache\.external\.existingSecret\.name is "test-release-nlp-ms-env-credentials"/,
    },
    {
      name: 'headersExistingSecret.name taken by the chart\'s env Secret, beside a URL the chart stores',
      values: { ...EXTERNAL_REDIS, ai: { customEndpoint: { enabled: true, headersExistingSecret: { name: ENV_SECRET } } } },
      says: /ai\.customEndpoint\.headersExistingSecret\.name is "test-release-nlp-ms-env-credentials"/,
    },
    // Nothing is rendered here, so an upgrade from a release that stored the URL would delete the Secret referred to.
    {
      name: 'an existingSecret naming the chart\'s env Secret when the chart stores nothing',
      values: { cache: { enabled: false, external: { existingSecret: { name: ENV_SECRET } } } },
      says: /cache\.external\.existingSecret\.name is "test-release-nlp-ms-env-credentials"/,
    },
  ])('the render fails for $name, and prints no credential', ({ values, says }) => {
    const run = runHelmTemplate({ values: yaml.dump(values) });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(says);
    expect(run.stderr).not.toContain('made-up');
  });

  test('a changed value rolls the server pods, and the annotation that does it does not show the value', () => {
    const first = checksumOf(render(EXTERNAL_REDIS));
    const again = checksumOf(render(EXTERNAL_REDIS));
    const otherUrl = checksumOf(render({ cache: { enabled: false, external: { url: `${REDIS_URL}/1` } } }));
    const withHeaders = checksumOf(render({ ...EXTERNAL_REDIS, ...WITH_HEADERS }));

    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(again).toBe(first);
    expect(otherUrl).not.toBe(first);
    expect(withHeaders).not.toBe(first);
    expect(first).not.toContain('made-up');
  });

  test('no credential-bearing value is a literal in the env, args, command or annotations of any pod', () => {
    // Every value of this release that holds a credential, each recognisable. The plugin tokens must be 32 or more characters.
    const secret = (name: string) => `made-up-credential-${name}-0123456789abcdef`;
    const values = {
      cache: { enabled: false, external: { url: `rediss://u:${secret('redis')}@host:6379` } },
      ai: { customEndpoint: { enabled: true, baseURL: 'https://llm.example.internal/v1', headers: `{"x-key":"${secret('header')}"}` } },
      secrets: {
        auth: { token: secret('auth') },
        anthropic: { apiKey: secret('anthropic') },
        openai: { apiKey: secret('openai') },
        aiProviderKey: secret('ai'),
        customEmbeddings: { apiKey: secret('embeddings') },
        dispatchToken: { token: secret('dispatch') },
        icMsBearerToken: { token: secret('icms') },
        idMsBearerToken: { token: secret('idms') },
        pluginServerToken: { token: secret('pluginserver') },
        pluginWorkerToken: { token: secret('pluginworker') },
      },
      knowledgeSync: {
        enabled: true,
        sources: [{ name: 'docs', repository: { url: 'https://github.com/example/kb' }, basePath: 'kb', schedule: '0 * * * *' }],
      },
      localEmbeddings: { enabled: false },
    };
    const docs = render(values);

    const pods = docs.filter(doc => podTemplateOf(doc));
    // The server, the plugin, the CronJobs and Jobs: a render that lost one would check nothing for it.
    expect(pods.map(doc => doc.metadata.name)).toEqual(expect.arrayContaining([FULLNAME, `${RELEASE}-agentic-tools`]));
    expect(pods.length).toBeGreaterThanOrEqual(6);

    const literals = pods.flatMap(doc => {
      const template = podTemplateOf(doc) as PodTemplate;
      const containers = [...template.spec.containers, ...(template.spec.initContainers ?? [])];
      return [
        ...containers.flatMap(container => [
          ...(container.env ?? []).map(entry => ({ where: `${doc.metadata.name} env ${entry.name}`, text: entry.value ?? '' })),
          ...[...(container.args ?? []), ...(container.command ?? [])].map(text => ({ where: `${doc.metadata.name} args`, text })),
        ]),
        ...Object.entries({ ...doc.metadata.annotations, ...template.metadata?.annotations }).map(([key, text]) => ({
          where: `${doc.metadata.name} annotation ${key}`,
          text: String(text),
        })),
      ];
    });

    expect(literals.filter(literal => literal.text.includes('made-up-credential'))).toEqual([]);
  });
});

describe.concurrent('pods that never call the Kubernetes API mount no ServiceAccount token (#660)', () => {
  const EVERY_POD = {
    localEmbeddings: {
      enabled: true,
      image: { repository: 'ghcr.io/huggingface/text-embeddings-inference', tag: 'cpu-1.8' },
      model: 'BAAI/bge-small-en-v1.5',
    },
  };
  const OWN_POD_NAMES = [FULLNAME, `${FULLNAME}-audit-cache`, `${RELEASE}-local-embeddings`];

  test.each([
    { name: 'the chart\'s ServiceAccount', values: {} },
    { name: 'no ServiceAccount of the chart\'s (the pods run as default)', values: { serviceAccount: { create: false } } },
  ])('server, Redis and local-embeddings set automountServiceAccountToken to false with $name', ({ values }) => {
    const docs = render({ ...EVERY_POD, ...values });

    for (const name of OWN_POD_NAMES) {
      const spec = (podTemplateOf(deployment(docs, name)) as PodTemplate).spec;
      expect(spec.automountServiceAccountToken, name).toBe(false);
    }
  });

  test('the agentic-tools plugin, which calls the Kubernetes API, keeps its token', () => {
    const docs = render(EVERY_POD);
    const spec = (podTemplateOf(deployment(docs, `${RELEASE}-agentic-tools`)) as PodTemplate).spec;

    expect(spec.automountServiceAccountToken).not.toBe(false);
    expect(spec.serviceAccountName).toBeTruthy();
  });
});
