/**
 * GitHub issue #365: a request with a malformed URL or Host header gets a controlled 400, and the server keeps serving.
 *
 * One unauthenticated request such as `GET //`, or any request with `Host: x:99999`, used to make the server process
 * exit: the tracing span parsed the URL with `new URL` before the request handler's error handling, the throw became an
 * unhandled rejection, and src/mcp/server.ts exits on those. Now the handler answers 400 INVALID_REQUEST before
 * authentication and before any body is read, and a valid request afterwards is served.
 *
 * A real nlp-ms HTTP server with auth enabled, as deployed. The token is read per request (isAuthEnabled), so it is set
 * once the server has started (startTestServer clears it). Requests go through node:http, which sends the path and
 * the Host exactly as given.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendRaw, startTestServer, type RawResponse, type TestServer } from './_helpers/http-test-server';

process.env.AI_PROVIDER = 'anthropic';
for (const name of ['ANTHROPIC_API_KEY', 'AI_PROVIDER_KEY', 'CUSTOM_LLM_BASE_URL', 'AI_PROVIDER_BASE_URL']) delete process.env[name];
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));

const TOKEN = 'malformed-request-target-token';
/** A wait for a server that never answers: long enough for a loopback answer, short enough to fail fast. */
const RESPONSE_TIMEOUT_MS = 3_000;

let testServer: TestServer;
let savedToken: string | undefined;
/** Every unhandled rejection while this file runs: before the fix, each malformed request added one. */
const unhandledRejections: unknown[] = [];
const recordRejection = (reason: unknown): void => {
  unhandledRejections.push(reason);
};

beforeAll(async () => {
  savedToken = process.env.NLP_MS_AUTH_TOKEN;
  process.on('unhandledRejection', recordRejection);
  testServer = await startTestServer();
  process.env.NLP_MS_AUTH_TOKEN = TOKEN;
});

afterEach(() => {
  // Taken out each time, so a rejection fails only the test that caused it.
  expect(unhandledRejections.splice(0)).toEqual([]);
});

afterAll(async () => {
  process.off('unhandledRejection', recordRejection);
  await testServer?.server.stop();
  if (savedToken === undefined) delete process.env.NLP_MS_AUTH_TOKEN;
  else process.env.NLP_MS_AUTH_TOKEN = savedToken;
});

function get(path: string, headers: Record<string, string> = {}): Promise<RawResponse> {
  return sendRaw(testServer.port, { method: 'GET', path, headers, body: [], responseTimeoutMs: RESPONSE_TIMEOUT_MS });
}

function expectInvalidRequest(response: RawResponse, message: string): void {
  expect(response.status).toBe(400);
  expect(JSON.parse(response.body)).toEqual({ success: false, error: { code: 'INVALID_REQUEST', message } });
}

/** The server is still up and serving: the public health check, and an authenticated read of the OpenAPI document. */
async function expectStillServing(): Promise<void> {
  const health = await get('/healthz');
  expect(health.status).toBe(200);
  expect(JSON.parse(health.body)).toEqual({ status: 'ok' });

  const document = await get('/api/v1/openapi', { Authorization: `Bearer ${TOKEN}` });
  expect(document.status).toBe(200);
  expect(JSON.parse(document.body)).toMatchObject({ openapi: expect.any(String) });
}

describe('a malformed URL or Host header gets 400 and the server keeps serving (#365)', () => {
  describe('a request-target new URL cannot parse', () => {
    test.each(['//', '//:99999/x', '//[/api/v1/openapi', '//?x=1', 'http://x:99999/healthz'])(
      'GET %s without a token: 400 INVALID_REQUEST, then a valid request is served',
      async (path) => {
        expectInvalidRequest(await get(path), 'Malformed request URL');

        await expectStillServing();
      }
    );

    test('GET // with a valid token: still 400, not routed anywhere', async () => {
      expectInvalidRequest(await get('//', { Authorization: `Bearer ${TOKEN}` }), 'Malformed request URL');
    });

    // The body is declared but never sent: a server that waited to read it would never answer.
    test('POST // declaring a body it never sends: 400 before any body is read', async () => {
      const response = await sendRaw(testServer.port, {
        method: 'POST',
        path: '//',
        headers: { 'Content-Length': 1_000_000 },
        body: [],
        responseTimeoutMs: RESPONSE_TIMEOUT_MS,
      });

      expectInvalidRequest(response, 'Malformed request URL');
      await expectStillServing();
    });
  });

  describe('a Host header that is not a valid authority', () => {
    test.each(['x:99999', '127.0.0.1:99999', '[', 'a:b:c', 'a b', 'a/b', 'user@x'])(
      'GET /healthz with Host %j: 400 INVALID_REQUEST, then a valid request is served',
      async (host) => {
        expectInvalidRequest(await get('/healthz', { Host: host }), 'Malformed Host header');

        await expectStillServing();
      }
    );

    test('an authenticated MCP request with Host x:99999: still 400', async () => {
      const response = await sendRaw(testServer.port, {
        path: '/mcp',
        headers: { Host: 'x:99999', Authorization: `Bearer ${TOKEN}`, Accept: 'application/json, text/event-stream' },
        body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })),
        responseTimeoutMs: RESPONSE_TIMEOUT_MS,
      });

      expectInvalidRequest(response, 'Malformed Host header');
    });
  });

  // Review finding CR-001: an absolute-form request-target can carry user info. The warning logs what was malformed,
  // the method, and the router's path when the URL parsed; never the raw target, its authority, query or fragment.
  describe('the warning logged for a malformed request records no credentials, query or fragment', () => {
    test.each([
      {
        name: 'a malformed absolute-form URL with user info',
        path: 'http://user:SECRETCANARY@x:99999/healthz?token=QUERYCANARY#FRAGMENTCANARY',
        headers: {} as Record<string, string>,
        logged: { malformed: 'URL', method: 'GET' },
        message: 'Malformed request URL',
      },
      {
        name: 'a parseable absolute-form URL with user info, and a malformed Host',
        path: 'http://user:SECRETCANARY@nlp-ms.example/api/../healthz?token=QUERYCANARY#FRAGMENTCANARY',
        headers: { Host: 'x:99999' } as Record<string, string>,
        logged: { malformed: 'Host header', method: 'GET', path: '/healthz' },
        message: 'Malformed Host header',
      },
    ])('$name: the warning holds $logged.malformed, the method and at most the normalized path', async ({ path, headers, logged, message }) => {
      const warn = vi.spyOn(console, 'warn');
      try {
        expectInvalidRequest(await get(path, headers), message);

        const lines = warn.mock.calls.map((call) => String(call[0])).filter((line) => line.includes('Malformed request refused'));
        expect(lines).toHaveLength(1);
        expect(lines[0]).not.toMatch(/SECRETCANARY|QUERYCANARY|FRAGMENTCANARY|user:/);
        expect(JSON.parse(lines[0].slice(lines[0].indexOf('{')))).toEqual(logged);
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('well-formed requests are served as before', () => {
    test.each(['localhost', 'nlp-ms.127.0.0.1.nip.io:8180', '[::1]:3456', 'EXAMPLE.com:80', ''])(
      'GET /healthz with Host %j: 200',
      async (host) => {
        const response = await get('/healthz', { Host: host });

        expect(response.status).toBe(200);
        expect(JSON.parse(response.body)).toEqual({ status: 'ok' });
      }
    );

    test('a scheme-relative request-target that parses is read the router\'s way, not refused', async () => {
      // new URL reads `//x/api/v1/openapi` as host `x` and path `/api/v1/openapi`: the authentication exemption and the
      // router agree on that path, so the public document is served.
      const response = await get('//x/api/v1/openapi');

      expect(response.status).toBe(200);
      expect(JSON.parse(response.body)).toMatchObject({ openapi: expect.any(String) });
    });

    test('a request without a token is still refused with 401', async () => {
      const response = await get('/api/v1/nlp/audit/resolutions');

      expect(response.status).toBe(401);
      expect(JSON.parse(response.body)).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED' } });
    });
  });
});
