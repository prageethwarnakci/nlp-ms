/**
 * Dispatch Intent Tool — End-to-End Execution Wiring (fetch mocked)
 *
 * Every existing test in dispatch-intent.test.ts uses dryRun:true, so no test
 * exercises the real execution path: handleDispatchIntentTool ->
 * dispatchOperation -> executeRequest/executeConditionalRequest ->
 * interpretResponse -> final DispatchIntentResult.status mapping. The
 * individual pieces (interpretResponse's status-code table, executeRequest's
 * non-JSON fallback, executeConditionalRequest's ETag flow) are already unit
 * tested in isolation in tests/unit/clients/intent-management-client.test.ts
 * — this file only closes the wiring gap: does handleDispatchIntentTool
 * correctly thread a real HTTP response all the way through to its own
 * result.status?
 *
 * fetch is mocked — no network, no cluster required.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent';
import { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { signConfirmation } from '../../../src/tools/confirmation-tokens';
import { buildConfirmationBody } from '../../../src/tools/operation-dispatcher';
// Each result here stands in for one resolveIntent signed: ready, with its dispatch verdict (issue #237 Phase 2).
import { withVerdict } from './helpers/dispatch-intent-harness';
import { useInMemorySpentNonceStore } from './helpers/spent-nonce-store';

// Spends go to a fresh in-memory store per test, never to a database the shell's POSTGRES_HOST names (#350, CR-003).
useInMemorySpentNonceStore();

const mockLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

function fetchResponse(opts: {
  status?: number;
  body?: unknown;
  etag?: string;
  contentType?: string | null;
} = {}) {
  const { status = 200, body, etag, contentType = 'application/json' } = opts;
  return {
    status,
    headers: {
      get(name: string) {
        const k = name.toLowerCase();
        if (k === 'content-type') return contentType;
        if (k === 'etag') return etag ?? null;
        return null;
      },
    },
    json: async () => {
      if (body === undefined) throw new Error('no json body');
      return body;
    },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

const fetchMock = vi.fn();

/**
 * A result as resolveIntent hands it over: the confirmation body is what the gate signs
 * (buildConfirmationBody over the operation and request body), so the token binds the method, path and
 * target the request is built from. The body used to be hand-built here without them.
 */
function writeResolveResult(operation: string) {
  const operationBlock = {
    service: 'ic-ms',
    operation,
    operationClass: 'create',
    inScope: true,
    confidence: 0.95,
  } as NonNullable<IntentResolutionResult['operation']>;
  const confirmationBody = buildConfirmationBody(operationBlock, { name: 'Test' });
  const token = signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!);
  const resolveResult: IntentResolutionResult = withVerdict({
    resolved: true,
    operation: operationBlock,
    dispatch: { ready: true, confirmationBody, confirmationToken: token },
    requestBody: { name: 'Test' },
  });
  return { resolveResult, token };
}

function conditionalResolveResult() {
  const operationBlock = {
    service: 'ic-ms',
    operation: 'submitExistingDraft',
    operationClass: 'conditional',
    inScope: true,
    confidence: 0.9,
    target: { id: 'int-001' },
  } as NonNullable<IntentResolutionResult['operation']>;
  const confirmationBody = buildConfirmationBody(operationBlock, { submit: true });
  const token = signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!);
  const resolveResult: IntentResolutionResult = withVerdict({
    resolved: true,
    operation: operationBlock,
    dispatch: { ready: true, confirmationBody, confirmationToken: token },
    requestBody: { submit: true },
  });
  return { resolveResult, token };
}

describe('Dispatch Intent Tool — Execution Wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
    process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
    delete process.env.ID_MS_BASE_URL;
    delete process.env.ID_MS_BEARER_TOKEN;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('IC-MS error response handling (create/non-conditional)', () => {
    test('201 create → dispatched, response body/status/etag surfaced', async () => {
      fetchMock.mockResolvedValueOnce(
        fetchResponse({ status: 201, body: { id: 'int-1' }, etag: 'W/"v1"' })
      );
      const { resolveResult, token } = writeResolveResult('createIntent');
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
      });
      expect(result.status).toBe('dispatched');
      expect(result.response).toEqual({ status: 201, body: { id: 'int-1' }, etag: 'W/"v1"' });
    });

    test('422 semantic validation failure → rejected', async () => {
      fetchMock.mockResolvedValueOnce(
        fetchResponse({ status: 422, body: 'spec not admissible', contentType: 'application/json' })
      );
      const { resolveResult, token } = writeResolveResult('createIntent');
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
      });
      expect(result.status).toBe('rejected');
      expect(result.response?.status).toBe(422);
      expect(result.reason).toContain('spec not admissible');
    });

    test('non-JSON error body (HTML 500 page) does not crash — falls back to text', async () => {
      fetchMock.mockResolvedValueOnce(
        fetchResponse({ status: 500, body: '<html><body>Internal Server Error</body></html>', contentType: 'text/html' })
      );
      const { resolveResult, token } = writeResolveResult('createIntent');
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
      });
      expect(result.status).toBe('needs_renegotiation');
      expect(result.response?.body).toBe('<html><body>Internal Server Error</body></html>');
    });
  });

  describe('IC-MS error response handling (conditional)', () => {
    test('412 ETag mismatch on conditional dispatch → needs_renegotiation', async () => {
      fetchMock
        .mockResolvedValueOnce(fetchResponse({ status: 200, body: { id: 'int-001' }, etag: 'W/"e1"' })) // GET for ETag
        .mockResolvedValueOnce(fetchResponse({ status: 412, body: 'precondition failed' })); // PATCH
      const { resolveResult, token } = conditionalResolveResult();
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
      });
      expect(result.status).toBe('needs_renegotiation');
      expect(result.response?.status).toBe(412);
    });
  });

  describe('Destructive ops with ifMatch:true fetch the ETag first (routing keyed on catalogue, not operationClass)', () => {
    test('deleteIntent dispatch does GET-for-ETag then DELETE with If-Match — not a bare DELETE', async () => {
      fetchMock
        .mockResolvedValueOnce(fetchResponse({ status: 200, body: { id: 'int-victim' }, etag: 'W/"e7"' })) // GET for ETag
        .mockResolvedValueOnce(fetchResponse({ status: 204 })); // DELETE

      const operationBlock = {
        service: 'ic-ms',
        operation: 'deleteIntent',
        operationClass: 'destructive',
        inScope: true,
        confidence: 1.0,
        target: { intentId: 'int-victim' },
      } as NonNullable<IntentResolutionResult['operation']>;
      const confirmationBody = buildConfirmationBody(operationBlock, {});
      const token = signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!);
      const resolveResult: IntentResolutionResult = withVerdict({
        resolved: true,
        operation: operationBlock,
        dispatch: { ready: true, confirmationBody, confirmationToken: token },
        requestBody: {},
      });

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
      });

      expect(result.status).toBe('dispatched');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // Call 1: GET to fetch the ETag
      expect(fetchMock.mock.calls[0][1].method).toBe('GET');
      // Call 2: DELETE carrying the fetched ETag as If-Match
      expect(fetchMock.mock.calls[1][1].method).toBe('DELETE');
      expect(fetchMock.mock.calls[1][1].headers['If-Match']).toBe('W/"e7"');
    });
  });

  describe('Timeout / network failure', () => {
    test('fetch rejecting (network down) surfaces as a bounded needs_renegotiation, not a hang or crash', async () => {
      fetchMock.mockRejectedValueOnce(new Error('network down'));
      const { resolveResult, token } = writeResolveResult('createIntent');
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
      });
      expect(result.status).toBe('needs_renegotiation');
      expect(result.response?.status).toBe(500);
    });

    test('fetch rejecting with an abort/timeout error is caught the same way, no unhandled rejection', async () => {
      const abortError = new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      fetchMock.mockRejectedValueOnce(abortError);
      const { resolveResult, token } = writeResolveResult('createIntent');
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
      });
      expect(result.status).toBe('needs_renegotiation');
      expect(result.response?.status).toBe(500);
    });
  });

  describe('ID-MS base URL / bearer token fallback', () => {
    test('ID-MS operation falls back to IC_MS_BASE_URL/IC_MS_BEARER_TOKEN when ID_MS_* unset', async () => {
      fetchMock.mockResolvedValueOnce(fetchResponse({ status: 201, body: { id: 'spec-1' } }));
      const operationBlock: NonNullable<IntentResolutionResult['operation']> = {
        service: 'id-ms',
        operation: 'createSpecification',
        operationClass: 'create',
        inScope: true,
        confidence: 0.9,
      };
      const confirmationBody = buildConfirmationBody(operationBlock, { name: 'Test Spec' });
      const token = signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!);
      const resolveResult: IntentResolutionResult = withVerdict({
        resolved: true,
        operation: operationBlock,
        dispatch: { ready: true, confirmationBody, confirmationToken: token },
        requestBody: { name: 'Test Spec' },
      });

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
      });

      expect(result.status).toBe('dispatched');
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('http://ic-ms:3000/intentManagement/v5/intentSpecification');
      expect(init.headers.Authorization).toBe('Bearer test-bearer-token');
      // What is sent carries the token; what is returned to the caller does not (issue #238).
      expect(result.request?.headers.Authorization).toBeUndefined();
    });

    test('ID-MS operation uses ID_MS_BASE_URL/ID_MS_BEARER_TOKEN when explicitly set', async () => {
      process.env.ID_MS_BASE_URL = 'http://id-ms:4000';
      process.env.ID_MS_BEARER_TOKEN = 'id-ms-token';
      fetchMock.mockResolvedValueOnce(fetchResponse({ status: 201, body: { id: 'spec-1' } }));
      const operationBlock: NonNullable<IntentResolutionResult['operation']> = {
        service: 'id-ms',
        operation: 'createSpecification',
        operationClass: 'create',
        inScope: true,
        confidence: 0.9,
      };
      const confirmationBody = buildConfirmationBody(operationBlock, { name: 'Test Spec' });
      const token = signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!);
      const resolveResult: IntentResolutionResult = withVerdict({
        resolved: true,
        operation: operationBlock,
        dispatch: { ready: true, confirmationBody, confirmationToken: token },
        requestBody: { name: 'Test Spec' },
      });

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
      });

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('http://id-ms:4000/intentManagement/v5/intentSpecification');
      expect(init.headers.Authorization).toBe('Bearer id-ms-token');
      // What is sent carries the token; what is returned to the caller does not (issue #238).
      expect(result.request?.headers.Authorization).toBeUndefined();
    });

    test('missing IC_MS_BEARER_TOKEN entirely → request sent without Authorization header (surfaces as IC-MS 401)', async () => {
      delete process.env.IC_MS_BEARER_TOKEN;
      fetchMock.mockResolvedValueOnce(fetchResponse({ status: 401, body: { error: 'Missing Authorization header' } }));
      const { resolveResult, token } = writeResolveResult('createIntent');
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
      });
      const [, init] = fetchMock.mock.calls[0];
      expect(init.headers.Authorization).toBeUndefined();
      expect(result.request?.headers.Authorization).toBeUndefined();
      expect(result.status).toBe('rejected');
      expect(result.response?.status).toBe(401);
    });
  });

  describe('Idempotency — concurrent creates', () => {
    // Issue #237 Phase 2: a token is single use, so two creates are two confirmations, each with its own token.
    test('two concurrent creates with identical requestBody are dispatched independently with distinct ids', async () => {
      fetchMock
        .mockResolvedValueOnce(fetchResponse({ status: 201, body: { id: 'int-aaa' } }))
        .mockResolvedValueOnce(fetchResponse({ status: 201, body: { id: 'int-bbb' } }));

      const first = writeResolveResult('createIntent');
      const second = writeResolveResult('createIntent');
      const [result1, result2] = await Promise.all([
        handleDispatchIntentTool(null, mockLogger as any, { resolveResult: first.resolveResult, confirmationToken: first.token }),
        handleDispatchIntentTool(null, mockLogger as any, { resolveResult: second.resolveResult, confirmationToken: second.token }),
      ]);

      expect(result1.status).toBe('dispatched');
      expect(result2.status).toBe('dispatched');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const ids = [result1.response?.body, result2.response?.body].map((b: any) => b?.id);
      expect(new Set(ids).size).toBe(2); // distinct — no dedup/idempotency-key collision
    });

    test('one token posted by two concurrent calls is sent once: the other call is TOKEN_ALREADY_USED', async () => {
      fetchMock.mockResolvedValue(fetchResponse({ status: 201, body: { id: 'int-aaa' } }));

      const { resolveResult, token } = writeResolveResult('createIntent');
      const results = await Promise.all([
        handleDispatchIntentTool(null, mockLogger, { resolveResult, confirmationToken: token }),
        handleDispatchIntentTool(null, mockLogger, { resolveResult, confirmationToken: token }),
      ]);

      expect(results.map((r) => [r.status, r.error?.code]).sort()).toEqual([
        ['dispatched', undefined],
        ['rejected', 'TOKEN_ALREADY_USED'],
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
