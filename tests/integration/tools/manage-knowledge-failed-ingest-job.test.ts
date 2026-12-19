/**
 * Integration Test: a failing knowledge-ingestion Job is reported promptly
 * (OpenSpec change poll-ingestion-job-until-complete, tasks 3.1 and 6.4)
 *
 * Scenario: POST /api/v1/knowledge with a document whose YAML frontmatter is valid but whose
 * body is empty after the frontmatter. Such a request passes every check that runs before a
 * Job is submitted: the REST gates (uri format, non-blank content, at least 50 characters
 * after trimming, src/interfaces/rest-api.ts:1314-1378) and the synchronous frontmatter
 * validation in src/tools/manage-knowledge.ts:178-199, which calls splitFrontmatter() and
 * validateFrontmatter() but never looks at the body. The ingest worker then rejects it:
 * ingestKnowledgeDocument() returns "Document body is empty after stripping frontmatter"
 * (src/core/knowledge-ingestion.ts:285-290) and src/jobs/knowledge-ingest-worker.ts:39-41
 * exits 1, so the pod fails; the manifest has backoffLimit 1 (restartPolicy Never), so the
 * Job retries once and then reports the Failed condition (reason BackoffLimitExceeded).
 * That is the only schema-valid public request traced to a Job that FAILS rather than an
 * ingest that is rejected before a Job exists. The other error paths of
 * ingestKnowledgeDocument() are either closed by earlier checks (missing content or uri:
 * rest-api.ts:1314-1358 and manage-knowledge.ts:148-160; malformed or schema-invalid
 * frontmatter, :276-282 and :292-303: the same two functions run synchronously at
 * manage-knowledge.ts:179-199) or depend on the environment, not on the request (plugin
 * unavailable :247, embeddings unavailable :254, Qdrant, plugin or embedding-provider
 * failures :308, :346-372, :395-403, :419, :466-497, :526-533).
 *
 * What this pins (observable behavior, not wiring):
 *   - the public response is INGEST_ERROR and its message starts with
 *     `Knowledge ingestion job did not complete`;
 *   - the message carries the pod diagnostics (both pods Failed, and the worker's own failure
 *     result for the failed pod, `; <pod> result: Document body is empty after stripping
 *     frontmatter ...`, which names the real cause) and says the Job reported the Failed
 *     condition;
 *   - the message carries no line of the worker's log (OpenSpec change
 *     ingest-job-failure-without-raw-log-tail, requirement "The failed-pod diagnostics carry the
 *     worker's result, never its log lines"; GitHub issue #400). The worker writes every log line
 *     as `[<ISO time>] <LEVEL> [KnowledgeIngestWorker] <message> <json data>`, and the first of
 *     them for this request is `Starting document ingestion {"requestId":...,"uri":...}`, before
 *     the result line. So the message holds none of `Starting document ingestion`,
 *     `KnowledgeIngestWorker` or an ISO timestamp. Before that change the message carried the last
 *     50 lines of the failed pod's log after `<pod> logs:`;
 *   - those log lines are in the SERVER log instead (same OpenSpec change, scenario "The tail is
 *     logged on the server only"; review CR-001): the test reads the log of every nlp-ms server pod
 *     (the request can be served by any replica) and asserts exactly ONE WARN line
 *     `Knowledge ingestion job failed pod log tail {json}` for this request. The Job has two Failed
 *     pods and only the first is logged. The line is found by the `requestId` of this test's own Job
 *     (its `requestId` label: the REST meta.requestId is not that id, see below), so no other
 *     concurrent test's warning can match, and its data is asserted: `requestId`, `jobName` (the
 *     Job found by URI), `namespace` and `pod` (the pod the caller's message names in
 *     `; <pod> result:`), and a `tail` that is one line of at most 4000 characters holding both the
 *     worker's result text and the `Starting document ingestion` line the caller no longer gets.
 *     The log can lag the response, so the read is repeated for up to 30 s before it is a failure;
 *   - the response arrives shortly after the Job's own Failed condition, not when the
 *     ingestion timeout (600 s) elapses. Before this change a crashed Job was reported only
 *     because the plugin killed the long `kubectl wait` at 30 s; a plain longer wait would
 *     have held this request for the full timeout, because `kubectl wait
 *     --for=condition=complete` does not return when a Job fails;
 *   - the Job that reported the Failed condition still exists once the error has been returned
 *     (OpenSpec change cancel-kb-work-when-caller-moves-on, requirement "A Job whose wait ended
 *     without a result is deleted", scenario "A Job that reported Failed is left in place"): the
 *     runner deletes a Job only when the wait ended on the timeout or on a failed status query,
 *     never for a Job that has already stopped, whose pods and logs stay for the 300 s TTL. This is
 *     asserted from the Job's real state, with `kubectl get jobs`, after the response has arrived.
 *     It is a guard, not a RED test: it holds before and after that change.
 *
 * Timing is measured from the Job's Failed condition, not from the request: how long the
 * two pod attempts take (image start, the Job controller's 10 s retry backoff) is the
 * cluster's business. Both timestamps come from the same node clock: the Job's
 * lastTransitionTime is set by the controller manager, meta.timestamp by the nlp-ms pod, so
 * no host clock skew is involved. The test cannot pin the 5 s poll interval itself (that is
 * pinned by the unit cases with fake timers). The status query carries no `--request-timeout`
 * (OpenSpec design D2, amended: with that flag kubectl in the plugin pod ignores its in-cluster
 * config and fails every query), so the plugin's own 30 s process limit is all that bounds one
 * query. The same 30 s limit applies to each of the two pod-diagnostic calls the runner makes
 * after a poll sees Failed (`kubectl get pods`, then `kubectl_logs`).
 *
 * What the response time after the Job's Failed condition is, per the OpenSpec spec requirement
 * "A failed Job ends the wait at once" and design D2 and D4:
 *   - normally (a healthy API server answers in milliseconds): within one 5 s poll interval
 *     plus the milliseconds of the two diagnostic calls;
 *   - at worst, 125 s at the defaults, and only when the API server is slow: a status query
 *     already in flight when the Job fails takes up to 30 s and shows the old state, the loop
 *     sleeps one 5 s interval and the next query takes up to 30 s (65 s of polling), then the
 *     two diagnostic calls take up to 30 s each (60 s more).
 * The 40 s bound below (2 x 10 s status-query allowance + 5 s poll interval + 15 s diagnostics
 * allowance) is therefore not a latency claim, and it does not prove the slow-API-server worst
 * case: this test never exercises that case and a run on a slow API server can exceed 40 s
 * without the wait being unbounded. It is a guard that holds on a healthy API server and
 * catches a wait that runs to the 600 s timeout or hangs, with room for a loaded runner. It
 * does not separate the old code from the new: in the live RED run the old code (the plugin
 * killing the long `kubectl wait` at 30 s) answered 17.2 s after the Job failed, inside this
 * bound. The old behavior is pinned by the message-tail assertion instead (`: the Job reported
 * the Failed condition`).
 *
 * No AI call decides any assertion here, so no memoization or AI-path guard is needed: the
 * duplicate-detection search that runs before the Job (rest-api.ts:1400-1494) can call the AI
 * reranker, but its failures are swallowed by the handler (a warning, then ingestion
 * proceeds), and the worker fails before it chunks or embeds anything. Nothing is written
 * to the knowledge base (it fails before reading or writing any chunk), so there is nothing
 * to clean up; the failed Job and pods expire after ttlSecondsAfterFinished (300 s). The URI
 * is unique per run. The Job is found by the exact KNOWLEDGE_INGESTION_URI value in its pod
 * template, not by name, because the manageKnowledge tool handler mints its own requestId
 * (src/interfaces/mcp.ts:271) and the REST meta.requestId is not the one the Job name and
 * requestId label are built from.
 *
 * The positive counterpart (the same kind of frontmatter WITH a body ingests successfully
 * through a Job) is already covered by manage-knowledge.test.ts, so it is not repeated here.
 *
 * The file name starts with `manage-knowledge` on purpose: CI's base-group-1 job selects files
 * by that name filter, so this file runs there without a workflow change; locally it is
 * registered in BATCH_KB (run-integration-tests.sh).
 */

import { describe, test, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import { IntegrationTest } from '../helpers/test-base.js';

// KNOWLEDGE_INGESTION_JOB_POLL_MS default; nothing in charts/ sets it.
const JOB_POLL_INTERVAL_MS = 5000;
// Budget for the two status queries around a Job failure in the 40 s guard below: a query in
// flight when the Job fails and the next one. The status query carries no `--request-timeout`
// (design D2, amended), so this is an allowance, not a kubectl bound: a healthy API server
// answers in milliseconds, and the plugin's 30 s process limit is the only hard limit on one
// query. The allowance is well below the 30 s each of the two queries can take when the API
// server is slow.
const STATUS_QUERY_ALLOWANCE_MS = 10000;
// Allowance for what follows the poll that sees Failed on a healthy API server: the pod
// diagnostics (one `kubectl get pods`, one `kubectl logs`, each a plugin call that takes
// milliseconds when healthy but has the plugin's 30 s limit, so up to 60 s on a slow API server,
// which this allowance does not cover), serialising the response, whole-second truncation of
// lastTransitionTime and a loaded CI runner.
const DIAGNOSTICS_ALLOWANCE_MS = 15000;
// The guard: 2 x 10 s + 5 s + 15 s = 40 s after the Job's Failed condition. It holds on a healthy
// API server and catches a wait that runs to the 600 s timeout or hangs. It is not a latency
// claim and does not prove the slow-API-server worst case of 125 s (see the file header:
// normally within one poll interval plus the milliseconds of the two diagnostic calls; 65 s of
// polling plus two diagnostic calls of up to 30 s each at worst, only when the API server is
// slow).
const MAX_RESPONSE_AFTER_FAILED_MS =
  2 * STATUS_QUERY_ALLOWANCE_MS + JOB_POLL_INTERVAL_MS + DIAGNOSTICS_ALLOWANCE_MS;

const NAMESPACE = 'nlp-ms';

// The warning the server writes once for the first Failed pod (describeJobFailureForDiagnostics in
// src/core/knowledge-ingestion-job.ts): `[<ISO time>] WARN [<component>] <message> <json data>`.
const FAILED_POD_TAIL_MESSAGE = 'Knowledge ingestion job failed pod log tail';
// MAX_LOGGED_FAILED_POD_TAIL_LENGTH: the logged tail is one line of at most this many characters, marker included.
const MAX_LOGGED_TAIL_LENGTH = 4000;
// The nlp-ms server pods, every replica: any of them can have served the request. The chart's Job and CronJob pods carry the
// name label too, with a component of their own, so the component label keeps them out: the read is strict, and `kubectl logs`
// of a pod whose container cannot be read yet is an error. The ingest worker's own pods carry `app=nlp-ms` instead.
const SERVER_POD_SELECTOR = 'app.kubernetes.io/name=nlp-ms,app.kubernetes.io/component=server';
// The log lags the response by at most a moment: read again every 2 s for up to 30 s before it is a failure.
const SERVER_LOG_WAIT_MS = 30000;
const SERVER_LOG_POLL_MS = 2000;
// Once the warning is seen, read once more after this settle so that a duplicate written a moment later is counted too.
const SERVER_LOG_SETTLE_MS = 2000;

interface FailedJob {
  name: string;
  failedAt: string;
  reason: string;
  /** The Job's `requestId` label: the id the server writes in its log lines for this request. */
  requestId: string;
}

/**
 * Finds the ingestion Job whose pod template carries exactly this URI and returns its name and
 * Failed condition. Uses jsonpath so only small fields come back (a full `-o json` of every
 * ingestion Job embeds each document's content twice, in the env and in the last-applied
 * annotation, which can exceed execSync's default 1 MiB buffer).
 */
async function findIngestionJobByUri(integrationTest: IntegrationTest, uri: string): Promise<FailedJob | undefined> {
  const jsonpath =
    '{range .items[*]}{.metadata.name}{"|"}' +
    '{.spec.template.spec.containers[0].env[?(@.name=="KNOWLEDGE_INGESTION_URI")].value}{"|"}' +
    '{.status.conditions[?(@.type=="Failed")].lastTransitionTime}{"|"}' +
    '{.status.conditions[?(@.type=="Failed")].reason}{"|"}' +
    '{.metadata.labels.requestId}{"\\n"}{end}';
  const output = await integrationTest.kubectl(
    `get jobs -n ${NAMESPACE} -l component=knowledge-ingestion -o jsonpath='${jsonpath}'`
  );
  for (const line of output.split('\n')) {
    const [name, jobUri, failedAt, reason, requestId] = line.split('|');
    if (name && jobUri === uri) {
      return { name, failedAt: failedAt ?? '', reason: reason ?? '', requestId: requestId ?? '' };
    }
  }
  return undefined;
}

/**
 * Every `Knowledge ingestion job failed pod log tail` line in the log of all nlp-ms server pods (the last 30 minutes).
 * `kubectl logs -l` needs `--tail=-1` (it defaults to the last 10 lines per pod) and `--max-log-requests` above the
 * replica count. A failed read throws with kubectl's message, so an empty result means no such line yet. kubectl writes to a
 * file, which keeps a long log out of the helper's 1 MiB exec buffer; a redirect, unlike a pipe, keeps kubectl's exit status.
 */
async function readFailedPodTailWarnings(integrationTest: IntegrationTest): Promise<string[]> {
  fs.mkdirSync('./tmp', { recursive: true });
  const logFile = `./tmp/failed-ingest-server-log-${process.pid}.log`;
  await integrationTest.kubectlStrict(
    `logs -n ${NAMESPACE} -l ${SERVER_POD_SELECTOR} --tail=-1 --since=30m --max-log-requests=10 > ${logFile}`
  );
  return fs.readFileSync(logFile, 'utf8').split('\n').filter((line) => line.includes(FAILED_POD_TAIL_MESSAGE));
}

/** The warnings of ONE request: the server writes its data as JSON, so the id is the exact `"requestId":"<id>"` field. */
function warningsForRequest(lines: string[], requestId: string): string[] {
  const requestIdField = `"requestId":${JSON.stringify(requestId)}`;
  return lines.filter((line) => line.includes(requestIdField));
}

/**
 * Waits for this request's warning to show up in the server log (up to SERVER_LOG_WAIT_MS) and returns its lines.
 * `others` are the warnings of OTHER requests seen on the last read, only to make a failure readable.
 */
async function waitForFailedPodTailWarnings(
  integrationTest: IntegrationTest,
  requestId: string
): Promise<{ lines: string[]; others: string[] }> {
  const deadline = Date.now() + SERVER_LOG_WAIT_MS;
  let all = await readFailedPodTailWarnings(integrationTest);
  while (warningsForRequest(all, requestId).length === 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, SERVER_LOG_POLL_MS));
    all = await readFailedPodTailWarnings(integrationTest);
  }
  if (warningsForRequest(all, requestId).length > 0) {
    await new Promise((resolve) => setTimeout(resolve, SERVER_LOG_SETTLE_MS));
    all = await readFailedPodTailWarnings(integrationTest);
  }
  const lines = warningsForRequest(all, requestId);
  return { lines, others: all.filter((line) => !lines.includes(line)) };
}

/** The `{json}` data after the message of a server log line, or `{}` when the line holds none that parses. */
function parseLoggedData(line: string): Record<string, unknown> {
  const dataStart = line.indexOf('{', line.indexOf(FAILED_POD_TAIL_MESSAGE) + FAILED_POD_TAIL_MESSAGE.length);
  try {
    const data: unknown = dataStart >= 0 ? JSON.parse(line.slice(dataStart)) : undefined;
    return typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

describe.concurrent('ManageKnowledge failed ingest Job Integration', () => {
  const integrationTest = new IntegrationTest();

  beforeAll(() => {
    // Nothing to clean: the failing ingest writes nothing to the knowledge base and the URI is
    // unique per run. Only make sure the Job lookup below targets the test cluster.
    expect(process.env.KUBECONFIG).toContain('kubeconfig-test.yaml');
  });

  describe('Failing Job', () => {
    test('should fail the ingest with INGEST_ERROR shortly after the Job reports Failed when the document body is empty after its frontmatter', async () => {
      const testId = Date.now();
      const testUri = `ingestfail-${testId}:docs/empty-body-${testId}.md`;
      const content = `---
type: kb-index
title: Empty body ingest fixture ${testId}
description: Fixture with valid frontmatter and no body text, so the ingest worker has nothing to chunk.
tags: [test]
timestamp: '2026-11-23'
scope: internal
---
`;

      const requestStartedAt = Date.now();
      const ingestResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: testUri,
        content,
      });
      const requestElapsedMs = Date.now() - requestStartedAt;

      // Look the Job up and log the timing BEFORE asserting, so that a failing run still shows
      // when the Job failed relative to when the response arrived.
      const job = await findIngestionJobByUri(integrationTest, testUri);
      const respondedAt: string | undefined = ingestResponse.meta?.timestamp;
      const responseAfterFailedMs =
        job?.failedAt && respondedAt ? Date.parse(respondedAt) - Date.parse(job.failedAt) : undefined;
      console.log(
        `[failed-ingest] job=${job?.name} requestElapsedMs=${requestElapsedMs} ` +
          `jobFailedAt=${job?.failedAt || 'none'} jobFailedReason=${job?.reason || 'none'} respondedAt=${respondedAt} ` +
          `responseAfterFailedMs=${responseAfterFailedMs} boundMs=${MAX_RESPONSE_AFTER_FAILED_MS}`
      );

      // ============ The public response ============
      const ingestDump = `Ingest: ${JSON.stringify(ingestResponse, null, 2)}`;
      expect(ingestResponse, ingestDump).toMatchObject({
        success: false,
        error: {
          code: 'INGEST_ERROR',
          message: expect.stringMatching(/^Knowledge ingestion job did not complete/),
        },
      });
      // The existing pod diagnostics: both attempts (backoffLimit 1 means one retry) failed, and each says why its
      // container ended (GitHub issue #620).
      expect(ingestResponse, ingestDump).toMatchObject({
        error: { message: expect.stringMatching(/\(pods: \S+=Failed\/Error \S+=Failed\/Error[;)]/) },
      });
      // ... and the worker's own result, which names the real cause.
      expect(ingestResponse, ingestDump).toMatchObject({
        error: { message: expect.stringContaining('Document body is empty after stripping frontmatter') },
      });
      // The worker's failure result is labelled with the pod it came from: `; <pod> result: <message>`.
      expect(ingestResponse, ingestDump).toMatchObject({
        error: { message: expect.stringMatching(/; \S+ result: Document body is empty after stripping frontmatter/) },
      });
      // No line of the worker's log reaches the caller: not the INFO line the worker writes before
      // it fails, not its component name, and not the ISO timestamp every log line starts with.
      expect(ingestResponse, ingestDump).toMatchObject({
        error: { message: expect.not.stringContaining('Starting document ingestion') },
      });
      expect(ingestResponse, ingestDump).toMatchObject({
        error: { message: expect.not.stringContaining('KnowledgeIngestWorker') },
      });
      expect(ingestResponse, ingestDump).toMatchObject({
        error: { message: expect.not.stringMatching(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/) },
      });
      // The new tail: the wait ended because the Job reported the Failed condition (not because a
      // process was killed or a timeout elapsed).
      expect(ingestResponse, ingestDump).toMatchObject({
        error: { message: expect.stringMatching(/: the Job reported the Failed condition$/) },
      });

      // ============ The Job itself failed, was left in place, and the response followed it closely ============
      // The lookup above ran after the response arrived, seconds after the Job failed and far inside
      // the 300 s ttlSecondsAfterFinished, so a missing Job here was deleted by the runner. A Job that
      // reported Failed must be left in place (its pods and logs stay for the TTL); only a Job whose
      // wait timed out or whose status query failed is deleted.
      expect(
        job,
        `Expected the Failed ingestion Job in ${NAMESPACE} whose KNOWLEDGE_INGESTION_URI is ${testUri} to still exist after the error was returned: ` +
          `the runner must not delete a Job that reported the Failed condition (it is deleted only after a timeout or a failed status query), ` +
          `and the 300 s ttlSecondsAfterFinished cannot have elapsed yet`
      ).toBeDefined();
      expect(job, `Job ${job?.name} has no Failed condition`).toMatchObject({
        failedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/),
        reason: 'BackoffLimitExceeded',
      });
      expect(
        responseAfterFailedMs,
        `The ingest response came ${responseAfterFailedMs} ms after Job ${job?.name} reported Failed; ` +
          `expected at most ${MAX_RESPONSE_AFTER_FAILED_MS} ms (two ${STATUS_QUERY_ALLOWANCE_MS} ms status-query allowances + ` +
          `one ${JOB_POLL_INTERVAL_MS} ms poll interval + ${DIAGNOSTICS_ALLOWANCE_MS} ms allowance), ` +
          `not the ingestion timeout`
      ).toBeLessThanOrEqual(MAX_RESPONSE_AFTER_FAILED_MS);

      // ============ The server log holds what the caller no longer gets (CR-001) ============
      // The caller's message names the pod whose log tail the server logs: `; <pod> result: <message>`.
      const failedPod = /; (\S+) result: /.exec(ingestResponse.error?.message ?? '')?.[1];
      expect(failedPod, `No \`; <pod> result:\` in the caller's message, so the failed pod is unknown: ${ingestDump}`).toBeDefined();
      // This request is found by the id of its own Job (its requestId label, read above by the unique URI), so no
      // warning another concurrent test caused can match; the REST meta.requestId is not that id (see the file header).
      expect(job, `Job ${job?.name} has no requestId label to find its warning in the server log by`).toMatchObject({
        requestId: expect.stringMatching(/\S/),
      });
      const requestId = job?.requestId ?? '';

      const { lines: warningLines, others } = await waitForFailedPodTailWarnings(integrationTest, requestId);
      const warningDump =
        `Server log lines (all nlp-ms server pods, last 30 minutes) with "${FAILED_POD_TAIL_MESSAGE}" and requestId ${requestId}: ` +
        `${warningLines.length}${warningLines.length ? `\n${warningLines.map((line) => line.slice(0, 600)).join('\n')}` : ''}\n` +
        `Warnings of other requests in that log: ${others.length}` +
        `${others.length ? `\n${others.map((line) => line.slice(0, 300)).join('\n')}` : ''}`;
      // Exactly one: the Job has two Failed pods, and only the first one's log is written.
      expect(
        warningLines,
        `Expected exactly one "${FAILED_POD_TAIL_MESSAGE}" warning for requestId ${requestId} (Job ${job?.name}, failed pod ${failedPod}) ` +
          `in the server log within ${SERVER_LOG_WAIT_MS} ms of the response.\n${warningDump}`
      ).toHaveLength(1);

      const warningLine = warningLines[0];
      const warningData = parseLoggedData(warningLine);
      // A warning, in the server's own line format: `[<ISO time>] WARN [<component>] <message> {json}` (no timestamp is asserted).
      expect({ line: warningLine }, warningDump).toMatchObject({
        line: expect.stringMatching(/^\[[^\]]+\] WARN \[[^\]]+\] Knowledge ingestion job failed pod log tail \{/),
      });
      // The correlation fields: this request, this Job, this namespace, and the pod the caller's message names.
      expect(warningData, warningDump).toMatchObject({
        requestId,
        jobName: job?.name,
        namespace: NAMESPACE,
        pod: failedPod,
      });
      // The tail: the worker's own log, which the caller no longer gets (the message assertions above pin that side). It holds the
      // worker's result and the line the worker wrote before it, and it is ONE line: whitespace is collapsed, no newline remains.
      expect(warningData, warningDump).toMatchObject({
        tail: expect.stringContaining('Document body is empty after stripping frontmatter'),
      });
      expect(warningData, warningDump).toMatchObject({
        tail: expect.stringContaining('Starting document ingestion'),
      });
      expect(warningData, warningDump).toMatchObject({
        tail: expect.not.stringMatching(/[\r\n]/),
      });
      expect(
        (warningData.tail as string).length,
        `The logged tail is ${(warningData.tail as string).length} characters; at most ${MAX_LOGGED_TAIL_LENGTH} are written`
      ).toBeLessThanOrEqual(MAX_LOGGED_TAIL_LENGTH);
    }, 300000);
  });
});
