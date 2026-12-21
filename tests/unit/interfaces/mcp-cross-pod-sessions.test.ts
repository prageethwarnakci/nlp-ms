/**
 * Unit tests: an MCP follow-up for a session another server holds (GitHub #406, OpenSpec change lift-single-replica-guard,
 * design D2 and D5 "Unit, sessions", spec requirements 2 and 3).
 *
 * Two real MCPServer instances run in one process on ephemeral loopback ports, standing in for two replicas. Server A holds
 * the session (it served `initialize`); server B does not. With `MCP_STATELESS_FALLBACK=true`, B serves a POST that carries
 * A's `Mcp-Session-Id` with a per-request McpServer and transport. Without it, B answers 404 as it always has.
 *
 * What the SDK does is observed, not assumed: batches, `ping`, notification-only and response-only POSTs, a cancellation for
 * a request another request started, the SDK's own client facing a 404, and a client that disconnects mid-call.
 */

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import {
  request as httpRequest,
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
  type Server as HttpServer,
} from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { MCPServer as MCPServerType } from '../../../src/interfaces/mcp';

// Set before any src module is imported: several read these at import time.
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));
delete process.env.NLP_MS_AUTH_TOKEN;
process.env.NLP_MS_AUTH_DISABLED = 'true'; // a server with no token refuses every request (GitHub #806)
delete process.env.PORT;
delete process.env.MCP_STATELESS_FALLBACK;

const AUTH_TOKEN = 'cross-pod-unit-test-token';
const PROTOCOL_VERSION = '2025-06-18';

// ---------------------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------------------

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(10);
  }
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  result?: Record<string, unknown>;
  error?: { code: number | string; message: string };
}

interface Reply {
  status: number;
  /** The `Mcp-Session-Id` response header, or null. */
  sessionHeader: string | null;
  messages: JsonRpcMessage[];
  text: string;
}

function toReply(status: number, headers: { get(name: string): string | null }, text: string): Reply {
  const contentType = headers.get('content-type') ?? '';
  const messages: JsonRpcMessage[] = [];
  if (contentType.includes('text/event-stream')) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart())
        .join('\n');
      if (data) messages.push(JSON.parse(data) as JsonRpcMessage);
    }
  } else if (contentType.includes('application/json') && text) {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) messages.push(...(parsed as JsonRpcMessage[]));
    else messages.push(parsed as JsonRpcMessage);
  }
  return { status, sessionHeader: headers.get('mcp-session-id'), messages, text };
}

interface PostOptions {
  sessionId?: string;
  token?: string;
  headers?: Record<string, string>;
  /** rawPost only: declare this Content-Length and send the body without ending the request. */
  declaredLength?: number;
}

function requestHeaders(options: PostOptions): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'mcp-protocol-version': PROTOCOL_VERSION,
    ...(options.sessionId ? { 'mcp-session-id': options.sessionId } : {}),
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    ...options.headers,
  };
}

async function post(url: string, body: unknown, options: PostOptions = {}): Promise<Reply> {
  const res = await fetch(url, {
    method: 'POST',
    headers: requestHeaders(options),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  return toReply(res.status, res.headers, await res.text());
}

async function send(url: string, method: 'GET' | 'DELETE', options: PostOptions = {}): Promise<Reply> {
  const res = await fetch(url, {
    method,
    headers: { ...requestHeaders(options), Accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream' },
    signal: AbortSignal.timeout(15000),
  });
  // A 200 SSE stream for a GET would stay open: never read one to its end.
  if (res.status === 200 && (res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    await res.body?.cancel();
    return toReply(res.status, res.headers, '');
  }
  return toReply(res.status, res.headers, await res.text());
}

interface RawPost {
  /** Drop the connection, as a client that disconnects does. */
  abort(): void;
  /** Settles with the reply, or with undefined when the connection was dropped. */
  done: Promise<Reply | undefined>;
}

/** A POST on its own connection that the test can drop mid-flight. */
function rawPost(url: string, body: unknown, options: PostOptions = {}): RawPost {
  const target = new URL(url);
  const payload = JSON.stringify(body);
  let aborted = false;
  let req: ReturnType<typeof httpRequest>;
  const done = new Promise<Reply | undefined>(resolve => {
    req = httpRequest(
      {
        host: target.hostname,
        port: target.port,
        path: target.pathname,
        method: 'POST',
        agent: false,
        headers: { ...requestHeaders(options), 'Content-Length': options.declaredLength ?? Buffer.byteLength(payload) },
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve(
            toReply(
              res.statusCode ?? 0,
              { get: name => (Array.isArray(res.headers[name]) ? res.headers[name]!.join(', ') : ((res.headers[name] as string | undefined) ?? null)) },
              Buffer.concat(chunks).toString('utf8')
            )
          );
        });
        res.on('error', () => resolve(undefined));
        res.on('close', () => {
          if (aborted) resolve(undefined);
        });
      }
    );
    req.on('error', () => resolve(undefined));
    if (options.declaredLength === undefined) req.end(payload);
    else req.write(payload);
  });
  return {
    abort: () => {
      aborted = true;
      req.destroy();
    },
    done,
  };
}

let nextRpcId = 1000;
const rpc = (method: string, params: Record<string, unknown> = {}, id: number | string = nextRpcId++): JsonRpcMessage & { params: unknown } => ({
  jsonrpc: '2.0',
  id,
  method,
  params,
});
const notification = (method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', method, params });
const probeCall = (label: string, delayMs = 0, id: number | string = nextRpcId++) =>
  rpc('tools/call', { name: 'probe', arguments: { label, delayMs } }, id);

interface ProbeResult {
  label: string;
  identity: { userId: string; groups: string[]; source: string } | null;
  contextKept: boolean;
  contextId: number;
}

function probeResult(reply: Reply): ProbeResult {
  const content = (reply.messages[0]?.result?.content ?? []) as Array<{ text: string }>;
  return JSON.parse(content[0].text) as ProbeResult;
}

// ---------------------------------------------------------------------------------------------------------------------
// The servers under test, the probe tool, and the spies that see what the per-request server and transport go through
// ---------------------------------------------------------------------------------------------------------------------

interface ServerInternals {
  httpServer?: HttpServer;
  createSessionServer(session: object): Promise<McpServer>;
}

interface Node {
  server: MCPServerType;
  port: number;
  url: string;
}

/** What the probe tool did: one entry per call, in order of completion. */
const probe = { started: 0, completed: 0, effects: [] as string[] };

/** Faults and gates the spies apply to the next request. Cleared before every test. */
const hooks = {
  buildGate: undefined as Promise<void> | undefined,
  buildError: undefined as Error | undefined,
  /** Thrown by `getToolDefs`, which `createSessionServer` calls AFTER it allocated the McpServer (code review CR-002). */
  toolDefsError: undefined as Error | undefined,
  buildStarted: 0,
  connectGate: undefined as Promise<void> | undefined,
  connectError: undefined as Error | undefined,
  connectStarted: 0,
  handleError: undefined as Error | undefined,
  handleCalls: 0,
  serverCloseGate: undefined as Promise<void> | undefined,
  serverCloseError: undefined as Error | undefined,
  serverCloseStarted: 0,
  transportCloseError: undefined as Error | undefined,
};

const serverCloses = new Map<unknown, number>();
const transportCloses = new Map<unknown, number>();
/** Every (server, transport) pair `connect` was called with, including a connect that was made to fail. */
const connected: Array<{ server: McpServer; transport: unknown }> = [];
/** The servers B's `createSessionServer` returned, so a fallback request's allocations can be told from A's. */
const builtByB: McpServer[] = [];

const logLines: string[] = [];

type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** One call of a logger method: its level, its message, and every argument serialized (an Error with its message and stack). */
interface LoggerCall {
  level: LogLevel;
  message: string;
  serialized: string;
}

/** Every call of any ConsoleLogger method since `recordLoggerCalls`, at EVERY level (a debug call too, whatever the minimum level is). */
const loggerCalls: LoggerCall[] = [];

const unhandledRejections: unknown[] = [];
const recordUnhandledRejection = (reason: unknown): void => {
  unhandledRejections.push(reason);
};

function resetObservations(): void {
  probe.started = 0;
  probe.completed = 0;
  probe.effects.length = 0;
  for (const key of Object.keys(hooks) as Array<keyof typeof hooks>) {
    (hooks as Record<string, unknown>)[key] = typeof hooks[key] === 'number' ? 0 : undefined;
  }
  serverCloses.clear();
  transportCloses.clear();
  connected.length = 0;
  builtByB.length = 0;
  logLines.length = 0;
  loggerCalls.length = 0;
  unhandledRejections.length = 0;
}

const closesOf = (counts: Map<unknown, number>, instance: unknown): number => counts.get(instance) ?? 0;

/** The transports `connect` received for the servers B built: what a fallback request allocated and connected. */
const fallbackTransports = (): unknown[] => connected.filter(pair => builtByB.includes(pair.server)).map(pair => pair.transport);

let MCPServerCtor: typeof import('../../../src/interfaces/mcp').MCPServer;
let ConsoleLoggerCtor: typeof import('../../../src/core/error-handling').ConsoleLogger;
let NlpMsCtor: typeof import('../../../src/core').NlpMs;
let requestContextStore: typeof import('../../../src/interfaces/request-context').requestContext;
let getTelemetryFn: typeof import('../../../src/core/telemetry').getTelemetry;

const startedNodes: Node[] = [];

async function startNode(options: { statelessFallback?: boolean } = {}): Promise<Node> {
  const port = await getFreePort();
  const server = new MCPServerCtor(new NlpMsCtor(), {
    name: 'nlp-ms-cross-pod-test',
    version: '0.0.0-test',
    description: 'unit-test server',
    port,
    host: '127.0.0.1',
    ...(options.statelessFallback === undefined ? {} : { statelessFallback: options.statelessFallback }),
  });
  await server.start();
  const node = { server, port, url: `http://127.0.0.1:${port}/` };
  startedNodes.push(node);
  return node;
}

async function stopNode(node: Node): Promise<void> {
  const index = startedNodes.indexOf(node);
  if (index >= 0) startedNodes.splice(index, 1);
  await node.server.stop();
}

const internalsOf = (node: Node): ServerInternals => node.server as unknown as ServerInternals;

/** Open a session on `node` the way a client does: `initialize`, then `notifications/initialized`. */
async function openSession(node: Node, clientName = 'cross-pod-client', token?: string): Promise<string> {
  const init = await post(
    node.url,
    rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: clientName, version: '1.0.0' } }, 1),
    { token }
  );
  expect(init.status).toBe(200);
  const sessionId = init.sessionHeader;
  expect(sessionId).toBeTruthy();
  const initialized = await post(node.url, notification('notifications/initialized'), { sessionId: sessionId!, token });
  expect(initialized.status).toBe(202);
  return sessionId!;
}

const toolNames = (reply: Reply): string[] =>
  ((reply.messages[0]?.result?.tools ?? []) as Array<{ name: string }>).map(tool => tool.name).sort();

beforeAll(async () => {
  ({ MCPServer: MCPServerCtor } = await import('../../../src/interfaces/mcp'));
  ({ ConsoleLogger: ConsoleLoggerCtor } = await import('../../../src/core/error-handling'));
  ({ NlpMs: NlpMsCtor } = await import('../../../src/core'));
  ({ requestContext: requestContextStore } = await import('../../../src/interfaces/request-context'));
  ({ getTelemetry: getTelemetryFn } = await import('../../../src/core/telemetry'));

  // The probe tool: slow on request, counts its starts and completions, records its side effect once, and reports which
  // request context it saw before and after it waited, so a call that lost or swapped its context is seen.
  const contextIds = new WeakMap<object, number>();
  let nextContextId = 1;
  const idOfContext = (context: object | undefined): number => {
    if (!context) return 0;
    if (!contextIds.has(context)) contextIds.set(context, nextContextId++);
    return contextIds.get(context)!;
  };
  const realGetToolDefs = (MCPServerCtor.prototype as unknown as { getToolDefs(): unknown[] }).getToolDefs;
  vi.spyOn(MCPServerCtor.prototype as unknown as { getToolDefs(): unknown[] }, 'getToolDefs').mockImplementation(function (this: unknown) {
    if (hooks.toolDefsError) throw hooks.toolDefsError;
    return [
      ...realGetToolDefs.call(this),
      {
        name: 'probe',
        description: 'Unit-test probe: waits, then reports the request context it saw.',
        schema: { label: z.string().optional(), delayMs: z.number().optional() },
        handler: async (args: { label?: string; delayMs?: number }) => {
          const before = requestContextStore.getStore();
          probe.started += 1;
          await sleep(args.delayMs ?? 0);
          const after = requestContextStore.getStore();
          probe.completed += 1;
          probe.effects.push(args.label ?? '');
          const result: ProbeResult = {
            label: args.label ?? '',
            identity: before?.identity ?? null,
            contextKept: before !== undefined && before === after,
            contextId: idOfContext(before),
          };
          return { content: [{ type: 'text' as const, text: JSON.stringify(result) }] };
        },
      },
    ];
  });

  // Count every close, per instance, and let a test hold or fail one.
  const realServerClose = McpServer.prototype.close;
  vi.spyOn(McpServer.prototype, 'close').mockImplementation(async function (this: McpServer) {
    serverCloses.set(this, closesOf(serverCloses, this) + 1);
    hooks.serverCloseStarted += 1;
    if (hooks.serverCloseGate) await hooks.serverCloseGate;
    await realServerClose.call(this);
    if (hooks.serverCloseError) throw hooks.serverCloseError;
  });
  const realTransportClose = StreamableHTTPServerTransport.prototype.close;
  vi.spyOn(StreamableHTTPServerTransport.prototype, 'close').mockImplementation(async function (this: StreamableHTTPServerTransport) {
    transportCloses.set(this, closesOf(transportCloses, this) + 1);
    await realTransportClose.call(this);
    if (hooks.transportCloseError) throw hooks.transportCloseError;
  });
  const realConnect = McpServer.prototype.connect;
  vi.spyOn(McpServer.prototype, 'connect').mockImplementation(async function (this: McpServer, transport: Parameters<McpServer['connect']>[0]) {
    connected.push({ server: this, transport });
    hooks.connectStarted += 1;
    if (hooks.connectGate) await hooks.connectGate;
    if (hooks.connectError) throw hooks.connectError;
    return realConnect.call(this, transport);
  });
  const realHandleRequest = StreamableHTTPServerTransport.prototype.handleRequest;
  vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockImplementation(async function (
    this: StreamableHTTPServerTransport,
    ...args: Parameters<StreamableHTTPServerTransport['handleRequest']>
  ) {
    hooks.handleCalls += 1;
    if (hooks.handleError) throw hooks.handleError;
    return realHandleRequest.apply(this, args);
  });

  process.on('unhandledRejection', recordUnhandledRejection);
});

afterAll(async () => {
  process.off('unhandledRejection', recordUnhandledRejection);
  vi.restoreAllMocks();
  delete process.env.NLP_MS_AUTH_TOKEN;
  delete process.env.MCP_STATELESS_FALLBACK;
});

/** Instance spies installed by a test; restored after it. */
const perTestSpies: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
  resetObservations();
  delete process.env.NLP_MS_AUTH_TOKEN;
  delete process.env.MCP_STATELESS_FALLBACK;
  // Capture log lines (so a test can read them) without printing them.
  for (const method of ['info', 'warn', 'error', 'debug'] as const) {
    perTestSpies.push(
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logLines.push(args.map(String).join(' '));
      })
    );
  }
});

afterEach(async () => {
  while (perTestSpies.length) perTestSpies.pop()!.mockRestore();
  delete process.env.NLP_MS_AUTH_TOKEN;
  delete process.env.MCP_STATELESS_FALLBACK;
  hooks.buildGate = hooks.connectGate = hooks.serverCloseGate = undefined;
  hooks.buildError = hooks.toolDefsError = hooks.connectError = hooks.handleError = undefined;
  hooks.serverCloseError = hooks.transportCloseError = undefined;
});

/** Wrap B's `createSessionServer` so a test can hold or fail the build and see what it returned. */
function watchBuilds(node: Node): void {
  const real = internalsOf(node).createSessionServer.bind(node.server);
  perTestSpies.push(
    vi.spyOn(internalsOf(node), 'createSessionServer').mockImplementation(async (session: object) => {
      hooks.buildStarted += 1;
      if (hooks.buildGate) await hooks.buildGate;
      if (hooks.buildError) throw hooks.buildError;
      const built = await real(session);
      builtByB.push(built);
      return built;
    })
  );
}

function serializeLogArgument(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, inner: unknown) =>
      inner instanceof Error ? { ...inner, name: inner.name, message: inner.message, stack: inner.stack } : inner
    );
  } catch {
    return String(value);
  }
}

/**
 * Record every call of every ConsoleLogger method, at every level, with its arguments serialized, until the test ends. The
 * minimum level of the real logger (info) hides a debug call from the console, so the console is not enough to prove that a
 * line is absent at debug; this is. Nothing is printed while it runs.
 */
function recordLoggerCalls(): void {
  for (const level of ['debug', 'info', 'warn', 'error', 'fatal'] as const) {
    perTestSpies.push(
      vi.spyOn(ConsoleLoggerCtor.prototype, level).mockImplementation((...args: unknown[]) => {
        loggerCalls.push({ level, message: String(args[0]), serialized: serializeLogArgument(args) });
      })
    );
  }
}

/**
 * Whether `serialized` carries `id`. An id shorter than 4 characters ("a") is a substring of any log line, so it counts as
 * carried only when it appears as a JSON string of its own, which is how a header map or a data field holds it.
 */
const carries = (serialized: string, id: string): boolean => (id.length >= 4 ? serialized.includes(id) : serialized.includes(JSON.stringify(id)));

// ---------------------------------------------------------------------------------------------------------------------
// With the fallback on, a server that does not hold the session serves its follow-ups
// ---------------------------------------------------------------------------------------------------------------------

describe('MCP follow-ups for a session held by another server (fallback on)', () => {
  let a: Node;
  let b: Node;
  let sessionId: string;

  beforeAll(async () => {
    a = await startNode({ statelessFallback: true });
    b = await startNode({ statelessFallback: true });
  });

  afterAll(async () => {
    await stopNode(a);
    await stopNode(b);
  });

  beforeEach(async () => {
    sessionId = await openSession(a);
  });

  test('notifications/initialized is accepted with 202 and no session id', async () => {
    const reply = await post(b.url, notification('notifications/initialized'), { sessionId });
    expect(reply.status).toBe(202);
    expect(reply.sessionHeader).toBeNull();
  });

  test('ping is answered', async () => {
    const reply = await post(b.url, rpc('ping', {}, 5), { sessionId });
    expect(reply.status).toBe(200);
    expect(reply.messages).toHaveLength(1);
    expect(reply.messages[0]).toMatchObject({ jsonrpc: '2.0', id: 5, result: {} });
    expect(reply.sessionHeader).toBeNull();
  });

  test('tools/list lists the same tools the session holder lists', async () => {
    const fromHolder = await post(a.url, rpc('tools/list'), { sessionId });
    const fromOther = await post(b.url, rpc('tools/list'), { sessionId });
    expect(fromHolder.status).toBe(200);
    expect(fromOther.status).toBe(200);
    expect(toolNames(fromOther)).toEqual(toolNames(fromHolder));
    expect(toolNames(fromOther)).toEqual(expect.arrayContaining(['probe', 'version', 'resolveIntent', 'dispatchIntent']));
    expect(fromOther.sessionHeader).toBeNull();
    // The holder answers through the session, so its answer carries the id: the difference is how each was served.
    expect(fromHolder.sessionHeader).toBe(sessionId);
  });

  test('tools/call runs the tool and returns its result', async () => {
    const reply = await post(b.url, probeCall('from-b', 0, 11), { sessionId });
    expect(reply.status).toBe(200);
    expect(reply.messages[0]).toMatchObject({ id: 11, result: { content: [{ type: 'text' }] } });
    expect(probeResult(reply).label).toBe('from-b');
    expect(probe.completed).toBe(1);
    expect(reply.sessionHeader).toBeNull();
  });

  test('a batch of two requests is answered message by message', async () => {
    const reply = await post(b.url, [rpc('ping', {}, 21), rpc('tools/list', {}, 22)], { sessionId });
    expect(reply.status).toBe(200);
    expect(reply.messages).toHaveLength(2);
    const byId = new Map(reply.messages.map(message => [message.id, message]));
    expect(byId.get(21)).toMatchObject({ result: {} });
    expect(toolNames({ ...reply, messages: [byId.get(22)!] })).toContain('probe');
    expect(reply.sessionHeader).toBeNull();
  });

  test('a POST of only a notification is accepted with 202', async () => {
    const reply = await post(b.url, [notification('notifications/initialized'), notification('notifications/roots/list_changed')], { sessionId });
    expect(reply.status).toBe(202);
    expect(reply.sessionHeader).toBeNull();
  });

  test('a POST of only a response is accepted with 202', async () => {
    const reply = await post(b.url, { jsonrpc: '2.0', id: 77, result: {} }, { sessionId });
    expect(reply.status).toBe(202);
    expect(reply.sessionHeader).toBeNull();
  });

  test('no response of the second server carries an Mcp-Session-Id, so the client keeps the id the holder issued', async () => {
    const replies = [
      await post(b.url, notification('notifications/initialized'), { sessionId }),
      await post(b.url, rpc('ping'), { sessionId }),
      await post(b.url, rpc('tools/list'), { sessionId }),
      await post(b.url, probeCall('no-id'), { sessionId }),
      await post(b.url, [rpc('ping'), rpc('ping')], { sessionId }),
    ];
    expect(replies.map(reply => reply.status)).toEqual([202, 200, 200, 200, 200]);
    expect(replies.map(reply => reply.sessionHeader)).toEqual([null, null, null, null, null]);
  });

  test('the holder still serves its own session through the session', async () => {
    const reply = await post(a.url, probeCall('on-a'), { sessionId });
    expect(reply.status).toBe(200);
    expect(reply.sessionHeader).toBe(sessionId);
    expect(probeResult(reply).label).toBe('on-a');
  });

  test('initialize is unchanged: the server creates a session and returns its own id, whatever id the request carried', async () => {
    const reply = await post(
      b.url,
      rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'stale-id-client', version: '1' } }, 1),
      { sessionId }
    );
    expect(reply.status).toBe(200);
    expect(reply.sessionHeader).toBeTruthy();
    expect(reply.sessionHeader).not.toBe(sessionId);
    // And B now holds that session: a follow-up for it goes through the session, carrying its id.
    const followUp = await post(b.url, rpc('ping'), { sessionId: reply.sessionHeader! });
    expect(followUp.status).toBe(200);
    expect(followUp.sessionHeader).toBe(reply.sessionHeader);
  });

  test('a GET for a session the server does not hold is 405', async () => {
    const reply = await send(b.url, 'GET', { sessionId });
    expect(reply.status).toBe(405);
  });

  test('a DELETE for a session the server does not hold is 405, and the holder still has its session', async () => {
    const reply = await send(b.url, 'DELETE', { sessionId });
    expect(reply.status).toBe(405);
    const stillThere = await post(a.url, rpc('ping'), { sessionId });
    expect(stillThere.status).toBe(200);
    expect(stillThere.sessionHeader).toBe(sessionId);
  });

  test('a POST with no session id that is not initialize is still 404 SESSION_NOT_FOUND', async () => {
    const reply = await post(b.url, rpc('tools/list'));
    expect(reply.status).toBe(404);
    expect(reply.text).toContain('SESSION_NOT_FOUND');
    expect(reply.sessionHeader).toBeNull();
  });

  test('a notification with no session id is still 404', async () => {
    const reply = await post(b.url, notification('notifications/initialized'));
    expect(reply.status).toBe(404);
    expect(reply.text).toContain('SESSION_NOT_FOUND');
  });

  test('a session id the server terminated is served like one held elsewhere (the accepted deviation, design D2)', async () => {
    const terminated = await send(a.url, 'DELETE', { sessionId });
    expect(terminated.status).toBe(200);
    const onHolder = await post(a.url, probeCall('after-delete-on-a'), { sessionId });
    const onOther = await post(b.url, probeCall('after-delete-on-b'), { sessionId });
    expect(onHolder.status).toBe(200);
    expect(onHolder.sessionHeader).toBeNull();
    expect(probeResult(onHolder).label).toBe('after-delete-on-a');
    expect(onOther.status).toBe(200);
    expect(probeResult(onOther).label).toBe('after-delete-on-b');
  });

  test('two interleaved sessions do not mix, even when their JSON-RPC ids collide', async () => {
    const other = await openSession(a, 'second-client');
    const calls = [];
    for (let round = 0; round < 6; round++) {
      // Both clients use JSON-RPC id 1 on every round, as independent clients do.
      calls.push(post(b.url, probeCall(`one-${round}`, (round % 3) * 15, 1), { sessionId }));
      calls.push(post(b.url, probeCall(`two-${round}`, ((round + 1) % 3) * 15, 1), { sessionId: other }));
    }
    const replies = await Promise.all(calls);
    expect(replies.map(reply => reply.status)).toEqual(new Array(12).fill(200));
    expect(replies.map(reply => probeResult(reply).label)).toEqual(
      Array.from({ length: 6 }, (_, round) => [`one-${round}`, `two-${round}`]).flat()
    );
    expect(replies.every(reply => reply.messages[0].id === 1)).toBe(true);
  });

  test('concurrent calls each keep the request context they started with', async () => {
    const replies = await Promise.all(Array.from({ length: 10 }, (_, index) => post(b.url, probeCall(`c${index}`, 30 - index * 2), { sessionId })));
    const results = replies.map(probeResult);
    expect(results.map(result => result.label)).toEqual(Array.from({ length: 10 }, (_, index) => `c${index}`));
    expect(results.every(result => result.contextKept)).toBe(true);
    expect(new Set(results.map(result => result.contextId)).size).toBe(10);
  });

  test('the request carries no client information: no client-connected telemetry fires for it (known limitation, design D4)', async () => {
    const telemetry = getTelemetryFn();
    const tracked = vi.spyOn(telemetry, 'trackClientConnected');
    perTestSpies.push(tracked);
    const fresh = await openSession(a, 'tracked-client');
    await waitFor(() => tracked.mock.calls.length === 1, 'the holder to report its client');
    expect((await post(b.url, notification('notifications/initialized'), { sessionId: fresh })).status).toBe(202);
    expect((await post(b.url, probeCall('no-client'), { sessionId: fresh })).status).toBe(200);
    await sleep(100);
    expect(tracked).toHaveBeenCalledTimes(1);
  });

  test('one debug line says a follow-up was served by the fallback, with the request id, no session id at all, and no secret (code review CR-001)', async () => {
    process.env.NLP_MS_AUTH_TOKEN = AUTH_TOKEN;
    const authedSession = await openSession(a, 'logged-client', AUTH_TOKEN);
    logLines.length = 0;
    recordLoggerCalls();
    const reply = await post(b.url, probeCall('secret-label-in-body'), { sessionId: authedSession, token: AUTH_TOKEN });
    expect(reply.status).toBe(200);
    const lines = loggerCalls.filter(call => /stateless fallback/i.test(call.message));
    expect(lines).toHaveLength(1);
    // Debug, not info: with N replicas and no affinity most follow-ups take this path (design D2, "Logging").
    expect(lines[0].level).toBe('debug');
    expect(lines[0].serialized).toMatch(/"requestId":"mcp_\d+_[0-9a-f-]{36}"/);
    // The header is caller-supplied: neither the id nor a prefix of it, in the line or in any other call of the request.
    expect(lines[0].serialized).not.toContain(authedSession.slice(0, 8));
    for (const call of loggerCalls) {
      expect(call.serialized, `a ${call.level} call: ${call.message}`).not.toContain(authedSession.slice(0, 8));
      expect(call.serialized, `a ${call.level} call: ${call.message}`).not.toContain(AUTH_TOKEN);
      expect(call.serialized, `a ${call.level} call: ${call.message}`).not.toContain('secret-label-in-body');
    }
    // The line has company at debug only: a served follow-up writes nothing at info, warn or error, as it would be the
    // loudest line the server writes.
    expect(loggerCalls.filter(call => call.level !== 'debug').map(call => `${call.level}: ${call.message}`)).toEqual([]);
    expect(logLines.join('\n')).not.toContain(AUTH_TOKEN);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The session id is caller-supplied: no log call of the fallback carries it, at any level (code review CR-001)
// ---------------------------------------------------------------------------------------------------------------------

describe('a session id this process does not hold is in no log call, at any level (code review CR-001)', () => {
  let a: Node;
  let b: Node;

  beforeAll(async () => {
    a = await startNode({ statelessFallback: true });
    b = await startNode({ statelessFallback: true });
  });

  afterAll(async () => {
    await stopNode(a);
    await stopNode(b);
  });

  beforeEach(() => {
    watchBuilds(b);
  });

  // None of these is held by either server. `slice(0, 8)` logs a value of 8 characters or fewer whole, so the short ones
  // are the cases that failed; the odd ones stay inside Latin-1, the only characters a header carries.
  const unheldIds: Array<[string, string]> = [
    ['short', 'secret12'],
    ['one character', 'a'],
    ['exactly 8 characters', 'Zk3q9XvL'],
    ['a UUID', randomUUID()],
    ['with spaces', 'has some  spaces inside'],
    ['with Latin-1 characters', 'ünï-cödé-Ñandú-ß'],
    ['with an encoded NUL and CRLF', 'abc%00def%0d%0aghi'],
    ['300 characters', 'Xv9kLm2p'.repeat(37) + 'Xv9k'],
  ];

  test.each(unheldIds)('an id %s is served, and no log call of the request carries it', async (_what, id) => {
    recordLoggerCalls();
    const reply = await post(b.url, rpc('tools/list'), { sessionId: id });
    expect(reply.status).toBe(200);
    await sleep(100);
    // Not vacuous: the request itself left calls, among them the per-request line of the fallback.
    expect(loggerCalls.some(call => /stateless fallback/i.test(call.message))).toBe(true);
    for (const call of loggerCalls) {
      expect(carries(call.serialized, id), `a ${call.level} call: ${call.message}`).toBe(false);
      // A prefix would still be the caller's value: the 300-character id must not leave an 8-character prefix either.
      if (id.length > 8) expect(call.serialized, `a ${call.level} call: ${call.message}`).not.toContain(id.slice(0, 8));
    }
    expect(unhandledRejections).toEqual([]);
  });

  test.each(unheldIds)('an id %s is in no log call either when closing the per-request server fails', async (_what, id) => {
    recordLoggerCalls();
    hooks.serverCloseError = new Error('server close failed for the log test');
    const reply = await post(b.url, rpc('tools/list'), { sessionId: id });
    expect(reply.status).toBe(200);
    // The close failure is itself logged, at error, so this is the line that must not carry the id.
    await waitFor(() => loggerCalls.some(call => call.level === 'error' && /closing the per-request server failed/.test(call.message)), 'the close failure to be logged');
    await sleep(100);
    for (const call of loggerCalls) {
      expect(carries(call.serialized, id), `a ${call.level} call: ${call.message}`).toBe(false);
      if (id.length > 8) expect(call.serialized, `a ${call.level} call: ${call.message}`).not.toContain(id.slice(0, 8));
    }
    expect(unhandledRejections).toEqual([]);
  });

  test('the credential and the body of the request are in no log call either', async () => {
    process.env.NLP_MS_AUTH_TOKEN = AUTH_TOKEN;
    recordLoggerCalls();
    const reply = await post(b.url, probeCall('label-that-is-the-body'), { sessionId: 'secret12', token: AUTH_TOKEN });
    expect(reply.status).toBe(200);
    for (const call of loggerCalls) {
      expect(call.serialized, `a ${call.level} call: ${call.message}`).not.toContain(AUTH_TOKEN);
      expect(call.serialized, `a ${call.level} call: ${call.message}`).not.toContain('label-that-is-the-body');
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Authentication stays first
// ---------------------------------------------------------------------------------------------------------------------

describe('authentication on the fallback path', () => {
  let a: Node;
  let b: Node;

  beforeAll(async () => {
    a = await startNode({ statelessFallback: true });
    b = await startNode({ statelessFallback: true });
  });

  afterAll(async () => {
    await stopNode(a);
    await stopNode(b);
  });

  beforeEach(() => {
    process.env.NLP_MS_AUTH_TOKEN = AUTH_TOKEN;
    watchBuilds(b);
  });

  test('a session id the process does not hold gets 401 with no credential, for every kind of message, and no tool runs', async () => {
    const sessionId = await openSession(a, 'authed', AUTH_TOKEN);
    const bodies: unknown[] = [
      probeCall('forged'),
      rpc('tools/list'),
      rpc('ping'),
      notification('notifications/initialized'),
      [rpc('ping'), probeCall('forged-in-batch')],
      { jsonrpc: '2.0', id: 3, result: {} },
    ];
    for (const body of bodies) {
      const reply = await post(b.url, body, { sessionId });
      expect(reply.status).toBe(401);
      expect(reply.text).toContain('UNAUTHORIZED');
    }
    expect(probe.started).toBe(0);
    expect(hooks.buildStarted).toBe(0);
  });

  test('a wrong credential gets 401 and no tool runs', async () => {
    const sessionId = await openSession(a, 'authed', AUTH_TOKEN);
    const reply = await post(b.url, probeCall('wrong-token'), { sessionId, token: 'not-the-token' });
    expect(reply.status).toBe(401);
    expect(probe.started).toBe(0);
    expect(hooks.buildStarted).toBe(0);
  });

  test('a valid credential is served, and the tool sees the caller identity', async () => {
    const sessionId = await openSession(a, 'authed', AUTH_TOKEN);
    const reply = await post(b.url, probeCall('with-token'), { sessionId, token: AUTH_TOKEN });
    expect(reply.status).toBe(200);
    expect(probeResult(reply).identity).toMatchObject({ userId: 'anonymous', source: 'token' });
  });

  test('concurrent authenticated calls each see the identity and the request context of their own request', async () => {
    const sessionId = await openSession(a, 'authed', AUTH_TOKEN);
    const replies = await Promise.all(
      Array.from({ length: 8 }, (_, index) => post(b.url, probeCall(`id${index}`, 40 - index * 4), { sessionId, token: AUTH_TOKEN }))
    );
    const results = replies.map(probeResult);
    expect(results.map(result => result.label)).toEqual(Array.from({ length: 8 }, (_, index) => `id${index}`));
    expect(results.every(result => result.identity?.source === 'token' && result.contextKept)).toBe(true);
    expect(new Set(results.map(result => result.contextId)).size).toBe(8);
  });

  test('with authentication switched off the request is served, as an initialize followed by the same request would be', async () => {
    delete process.env.NLP_MS_AUTH_TOKEN;
    const sessionId = await openSession(a, 'open');
    const reply = await post(b.url, probeCall('open-server'), { sessionId });
    expect(reply.status).toBe(200);
    expect(probeResult(reply).identity).toBeNull();
  });

  test('with no token and no switch the follow-up is refused and no tool runs (GitHub #806)', async () => {
    const sessionId = await openSession(a, 'authed', AUTH_TOKEN);
    delete process.env.NLP_MS_AUTH_TOKEN;
    delete process.env.NLP_MS_AUTH_DISABLED;
    try {
      const reply = await post(b.url, probeCall('unconfigured-server'), { sessionId });
      expect(reply.status).toBe(401);
      expect(probe.started).toBe(0);
      expect(hooks.buildStarted).toBe(0);
    } finally {
      process.env.NLP_MS_AUTH_DISABLED = 'true';
    }
  });

  test('a body over the size cap is refused with 413 before the fallback builds anything', async () => {
    const { requestBodyLimitBytes } = await import('../../../src/interfaces/request-limits');
    const sessionId = await openSession(a, 'authed', AUTH_TOKEN);
    // Declare a body one byte over the cap and send a few bytes: the server answers on the declared length.
    const pending = rawPost(b.url, probeCall('big'), { sessionId, token: AUTH_TOKEN, declaredLength: requestBodyLimitBytes() + 1 });
    const reply = await pending.done;
    expect(reply?.status).toBe(413);
    expect(probe.started).toBe(0);
    expect(hooks.buildStarted).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Cancellation: accepted, no effect on a request another request started
// ---------------------------------------------------------------------------------------------------------------------

describe('cancellation across servers (design D2, review CR-001)', () => {
  let a: Node;
  let b: Node;
  let sessionId: string;

  beforeAll(async () => {
    a = await startNode({ statelessFallback: true });
    b = await startNode({ statelessFallback: true });
  });

  afterAll(async () => {
    await stopNode(a);
    await stopNode(b);
  });

  beforeEach(async () => {
    sessionId = await openSession(a);
  });

  const cancel = (requestId: number) => notification('notifications/cancelled', { requestId, reason: 'unit test' });

  test('a cancel for a call in flight on the holder, posted to the other server, is accepted and the call completes once', async () => {
    const call = post(a.url, probeCall('slow-on-a', 400, 31), { sessionId });
    await waitFor(() => probe.started === 1, 'the call on A to start');
    const cancelled = await post(b.url, cancel(31), { sessionId });
    expect(cancelled.status).toBe(202);
    const reply = await call;
    expect(reply.status).toBe(200);
    expect(reply.messages[0]).toMatchObject({ id: 31, result: { content: [{ type: 'text' }] } });
    expect(probeResult(reply).label).toBe('slow-on-a');
    expect(probe.completed).toBe(1);
    expect(probe.effects).toEqual(['slow-on-a']);
  });

  test('a cancel between two fallback requests of one server is accepted and the call completes once', async () => {
    const call = post(b.url, probeCall('slow-on-b', 400, 32), { sessionId });
    await waitFor(() => probe.started === 1, 'the call on B to start');
    const cancelled = await post(b.url, cancel(32), { sessionId });
    expect(cancelled.status).toBe(202);
    const reply = await call;
    expect(reply.status).toBe(200);
    expect(probeResult(reply).label).toBe('slow-on-b');
    expect(probe.completed).toBe(1);
    expect(probe.effects).toEqual(['slow-on-b']);
  });

  test('a cancel on the owning server leaves the call running, because the tool wrapper ignores the SDK signal', async () => {
    const pending = rawPost(a.url, probeCall('slow-owner-cancel', 300, 33), { sessionId });
    await waitFor(() => probe.started === 1, 'the call on A to start');
    const cancelled = await post(a.url, cancel(33), { sessionId });
    expect(cancelled.status).toBe(202);
    await waitFor(() => probe.completed === 1, 'the cancelled call to run to its end');
    await sleep(100);
    expect(probe.completed).toBe(1);
    expect(probe.effects).toEqual(['slow-owner-cancel']);
    // Observed: the SDK does not answer a request its own server was told to cancel, so this connection gets nothing even
    // though the tool finished. (The two cancels above reach a server that does not know the request, so those calls answer.)
    const answered = await Promise.race([pending.done.then(() => true), sleep(300).then(() => false)]);
    expect(answered).toBe(false);
    pending.abort();
    await pending.done;
  });

  test('a client that disconnects mid-call ends the request server and transport, and the tool still runs to its end exactly once', async () => {
    const created = builtByB;
    watchBuilds(b);
    const pending = rawPost(b.url, probeCall('abandoned', 500), { sessionId });
    await waitFor(() => probe.started === 1, 'the call on B to start');
    pending.abort();
    await waitFor(() => created.length === 1 && closesOf(serverCloses, created[0]) === 1, "B's request server to be closed");
    const [transport] = fallbackTransports();
    await waitFor(() => closesOf(transportCloses, transport) === 1, "B's request transport to be closed");
    // The tool is not cancelled by the disconnect: it finishes, once, with its side effect counted once.
    await waitFor(() => probe.completed === 1, 'the tool to finish');
    await sleep(150);
    expect(probe.started).toBe(1);
    expect(probe.completed).toBe(1);
    expect(probe.effects).toEqual(['abandoned']);
    expect(closesOf(serverCloses, created[0])).toBe(1);
    expect(closesOf(transportCloses, transport)).toBe(1);
    expect(unhandledRejections).toEqual([]);
    await pending.done;
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// Cleanup of the per-request server and transport (security review CR-003)
// ---------------------------------------------------------------------------------------------------------------------

describe('cleanup of the per-request server and transport', () => {
  let a: Node;
  let b: Node;
  let sessionId: string;

  beforeAll(async () => {
    a = await startNode({ statelessFallback: true });
    b = await startNode({ statelessFallback: true });
  });

  afterAll(async () => {
    await stopNode(a);
    await stopNode(b);
  });

  beforeEach(async () => {
    sessionId = await openSession(a);
    // Forget what opening the session allocated on A: the windows below look at B's allocations only.
    serverCloses.clear();
    transportCloses.clear();
    connected.length = 0;
    hooks.connectStarted = 0;
    hooks.handleCalls = 0;
    hooks.serverCloseStarted = 0;
    watchBuilds(b);
  });

  async function settle(): Promise<void> {
    await sleep(200);
    expect(unhandledRejections).toEqual([]);
  }

  test('response end: the server and the transport are each closed once', async () => {
    const reply = await post(b.url, rpc('tools/list'), { sessionId });
    expect(reply.status).toBe(200);
    await waitFor(() => builtByB.length === 1 && closesOf(serverCloses, builtByB[0]) >= 1, 'the request server to be closed');
    await settle();
    expect(builtByB).toHaveLength(1);
    const transports = fallbackTransports();
    expect(transports).toHaveLength(1);
    expect(closesOf(serverCloses, builtByB[0])).toBe(1);
    expect(closesOf(transportCloses, transports[0])).toBe(1);
  });

  test('a notification-only POST is cleaned up the same way', async () => {
    const reply = await post(b.url, notification('notifications/initialized'), { sessionId });
    expect(reply.status).toBe(202);
    await waitFor(() => builtByB.length === 1 && closesOf(serverCloses, builtByB[0]) >= 1, 'the request server to be closed');
    await settle();
    const transports = fallbackTransports();
    expect(transports).toHaveLength(1);
    expect(closesOf(serverCloses, builtByB[0])).toBe(1);
    expect(closesOf(transportCloses, transports[0])).toBe(1);
  });

  test('a disconnect before the server is connected: what was allocated is closed once, nothing is connected or handled', async () => {
    const gate = deferred();
    hooks.buildGate = gate.promise;
    const pending = rawPost(b.url, rpc('tools/list'), { sessionId });
    await waitFor(() => hooks.buildStarted === 1, 'the build to start');
    pending.abort();
    await sleep(250); // the response's close event reaches the server while the build is still held
    gate.resolve();
    await waitFor(() => builtByB.length === 1 && closesOf(serverCloses, builtByB[0]) >= 1, 'the built server to be closed');
    await settle();
    expect(closesOf(serverCloses, builtByB[0])).toBe(1);
    expect(fallbackTransports()).toHaveLength(0);
    expect(hooks.connectStarted).toBe(0);
    expect(hooks.handleCalls).toBe(0);
    expect(probe.started).toBe(0);
    for (const count of transportCloses.values()) expect(count).toBe(1);
    await pending.done;
  });

  test('a disconnect during the connect: the server and the transport are each closed once, and nothing is handled', async () => {
    const gate = deferred();
    hooks.connectGate = gate.promise;
    const pending = rawPost(b.url, rpc('tools/list'), { sessionId });
    await waitFor(() => hooks.connectStarted === 1, 'the connect to start');
    pending.abort();
    await sleep(250);
    gate.resolve();
    await waitFor(() => builtByB.length === 1 && closesOf(serverCloses, builtByB[0]) >= 1, 'the server to be closed');
    await settle();
    const transports = fallbackTransports();
    expect(transports).toHaveLength(1);
    expect(closesOf(serverCloses, builtByB[0])).toBe(1);
    expect(closesOf(transportCloses, transports[0])).toBe(1);
    expect(hooks.handleCalls).toBe(0);
    expect(probe.started).toBe(0);
    await pending.done;
  });

  test('a disconnect while the request is handled: both are closed once, and the tool still runs to its end once', async () => {
    const pending = rawPost(b.url, probeCall('mid-handling', 400), { sessionId });
    await waitFor(() => probe.started === 1, 'the tool to start');
    pending.abort();
    await waitFor(() => builtByB.length === 1 && closesOf(serverCloses, builtByB[0]) >= 1, 'the server to be closed');
    await waitFor(() => probe.completed === 1, 'the tool to finish');
    await settle();
    const transports = fallbackTransports();
    expect(closesOf(serverCloses, builtByB[0])).toBe(1);
    expect(closesOf(transportCloses, transports[0])).toBe(1);
    expect(probe.effects).toEqual(['mid-handling']);
    await pending.done;
  });

  test('a response that is already closed when the fallback starts builds nothing and leaves no listener behind', async () => {
    const closedResponse = Object.assign(new EventEmitter(), { destroyed: true, socket: null });
    const serve = (
      b.server as unknown as { serveWithoutSession(req: unknown, res: unknown, body: unknown): Promise<void> }
    ).serveWithoutSession.bind(b.server);
    await serve({}, closedResponse, rpc('ping'));
    await settle();
    expect(hooks.buildStarted).toBe(0);
    expect(builtByB).toHaveLength(0);
    expect(hooks.connectStarted).toBe(0);
    expect(closedResponse.listenerCount('close')).toBe(0);
  });

  test('a build that fails: 500, nothing was allocated, nothing is closed twice, no unhandled rejection', async () => {
    hooks.buildError = new Error('injected build failure');
    const reply = await post(b.url, rpc('tools/list'), { sessionId });
    expect(reply.status).toBe(500);
    expect(reply.text).toContain('INTERNAL_ERROR');
    await settle();
    expect(builtByB).toHaveLength(0);
    expect(fallbackTransports()).toHaveLength(0);
    for (const count of [...serverCloses.values(), ...transportCloses.values()]) expect(count).toBe(1);
  });

  test('a connect that fails: 500, and the server and the transport are each closed once', async () => {
    hooks.connectError = new Error('injected connect failure');
    const reply = await post(b.url, rpc('tools/list'), { sessionId });
    expect(reply.status).toBe(500);
    await waitFor(() => builtByB.length === 1 && closesOf(serverCloses, builtByB[0]) >= 1, 'the server to be closed');
    await settle();
    const transports = fallbackTransports();
    expect(transports).toHaveLength(1);
    expect(closesOf(serverCloses, builtByB[0])).toBe(1);
    expect(closesOf(transportCloses, transports[0])).toBe(1);
    expect(hooks.handleCalls).toBe(0);
  });

  test('a handler that throws: 500, and the server and the transport are each closed once', async () => {
    hooks.handleError = new Error('injected handle failure');
    const reply = await post(b.url, rpc('tools/list'), { sessionId });
    expect(reply.status).toBe(500);
    await waitFor(() => builtByB.length === 1 && closesOf(serverCloses, builtByB[0]) >= 1, 'the server to be closed');
    await settle();
    const transports = fallbackTransports();
    expect(transports).toHaveLength(1);
    expect(closesOf(serverCloses, builtByB[0])).toBe(1);
    expect(closesOf(transportCloses, transports[0])).toBe(1);
  });

  test('a close() that rejects is logged and leaves no unhandled rejection, and the answer is still served', async () => {
    hooks.serverCloseError = new Error('server close exploded');
    const reply = await post(b.url, probeCall('close-fails'), { sessionId });
    expect(reply.status).toBe(200);
    expect(probeResult(reply).label).toBe('close-fails');
    await waitFor(() => builtByB.length === 1 && closesOf(serverCloses, builtByB[0]) >= 1, 'the server close to run');
    await settle();
    expect(closesOf(serverCloses, builtByB[0])).toBe(1);
    expect(logLines.some(line => line.includes('server close exploded'))).toBe(true);
  });

  test('a transport close() that rejects is logged, and the server is still closed', async () => {
    hooks.transportCloseError = new Error('transport close exploded');
    const reply = await post(b.url, rpc('tools/list'), { sessionId });
    expect(reply.status).toBe(200);
    await waitFor(() => builtByB.length === 1 && closesOf(serverCloses, builtByB[0]) >= 1, 'the server to be closed');
    await settle();
    const transports = fallbackTransports();
    expect(closesOf(transportCloses, transports[0])).toBe(1);
    expect(closesOf(serverCloses, builtByB[0])).toBe(1);
    expect(logLines.some(line => line.includes('transport close exploded'))).toBe(true);
  });

  test('stop() waits for a close that is under way', async () => {
    const pair = { first: await startNode({ statelessFallback: true }), second: await startNode({ statelessFallback: true }) };
    const heldSession = await openSession(pair.first);
    resetCloseWindow();
    const gate = deferred();
    hooks.serverCloseGate = gate.promise;
    const reply = await post(pair.second.url, rpc('tools/list'), { sessionId: heldSession });
    expect(reply.status).toBe(200);
    await waitFor(() => hooks.serverCloseStarted >= 1, 'the request server close to start');
    let stopped = false;
    const stopping = stopNode(pair.second).then(() => {
      stopped = true;
    });
    await sleep(300);
    expect(stopped).toBe(false);
    gate.resolve();
    await stopping;
    expect(stopped).toBe(true);
    await stopNode(pair.first);
    expect(unhandledRejections).toEqual([]);

    function resetCloseWindow(): void {
      serverCloses.clear();
      transportCloses.clear();
      connected.length = 0;
      hooks.serverCloseStarted = 0;
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A server that fails while it is built is closed (code review CR-002)
// ---------------------------------------------------------------------------------------------------------------------

describe('a McpServer that fails during construction is closed (code review CR-002)', () => {
  let a: Node;
  let b: Node;
  let sessionId: string;

  beforeAll(async () => {
    a = await startNode({ statelessFallback: true });
    b = await startNode({ statelessFallback: true });
  });

  afterAll(async () => {
    await stopNode(a);
    await stopNode(b);
  });

  beforeEach(async () => {
    sessionId = await openSession(a);
    // Forget what opening the session allocated on A: what follows looks at B's allocations only.
    serverCloses.clear();
    transportCloses.clear();
    connected.length = 0;
    hooks.connectStarted = 0;
    hooks.handleCalls = 0;
    hooks.serverCloseStarted = 0;
    watchBuilds(b);
  });

  async function settle(): Promise<void> {
    await sleep(200);
    expect(unhandledRejections).toEqual([]);
  }

  const initializeRequest = (): JsonRpcMessage =>
    rpc('initialize', { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'build-fails', version: '1.0.0' } }, 1);

  /**
   * Make the build throw AFTER `createSessionServer` allocated the McpServer, which is what the existing build-failure test
   * (it replaces the whole build) does not do. Returns the error that is thrown and, for the registration fault, the server
   * the failing registration was given: the instance that was allocated.
   */
  function injectFault(fault: 'getToolDefs' | 'registration'): { error: Error; allocated: () => McpServer | undefined } {
    if (fault === 'getToolDefs') {
      const error = new Error('injected getToolDefs failure');
      hooks.toolDefsError = error;
      return { error, allocated: () => undefined };
    }
    const error = new Error('injected registration failure on the second tool');
    let registrations = 0;
    let allocated: McpServer | undefined;
    const real = (MCPServerCtor.prototype as unknown as { registerMcpTool(...args: unknown[]): void }).registerMcpTool;
    perTestSpies.push(
      vi
        .spyOn(MCPServerCtor.prototype as unknown as { registerMcpTool(...args: unknown[]): void }, 'registerMcpTool')
        .mockImplementation(function (this: unknown, ...args: unknown[]) {
          registrations += 1;
          allocated ??= args[0] as McpServer;
          if (registrations === 2) throw error;
          return real.apply(this, args);
        })
    );
    return { error, allocated: () => allocated };
  }

  /** The request that builds a server: a follow-up for a session B does not hold, or an `initialize`. */
  const buildingRequest = (path: 'fallback' | 'initialize'): Promise<Reply> =>
    path === 'fallback' ? post(b.url, rpc('tools/list'), { sessionId }) : post(b.url, initializeRequest());

  const sessionsOfB = (): Map<string, unknown> => (b.server as unknown as { sessions: Map<string, unknown> }).sessions;

  for (const path of ['fallback', 'initialize'] as const) {
    for (const fault of ['getToolDefs', 'registration'] as const) {
      test(`${path} path, ${fault} throws after the allocation: the allocated server is closed once, and the request answers 500 with the original error logged`, async () => {
        const { error, allocated } = injectFault(fault);
        const reply = await buildingRequest(path);
        expect(reply.status).toBe(500);
        expect(reply.text).toContain('INTERNAL_ERROR');
        await waitFor(() => serverCloses.size >= 1, 'the allocated server to be closed');
        await settle();
        // Nothing was returned to the caller, so only the build itself could have closed what it allocated.
        expect(builtByB).toHaveLength(0);
        expect([...serverCloses.values()]).toEqual([1]);
        if (allocated()) expect(closesOf(serverCloses, allocated())).toBe(1);
        // Nothing else is open: no transport was allocated or connected, none was closed, and no session was registered.
        expect(fallbackTransports()).toHaveLength(0);
        expect(connected).toHaveLength(0);
        expect(transportCloses.size).toBe(0);
        expect(hooks.handleCalls).toBe(0);
        expect(sessionsOfB().size).toBe(0);
        expect(logLines.some(line => line.includes(error.message))).toBe(true);
      });

      test(`${path} path, ${fault} throws and the close() rejects: the close failure is logged, the original error is still what the request reports, and nothing is unhandled`, async () => {
        const { error } = injectFault(fault);
        hooks.serverCloseError = new Error('close of the half-built server exploded');
        const reply = await buildingRequest(path);
        expect(reply.status).toBe(500);
        await waitFor(() => serverCloses.size >= 1, 'the allocated server to be closed');
        await settle();
        expect([...serverCloses.values()]).toEqual([1]);
        // Both are logged, and the one the request failed with is the build's, not the close's.
        const failure = logLines.find(line => /Error handling MCP HTTP request/.test(line));
        expect(failure).toBeDefined();
        expect(failure).toContain(error.message);
        expect(failure).not.toContain('close of the half-built server exploded');
        expect(logLines.some(line => line.includes('close of the half-built server exploded'))).toBe(true);
        expect(sessionsOfB().size).toBe(0);
      });
    }
  }

  for (const fault of ['getToolDefs', 'registration'] as const) {
    test(`createSessionServer rejects with the very error ${fault} threw, also when the close() rejects, and closes the server it allocated once`, async () => {
      const { error } = injectFault(fault);
      hooks.serverCloseError = new Error('close of the half-built server exploded');
      const build = (b.server as unknown as { createSessionServer(session: object): Promise<McpServer> }).createSessionServer.bind(b.server);
      await expect(build({ lastActivity: Date.now() })).rejects.toBe(error);
      expect([...serverCloses.values()]).toEqual([1]);
      expect(logLines.some(line => line.includes('close of the half-built server exploded'))).toBe(true);
      await settle();
    });
  }

  test('a build that succeeds is unchanged: the server is returned open and nothing is closed', async () => {
    const build = (b.server as unknown as { createSessionServer(session: object): Promise<McpServer> }).createSessionServer.bind(b.server);
    const built = await build({ lastActivity: Date.now() });
    expect(closesOf(serverCloses, built)).toBe(0);
    expect(serverCloses.size).toBe(0);
    await built.close();
    expect(closesOf(serverCloses, built)).toBe(1);
    await settle();
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// An old pod beside a new one (a rolling update that adds or removes the flag), design D6
// ---------------------------------------------------------------------------------------------------------------------

describe('a server with the fallback off beside one with it on', () => {
  let oldPod: Node;
  let newPod: Node;

  beforeAll(async () => {
    oldPod = await startNode({ statelessFallback: false });
    newPod = await startNode({ statelessFallback: true });
  });

  afterAll(async () => {
    await stopNode(oldPod);
    await stopNode(newPod);
  });

  test('a session initialized on the new server and followed up on the old one gets 404 SESSION_NOT_FOUND', async () => {
    const sessionId = await openSession(newPod);
    const reply = await post(oldPod.url, rpc('tools/list'), { sessionId });
    expect(reply.status).toBe(404);
    expect(reply.text).toContain('SESSION_NOT_FOUND');
    expect((await send(oldPod.url, 'GET', { sessionId })).status).toBe(405);
  });

  test('a session initialized on the old server and followed up on the new one is served', async () => {
    const sessionId = await openSession(oldPod);
    const listed = await post(newPod.url, rpc('tools/list'), { sessionId });
    expect(listed.status).toBe(200);
    expect(toolNames(listed)).toContain('probe');
    expect(listed.sessionHeader).toBeNull();
    const called = await post(newPod.url, probeCall('old-to-new'), { sessionId });
    expect(probeResult(called).label).toBe('old-to-new');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The flag
// ---------------------------------------------------------------------------------------------------------------------

describe('the MCP_STATELESS_FALLBACK flag', () => {
  async function pairWith(envValue: string | undefined, option?: boolean): Promise<{ holder: Node; other: Node }> {
    // The flag is read when the server is built, so the environment is set around the construction only.
    if (envValue === undefined) delete process.env.MCP_STATELESS_FALLBACK;
    else process.env.MCP_STATELESS_FALLBACK = envValue;
    const holder = await startNode({ statelessFallback: true });
    const other = await startNode(option === undefined ? {} : { statelessFallback: option });
    return { holder, other };
  }

  const OFF_VALUES: Array<[string, string | undefined]> = [
    ['unset', undefined],
    ['empty', ''],
    ['1', '1'],
    ['yes', 'yes'],
    ['false', 'false'],
    ['True', 'True'],
    ['TRUE', 'TRUE'],
    [' true', ' true'],
  ];

  test.each(OFF_VALUES)('with the variable %s an unheld session is 404 for a POST, 405 for a GET, and a DELETE is as before', async (_name, value) => {
    const { holder, other } = await pairWith(value);
    try {
      const sessionId = await openSession(holder);
      const post404 = await post(other.url, rpc('tools/list'), { sessionId });
      expect(post404.status).toBe(404);
      expect(post404.text).toContain('SESSION_NOT_FOUND');
      expect((await send(other.url, 'GET', { sessionId })).status).toBe(405);
      const deleted = await send(other.url, 'DELETE', { sessionId });
      expect(deleted.status).toBe(404);
      expect(deleted.text).toContain('SESSION_NOT_FOUND');
      expect(probe.started).toBe(0);
    } finally {
      await stopNode(holder);
      await stopNode(other);
    }
  });

  test('with the variable exactly true an unheld session is served', async () => {
    const { holder, other } = await pairWith('true');
    try {
      const sessionId = await openSession(holder);
      const reply = await post(other.url, probeCall('flag-on'), { sessionId });
      expect(reply.status).toBe(200);
      expect(reply.sessionHeader).toBeNull();
      expect(probeResult(reply).label).toBe('flag-on');
    } finally {
      await stopNode(holder);
      await stopNode(other);
    }
  });

  test('the flag is read once, when the server is built', async () => {
    const { holder, other } = await pairWith('true');
    try {
      const sessionId = await openSession(holder);
      process.env.MCP_STATELESS_FALLBACK = 'false';
      expect((await post(other.url, rpc('ping'), { sessionId })).status).toBe(200);
    } finally {
      await stopNode(holder);
      await stopNode(other);
    }
    const off = await pairWith('false');
    try {
      const sessionId = await openSession(off.holder);
      process.env.MCP_STATELESS_FALLBACK = 'true';
      expect((await post(off.other.url, rpc('ping'), { sessionId })).status).toBe(404);
    } finally {
      await stopNode(off.holder);
      await stopNode(off.other);
    }
  });

  test('a constructor option overrides the environment, in both directions', async () => {
    const forcedOff = await pairWith('true', false);
    try {
      const sessionId = await openSession(forcedOff.holder);
      expect((await post(forcedOff.other.url, rpc('ping'), { sessionId })).status).toBe(404);
    } finally {
      await stopNode(forcedOff.holder);
      await stopNode(forcedOff.other);
    }
    const forcedOn = await pairWith(undefined, true);
    try {
      const sessionId = await openSession(forcedOn.holder);
      expect((await post(forcedOn.other.url, rpc('ping'), { sessionId })).status).toBe(200);
    } finally {
      await stopNode(forcedOn.holder);
      await stopNode(forcedOn.other);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The MCP SDK's own client against an old and a new server behind a router (design review CR-002)
// ---------------------------------------------------------------------------------------------------------------------

describe("the MCP SDK's client against a mixed pair behind a router", () => {
  let oldPod: Node;
  let newPod: Node;
  let router: HttpServer;
  let routerUrl: string;
  let routeTo: Node;
  /** The JSON-RPC method of every POST the router forwarded, with the pod that got it. */
  const forwarded: Array<{ pod: 'old' | 'new'; method: string; status: number }> = [];

  const podName = (node: Node): 'old' | 'new' => (node === oldPod ? 'old' : 'new');

  beforeAll(async () => {
    oldPod = await startNode({ statelessFallback: false });
    newPod = await startNode({ statelessFallback: true });
    routeTo = oldPod;
    router = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
      const target = routeTo;
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        let method = req.method ?? '';
        try {
          if (body.length) method = (JSON.parse(body.toString('utf8')) as { method?: string }).method ?? method;
        } catch {
          /* not JSON */
        }
        const upstream = httpRequest(
          { host: '127.0.0.1', port: target.port, path: req.url, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${target.port}` } },
          upstreamRes => {
            if (req.method === 'POST') forwarded.push({ pod: podName(target), method, status: upstreamRes.statusCode ?? 0 });
            res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
            upstreamRes.pipe(res);
          }
        );
        upstream.on('error', () => res.destroy());
        res.on('close', () => upstream.destroy());
        upstream.end(body);
      });
    });
    await new Promise<void>(resolve => router.listen(0, '127.0.0.1', resolve));
    routerUrl = `http://127.0.0.1:${(router.address() as AddressInfo).port}/`;
  });

  afterAll(async () => {
    router.closeAllConnections();
    await new Promise<void>(resolve => router.close(() => resolve()));
    await stopNode(oldPod);
    await stopNode(newPod);
  });

  beforeEach(() => {
    forwarded.length = 0;
  });

  async function connectClient(to: Node): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
    routeTo = to;
    const client = new Client({ name: 'sdk-client-mixed-pair', version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(routerUrl));
    await client.connect(transport);
    return { client, transport };
  }

  test('a session the old pod issued keeps working when the router sends the client to the new pod', async () => {
    const { client, transport } = await connectClient(oldPod);
    try {
      const issued = transport.sessionId;
      expect(issued).toBeTruthy();
      routeTo = newPod;
      const tools = await client.listTools();
      expect(tools.tools.map(tool => tool.name)).toContain('probe');
      const called = await client.callTool({ name: 'probe', arguments: { label: 'sdk-old-to-new' } });
      expect(JSON.parse((called.content as Array<{ text: string }>)[0].text).label).toBe('sdk-old-to-new');
      // The new pod issued no id, so the client still holds the one the old pod issued.
      expect(transport.sessionId).toBe(issued);
      expect(forwarded.filter(entry => entry.method === 'initialize')).toHaveLength(1);
    } finally {
      await client.close();
    }
  });

  test('observed: after a 404 from the old pod the client surfaces the error and does not start a new session by itself', async () => {
    const { client, transport } = await connectClient(newPod);
    const issued = transport.sessionId;
    try {
      expect(issued).toBeTruthy();
      forwarded.length = 0;

      // A call in flight on the new pod while the router sends the next request to the old pod.
      routeTo = newPod;
      const inFlight = client.callTool({ name: 'probe', arguments: { label: 'in-flight', delayMs: 500 } });
      await waitFor(() => probe.started === 1, 'the in-flight call to start');
      routeTo = oldPod;
      const refused = await client.listTools().then(
        () => undefined,
        (error: unknown) => error as Error & { code?: number }
      );

      // The SDK client throws a StreamableHTTPError: the status is its `code`, and its message carries the server's body.
      expect(refused).toBeDefined();
      expect(refused!.code).toBe(404);
      expect(refused!.message).toContain('SESSION_NOT_FOUND');
      // No automatic re-initialize: no `initialize` was sent after the 404, and the client still holds the old id.
      expect(forwarded.filter(entry => entry.method === 'initialize')).toHaveLength(0);
      expect(transport.sessionId).toBe(issued);

      // The operation that was in flight is not affected by the 404 of another request: it completes.
      const finished = await inFlight;
      expect(JSON.parse((finished.content as Array<{ text: string }>)[0].text).label).toBe('in-flight');
      expect(probe.completed).toBe(1);

      // The client does not recover on its own: the next request goes wherever the router sends it, with the same id.
      routeTo = oldPod;
      await expect(client.listTools()).rejects.toThrow(/SESSION_NOT_FOUND/);
      routeTo = newPod;
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      expect(forwarded.filter(entry => entry.method === 'initialize')).toHaveLength(0);
    } finally {
      await client.close();
    }

    // A fresh initialize works on either pod: what a client that does re-initialize would get.
    const fresh = await connectClient(oldPod);
    try {
      expect(fresh.transport.sessionId).toBeTruthy();
      expect(fresh.transport.sessionId).not.toBe(issued);
    } finally {
      await fresh.client.close();
    }
  });
});
