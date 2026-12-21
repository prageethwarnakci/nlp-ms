/**
 * Integration Test: MCP session hardening on the deployed server (GitHub #436 and #438)
 *
 * Spec: openspec/changes/archive/2026-12-08-harden-mcp-session-handling (capability mcp-session-handling; design D1 short session references in
 *       logs, D2 a request id already in flight is refused, D3 the cap on held sessions), tasks 3.1 to 3.3.
 *
 * What it shows, through the ingress and the server pod's own log:
 *   1. A POST that reuses a JSON-RPC request id in flight on the same session gets HTTP 400 with JSON-RPC -32600 and the owner's
 *      slow `resolveIntent` call still returns its own result; a different id on that session, the same id on another session
 *      and the same id once the owner has finished are all served; a batch that repeats an id inside itself is refused whole
 *      and no tool of it runs (the pod's `version` call counter does not move). A string id of 129 characters gets 400 and -32600
 *      (128 is served) and is never logged. The 429 for a session holding 1024 ids is not tested: it takes 1024 dropped calls.
 *   2. After a session's life (initialize, tools/list, DELETE) the pod's log carries `sessionRef`, the first 12 hex characters
 *      of the SHA-256 of the session id, on the lines about that session, and the full `Mcp-Session-Id` appears in no line.
 *   3. With `mcp.maxSessions` lowered to 3 by `helm upgrade --reuse-values` (so the chart's value and the `MCP_MAX_SESSIONS`
 *      it renders are part of what is exercised), the 4th `initialize` gets HTTP 503, `Retry-After: 60` and JSON-RPC -32000,
 *      the sessions already held keep answering, a `DELETE` frees a slot and the cap holds again once it is used.
 *
 * Not tested here: the reaping of a session that never received a request after `initialize` (design D4). It happens after
 * five minutes, which an integration test cannot wait for; tests/unit/interfaces/mcp-session-hardening.test.ts covers it with
 * a clock.
 *
 * Why the file is in BATCH_MULTI_REPLICA (CI job multi-replica-mcp-and-nonce). Part 3 rolls the nlp-ms Deployment (a new pod
 * with a different environment) and the cap it sets would refuse any other file's MCP session, so the file must run alone
 * on its cluster, and that batch is the one that already runs one file at a time. Parts 1 and 2 need no rollout and run
 * first, at the chart's own cap, in a concurrent describe; the two top-level describes run in the order written.
 * The release is put back as found: afterAll sets `mcp.maxSessions` to the value it had.
 *
 * What part 1 needs from the cluster. The owner's call must still be running when the duplicate arrives. `resolveIntent` goes to
 * the cluster's AI provider (seconds, like the other jobs of this batch); if it ever answered before the duplicate was sent, the
 * test says so instead of reporting a wrong 200.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import * as http from 'http';
import { IntegrationTest } from '../helpers/test-base.js';
import { INGRESS_MCP_BASE_URL } from '../helpers/http-client.js';

const KUBECONFIG = process.env.KUBECONFIG || './kubeconfig-test.yaml';
const NAMESPACE = 'nlp-ms';
const RELEASE = 'nlp-ms';
const DEPLOYMENT = 'nlp-ms';
const SERVER_CONTAINER = 'server';
const CHART = './charts';
const AUTH_TOKEN = process.env.NLP_MS_AUTH_TOKEN;

/** The chart's default for `mcp.maxSessions` (charts/values.yaml), used only when the release does not report a value. */
const CHART_DEFAULT_CAP = 10_000;
/** The cap part 3 runs with. */
const LOWERED_CAP = 3;
const HELM_TIMEOUT = '420s';
const HELM_PROCESS_TIMEOUT_MS = 480_000;
const SESSION_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The log messages of src/interfaces/mcp.ts that name a session by its reference. */
const SESSION_INITIALIZED = 'Session initialized';
const SESSION_CLOSED = 'Session closed';
const DUPLICATE_REFUSED = 'MCP request refused: a request id is already in flight, too long or too many are held';
const CAP_REFUSED = 'MCP session limit reached: initialize refused';
const VERSION_CALL_LOG_LINE = 'Processing version tool request {';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// ── kubectl and helm ────────────────────────────────────────────────────────

function sh(command: string, args: string[], timeoutMs: number): string {
  try {
    return execFileSync(command, args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, maxBuffer: 512 * 1024 * 1024 });
  } catch (error) {
    const failure = error as { stderr?: string; message: string };
    throw new Error(`\`${command} ${args.join(' ')}\` failed:\n${(failure.stderr || failure.message).trim()}`);
  }
}

const kubectl = (args: string[], timeoutMs = 60_000) => sh('kubectl', [`--kubeconfig=${KUBECONFIG}`, '--namespace', NAMESPACE, ...args], timeoutMs);
const helm = (args: string[], timeoutMs: number) => sh('helm', [`--kubeconfig=${KUBECONFIG}`, '--namespace', NAMESPACE, ...args], timeoutMs);

/**
 * The server pods are told apart from the chart's CronJob and Job pods (kb-reconcile, kb-sync, audit-retention) by
 * `app.kubernetes.io/component=server`: all of them carry the name label, and `kubectl logs deployment/...` can pick one
 * of those (GitHub issue #404).
 */
const SERVER_POD_SELECTOR = 'app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server';

/** The newest server pod that is Ready and not being deleted: during the cap rollout the old pod is still listed while it terminates. */
function currentServerPod(): string | undefined {
  const pods = JSON.parse(kubectl(['get', 'pods', '-l', SERVER_POD_SELECTOR, '-o', 'json'])) as {
    items: Array<{
      metadata: { name: string; creationTimestamp: string; deletionTimestamp?: string };
      status?: { conditions?: Array<{ type: string; status: string }> };
    }>;
  };
  return pods.items
    .filter((pod) => !pod.metadata.deletionTimestamp)
    .filter((pod) => pod.status?.conditions?.some((condition) => condition.type === 'Ready' && condition.status === 'True'))
    .sort((a, b) => b.metadata.creationTimestamp.localeCompare(a.metadata.creationTimestamp))[0]?.metadata.name;
}

/** The server container's log, read from the current server pod (see SERVER_POD_SELECTOR). */
function serverLog(): string {
  const pod = currentServerPod();
  if (!pod) throw new Error(`No Ready nlp-ms server pod matches ${SERVER_POD_SELECTOR}`);
  return kubectl(['logs', `pod/${pod}`, '-c', SERVER_CONTAINER, '--tail=-1'], 120_000);
}

/** Poll the server log until `done` accepts it, and return that log; throws with the wait's own description when it never does. */
async function waitForLog(done: (log: string) => boolean, what: string, timeoutMs = 30_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let log = serverLog();
  while (!done(log)) {
    if (Date.now() > deadline) throw new Error(`The server log did not show ${what} within ${timeoutMs} ms`);
    await sleep(1000);
    log = serverLog();
  }
  return log;
}

/** The reference a log line carries for a session id: the first 12 hex characters of its SHA-256 (design D1). */
function sessionRefOf(sessionId: string): string {
  return createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
}

/** The known messages of the lines that carry `sessionRef` for this session, in log order. */
function messagesAbout(log: string, sessionId: string): string[] {
  const known = [SESSION_INITIALIZED, SESSION_CLOSED, DUPLICATE_REFUSED];
  const marker = `"sessionRef":"${sessionRefOf(sessionId)}"`;
  return log
    .split('\n')
    .filter((line) => line.includes(marker))
    .map((line) => known.find((message) => line.includes(message)) ?? 'another line');
}

/** The `reason` values of the request-id refusal lines that carry this session's reference, in log order. */
function refusalReasonsAbout(log: string, sessionId: string): string[] {
  const marker = `"sessionRef":"${sessionRefOf(sessionId)}"`;
  return log
    .split('\n')
    .filter((line) => line.includes(DUPLICATE_REFUSED) && line.includes(marker))
    .map((line) => /"reason":"([a-z-]+)"/.exec(line)?.[1] ?? 'no reason');
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

// ── MCP over HTTP through the ingress ───────────────────────────────────────

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  /** The first JSON message of the answer (a JSON body, or the first `data:` event of an SSE one); undefined when the answer has no body. */
  body: unknown;
}

/** The ingress the other integration tests use: nip.io names resolve to 127.0.0.1, so connect there and send the name as Host. */
function ingressOptions(): { host: string; port: number; hostHeader?: string } {
  const url = new URL(process.env.MCP_BASE_URL || INGRESS_MCP_BASE_URL);
  const port = Number(url.port || 80);
  return url.hostname.endsWith('.nip.io') ? { host: '127.0.0.1', port, hostHeader: url.hostname } : { host: url.hostname, port };
}

function firstJsonMessage(text: string, contentType: string | undefined): unknown {
  if (text.trim() === '') return undefined;
  if (!contentType?.includes('text/event-stream')) return JSON.parse(text);
  const event = text
    .split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice('data:'.length).trim())
    .find((data) => data !== '');
  return event === undefined ? undefined : JSON.parse(event);
}

/** One request to /mcp. `payload` is JSON-encoded as given (an object, or an array for a batch). */
function mcpRequest(method: 'POST' | 'DELETE', sessionId: string | undefined, payload?: unknown): Promise<Reply> {
  const target = ingressOptions();
  const text = payload === undefined ? undefined : JSON.stringify(payload);
  return new Promise<Reply>((resolve, reject) => {
    const request = http.request(
      {
        host: target.host,
        port: target.port,
        path: '/mcp',
        method,
        agent: false,
        timeout: 180_000,
        headers: {
          Accept: 'application/json, text/event-stream',
          Connection: 'close',
          ...(text === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) }),
          ...(target.hostHeader ? { Host: target.hostHeader } : {}),
          ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
          ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', reject);
        response.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8');
          try {
            resolve({ status: response.statusCode ?? 0, headers: response.headers, body: firstJsonMessage(raw, response.headers['content-type']) });
          } catch (error) {
            reject(new Error(`Unreadable answer to ${method} /mcp (${response.statusCode}): ${raw.slice(0, 300)} (${error})`));
          }
        });
      }
    );
    request.on('timeout', () => request.destroy(new Error(`${method} /mcp timed out`)));
    request.on('error', reject);
    request.end(text);
  });
}

const postMessage = (sessionId: string | undefined, message: unknown) => mcpRequest('POST', sessionId, message);
const deleteSession = (sessionId: string) => mcpRequest('DELETE', sessionId);

let nextId = 1;
const request = (method: string, params?: unknown, id: string | number = nextId++) => ({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) });
const toolCall = (name: string, args: Record<string, unknown>, id?: string | number) => request('tools/call', { name, arguments: args }, id);

/** `initialize` through the ingress. Returns the reply, and the session id the server gave (undefined when it gave none). */
async function initialize(): Promise<{ reply: Reply; sessionId: string | undefined }> {
  const reply = await postMessage(
    undefined,
    request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mcp-session-hardening-integration-test', version: '1.0.0' } })
  );
  const header = reply.headers['mcp-session-id'];
  return { reply, sessionId: typeof header === 'string' ? header : undefined };
}

/** A session a conforming client holds: `initialize`, then `notifications/initialized`. */
async function openSession(): Promise<string> {
  const { reply, sessionId } = await initialize();
  expect(reply, 'initialize').toMatchObject({ status: 200, body: { result: { protocolVersion: expect.any(String) } } });
  expect(sessionId ?? '', 'the Mcp-Session-Id of initialize').toMatch(SESSION_ID_SHAPE);
  const initialized = await postMessage(sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' });
  expect(initialized, 'notifications/initialized').toMatchObject({ status: 202 });
  return sessionId as string;
}

const TOOLS_LIST_ANSWER = { status: 200, body: { result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'version' })]) } } };

// ── The tests ───────────────────────────────────────────────────────────────

describe('MCP session hardening (#436, #438)', () => {
  const integrationTest = new IntegrationTest();
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  /** The ingress's upstream list can lag the pods' readiness by a few seconds after a rollout: poll until the server answers through it. */
  async function waitForIngress(maxWaitMs = 120_000): Promise<void> {
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      try {
        if ((await integrationTest.httpClient.get('/api/v1/version')).success) return;
      } catch {
        // an error page from the ingress, or no connection yet
      }
      await sleep(1000);
    }
    throw new Error(`The ingress did not serve /api/v1/version within ${maxWaitMs} ms`);
  }

  describe.concurrent('at the chart cap: duplicate in-flight ids and short session references', () => {
    test('a duplicate in-flight JSON-RPC id is refused with 400 and the owner still gets its own result', async () => {
      const owner = await openSession();
      const other = await openSession();
      const sharedId = 4242;
      const slowIntent = `Provision a surgical slice in Sydney with 99.99% availability for integration run ${runId}`;

      // The owner's call goes to the AI provider and takes seconds; the duplicate is sent while it runs.
      const ownerCall = postMessage(owner, toolCall('resolveIntent', { intent: slowIntent }, sharedId)).then((reply) => ({ reply, settledAt: Date.now() }));
      await sleep(500);
      const duplicate = await postMessage(owner, request('tools/list', undefined, sharedId));
      const duplicateAnsweredAt = Date.now();
      const otherId = await postMessage(owner, request('tools/list', undefined, sharedId + 1));
      const sameIdOtherSession = await postMessage(other, request('tools/list', undefined, sharedId));
      const ownerResult = await ownerCall;

      expect(
        ownerResult.settledAt > duplicateAnsweredAt,
        'the owner call (resolveIntent) was still running when the duplicate was answered; it finished first, so no duplicate was in flight'
      ).toBe(true);
      expect(duplicate, 'the duplicate of an id in flight').toMatchObject({
        status: 400,
        body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: expect.stringContaining('already in flight') } },
      });
      expect(otherId, 'a different id on the same session').toMatchObject(TOOLS_LIST_ANSWER);
      expect(sameIdOtherSession, 'the same id on another session').toMatchObject(TOOLS_LIST_ANSWER);
      // The owner's answer is its own tools/call result, whatever the AI said: content, not the tools/list answer a crossed stream would give.
      expect(ownerResult.reply, 'the owner call').toMatchObject({
        status: 200,
        body: { jsonrpc: '2.0', id: sharedId, result: { content: expect.arrayContaining([expect.objectContaining({ type: 'text' })]) } },
      });

      const reused = await postMessage(owner, request('tools/list', undefined, sharedId));
      expect(reused, 'the id reused once its request has completed').toMatchObject(TOOLS_LIST_ANSWER);

      await Promise.all([deleteSession(owner), deleteSession(other)]);
      const log = await waitForLog((text) => messagesAbout(text, owner).includes(SESSION_CLOSED), 'the owner session closed');
      expect({ messages: messagesAbout(log, owner), fullIdsInLog: occurrences(log, owner) + occurrences(log, other) }, 'the pod log about the owner session').toMatchObject({
        messages: expect.arrayContaining([SESSION_INITIALIZED, DUPLICATE_REFUSED, SESSION_CLOSED]),
        fullIdsInLog: 0,
      });
      expect({ reasons: refusalReasonsAbout(log, owner) }, 'why the owner session had a request refused').toMatchObject({ reasons: ['duplicate'] });
    }, 240_000);

    test('a batch that repeats an id inside itself is refused whole and none of its tools runs', async () => {
      const session = await openSession();
      const versionCallsBefore = occurrences(serverLog(), VERSION_CALL_LOG_LINE);

      const batch = await postMessage(session, [toolCall('version', {}, 7001), toolCall('version', {}, 7001)]);
      expect(batch, 'a batch with one id twice').toMatchObject({
        status: 400,
        body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: expect.stringContaining('already in flight') } },
      });
      // The refusal comes before the transport: no `version` call ran, and the session still answers.
      expect({ versionCalls: occurrences(serverLog(), VERSION_CALL_LOG_LINE) }, 'the pod log after the refused batch').toMatchObject({ versionCalls: versionCallsBefore });
      expect(await postMessage(session, request('tools/list')), 'the session after the refused batch').toMatchObject(TOOLS_LIST_ANSWER);

      await deleteSession(session);
    }, 120_000);

    test('a string id longer than 128 characters is refused with 400 and the session is unaffected', async () => {
      const session = await openSession();
      const longestAllowed = `max-${runId}-`.padEnd(128, 'x');
      const tooLong = `${longestAllowed}x`;

      expect(await postMessage(session, request('tools/list', undefined, longestAllowed)), 'an id of 128 characters').toMatchObject(TOOLS_LIST_ANSWER);
      expect(await postMessage(session, request('tools/list', undefined, tooLong)), 'an id of 129 characters').toMatchObject({
        status: 400,
        body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: expect.stringContaining('too long') } },
      });
      expect(await postMessage(session, request('tools/list')), 'the session after the refused id').toMatchObject(TOOLS_LIST_ANSWER);

      await deleteSession(session);
      const log = await waitForLog((text) => messagesAbout(text, session).includes(SESSION_CLOSED), 'the session closed');
      // The log names the reason and the session, never the id it refused.
      expect({ reasons: refusalReasonsAbout(log, session), tooLongIdsInLog: occurrences(log, tooLong) }, 'the pod log about the refused id').toMatchObject({
        reasons: ['id-too-long'],
        tooLongIdsInLog: 0,
      });
    }, 120_000);

    test('after a session life the pod log names it by sessionRef and never by the Mcp-Session-Id', async () => {
      const session = await openSession();
      expect(await postMessage(session, request('tools/list')), 'tools/list').toMatchObject(TOOLS_LIST_ANSWER);
      expect(await deleteSession(session), 'DELETE of the session').toMatchObject({ status: 200 });

      const log = await waitForLog((text) => messagesAbout(text, session).includes(SESSION_CLOSED), 'the session closed');
      expect({ messages: messagesAbout(log, session), fullIdsInLog: occurrences(log, session) }, 'the pod log about the session').toMatchObject({
        messages: expect.arrayContaining([SESSION_INITIALIZED, SESSION_CLOSED]),
        fullIdsInLog: 0,
      });
      expect(log, 'the log carries the reference as a field').toContain(`"sessionRef":"${sessionRefOf(session)}"`);
    }, 120_000);
  });

  describe('with mcp.maxSessions lowered: the cap refuses the extra initialize and frees a slot on DELETE', () => {
    let capBefore = CHART_DEFAULT_CAP;

    /** `helm upgrade --reuse-values` of the running release with this cap, then wait until the one new pod serves through the ingress. */
    async function setCap(cap: number): Promise<void> {
      helm(
        ['upgrade', RELEASE, CHART, '--reuse-values', '--set', `mcp.maxSessions=${cap}`, '--wait', `--timeout=${HELM_TIMEOUT}`],
        HELM_PROCESS_TIMEOUT_MS
      );
      kubectl(['rollout', 'status', `deployment/${DEPLOYMENT}`, '--timeout=300s'], 330_000);
      await waitForIngress();
    }

    beforeAll(async () => {
      const values = JSON.parse(helm(['get', 'values', RELEASE, '--all', '-o', 'json'], 60_000)) as { mcp?: { maxSessions?: number } };
      capBefore = values.mcp?.maxSessions ?? CHART_DEFAULT_CAP;
      await setCap(LOWERED_CAP);
    }, 900_000);

    afterAll(async () => {
      await setCap(capBefore);
    }, 900_000);

    test('the 4th initialize gets 503, held sessions keep answering, a DELETE frees a slot', async () => {
      const rendered = JSON.parse(kubectl(['get', `deployment/${DEPLOYMENT}`, '-o', 'json'])) as {
        spec: { template: { spec: { containers: Array<{ name: string; env?: Array<{ name: string; value?: string }> }> } } };
      };
      const serverEnv = rendered.spec.template.spec.containers.find((container) => container.name === SERVER_CONTAINER)?.env ?? [];
      expect({ env: serverEnv }, 'the chart rendered the cap').toMatchObject({ env: expect.arrayContaining([{ name: 'MCP_MAX_SESSIONS', value: String(LOWERED_CAP) }]) });

      const held: string[] = [];
      try {
        // The pod is new, so it holds no session: the first LOWERED_CAP initializations fit.
        for (let n = 0; n < LOWERED_CAP; n++) held.push(await openSession());

        const refused = await initialize();
        expect(refused.reply, `the initialize past the cap of ${LOWERED_CAP}`).toMatchObject({
          status: 503,
          headers: { 'retry-after': '60' },
          body: { jsonrpc: '2.0', id: null, error: { code: -32000, message: expect.stringContaining(String(LOWERED_CAP)) } },
        });
        expect({ sessionId: refused.sessionId }, 'a refused initialize gives no session').toMatchObject({ sessionId: undefined });

        for (const sessionId of held) {
          expect(await postMessage(sessionId, request('tools/list')), 'a session held before the refusal').toMatchObject(TOOLS_LIST_ANSWER);
        }

        const freed = held.splice(1, 1)[0];
        expect(await deleteSession(freed), 'DELETE of a held session').toMatchObject({ status: 200 });
        held.push(await openSession());
        expect((await initialize()).reply, 'the initialize after the freed slot was taken').toMatchObject({ status: 503 });

        const log = await waitForLog((text) => text.includes(CAP_REFUSED), 'the refusal for the cap');
        const refusalLine = log.split('\n').find((line) => line.includes(CAP_REFUSED)) ?? '';
        expect(refusalLine, 'the refusal log line').toContain(`"maxSessions":${LOWERED_CAP}`);
        expect(refusalLine, 'the refusal log line').toContain(`"heldSessions":${LOWERED_CAP}`);
      } finally {
        await Promise.all(held.map((sessionId) => deleteSession(sessionId).catch(() => undefined)));
      }
    }, 300_000);
  });
});
