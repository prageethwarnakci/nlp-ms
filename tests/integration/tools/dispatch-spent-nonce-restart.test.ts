/**
 * Integration Test: a dispatch token and verdict spent before a server restart stay spent
 *
 * Endpoint: POST /api/v1/nlp/dispatches
 * Spec: openspec/changes/archive/2026-12-08-share-dispatch-spent-nonce-store (capability dispatch-confirmation-gate, scenarios "A token spent
 *       before a restart" and "A verdict spent before a restart"; design D9), GitHub issue #350
 *
 * Since #237 a confirmation token and a signed dispatch verdict are single-use: the first real dispatch spends both nonces.
 * Before this change they were spent in an in-process Map (src/tools/confirmation-tokens.ts), so a restart of the server
 * pod forgot every spend: the same token sent the same write again, and the same result earned a new bootstrap token. With
 * a Postgres audit database configured (CNPG in the test cluster) the spends are recorded there, so they outlive the pod.
 *
 * The test needs no live AI: it posts a hand-built ready createIntent result with a verdict signed by the shared helper
 * (helpers/signed-dispatch-verdict.ts), which gets a bootstrap token on its preview (#237 design D6). The cluster's dispatch
 * token secret is a fixed literal (run-integration-tests.sh), so the token and verdict still verify on the new pod, and only
 * the record of the spend decides the outcome. That is why the refusals below assert their exact codes: an INVALID_TOKEN
 * would also send nothing, and would say nothing about the spend.
 *
 * The restart proof runs under the explicit store mode (#421, OpenSpec change make-spent-nonce-store-mode-explicit, task 4.1):
 * the chart sets SPENT_NONCE_STORE=postgres on the server container when it configures Postgres, and the test reads that one
 * variable from the server process of the pod before the restart and of the new pod after it, so the Postgres store is the one
 * chosen by name and not only the one derived from POSTGRES_HOST being set.
 *
 * Observation rests on the REST responses and on the stub IC-MS (tests/integration/infrastructure/stub-ic-ms-server.js),
 * which runs in its own namespace and is not restarted, so its intent list shows how many creates reached it.
 *
 * It runs alone, in its own batch (BATCH_SPENT_NONCE, one worker) and its own CI job (dispatch-spent-nonce-restart, CNPG on),
 * because the restart would cut any other file's requests.
 */

import { describe, test, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { IntegrationTest } from '../helpers/test-base.js';
import { DISPATCH_URL } from './helpers/intent-resolution-shared.js';
import { withSignedVerdict } from './helpers/signed-dispatch-verdict.js';
import { saveOutgoingPodLogs } from './helpers/outgoing-pod-log.js';
import { readServerEnvVar } from './helpers/spent-nonce-store-mode.js';

const KUBECONFIG = process.env.KUBECONFIG || './kubeconfig-test.yaml';
const NAMESPACE = 'nlp-ms';
const DEPLOYMENT = 'nlp-ms';
/** The labels the chart's Deployment selects its pods by (charts/templates/_helpers.tpl, nlp-ms.selectorLabels). */
const SERVER_SELECTOR = 'app.kubernetes.io/name=nlp-ms,app.kubernetes.io/instance=nlp-ms';
/** A confirmation token of any version: the version is not this test's subject (design D10 moves it on). */
const TOKEN_SHAPE = /^v\d+\.\d+\.[0-9a-f]{32}\.[0-9a-f]{64}$/;

/**
 * kubectl against the test cluster, in the nlp-ms namespace. Throws with kubectl's own stderr when it exits non-zero or
 * outlives `timeoutMs`, so a failed restart fails the test where it happened (IntegrationTest#kubectl swallows errors).
 */
function kubectl(args: string[], timeoutMs = 60_000): string {
  return execFileSync('kubectl', [`--kubeconfig=${KUBECONFIG}`, '--namespace', NAMESPACE, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
  });
}

interface PodList {
  items: Array<{
    metadata: { name: string; deletionTimestamp?: string; ownerReferences?: Array<{ kind: string }> };
    status?: { phase?: string };
  }>;
}

/**
 * The names of the running nlp-ms server pods: those the Deployment's ReplicaSet owns and that are not being deleted. The
 * chart's Jobs and CronJobs give their pods the same labels, so the owner tells the server pod apart.
 */
function serverPods(): string[] {
  const pods = JSON.parse(kubectl(['get', 'pods', '-l', SERVER_SELECTOR, '-o', 'json'])) as PodList;
  return pods.items
    .filter((pod) => pod.metadata.ownerReferences?.some((owner) => owner.kind === 'ReplicaSet'))
    .filter((pod) => !pod.metadata.deletionTimestamp && pod.status?.phase === 'Running')
    .map((pod) => pod.metadata.name);
}

describe('A dispatch token and verdict spent before a server restart stay spent (#350)', () => {
  // Not describe.concurrent: the test restarts the nlp-ms server Deployment, so nothing else may be in flight against it
  // while it does. The file is also alone in its batch and its CI job for the same reason.
  const integrationTest = new IntegrationTest();
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  /**
   * `kubectl rollout status` confirms the new pod passed its readiness probe, but the ingress controller's upstream list can
   * lag a few seconds behind it, and answers with an HTML error page meanwhile. Poll the version endpoint through the same
   * client the test uses until it answers.
   */
  async function waitForIngressReady(maxWaitMs = 60_000): Promise<void> {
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
    throw new Error(`The ingress did not serve /api/v1/version within ${maxWaitMs} ms after the restart`);
  }

  /**
   * Restart the server Deployment and wait until the replaced pod is gone and the new one serves through the ingress. The
   * replaced pod's log is followed and kept for a failed run's pod-log artifact (GitHub issue #305). Waiting for the old pod
   * to be deleted, not only for the rollout, matters here: a draining old pod still holds its in-process spends, so a request
   * it served would pass for the wrong reason.
   */
  async function restartServer(oldPod: string): Promise<void> {
    const outgoing = saveOutgoingPodLogs({ kubeconfig: KUBECONFIG, namespace: NAMESPACE });
    try {
      kubectl(['rollout', 'restart', `deployment/${DEPLOYMENT}`]);
      kubectl(['rollout', 'status', `deployment/${DEPLOYMENT}`, '--timeout=180s'], 200_000);
      kubectl(['wait', '--for=delete', `pod/${oldPod}`, '--timeout=120s'], 140_000);
    } finally {
      await outgoing.finish();
    }
    await waitForIngressReady();
  }

  test('the token and the verdict a dispatch spent are refused after the server pod restarts, and IC-MS received one create', async () => {
    const intentName = `spent-nonce-restart-${runId}`;
    const createResult = withSignedVerdict({
      resolved: true,
      operation: {
        service: 'ic-ms',
        operation: 'createIntent',
        operationClass: 'create',
        inScope: true,
        confidence: 0.9,
        reason: 'defined',
      },
      requestBody: { name: intentName, description: 'Created by the dispatch-spent-nonce-restart integration test' },
    });

    // 1. The preview, without a token or confirmation body, gets a bootstrap token for the signed ready result.
    const preview = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: createResult });
    expect(preview).toMatchObject({
      success: true,
      data: { result: { status: 'needs_confirmation', operation: 'createIntent', confirmationToken: expect.stringMatching(TOKEN_SHAPE) } },
    });
    const confirmationToken = (preview as { data: { result: { confirmationToken: string } } }).data.result.confirmationToken;

    // 2. The confirmed dispatch reaches the stub IC-MS, which creates the intent. This spends the token and the verdict.
    const created = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: createResult, confirmationToken });
    expect(created).toMatchObject({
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
    const intentId = (created as { data: { result: { response: { body: { id: string } } } } }).data.result.response.body.id;

    // 3. Restart the server pod. The new pod has none of the old process's memory.
    const before = serverPods();
    expect(before).toMatchObject([expect.stringMatching(/^nlp-ms-/)]);
    // The server runs under the store mode the chart named, not one derived from POSTGRES_HOST (#421). One variable is read, by name.
    expect({ SPENT_NONCE_STORE: readServerEnvVar(kubectl, before[0], 'SPENT_NONCE_STORE') }).toMatchObject({ SPENT_NONCE_STORE: 'postgres' });
    await restartServer(before[0]);
    const after = serverPods();
    expect(after).toMatchObject([expect.stringMatching(/^nlp-ms-/)]);
    expect(after).not.toContain(before[0]);
    expect({ SPENT_NONCE_STORE: readServerEnvVar(kubectl, after[0], 'SPENT_NONCE_STORE') }).toMatchObject({ SPENT_NONCE_STORE: 'postgres' });

    // 4. The same token, within its lifetime: refused as spent, before a request is built.
    const replay = await integrationTest.httpClient.post(DISPATCH_URL, {
      resolveResult: createResult,
      confirmationToken,
      sessionId: `spent-nonce-restart-token-${runId}`,
    });
    expect(replay).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'rejected',
          error: { code: 'TOKEN_ALREADY_USED', message: expect.stringContaining('already been used') },
          sessionId: `spent-nonce-restart-token-${runId}`,
        },
      },
    });
    // toMatchObject cannot say a key is absent (an expected `undefined` fails on a missing key), so these use the absence
    // matcher: nothing was built or sent.
    expect((replay as { data: { result: object } }).data.result).not.toHaveProperty('response');
    expect((replay as { data: { result: object } }).data.result).not.toHaveProperty('request');

    // 5. The same result without a token or confirmation body (the request that earned the bootstrap token in step 1) asks
    //    for a new token: refused, because the dispatch spent the verdict, and no token is issued.
    const reissue = await integrationTest.httpClient.post(DISPATCH_URL, {
      resolveResult: createResult,
      sessionId: `spent-nonce-restart-verdict-${runId}`,
    });
    expect(reissue).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'rejected',
          error: { code: 'VERDICT_ALREADY_USED', message: expect.stringContaining('Resolve the intent again') },
          sessionId: `spent-nonce-restart-verdict-${runId}`,
        },
      },
    });
    expect((reissue as { data: { result: object } }).data.result).not.toHaveProperty('confirmationToken');
    expect((reissue as { data: { result: object } }).data.result).not.toHaveProperty('response');

    // 6. The request was sent once: the stub IC-MS holds one intent with this run's name, the one step 2 created.
    const listed = await integrationTest.httpClient.post(DISPATCH_URL, {
      resolveResult: withSignedVerdict({
        resolved: true,
        operation: { service: 'ic-ms', operation: 'listIntents', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined' },
      }),
    });
    expect(listed).toMatchObject({
      success: true,
      data: { result: { status: 'dispatched', operation: 'listIntents', response: { status: 200 } } },
    });
    const intents = (listed as { data: { result: { response: { body: Array<{ id: string; name?: string }> } } } }).data.result.response.body;
    // An array in toMatchObject must match in length, so this also says there is exactly one.
    expect(intents.filter((intent) => intent.name === intentName)).toMatchObject([{ id: intentId, name: intentName }]);
  }, 600000);
});
