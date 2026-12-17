/**
 * Integration Test: a target id names one resource in the request dispatchIntent sends
 *
 * Endpoint: POST /api/v1/nlp/dispatches
 * Spec: openspec/changes/archive/2026-12-03-encode-target-ids-in-dispatch-path (capability dispatch-confirmation-gate), GitHub issue #276
 *
 * The REST route applies no schema to the posted result, so a caller's `operation.target` id can be any text or any JSON
 * value, and a read needs no confirmation token. Before this change the path builder put the id in as written: a getIntent
 * read for the id `../intent` was sent as GET /intentManagement/v5/intent/../intent, which the URL parser resolves to the
 * collection, so the stub IC-MS answered 200 with the whole intent list. Now the id is one encoded segment
 * (`..%2Fintent`), which names no intent, and an id no encoding makes one segment (`..`, a number) is refused with
 * INVALID_TARGET_ID before anything is sent.
 *
 * OpenSpec change close-dispatch-target-id-gaps (GitHub issue #284) adds cases at the end: an honest id with `_` reaches IC-MS
 * after its confirmation token (the HTTP client's own id check used to answer 400 itself), and a read with no id is refused before
 * anything is sent, instead of going out with a literal `{id}`. OpenSpec change dispatch-fail-closed-and-report-reads (GitHub issue
 * #328) replaced #284's report-read refusal: a report read names its intent id under `intentId` and its report id under `id`, and
 * reaches the stub's reports of an intent created in this run.
 *
 * OpenSpec change refuse-undeletable-deletes-and-keep-id-case (GitHub issue #343) adds a case that starts from resolveIntent: a
 * request to delete a report of an intent created in the run is not deleteIntent and cannot be dispatched, even with override; a
 * request to read that report resolves with the ids as typed, and reaches the stub's report, whose id (`IR-<uuid>-001`) has capitals.
 * The classifier used to lowercase every id, so the same read was sent for `ir-<uuid>-001`, which the stub does not hold.
 *
 * Observation rests on the stub IC-MS (tests/integration/infrastructure/stub-ic-ms-server.js), which answers GET /intent
 * with its in-memory list and GET /intent/{id} with the one intent or 404. Every case uses an intent created in this run
 * or no stored data at all, so the cases run concurrently and there is nothing to wipe.
 *
 * Since issue #237 Phase 2 dispatchIntent reads readiness from the signed `dispatch.verdict` only, so each hand-built result
 * carries one signed as ready (helpers/signed-dispatch-verdict.ts). That is on purpose for the ids resolveIntent never makes
 * ready (`..`, a number, none): the subject here is dispatchIntent's own path checks, which run after the verdict. A write
 * signed ready and posted without its confirmation body gets a token on its preview (design D6), so no case needs override.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { DISPATCH_URL, NLP_URL } from './helpers/intent-resolution-shared.js';
import { withSignedVerdict } from './helpers/signed-dispatch-verdict.js';

describe.concurrent('A target id names one resource in the dispatched request', () => {
  const integrationTest = new IntegrationTest();
  const runId = Date.now();

  /** A getIntent result as a caller can post it back: a read, ready, with its own target, and a verdict signed for it. */
  function getIntentResult(target: Record<string, unknown>) {
    return withSignedVerdict({
      resolved: true,
      operation: {
        service: 'ic-ms',
        operation: 'getIntent',
        operationClass: 'read',
        inScope: true,
        confidence: 1,
        reason: 'defined',
        target,
      },
    });
  }

  /**
   * Create an intent and return the id the stub IC-MS gave it: a ready result posted without its confirmation body gets a token
   * on the preview (issue #237 Phase 2), then the confirmed call sends it.
   */
  async function createIntent(name: string): Promise<string> {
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
      requestBody: { name, description: 'Created by the dispatch-target-id-path integration test' },
    });
    const preview = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: createResult });
    expect(preview).toMatchObject({
      success: true,
      data: { result: { status: 'needs_confirmation', confirmationToken: expect.stringMatching(/^v\d+\.\d+\.[0-9a-f]{32}\.[0-9a-f]{64}$/) } },
    });
    const confirmationToken = (preview as { data: { result: { confirmationToken: string } } }).data.result.confirmationToken;

    const created = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: createResult, confirmationToken });
    expect(created).toMatchObject({
      success: true,
      data: { result: { status: 'dispatched', operation: 'createIntent', response: { status: 201, body: { id: expect.stringMatching(/^[0-9a-f-]{36}$/) } } } },
    });
    return (created as { data: { result: { response: { body: { id: string } } } } }).data.result.response.body.id;
  }

  test('an honest id reads its intent, and an id that walks to the collection reads nothing', async () => {
    // 1. Create an intent (preview, then confirm with the returned token).
    const intentId = await createIntent(`target-id-path-${runId}`);

    // 2. The honest id: the same path as before this change, and the intent comes back.
    const honest = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: getIntentResult({ intentId }) });
    expect(honest).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'dispatched',
          operation: 'getIntent',
          request: { method: 'GET', path: `/intentManagement/v5/intent/${intentId}` },
          response: { status: 200, body: { name: `target-id-path-${runId}` } },
        },
      },
    });

    // 3. An id that walks up to the collection is one encoded segment: no intent has that id, so the stub answers 404
    //    and the list (which holds the intent created above) is not read.
    const walked = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: getIntentResult({ intentId: '../intent' }) });
    expect(walked).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'rejected',
          operation: 'getIntent',
          request: { method: 'GET', path: '/intentManagement/v5/intent/..%2Fintent' },
          response: { status: 404, body: { error: 'Not found' } },
        },
      },
    });
  }, 300000);

  test('the id .. is refused with INVALID_TARGET_ID and nothing is sent', async () => {
    const response = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: getIntentResult({ intentId: '..' }) });

    expect(response).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'needs_renegotiation',
          operation: 'getIntent',
          operationClass: 'read',
          reason: 'INVALID_TARGET_ID',
          error: { code: 'INVALID_TARGET_ID', message: expect.stringContaining('The target id cannot be used in the request path') },
        },
      },
    });
    // No request was built. toMatchObject cannot say a key is absent (an expected `undefined` fails on a missing key), so
    // this one check uses the absence matcher.
    expect((response as { data: { result: object } }).data.result).not.toHaveProperty('request');
  });

  test('a number as the id (only the REST route lets one through) is refused with INVALID_TARGET_ID', async () => {
    const response = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: getIntentResult({ intentId: 1234 }) });

    expect(response).toMatchObject({
      success: true,
      data: { result: { status: 'needs_renegotiation', operation: 'getIntent', error: { code: 'INVALID_TARGET_ID' } } },
    });
    expect((response as { data: { result: object } }).data.result).not.toHaveProperty('request');
  });

  test('an honest id with an underscore is sent after its token: IC-MS answers, not the client', async () => {
    // No intent has this id, so the stub answers the ETag read with 404. Before #284 the client refused the id itself with 400
    // after the token was issued, and nothing reached IC-MS.
    const id = `draft_${runId}`;
    const deleteResult = withSignedVerdict({
      resolved: true,
      operation: { service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 0.9, reason: 'defined', target: { intentId: id } },
    });
    const preview = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: deleteResult });
    expect(preview).toMatchObject({ success: true, data: { result: { status: 'needs_confirmation', request: { path: `/intentManagement/v5/intent/${id}` } } } });
    const confirmationToken = (preview as { data: { result: { confirmationToken: string } } }).data.result.confirmationToken;

    const confirmed = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: deleteResult, confirmationToken });

    expect(confirmed).toMatchObject({
      success: true,
      data: { result: { status: 'rejected', operation: 'deleteIntent', request: { method: 'DELETE', path: `/intentManagement/v5/intent/${id}` }, response: { status: 404 } } },
    });
  }, 300000);

  test('a report read names its intent and report ids and reaches the intent\'s reports', async () => {
    const intentId = await createIntent(`target-id-path-reports-${runId}`);
    const reportRead = (operation: string, target: Record<string, unknown>) => ({
      resolveResult: withSignedVerdict({
        resolved: true,
        operation: { service: 'ic-ms', operation, operationClass: 'read', inScope: true, confidence: 1, reason: 'defined', target },
      }),
    });

    // The list: {intentId} from target.intentId. The stub makes one report for an intent on its first read.
    const listed = await integrationTest.httpClient.post(DISPATCH_URL, reportRead('listIntentReports', { intentId }));
    expect(listed).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'dispatched',
          operation: 'listIntentReports',
          request: { method: 'GET', path: `/intentManagement/v5/intent/${intentId}/intentReport` },
          response: { status: 200, body: [{ id: `IR-${intentId}-001`, intentId }] },
        },
      },
    });

    // One report: {id} from target.id, the report id.
    const reportId = `IR-${intentId}-001`;
    const one = await integrationTest.httpClient.post(DISPATCH_URL, reportRead('getIntentReport', { intentId, id: reportId }));
    expect(one).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'dispatched',
          operation: 'getIntentReport',
          request: { method: 'GET', path: `/intentManagement/v5/intent/${intentId}/intentReport/${reportId}` },
          response: { status: 200, body: { id: reportId, intentId } },
        },
      },
    });

    // Without the report id, the intent id is not used in its place: refused, nothing sent.
    const missing = await integrationTest.httpClient.post(DISPATCH_URL, reportRead('getIntentReport', { intentId }));
    expect(missing).toMatchObject({
      success: true,
      data: { result: { status: 'needs_renegotiation', operation: 'getIntentReport', reason: 'MISSING_TARGET_ID', error: { code: 'MISSING_TARGET_ID' } } },
    });
    expect((missing as { data: { result: object } }).data.result).not.toHaveProperty('request');
  }, 300000);

  test('a request to delete a report never deletes the intent, and a report read carries its ids as typed', async () => {
    const intentId = await createIntent(`target-id-path-report-delete-${runId}`);
    const reportId = `IR-${intentId}-001`;
    const resultOf = (response: unknown) => (response as { data: { result: Record<string, unknown> } }).data.result;

    // 1. "delete report … of intent …": no operation deletes a report, so it is not deleteIntent of the intent. Nothing is
    //    resolved, the caller is asked to rephrase with the reason, and no id reaches the result (the AI path is not asked).
    const deleteAsked = await integrationTest.httpClient.post(NLP_URL, { intent: `delete report ${reportId} of intent ${intentId}` });
    expect(deleteAsked).toMatchObject({
      success: true,
      data: {
        result: {
          resolved: false,
          refinementNeeded: true,
          guidance: expect.stringContaining('Asked to delete a report, which cannot be dispatched'),
          operation: { service: 'ic-ms', operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0, reason: 'unsupported' },
          dispatch: { ready: false },
        },
      },
    });
    const refused = resultOf(deleteAsked);
    expect(refused.operation).not.toHaveProperty('target');
    expect(refused.dispatch).not.toHaveProperty('confirmationToken');

    // 2. Posting it back with override:true is refused, and no request is built.
    const forced = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: refused, override: true });
    expect(forced).toMatchObject({
      success: true,
      data: { result: { status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED', message: expect.stringContaining('Asked to delete a report') } } },
    });
    expect(resultOf(forced)).not.toHaveProperty('request');

    // 3. "show report IR-… of intent …" resolves to the report read with both ids as typed, ready with no token.
    const readAsked = await integrationTest.httpClient.post(NLP_URL, { intent: `show report ${reportId} of intent ${intentId}` });
    expect(readAsked).toMatchObject({
      success: true,
      data: {
        result: {
          resolved: true,
          operation: { operation: 'getIntentReport', operationClass: 'read', target: { intentId, id: reportId } },
          dispatch: { ready: true },
        },
      },
    });

    // 4. Dispatched, it reaches the stub's report, which also shows the intent was not deleted (the stub answers 404 for the
    //    reports of an intent it does not hold).
    const read = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: resultOf(readAsked) });
    expect(read).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'dispatched',
          operation: 'getIntentReport',
          request: { method: 'GET', path: `/intentManagement/v5/intent/${intentId}/intentReport/${reportId}` },
          response: { status: 200, body: { id: reportId, intentId } },
        },
      },
    });

    // 5. A plain "delete intent …" is still deleteIntent of that intent (resolved only; nothing is deleted here).
    const deleteIntentAsked = await integrationTest.httpClient.post(NLP_URL, { intent: `delete intent ${intentId}` });
    expect(deleteIntentAsked).toMatchObject({
      success: true,
      data: { result: { resolved: true, operation: { operation: 'deleteIntent', operationClass: 'destructive', target: { intentId } } } },
    });
  }, 300000);

  test('a read posted with no id is refused with MISSING_TARGET_ID, and nothing is sent', async () => {
    const response = await integrationTest.httpClient.post(DISPATCH_URL, { resolveResult: getIntentResult({}) });

    expect(response).toMatchObject({
      success: true,
      data: { result: { status: 'needs_renegotiation', operation: 'getIntent', reason: 'MISSING_TARGET_ID', error: { code: 'MISSING_TARGET_ID' } } },
    });
    expect((response as { data: { result: object } }).data.result).not.toHaveProperty('request');
  });
});
