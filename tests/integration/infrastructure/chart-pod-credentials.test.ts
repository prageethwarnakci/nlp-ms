/**
 * What the chart's pods hold that a reader of pods should not get, on a real API server (GitHub #717 and #660).
 *
 * #660: the server and Redis pods of the deployed release mount no ServiceAccount token. The plugin pod, which calls the
 * Kubernetes API, has one, which shows that the check can see a token volume.
 *
 * #717: the URL of an external Redis and the custom LLM headers were literal env values of the server Deployment, readable
 * by anyone who can get pods. The server takes them from a Secret now. Each upgrade test installs a release of its own, in a
 * namespace of its own, with `replicaCount: 0` (only the objects are under test, so no image is needed) and removes both
 * afterwards. The release from before the change is tests/integration/fixtures/chart-env-before-717. What the chart renders
 * for each value is in tests/unit/helm/pod-credentials.test.ts; this is what the API server makes of an upgrade, where a
 * patch from a literal `value` to a `valueFrom` must not leave the value behind or be refused.
 *
 * #725: the API key of an external Qdrant reaches the plugin the same way (tests/unit/helm/qdrant-external-api-key.test.ts).
 * The plugin's image is made up, so no pod of that release starts: only the objects are under test.
 *
 * Objects are compared with `toEqual`, not `toMatchObject`: a `value` that stayed behind must fail the test.
 * Every credential here is made up.
 */

import { execFileSync } from 'child_process';
import * as yaml from 'js-yaml';
import { afterAll, describe, expect, test } from 'vitest';

const KUBECONFIG = process.env.KUBECONFIG as string;
const CHART = './charts';
const LEGACY_CHART = './tests/integration/fixtures/chart-env-before-717';
/** The namespace and the name of the release the test cluster runs. */
const DEPLOYED = 'nlp-ms';
const RUN = `${process.pid}-${Date.now().toString(36)}`;
const TIMEOUT_MS = 180_000;

const REDIS_URL = 'rediss://app:made-up-redis-password@redis.example.invalid:6379';
const HEADERS = '{"x-api-key":"made-up-header-key"}';

interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string } };
}

interface PodSpec {
  automountServiceAccountToken?: boolean;
  volumes?: { name: string }[];
  containers: { name: string; env?: EnvVar[]; volumeMounts?: { mountPath: string }[] }[];
}

interface Deployment {
  spec: { template: { metadata: { annotations?: Record<string, string> }; spec: PodSpec } };
}

function sh(command: string, args: string[], input?: string): string {
  return execFileSync(command, [`--kubeconfig=${KUBECONFIG}`, ...args], { encoding: 'utf-8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 120_000 });
}

/** The values of a release of this chart that renders nothing that needs an image, a database or a plugin. */
function chartValues(cache: Record<string, unknown>, customEndpoint: Record<string, unknown>): Record<string, unknown> {
  return {
    replicaCount: 0,
    postgres: { enabled: false },
    cache,
    ai: { customEndpoint },
    qdrant: { enabled: false, external: { url: 'http://127.0.0.1:6333' } },
    knowledgeReconcile: { enabled: false },
    plugins: { 'agentic-tools': { enabled: false } },
  };
}

const EXTERNAL = chartValues(
  { enabled: false, external: { url: REDIS_URL } },
  { enabled: true, baseURL: 'http://llm.example.invalid/v1', headers: HEADERS }
);

const QDRANT_KEY = 'made-up-external-qdrant-key';

/** A release whose plugin is deployed (objects only) against an external Qdrant with these settings. */
function qdrantValues(external: Record<string, unknown>): Record<string, unknown> {
  return {
    ...chartValues({ enabled: false, external: { url: '' } }, { enabled: false }),
    qdrant: { enabled: false, external: { url: 'http://qdrant.example.invalid:6333', ...external } },
    plugins: { 'agentic-tools': { enabled: true, image: { repository: 'qdrant-key-725.invalid/never-pulled', tag: 'none' } } },
  };
}

/** One release in one namespace of its own, named after the scenario and this run. */
function release(scenario: string) {
  const name = `pc-${scenario}-${RUN}`;
  const inNamespace = ['--namespace', name];
  const kubectl = (args: string[]) => sh('kubectl', [...inNamespace, ...args]);
  const deployment = (): Deployment => JSON.parse(kubectl(['get', 'deployment', `${name}-nlp-ms`, '-o', 'json'])) as Deployment;
  return {
    name,
    envSecretName: `${name}-nlp-ms-env-credentials`,
    /** `helm upgrade --install` of a chart with these values, on stdin and never in an argument. */
    apply(chart: string, values: Record<string, unknown>): void {
      sh('helm', [...inNamespace, 'upgrade', '--install', name, chart, '--create-namespace', '-f', '-'], yaml.dump(values));
    },
    deployment,
    /** `helm rollback` to an earlier revision of this release. */
    rollback(revision: number): void {
      sh('helm', [...inNamespace, 'rollback', name, String(revision)]);
    },
    /** The server container's entries for the two variables under test, as the API server stores them. */
    env(): EnvVar[] {
      const entries = deployment().spec.template.spec.containers[0].env ?? [];
      return entries.filter(entry => entry.name === 'REDIS_URL' || entry.name === 'CUSTOM_LLM_HEADERS');
    },
    checksum(): string | undefined {
      return deployment().spec.template.metadata.annotations?.['checksum/env-credentials'];
    },
    /** The plugin Deployment, as the API server stores it. */
    plugin(): Deployment {
      return JSON.parse(kubectl(['get', 'deployment', `${name}-agentic-tools`, '-o', 'json'])) as Deployment;
    },
    /** The keys and values of the chart's env Secret, or undefined when there is none. */
    envSecret(): Record<string, string> | undefined {
      const out = kubectl(['get', 'secret', `${name}-nlp-ms-env-credentials`, '--ignore-not-found', '-o', 'json']).trim();
      if (!out) return undefined;
      const secret = JSON.parse(out) as { data?: Record<string, string> };
      return Object.fromEntries(Object.entries(secret.data ?? {}).map(([key, value]) => [key, Buffer.from(value, 'base64').toString('utf-8')]));
    },
    delete(): void {
      try {
        sh('helm', [...inNamespace, 'uninstall', name, '--ignore-not-found']);
      } finally {
        sh('kubectl', ['delete', 'namespace', name, '--ignore-not-found', '--wait=false']);
      }
    },
  };
}

const releases: ReturnType<typeof release>[] = [];
function ownRelease(scenario: string) {
  const created = release(scenario);
  releases.push(created);
  return created;
}

const fromSecret = (envName: string, name: string, key: string): EnvVar => ({ name: envName, valueFrom: { secretKeyRef: { name, key } } });

/** The pod specs of the deployed release's pods that carry this label. */
function deployedPods(selector: string): PodSpec[] {
  const list = JSON.parse(sh('kubectl', ['--namespace', DEPLOYED, 'get', 'pods', '-l', selector, '-o', 'json'])) as { items: { spec: PodSpec }[] };
  return list.items.map(pod => pod.spec);
}

/** What shows a mounted token: the projected volume the admission controller adds, and any mount at its path. */
function tokenMounts(spec: PodSpec): string[] {
  return [
    ...(spec.volumes ?? []).map(volume => volume.name).filter(name => name.startsWith('kube-api-access-')),
    ...spec.containers.flatMap(container =>
      (container.volumeMounts ?? []).map(mount => mount.mountPath).filter(path => path.startsWith('/var/run/secrets/kubernetes.io'))
    ),
  ];
}

describe.concurrent('credentials and tokens in the chart\'s pods (#717, #660)', () => {
  // Every release is attempted, whatever failed before it: the cluster may be reused.
  afterAll(() => {
    const failures: string[] = [];
    for (const created of releases) {
      try {
        created.delete();
      } catch (error) {
        failures.push(String(error));
      }
    }
    if (failures.length > 0) throw new Error(`Could not remove every test release:\n${failures.join('\n')}`);
  }, TIMEOUT_MS);

  test('the server and Redis pods of the deployed release mount no ServiceAccount token, and the plugin pod does', () => {
    const server = deployedPods(`app.kubernetes.io/instance=${DEPLOYED},app.kubernetes.io/component=server`);
    const redis = deployedPods(`app.kubernetes.io/instance=${DEPLOYED},app.kubernetes.io/name=${DEPLOYED}-audit-cache`);
    const plugin = deployedPods(`app.kubernetes.io/instance=${DEPLOYED},app.kubernetes.io/name=agentic-tools`);

    expect({ server: server.length > 0, redis: redis.length > 0, plugin: plugin.length > 0 }).toEqual({ server: true, redis: true, plugin: true });
    for (const spec of [...server, ...redis]) {
      expect({ automount: spec.automountServiceAccountToken, tokenMounts: tokenMounts(spec) }).toEqual({ automount: false, tokenMounts: [] });
    }
    for (const spec of plugin) {
      expect(tokenMounts(spec)).not.toEqual([]);
    }
  }, TIMEOUT_MS);

  test('an upgrade from literal values leaves none in the Deployment, and a rollback is accepted', () => {
    const upgraded = ownRelease('upgrade');
    upgraded.apply(LEGACY_CHART, { redisUrl: REDIS_URL, headers: HEADERS });
    // The control: before the upgrade the values are there to read.
    expect(upgraded.env()).toEqual([
      { name: 'REDIS_URL', value: REDIS_URL },
      { name: 'CUSTOM_LLM_HEADERS', value: HEADERS },
    ]);

    upgraded.apply(CHART, EXTERNAL);

    expect(upgraded.env()).toEqual([
      fromSecret('REDIS_URL', upgraded.envSecretName, 'redis-url'),
      fromSecret('CUSTOM_LLM_HEADERS', upgraded.envSecretName, 'custom-llm-headers'),
    ]);
    expect(upgraded.envSecret()).toEqual({ 'redis-url': REDIS_URL, 'custom-llm-headers': HEADERS });
    expect(JSON.stringify(upgraded.deployment())).not.toContain('made-up');

    // Back to the release before the change: the patch from `valueFrom` to `value` has to be accepted too.
    upgraded.rollback(1);
    expect(upgraded.env()).toEqual([
      { name: 'REDIS_URL', value: REDIS_URL },
      { name: 'CUSTOM_LLM_HEADERS', value: HEADERS },
    ]);
    expect(upgraded.envSecret()).toBeUndefined();
  }, TIMEOUT_MS);

  test('a changed value rolls the server, and a value taken out leaves the cluster', () => {
    const changed = ownRelease('change');
    changed.apply(CHART, EXTERNAL);
    const before = changed.checksum();

    const otherUrl = `${REDIS_URL}/1`;
    changed.apply(
      CHART,
      chartValues({ enabled: false, external: { url: otherUrl } }, { enabled: true, baseURL: 'http://llm.example.invalid/v1', headers: HEADERS })
    );
    expect(changed.envSecret()).toEqual({ 'redis-url': otherUrl, 'custom-llm-headers': HEADERS });
    expect(changed.checksum()).toMatch(/^[0-9a-f]{64}$/);
    expect(changed.checksum()).not.toBe(before);

    // The headers leave the values: their key leaves the Secret. The URL moves to a Secret of the operator's.
    changed.apply(CHART, chartValues({ enabled: false, external: { url: otherUrl } }, { enabled: false }));
    expect(changed.envSecret()).toEqual({ 'redis-url': otherUrl });

    changed.apply(CHART, chartValues({ enabled: false, external: { url: '', existingSecret: { name: 'my-redis' } } }, { enabled: false }));
    expect(changed.env()).toEqual([fromSecret('REDIS_URL', 'my-redis', 'redis-url')]);
    expect(changed.envSecret()).toBeUndefined();
    expect(changed.checksum()).toBeUndefined();
  }, TIMEOUT_MS);

  test('the API key of an external Qdrant reaches the plugin through a Secret, rotates it, and leaves with the key', () => {
    const keyed = ownRelease('qdrant');
    const pluginKey = (): EnvVar[] => (keyed.plugin().spec.template.spec.containers[0].env ?? []).filter(entry => entry.name === 'QDRANT_API_KEY');
    const pluginChecksum = (): string | undefined => keyed.plugin().spec.template.metadata.annotations?.['checksum/env-credentials'];

    keyed.apply(CHART, qdrantValues({}));
    expect(pluginKey()).toEqual([]);

    keyed.apply(CHART, qdrantValues({ apiKey: QDRANT_KEY }));
    expect(pluginKey()).toEqual([fromSecret('QDRANT_API_KEY', keyed.envSecretName, 'qdrant-api-key')]);
    expect(keyed.envSecret()).toEqual({ 'qdrant-api-key': QDRANT_KEY });
    expect(JSON.stringify([keyed.plugin(), keyed.deployment()])).not.toContain(QDRANT_KEY);
    const first = pluginChecksum();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    // The server takes nothing from the Secret here, so a key change must not roll it.
    expect(keyed.checksum()).toBeUndefined();

    keyed.apply(CHART, qdrantValues({ apiKey: `${QDRANT_KEY}-rotated` }));
    expect(keyed.envSecret()).toEqual({ 'qdrant-api-key': `${QDRANT_KEY}-rotated` });
    expect(pluginChecksum()).not.toBe(first);

    keyed.apply(CHART, qdrantValues({ existingSecret: { name: 'my-qdrant', key: 'key' } }));
    expect(pluginKey()).toEqual([fromSecret('QDRANT_API_KEY', 'my-qdrant', 'key')]);
    expect(keyed.envSecret()).toBeUndefined();
    expect(pluginChecksum()).toBeUndefined();

    keyed.apply(CHART, qdrantValues({}));
    expect(pluginKey()).toEqual([]);
  }, TIMEOUT_MS);
});
