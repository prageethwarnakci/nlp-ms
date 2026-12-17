/**
 * Unit Test: the chart's NetworkPolicy for its Qdrant (GitHub issue #725; OpenSpec change restrict-qdrant-ingress).
 *
 * The Qdrant the chart installs takes no API key, so any pod in any namespace could read, change and delete the knowledge
 * base on its REST port (6333) and on its internal gRPC port (6335), which Qdrant 1.15.5 does not authenticate even with a
 * key. The chart now renders a NetworkPolicy, on by default:
 *
 *   - it selects the pods of the Qdrant subchart's StatefulSet and declares `policyTypes: [Ingress]` only;
 *   - it admits the agentic-tools plugin's pods to the REST port and no other;
 *   - it admits the Qdrant pods of the release to each other (replication) on any port, which also admits the subchart's
 *     `helm test` Pod, the only other client measured in a chart install: it carries the same labels;
 *   - nothing else: no `namespaceSelector`, no `ipBlock`;
 *   - `qdrant.networkPolicy.enabled` switches it off, and an absent key (a release upgraded with `--reuse-values`) means on.
 *
 * The labels and the port are read from the same render (the StatefulSet, the plugin Deployment's pod and its QDRANT_URL, the
 * `helm test` Pod), never copied, so a drift in the subchart or a template fails here. What the policy does on a cluster is in
 * tests/integration/infrastructure/qdrant-network-policy.test.ts.
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect } from 'vitest';
import { helmTemplateText, parseYamlDocs, runHelmTemplate, type HelmTemplateOptions } from './_helpers/helm-template';

type Labels = Record<string, string>;
interface Container {
  name: string;
  env?: { name: string; value?: string }[];
  ports?: { name?: string; containerPort: number }[];
}
interface PodTemplate {
  metadata?: { labels?: Labels };
  spec?: { containers: Container[] };
}
interface Doc {
  kind: string;
  metadata: { name: string; labels?: Labels };
  spec?: {
    selector?: Labels | { matchLabels?: Labels };
    template?: PodTemplate;
    jobTemplate?: { spec: { template: PodTemplate } };
    ports?: { name?: string; port: number; targetPort?: number }[];
    containers?: Container[];
  };
}
interface Peer {
  podSelector?: { matchLabels?: Labels };
  namespaceSelector?: unknown;
  ipBlock?: unknown;
}
interface IngressRule {
  from?: Peer[];
  ports?: { protocol?: string; port: number | string }[];
}
interface NetworkPolicy extends Omit<Doc, 'spec'> {
  apiVersion: string;
  spec: {
    podSelector: { matchLabels: Labels };
    policyTypes: string[];
    ingress?: IngressRule[];
    egress?: unknown;
  };
}

const RELEASE = 'test-vectordb';
const POLICY = `${RELEASE}-qdrant`;
const OFF = 'qdrant.networkPolicy.enabled=false';

/** Every other pod the chart can render, so the policy is checked against pods that must not be admitted. */
const OTHER_PODS = [
  'knowledgeSync.enabled=true',
  'knowledgeSync.sources[0].name=ops',
  'knowledgeSync.sources[0].repository.url=https://github.com/example/kb',
  'knowledgeSync.sources[0].basePath=baseline/nlp-kb',
  'knowledgeSync.sources[0].schedule=0 */6 * * *',
  'localEmbeddings.enabled=true',
  'localEmbeddings.image.repository=ghcr.io/example/embeddings',
  'localEmbeddings.image.tag=1.0.0',
  'plugins.my-tools.enabled=true',
  'plugins.my-tools.image.repository=ghcr.io/example/my-tools',
  'plugins.my-tools.image.tag=1.0.0',
  'plugins.my-tools.port=9090',
];

const renders = new Map<string, Doc[]>();
/** `helm template` of the release. Cached: a render is about 50 ms. */
function render(options: HelmTemplateOptions = {}): Doc[] {
  const key = JSON.stringify(options);
  const cached = renders.get(key);
  if (cached) return cached;
  const docs = parseYamlDocs(helmTemplateText({ release: RELEASE, ...options })) as Doc[];
  renders.set(key, docs);
  return docs;
}

const find = (docs: Doc[], kind: string, name: string): Doc => {
  const doc = docs.find((d) => d.kind === kind && d.metadata.name === name);
  if (!doc) throw new Error(`${kind}/${name} is not in the render`);
  return doc;
};
const qdrantPolicies = (docs: Doc[]): NetworkPolicy[] =>
  docs.filter((doc) => doc.kind === 'NetworkPolicy' && doc.metadata.name === POLICY) as unknown as NetworkPolicy[];
const policy = (docs: Doc[]): NetworkPolicy => {
  const found = qdrantPolicies(docs);
  expect(found).toHaveLength(1);
  return found[0];
};
const statefulSet = (docs: Doc[]): Doc => find(docs, 'StatefulSet', `${RELEASE}-qdrant`);
const podLabels = (doc: Doc): Labels => (doc.spec?.jobTemplate?.spec.template ?? doc.spec?.template)?.metadata?.labels ?? {};
const pluginLabels = (docs: Doc[]): Labels => podLabels(find(docs, 'Deployment', `${RELEASE}-agentic-tools`));
const helmTestPod = (docs: Doc[]): Doc => find(docs, 'Pod', `${RELEASE}-qdrant-test-db-interaction`);

const selects = (matchLabels: Labels | undefined, labels: Labels): boolean =>
  matchLabels !== undefined && Object.entries(matchLabels).every(([key, value]) => labels[key] === value);

/** The ports a pod with these labels reaches: 'all', a list of ports, or [] when no rule admits it. */
function portsFor(np: NetworkPolicy, labels: Labels): 'all' | (number | string)[] {
  const admitting = (np.spec.ingress ?? []).filter((rule) => (rule.from ?? []).some((peer) => selects(peer.podSelector?.matchLabels, labels)));
  if (admitting.some((rule) => rule.ports === undefined)) return 'all';
  return admitting.flatMap((rule) => (rule.ports ?? []).map((p) => p.port));
}

/** The port of QDRANT_URL the plugin is given, mapped through the Qdrant Service to the port the pod listens on. */
function pluginsQdrantTargetPort(docs: Doc[]): number {
  const plugin = find(docs, 'Deployment', `${RELEASE}-agentic-tools`);
  const url = plugin.spec?.template?.spec?.containers[0].env?.find((e) => e.name === 'QDRANT_URL')?.value ?? '';
  const port = Number(new URL(url).port);
  const service = find(docs, 'Service', `${RELEASE}-qdrant`);
  const mapped = service.spec?.ports?.find((p) => p.port === port);
  expect(mapped, `the Qdrant Service has no port ${port}`).toBeDefined();
  return mapped?.targetPort ?? port;
}

describe('the chart\'s NetworkPolicy for its Qdrant (GitHub #725)', () => {
  test('is rendered by default, ingress only, and selects the Qdrant StatefulSet\'s pods', () => {
    const docs = render();
    const np = policy(docs);
    const selector = statefulSet(docs).spec?.selector as { matchLabels: Labels };

    expect(np.apiVersion).toBe('networking.k8s.io/v1');
    expect(np.spec.policyTypes).toEqual(['Ingress']);
    expect(np.spec.egress).toBeUndefined();
    expect(np.spec.podSelector.matchLabels).toEqual(selector.matchLabels);
    expect(selects(np.spec.podSelector.matchLabels, podLabels(statefulSet(docs)))).toBe(true);
  });

  test('admits the plugin\'s pods to the port the plugin connects to, and no other', () => {
    const docs = render();

    expect(portsFor(policy(docs), pluginLabels(docs))).toEqual([pluginsQdrantTargetPort(docs)]);
    expect(pluginsQdrantTargetPort(docs)).toBe(6333);
  });

  test('admits the release\'s Qdrant pods to each other on every port, and so the helm test Pod', () => {
    const docs = render();

    expect(portsFor(policy(docs), podLabels(statefulSet(docs)))).toBe('all');
    expect(portsFor(policy(docs), helmTestPod(docs).metadata.labels ?? {})).toBe('all');
  });

  test('admits no other pod of the release, whatever the chart renders', () => {
    const docs = render({ set: OTHER_PODS });
    const np = policy(docs);
    const others = docs.filter(
      (doc) =>
        (doc.spec?.template !== undefined || doc.spec?.jobTemplate !== undefined) &&
        doc.kind !== 'StatefulSet' &&
        doc.metadata.name !== `${RELEASE}-agentic-tools`
    );

    expect(others.length).toBeGreaterThanOrEqual(6);
    for (const workload of others) {
      expect({ workload: `${workload.kind}/${workload.metadata.name}`, ports: portsFor(np, podLabels(workload)) }).toEqual({
        workload: `${workload.kind}/${workload.metadata.name}`,
        ports: [],
      });
    }
    // The ingest Job is built by src/ with these labels; the server, not the chart, creates it.
    expect(portsFor(np, { app: 'nlp-ms', component: 'knowledge-ingestion' })).toEqual([]);
  });

  test('admits no pod of another release, and no Qdrant of another release', () => {
    const np = policy(render());

    expect(portsFor(np, { 'app.kubernetes.io/name': 'agentic-tools', 'app.kubernetes.io/instance': 'other' })).toEqual([]);
    expect(portsFor(np, { app: 'qdrant', 'app.kubernetes.io/name': 'qdrant', 'app.kubernetes.io/instance': 'other' })).toEqual([]);
  });

  test('names only pods of its own namespace: no namespaceSelector and no ipBlock', () => {
    for (const rule of policy(render()).spec.ingress ?? []) {
      expect(rule.from?.length).toBeGreaterThan(0);
      for (const peer of rule.from ?? []) {
        expect(Object.keys(peer)).toEqual(['podSelector']);
      }
    }
  });

  test('is rendered when the chart does not deploy the plugin: the Qdrant is then open only to its own pods', () => {
    const docs = render({ set: ['plugins.agentic-tools.enabled=false'] });

    expect(portsFor(policy(docs), podLabels(statefulSet(docs)))).toBe('all');
    expect(portsFor(policy(docs), { app: 'nlp-ms' })).toEqual([]);
  });

  test('follows the Qdrant subchart\'s nameOverride', () => {
    const docs = render({ set: ['qdrant.nameOverride=vectors'] });
    const np = policy(docs);
    const sts = find(docs, 'StatefulSet', `${RELEASE}-vectors`);

    expect(np.spec.podSelector.matchLabels).toEqual((sts.spec?.selector as { matchLabels: Labels }).matchLabels);
  });

  test('admits the plugin to the target port of the Service port the plugin\'s URL names', () => {
    const docs = render({ setJson: ['qdrant.service.ports=[{"name":"http","port":6333,"targetPort":7333,"protocol":"TCP","checksEnabled":true}]'] });

    expect(portsFor(policy(docs), pluginLabels(docs))).toEqual([7333]);
  });

  test.each([
    ['qdrant.networkPolicy.enabled=false', [OFF]],
    ['an external Qdrant', ['qdrant.enabled=false', 'qdrant.external.url=http://qdrant.example.internal:6333']],
  ])('renders none with %s', (_name, set) => {
    expect(qdrantPolicies(render({ set }))).toEqual([]);
  });

  test('leaves the plugin\'s own policy alone when switched off', () => {
    const names = render({ set: [OFF] }).filter((d) => d.kind === 'NetworkPolicy').map((d) => d.metadata.name);

    expect(names).toEqual([`${RELEASE}-agentic-tools`]);
  });

  test.each([
    ['absent, as on a --reuse-values upgrade', 'qdrant.networkPolicy=null'],
    ['an empty map', 'qdrant.networkPolicy={}'],
  ])('is on when the value is %s', (_name, value) => {
    expect(qdrantPolicies(render({ setJson: [value] }))).toHaveLength(1);
  });

  test.each([
    ['a string "false"', { setString: [OFF] }, 'qdrant.networkPolicy.enabled is "false"'],
    ['a number', { set: ['qdrant.networkPolicy.enabled=0'] }, 'qdrant.networkPolicy.enabled is 0'],
    ['a map that is a string', { set: ['qdrant.networkPolicy=off'] }, 'qdrant.networkPolicy is a string'],
  ])('refuses %s', (_name, options, message) => {
    const run = runHelmTemplate({ release: RELEASE, ...(options as HelmTemplateOptions) });

    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain(message);
  });
});
