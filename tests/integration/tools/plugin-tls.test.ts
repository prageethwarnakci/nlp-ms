/**
 * Integration Test: TLS between the agentic-tools plugin and its callers (GitHub #646, OpenSpec change add-plugin-tls,
 * design D9, D10 and the Migration Plan).
 *
 * The cluster starts in plaintext. The test switches TLS on with `helm upgrade`, with new tokens under new key names, uses
 * it, replaces the certificate and then the CA while a caller runs, and switches it off again. The steps depend on each
 * other and change the release, so they run in order and the file runs alone on its cluster (BATCH_PLUGIN_TLS, CI job
 * plugin-tls).
 *
 * The tokens of the install are never read into this process: pods take them by secretKeyRef and print statuses and hashes.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as yaml from 'js-yaml';
import { IntegrationTest } from '../helpers/test-base.js';
import { deleteAllKnowledge } from '../helpers/kb-delete-all.js';
import { waitForIngress } from '../helpers/ingress-wait.js';
import { kubectl, NAMESPACE, PLUGIN_DEPLOYMENT, releasePluginUrl, sleep, waitForJobOutcome, readJobLogs } from '../helpers/plugin-pod.js';
import { issueLeaf, makeCa, removeCerts, type TestCa, type TestLeaf } from '../../../packages/agentic-tools/tests/unit/_helpers/tls-certs.js';

const RELEASE = 'nlp-ms';
const SERVER_DEPLOYMENT = 'nlp-ms';
const DNS_NAME = `${PLUGIN_DEPLOYMENT}.${NAMESPACE}.svc.cluster.local`;
const TLS_SECRET = 'plugin-tls-646';
const CA_MAP = 'plugin-ca-646';
const BUNDLE_FILE = '/etc/nlp-ms-plugin-ca/ca.crt';
// The labels of a KB sync pod, which the plugin's NetworkPolicy admits.
const CALLER_LABELS = { 'app.kubernetes.io/name': 'nlp-ms', 'app.kubernetes.io/instance': RELEASE, 'app.kubernetes.io/component': 'kb-sync' };
const id = Date.now();
// Unique per run: on a reused cluster an earlier run's keys would otherwise be the "old" ones.
const NEW_KEYS = { server: `plugin-server-token-${id}`, worker: `plugin-worker-token-${id}` };
// Three texts with nothing in common: the knowledge base refuses a document too similar to one it holds.
const DOCUMENTS = {
  before: 'Nightly database backups are kept for thirty days, and restoring one needs the on-call operator.',
  after: 'A load balancer drains a web replica before removing it, so that open requests finish first.',
  off: 'Release images are signed in the registry, and admission refuses an unsigned one.',
};

interface EnvEntry {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef?: { name: string; key: string; optional?: boolean } };
}
interface Container {
  name: string;
  image: string;
  command?: string[];
  env: EnvEntry[];
  volumeMounts?: Array<{ name: string; mountPath: string }>;
}
interface Workload {
  metadata: { name: string };
  spec: { template: { spec: { containers: Container[]; volumes?: Array<{ name: string }> } } };
  status?: { conditions?: Array<{ type: string; status: string }> };
}
interface Pod {
  metadata: { name: string; deletionTimestamp?: string };
  status: { phase: string; containerStatuses?: Array<{ restartCount: number }> };
}

const serial = (leaf: TestLeaf): string => new X509Certificate(leaf.certPem).serialNumber.toUpperCase();
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const getJson = <T>(what: string): T => JSON.parse(kubectl(`get ${what} -n ${NAMESPACE} -o json`)) as T;
const apply = (object: object): string => kubectl(`apply -n ${NAMESPACE} -f -`, JSON.stringify(object));

function helm(args: string[]): string {
  return execFileSync('helm', [...args, '--namespace', NAMESPACE], {
    encoding: 'utf-8',
    env: { ...process.env, KUBECONFIG: process.env.KUBECONFIG || './kubeconfig-test.yaml' },
    timeout: 600_000,
    maxBuffer: 10 * 1024 * 1024,
  });
}

/** `helm upgrade --reuse-values` of the running release, then wait until both Deployments are rolled out and the ingress serves. */
async function upgrade(values: Record<string, string>): Promise<void> {
  helm(['upgrade', RELEASE, './charts', '--reuse-values', ...Object.entries(values).flatMap(([key, value]) => ['--set', `${key}=${value}`]), '--wait', '--timeout=420s']);
  for (const deployment of [PLUGIN_DEPLOYMENT, SERVER_DEPLOYMENT]) {
    kubectl(`rollout status deployment/${deployment} -n ${NAMESPACE} --timeout=300s`);
  }
  await waitForIngress();
}

const setCertificate = (leaf: TestLeaf, key = leaf.keyPem): string =>
  apply({ apiVersion: 'v1', kind: 'Secret', metadata: { name: TLS_SECRET }, type: 'kubernetes.io/tls', stringData: { 'tls.crt': leaf.certPem, 'tls.key': key } });

const setBundle = (...cas: TestCa[]): string =>
  apply({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: CA_MAP }, data: { 'ca.crt': cas.map((ca) => ca.certPem).join('') } });

/** Adds keys to a Secret without putting a value on a command line: kubectl cannot open the pipe Node gives it as stdin. */
function addKeys(secret: string, keys: Record<string, string>): void {
  mkdirSync('tmp', { recursive: true });
  const directory = mkdtempSync(join('tmp', 'tls-646-'));
  try {
    const patch = join(directory, 'patch.json');
    writeFileSync(patch, JSON.stringify({ stringData: keys }), { mode: 0o600 });
    kubectl(`patch secret ${secret} -n ${NAMESPACE} --type merge --patch-file=${patch}`);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** The one pod of a Deployment of the release that is running and not being deleted. */
function podOf(deployment: string): Pod {
  const selector = getJson<{ spec: { selector: { matchLabels: Record<string, string> } } }>(`deployment/${deployment}`).spec.selector.matchLabels;
  const labels = Object.entries(deployment === SERVER_DEPLOYMENT ? { ...selector, 'app.kubernetes.io/component': 'server' } : selector)
    .map(([key, value]) => `${key}=${value}`)
    .join(',');
  const pods = getJson<{ items: Pod[] }>(`pods -l ${labels}`).items.filter((pod) => !pod.metadata.deletionTimestamp && pod.status.phase === 'Running');
  expect(pods.map((pod) => pod.metadata.name), `the pod of ${deployment}`).toHaveLength(1);
  return pods[0];
}

const logsOf = (deployment: string): string => kubectl(`logs -n ${NAMESPACE} pod/${podOf(deployment).metadata.name}`);

/** A change of a pod's annotations makes its kubelet refresh the mounted Secrets and ConfigMaps now. */
const refreshMounts = (pod: string): string => kubectl(`annotate pod/${pod} -n ${NAMESPACE} tls-646/refresh=${Date.now()} --overwrite`);

async function waitUntil(what: string, holds: () => boolean, timeoutMs = 300_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (holds()) return;
    await sleep(3000);
  }
  throw new Error(`${what}: not after ${timeoutMs / 1000}s`);
}

const fileInPod = (pod: string): string => kubectl(`exec -n ${NAMESPACE} ${pod} -- cat ${BUNDLE_FILE}`);
// "complete" is also logged when nothing was discovered, so the count is part of the match.
const discovered = (): boolean => /Plugin discovery complete \{"discovered":1,|Plugin discovered in background/.test(logsOf(SERVER_DEPLOYMENT));

const bundleVolume = { name: 'plugin-ca', configMap: { name: CA_MAP } };
const bundleMount = { name: 'plugin-ca', mountPath: '/etc/nlp-ms-plugin-ca', readOnly: true };

/** A pod of the server's image that runs `script` with node. */
function nodePod(name: string, script: string, env: EnvEntry[], mountBundle: boolean): object {
  const image = getJson<Workload>(`deployment/${SERVER_DEPLOYMENT}`).spec.template.spec.containers[0].image;
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, labels: CALLER_LABELS },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      containers: [{ name: 'node', image, command: ['node', '-e', script], env, ...(mountBundle && { volumeMounts: [bundleMount] }) }],
      ...(mountBundle && { volumes: [bundleVolume] }),
    },
  };
}

const podPhase = (name: string): string => getJson<Pod>(`pod/${name}`).status.phase;

/** Waits for the pod to end and returns the JSON of the last line it printed. */
async function outputOf<T>(name: string): Promise<T> {
  await waitUntil(`pod ${name} ends`, () => ['Succeeded', 'Failed'].includes(podPhase(name)), 240_000);
  const logs = kubectl(`logs -n ${NAMESPACE} pod/${name}`).trim();
  expect({ phase: podPhase(name), logs }).toMatchObject({ phase: 'Succeeded' });
  return JSON.parse(logs.split('\n').pop() as string) as T;
}

// Every call is a `describe` on POST /execute. It prints statuses, error codes and the serial of the served certificate.
const PROBE = `
const fs = require('fs'), http = require('http'), https = require('https');
const url = new URL(process.env.PLUGIN_URL);
const ca = fs.readFileSync('${BUNDLE_FILE}', 'utf8');
const call = (transport, options, token) => new Promise((resolve) => {
  const body = JSON.stringify({ hook: 'describe' });
  const request = transport.request({ host: url.hostname, port: url.port, path: '/execute', method: 'POST', agent: false, timeout: 15000,
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), Authorization: 'Bearer ' + token }, ...options },
    (response) => {
      const peer = response.socket.getPeerCertificate && response.socket.getPeerCertificate();
      response.resume();
      resolve({ status: response.statusCode, ...(peer && { serial: peer.serialNumber.toUpperCase() }) });
    });
  request.on('timeout', () => request.destroy(new Error('timeout')));
  request.on('error', (error) => resolve({ error: error.code || error.message }));
  request.end(body);
});
(async () => console.log(JSON.stringify({
  newWorker: await call(https, { ca }, process.env.NEW_WORKER),
  oldWorker: await call(https, { ca }, process.env.OLD_WORKER),
  oldServer: await call(https, { ca }, process.env.OLD_SERVER),
  plaintext: await call(http, {}, process.env.NEW_WORKER),
  wrongCa: await call(https, { ca: process.env.WRONG_CA }, process.env.NEW_WORKER),
})))();
`;

// A caller that runs through the whole rotation, with the server's own client, and reads the bundle as it does.
const CALLER = `
const fs = require('fs');
const { PluginClient } = require('/usr/local/lib/node_modules/@prageethw/nlp-ms/dist/core/plugin-client.js');
const quiet = { debug() {}, info() {}, warn() {}, error() {}, fatal() {} };
const client = new PluginClient({ name: 'agentic-tools', url: process.env.PLUGIN_URL, caCertFile: '${BUNDLE_FILE}', tokenEnvVar: 'PLUGIN_TOKEN', timeout: 15000 }, quiet);
(async () => {
  let ok = 0;
  const failures = [];
  const end = Date.now() + 25 * 60 * 1000;
  while (!fs.existsSync('/tmp/stop') && Date.now() < end) {
    try {
      await client.describe();
      ok += 1;
    } catch (error) {
      failures.push(new Date().toISOString() + ' ' + error.message);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  console.log(JSON.stringify({ ok, failures: failures.slice(0, 20) }));
})();
`;

describe.sequential('plugin TLS: switch on, use, rotate, switch off (#646)', () => {
  const integrationTest = new IntegrationTest();
  const uris: string[] = [];
  const pods = [`tls-646-probe-${id}`, `tls-646-retry-${id}`, `tls-646-caller-${id}`, `tls-646-probe-leaf-${id}`];
  const reconcileJob = `tls-646-reconcile-${id}`;
  const newTokens = { server: randomBytes(32).toString('hex'), worker: randomBytes(32).toString('hex') };

  let ca: TestCa;
  let nextCa: TestCa;
  let leaf: TestLeaf;
  let replacedLeaf: TestLeaf;
  let nextLeaf: TestLeaf;
  let tokenSecret: string;
  let oldKeys: { server: string; worker: string };
  let oldIngest: Workload;

  const tokenEnv = (name: string, key: string): EnvEntry => ({ name, valueFrom: { secretKeyRef: { name: tokenSecret, key } } });

  /** Ingest one document through the REST API (the server runs it as a Job), and return that Job. */
  async function ingest(label: keyof typeof DOCUMENTS): Promise<Workload> {
    const uri = `https://github.com/test-org/plugin-tls/blob/main/docs/${label}-${id}.md`;
    uris.push(uri);
    const response = await integrationTest.httpClient.post('/api/v1/knowledge', { uri, content: DOCUMENTS[label] });
    expect(response, JSON.stringify(response)).toMatchObject({ success: true, data: { uri, chunksCreated: 1 } });
    const jobs = getJson<{ items: Workload[] }>('jobs -l component=knowledge-ingestion').items.filter((job) =>
      job.spec.template.spec.containers[0].env.some((entry) => entry.name === 'KNOWLEDGE_INGESTION_URI' && entry.value === uri)
    );
    expect(jobs.map((job) => job.metadata.name), `the ingest Job of ${uri}`).toHaveLength(1);
    return jobs[0];
  }

  const envOf = (job: Workload, name: string): EnvEntry | undefined => job.spec.template.spec.containers[0].env.find((entry) => entry.name === name);
  const pluginEntry = (job: Workload) => (JSON.parse(envOf(job, 'NLP_MS_PLUGINS_CONFIG')?.value ?? '[]') as Array<{ url: string; caCertFile?: string }>)[0];

  beforeAll(async () => {
    await deleteAllKnowledge(integrationTest.httpClient);
    ca = makeCa('plugin-tls-ca-one');
    nextCa = makeCa('plugin-tls-ca-two');
    leaf = issueLeaf(ca, { names: `DNS:${DNS_NAME}` });
    replacedLeaf = issueLeaf(ca, { names: `DNS:${DNS_NAME}` });
    nextLeaf = issueLeaf(nextCa, { names: `DNS:${DNS_NAME}` });

    const pluginEnv = getJson<Workload>(`deployment/${PLUGIN_DEPLOYMENT}`).spec.template.spec.containers[0].env;
    const reference = (name: string) => pluginEnv.find((entry) => entry.name === name)?.valueFrom?.secretKeyRef;
    tokenSecret = reference('AGENTIC_TOOLS_SERVER_TOKEN')?.name as string;
    oldKeys = { server: reference('AGENTIC_TOOLS_SERVER_TOKEN')?.key as string, worker: reference('AGENTIC_TOOLS_WORKER_TOKEN')?.key as string };
    expect(releasePluginUrl(), 'the cluster starts in plaintext').toMatch(/^http:\/\//);
  }, 120_000);

  afterAll(async () => {
    kubectl(`delete pod ${pods.join(' ')} -n ${NAMESPACE} --ignore-not-found --wait=false`);
    kubectl(`delete job ${reconcileJob} -n ${NAMESPACE} --ignore-not-found --wait=false`);
    for (const uri of uris) await integrationTest.httpClient.delete(`/api/v1/knowledge?uri=${encodeURIComponent(uri)}`);
    removeCerts();
  }, 180_000);

  test('switching on as the Migration Plan says: new tokens under new key names, one upgrade', async () => {
    oldIngest = await ingest('before');
    expect(envOf(oldIngest, 'PLUGIN_AUTH_AGENTIC_TOOLS')?.valueFrom?.secretKeyRef).toMatchObject({ name: tokenSecret, key: oldKeys.worker });

    setCertificate(leaf);
    setBundle(ca);
    // The operator owns the token Secret: the new keys are added and the old ones stay.
    addKeys(tokenSecret, { [NEW_KEYS.server]: newTokens.server, [NEW_KEYS.worker]: newTokens.worker });
    await upgrade({
      'plugins.agentic-tools.tls.enabled': 'true',
      'plugins.agentic-tools.tls.secretName': TLS_SECRET,
      'plugins.agentic-tools.tls.caBundle.configMapName': CA_MAP,
      'secrets.pluginServerToken.keyName': NEW_KEYS.server,
      'secrets.pluginWorkerToken.keyName': NEW_KEYS.worker,
    });

    expect(releasePluginUrl()).toBe(`https://${DNS_NAME}:8080`);
    await waitUntil('the server discovers the plugin over TLS', discovered);

    const referenced: string[] = [];
    const walk = (node: unknown): void => {
      if (typeof node !== 'object' || node === null) return;
      const ref = (node as { secretKeyRef?: { name: string; key: string } }).secretKeyRef;
      if (ref?.name === tokenSecret) referenced.push(ref.key);
      Object.values(node).forEach(walk);
    };
    yaml.loadAll(helm(['get', 'manifest', RELEASE])).forEach(walk);
    expect(referenced).toEqual(expect.arrayContaining([NEW_KEYS.server, NEW_KEYS.worker]));
    expect(referenced.filter((key) => key === oldKeys.server || key === oldKeys.worker)).toEqual([]);
  }, 900_000);

  test('the new token works over TLS only; the old tokens, plaintext and another CA are refused', async () => {
    apply(
      nodePod(
        pods[0],
        PROBE,
        [
          { name: 'PLUGIN_URL', value: releasePluginUrl() },
          tokenEnv('NEW_WORKER', NEW_KEYS.worker),
          tokenEnv('OLD_WORKER', oldKeys.worker),
          tokenEnv('OLD_SERVER', oldKeys.server),
          { name: 'WRONG_CA', value: nextCa.certPem },
        ],
        true
      )
    );

    const result = await outputOf<Record<string, { status?: number; serial?: string; error?: string }>>(pods[0]);

    expect(result).toMatchObject({
      newWorker: { status: 200, serial: serial(leaf) },
      oldWorker: { status: 401 },
      oldServer: { status: 401 },
      plaintext: { error: expect.any(String) },
      wrongCa: { error: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' },
    });
  }, 300_000);

  test('an ingest Job from before the switch, run again after it, holds no new token', async () => {
    const container = oldIngest.spec.template.spec.containers[0];
    const report = `
      const hash = require('crypto').createHash('sha256').update(process.env.PLUGIN_AUTH_AGENTIC_TOOLS || '').digest('hex');
      console.log(JSON.stringify({ hash, url: JSON.parse(process.env.NLP_MS_PLUGINS_CONFIG)[0].url }));
    `;
    apply(nodePod(pods[1], report, container.env, false));

    const seen = await outputOf<{ hash: string; url: string }>(pods[1]);

    expect(seen.url).toMatch(/^http:\/\//);
    expect([sha256(newTokens.server), sha256(newTokens.worker), sha256('')]).not.toContain(seen.hash);
  }, 300_000);

  test('an ingest Job passes the admission policy and uses the bundle; a KB reconcile run completes', async () => {
    expect(kubectl('get validatingadmissionpolicy -o name')).toContain('ingest-job-shape');

    const job = await ingest('after');
    expect(pluginEntry(job)).toMatchObject({ url: `https://${DNS_NAME}:8080`, caCertFile: BUNDLE_FILE });
    expect(job.spec.template.spec.volumes).toContainEqual({ name: 'plugin-ca', configMap: { name: CA_MAP, defaultMode: 420, items: [{ key: 'ca.crt', path: 'ca.crt' }] } });

    kubectl(`create job ${reconcileJob} --from=cronjob/nlp-ms-kb-reconcile -n ${NAMESPACE}`);
    const outcome = await waitForJobOutcome(reconcileJob, 180_000);
    const logs = readJobLogs(reconcileJob);
    expect({ outcome, completed: logs.includes('Knowledge cutover reconcile complete') }, logs).toEqual({ outcome: 'Complete', completed: true });
  }, 600_000);

  test('a replaced certificate is served without a restart', async () => {
    const before = podOf(PLUGIN_DEPLOYMENT);

    setCertificate(replacedLeaf);
    refreshMounts(before.metadata.name);
    await waitUntil('the plugin loads the new certificate', () => logsOf(PLUGIN_DEPLOYMENT).includes(serial(replacedLeaf)));

    const after = podOf(PLUGIN_DEPLOYMENT);
    expect({ name: after.metadata.name, restarts: after.status.containerStatuses?.[0].restartCount }).toEqual({ name: before.metadata.name, restarts: 0 });
    apply(nodePod(pods[3], PROBE, [{ name: 'PLUGIN_URL', value: releasePluginUrl() }, tokenEnv('NEW_WORKER', NEW_KEYS.worker), { name: 'WRONG_CA', value: nextCa.certPem }], true));
    expect(await outputOf(pods[3])).toMatchObject({ newWorker: { status: 200, serial: serial(replacedLeaf) } });
  }, 600_000);

  test('a CA rotation in the documented order fails no call, a rejected pair in the middle included', async () => {
    const caller = pods[2];
    apply(nodePod(caller, CALLER, [{ name: 'PLUGIN_URL', value: releasePluginUrl() }, tokenEnv('PLUGIN_TOKEN', NEW_KEYS.worker)], true));
    await waitUntil('the caller pod runs', () => podPhase(caller) === 'Running', 120_000);
    const plugin = podOf(PLUGIN_DEPLOYMENT).metadata.name;
    const server = podOf(SERVER_DEPLOYMENT).metadata.name;

    // 1 and 2: both CAs in the bundle, and every running caller holds both.
    setBundle(ca, nextCa);
    for (const pod of [caller, server]) {
      refreshMounts(pod);
      await waitUntil(`${pod} holds both CAs`, () => fileInPod(pod).includes(nextCa.certPem.trim()));
    }

    // A pair the plugin rejects (the key of another certificate): the old one stays.
    setCertificate(nextLeaf, replacedLeaf.keyPem);
    refreshMounts(plugin);
    await waitUntil('the plugin rejects the pair', () => logsOf(PLUGIN_DEPLOYMENT).includes('plugin_tls_reload_failed'));
    await sleep(5000);

    // 3 and 4: the leaf of the new CA, confirmed as served.
    setCertificate(nextLeaf);
    refreshMounts(plugin);
    await waitUntil('the plugin serves the new CA\'s leaf', () => logsOf(PLUGIN_DEPLOYMENT).includes(serial(nextLeaf)));

    // 5: the old CA removed; calls go on succeeding.
    setBundle(nextCa);
    refreshMounts(caller);
    await waitUntil('the caller holds the new CA alone', () => !fileInPod(caller).includes(ca.certPem.trim()));
    await sleep(10_000);
    kubectl(`exec -n ${NAMESPACE} ${caller} -- touch /tmp/stop`);

    const result = await outputOf<{ ok: number; failures: string[] }>(caller);
    expect(result.failures).toEqual([]);
    expect(result.ok).toBeGreaterThan(15);
  }, 1_500_000);

  test('switching off again: the callers use HTTP', async () => {
    await upgrade({ 'plugins.agentic-tools.tls.enabled': 'false' });

    expect(releasePluginUrl()).toMatch(/^http:\/\//);
    await waitUntil('the server discovers the plugin over HTTP', discovered);
    const job = await ingest('off');
    expect(pluginEntry(job).url).toMatch(/^http:\/\//);
    expect(pluginEntry(job)).not.toHaveProperty('caCertFile');
  }, 900_000);
});
