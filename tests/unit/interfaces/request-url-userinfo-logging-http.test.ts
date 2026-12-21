/**
 * GitHub issue #368: no log line and no trace span holds the user info of a request URL.
 *
 * Node passes an absolute-form request-target such as `POST http://user:secret@host/api/v1/knowledge` to the handler
 * unchanged, and the router serves it on its path. Five log lines recorded the target with only its query redacted, so
 * the user info stayed in them, and the MCP span was renamed `MCP <raw target>`, user info and query included. Two of
 * those lines are warnings, logged at the default level: a 413, or a body that is not valid JSON, was enough.
 *
 * A real nlp-ms HTTP server with auth on, as deployed, and a tracer provider registered globally for this file,
 * exporting to memory. Every logger call is recorded, whatever its level, so the debug lines are checked too. After each
 * test, no recorded log call and no finished span may hold a canary.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace-node';
import { ConsoleLogger } from '../../../src/core/error-handling';
import { sendRaw, startTestServer, type RawResponse, type TestServer } from './_helpers/http-test-server';

process.env.AI_PROVIDER = 'anthropic';
for (const name of ['ANTHROPIC_API_KEY', 'AI_PROVIDER_KEY', 'CUSTOM_LLM_BASE_URL', 'AI_PROVIDER_BASE_URL']) delete process.env[name];
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));

const TOKEN = 'request-url-userinfo-token';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const MCP_HEADERS = { ...AUTH, Accept: 'application/json, text/event-stream' };
const RESPONSE_TIMEOUT_MS = 5_000;

const SECRET = 'USERINFOCANARY';
const QUERY = 'QUERYCANARY';
const FRAGMENT = 'FRAGMENTCANARY';
const CANARIES = /USERINFOCANARY|QUERYCANARY|FRAGMENTCANARY|user:/;

/** `path` as an absolute-form request-target with user info, a query and a fragment, each a canary. */
const absoluteForm = (path: string): string => `http://user:${SECRET}@nlp-ms.example${path}?token=${QUERY}#${FRAGMENT}`;

interface LogCall {
  level: string;
  message: string;
  data?: Record<string, unknown>;
}

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
let testServer: TestServer;
let savedToken: string | undefined;
let logCalls: LogCall[] = [];

beforeAll(async () => {
  trace.setGlobalTracerProvider(provider);
  savedToken = process.env.NLP_MS_AUTH_TOKEN;
  testServer = await startTestServer();
  process.env.NLP_MS_AUTH_TOKEN = TOKEN;
});

beforeEach(() => {
  logCalls = [];
  exporter.reset();
  // Recorded before the level check, so a debug line is seen though the server logs at info.
  for (const level of ['debug', 'info', 'warn'] as const) {
    vi.spyOn(ConsoleLogger.prototype, level).mockImplementation((message: string, data?: Record<string, unknown>) => {
      logCalls.push({ level, message, data });
    });
  }
  for (const level of ['error', 'fatal'] as const) {
    vi.spyOn(ConsoleLogger.prototype, level).mockImplementation((message: string, error?: Error, data?: Record<string, unknown>) => {
      logCalls.push({ level, message, data: { error: error && { message: error.message, stack: error.stack }, ...data } });
    });
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  const spans = await finishedSpans();
  for (const span of spans) {
    expect(JSON.stringify({ name: span.name, attributes: span.attributes, events: span.events })).not.toMatch(CANARIES);
  }
  for (const call of logCalls) {
    expect(JSON.stringify(call)).not.toMatch(CANARIES);
  }
});

afterAll(async () => {
  await testServer?.server.stop();
  if (savedToken === undefined) delete process.env.NLP_MS_AUTH_TOKEN;
  else process.env.NLP_MS_AUTH_TOKEN = savedToken;
  trace.disable();
  await provider.shutdown();
});

function send(method: string, path: string, headers: Record<string, string | number>, body: Buffer | Buffer[] = []): Promise<RawResponse> {
  return sendRaw(testServer.port, { method, path, headers, body, responseTimeoutMs: RESPONSE_TIMEOUT_MS });
}

async function finishedSpans(): Promise<ReadableSpan[]> {
  await provider.forceFlush();
  return exporter.getFinishedSpans();
}

/** The data of the one log call with `message`. */
function loggedData(message: string): Record<string, unknown> | undefined {
  const calls = logCalls.filter((call) => call.message === message);
  expect(calls.map((call) => call.message)).toEqual([message]);
  return calls[0].data;
}

describe('the warnings logged at the default level hold no user info (#368)', () => {
  test('a body that is not valid JSON: 400, and the warning logs the path and the query placeholder', async () => {
    const response = await send('POST', absoluteForm('/api/v1/knowledge'), AUTH, Buffer.from('{not json'));

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toEqual({ success: false, error: { code: 'INVALID_REQUEST', message: 'Request body must be valid JSON' } });
    expect(loggedData('Request body is not valid JSON')).toEqual({ url: '/api/v1/knowledge?<redacted>' });
    expect(loggedData('HTTP request received')).toMatchObject({ method: 'POST', url: '/api/v1/knowledge?<redacted>' });
  });

  // The body is declared over the cap but never sent: the server refuses on the declared length.
  test('a body declared over the cap: 413, and the warning logs the path and the query placeholder', async () => {
    const response = await send('POST', absoluteForm('/api/v1/knowledge'), { ...AUTH, 'Content-Length': 100_000_000 });

    expect(response.status).toBe(413);
    expect(JSON.parse(response.body)).toMatchObject({ success: false, error: { code: 'PAYLOAD_TOO_LARGE' } });
    expect(loggedData('Request body too large')).toEqual({ url: '/api/v1/knowledge?<redacted>', limit: expect.any(Number) });
  });
});

describe('the debug lines of a routed request hold no user info (#368)', () => {
  test.each([
    { name: 'absolute-form', target: absoluteForm('/api/v1/openapi'), logged: '/api/v1/openapi?<redacted>' },
    { name: 'scheme-relative', target: `//user:${SECRET}@nlp-ms.example/api/v1/openapi?token=${QUERY}`, logged: '/api/v1/openapi?<redacted>' },
    { name: 'a backslash after the first slash', target: `/\\user:${SECRET}@nlp-ms.example/api/v1/openapi`, logged: '/api/v1/openapi' },
  ])('$name: served, and each line logs only the router\'s path', async ({ target, logged }) => {
    const response = await send('GET', target, AUTH);

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ openapi: expect.any(String) });
    expect(loggedData('HTTP request received')).toMatchObject({ method: 'GET', url: logged });
    expect(loggedData('Routing to REST API handler')).toEqual({ url: logged });
    expect(loggedData('REST API request received')).toMatchObject({ method: 'GET', url: logged });
  });

  test('an origin-form request is logged as before', async () => {
    const response = await send('GET', `/api/v1/openapi?token=${QUERY}`, AUTH);

    expect(response.status).toBe(200);
    expect(loggedData('HTTP request received')).toMatchObject({ url: '/api/v1/openapi?<redacted>' });
    expect(loggedData('REST API request received')).toMatchObject({ url: '/api/v1/openapi?<redacted>' });
  });
});

describe('a request-target that does not parse is logged as a placeholder (#368)', () => {
  test.each([
    `http://user:${SECRET}@x:99999/healthz?token=${QUERY}#${FRAGMENT}`,
    // A "/" in the password ends the authority early, so the parser cannot separate the user info from the host.
    `http://user:pa/${SECRET}@nlp-ms.example/api/v1/openapi`,
  ])('%s: 400, and the first line logs <unparseable>', async (target) => {
    const response = await send('GET', target, {});

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'INVALID_REQUEST', message: 'Malformed request URL' } });
    expect(loggedData('HTTP request received')).toMatchObject({ method: 'GET', url: '<unparseable>' });
  });
});

describe('a Host header with user info is not logged (#368)', () => {
  test('GET /healthz with Host user:<secret>@host: 400, and the first line logs the Host as redacted', async () => {
    const response = await send('GET', '/healthz', { Host: `user:${SECRET}@nlp-ms.example` });

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({ error: { code: 'INVALID_REQUEST', message: 'Malformed Host header' } });
    expect(loggedData('HTTP request received')).toMatchObject({ url: '/healthz', headers: { host: '***REDACTED***' } });
  });
});

// GitHub issue #608: Traefik forwards `//user:secret@host/path` as `/user:secret@host/path`, and `/\user:...` as
// `/%5Cuser:...`, so the user info is part of the path the server sees (design Decision 5 of replace-ingress-nginx).
describe('a path with a literal "@", as an ingress forwards user info, is in no log line and no span (#608)', () => {
  test.each([
    { name: 'a user and a password', target: `/user:${SECRET}@nlp-ms.example/path` },
    { name: 'a user name alone', target: `/${SECRET}@nlp-ms.example/path` },
    { name: 'from a backslash after the first slash', target: `/%5Cuser:${SECRET}@nlp-ms.example/path` },
    { name: 'an encoded colon', target: `/user%3A${SECRET}@nlp-ms.example/path` },
    { name: 'a slash in the password', target: `/user:${SECRET}/${SECRET}@nlp-ms.example/path` },
    { name: 'behind a segment that looks like an API prefix', target: `/api/${SECRET}@nlp-ms.example/path` },
  ])('$name: the warning and the span hold the placeholder', async ({ target }) => {
    const response = await send('POST', `${target}?token=${QUERY}`, AUTH, Buffer.from('{not json'));

    expect(response.status).toBe(400);
    expect(loggedData('HTTP request received')).toMatchObject({ url: '<unparseable>' });
    expect(loggedData('Request body is not valid JSON')).toEqual({ url: '<unparseable>' });
    const spans = await finishedSpans();
    expect(spans.map((span) => span.name)).toEqual(['POST <unparseable>']);
    expect(spans[0].attributes).toMatchObject({ 'url.path': '<unparseable>', 'http.route': '<unparseable>' });
  });

  test('an MCP request on such a path: the span it is renamed to holds the placeholder', async () => {
    await send('POST', `/user:${SECRET}@nlp-ms.example/mcp`, MCP_HEADERS, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })));

    const spans = await finishedSpans();
    expect(spans.map((span) => span.name)).toEqual(['MCP <unparseable>']);
    expect(spans[0].attributes).toMatchObject({ 'request.type': 'mcp-protocol', 'url.path': '<unparseable>', 'http.route': '<unparseable>' });
  });

  test('a malformed Host header on such a path: the warning names no path', async () => {
    const response = await send('GET', `/${SECRET}@nlp-ms.example/path`, { ...AUTH, Host: 'x:99999' });

    expect(response.status).toBe(400);
    expect(loggedData('Malformed request refused')).toMatchObject({ malformed: 'Host header', path: '<unparseable>' });
  });

  test('a path with "%40" only is logged and traced as before', async () => {
    const response = await send('POST', '/probe%40nlp-ms/path', AUTH, Buffer.from('{not json'));

    expect(response.status).toBe(400);
    expect(loggedData('Request body is not valid JSON')).toEqual({ url: '/probe%40nlp-ms/path' });
    const spans = await finishedSpans();
    expect(spans.map((span) => span.name)).toEqual(['POST /probe%40nlp-ms/path']);
  });
});

describe('the MCP span is named after the router\'s path (#368)', () => {
  test.each([
    { name: 'absolute-form with user info, query and fragment', target: absoluteForm('/mcp') },
    { name: 'origin-form with a query', target: `/mcp?token=${QUERY}` },
  ])('$name: the span is named "MCP /mcp"', async ({ target }) => {
    await send('POST', target, MCP_HEADERS, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })));

    const spans = await finishedSpans();
    expect(spans.map((span) => span.name)).toEqual(['MCP /mcp']);
    expect(spans[0].attributes).toMatchObject({ 'request.type': 'mcp-protocol', 'url.path': '/mcp' });
  });
});
