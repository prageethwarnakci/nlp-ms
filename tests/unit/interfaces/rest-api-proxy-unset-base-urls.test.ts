/**
 * The /intentManagement/v5/* proxy routes with IC_MS_BASE_URL and/or ID_MS_BASE_URL unset (GitHub issue #319, item 1).
 *
 * A proxy route whose service's URL is unset answers 503 SERVICE_UNAVAILABLE, "Upstream service not configured", and contacts
 * nothing. An ID-MS route does not fall back to IC_MS_BASE_URL. dispatchIntent fails closed too since GitHub issue #328 (it used to
 * fall back to http://localhost:3000): it refuses with BASE_URL_NOT_CONFIGURED, and an ID-MS operation there does fall back to
 * IC_MS_BASE_URL (tests/unit/tools/dispatch-unset-base-urls.test.ts). This file pins the proxy's behaviour, which #328 did not change.
 *
 * Proxy writes are turned on here: with them off, a write is refused before the URL is looked at (GitHub issue #805,
 * rest-api-proxy-writes.test.ts).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { routerAnswer } from './helpers/rest-router-harness';

const IC = 'http://ic-ms:3000';
const ID = 'http://id-ms:4000';
const VARIABLES = ['IC_MS_BASE_URL', 'ID_MS_BASE_URL', 'IMS_PROXY_WRITES_ENABLED'] as const;

const IC_MS_ROUTES: Array<[string, string]> = ['GET', 'PUT', 'POST', 'DELETE'].map((method) => [method, '/intentManagement/v5/intent/int-1']);
const ID_MS_ROUTES: Array<[string, string]> = [
  ['POST', '/intentManagement/v5/intentSpecification'],
  ...['GET', 'PUT', 'POST', 'DELETE'].map((method): [string, string] => [method, '/intentManagement/v5/intentSpecification/draft/d-1']),
  ['GET', '/intentManagement/v5/intentSpecification/ispec-1'],
  ['DELETE', '/intentManagement/v5/intentSpecification/ispec-1'],
];

const NOT_CONFIGURED = { status: 503, body: { success: false, error: { code: 'SERVICE_UNAVAILABLE', message: 'Upstream service not configured' } } };

const fetchMock = vi.fn(async () => ({ status: 200, headers: { get: () => null }, text: async () => '{"ok":true}' }));
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(VARIABLES.map((key) => [key, process.env[key]]));
  for (const key of VARIABLES) delete process.env[key];
  process.env.IMS_PROXY_WRITES_ENABLED = 'true';
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of VARIABLES) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('both URLs unset: every proxy route answers 503 and contacts nothing', () => {
  test.each([...IC_MS_ROUTES, ...ID_MS_ROUTES])('%s %s', async (method, path) => {
    expect(await routerAnswer(method, path, { any: 'body' })).toMatchObject(NOT_CONFIGURED);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('one URL unset: that service\'s routes answer 503, the other service\'s routes are proxied', () => {
  test.each(ID_MS_ROUTES)('only IC_MS_BASE_URL set: %s %s answers 503 (no fallback to IC-MS)', async (method, path) => {
    process.env.IC_MS_BASE_URL = IC;

    expect(await routerAnswer(method, path)).toMatchObject(NOT_CONFIGURED);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(IC_MS_ROUTES)('only ID_MS_BASE_URL set: %s %s answers 503', async (method, path) => {
    process.env.ID_MS_BASE_URL = ID;

    expect(await routerAnswer(method, path)).toMatchObject(NOT_CONFIGURED);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('the configured service is still proxied: GET intent with only IC_MS_BASE_URL set', async () => {
    process.env.IC_MS_BASE_URL = IC;

    expect((await routerAnswer('GET', '/intentManagement/v5/intent/int-1')).status).toBe(200);
    expect(fetchMock.mock.calls.map((call) => (call as unknown[])[0])).toEqual([`${IC}/intentManagement/v5/intent/int-1`]);
  });
});
