/**
 * Integration Test: Dispatch REST Envelope Edge Cases
 *
 * Endpoint: POST /api/v1/nlp/dispatches
 *
 * Scope: the generic request-body validation in handleToolExecution
 * (!body || typeof body !== 'object' -> 400 INVALID_REQUEST), specific to
 * this route's shape rather than the shared raw-JSON-parsing path already
 * covered for a sibling endpoint in intent-edge-cases-2.test.ts (malformed
 * JSON syntax -> 400 is identical code for every POST route, so it is not
 * duplicated here). Also the sessionId length limit and the refusal of a
 * non-string sessionId (issue #345), which the tool checks before any other
 * input.
 *
 * No KB/AI setup needed: these requests are rejected before resolveResult
 * is ever inspected, so this file has no beforeAll ingestion step.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';

const DISPATCH_URL = '/api/v1/nlp/dispatches';

/** A recognizable sessionId of exactly `length` characters. */
function sessionIdOfLength(length: number): string {
  const head = `session-345-dispatch-${length}-`;
  return `${head}${'s'.repeat(length - head.length)}`;
}

describe('Dispatch REST Envelope Edge Cases', () => {
  const integrationTest = new IntegrationTest();

  test('POST with no body returns 400 INVALID_REQUEST', async () => {
    const response = await integrationTest.httpClient.post(DISPATCH_URL);
    expect(response).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_REQUEST',
        message: 'Request body must be a JSON object',
      },
    });
  });

  test('POST with an empty object body is accepted by the envelope check but rejected by the tool (NO_OPERATION)', async () => {
    // {} passes `typeof body === 'object'`, so this exercises the next layer
    // down: handleDispatchIntentTool's own resolveResult validation.
    const response = await integrationTest.httpClient.post(DISPATCH_URL, {});
    expect(response).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'error',
          error: { code: 'NO_OPERATION' },
        },
      },
    });
  });

  // Issue #345: a sessionId is at most 256 characters. At the limit the call is handled as before: this body has no
  // resolveResult, so the tool answers NO_OPERATION and echoes the sessionId.
  test('POST with a 256-character sessionId is handled as before (NO_OPERATION, sessionId echoed)', async () => {
    const sessionId = sessionIdOfLength(256);
    const response = await integrationTest.httpClient.post(DISPATCH_URL, { sessionId });
    expect(response).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'error',
          error: { code: 'NO_OPERATION' },
          sessionId,
        },
      },
    });
  });

  // One character over, the sessionId check runs before every other input check, and the refusal never echoes it.
  test('POST with a 257-character sessionId returns SESSION_ID_TOO_LONG and does not echo the sessionId', async () => {
    const sessionId = sessionIdOfLength(257);
    const response = await integrationTest.httpClient.post(DISPATCH_URL, { sessionId });
    expect(response).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'error',
          error: { code: 'SESSION_ID_TOO_LONG', message: expect.any(String) },
        },
      },
    });
    expect(response.data.result).not.toHaveProperty('sessionId');
    expect(JSON.stringify(response)).not.toContain(sessionId);
  });

  // Design D7 (audit M2): REST passes the raw body, so a sessionId can be any JSON value. One that is present and
  // neither a string nor null is refused in the same first position, and never echoed. The marker inside each value
  // shows it is not echoed.
  test.each([
    ['an array', ['session-345-dispatch-array-marker'], 'session-345-dispatch-array-marker'],
    ['an object', { k: 'session-345-dispatch-object-marker' }, 'session-345-dispatch-object-marker'],
  ])('POST with a sessionId that is %s returns INVALID_INPUT and does not echo the sessionId', async (_label, sessionId, marker) => {
    const response = await integrationTest.httpClient.post(DISPATCH_URL, { sessionId });
    expect(response).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'error',
          error: { code: 'INVALID_INPUT', message: 'sessionId must be a string.' },
        },
      },
    });
    expect(response.data.result).not.toHaveProperty('sessionId');
    expect(JSON.stringify(response)).not.toContain(marker);
  });

  // A null sessionId is what REST clients send for "no session": it keeps today's handling, as absent (NO_OPERATION
  // for this body, like the empty-object case above).
  test('POST with a null sessionId is handled as before (NO_OPERATION)', async () => {
    const response = await integrationTest.httpClient.post(DISPATCH_URL, { sessionId: null });
    expect(response).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'error',
          error: { code: 'NO_OPERATION' },
        },
      },
    });
  });

  test('POST with a JSON array as the top-level body does not crash the server', async () => {
    // typeof [] === 'object', so the envelope check alone does not catch
    // this — it must be handled safely further downstream (it is: no
    // .resolveResult property on an array, so the tool reports NO_OPERATION
    // rather than throwing).
    const response = await integrationTest.httpClient.post(DISPATCH_URL, [] as unknown as Record<string, unknown>);
    expect(response).toMatchObject({
      success: true,
      data: {
        result: {
          status: 'error',
          error: { code: 'NO_OPERATION' },
        },
      },
    });
  });
});
