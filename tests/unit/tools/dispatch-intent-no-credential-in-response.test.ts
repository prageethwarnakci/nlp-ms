/**
 * Dispatch Intent Tool — the request returned to the caller carries no credential.
 *
 * OpenSpec change: dispatch-strip-bearer-from-returned-request (GitHub issue #238)
 * Capability:      dispatch-confirmation-gate
 *
 * dispatchIntent used to hand the downstream service bearer token (IC_MS_BEARER_TOKEN, or for an ID-MS
 * operation ID_MS_BEARER_TOKEN falling back to IC_MS_BEARER_TOKEN) back to its caller in
 * `request.headers.Authorization` on every outcome that carries a `request`. These tests drive everything
 * through handleDispatchIntentTool with `fetch` stubbed, and pair every negative (nothing returned carries
 * the token) with a positive (the request that went to IC-MS/ID-MS still carried it), so that removing the
 * header from what is returned cannot also remove it from what is sent.
 *
 * "Returned request has no Authorization" cases fail on the pre-change code; the sent-side cases and the
 * unconfigured-token cases pass before and after it, which is what pins that the outbound request is unchanged.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { z } from 'zod';
import type { Logger } from '../../../src/core/error-handling';
import {
  handleDispatchIntentTool,
  DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA,
  type DispatchIntentResult,
} from '../../../src/tools/dispatch-intent';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { buildConfirmationBody, redactRequestForCaller, type DispatchRequest } from '../../../src/tools/operation-dispatcher';
import { signConfirmation } from '../../../src/tools/confirmation-tokens';
import { getOperationMeta } from '../../../src/tools/operation-catalogue';
import { fetchMock, mockLogger, useDispatchHarness, withVerdict } from './helpers/dispatch-intent-harness';

// The dispatch audit write is fail-open and irrelevant here; keep the unit test hermetic.
vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn(async () => undefined),
}));

// ── Harness ──────────────────────────────────────────────────────────────────

const SECRET = 'test-secret-123';
// Fake service tokens, distinct per service so a test can tell which one was chosen. Neither is a real credential.
const IC_TOKEN = 'FAKE-IC-SERVICE-BEARER-238';
const ID_TOKEN = 'FAKE-ID-SERVICE-BEARER-238';
const ALL_TOKENS = [IC_TOKEN, ID_TOKEN];


function httpResponse(opts: { status?: number; etag?: string; body?: unknown; contentType?: string } = {}) {
  const { status = 200, etag, body = { ok: true }, contentType = 'application/json' } = opts;
  return {
    status,
    headers: {
      get(name: string) {
        const key = name.toLowerCase();
        if (key === 'content-type') return contentType;
        if (key === 'etag') return etag ?? null;
        return null;
      },
    },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

useDispatchHarness({
  DISPATCH_TOKEN_SECRET: SECRET,
  IC_MS_BASE_URL: 'http://ic-ms:3000',
  IC_MS_BEARER_TOKEN: IC_TOKEN,
  ID_MS_BASE_URL: 'http://id-ms:4000',
  ID_MS_BEARER_TOKEN: ID_TOKEN,
});

/** What the stubbed IC-MS/ID-MS received, in order: the URL, the method and the headers actually sent. */
function sent() {
  return fetchMock.mock.calls.map(([url, init]) => ({ url, method: init?.method, headers: init?.headers ?? {} }));
}

/** The result resolveIntent hands over, plus the token the caller echoes back. */
interface Case {
  resolveResult: IntentResolutionResult;
  confirmationToken?: string;
}

/**
 * A write as resolveIntent issues it: the gate signs buildConfirmationBody over the operation and request body, and a ready
 * dispatch verdict over the result (issue #237 Phase 2).
 */
function writeCase(operation: string, body: Record<string, unknown> = {}, target?: Record<string, string>): Case {
  const meta = getOperationMeta(operation as never)!;
  const operationBlock = {
    service: meta.service,
    operation,
    operationClass: meta.safetyClass,
    inScope: true,
    confidence: 1,
    reason: 'defined',
    ...(target ? { target } : {}),
  };
  const confirmationBody = buildConfirmationBody(operationBlock as never, body);
  const confirmationToken = signConfirmation(confirmationBody, SECRET);
  const resolveResult = withVerdict({
    resolved: true,
    operation: operationBlock,
    dispatch: { ready: true, confirmationToken, confirmationBody },
    requestBody: body,
  } as unknown as IntentResolutionResult, {}, SECRET);
  return { resolveResult, confirmationToken };
}

/** A catalogue read: no confirmation body is signed and no token is needed; only its ready verdict (issue #237 Phase 2). */
function readCase(operation = 'getIntent', target: Record<string, string> | undefined = { intentId: 'int-A' }): Case {
  const meta = getOperationMeta(operation as never)!;
  const resolveResult = withVerdict({
    resolved: true,
    operation: {
      service: meta.service,
      operation,
      operationClass: meta.safetyClass,
      inScope: true,
      confidence: 1,
      reason: 'defined',
      ...(target ? { target } : {}),
    },
    dispatch: { ready: true },
  } as unknown as IntentResolutionResult, {}, SECRET);
  return { resolveResult };
}

const logger = mockLogger as unknown as Logger;
/** A real dispatch: the confirmation token the caller got is echoed back (a read has none). */
const dispatchReal = (c: Case): Promise<DispatchIntentResult> =>
  handleDispatchIntentTool(null, logger, { resolveResult: c.resolveResult, ...(c.confirmationToken ? { confirmationToken: c.confirmationToken } : {}) });
/** A write dispatched without its confirmation token: the preview a caller is asked to confirm. */
const dispatchUnconfirmed = (c: Case): Promise<DispatchIntentResult> => handleDispatchIntentTool(null, logger, { resolveResult: c.resolveResult });
const dispatchDry = (c: Case): Promise<DispatchIntentResult> => handleDispatchIntentTool(null, logger, { resolveResult: c.resolveResult, dryRun: true });

/** The negative half: the returned request has no Authorization in any letter case, no token anywhere, and is still valid output. */
function expectNoCredential(result: DispatchIntentResult, tokens: string[] = ALL_TOKENS) {
  expect(result.request).toBeDefined();
  const headers = result.request!.headers;
  expect(headers).toEqual(expect.any(Object));
  expect(Object.keys(headers).filter((name) => /^authorization$/i.test(name))).toEqual([]);
  expect(headers['Content-Type']).toMatch(/^application\/(merge-patch\+)?json$/);
  const returned = JSON.stringify(result.request);
  const everything = JSON.stringify(result);
  for (const token of tokens) {
    expect(returned).not.toContain(token);
    expect(everything).not.toContain(token);
  }
  // The result must still validate against the tool's output schema (request.headers is required).
  expect(z.object(DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA).safeParse(result).success).toBe(true);
}

// ── needs_confirmation ───────────────────────────────────────────────────────

describe('needs_confirmation preview', () => {
  test('negative: the previewed request has no Authorization and does not contain the token', async () => {
    const result = await dispatchUnconfirmed(writeCase('createIntent', { name: 'preview' }));

    expect(result.status).toBe('needs_confirmation');
    expectNoCredential(result);
  });

  test('positive: the preview keeps method, path, body and Content-Type, and nothing is sent', async () => {
    const result = await dispatchUnconfirmed(writeCase('createIntent', { name: 'preview' }));

    expect(result.status).toBe('needs_confirmation');
    expect(result.request).toEqual({
      method: 'POST',
      path: '/intentManagement/v5/intent',
      headers: { 'Content-Type': 'application/json' },
      body: { name: 'preview' },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── dry_run ──────────────────────────────────────────────────────────────────

// A dry run of a catalogue read is answered by the dispatcher as `dispatched` (it builds the GET and sends nothing), not
// `dry_run`; that is not part of this change, so the read row does not assert a status. The write rows are `dry_run`.
const DRY_RUN_CASES: Array<[string, () => Case, string, string, string | undefined]> = [
  ['read', () => readCase('listIntents', undefined), 'GET', '/intentManagement/v5/intent', undefined],
  ['create', () => writeCase('createIntent', { name: 'dry' }), 'POST', '/intentManagement/v5/intent', 'dry_run'],
  ['conditional', () => writeCase('submitExistingDraft', { submit: true }, { draftId: 'int-draft-001' }), 'PATCH', '/intentManagement/v5/intent/int-draft-001', 'dry_run'],
  ['destructive', () => writeCase('deleteIntent', {}, { intentId: 'int-002' }), 'DELETE', '/intentManagement/v5/intent/int-002', 'dry_run'],
];

describe('dry run', () => {
  test.each(DRY_RUN_CASES)('negative: a dry run of a %s has no Authorization in its request', async (_label, build, _method, _path, status) => {
    const result = await dispatchDry(build());

    if (status) expect(result.status).toBe(status);
    expectNoCredential(result);
  });

  test.each(DRY_RUN_CASES)('positive: a dry run of a %s keeps method and path, and sends nothing', async (_label, build, method, path, status) => {
    const result = await dispatchDry(build());

    if (status) expect(result.status).toBe(status);
    expect(result.request).toMatchObject({ method, path });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── dispatched ───────────────────────────────────────────────────────────────

describe('dispatched read', () => {
  test('negative: the returned request has no Authorization, even for a read', async () => {
    const result = await dispatchReal(readCase());

    expect(result.status).toBe('dispatched');
    expectNoCredential(result);
  });

  test('positive: the GET that reached IC-MS carried Authorization: Bearer <token>', async () => {
    const result = await dispatchReal(readCase());

    expect(result.status).toBe('dispatched');
    expect(result.request).toMatchObject({ method: 'GET', path: '/intentManagement/v5/intent/int-A' });
    expect(sent()).toHaveLength(1);
    expect(sent()[0].url).toBe('http://ic-ms:3000/intentManagement/v5/intent/int-A');
    expect(sent()[0].headers.Authorization).toBe(`Bearer ${IC_TOKEN}`);
  });
});

describe('dispatched confirmed write', () => {
  test('negative: the returned request has no Authorization, and keeps method, path, body and Content-Type', async () => {
    const result = await dispatchReal(writeCase('createIntent', { name: 'confirmed' }));

    expect(result.status).toBe('dispatched');
    expectNoCredential(result);
    expect(result.request).toEqual({
      method: 'POST',
      path: '/intentManagement/v5/intent',
      headers: { 'Content-Type': 'application/json' },
      body: { name: 'confirmed' },
    });
  });

  test('positive: the POST that reached IC-MS carried Authorization: Bearer <token> and the same body', async () => {
    const result = await dispatchReal(writeCase('createIntent', { name: 'confirmed' }));

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([
      {
        url: 'http://ic-ms:3000/intentManagement/v5/intent',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${IC_TOKEN}` },
      },
    ]);
    expect(JSON.parse(fetchMock.mock.calls[0][1]!.body!)).toEqual({ name: 'confirmed' });
  });
});

// ── a result the downstream service refused ──────────────────────────────────

const REFUSED_CASES: Array<[string, () => Case, number, string]> = [
  ['a create the service rejected (422)', () => writeCase('createIntent', { name: 'refused' }), 422, 'rejected'],
  ['a read the service refused (404)', () => readCase(), 404, 'rejected'],
  ['a create the service failed on (500)', () => writeCase('createIntent', { name: 'failed' }), 500, 'needs_renegotiation'],
];

// The stubbed service does not echo the request, so a token in the result could only come from the returned request.
describe('a result the downstream service refused', () => {
  test.each(REFUSED_CASES)('negative: %s carries no Authorization in its request', async (_label, build, httpStatus, status) => {
    fetchMock.mockImplementation(async () => httpResponse({ status: httpStatus, body: 'refused by the service', contentType: 'text/plain' }));

    const result = await dispatchReal(build());

    expect(result.status).toBe(status);
    expect(result.response?.status).toBe(httpStatus);
    expectNoCredential(result);
  });

  test.each(REFUSED_CASES)('positive: the request behind %s was sent with Authorization: Bearer <token>', async (_label, build, httpStatus) => {
    fetchMock.mockImplementation(async () => httpResponse({ status: httpStatus, body: 'refused by the service', contentType: 'text/plain' }));

    await dispatchReal(build());

    expect(sent()).toHaveLength(1);
    expect(sent()[0].headers.Authorization).toBe(`Bearer ${IC_TOKEN}`);
  });
});

// ── conditional and destructive: ETag read, then the update ──────────────────

const TWO_CALL_CASES: Array<[string, () => Case, string, string]> = [
  ['PATCH submitExistingDraft (IC-MS)', () => writeCase('submitExistingDraft', { submit: true }, { draftId: 'int-draft-001' }), 'PATCH', IC_TOKEN],
  ['PUT replaceIntent (IC-MS)', () => writeCase('replaceIntent', { name: 'replaced' }, { intentId: 'int-001' }), 'PUT', IC_TOKEN],
  ['DELETE deleteIntent (IC-MS)', () => writeCase('deleteIntent', {}, { intentId: 'int-002' }), 'DELETE', IC_TOKEN],
  ['PUT replaceDraft (ID-MS)', () => writeCase('replaceDraft', { name: 'replaced' }, { draftId: 'draft-001' }), 'PUT', ID_TOKEN],
  ['DELETE retireSpecification (ID-MS)', () => writeCase('retireSpecification', {}, { specId: 'spec-001' }), 'DELETE', ID_TOKEN],
];

describe('conditional and destructive operations (ETag read, then the update)', () => {
  test.each(TWO_CALL_CASES)('negative: %s returns a request with no Authorization', async (_label, build, method) => {
    const result = await dispatchReal(build());

    expect(result.status).toBe('dispatched');
    expect(result.request?.method).toBe(method);
    expectNoCredential(result);
  });

  test.each(TWO_CALL_CASES)('positive: %s authenticates both the ETag read and the update, and the update has If-Match', async (_label, build, method, token) => {
    const result = await dispatchReal(build());

    expect(result.status).toBe('dispatched');
    const calls = sent();
    expect(calls).toHaveLength(2);
    expect(calls[0].method).toBe('GET');
    expect(calls[0].headers.Authorization).toBe(`Bearer ${token}`);
    expect(calls[1].method).toBe(method);
    expect(calls[1].headers.Authorization).toBe(`Bearer ${token}`);
    expect(calls[1].headers['If-Match']).toBe('W/"v1"');
  });
});

// ── which token: ID-MS and its fallback ──────────────────────────────────────

describe('ID-MS operation token choice', () => {
  test('with ID_MS_BEARER_TOKEN set, ID-MS receives the ID-MS token and neither token is returned', async () => {
    const result = await dispatchReal(writeCase('createSpecification', { name: 'spec' }));

    expect(result.status).toBe('dispatched');
    expect(sent()).toHaveLength(1);
    expect(sent()[0].url).toBe('http://id-ms:4000/intentManagement/v5/intentSpecification');
    expect(sent()[0].headers.Authorization).toBe(`Bearer ${ID_TOKEN}`);
    expectNoCredential(result);
  });

  test('with only IC_MS_BEARER_TOKEN set, ID-MS receives the IC-MS token and neither token is returned', async () => {
    delete process.env.ID_MS_BEARER_TOKEN;

    const result = await dispatchReal(writeCase('createSpecification', { name: 'spec' }));

    expect(result.status).toBe('dispatched');
    expect(sent()).toHaveLength(1);
    expect(sent()[0].url).toBe('http://id-ms:4000/intentManagement/v5/intentSpecification');
    expect(sent()[0].headers.Authorization).toBe(`Bearer ${IC_TOKEN}`);
    expectNoCredential(result);
  });
});

// ── nothing configured ───────────────────────────────────────────────────────

describe('no token configured', () => {
  beforeEach(() => {
    delete process.env.IC_MS_BEARER_TOKEN;
    delete process.env.ID_MS_BEARER_TOKEN;
  });

  test('a real write is sent without Authorization, none is returned, and the request is otherwise the same', async () => {
    const result = await dispatchReal(writeCase('createIntent', { name: 'open' }));

    expect(result.status).toBe('dispatched');
    expect(sent()).toHaveLength(1);
    expect(Object.keys(sent()[0].headers).filter((name) => /^authorization$/i.test(name))).toEqual([]);
    expect(result.request).toEqual({
      method: 'POST',
      path: '/intentManagement/v5/intent',
      headers: { 'Content-Type': 'application/json' },
      body: { name: 'open' },
    });
  });

  test('a read, a dry run and a needs_confirmation preview return Content-Type only and send nothing with Authorization', async () => {
    const read = await dispatchReal(readCase());
    const dry = await dispatchDry(writeCase('createIntent', { name: 'open' }));
    const preview = await dispatchUnconfirmed(writeCase('createIntent', { name: 'open' }));

    for (const result of [read, dry, preview]) {
      expect(result.request?.headers).toEqual({ 'Content-Type': 'application/json' });
    }
    expect(sent().filter((call) => 'Authorization' in call.headers)).toEqual([]);
  });
});

// ── the serialized result a caller really gets ───────────────────────────────

// src/interfaces/mcp.ts returns `JSON.stringify(result, null, 2)` as `content` and the result itself as
// `structuredContent`, and the REST route re-parses that text; both carry exactly what handleDispatchIntentTool returns.
describe('the serialized result (what MCP and REST return)', () => {
  test.each([
    ['a dry run of a write', () => dispatchDry(writeCase('createIntent', { name: 'wire' }))],
    ['a dry run of a read', () => dispatchDry(readCase())],
    ['a needs_confirmation preview', () => dispatchUnconfirmed(writeCase('createIntent', { name: 'wire' }))],
    ['a dispatched read', () => dispatchReal(readCase())],
    ['a dispatched write', () => dispatchReal(writeCase('createIntent', { name: 'wire' }))],
  ])('%s: the serialized text has no Authorization and neither service token', async (_label, run) => {
    const text = JSON.stringify(await run(), null, 2);

    expect(JSON.parse(text).request).toBeDefined();
    expect(text).not.toMatch(/authorization/i);
    for (const token of ALL_TOKENS) expect(text).not.toContain(token);
  });
});

// ── redactRequestForCaller ───────────────────────────────────────────────────

describe('redactRequestForCaller', () => {
  const request = (): DispatchRequest => ({
    method: 'POST',
    path: '/intentManagement/v5/intent',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${IC_TOKEN}` },
    body: { name: 'helper', nested: { list: [1, 2, 3] } },
  });

  test('removes Authorization', () => {
    const redacted = redactRequestForCaller(request());

    expect(redacted.headers).toEqual({ 'Content-Type': 'application/json' });
    expect('Authorization' in redacted.headers).toBe(false);
  });

  test.each(['authorization', 'AUTHORIZATION', 'AuThOrIzAtIoN'])('removes the header whatever its letter case (%s)', (name) => {
    const input = request();
    input.headers = { 'Content-Type': 'application/json', [name]: `Bearer ${IC_TOKEN}` };

    const redacted = redactRequestForCaller(input);

    expect(Object.keys(redacted.headers)).toEqual(['Content-Type']);
    expect(JSON.stringify(redacted)).not.toContain(IC_TOKEN);
  });

  test('keeps method, path, body and the other headers', () => {
    const input = request();
    input.method = 'PATCH';
    input.headers = { 'Content-Type': 'application/merge-patch+json', 'If-Match': 'W/"v1"', Authorization: `Bearer ${IC_TOKEN}` };

    const redacted = redactRequestForCaller(input);

    expect(redacted).toEqual({
      method: 'PATCH',
      path: '/intentManagement/v5/intent',
      headers: { 'Content-Type': 'application/merge-patch+json', 'If-Match': 'W/"v1"' },
      body: { name: 'helper', nested: { list: [1, 2, 3] } },
    });
  });

  test('keeps a request without a body without one', () => {
    const input = request();
    delete input.body;

    const redacted = redactRequestForCaller(input);

    expect('body' in redacted).toBe(false);
  });

  test('keeps a headers object when nothing remains', () => {
    const input = request();
    input.headers = { Authorization: `Bearer ${IC_TOKEN}` };

    const redacted = redactRequestForCaller(input);

    expect(redacted.headers).toEqual({});
    expect(redacted.headers).toEqual(expect.any(Object));
  });

  test('returns a different object, with a different headers object', () => {
    const input = request();

    const redacted = redactRequestForCaller(input);

    expect(redacted).not.toBe(input);
    expect(redacted.headers).not.toBe(input.headers);
  });

  test('leaves the input and its headers unchanged', () => {
    const input = request();
    const headersBefore = input.headers;
    const snapshot = structuredClone(input);

    redactRequestForCaller(input);

    expect(input).toEqual(snapshot);
    expect(input.headers).toBe(headersBefore);
    expect(input.headers.Authorization).toBe(`Bearer ${IC_TOKEN}`);
  });

  test('leaves an input whose header is spelled in lower case unchanged too', () => {
    const input = request();
    input.headers = { 'Content-Type': 'application/json', authorization: `Bearer ${IC_TOKEN}` };
    const snapshot = structuredClone(input);

    redactRequestForCaller(input);

    expect(input).toEqual(snapshot);
  });
});
