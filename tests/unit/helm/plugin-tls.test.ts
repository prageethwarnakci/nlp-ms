/**
 * Unit Tests: what the chart renders for TLS between the agentic-tools plugin and its callers (GitHub #646, OpenSpec change
 * add-plugin-tls, design D3, D4, D7 and D8). The admission policy's side is in job-admission-policy.test.ts.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { CHART_PATH, helmTemplateDocs, helmTemplateText, runHelmTemplate, type HelmTemplateOptions } from './_helpers/helm-template';

interface Env {
  name: string;
  value?: string;
  valueFrom?: object;
}
interface Container {
  name: string;
  env?: Env[];
  ports?: Array<{ containerPort: number; name: string }>;
  volumeMounts?: Array<{ name: string; mountPath: string; readOnly?: boolean }>;
  livenessProbe?: { httpGet: { scheme?: string; port: number } };
  readinessProbe?: { httpGet: { scheme?: string; port: number } };
}
interface PodSpec {
  containers: Container[];
  volumes?: Array<{ name: string; secret?: { secretName: string }; configMap?: { name: string; items?: object[] } }>;
}
interface Doc {
  kind: string;
  metadata: { name: string };
  data?: Record<string, string>;
  spec?: {
    template?: { spec: PodSpec };
    jobTemplate?: { spec: { template: { spec: PodSpec } } };
    ports?: Array<{ port: number; targetPort: number; name: string }>;
  };
}

const RELEASE = 'tls';
const NAMESPACE = 'tls-ns';
const URL = `https://${RELEASE}-agentic-tools.${NAMESPACE}.svc.cluster.local:8080`;
const CA_FILE = '/etc/nlp-ms-plugin-ca/ca.crt';
const TLS = 'plugins.agentic-tools.tls';
const ON = [`${TLS}.enabled=true`, `${TLS}.secretName=plugin-tls`, `${TLS}.caBundle.configMapName=plugin-ca-map`];
const SYNC = [
  'knowledgeSync.enabled=true',
  'knowledgeSync.sources[0].name=ops',
  'knowledgeSync.sources[0].repository.url=https://github.com/example/kb',
  'knowledgeSync.sources[0].basePath=docs',
  'knowledgeSync.sources[0].schedule=0 */6 * * *',
];

const options = (set: string[], extra: HelmTemplateOptions = {}): HelmTemplateOptions => ({
  release: RELEASE,
  ...extra,
  set: [...SYNC, ...set, ...(extra.set ?? [])],
  args: ['--namespace', NAMESPACE, ...(extra.args ?? [])],
});
const render = (set: string[], extra: HelmTemplateOptions = {}): Doc[] => helmTemplateDocs<Doc>(options(set, extra));

const podOf = (doc: Doc): PodSpec | undefined => doc.spec?.template?.spec ?? doc.spec?.jobTemplate?.spec.template.spec;

/** The pod of the one resource of `kind` whose name matches. */
function pod(docs: Doc[], kind: string, name: RegExp): PodSpec {
  const found = docs.filter((doc) => doc.kind === kind && name.test(doc.metadata.name));
  expect(found.map((doc) => doc.metadata.name), `${kind} ${name}`).toHaveLength(1);
  return podOf(found[0]) as PodSpec;
}

const envOf = (spec: PodSpec): Record<string, string | undefined> =>
  Object.fromEntries((spec.containers[0].env ?? []).map((entry) => [entry.name, entry.value]));

/** The four callers: the ingest Job is built by the server, from the variables its Deployment holds. */
const CALLERS: Array<[string, string, RegExp]> = [
  ['the server', 'Deployment', /-nlp-ms$/],
  ['the KB sync CronJob', 'CronJob', /kb-sync-ops$/],
  ['the KB sync hook Job', 'Job', /kb-sync-ops-init$/],
  ['the KB reconcile CronJob', 'CronJob', /kb-reconcile$/],
];

/** The plugins config a caller reads: its env, or for the server the ConfigMap it mounts. */
function pluginEntry(docs: Doc[], kind: string, name: RegExp): Record<string, unknown> {
  const fromEnv = envOf(pod(docs, kind, name)).NLP_MS_PLUGINS_CONFIG;
  const text = fromEnv ?? docs.find((doc) => doc.kind === 'ConfigMap' && doc.metadata.name.endsWith('-plugins'))?.data?.['plugins.json'];
  return (JSON.parse(text as string) as Array<Record<string, unknown>>).find((entry) => entry.name === 'agentic-tools') as Record<string, unknown>;
}

describe('TLS off', () => {
  test.each([
    ['the default', []],
    ['enabled=false with the names filled in', [`${TLS}.enabled=false`, `${TLS}.secretName=x`, `${TLS}.caBundle.configMapName=y`]],
    ['no tls key, as after --reuse-values from before it', [`${TLS}=null`]],
  ])('%s renders nothing of TLS', (_name, set) => {
    const text = helmTemplateText(options(set));
    expect(text).not.toMatch(/plugin-ca|plugin-tls|AGENTIC_TOOLS_TLS|caCertFile|PLUGIN_CA|scheme: HTTPS|name: https$|https:\/\/tls-agentic/m);
    expect(text).toContain(`http://${RELEASE}-agentic-tools.${NAMESPACE}.svc.cluster.local:8080`);
  });
});

describe('TLS on', () => {
  let docs: Doc[];
  beforeAll(() => {
    docs = render(ON);
  });

  test('the plugin serves from the Secret, mounted as a directory, and its probes speak HTTPS on the same port', () => {
    const spec = pod(docs, 'Deployment', /-agentic-tools$/);
    const [container] = spec.containers;

    expect(envOf(spec)).toMatchObject({
      AGENTIC_TOOLS_TLS_CERT_FILE: '/etc/nlp-ms-plugin-tls/tls.crt',
      AGENTIC_TOOLS_TLS_KEY_FILE: '/etc/nlp-ms-plugin-tls/tls.key',
    });
    expect(spec.volumes).toContainEqual({ name: 'plugin-tls', secret: { secretName: 'plugin-tls' } });
    // No subPath, which would never update.
    expect(container.volumeMounts).toContainEqual({ name: 'plugin-tls', mountPath: '/etc/nlp-ms-plugin-tls', readOnly: true });
    for (const probe of [container.livenessProbe, container.readinessProbe]) {
      expect(probe?.httpGet).toMatchObject({ scheme: 'HTTPS', port: 8080 });
    }
    expect(container.ports).toEqual([{ containerPort: 8080, name: 'https', protocol: 'TCP' }]);
    const service = docs.find((doc) => doc.kind === 'Service' && doc.metadata.name.endsWith('-agentic-tools'));
    expect(service?.spec?.ports).toEqual([{ port: 8080, targetPort: 8080, protocol: 'TCP', name: 'https' }]);
  });

  test.each(CALLERS)('%s calls the https URL, verifies it against the bundle and mounts no Secret of the plugin', (_name, kind, name) => {
    const spec = pod(docs, kind, name);

    expect(pluginEntry(docs, kind, name)).toMatchObject({ url: URL, caCertFile: CA_FILE, tokenEnvVar: 'PLUGIN_AUTH_AGENTIC_TOOLS' });
    expect(spec.volumes).toContainEqual({ name: 'plugin-ca', configMap: { name: 'plugin-ca-map', items: [{ key: 'ca.crt', path: 'ca.crt' }] } });
    expect(spec.containers[0].volumeMounts).toContainEqual({ name: 'plugin-ca', mountPath: '/etc/nlp-ms-plugin-ca', readOnly: true });
    expect(JSON.stringify(spec)).not.toContain('plugin-tls');
  });

  test('the server is told what to build the ingest Job from', () => {
    expect(envOf(pod(docs, 'Deployment', /-nlp-ms$/))).toMatchObject({
      KNOWLEDGE_INGESTION_PLUGIN_URL: URL,
      KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP: 'plugin-ca-map',
      KNOWLEDGE_INGESTION_PLUGIN_CA_KEY: 'ca.crt',
    });
  });

  test('a key of its own names the file in the ConfigMap, mounted as ca.crt', () => {
    const own = render(ON, { set: [`${TLS}.caBundle.key=bundle.pem`] });
    for (const [, kind, name] of CALLERS) {
      expect(pod(own, kind, name).volumes).toContainEqual({ name: 'plugin-ca', configMap: { name: 'plugin-ca-map', items: [{ key: 'bundle.pem', path: 'ca.crt' }] } });
    }
    expect(envOf(pod(own, 'Deployment', /-nlp-ms$/)).KNOWLEDGE_INGESTION_PLUGIN_CA_KEY).toBe('bundle.pem');
  });

  test('an external plugin needs no Secret: its https endpoint and the bundle go to every caller', () => {
    const external = render([`${TLS}.enabled=true`, `${TLS}.caBundle.configMapName=plugin-ca-map`], {
      set: ['plugins.agentic-tools.endpoint=https://plugin.example:9443', 'plugins.agentic-tools.image=null'],
    });
    expect(external.filter((doc) => doc.metadata.name.endsWith('-agentic-tools'))).toEqual([]);
    for (const [, kind, name] of CALLERS) {
      expect(pluginEntry(external, kind, name)).toMatchObject({ url: 'https://plugin.example:9443', caCertFile: CA_FILE });
    }
  });
});

// `helm template` renders no NOTES.txt and a dry run needs a cluster, so a copy of the chart renders it as a manifest.
describe('NOTES.txt', () => {
  let chart: string;
  beforeAll(() => {
    mkdirSync('tmp', { recursive: true });
    chart = mkdtempSync(join('tmp', 'notes-chart-'));
    cpSync(CHART_PATH, chart, { recursive: true });
    const notesFile = join(chart, 'templates/NOTES.txt');
    writeFileSync(join(chart, 'templates/_notes.tpl'), `{{- define "test.notes" }}\n${readFileSync(notesFile, 'utf8')}\n{{- end }}\n`);
    writeFileSync(join(chart, 'templates/zz-notes.yaml'), 'notes: {{ include "test.notes" . | toJson }}\n');
    rmSync(notesFile);
  });
  afterAll(() => rmSync(chart, { recursive: true, force: true }));

  const notes = (set: string[]): string => {
    const args = ['template', RELEASE, chart, '--namespace', NAMESPACE, '--show-only', 'templates/zz-notes.yaml', ...set.flatMap((entry) => ['--set', entry])];
    const run = spawnSync('helm', args, { encoding: 'utf-8' }); // NOSONAR S4036: helm is found through PATH by contract (devbox)
    expect(run.status, run.stderr).toBe(0);
    return (yaml.load(run.stdout) as { notes: string }).notes;
  };

  test('with TLS off says that the token travels in clear and that switching on needs new tokens under new key names', () => {
    const text = notes([]);
    expect(text).toMatch(/TLS is off: [^\n]*bearer token included, are plaintext HTTP/);
    expect(text).toMatch(/new tokens under new Secret key names/);
  });

  test('with TLS on gives the DNS name, how to check, and the new tokens', () => {
    const text = notes(ON);
    expect(text).toContain('TLS is on.');
    expect(text).toContain(`${RELEASE}-agentic-tools.${NAMESPACE}.svc.cluster.local and allow server authentication`);
    expect(text).toContain(`kubectl logs deployment/${RELEASE}-agentic-tools -n ${NAMESPACE} | grep plugin_tls`);
    expect(text).toMatch(/set new tokens under NEW\s+Secret key names/);
  });
});

describe('what the chart refuses', () => {
  const extraEnv = (name: string) => ({ set: ON, setJson: [`extraEnv=${JSON.stringify([{ name, value: 'x' }])}`] });
  const pluginEnv = (name: string) => ({ set: ON, setJson: [`plugins.agentic-tools.env=${JSON.stringify([{ name, value: '/x' }])}`] });

  test.each<[string, HelmTemplateOptions, RegExp]>([
    ['no CA bundle', { set: [`${TLS}.enabled=true`, `${TLS}.secretName=s`] }, /tls\.caBundle\.configMapName is empty/],
    ['no Secret for a plugin the chart deploys', { set: [`${TLS}.enabled=true`, `${TLS}.caBundle.configMapName=c`] }, /tls\.secretName is empty/],
    ['an http endpoint', { set: [...ON, 'plugins.agentic-tools.endpoint=http://plugin.example'] }, /endpoint[^\n]*https:\/\//],
    ['a certificate path of the operator', pluginEnv('AGENTIC_TOOLS_TLS_CERT_FILE'), /env sets AGENTIC_TOOLS_TLS_CERT_FILE/],
    ['a key path of the operator', pluginEnv('AGENTIC_TOOLS_TLS_KEY_FILE'), /env sets AGENTIC_TOOLS_TLS_KEY_FILE/],
    ['a plugins config in extraEnv', extraEnv('NLP_MS_PLUGINS_CONFIG'), /extraEnv sets NLP_MS_PLUGINS_CONFIG/],
    ['an ingest URL in extraEnv', extraEnv('KNOWLEDGE_INGESTION_PLUGIN_URL'), /extraEnv sets KNOWLEDGE_INGESTION_PLUGIN_URL/],
    ['an ingest CA ConfigMap in extraEnv', extraEnv('KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP'), /extraEnv sets KNOWLEDGE_INGESTION_PLUGIN_CA_CONFIGMAP/],
    ['an ingest CA key in extraEnv', extraEnv('KNOWLEDGE_INGESTION_PLUGIN_CA_KEY'), /extraEnv sets KNOWLEDGE_INGESTION_PLUGIN_CA_KEY/],
    ['a tls that is not a map', { setJson: [`${TLS}="on"`] }, /tls is "on", but it must be a map/],
    ['an enabled that is a string', { setString: [`${TLS}.enabled=true`] }, /tls\.enabled is "true", but it must be true or false/],
    ['an enabled that is a number', { set: [`${TLS}.enabled=1`] }, /tls\.enabled is 1, but it must be true or false/],
    ['a caBundle that is not a map', { set: [`${TLS}.enabled=true`], setJson: [`${TLS}.caBundle="c"`] }, /tls\.caBundle is "c", but it must be a map/],
  ])('%s', (_name, extra, message) => {
    const run = runHelmTemplate(options([], extra));
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(message);
  });

  test('with TLS off, the same names in extraEnv render as before', () => {
    const run = runHelmTemplate(options([], { setJson: [`extraEnv=${JSON.stringify([{ name: 'NLP_MS_PLUGINS_CONFIG', value: '[]' }])}`] }));
    expect(run.status).toBe(0);
  });
});
