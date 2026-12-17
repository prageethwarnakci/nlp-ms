/**
 * Unit Test: the API key of an external Qdrant reaches the plugin (GitHub issue #725).
 *
 * `qdrant.external.apiKey` was read by no template, so a key-protected external Qdrant could not be configured through the
 * chart. The plugin already reads `QDRANT_API_KEY`. The chart now gives it that variable through a `secretKeyRef`, never as a
 * literal value (GitHub #717: a pod spec shows every literal env value to whoever can `get pods`):
 *  - `qdrant.external.apiKey` goes into the Secret the chart renders for this release, <fullname>-env-credentials;
 *  - `qdrant.external.existingSecret` refers to a Secret of the operator's instead.
 * Only the plugin talks to Qdrant, so no other workload gets the variable.
 *
 * Validates Helm template rendering only (no live cluster). Every credential here is made up.
 */

import { describe, expect, test } from 'vitest';
import * as yaml from 'js-yaml';
import { helmTemplateDocs, helmTemplateText, runHelmTemplate, type HelmTemplateOptions } from './_helpers/helm-template';

interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } };
}

interface PodTemplate {
  metadata?: { annotations?: Record<string, string> };
  spec: { containers: { name: string; env?: EnvVar[] }[] };
}

interface Doc {
  kind: string;
  metadata: { name: string };
  data?: Record<string, string>;
  spec?: { template?: PodTemplate; jobTemplate?: { spec: { template: PodTemplate } } };
}

const RELEASE = 'test-release';
const FULLNAME = `${RELEASE}-nlp-ms`;
const PLUGIN = `${RELEASE}-agentic-tools`;
const ENV_SECRET = `${FULLNAME}-env-credentials`;
const CHECKSUM = 'checksum/env-credentials';
const API_KEY = 'made-up-external-qdrant-key-0123456789';
const URL = 'https://qdrant.example.internal:6333';

const EXTERNAL = { qdrant: { enabled: false, external: { url: URL } } };
const withKey = (apiKey: unknown) => ({ qdrant: { enabled: false, external: { url: URL, apiKey } } });
const withExisting = (existingSecret: unknown) => ({ qdrant: { enabled: false, external: { url: URL, existingSecret } } });

/** Render with a values object on stdin, so no value goes through `--set`'s own parsing. */
function render(values: Record<string, unknown> = {}, options: HelmTemplateOptions = {}): Doc[] {
  return helmTemplateDocs<Doc>({ ...options, values: yaml.dump(values) });
}
const text = (values: Record<string, unknown>): string => helmTemplateText({ values: yaml.dump(values) });
const refused = (values: Record<string, unknown>) => runHelmTemplate({ values: yaml.dump(values) });

const podTemplateOf = (doc: Doc): PodTemplate | undefined => doc.spec?.jobTemplate?.spec.template ?? doc.spec?.template;
const find = (docs: Doc[], kind: string, name: string): Doc => {
  const found = docs.find((doc) => doc.kind === kind && doc.metadata.name === name);
  if (!found) throw new Error(`no ${kind}/${name} in the render`);
  return found;
};
const plugin = (docs: Doc[]): PodTemplate => podTemplateOf(find(docs, 'Deployment', PLUGIN)) as PodTemplate;
const server = (docs: Doc[]): PodTemplate => podTemplateOf(find(docs, 'Deployment', FULLNAME)) as PodTemplate;
const envOf = (pod: PodTemplate, name: string): EnvVar[] => pod.spec.containers[0].env?.filter((e) => e.name === name) ?? [];
const envSecret = (docs: Doc[]): Doc | undefined => docs.find((d) => d.kind === 'Secret' && d.metadata.name === ENV_SECRET);
const decoded = (secret: Doc | undefined, key: string): string =>
  Buffer.from(secret?.data?.[key] ?? '', 'base64').toString('utf-8');

/** Every workload of a render that has the variable, by name. */
const holdersOfKey = (docs: Doc[]): string[] =>
  docs
    .filter((doc) => podTemplateOf(doc)?.spec.containers.some((c) => c.env?.some((e) => e.name === 'QDRANT_API_KEY')))
    .map((doc) => `${doc.kind}/${doc.metadata.name}`);

describe('the API key of an external Qdrant (GitHub #725)', () => {
  test('a key given in the values reaches the plugin through a Secret the chart renders', () => {
    const docs = render(withKey(API_KEY));

    expect(envOf(plugin(docs), 'QDRANT_API_KEY')).toEqual([
      { name: 'QDRANT_API_KEY', valueFrom: { secretKeyRef: { name: ENV_SECRET, key: 'qdrant-api-key' } } },
    ]);
    expect(envOf(plugin(docs), 'QDRANT_URL')).toEqual([{ name: 'QDRANT_URL', value: URL }]);
    expect(decoded(envSecret(docs), 'qdrant-api-key')).toBe(API_KEY);
  });

  test('the key is in no pod spec, ConfigMap or any other object as text', () => {
    const rendered = text(withKey(API_KEY));

    expect(rendered).not.toContain(API_KEY);
    expect(rendered).toContain(Buffer.from(API_KEY).toString('base64'));
  });

  test('only the plugin gets the variable: the server and the jobs do not talk to Qdrant', () => {
    expect(holdersOfKey(render(withKey(API_KEY)))).toEqual([`Deployment/${PLUGIN}`]);
  });

  test('a changed key rolls the plugin pods, and leaves the server pods alone', () => {
    const one = render(withKey(API_KEY));
    const two = render(withKey(`${API_KEY}-rotated`));
    const same = render(withKey(API_KEY));

    const checksum = (docs: Doc[]) => plugin(docs).metadata?.annotations?.[CHECKSUM];
    expect(checksum(one)).toMatch(/^[0-9a-f]{64}$/);
    expect(checksum(same)).toBe(checksum(one));
    expect(checksum(two)).not.toBe(checksum(one));
    expect(server(one).metadata?.annotations?.[CHECKSUM]).toBeUndefined();
    expect(server(two).metadata?.annotations).toEqual(server(one).metadata?.annotations);
  });

  test("the key leaves the server's checksum of the other credentials as it was", () => {
    const redis = { cache: { enabled: false, external: { url: 'rediss://made-up:made-up@redis.example.internal:6379' } } };
    const without = render({ ...redis, ...EXTERNAL });
    const withBoth = render({ ...redis, ...withKey(API_KEY) });

    expect(server(without).metadata?.annotations?.[CHECKSUM]).toMatch(/^[0-9a-f]{64}$/);
    expect(server(withBoth).metadata?.annotations?.[CHECKSUM]).toBe(server(without).metadata?.annotations?.[CHECKSUM]);
    expect(plugin(without).metadata?.annotations?.[CHECKSUM]).toBeUndefined();
    expect(Object.keys(envSecret(withBoth)?.data ?? {}).sort()).toEqual(['qdrant-api-key', 'redis-url']);
  });

  test('a Secret of the operator\'s is referred to by name, and the chart renders none', () => {
    const docs = render(withExisting({ name: 'my-qdrant', key: 'key' }));

    expect(envOf(plugin(docs), 'QDRANT_API_KEY')).toEqual([
      { name: 'QDRANT_API_KEY', valueFrom: { secretKeyRef: { name: 'my-qdrant', key: 'key' } } },
    ]);
    expect(envSecret(docs)).toBeUndefined();
    expect(plugin(docs).metadata?.annotations?.[CHECKSUM]).toBeUndefined();
  });

  test('a Secret of the operator\'s without a key name uses qdrant-api-key', () => {
    const docs = render(withExisting({ name: 'my-qdrant' }));

    expect(envOf(plugin(docs), 'QDRANT_API_KEY')[0].valueFrom?.secretKeyRef).toEqual({ name: 'my-qdrant', key: 'qdrant-api-key' });
  });

  test('without a key the plugin gets no variable and the chart renders no Secret for it', () => {
    for (const values of [EXTERNAL, withKey(''), withExisting({ name: '' })]) {
      const docs = render(values);
      expect(holdersOfKey(docs)).toEqual([]);
      expect(envSecret(docs)).toBeUndefined();
    }
  });

  test('a release upgraded with --reuse-values from before existingSecret renders', () => {
    const docs = render(withKey(API_KEY), { setJson: ['qdrant.external.existingSecret=null'] });

    expect(envOf(plugin(docs), 'QDRANT_API_KEY')).toHaveLength(1);
  });

  test('with the Qdrant of the chart, the external key and Secret are not used', () => {
    const docs = render({ qdrant: { enabled: true, external: { apiKey: API_KEY, existingSecret: { name: 'my-qdrant' } } } });

    expect(holdersOfKey(docs)).toEqual([]);
    expect(envSecret(docs)).toBeUndefined();
  });

  test("a QDRANT_API_KEY of the operator's own under plugins.agentic-tools.env is not doubled", () => {
    const own = { name: 'QDRANT_API_KEY', valueFrom: { secretKeyRef: { name: 'by-hand', key: 'k' } } };
    const docs = render({ ...withKey(API_KEY), plugins: { 'agentic-tools': { env: [own] } } });

    expect(envOf(plugin(docs), 'QDRANT_API_KEY')).toEqual([own]);
  });

  test('a key and a Secret of the operator\'s together are refused, without printing the key', () => {
    const run = refused({ qdrant: { enabled: false, external: { url: URL, apiKey: API_KEY, existingSecret: { name: 'my-qdrant' } } } });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('qdrant.external.apiKey and qdrant.external.existingSecret.name are both set');
    expect(run.stderr).not.toContain(API_KEY);
  });

  test.each([
    ['a string', 'my-qdrant'],
    ['a list', ['my-qdrant']],
  ])('existingSecret given as %s is refused', (_shape, existingSecret) => {
    const run = refused(withExisting(existingSecret));

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('qdrant.external.existingSecret');
    expect(run.stderr).toContain('must be a map with the keys name and key');
  });

  test("a Secret of the operator's under the name of the chart's own is refused", () => {
    const run = refused(withExisting({ name: ENV_SECRET }));

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('a name the chart keeps');
  });
});
