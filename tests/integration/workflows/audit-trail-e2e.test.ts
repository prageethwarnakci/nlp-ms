/**
 * Integration Test: Audit Trail End-to-End (PRD #40)
 *
 * Full lifecycle: resolve -> audit row written -> query returns it -> cache
 * HIT on repeat -> Cache-Control: no-cache bypasses it -> dispatch ->
 * correlated dispatch row appears in the joined view.
 *
 * Issue #237 Phase 1 (OpenSpec change audit-accepted-dispatch-overrides): every dispatch row also says
 * whether an override was accepted, what readiness the caller posted, which target and request path the
 * call named, and any supplied-versus-catalogue class mismatch. Those five columns come back through the
 * same GET /api/v1/nlp/audit/dispatches, as raw snake_case columns.
 *
 * Requires the same infrastructure the rest of the suite assumes (real
 * cluster, real HTTP), plus this PRD's additions: CNPG Postgres
 * (postgres.enabled) and Redis (cache.enabled) — both default true in
 * charts/values.yaml, so no extra chart flags are needed to exercise this.
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { deleteAllKnowledge } from '../helpers/kb-delete-all.js';
import * as fs from 'fs';
import * as path from 'path';
import { withSignedVerdict } from '../tools/helpers/signed-dispatch-verdict.js';

const RESOLUTIONS_URL = '/api/v1/nlp/resolutions';
const DISPATCH_URL = '/api/v1/nlp/dispatches';
const AUDIT_RESOLUTIONS_URL = '/api/v1/nlp/audit/resolutions';
const AUDIT_DISPATCHES_URL = '/api/v1/nlp/audit/dispatches';

describe('Audit Trail End-to-End', () => {
  const integrationTest = new IntegrationTest();

  /**
   * Each CI matrix job gets its own isolated, freshly-provisioned Qdrant
   * with no pre-loaded KB content (the qdrant test-fixture image only bakes
   * in `capabilities`/`policies` collections, not `knowledge-base` — the
   * fixture predates the 2026-07-11 narrowing that removed those tools'
   * consumers from nlp-ms). Every test file whose assertions depend on
   * resolveIntent actually succeeding (not just returning *a* response)
   * must ingest its own KB data first, matching the pattern already
   * established in intent-resolution.test.ts's ingestKbData().
   */
  async function ingestKbData(): Promise<void> {
    const kbBase = path.resolve(process.cwd(), 'examples/knowledgebase/im/baseline/nlp-kb');

    const locationRegistry = fs.readFileSync(path.join(kbBase, 'location-registry.md'), 'utf-8');
    const locResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
      uri: 'https://x/nlp-kb/location-registry.md',
      content: locationRegistry,
    });
    expect(locResponse?.success, `Ingest location-registry.md: ${JSON.stringify(locResponse)}`).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 2000));

    const domains = ['load-balancer', 'surgical-slice'];
    for (const domain of domains) {
      for (const doc of ['resolution-config.md', 'spec-identity-catalogue.md']) {
        const content = fs.readFileSync(path.join(kbBase, domain, doc), 'utf-8');
        const response = await integrationTest.httpClient.post('/api/v1/knowledge', {
          uri: `https://x/${domain}/${doc}`,
          content,
        });
        expect(response?.success, `Ingest ${domain}/${doc}: ${JSON.stringify(response)}`).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  }

  beforeAll(async () => {
    const kubeconfig = process.env.KUBECONFIG;
    expect(kubeconfig).toContain('kubeconfig-test.yaml');

    // Wipe first: a prior batch run against a reused cluster (--skip-cluster)
    // may have left KB documents behind — see the same guard in
    // intent-resolution.test.ts's beforeAll. A failed delete-all stops here
    // with its own response (#371).
    await deleteAllKnowledge(integrationTest.httpClient);
    await ingestKbData();
  }, 300_000);

  test('resolve writes an audit row queryable by requestId, and its KB search does not trigger reranking (#145)', async () => {
    // Issue #145 / PR #146: resolveIntent's AI tool loop calls
    // kbSearchExecutor (src/tools/intent-resolution.ts), which now passes
    // `rerank: false` to searchKnowledgeBase() deliberately -- see
    // openspec/changes/archive/2026-09-15-okf-hybrid-retrieval-reranking/design.md's
    // Decision 1 "Superseded in part (2026-09-27, issue #145 / PR #146)":
    // on Copilot gpt-5-mini, reranking each of the loop's 3-4 KB searches
    // cost 7-30s apiece and pushed this very test from 49s to 124s, past
    // its 120s timeout. askQueries and manageKnowledge search are
    // unaffected and stay reranked (see
    // manage-knowledge.test.ts's "Hybrid Retrieval Reranking" describe
    // block for that still-reranked path).
    //
    // rerankCandidates() (src/tools/knowledge-rerank.ts) is the only
    // producer of the literal string "knowledge-rerank" in this pod's
    // stdout: either a `[knowledge-rerank]` logger.warn(...) line on
    // failure/timeout, or (DEBUG_NLP_MS=true, always set for this cluster
    // — run-integration-tests.sh's helm extraEnv values file) a
    // "🐛 DEBUG: AI interaction logged to tmp/debug-ai/..._knowledge-rerank_*.md"
    // line on every attempt, success or failure (provider-debug-utils.ts's
    // debugLogInteraction/debugLogPromptOnly). Bounding a window to this
    // specific call's own "Resolving intent" -> "Resolution complete" log
    // lines (handleResolveIntentTool, src/tools/intent-resolution.ts) and
    // asserting neither form appears inside it is therefore a real,
    // non-flaky signal that no rerank call was made -- not just a latency
    // budget.
    //
    // A before/after line-count diff was tried first and does NOT work:
    // `kubectl logs -l <selector>` (unlike `logs deploy/<name>` or
    // `logs <pod>`) defaults to `--tail=10` per matched pod, so both the
    // "before" and "after" fetch returned the same last-10-lines window
    // regardless of how much the pod actually logged in between --
    // confirmed live in CI run 36290408480 (job 108539915518): the resolve
    // itself sped up to 18s as expected, but the diff's "captured 0 new
    // lines" made the non-vacuousness check fail every time. `--tail=-1`
    // below explicitly requests the full available log instead of that
    // per-pod default (see tests/integration/tools/manage-knowledge.test.ts's
    // own `logs -n nlp-ms deploy/nlp-ms --since=10m --tail=500` for the
    // established "bounded but generous" precedent this follows), and the
    // window is anchored to this call's own two log lines rather than a
    // line-count snapshot, so it isn't sensitive to the tail default at
    // all once fetched.
    const resolveResponse = await integrationTest.httpClient.post(RESOLUTIONS_URL, {
      intent: 'create load balancer in Sydney DC', submit: true,
    });
    const result = (resolveResponse as any)?.data?.result;
    expect(result?.resolved).toBe(true);
    expect(typeof result?.requestId).toBe('string');

    // Strict, so a failed read fails with kubectl's message and the capture is never partial. The server pods only: the chart's
    // CronJob and Job pods carry app.kubernetes.io/name=nlp-ms too, and `kubectl logs` of a pod whose container cannot be read
    // yet is an error. kubectl writes to a file, which keeps the whole log out of the helper's 1 MiB exec buffer.
    fs.mkdirSync('./tmp', { recursive: true });
    const logFile = `./tmp/audit-trail-server-log-${process.pid}.log`;
    await integrationTest.kubectlStrict(
      `logs -n nlp-ms -l app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server --tail=-1 > ${logFile}`
    );
    const logs = fs.readFileSync(logFile, 'utf8');
    const lines = logs.split('\n');
    const requestIdMarker = `"requestId":"${result.requestId}"`;
    const startIndex = lines.findIndex((line) => line.includes('Resolving intent') && line.includes(requestIdMarker));
    const endIndex = lines.findIndex((line) => line.includes('Resolution complete') && line.includes(requestIdMarker));

    // Sanity check the capture window itself: both boundary lines must
    // actually be found, or a broken/empty capture would make the "no
    // rerank lines" assertion below vacuously true.
    expect(
      startIndex,
      `Expected a "Resolving intent" log line for requestId ${result.requestId} (log capture may be broken) -- ` +
        `captured ${lines.length} total lines, last 20:\n${lines.slice(-20).join('\n')}`
    ).toBeGreaterThanOrEqual(0);
    expect(
      endIndex,
      `Expected a "Resolution complete" log line for requestId ${result.requestId} (log capture may be broken) -- ` +
        `captured ${lines.length} total lines, last 20:\n${lines.slice(-20).join('\n')}`
    ).toBeGreaterThanOrEqual(0);
    expect(endIndex, 'Expected "Resolution complete" to appear after "Resolving intent"').toBeGreaterThanOrEqual(startIndex);

    const windowLines = lines.slice(startIndex, endIndex + 1);
    const rerankLines = windowLines.filter((line) => line.includes('knowledge-rerank'));
    expect(
      rerankLines,
      `Expected no reranking activity during resolveIntent's KB search (rerank: false, #145), found:\n${rerankLines.join('\n')}`
    ).toHaveLength(0);

    // Audit writes are synchronous with the call, but not in the same
    // transaction as the HTTP response — allow a short settle window.
    await new Promise((resolve) => setTimeout(resolve, 500));

    const auditResponse = await integrationTest.httpClient.get(`${AUDIT_RESOLUTIONS_URL}/${result.requestId}`);
    expect(auditResponse).toMatchObject({
      success: true,
      data: {
        resolution: expect.objectContaining({
          request_id: result.requestId,
          human_expression: 'create load balancer in Sydney DC',
          resolved: true,
          spec_id: result.specification?.specId,
        }),
        dispatches: [],
      },
    });
  }, 120_000);

  test('resolutions list filters by domainKey and reflects the row written above', async () => {
    const resolveResponse = await integrationTest.httpClient.post(RESOLUTIONS_URL, {
      intent: 'create surgical slice in Sydney', submit: true,
    });
    const result = (resolveResponse as any)?.data?.result;
    expect(result?.resolved).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 500));

    const listResponse = await integrationTest.httpClient.get(
      `${AUDIT_RESOLUTIONS_URL}?domainKey=${encodeURIComponent(result.constraints.serviceType)}&limit=50`
    );
    expect(listResponse.success).toBe(true);
    const rows = (listResponse as any).data.resolutions;
    expect(rows.some((row: any) => row.request_id === result.requestId)).toBe(true);
  }, 120_000);

  test('a resolved-then-dispatched (dry-run) intent shows the correlated dispatch in the joined view', async () => {
    const resolveResponse = await integrationTest.httpClient.post(RESOLUTIONS_URL, {
      intent: 'create surgical slice in Sydney', submit: true,
    });
    const result = (resolveResponse as any)?.data?.result;
    expect(result?.dispatch?.ready).toBe(true);

    const dispatchResponse = await integrationTest.httpClient.post(DISPATCH_URL, {
      resolveResult: result,
      confirmationToken: result.dispatch.confirmationToken,
      dryRun: true,
    });
    expect((dispatchResponse as any)?.data?.result?.status).toBe('dry_run');

    await new Promise((resolve) => setTimeout(resolve, 500));

    const auditResponse = await integrationTest.httpClient.get(`${AUDIT_RESOLUTIONS_URL}/${result.requestId}`);
    const dispatches = (auditResponse as any).data.dispatches;
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]).toMatchObject({
      // Issue #433: the dispatch row's own id is `disp_<ms>_<uuid v4>` (55 characters), no longer a short base-36
      // string two dispatches could draw alike. It is not the resolve call's id (`mcp_` or `rest_`), which is
      // `resolution_request_id` below.
      request_id: expect.stringMatching(/^disp_\d{13}_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      resolution_request_id: result.requestId,
      outcome: 'dry_run',
      // A real resolve result posted back with its own token and no override: not an override, and the
      // readiness recorded is the `dispatch.ready: true` resolveIntent produced.
      override_accepted: false,
      posted_dispatch_ready: true,
    });

    const dispatchListResponse = await integrationTest.httpClient.get(
      `${AUDIT_DISPATCHES_URL}?resolutionRequestId=${encodeURIComponent(result.requestId)}`
    );
    expect((dispatchListResponse as any).data.dispatches).toHaveLength(1);
  }, 120_000);

  // A deleteIntent result as a caller could post it back without ever calling resolveIntent: held
  // (dispatch.ready false), inferred (confidence 0.5) and aimed at a target the caller names. Every
  // dispatch built from it returns before anything is sent downstream (a bootstrap needs_confirmation,
  // a dry run, a rejection), so this needs no AI provider, no knowledge base and no IC-MS.
  function forgedDeleteResult(requestId: string, victimId: string, confidence: number) {
    return {
      requestId,
      resolved: false,
      operation: {
        service: 'ic-ms',
        operation: 'deleteIntent',
        operationClass: 'destructive',
        inScope: true,
        confidence,
        reason: 'inferred',
        target: { id: victimId },
      },
      dispatch: { ready: false },
    };
  }

  // The same delete with a dispatch verdict signed as resolveIntent would sign a result held only because its operation is
  // inferred, the one hold an override lifts besides the warnings that offer it (issue #237 Phase 2,
  // tests/integration/tools/helpers/signed-dispatch-verdict.ts). Since Phase 2 only such a result's override is accepted.
  function inferredDeleteResult(requestId: string, victimId: string) {
    return withSignedVerdict({ ...forgedDeleteResult(requestId, victimId, 0.5), resolved: true }, { withheld: ['OPERATION_INFERRED'] });
  }

  test('an accepted override is recorded in its dispatch audit row; a dry run without override, a rejected override and a forged result\'s override are not (#237)', async () => {
    const runId = Date.now();
    const victimId = `victim-${runId}`;
    const victimPath = `/intentManagement/v5/intent/${victimId}`;
    const acceptedRequestId = `override-audit-accepted-${runId}`;
    const dryRunRequestId = `override-audit-dry-run-${runId}`;
    const rejectedRequestId = `override-audit-rejected-${runId}`;
    const forgedRequestId = `override-audit-forged-${runId}`;

    const [accepted, dryRun, rejected, forged] = await Promise.all([
      // Override on a result held for an inferred operation, no token: the call bootstraps a confirmation and sends nothing.
      integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: inferredDeleteResult(acceptedRequestId, victimId),
        override: true,
      }),
      // The same held result, previewed with no override: the facts match the accepted row, the flag does not.
      integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: forgedDeleteResult(dryRunRequestId, victimId, 0.5),
        dryRun: true,
      }),
      // An override the service refuses (confidence 0): rejected before any request is built.
      integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: forgedDeleteResult(rejectedRequestId, victimId, 0),
        override: true,
      }),
      // Phase 2: an override of a result resolveIntent never signed is refused, whatever it posts.
      integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: forgedDeleteResult(forgedRequestId, victimId, 0.5),
        override: true,
      }),
    ]);

    expect(accepted).toMatchObject({
      success: true,
      data: { result: { status: 'needs_confirmation', operation: 'deleteIntent', request: { path: victimPath } } },
    });
    expect(dryRun).toMatchObject({
      success: true,
      data: { result: { status: 'dry_run', operation: 'deleteIntent', request: { path: victimPath } } },
    });
    expect(rejected).toMatchObject({
      success: true,
      data: { result: { status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED' } } },
    });
    expect(forged).toMatchObject({
      success: true,
      data: { result: { status: 'rejected', reason: 'VERDICT_MISSING', error: { code: 'OVERRIDE_NOT_ALLOWED' } } },
    });

    // The audit write is awaited before the HTTP response; the short settle window matches the tests above.
    await new Promise((resolve) => setTimeout(resolve, 500));

    const [acceptedRows, dryRunRows, rejectedRows, forgedRows] = await Promise.all(
      [acceptedRequestId, dryRunRequestId, rejectedRequestId, forgedRequestId].map((requestId) =>
        integrationTest.httpClient.get(`${AUDIT_DISPATCHES_URL}?resolutionRequestId=${encodeURIComponent(requestId)}`)
      )
    );

    expect(acceptedRows).toMatchObject({
      success: true,
      data: {
        total: 1,
        dispatches: [
          {
            resolution_request_id: acceptedRequestId,
            operation: 'deleteIntent',
            outcome: 'needs_confirmation',
            override_accepted: true,
            posted_dispatch_ready: false,
            target_id: victimId,
            request_path: victimPath,
            operation_class_mismatch: null,
          },
        ],
      },
    });
    expect(dryRunRows).toMatchObject({
      success: true,
      data: {
        total: 1,
        dispatches: [
          {
            resolution_request_id: dryRunRequestId,
            operation: 'deleteIntent',
            outcome: 'dry_run',
            override_accepted: false,
            posted_dispatch_ready: false,
            target_id: victimId,
            request_path: victimPath,
            operation_class_mismatch: null,
          },
        ],
      },
    });
    expect(rejectedRows).toMatchObject({
      success: true,
      data: {
        total: 1,
        dispatches: [
          {
            resolution_request_id: rejectedRequestId,
            operation: 'deleteIntent',
            outcome: 'rejected',
            override_accepted: false,
            // The two fields below describe the posted input, not the decision, so a rejected call records them too.
            posted_dispatch_ready: false,
            target_id: victimId,
            request_path: null,
            error_detail: { code: 'OVERRIDE_NOT_ALLOWED' },
          },
        ],
      },
    });
    expect(forgedRows).toMatchObject({
      success: true,
      data: {
        total: 1,
        dispatches: [
          {
            resolution_request_id: forgedRequestId,
            operation: 'deleteIntent',
            outcome: 'rejected',
            override_accepted: false,
            posted_dispatch_ready: false,
            target_id: victimId,
            request_path: null,
            error_detail: { code: 'OVERRIDE_NOT_ALLOWED', message: expect.stringContaining('no dispatch verdict') },
          },
        ],
      },
    });
  }, 60_000);

  // Issue #295 (OpenSpec change bound-dispatch-path-and-ai-id-trailing-dot): the stored row carries at most 1280 characters of
  // the request path, as it carries at most 128 of the target id (#284). The response keeps the whole path: only the record is cut.
  test('a long target id: the stored row keeps the first 1280 characters of the path and 128 of the id (#295)', async () => {
    const runId = Date.now();
    const longId = `long-${runId}-${'v'.repeat(2000)}`;
    const longPath = `/intentManagement/v5/intent/${longId}`;
    const requestId = `path-bound-${runId}`;

    const accepted = await integrationTest.httpClient.post(DISPATCH_URL, {
      resolveResult: inferredDeleteResult(requestId, longId),
      override: true,
    });
    expect(accepted).toMatchObject({
      success: true,
      data: { result: { status: 'needs_confirmation', operation: 'deleteIntent', request: { path: longPath } } },
    });

    // The audit write is awaited before the HTTP response; the short settle window matches the tests above.
    await new Promise((resolve) => setTimeout(resolve, 500));

    const rows = await integrationTest.httpClient.get(`${AUDIT_DISPATCHES_URL}?resolutionRequestId=${encodeURIComponent(requestId)}`);
    expect(rows).toMatchObject({
      success: true,
      data: {
        total: 1,
        dispatches: [
          {
            resolution_request_id: requestId,
            outcome: 'needs_confirmation',
            override_accepted: true,
            target_id: longId.slice(0, 128),
            request_path: longPath.slice(0, 1280),
          },
        ],
      },
    });
  }, 60_000);

  test('cache: repeat query is served from cache (X-Cache: HIT), Cache-Control: no-cache bypasses it', async () => {
    const resolveResponse = await integrationTest.httpClient.post(RESOLUTIONS_URL, {
      intent: 'create load balancer in Melbourne DC', submit: true,
    });
    const result = (resolveResponse as any)?.data?.result;
    await new Promise((resolve) => setTimeout(resolve, 500));

    const path = `${AUDIT_RESOLUTIONS_URL}/${result.requestId}`;
    const first = await integrationTest.httpClient.get(path) as any;
    expect(first.headers?.['x-cache']).toBe('MISS');
    expect(first.headers?.['cache-control']).toContain('no-store');

    const second = await integrationTest.httpClient.get(path) as any;
    expect(second.headers?.['x-cache']).toBe('HIT');
    expect(second.data).toEqual(first.data);

    const bypassed = await integrationTest.httpClient.get(path, { 'Cache-Control': 'no-cache' }) as any;
    expect(bypassed.headers?.['x-cache']).toBe('BYPASS');
  }, 120_000);

  test('negative: unknown requestId returns 404, not a crash', async () => {
    const response = await integrationTest.httpClient.get(`${AUDIT_RESOLUTIONS_URL}/does-not-exist-${Date.now()}`);
    expect(response.success).toBe(false);
    expect((response as any)?.error?.code).toBe('NOT_FOUND');
  }, 30_000);

  test('negative: malformed limit returns 400, not a crash', async () => {
    const response = await integrationTest.httpClient.get(`${AUDIT_RESOLUTIONS_URL}?limit=not-a-number`);
    expect(response.success).toBe(false);
    expect((response as any)?.error?.code).toBe('INVALID_QUERY');
  }, 30_000);

  test('negative: dispatches list with a targetService no dispatch matches returns an empty page, not an error', async () => {
    const response = await integrationTest.httpClient.get(
      `${AUDIT_DISPATCHES_URL}?resolutionRequestId=does-not-exist-${Date.now()}`
    );
    expect(response.success).toBe(true);
    expect((response as any).data).toEqual({ dispatches: [], total: 0 });
  }, 30_000);

  test('negative: dispatches list with a malformed limit returns 400, not a crash', async () => {
    const response = await integrationTest.httpClient.get(`${AUDIT_DISPATCHES_URL}?limit=not-a-number`);
    expect(response.success).toBe(false);
    expect((response as any)?.error?.code).toBe('INVALID_QUERY');
  }, 30_000);
});
