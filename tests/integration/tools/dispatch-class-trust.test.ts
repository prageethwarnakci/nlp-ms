/**
 * Integration Test: dispatchIntent takes its confirmation requirement from the
 * operation catalogue, not from the class label in the posted resolve result
 *
 * Endpoint: POST /api/v1/nlp/dispatches
 * Spec: openspec/changes/archive/2026-11-22-harden-dispatch-confirmation-class-trust
 *       (capability dispatch-confirmation-gate)
 *
 * The caller posts the resolve result back, so its `operation.operationClass`
 * is caller-controlled. These cases hand-build a createIntent result and send
 * an unsigned, non-empty confirmationToken over the real REST route. A write
 * must be refused with INVALID_TOKEN whatever class the result claims, and the
 * stub IC-MS must not have received it.
 *
 * Observation of "nothing was created": the integration cluster routes
 * IC_MS_BASE_URL to stub-ic-ms, which keeps created intents in memory and
 * lists them on GET /intent. This file reads that list back through an honest
 * listIntents dispatch (class read, no token) and looks for the case's unique
 * intent name. It makes no claim about any other system.
 *
 * No KB or AI setup is needed and there is nothing to wipe: every case uses
 * an intent name unique to this run and case, and the cases never read one
 * another's data, so they run concurrently.
 *
 * Since issue #237 Phase 2 dispatchIntent reads readiness from the signed `dispatch.verdict` only, so each hand-built result
 * carries one (helpers/signed-dispatch-verdict.ts). The verdict binds the catalogue's class, not the posted label, so the
 * mislabelled and the honest create carry the same verdict and still differ only in the label.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import type { RestApiResponse } from '../helpers/http-client.js';
import { DISPATCH_URL } from './helpers/intent-resolution-shared.js';
import { withSignedVerdict } from './helpers/signed-dispatch-verdict.js';

describe.concurrent('Dispatch confirmation requirement comes from the catalogue, not the posted class label', () => {
  const integrationTest = new IntegrationTest();
  const runId = Date.now();

  // Non-empty and not signed by the server, so it cannot verify against any body.
  const UNSIGNED_TOKEN = `not-signed-by-the-server-${runId}`;

  // A createIntent result as a caller could post it back, with a verdict signed
  // as held for an inferred operation (which override:true lifts), so the request
  // is let through by the override and reaches the token check; the class label
  // is the only thing that differs per case.
  function createIntentResolveResult(operationClass: string, intentName: string) {
    return withSignedVerdict({
      resolved: true,
      operation: {
        service: 'ic-ms',
        operation: 'createIntent',
        operationClass,
        inScope: true,
        confidence: 0.9,
        reason: 'defined',
      },
      requestBody: {
        name: intentName,
        description: 'Created by the dispatch-class-trust integration test',
      },
    }, { withheld: ['OPERATION_INFERRED'] });
  }

  // An honest read result, shaped as resolveIntent returns one: class read,
  // a ready verdict, no confirmation token.
  function listIntentsViaDispatch() {
    return integrationTest.httpClient.post(DISPATCH_URL, {
      resolveResult: withSignedVerdict({
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'listIntents',
          operationClass: 'read',
          inScope: true,
          confidence: 1,
          reason: 'defined',
        },
      }),
    });
  }

  // Intents in the stub IC-MS list whose name equals `intentName`.
  function storedIntentsNamed(listResponse: RestApiResponse, intentName: string) {
    const items: unknown = listResponse.data?.result?.response?.body;
    return Array.isArray(items) ? items.filter((item) => item?.name === intentName) : items;
  }

  // Post a createIntent result carrying `operationClass` and an unsigned token, then read the stub
  // IC-MS list back: the write must be rejected and the case's unique intent name must be absent.
  async function expectRejectedAndNothingCreated(operationClass: string, intentName: string) {
    const dispatchResponse = await integrationTest.httpClient.post(DISPATCH_URL, {
      resolveResult: createIntentResolveResult(operationClass, intentName),
      override: true,
      confirmationToken: UNSIGNED_TOKEN,
    });
    const listResponse = await listIntentsViaDispatch();

    // The list read must itself have worked, otherwise "absent" proves nothing.
    expect(listResponse).toMatchObject({
      success: true,
      data: { result: { status: 'dispatched', response: { status: 200, body: expect.any(Array) } } },
    });
    // One assertion for outcome and state, so a failure reports both together.
    expect({
      outcome: dispatchResponse.data?.result,
      storedIntents: storedIntentsNamed(listResponse, intentName),
    }).toMatchObject({
      outcome: { status: 'rejected', error: { code: 'INVALID_TOKEN' } },
      storedIntents: [],
    });
  }

  test('a createIntent labelled read with an unsigned token is rejected and nothing is created', () =>
    expectRejectedAndNothingCreated('read', `class-trust-mislabelled-${runId}`));

  test('the same createIntent labelled create (the catalogue class) is rejected the same way and nothing is created', () =>
    expectRejectedAndNothingCreated('create', `class-trust-honest-${runId}`));

  test('an honest listIntents read with no confirmation token is dispatched', async () => {
    const response = await listIntentsViaDispatch();

    expect(response).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'dispatched',
          operation: 'listIntents',
          operationClass: 'read',
          response: { status: 200, body: expect.any(Array) },
        },
      },
    });
  });
});
