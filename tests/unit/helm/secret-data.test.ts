/**
 * The chart-owned Secret is written with `data` (base64), never with `stringData` (GitHub issue #641).
 *
 * `helm upgrade` computes what to delete from the previous manifest and the new one. The API server stores a Secret as
 * `data`, so a key that a `stringData` manifest stops listing is deleted from a field the live object does not have, and
 * the key stays. Only a `data` manifest names the field that holds it. What an upgrade then does on a real cluster is in
 * tests/integration/infrastructure/secret-credential-removal.test.ts.
 */

import { describe, expect, it } from 'vitest';
import * as yaml from 'js-yaml';
import { helmTemplateDocs, type HelmTemplateOptions } from './_helpers/helm-template';

interface Secret {
  kind: string;
  metadata: { name: string };
  data?: Record<string, string>;
  stringData?: Record<string, string>;
}

/** Every credential the chart writes into its Secret: the value path under `secrets`, and the default key it is stored under. */
const CREDENTIALS = [
  { path: ['auth', 'token'], key: 'auth-token' },
  { path: ['anthropic', 'apiKey'], key: 'anthropic-api-key' },
  { path: ['openai', 'apiKey'], key: 'openai-api-key' },
  { path: ['aiProviderKey'], key: 'ai-provider-key' },
  { path: ['customEmbeddings', 'apiKey'], key: 'custom-embeddings-api-key' },
  { path: ['dispatchToken', 'token'], key: 'dispatch-token-secret' },
  { path: ['icMsBearerToken', 'token'], key: 'ic-ms-bearer-token' },
  { path: ['idMsBearerToken', 'token'], key: 'id-ms-bearer-token' },
  // The two plugin tokens (GitHub #619) are keys of the same Secret.
  { path: ['pluginServerToken', 'token'], key: 'plugin-server-token' },
  { path: ['pluginWorkerToken', 'token'], key: 'plugin-worker-token' },
];

/** The values that put each given value at its path under `secrets`. */
function secretValues(entries: { path: string[]; value: unknown }[]): Record<string, unknown> {
  const secrets: Record<string, unknown> = {};
  for (const { path, value } of entries) {
    const parent = path.slice(0, -1).reduce((node, part) => (node[part] ??= {}) as Record<string, unknown>, secrets);
    parent[path[path.length - 1]] = value;
  }
  return secrets;
}

/** The chart's Secret for these `secrets.*` values, or undefined when the chart renders none. */
function renderSecret(secrets: Record<string, unknown>, options: HelmTemplateOptions = {}): Secret | undefined {
  // The plugin is off: it has nothing to do with these keys, and a render guard of its own must not decide these cases.
  const values = yaml.dump({ secrets, plugins: { 'agentic-tools': { enabled: false } } });
  return helmTemplateDocs<Secret>({ ...options, values }).find(doc => doc.kind === 'Secret' && doc.metadata.name === 'nlp-ms-secrets');
}

/** The Secret's values as the pods will see them. */
const decoded = (secret: Secret | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(secret?.data ?? {}).map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf-8')]));

describe('chart-owned Secret: written with data, so an upgrade can remove a key (#641)', () => {
  it('writes every supplied credential under data, base64-encoded, and no stringData', () => {
    const secret = renderSecret(secretValues(CREDENTIALS.map(({ path, key }) => ({ path, value: `value-of-${key}` }))));

    expect(secret).not.toHaveProperty('stringData');
    expect(decoded(secret)).toEqual(Object.fromEntries(CREDENTIALS.map(({ key }) => [key, `value-of-${key}`])));
  });

  it.each(CREDENTIALS)('secrets $path alone renders the key $key and no other', ({ path, key }) => {
    const secret = renderSecret(secretValues([{ path, value: 'only-this-one' }]));

    expect(decoded(secret)).toEqual({ [key]: 'only-this-one' });
    expect(secret).not.toHaveProperty('stringData');
  });

  // The shape of a real install: the plugin is on. A hex token is itself valid base64, so written unencoded under `data`
  // it would be accepted by the API server and reach the pods as different bytes.
  it('writes the plugin tokens base64-encoded when the plugin is on', () => {
    const tokens = { server: 'a1b2c3d4'.repeat(8), worker: 'f9e8d7c6'.repeat(8) };
    const values = yaml.dump({ secrets: { pluginServerToken: { token: tokens.server }, pluginWorkerToken: { token: tokens.worker } } });
    const secret = helmTemplateDocs<Secret>({ values }).find(doc => doc.kind === 'Secret' && doc.metadata.name === 'nlp-ms-secrets');

    expect(secret).not.toHaveProperty('stringData');
    expect(decoded(secret)).toEqual({ 'plugin-server-token': tokens.server, 'plugin-worker-token': tokens.worker });
  });

  it('keeps the bytes of a value: quotes, backslashes, line breaks, $, non-ASCII text and outer spaces', () => {
    const value = ' "quoted" \'single\' back\\slash \\n $HOME `tick` line1\nline2 café ✓ ';

    expect(decoded(renderSecret({ aiProviderKey: value }))).toEqual({ 'ai-provider-key': value });
  });

  // `--set` reads a run of digits or `true` as a number or a boolean. stringData wrote them through `quote`; `b64enc` alone
  // refuses anything that is not a string, so the render of a release that has such a value must not start to fail.
  it.each([
    { set: 'secrets.auth.token=1234567890123', key: 'auth-token', value: '1234567890123' },
    { set: 'secrets.aiProviderKey=true', key: 'ai-provider-key', value: 'true' },
  ])('renders the non-string value of --set $set as its text', ({ set, key, value }) => {
    expect(decoded(renderSecret({}, { set: [set] }))).toEqual({ [key]: value });
  });

  it('writes a credential under the key name the values give it', () => {
    const secret = renderSecret({ auth: { keyName: 'my-own-auth-key', token: 't' }, aiProviderKeyName: 'my-own-ai-key', aiProviderKey: 'a' });

    expect(decoded(secret)).toEqual({ 'my-own-auth-key': 't', 'my-own-ai-key': 'a' });
  });

  it('renders no key for a credential set to the empty string', () => {
    expect(decoded(renderSecret({ aiProviderKey: 'a', auth: { token: '' } }))).toEqual({ 'ai-provider-key': 'a' });
  });

  it('renders no Secret when no credential is supplied', () => {
    expect(renderSecret({})).toBeUndefined();
  });
});
