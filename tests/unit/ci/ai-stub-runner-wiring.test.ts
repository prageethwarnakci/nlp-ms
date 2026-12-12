/**
 * Unit guard: the deterministic AI provider stub is wired into the integration runner, the CI matrix
 * and package.json (OpenSpec change add-ai-provider-stub-for-integration-tests: design D5, D6, D9;
 * GitHub issue #241).
 *
 * Nothing of this can run on a developer machine (it needs the Kind test cluster), so the wiring is
 * checked as text: each check reads the REAL file (run-integration-tests.sh, helm/stub-ai-provider.yaml,
 * ci.yml, package.json), never a copy, in the style of ai-integration-shards.test.ts. Every check is a
 * pure function that returns the problems it finds, so it is shown to fail for the case it exists for
 * on synthetic data, not only to pass on today's tree (see the "self-test" blocks).
 *
 * What is pinned, and why:
 *  - the stub batch lists only the example test and is NOT in BATCH_ORDER, because a full local run
 *    uses the caller's live provider and would fail the stub batch;
 *  - the AI_STUB override (provider, model, key, base URL) is guarded by AI_STUB and runs before the
 *    --validate-env branch and the mandatory environment gate, otherwise validate_environment sees the
 *    caller's provider settings, or every run is switched to the stub;
 *  - the stub is deployed only when AI_STUB is set, after the ID-MS stub and before the operators;
 *  - the CI matrix has an `ai-stub` entry, AI_STUB is 'true' for that entry only in BOTH the Run and
 *    the Re-run step, and the matrix sets no max-parallel cap (every entry can start at once);
 *  - package.json has the npm script that sets AI_STUB=true and runs the batch.
 */

import { describe, expect, test } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import * as yaml from 'js-yaml';

const REPO_ROOT = join(__dirname, '../../..');
const RUNNER = 'tests/integration/infrastructure/run-integration-tests.sh';
const STUB_FILE = 'tests/integration/infrastructure/stub-ai-provider-server.js';
const MANIFEST = 'tests/integration/infrastructure/helm/stub-ai-provider.yaml';
const ID_MS_MANIFEST = 'tests/integration/infrastructure/helm/stub-id-ms.yaml';
const EXAMPLE_TEST = 'tests/integration/tools/ai-stub-resolve-intent.test.ts';
const BASE_URL = 'http://stub-ai-provider.stub-services.svc.cluster.local:3002/v1';

const readRepoFile = (relativePath: string): string => readFileSync(join(REPO_ROOT, relativePath), 'utf8');

// ---------------------------------------------------------------------------------------
// run-integration-tests.sh: batches
// ---------------------------------------------------------------------------------------

interface BatchConfig {
  raw: string;
  files: string[];
}

/** BATCH_X='files%maxForks%testTimeout%description[%pattern]' lines, keyed by the lower-case, dashed name. */
function parseBatches(source: string): Map<string, BatchConfig> {
  const batches = new Map<string, BatchConfig>();
  for (const line of source.split('\n')) {
    const match = /^BATCH_([A-Z0-9_]+)='([^']*)'$/.exec(line);
    if (match) {
      batches.set(match[1].toLowerCase().replace(/_/g, '-'), { raw: match[2], files: match[2].split('%')[0].split(' ').filter(Boolean) });
    }
  }
  return batches;
}

function parseBatchOrder(source: string): string[] {
  const match = /^BATCH_ORDER=\(([^)]*)\)/m.exec(source);
  if (!match) throw new Error('BATCH_ORDER=(...) not found in run-integration-tests.sh');
  return match[1].split(/\s+/).filter(Boolean);
}

function batchProblems(source: string): string[] {
  const problems: string[] = [];
  const batch = parseBatches(source).get('ai-stub');
  if (!batch) {
    problems.push('BATCH_AI_STUB is not defined');
  } else {
    if (batch.files.length !== 1 || batch.files[0] !== EXAMPLE_TEST) problems.push(`BATCH_AI_STUB lists [${batch.files.join(', ')}], expected only ${EXAMPLE_TEST}`);
    if (!/^[^%]+%\d+%\d+%[^%]+/.test(batch.raw)) problems.push('BATCH_AI_STUB does not have the files%maxForks%testTimeout%description shape');
  }
  if (parseBatchOrder(source).includes('ai-stub')) problems.push('ai-stub is in BATCH_ORDER, so a full local run would run it against the live provider');
  return problems;
}

// ---------------------------------------------------------------------------------------
// run-integration-tests.sh: the AI_STUB override and the stub deploy
// ---------------------------------------------------------------------------------------

interface Block {
  start: number;
  end: number;
}

/** Every `if ... AI_STUB ... ; then` block, as the 0-based line range up to its `fi` at the same indent. */
function aiStubGuardBlocks(lines: string[]): Block[] {
  const blocks: Block[] = [];
  lines.forEach((line, start) => {
    const guard = /^(\s*)if\b.*\bAI_STUB\b.*;\s*then\s*$/.exec(line);
    if (!guard) return;
    const end = lines.findIndex((candidate, index) => index > start && candidate === `${guard[1]}fi`);
    if (end !== -1) blocks.push({ start, end });
  });
  return blocks;
}

const firstLine = (lines: string[], pattern: RegExp): number => lines.findIndex((line) => pattern.test(line));

const EXPECTED_OVERRIDE: Record<string, string> = {
  AI_PROVIDER: 'custom',
  AI_MODEL: 'ai-stub',
  AI_PROVIDER_KEY: 'ai-stub',
  AI_PROVIDER_BASE_URL: BASE_URL,
};

/** Assignments `NAME=value` or `export NAME=value` in the given lines, quotes stripped. */
function assignments(lines: string[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of lines) {
    const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*?)\s*$/.exec(line);
    if (match) found.set(match[1], match[2].replace(/^(["'])(.*)\1$/, '$2'));
  }
  return found;
}

function overrideProblems(source: string): string[] {
  const lines = source.split('\n');
  const block = aiStubGuardBlocks(lines).find(({ start, end }) => assignments(lines.slice(start, end + 1)).has('AI_PROVIDER_KEY'));
  if (!block) return ['no `if ... AI_STUB ...; then ... fi` block sets AI_PROVIDER_KEY: the override is missing, or it is not guarded by AI_STUB'];

  const problems: string[] = [];
  const set = assignments(lines.slice(block.start, block.end + 1));
  for (const [name, expected] of Object.entries(EXPECTED_OVERRIDE)) {
    if (set.get(name) !== expected) problems.push(`the AI_STUB override sets ${name} to ${set.get(name) ?? '(nothing)'}, expected ${expected}`);
  }

  const validateOnly = firstLine(lines, /^\s*if\s+\[\[\s+"\$VALIDATE_ENV_ONLY"\s+==\s+"true"\s+\]\]/);
  const gate = firstLine(lines, /^\s*if\s+!\s+validate_environment\b/);
  if (validateOnly === -1) problems.push('the --validate-env branch (`if [[ "$VALIDATE_ENV_ONLY" == "true" ]]`) was not found');
  else if (block.end >= validateOnly) problems.push('the AI_STUB override comes after the --validate-env branch, so `--validate-env` would validate the caller\'s provider settings');
  if (gate === -1) problems.push('the mandatory gate (`if ! validate_environment`) was not found');
  else if (block.end >= gate) problems.push('the AI_STUB override comes after the mandatory environment gate');
  return problems;
}

function deployProblems(source: string): string[] {
  const lines = source.split('\n');
  const block = aiStubGuardBlocks(lines).find(({ start, end }) => lines.slice(start, end + 1).some((line) => line.includes('stub-ai-provider-code')));
  if (!block) return ['no `if ... AI_STUB ...; then ... fi` block creates the stub-ai-provider-code ConfigMap: the deploy is missing, or it is not guarded by AI_STUB'];

  const text = lines.slice(block.start, block.end + 1).join('\n');
  const problems: string[] = [];
  if (!/kubectl create configmap stub-ai-provider-code\b/.test(text)) problems.push('the deploy does not `kubectl create configmap stub-ai-provider-code`');
  if (!text.includes(`stub-ai-provider-server.js=${STUB_FILE}`)) problems.push(`the ConfigMap is not created from ${STUB_FILE} under the key stub-ai-provider-server.js`);
  if (!new RegExp(`kubectl apply -f ${MANIFEST.replace(/\./g, '\\.')}`).test(text)) problems.push(`the deploy does not \`kubectl apply -f ${MANIFEST}\``);
  if (!/--for=condition=available\s+deployment\/stub-ai-provider\b/.test(text)) problems.push('the deploy does not wait for deployment/stub-ai-provider with --for=condition=available');

  const idMsWait = firstLine(lines, /--for=condition=available\s+deployment\/stub-id-ms\b/);
  const operators = firstLine(lines, /Starting all operator installations in parallel/);
  if (idMsWait === -1) problems.push('the ID-MS deploy (its `--for=condition=available deployment/stub-id-ms` wait) was not found');
  else if (block.start <= idMsWait) problems.push('the stub is deployed before the ID-MS stub is ready: it must come after the ID-MS deploy block');
  if (operators === -1) problems.push('the "Starting all operator installations in parallel" step was not found');
  else if (block.end >= operators) problems.push('the stub is deployed after the operator installations start: it must be deployed before they claim the node');
  return problems;
}

describe('ai-stub wiring: run-integration-tests.sh', () => {
  const source = () => readRepoFile(RUNNER);

  test('the example test file exists, and BATCH_AI_STUB lists exactly it and is not in BATCH_ORDER', () => {
    expect(existsSync(join(REPO_ROOT, EXAMPLE_TEST))).toBe(true);
    expect(batchProblems(source())).toEqual([]);
  });

  test('the stub server file exists', () => {
    expect(existsSync(join(REPO_ROOT, STUB_FILE))).toBe(true);
  });

  test('the AI_STUB override sets the stub provider, model, key and base URL, before the --validate-env branch and the mandatory gate', () => {
    expect(overrideProblems(source())).toEqual([]);
  });

  test('the stub is deployed only with AI_STUB, after the ID-MS stub and before the operators', () => {
    expect(deployProblems(source())).toEqual([]);
  });
});

describe('ai-stub wiring: the runner checks catch what they exist for (self-test)', () => {
  const GOOD_OVERRIDE = [
    'if [[ "${AI_STUB:-}" == "true" ]]; then',
    '  export AI_PROVIDER=custom',
    '  export AI_MODEL=ai-stub',
    '  export AI_PROVIDER_KEY=ai-stub',
    `  export AI_PROVIDER_BASE_URL=${BASE_URL}`,
    'fi',
  ];
  const VALIDATE_BRANCH = ['if [[ "$VALIDATE_ENV_ONLY" == "true" ]]; then', '  validate_environment', '  exit $?', 'fi'];
  const GATE = ['if ! validate_environment; then', '  exit 1', 'fi'];
  const GOOD_DEPLOY = [
    'if [[ "${AI_STUB:-}" == "true" ]]; then',
    '  kubectl create configmap stub-ai-provider-code \\',
    `    --from-file=stub-ai-provider-server.js=${STUB_FILE} \\`,
    '    --namespace=stub-services --dry-run=client -o yaml | kubectl apply -f -',
    `  kubectl apply -f ${MANIFEST}`,
    '  kubectl wait --namespace stub-services \\',
    '    --for=condition=available deployment/stub-ai-provider \\',
    '    --timeout=120s',
    'fi',
  ];
  const ID_MS_WAIT = ['kubectl wait --namespace stub-services \\', '  --for=condition=available deployment/stub-id-ms \\', '  --timeout=120s'];
  const OPERATORS = ['log_info "Starting all operator installations in parallel..."'];

  const runner = (parts: { override?: string[]; deploy?: string[]; order?: string[] }): string =>
    [
      `BATCH_AI_STUB='${EXAMPLE_TEST}%1%300000%AI stub example'`,
      `BATCH_ORDER=(${(parts.order ?? ['infra', 'kb']).join(' ')})`,
      ...(parts.override ?? GOOD_OVERRIDE),
      ...VALIDATE_BRANCH,
      ...GATE,
      ...ID_MS_WAIT,
      ...(parts.deploy ?? GOOD_DEPLOY),
      ...OPERATORS,
    ].join('\n');

  test('a well-formed runner has no problems', () => {
    const good = runner({});
    expect([batchProblems(good), overrideProblems(good), deployProblems(good)]).toEqual([[], [], []]);
  });

  test('an override placed after the --validate-env branch is reported', () => {
    const late = [...OPERATORS, ...VALIDATE_BRANCH, ...GOOD_OVERRIDE, ...GATE].join('\n');
    expect(overrideProblems(late).join('\n')).toContain('after the --validate-env branch');
  });

  test('an override placed between the --validate-env branch and the gate is reported, as is one after the gate', () => {
    const betweenBranchAndGate = [...VALIDATE_BRANCH, ...GOOD_OVERRIDE, ...GATE].join('\n');
    const afterGate = [...VALIDATE_BRANCH, ...GATE, ...GOOD_OVERRIDE].join('\n');
    expect(overrideProblems(betweenBranchAndGate).join('\n')).toContain('after the --validate-env branch');
    expect(overrideProblems(afterGate).join('\n')).toContain('after the --validate-env branch');
    expect(overrideProblems([...GATE, ...GOOD_OVERRIDE, ...VALIDATE_BRANCH].join('\n')).join('\n')).toContain('mandatory environment gate');
  });

  test('an override that is not guarded by AI_STUB (it would switch every run) is reported as missing', () => {
    const unguarded = GOOD_OVERRIDE.filter((line) => line.startsWith('  ')).map((line) => line.trim());
    expect(overrideProblems(runner({ override: unguarded })).join('\n')).toContain('not guarded by AI_STUB');
  });

  test('an override that sets a wrong value is reported by name', () => {
    const wrongModel = GOOD_OVERRIDE.map((line) => line.replace('AI_MODEL=ai-stub', 'AI_MODEL=gpt-5-mini'));
    const emptyKey = GOOD_OVERRIDE.map((line) => line.replace('AI_PROVIDER_KEY=ai-stub', 'AI_PROVIDER_KEY='));
    const wrongUrl = GOOD_OVERRIDE.map((line) => line.replace(':3002/v1', ':3002'));
    expect(overrideProblems(runner({ override: wrongModel }))).toEqual(['the AI_STUB override sets AI_MODEL to gpt-5-mini, expected ai-stub']);
    expect(overrideProblems(runner({ override: emptyKey })).join('\n')).toContain('sets AI_PROVIDER_KEY to ');
    expect(overrideProblems(runner({ override: wrongUrl })).join('\n')).toContain('sets AI_PROVIDER_BASE_URL');
  });

  test('a runner with no override at all is reported', () => {
    expect(overrideProblems(runner({ override: [] })).join('\n')).toContain('the override is missing');
  });

  test('a deploy that is not guarded by AI_STUB is reported', () => {
    const unguarded = GOOD_DEPLOY.slice(1, -1).map((line) => line.replace(/^ {2}/, ''));
    expect(deployProblems(runner({ deploy: unguarded })).join('\n')).toContain('not guarded by AI_STUB');
  });

  test('a deploy that lacks the ConfigMap source, the apply or the wait is reported by name', () => {
    const noApply = GOOD_DEPLOY.filter((line) => !line.includes('kubectl apply -f tests'));
    const noWait = GOOD_DEPLOY.filter((line) => !line.includes('deployment/stub-ai-provider'));
    const wrongSource = GOOD_DEPLOY.map((line) => line.replace('stub-ai-provider-server.js=', 'stub-ai-provider-server.js=wrong/'));
    expect(deployProblems(runner({ deploy: noApply })).join('\n')).toContain('does not `kubectl apply -f');
    expect(deployProblems(runner({ deploy: noWait })).join('\n')).toContain('does not wait for deployment/stub-ai-provider');
    expect(deployProblems(runner({ deploy: wrongSource })).join('\n')).toContain('is not created from');
  });

  test('a deploy placed before the ID-MS stub, or after the operators start, is reported', () => {
    const before = [...GOOD_DEPLOY, ...ID_MS_WAIT, ...OPERATORS].join('\n');
    const after = [...ID_MS_WAIT, ...OPERATORS, ...GOOD_DEPLOY].join('\n');
    expect(deployProblems(before).join('\n')).toContain('after the ID-MS deploy block');
    expect(deployProblems(after).join('\n')).toContain('before they claim the node');
  });

  test('a batch line that lists another file, or no batch at all, is reported', () => {
    const wrongFile = runner({}).replace(EXAMPLE_TEST, 'tests/integration/tools/intent-resolution-1.test.ts');
    expect(batchProblems(wrongFile).join('\n')).toContain('expected only');
    expect(batchProblems(['BATCH_ORDER=(infra)'].join('\n'))).toEqual(['BATCH_AI_STUB is not defined']);
  });

  test('ai-stub in BATCH_ORDER is reported', () => {
    expect(batchProblems(runner({ order: ['infra', 'ai-stub'] })).join('\n')).toContain('ai-stub is in BATCH_ORDER');
  });

  test('parseBatches names the batch from BATCH_AI_STUB and ignores other lines', () => {
    const parsed = parseBatches(runner({}));
    expect([...parsed.keys()]).toEqual(['ai-stub']);
    expect(parsed.get('ai-stub')?.files).toEqual([EXAMPLE_TEST]);
  });
});

// ---------------------------------------------------------------------------------------
// The Kubernetes manifest
// ---------------------------------------------------------------------------------------

interface Probe {
  httpGet?: { path?: string };
}

interface Container {
  image?: string;
  command?: string[];
  ports?: Array<{ containerPort?: number }>;
  livenessProbe?: Probe;
  readinessProbe?: Probe;
  resources?: { requests?: Record<string, string>; limits?: Record<string, string> };
  volumeMounts?: Array<{ name?: string; mountPath?: string; readOnly?: boolean }>;
}

interface PodSpec {
  automountServiceAccountToken?: boolean;
  containers?: Container[];
  volumes?: Array<{ name?: string; configMap?: { name?: string } }>;
}

interface K8sDocument {
  kind?: string;
  metadata?: { name?: string; namespace?: string };
  spec?: {
    type?: string;
    // a Deployment selects with matchLabels, a Service with plain labels
    selector?: { matchLabels?: Record<string, string>; app?: string };
    ports?: Array<{ port?: number; targetPort?: number | string }>;
    template?: { metadata?: { labels?: Record<string, string> }; spec?: PodSpec };
  };
}

const parseManifest = (text: string): K8sDocument[] => yaml.loadAll(text).filter((doc): doc is K8sDocument => typeof doc === 'object' && doc !== null);

/**
 * The cpu and memory of a resources block as JSON (the key order in the YAML does not matter). Only these two are compared
 * with the ID-MS stub's: the stub-ai-provider manifest also pins ephemeral-storage, which the ID-MS manifest does not set.
 */
const cpuAndMemory = (resources: Record<string, string> | undefined): string => JSON.stringify({ cpu: resources?.cpu, memory: resources?.memory });

function manifestProblems(documents: K8sDocument[], idMsDocuments: K8sDocument[]): string[] {
  const problems: string[] = [];
  const deployment = documents.find((doc) => doc.kind === 'Deployment');
  const service = documents.find((doc) => doc.kind === 'Service');

  if (!deployment) problems.push('no Deployment');
  if (!service) problems.push('no Service');
  for (const doc of [deployment, service]) {
    if (doc && doc.metadata?.name !== 'stub-ai-provider') problems.push(`${doc.kind} is named ${doc.metadata?.name}, expected stub-ai-provider`);
    if (doc && doc.metadata?.namespace !== 'stub-services') problems.push(`${doc.kind} is in namespace ${doc.metadata?.namespace}, expected stub-services`);
  }

  const container = deployment?.spec?.template?.spec?.containers?.[0];
  if (deployment && !container) problems.push('the Deployment has no container');
  if (container) {
    if (container.image !== 'node:20-alpine') problems.push(`the container image is ${container.image}, expected node:20-alpine`);
    if (!container.command?.includes('stub-ai-provider-server.js')) problems.push('the container does not run stub-ai-provider-server.js');
    if (!container.ports?.some((port) => port.containerPort === 3002)) problems.push('the container does not expose port 3002');
    if (container.livenessProbe?.httpGet?.path !== '/health') problems.push('the liveness probe is not an httpGet on /health');
    if (container.readinessProbe?.httpGet?.path !== '/health') problems.push('the readiness probe is not an httpGet on /health');
    if (container.resources?.requests?.cpu !== '100m') problems.push(`the CPU request is ${container.resources?.requests?.cpu}, expected 100m`);
    if (container.resources?.requests?.memory !== '128Mi') problems.push(`the memory request is ${container.resources?.requests?.memory}, expected 128Mi`);
    // The stub writes nothing to disk: a small ephemeral-storage request and limit (a Sonar rule asks for a storage request) keep a runaway log from filling the node.
    if (container.resources?.requests?.['ephemeral-storage'] !== '32Mi') problems.push(`the ephemeral-storage request is ${container.resources?.requests?.['ephemeral-storage']}, expected 32Mi`);
    if (container.resources?.limits?.['ephemeral-storage'] !== '128Mi') problems.push(`the ephemeral-storage limit is ${container.resources?.limits?.['ephemeral-storage']}, expected 128Mi`);
    const idMsLimits = idMsDocuments.find((doc) => doc.kind === 'Deployment')?.spec?.template?.spec?.containers?.[0]?.resources?.limits;
    if (cpuAndMemory(container.resources?.limits) !== cpuAndMemory(idMsLimits)) problems.push(`the cpu and memory limits are ${cpuAndMemory(container.resources?.limits)}, expected the ID-MS stub's ${cpuAndMemory(idMsLimits)}`);
  }
  // The stub never calls the Kubernetes API: without a token in the pod, a compromised stub has no credential to use against it.
  if (deployment && deployment.spec?.template?.spec?.automountServiceAccountToken !== false) problems.push('the pod spec does not set automountServiceAccountToken: false');
  const codeVolume = deployment?.spec?.template?.spec?.volumes?.find((volume) => volume.configMap?.name === 'stub-ai-provider-code');
  if (!codeVolume) {
    problems.push('the Deployment does not mount the stub-ai-provider-code ConfigMap');
  } else if (container) {
    // The code is only ever read: a read-only mount keeps a compromised or mistaken process from rewriting it (design D11).
    const mount = container.volumeMounts?.find((candidate) => candidate.name === codeVolume.name);
    if (!mount) problems.push('the container does not mount the stub-ai-provider-code volume');
    else if (mount.readOnly !== true) problems.push('the stub-ai-provider-code volume is not mounted readOnly: true');
  }
  // A Service whose selector matches no pod has no endpoints: every AI call from the service would fail.
  if (deployment) {
    if (deployment.spec?.selector?.matchLabels?.app !== 'stub-ai-provider') problems.push('the Deployment selector is not matchLabels app=stub-ai-provider');
    if (deployment.spec?.template?.metadata?.labels?.app !== 'stub-ai-provider') problems.push('the pod template is not labelled app=stub-ai-provider');
  }
  if (service) {
    if (service.spec?.type !== 'ClusterIP') problems.push(`the Service type is ${service.spec?.type}, expected ClusterIP`);
    if (!service.spec?.ports?.some((port) => port.port === 3002 && port.targetPort === 3002)) problems.push('the Service does not map port 3002 to targetPort 3002');
    if (service.spec?.selector?.app !== 'stub-ai-provider') problems.push('the Service selector is not app=stub-ai-provider, so it would have no endpoints');
  }
  return problems;
}

describe('ai-stub wiring: helm/stub-ai-provider.yaml', () => {
  test('the manifest exists and parses as a Deployment and a ClusterIP Service named stub-ai-provider in stub-services', () => {
    expect(existsSync(join(REPO_ROOT, MANIFEST))).toBe(true);
    const documents = parseManifest(readRepoFile(MANIFEST));
    expect(documents.map((doc) => doc.kind).sort()).toEqual(['Deployment', 'Service']);
    expect(manifestProblems(documents, parseManifest(readRepoFile(ID_MS_MANIFEST)))).toEqual([]);
  });
});

describe('ai-stub wiring: the manifest check catches what it exists for (self-test)', () => {
  const GOOD = (): K8sDocument[] =>
    parseManifest(`
kind: Deployment
metadata: { name: stub-ai-provider, namespace: stub-services }
spec:
  selector: { matchLabels: { app: stub-ai-provider } }
  template:
    metadata: { labels: { app: stub-ai-provider } }
    spec:
      automountServiceAccountToken: false
      containers:
        - image: node:20-alpine
          command: [node, stub-ai-provider-server.js]
          ports: [{ containerPort: 3002 }]
          livenessProbe: { httpGet: { path: /health } }
          readinessProbe: { httpGet: { path: /health } }
          resources:
            requests: { cpu: 100m, memory: 128Mi, ephemeral-storage: 32Mi }
            limits: { cpu: 500m, memory: 512Mi, ephemeral-storage: 128Mi }
          volumeMounts:
            - { name: server-code, mountPath: /app, readOnly: true }
      volumes:
        - name: server-code
          configMap: { name: stub-ai-provider-code }
---
kind: Service
metadata: { name: stub-ai-provider, namespace: stub-services }
spec:
  type: ClusterIP
  selector: { app: stub-ai-provider }
  ports: [{ port: 3002, targetPort: 3002 }]
`);
  // The limits are listed in the other key order on purpose: the order in the YAML must not matter.
  const ID_MS = (): K8sDocument[] =>
    parseManifest(`
kind: Deployment
metadata: { name: stub-id-ms, namespace: stub-services }
spec:
  template:
    spec:
      containers:
        - resources:
            limits: { memory: 512Mi, cpu: 500m }
`);

  const deploymentOf = (docs: K8sDocument[]): Container => docs[0].spec?.template?.spec?.containers?.[0] as Container;
  const podSpecOf = (docs: K8sDocument[]): PodSpec => docs[0].spec?.template?.spec as PodSpec;
  const resourcesOf = (docs: K8sDocument[]): { requests: Record<string, string>; limits: Record<string, string> } => {
    const resources = deploymentOf(docs).resources;
    if (!resources?.requests || !resources.limits) throw new Error('the well-formed manifest has no resources');
    return { requests: resources.requests, limits: resources.limits };
  };

  test('a well-formed manifest has no problems', () => {
    expect(manifestProblems(GOOD(), ID_MS())).toEqual([]);
  });

  test('the comparison with the ID-MS stub covers only cpu and memory: an ephemeral-storage limit there (or its absence) does not matter', () => {
    const idMs = ID_MS();
    const limits = idMs[0].spec?.template?.spec?.containers?.[0].resources?.limits;
    if (limits) limits['ephemeral-storage'] = '1Gi';
    expect(manifestProblems(GOOD(), idMs)).toEqual([]);
  });

  test.each<[string, (docs: K8sDocument[]) => void, string]>([
    ['a wrong namespace', (docs) => void (docs[0].metadata = { name: 'stub-ai-provider', namespace: 'default' }), 'expected stub-services'],
    ['a wrong name on the Service', (docs) => void (docs[1].metadata = { name: 'other', namespace: 'stub-services' }), 'Service is named other'],
    ['a wrong image', (docs) => void (deploymentOf(docs).image = 'node:18'), 'expected node:20-alpine'],
    ['a missing readiness probe', (docs) => void delete deploymentOf(docs).readinessProbe, 'readiness probe'],
    ['a liveness probe on another path', (docs) => void (deploymentOf(docs).livenessProbe = { httpGet: { path: '/' } }), 'liveness probe'],
    ['a lower CPU request', (docs) => void (deploymentOf(docs).resources = { requests: { cpu: '50m', memory: '128Mi', 'ephemeral-storage': '32Mi' }, limits: { cpu: '500m', memory: '512Mi', 'ephemeral-storage': '128Mi' } }), 'CPU request is 50m'],
    ['a lower memory request', (docs) => void (deploymentOf(docs).resources = { requests: { cpu: '100m', memory: '64Mi', 'ephemeral-storage': '32Mi' }, limits: { cpu: '500m', memory: '512Mi', 'ephemeral-storage': '128Mi' } }), 'memory request is 64Mi'],
    ['limits that differ from the ID-MS stub', (docs) => void (deploymentOf(docs).resources = { requests: { cpu: '100m', memory: '128Mi', 'ephemeral-storage': '32Mi' }, limits: { cpu: '1', memory: '1Gi', 'ephemeral-storage': '128Mi' } }), 'expected the ID-MS stub'],
    ['a pod that does not disable the service account token automount', (docs) => void delete podSpecOf(docs).automountServiceAccountToken, 'automountServiceAccountToken: false'],
    ['a pod that automounts the service account token', (docs) => void (podSpecOf(docs).automountServiceAccountToken = true), 'automountServiceAccountToken: false'],
    ['no ephemeral-storage request', (docs) => void delete resourcesOf(docs).requests['ephemeral-storage'], 'ephemeral-storage request is undefined, expected 32Mi'],
    ['another ephemeral-storage request', (docs) => void (resourcesOf(docs).requests['ephemeral-storage'] = '1Gi'), 'ephemeral-storage request is 1Gi, expected 32Mi'],
    ['no ephemeral-storage limit', (docs) => void delete resourcesOf(docs).limits['ephemeral-storage'], 'ephemeral-storage limit is undefined, expected 128Mi'],
    ['another ephemeral-storage limit', (docs) => void (resourcesOf(docs).limits['ephemeral-storage'] = '1Gi'), 'ephemeral-storage limit is 1Gi, expected 128Mi'],
    ['a Service on another port', (docs) => void (docs[1].spec = { type: 'ClusterIP', selector: { app: 'stub-ai-provider' }, ports: [{ port: 80, targetPort: 80 }] }), 'does not map port 3002'],
    ['a Service that is not ClusterIP', (docs) => void (docs[1].spec = { type: 'NodePort', selector: { app: 'stub-ai-provider' }, ports: [{ port: 3002, targetPort: 3002 }] }), 'expected ClusterIP'],
    ['a Service that selects another app', (docs) => void (docs[1].spec = { type: 'ClusterIP', selector: { app: 'stub-id-ms' }, ports: [{ port: 3002, targetPort: 3002 }] }), 'would have no endpoints'],
    ['a pod template with another label', (docs) => void (docs[0].spec = { ...docs[0].spec, template: { ...docs[0].spec?.template, metadata: { labels: { app: 'other' } } } }), 'pod template is not labelled'],
    ['a Deployment selector for another app', (docs) => void (docs[0].spec = { ...docs[0].spec, selector: { matchLabels: { app: 'other' } } }), 'Deployment selector is not'],
    ['no Service', (docs) => void docs.pop(), 'no Service'],
    ['a code volume mounted without readOnly', (docs) => void (deploymentOf(docs).volumeMounts = [{ name: 'server-code', mountPath: '/app' }]), 'not mounted readOnly: true'],
    ['a code volume mounted readOnly: false', (docs) => void (deploymentOf(docs).volumeMounts = [{ name: 'server-code', mountPath: '/app', readOnly: false }]), 'not mounted readOnly: true'],
    ['a code volume the container does not mount', (docs) => void (deploymentOf(docs).volumeMounts = []), 'does not mount the stub-ai-provider-code volume'],
  ])('%s is reported', (_label, mutate, expected) => {
    const docs = GOOD();
    mutate(docs);
    expect(manifestProblems(docs, ID_MS()).join('\n')).toContain(expected);
  });
});

// ---------------------------------------------------------------------------------------
// ci.yml: the matrix entry and AI_STUB in both steps
// ---------------------------------------------------------------------------------------

interface MatrixEntry {
  name: string;
  tests: string;
}

interface WorkflowStep {
  id?: string;
  env?: Record<string, string>;
}

interface IntegrationJob {
  strategy: { 'max-parallel'?: number; matrix: { include: MatrixEntry[] } };
  steps: WorkflowStep[];
}

const WORKFLOW = yaml.load(readRepoFile('.github/workflows/ci.yml')) as { jobs: Record<string, IntegrationJob> };
const JOB = WORKFLOW.jobs['integration-test'];
const MATRIX = JOB.strategy.matrix.include;

const stepNamed = (id: string): WorkflowStep => {
  const step = JOB.steps.find((candidate) => candidate.id === id);
  if (!step) throw new Error(`step with id "${id}" not found in the integration-test job`);
  return step;
};

/**
 * What an AI_STUB env value evaluates to for a matrix entry. Understands exactly the form this change
 * uses, `${{ matrix.name == 'x' && 'true' || '' }}`, and a plain literal; anything else throws, so a new
 * expression shape fails loudly here instead of passing vacuously.
 */
function evaluateAiStubEnv(value: string | undefined, matrixName: string): string {
  if (value === undefined) return '';
  const wrapped = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(value);
  if (!wrapped) return value;
  const form = /^\s*matrix\.name\s*==\s*'([^']+)'\s*&&\s*'true'\s*\|\|\s*''\s*$/.exec(wrapped[1]);
  if (!form) throw new Error(`Unsupported AI_STUB expression: ${value}`);
  return matrixName === form[1] ? 'true' : '';
}

function aiStubEnvProblems(env: string | undefined, matrixNames: string[], label: string): string[] {
  const problems: string[] = [];
  for (const name of matrixNames) {
    const actual = evaluateAiStubEnv(env, name);
    const expected = name === 'ai-stub' ? 'true' : '';
    if (actual !== expected) problems.push(`${label}: AI_STUB is "${actual}" for the ${name} job, expected "${expected}"`);
  }
  return problems;
}

describe('ai-stub wiring: ci.yml', () => {
  test('the integration-test matrix has one `ai-stub` entry that runs `--batch ai-stub`', () => {
    const entries = MATRIX.filter((entry) => entry.name === 'ai-stub');
    expect(entries).toHaveLength(1);
    expect(entries[0].tests).toBe('--batch ai-stub');
  });

  test.each(['initial_run', 'rerun'])('the %s step sets AI_STUB to "true" for the ai-stub job and to nothing for every other job', (id) => {
    const env = stepNamed(id).env?.AI_STUB;
    expect(env).toBe("${{ matrix.name == 'ai-stub' && 'true' || '' }}");
    expect(aiStubEnvProblems(env, MATRIX.map((entry) => entry.name), id)).toEqual([]);
  });

  test.each(['initial_run', 'rerun'])('the %s step leaves SKIP_CNPG at its default for the ai-stub job (the example test makes no audit assertion)', (id) => {
    expect(String(stepNamed(id).env?.SKIP_CNPG ?? '')).not.toContain("'ai-stub'");
  });

  test('the matrix sets no max-parallel cap, so every entry can start at once (issue #578)', () => {
    // A cap applies to one run's matrix only, and a value below the number of entries would make some wait for others.
    // With no cap GitHub starts as many entries as the account's runner limit allows; a matrix is refused above 256 entries.
    expect(JOB.strategy['max-parallel']).toBeUndefined();
    expect(MATRIX.length).toBeLessThanOrEqual(256);
  });
});

describe('ai-stub wiring: the AI_STUB env check catches what it exists for (self-test)', () => {
  const NAMES = ['ai-stub', 'spec', 'intent-resolution-a'];
  const GOOD = "${{ matrix.name == 'ai-stub' && 'true' || '' }}";

  test('the intended expression is true for ai-stub only', () => {
    expect(aiStubEnvProblems(GOOD, NAMES, 'step')).toEqual([]);
    expect(evaluateAiStubEnv(GOOD, 'ai-stub')).toBe('true');
    expect(evaluateAiStubEnv(GOOD, 'spec')).toBe('');
  });

  test('a literal "true" (every job would use the stub) is reported for each other job', () => {
    expect(aiStubEnvProblems('true', NAMES, 'step')).toEqual([
      'step: AI_STUB is "true" for the spec job, expected ""',
      'step: AI_STUB is "true" for the intent-resolution-a job, expected ""',
    ]);
  });

  test('a missing value is reported for the ai-stub job', () => {
    expect(aiStubEnvProblems(undefined, NAMES, 'step')).toEqual(['step: AI_STUB is "" for the ai-stub job, expected "true"']);
  });

  test('an expression for another job name is reported on both sides', () => {
    expect(aiStubEnvProblems("${{ matrix.name == 'spec' && 'true' || '' }}", NAMES, 'step')).toEqual([
      'step: AI_STUB is "" for the ai-stub job, expected "true"',
      'step: AI_STUB is "true" for the spec job, expected ""',
    ]);
  });

  test('an unsupported expression throws instead of passing vacuously', () => {
    expect(() => evaluateAiStubEnv("${{ matrix.name != 'spec' && 'true' || '' }}", 'ai-stub')).toThrow(/Unsupported/);
    expect(() => evaluateAiStubEnv("${{ startsWith(matrix.name, 'ai') && 'true' || '' }}", 'ai-stub')).toThrow(/Unsupported/);
  });
});

// ---------------------------------------------------------------------------------------
// package.json
// ---------------------------------------------------------------------------------------

/** The command must set AI_STUB=true as an environment assignment BEFORE the runner, and run `--batch ai-stub`. */
function npmScriptProblems(command: string | undefined): string[] {
  if (command === undefined) return ['the script test:integration:batch:ai-stub is not defined'];
  const problems: string[] = [];
  const runner = command.search(/run-integration-tests\.sh/);
  const assignment = command.search(/(^|\s)AI_STUB=true(\s|$)/);
  if (runner === -1) problems.push('the script does not run run-integration-tests.sh');
  if (assignment === -1) problems.push('the script does not set AI_STUB=true');
  else if (runner !== -1 && assignment > runner) problems.push('AI_STUB=true comes after the runner, so it is an argument, not an environment assignment');
  if (!/run-integration-tests\.sh\s+--batch\s+ai-stub(\s|$)/.test(command)) problems.push('the script does not run the runner with `--batch ai-stub`');
  return problems;
}

describe('ai-stub wiring: package.json', () => {
  test('test:integration:batch:ai-stub sets AI_STUB=true and runs the runner with --batch ai-stub', () => {
    const scripts = (JSON.parse(readRepoFile('package.json')) as { scripts?: Record<string, string> }).scripts ?? {};
    expect(npmScriptProblems(scripts['test:integration:batch:ai-stub'])).toEqual([]);
  });
});

describe('ai-stub wiring: the npm script check catches what it exists for (self-test)', () => {
  const RUNNER_PATH = './tests/integration/infrastructure/run-integration-tests.sh';

  test.each([
    ['the usual form', `AI_STUB=true ${RUNNER_PATH} --batch ai-stub`],
    ['an env wrapper', `env AI_STUB=true ${RUNNER_PATH} --batch ai-stub`],
  ])('accepts %s', (_label, command) => {
    expect(npmScriptProblems(command)).toEqual([]);
  });

  test.each([
    ['no AI_STUB', `${RUNNER_PATH} --batch ai-stub`, 'does not set AI_STUB=true'],
    ['AI_STUB=false', `AI_STUB=false ${RUNNER_PATH} --batch ai-stub`, 'does not set AI_STUB=true'],
    ['AI_STUB after the runner', `${RUNNER_PATH} --batch ai-stub AI_STUB=true`, 'comes after the runner'],
    ['another batch', `AI_STUB=true ${RUNNER_PATH} --batch intent`, '--batch ai-stub'],
    ['a longer batch name', `AI_STUB=true ${RUNNER_PATH} --batch ai-stubs`, '--batch ai-stub'],
    ['no runner', 'AI_STUB=true npm test', 'does not run run-integration-tests.sh'],
  ])('reports %s', (_label, command, expected) => {
    expect(npmScriptProblems(command).join('\n')).toContain(expected);
  });

  test('a missing script is reported', () => {
    expect(npmScriptProblems(undefined)).toEqual(['the script test:integration:batch:ai-stub is not defined']);
  });
});
