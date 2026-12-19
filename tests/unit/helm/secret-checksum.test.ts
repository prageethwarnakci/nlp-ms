/**
 * A credential changed or removed through the Helm values rolls the server pods (GitHub issue #704).
 *
 * The server reads the chart's Secret through `secretKeyRef`, which is read when a pod starts, and a changed Secret restarts
 * nothing by itself. With a chart-owned Secret the server's pod template therefore carries `checksum/secrets`, a slow hash of
 * what the Secret holds, so `helm upgrade` replaces the pods when a value changes or goes. The two plugin tokens have their own
 * annotation, `checksum/plugin-auth` (#619). A Secret the operator owns cannot be hashed, so there is no annotation for it.
 *
 * Every value here is made up. Validates Helm template rendering only; what a cluster does with the annotation is Kubernetes'.
 */

import { createHash, randomBytes } from 'node:crypto';
import * as yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { helmTemplateDocs, type HelmTemplateOptions } from './_helpers/helm-template';

interface EnvEntry {
  name: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string } };
}
interface Doc {
  kind: string;
  metadata: { name: string };
  data?: Record<string, string>;
  spec?: { template?: { metadata?: { annotations?: Record<string, string> }; spec: { containers: { env?: EnvEntry[] }[] } } };
}

const RELEASE = 'test-release';
const SERVER = `${RELEASE}-nlp-ms`;
const PLUGIN = `${RELEASE}-agentic-tools`;
const SECRET = 'nlp-ms-secrets';
const ANNOTATION = 'checksum/secrets';
const PLUGIN_ANNOTATION = 'checksum/plugin-auth';

/** Every credential of the chart's Secret that has no annotation of its own: the path under `secrets`, and its default key. */
const CREDENTIALS = [
  { path: ['auth', 'token'], key: 'auth-token' },
  { path: ['anthropic', 'apiKey'], key: 'anthropic-api-key' },
  { path: ['openai', 'apiKey'], key: 'openai-api-key' },
  { path: ['aiProviderKey'], key: 'ai-provider-key' },
  { path: ['customEmbeddings', 'apiKey'], key: 'custom-embeddings-api-key' },
  { path: ['dispatchToken', 'token'], key: 'dispatch-token-secret' },
  { path: ['icMsBearerToken', 'token'], key: 'ic-ms-bearer-token' },
  { path: ['idMsBearerToken', 'token'], key: 'id-ms-bearer-token' },
];
const PLUGIN_KEYS = ['plugin-server-token', 'plugin-worker-token'];

const pluginTokens = () => ({
  pluginServerToken: { token: randomBytes(32).toString('hex') },
  pluginWorkerToken: { token: randomBytes(32).toString('hex') },
});
/** One pair for the whole file, so two renders differ only in what a test changes. */
const TOKENS = pluginTokens();

/** The `secrets` value holding `value` at each of these paths. */
function secretValues(paths: string[][], value: (path: string[]) => string): Record<string, unknown> {
  const secrets: Record<string, unknown> = {};
  for (const path of paths) {
    const parent = path.slice(0, -1).reduce((node, part) => (node[part] ??= {}) as Record<string, unknown>, secrets);
    parent[path[path.length - 1]] = value(path);
  }
  return secrets;
}
const madeUp = (path: string[]): string => `made-up-${path.join('-')}-value`;
const ALL = CREDENTIALS.map(c => c.path);

function render(values: Record<string, unknown>, options: HelmTemplateOptions = {}): Doc[] {
  return helmTemplateDocs<Doc>({ release: RELEASE, ...options, values: yaml.dump(values) });
}
/** A release whose chart owns the Secret, plugin authentication on (its default). */
const chartOwned = (secrets: Record<string, unknown>, more: Record<string, unknown> = {}, options: HelmTemplateOptions = {}): Doc[] =>
  render({ secrets: { ...TOKENS, ...secrets }, ...more }, options);

const deployment = (docs: Doc[], name: string): Doc => {
  const found = docs.find(doc => doc.kind === 'Deployment' && doc.metadata.name === name);
  expect(found, `no Deployment ${name}`).toBeDefined();
  return found as Doc;
};
const annotations = (docs: Doc[], name = SERVER): Record<string, string> => deployment(docs, name).spec?.template?.metadata?.annotations ?? {};
const checksum = (docs: Doc[]): string | undefined => annotations(docs)[ANNOTATION];
const chartSecret = (docs: Doc[]): Doc | undefined => docs.find(doc => doc.kind === 'Secret' && doc.metadata.name === SECRET);
/** The keys of the Secret `secrets.name` that the server's environment reads. */
const serverKeys = (docs: Doc[]): string[] =>
  (deployment(docs, SERVER).spec?.template?.spec.containers[0].env ?? [])
    .flatMap(entry => (entry.valueFrom?.secretKeyRef?.name === SECRET ? [entry.valueFrom.secretKeyRef.key] : []));

describe.concurrent('a changed or removed secrets.* value rolls the server (#704)', () => {
  it('puts checksum/secrets on the server pod template when the chart owns the Secret', () => {
    expect(checksum(chartOwned(secretValues(ALL, madeUp)))).toMatch(/^[0-9a-f]{64}$/);
  });

  it.each(CREDENTIALS)('secrets $key alone is enough for the annotation, and changing it changes it', ({ path }) => {
    const before = checksum(chartOwned(secretValues([path], madeUp)));
    const after = checksum(chartOwned(secretValues([path], p => `${madeUp(p)}-rotated`)));

    expect(before).toBeDefined();
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
  });

  it.each(CREDENTIALS)('removing secrets $key while others stay changes the annotation', ({ path }) => {
    const all = checksum(chartOwned(secretValues(ALL, madeUp)));
    const without = checksum(chartOwned(secretValues(ALL.filter(other => other !== path), madeUp)));

    expect(without).toBeDefined();
    expect(without).not.toBe(all);
  });

  it('removing the last credential removes the annotation, so the pod template changes', () => {
    expect(checksum(chartOwned(secretValues([['auth', 'token']], madeUp)))).toBeDefined();
    expect(checksum(chartOwned({}))).toBeUndefined();
  });

  it('is the same for the same values, whatever else of the release changes', () => {
    const secrets = secretValues(ALL, madeUp);
    const first = checksum(chartOwned(secrets));

    expect(checksum(chartOwned(secrets))).toBe(first);
    // Labels and annotations of the Secret are not credentials, and neither is anything outside `secrets`.
    expect(checksum(chartOwned(secrets, { annotations: { 'example.com/owner': 'platform' }, ai: { model: 'another-model' } }))).toBe(first);
  });

  it('covers every key of the Secret that the server reads: its own two plugin keys by checksum/plugin-auth', () => {
    const read = serverKeys(chartOwned(secretValues(ALL, madeUp)));

    expect(read.length).toBeGreaterThan(CREDENTIALS.length - 1);
    expect(read.filter(key => !CREDENTIALS.some(c => c.key === key) && !PLUGIN_KEYS.includes(key))).toEqual([]);
  });

  it('leaves a changed plugin token to checksum/plugin-auth', () => {
    const secrets = secretValues([['auth', 'token']], madeUp);
    const before = annotations(chartOwned(secrets));
    const after = annotations(render({ secrets: { ...pluginTokens(), ...secrets } }));

    expect(after[PLUGIN_ANNOTATION]).not.toBe(before[PLUGIN_ANNOTATION]);
    expect(after[ANNOTATION]).toBe(before[ANNOTATION]);
  });

  it('is there with plugin authentication off, which has no annotation of its own', () => {
    const off = { plugins: { 'agentic-tools': { auth: { enabled: false } } } };
    const before = annotations(render({ secrets: secretValues([['auth', 'token']], madeUp), ...off }));
    const after = annotations(render({ secrets: secretValues([['auth', 'token']], () => 'rotated'), ...off }));

    expect(before[PLUGIN_ANNOTATION]).toBeUndefined();
    expect(before[ANNOTATION]).toBeDefined();
    expect(after[ANNOTATION]).not.toBe(before[ANNOTATION]);
  });

  // A plugin token's key name is free for another credential when that token is not used (authentication off or the plugin
  // disabled, and no token supplied): the chart renders such a release, so the value under that name has to be hashed.
  const unused = [
    { why: 'authentication off', plugin: { auth: { enabled: false } } },
    { why: 'the plugin disabled', plugin: { enabled: false } },
  ];
  it.each(PLUGIN_KEYS.flatMap(keyName => unused.map(u => ({ keyName, ...u }))))(
    'covers a credential stored under $keyName with $why',
    ({ keyName, plugin }) => {
      const release = (token: string | undefined): Doc[] =>
        render({
          secrets: { auth: { keyName, ...(token ? { token } : {}) }, aiProviderKey: 'made-up-provider-key' },
          plugins: { 'agentic-tools': plugin },
        });
      const before = release('made-up-token');

      expect(serverKeys(before)).toContain(keyName);
      expect(checksum(before)).toBeDefined();
      expect(checksum(release('rotated-token'))).not.toBe(checksum(before));
      expect(checksum(release(undefined))).not.toBe(checksum(before));
    },
  );

  it('is not rendered when the operator owns the Secret: the chart renders none and cannot hash it', () => {
    const docs = render({});

    expect(chartSecret(docs)).toBeUndefined();
    expect(checksum(docs)).toBeUndefined();
  });

  it('is only on the server: the plugin reads none of these credentials', () => {
    const docs = chartOwned(secretValues(ALL, madeUp));

    expect(annotations(docs, PLUGIN)[ANNOTATION]).toBeUndefined();
  });

  it('holds no credential and no plain hash of one, which a guess could be checked against', () => {
    const token = 'weak-auth-token';
    const docs = chartOwned({ auth: { token } });
    const value = checksum(docs) as string;
    const data = chartSecret(docs)?.data ?? {};
    const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

    const guesses = [token, data['auth-token'], JSON.stringify({ 'auth-token': data['auth-token'] }), JSON.stringify({ 'auth-token': token })];
    expect(guesses.map(sha256)).not.toContain(value);
    expect(value).not.toContain(token);
  });

  it('differs between two releases that hold the same credentials, so they cannot be matched up', () => {
    const secrets = secretValues([['auth', 'token']], madeUp);

    expect(checksum(chartOwned(secrets, {}, { args: ['--namespace', 'other'] }))).not.toBe(checksum(chartOwned(secrets)));
  });
});
