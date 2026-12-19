/**
 * Unit Test: the chart's NetworkPolicy for the agentic-tools plugin (GitHub #619)
 *
 * OpenSpec change authenticate-plugin-execute-calls (design D8; spec plugin-execute-authentication, requirement "The chart limits
 * which pods can reach the plugin"). Before this change any pod in the cluster could connect to the plugin, whose ServiceAccount is
 * bound to a wildcard ClusterRole, and the chart had no NetworkPolicy. The chart now renders one, on by default:
 *
 *   - it selects the plugin's pods and declares `policyTypes: [Ingress]` only (no egress: the plugin needs the API server, Qdrant and DNS);
 *   - it admits TCP to the plugin's port and no other port, from pods of the same namespace (a `podSelector` with no
 *     `namespaceSelector`) that carry the labels of the server, the KB sync pods, the KB reconcile pods or the knowledge ingestion Job pods;
 *   - `plugins.agentic-tools.networkPolicy.enabled` switches it off, and an absent key (a release upgraded with `--reuse-values`) means on.
 *
 * The labels are read from the same render (and, for the ingest Job, which `src/` builds and the chart cannot render, from the real
 * builder), never copied, so a label that drifts in a template or in the builder fails here. What the policy does on a cluster is not
 * proved by a unit test, and no integration test asserts it either (they accept a blocked connection or a 401 alike);
 * it is an acceptance condition on a cluster whose CNI enforces policies (design D13, question 6).
 *
 * Validates Helm template rendering only (no live cluster).
 */

import { describe, test, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'js-yaml';
import { runHelmTemplate, helmTemplateText, parseYamlDocs, type HelmTemplateOptions } from './_helpers/helm-template';

type Labels = Record<string, string>;
interface PodTemplate {
  metadata?: { labels?: Labels };
}
interface Doc {
  kind: string;
  metadata: { name: string; labels?: Labels };
  spec?: {
    selector?: Labels | { matchLabels?: Labels };
    template?: PodTemplate;
    jobTemplate?: { spec: { template: PodTemplate } };
  };
}
interface Peer {
  podSelector?: { matchLabels?: Labels };
  namespaceSelector?: unknown;
  ipBlock?: unknown;
}
interface NetworkPolicy extends Omit<Doc, 'spec'> {
  apiVersion: string;
  spec: {
    podSelector: { matchLabels: Labels };
    policyTypes: string[];
    ingress?: Array<{ from?: Peer[]; ports?: Array<{ protocol?: string; port: number | string }> }>;
    egress?: unknown;
  };
}
interface Rendered {
  docs: Doc[];
  text: string;
}

const RELEASE = 'test-netpol';
const CHART_DIR = path.resolve(__dirname, '../../../charts');
const NETWORK_POLICY_OFF = 'plugins.agentic-tools.networkPolicy.enabled=false';

/** Renders the KB sync CronJob and its hook Job too, so the four sources of the policy all have a pod in the render. */
const KB_SYNC = [
  'knowledgeSync.enabled=true',
  'knowledgeSync.sources[0].name=ops',
  'knowledgeSync.sources[0].repository.url=https://github.com/example/kb',
  'knowledgeSync.sources[0].repository.secretRef.name=nlp-ms-secrets',
  'knowledgeSync.sources[0].repository.secretRef.key=git-token',
  'knowledgeSync.sources[0].basePath=baseline/nlp-kb',
  'knowledgeSync.sources[0].schedule=0 */6 * * *',
];
/** Every other pod the chart can render, so the policy is checked against pods that must not be admitted. */
const OTHER_PODS = [
  'postgres.enabled=true',
  'localEmbeddings.enabled=true',
  'localEmbeddings.image.repository=ghcr.io/example/embeddings',
  'localEmbeddings.image.tag=1.0.0',
  'plugins.my-tools.enabled=true',
  'plugins.my-tools.image.repository=ghcr.io/example/my-tools',
  'plugins.my-tools.image.tag=1.0.0',
  'plugins.my-tools.port=9090',
];

const renders = new Map<string, Rendered>();
/** `helm template` with the KB sync on plus `options`. Cached: a render is about 50 ms. */
function render(options: HelmTemplateOptions = {}): Rendered {
  const key = JSON.stringify(options);
  const cached = renders.get(key);
  if (cached) return cached;
  const text = helmTemplateText({ release: RELEASE, ...options, set: [...KB_SYNC, ...(options.set ?? [])] });
  const rendered = { docs: parseYamlDocs(text) as Doc[], text };
  renders.set(key, rendered);
  return rendered;
}

const allPolicies = (docs: Doc[]): NetworkPolicy[] => docs.filter((doc) => doc.kind === 'NetworkPolicy') as unknown as NetworkPolicy[];
/** The plugin's policy or policies. The chart's Qdrant has one of its own (GitHub #725, qdrant-networkpolicy.test.ts). */
const policies = (docs: Doc[]): NetworkPolicy[] => allPolicies(docs).filter((policy) => policy.metadata.name !== `${RELEASE}-qdrant`);
const onlyPolicy = (docs: Doc[]): NetworkPolicy => {
  const found = policies(docs);
  expect(found.map((policy) => policy.metadata.name)).toHaveLength(1);
  return found[0];
};
const podTemplateOf = (doc: Doc): PodTemplate | undefined => doc.spec?.jobTemplate?.spec.template ?? doc.spec?.template;
const labelsOf = (doc: Doc): Labels => podTemplateOf(doc)?.metadata?.labels ?? {};
const nameOf = (doc: Doc): string => `${doc.kind}/${doc.metadata.name}`;

/** Every workload of a render that has a pod template. */
const workloads = (docs: Doc[]): Doc[] => docs.filter((doc) => podTemplateOf(doc) !== undefined);
const find = (docs: Doc[], kind: string, name: string): Doc => {
  const doc = docs.find((d) => d.kind === kind && d.metadata.name === name);
  if (!doc) throw new Error(`${kind}/${name} is not in the render`);
  return doc;
};

/** A Kubernetes label selector with only matchLabels selects a pod whose labels contain every pair. */
const selects = (matchLabels: Labels | undefined, labels: Labels): boolean =>
  matchLabels !== undefined && Object.entries(matchLabels).every(([key, value]) => labels[key] === value);
const sourcesOf = (policy: NetworkPolicy): Labels[] => (policy.spec.ingress?.[0]?.from ?? []).map((peer) => peer.podSelector?.matchLabels ?? {});
const admits = (policy: NetworkPolicy, labels: Labels): boolean => sourcesOf(policy).some((source) => selects(source, labels));

/** The pod templates a policy admits, as Kind/name, sorted. */
const admittedWorkloads = (docs: Doc[], policy: NetworkPolicy): string[] =>
  workloads(docs)
    .filter((doc) => admits(policy, labelsOf(doc)))
    .map(nameOf)
    .sort();

describe('a default render: one NetworkPolicy for the plugin (#619, design D8)', () => {
  const { docs } = render();

  test('two NetworkPolicies, the plugin\'s and the Qdrant\'s, and one of them is the plugin\'s', () => {
    expect(allPolicies(docs).map((found) => found.metadata.name).sort()).toEqual([`${RELEASE}-agentic-tools`, `${RELEASE}-qdrant`]);
    const policy = onlyPolicy(docs);
    expect(policy.apiVersion).toBe('networking.k8s.io/v1');
    expect(policy.metadata.name).toContain(RELEASE);
    expect(policy.metadata.name).toContain('agentic-tools');
  });

  test('it selects the plugin pods, by the labels the plugin Deployment and its Service use, and nothing else', () => {
    const policy = onlyPolicy(docs);
    const plugin = find(docs, 'Deployment', `${RELEASE}-agentic-tools`);
    const service = find(docs, 'Service', `${RELEASE}-agentic-tools`);
    expect(policy.spec.podSelector.matchLabels).toEqual({ 'app.kubernetes.io/name': 'agentic-tools', 'app.kubernetes.io/instance': RELEASE });
    expect(selects(policy.spec.podSelector.matchLabels, labelsOf(plugin))).toBe(true);
    expect((service.spec as unknown as { selector: Labels }).selector).toEqual(policy.spec.podSelector.matchLabels);
    const selected = workloads(docs).filter((doc) => selects(policy.spec.podSelector.matchLabels, labelsOf(doc)));
    expect(selected.map(nameOf)).toEqual([nameOf(plugin)]);
  });

  test('it declares the Ingress policy type only, and no egress rule', () => {
    const policy = onlyPolicy(docs);
    expect(policy.spec.policyTypes).toEqual(['Ingress']);
    expect(policy.spec.egress).toBeUndefined();
  });

  test('one ingress rule, TCP to the plugin\'s port and to no other port', () => {
    const policy = onlyPolicy(docs);
    expect(policy.spec.ingress).toHaveLength(1);
    expect(policy.spec.ingress?.[0].ports).toEqual([{ protocol: 'TCP', port: 8080 }]);
  });

  test('four sources, all pod selectors of the same namespace: no namespaceSelector, no ipBlock', () => {
    const policy = onlyPolicy(docs);
    const peers = policy.spec.ingress?.[0].from ?? [];
    expect(peers).toHaveLength(4);
    for (const peer of peers) {
      expect(Object.keys(peer)).toEqual(['podSelector']);
      expect(Object.keys(peer.podSelector?.matchLabels ?? {}).length).toBeGreaterThan(0);
    }
  });

  test('the four sources admit the server, the KB sync CronJob and hook Job and the KB reconcile CronJob, and no other workload', () => {
    const { docs: all } = render({ set: OTHER_PODS });
    const policy = onlyPolicy(all);
    const fullname = `${RELEASE}-nlp-ms`;
    const admitted = admittedWorkloads(all, policy);
    expect(admitted).toEqual(
      [
        `Deployment/${fullname}`,
        ...all.filter((doc) => doc.kind === 'CronJob' && /-kb-(sync|reconcile)/.test(doc.metadata.name)).map(nameOf),
        ...all.filter((doc) => doc.kind === 'Job' && /-kb-sync-/.test(doc.metadata.name)).map(nameOf),
      ].sort()
    );
    expect(admitted).toHaveLength(4);

    // The pods that must stay refused are in the render, so the check above means something.
    const refusedNames = workloads(all)
      .map(nameOf)
      .filter((name) => !admitted.includes(name));
    for (const expected of ['agentic-tools', 'my-tools', 'audit-retention', 'local-embeddings']) {
      expect(
        refusedNames.some((name) => name.includes(expected)),
        `a ${expected} pod is in the render and refused`
      ).toBe(true);
    }
  });

  test.each([
    ['server', (docs: Doc[]) => find(docs, 'Deployment', `${RELEASE}-nlp-ms`)],
    ['KB sync CronJob', (docs: Doc[]) => docs.find((doc) => doc.kind === 'CronJob' && doc.metadata.name.includes('-kb-sync-')) as Doc],
    ['KB sync hook Job', (docs: Doc[]) => docs.find((doc) => doc.kind === 'Job' && doc.metadata.name.includes('-kb-sync-')) as Doc],
    ['KB reconcile CronJob', (docs: Doc[]) => docs.find((doc) => doc.kind === 'CronJob' && doc.metadata.name.includes('-kb-reconcile')) as Doc],
  ])('the %s pod is admitted, by exactly one source (its labels are read from the same render)', (_name, pick) => {
    const policy = onlyPolicy(docs);
    const labels = labelsOf(pick(docs));
    expect(Object.keys(labels).length).toBeGreaterThan(0);
    expect(sourcesOf(policy).filter((source) => selects(source, labels))).toHaveLength(1);
  });

  test('the sources follow nameOverride, because the labels the templates render do', () => {
    const { docs: renamed } = render({ set: ['nameOverride=renamed-chart'] });
    const policy = onlyPolicy(renamed);
    const server = workloads(renamed).find((doc) => doc.kind === 'Deployment' && labelsOf(doc)['app.kubernetes.io/component'] === 'server') as Doc;
    expect(labelsOf(server)['app.kubernetes.io/name']).toBe('renamed-chart');
    expect(admits(policy, labelsOf(server))).toBe(true);
  });
});

describe('the knowledge ingestion Job pods, whose labels `src/` sets (#619, design D8)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('the policy admits the pod labels the real Job builder writes, and exactly one source does', async () => {
    vi.stubEnv('KNOWLEDGE_INGESTION_JOB_IMAGE', 'ghcr.io/example/nlp-ms:test');
    vi.stubEnv('KNOWLEDGE_INGESTION_PLUGIN_URL', 'http://agentic-tools.example.svc.cluster.local:8080');
    const { buildKnowledgeIngestionJobManifest } = await import('../../../src/core/knowledge-ingestion-job.js');
    const { manifest } = buildKnowledgeIngestionJobManifest({ content: '# a', uri: 'https://example.test/doc.md', requestId: 'req-00000001' });
    const podLabels = (JSON.parse(manifest) as { spec: { template: { metadata: { labels: Labels } } } }).spec.template.metadata.labels;

    const policy = onlyPolicy(render().docs);
    expect(admits(policy, podLabels)).toBe(true);
    expect(sourcesOf(policy).filter((source) => selects(source, podLabels))).toHaveLength(1);
    // Pinned as the spec and the design state them, so a label changed in the builder fails here and not on a cluster.
    expect(podLabels).toMatchObject({ app: 'nlp-ms', component: 'knowledge-ingestion' });
  });

  test('a pod with the ingest Job\'s app label alone, or its component label alone, is not admitted', () => {
    const policy = onlyPolicy(render().docs);
    expect(admits(policy, { app: 'nlp-ms' })).toBe(false);
    expect(admits(policy, { component: 'knowledge-ingestion' })).toBe(false);
    expect(admits(policy, {})).toBe(false);
  });
});

describe('the port (#619, design D8)', () => {
  test.each([
    ['plugins.agentic-tools.port=9090', 9090],
    ['plugins.agentic-tools.port=65535', 65535],
  ])('%s: the policy admits that port and not 8080', (entry, port) => {
    const policy = onlyPolicy(render({ set: [entry] }).docs);
    expect(policy.spec.ingress?.[0].ports).toEqual([{ protocol: 'TCP', port }]);
  });

  test('a port given as a string of digits is a number in the policy, like the container port', () => {
    const { docs } = render({ setString: ['plugins.agentic-tools.port=9091'] });
    expect(onlyPolicy(docs).spec.ingress?.[0].ports).toEqual([{ protocol: 'TCP', port: 9091 }]);
  });

  test('the policy\'s port is the port of the plugin Service and the containerPort, read from the same render', () => {
    const { docs } = render({ set: ['plugins.agentic-tools.port=9090'] });
    const service = find(docs, 'Service', `${RELEASE}-agentic-tools`);
    const servicePort = (service.spec as unknown as { ports: Array<{ port: number }> }).ports[0].port;
    expect(onlyPolicy(docs).spec.ingress?.[0].ports?.[0].port).toBe(servicePort);
  });

  test('an invalid port still fails the render, as it does without the policy', () => {
    const run = runHelmTemplate({ release: RELEASE, set: ['plugins.agentic-tools.port=0'] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/plugins\.agentic-tools\.port/);
  });
});

describe('when no policy is rendered (#619, design D8)', () => {
  const defaultText = render().text;

  test('networkPolicy.enabled=false renders no NetworkPolicy for the plugin at all', () => {
    expect(policies(render({ set: [NETWORK_POLICY_OFF] }).docs)).toEqual([]);
    expect(render({ set: [NETWORK_POLICY_OFF] }).text).not.toContain('plugin-networkpolicy.yaml');
  });

  test('networkPolicy.enabled=true is the default render', () => {
    expect(render({ set: ['plugins.agentic-tools.networkPolicy.enabled=true'] }).text).toBe(defaultText);
  });

  test('networkPolicy set to null (the --reuse-values shape: the key is absent) means on, and renders as the default does', () => {
    expect(render({ set: ['plugins.agentic-tools.networkPolicy=null'] }).text).toBe(defaultText);
  });

  test('an empty networkPolicy map, with no enabled key, means on', () => {
    expect(render({ setJson: ['plugins.agentic-tools.networkPolicy={}'] }).text).toBe(defaultText);
  });

  test('a string where the boolean belongs is refused and named, never read as on or off', () => {
    // absent -> on, true -> on, false -> off (above); anything that is not a boolean is refused rather than guessed.
    const run = runHelmTemplate({ release: RELEASE, setString: ['plugins.agentic-tools.networkPolicy.enabled=false'] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/plugins\.agentic-tools\.networkPolicy\.enabled/);
  });

  test('a networkPolicy that is not a map is refused and named', () => {
    const run = runHelmTemplate({ release: RELEASE, setString: ['plugins.agentic-tools.networkPolicy=on'] });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/plugins\.agentic-tools\.networkPolicy/);
  });

  test('a disabled plugin renders none', () => {
    expect(policies(render({ set: ['plugins.agentic-tools.enabled=false'] }).docs)).toEqual([]);
  });

  test('an external agentic-tools (an endpoint and no image, so the chart deploys nothing) renders none', () => {
    const { docs } = render({ set: ['plugins.agentic-tools.image=null', 'plugins.agentic-tools.endpoint=http://agentic-tools.elsewhere.svc:8080'] });
    expect(docs.filter((doc) => doc.kind === 'Deployment' && doc.metadata.name.endsWith('-agentic-tools'))).toEqual([]);
    expect(policies(docs)).toEqual([]);
  });

  test('a custom plugin the chart deploys gets none: the policy is for agentic-tools only', () => {
    const { docs } = render({ set: OTHER_PODS.filter((entry) => entry.startsWith('plugins.my-tools')) });
    expect(find(docs, 'Deployment', `${RELEASE}-my-tools`)).toBeDefined();
    expect(policies(docs).map((policy) => policy.metadata.name)).toHaveLength(1);
    expect(onlyPolicy(docs).spec.podSelector.matchLabels['app.kubernetes.io/name']).toBe('agentic-tools');
  });

  test('the policy does not depend on whether authentication is on', () => {
    expect(policies(render({ set: ['plugins.agentic-tools.auth.enabled=false'] }).docs)).toHaveLength(1);
  });
});

/** A text with its line breaks, and the `#` of a YAML comment at the start of a line, read as single spaces, so a sentence wrapped over lines still matches. */
const flatten = (text: string): string => text.replace(/\s*\n\s*(?:#\s*)*/g, ' ');

describe('what the chart says about the policy (#619, design D8)', () => {
  const rawValues = fs.readFileSync(path.join(CHART_DIR, 'values.yaml'), 'utf-8');
  const values = flatten(rawValues);
  const notes = flatten(fs.readFileSync(path.join(CHART_DIR, 'templates/NOTES.txt'), 'utf-8'));

  test('the default is on', () => {
    const parsed = yaml.load(rawValues) as { plugins: { 'agentic-tools': { networkPolicy?: { enabled?: boolean } } } };
    expect(parsed.plugins['agentic-tools'].networkPolicy?.enabled).toBe(true);
  });

  test('values.yaml says that a CNI that does not enforce NetworkPolicy ignores it, and that the token is the control that always applies', () => {
    expect(values).toMatch(/does not enforce NetworkPolicy/);
    expect(values).toMatch(/ignores? it|ignored/i);
    expect(values).toMatch(/token is the control/i);
  });

  test('NOTES.txt says the same', () => {
    expect(notes).toMatch(/does not enforce NetworkPolicy/);
    expect(notes).toMatch(/token is the control/i);
  });
});
