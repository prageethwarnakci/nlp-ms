/**
 * Integration Test: named callers on a deployed server (OpenSpec change add-per-caller-authentication, groups 1 to 4;
 * capabilities caller-authentication, dispatch-override-authorization, mcp-session-handling and knowledge-write-authorization).
 *
 * The release is upgraded to per-caller mode with `helm upgrade --reuse-values`: a callers Secret, and every role for the
 * shared token. Then, through the ingress:
 *   1. each of the two named tokens and the shared token reads its own identity from `version`, over REST and over MCP;
 *   2. a token that matches nobody is 401 over both, and no answer repeats it;
 *   3. one caller resolves and another dispatches the result: the two audit rows name them (migration 006, written with the
 *      server's own database role);
 *   4. `override: true` is refused without `override-approver` and accepted with it, and the audit rows say who (#405);
 *   5. a write through the /intentManagement/v5 proxy is refused without `proxy-writer` and forwarded with it. The runner
 *      turns proxy writes on (intent.dispatch.allowProxyWrites=true);
 *   6. changing the knowledge base is refused without `knowledge-writer`, over REST and MCP, and accepted with it, while a
 *      caller without the role still reads it and dispatches (#431);
 *   7. an MCP session serves the caller that opened it and nobody else, on one replica and on two, and an id stops working
 *      when the key it was signed with changes (design D8, GitHub #436).
 *
 * Why it runs alone. It changes the authentication of the shared release and rolls its pod, so it has its own batch
 * (BATCH_PER_CALLER, one worker) and its own CI job (per-caller-authentication, CNPG on). The describe is not concurrent: the
 * upgrade, the tests and the restore happen in this order. afterAll puts the release back with `helm rollback` to the revision
 * beforeAll found, which also undoes a failed upgrade.
 */

import { describe, test, expect, beforeAll, afterAll, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { HttpRestApiClient, INGRESS_MCP_BASE_URL } from '../helpers/http-client.js';
import { AUDIT_RESOLUTIONS_URL, DISPATCH_URL, NLP_URL } from './helpers/intent-resolution-shared.js';
import { withSignedVerdict } from './helpers/signed-dispatch-verdict.js';

const KUBECONFIG = process.env.KUBECONFIG || './kubeconfig-test.yaml';
const NAMESPACE = 'nlp-ms';
const RELEASE = 'nlp-ms';
const HELM_WAIT_TIMEOUT = '420s';
const HELM_PROCESS_TIMEOUT_MS = 480_000;

const SHARED_TOKEN = process.env.NLP_MS_AUTH_TOKEN as string;
const RUN_ID = randomUUID().slice(0, 8);
const CALLERS_SECRET = `nlp-ms-callers-test-${RUN_ID}`;
const ALICE_TOKEN = randomBytes(32).toString('hex');
const BOB_TOKEN = randomBytes(32).toString('hex');
const CURATOR_TOKEN = randomBytes(32).toString('hex');
const UNKNOWN_TOKEN = randomBytes(32).toString('hex');
const EVERY_ROLE = ['override-approver', 'knowledge-writer', 'proxy-writer'];

const AUDIT_DISPATCHES_URL = '/api/v1/nlp/audit/dispatches';

const sha256 = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });
const identity = (userId: string, roles: string[]) => ({ userId, groups: [], source: 'token', roles });

const CALLERS = [
  { who: 'alice', token: ALICE_TOKEN, expected: identity('alice', ['override-approver']) },
  { who: 'bob', token: BOB_TOKEN, expected: identity('bob', []) },
  { who: 'the shared token', token: SHARED_TOKEN, expected: identity('shared-token', EVERY_ROLE) },
];

function run(command: string, args: string[], input?: string, timeoutMs = 60_000): string {
  try {
    return execFileSync(command, [`--kubeconfig=${KUBECONFIG}`, '--namespace', NAMESPACE, ...args], {
      encoding: 'utf-8',
      input,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: timeoutMs,
    });
  } catch (error) {
    const failure = error as { stderr?: string; message: string };
    throw new Error(`\`${command} ${args.join(' ')}\` failed:\n${(failure.stderr || failure.message).trim()}`);
  }
}

const kubectl = (args: string[], input?: string): string => run('kubectl', args, input);
const helm = (args: string[]): string => run('helm', args, undefined, HELM_PROCESS_TIMEOUT_MS);
/** Retries until the check passes, from a hook as well as from a test (expect.poll works in a test only). */
const eventually = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 120_000, interval: 2000 });
const releaseValues = (): unknown => JSON.parse(helm(['get', 'values', RELEASE, '--all', '-o', 'json']));

describe('Named callers on a deployed server', () => {
  const client = new HttpRestApiClient({ baseUrl: process.env.MCP_BASE_URL || INGRESS_MCP_BASE_URL });
  let baselineRevision = 0;
  let baselineValues: unknown;

  const version = (token: string) => client.get('/api/v1/version', bearer(token));

  /** One JSON-RPC message to /mcp. A request is answered as a short event stream, whose first `data:` line is the answer. */
  async function mcp(token: string, message: Record<string, unknown>, sessionId?: string) {
    const response = await client.post('/mcp', { jsonrpc: '2.0', ...message }, {
      ...bearer(token),
      Accept: 'application/json, text/event-stream',
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    });
    const data = typeof response.data === 'string' ? /^data: (.*)$/m.exec(response.data)?.[1] : undefined;
    const headers = (response as unknown as { headers?: Record<string, string> }).headers;
    return { response, sessionId: headers?.['mcp-session-id'], message: data ? JSON.parse(data) : undefined };
  }

  async function openSession(token: string): Promise<string> {
    const { sessionId } = await mcp(token, {
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'per-caller-integration-test', version: '1.0.0' } },
    });
    expect(sessionId).toEqual(expect.any(String));
    await mcp(token, { method: 'notifications/initialized' }, sessionId);
    return sessionId as string;
  }

  /** The result of one manageKnowledge call: `isError` when the caller is refused, else the tool's JSON in `content`. */
  async function manageKnowledge(token: string, sessionId: string, args: Record<string, unknown>) {
    const { message } = await mcp(token, { id: 3, method: 'tools/call', params: { name: 'manageKnowledge', arguments: args } }, sessionId);
    return message.result as { isError?: boolean; content: Array<{ text: string }> };
  }

  async function mcpIdentity(token: string, sessionId: string): Promise<unknown> {
    const { message } = await mcp(token, { id: 2, method: 'tools/call', params: { name: 'version', arguments: {} } }, sessionId);
    return JSON.parse(message.result.content[0].text).identity;
  }

  /** A createIntent result signed as resolveIntent signs one it holds as inferred, a hold `override: true` lifts. */
  const heldCreate = (label: string) =>
    withSignedVerdict(
      {
        resolved: true,
        requestId: `per-caller-${label}-${RUN_ID}`,
        operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.9, reason: 'defined' },
        requestBody: { name: `per-caller-${label}-${RUN_ID}`, description: 'Created by the per-caller authentication integration test' },
      },
      { withheld: ['OPERATION_INFERRED'] }
    );

  const override = (token: string, resolveResult: unknown, confirmationToken?: string) =>
    client.post(DISPATCH_URL, { resolveResult, override: true, confirmationToken }, bearer(token));

  /** alice overrides and confirms; answers the id the stub IC-MS gave the new intent. */
  async function createWithOverride(resolveResult: unknown): Promise<string> {
    const asked = await override(ALICE_TOKEN, resolveResult);
    expect(asked).toMatchObject({ data: { result: { status: 'needs_confirmation' } } });
    const done = await override(ALICE_TOKEN, resolveResult, asked.data.result.confirmationToken);
    expect(done).toMatchObject({ data: { result: { status: 'dispatched', response: { status: 201 } } } });
    return done.data.result.response.body.id;
  }

  /** The names of the intents the stub IC-MS holds, read through dispatchIntent. */
  async function storedIntentNames(): Promise<unknown[]> {
    const listIntents = withSignedVerdict({
      resolved: true,
      operation: { service: 'ic-ms', operation: 'listIntents', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined' },
    });
    const listed = await client.post(DISPATCH_URL, { resolveResult: listIntents }, bearer(BOB_TOKEN));
    expect(listed).toMatchObject({ data: { result: { status: 'dispatched', response: { status: 200 } } } });
    return listed.data.result.response.body.map((intent: { name?: string }) => intent.name);
  }

  beforeAll(async () => {
    const [latest] = JSON.parse(helm(['history', RELEASE, '--max', '1', '-o', 'json'])) as Array<{ revision: number; status: string }>;
    expect(latest.status).toBe('deployed');
    baselineRevision = latest.revision;
    baselineValues = releaseValues();

    const callers = {
      callers: [
        { id: 'alice', tokenSha256: [sha256(ALICE_TOKEN)], roles: ['override-approver'] },
        { id: 'bob', tokenSha256: [sha256(BOB_TOKEN)] },
        { id: 'curator', tokenSha256: [sha256(CURATOR_TOKEN)], roles: ['knowledge-writer'] },
      ],
    };
    // The file goes in on stdin: hashes only, and nothing on a command line.
    kubectl(
      ['apply', '-f', '-'],
      JSON.stringify({ apiVersion: 'v1', kind: 'Secret', metadata: { name: CALLERS_SECRET }, stringData: { 'callers.json': JSON.stringify(callers) } })
    );
    helm([
      'upgrade', RELEASE, './charts', '--reuse-values',
      '--set', `callerAuth.existingSecret=${CALLERS_SECRET}`,
      '--set-json', `callerAuth.sharedToken.roles=${JSON.stringify(EVERY_ROLE)}`,
      '--wait', `--timeout=${HELM_WAIT_TIMEOUT}`,
    ]);
    // The ingress can still send a request to the pod that is going away for a moment after the rollout.
    await eventually(async () => expect((await version(ALICE_TOKEN)).data?.result?.identity?.userId).toBe('alice'));
  }, 600_000);

  afterAll(async () => {
    try {
      if (baselineRevision) {
        helm(['rollback', RELEASE, String(baselineRevision), '--wait', `--timeout=${HELM_WAIT_TIMEOUT}`]);
        expect(releaseValues()).toEqual(baselineValues);
        // Back to single-token mode: the shared token is anonymous again, and a named token is nobody.
        await eventually(async () => expect((await version(SHARED_TOKEN)).data?.result?.identity?.userId).toBe('anonymous'));
        await eventually(async () => expect((await version(ALICE_TOKEN)).success).toBe(false));
      }
    } finally {
      kubectl(['delete', 'secret', CALLERS_SECRET, '--ignore-not-found']);
    }
  }, 600_000);

  test.each(CALLERS)('$who reads its own identity over REST', async ({ token, expected }) => {
    expect(await version(token)).toMatchObject({ success: true, data: { result: { identity: expected } } });
  }, 120_000);

  test('each reads its own identity over MCP, with all the sessions open at once', async () => {
    const sessions = await Promise.all(CALLERS.map(({ token }) => openSession(token)));
    const answers = await Promise.all(CALLERS.map(({ token }, index) => mcpIdentity(token, sessions[index])));
    expect(answers).toEqual(CALLERS.map(({ expected }) => expected));
  }, 300_000);

  test('a token that matches nobody is 401 over REST and MCP, and is not repeated', async () => {
    const rest = await version(UNKNOWN_TOKEN);
    const overMcp = await mcp(UNKNOWN_TOKEN, { id: 1, method: 'tools/list' });

    for (const response of [rest, overMcp.response]) {
      expect(response).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED', message: 'Invalid authentication token.' } });
      expect(JSON.stringify(response)).not.toContain(UNKNOWN_TOKEN);
    }
  }, 120_000);

  test('the audit rows name who resolved and who dispatched', async () => {
    const resolved = await client.post(NLP_URL, { intent: `attribution check ${RUN_ID}: nothing to create` }, bearer(ALICE_TOKEN));
    const result = resolved.data?.result;
    expect(result?.requestId).toEqual(expect.any(String));

    // A dry run writes nothing downstream, whatever the resolution was; its audit row is written like any other.
    await client.post(DISPATCH_URL, { resolveResult: result, dryRun: true }, bearer(BOB_TOKEN));

    // Read past the audit response cache, and until both writes have landed.
    await expect
      .poll(async () => (await client.get(`${AUDIT_RESOLUTIONS_URL}/${result.requestId}`, { ...bearer(BOB_TOKEN), 'Cache-Control': 'no-cache' })).data, {
        timeout: 60_000,
        interval: 2000,
      })
      .toMatchObject({ resolution: { caller_id: 'alice' }, dispatches: [{ caller_id: 'bob' }] });
  }, 600_000);

  test('override: true is refused without override-approver and sends nothing, accepted with it, and the rows say who', async () => {
    const resolveResult = heldCreate('override');
    const { name } = resolveResult.requestBody;

    expect(await override(BOB_TOKEN, resolveResult)).toMatchObject({
      data: { result: { status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED', message: expect.stringContaining('override-approver') } } },
    });
    expect(await storedIntentNames()).not.toContain(name);

    await createWithOverride(resolveResult);
    expect((await storedIntentNames()).filter((stored) => stored === name)).toEqual([name]);

    const url = `${AUDIT_DISPATCHES_URL}?resolutionRequestId=${resolveResult.requestId}`;
    await expect
      .poll(async () => (await client.get(url, { ...bearer(BOB_TOKEN), 'Cache-Control': 'no-cache' })).data?.dispatches, {
        timeout: 60_000,
        interval: 2000,
      })
      .toEqual(
        expect.arrayContaining([
          expect.objectContaining({ caller_id: 'bob', override_accepted: false, outcome: 'rejected' }),
          expect.objectContaining({ caller_id: 'alice', override_accepted: true, outcome: 'needs_confirmation' }),
          expect.objectContaining({ caller_id: 'alice', override_accepted: true, outcome: 'dispatched' }),
        ])
      );
  }, 600_000);

  test('a proxy write is refused without proxy-writer and changes nothing, and is forwarded with it', async () => {
    const id = await createWithOverride(heldCreate('proxy'));
    const path = `/intentManagement/v5/intent/${id}`;
    // Reads are open to a caller with no role.
    const before = await client.get(path, bearer(BOB_TOKEN));
    expect(before).toMatchObject({ success: true, data: { etag: expect.any(String) } });
    const ifMatch = { 'If-Match': before.data.etag };

    const forbidden = { success: false, error: { code: 'FORBIDDEN', message: expect.stringContaining('proxy-writer') } };
    expect(await client.delete(path, { ...bearer(BOB_TOKEN), ...ifMatch })).toMatchObject(forbidden);
    expect(await client.get(path, { ...bearer(BOB_TOKEN), 'X-HTTP-Method-Override': 'PATCH' })).toMatchObject(forbidden);
    // Same etag and no lifecycleStatus: neither refused request reached the stub.
    expect((await client.get(path, bearer(BOB_TOKEN))).data).toEqual(before.data);

    // The shared token has every role here.
    expect(await client.delete(path, { ...bearer(SHARED_TOKEN), ...ifMatch })).toMatchObject({
      success: true,
      data: { id, lifecycleStatus: 'Terminated' },
    });
  }, 600_000);

  test('changing the knowledge base needs knowledge-writer over REST and MCP; a caller without it still reads and dispatches', async () => {
    // A catalogue document is what a caller would write to define the specifications dispatch trusts (GitHub issue #431).
    const uriOf = (protocol: string) => `test:per-caller-${RUN_ID}/${protocol}/spec-identity-catalogue.md`;
    const overRest = { uri: uriOf('rest'), content: `Run ${RUN_ID}, over REST: how the transport team's on-call rota is handed over at the weekend.` };
    const overMcp = { uri: uriOf('mcp'), content: `Run ${RUN_ID}, over MCP: which colour of patch cable the laboratory uses, and who restocks them.` };
    const deleteUrl = `/api/v1/knowledge?uri=${encodeURIComponent(overRest.uri)}`;
    /** How many versions of a document are stored, read by a caller with no role. */
    const storedVersions = async (uri: string) =>
      (await client.get(`/api/v1/knowledge/versions?uri=${encodeURIComponent(uri)}`, { ...bearer(BOB_TOKEN), 'Cache-Control': 'no-cache' })).data?.versions?.length;

    const bobSession = await openSession(BOB_TOKEN);
    const curatorSession = await openSession(CURATOR_TOKEN);
    const forbidden = { success: false, error: { code: 'FORBIDDEN', message: expect.stringContaining('knowledge-writer') } };
    const refusedOverMcp = async (args: Record<string, unknown>) => {
      const result = await manageKnowledge(BOB_TOKEN, bobSession, args);
      expect(result).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('knowledge-writer') }] });
    };
    const acceptedOverMcp = async (args: Record<string, unknown>) => {
      const result = await manageKnowledge(CURATOR_TOKEN, curatorSession, args);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ success: true, operation: args.operation });
    };

    // Refused, and nothing is stored.
    expect(await client.post('/api/v1/knowledge', overRest, bearer(BOB_TOKEN))).toMatchObject(forbidden);
    await refusedOverMcp({ operation: 'ingest', ...overMcp });
    expect([await storedVersions(overRest.uri), await storedVersions(overMcp.uri)]).toEqual([0, 0]);

    // The caller who was refused can still dispatch: this dispatches listIntents as bob and checks that it went through.
    await storedIntentNames();

    expect(await client.post('/api/v1/knowledge', overRest, bearer(CURATOR_TOKEN))).toMatchObject({ success: true, data: { uri: overRest.uri } });
    await acceptedOverMcp({ operation: 'ingest', ...overMcp });
    expect([await storedVersions(overRest.uri), await storedVersions(overMcp.uri)]).toEqual([1, 1]);

    // Removing them needs the role too.
    expect(await client.delete(deleteUrl, bearer(BOB_TOKEN))).toMatchObject(forbidden);
    await refusedOverMcp({ operation: 'deleteByUri', uri: overMcp.uri });
    expect([await storedVersions(overRest.uri), await storedVersions(overMcp.uri)]).toEqual([1, 1]);

    expect(await client.delete(deleteUrl, bearer(CURATOR_TOKEN))).toMatchObject({ success: true });
    await acceptedOverMcp({ operation: 'deleteByUri', uri: overMcp.uri });
    expect([await storedVersions(overRest.uri), await storedVersions(overMcp.uri)]).toEqual([0, 0]);
  }, 900_000);

  // The nested afterAll puts the one-replica, per-caller release and the dispatch secret back, for whatever runs after it.
  describe('an MCP session belongs to the caller that opened it (#436)', () => {
    const SERVER_PODS = 'app.kubernetes.io/name=nlp-ms,app.kubernetes.io/instance=nlp-ms,app.kubernetes.io/component=server';
    const CHART_SECRET = 'nlp-ms-secrets';
    const SECRET_KEY = 'dispatch-token-secret';
    const SIGNED_ID = /^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/;
    const listTools = { id: 'list', method: 'tools/list' };
    const notFound = { success: false, error: { code: 'SESSION_NOT_FOUND' } };

    let perCallerRevision = 0;
    let dispatchSecret = '';
    let heldId = '';

    const sessionHeaders = (token: string, sessionId: string) => ({ ...bearer(token), 'Mcp-Session-Id': sessionId });
    const rolledOut = () => run('kubectl', ['rollout', 'status', 'deployment/nlp-ms', '--timeout=300s'], undefined, 330_000);
    const upgrade = (value: string) => helm(['upgrade', RELEASE, './charts', '--reuse-values', '--set', value, '--wait', `--timeout=${HELM_WAIT_TIMEOUT}`]);

    const serverPods = (): string[] =>
      (JSON.parse(kubectl(['get', 'pods', '-l', SERVER_PODS, '-o', 'json'])) as { items: Array<{ metadata: { name: string; deletionTimestamp?: string } }> }).items
        .filter((pod) => !pod.metadata.deletionTimestamp)
        .map((pod) => pod.metadata.name);

    /** The value of the dispatch secret, base64 as the Secret holds it. The object goes back on stdin. */
    function writeDispatchSecret(base64: string): void {
      const secret = JSON.parse(kubectl(['get', 'secret', CHART_SECRET, '-o', 'json'])) as { data: Record<string, string> };
      secret.data[SECRET_KEY] = base64;
      kubectl(['replace', '-f', '-'], JSON.stringify(secret));
    }

    function restartServer(): void {
      kubectl(['rollout', 'restart', 'deployment/nlp-ms']);
      rolledOut();
    }

    /** Every one of a few requests in a row, which the ingress spreads over the replicas, is served as alice. */
    const servedAsAlice = (sessionId: string) =>
      eventually(async () => {
        for (let request = 0; request < 4; request++) expect(await mcpIdentity(ALICE_TOKEN, sessionId)).toMatchObject({ userId: 'alice' });
      });

    /** On one replica, bob's request, cancellation, DELETE and GET are all answered as for an id nobody holds. */
    async function refusedToBob(sessionId: string): Promise<void> {
      for (const message of [listTools, { method: 'notifications/cancelled', params: { requestId: 2 } }]) {
        expect((await mcp(BOB_TOKEN, message, sessionId)).response).toMatchObject(notFound);
      }
      expect(await client.delete('/mcp', sessionHeaders(BOB_TOKEN, sessionId))).toMatchObject(notFound);
      expect(await client.get('/mcp', sessionHeaders(BOB_TOKEN, sessionId))).toMatchObject({ success: false, error: { message: 'HTTP 405: Empty response' } });
    }

    beforeAll(() => {
      const [latest] = JSON.parse(helm(['history', RELEASE, '--max', '1', '-o', 'json'])) as Array<{ revision: number }>;
      perCallerRevision = latest.revision;
      dispatchSecret = (JSON.parse(kubectl(['get', 'secret', CHART_SECRET, '-o', 'json'])) as { data: Record<string, string> }).data[SECRET_KEY];
    }, 120_000);

    afterAll(() => {
      writeDispatchSecret(dispatchSecret);
      // The first helm command after a failed upgrade must be the rollback, or the fallback flag it added stays.
      helm(['rollback', RELEASE, String(perCallerRevision), '--wait', `--timeout=${HELM_WAIT_TIMEOUT}`]);
      restartServer();
    }, 900_000);

    test('on one replica: another caller cannot use, cancel or end it, and its owner still can', async () => {
      heldId = await openSession(ALICE_TOKEN);
      expect(heldId).toMatch(SIGNED_ID);

      await refusedToBob(heldId);
      expect(await client.delete('/mcp', sessionHeaders(SHARED_TOKEN, heldId))).toMatchObject(notFound);

      await servedAsAlice(heldId);
      expect((await client.delete('/mcp', sessionHeaders(ALICE_TOKEN, heldId))).success).toBe(true);
      expect((await mcp(ALICE_TOKEN, listTools, heldId)).response).toMatchObject(notFound);
    }, 300_000);

    test('on two replicas: each serves it to its owner only, also the one that does not hold it', async () => {
      // Opened on the pod that the rollouts below replace: neither of the two replicas holds it.
      const unheldId = await openSession(ALICE_TOKEN);
      // Less CPU first, in an upgrade of its own, so that the three pods of the 1-to-2 rollout fit a 2-CPU node
      // (multi-replica-mcp-and-nonce.test.ts has the arithmetic).
      upgrade('resources.requests.cpu=50m');
      upgrade('replicaCount=2');
      rolledOut();
      await eventually(async () => expect(serverPods()).toHaveLength(2));
      heldId = await openSession(ALICE_TOKEN);

      for (const sessionId of [unheldId, heldId]) {
        await servedAsAlice(sessionId);
        for (let request = 0; request < 4; request++) expect((await mcp(BOB_TOKEN, listTools, sessionId)).response).toMatchObject(notFound);
      }
      // Both replicas refused bob the held session: the one that holds it and the one that checks the signature.
      const refusal = new RegExp(`MCP session refused.*"sessionRef":"${sha256(heldId).slice(0, 12)}","caller":"bob"`);
      await eventually(async () => {
        expect((await mcp(BOB_TOKEN, listTools, heldId)).response).toMatchObject(notFound);
        for (const pod of serverPods()) expect(kubectl(['logs', `pod/${pod}`, '-c', 'server', '--tail=500'])).toMatch(refusal);
      });
    }, 900_000);

    test('after the key changes an id is refused, and the client starts a new session', async () => {
      writeDispatchSecret(Buffer.from(randomBytes(32).toString('hex')).toString('base64'));
      restartServer();

      await eventually(async () => {
        for (let request = 0; request < 4; request++) expect((await mcp(ALICE_TOKEN, listTools, heldId)).response).toMatchObject(notFound);
      });
      const next = await openSession(ALICE_TOKEN);
      expect(next).toMatch(SIGNED_ID);
      await servedAsAlice(next);
    }, 900_000);
  });
});
