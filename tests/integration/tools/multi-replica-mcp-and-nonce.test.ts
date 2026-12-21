/**
 * Integration Test: two server replicas serve one MCP session, share one spent-nonce store and both write the audit trail
 *
 * Spec: openspec/changes/archive/2026-12-08-lift-single-replica-guard (capability server-horizontal-scaling, requirements "Request ids are unique
 *       across server processes", "A follow-up MCP request is served by any replica when the fallback is on" and "The chart
 *       renders more than one server replica only when Postgres is configured"; design D2, D3, D5, D6), GitHub issue #406
 *
 * Before this change the chart refused `replicaCount` above 1, so a deployment could not have a second server pod. With the
 * guard lifted for a deployment with Postgres, this file runs two pods against the cluster's CNPG Postgres and shows:
 *   1. `helm upgrade --reuse-values --set replicaCount=2` (NOT `kubectl scale`, which would skip the chart's guard) rolls out
 *      two ready pods, and a session initialized on the single pod before the rollout still answers after it.
 *   2. One MCP session, initialized on pod A, is followed on pod B and on pod A alternately (`notifications/initialized`,
 *      `tools/list`, `tools/call`) and then through the ingress; the pods' own logs show that BOTH served tool calls, and the
 *      fallback response carries no new `Mcp-Session-Id`. Pods are addressed one by one with `kubectl port-forward`.
 *   3. A confirmation token spent on one pod is spent on the other (the shared Postgres spent-nonce store of #350): one real
 *      dispatch on A, the stub IC-MS holds one create; the replay on B is TOKEN_ALREADY_USED and the stub still holds one; the
 *      same token posted on A and on B at once gives one success, one TOKEN_ALREADY_USED and one create.
 *   4. Audit persistence across replicas, mandatory and in two parts (design D5, review CR-005 and CR-008). The minting
 *      millisecond cannot be controlled across two pods, and a unique index plus distinct ids does not show that both writes
 *      were attempted and succeeded, because the audit write fails open. So (a) two ids are minted with `generateRequestId`
 *      under one frozen clock by two simulated processes (fresh module instances), each is persisted through the real audit
 *      repository (`auditResolution`) to the cluster's Postgres, and both rows are read back; and (b) a resolve is served by
 *      each pod at the same time, and both resolutions are read back under two request ids from either pod.
 *   5. With `replicaCount` back at 1 an unknown session id is 404 again (the fallback flag left the render) and a fresh
 *      `initialize` works.
 *
 * Why it runs alone, in order. It changes the replica count of the nlp-ms Deployment and rolls its pods, which would cut any
 * other file's requests, so it has its own batch (BATCH_MULTI_REPLICA, one worker) and its own CI job
 * (multi-replica-mcp-and-nonce, CNPG on). Its tests build on one another (the rollout, then the session, then the token), so
 * the describe is NOT concurrent: vitest runs the tests of a plain describe one after the other, in the order written.
 *
 * The release ends as it was found. beforeAll records it (its revision and `helm get values --all`); the last test and, whatever
 * happens, afterAll put it back: one replica, no fallback flag, the recorded values, which the last test compares.
 *
 * Why the server's CPU request is lowered first. `helm upgrade --set replicaCount=2` changes the replica count and the pod template (the
 * flag) in one revision. The Deployment controller scales the OLD ReplicaSet to 2 at once and its rolling update (maxSurge 25%,
 * maxUnavailable 25%) adds one pod of the NEW one, so THREE server pods are scheduled together although two remain (measured: three
 * live server pods for about 60 s). At the chart's 200m CPU each, that is 400m on top of the one-replica baseline, and the 2-CPU CI
 * runner's kind node has 300m left there (2000m allocatable, 950m kube-system, 100m ingress, 650m the stack): the new pod stayed Pending
 * ("0/1 nodes are available: 1 Insufficient cpu") until helm's 420 s timeout (CI run 47620174868). So beforeAll lowers
 * `resources.requests.cpu` to 50m with a helm upgrade of its own, before any session exists (it restarts the pod); the 1-to-2 peak is then
 * 3 x 50m and leaves 350m free on a 2000m node (measured with a ballast pod that emulates one). The rollouts that lower and restore the
 * request peak at 250m free. Only the request changes: the limit and the memory request are the chart's.
 *
 * Why a failed upgrade is undone with `helm rollback`, not `helm upgrade`. An upgrade that fails (its `--wait` times out) leaves its
 * manifest applied: the Deployment keeps replicas 2 and the flag. Helm merges a later upgrade against the last DEPLOYED revision, which has
 * no flag, so `helm upgrade --set replicaCount=1` brings the replica count back and leaves the flag (the CI run's end state), and a
 * rollback after that leaves it too. A rollback that is the first helm command after the failure does remove it, and `helm rollback --force`
 * removes it at any later time. restoreBaseline rolls back, and forces it only when the flag is still there.
 *
 * What the token assertions prove. Pod B refusing a token that pod A spent, and the stub IC-MS counting exactly one create,
 * need the two pods to share one store. These assertions FAIL when the pods have independent stores: pod B would accept the
 * replay and the stub IC-MS would show a second create. The cluster cannot be made to run two pods without Postgres in this
 * batch (the chart's guard refuses it), so that is confirmed by reading the assertions, not by running them.
 *
 * What the store-mode assertions prove (#421, OpenSpec change make-spent-nonce-store-mode-explicit, task 4.2). The chart names the
 * store: both pods run with SPENT_NONCE_STORE=postgres (one variable read from each server process, by name), so the token tests
 * below run under the explicit mode and not only the one derived from POSTGRES_HOST. A throwaway node process in a pod, its own
 * POSTGRES_HOST blanked, then shows what a deployment that lost the host would do: the choice stays postgres (it does not fall
 * back to memory) and a spend is refused with the config error. The server process, its pool and the shared deployment are not
 * touched, and the throwaway process never reaches the database.
 *
 * What the resolve assertions need. A resolve writes its audit row whether or not it resolves (handleResolveIntentTool audits
 * the result and the error alike), so part 4b asserts rows and request ids, never the AI's answer. It uses the cluster's own AI
 * provider, like audit-trail-e2e.test.ts, and no knowledge base: an intent the service cannot resolve still leaves its row.
 */

import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import * as http from 'http';
import * as net from 'net';
import { randomUUID } from 'crypto';
import { isDeepStrictEqual } from 'util';
import { Pool } from 'pg';
import { IntegrationTest } from '../helpers/test-base.js';
import { HttpRestApiClient, INGRESS_MCP_BASE_URL } from '../helpers/http-client.js';
import type { ResolutionAuditData } from '../../../src/db/audit-types.js';
import { AUDIT_RESOLUTIONS_URL, DISPATCH_URL, NLP_URL } from './helpers/intent-resolution-shared.js';
import { withSignedVerdict } from './helpers/signed-dispatch-verdict.js';
import { saveOutgoingPodLogs } from './helpers/outgoing-pod-log.js';
import { assessRolloutFit, nodeBlocks } from './helpers/rollout-cpu-preflight.js';
import { probeSpendWithBlankPostgresHost, readServerEnvVar } from './helpers/spent-nonce-store-mode.js';

const KUBECONFIG = process.env.KUBECONFIG || './kubeconfig-test.yaml';
const NAMESPACE = 'nlp-ms';
const RELEASE = 'nlp-ms';
const DEPLOYMENT = 'nlp-ms';
const CHART = './charts';
/** The labels the chart's Deployment selects its pods by (charts/templates/_helpers.tpl, nlp-ms.selectorLabels). */
const SERVER_SELECTOR = 'app.kubernetes.io/name=nlp-ms,app.kubernetes.io/instance=nlp-ms';
const SERVER_CONTAINER = 'server';
const SERVER_PORT = 3456;
const FALLBACK_ENV = 'MCP_STATELESS_FALLBACK';
/**
 * The CNPG read-write service of the chart's audit Postgres, and two of its Secrets (charts/templates/_helpers.tpl): the owner of
 * the tables, to read and remove this file's rows, and the server's restricted role (GitHub #423), to write them as a pod does.
 */
const POSTGRES_SERVICE = 'nlp-ms-audit-postgres-rw';
const POSTGRES_SECRET = 'nlp-ms-audit-postgres-app';
const POSTGRES_SERVER_SECRET = 'nlp-ms-audit-postgres-server-password';
const AUTH_TOKEN = process.env.NLP_MS_AUTH_TOKEN;

/** A confirmation token of any version: the version is not this test's subject. */
const TOKEN_SHAPE = /^v\d+\.\d+\.[0-9a-f]{32}\.[0-9a-f]{64}$/;
/** The request id the service mints for a tool call: `<prefix>_<milliseconds>_<uuid v4>` (design D1). */
const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const MCP_REQUEST_ID_SHAPE = new RegExp(`^mcp_\\d{13}_${UUID_V4}$`);
const SESSION_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The log line the server writes once for each `version` tool call it serves, over MCP or REST (src/interfaces/mcp.ts). */
const VERSION_CALL_LOG_LINE = /Processing version tool request \{/;

/** The server container's CPU request while this file runs (the chart's default is 200m): see "Why the server's CPU request is lowered first" above. */
const LOWERED_CPU_REQUEST = '50m';
/** Server pods a 1-to-2 `helm upgrade` runs at once at its peak: the old ReplicaSet scaled to 2, plus one surge pod of the new one. */
const PEAK_SERVER_PODS_ONE_TO_TWO = 3;
/** helm's own `--wait` timeout, and how long the helm process may run before it is stopped (a little longer, so helm reports its own failure). */
const HELM_WAIT_TIMEOUT = '420s';
const HELM_PROCESS_TIMEOUT_MS = 480_000;

// ── kubectl and helm ────────────────────────────────────────────────────────

/** Run a command and return its stdout. Throws with the command's own stderr when it fails or outlives `timeoutMs`. */
function run(command: string, args: string[], timeoutMs: number): string {
  try {
    return execFileSync(command, args, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      maxBuffer: 512 * 1024 * 1024,
    });
  } catch (error) {
    const failure = error as { stderr?: string; message: string };
    throw new Error(`\`${command} ${args.join(' ')}\` failed:\n${(failure.stderr || failure.message).trim()}`);
  }
}

function kubectl(args: string[], timeoutMs = 60_000): string {
  return run('kubectl', [`--kubeconfig=${KUBECONFIG}`, '--namespace', NAMESPACE, ...args], timeoutMs);
}

function helm(args: string[], timeoutMs: number): string {
  return run('helm', [`--kubeconfig=${KUBECONFIG}`, '--namespace', NAMESPACE, ...args], timeoutMs);
}

/** `helm upgrade` of the running release with its own values (`--reuse-values`) plus these `--set`s. Goes through the chart's render, so its guard applies. */
function helmUpgradeReuseValues(sets: string[]): void {
  helm(['upgrade', RELEASE, CHART, '--reuse-values', ...sets.flatMap((value) => ['--set', value]), '--wait', `--timeout=${HELM_WAIT_TIMEOUT}`], HELM_PROCESS_TIMEOUT_MS);
}

function helmSetReplicaCount(replicas: number): void {
  helmUpgradeReuseValues([`replicaCount=${replicas}`]);
}

/**
 * `helm rollback` to a revision of the release. After a FAILED `helm upgrade` this is the way back, and it must be the first helm command
 * that follows: a failed revision leaves its manifest applied (the Deployment keeps the fallback flag it added), and Helm removes a field
 * only when the previous revision's manifest has it. A `helm upgrade` (or a rollback) after the failure makes the previous revision one that
 * has no flag, so the flag stays in the Deployment for good; only `--force`, which replaces the Deployment instead of patching it, removes it then.
 */
function helmRollback(revision: number, force: boolean): void {
  helm(['rollback', RELEASE, String(revision), ...(force ? ['--force'] : []), '--wait', `--timeout=${HELM_WAIT_TIMEOUT}`], HELM_PROCESS_TIMEOUT_MS);
}

interface ReleaseSnapshot {
  revision: number;
  status: string;
  /** `helm get values --all`: the release's values with the chart's defaults. */
  values: unknown;
}

/** The release's latest revision with its status, and the values it renders with. */
function releaseSnapshot(): ReleaseSnapshot {
  const [latest] = JSON.parse(helm(['history', RELEASE, '--max', '1', '-o', 'json'], 60_000)) as Array<{ revision: number; status: string }>;
  const values = JSON.parse(helm(['get', 'values', RELEASE, '--all', '-o', 'json'], 60_000)) as unknown;
  return { revision: latest.revision, status: latest.status, values };
}

interface PodList {
  items: Array<{
    metadata: { name: string; deletionTimestamp?: string; ownerReferences?: Array<{ kind: string }> };
    status?: { phase?: string; conditions?: Array<{ type: string; status: string }> };
  }>;
}

/** The server pods the Deployment's ReplicaSet owns and that are not being deleted (the chart's Jobs carry the same labels). */
function serverPods(): { name: string; ready: boolean }[] {
  const pods = JSON.parse(kubectl(['get', 'pods', '-l', SERVER_SELECTOR, '-o', 'json'])) as PodList;
  return pods.items
    .filter((pod) => pod.metadata.ownerReferences?.some((owner) => owner.kind === 'ReplicaSet'))
    .filter((pod) => !pod.metadata.deletionTimestamp)
    .map((pod) => ({
      name: pod.metadata.name,
      ready: pod.status?.phase === 'Running' && !!pod.status.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Wait until the Deployment has exactly `count` pods, all ready, and none is being replaced. Returns their names. */
async function waitForServerPods(count: number, timeoutMs = 300_000): Promise<string[]> {
  const start = Date.now();
  let pods = serverPods();
  while (Date.now() - start < timeoutMs) {
    pods = serverPods();
    if (pods.length === count && pods.every((pod) => pod.ready)) return pods.map((pod) => pod.name);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`Expected ${count} ready server pod(s) within ${timeoutMs} ms, found: ${JSON.stringify(pods)}`);
}

/** What the Deployment asks for now: its replica count, whether its server container sets the fallback flag, and the container's CPU request. */
function deploymentState(): { replicas: number; fallbackFlag: string | undefined; cpuRequest: string | undefined } {
  const deployment = JSON.parse(kubectl(['get', `deployment/${DEPLOYMENT}`, '-o', 'json'])) as {
    spec: {
      replicas: number;
      template: {
        spec: { containers: Array<{ name: string; env?: Array<{ name: string; value?: string }>; resources?: { requests?: { cpu?: string } } }> };
      };
    };
  };
  const server = deployment.spec.template.spec.containers.find((container) => container.name === SERVER_CONTAINER);
  return {
    replicas: deployment.spec.replicas,
    fallbackFlag: server?.env?.find((entry) => entry.name === FALLBACK_ENV)?.value,
    cpuRequest: server?.resources?.requests?.cpu,
  };
}

// ── What a rollout needs from the cluster, and what to print when it does not finish ───────────────────────────

/**
 * The text of `kubectl describe nodes`: each node's "Allocatable" and "Allocated resources" blocks, the requests the scheduler adds up against
 * what the node offers. The parsing and the arithmetic are pure functions in helpers/rollout-cpu-preflight.ts, tested without a cluster by
 * rollout-cpu-preflight.test.ts.
 */
function describeNodesText(): string {
  return kubectl(['describe', 'nodes'], 60_000);
}

/** At most `maxLines` lines: the first third and the last two thirds, because what a `describe` ends with (its Events) is what matters. */
function bounded(text: string, maxLines: number): string {
  const lines = text.trimEnd().split('\n');
  if (lines.length <= maxLines) return lines.join('\n');
  const head = Math.floor(maxLines / 3);
  return [...lines.slice(0, head), `... (${lines.length - maxLines} lines cut) ...`, ...lines.slice(lines.length - (maxLines - head))].join('\n');
}

function orReason(read: () => string): string {
  try {
    return read();
  } catch (error) {
    return `(not available: ${(error as Error).message.split('\n').slice(0, 3).join(' | ')})`;
  }
}

/**
 * What the cluster shows when a rollout does not finish, printed into the test output (stderr), each part cut to a few dozen lines:
 * the pods, a `describe` of every pod that is not Ready (a Pending pod's Events say why: "Insufficient cpu"), the namespace's events by
 * time, the nodes' allocatable and allocated resources, and the release's history. Never throws.
 */
function printRolloutDiagnostics(why: string): void {
  const sections: string[] = [`==== rollout diagnostics: ${why} ====`];
  sections.push('--- kubectl get pods -o wide', bounded(orReason(() => kubectl(['get', 'pods', '-o', 'wide'])), 30));
  try {
    const pods = JSON.parse(kubectl(['get', 'pods', '-o', 'json'])) as PodList;
    const notReady = pods.items
      .filter((pod) => pod.status?.phase !== 'Succeeded' && !pod.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'))
      .slice(0, 4);
    for (const pod of notReady) {
      sections.push(`--- kubectl describe pod/${pod.metadata.name}`, bounded(orReason(() => kubectl(['describe', `pod/${pod.metadata.name}`])), 45));
    }
  } catch (error) {
    sections.push(`--- pods could not be listed: ${(error as Error).message.split('\n')[0]}`);
  }
  sections.push('--- kubectl get events --sort-by=.lastTimestamp', bounded(orReason(() => kubectl(['get', 'events', '--sort-by=.lastTimestamp'])), 30));
  sections.push(
    '--- nodes: Allocatable and Allocated resources',
    bounded(orReason(() => nodeBlocks(describeNodesText()).map(({ name, allocatable, allocated }) => `node ${name}\n${allocatable}${allocated}`).join('\n')), 30)
  );
  sections.push(`--- helm history ${RELEASE}`, bounded(orReason(() => helm(['history', RELEASE, '--max', '8'], 60_000)), 12));
  console.error(sections.join('\n'));
}

/**
 * Fails at once, with the numbers, when the cluster's CPU that no pod has requested yet, SUMMED over its nodes, is less than the `extraPods`
 * server pods a rollout adds at its peak ask for (each the Deployment's CPU request): they cannot all be scheduled, and helm would wait its
 * 420 s for a pod that stays Pending. A necessary condition only: it never refuses a rollout that fits, and a pass proves nothing more, because
 * taints, node selectors, unschedulable nodes and a pod's request being larger than any one node's free CPU are not looked at (assessRolloutFit).
 * Not checked, and said so, when the nodes' CPU or the request cannot be read.
 */
function assertNodeHoldsRollout(extraPods: number, label: string): void {
  const fit = assessRolloutFit(orUndefined(describeNodesText) ?? '', extraPods, deploymentState().cpuRequest);
  if (!fit.checked) {
    console.warn(`${label}: ${fit.warning}`);
    return;
  }
  console.log(`${label}: ${fit.summary}`);
  if (!fit.fits) {
    printRolloutDiagnostics(`${label}: the cluster cannot hold the rollout`);
    throw new Error(`${label}: ${fit.failure}`);
  }
}

function orUndefined<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/** How many `version` tool calls the pod's log shows it served since it started. */
function versionCallsServed(pod: string): number {
  const log = kubectl(['logs', `pod/${pod}`, '-c', SERVER_CONTAINER, '--tail=-1'], 120_000);
  return log.split('\n').filter((line) => VERSION_CALL_LOG_LINE.test(line)).length;
}

// ── port-forward ────────────────────────────────────────────────────────────

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

interface Forward {
  port: number;
  close(): void;
}

const openForwards = new Set<ChildProcess>();

/** `kubectl port-forward <resource> <free local port>:<remotePort>`, resolved once kubectl says it is forwarding. */
async function openForward(resource: string, remotePort: number): Promise<Forward> {
  const port = await freePort();
  const child = spawn(
    'kubectl',
    [`--kubeconfig=${KUBECONFIG}`, '--namespace', NAMESPACE, 'port-forward', '--address', '127.0.0.1', resource, `${port}:${remotePort}`],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );
  openForwards.add(child);
  await new Promise<void>((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`port-forward to ${resource} was not ready within 30 s:\n${output}`)), 30_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(`127.0.0.1:${port}`)) {
        clearTimeout(timer);
        resolve();
      }
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`port-forward to ${resource} exited with ${code} before it was ready:\n${output}`));
    });
  });
  return {
    port,
    close: () => {
      child.kill('SIGTERM');
      openForwards.delete(child);
    },
  };
}

function closeAllForwards(): void {
  for (const child of openForwards) child.kill('SIGTERM');
  openForwards.clear();
}

// ── MCP over HTTP (Streamable HTTP, one POST per message) ───────────────────

interface Target {
  host: string;
  port: number;
  hostHeader?: string;
}

/** The ingress the other integration tests use: nip.io names resolve to 127.0.0.1, so connect there and send the name as Host. */
function ingressTarget(): Target {
  const url = new URL(process.env.MCP_BASE_URL || INGRESS_MCP_BASE_URL);
  const port = Number(url.port || 80);
  return url.hostname.endsWith('.nip.io') ? { host: '127.0.0.1', port, hostHeader: url.hostname } : { host: url.hostname, port };
}

interface McpReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** The first JSON message of the answer (a JSON body, or the `data:` of the first SSE event); undefined for an empty answer. */
  body: unknown;
}

let nextMessageId = 1;
function rpc(method: string, params?: unknown): Record<string, unknown> {
  return { jsonrpc: '2.0', id: nextMessageId++, method, ...(params === undefined ? {} : { params }) };
}
function notification(method: string): Record<string, unknown> {
  return { jsonrpc: '2.0', method };
}

/** One POST to /mcp. The server answers a request as a short SSE stream and a notification with 202 and no body. */
async function mcpPost(target: Target, message: Record<string, unknown>, sessionId?: string): Promise<McpReply> {
  const payload = JSON.stringify(message);
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: target.host,
        port: target.port,
        path: '/mcp',
        method: 'POST',
        agent: false,
        timeout: 120_000,
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(payload),
          Connection: 'close',
          ...(target.hostHeader ? { Host: target.hostHeader } : {}),
          ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        },
      },
      (response) => {
        let raw = '';
        response.setEncoding('utf-8');
        response.on('data', (chunk) => (raw += chunk));
        response.on('end', () => {
          try {
            resolve({ status: response.statusCode ?? 0, headers: response.headers, body: parseMcpBody(raw, response.headers['content-type']) });
          } catch (error) {
            reject(new Error(`Unreadable MCP answer (${response.statusCode}): ${raw.slice(0, 500)} (${error})`));
          }
        });
        response.on('error', reject);
      }
    );
    request.on('timeout', () => request.destroy(new Error(`MCP POST to ${target.host}:${target.port} timed out`)));
    request.on('error', reject);
    request.end(payload);
  });
}

function parseMcpBody(raw: string, contentType: string | undefined): unknown {
  if (raw.trim() === '') return undefined;
  if (contentType?.includes('text/event-stream')) {
    const data = raw
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
      .find((line) => line !== '');
    return data === undefined ? undefined : JSON.parse(data);
  }
  return JSON.parse(raw);
}

async function mcpInitialize(target: Target): Promise<{ reply: McpReply; sessionId: string }> {
  const reply = await mcpPost(
    target,
    rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'multi-replica-integration-test', version: '1.0.0' } })
  );
  const sessionId = reply.headers['mcp-session-id'];
  expect(reply, 'initialize').toMatchObject({ status: 200, body: { result: { protocolVersion: expect.any(String) } } });
  expect(typeof sessionId === 'string' ? sessionId : '', 'the Mcp-Session-Id of initialize').toMatch(SESSION_ID_SHAPE);
  return { reply, sessionId: sessionId as string };
}

/** `tools/list` and `tools/call version` answers, as a session held by the pod or the fallback must give them. */
const TOOLS_LIST_ANSWER = { status: 200, body: { result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'version' })]) } } };

function expectVersionToolAnswer(reply: McpReply, label: string): void {
  // The first content block is the tool's JSON; the cluster has a web UI URL, so a second block (the agent's display
  // instruction) follows it. Only the first is read.
  expect(reply, label).toMatchObject({ status: 200, body: { result: { content: expect.arrayContaining([expect.objectContaining({ type: 'text' })]) } } });
  const text = (reply.body as { result: { content: Array<{ text: string }> } }).result.content[0].text;
  expect(JSON.parse(text), `${label}: the version tool's own answer`).toMatchObject({ status: 'success' });
}

// ── The test ────────────────────────────────────────────────────────────────

describe('Two replicas serve one MCP session, share one spent-nonce store and both write the audit trail (#406)', () => {
  const integrationTest = new IntegrationTest();
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ingress = ingressTarget();

  /** What the later tests build on, set by the tests before them. */
  const state: {
    rolledOut: boolean;
    podA?: string;
    podB?: string;
    forwardA?: Forward;
    forwardB?: Forward;
    sessionOnA?: string;
  } = { rolledOut: false };

  function requireRollout(): { podA: string; podB: string; forwardA: Forward; forwardB: Forward } {
    const { podA, podB, forwardA, forwardB } = state;
    if (!state.rolledOut || !podA || !podB || !forwardA || !forwardB) {
      throw new Error('The two-replica rollout did not happen (see the first test): there are not two server pods to address.');
    }
    return { podA, podB, forwardA, forwardB };
  }

  function restClient(forward: Forward): HttpRestApiClient {
    return new HttpRestApiClient({
      baseUrl: `http://127.0.0.1:${forward.port}`,
      headers: AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {},
    });
  }

  /** The ingress controller's upstream list can lag a few seconds behind the pods' readiness: poll until it answers. */
  async function waitForIngressReady(maxWaitMs = 90_000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      try {
        const response = await integrationTest.httpClient.get('/api/v1/version');
        if (response.success) return;
      } catch {
        // an HTML error page from the ingress, or no connection yet: retry below
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error(`The ingress did not serve /api/v1/version within ${maxWaitMs} ms`);
  }

  /** The release as the file found it, recorded by beforeAll before anything is changed: the revision to go back to and the values to end with. */
  let baseline: ReleaseSnapshot | undefined;

  /**
   * Change the release (a helm upgrade or rollback) and wait for the pods to settle on `expectedPods` ready ones. The pods the rollout replaces
   * keep their logs for a failed run's artifact. A rollout that does not finish prints what the cluster shows (printRolloutDiagnostics) and throws.
   */
  async function rollout(what: string, change: () => void, expectedPods: number): Promise<string[]> {
    const outgoing = saveOutgoingPodLogs({ kubeconfig: KUBECONFIG, namespace: NAMESPACE });
    try {
      change();
      kubectl(['rollout', 'status', `deployment/${DEPLOYMENT}`, '--timeout=300s'], 320_000);
    } catch (error) {
      printRolloutDiagnostics(`${what} did not finish`);
      throw error;
    } finally {
      await outgoing.finish();
    }
    let pods: string[];
    try {
      pods = await waitForServerPods(expectedPods);
    } catch (error) {
      printRolloutDiagnostics(`${what}: the pods did not settle`);
      throw error;
    }
    await waitForIngressReady();
    return pods;
  }

  /** Set `replicaCount` through the chart and wait for the pods to settle. */
  function rollToReplicas(replicas: number): Promise<string[]> {
    return rollout(`helm upgrade --set replicaCount=${replicas}`, () => helmSetReplicaCount(replicas), replicas);
  }

  /**
   * Back to a recorded revision of the release (one replica) and wait for its pod. A rollback straight after a failed upgrade removes the
   * fallback flag that revision applied; one that comes after a later upgrade does not (see helmRollback), so a flag still in the Deployment
   * after the rollback is replaced away with `--force`.
   */
  async function rollBackTo(revision: number): Promise<void> {
    await rollout(`helm rollback to revision ${revision}`, () => helmRollback(revision, false), 1);
    if (deploymentState().fallbackFlag !== undefined) {
      console.warn(`${FALLBACK_ENV} is still in the Deployment after the rollback to revision ${revision} (a failed revision left it, and a later one hides it from Helm): replacing it with --force`);
      await rollout(`helm rollback --force to revision ${revision}`, () => helmRollback(revision, true), 1);
    }
  }

  /**
   * Put the release back as beforeAll found it: the recorded values (the chart's CPU request included), one replica, no fallback flag. A no-op
   * when it already is. This is the only recovery that works after a FAILED upgrade, which `helm upgrade --set replicaCount=1` does not undo.
   */
  async function restoreBaseline(): Promise<void> {
    closeAllForwards();
    if (!baseline) return; // beforeAll recorded nothing, so it changed nothing
    const live = deploymentState();
    const now = releaseSnapshot();
    const asFound =
      now.status === 'deployed' && isDeepStrictEqual(now.values, baseline.values) && live.replicas === 1 && live.fallbackFlag === undefined && serverPods().length === 1;
    if (!asFound) await rollBackTo(baseline.revision);
  }

  /**
   * Back to one replica with the fallback flag out of the render. After a two-replica upgrade that went through, that is the chart's own render
   * at replicaCount=1. After one that did not (nothing to scale down, and a failed revision's flag that `helm upgrade` would never remove), the release goes back to the recorded revision.
   */
  async function restoreSingleReplica(): Promise<void> {
    closeAllForwards();
    if (state.rolledOut) {
      state.rolledOut = false;
      await rollToReplicas(1);
    } else {
      await restoreBaseline();
    }
  }

  beforeAll(async () => {
    expect(
      deploymentState(),
      'the Deployment must start at one replica without the fallback flag: a run that stopped early left it changed (helm rollback <last good revision> --force puts it back)'
    ).toMatchObject({ replicas: 1, fallbackFlag: undefined });
    const found = releaseSnapshot();
    expect(found, 'the nlp-ms release must be deployed, not failed or pending').toMatchObject({ status: 'deployed' });
    baseline = found;

    // Ask for less CPU per server pod, with a helm upgrade of its own before any session exists (it restarts the pod): the 1-to-2 upgrade
    // runs THREE server pods at once, and at the chart's 200m each the third does not fit a 2-CPU runner's node. See the header.
    await rollout(`helm upgrade --set resources.requests.cpu=${LOWERED_CPU_REQUEST}`, () => helmUpgradeReuseValues([`resources.requests.cpu=${LOWERED_CPU_REQUEST}`]), 1);
    expect(deploymentState()).toMatchObject({ replicas: 1, fallbackFlag: undefined, cpuRequest: LOWERED_CPU_REQUEST });
  }, 900_000);

  afterAll(async () => {
    // Whatever happened above, leave the shared cluster as it was found: same values, one replica, no flag. The last test does the same and
    // asserts on the result; this is the net under it for a run that stopped earlier, a failed upgrade included.
    try {
      await restoreBaseline();
    } finally {
      closeAllForwards();
    }
  }, 900_000);

  test('helm upgrade to two replicas rolls out two ready pods, and a session initialized on the single pod before it still answers after', async () => {
    const before = await waitForServerPods(1);
    expect(before).toMatchObject([expect.stringMatching(/^nlp-ms-/)]);

    // Control, at one replica: the fallback is not in the render, so an unknown session id is refused as it always was.
    const unknownBefore = await mcpPost(ingress, rpc('tools/list'), `unknown-before-${runId}`);
    expect(unknownBefore).toMatchObject({ status: 404, body: { success: false, error: { code: 'SESSION_NOT_FOUND' } } });

    // A session the single pod holds, used again after the rollout.
    const { sessionId: sessionBeforeUpgrade } = await mcpInitialize(ingress);
    expect(await mcpPost(ingress, notification('notifications/initialized'), sessionBeforeUpgrade)).toMatchObject({ status: 202 });
    expect(await mcpPost(ingress, rpc('tools/list'), sessionBeforeUpgrade)).toMatchObject(TOOLS_LIST_ANSWER);

    // The rollout runs up to three server pods at once (two more than now). Fail here, with the numbers, if the node cannot hold them.
    assertNodeHoldsRollout(PEAK_SERVER_PODS_ONE_TO_TWO - 1, 'before the 1-to-2 upgrade');

    // `--reuse-values --set replicaCount=2` through the chart: its render decides, not the cluster. (kubectl scale would skip it.)
    const pods = await rollToReplicas(2);
    expect(pods).toHaveLength(2);
    expect(deploymentState()).toMatchObject({ replicas: 2, fallbackFlag: 'true' });
    state.rolledOut = true;
    [state.podA, state.podB] = pods;
    state.forwardA = await openForward(`pod/${pods[0]}`, SERVER_PORT);
    state.forwardB = await openForward(`pod/${pods[1]}`, SERVER_PORT);

    // The single pod that held the session is gone (the rollout replaced it), so each pod and the ingress serve it by the fallback.
    for (const [label, target] of [
      ['pod A', { host: '127.0.0.1', port: state.forwardA.port }],
      ['pod B', { host: '127.0.0.1', port: state.forwardB.port }],
    ] as Array<[string, Target]>) {
      const reply = await mcpPost(target, rpc('tools/list'), sessionBeforeUpgrade);
      expect(reply, `the session from before the rollout, on ${label}`).toMatchObject(TOOLS_LIST_ANSWER);
      expect(reply.headers['mcp-session-id'], `${label} must not issue a session id for a session it does not hold`).toBeUndefined();
    }
    for (let i = 0; i < 4; i++) {
      expect(await mcpPost(ingress, rpc('tools/list'), sessionBeforeUpgrade), `the session from before the rollout, through the ingress (${i + 1})`).toMatchObject(TOOLS_LIST_ANSWER);
    }
  }, 900_000);

  test('one MCP session initialized on pod A is followed on pod B and on pod A, then through the ingress, and the logs show both pods served it', async () => {
    const { podA, podB, forwardA, forwardB } = requireRollout();
    const targetA: Target = { host: '127.0.0.1', port: forwardA.port };
    const targetB: Target = { host: '127.0.0.1', port: forwardB.port };
    const servedBefore = { a: versionCallsServed(podA), b: versionCallsServed(podB) };

    // Pod A creates the session and issues its id.
    const { sessionId } = await mcpInitialize(targetA);
    state.sessionOnA = sessionId;

    // Pod B holds no such session: it serves each follow-up by the fallback and issues no id of its own.
    const initializedOnB = await mcpPost(targetB, notification('notifications/initialized'), sessionId);
    expect(initializedOnB).toMatchObject({ status: 202 });
    expect(initializedOnB.headers['mcp-session-id']).toBeUndefined();

    // Alternate: tools/list on B and on A, then tools/call on B and on A, twice over.
    let callsOnA = 0;
    let callsOnB = 0;
    for (let round = 1; round <= 2; round++) {
      const listOnB = await mcpPost(targetB, rpc('tools/list'), sessionId);
      expect(listOnB, `tools/list on pod B, round ${round}`).toMatchObject(TOOLS_LIST_ANSWER);
      expect(listOnB.headers['mcp-session-id'], 'the fallback response carries no Mcp-Session-Id').toBeUndefined();

      const listOnA = await mcpPost(targetA, rpc('tools/list'), sessionId);
      expect(listOnA, `tools/list on pod A, round ${round}`).toMatchObject(TOOLS_LIST_ANSWER);
      // Both pods list the same tools.
      expect((listOnB.body as { result: { tools: unknown[] } }).result.tools).toMatchObject((listOnA.body as { result: { tools: unknown[] } }).result.tools);

      const callOnB = await mcpPost(targetB, rpc('tools/call', { name: 'version', arguments: {} }), sessionId);
      expectVersionToolAnswer(callOnB, `tools/call version on pod B, round ${round}`);
      expect(callOnB.headers['mcp-session-id'], 'the fallback response carries no Mcp-Session-Id').toBeUndefined();
      callsOnB++;

      const callOnA = await mcpPost(targetA, rpc('tools/call', { name: 'version', arguments: {} }), sessionId);
      expectVersionToolAnswer(callOnA, `tools/call version on pod A, round ${round}`);
      callsOnA++;
    }

    // Further follow-ups through the ingress, which sends each request to one of the two pods. The client keeps the id pod A issued.
    const throughIngress = 6;
    for (let i = 1; i <= throughIngress; i++) {
      const reply = await mcpPost(ingress, rpc('tools/call', { name: 'version', arguments: {} }), sessionId);
      expectVersionToolAnswer(reply, `tools/call version through the ingress (${i})`);
      // Pod A answers through its session and repeats its id; pod B answers by the fallback and sends none. Never another id.
      expect([undefined, sessionId], 'the Mcp-Session-Id of an ingress answer').toContain(reply.headers['mcp-session-id']);
    }

    // The pods' own logs: each served the calls sent to it directly, and the ingress calls were spread over both (the ingress
    // controller's default is round robin, so six requests give each pod three). Their sum is every call that was sent.
    let served = { a: 0, b: 0 };
    for (let attempt = 0; attempt < 10; attempt++) {
      served = { a: versionCallsServed(podA) - servedBefore.a, b: versionCallsServed(podB) - servedBefore.b };
      if (served.a + served.b >= callsOnA + callsOnB + throughIngress) break;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    expect(served.a + served.b, 'version calls the two pods logged, in all').toBe(callsOnA + callsOnB + throughIngress);
    expect(served.a - callsOnA, `calls through the ingress that pod A (${podA}) logged`).toBeGreaterThanOrEqual(1);
    expect(served.b - callsOnB, `calls through the ingress that pod B (${podB}) logged`).toBeGreaterThanOrEqual(1);
  }, 600_000);

  test('both pods run under SPENT_NONCE_STORE=postgres, and a spend in a throwaway process whose POSTGRES_HOST is blank is refused, not kept in memory', async () => {
    const { podA, podB } = requireRollout();

    expect(serverPods().filter((pod) => pod.ready).map((pod) => pod.name)).toMatchObject([podA, podB].sort());

    // The chart names the mode on each replica. One variable is read from each server process, by name; the environment is never dumped.
    for (const pod of [podA, podB]) {
      expect({ pod, SPENT_NONCE_STORE: readServerEnvVar(kubectl, pod, 'SPENT_NONCE_STORE') }).toMatchObject({ pod, SPENT_NONCE_STORE: 'postgres' });
    }

    // A throwaway process in pod A, with its own POSTGRES_HOST blank and the rest as the server has it. With the mode named, the
    // blank host does not select memory: the spend and the verdict check are both refused, and nothing is recorded anywhere.
    expect(probeSpendWithBlankPostgresHost(kubectl, podA)).toMatchObject({
      choice: { mode: 'postgres', source: 'SPENT_NONCE_STORE' },
      spend: { rejected: true, name: 'PostgresConfigError', message: 'Missing required environment variable: POSTGRES_HOST' },
      verdictSpent: { rejected: true, name: 'PostgresConfigError', message: 'Missing required environment variable: POSTGRES_HOST' },
    });
  }, 300_000);

  test('a confirmation token spent on one pod is spent on the other: one create, TOKEN_ALREADY_USED on the replay and on the loser of a race', async () => {
    const { forwardA, forwardB } = requireRollout();
    const restA = restClient(forwardA);
    const restB = restClient(forwardB);

    // These assertions FAIL when the two pods have independent spent-nonce stores: pod B would accept the replay (and the same
    // token posted on both pods at once would send twice), and the stub IC-MS would show a second create for the same name.
    // With the shared Postgres store (#350) the pods agree on one spend. The stub runs in its own namespace and is not
    // restarted, so its intent list shows how many creates reached it.
    const createsNamed = async (name: string): Promise<Array<{ id: string; name?: string }>> => {
      const listed = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: withSignedVerdict({
          resolved: true,
          operation: { service: 'ic-ms', operation: 'listIntents', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined' },
        }),
      });
      expect(listed).toMatchObject({ success: true, data: { result: { status: 'dispatched', operation: 'listIntents', response: { status: 200 } } } });
      const intents = (listed as { data: { result: { response: { body: Array<{ id: string; name?: string }> } } } }).data.result.response.body;
      return intents.filter((intent) => intent.name === name);
    };
    const createResultFor = (name: string) =>
      withSignedVerdict({
        resolved: true,
        operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.9, reason: 'defined' },
        requestBody: { name, description: 'Created by the multi-replica-mcp-and-nonce integration test' },
      });
    const bootstrapToken = async (rest: HttpRestApiClient, resolveResult: object): Promise<string> => {
      const preview = await rest.post(DISPATCH_URL, { resolveResult });
      expect(preview).toMatchObject({
        success: true,
        data: { result: { status: 'needs_confirmation', operation: 'createIntent', confirmationToken: expect.stringMatching(TOKEN_SHAPE) } },
      });
      return (preview as { data: { result: { confirmationToken: string } } }).data.result.confirmationToken;
    };

    // 1. One real dispatch on pod A succeeds, and the stub IC-MS holds one create.
    const sequentialName = `multi-replica-sequential-${runId}`;
    const sequentialResult = createResultFor(sequentialName);
    const sequentialToken = await bootstrapToken(restA, sequentialResult);
    const onA = await restA.post(DISPATCH_URL, { resolveResult: sequentialResult, confirmationToken: sequentialToken });
    expect(onA).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'dispatched',
          operation: 'createIntent',
          request: { method: 'POST', path: '/intentManagement/v5/intent' },
          response: { status: 201, body: { id: expect.stringMatching(/^[0-9a-f-]{36}$/), state: 'draft' } },
        },
      },
    });
    const createdId = (onA as { data: { result: { response: { body: { id: string } } } } }).data.result.response.body.id;
    expect(await createsNamed(sequentialName)).toMatchObject([{ id: createdId, name: sequentialName }]);

    // 2. The replay of the same token on pod B is refused as spent, before a request is built, and the stub still holds one.
    const replayOnB = await restB.post(DISPATCH_URL, {
      resolveResult: sequentialResult,
      confirmationToken: sequentialToken,
      sessionId: `multi-replica-replay-${runId}`,
    });
    expect(replayOnB).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'rejected',
          error: { code: 'TOKEN_ALREADY_USED', message: expect.stringContaining('already been used') },
          sessionId: `multi-replica-replay-${runId}`,
        },
      },
    });
    expect((replayOnB as { data: { result: object } }).data.result).not.toHaveProperty('response');
    expect((replayOnB as { data: { result: object } }).data.result).not.toHaveProperty('request');
    expect(await createsNamed(sequentialName)).toMatchObject([{ id: createdId, name: sequentialName }]);

    // 3. The same fresh token posted on pod A and on pod B at the same time: one success, one TOKEN_ALREADY_USED, one create.
    const racedName = `multi-replica-race-${runId}`;
    const racedResult = createResultFor(racedName);
    const racedToken = await bootstrapToken(restA, racedResult);
    const racedBody = { resolveResult: racedResult, confirmationToken: racedToken };
    const [racedOnA, racedOnB] = await Promise.all([restA.post(DISPATCH_URL, racedBody), restB.post(DISPATCH_URL, racedBody)]);
    const outcomes = [racedOnA, racedOnB].map((response) => (response as { data: { result: { status: string; error?: { code: string } } } }).data.result);
    expect(outcomes.map((outcome) => outcome.status).sort()).toMatchObject(['dispatched', 'rejected']);
    expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toMatchObject([{ error: { code: 'TOKEN_ALREADY_USED' } }]);
    expect(await createsNamed(racedName)).toMatchObject([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: racedName }]);
  }, 300_000);

  test('two request ids minted at one clock reading by two processes are both persisted through the audit repository, and read back', async () => {
    // The helper is new in this change. Its path is held in a variable and typed by a cast, so a missing module fails THIS test
    // when it runs (an unresolved import), not the file when it loads, and the file typechecks before the helper exists.
    const requestIdModule = '../../../src/core/request-id.js';
    const FROZEN_MS = Date.parse('2031-01-02T03:04:05.678Z');

    // Two simulated server processes, each with fresh module instances (no counter or other state shared), the same clock reading.
    const minted: Array<{ processName: string; requestId: string }> = [];
    vi.useFakeTimers({ toFake: ['Date'], now: FROZEN_MS });
    try {
      for (const processName of ['process-1', 'process-2']) {
        vi.resetModules();
        const { generateRequestId } = (await import(/* @vite-ignore */ requestIdModule)) as { generateRequestId: (prefix: string) => string };
        minted.push({ processName, requestId: generateRequestId('mcp') });
      }
    } finally {
      vi.useRealTimers();
    }
    expect(minted[0].requestId).not.toBe(minted[1].requestId);
    for (const { requestId } of minted) {
      expect(requestId).toMatch(new RegExp(`^mcp_${FROZEN_MS}_${UUID_V4}$`));
    }

    // The cluster's Postgres, through a port-forward, with the credentials the chart's Secrets hold.
    const forward = await openForward(`svc/${POSTGRES_SERVICE}`, 5432);
    const secretField = (key: string, secret = POSTGRES_SECRET) => Buffer.from(kubectl(['get', 'secret', secret, '-o', `jsonpath={.data.${key}}`]), 'base64').toString('utf-8');
    const database = (
      JSON.parse(kubectl(['get', `deployment/${DEPLOYMENT}`, '-o', 'json'])) as {
        spec: { template: { spec: { containers: Array<{ env?: Array<{ name: string; value?: string }> }> } } };
      }
    ).spec.template.spec.containers[0].env?.find((entry) => entry.name === 'POSTGRES_DB')?.value;
    expect(database, 'POSTGRES_DB of the server container').toEqual(expect.any(String));
    const connection = { host: '127.0.0.1', port: forward.port, database: database as string, user: secretField('username'), password: secretField('password') };
    const reader = new Pool({ ...connection, max: 2 });
    const touched = ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'] as const;
    const savedEnv = Object.fromEntries(touched.map((name) => [name, process.env[name]]));
    try {
      // Each process persists its row through the real audit repository (`auditResolution`, the entry point resolveIntent uses),
      // with its own module instances and so its own pool and circuit breaker. The write fails open: an error is logged, not thrown.
      for (const { processName, requestId } of minted) {
        vi.resetModules();
        Object.assign(process.env, {
          POSTGRES_HOST: connection.host,
          POSTGRES_PORT: String(connection.port),
          POSTGRES_DB: connection.database,
          // The server's role: a right the audit write needed and this role lacked would lose the row, and the read below would miss it.
          POSTGRES_USER: secretField('username', POSTGRES_SERVER_SECRET),
          POSTGRES_PASSWORD: secretField('password', POSTGRES_SERVER_SECRET),
        });
        const { auditResolution } = await import('../../../src/db/audit-repository.js');
        const { getAuditPool } = await import('../../../src/db/pool.js');
        const row: ResolutionAuditData = {
          id: randomUUID(),
          request_id: requestId,
          session_id: null,
          human_expression: `multi-replica frozen clock ${processName} ${runId}`,
          resolved: false,
          confidence: null,
          entity_confidence: null,
          domain_key: null,
          spec_id: null,
          spec_key: null,
          location_id: null,
          constraints: null,
          targets: null,
          operation_service: null,
          operation_name: null,
          operation_class: null,
          resolution_path: null,
          dispatch_ready: false,
          request_body: null,
          warnings: null,
          errors: null,
          caller_id: null,
        };
        try {
          await auditResolution(row);
        } finally {
          await getAuditPool().end();
        }
      }

      // Both rows are stored, each under its own request id: neither write was rejected by the unique index or dropped.
      const stored = await reader.query<{ request_id: string; human_expression: string }>(
        'SELECT request_id, human_expression FROM resolutions WHERE request_id = ANY($1) ORDER BY human_expression',
        [minted.map((entry) => entry.requestId)]
      );
      expect(stored.rows).toMatchObject([
        { request_id: minted[0].requestId, human_expression: `multi-replica frozen clock process-1 ${runId}` },
        { request_id: minted[1].requestId, human_expression: `multi-replica frozen clock process-2 ${runId}` },
      ]);
    } finally {
      for (const name of touched) {
        if (savedEnv[name] === undefined) delete process.env[name];
        else process.env[name] = savedEnv[name];
      }
      await reader.query('DELETE FROM resolutions WHERE request_id = ANY($1)', [minted.map((entry) => entry.requestId)]).catch(() => undefined);
      await reader.end();
      forward.close();
    }
  }, 300_000);

  test('a resolve served by each pod at the same time leaves two resolutions under two request ids, readable from either pod', async () => {
    const { forwardA, forwardB } = requireRollout();
    const restA = restClient(forwardA);
    const restB = restClient(forwardB);
    const intentA = `multi-replica audit ${runId} served by pod A`;
    const intentB = `multi-replica audit ${runId} served by pod B`;

    // Both pods resolve at once. The answer itself is the cluster's AI provider's and is not asserted: the audit row is written
    // for a resolved and an unresolved result alike, so the subject is the request id and the row under it.
    const [resolvedOnA, resolvedOnB] = await Promise.all([restA.post(NLP_URL, { intent: intentA }), restB.post(NLP_URL, { intent: intentB })]);
    const idOnA = (resolvedOnA as { data?: { result?: { requestId?: string } } }).data?.result?.requestId;
    const idOnB = (resolvedOnB as { data?: { result?: { requestId?: string } } }).data?.result?.requestId;
    expect(resolvedOnA, 'resolve on pod A').toMatchObject({ success: true, data: { result: { requestId: expect.stringMatching(MCP_REQUEST_ID_SHAPE) } } });
    expect(resolvedOnB, 'resolve on pod B').toMatchObject({ success: true, data: { result: { requestId: expect.stringMatching(MCP_REQUEST_ID_SHAPE) } } });
    expect(idOnA).not.toBe(idOnB);

    // Each resolution is stored under its own request id and is readable from either pod.
    for (const [podLabel, rest] of [
      ['pod A', restA],
      ['pod B', restB],
    ] as Array<[string, HttpRestApiClient]>) {
      for (const [requestId, intent] of [
        [idOnA, intentA],
        [idOnB, intentB],
      ] as Array<[string, string]>) {
        const audited = await rest.get(`${AUDIT_RESOLUTIONS_URL}/${requestId}`);
        expect(audited, `the resolution ${requestId} read from ${podLabel}`).toMatchObject({
          success: true,
          data: { resolution: { request_id: requestId, human_expression: intent } },
        });
      }
    }
  }, 900_000);

  test('with replicaCount back at 1 an unknown session id is 404 and a fresh initialize works, and the release ends as it was found', async () => {
    // Back to one replica through the chart, so the flag leaves the render (after a rollout that failed: back to the recorded revision).
    // The pods that held sessions end; the forwards to them go.
    await restoreSingleReplica();
    expect(await waitForServerPods(1)).toMatchObject([expect.stringMatching(/^nlp-ms-/)]);
    expect(deploymentState()).toMatchObject({ replicas: 1, fallbackFlag: undefined });

    // The unknown id is refused again: with no fallback, the single pod answers as it always did.
    const unknownAfter = await mcpPost(ingress, rpc('tools/list'), `unknown-after-${runId}`);
    expect(unknownAfter).toMatchObject({ status: 404, body: { success: false, error: { code: 'SESSION_NOT_FOUND' } } });

    // And a fresh initialize works and its session is served: the protocol side of "a client that is refused starts a new session".
    const { sessionId } = await mcpInitialize(ingress);
    expect(await mcpPost(ingress, notification('notifications/initialized'), sessionId)).toMatchObject({ status: 202 });
    expect(await mcpPost(ingress, rpc('tools/list'), sessionId)).toMatchObject(TOOLS_LIST_ANSWER);

    // Last, the release itself: the server's CPU request goes back to what it was and every value is the one beforeAll found.
    await restoreBaseline();
    expect(await waitForServerPods(1)).toMatchObject([expect.stringMatching(/^nlp-ms-/)]);
    const recorded = baseline as ReleaseSnapshot;
    expect(deploymentState()).toMatchObject({
      replicas: 1,
      fallbackFlag: undefined,
      cpuRequest: (recorded.values as { resources: { requests: { cpu: string } } }).resources.requests.cpu,
    });
    expect(releaseSnapshot()).toMatchObject({ status: 'deployed' });
    expect(releaseSnapshot().values, '`helm get values --all` after the file, against the one before it').toEqual(recorded.values);
  }, 900_000);
});
