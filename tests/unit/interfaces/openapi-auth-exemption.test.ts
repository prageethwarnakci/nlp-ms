/**
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length, design D7, audit M1): the authentication
 * exemption for the OpenAPI document covers reads only.
 *
 * Every POST and PUT body is read and parsed, under the body cap, before the request is routed. The exemption used to
 * apply to any method on any path starting with /api/v1/openapi, so an unauthenticated caller could make the server
 * buffer and parse a body of up to the cap (about 61 MiB with the default content limit). Now only GET and HEAD are
 * exempt; every other method there needs the bearer token, and without it gets 401 before any of its body is read.
 *
 * Audit H1 (design D7): the exemption also used to test the raw request path with a prefix match, while the router
 * matches the normalized path (`..` and `%2e%2e` resolved, query removed). A read whose raw path started with
 * /api/v1/openapi but resolved to another route skipped authentication and reached that route's handler. Now the
 * exemption applies only when the normalized path is exactly the OpenAPI route, and the same normalized path decides
 * whether the request goes to the REST router at all.
 *
 * A real nlp-ms HTTP server with auth enabled. The token is read per request (isAuthEnabled), so it is set once the
 * server has started (startTestServer clears it).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import { mkdtempSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chunksOf, sendRaw, startTestServer, type RawResponse, type TestServer } from './_helpers/http-test-server';

process.env.AI_PROVIDER = 'anthropic';
for (const name of ['ANTHROPIC_API_KEY', 'AI_PROVIDER_KEY', 'CUSTOM_LLM_BASE_URL', 'AI_PROVIDER_BASE_URL', 'KNOWLEDGE_CONTENT_MAX_LENGTH']) delete process.env[name];
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));

const TOKEN = 'openapi-auth-exemption-token';
/** The server's body cap with the default content maximum: 6 × 10,485,760 + 1,048,576, written out. */
const CAP = 63_963_136;
/** A wait for a server that never answers: long enough for a loopback answer, short enough to fail fast. */
const RESPONSE_TIMEOUT_MS = 3_000;

let testServer: TestServer;
let savedToken: string | undefined;

/** The router's own methods the tests watch. handleAuditDispatches is private, so it is reached through this shape. */
interface WatchedRouter {
  handleRequest(req: IncomingMessage, res: ServerResponse, body?: unknown): Promise<void>;
  handleAuditDispatches(req: IncomingMessage, res: ServerResponse, ...rest: unknown[]): Promise<void>;
}

/** Every call that reached the REST router, with the raw URL it was given. */
let routerSpy: MockInstance<WatchedRouter['handleRequest']>;
/** The dispatch-audit handler, stubbed to answer 200 without a database, so a test can tell it ran. */
let auditDispatchesSpy: MockInstance<WatchedRouter['handleAuditDispatches']>;
/** Every raw request-target the HTTP server received, so a test can show its dot segments arrived as sent. */
const receivedUrls: string[] = [];
const AUDIT_STUB_BODY = JSON.stringify({ auditStub: true });

beforeAll(async () => {
  savedToken = process.env.NLP_MS_AUTH_TOKEN;
  testServer = await startTestServer();
  process.env.NLP_MS_AUTH_TOKEN = TOKEN;

  // The same module instance the server imported (startTestServer imports it lazily, after the environment is set).
  const { RestApiRouter } = await import('../../../src/interfaces/rest-api');
  const prototype = RestApiRouter.prototype as unknown as WatchedRouter;
  routerSpy = vi.spyOn(prototype, 'handleRequest');
  auditDispatchesSpy = vi.spyOn(prototype, 'handleAuditDispatches').mockImplementation(async (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(AUDIT_STUB_BODY);
  });
  // A second 'request' listener beside the server's own: it only records the URL.
  const { httpServer } = testServer.server as unknown as { httpServer: Server };
  httpServer.on('request', (req: IncomingMessage) => receivedUrls.push(req.url ?? ''));
});

beforeEach(() => {
  routerSpy?.mockClear();
  auditDispatchesSpy?.mockClear();
  receivedUrls.length = 0;
});

afterAll(async () => {
  routerSpy?.mockRestore();
  auditDispatchesSpy?.mockRestore();
  await testServer?.server.stop();
  if (savedToken === undefined) delete process.env.NLP_MS_AUTH_TOKEN;
  else process.env.NLP_MS_AUTH_TOKEN = savedToken;
});

function expectUnauthorized(response: RawResponse): void {
  expect(response.status).toBe(401);
  expect(JSON.parse(response.body)).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED' } });
}

/** A body-less read sent exactly as written: node:http does not normalize the path, unlike fetch. */
function read(method: 'GET' | 'HEAD', path: string, headers: Record<string, string> = {}): Promise<RawResponse> {
  return sendRaw(testServer.port, { method, path, headers, body: [], responseTimeoutMs: RESPONSE_TIMEOUT_MS });
}

/** Raw paths that start with the OpenAPI route and resolve, through dot segments, to another GET route. */
const DOT_SEGMENT_PATHS = [
  '/api/v1/openapi/../nlp/audit/dispatches',
  '/api/v1/openapi/%2e%2e/nlp/audit/dispatches',
  '/api/v1/openapi/%2E%2E/nlp/audit/dispatches',
  '/api/v1/openapi/%2e%2E/nlp/audit/dispatches',
  '/api/v1/openapi/.%2e/nlp/audit/dispatches',
  '/api/v1/openapi/./../nlp/audit/dispatches?limit=1',
];

describe('only reads of the OpenAPI document are exempt from authentication (#345 D7)', () => {
  describe('a write without a token is refused before its body is read', () => {
    // The body is declared but never sent: a server that waited to read it would never answer.
    test.each([
      ['POST', '/api/v1/openapi'],
      ['PUT', '/api/v1/openapi'],
      ['POST', '/api/v1/openapiX'],
      ['POST', '/api/v1/openapi?format=json'],
    ])('%s %s declaring a Content-Length of the cap, with no body sent: 401 UNAUTHORIZED', async (method, path) => {
      const response = await sendRaw(testServer.port, {
        method,
        path,
        headers: { 'Content-Length': CAP },
        body: [],
        responseTimeoutMs: RESPONSE_TIMEOUT_MS,
      });

      expectUnauthorized(response);
    });

    test('POST /api/v1/openapi streaming a body of the cap: 401 before the body is sent', async () => {
      const response = await sendRaw(testServer.port, {
        path: '/api/v1/openapi',
        headers: { 'Content-Length': CAP },
        body: () => chunksOf(CAP),
        responseTimeoutMs: RESPONSE_TIMEOUT_MS,
      });

      expectUnauthorized(response);
      expect(response.bytesWrittenAtResponse).toBeLessThan(CAP);
    });

    test('a POST with a wrong token is refused the same way', async () => {
      const response = await sendRaw(testServer.port, {
        path: '/api/v1/openapi',
        headers: { 'Content-Length': CAP, Authorization: 'Bearer not-the-token' },
        body: [],
        responseTimeoutMs: RESPONSE_TIMEOUT_MS,
      });

      expectUnauthorized(response);
    });
  });

  describe('a read whose normalized path is not the OpenAPI route needs the token (audit H1)', () => {
    test.each(DOT_SEGMENT_PATHS)('GET %s without a token: 401, and the audit handler does not run', async (path) => {
      const response = await read('GET', path);

      expectUnauthorized(response);
      expect(response.headers['www-authenticate']).toMatch(/^Bearer resource_metadata="/);
      expect(receivedUrls).toEqual([path]);
      expect(auditDispatchesSpy).not.toHaveBeenCalled();
      expect(routerSpy).not.toHaveBeenCalled();
    });

    test.each(DOT_SEGMENT_PATHS)('HEAD %s without a token: 401', async (path) => {
      const response = await read('HEAD', path);

      expect(response.status).toBe(401);
      expect(receivedUrls).toEqual([path]);
      expect(auditDispatchesSpy).not.toHaveBeenCalled();
      expect(routerSpy).not.toHaveBeenCalled();
    });

    test.each([
      '/api/v1/openapi/../version',
      '/api/v1/openapi/../knowledge?q=x',
      '/api/v1/openapi/../nlp/audit/resolutions',
      '/api/v1/openapi/%2e%2e/%2e%2e/%2e%2e/intentManagement/v5/intent/some-id',
      '/api/v1/openapi/../../../intentManagement/v5/intentSpecification/draft/some-id',
    ])('GET %s without a token: 401, and the router is not reached', async (path) => {
      const response = await read('GET', path);

      expectUnauthorized(response);
      expect(receivedUrls).toEqual([path]);
      expect(routerSpy).not.toHaveBeenCalled();
    });

    test.each([
      // Only start with the route.
      '/api/v1/openapiX',
      '/api/v1/openapi.json',
      // The router serves the document at the exact route only, not with a trailing slash or below it.
      '/api/v1/openapi/',
      '/api/v1/openapi/x/..',
      '/api/v1/openapi/anything',
    ])('GET %s without a token: 401', async (path) => {
      const response = await read('GET', path);

      expectUnauthorized(response);
      expect(routerSpy).not.toHaveBeenCalled();
    });

    test.each(['/api/v1/openapiX', '/api/v1/openapi/'])('HEAD %s without a token: 401', async (path) => {
      const response = await read('HEAD', path);

      expect(response.status).toBe(401);
    });
  });

  // The decision itself, without a server. Through the server, a request-target new URL cannot parse (a scheme-relative
  // `//` with an empty or invalid host) is refused with 400 before authentication is decided (issue #365,
  // malformed-request-target-http.test.ts), so the `undefined` cases below are reached only here.
  describe('the normalized path and the exemption decision', () => {
    type RestApi = typeof import('../../../src/interfaces/rest-api');
    let restApi: RestApi;

    beforeAll(async () => {
      restApi = await import('../../../src/interfaces/rest-api');
    });

    test.each([
      ['/api/v1/openapi', '/api/v1/openapi'],
      ['/api/v1/openapi?format=json', '/api/v1/openapi'],
      ['/api/v1/openapi/../nlp/audit/dispatches', '/api/v1/nlp/audit/dispatches'],
      ['/api/v1/openapi/%2e%2e/nlp/audit/dispatches', '/api/v1/nlp/audit/dispatches'],
      ['/api/v1/openapi/%2E%2E/nlp/audit/dispatches', '/api/v1/nlp/audit/dispatches'],
      ['/api/v1/openapi/.%2e/nlp/audit/dispatches', '/api/v1/nlp/audit/dispatches'],
      ['/api/v1/openapi/../../../intentManagement/v5/intent/x', '/intentManagement/v5/intent/x'],
      ['/api/v1/nlp/../openapi', '/api/v1/openapi'],
      ['/api/v1/openapi/x/..', '/api/v1/openapi/'],
    ])('the router normalizes %s to %s', (raw, pathname) => {
      expect(restApi.normalizedRequestPathname(raw)).toBe(pathname);
      expect(restApi.parseRequestUrl(raw).pathname).toBe(pathname);
    });

    test('a missing URL is the root, as the router reads it', () => {
      expect(restApi.normalizedRequestPathname(undefined)).toBe('/');
    });

    test.each(['//', '//:99999/api/v1/openapi', '//[/api/v1/openapi'])('%s cannot be parsed: no normalized path', (raw) => {
      expect(() => restApi.parseRequestUrl(raw)).toThrow();
      expect(restApi.normalizedRequestPathname(raw)).toBeUndefined();
    });

    test.each(['GET', 'HEAD'])('%s of exactly the OpenAPI route is a public read', (method) => {
      expect(restApi.isPublicOpenApiRead(method, '/api/v1/openapi')).toBe(true);
    });

    test.each([
      ['POST', '/api/v1/openapi'],
      ['PUT', '/api/v1/openapi'],
      ['DELETE', '/api/v1/openapi'],
      ['OPTIONS', '/api/v1/openapi'],
      [undefined, '/api/v1/openapi'],
      ['GET', '/api/v1/openapi/'],
      ['GET', '/api/v1/openapiX'],
      ['GET', '/api/v1/openapi.json'],
      ['GET', '/api/v1/openapi/anything'],
      ['GET', '/api/v1/nlp/audit/dispatches'],
      ['GET', '/API/V1/OPENAPI'],
      ['HEAD', '/api/v1/openapi/../nlp/audit/dispatches'],
    ])('%s %s is not a public read', (method, pathname) => {
      expect(restApi.isPublicOpenApiRead(method, pathname)).toBe(false);
    });

    test.each(['GET', 'HEAD'])('%s with no normalized path (the URL did not parse) is not a public read: fails closed', (method) => {
      expect(restApi.isPublicOpenApiRead(method, undefined)).toBe(false);
    });

    test('the OpenAPI route the exemption names is the one route the router serves the document at', async () => {
      const { routeDefinitions } = await import('../../../src/interfaces/routes');
      const documentRoutes = routeDefinitions.filter((route) => route.tags?.includes('Documentation'));

      expect(restApi.OPENAPI_DOCUMENT_PATH).toBe('/api/v1/openapi');
      expect(documentRoutes.map((route) => `${route.method} ${route.path}`)).toEqual([`GET ${restApi.OPENAPI_DOCUMENT_PATH}`]);
    });
  });

  describe('the OpenAPI document stays public', () => {
    test('GET /api/v1/openapi without a token returns the document', async () => {
      const response = await fetch(`${testServer.baseUrl}/api/v1/openapi`);

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ openapi: expect.any(String), paths: expect.any(Object) });
    });

    test.each(['/api/v1/openapi?format=json', '/api/v1/openapi?x=1&y=/../nlp/audit/dispatches'])(
      'GET %s without a token returns the document: the query string does not matter',
      async (path) => {
        const response = await read('GET', path);

        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toMatchObject({ openapi: expect.any(String), paths: expect.any(Object) });
        expect(auditDispatchesSpy).not.toHaveBeenCalled();
      }
    );

    // The exemption follows the path the router serves, in both directions: this one normalizes to the route.
    test('GET /api/v1/nlp/../openapi without a token returns the document the router serves there', async () => {
      const response = await read('GET', '/api/v1/nlp/../openapi');

      expect(receivedUrls).toEqual(['/api/v1/nlp/../openapi']);
      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ openapi: expect.any(String), paths: expect.any(Object) });
    });

    test('HEAD /api/v1/openapi without a token is not refused for authentication', async () => {
      const response = await fetch(`${testServer.baseUrl}/api/v1/openapi`, { method: 'HEAD' });

      expect(response.status).not.toBe(401);
    });

    test('HEAD /api/v1/openapi?format=json without a token is not refused for authentication', async () => {
      const response = await read('HEAD', '/api/v1/openapi?format=json');

      expect(response.status).not.toBe(401);
    });
  });

  describe('with the token, routing follows the same normalized path', () => {
    const auth = { Authorization: `Bearer ${TOKEN}` };

    test.each(DOT_SEGMENT_PATHS)('GET %s with the token reaches the dispatch-audit handler, as the router routes it', async (path) => {
      const response = await read('GET', path, auth);

      expect(response.status).toBe(200);
      expect(response.body).toBe(AUDIT_STUB_BODY);
      expect(auditDispatchesSpy).toHaveBeenCalledTimes(1);
      // The router is handed the raw URL and normalizes it itself.
      expect(routerSpy).toHaveBeenCalledTimes(1);
      expect(routerSpy.mock.calls[0][0].url).toBe(path);
    });

    test('a raw path outside /api/v1 that resolves into it is routed to the REST router', async () => {
      const path = '/mcp/../api/v1/nlp/audit/dispatches';
      const response = await read('GET', path, auth);

      expect(response.status).toBe(200);
      expect(response.body).toBe(AUDIT_STUB_BODY);
      expect(routerSpy).toHaveBeenCalledTimes(1);
    });

    test('a raw path under /api/v1 that resolves outside it is not routed to the REST router', async () => {
      const response = await read('GET', '/api/v1/../../mcp', auth);

      expect(response.status).not.toBe(401);
      expect(routerSpy).not.toHaveBeenCalled();
    });

    test('a dot-segment path without the token is still refused (control for the cases above)', async () => {
      const response = await read('GET', '/mcp/../api/v1/nlp/audit/dispatches');

      expectUnauthorized(response);
      expect(routerSpy).not.toHaveBeenCalled();
    });
  });

  describe('authentication is otherwise unchanged', () => {
    test('a POST to /api/v1/openapi with the token passes authentication', async () => {
      const response = await sendRaw(testServer.port, {
        path: '/api/v1/openapi',
        headers: { Authorization: `Bearer ${TOKEN}` },
        body: Buffer.from('{}'),
        responseTimeoutMs: RESPONSE_TIMEOUT_MS,
      });

      expect(response.status).not.toBe(401);
    });

    test('a GET elsewhere without a token is refused', async () => {
      const response = await fetch(`${testServer.baseUrl}/api/v1/version`);

      expect(response.status).toBe(401);
    });

    test('GET /healthz without a token is answered, and OPTIONS is answered before authentication', async () => {
      const health = await read('GET', '/healthz');
      const preflight = await sendRaw(testServer.port, { method: 'OPTIONS', path: '/api/v1/nlp/audit/dispatches', body: [], responseTimeoutMs: RESPONSE_TIMEOUT_MS });

      expect(health.status).toBe(200);
      expect(JSON.parse(health.body)).toEqual({ status: 'ok' });
      expect(preflight.status).toBe(204);
    });
  });
});
