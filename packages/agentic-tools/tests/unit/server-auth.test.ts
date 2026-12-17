/**
 * Unit tests for the plugin's request handler with authentication (GitHub #619,
 * OpenSpec change authenticate-plugin-execute-calls, design D1, D2, D4 and D11).
 *
 * Everything goes through the real `createRequestHandler` and a real listening server on 127.0.0.1:0.
 * Tool handlers are replaced by spies so that no kubectl or Qdrant call is made, and so that a test can say
 * "no handler ran".
 *
 * Tokens are built at run time and never printed: an assertion that a secret is absent is written as
 * `expect(text.includes(secret)).toBe(false)`, so a failure shows `true` and `false`, not the secret.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach, type MockInstance } from 'vitest';
import { createServer, request as httpRequest, IncomingMessage, Server } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { AddressInfo } from 'node:net';

import { loadAuthConfig } from '../../src/auth';
import { createCheckContinueHandler, createRequestHandler } from '../../src/server';
import { TOOLS, TOOL_HANDLERS } from '../../src/tools';
import { handleDescribe } from '../../src/hooks/describe';
import { headersOf, rawExchange } from './_helpers/raw-http';

// handleDescribe is wrapped so that one test can make it throw; every other test gets the real one.
vi.mock('../../src/hooks/describe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/hooks/describe')>();
  return { ...actual, handleDescribe: vi.fn(actual.handleDescribe) };
});

const newToken = (): string => randomBytes(32).toString('hex');
const holds = (text: string, secret: string): boolean => text.includes(secret);

const SERVER_TOKEN = newToken();
const WORKER_TOKEN = newToken();

const ALL_TOOLS = TOOLS.map((tool) => tool.name).sort();
const WORKER_ALLOWED = [
  'collection_initialize',
  'knowledge_chunk',
  'vector_delete',
  'vector_list',
  'vector_query',
  'vector_store',
  'vector_update_payload',
];
const WORKER_DENIED = [
  'kubectl_apply',
  'kubectl_exec_command',
  'kubectl_get_resource_json',
  'kubectl_logs',
  'kubectl_version',
  'vector_delete_all',
  'vector_search',
  'vector_search_keywords',
  'vector_get',
  'collection_stats',
];

/** The worker tools that take a `collection` argument, so the ones the worker's collection scope applies to (GitHub #644). */
const WORKER_COLLECTION_TOOLS = WORKER_ALLOWED.filter((name) => name !== 'knowledge_chunk');

const UNAUTHORIZED_BODY = '{"error":"Unauthorized"}';

interface Reply {
  status: number;
  headers: Headers;
  text: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: Record<string, any>;
}

let consoleLines: string[];
let toolSpies: Map<string, MockInstance>;
let lastRequest: IncomingMessage | undefined;
let server: Server;
let baseUrl: string;
let port: number;

function startServer(config: ReturnType<typeof loadAuthConfig>): Promise<Server> {
  const handler = createRequestHandler(config);
  const instance = createServer((req, res) => {
    lastRequest = req;
    void handler(req, res);
  });
  return new Promise((resolve) => {
    instance.listen(0, '127.0.0.1', () => resolve(instance));
  });
}

async function send(
  method: string,
  path: string,
  options: { body?: unknown; authorization?: string } = {}
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.authorization !== undefined) headers.Authorization = options.authorization;
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = {};
  }
  return { status: response.status, headers: response.headers, text, json };
}

const post = (body: unknown, authorization?: string): Promise<Reply> => send('POST', '/execute', { body, authorization });
const invoke = (tool: unknown, args: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  hook: 'invoke',
  sessionId: 'unit-session',
  payload: { tool, args, state: {} },
  ...extra,
});
const bearer = (token: string): string => `Bearer ${token}`;

/** Every captured console line that parses as a JSON object with an `event` field. */
function events(): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of consoleLines) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && 'event' in parsed) out.push(parsed);
    } catch {
      // not a structured line
    }
  }
  return out;
}

function expectNoSecretAnywhere(reply: Reply | undefined, secrets: string[]): void {
  const everything = consoleLines.join('\n');
  for (const secret of secrets) {
    expect(holds(everything, secret)).toBe(false);
    if (reply) {
      expect(holds(reply.text, secret)).toBe(false);
      expect(holds(JSON.stringify([...reply.headers.entries()]), secret)).toBe(false);
    }
  }
}

beforeAll(async () => {
  server = await startServer(loadAuthConfig({ AGENTIC_TOOLS_SERVER_TOKEN: SERVER_TOKEN, AGENTIC_TOOLS_WORKER_TOKEN: WORKER_TOKEN }));
  port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  consoleLines = [];
  lastRequest = undefined;
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map((a) => String(a)).join(' '));
    });
  }
  toolSpies = new Map();
  for (const name of Object.keys(TOOL_HANDLERS)) {
    toolSpies.set(name, vi.spyOn(TOOL_HANDLERS, name).mockResolvedValue({ spied: name }));
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

const handlersRun = (): string[] => [...toolSpies.entries()].filter(([, spy]) => spy.mock.calls.length > 0).map(([name]) => name);

describe('POST /execute without a valid token', () => {
  const attempts: Array<[string, () => string | undefined, string]> = [
    ['no Authorization header', () => undefined, 'missing'],
    ['the Basic scheme', () => `Basic ${Buffer.from('user:pass').toString('base64')}`, 'malformed'],
    ['Bearer with no token', () => 'Bearer', 'malformed'],
    ['a bare token with no scheme', () => SERVER_TOKEN, 'malformed'],
    ['a wrong token', () => bearer(newToken()), 'invalid'],
    ['the server token with one character changed', () => bearer(SERVER_TOKEN.slice(0, -1) + (SERVER_TOKEN.endsWith('a') ? 'b' : 'a')), 'invalid'],
    ['the worker token with one character changed', () => bearer(WORKER_TOKEN.slice(0, -1) + (WORKER_TOKEN.endsWith('a') ? 'b' : 'a')), 'invalid'],
  ];

  it.each(attempts)('answers 401 with WWW-Authenticate and the fixed body for %s, and runs no tool', async (_label, authorization, reason) => {
    const canary = `BODYCANARY${randomBytes(8).toString('hex')}`;
    const reply = await post(invoke('kubectl_apply', { manifest: canary }), authorization());

    expect(reply.status).toBe(401);
    expect(reply.headers.get('www-authenticate')).toBe('Bearer');
    expect(reply.text).toBe(UNAUTHORIZED_BODY);
    expect(handlersRun()).toEqual([]);

    const refusal = events().filter((entry) => entry.event === 'plugin_auth_refused');
    expect(refusal).toHaveLength(1);
    expect(refusal[0]).toMatchObject({ reason });
    // One structured line: a reason and nothing the caller sent.
    expect(Object.keys(refusal[0]).sort()).toEqual(['event', 'level', 'reason']);

    const presented = authorization()?.replace(/^\S+\s*/, '') ?? '';
    expectNoSecretAnywhere(reply, [SERVER_TOKEN, WORKER_TOKEN, canary, ...(presented.length >= 8 ? [presented] : [])]);
  });

  it('refuses a describe request without a token as well', async () => {
    const reply = await post({ hook: 'describe' });
    expect(reply.status).toBe(401);
    expect(reply.text).toBe(UNAUTHORIZED_BODY);
  });

  it('answers 401 before it parses the body, so an invalid JSON body without a token is 401, not 400', async () => {
    const reply = await post('{ this is not json', bearer(newToken()));
    expect(reply.status).toBe(401);
    expect(reply.text).toBe(UNAUTHORIZED_BODY);
  });

  it('answers 401 before it validates the body, so a body with no hook and no token is 401, not 400', async () => {
    expect((await post({})).status).toBe(401);
  });

  it('does not read the request body: a bad token with a body that never ends gets 401 and the connection closes', async () => {
    const wrong = newToken();
    const socket = connect(port, '127.0.0.1');
    await once(socket, 'connect');
    const received: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => received.push(chunk));
    // A body announced at 1 GiB and cut off after a few bytes; the client never finishes and never closes its end.
    socket.write(
      [
        'POST /execute HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Content-Type: application/json',
        `Authorization: Bearer ${wrong}`,
        'Content-Length: 1073741824',
        '',
        '{"hook":"invoke","payload":{"tool":"kubectl_apply","args":{"manifest":"',
      ].join('\r\n')
    );

    // An early reset is not what this test is about: the server closing the connection is.
    socket.on('error', () => undefined);
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('the server did not close the connection after the 401')), 3000);
    });
    try {
      await Promise.race([closed, timeout]);
    } finally {
      clearTimeout(timer);
      // Never leave the client socket open, whatever the outcome: an open socket would hold the test run.
      socket.destroy();
    }

    const raw = Buffer.concat(received).toString('utf8');
    const [head, ...rest] = raw.split('\r\n\r\n');
    expect(head.split('\r\n')[0]).toBe('HTTP/1.1 401 Unauthorized');
    expect(head.toLowerCase()).toContain('www-authenticate: bearer');
    expect(head.toLowerCase()).toContain('connection: close');
    expect(rest.join('\r\n\r\n')).toBe(UNAUTHORIZED_BODY);

    // The handler never attached a reader to the request.
    expect(lastRequest).toBeDefined();
    expect(lastRequest?.listenerCount('data')).toBe(0);
    expect(lastRequest?.listenerCount('readable')).toBe(0);
    expect(handlersRun()).toEqual([]);
    expect(holds(raw, wrong)).toBe(false);
    expect(holds(consoleLines.join('\n'), wrong)).toBe(false);
  });
});

/** Parse a body the way `send` does: an object, or an empty one for text that is not JSON. */
function parseJson(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/** POST /execute over a raw socket with one `Authorization` header line per entry, which a header object cannot say. */
async function postWithHeaderLines(authorizations: string[], body: unknown): Promise<Reply> {
  const payload = JSON.stringify(body);
  const exchange = await rawExchange(
    port,
    [
      'POST /execute HTTP/1.1',
      `Host: 127.0.0.1:${port}`,
      'Content-Type: application/json',
      `Content-Length: ${Buffer.byteLength(payload)}`,
      'Connection: close',
      ...authorizations.map((value) => `Authorization: ${value}`),
    ],
    { body: payload }
  );
  return { status: exchange.statuses[exchange.statuses.length - 1] ?? 0, headers: headersOf(exchange.head), text: exchange.body, json: parseJson(exchange.body) };
}

/** POST /execute through http.request, whose header value may be an array: Node then writes one header line per entry. */
function postWithHeaderArray(authorizations: string[], body: unknown): Promise<Reply> {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/execute',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(payload)),
          Connection: 'close',
          Authorization: authorizations,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const headers = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (value !== undefined) headers.append(name, Array.isArray(value) ? value.join(', ') : value);
          }
          resolve({ status: res.statusCode ?? 0, headers, text, json: parseJson(text) });
        });
      }
    );
    outgoing.on('error', reject);
    outgoing.end(payload);
  });
}

describe('POST /execute with two Authorization headers (audit finding A-001)', () => {
  // Node's parser keeps only the first of two `Authorization` lines in `req.headers`, so a handler that read `req.headers.authorization`
  // never saw the second: "server token, then a wrong token" was accepted and "wrong, then server" was not, and an intermediary that
  // picked the last line would disagree with the plugin about which one counts. Two or more lines are malformed, in either order.
  const transports: Array<[string, (authorizations: string[], body: unknown) => Promise<Reply>]> = [
    ['a raw socket with two header lines', postWithHeaderLines],
    ['http.request with an array value', postWithHeaderArray],
  ];
  const pairs: Array<[string, () => string[]]> = [
    ['the server token, then a wrong token', () => [bearer(SERVER_TOKEN), bearer(newToken())]],
    ['a wrong token, then the server token', () => [bearer(newToken()), bearer(SERVER_TOKEN)]],
    ['the worker token, then the server token', () => [bearer(WORKER_TOKEN), bearer(SERVER_TOKEN)]],
    ['the server token, then the worker token', () => [bearer(SERVER_TOKEN), bearer(WORKER_TOKEN)]],
    ['the server token twice', () => [bearer(SERVER_TOKEN), bearer(SERVER_TOKEN)]],
    ['two Authorization lines that are both malformed', () => ['Basic abc', 'Bearer']],
  ];

  describe.each(transports)('over %s', (_transport, post2) => {
    it.each(pairs)('answers 401 for %s, and runs no tool', async (_label, make) => {
      const authorizations = make();
      const reply = await post2(authorizations, invoke('kubectl_version'));

      // The server really received two lines: without this a client that folded them into one would pass the test for nothing.
      expect(lastRequest?.headersDistinct.authorization).toHaveLength(2);
      expect(lastRequest?.rawHeaders.filter((entry, index) => index % 2 === 0 && entry.toLowerCase() === 'authorization')).toHaveLength(2);

      expect(reply.status).toBe(401);
      expect(reply.headers.get('www-authenticate')).toBe('Bearer');
      expect(reply.text).toBe(UNAUTHORIZED_BODY);
      expect(handlersRun()).toEqual([]);

      // One structured line, with the reason "malformed" and nothing the caller sent.
      expect(events().filter((entry) => entry.event === 'plugin_auth_refused')).toEqual([{ level: 'warn', event: 'plugin_auth_refused', reason: 'malformed' }]);
      expectNoSecretAnywhere(reply, [SERVER_TOKEN, WORKER_TOKEN, ...authorizations.map((value) => value.replace(/^\S+\s+/, '')).filter((value) => value.length >= 32)]);
    });

    it('still accepts one Authorization line over the same transport (the control)', async () => {
      const reply = await post2([bearer(SERVER_TOKEN)], invoke('kubectl_version'));
      expect(lastRequest?.headersDistinct.authorization).toHaveLength(1);
      expect(reply.status).toBe(200);
      expect(reply.json).toMatchObject({ success: true, result: { spied: 'kubectl_version' } });
    });
  });
});

describe('POST /execute with Expect: 100-continue (audit finding A-002)', () => {
  // Without a `checkContinue` listener Node answers `100 Continue` itself, before any handler runs, and the client then starts sending
  // the body that the 401 will never read. The listener runs the same authentication first and invites the body only for a caller that
  // passed it. The server here has the listener registered the way src/index.ts registers it (start.test.ts runs the real one).
  const GIB = 1024 * 1024 * 1024;
  let expectServer: Server;
  let expectPort: number;

  beforeAll(async () => {
    const config = loadAuthConfig({ AGENTIC_TOOLS_SERVER_TOKEN: SERVER_TOKEN, AGENTIC_TOOLS_WORKER_TOKEN: WORKER_TOKEN });
    const handler = createRequestHandler(config);
    const onContinue = createCheckContinueHandler(config);
    expectServer = createServer((req, res) => {
      lastRequest = req;
      void handler(req, res);
    });
    expectServer.on('checkContinue', (req, res) => {
      lastRequest = req;
      onContinue(req, res);
    });
    await new Promise<void>((resolve) => expectServer.listen(0, '127.0.0.1', () => resolve()));
    expectPort = (expectServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    expectServer.closeAllConnections();
    await new Promise<void>((resolve) => expectServer.close(() => resolve()));
  });

  const head = (authorizations: string[], contentLength: number, line = 'POST /execute HTTP/1.1'): string[] => [
    line,
    `Host: 127.0.0.1:${expectPort}`,
    'Content-Type: application/json',
    `Content-Length: ${contentLength}`,
    'Expect: 100-continue',
    'Connection: close',
    ...authorizations.map((value) => `Authorization: ${value}`),
  ];

  const refused: Array<[string, () => string[], string]> = [
    ['no Authorization header', () => [], 'missing'],
    ['a wrong token', () => [bearer(newToken())], 'invalid'],
    ['the Basic scheme', () => ['Basic YTpi'], 'malformed'],
    ['two Authorization lines, the server token first', () => [bearer(SERVER_TOKEN), bearer(newToken())], 'malformed'],
  ];

  it.each(refused)('answers 401 for %s without sending 100 Continue, and never reads the body', async (_label, make, reason) => {
    const authorizations = make();
    const exchange = await rawExchange(expectPort, head(authorizations, GIB));

    // Only the refusal: no interim 100 Continue before it, nowhere in what the server sent.
    expect(exchange.statuses).toEqual([401]);
    expect(exchange.raw.includes('100 Continue')).toBe(false);
    expect(exchange.head.split('\r\n')[0]).toBe('HTTP/1.1 401 Unauthorized');
    expect(exchange.head.toLowerCase()).toContain('www-authenticate: bearer');
    expect(exchange.head.toLowerCase()).toContain('connection: close');
    expect(exchange.body).toBe(UNAUTHORIZED_BODY);

    // The same refusal as a request without the header: one structured line, and nobody attached a reader to the request.
    expect(events().filter((entry) => entry.event === 'plugin_auth_refused')).toEqual([{ level: 'warn', event: 'plugin_auth_refused', reason }]);
    expect(lastRequest).toBeDefined();
    expect(lastRequest?.listenerCount('data')).toBe(0);
    expect(lastRequest?.listenerCount('readable')).toBe(0);
    expect(handlersRun()).toEqual([]);
    expectNoSecretAnywhere(undefined, [SERVER_TOKEN, WORKER_TOKEN, ...authorizations.map((value) => value.replace(/^\S+\s+/, '')).filter((value) => value.length >= 32)]);
  });

  it('invites the body of a caller with the server token, and then runs the request as before', async () => {
    const payload = JSON.stringify(invoke('kubectl_version', { marker: 'continue' }));
    const exchange = await rawExchange(expectPort, head([bearer(SERVER_TOKEN)], Buffer.byteLength(payload)), { body: payload, afterContinue: true });

    expect(exchange.statuses).toEqual([100, 200]);
    expect(exchange.raw.startsWith('HTTP/1.1 100 Continue\r\n\r\n')).toBe(true);
    expect(parseJson(exchange.body)).toMatchObject({ success: true, result: { spied: 'kubectl_version' } });
    expect(toolSpies.get('kubectl_version')?.mock.calls).toEqual([[{ marker: 'continue' }]]);
    expect(events().filter((entry) => entry.event === 'plugin_auth_refused')).toEqual([]);
  });

  it('invites the body of a caller with the worker token, and then decides the tool as before: 403 for kubectl_apply, no handler', async () => {
    const payload = JSON.stringify(invoke('kubectl_apply', { manifest: 'm' }));
    const exchange = await rawExchange(expectPort, head([bearer(WORKER_TOKEN)], Buffer.byteLength(payload)), { body: payload, afterContinue: true });

    expect(exchange.statuses).toEqual([100, 403]);
    expect(parseJson(exchange.body)).toEqual({ error: 'Forbidden' });
    expect(handlersRun()).toEqual([]);
  });

  it('leaves the probes open: GET /health with Expect: 100-continue and no token is answered 200', async () => {
    const exchange = await rawExchange(expectPort, head([], 0, 'GET /health HTTP/1.1'));
    expect(exchange.statuses[exchange.statuses.length - 1]).toBe(200);
    expect(parseJson(exchange.body)).toEqual({ status: 'ok' });
    expect(events().filter((entry) => entry.event === 'plugin_auth_refused')).toEqual([]);
  });

  it('keeps 404 for another path with Expect: 100-continue, with no token needed', async () => {
    const exchange = await rawExchange(expectPort, head([], 0, 'POST /unknown HTTP/1.1'));
    expect(exchange.statuses[exchange.statuses.length - 1]).toBe(404);
    expect(parseJson(exchange.body)).toEqual({ error: 'Not found' });
  });
});

describe('POST /execute with the server token', () => {
  it('runs each of the 17 tools exactly as before, passing the args through', async () => {
    expect(ALL_TOOLS).toHaveLength(17);
    for (const name of ALL_TOOLS) {
      const args = { marker: name };
      const reply = await post(invoke(name, args), bearer(SERVER_TOKEN));
      expect(reply.status, name).toBe(200);
      expect(reply.json, name).toMatchObject({ sessionId: 'unit-session', success: true, result: { spied: name }, state: {} });
      expect(toolSpies.get(name)?.mock.calls, name).toEqual([[args]]);
    }
  });

  it('answers a tool that throws with HTTP 200 and the failure envelope, as before', async () => {
    toolSpies.get('kubectl_version')?.mockRejectedValueOnce(new Error('kubectl is down'));
    const reply = await post(invoke('kubectl_version'), bearer(SERVER_TOKEN));
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({ success: false, error: { code: 'TOOL_EXECUTION_FAILED', message: 'kubectl is down' } });
  });

  it('answers an unknown tool with HTTP 200 and UNKNOWN_TOOL, as before', async () => {
    const reply = await post(invoke('no_such_tool'), bearer(SERVER_TOKEN));
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({ success: false, error: { code: 'UNKNOWN_TOOL', message: expect.stringContaining('no_such_tool') } });
  });

  it.each(['constructor', 'toString', 'hasOwnProperty', 'valueOf', '__proto__', 'isPrototypeOf'])(
    'answers UNKNOWN_TOOL for %s, a property of every object, and runs nothing',
    async (name) => {
      const reply = await post(invoke(name), bearer(SERVER_TOKEN));
      expect(reply.status).toBe(200);
      expect(reply.json).toMatchObject({ success: false, error: { code: 'UNKNOWN_TOOL' } });
      expect(handlersRun()).toEqual([]);
    }
  );

  it('keeps the 400 answers for a malformed request', async () => {
    const auth = bearer(SERVER_TOKEN);
    expect(await post({}, auth)).toMatchObject({ status: 400, json: { error: expect.stringContaining('hook') } });
    expect(await post({ hook: 'unknown' }, auth)).toMatchObject({ status: 400, json: { error: expect.stringContaining('Unknown hook') } });
    expect(await post({ hook: 'invoke' }, auth)).toMatchObject({ status: 400, json: { error: expect.stringContaining('payload') } });
    expect(await post({ hook: 'invoke', payload: {} }, auth)).toMatchObject({ status: 400, json: { error: expect.stringContaining('payload.tool') } });
    expect(await post('{ not json', auth)).toMatchObject({ status: 400, json: { error: 'Invalid JSON body' } });
  });

  it('answers an unexpected failure with 500, and logs only the error name, never its message', async () => {
    const canary = `ERRCANARY${randomBytes(8).toString('hex')}`;
    vi.mocked(handleDescribe).mockImplementationOnce(() => {
      throw new TypeError(`boom ${canary}`);
    });
    const reply = await post({ hook: 'describe' }, bearer(SERVER_TOKEN));
    expect(reply.status).toBe(500);
    expect(reply.json).toEqual({ error: 'Internal server error' });
    expect(holds(consoleLines.join('\n'), canary)).toBe(false);
    expect(events().some((entry) => entry.event === 'plugin_unhandled_error' && entry.errorName === 'TypeError')).toBe(true);
  });
});

describe('POST /execute with the worker token', () => {
  it.each(WORKER_DENIED)('answers 403 for %s with a fixed body, and runs no tool', async (name) => {
    const canary = `BODYCANARY${randomBytes(8).toString('hex')}`;
    const reply = await post(invoke(name, { namespace: canary, manifest: canary }), bearer(WORKER_TOKEN));

    expect(reply.status).toBe(403);
    expect(reply.json).toEqual({ error: 'Forbidden' });
    expect(reply.headers.get('www-authenticate')).toBeNull();
    // The refusal repeats neither the tool name nor anything of the request body.
    expect(holds(reply.text, name)).toBe(false);
    expect(holds(reply.text, canary)).toBe(false);
    expect(handlersRun()).toEqual([]);

    // The denial is logged by the registered tool's name, the caller class, and nothing else.
    const denial = events().filter((entry) => entry.event === 'plugin_tool_denied');
    expect(denial).toHaveLength(1);
    expect(denial[0]).toMatchObject({ callerClass: 'worker', tool: name });
    expect(Object.keys(denial[0]).sort()).toEqual(['callerClass', 'event', 'level', 'tool']);
    expectNoSecretAnywhere(reply, [SERVER_TOKEN, WORKER_TOKEN, canary]);
  });

  it('refuses every tool outside its list in one pass, and no handler runs', async () => {
    for (const name of WORKER_DENIED) {
      expect((await post(invoke(name), bearer(WORKER_TOKEN))).status, name).toBe(403);
    }
    expect(WORKER_DENIED.length + WORKER_ALLOWED.length).toBe(ALL_TOOLS.length);
    expect(handlersRun()).toEqual([]);
  });

  it.each(WORKER_ALLOWED)('runs %s exactly as before', async (name) => {
    const args = { collection: 'knowledge-base', marker: name };
    const reply = await post(invoke(name, args), bearer(WORKER_TOKEN));
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({ success: true, result: { spied: name } });
    expect(toolSpies.get(name)?.mock.calls).toEqual([[args]]);
    expect(handlersRun()).toEqual([name]);
    expect(events().filter((entry) => entry.event === 'plugin_tool_denied')).toEqual([]);
  });

  it('answers 403 for a tool the plugin does not have, not UNKNOWN_TOOL, and logs it as unregistered', async () => {
    const reply = await post(invoke('no_such_tool'), bearer(WORKER_TOKEN));
    expect(reply.status).toBe(403);
    expect(reply.json).toEqual({ error: 'Forbidden' });
    expect(holds(reply.text, 'no_such_tool')).toBe(false);
    const denial = events().filter((entry) => entry.event === 'plugin_tool_denied');
    expect(denial).toEqual([expect.objectContaining({ callerClass: 'worker', tool: 'unregistered' })]);
    expect(holds(consoleLines.join('\n'), 'no_such_tool')).toBe(false);
  });

  it.each(['constructor', 'toString', 'hasOwnProperty', '__proto__'])('answers 403 for %s and logs it as unregistered', async (name) => {
    const reply = await post(invoke(name), bearer(WORKER_TOKEN));
    expect(reply.status).toBe(403);
    const denial = events().filter((entry) => entry.event === 'plugin_tool_denied');
    expect(denial).toEqual([expect.objectContaining({ callerClass: 'worker', tool: 'unregistered' })]);
  });

  it('answers 403 for a tool field that is not a string, and logs it as unregistered', async () => {
    for (const tool of [5, true, { a: 1 }, ['vector_query']]) {
      consoleLines.length = 0;
      const reply = await post(invoke(tool), bearer(WORKER_TOKEN));
      expect(reply.status, JSON.stringify(tool)).toBe(403);
      expect(events().filter((entry) => entry.event === 'plugin_tool_denied')).toEqual([
        expect.objectContaining({ tool: 'unregistered' }),
      ]);
    }
    expect(handlersRun()).toEqual([]);
  });

  it('answers a token-shaped tool name with 403, and neither the response nor any log line contains it', async () => {
    // A valid worker can put anything in `tool`, its own token included; none of it may be echoed or logged.
    for (const tokenShaped of [newToken(), WORKER_TOKEN, SERVER_TOKEN]) {
      consoleLines.length = 0;
      const reply = await post(invoke(tokenShaped), bearer(WORKER_TOKEN));
      expect(reply.status).toBe(403);
      expect(holds(reply.text, tokenShaped)).toBe(false);
      expect(holds(JSON.stringify([...reply.headers.entries()]), tokenShaped)).toBe(false);
      expect(holds(consoleLines.join('\n'), tokenShaped)).toBe(false);
      expect(events().filter((entry) => entry.event === 'plugin_tool_denied')).toEqual([
        expect.objectContaining({ callerClass: 'worker', tool: 'unregistered' }),
      ]);
    }
  });

  it('never logs the session id or the state of a denied call', async () => {
    const canary = `SESSIONCANARY${randomBytes(8).toString('hex')}`;
    const reply = await post({ hook: 'invoke', sessionId: canary, payload: { tool: 'kubectl_apply', args: {}, state: { canary } } }, bearer(WORKER_TOKEN));
    expect(reply.status).toBe(403);
    expectNoSecretAnywhere(reply, [canary]);
  });

  it('answers 400, not 403, for an invoke that names no tool, and for a body that is not JSON', async () => {
    expect((await post({ hook: 'invoke', payload: {} }, bearer(WORKER_TOKEN))).status).toBe(400);
    expect((await post('{ not json', bearer(WORKER_TOKEN))).status).toBe(400);
  });
});

describe('POST /execute with the worker token on a collection (GitHub #644)', () => {
  const denials = () => events().filter((entry) => entry.event === 'plugin_collection_denied');

  it('covers every worker tool whose input schema has a `collection`, and no other', () => {
    const withCollection = TOOLS.filter((tool) => 'collection' in (tool.inputSchema.properties ?? {})).map((tool) => tool.name);
    expect(WORKER_ALLOWED.filter((name) => withCollection.includes(name))).toEqual(WORKER_COLLECTION_TOOLS);
  });

  it.each(WORKER_COLLECTION_TOOLS)('answers 403 for %s on another collection, runs no tool, and logs no collection name', async (name) => {
    const foreign = `FOREIGNCANARY${randomBytes(8).toString('hex')}`;
    const reply = await post(invoke(name, { collection: foreign, id: 'i', vectorSize: 4 }), bearer(WORKER_TOKEN));

    expect(reply.status).toBe(403);
    expect(reply.json).toEqual({ error: 'Forbidden' });
    expect(reply.headers.get('www-authenticate')).toBeNull();
    expect(handlersRun()).toEqual([]);
    expect(denials()).toEqual([{ level: 'warn', event: 'plugin_collection_denied', callerClass: 'worker', tool: name }]);
    expectNoSecretAnywhere(reply, [SERVER_TOKEN, WORKER_TOKEN, foreign]);
  });

  it.each(['capabilities', 'patterns', 'policies', 'resources'])('refuses every collection tool on %s, the collections of the other features', async (collection) => {
    for (const name of WORKER_COLLECTION_TOOLS) {
      expect((await post(invoke(name, { collection }), bearer(WORKER_TOKEN))).status, name).toBe(403);
    }
    expect(handlersRun()).toEqual([]);
  });

  const notTheName: Array<[string, Record<string, unknown>]> = [
    ['no collection', {}],
    ['an empty string', { collection: '' }],
    ['null', { collection: null }],
    ['an array holding the name', { collection: ['knowledge-base'] }],
    ['an object', { collection: { name: 'knowledge-base' } }],
    ['another case', { collection: 'Knowledge-Base' }],
    ['a trailing space', { collection: 'knowledge-base ' }],
    ['a trailing newline', { collection: 'knowledge-base\n' }],
    ['a longer name', { collection: 'knowledge-base-2' }],
    ['a path out of the name', { collection: 'knowledge-base/../capabilities' }],
    ['an encoded path out of the name', { collection: 'knowledge-base%2F..%2Fcapabilities' }],
    ['the name under another key', { Collection: 'knowledge-base', collectionName: 'knowledge-base' }],
  ];

  it.each(notTheName)('answers 403 for vector_delete with %s', async (_label, args) => {
    const reply = await post(invoke('vector_delete', args), bearer(WORKER_TOKEN));
    expect(reply.status).toBe(403);
    expect(handlersRun()).toEqual([]);
  });

  it.each([
    ['a string', 'knowledge-base'],
    ['an array', [{ collection: 'knowledge-base' }]],
    ['null', null],
  ])('answers 403 for vector_delete when args is %s', async (_label, args) => {
    const reply = await post({ hook: 'invoke', payload: { tool: 'vector_delete', args, state: {} } }, bearer(WORKER_TOKEN));
    expect(reply.status).toBe(403);
    expect(handlersRun()).toEqual([]);
  });

  it('decides on the value the tool receives when the JSON repeats the `collection` key: the last one', async () => {
    const body = (first: string, second: string) =>
      `{"hook":"invoke","payload":{"tool":"vector_delete","args":{"collection":"${first}","collection":"${second}","id":"i"}}}`;

    expect((await post(body('knowledge-base', 'capabilities'), bearer(WORKER_TOKEN))).status).toBe(403);
    expect(handlersRun()).toEqual([]);

    expect((await post(body('capabilities', 'knowledge-base'), bearer(WORKER_TOKEN))).status).toBe(200);
    expect(toolSpies.get('vector_delete')?.mock.calls).toEqual([[{ collection: 'knowledge-base', id: 'i' }]]);
  });

  it('runs knowledge_chunk, which takes no collection, with none', async () => {
    const reply = await post(invoke('knowledge_chunk', { content: 'c', uri: 'u' }), bearer(WORKER_TOKEN));
    expect(reply.status).toBe(200);
    expect(handlersRun()).toEqual(['knowledge_chunk']);
    expect(denials()).toEqual([]);
  });

  it('logs a tool denial, not a collection one, for a tool outside the list on another collection', async () => {
    expect((await post(invoke('vector_delete_all', { collection: 'capabilities' }), bearer(WORKER_TOKEN))).status).toBe(403);
    expect(events().filter((entry) => entry.event === 'plugin_tool_denied')).toHaveLength(1);
    expect(denials()).toEqual([]);
  });

  it('leaves the server token unlimited by collection', async () => {
    for (const name of WORKER_COLLECTION_TOOLS) {
      expect((await post(invoke(name, { collection: 'capabilities' }), bearer(SERVER_TOKEN))).status, name).toBe(200);
    }
    expect(handlersRun().sort()).toEqual(WORKER_COLLECTION_TOOLS);
    expect(denials()).toEqual([]);
  });
});

describe('describe', () => {
  it.each([
    ['the server token', SERVER_TOKEN],
    ['the worker token', WORKER_TOKEN],
  ])('is answered for %s with the name, the version and the 17 tools', async (_label, token) => {
    const reply = await post({ hook: 'describe' }, bearer(token));
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({ name: 'agentic-tools', version: '1.0.0' });
    expect((reply.json.tools as Array<{ name: string }>).map((tool) => tool.name).sort()).toEqual(ALL_TOOLS);
  });
});

describe('the probes and other routes', () => {
  it.each([
    ['/health', { status: 'ok' }],
    ['/ready', { status: 'ready' }],
  ])('answers GET %s without a token', async (path, expected) => {
    const reply = await send('GET', path);
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual(expected);
  });

  it('answers the probes whatever Authorization header they carry', async () => {
    expect((await send('GET', '/health', { authorization: bearer(newToken()) })).status).toBe(200);
    expect((await send('GET', '/ready', { authorization: 'Basic abc' })).status).toBe(200);
  });

  it('keeps 404 for every other path and method, with no token needed', async () => {
    for (const [method, path] of [
      ['GET', '/unknown'],
      ['GET', '/execute'],
      ['POST', '/health'],
      ['POST', '/ready'],
      ['PUT', '/execute'],
      ['DELETE', '/execute'],
    ] as const) {
      const reply = await send(method, path);
      expect(reply.status, `${method} ${path}`).toBe(404);
      expect(reply.json, `${method} ${path}`).toEqual({ error: 'Not found' });
    }
  });

  it('runs no tool for a probe', async () => {
    await send('GET', '/health');
    await send('GET', '/ready');
    expect(handlersRun()).toEqual([]);
  });
});

describe('with authentication disabled (the explicit opt-out)', () => {
  let openServer: Server;
  let openBase: string;

  beforeAll(async () => {
    openServer = await startServer(loadAuthConfig({ AGENTIC_TOOLS_AUTH_DISABLED: 'true' }));
    openBase = `http://127.0.0.1:${(openServer.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    openServer.closeAllConnections();
    await new Promise<void>((resolve) => openServer.close(() => resolve()));
  });

  async function openPost(body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Record<string, unknown> }> {
    const response = await fetch(`${openBase}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json()) as Record<string, unknown> };
  }

  it('serves describe with no header', async () => {
    const reply = await openPost({ hook: 'describe' });
    expect(reply.status).toBe(200);
    expect(reply.json).toMatchObject({ name: 'agentic-tools' });
  });

  it('runs every tool with no header, kubectl_apply included, as before authentication existed', async () => {
    for (const name of ALL_TOOLS) {
      const reply = await openPost(invoke(name, { collection: 'capabilities', marker: name }));
      expect(reply.status, name).toBe(200);
      expect(reply.json, name).toMatchObject({ success: true, result: { spied: name } });
    }
    expect(handlersRun().sort()).toEqual(ALL_TOOLS);
  });

  it('does not look at an Authorization header it is sent', async () => {
    const reply = await openPost({ hook: 'describe' }, { Authorization: 'Basic whatever' });
    expect(reply.status).toBe(200);
  });

  it('still answers UNKNOWN_TOOL for a prototype property name', async () => {
    const reply = await openPost(invoke('constructor'));
    expect(reply.json).toMatchObject({ success: false, error: { code: 'UNKNOWN_TOOL' } });
  });
});
