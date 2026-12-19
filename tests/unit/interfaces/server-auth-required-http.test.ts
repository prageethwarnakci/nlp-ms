/**
 * A server with no token refuses every request that needs authentication (GitHub issue #806, OpenSpec change
 * require-server-authentication). `NLP_MS_AUTH_DISABLED=true`, and nothing else, serves without authentication, and only
 * when no token is set: a configured token is always required.
 *
 * A real nlp-ms HTTP server on loopback. Authentication is read from the environment per request, so the cases set it after
 * the server has started; the start-up lines are read from a start with the variables already set.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sendRaw, startTestServer, type RawResponse, type TestServer } from './_helpers/http-test-server';

process.env.AI_PROVIDER = 'anthropic';
for (const name of ['ANTHROPIC_API_KEY', 'AI_PROVIDER_KEY', 'CUSTOM_LLM_BASE_URL', 'AI_PROVIDER_BASE_URL']) delete process.env[name];
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));

const TOKEN = 'server-auth-required-token';
const VARIABLES = ['NLP_MS_AUTH_TOKEN', 'NLP_MS_AUTH_DISABLED', 'IMS_PROXY_WRITES_ENABLED', 'IC_MS_BASE_URL', 'IC_MS_BEARER_TOKEN'] as const;
const INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'server-auth-required-test', version: '1.0.0' } },
});
/** A route that needs authentication and answers without a database, a plugin or an AI provider. */
const TOOLS = '/api/v1/tools';
/** Short: a server that waited for a declared body would never answer. */
const RESPONSE_TIMEOUT_MS = 3_000;

let testServer: TestServer;
let upstream: Server;
/** Every request the stand-in IC-MS received, as "METHOD path". */
const upstreamReceived: string[] = [];
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const name of VARIABLES) saved[name] = process.env[name];
  upstream = createServer((req, res) => {
    upstreamReceived.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  testServer = await startTestServer();
});

beforeEach(() => {
  for (const name of VARIABLES) delete process.env[name];
  upstreamReceived.length = 0;
});

afterAll(async () => {
  await testServer?.server.stop();
  await new Promise((resolve) => upstream.close(resolve));
  for (const name of VARIABLES) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

function send(method: string, path: string, headers: Record<string, string | number> = {}, body = ''): Promise<RawResponse> {
  return sendRaw(testServer.port, {
    method,
    path,
    headers: { Accept: 'application/json, text/event-stream', ...headers },
    body: body ? Buffer.from(body) : [],
    responseTimeoutMs: RESPONSE_TIMEOUT_MS,
  });
}

const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

function expectRefused(response: RawResponse, message: string): void {
  expect(response.status).toBe(401);
  expect(JSON.parse(response.body)).toMatchObject({ success: false, error: { code: 'UNAUTHORIZED', message: expect.stringContaining(message) } });
}

const NOT_CONFIGURED = 'Set NLP_MS_AUTH_TOKEN';

describe('no token and no switch: everything that needs authentication is refused', () => {
  test.each<[string, Record<string, string>]>([
    ['no credential', {}],
    ['a bearer token', bearer('anything')],
    ['the fallback header', { 'X-Nlp-Ms-Authorization': 'Bearer anything' }],
  ])('a REST read with %s is 401', async (_name, headers) => {
    expectRefused(await send('GET', TOOLS, headers), NOT_CONFIGURED);
  });

  test('an MCP initialize is 401 and no session is created', async () => {
    const response = await send('POST', '/mcp', { 'Content-Type': 'application/json' }, INITIALIZE);

    expectRefused(response, NOT_CONFIGURED);
    expect(response.headers['mcp-session-id']).toBeUndefined();
    expect((testServer.server as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0);
  });

  test('a proxy write is 401, even with proxy writes on, and the upstream receives nothing', async () => {
    process.env.IMS_PROXY_WRITES_ENABLED = 'true';
    process.env.IC_MS_BASE_URL = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    process.env.IC_MS_BEARER_TOKEN = 'service-credential';

    expectRefused(await send('DELETE', '/intentManagement/v5/intent/int-1'), NOT_CONFIGURED);
    expect(upstreamReceived).toEqual([]);
  });

  test('a request is refused before its body is read', async () => {
    // The body is declared and never sent: a server that read it first would not answer in time.
    expectRefused(await send('POST', '/api/v1/nlp/resolutions', { 'Content-Length': 1_000_000 }), NOT_CONFIGURED);
  });

  test('an empty token is no token', async () => {
    process.env.NLP_MS_AUTH_TOKEN = '';

    expectRefused(await send('GET', TOOLS), NOT_CONFIGURED);
  });

  test.each(['', 'false', 'TRUE', 'True', '1', 'yes', ' true '])('NLP_MS_AUTH_DISABLED=%j does not switch authentication off', async (value) => {
    process.env.NLP_MS_AUTH_DISABLED = value;

    expectRefused(await send('GET', TOOLS), NOT_CONFIGURED);
  });

  test('the public routes stay public', async () => {
    expect((await send('GET', '/healthz')).status).toBe(200);
    expect((await send('OPTIONS', TOOLS)).status).toBe(204);
    expect((await send('GET', '/api/v1/openapi')).status).toBe(200);
    // HEAD is exempt too; what the router answers it with is not this test's subject.
    expect((await send('HEAD', '/api/v1/openapi')).status).not.toBe(401);
  });
});

describe('NLP_MS_AUTH_DISABLED=true with no token: served without authentication', () => {
  beforeEach(() => {
    process.env.NLP_MS_AUTH_DISABLED = 'true';
  });

  test('a REST read and an MCP initialize need no credential', async () => {
    expect((await send('GET', TOOLS)).status).toBe(200);

    const initialize = await send('POST', '/mcp', { 'Content-Type': 'application/json' }, INITIALIZE);
    expect(initialize.status).toBe(200);
    expect(initialize.headers['mcp-session-id']).toEqual(expect.any(String));
  });
});

describe('a configured token is required whatever the switch says', () => {
  test.each<[string, string | undefined]>([
    ['unset', undefined],
    ['true', 'true'],
  ])('with the switch %s', async (_name, disabled) => {
    process.env.NLP_MS_AUTH_TOKEN = TOKEN;
    if (disabled !== undefined) process.env.NLP_MS_AUTH_DISABLED = disabled;

    expectRefused(await send('GET', TOOLS), 'Authentication required');
    expectRefused(await send('GET', TOOLS, bearer('wrong-token')), 'Invalid authentication token');
    expect((await send('GET', TOOLS, bearer(TOKEN))).status).toBe(200);
  });
});

describe('the log says at start which state the server is in', () => {
  const lines: Array<{ level: string; line: string }> = [];
  let second: TestServer | undefined;

  beforeEach(() => {
    lines.length = 0;
    for (const level of ['info', 'warn', 'error'] as const) {
      vi.spyOn(console, level).mockImplementation((line: unknown) => void lines.push({ level, line: String(line) }));
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await second?.server.stop();
    second = undefined;
  });

  /** The lines about authentication that a start in this environment writes. */
  async function startWith(auth: { token?: string; disabled?: string }): Promise<Array<{ level: string; line: string }>> {
    second = await startTestServer({}, auth);
    return lines.filter(({ line }) => /authentication|NLP_MS_AUTH/i.test(line));
  }

  test('no token and no switch: an error that names both ways out', async () => {
    const written = await startWith({});

    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ level: 'error' });
    expect(written[0].line).toContain('every request that needs authentication is refused');
    expect(written[0].line).toContain('NLP_MS_AUTH_TOKEN');
    expect(written[0].line).toContain('NLP_MS_AUTH_DISABLED=true');
  });

  test('switched off: a warning', async () => {
    const written = await startWith({ disabled: 'true' });

    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ level: 'warn' });
    expect(written[0].line).toContain('AUTHENTICATION IS DISABLED (NLP_MS_AUTH_DISABLED=true)');
  });

  test('a token: an information line, without the token', async () => {
    const written = await startWith({ token: TOKEN });

    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ level: 'info' });
    expect(written[0].line).toContain('bearer token required');
    expect(lines.map(({ line }) => line).join('\n')).not.toContain(TOKEN);
  });

  test('a token and the switch: also a warning that the switch is ignored, without the token', async () => {
    const written = await startWith({ token: TOKEN, disabled: 'true' });

    expect(written.map(({ level }) => level)).toEqual(['info', 'warn']);
    expect(written[1].line).toContain('NLP_MS_AUTH_DISABLED=true is ignored');
    expect(lines.map(({ line }) => line).join('\n')).not.toContain(TOKEN);
  });
});
