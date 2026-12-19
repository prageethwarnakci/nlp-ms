/**
 * Integration Test: a server with no token refuses every request, unless authentication is switched off (GitHub #806,
 * OpenSpec change require-server-authentication).
 *
 * One release of the chart in a namespace of its own, running the image of the release the test cluster runs, walked through
 * the three states: no token in the Secret, `auth.enabled=false`, and a token (with the switch
 * forced on through extraEnv, which the token beats). Requests are made inside the server pod, against what the pod was
 * really given. A configured token on the cluster's own release is covered by tools/auth-rejection.test.ts.
 * Every credential here is made up.
 */

import { execFileSync } from 'child_process';
import * as yaml from 'js-yaml';
import { afterAll, describe, expect, test } from 'vitest';

const KUBECONFIG = process.env.KUBECONFIG as string;
/** The namespace and the name of the release the test cluster runs. */
const DEPLOYED = 'nlp-ms';
const RELEASE = `sa-${process.pid}-${Date.now().toString(36)}`;
const TOKEN = 'made-up-806-token';
/** A Secret the chart owns, so the no-token release is one whose Secret exists and holds no `auth-token`. */
const AI_KEY = { aiProviderKey: 'made-up-806-ai-key' };
const TIMEOUT_MS = 420_000;

interface EnvVar {
  name: string;
  value?: string;
}

interface Container {
  image: string;
  imagePullPolicy?: string;
  env: EnvVar[];
}

function sh(command: 'kubectl' | 'helm', args: string[], input?: string): string {
  return execFileSync(command, [`--kubeconfig=${KUBECONFIG}`, ...args], { encoding: 'utf-8', input, stdio: ['pipe', 'pipe', 'pipe'], timeout: 180_000 });
}

const inNamespace = (command: 'kubectl' | 'helm', args: string[], input?: string): string => sh(command, ['--namespace', RELEASE, ...args], input);

/** `helm upgrade --install` of the chart with a release that needs no database, vector store or plugin, plus `values`. */
function apply(values: Record<string, unknown>): void {
  const deployed = (JSON.parse(sh('kubectl', ['--namespace', DEPLOYED, 'get', 'deployment', DEPLOYED, '-o', 'json'])) as {
    spec: { template: { spec: { containers: Container[] } } };
  }).spec.template.spec.containers[0];
  const colon = deployed.image.lastIndexOf(':');
  const base = {
    image: { repository: deployed.image.slice(0, colon), tag: deployed.image.slice(colon + 1), pullPolicy: deployed.imagePullPolicy },
    resources: { requests: { cpu: '20m', memory: '256Mi' } },
    postgres: { enabled: false },
    cache: { enabled: false, external: { url: 'redis://redis.example.invalid:6379' } },
    qdrant: { enabled: false, external: { url: 'http://qdrant.example.invalid:6333' } },
    knowledgeReconcile: { enabled: false },
    plugins: { 'agentic-tools': { enabled: false } },
    secrets: AI_KEY,
  };
  inNamespace('helm', ['upgrade', '--install', RELEASE, './charts', '--create-namespace', '-f', '-'], yaml.dump({ ...base, ...values }));
  inNamespace('kubectl', ['rollout', 'status', `deployment/${RELEASE}-nlp-ms`, '--timeout=150s']);
}

/** The server pod of the last rollout: its name and its container. */
function serverPod(): { name: string; container: Container } {
  const selector = `app.kubernetes.io/instance=${RELEASE},app.kubernetes.io/component=server`;
  const { items } = JSON.parse(inNamespace('kubectl', ['get', 'pods', '-l', selector, '-o', 'json'])) as {
    items: { metadata: { name: string; deletionTimestamp?: string }; spec: { containers: Container[] } }[];
  };
  const [pod] = items.filter((item) => !item.metadata.deletionTimestamp);
  return { name: pod.metadata.name, container: pod.spec.containers[0] };
}

/** The script that runs in the pod: every request in turn, answered as its status and error code. */
const REQUESTER = `
(async () => {
  const answers = {};
  for (const [name, request] of Object.entries(JSON.parse(process.argv[1]))) {
    const response = await fetch('http://127.0.0.1:3456' + request.path, { ...request, signal: AbortSignal.timeout(30000) });
    const text = await response.text();
    let code;
    try { code = JSON.parse(text).error?.code; } catch {}
    answers[name] = code ? response.status + ' ' + code : String(response.status);
  }
  console.log(JSON.stringify(answers));
})();
`;

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'server-auth-default', version: '1.0.0' } },
};

/** What the server answers inside `pod`, without a credential unless `headers` gives one. */
function answers(pod: string, headers: Record<string, string> = {}): Record<string, string> {
  const requests = {
    healthz: { path: '/healthz' },
    openapi: { path: '/api/v1/openapi' },
    rest: { path: '/api/v1/tools', headers },
    mcp: { path: '/mcp', method: 'POST', headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(INITIALIZE) },
    proxyWrite: { path: '/intentManagement/v5/intent/int-1', method: 'DELETE', headers },
  };
  const output = inNamespace('kubectl', ['exec', pod, '--', 'node', '-e', REQUESTER, JSON.stringify(requests)]);
  return JSON.parse(output) as Record<string, string>;
}

const authEnv = (container: Container): string[] => container.env.map((entry) => entry.name).filter((name) => name.startsWith('NLP_MS_AUTH_'));
const logs = (pod: string): string => inNamespace('kubectl', ['logs', pod]);
const notes = (): string => inNamespace('helm', ['get', 'notes', RELEASE]);

const PUBLIC = { healthz: '200', openapi: '200' };
const REFUSED = { rest: '401 UNAUTHORIZED', mcp: '401 UNAUTHORIZED', proxyWrite: '401 UNAUTHORIZED' };
/** Past authentication: the proxy's own gate still refuses a write (GitHub #805). */
const SERVED = { rest: '200', mcp: '200', proxyWrite: '403 PROXY_WRITES_DISABLED' };

describe.concurrent('a server with no token is closed unless authentication is switched off (#806)', () => {
  afterAll(() => {
    try {
      inNamespace('helm', ['uninstall', RELEASE, '--ignore-not-found']);
    } finally {
      sh('kubectl', ['delete', 'namespace', RELEASE, '--ignore-not-found', '--wait=false']);
    }
  });

  test('no token refuses, auth.enabled=false serves, and a token is required whatever the switch says', () => {
    // No token: the Secret holds no auth-token, as when the key is forgotten. The pod is Ready all the same.
    apply({});
    const closed = serverPod();
    expect(authEnv(closed.container)).toEqual(['NLP_MS_AUTH_TOKEN']);
    expect(answers(closed.name)).toEqual({ ...PUBLIC, ...REFUSED });
    expect(answers(closed.name, { Authorization: `Bearer ${TOKEN}` })).toEqual({ ...PUBLIC, ...REFUSED });
    expect(logs(closed.name)).toContain('NLP_MS_AUTH_TOKEN is not set: every request that needs authentication is refused');
    expect(notes()).toContain('refuses every request that needs authentication');

    apply({ auth: { enabled: false } });
    const open = serverPod();
    expect(authEnv(open.container)).toEqual(['NLP_MS_AUTH_DISABLED']);
    expect(answers(open.name)).toEqual({ ...PUBLIC, ...SERVED });
    expect(logs(open.name)).toContain('AUTHENTICATION IS DISABLED (NLP_MS_AUTH_DISABLED=true)');
    expect(notes()).toContain('THE SERVER RUNS WITHOUT AUTHENTICATION (auth.enabled is false)');

    apply({ secrets: { ...AI_KEY, auth: { token: TOKEN } }, extraEnv: [{ name: 'NLP_MS_AUTH_DISABLED', value: 'true' }] });
    const tokened = serverPod();
    expect(authEnv(tokened.container).sort()).toEqual(['NLP_MS_AUTH_DISABLED', 'NLP_MS_AUTH_TOKEN']);
    expect(answers(tokened.name)).toEqual({ ...PUBLIC, ...REFUSED });
    expect(answers(tokened.name, { Authorization: `Bearer ${TOKEN}` })).toEqual({ ...PUBLIC, ...SERVED });
    expect(logs(tokened.name)).toContain('NLP_MS_AUTH_DISABLED=true is ignored');
  }, TIMEOUT_MS);
});
