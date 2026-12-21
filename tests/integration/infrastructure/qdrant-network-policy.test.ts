/**
 * Who can connect to the chart's Qdrant, on a real cluster (GitHub #725; OpenSpec change restrict-qdrant-ingress).
 *
 * The chart's Qdrant takes no API key, so before the NetworkPolicy any pod in any namespace could read and delete the
 * knowledge base on 6333 and, with no credential even under an API key, on the internal gRPC port 6335. This installs a
 * release of its own (Qdrant and the policy only, in a namespace of its own) and connects from throwaway pods:
 *   - a pod with the agentic-tools plugin's labels reaches the REST port and no other;
 *   - a pod with the Qdrant pods' labels (a replica, or the subchart's `helm test` Pod) reaches every port;
 *   - any other pod of the namespace, and any pod of another namespace whatever its labels, reaches none.
 * A refused connection proves nothing from a pod whose own network is not up, so every probe pod first reaches a control pod
 * that no policy selects, and a port counts as blocked only after several attempts in a row have failed.
 * What the policy holds is in tests/unit/helm/qdrant-networkpolicy.test.ts. Unlike plugin-auth.test.ts, which accepts a 401
 * or a blocked connection, the policy is the only thing that can refuse here, so the cluster's network plugin has to
 * enforce it, as kindnetd of the test cluster does.
 */

import { execFileSync } from 'child_process';
import * as yaml from 'js-yaml';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { connectCommand, portProbeScript, type Reach } from '../helpers/port-probe.js';

const KUBECONFIG = process.env.KUBECONFIG as string;
const CHART = './charts';
const IMAGE = 'qdrant/qdrant:v1.15.5';
const RUN = `${process.pid}-${Date.now().toString(36)}`;
const RELEASE = `qnp-${RUN}`;
const OTHER_NAMESPACE = `${RELEASE}-other`;
const HOST = `${RELEASE}-qdrant.${RELEASE}.svc.cluster.local`;
const CONTROL = 'netpol-control';
const CONTROL_HOST = `${CONTROL}.${RELEASE}.svc.cluster.local`;
const TIMEOUT_MS = 600_000;

const PLUGIN_LABELS = { 'app.kubernetes.io/name': 'agentic-tools', 'app.kubernetes.io/instance': RELEASE };
const QDRANT_LABELS = { app: 'qdrant', 'app.kubernetes.io/name': 'qdrant', 'app.kubernetes.io/instance': RELEASE };

interface Ports {
  '6333': Reach;
  '6334': Reach;
  '6335': Reach;
}

function sh(command: string, args: string[], input?: string, timeout = 120_000): string {
  return execFileSync(command, [`--kubeconfig=${KUBECONFIG}`, ...args], { encoding: 'utf-8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout });
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The pod's script. First reach the control pod, which no policy selects: DNS, routing and pod-to-pod traffic then work from
 * this pod. Then each port, as port-probe.ts judges it. `GET /collections` shows that an open REST port is Qdrant answering.
 */
function probeScript(expected: Ports): string {
  const control = `
control=blocked
for attempt in $(seq 1 30); do
  if ${connectCommand(CONTROL_HOST, '6333')}; then control=open; break; fi
  sleep 1
done
echo "control $control"`;
  const probes = (Object.keys(expected) as (keyof Ports)[]).map((port) => portProbeScript(HOST, port, expected[port])).join('');
  const http =
    expected['6333'] === 'open'
      ? `
exec 3<>/dev/tcp/${HOST}/6333 && printf 'GET /collections HTTP/1.0\\r\\nHost: qdrant\\r\\n\\r\\n' >&3 && head -n 1 <&3`
      : '';
  return `${control}${probes}${http}`;
}

/** Run a throwaway pod with these labels and return what it could reach, and the HTTP status line if it asked for one. */
async function probe(
  namespace: string,
  name: string,
  labels: Record<string, string>,
  expected: Ports
): Promise<{ control?: string; ports: Ports; http?: string }> {
  const pod = {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, namespace, labels },
    spec: {
      restartPolicy: 'Never',
      automountServiceAccountToken: false,
      containers: [{ name: 'probe', image: IMAGE, imagePullPolicy: 'IfNotPresent', command: ['bash', '-c', probeScript(expected)] }],
    },
  };
  sh('kubectl', ['apply', '-n', namespace, '-f', '-'], JSON.stringify(pod));
  let phase = '';
  for (const end = Date.now() + 300_000; Date.now() < end; await sleep(3000)) {
    phase = sh('kubectl', ['get', 'pod', name, '-n', namespace, '-o', 'jsonpath={.status.phase}']).trim();
    if (phase === 'Succeeded' || phase === 'Failed') break;
  }
  const logs = sh('kubectl', ['logs', name, '-n', namespace]);
  const ports = Object.fromEntries([...logs.matchAll(/^port (\d+) (open|blocked|unstable)$/gm)].map((m) => [m[1], m[2]])) as unknown as Ports;
  return { control: logs.match(/^control (open|blocked)$/m)?.[1], ports, http: logs.match(/^HTTP\/1\.\d \d{3}/m)?.[0] };
}

const ALL_BLOCKED: Ports = { '6333': 'blocked', '6334': 'blocked', '6335': 'blocked' };

describe.concurrent('who can connect to the chart\'s Qdrant (#725)', () => {
  beforeAll(() => {
    const values = {
      replicaCount: 0,
      postgres: { enabled: false },
      cache: { enabled: false },
      knowledgeReconcile: { enabled: false },
      serviceAccount: { jobAdmissionPolicy: { enabled: false } },
      plugins: { 'agentic-tools': { enabled: false } },
      qdrant: { persistence: { size: '1Gi' } },
    };
    sh('helm', ['upgrade', '--install', RELEASE, CHART, '--namespace', RELEASE, '--create-namespace', '-f', '-'], yaml.dump(values));
    sh('kubectl', ['create', 'namespace', OTHER_NAMESPACE]);
    sh('kubectl', ['rollout', 'status', `statefulset/${RELEASE}-qdrant`, '-n', RELEASE, '--timeout=480s'], undefined, 500_000);
    // The control: a second Qdrant that the policy does not select (other labels), behind a Service of its own.
    const control = {
      apiVersion: 'v1',
      kind: 'List',
      items: [
        {
          apiVersion: 'v1',
          kind: 'Pod',
          metadata: { name: CONTROL, namespace: RELEASE, labels: { app: CONTROL } },
          spec: { automountServiceAccountToken: false, containers: [{ name: 'qdrant', image: IMAGE, imagePullPolicy: 'IfNotPresent' }] },
        },
        {
          apiVersion: 'v1',
          kind: 'Service',
          metadata: { name: CONTROL, namespace: RELEASE },
          spec: { selector: { app: CONTROL }, ports: [{ port: 6333 }] },
        },
      ],
    };
    sh('kubectl', ['apply', '-f', '-'], JSON.stringify(control));
    sh('kubectl', ['wait', '--for=condition=Ready', `pod/${CONTROL}`, '-n', RELEASE, '--timeout=300s'], undefined, 320_000);
  }, TIMEOUT_MS);

  afterAll(() => {
    try {
      sh('helm', ['uninstall', RELEASE, '--namespace', RELEASE, '--ignore-not-found']);
    } finally {
      sh('kubectl', ['delete', 'namespace', RELEASE, OTHER_NAMESPACE, '--ignore-not-found', '--wait=false']);
    }
  }, TIMEOUT_MS);

  test('a pod with the plugin\'s labels reaches the REST port and no other', async () => {
    const expected: Ports = { '6333': 'open', '6334': 'blocked', '6335': 'blocked' };

    const got = await probe(RELEASE, 'as-plugin', PLUGIN_LABELS, expected);

    expect(got).toMatchObject({ control: 'open', ports: expected, http: expect.stringMatching(/^HTTP\/1\.\d 200$/) });
  }, TIMEOUT_MS);

  test('a pod with the Qdrant pods\' labels, as a replica or the helm test Pod has, reaches every port', async () => {
    const expected: Ports = { '6333': 'open', '6334': 'open', '6335': 'open' };

    const got = await probe(RELEASE, 'as-qdrant', QDRANT_LABELS, expected);

    expect(got).toMatchObject({ control: 'open', ports: expected });
  }, TIMEOUT_MS);

  test('a pod of the namespace without those labels reaches no port', async () => {
    const got = await probe(RELEASE, 'unlisted', { app: 'unlisted' }, ALL_BLOCKED);

    expect(got).toMatchObject({ control: 'open', ports: ALL_BLOCKED });
  }, TIMEOUT_MS);

  test('a pod of another namespace reaches no port, even with the labels of the plugin and of Qdrant', async () => {
    const [asPlugin, asQdrant] = await Promise.all([
      probe(OTHER_NAMESPACE, 'as-plugin', PLUGIN_LABELS, ALL_BLOCKED),
      probe(OTHER_NAMESPACE, 'as-qdrant', QDRANT_LABELS, ALL_BLOCKED),
    ]);

    const isolated = { control: 'open', ports: ALL_BLOCKED };
    expect({ asPlugin, asQdrant }).toMatchObject({ asPlugin: isolated, asQdrant: isolated });
  }, TIMEOUT_MS);
});
