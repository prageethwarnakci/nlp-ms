/**
 * Unit Test: the chart wires one credential to every workload that calls the agentic-tools plugin (GitHub #619)
 *
 * OpenSpec change authenticate-plugin-execute-calls (design D6, D7, D9; spec plugin-execute-authentication, requirement "The chart
 * wires one credential to every workload that calls the plugin"). The plugin now refuses `POST /execute` without a bearer token, so
 * the chart must give the plugin its two credentials, and each caller the one of its own class:
 *
 *   plugin Deployment        AGENTIC_TOOLS_SERVER_TOKEN and AGENTIC_TOOLS_WORKER_TOKEN, secretKeyRefs, not optional
 *   server Deployment        PLUGIN_AUTH_AGENTIC_TOOLS from the server key; tokenEnvVar in the plugins ConfigMap;
 *                            KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME with the worker key name (the ingest Job's own entry)
 *   KB sync CronJob + hook   PLUGIN_AUTH_AGENTIC_TOOLS from the worker key; tokenEnvVar in NLP_MS_PLUGINS_CONFIG
 *   KB reconcile CronJob     the same
 *
 * The Secret has one owner per release (design D7): the chart when any credential value is supplied, the operator when none is.
 * Where the chart owns it and authentication is on, the render fails unless both token values are supplied and differ.
 *
 * Token values here are random per run and never printed: a test compares them by boolean and reports object names, so a failing
 * assertion cannot carry one into the log. They reach helm on stdin (a values file), never in its argument list.
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { runHelmTemplate, helmTemplateText, parseYamlDocs, type HelmTemplateOptions } from './_helpers/helm-template';
import { loadAuthConfig, SERVER_TOKEN_ENV, WORKER_TOKEN_ENV } from '../../../packages/agentic-tools/src/auth';
import { PluginClient } from '../../../src/core/plugin-client';
import type { Logger } from '../../../src/core/error-handling';

interface SecretKeyRef {
  name: string;
  key: string;
  optional?: boolean;
}
interface EnvEntry {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: SecretKeyRef };
}
interface Container {
  name: string;
  env?: EnvEntry[];
}
interface PodTemplate {
  metadata?: { labels?: Record<string, string>; annotations?: Record<string, string> };
  spec: { containers: Container[] };
}
interface Doc {
  kind: string;
  metadata: { name: string; annotations?: Record<string, string> };
  data?: Record<string, string>;
  stringData?: Record<string, string>;
  spec?: { template?: PodTemplate; jobTemplate?: { spec: { template: PodTemplate } } };
}
interface PluginEntry {
  name: string;
  url: string;
  required?: boolean;
  tokenEnvVar?: string;
}
interface Rendered {
  docs: Doc[];
  text: string;
}

const RELEASE = 'test-auth';
const FULLNAME = `${RELEASE}-nlp-ms`;
const PLUGIN_DEPLOYMENT = `${RELEASE}-agentic-tools`;
const SECRET_NAME = 'nlp-ms-secrets';
const SERVER_KEY = 'plugin-server-token';
const WORKER_KEY = 'plugin-worker-token';
const CLIENT_ENV = 'PLUGIN_AUTH_AGENTIC_TOOLS';
const CHECKSUM_ANNOTATION = 'checksum/plugin-auth';
const CHART_DIR = path.resolve(__dirname, '../../../charts');

/**
 * The changelog fragment that five tests below pin. The CI mirror holds code only, no changelog.d/ (GitHub #833), so there those tests
 * skip, as the knowledge base tests do when no knowledge base is present. Here the fragment is present and they run.
 */
const AUTH_FRAGMENT = path.resolve(CHART_DIR, '../changelog.d/619-plugin-execute-auth.breaking.md');
const hasAuthFragment = fs.existsSync(AUTH_FRAGMENT);

/** One random 64-hex token (what `openssl rand -hex 32` gives, and what the plugin requires: 32 or more visible-ASCII characters). */
const newToken = (): string => randomBytes(32).toString('hex');
const SERVER_TOKEN = newToken();
const WORKER_TOKEN = newToken();
const OTHER_TOKEN = newToken();

/** The values file that supplies the plugin tokens: given to helm on stdin, so a token is never in its argument list. */
function tokenValues(tokens: { server?: string; worker?: string }): string {
  const lines = ['secrets:'];
  if (tokens.server !== undefined) lines.push('  pluginServerToken:', `    token: "${tokens.server}"`);
  if (tokens.worker !== undefined) lines.push('  pluginWorkerToken:', `    token: "${tokens.worker}"`);
  return `${lines.join('\n')}\n`;
}
const BOTH_TOKENS = tokenValues({ server: SERVER_TOKEN, worker: WORKER_TOKEN });

/** A values set that renders the KB sync CronJob and its hook Job, so all four callers are in the render. */
const KB_SYNC = [
  'knowledgeSync.enabled=true',
  'knowledgeSync.sources[0].name=ops',
  'knowledgeSync.sources[0].repository.url=https://github.com/example/kb',
  'knowledgeSync.sources[0].repository.secretRef.name=nlp-ms-secrets',
  'knowledgeSync.sources[0].repository.secretRef.key=git-token',
  'knowledgeSync.sources[0].basePath=baseline/nlp-kb',
  'knowledgeSync.sources[0].schedule=0 */6 * * *',
];

/** The values a release upgraded with `--reuse-values` from before this change has: the new keys are absent (helm drops a key set to null). */
const REUSE_VALUES_SHAPE = [
  'plugins.agentic-tools.auth=null',
  'plugins.agentic-tools.networkPolicy=null',
  'secrets.pluginServerToken=null',
  'secrets.pluginWorkerToken=null',
];

const AUTH_OFF = 'plugins.agentic-tools.auth.enabled=false';

const renders = new Map<string, Rendered>();
/** `helm template` of the chart with the KB sync on (so every caller renders), plus `options`. Cached: a render is about 50 ms. */
function render(options: HelmTemplateOptions = {}): Rendered {
  const key = JSON.stringify(options);
  const cached = renders.get(key);
  if (cached) return cached;
  const text = helmTemplateText({ release: RELEASE, ...options, set: [...KB_SYNC, ...(options.set ?? [])] });
  const rendered = { docs: parseYamlDocs(text) as Doc[], text };
  renders.set(key, rendered);
  return rendered;
}

/** A render the chart refuses: status, and the chart's own message. */
function refused(options: HelmTemplateOptions = {}): { status: number | null; stderr: string } {
  const run = runHelmTemplate({ release: RELEASE, ...options, set: [...KB_SYNC, ...(options.set ?? [])] });
  return { status: run.status, stderr: run.stderr };
}

const find = (docs: Doc[], kind: string, name: string): Doc | undefined => docs.find((doc) => doc.kind === kind && doc.metadata.name === name);
const secretOf = (docs: Doc[], name = SECRET_NAME): Doc | undefined => find(docs, 'Secret', name);
/** The values of a chart Secret as the pods will see them. The chart writes `data`, never `stringData` (GitHub #641). */
const storedIn = (secret: Doc | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(secret?.data ?? {}).map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf-8')]));
const podTemplateOf = (doc: Doc | undefined): PodTemplate | undefined => doc?.spec?.jobTemplate?.spec.template ?? doc?.spec?.template;
const containerOf = (doc: Doc | undefined, name: string): Container | undefined => podTemplateOf(doc)?.spec.containers.find((c) => c.name === name);
const envEntry = (container: Container | undefined, name: string): EnvEntry | undefined => container?.env?.find((entry) => entry.name === name);
const secretRef = (container: Container | undefined, name: string): SecretKeyRef | undefined => envEntry(container, name)?.valueFrom?.secretKeyRef;

const pluginContainer = (docs: Doc[]): Container | undefined => containerOf(find(docs, 'Deployment', PLUGIN_DEPLOYMENT), 'agentic-tools');

type CallerName = 'server' | 'KB sync CronJob' | 'KB sync hook Job' | 'KB reconcile CronJob';
const CALLERS: CallerName[] = ['server', 'KB sync CronJob', 'KB sync hook Job', 'KB reconcile CronJob'];
interface Caller {
  env: EnvEntry[];
  /** The agentic-tools entry of the plugin configuration this caller reads: the plugins ConfigMap for the server, NLP_MS_PLUGINS_CONFIG for the workers. */
  pluginEntry: PluginEntry | undefined;
}

const pluginEntryOf = (json: string | undefined): PluginEntry | undefined =>
  json === undefined ? undefined : (JSON.parse(json) as PluginEntry[]).find((entry) => entry.name === 'agentic-tools');

/** The four callers of the plugin in a render, or undefined for one the render does not contain (a disabled plugin has no reconcile CronJob). */
function callerOf(docs: Doc[], name: CallerName): Caller | undefined {
  if (name === 'server') {
    const container = containerOf(find(docs, 'Deployment', FULLNAME), 'server');
    if (!container) return undefined;
    return { env: container.env ?? [], pluginEntry: pluginEntryOf(find(docs, 'ConfigMap', `${FULLNAME}-plugins`)?.data?.['plugins.json']) };
  }
  const doc =
    name === 'KB sync CronJob'
      ? docs.find((d) => d.kind === 'CronJob' && d.metadata.name.includes('-kb-sync-'))
      : name === 'KB sync hook Job'
        ? docs.find((d) => d.kind === 'Job' && d.metadata.name.includes('-kb-sync-') && d.metadata.annotations?.['helm.sh/hook'] !== undefined)
        : docs.find((d) => d.kind === 'CronJob' && d.metadata.name.includes('-kb-reconcile'));
  const container = containerOf(doc, name === 'KB reconcile CronJob' ? 'kb-reconcile' : 'kb-sync');
  if (!container) return undefined;
  return { env: container.env ?? [], pluginEntry: pluginEntryOf(envEntry(container, 'NLP_MS_PLUGINS_CONFIG')?.value) };
}

const hasClientEnv = (caller: Caller): boolean => caller.env.some((entry) => entry.name === CLIENT_ENV);
const hasTokenEnvVar = (caller: Caller): boolean => caller.pluginEntry?.tokenEnvVar !== undefined;

/** Every object of a render that is not the chart Secret, as `Kind/name`, whose serialized form contains `secret` (raw, or base64 as a Secret's `data` would hold it). */
function objectsHolding(docs: Doc[], secret: string): string[] {
  const forms = [secret, Buffer.from(secret).toString('base64')];
  return docs
    .filter((doc) => doc.kind !== 'Secret')
    .filter((doc) => forms.some((form) => JSON.stringify(doc).includes(form)))
    .map((doc) => `${doc.kind}/${doc.metadata.name}`);
}

const checksumOf = (docs: Doc[], kind: 'plugin' | 'server'): string | undefined =>
  podTemplateOf(find(docs, 'Deployment', kind === 'plugin' ? PLUGIN_DEPLOYMENT : FULLNAME))?.metadata?.annotations?.[CHECKSUM_ANNOTATION];

/** The eight credential values whose presence makes the chart render the Secret (the opening condition of secret.yaml before this change). */
const CREDENTIAL_VALUES = [
  'secrets.auth.token',
  'secrets.anthropic.apiKey',
  'secrets.openai.apiKey',
  'secrets.customEmbeddings.apiKey',
  'secrets.aiProviderKey',
  'secrets.dispatchToken.token',
  'secrets.icMsBearerToken.token',
  'secrets.idMsBearerToken.token',
];
/** A value that is not a token: it is a placeholder, and the guard may print it without harm. */
const PLACEHOLDER = 'placeholder-credential-not-a-token';

describe('a default render: the plugin and the four callers carry their credentials (#619)', () => {
  const { docs } = render();

  test('the plugin container reads both tokens from the chart Secret, and neither is optional', () => {
    const container = pluginContainer(docs);
    expect(container, 'the agentic-tools container').toBeDefined();
    expect(secretRef(container, 'AGENTIC_TOOLS_SERVER_TOKEN')).toMatchObject({ name: SECRET_NAME, key: SERVER_KEY });
    expect(secretRef(container, 'AGENTIC_TOOLS_WORKER_TOKEN')).toMatchObject({ name: SECRET_NAME, key: WORKER_KEY });
    // optional: true would start a pod with an empty variable; the plugin must stay in CreateContainerConfigError, which names the key.
    expect(secretRef(container, 'AGENTIC_TOOLS_SERVER_TOKEN')?.optional ?? false).toBe(false);
    expect(secretRef(container, 'AGENTIC_TOOLS_WORKER_TOKEN')?.optional ?? false).toBe(false);
    expect(envEntry(container, 'AGENTIC_TOOLS_AUTH_DISABLED')).toBeUndefined();
  });

  test('the server gets the server token and the worker key name for the ingest Job', () => {
    const container = containerOf(find(docs, 'Deployment', FULLNAME), 'server');
    expect(secretRef(container, CLIENT_ENV)).toEqual({ name: SECRET_NAME, key: SERVER_KEY, optional: true });
    expect(envEntry(container, 'KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME')).toEqual({ name: 'KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME', value: WORKER_KEY });
    // The ingest Job builder needs the Secret name next to the key name (it throws for one without the other).
    expect(envEntry(container, 'KNOWLEDGE_INGESTION_SECRET_NAME')?.value).toBe(SECRET_NAME);
  });

  test('the plugins ConfigMap names the variable, in the agentic-tools entry only', () => {
    const entry = callerOf(docs, 'server')?.pluginEntry;
    expect(entry).toEqual({ name: 'agentic-tools', url: expect.stringContaining('agentic-tools'), tokenEnvVar: CLIENT_ENV });
  });

  test.each<CallerName>(['KB sync CronJob', 'KB sync hook Job', 'KB reconcile CronJob'])('the %s gets the worker token and names the variable', (name) => {
    const caller = callerOf(docs, name);
    expect(caller, name).toBeDefined();
    expect(caller?.env.find((entry) => entry.name === CLIENT_ENV)?.valueFrom?.secretKeyRef).toEqual({ name: SECRET_NAME, key: WORKER_KEY, optional: true });
    expect(caller?.pluginEntry).toMatchObject({ name: 'agentic-tools', required: true, tokenEnvVar: CLIENT_ENV });
  });

  test('no env entry of any caller carries a token value, only a Secret reference', () => {
    for (const name of CALLERS) {
      const entry = callerOf(docs, name)?.env.find((e) => e.name === CLIENT_ENV);
      expect(entry, name).toBeDefined();
      expect(entry?.value, name).toBeUndefined();
    }
  });

  test('the Secret is the operator\'s: the chart renders none, no checksum annotation, and does not fail for the missing token values', () => {
    expect(docs.filter((doc) => doc.kind === 'Secret')).toEqual([]);
    expect(checksumOf(docs, 'plugin')).toBeUndefined();
    expect(checksumOf(docs, 'server')).toBeUndefined();
    expect(render().text).not.toContain(CHECKSUM_ANNOTATION);
  });
});

describe('the env entry and the tokenEnvVar of a caller go together or not at all (#619, design D6)', () => {
  const MODES: Array<[string, HelmTemplateOptions]> = [
    ['default', {}],
    ['authentication off', { set: [AUTH_OFF] }],
    ['auth set to null (the --reuse-values shape)', { set: ['plugins.agentic-tools.auth=null'] }],
    ['the whole --reuse-values shape', { set: REUSE_VALUES_SHAPE }],
    ['both tokens supplied (the chart owns the Secret)', { values: BOTH_TOKENS }],
    ['both tokens supplied, authentication off', { values: BOTH_TOKENS, set: [AUTH_OFF] }],
    ['key names overridden', { set: ['secrets.pluginServerToken.keyName=srv-key', 'secrets.pluginWorkerToken.keyName=wrk-key'] }],
    ['the plugin disabled', { set: ['plugins.agentic-tools.enabled=false'] }],
  ];

  test.each(MODES)('%s: for every caller the two are both present or both absent', (_mode, options) => {
    const { docs } = render(options);
    const wiring = CALLERS.map((name) => {
      const caller = callerOf(docs, name);
      return caller ? { name, env: hasClientEnv(caller), tokenEnvVar: hasTokenEnvVar(caller) } : undefined;
    }).filter((entry) => entry !== undefined);
    expect(wiring.filter((entry) => entry.env !== entry.tokenEnvVar)).toEqual([]);
    // A mode that renders callers renders each in a known state: all on, or all off.
    expect(new Set(wiring.map((entry) => entry.env)).size).toBeLessThanOrEqual(1);
  });

  test('every caller is on by default and off with authentication off', () => {
    expect(CALLERS.map((name) => hasClientEnv(callerOf(render().docs, name) as Caller))).toEqual([true, true, true, true]);
    expect(CALLERS.map((name) => hasClientEnv(callerOf(render({ set: [AUTH_OFF] }).docs, name) as Caller))).toEqual([false, false, false, false]);
  });
});

describe('plugins.agentic-tools.auth.enabled=false (#619, the opt-out)', () => {
  const { docs, text } = render({ set: [AUTH_OFF] });

  test('the plugin gets AGENTIC_TOOLS_AUTH_DISABLED set to the string "true" and no token env', () => {
    const container = pluginContainer(docs);
    // The plugin honours the opt-out only for the exact string "true" (packages/agentic-tools/src/auth.ts), so a YAML boolean would not do.
    expect(envEntry(container, 'AGENTIC_TOOLS_AUTH_DISABLED')).toEqual({ name: 'AGENTIC_TOOLS_AUTH_DISABLED', value: 'true' });
    expect(envEntry(container, 'AGENTIC_TOOLS_SERVER_TOKEN')).toBeUndefined();
    expect(envEntry(container, 'AGENTIC_TOOLS_WORKER_TOKEN')).toBeUndefined();
  });

  test('nothing in the render mentions a token variable, a tokenEnvVar or the key-name variable', () => {
    for (const word of [CLIENT_ENV, 'tokenEnvVar', 'KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME', 'AGENTIC_TOOLS_SERVER_TOKEN', 'AGENTIC_TOOLS_WORKER_TOKEN', CHECKSUM_ANNOTATION]) {
      expect(text.includes(word), word).toBe(false);
    }
  });

  test('the default render never sets the opt-out', () => {
    expect(render().text).not.toContain('AGENTIC_TOOLS_AUTH_DISABLED');
  });

  test('a value that is not a boolean fails the render and names the value, instead of being read as "enabled"', () => {
    const run = refused({ setString: ['plugins.agentic-tools.auth.enabled=false'] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/plugins\.agentic-tools\.auth\.enabled/);
  });
});

describe('a release upgraded with --reuse-values has none of the new keys (#619, design D7)', () => {
  test('the whole shape renders exactly as the default does: authentication on, the network policy on, no Secret', () => {
    expect(render({ set: REUSE_VALUES_SHAPE }).text).toBe(render().text);
  });

  test.each(['plugins.agentic-tools.auth=null', 'secrets.pluginServerToken=null', 'secrets.pluginWorkerToken=null'])('%s alone renders as the default does', (entry) => {
    expect(render({ set: [entry] }).text).toBe(render().text);
  });

  test('a release that was chart-owned before (only secrets.auth.token) fails with the guard\'s message, not a nil-pointer error', () => {
    const run = refused({ set: [...REUSE_VALUES_SHAPE, `secrets.auth.token=${PLACEHOLDER}`] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/secrets\.pluginServerToken\.token/);
    expect(run.stderr).toMatch(/secrets\.pluginWorkerToken\.token/);
    expect(run.stderr).not.toMatch(/nil pointer|<nil>|error calling/);
  });

  test('the same release with authentication off renders, and its Secret has no plugin key', () => {
    // The release switches authentication off with --set on the upgrade, which makes the auth map; the other new keys stay absent.
    const absent = REUSE_VALUES_SHAPE.filter((entry) => entry !== 'plugins.agentic-tools.auth=null');
    const { docs } = render({ set: [...absent, `secrets.auth.token=${PLACEHOLDER}`, AUTH_OFF] });
    expect(Object.keys(storedIn(secretOf(docs)))).toEqual(['auth-token']);
  });
});

describe('both tokens supplied: the chart owns the Secret and writes the two keys (#619, design D7)', () => {
  const { docs } = render({ values: BOTH_TOKENS });

  test('the Secret holds the two keys, with the supplied values', () => {
    const secret = secretOf(docs);
    expect(Object.keys(storedIn(secret)).sort()).toEqual([SERVER_KEY, WORKER_KEY]);
    expect(storedIn(secret)[SERVER_KEY] === SERVER_TOKEN, 'the server key holds the server token').toBe(true);
    expect(storedIn(secret)[WORKER_KEY] === WORKER_TOKEN, 'the worker key holds the worker token').toBe(true);
  });

  test('no other object holds either token, raw or base64', () => {
    expect(objectsHolding(docs, SERVER_TOKEN)).toEqual([]);
    expect(objectsHolding(docs, WORKER_TOKEN)).toEqual([]);
  });

  test('the plugins ConfigMap entry has the three keys and no token value', () => {
    const entry = callerOf(docs, 'server')?.pluginEntry;
    expect(Object.keys(entry ?? {}).sort()).toEqual(['name', 'tokenEnvVar', 'url']);
  });

  test('the callers still read the keys by reference', () => {
    expect(secretRef(containerOf(find(docs, 'Deployment', FULLNAME), 'server'), CLIENT_ENV)).toMatchObject({ key: SERVER_KEY });
    expect(secretRef(pluginContainer(docs), 'AGENTIC_TOOLS_WORKER_TOKEN')).toMatchObject({ key: WORKER_KEY });
  });

  test('the plugin and the server pod templates carry checksum/plugin-auth: the same SHA-256, and not a token', () => {
    const plugin = checksumOf(docs, 'plugin');
    const server = checksumOf(docs, 'server');
    expect(plugin, `the plugin pod template has a ${CHECKSUM_ANNOTATION} annotation`).toBeDefined();
    expect(plugin).toMatch(/^[0-9a-f]{64}$/);
    expect(server).toBe(plugin);
    for (const token of [SERVER_TOKEN, WORKER_TOKEN]) {
      expect(plugin === token, 'the annotation is a token').toBe(false);
      expect(plugin?.includes(token), 'the annotation holds a token').toBe(false);
    }
  });

  test('the annotation is on those two pod templates only, never on a worker or another plugin', () => {
    const { docs: withCustomPlugin } = render({
      values: BOTH_TOKENS,
      set: ['plugins.my-tools.enabled=true', 'plugins.my-tools.image.repository=ghcr.io/x/my-tools', 'plugins.my-tools.image.tag=1.0.0', 'plugins.my-tools.port=9090'],
    });
    const holders = withCustomPlugin
      .filter((doc) => podTemplateOf(doc)?.metadata?.annotations?.[CHECKSUM_ANNOTATION] !== undefined)
      .map((doc) => `${doc.kind}/${doc.metadata.name}`)
      .sort();
    expect(holders).toEqual([`Deployment/${FULLNAME}`, `Deployment/${PLUGIN_DEPLOYMENT}`].sort());
  });

  test('the same values give the same annotation, and a change of either value gives another one on both pods', () => {
    const again = render({ values: BOTH_TOKENS, set: ['replicaCount=1'] }).docs;
    expect(checksumOf(docs, 'plugin'), `a ${CHECKSUM_ANNOTATION} annotation to compare`).toBeDefined();
    expect(checksumOf(again, 'plugin')).toBe(checksumOf(docs, 'plugin'));

    for (const changed of [tokenValues({ server: OTHER_TOKEN, worker: WORKER_TOKEN }), tokenValues({ server: SERVER_TOKEN, worker: OTHER_TOKEN })]) {
      const next = render({ values: changed }).docs;
      expect(checksumOf(next, 'plugin'), `a ${CHECKSUM_ANNOTATION} annotation after the change`).toBeDefined();
      expect(checksumOf(next, 'plugin')).toMatch(/^[0-9a-f]{64}$/);
      expect(checksumOf(next, 'plugin') === checksumOf(docs, 'plugin'), 'plugin annotation unchanged').toBe(false);
      expect(checksumOf(next, 'server') === checksumOf(docs, 'server'), 'server annotation unchanged').toBe(false);
    }
  });

  test('the two tokens swapped give another annotation (the two classes are not interchangeable)', () => {
    const swapped = render({ values: tokenValues({ server: WORKER_TOKEN, worker: SERVER_TOKEN }) }).docs;
    expect(checksumOf(swapped, 'plugin') === checksumOf(docs, 'plugin')).toBe(false);
  });

  test('key names are configurable and used by the Secret and by every reference', () => {
    const named = render({ values: BOTH_TOKENS, set: ['secrets.pluginServerToken.keyName=srv-key', 'secrets.pluginWorkerToken.keyName=wrk-key', 'secrets.name=custom-secrets'] }).docs;
    expect(Object.keys(storedIn(secretOf(named, 'custom-secrets'))).sort()).toEqual(['srv-key', 'wrk-key']);
    expect(secretRef(pluginContainer(named), 'AGENTIC_TOOLS_SERVER_TOKEN')).toMatchObject({ name: 'custom-secrets', key: 'srv-key' });
    expect(secretRef(pluginContainer(named), 'AGENTIC_TOOLS_WORKER_TOKEN')).toMatchObject({ name: 'custom-secrets', key: 'wrk-key' });
    const server = containerOf(find(named, 'Deployment', FULLNAME), 'server');
    expect(secretRef(server, CLIENT_ENV)).toMatchObject({ name: 'custom-secrets', key: 'srv-key' });
    expect(envEntry(server, 'KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME')?.value).toBe('wrk-key');
    for (const name of ['KB sync CronJob', 'KB sync hook Job', 'KB reconcile CronJob'] as const) {
      expect(callerOf(named, name)?.env.find((e) => e.name === CLIENT_ENV)?.valueFrom?.secretKeyRef, name).toMatchObject({ name: 'custom-secrets', key: 'wrk-key' });
    }
  });

  test('authentication off: the Secret keeps the keys the operator supplied, and nothing reads them and no annotation is written', () => {
    const off = render({ values: BOTH_TOKENS, set: [AUTH_OFF] }).docs;
    expect(Object.keys(storedIn(secretOf(off))).sort()).toEqual([SERVER_KEY, WORKER_KEY]);
    expect(checksumOf(off, 'plugin')).toBeUndefined();
    expect(checksumOf(off, 'server')).toBeUndefined();
    expect(objectsHolding(off, SERVER_TOKEN)).toEqual([]);
  });
});

describe('the render guard: a chart-owned Secret needs both tokens, and two different ones (#619, design D7)', () => {
  const NAMES_BOTH_VALUES = (stderr: string): void => {
    expect(stderr).toMatch(/secrets\.pluginServerToken\.token/);
    expect(stderr).toMatch(/secrets\.pluginWorkerToken\.token/);
  };

  test('one token value fails the render, names both values, and never echoes the one supplied', () => {
    for (const only of [{ server: SERVER_TOKEN }, { worker: WORKER_TOKEN }]) {
      const run = refused({ values: tokenValues(only) });
      expect(run.status).not.toBe(0);
      NAMES_BOTH_VALUES(run.stderr);
      expect(run.stderr.includes(SERVER_TOKEN) || run.stderr.includes(WORKER_TOKEN), 'the message holds a token').toBe(false);
    }
  });

  test('two equal values fail the render and name the values', () => {
    const run = refused({ values: tokenValues({ server: SERVER_TOKEN, worker: SERVER_TOKEN }) });
    expect(run.status).not.toBe(0);
    NAMES_BOTH_VALUES(run.stderr);
    expect(run.stderr).toMatch(/different/);
    expect(run.stderr.includes(SERVER_TOKEN), 'the message holds a token').toBe(false);
  });

  test('a token value that is a number, which YAML and --set would mangle, fails the render and names the value', () => {
    const run = refused({ values: 'secrets:\n  pluginServerToken:\n    token: 12345678901234567890123456789012\n  pluginWorkerToken:\n    token: "' + WORKER_TOKEN + '"\n' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/secrets\.pluginServerToken\.token/);
    expect(run.stderr).toMatch(/string/);
  });

  test('both key names equal fails the render: the two tokens would be one key', () => {
    const run = refused({ values: BOTH_TOKENS, set: ['secrets.pluginServerToken.keyName=same', 'secrets.pluginWorkerToken.keyName=same'] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/keyName/);
  });

  test('secrets.auth.token alone (a release that was chart-owned before) fails, names the two values and the three ways out', () => {
    const run = refused({ set: [`secrets.auth.token=${PLACEHOLDER}`] });
    expect(run.status).not.toBe(0);
    NAMES_BOTH_VALUES(run.stderr);
    expect(run.stderr, 'way 1: supply both').toMatch(/supply both/);
    expect(run.stderr, 'way 2: switch it off').toMatch(/plugins\.agentic-tools\.auth\.enabled=false/);
    expect(run.stderr, 'way 3: own the Secret').toMatch(/manage the whole Secret/);
    expect(run.stderr.includes(PLACEHOLDER), 'the message echoes a credential value').toBe(false);
  });

  test('the same value with authentication off renders, and the Secret holds that credential and no plugin key', () => {
    const { docs } = render({ set: [`secrets.auth.token=${PLACEHOLDER}`, AUTH_OFF] });
    expect(Object.keys(storedIn(secretOf(docs)))).toEqual(['auth-token']);
    expect(checksumOf(docs, 'plugin')).toBeUndefined();
  });

  test('the same value with both tokens supplied renders: the Secret then holds three keys', () => {
    const { docs } = render({ values: BOTH_TOKENS, set: [`secrets.auth.token=${PLACEHOLDER}`] });
    expect(Object.keys(storedIn(secretOf(docs))).sort()).toEqual(['auth-token', SERVER_KEY, WORKER_KEY]);
  });

  test.each(CREDENTIAL_VALUES)('%s alone makes the chart own the Secret, so the guard fires', (value) => {
    const run = refused({ set: [`${value}=${PLACEHOLDER}`] });
    expect(run.status, 'the render must fail').not.toBe(0);
    NAMES_BOTH_VALUES(run.stderr);
    expect(run.stderr).not.toMatch(/nil pointer|<nil>/);
  });

  test.each(CREDENTIAL_VALUES)('%s alone with authentication off renders a Secret without a plugin key', (value) => {
    const { docs } = render({ set: [`${value}=${PLACEHOLDER}`, AUTH_OFF] });
    const secret = secretOf(docs);
    expect(secret, 'the chart owns the Secret').toBeDefined();
    expect(Object.keys(storedIn(secret)).some((key) => key === SERVER_KEY || key === WORKER_KEY)).toBe(false);
  });

  test('with no plugin to authenticate (agentic-tools disabled) the guard asks for nothing', () => {
    const { docs } = render({ set: [`secrets.auth.token=${PLACEHOLDER}`, 'plugins.agentic-tools.enabled=false'] });
    expect(Object.keys(storedIn(secretOf(docs)))).toEqual(['auth-token']);
  });

  test('every credential value secret.yaml renders is one of the eight this test covers (a ninth must be added to both)', () => {
    const template = fs.readFileSync(path.join(CHART_DIR, 'templates/secret.yaml'), 'utf-8');
    const guarded = [...template.matchAll(/\{\{-?\s*if\s+\.Values\.(secrets\.[A-Za-z]+(?:\.[A-Za-z]+)?)\s*\}\}/g)].map((match) => match[1]);
    expect(guarded.sort()).toEqual([...CREDENTIAL_VALUES].sort());
  });
});

/**
 * Cross-Agent Review CR-001 (GitHub #619, part 19): a plugin token key name must not equal another key name of the Secret `secrets.name`.
 *
 * The guard compared the two plugin key names with each other only. `secrets.pluginServerToken.keyName=auth-token` next to `secrets.auth.token`
 * rendered two `auth-token` entries in the Secret (a consumer keeps one of them, so the plugin token replaced the server's own
 * credential), and where the operator owns the Secret the same name would make one entry hold two purposes. The key names of the Secret are
 * read from values.yaml here, not written out, so a key added there without the guard fails these tests. Only the plugin keys are compared with the
 * others: a collision among the older keys themselves is not checked, so no existing release starts failing for a reason this change did not create.
 */
interface KeyOwner {
  /** The values path of the key name, or the values path that reads the Secret at a fixed key. */
  path: string;
  /** The key name as values.yaml gives it. */
  name: string;
}

function otherKeyOwners(): KeyOwner[] {
  const values = yaml.load(fs.readFileSync(path.join(CHART_DIR, 'values.yaml'), 'utf-8')) as { secrets: Record<string, unknown> };
  const owners: KeyOwner[] = [];
  for (const [name, value] of Object.entries(values.secrets)) {
    if (name === 'pluginServerToken' || name === 'pluginWorkerToken') continue;
    const keyName = typeof value === 'object' && value !== null ? (value as { keyName?: unknown }).keyName : undefined;
    if (typeof keyName === 'string') owners.push({ path: `secrets.${name}.keyName`, name: keyName });
    else if (/KeyName$/.test(name) && typeof value === 'string') owners.push({ path: `secrets.${name}`, name: value });
  }
  return owners;
}

/** Every `secretKeyRef` in a parsed render, wherever it is. */
function secretKeyRefsIn(node: unknown, found: SecretKeyRef[] = []): SecretKeyRef[] {
  if (Array.isArray(node)) {
    node.forEach((item) => secretKeyRefsIn(item, found));
  } else if (node !== null && typeof node === 'object') {
    const record = node as Record<string, unknown>;
    if (typeof record.secretKeyRef === 'object' && record.secretKeyRef !== null) found.push(record.secretKeyRef as SecretKeyRef);
    Object.values(record).forEach((value) => secretKeyRefsIn(value, found));
  }
  return found;
}

describe('the render guard: a plugin token key name must not equal another key name of the Secret (#619, Cross-Agent Review CR-001)', () => {
  const OTHER_KEYS = otherKeyOwners();
  const PLUGIN_KEYS = [
    { label: 'server', path: 'secrets.pluginServerToken.keyName' },
    { label: 'worker', path: 'secrets.pluginWorkerToken.keyName' },
  ];
  /** Both owners: the guard is the same, because two purposes sharing one entry is the same mistake whoever writes the Secret. */
  const OWNER_MODES: Array<[string, HelmTemplateOptions]> = [
    ['the chart owns the Secret (both tokens supplied)', { values: BOTH_TOKENS }],
    ['the operator owns the Secret (no value supplied)', {}],
  ];
  const OTHER_ROWS = OTHER_KEYS.map((owner) => [owner.path, owner] as const);

  test('the key names are read from values.yaml: the eight the chart has, each with a values path', () => {
    expect(OTHER_KEYS.map((owner) => owner.name)).toEqual(
      expect.arrayContaining(['auth-token', 'anthropic-api-key', 'openai-api-key', 'ai-provider-key', 'custom-embeddings-api-key', 'dispatch-token-secret', 'ic-ms-bearer-token', 'id-ms-bearer-token'])
    );
    expect(OTHER_KEYS.length).toBeGreaterThanOrEqual(8);
    expect(OTHER_KEYS.map((owner) => owner.path)).toContain('secrets.aiProviderKeyName');
    expect(new Set(OTHER_KEYS.map((owner) => owner.name)).size, 'the key names of values.yaml are distinct').toBe(OTHER_KEYS.length);
  });

  for (const plugin of PLUGIN_KEYS) {
    describe.each(OWNER_MODES)(`${plugin.path} equal to another key name: %s`, (_mode, options) => {
      test.each(OTHER_ROWS)('the default name of %s fails the render, naming both values, the key and the Secret, and no token', (_path, owner) => {
        const run = refused({ ...options, set: [`${plugin.path}=${owner.name}`] });
        expect(run.status, 'the render must fail').not.toBe(0);
        expect(run.stderr).toContain(plugin.path);
        expect(run.stderr).toContain(owner.path);
        expect(run.stderr).toContain(`"${owner.name}"`);
        expect(run.stderr).toContain(`the Secret "${SECRET_NAME}"`);
        for (const token of [SERVER_TOKEN, WORKER_TOKEN]) expect(run.stderr.includes(token), 'the message holds a token').toBe(false);
        expect(run.stderr).not.toMatch(/nil pointer|<nil>|error calling/);
      });
    });

    describe.each(OWNER_MODES)(`${plugin.path}: the name an operator changed is the one compared, not the default: %s`, (_mode, options) => {
      test.each(OTHER_ROWS)('%s renamed, and the plugin key given the new name: the render fails', (_path, owner) => {
        const renamed = `renamed-${owner.name}`;
        const run = refused({ ...options, set: [`${owner.path}=${renamed}`, `${plugin.path}=${renamed}`] });
        expect(run.status, 'the render must fail').not.toBe(0);
        expect(run.stderr).toContain(plugin.path);
        expect(run.stderr).toContain(owner.path);
        expect(run.stderr).toContain(`"${renamed}"`);
      });

      test.each(OTHER_ROWS)('%s renamed, and the plugin key given its old default name: the two no longer share an entry, so the render succeeds', (_path, owner) => {
        const { docs } = render({ ...options, set: [`${owner.path}=renamed-${owner.name}`, `${plugin.path}=${owner.name}`] });
        expect(docs.length).toBeGreaterThan(0);
      });
    });
  }

  test.each(OWNER_MODES)('a name of its own for every key, the plugin keys included, renders: %s', (_mode, options) => {
    const set = [...OTHER_KEYS.map((owner, index) => `${owner.path}=key-${index}`), 'secrets.pluginServerToken.keyName=plugin-srv', 'secrets.pluginWorkerToken.keyName=plugin-wrk'];
    const { docs } = render({ ...options, set });
    expect(docs.length).toBeGreaterThan(0);
  });

  test('the two plugin key names equal each other still fails, as before', () => {
    const run = refused({ values: BOTH_TOKENS, set: ['secrets.pluginServerToken.keyName=same', 'secrets.pluginWorkerToken.keyName=same'] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('secrets.pluginServerToken.keyName and secrets.pluginWorkerToken.keyName are both "same", but the two tokens need two different keys of the Secret.');
  });

  test('the message, byte for byte, for the server key and secrets.auth.keyName', () => {
    const run = refused({ set: ['secrets.pluginServerToken.keyName=auth-token'] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(
      'secrets.pluginServerToken.keyName and secrets.auth.keyName are both "auth-token", but the plugin token needs a key of its own in the Secret "nlp-ms-secrets": ' +
        'where the chart renders that Secret it would write the key twice (the manifest is rejected, or one value replaces the other), and in a Secret you manage one entry cannot hold two credentials. ' +
        'Set secrets.pluginServerToken.keyName to a name no other key of that Secret uses.'
    );
  });

  test('the worker key with secrets.aiProviderKeyName: the message names that value, which is not a keyName', () => {
    const run = refused({ set: ['secrets.pluginWorkerToken.keyName=ai-provider-key'] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('secrets.pluginWorkerToken.keyName and secrets.aiProviderKeyName are both "ai-provider-key"');
    expect(run.stderr).toContain('Set secrets.pluginWorkerToken.keyName to a name no other key of that Secret uses.');
  });

  test('the Secret the chart renders for the reviewer\'s case would have written the key twice (the colliding render must not succeed)', () => {
    const run = refused({ values: BOTH_TOKENS, set: [`secrets.auth.token=${PLACEHOLDER}`, 'secrets.pluginServerToken.keyName=auth-token'] });
    expect(run.status, 'a Secret with two auth-token entries must not render').not.toBe(0);
    expect(run.stderr.includes(PLACEHOLDER), 'the message holds a credential value').toBe(false);
  });

  test.each(OWNER_MODES)('two of the older key names equal each other: not checked, so no existing release starts failing for a reason this change did not create: %s', (_mode, options) => {
    const { docs } = render({ ...options, set: ['secrets.auth.keyName=shared', 'secrets.openai.keyName=shared'] });
    expect(docs.length).toBeGreaterThan(0);
  });

  // GitHub #696: secret.yaml writes a supplied plugin token into a chart-owned Secret whether or not authentication is on, and
  // whether or not the plugin is enabled, so the key guards run whenever a token is written. Where none is written (the operator
  // owns the Secret, or no plugin value is supplied) nothing reads the plugin keys and nothing is checked.
  test('authentication off, the operator owns the Secret: the chart writes no plugin key, so the same name renders', () => {
    for (const plugin of PLUGIN_KEYS) {
      const { docs } = render({ set: [AUTH_OFF, `${plugin.path}=auth-token`] });
      expect(docs.length).toBeGreaterThan(0);
    }
  });

  test('the plugin disabled and no value supplied: nothing is written, so the same name renders', () => {
    for (const plugin of PLUGIN_KEYS) {
      const { docs } = render({ set: ['plugins.agentic-tools.enabled=false', `${plugin.path}=auth-token`] });
      expect(docs.length).toBeGreaterThan(0);
    }
  });

  const NOTHING_READS: Array<[string, string]> = [
    ['authentication off', AUTH_OFF],
    ['the plugin disabled', 'plugins.agentic-tools.enabled=false'],
  ];

  describe.each(NOTHING_READS)('%s, and the chart still writes the supplied plugin tokens: a colliding key name fails the render (GitHub #696)', (_case, off) => {
    test.each(PLUGIN_KEYS.map((plugin) => [plugin.path] as const))('%s equal to secrets.auth.keyName: no duplicate key, so the NLP token is not replaced', (pluginPath) => {
      const run = refused({ values: BOTH_TOKENS, set: [off, `secrets.auth.token=${PLACEHOLDER}`, `${pluginPath}=auth-token`] });
      expect(run.status, 'a Secret with two auth-token entries must not render').not.toBe(0);
      expect(run.stderr).toContain(`${pluginPath} and secrets.auth.keyName are both "auth-token"`);
      for (const secret of [SERVER_TOKEN, WORKER_TOKEN, PLACEHOLDER]) expect(run.stderr.includes(secret), 'the message holds a credential value').toBe(false);
    });

    test('the two plugin key names equal each other', () => {
      const run = refused({ values: BOTH_TOKENS, set: [off, 'secrets.pluginServerToken.keyName=same', 'secrets.pluginWorkerToken.keyName=same'] });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('secrets.pluginServerToken.keyName and secrets.pluginWorkerToken.keyName are both "same"');
    });

    test('only the key of a token that is written is compared: one token supplied, the other plugin key collides and renders', () => {
      const set = [off, `secrets.pluginServerToken.token=${SERVER_TOKEN}`];
      const run = refused({ set: [...set, 'secrets.pluginServerToken.keyName=auth-token'] });
      expect(run.status, 'the key of the written token collides').not.toBe(0);
      const { docs } = render({ set: [...set, 'secrets.pluginWorkerToken.keyName=auth-token'] });
      expect(Object.keys(storedIn(secretOf(docs)))).toEqual(['plugin-server-token']);
      // Two equal plugin key names with one token supplied write one entry.
      const one = render({ set: [...set, 'secrets.pluginServerToken.keyName=same', 'secrets.pluginWorkerToken.keyName=same'] });
      expect(Object.keys(storedIn(secretOf(one.docs)))).toEqual(['same']);
    });

    test('a chart-owned Secret with no plugin value writes no plugin key, so a colliding name renders', () => {
      for (const plugin of PLUGIN_KEYS) {
        const { docs } = render({ set: [off, `secrets.auth.token=${PLACEHOLDER}`, `${plugin.path}=auth-token`] });
        expect(Object.keys(storedIn(secretOf(docs)))).toEqual(['auth-token']);
      }
    });
  });

  test('every key the chart writes to, and every key it reads from, the Secret is one of the names compared (a key added without the guard fails here)', () => {
    const known = new Set([...OTHER_KEYS.map((owner) => owner.name), SERVER_KEY, WORKER_KEY]);
    // knowledgeSync off: its secretRef is a reference of the operator's choosing, covered below.
    const { docs } = render({ values: BOTH_TOKENS, set: [...CREDENTIAL_VALUES.map((value) => `${value}=${PLACEHOLDER}`), 'knowledgeSync.enabled=false'] });
    expect(Object.keys(storedIn(secretOf(docs))).sort(), 'every key secret.yaml writes, with every credential supplied').toEqual([...known].sort());
    const referenced = secretKeyRefsIn(docs).filter((ref) => ref.name === SECRET_NAME).map((ref) => ref.key);
    expect(referenced.length, 'the render reads the Secret').toBeGreaterThan(5);
    expect(referenced.filter((key) => !known.has(key)), 'a secretKeyRef on the Secret at a key the guard does not compare').toEqual([]);
    const keyNameVariables = docs
      .flatMap((doc) => (doc.spec?.template?.spec.containers ?? []).flatMap((container) => container.env ?? []))
      .filter((entry) => /^KNOWLEDGE_INGESTION_.*KEY_NAME$/.test(entry.name))
      .map((entry) => entry.value ?? '');
    expect(keyNameVariables.length, 'the ingest Job key-name variables of the server').toBeGreaterThanOrEqual(3);
    expect(keyNameVariables.filter((key) => !known.has(key)), 'a KNOWLEDGE_INGESTION_*_KEY_NAME that names a key the guard does not compare').toEqual([]);
  });

  // The two names the templates fall back to when the value is empty (`default "ai-provider-key"`, `default "custom-embeddings-api-key"`): the key they read is the
  // fallback, so the fallback is the name the guard compares. A mutation that dropped the fallback from the guard survived until these tests.
  describe.each(OWNER_MODES)('a key name left empty reads the template\'s fallback, and the guard compares that: %s', (_mode, options) => {
    const FALLBACKS: Array<[string, string]> = [
      ['secrets.aiProviderKeyName', 'ai-provider-key'],
      ['secrets.customEmbeddings.keyName', 'custom-embeddings-api-key'],
    ];
    test.each(FALLBACKS)('%s empty: the server reads %s, so a plugin key of that name fails the render', (valuePath, fallback) => {
      const { docs } = render({ ...options, set: [`${valuePath}=`, 'knowledgeSync.enabled=false'] });
      const reads = secretKeyRefsIn(docs).filter((ref) => ref.name === SECRET_NAME).map((ref) => ref.key);
      expect(reads, `the templates read the fallback ${fallback} of the empty ${valuePath}`).toContain(fallback);
      for (const plugin of PLUGIN_KEYS) {
        const run = refused({ ...options, set: [`${valuePath}=`, `${plugin.path}=${fallback}`] });
        expect(run.status, `${plugin.path} equal to the fallback must fail the render`).not.toBe(0);
        expect(run.stderr).toContain(plugin.path);
        expect(run.stderr).toContain(valuePath);
        expect(run.stderr).toContain(`"${fallback}"`);
      }
    });
  });

  describe('a reference to the Secret from outside secrets.* is a key of it too: the guard compares it', () => {
    const MCP_KINDS = ['token', 'headers', 'oauth'];
    const mcp = (kind: string, name: string, key: string, enabled = true): string[] => [
      `mcpServers.srv.enabled=${enabled}`,
      'mcpServers.srv.endpoint=http://srv:4444/mcp',
      'mcpServers.srv.attachTo[0]=query',
      `mcpServers.srv.auth.${kind}.existingSecret.name=${name}`,
      `mcpServers.srv.auth.${kind}.existingSecret.key=${key}`,
    ];
    const POSTGRES = (secretName: string): string[] => [
      'postgres.enabled=false',
      'postgres.external.host=rds.example.internal',
      'postgres.external.port=5433',
      'postgres.external.database=prod_audit',
      'postgres.external.user=prod_user',
      `postgres.external.existingSecretName=${secretName}`,
      // One credential: the restricted database roles' Secrets (#423) have their own case below.
      'postgres.credentials.mode=single',
    ];

    for (const plugin of PLUGIN_KEYS) {
      describe.each(OWNER_MODES)(`${plugin.path}: %s`, (_mode, options) => {
        test.each(MCP_KINDS)('an mcpServers entry that reads the Secret at the same key (auth.%s.existingSecret) fails the render and names its key', (kind) => {
          const run = refused({ ...options, set: [...mcp(kind, SECRET_NAME, 'mcp-credential'), `${plugin.path}=mcp-credential`] });
          expect(run.status, 'the render must fail').not.toBe(0);
          expect(run.stderr).toContain(plugin.path);
          expect(run.stderr).toContain(`mcpServers.srv.auth.${kind}.existingSecret.key`);
          expect(run.stderr).toContain('"mcp-credential"');
        });

        test.each(MCP_KINDS)('the same key of another Secret (auth.%s) is no collision, and a disabled server reads nothing', (kind) => {
          expect(render({ ...options, set: [...mcp(kind, 'cf-auth', 'mcp-credential'), `${plugin.path}=mcp-credential`] }).docs.length).toBeGreaterThan(0);
          expect(render({ ...options, set: [...mcp(kind, SECRET_NAME, 'mcp-credential', false), `${plugin.path}=mcp-credential`] }).docs.length).toBeGreaterThan(0);
        });

        test('a knowledge sync source that reads the Secret at the same key (repository.secretRef) fails the render and names its key', () => {
          const run = refused({ ...options, set: [`${plugin.path}=git-token`] });
          expect(run.status, 'the render must fail').not.toBe(0);
          expect(run.stderr).toContain(plugin.path);
          expect(run.stderr).toContain('knowledgeSync.sources[0].repository.secretRef.key');
          expect(run.stderr).toContain('"git-token"');
        });

        test('the same key of another Secret, or with the knowledge sync off, is no collision', () => {
          expect(render({ ...options, set: ['knowledgeSync.sources[0].repository.secretRef.name=git-credentials', `${plugin.path}=git-token`] }).docs.length).toBeGreaterThan(0);
          expect(render({ ...options, set: ['knowledgeSync.enabled=false', `${plugin.path}=git-token`] }).docs.length).toBeGreaterThan(0);
        });

        test('an external Postgres whose existingSecretName is the Secret reads its key password: a plugin key of that name fails the render', () => {
          const run = refused({ ...options, set: [...POSTGRES(SECRET_NAME), `${plugin.path}=password`] });
          expect(run.status, 'the render must fail').not.toBe(0);
          expect(run.stderr).toContain(plugin.path);
          expect(run.stderr).toContain('postgres.external.existingSecretName');
          expect(run.stderr).toContain('"password"');
        });

        test.each(['server', 'retention'])('the password Secret of the %s database role that is this Secret fails the render at the key password', (role) => {
          const other = role === 'server' ? 'retention' : 'server';
          const run = refused({
            ...options,
            set: [
              ...POSTGRES('rds-audit-creds').filter((value) => !value.startsWith('postgres.credentials.')),
              `postgres.credentials.${role}.existingSecretName=${SECRET_NAME}`,
              `postgres.credentials.${other}.existingSecretName=rds-${other}`,
              `${plugin.path}=password`,
            ],
          });
          expect(run.status, 'the render must fail').not.toBe(0);
          expect(run.stderr).toContain(`postgres.credentials.${role}.existingSecretName`);
        });

        test('the key password with another existingSecretName, or with the chart\'s own Postgres, is no collision', () => {
          expect(render({ ...options, set: [...POSTGRES('rds-audit-creds'), `${plugin.path}=password`] }).docs.length).toBeGreaterThan(0);
          expect(render({ ...options, set: [`${plugin.path}=password`] }).docs.length).toBeGreaterThan(0);
        });
      });
    }
  });
});

/**
 * A values file that writes each token as a JSON string (which is a YAML double-quoted scalar), so a value can hold a space, a control character or a
 * non-ASCII character. JSON leaves DEL (0x7F) as it is and YAML refuses it raw, so it is written as the YAML escape \x7f. JSON leaves U+0085 (NEL)
 * as it is too, and a YAML parser folds a raw NEL (and a raw U+2028 or U+2029, the other two line breaks) into a space, which the chart then trims: a test
 * would pass for the wrong reason, so each is written as a YAML escape, which the parser reads back as the character itself (audit finding A-005).
 * U+FEFF (the byte order mark) is not allowed raw inside a YAML stream (the parser reports "control characters are not allowed"), so it is written as
 * the escape too (Cross-Agent Review CR-002).
 */
function jsonTokenValues(tokens: { server?: string; worker?: string }): string {
  const scalar = (value: string): string =>
    JSON.stringify(value)
      .replace(/\u007f/g, '\\x7f')
      .replace(/\u0085/g, '\\u0085')
      .replace(/\u2028/g, '\\u2028')
      .replace(/\u2029/g, '\\u2029')
      .replace(/\ufeff/g, '\\ufeff');
  const lines = ['secrets:'];
  if (tokens.server !== undefined) lines.push('  pluginServerToken:', `    token: ${scalar(tokens.server)}`);
  if (tokens.worker !== undefined) lines.push('  pluginWorkerToken:', `    token: ${scalar(tokens.worker)}`);
  return `${lines.join('\n')}\n`;
}
const hex = (length: number): string => randomBytes(length).toString('hex').slice(0, length);
const NAMES_BOTH = (stderr: string): void => {
  expect(stderr).toMatch(/secrets\.pluginServerToken\.token/);
  expect(stderr).toMatch(/secrets\.pluginWorkerToken\.token/);
};

describe('the render guard: a token value the plugin would refuse fails the render, naming the value and never printing it (#619, design D7, audit finding A-003)', () => {
  // The plugin's own rule (packages/agentic-tools/src/auth.ts): trimmed, 32 or more characters, all visible ASCII (0x21 to 0x7E). A value that fails it
  // rendered before, and the plugin then refused to start: CrashLoopBackOff during `helm upgrade --wait`. The same rule now fails the render.
  const REFUSED: Array<[string, () => string]> = [
    ['31 characters', () => hex(31)],
    ['an inner space', () => `${hex(20)} ${hex(20)}`],
    ['an inner tab', () => `${hex(20)}\t${hex(20)}`],
    ['an inner newline', () => `${hex(20)}\n${hex(20)}`],
    ['a control character', () => `${hex(20)}\u0001${hex(20)}`],
    ['a DEL character', () => `${hex(20)}\u007f${hex(20)}`],
    ['a non-ASCII character', () => `${hex(40)}é`],
    // Audit finding A-005: Go's strings.TrimSpace (Sprig trim) removes U+0085 (NEL), and JavaScript's String.prototype.trim() does not, so the plugin
    // keeps it and refuses the value ("not visible ASCII") where a guard that trims first saw 32 valid characters. It is refused wherever it stands.
    ['U+0085 at the end', () => `${hex(32)}\u0085`],
    ['U+0085 at the start', () => `\u0085${hex(32)}`],
    ['U+0085 at both ends', () => `\u0085${hex(32)}\u0085`],
    ['U+0085 inside', () => `${hex(20)}\u0085${hex(20)}`],
    ['U+0085 at the end of 31 characters', () => `${hex(31)}\u0085`],
  ];
  const POSITIONS: Array<['server' | 'worker', string, string]> = [
    ['server', 'secrets.pluginServerToken.token', 'secrets.pluginWorkerToken.token'],
    ['worker', 'secrets.pluginWorkerToken.token', 'secrets.pluginServerToken.token'],
  ];

  describe.each(REFUSED)('a value with %s', (_label, make) => {
    test.each(POSITIONS)('in the %s token fails the render, names that value only, states the rule and does not print the value', (position, named, other) => {
      const bad = make();
      const good = newToken();
      const run = refused({ values: jsonTokenValues(position === 'server' ? { server: bad, worker: good } : { server: good, worker: bad }) });
      expect(run.status, 'the render must fail').not.toBe(0);
      expect(run.stderr).toContain(named);
      expect(run.stderr.includes(other), 'the message names the value that is fine').toBe(false);
      expect(run.stderr).toMatch(/32/);
      expect(run.stderr).toMatch(/visible ASCII/);
      // The value is never printed: neither the bad one nor the good one, nor any 24-character run of either.
      for (const secret of [bad, good]) {
        expect(run.stderr.includes(secret), 'the message holds a token').toBe(false);
        expect(run.stderr.includes(secret.slice(0, 24)), 'the message holds part of a token').toBe(false);
      }
      expect(run.stderr).not.toMatch(/nil pointer|<nil>|error calling/);
    });
  });

  test('exactly 32 visible-ASCII characters, punctuation included, renders', () => {
    const server = `!${hex(30)}~`;
    const worker = `~${hex(30)}!`;
    expect(server).toHaveLength(32);
    const { docs } = render({ values: jsonTokenValues({ server, worker }) });
    expect(storedIn(secretOf(docs))[SERVER_KEY] === server, 'the server key holds the server value').toBe(true);
  });

  test('a valid token with whitespace around it renders, because the plugin and its callers trim the value', () => {
    const { docs } = render({ values: jsonTokenValues({ server: `\n  ${SERVER_TOKEN}\t\n`, worker: ` ${WORKER_TOKEN} ` }) });
    expect(secretOf(docs)).toBeDefined();
  });

  describe('U+0085 (NEL): Go trims it and JavaScript does not, so the plugin keeps it and refuses the value (audit finding A-005)', () => {
    const POSITION_OF_NEL: Array<[string, (token: string) => string]> = [
      ['at the end', (token) => `${token}\u0085`],
      ['at the start', (token) => `\u0085${token}`],
      ['at both ends', (token) => `\u0085${token}\u0085`],
      ['inside', (token) => `${token.slice(0, 20)}\u0085${token.slice(20)}`],
    ];
    const VALUES: Array<['server' | 'worker', string]> = [
      ['server', 'secrets.pluginServerToken.token'],
      ['worker', 'secrets.pluginWorkerToken.token'],
    ];
    const withBad = (position: 'server' | 'worker', bad: string): { server: string; worker: string } =>
      position === 'server' ? { server: bad, worker: newToken() } : { server: newToken(), worker: bad };

    test('the test input is a real U+0085: written as a YAML escape (a raw one is folded into a space), and the plugin\'s own trim() keeps it', () => {
      const bad = `${SERVER_TOKEN}\u0085`;
      const file = jsonTokenValues({ server: bad });
      expect(file.includes('\u0085'), 'the values file holds a raw U+0085, which YAML folds into a space').toBe(false);
      expect(file).toContain('\\u0085');
      // What packages/agentic-tools/src/auth.ts does with a value (`raw.trim()`) and src/core/plugin-client.ts does with a variable: the NEL stays.
      expect(bad.trim() === bad, 'JavaScript trim() removes U+0085').toBe(true);
      // The YAML parser the chart's helm uses is not js-yaml, but both read the escape as the character itself.
      expect((yaml.load(file) as { secrets: { pluginServerToken: { token: string } } }).secrets.pluginServerToken.token === bad).toBe(true);
    });

    describe.each(VALUES)('in the %s value', (position, named) => {
      test.each(POSITION_OF_NEL)('U+0085 %s fails the render under the "not visible ASCII" clause, names that value only and does not print it', (_where, make) => {
        const token = newToken();
        const bad = make(token);
        const good = newToken();
        const run = refused({ values: jsonTokenValues(withBad(position, bad)) });
        expect(run.status, 'the render must fail').not.toBe(0);
        expect(run.stderr).toContain(`${named} contains a character that is not visible ASCII`);
        expect(run.stderr).not.toContain(`${named} has fewer than 32 characters`);
        for (const [, other] of VALUES.filter(([name]) => name !== position)) expect(run.stderr.includes(`${other} contains`), 'the value that is fine is named').toBe(false);
        for (const secret of [token, good]) {
          expect(run.stderr.includes(secret), 'the message holds a token').toBe(false);
          expect(run.stderr.includes(secret.slice(0, 24)), 'the message holds part of a token').toBe(false);
        }
        expect(run.stderr).not.toMatch(/nil pointer|<nil>|error calling/);
      });
    });

    test('a NEL after 31 characters is reported as not visible ASCII, not as too short (the plugin does not trim it, so it counts 32 and refuses the character)', () => {
      const run = refused({ values: jsonTokenValues({ server: `${hex(31)}\u0085`, worker: newToken() }) });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('secrets.pluginServerToken.token contains a character that is not visible ASCII');
      expect(run.stderr).not.toContain('has fewer than 32 characters');
    });

    test('both values with a NEL are both named', () => {
      const run = refused({ values: jsonTokenValues({ server: `${newToken()}\u0085`, worker: `\u0085${newToken()}` }) });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('secrets.pluginServerToken.token contains a character that is not visible ASCII');
      expect(run.stderr).toContain('secrets.pluginWorkerToken.token contains a character that is not visible ASCII');
    });

    test.each<['server' | 'worker']>([['server'], ['worker']])('through --set-json (placeholder values, since they reach helm\'s arguments) in the %s value: the render fails and names that value', (position) => {
      const good = 'b'.repeat(32);
      const bad = `${'a'.repeat(32)}\\u0085`;
      const entry = (name: string, json: string): string => `secrets.${name}.token="${json}"`;
      const run = refused({
        setJson: position === 'server' ? [entry('pluginServerToken', bad), entry('pluginWorkerToken', good)] : [entry('pluginServerToken', good), entry('pluginWorkerToken', bad)],
      });
      expect(run.status, 'the render must fail').not.toBe(0);
      const named = position === 'server' ? 'secrets.pluginServerToken.token' : 'secrets.pluginWorkerToken.token';
      expect(run.stderr).toContain(`${named} contains a character that is not visible ASCII`);
      expect(run.stderr.includes('a'.repeat(32)), 'the message holds the value').toBe(false);
    });

    test.each(['\u0085', '\u0085\u0085'])('a value that is only NEL (%j) is whitespace to the chart, so it counts as not supplied: it is never written to the Secret', (blank) => {
      // With a valid other value the chart owns the Secret and the "supply both" message fires; with nothing else the Secret is the operator's and nothing is written.
      const run = refused({ values: jsonTokenValues({ server: blank, worker: newToken() }) });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/supply both/);
      const { docs } = render({ values: jsonTokenValues({ server: blank }) });
      expect(docs.filter((doc) => doc.kind === 'Secret')).toEqual([]);
    });

    test('with authentication off the plugin reads no token, so a NEL does not fail the render', () => {
      const { docs } = render({ values: jsonTokenValues({ server: `${newToken()}\u0085`, worker: `\u0085${newToken()}` }), set: [AUTH_OFF] });
      expect(secretOf(docs)).toBeDefined();
    });
  });

  describe('characters that both languages trim stay allowed at the edges: only U+0085 is refused (audit finding A-005)', () => {
    // Go's strings.TrimSpace (Sprig trim) and JavaScript's String.prototype.trim() both remove each of these, so the chart and the plugin agree.
    // U+FEFF is not in the list: JavaScript trims it and Go does not, so it has its own block below (Cross-Agent Review CR-002). Before that, the chart refused a value the plugin accepts.
    const BOTH_TRIM: Array<[string, string]> = [
      ['NBSP (U+00A0)', '\u00a0'],
      ['U+1680', '\u1680'],
      ['U+2028 (line separator)', '\u2028'],
      ['U+2029 (paragraph separator)', '\u2029'],
      ['U+3000 (ideographic space)', '\u3000'],
      ['a vertical tab', '\v'],
      ['a form feed', '\f'],
    ];

    test.each(BOTH_TRIM)('%s at both ends of a valid value: JavaScript trims it, and the render succeeds and writes the value as supplied', (_label, edge) => {
      const server = `${edge}${SERVER_TOKEN}${edge}`;
      const worker = `${edge}${WORKER_TOKEN}${edge}`;
      // The plugin's own rule (auth.ts: `raw.trim()`, then 32 or more visible-ASCII characters) accepts the value, which is why the chart must too.
      // The plugin's tests pin the trimming of \n, spaces and tabs only (packages/agentic-tools/tests/unit/auth.test.ts), so this checks the JavaScript side itself.
      expect(server.trim() === SERVER_TOKEN, 'JavaScript trim() keeps the edge character').toBe(true);
      expect(worker.trim() === WORKER_TOKEN, 'JavaScript trim() keeps the edge character').toBe(true);
      const { docs } = render({ values: jsonTokenValues({ server, worker }) });
      const secret = secretOf(docs);
      expect(secret, 'the chart renders the Secret').toBeDefined();
      // The value reached the chart with its edge character (not folded into a space by the YAML parser), and the chart wrote it unchanged.
      expect(storedIn(secret)[SERVER_KEY] === server, 'the server key holds the value as supplied').toBe(true);
      expect(storedIn(secret)[WORKER_KEY] === worker, 'the worker key holds the value as supplied').toBe(true);
    });
  });

  describe('U+FEFF (the byte order mark): JavaScript trims it and Go does not, so the plugin accepts the value and the chart must too (Cross-Agent Review CR-002)', () => {
    // JavaScript's String.prototype.trim() removes U+FEFF, which the plugin (auth.ts) and the client (plugin-client.ts) use; Sprig's trim (Go's strings.TrimSpace) does not.
    // So a value with U+FEFF at an edge and 32 or more visible ASCII characters inside is a token to the plugin, and the chart refused it as non-ASCII. U+0085 is the
    // reverse difference (A-005) and stays refused wherever it stands. U+FEFF inside the token is not an edge: the plugin refuses it, and so does the chart.
    const FEFF = '\ufeff';
    const ACCEPTED: Array<[string, (token: string) => string]> = [
      ['at the start', (token) => `${FEFF}${token}`],
      ['at the end', (token) => `${token}${FEFF}`],
      ['at both ends', (token) => `${FEFF}${token}${FEFF}`],
      ['several in a row at both ends', (token) => `${FEFF}${FEFF}${FEFF}${token}${FEFF}${FEFF}`],
      ['interleaved with spaces and tabs at both ends', (token) => ` ${FEFF} \t${FEFF}\n${token}${FEFF} \t ${FEFF}\t`],
      ['interleaved with the characters both languages trim (NBSP, U+2028, U+3000, a vertical tab, a form feed)', (token) => `\u00a0${FEFF}\u2028${FEFF}\u3000\v${token}\f${FEFF}\u00a0${FEFF}\u3000`],
      // No bound on the alternation: 300 on each side, 1,200 characters of edge in all.
      ['alternating with a space 300 times at both ends', (token) => `${(` ${FEFF}`).repeat(300)}${token}${(`${FEFF} `).repeat(300)}`],
    ];
    const WHO: Array<['server' | 'worker', string]> = [
      ['server', 'secrets.pluginServerToken.token'],
      ['worker', 'secrets.pluginWorkerToken.token'],
    ];

    /** The plugin's own validator (packages/agentic-tools/src/auth.ts) and the client's own credential read (src/core/plugin-client.ts), on one stored value. */
    function pluginAccepts(server: string, worker: string): boolean {
      try {
        return loadAuthConfig({ [SERVER_TOKEN_ENV]: server, [WORKER_TOKEN_ENV]: worker }).mode === 'enforced';
      } catch {
        return false;
      }
    }
    function clientAccepts(value: string): boolean {
      const variable = 'NLP_MS_TEST_CR002_TOKEN';
      process.env[variable] = value;
      try {
        const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined, fatal: () => undefined } as unknown as Logger;
        const client = new PluginClient({ name: 'agentic-tools', url: 'http://127.0.0.1:9', tokenEnvVar: variable }, silent);
        return typeof (client as unknown as { resolveCredential(): string | undefined }).resolveCredential() === 'string';
      } catch {
        return false;
      } finally {
        delete process.env[variable];
      }
    }

    describe.each(ACCEPTED)('U+FEFF %s of a valid value', (_label, make) => {
      test.each(WHO)('in the %s token: JavaScript trims it to the token, the render succeeds, the Secret holds the value as supplied, and the plugin and the client accept what it holds', (position) => {
        const token = position === 'server' ? SERVER_TOKEN : WORKER_TOKEN;
        const other = position === 'server' ? WORKER_TOKEN : SERVER_TOKEN;
        const supplied = make(token);
        expect(supplied.trim() === token, 'JavaScript trim() leaves the token').toBe(true);
        expect(supplied.includes(FEFF), 'the test value holds a U+FEFF').toBe(true);
        const file = jsonTokenValues(position === 'server' ? { server: supplied, worker: other } : { server: other, worker: supplied });
        expect(file.includes(FEFF), 'the values file holds a raw U+FEFF, which YAML refuses').toBe(false);
        const { docs } = render({ values: file });
        const stored = storedIn(secretOf(docs));
        const storedServer = stored[SERVER_KEY] ?? '';
        const storedWorker = stored[WORKER_KEY] ?? '';
        expect((position === 'server' ? storedServer : storedWorker) === supplied, 'the Secret holds the value as supplied').toBe(true);
        expect(pluginAccepts(storedServer, storedWorker), 'the plugin accepts the stored values').toBe(true);
        expect(clientAccepts(position === 'server' ? storedServer : storedWorker), 'the client accepts the stored value').toBe(true);
      });
    });

    test('both tokens with U+FEFF at both ends render, and the plugin accepts what the Secret holds', () => {
      const server = `${FEFF}${SERVER_TOKEN}${FEFF}`;
      const worker = ` ${FEFF}${WORKER_TOKEN}${FEFF} `;
      const stored = storedIn(secretOf(render({ values: jsonTokenValues({ server, worker }) }).docs));
      expect(stored[SERVER_KEY] === server && stored[WORKER_KEY] === worker, 'the Secret holds both values as supplied').toBe(true);
      expect(pluginAccepts(stored[SERVER_KEY] ?? '', stored[WORKER_KEY] ?? '')).toBe(true);
    });

    test('exactly 32 characters with U+FEFF at both ends render; the length is counted after the trim', () => {
      const server = `${FEFF}!${hex(30)}~${FEFF}`;
      const worker = `${FEFF}~${hex(30)}!${FEFF}`;
      expect(server.trim()).toHaveLength(32);
      const stored = storedIn(secretOf(render({ values: jsonTokenValues({ server, worker }) }).docs));
      expect(stored[SERVER_KEY] === server, 'the server key holds the value as supplied').toBe(true);
      expect(pluginAccepts(stored[SERVER_KEY] ?? '', stored[WORKER_KEY] ?? '')).toBe(true);
    });

    test.each(WHO)('31 characters with U+FEFF at both ends in the %s token fail the render as too short, as the plugin would', (position, named) => {
      const short = `${FEFF}${hex(31)}${FEFF}`;
      expect(short.length, 'the raw length is 33').toBe(33);
      expect(pluginAccepts(short, newToken()), 'the plugin refuses it').toBe(false);
      const run = refused({ values: jsonTokenValues(position === 'server' ? { server: short, worker: newToken() } : { server: newToken(), worker: short }) });
      expect(run.status, 'the render must fail').not.toBe(0);
      expect(run.stderr).toContain(`${named} has fewer than 32 characters`);
      expect(run.stderr).not.toContain(`${named} contains a character that is not visible ASCII`);
    });

    test.each(WHO)('a single U+FEFF inside the %s token is not an edge: the render fails under the "not visible ASCII" clause, as the plugin refuses it', (position, named) => {
      const inner = `${SERVER_TOKEN.slice(0, 20)}${FEFF}${SERVER_TOKEN.slice(20)}`;
      expect(pluginAccepts(inner, WORKER_TOKEN), 'the plugin refuses it').toBe(false);
      const run = refused({ values: jsonTokenValues(position === 'server' ? { server: inner, worker: WORKER_TOKEN } : { server: SERVER_TOKEN, worker: inner }) });
      expect(run.status, 'the render must fail').not.toBe(0);
      expect(run.stderr).toContain(`${named} contains a character that is not visible ASCII`);
      expect(run.stderr.includes(SERVER_TOKEN.slice(0, 24)), 'the message holds part of a token').toBe(false);
    });

    test('a U+FEFF inside and one at the edge: only the one inside counts, and it is refused', () => {
      const bad = `${FEFF}${SERVER_TOKEN.slice(0, 20)}${FEFF}${SERVER_TOKEN.slice(20)}${FEFF}`;
      expect(pluginAccepts(bad, WORKER_TOKEN)).toBe(false);
      const run = refused({ values: jsonTokenValues({ server: bad, worker: WORKER_TOKEN }) });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('secrets.pluginServerToken.token contains a character that is not visible ASCII');
    });

    test.each([
      ['U+0085 at the end, U+FEFF at the start', (token: string) => `${FEFF}${token}\u0085`],
      ['U+0085 at the start, U+FEFF at the end', (token: string) => `\u0085${token}${FEFF}`],
      ['U+0085 between U+FEFF and the token', (token: string) => `${FEFF}\u0085${token}${FEFF}`],
      ['U+0085 and U+FEFF at both ends', (token: string) => `${FEFF}\u0085${token}\u0085${FEFF}`],
    ])('A-005 stays: %s is refused under the "not visible ASCII" clause (JavaScript keeps the NEL)', (_label, make) => {
      const bad = make(SERVER_TOKEN);
      expect(pluginAccepts(bad, WORKER_TOKEN), 'the plugin refuses it').toBe(false);
      const run = refused({ values: jsonTokenValues({ server: bad, worker: WORKER_TOKEN }) });
      expect(run.status, 'the render must fail').not.toBe(0);
      expect(run.stderr).toContain('secrets.pluginServerToken.token contains a character that is not visible ASCII');
      expect(run.stderr).not.toContain('has fewer than 32 characters');
    });

    test('two values that differ only by U+FEFF at an edge are the same token to the plugin, and fail the render as equal', () => {
      const server = SERVER_TOKEN;
      const worker = `${FEFF}${SERVER_TOKEN}${FEFF}`;
      expect(pluginAccepts(server, worker), 'the plugin refuses two equal tokens').toBe(false);
      const run = refused({ values: jsonTokenValues({ server, worker }) });
      expect(run.status).not.toBe(0);
      NAMES_BOTH(run.stderr);
      expect(run.stderr).toMatch(/hold the same value/);
      expect(run.stderr.includes(SERVER_TOKEN), 'the message holds a token').toBe(false);
    });

    test.each([FEFF, `${FEFF}${FEFF}`, ` ${FEFF} \t${FEFF}`])('a value that is only U+FEFF and whitespace (%j) is empty to the plugin, so it counts as not supplied, as a whitespace-only value does', (blank) => {
      expect(blank.trim(), 'JavaScript trim() empties it').toBe('');
      const run = refused({ values: jsonTokenValues({ server: blank, worker: WORKER_TOKEN }) });
      expect(run.status).not.toBe(0);
      NAMES_BOTH(run.stderr);
      expect(run.stderr).toMatch(/supply both/);
      const { docs } = render({ values: jsonTokenValues({ server: blank }) });
      expect(docs.filter((doc) => doc.kind === 'Secret'), 'it does not make the chart the owner').toEqual([]);
    });

    test('with authentication off the plugin reads no token, so a U+FEFF does not fail the render', () => {
      const { docs } = render({ values: jsonTokenValues({ server: `${SERVER_TOKEN.slice(0, 20)}${FEFF}${SERVER_TOKEN.slice(20)}`, worker: `${FEFF}${WORKER_TOKEN}` }), set: [AUTH_OFF] });
      expect(secretOf(docs)).toBeDefined();
    });

    test('a value with U+FEFF at an edge gives the pod annotation a checksum over the value as supplied, and a value without it gives another one (what the chart stores is what the checksum covers)', () => {
      const bare = checksumOf(render({ values: jsonTokenValues({ server: SERVER_TOKEN, worker: WORKER_TOKEN }) }).docs, 'plugin');
      const marked = checksumOf(render({ values: jsonTokenValues({ server: `${FEFF}${SERVER_TOKEN}`, worker: WORKER_TOKEN }) }).docs, 'plugin');
      expect(bare).toMatch(/^[0-9a-f]{64}$/);
      expect(marked).toMatch(/^[0-9a-f]{64}$/);
      expect(marked === bare, 'the annotation is the same for two stored values that differ').toBe(false);
    });
  });

  test('two values that are equal after trimming fail the render and name both values', () => {
    const run = refused({ values: jsonTokenValues({ server: SERVER_TOKEN, worker: ` ${SERVER_TOKEN}\n` }) });
    expect(run.status).not.toBe(0);
    NAMES_BOTH(run.stderr);
    expect(run.stderr).toMatch(/different/);
    expect(run.stderr.includes(SERVER_TOKEN), 'the message holds a token').toBe(false);
  });

  test.each(['   ', '\t', '\n  \n'])('a whitespace-only value (%j) counts as not supplied: with a valid other value the render fails with the "supply both" message', (blank) => {
    for (const values of [jsonTokenValues({ server: blank, worker: WORKER_TOKEN }), jsonTokenValues({ server: SERVER_TOKEN, worker: blank })]) {
      const run = refused({ values });
      expect(run.status).not.toBe(0);
      NAMES_BOTH(run.stderr);
      expect(run.stderr).toMatch(/supply both/);
      expect(run.stderr).toMatch(/manage the whole Secret/);
    }
  });

  test.each(['   ', '\t', '\n  \n'])('a whitespace-only value (%j) does not make the chart the owner: with no other value the render succeeds and has no Secret', (blank) => {
    for (const values of [jsonTokenValues({ server: blank }), jsonTokenValues({ worker: blank }), jsonTokenValues({ server: blank, worker: blank })]) {
      const { docs } = render({ values });
      expect(docs.filter((doc) => doc.kind === 'Secret')).toEqual([]);
      expect(checksumOf(docs, 'plugin')).toBeUndefined();
    }
  });

  test('two whitespace-only values with another credential supplied: the chart owns the Secret, so the render fails with the "supply both" message', () => {
    const run = refused({ values: jsonTokenValues({ server: '  ', worker: '\n' }), set: [`secrets.auth.token=${PLACEHOLDER}`] });
    expect(run.status).not.toBe(0);
    NAMES_BOTH(run.stderr);
    expect(run.stderr).toMatch(/supply both/);
  });

  test('with authentication off the plugin reads no token, so a value it would refuse does not fail the render', () => {
    const { docs } = render({ values: jsonTokenValues({ server: 'short', worker: `${hex(20)} ${hex(20)}` }), set: [AUTH_OFF] });
    expect(secretOf(docs)).toBeDefined();
  });

  test('with the plugin disabled there is nothing to authenticate, so a value it would refuse does not fail the render', () => {
    const { docs } = render({ values: jsonTokenValues({ server: 'short', worker: 'short too' }), set: ['plugins.agentic-tools.enabled=false'] });
    expect(secretOf(docs)).toBeDefined();
  });

  test('an operator-owned Secret is not looked into: the chart asks for nothing and renders', () => {
    expect(render().docs.filter((doc) => doc.kind === 'Secret')).toEqual([]);
  });
});

describe('the plugin\'s own env must not name the variables the chart sets (#619, design D7, audit finding A-004)', () => {
  // `plugins.agentic-tools.env` is rendered after the chart's AGENTIC_TOOLS_* entries, and Kubernetes keeps the last entry of a name: an entry named
  // AGENTIC_TOOLS_AUTH_DISABLED switched authentication off while NOTES.txt said it was enforced, and an entry named AGENTIC_TOOLS_SERVER_TOKEN or
  // AGENTIC_TOOLS_WORKER_TOKEN with a value put a token into the Deployment over the secretKeyRef.
  const VARIABLES = ['AGENTIC_TOOLS_AUTH_DISABLED', 'AGENTIC_TOOLS_SERVER_TOKEN', 'AGENTIC_TOOLS_WORKER_TOKEN'];
  const envJson = (entries: unknown[]): string => `plugins.agentic-tools.env=${JSON.stringify(entries)}`;
  const MODES: Array<[string, HelmTemplateOptions]> = [
    ['authentication on, an operator-owned Secret (the default)', {}],
    ['authentication off', { set: [AUTH_OFF] }],
    ['authentication on, a chart-owned Secret with both tokens', { values: BOTH_TOKENS }],
  ];

  describe.each(MODES)('with %s', (_mode, base) => {
    test.each(VARIABLES)('an env entry named %s fails the render, points to auth.enabled and the secrets.* values, and does not print the entry\'s value', (variable) => {
      const canary = `CANARY${hex(24)}`;
      const run = refused({ ...base, setJson: [envJson([{ name: variable, value: canary }])] });
      expect(run.status, 'the render must fail').not.toBe(0);
      expect(run.stderr).toContain(variable);
      expect(run.stderr).toMatch(/plugins\.agentic-tools\.auth\.enabled/);
      expect(run.stderr).toMatch(/secrets\.pluginServerToken/);
      expect(run.stderr).toMatch(/secrets\.pluginWorkerToken/);
      expect(run.stderr.includes(canary), 'the message holds the entry\'s value').toBe(false);
      expect(run.stderr).not.toMatch(/nil pointer|<nil>|error calling/);
    });
  });

  test.each(VARIABLES)('an env entry named %s that reads a Secret (valueFrom) fails the render as well', (variable) => {
    const run = refused({ setJson: [envJson([{ name: variable, valueFrom: { secretKeyRef: { name: 'mine', key: 'k' } } }])] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(variable);
  });

  test('the entry is found among others, and the message names only the variable that offends', () => {
    const run = refused({ setJson: [envJson([{ name: 'LOG_LEVEL', value: 'debug' }, { name: 'AGENTIC_TOOLS_SERVER_TOKEN', value: 'x' }, { name: 'PORT', value: '9' }])] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('AGENTIC_TOOLS_SERVER_TOKEN');
    expect(run.stderr).not.toContain('AGENTIC_TOOLS_WORKER_TOKEN');
    expect(run.stderr).not.toContain('LOG_LEVEL');
  });

  test('other entries, and names that only resemble the three, render and reach the container', () => {
    const entries = [
      { name: 'LOG_LEVEL', value: 'debug' },
      { name: 'PORT', value: '8081' },
      { name: 'AGENTIC_TOOLS_SERVER_TOKEN_FILE', value: '/x' },
      { name: 'MY_AGENTIC_TOOLS_AUTH_DISABLED', value: 'true' },
      { name: 'agentic_tools_auth_disabled', value: 'true' },
    ];
    const { docs } = render({ setJson: [envJson(entries)] });
    const container = pluginContainer(docs);
    for (const entry of entries) expect(envEntry(container, entry.name)?.value, entry.name).toBe(entry.value);
    // The chart's own entries are still there, and the opt-out is still not set.
    expect(secretRef(container, 'AGENTIC_TOOLS_SERVER_TOKEN')).toMatchObject({ key: SERVER_KEY });
    expect(envEntry(container, 'AGENTIC_TOOLS_AUTH_DISABLED')).toBeUndefined();
  });

  test('an empty env and an absent env render as before', () => {
    expect(render({ setJson: [envJson([])] }).text).toBe(render().text);
    expect(render({ set: ['plugins.agentic-tools.env=null'] }).text).toBe(render().text);
  });

  describe('the message grows with the count: one name reads as it always did, several name them once each (finding N1)', () => {
    // The text for ONE name, verbatim as it was before N1: a test of this exact sentence stops anyone changing it by accident.
    const oneName = (name: string): string =>
      `plugins.agentic-tools.env names ${name}, but the chart owns that variable of the plugin: an env entry of that name is rendered after the chart's and overrides it, so it would switch authentication off while the notes say it is enforced, or put a token into the Deployment in place of the Secret reference. Remove the entry. To switch authentication off set plugins.agentic-tools.auth.enabled=false; to give the plugin its tokens supply secrets.pluginServerToken.token and secrets.pluginWorkerToken.token, or add their keys to the Secret you manage yourself. The value of the entry is not printed here.`;
    /** The names the message lists, in the order it lists them. */
    const namedBy = (stderr: string): string[] => /plugins\.agentic-tools\.env names (.+?), but the chart owns /.exec(stderr)?.[1]?.split(', ') ?? [];
    const entry = (name: string): { name: string; value: string } => ({ name, value: 'x' });

    test.each(VARIABLES)('one name (%s): the whole message is the text it had before, byte for byte', (variable) => {
      const run = refused({ setJson: [envJson([entry(variable)])] });
      expect(run.status).not.toBe(0);
      expect(run.stderr.includes(oneName(variable)), 'the one-name message changed').toBe(true);
    });

    test('one name, repeated in the list: it is named once and the message is the one-name text', () => {
      const run = refused({ setJson: [envJson([entry('AGENTIC_TOOLS_AUTH_DISABLED'), entry('LOG_LEVEL'), entry('AGENTIC_TOOLS_AUTH_DISABLED')])] });
      expect(namedBy(run.stderr)).toEqual(['AGENTIC_TOOLS_AUTH_DISABLED']);
      expect(run.stderr.includes(oneName('AGENTIC_TOOLS_AUTH_DISABLED'))).toBe(true);
    });

    test.each([
      ['two names', ['AGENTIC_TOOLS_SERVER_TOKEN', 'AGENTIC_TOOLS_AUTH_DISABLED']],
      ['three names', ['AGENTIC_TOOLS_WORKER_TOKEN', 'AGENTIC_TOOLS_AUTH_DISABLED', 'AGENTIC_TOOLS_SERVER_TOKEN']],
    ])('%s: they are listed in the order of the env list, and the sentence is in the plural', (_label, names) => {
      const run = refused({ setJson: [envJson([entry('LOG_LEVEL'), ...names.map(entry)])] });
      expect(run.status).not.toBe(0);
      expect(namedBy(run.stderr)).toEqual(names);
      expect(run.stderr).toContain(', but the chart owns those variables of the plugin: env entries of those names are rendered after the chart\'s and override them, so they would switch authentication off');
      expect(run.stderr).toContain('Remove the entries.');
      expect(run.stderr).toContain('The values of the entries are not printed here.');
      // None of the singular phrasing survives, and the pointers to auth.enabled and the secrets.* values stay.
      expect(run.stderr).not.toMatch(/that variable|an env entry of that name|Remove the entry\.|The value of the entry/);
      expect(run.stderr).toMatch(/plugins\.agentic-tools\.auth\.enabled=false/);
      expect(run.stderr).toMatch(/secrets\.pluginServerToken\.token and secrets\.pluginWorkerToken\.token/);
    });

    test('names repeated in the list are each listed once, whatever the count', () => {
      const list = ['AGENTIC_TOOLS_WORKER_TOKEN', 'AGENTIC_TOOLS_WORKER_TOKEN', 'AGENTIC_TOOLS_AUTH_DISABLED', 'AGENTIC_TOOLS_WORKER_TOKEN', 'AGENTIC_TOOLS_AUTH_DISABLED'];
      const run = refused({ setJson: [envJson(list.map(entry))] });
      expect(namedBy(run.stderr)).toEqual(['AGENTIC_TOOLS_WORKER_TOKEN', 'AGENTIC_TOOLS_AUTH_DISABLED']);
      for (const name of ['AGENTIC_TOOLS_WORKER_TOKEN', 'AGENTIC_TOOLS_AUTH_DISABLED']) {
        expect(run.stderr.split(name).length - 1, `${name} appears once in the message`).toBe(1);
      }
      expect(run.stderr).toContain('those variables');
    });

    test('several names do not print an entry\'s value, and a name that only resembles one is not listed', () => {
      const canary = `CANARY${hex(24)}`;
      const run = refused({ setJson: [envJson([{ name: 'AGENTIC_TOOLS_SERVER_TOKEN', value: canary }, { name: 'AGENTIC_TOOLS_AUTH_DISABLED', value: canary }, { name: 'AGENTIC_TOOLS_SERVER_TOKEN_FILE', value: canary }])] });
      expect(namedBy(run.stderr)).toEqual(['AGENTIC_TOOLS_SERVER_TOKEN', 'AGENTIC_TOOLS_AUTH_DISABLED']);
      expect(run.stderr.includes(canary), 'the message holds an entry\'s value').toBe(false);
      expect(run.stderr).not.toContain('AGENTIC_TOOLS_SERVER_TOKEN_FILE');
    });
  });

  describe('an env or envFrom that is not a list fails in the guard itself, naming the key (audit finding A-007)', () => {
    // The loop that sets PORT stops a map-valued env today with an unrelated template error (`can't evaluate field name`), and a map of maps rendered
    // (its entries became container fields, not variables). The guard must not depend on that loop, so it refuses the shape and says why.
    const CANARY = `CANARY${hex(24)}`;
    const NOT_A_LIST: Array<[string, 'env' | 'envFrom', unknown]> = [
      ['a map holding an env list (it would inject an env: list)', 'env', { env: [{ name: 'AGENTIC_TOOLS_AUTH_DISABLED', value: CANARY }] }],
      ['a map of maps (this one rendered)', 'env', { x: { name: 'AGENTIC_TOOLS_AUTH_DISABLED', value: CANARY } }],
      ['a map of strings', 'env', { LOG_LEVEL: CANARY }],
      ['an empty map', 'env', {}],
      ['a string', 'env', `AGENTIC_TOOLS_AUTH_DISABLED=${CANARY}`],
      ['a number', 'env', 7],
      ['a map (one source, not a list of sources)', 'envFrom', { configMapRef: { name: CANARY } }],
      ['an empty map', 'envFrom', {}],
      ['a string', 'envFrom', CANARY],
      ['a number', 'envFrom', 7],
    ];
    const set = (key: string, value: unknown): string => `plugins.agentic-tools.${key}=${JSON.stringify(value)}`;

    describe.each(NOT_A_LIST)('%s as %s', (_label, key, value) => {
      test.each([
        ['authentication on', {}],
        ['authentication off', { set: [AUTH_OFF] }],
        ['a chart-owned Secret with both tokens', { values: BOTH_TOKENS }],
      ] as Array<[string, HelmTemplateOptions]>)('with %s the render fails, names the key, says it must be a list and prints no value', (_mode, base) => {
        const run = refused({ ...base, setJson: [set(key, value)] });
        expect(run.status, 'the render must fail').not.toBe(0);
        // The key, as a whole word: `env` must not be matched inside `envFrom`.
        expect(run.stderr).toMatch(new RegExp(`plugins\\.agentic-tools\\.${key}\\b(?!From)`));
        expect(run.stderr).toMatch(/must be a list/);
        expect(run.stderr.includes(CANARY), 'the message holds a value').toBe(false);
        // The guard says it, not the loop that happens to run after it.
        expect(run.stderr).not.toMatch(/can't evaluate field|nil pointer|<nil>|error calling|range can't iterate/);
      });
    });

    test('the key it names is the one that is wrong: an env that is a list and an envFrom that is a map names envFrom only', () => {
      const run = refused({ setJson: [set('env', [{ name: 'LOG_LEVEL', value: 'debug' }]), set('envFrom', { configMapRef: { name: 'x' } })] });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain('plugins.agentic-tools.envFrom');
      expect(run.stderr).not.toMatch(/plugins\.agentic-tools\.env\b(?!From)/);
    });

    describe('the message gives a fix that works on a stored value too (fifth audit round, F-K1)', () => {
      // "Write it as a list, or remove it" sent an operator whose release STORES the bad value (a release of `main` installed with `env: {}`) to a fix that cannot
      // work for them: `helm upgrade --reuse-values` merges the stored value back, so deleting the key, `null` (through --set-json or a values file) and
      // --reset-then-reuse-values all stay refused (observed by the tester with Helm 3.20.2), and only a list is accepted. The message says that a list is needed,
      // gives the two forms that work (`<key>: []`, and for --reuse-values `--set-json 'plugins.agentic-tools.<key>=[]'`) and no longer says "remove it".
      const STORED_CANARY = `CANARY${hex(24)}`;
      const EXTERNAL = ['plugins.agentic-tools.image=null', 'plugins.agentic-tools.endpoint=http://agentic-tools.elsewhere.svc:8080'];
      const MODES: Array<[string, HelmTemplateOptions]> = [
        ['authentication on', {}],
        ['authentication off', { set: [AUTH_OFF] }],
        ['an external plugin (an endpoint and no image)', { set: EXTERNAL }],
      ];
      const SHAPES: Array<[string, unknown]> = [
        ['an empty map', {}],
        ['a map holding a value', { LOG_LEVEL: STORED_CANARY }],
      ];
      const KEYS: Array<'env' | 'envFrom'> = ['env', 'envFrom'];
      const other = (key: 'env' | 'envFrom'): string => (key === 'env' ? 'envFrom' : 'env');

      describe.each(KEYS)('%s', (key) => {
        describe.each(MODES)('with %s', (_mode, base) => {
          test.each(SHAPES)('%s fails the render, still says it must be a list, and offers the forms that work', (_shape, value) => {
            const run = refused({ ...base, setJson: [set(key, value)] });
            expect(run.status, 'the render must fail').not.toBe(0);
            // What was there before stays: the key, whole word, "must be a list", and no value.
            expect(run.stderr).toMatch(new RegExp(`plugins\\.agentic-tools\\.${key}\\b(?!From)`));
            expect(run.stderr).toMatch(/must be a list/);
            expect(run.stderr).toContain('The value is not printed here.');
            expect(run.stderr.includes(STORED_CANARY), 'the message holds a value').toBe(false);
            // "remove it" is true only when nothing is stored, so it is gone from the message.
            expect(run.stderr).not.toMatch(/remove it/i);
            // The two forms that work, for the key the message is about.
            expect(run.stderr).toContain(`${key}: []`);
            expect(run.stderr).toContain('--reuse-values');
            expect(run.stderr).toContain(`--set-json 'plugins.agentic-tools.${key}=[]'`);
            // Why the forms differ: deleting the key and `null` are the fixes an operator tries first, and neither drops a stored value (fifth audit round, part 16, T-002).
            expect(run.stderr).toContain('not dropped by deleting the key or by setting it to null');
            // And not for the other key: the message is about one key.
            expect(run.stderr).not.toContain(`${other(key)}: []`);
            expect(run.stderr).not.toContain(`plugins.agentic-tools.${other(key)}=[]`);
          });
        });
      });

      test.each(KEYS)('the --set-json form the %s message gives is accepted: it clears the stored value, and the render is the same as with the key unset', (key) => {
        const run = refused({ setJson: [set(key, {})] });
        const hint = /--set-json '([^']+)'/.exec(run.stderr)?.[1];
        expect(hint, 'the message gives a --set-json form').toBeDefined();
        expect(hint).toBe(`plugins.agentic-tools.${key}=[]`);
        expect(render({ setJson: [hint as string] }).text).toBe(render().text);
      });

      // Both keys wrong at once: the message names one key at a time, `env` before `envFrom` (spec scenario "The message for a value that is not a list gives a fix
      // that works on a stored value", fifth audit round, part 17, O-002). The tests above set one bad key at a time, so nothing stopped the order of the list in
      // _helpers.tpl from being swapped, or the key from being hard-coded.
      // Helm prints its own `coalesce.go` warnings first, one per map key, and they name envFrom whatever the chart says (they come from merging the values, not from
      // the guard), so only the failure itself, from the `Error:` line on, is read here.
      const failure = (stderr: string): string => {
        const at = stderr.indexOf('Error: execution error');
        expect(at, 'stderr holds the chart\'s failure').toBeGreaterThanOrEqual(0);
        return stderr.slice(at);
      };
      describe.each(MODES)('with %s', (_mode, base) => {
        test('env and envFrom both an empty map: the message names env only, with the forms for env, and not envFrom', () => {
          const run = refused({ ...base, setJson: [set('env', {}), set('envFrom', {})] });
          expect(run.status, 'the render must fail').not.toBe(0);
          const message = failure(run.stderr);
          expect(message).toMatch(/plugins\.agentic-tools\.env is a map, but it must be a list/);
          expect(message).toContain('env: []');
          expect(message).toContain("--set-json 'plugins.agentic-tools.env=[]'");
          // Nothing of the second key: not its name, not its forms.
          expect(message).not.toContain('envFrom');
        });

        test('env and envFrom both a map holding a value: the same, and the value is not printed', () => {
          const run = refused({ ...base, setJson: [set('env', { LOG_LEVEL: STORED_CANARY }), set('envFrom', { LOG_LEVEL: STORED_CANARY })] });
          expect(run.status, 'the render must fail').not.toBe(0);
          const message = failure(run.stderr);
          expect(message).toMatch(/plugins\.agentic-tools\.env is a map, but it must be a list/);
          expect(message).not.toContain('envFrom');
          expect(message.includes(STORED_CANARY), 'the message holds a value').toBe(false);
        });

        test('env an empty list and envFrom an empty map: the message names envFrom only, with the forms for envFrom', () => {
          const run = refused({ ...base, setJson: [set('env', []), set('envFrom', {})] });
          expect(run.status, 'the render must fail').not.toBe(0);
          const message = failure(run.stderr);
          expect(message).toMatch(/plugins\.agentic-tools\.envFrom is a map, but it must be a list/);
          expect(message).toContain('envFrom: []');
          expect(message).toContain("--set-json 'plugins.agentic-tools.envFrom=[]'");
          // `env` as a key (the whole word, not the start of envFrom) is not named: not in the opening, not in a form.
          expect(message).not.toMatch(/plugins\.agentic-tools\.env\b(?!From)/);
          expect(message).not.toMatch(/(?<![A-Za-z])env: \[\]/);
        });
      });

      // The positive control: what already rendered still does, in every mode (no change of behaviour).
      describe.each(MODES)('with %s', (_mode, base) => {
        test.each([
          ['env an empty list', [set('env', [])]],
          ['envFrom an empty list', [set('envFrom', [])]],
          ['both keys an empty list', [set('env', []), set('envFrom', [])]],
          ['neither key set', []],
        ] as Array<[string, string[]]>)('%s renders', (_label, setJson) => {
          expect(refused({ ...base, setJson }).status).toBe(0);
        });
      });
    });

    test('with the plugin disabled nothing reads its env, so a map does not fail the render', () => {
      const { docs } = render({ set: ['plugins.agentic-tools.enabled=false'], setJson: [set('env', { x: { name: 'AGENTIC_TOOLS_AUTH_DISABLED', value: 'true' } }), set('envFrom', { configMapRef: { name: 'x' } })] });
      expect(find(docs, 'Deployment', PLUGIN_DEPLOYMENT)).toBeUndefined();
    });

    describe('what is a list, or is not set, renders as before', () => {
      test.each([
        ['env unset', {}],
        ['env null', { set: ['plugins.agentic-tools.env=null'] }],
        ['envFrom null', { set: ['plugins.agentic-tools.envFrom=null'] }],
        ['both null', { set: ['plugins.agentic-tools.env=null', 'plugins.agentic-tools.envFrom=null'] }],
        ['env an empty list', { setJson: [set('env', [])] }],
        ['envFrom an empty list', { setJson: [set('envFrom', [])] }],
      ] as Array<[string, HelmTemplateOptions]>)('%s renders the same as the default', (_label, options) => {
        expect(render(options).text).toBe(render().text);
      });

      test('a normal env list and a normal envFrom list render and reach the container', () => {
        const { docs } = render({ setJson: [set('env', [{ name: 'LOG_LEVEL', value: 'debug' }]), set('envFrom', [{ configMapRef: { name: 'agentic-tools-extra' } }])] });
        const container = pluginContainer(docs) as Container & { envFrom?: unknown[] };
        expect(envEntry(container, 'LOG_LEVEL')?.value).toBe('debug');
        expect(container.envFrom).toEqual([{ configMapRef: { name: 'agentic-tools-extra' } }]);
      });

      test('a list that holds a string is not a shape error of the key: the entry guard names the entry, and the message does not say "must be a list"', () => {
        // The key is a list, so the key's guard is satisfied; the entry is the next guard's concern (audit finding A-008, below).
        const run = refused({ setJson: [set('env', ['LOG_LEVEL=debug'])] });
        expect(run.stderr).not.toMatch(/must be a list/);
        expect(run.stderr).toMatch(/plugins\.agentic-tools\.env\[0\] is a string/);
      });
    });
  });

  describe('an env entry that is not a map with a string name fails in the guard itself, naming the index and the kind (audit finding A-008)', () => {
    // The guard of the list read only the entries that were maps with a string name. A string, null, a nested list or a number failed only through the loop of
    // plugin-deployment.yaml that looks for a PORT (a template error that does not name the key, and none at all for an external plugin), and a map with no name,
    // a capitalised Name or a name that is not a string rendered and was left to the API server. The guard says it itself, with the index and the Go kind of the
    // entry, and never the entry's value.
    const CANARY = `CANARY${hex(24)}`;
    const valid = (name: string): { name: string; value: string } => ({ name, value: 'x' });
    /** The list the test sends: two valid entries, then the bad one at index 2 (so the index in the message is the entry's position, not a count of anything else). */
    const listWith = (bad: unknown): unknown[] => [valid('LOG_LEVEL'), valid('PORT'), bad];
    const NUMBER = '(?:float64|int64)';
    const BAD_ENTRIES: Array<[string, unknown, RegExp]> = [
      ['a string', `AGENTIC_TOOLS_AUTH_DISABLED=${CANARY}`, /plugins\.agentic-tools\.env\[2\] is a string, but each entry must be a map with a string name/],
      ['null', null, /plugins\.agentic-tools\.env\[2\] is null, but each entry must be a map with a string name/],
      ['a nested list holding a map named AGENTIC_TOOLS_AUTH_DISABLED', [{ name: 'AGENTIC_TOOLS_AUTH_DISABLED', value: CANARY }], /plugins\.agentic-tools\.env\[2\] is a slice, but each entry/],
      ['a number', 7, new RegExp(`plugins\\.agentic-tools\\.env\\[2\\] is a ${NUMBER}, but each entry`)],
      ['a boolean', true, /plugins\.agentic-tools\.env\[2\] is a bool, but each entry/],
      ['a map with a number as its name', { name: 5, value: CANARY }, new RegExp(`plugins\\.agentic-tools\\.env\\[2\\] is a map whose name is a ${NUMBER}, but each entry`)],
      ['a map with a list as its name', { name: ['AGENTIC_TOOLS_AUTH_DISABLED'], value: CANARY }, /plugins\.agentic-tools\.env\[2\] is a map whose name is a slice, but each entry/],
      ['a map with a map as its name', { name: { x: CANARY }, value: CANARY }, /plugins\.agentic-tools\.env\[2\] is a map whose name is a map, but each entry/],
      ['a map with no name', { value: CANARY }, /plugins\.agentic-tools\.env\[2\] is a map with no name, but each entry/],
      ['a map with a null name', { name: null, value: CANARY }, /plugins\.agentic-tools\.env\[2\] is a map with no name, but each entry/],
      ['a map with a capitalised Name (Kubernetes reads field names case-sensitively)', { Name: 'AGENTIC_TOOLS_AUTH_DISABLED', value: CANARY }, /plugins\.agentic-tools\.env\[2\] is a map with no name, but each entry/],
      ['a map with an empty name', { name: '', value: CANARY }, /plugins\.agentic-tools\.env\[2\] is a map whose name is empty, but each entry/],
    ];

    describe.each(BAD_ENTRIES)('%s as an entry', (_label, bad, expected) => {
      test.each(MODES)('with %s the render fails, names the index and the kind, and prints no value', (_mode, base) => {
        const run = refused({ ...base, setJson: [envJson(listWith(bad))] });
        expect(run.status, 'the render must fail').not.toBe(0);
        expect(run.stderr).toMatch(expected);
        expect(run.stderr).toContain('each entry must be a map with a string name');
        expect(run.stderr.includes(CANARY), 'the message holds a value').toBe(false);
        // The guard says it, not the loop of plugin-deployment.yaml that happens to run after it, and it is not the message about an offending name.
        expect(run.stderr).not.toMatch(/can't evaluate field|nil pointer|<nil>|error calling|range can't iterate/);
        expect(run.stderr).not.toMatch(/plugins\.agentic-tools\.env names /);
      });
    });

    test('the index is the position of the entry: the first entry that is wrong is reported, wherever it stands', () => {
      const first = refused({ setJson: [envJson(['LOG_LEVEL=debug', valid('PORT')])] });
      expect(first.stderr).toMatch(/plugins\.agentic-tools\.env\[0\] is a string/);
      const second = refused({ setJson: [envJson([valid('LOG_LEVEL'), 7, valid('PORT'), 'x'])] });
      expect(second.stderr).toMatch(/plugins\.agentic-tools\.env\[1\] is a/);
      expect(second.stderr).not.toMatch(/plugins\.agentic-tools\.env\[3\]/);
    });

    test('a wrong entry fails the render even when another entry names a variable the chart owns', () => {
      const run = refused({ setJson: [envJson([{ name: 'AGENTIC_TOOLS_AUTH_DISABLED', value: CANARY }, 'x'])] });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toMatch(/plugins\.agentic-tools\.env\[1\] is a string/);
      expect(run.stderr.includes(CANARY), 'the message holds a value').toBe(false);
    });

    describe('an entry that is a map with a string name renders, whatever else it holds', () => {
      test('a normal entry with a value reaches the container', () => {
        const { docs } = render({ setJson: [envJson([valid('LOG_LEVEL')])] });
        expect(envEntry(pluginContainer(docs), 'LOG_LEVEL')?.value).toBe('x');
      });

      test('an entry that reads a Secret (valueFrom) reaches the container with its reference', () => {
        const entry = { name: 'FROM_SECRET', valueFrom: { secretKeyRef: { name: 'mine', key: 'k' } } };
        const { docs } = render({ setJson: [envJson([entry])] });
        expect(secretRef(pluginContainer(docs), 'FROM_SECRET')).toMatchObject({ name: 'mine', key: 'k' });
      });

      test('an entry with a name and no value (an empty variable) renders', () => {
        const { docs } = render({ setJson: [envJson([{ name: 'EMPTY_ONE' }])] });
        expect(envEntry(pluginContainer(docs), 'EMPTY_ONE')).toBeDefined();
      });
    });

    test('with the plugin disabled nothing reads its env, so a wrong entry does not fail the render', () => {
      const { docs } = render({ set: ['plugins.agentic-tools.enabled=false'], setJson: [envJson(listWith('x'))] });
      expect(find(docs, 'Deployment', PLUGIN_DEPLOYMENT)).toBeUndefined();
    });

    test('another plugin\'s entries are not this guard\'s concern: a plugin of your own with a number as a name renders', () => {
      const { docs } = render({
        set: ['plugins.my-tools.enabled=true', 'plugins.my-tools.image.repository=ghcr.io/x/my-tools', 'plugins.my-tools.image.tag=1.0.0', 'plugins.my-tools.port=9090'],
        setJson: [`plugins.my-tools.env=${JSON.stringify([{ name: 5, value: 'x' }])}`],
      });
      expect(find(docs, 'Deployment', `${RELEASE}-my-tools`)).toBeDefined();
    });

    describe('an external agentic-tools plugin (an endpoint and no image) is checked as the one with an image is, though no Deployment reads its env', () => {
      // Found, not decided here: the guard is keyed on the plugin being enabled, not on it having an image, so it already refused an env that is not a list and an
      // entry named after a variable the chart owns for an external plugin. The entry guard follows it, so it no longer depends on a loop that an external plugin never reaches.
      const EXTERNAL = ['plugins.agentic-tools.image=null', 'plugins.agentic-tools.endpoint=http://agentic-tools.elsewhere.svc:8080'];

      test.each([
        ['a string', 'x'],
        ['null', null],
        ['a number', 7],
      ] as Array<[string, unknown]>)('an entry that is %s fails the render with the guard\'s message', (_label, bad) => {
        const run = refused({ set: EXTERNAL, setJson: [envJson(listWith(bad))] });
        expect(run.status, 'the render must fail').not.toBe(0);
        expect(run.stderr).toMatch(/plugins\.agentic-tools\.env\[2\] is /);
        expect(run.stderr).toContain('each entry must be a map with a string name');
      });

      test('a map with a number as its name fails the render with the guard\'s message', () => {
        const run = refused({ set: EXTERNAL, setJson: [envJson(listWith({ name: 5, value: CANARY }))] });
        expect(run.status, 'the render must fail').not.toBe(0);
        expect(run.stderr).toMatch(/plugins\.agentic-tools\.env\[2\] is a map whose name is a/);
        expect(run.stderr.includes(CANARY), 'the message holds a value').toBe(false);
      });

      test('an entry named AGENTIC_TOOLS_AUTH_DISABLED fails the render, as it did before this finding', () => {
        const run = refused({ set: EXTERNAL, setJson: [envJson([{ name: 'AGENTIC_TOOLS_AUTH_DISABLED', value: 'x' }])] });
        expect(run.status, 'the render must fail').not.toBe(0);
        expect(run.stderr).toMatch(/plugins\.agentic-tools\.env names AGENTIC_TOOLS_AUTH_DISABLED/);
      });

      test('a valid list renders', () => {
        const { docs } = render({ set: EXTERNAL, setJson: [envJson([valid('LOG_LEVEL')])] });
        expect(find(docs, 'Deployment', PLUGIN_DEPLOYMENT)).toBeUndefined();
      });
    });
  });

  test.each(VARIABLES)('with the plugin disabled nothing reads its env, so an entry named %s does not fail the render', (variable) => {
    const { docs } = render({ set: ['plugins.agentic-tools.enabled=false'], setJson: [envJson([{ name: variable, value: 'x' }])] });
    expect(find(docs, 'Deployment', PLUGIN_DEPLOYMENT)).toBeUndefined();
  });

  test('another plugin may use these names: the guard is about the built-in agentic-tools plugin', () => {
    const { docs } = render({
      set: ['plugins.my-tools.enabled=true', 'plugins.my-tools.image.repository=ghcr.io/x/my-tools', 'plugins.my-tools.image.tag=1.0.0', 'plugins.my-tools.port=9090'],
      setJson: [`plugins.my-tools.env=${JSON.stringify([{ name: 'AGENTIC_TOOLS_AUTH_DISABLED', value: 'true' }])}`],
    });
    expect(find(docs, 'Deployment', `${RELEASE}-my-tools`)).toBeDefined();
  });
});

describe('an operator-owned Secret: no secrets.* value at all (#619, design D7)', () => {
  test('no Secret, no annotation and no failure, with authentication on', () => {
    const { docs } = render();
    expect(docs.filter((doc) => doc.kind === 'Secret')).toEqual([]);
    expect(checksumOf(docs, 'plugin')).toBeUndefined();
  });

  test('the references stay: the plugin and every caller read the keys the operator creates', () => {
    const { docs } = render();
    expect(secretRef(pluginContainer(docs), 'AGENTIC_TOOLS_SERVER_TOKEN')).toMatchObject({ name: SECRET_NAME, key: SERVER_KEY });
    expect(CALLERS.every((name) => hasClientEnv(callerOf(docs, name) as Caller))).toBe(true);
  });

  test('another secrets.name is used by every reference', () => {
    const { docs } = render({ set: ['secrets.name=operator-secrets'] });
    expect(secretRef(pluginContainer(docs), 'AGENTIC_TOOLS_WORKER_TOKEN')).toMatchObject({ name: 'operator-secrets', key: WORKER_KEY });
    expect(secretRef(containerOf(find(docs, 'Deployment', FULLNAME), 'server'), CLIENT_ENV)).toMatchObject({ name: 'operator-secrets', key: SERVER_KEY });
  });
});

/** A text with its line breaks, and the `#` of a YAML comment at the start of a line, read as single spaces, so a sentence wrapped over lines still matches. */
const flatten = (text: string): string => text.replace(/\s*\n\s*(?:#\s*)*/g, ' ');

describe('what the chart says about tokens, in values.yaml and NOTES.txt (#619)', () => {
  const values = flatten(fs.readFileSync(path.join(CHART_DIR, 'values.yaml'), 'utf-8'));
  const notes = flatten(fs.readFileSync(path.join(CHART_DIR, 'templates/NOTES.txt'), 'utf-8'));
  const parsed = yaml.load(fs.readFileSync(path.join(CHART_DIR, 'values.yaml'), 'utf-8')) as {
    plugins: { 'agentic-tools': { auth?: { enabled?: boolean }; networkPolicy?: { enabled?: boolean } } };
    secrets: Record<string, { keyName?: string; token?: string }>;
  };

  test('the defaults: authentication on, no token value, the two default key names', () => {
    expect(parsed.plugins['agentic-tools'].auth?.enabled).toBe(true);
    expect(parsed.secrets.pluginServerToken).toEqual({ keyName: SERVER_KEY, token: '' });
    expect(parsed.secrets.pluginWorkerToken).toEqual({ keyName: WORKER_KEY, token: '' });
  });

  test('values.yaml says how to make a token, what the opt-out risks and that a Secret you manage needs a restart on rotation', () => {
    expect(values).toMatch(/openssl rand -hex 32/);
    expect(values).toMatch(/open to every pod/i);
    expect(values).toMatch(/rollout restart/);
  });

  test('values.yaml says that env and envFrom of the plugin must not carry the three variables the chart sets (audit finding A-004)', () => {
    expect(values).toMatch(/env and envFrom must not carry AGENTIC_TOOLS_AUTH_DISABLED, AGENTIC_TOOLS_SERVER_TOKEN or AGENTIC_TOOLS_WORKER_TOKEN/);
  });

  test('values.yaml says that env and envFrom of the plugin must be a list or unset, that {} fails the render, and that a stored value is not dropped by deleting the key or null (audit finding A-009, fifth audit round F-K1)', () => {
    // The guard is strict on purpose: an empty map, the Helm "empty" idiom written for a map, is not a list and fails the render (it rendered no env before).
    expect(values).toMatch(/env and envFrom must be a list or unset/);
    expect(values).toMatch(/`\{\}` included, fails the render/);
    // "Or unset" does not hold for a release that stores the bad value (a release of main installed with env: {}): on helm upgrade --reuse-values
    // the stored value is merged back, so deleting the key or null does not drop it. The comment says that, and the two forms that work.
    expect(values).toMatch(/A release that stores such a value/);
    expect(values).toMatch(/`--reuse-values`/);
    expect(values).toMatch(/not fixed by deleting the key or by `null`/);
    expect(values).toContain("`--set-json 'plugins.agentic-tools.env=[]'`");
    expect(values).toMatch(/`env: \[\]`/);
    expect(values).toMatch(/the same for `envFrom`/);
  });

  test('values.yaml says, for a stored non-empty map only, that Helm prints it when [] replaces it, to look at helm get values first, and that --reset-values with every value given again printed no such line (sixth audit round, O-005(d))', () => {
    // Observed by the tester (Helm 3.20.2, fifth run, A-012): under --reuse-values, `[]` over a stored NON-EMPTY map is accepted and Helm prints that map, values included, on
    // stderr; over a stored `{}` it prints `map[]` and nothing else, and `--reset-values` with every value given again printed no such line. The comment says that and no more.
    const start = values.indexOf('A release that stores such a value');
    const end = values.indexOf('env: []  ', start);
    expect(start, 'the F-K1 comment is in values.yaml').toBeGreaterThanOrEqual(0);
    expect(end, 'the env key follows it').toBeGreaterThan(start);
    const comment = values.slice(start, end);
    expect(comment).toMatch(/If the stored value is a non-empty map, Helm prints it, values included, on stderr when `\[\]` replaces it under `--reuse-values`/);
    expect(comment).toContain('look at `helm get values <release>` first');
    expect(comment).toMatch(/`--reset-values` with every value given again printed no such line/);
    // Only that: nothing about pods, Helm 4 or server-side apply, which were not observed.
    expect(comment).not.toMatch(/\bpods?\b|Helm 4|server-side/i);
  });

  test.skipIf(!hasAuthFragment)('the changelog fragment says that env and envFrom of the plugin must be a list or unset, and that {} now fails the render (audit finding A-009)', () => {
    const fragment = flatten(fs.readFileSync(AUTH_FRAGMENT, 'utf-8'));
    expect(fragment).toMatch(/`plugins\.agentic-tools\.env` and `envFrom` must be a list or unset/);
    expect(fragment).toMatch(/`\{\}` included, now fails the render/);
  });

  test.skipIf(!hasAuthFragment)('the changelog fragment says that a release that stores such a value is refused by --reuse-values too, and that --set-json with [] clears it (fifth audit round, F-K1)', () => {
    const fragment = flatten(fs.readFileSync(AUTH_FRAGMENT, 'utf-8'));
    expect(fragment).toMatch(/A release that \*\*stores\*\* such a value/);
    expect(fragment).toMatch(/installed with `env: \{\}`/);
    expect(fragment).toMatch(/refused by `helm upgrade --reuse-values` as well/);
    expect(fragment).toMatch(/removing the key or setting it to `null` does not drop a stored value/);
    expect(fragment).toContain("`--set-json 'plugins.agentic-tools.env=[]'`");
    expect(fragment).toMatch(/the same for `envFrom`/);
  });

  test.skipIf(!hasAuthFragment)('the changelog fragment says, for a stored non-empty map only, that Helm prints it when [] replaces it, to look at helm get values first, and that --reset-values with every value given again printed no such line (sixth audit round, O-005(d))', () => {
    const fragment = flatten(fs.readFileSync(AUTH_FRAGMENT, 'utf-8'));
    const start = fragment.indexOf('A release that **stores** such a value');
    const end = fragment.indexOf('When no `secrets.*` value is supplied', start);
    expect(start, 'the sentence is in the fragment').toBeGreaterThanOrEqual(0);
    expect(end, 'the sentence after it is in the fragment').toBeGreaterThan(start);
    const sentence = fragment.slice(start, end);
    expect(sentence).toMatch(/if the stored value is a non-empty map, Helm prints it, values included, on stderr when `\[\]` replaces it under `--reuse-values`/i);
    expect(sentence).toContain('look at `helm get values <release>` first');
    expect(sentence).toMatch(/`--reset-values` with every value given again printed no such line/);
    // Only that: nothing about pods, Helm 4 or server-side apply, which were not observed.
    expect(sentence).not.toMatch(/\bpods?\b|Helm 4|server-side/i);
  });

  test.skipIf(!hasAuthFragment)('the changelog fragment says what a redirect needs: the client requests <url>/execute, a moved base goes in url, and a target that does not end in /execute needs the proxy to answer POST /execute (terra T-001)', () => {
    // The client builds `${url}/execute` (src/core/plugin-client.ts), so "put the final URL in `url`" is wrong when the target is not `<some base>/execute`:
    // a redirect from /execute to /execute/ would be configured as `.../execute/` and requested as `/execute//execute`. The sentence says what is true.
    const fragment = flatten(fs.readFileSync(AUTH_FRAGMENT, 'utf-8'));
    const start = fragment.indexOf('does not follow a redirect');
    const end = fragment.indexOf('- **A NetworkPolicy for the plugin');
    expect(start, 'the redirect sentence is in the fragment').toBeGreaterThanOrEqual(0);
    expect(end, 'the bullet after it is in the fragment').toBeGreaterThan(start);
    const sentence = fragment.slice(start, end);
    // What stays: the token is not forwarded to the redirect's target.
    expect(sentence).toMatch(/fixed transport error/);
    // The old claim, that the operator can put the redirect's final URL in `url`, is gone.
    expect(sentence).not.toMatch(/final URL/i);
    // What `url` is: the base the client appends /execute to, so that `<url>/execute` is the address that answers the POST.
    expect(sentence).toContain('`<url>/execute`');
    expect(sentence).toMatch(/new base in `url`/);
    // A redirect that moves the base is fixed in `url`; one whose target does not end in /execute (a trailing slash, a different path) cannot be followed.
    expect(sentence).toMatch(/trailing slash/);
    expect(sentence).toContain('`/execute/`');
    expect(sentence).toMatch(/cannot be followed/);
    // And the proxy or ingress has to answer POST /execute itself.
    expect(sentence).toMatch(/proxy or ingress has to answer `POST \/execute` itself/);
  });

  test.skipIf(!hasAuthFragment)('the changelog fragment says that the render fails, naming both values and the key, when either plugin key name equals another key of the Secret, and what is checked with authentication off (Cross-Agent Review CR-001, GitHub #696)', () => {
    const fragment = flatten(fs.readFileSync(AUTH_FRAGMENT, 'utf-8'));
    const start = fragment.indexOf('The render fails, naming both values and the key,');
    const end = fragment.indexOf('- **The callers send the token.**');
    expect(start, 'the sentence is in the fragment').toBeGreaterThanOrEqual(0);
    expect(end, 'the bullet after it is in the fragment').toBeGreaterThan(start);
    const sentence = fragment.slice(start, end);
    expect(sentence).toContain('when either key name equals another key of the Secret `secrets.name`');
    expect(sentence).toContain('`secrets.*.keyName`');
    expect(sentence).toContain('`secrets.aiProviderKeyName`');
    expect(sentence).toMatch(/`mcpServers` entry, a knowledge sync source or `postgres\.external` reads from the same Secret/);
    expect(sentence).toMatch(/with authentication off, or the plugin disabled, the check runs only for a plugin token the chart writes into the Secret/);
  });

  test('NOTES.txt covers the tokens, the opt-out and the restart on rotation', () => {
    expect(notes).toMatch(/secrets\.pluginServerToken/);
    expect(notes).toMatch(/plugins\.agentic-tools\.auth\.enabled/);
    expect(notes).toMatch(/rollout restart/);
  });
});
