/**
 * IC-MS / ID-MS HTTP Client Tests — M3 dispatch execution
 *
 * Covers the only previously-untested M3 code: real HTTP execution
 * (executeRequest), the ETag read-then-write pattern (executeConditionalRequest),
 * and the HTTP-status → semantic-outcome mapping (interpretResponse).
 * fetch is mocked — no network, fully deterministic.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  executeRequest,
  executeConditionalRequest,
  interpretResponse,
} from '../../../src/clients/intent-management-client';
import type { DispatchRequest } from '../../../src/tools/operation-dispatcher';

// Build a minimal Response-like object the client understands.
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

/** The base URL every call names: the client has no default (GitHub issue #328). */
const BASE_URL = 'http://ic-ms:3000';
const OPTIONS = { baseUrl: BASE_URL };

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('intent-management-client', () => {
  describe('executeRequest', () => {
    const createReq: DispatchRequest = {
      method: 'POST',
      path: '/intentManagement/v5/intent',
      headers: { 'Content-Type': 'application/json' },
      body: { name: 'surgical slice' },
    };

    test('POST returns status, parsed JSON body, and ETag', async () => {
      fetchMock.mockResolvedValueOnce(
        fetchResponse({ status: 201, body: { id: 'int-1' }, etag: 'W/"v1"' })
      );

      const result = await executeRequest(createReq, { baseUrl: 'http://ic-ms:3000' });

      expect(result.status).toBe(201);
      expect(result.body).toEqual({ id: 'int-1' });
      expect(result.etag).toBe('W/"v1"');
      // URL = baseUrl + path
      expect(fetchMock).toHaveBeenCalledWith(
        'http://ic-ms:3000/intentManagement/v5/intent',
        expect.objectContaining({ method: 'POST', body: JSON.stringify(createReq.body) })
      );
    });

    test('adds Authorization Bearer when token given and none present', async () => {
      fetchMock.mockResolvedValueOnce(fetchResponse({ status: 200, body: {} }));
      await executeRequest(createReq, { ...OPTIONS, bearerToken: 'tok-123' });
      const [, init] = fetchMock.mock.calls[0];
      expect(init.headers.Authorization).toBe('Bearer tok-123');
    });

    test('does not override an existing Authorization header', async () => {
      fetchMock.mockResolvedValueOnce(fetchResponse({ status: 200, body: {} }));
      const reqWithAuth: DispatchRequest = {
        ...createReq,
        headers: { ...createReq.headers, Authorization: 'Bearer original' },
      };
      await executeRequest(reqWithAuth, { ...OPTIONS, bearerToken: 'tok-123' });
      const [, init] = fetchMock.mock.calls[0];
      expect(init.headers.Authorization).toBe('Bearer original');
    });

    test('omits body for bodyless requests (e.g. GET)', async () => {
      fetchMock.mockResolvedValueOnce(fetchResponse({ status: 200, body: {} }));
      const getReq: DispatchRequest = { method: 'GET', path: '/intent/int-1', headers: {} };
      await executeRequest(getReq, OPTIONS);
      const [, init] = fetchMock.mock.calls[0];
      expect(init.body).toBeUndefined();
    });

    // OpenSpec change dispatch-fail-closed-and-report-reads (issue #328): no default base URL. An empty or missing one throws
    // before any URL is built, and nothing is sent.
    test.each([
      ['no options', undefined],
      ['no baseUrl', {}],
      ['an empty baseUrl', { baseUrl: '' }],
    ])('negative: %s throws and sends nothing', async (_label, options) => {
      fetchMock.mockResolvedValue(fetchResponse({ status: 200, body: {} }));
      await expect(executeRequest({ method: 'GET', path: '/intent/x', headers: {} }, options as never)).rejects.toThrow(/base URL/);
      await expect(executeConditionalRequest({ method: 'DELETE', path: '/intentManagement/v5/intent/int-1', headers: {} }, options as never)).rejects.toThrow(/base URL/);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('returns text body when content-type is not JSON', async () => {
      fetchMock.mockResolvedValueOnce(
        fetchResponse({ status: 200, body: 'plain text', contentType: 'text/plain' })
      );
      const result = await executeRequest({ method: 'GET', path: '/x', headers: {} }, OPTIONS);
      expect(result.body).toBe('plain text');
    });

    test('JSON parse failure yields undefined body (no throw)', async () => {
      fetchMock.mockResolvedValueOnce(
        fetchResponse({ status: 200, body: undefined, contentType: 'application/json' })
      );
      const result = await executeRequest({ method: 'GET', path: '/x', headers: {} }, OPTIONS);
      expect(result.status).toBe(200);
      expect(result.body).toBeUndefined();
    });

    test('network/timeout error → status 500 with message', async () => {
      fetchMock.mockRejectedValueOnce(new Error('network down'));
      const result = await executeRequest(createReq, OPTIONS);
      expect(result.status).toBe(500);
      expect(result.error).toBe('network down');
    });
  });

  describe('interpretResponse status mapping', () => {
    const r = (status: number, body?: unknown) =>
      interpretResponse(status, { status, body }, 'create');

    test('200/201/204 → dispatched', () => {
      expect(r(200).outcome).toBe('dispatched');
      expect(r(201).outcome).toBe('dispatched');
      expect(r(204).outcome).toBe('dispatched');
    });

    test('202 → dispatched (async accept, e.g. deleteIntent termination-in-progress)', () => {
      const out = r(202, { lifecycleStatus: 'Terminated', statusReason: 'Intent termination requested and accepted.' });
      expect(out.outcome).toBe('dispatched');
    });

    test('412 → submission_uncertain (ETag mismatch, re-fetch)', () => {
      const out = r(412);
      expect(out.outcome).toBe('submission_uncertain');
      expect(out.message).toMatch(/ETag mismatch/i);
    });

    test('428 → submission_uncertain (dispatcher bug: missing If-Match)', () => {
      const out = r(428);
      expect(out.outcome).toBe('submission_uncertain');
      expect(out.message).toMatch(/If-Match/i);
    });

    test('422 → rejected (downstream semantic validation), includes body', () => {
      const out = r(422, 'spec not admissible');
      expect(out.outcome).toBe('rejected');
      expect(out.message).toContain('spec not admissible');
    });

    test('400/401/403/404 → rejected (client error)', () => {
      for (const s of [400, 401, 403, 404]) {
        expect(r(s).outcome).toBe('rejected');
      }
    });

    test('5xx → submission_uncertain (no auto-retry for creates)', () => {
      for (const s of [500, 502, 503, 504]) {
        const out = r(s);
        expect(out.outcome).toBe('submission_uncertain');
        expect(out.message).toMatch(/Server error/i);
      }
    });

    test('unexpected status → submission_uncertain', () => {
      const out = r(418);
      expect(out.outcome).toBe('submission_uncertain');
      expect(out.message).toMatch(/Unexpected status/i);
    });
  });

  describe('executeConditionalRequest (GET-ETag-PATCH)', () => {
    const patchReq: DispatchRequest = {
      method: 'PATCH',
      path: '/intent/int-1',
      headers: { 'Content-Type': 'application/json' },
      body: { submit: true },
    };

    test('GET fetches ETag, then PATCH carries If-Match and succeeds', async () => {
      fetchMock
        .mockResolvedValueOnce(fetchResponse({ status: 200, body: { id: 'int-1' }, etag: 'W/"e1"' })) // GET
        .mockResolvedValueOnce(fetchResponse({ status: 200, body: { id: 'int-1', state: 'admitted' } })); // PATCH

      const result = await executeConditionalRequest(patchReq, { baseUrl: 'http://ic-ms:3000' });

      expect(result.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      // First call is the GET
      expect(fetchMock.mock.calls[0][1].method).toBe('GET');
      // Second call is the PATCH with If-Match set to the GET's ETag
      const patchInit = fetchMock.mock.calls[1][1];
      expect(patchInit.method).toBe('PATCH');
      expect(patchInit.headers['If-Match']).toBe('W/"e1"');
    });

    test('unextractable id in path → 400 without any fetch', async () => {
      const bad: DispatchRequest = { method: 'PATCH', path: '/nonsense', headers: {} };
      const result = await executeConditionalRequest(bad, OPTIONS);
      expect(result.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('GET non-200 → surfaced as fetch-for-ETag failure', async () => {
      fetchMock.mockResolvedValueOnce(fetchResponse({ status: 404, body: 'not found' }));
      const result = await executeConditionalRequest(patchReq, OPTIONS);
      expect(result.status).toBe(404);
      expect(result.error).toMatch(/Failed to fetch resource for ETag/i);
      expect(fetchMock).toHaveBeenCalledTimes(1); // never reached PATCH
    });

    test('GET 200 but no ETag → 500 (cannot do conditional update)', async () => {
      fetchMock.mockResolvedValueOnce(fetchResponse({ status: 200, body: {}, etag: undefined }));
      const result = await executeConditionalRequest(patchReq, OPTIONS);
      expect(result.status).toBe(500);
      expect(result.error).toMatch(/no ETag/i);
    });

    test('PATCH 412 → returns 412 with retry guidance (concurrent edit)', async () => {
      fetchMock
        .mockResolvedValueOnce(fetchResponse({ status: 200, body: {}, etag: 'W/"e1"' })) // GET
        .mockResolvedValueOnce(fetchResponse({ status: 412, body: 'precondition failed' })); // PATCH
      const result = await executeConditionalRequest(patchReq, OPTIONS);
      expect(result.status).toBe(412);
      expect(result.error).toMatch(/ETag mismatch.*retry/i);
    });
  });

  // OpenSpec change close-dispatch-target-id-gaps, issue #284 item 1. The path it is given is the one fillPath writes: the
  // target id is one encodeURIComponent segment. The id guard used to take only [a-zA-Z0-9-]+, so it refused honest ids
  // (draft_77, ispec.v1) and every encoded id, and it did so only after the confirmation token was issued.
  describe('executeConditionalRequest accepts exactly the one-segment paths fillPath writes', () => {
    const PREFIXES = ['/intentManagement/v5/intent/', '/intentManagement/v5/intentSpecification/', '/intentManagement/v5/intentSpecification/draft/'];
    const IDS = ['int-1234', 'draft_77', 'ispec.v1', 'a.b.c-1_2', 'a/b', 'a b', 'ü-1', 'a%2Fb', 'a?y=1', 'a#b', '$`', 'x{draftId}', 'int-1\n', "a!b*c'(d)~", '...', '..a'];

    test.each(PREFIXES.flatMap((prefix) => IDS.map((id) => [prefix, id] as const)))('%s + %j: GET for the ETag, then the write, both to that path', async (prefix, id) => {
      const path = `${prefix}${encodeURIComponent(id)}`;
      fetchMock
        .mockResolvedValueOnce(fetchResponse({ status: 200, body: {}, etag: 'W/"e1"' }))
        .mockResolvedValueOnce(fetchResponse({ status: 200, body: {} }));

      const result = await executeConditionalRequest({ method: 'PUT', path, headers: {}, body: { name: 'x' } }, { baseUrl: 'http://ic-ms:3000' });

      expect(result.status).toBe(200);
      expect(fetchMock.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
        ['GET', `http://ic-ms:3000${path}`],
        ['PUT', `http://ic-ms:3000${path}`],
      ]);
    });

    // [label, the last path segment]. None is a segment encodeURIComponent writes for an id, or it names no resource.
    const NOT_ONE_SEGMENT: Array<[string, string]> = [
      ['the dot segment .', '.'],
      ['the dot segment ..', '..'],
      ['an encoded dot', '%2e'],
      ['an encoded dot segment', '%2E%2E'],
      ['a half-encoded dot segment', '.%2e'],
      ['a raw slash', 'a/b'],
      ['a raw query', 'a?y=1'],
      ['a raw fragment', 'a#b'],
      ['a raw space', 'a b'],
      ['a raw non-ASCII character', 'ü-1'],
      ['a bare percent sign', 'a%'],
      ['a percent sign with no hex digits', '%zz'],
      ['an invalid UTF-8 sequence', '%C3'],
      ['an unnecessary escape', '%61'],
      ['a lower-case escape', 'a%2fb'],
      ['an empty segment', ''],
    ];

    test.each(NOT_ONE_SEGMENT)('%s: refused with 400 before any request', async (_label, segment) => {
      const result = await executeConditionalRequest({ method: 'DELETE', path: `/intentManagement/v5/intent/${segment}`, headers: {} }, OPTIONS);

      expect(result.status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
