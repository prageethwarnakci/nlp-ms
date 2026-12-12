/**
 * MCP session hardening (GitHub #436 and #438, OpenSpec change harden-mcp-session-handling).
 *
 * A real MCPServer on a loopback port, driven over HTTP with JSON-RPC, so what is pinned is what a client sees:
 *   - D1/D5: no log call at any level carries a full session id; `sessionRef` does, stable per session, with `heldSessions`.
 *   - D2: a request id already in flight on a session is refused with a JSON-RPC 400 and the owner's request completes.
 *   - D3: the N+1th `initialize` is refused with 503, nothing existing is touched, a closed or reaped session frees a slot.
 *   - D4: a session that only initialized is reaped after 5 minutes, one that did anything keeps the hour.
 *   - GitHub #468: an `initialize` whose `connect` or first `handleRequest` throws closes its server and transport, drops its
 *     session from the map and frees its cap slot, and still answers the fixed 500.
 * The pure helpers are in mcp-session-limits.test.ts.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { startTestServer, type TestServer } from './_helpers/http-test-server';
import {
  MAX_HELD_REQUEST_IDS,
  MAX_REQUEST_ID_LENGTH,
  MAX_SESSIONS_INVALID_LOG_MESSAGE,
  REQUEST_ID_REFUSED_LOG_MESSAGE,
  SESSION_LIMIT_LOG_MESSAGE,
  shortSessionRef,
} from '../../../src/interfaces/mcp-session-limits';
import type { ConsoleLogger as ConsoleLoggerType } from '../../../src/core/error-handling';
import type { MCPServerConfig } from '../../../src/interfaces/mcp';

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));
delete process.env.MCP_MAX_SESSIONS;
delete process.env.MCP_STATELESS_FALLBACK;

const PROTOCOL_VERSION = '2025-06-18';
const MINUTE_MS = 60_000;

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(10);
  }
}

interface Gate {
  promise: Promise<void>;
  open: () => void;
}

function gate(): Gate {
  let open!: () => void;
  const promise = new Promise<void>(resolve => {
    open = resolve;
  });
  return { promise, open };
}

// ---------------------------------------------------------------------------------------------------------------------
// JSON-RPC over HTTP
// ---------------------------------------------------------------------------------------------------------------------

interface JsonRpcMessage {
  id?: number | string | null;
  result?: { content?: Array<{ text: string }> };
  error?: { code: number; message: string };
}

interface Reply {
  status: number;
  headers: Headers;
  messages: JsonRpcMessage[];
  text: string;
}

function parseReply(status: number, headers: Headers, text: string): Reply {
  const messages: JsonRpcMessage[] = [];
  if ((headers.get('content-type') ?? '').includes('text/event-stream')) {
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('data:')) messages.push(JSON.parse(line.slice(5).trim()) as JsonRpcMessage);
    }
  } else if (text.startsWith('{')) {
    messages.push(JSON.parse(text) as JsonRpcMessage);
  }
  return { status, headers, messages, text };
}

function requestInit(body: unknown, sessionId?: string, signal?: AbortSignal): RequestInit {
  return {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL_VERSION,
      ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
    },
    body: JSON.stringify(body),
    signal: signal ?? AbortSignal.timeout(15000),
  };
}

async function post(node: TestServer, body: unknown, sessionId?: string): Promise<Reply> {
  const res = await fetch(node.baseUrl, requestInit(body, sessionId));
  return parseReply(res.status, res.headers, await res.text());
}

async function remove(node: TestServer, sessionId: string): Promise<number> {
  const res = await fetch(node.baseUrl, { method: 'DELETE', headers: { 'mcp-session-id': sessionId, 'mcp-protocol-version': PROTOCOL_VERSION } });
  await res.text();
  return res.status;
}

const call = (id: number | string, label: string) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'gate', arguments: { label } } });

const initializeBody = (id: number | string = 1) => ({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'hardening-test', version: '1.0.0' } },
});

/** `initialize` only, as a flood sends it: the reply, with no follow-up. */
const initializeOnly = (node: TestServer): Promise<Reply> => post(node, initializeBody());

async function bareSession(node: TestServer): Promise<string> {
  const reply = await initializeOnly(node);
  expect(reply.status).toBe(200);
  return reply.headers.get('mcp-session-id')!;
}

/** `initialize` then `notifications/initialized`, as a conforming client does. */
async function openSession(node: TestServer): Promise<string> {
  const sessionId = await bareSession(node);
  const initialized = await post(node, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId);
  expect(initialized.status).toBe(202);
  return sessionId;
}

const resultText = (reply: Reply): string | undefined => reply.messages[0]?.result?.content?.[0]?.text;

// ---------------------------------------------------------------------------------------------------------------------
// The server under test: a `gate` tool that waits for the test, and a capture of every logger call
// ---------------------------------------------------------------------------------------------------------------------

/** Labels the `gate` tool has started, and the gate each waits for (no gate: it returns at once). */
const toolStarts: string[] = [];
const gates = new Map<string, Gate>();

interface LoggerCall {
  level: string;
  message: string;
  data: Record<string, unknown> | undefined;
  serialized: string;
}

const loggerCalls: LoggerCall[] = [];
const spies: Array<{ mockRestore(): void }> = [];
const nodes: TestServer[] = [];

let MCPServerCtor: typeof import('../../../src/interfaces/mcp').MCPServer;
let ConsoleLoggerCtor: typeof ConsoleLoggerType;

async function startNode(config: Partial<MCPServerConfig> = {}): Promise<TestServer> {
  const node = await startTestServer(config);
  nodes.push(node);
  return node;
}

interface Internals {
  sessions: Map<string, { lastActivity: number; inFlight: Set<string | number> }>;
  reapStaleSessions(): void;
  createSessionServer(session: object): Promise<unknown>;
}
const internalsOf = (node: TestServer): Internals => node.server as unknown as Internals;

/** Make a held session look idle for `ms`. */
function ageSession(node: TestServer, sessionId: string, ms: number): void {
  internalsOf(node).sessions.get(sessionId)!.lastActivity = Date.now() - ms;
}

const callsAt = (message: string): LoggerCall[] => loggerCalls.filter(entry => entry.message === message);

/** Whether any logger call, at any level, carries `text` anywhere in its message or data. */
const anyCallCarries = (text: string): boolean => loggerCalls.some(entry => entry.serialized.includes(text));

beforeAll(async () => {
  ({ MCPServer: MCPServerCtor } = await import('../../../src/interfaces/mcp'));
  ({ ConsoleLogger: ConsoleLoggerCtor } = await import('../../../src/core/error-handling'));
  const realGetToolDefs = (MCPServerCtor.prototype as unknown as { getToolDefs(): unknown[] }).getToolDefs;
  vi.spyOn(MCPServerCtor.prototype as unknown as { getToolDefs(): unknown[] }, 'getToolDefs').mockImplementation(function (this: unknown) {
    return [
      ...realGetToolDefs.call(this),
      {
        name: 'gate',
        description: 'Unit-test tool: waits for the gate of its label.',
        schema: { label: z.string() },
        handler: async (args: { label: string }) => {
          toolStarts.push(args.label);
          await gates.get(args.label)?.promise;
          return { content: [{ type: 'text' as const, text: args.label }] };
        },
      },
    ];
  });
});

beforeEach(() => {
  toolStarts.length = 0;
  gates.clear();
  loggerCalls.length = 0;
  delete process.env.MCP_MAX_SESSIONS;
  for (const level of ['debug', 'info', 'warn', 'error', 'fatal'] as const) {
    spies.push(
      vi.spyOn(ConsoleLoggerCtor.prototype, level).mockImplementation((...args: unknown[]) => {
        const data = args.find((arg): arg is Record<string, unknown> => typeof arg === 'object' && arg !== null && !(arg instanceof Error));
        loggerCalls.push({
          level,
          message: String(args[0]),
          data,
          serialized: JSON.stringify(args, (_key, value: unknown) => (value instanceof Error ? { message: value.message, stack: value.stack } : value)),
        });
      })
    );
  }
});

afterEach(async () => {
  for (const gateToOpen of gates.values()) gateToOpen.open();
  while (spies.length) spies.pop()!.mockRestore();
  while (nodes.length) await nodes.pop()!.server.stop();
  delete process.env.MCP_MAX_SESSIONS;
});

afterAll(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------------------------------------------------
// D1, D5: the logs
// ---------------------------------------------------------------------------------------------------------------------

describe('what the server logs about a session', () => {
  test('no log call at any level carries the full session id, and sessionRef is stable per session', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    expect((await post(node, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sessionId)).status).toBe(200);
    expect(await remove(node, sessionId)).toBe(200);
    await waitFor(() => callsAt('Session closed').length === 1, 'the Session closed line');

    expect(anyCallCarries(sessionId)).toBe(false);
    const ref = shortSessionRef(sessionId);
    expect(callsAt('Session initialized')).toHaveLength(1);
    expect(callsAt('Session initialized')[0].data).toMatchObject({ sessionRef: ref });
    expect(callsAt('Session closed')[0].data).toMatchObject({ sessionRef: ref });
    expect(callsAt('Session initialized')[0].data).not.toHaveProperty('sessionId');
    expect(callsAt('Session closed')[0].data).not.toHaveProperty('sessionId');
  });

  test('two sessions have different references, and heldSessions follows the count', async () => {
    const node = await startNode();
    const first = await bareSession(node);
    const second = await bareSession(node);
    expect(await remove(node, first)).toBe(200);
    await waitFor(() => callsAt('Session closed').length === 1, 'the Session closed line');

    expect(shortSessionRef(first)).not.toBe(shortSessionRef(second));
    expect(callsAt('Session initialized').map(entry => entry.data?.heldSessions)).toEqual([1, 2]);
    expect(callsAt('Session closed').map(entry => entry.data?.heldSessions)).toEqual([1]);
    expect(anyCallCarries(first)).toBe(false);
    expect(anyCallCarries(second)).toBe(false);
  });

  test('the reaper logs the reference, never the id', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    await post(node, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sessionId);
    ageSession(node, sessionId, 61 * MINUTE_MS);
    internalsOf(node).reapStaleSessions();

    const reaping = callsAt('Reaping inactive session');
    expect(reaping).toHaveLength(1);
    expect(reaping[0].data).toMatchObject({ sessionRef: shortSessionRef(sessionId) });
    expect(anyCallCarries(sessionId)).toBe(false);
  });

  test('a follow-up for a session the server does not hold logs no id either', async () => {
    const node = await startNode();
    const unknown = 'f0e1d2c3-b4a5-4968-8776-a1b2c3d4e5f6';
    expect((await post(node, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, unknown)).status).toBe(404);
    expect(anyCallCarries(unknown)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// D2: a request id already in flight
// ---------------------------------------------------------------------------------------------------------------------

describe('a JSON-RPC request id that is already in flight on a session', () => {
  test('is refused with a JSON-RPC 400 and the owner still gets its own answer', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    gates.set('owner', gate());
    const owner = post(node, call(7, 'owner'), sessionId);
    await waitFor(() => toolStarts.includes('owner'), 'the owner call to start');

    const duplicate = await post(node, call(7, 'intruder'), sessionId);
    expect(duplicate.status).toBe(400);
    expect(duplicate.messages).toHaveLength(1);
    expect(duplicate.messages[0]).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    expect(duplicate.messages[0].error!.message).toBe('Invalid Request: a request with this id is already in flight on this session');
    expect(toolStarts).toEqual(['owner']);

    gates.get('owner')!.open();
    const answered = await owner;
    expect(answered.status).toBe(200);
    expect(answered.messages[0]).toMatchObject({ id: 7 });
    expect(resultText(answered)).toBe('owner');
  });

  test('the refusal is logged at warn with the reference, not the id value or the session id', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    gates.set('owner', gate());
    const owner = post(node, call('dup-id-canary-7731', 'owner'), sessionId);
    await waitFor(() => toolStarts.includes('owner'), 'the owner call to start');
    expect((await post(node, call('dup-id-canary-7731', 'intruder'), sessionId)).status).toBe(400);

    const refusals = callsAt(REQUEST_ID_REFUSED_LOG_MESSAGE);
    expect(refusals).toHaveLength(1);
    expect(refusals[0].level).toBe('warn');
    expect(refusals[0].data).toMatchObject({ sessionRef: shortSessionRef(sessionId), reason: 'duplicate', duplicates: 1 });
    expect(anyCallCarries('dup-id-canary-7731')).toBe(false);
    expect(anyCallCarries(sessionId)).toBe(false);
    gates.get('owner')!.open();
    await owner;
  });

  test('a refused duplicate does not refresh the session activity', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    gates.set('owner', gate());
    const owner = post(node, call(7, 'owner'), sessionId);
    await waitFor(() => toolStarts.includes('owner'), 'the owner call to start');
    ageSession(node, sessionId, 30 * MINUTE_MS);
    const aged = internalsOf(node).sessions.get(sessionId)!.lastActivity;

    expect((await post(node, call(7, 'intruder'), sessionId)).status).toBe(400);
    expect(internalsOf(node).sessions.get(sessionId)!.lastActivity).toBe(aged);
    gates.get('owner')!.open();
    await owner;
  });

  test('a different id on the same session is accepted and both are answered', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    gates.set('owner', gate());
    const owner = post(node, call(7, 'owner'), sessionId);
    await waitFor(() => toolStarts.includes('owner'), 'the owner call to start');

    const other = await post(node, call(8, 'other'), sessionId);
    expect(other.status).toBe(200);
    expect(other.messages[0]).toMatchObject({ id: 8 });
    expect(resultText(other)).toBe('other');
    gates.get('owner')!.open();
    expect(resultText(await owner)).toBe('owner');
  });

  test('an id is accepted again once its request completed', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    expect(resultText(await post(node, call(7, 'first'), sessionId))).toBe('first');
    // The server frees the id when the first response has ended; a client that reuses an id does so after reading it.
    await sleep(50);
    const again = await post(node, call(7, 'second'), sessionId);
    expect(again.status).toBe(200);
    expect(resultText(again)).toBe('second');
  });

  test('a string id and a number id of the same digits are different ids', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    gates.set('owner', gate());
    const owner = post(node, call(7, 'owner'), sessionId);
    await waitFor(() => toolStarts.includes('owner'), 'the owner call to start');
    expect(resultText(await post(node, call('7', 'text-id'), sessionId))).toBe('text-id');
    gates.get('owner')!.open();
    await owner;
  });

  test('the same id on another session is accepted', async () => {
    const node = await startNode();
    const sessionA = await openSession(node);
    const sessionB = await openSession(node);
    gates.set('owner', gate());
    const owner = post(node, call(7, 'owner'), sessionA);
    await waitFor(() => toolStarts.includes('owner'), 'the owner call to start');
    expect(resultText(await post(node, call(7, 'elsewhere'), sessionB))).toBe('elsewhere');
    gates.get('owner')!.open();
    await owner;
  });

  test('an id repeated inside one batch refuses the batch and runs neither request', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    const reply = await post(node, [call(9, 'one'), call(9, 'two')], sessionId);
    expect(reply.status).toBe(400);
    expect(reply.messages[0]).toMatchObject({ id: null, error: { code: -32600 } });
    expect(toolStarts).toEqual([]);
  });

  test('a batch of distinct ids is accepted', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    const reply = await post(node, [call(11, 'one'), call(12, 'two')], sessionId);
    expect(reply.status).toBe(200);
    expect(reply.messages.map(message => message.id).sort()).toEqual([11, 12]);
  });

  test('a notification sent while a request is in flight is accepted', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    gates.set('owner', gate());
    const owner = post(node, call(7, 'owner'), sessionId);
    await waitFor(() => toolStarts.includes('owner'), 'the owner call to start');
    const notification = await post(node, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId);
    expect(notification.status).toBe(202);
    gates.get('owner')!.open();
    await owner;
  });

  /** Start `call(id, label)` on its own connection, wait for the tool to start, drop the connection, and return. */
  async function startAndDrop(node: TestServer, sessionId: string, id: number, label: string): Promise<void> {
    gates.set(label, gate());
    const controller = new AbortController();
    const owner = fetch(node.baseUrl, requestInit(call(id, label), sessionId, controller.signal)).catch(() => undefined);
    await waitFor(() => toolStarts.includes(label), `the ${label} call to start`);
    controller.abort();
    await owner;
    // The server ends the dropped POST's response a few milliseconds later; the id must stay held through and after that.
    await sleep(100);
  }

  test('an id whose connection dropped stays held: a reuse is refused and never gets the owner result', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    await startAndDrop(node, sessionId, 7, 'owner');

    // The owner's tool call is still running, and the SDK still routes id 7 to a stream: a reuse that was accepted would be
    // given the owner's result under its own id, and its own result would be dropped (the review finding CR-001). Both tool
    // calls are gated so that the owner finishes while the reuse, if the server let it run, is still in flight.
    gates.set('retry', gate());
    const retryReply = post(node, call(7, 'retry'), sessionId);
    await sleep(150);
    gates.get('owner')!.open();
    await sleep(50);
    gates.get('retry')!.open();

    const retry = await retryReply;
    expect(retry.status).toBe(400);
    expect(retry.messages[0]).toMatchObject({ id: null, error: { code: -32600 } });
    expect(retry.text).not.toContain('owner');
    expect(toolStarts).toEqual(['owner']);
  });

  test('the owner finishing does not release the id of a dropped connection; the session ending does', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    await startAndDrop(node, sessionId, 7, 'owner');
    gates.get('owner')!.open();
    await sleep(100);
    // The SDK answered nothing (the stream was gone), so no response ended: the id stays held for the rest of the session.
    expect((await post(node, call(7, 'again'), sessionId)).status).toBe(400);
    expect((await post(node, call(8, 'new-id'), sessionId)).status).toBe(200);

    expect(await remove(node, sessionId)).toBe(200);
    const next = await openSession(node);
    expect(resultText(await post(node, call(7, 'fresh-session'), next))).toBe('fresh-session');
  });

  test('a cancelled request keeps its id until its connection ends: a reuse gets 400, not the owner result', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    gates.set('owner', gate());
    const controller = new AbortController();
    const owner = fetch(node.baseUrl, requestInit(call(7, 'owner'), sessionId, controller.signal)).catch(() => undefined);
    await waitFor(() => toolStarts.includes('owner'), 'the owner call to start');
    const cancel = await post(node, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7 } }, sessionId);
    expect(cancel.status).toBe(202);

    expect((await post(node, call(7, 'reuse'), sessionId)).status).toBe(400);
    expect(toolStarts).toEqual(['owner']);
    gates.get('owner')!.open();
    await sleep(50);
    controller.abort();
    await owner;
  });
});

describe('the bounds on the ids a session holds (review CR-005)', () => {
  const heldBy = (node: TestServer, sessionId: string): Set<string | number> => internalsOf(node).sessions.get(sessionId)!.inFlight;

  test('an id over the length bound is refused with a JSON-RPC 400, runs nothing and holds nothing', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    const reply = await post(node, call('z'.repeat(MAX_REQUEST_ID_LENGTH + 1), 'never'), sessionId);
    expect(reply.status).toBe(400);
    expect(reply.messages[0]).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32600 } });
    expect(reply.messages[0].error!.message).toBe('Invalid Request: a request id is too long (at most 128 characters)');
    expect(reply.text).not.toContain('zzzz');
    expect(toolStarts).toEqual([]);
    expect(heldBy(node, sessionId).size).toBe(0);
  });

  test('a one-million-character id is refused and neither held nor logged', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    const reply = await post(node, call('q'.repeat(1_000_000), 'never'), sessionId);
    expect(reply.status).toBe(400);
    expect(heldBy(node, sessionId).size).toBe(0);
    expect(loggerCalls.every(entry => entry.serialized.length < 5000)).toBe(true);
    expect(anyCallCarries('qqqqqqqq')).toBe(false);
  });

  test('an id of exactly the longest allowed length works', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    const id = 'l'.repeat(MAX_REQUEST_ID_LENGTH);
    const reply = await post(node, call(id, 'long-but-allowed'), sessionId);
    expect(reply.status).toBe(200);
    expect(reply.messages[0]).toMatchObject({ id });
    expect(resultText(reply)).toBe('long-but-allowed');
  });

  test('the request past the held-ids cap is refused with 429, holds nothing, and what is held keeps working', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    // Ids that dropped connections left behind: filled directly, because 1024 dropped calls would only repeat the same step.
    const held = heldBy(node, sessionId);
    for (let index = 0; index < MAX_HELD_REQUEST_IDS - 1; index += 1) held.add(`dropped-${index}`);

    expect(resultText(await post(node, call('the-last-one', 'fits'), sessionId))).toBe('fits');
    await waitFor(() => held.size === MAX_HELD_REQUEST_IDS - 1, 'the finished request to release its id');

    // One more dropped id takes the session to the cap; every new id after it is refused.
    held.add('dropped-last');
    const refused = await post(node, call('one-too-many', 'never'), sessionId);
    expect(refused.status).toBe(429);
    expect(refused.messages[0]).toMatchObject({ jsonrpc: '2.0', id: null, error: { code: -32000 } });
    expect(refused.messages[0].error!.message).toBe(
      'This session holds 1024 request ids (those of requests that are running or were dropped or cancelled) and cannot take another: end the session and open a new one'
    );
    expect(callsAt(REQUEST_ID_REFUSED_LOG_MESSAGE)[0].data).toMatchObject({ reason: 'too-many-ids' });
    expect(toolStarts).toEqual(['fits']);
    expect(held.size).toBe(MAX_HELD_REQUEST_IDS);
    expect(held.has('one-too-many')).toBe(false);

    // A duplicate of a held id is still a duplicate, and notifications are not requests.
    expect((await post(node, call('dropped-3', 'never'), sessionId)).status).toBe(400);
    expect((await post(node, { jsonrpc: '2.0', method: 'notifications/initialized' }, sessionId)).status).toBe(202);
  });

  test('dropped ids are held in the session and released when it ends', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    gates.set('owner', gate());
    const controller = new AbortController();
    const owner = fetch(node.baseUrl, requestInit(call('dropped', 'owner'), sessionId, controller.signal)).catch(() => undefined);
    await waitFor(() => toolStarts.includes('owner'), 'the owner call to start');
    controller.abort();
    await owner;
    await sleep(100);
    expect([...heldBy(node, sessionId)]).toEqual(['dropped']);

    expect(await remove(node, sessionId)).toBe(200);
    expect(internalsOf(node).sessions.has(sessionId)).toBe(false);
    const next = await openSession(node);
    expect(resultText(await post(node, call('dropped', 'again'), next))).toBe('again');
  });

  test('a refused request logs the reason and the session reference, never the id', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    await post(node, call('w'.repeat(MAX_REQUEST_ID_LENGTH + 50), 'never'), sessionId);
    const refusals = callsAt(REQUEST_ID_REFUSED_LOG_MESSAGE);
    expect(refusals).toHaveLength(1);
    expect(refusals[0].level).toBe('warn');
    expect(refusals[0].data).toMatchObject({ sessionRef: shortSessionRef(sessionId), reason: 'id-too-long' });
    expect(anyCallCarries('wwwwwwww')).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// D3: the cap
// ---------------------------------------------------------------------------------------------------------------------

describe('the cap on held sessions', () => {
  test('the session past the cap is refused with 503, and the sessions held keep working', async () => {
    const node = await startNode({ maxSessions: 3 });
    const held = [await openSession(node), await openSession(node), await openSession(node)];

    const refused = await initializeOnly(node);
    expect(refused.status).toBe(503);
    expect(refused.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(refused.headers.get('mcp-session-id')).toBeNull();
    expect(refused.messages[0]).toMatchObject({ jsonrpc: '2.0', error: { code: -32000 } });
    expect(refused.messages[0].error!.message).toBe('Server busy: this server already holds its limit of 3 MCP sessions. Retry later.');
    expect(internalsOf(node).sessions.size).toBe(3);

    for (const [index, sessionId] of held.entries()) {
      expect(resultText(await post(node, call(20 + index, 'still-works'), sessionId))).toBe('still-works');
    }
  });

  test('a refusal builds no server and is logged with the held count, the cap and no session id', async () => {
    const node = await startNode({ maxSessions: 1 });
    const sessionId = await openSession(node);
    const build = vi.spyOn(internalsOf(node), 'createSessionServer');

    expect((await initializeOnly(node)).status).toBe(503);
    expect(build).not.toHaveBeenCalled();
    const refusals = callsAt(SESSION_LIMIT_LOG_MESSAGE);
    expect(refusals).toHaveLength(1);
    expect(refusals[0].data).toMatchObject({ heldSessions: 1, maxSessions: 1 });
    expect(anyCallCarries(sessionId)).toBe(false);
  });

  test('refusals are logged at most once a minute, with a count of those not logged', async () => {
    const node = await startNode({ maxSessions: 1 });
    await openSession(node);
    for (let attempt = 0; attempt < 4; attempt += 1) expect((await initializeOnly(node)).status).toBe(503);
    const lines = (): LoggerCall[] => callsAt(SESSION_LIMIT_LOG_MESSAGE);
    expect(lines()).toHaveLength(1);

    const realNow = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(realNow + 2 * MINUTE_MS);
    try {
      expect((await initializeOnly(node)).status).toBe(503);
    } finally {
      clock.mockRestore();
    }
    expect(lines()).toHaveLength(2);
    expect(lines()[1].data).toMatchObject({ refusedSinceLastLog: 4 });
  });

  test('a DELETE frees a slot', async () => {
    const node = await startNode({ maxSessions: 2 });
    const first = await openSession(node);
    await openSession(node);
    expect((await initializeOnly(node)).status).toBe(503);

    expect(await remove(node, first)).toBe(200);
    await waitFor(() => internalsOf(node).sessions.size === 1, 'the session to be dropped');
    expect((await initializeOnly(node)).status).toBe(200);
  });

  test('a reaped session frees a slot', async () => {
    const node = await startNode({ maxSessions: 1 });
    const sessionId = await openSession(node);
    await post(node, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sessionId);
    expect((await initializeOnly(node)).status).toBe(503);

    ageSession(node, sessionId, 61 * MINUTE_MS);
    internalsOf(node).reapStaleSessions();
    await waitFor(() => internalsOf(node).sessions.size === 0, 'the session to be reaped');
    expect((await initializeOnly(node)).status).toBe(200);
  });

  test('concurrent initializations do not pass the cap', async () => {
    const node = await startNode({ maxSessions: 2 });
    await openSession(node);
    // A slow build keeps every initialization in progress while the others arrive, so only the count of those in progress
    // can hold the cap: none has stored its session yet.
    const internals = internalsOf(node);
    const realBuild = internals.createSessionServer.bind(internals);
    vi.spyOn(internals, 'createSessionServer').mockImplementation(async session => {
      await sleep(150);
      return realBuild(session);
    });
    const replies = await Promise.all([initializeOnly(node), initializeOnly(node), initializeOnly(node), initializeOnly(node)]);
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 503, 503, 503]);
    expect(internalsOf(node).sessions.size).toBe(2);
  });

  test('a failed initialization releases its slot, so the cap does not leak', async () => {
    const node = await startNode({ maxSessions: 1 });
    const build = vi.spyOn(internalsOf(node), 'createSessionServer').mockRejectedValueOnce(new Error('build failed'));
    expect((await initializeOnly(node)).status).toBe(500);
    build.mockRestore();
    expect((await initializeOnly(node)).status).toBe(200);
  });

  test('the default cap does not refuse ordinary use', async () => {
    const node = await startNode();
    const replies = await Promise.all(Array.from({ length: 40 }, () => initializeOnly(node)));
    expect(replies.every(reply => reply.status === 200)).toBe(true);
    expect(internalsOf(node).sessions.size).toBe(40);
  });

  test('MCP_MAX_SESSIONS sets the cap when the config does not', async () => {
    process.env.MCP_MAX_SESSIONS = '2';
    const node = await startNode();
    await openSession(node);
    await openSession(node);
    expect((await initializeOnly(node)).status).toBe(503);
    expect(loggerCalls.some(entry => entry.message === MAX_SESSIONS_INVALID_LOG_MESSAGE)).toBe(false);
  });

  test.each(['0', '-5', 'abc', '10k'])('MCP_MAX_SESSIONS=%j keeps the default and warns once at startup', async value => {
    process.env.MCP_MAX_SESSIONS = value;
    const node = await startNode();
    const warnings = loggerCalls.filter(entry => entry.message === MAX_SESSIONS_INVALID_LOG_MESSAGE);
    expect(warnings).toHaveLength(1);
    expect(warnings[0].serialized).toContain('10000');
    expect((await initializeOnly(node)).status).toBe(200);
  });

  test.each([undefined, ''])('MCP_MAX_SESSIONS=%j keeps the default without a warning', async value => {
    if (value !== undefined) process.env.MCP_MAX_SESSIONS = value;
    await startNode();
    expect(loggerCalls.some(entry => entry.message === MAX_SESSIONS_INVALID_LOG_MESSAGE)).toBe(false);
  });

  test('the stateless fallback holds no session, so it is never refused by the cap', async () => {
    const node = await startNode({ maxSessions: 1, statelessFallback: true });
    await openSession(node);
    const foreign = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
    const reply = await post(node, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, foreign);
    expect(reply.status).toBe(200);
    expect(internalsOf(node).sessions.size).toBe(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// D4: reaping
// ---------------------------------------------------------------------------------------------------------------------

describe('reaping of idle sessions', () => {
  test('a session that only initialized is reaped after 6 minutes of silence', async () => {
    const node = await startNode();
    const sessionId = await bareSession(node);
    ageSession(node, sessionId, 6 * MINUTE_MS);
    internalsOf(node).reapStaleSessions();

    await waitFor(() => internalsOf(node).sessions.size === 0, 'the session to be reaped');
    const reply = await post(node, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sessionId);
    expect(reply.status).toBe(404);
    expect(callsAt('Reaping inactive session')[0].data).toMatchObject({ heldSessions: 0 });
  });

  test('a session that only initialized is kept for 4 minutes', async () => {
    const node = await startNode();
    const sessionId = await bareSession(node);
    ageSession(node, sessionId, 4 * MINUTE_MS);
    internalsOf(node).reapStaleSessions();
    expect(internalsOf(node).sessions.has(sessionId)).toBe(true);
  });

  test('a session that sent notifications/initialized keeps the hour', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    ageSession(node, sessionId, 6 * MINUTE_MS);
    internalsOf(node).reapStaleSessions();
    expect(internalsOf(node).sessions.has(sessionId)).toBe(true);
  });

  test('a session that made a call keeps the hour and is reaped after it', async () => {
    const node = await startNode();
    const sessionId = await openSession(node);
    expect(resultText(await post(node, call(3, 'used'), sessionId))).toBe('used');
    ageSession(node, sessionId, 59 * MINUTE_MS);
    internalsOf(node).reapStaleSessions();
    expect(internalsOf(node).sessions.has(sessionId)).toBe(true);

    ageSession(node, sessionId, 61 * MINUTE_MS);
    internalsOf(node).reapStaleSessions();
    expect(internalsOf(node).sessions.has(sessionId)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// GitHub #468: an `initialize` that fails in `connect` or in its first `handleRequest`
// ---------------------------------------------------------------------------------------------------------------------

describe('an initialize that fails after its server and transport were built (#468)', () => {
  const CANARY = 'initialize-failure-canary-5521';
  const INTERNAL_ERROR_MESSAGE = 'MCP internal server error';

  interface BuiltSession {
    server: McpServer;
    transport: StreamableHTTPServerTransport;
  }

  /** Counts every `close()` per instance (the real close still runs), and lets a test make the server's or transport's close throw. */
  function watchCloses(): { servers: Map<object, number>; transports: Map<object, number>; failServerClose(): void; failTransportClose(): void } {
    const servers = new Map<object, number>();
    const transports = new Map<object, number>();
    let serverCloseError: Error | undefined;
    let transportCloseError: Error | undefined;
    const realServerClose = McpServer.prototype.close;
    const realTransportClose = StreamableHTTPServerTransport.prototype.close;
    spies.push(
      vi.spyOn(McpServer.prototype, 'close').mockImplementation(async function (this: McpServer) {
        servers.set(this, (servers.get(this) ?? 0) + 1);
        await realServerClose.call(this);
        if (serverCloseError) throw serverCloseError;
      }),
      vi.spyOn(StreamableHTTPServerTransport.prototype, 'close').mockImplementation(async function (this: StreamableHTTPServerTransport) {
        transports.set(this, (transports.get(this) ?? 0) + 1);
        await realTransportClose.call(this);
        if (transportCloseError) throw transportCloseError;
      })
    );
    return {
      servers,
      transports,
      failServerClose: () => (serverCloseError = new Error(`server close ${CANARY}`)),
      failTransportClose: () => (transportCloseError = new Error(`transport close ${CANARY}`)),
    };
  }

  /** The server and transport the node built for its `initialize` calls, in order. */
  function watchBuilds(node: TestServer): BuiltSession[] {
    const built: BuiltSession[] = [];
    const real = internalsOf(node).createSessionServer.bind(node.server);
    spies.push(
      vi.spyOn(internalsOf(node), 'createSessionServer').mockImplementation(async (session: object) => {
        // The handler fills `server` and `transport` on the session object once the build returns.
        built.push(session as BuiltSession);
        return real(session);
      })
    );
    return built;
  }

  interface PrivateWebTransport {
    sessionId?: string;
    _onsessioninitialized?: (sid: string) => unknown;
  }
  const privateWebTransportOf = (transport: StreamableHTTPServerTransport): PrivateWebTransport | undefined =>
    (transport as unknown as { _webStandardTransport?: PrivateWebTransport })._webStandardTransport;
  const installedSdkVersion = (): string => {
    try {
      return (JSON.parse(readFileSync(join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/package.json'), 'utf8')) as { version: string }).version;
    } catch {
      return '(version unreadable)';
    }
  };

  /** `connect` rejects before it attaches the transport, so only the handler can close the transport. */
  const failConnectOnce = (): void => {
    spies.push(vi.spyOn(McpServer.prototype, 'connect').mockRejectedValueOnce(new Error(`connect ${CANARY}`)));
  };

  /**
   * The first `handleRequest` registers the session the way the SDK's transport does (it sets the session id, then awaits
   * `onsessioninitialized`: webStandardStreamableHttp.js, handlePostRequest) and then throws before anything is written.
   * It reaches the transport's private options on purpose: no public seam runs `onsessioninitialized` without answering
   * (the SDK turns every throw inside `handlePostRequest` into a 400 reply, so a throw cannot be made to reach the handler
   * from the public side). Because a private can move in an SDK upgrade, the seam fails loudly: the helper asserts the private
   * callback exists, naming the SDK version, and the returned `expectRegisteredBeforeThrow` asserts the session was in the map
   * when the throw happened, so a test that uses it cannot pass without exercising the "after onsessioninitialized" path.
   * With `register: false` the session id is set but never registered (an id held by another live session, CR-002).
   */
  const failHandleRequestAfterRegistering = (node: TestServer, options: { sessionId?: string; register?: boolean } = {}): { expectRegisteredBeforeThrow(): void } => {
    const { sessionId = randomUUID(), register = true } = options;
    // A transport built with a callback keeps it in the private field, so a missing field means the SDK moved it.
    const probe = privateWebTransportOf(new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID(), onsessioninitialized: () => undefined }));
    expect(
      typeof probe?._onsessioninitialized,
      `the test seam is broken: @modelcontextprotocol/sdk ${installedSdkVersion()} no longer has _webStandardTransport._onsessioninitialized`
    ).toBe('function');
    let registeredBeforeThrow: boolean | undefined;
    spies.push(
      vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockImplementationOnce(async function (this: StreamableHTTPServerTransport) {
        const inner = privateWebTransportOf(this)!;
        inner.sessionId = sessionId;
        if (register) {
          await inner._onsessioninitialized!(sessionId);
          registeredBeforeThrow = internalsOf(node).sessions.has(sessionId);
        }
        throw new Error(`handleRequest ${CANARY}`);
      })
    );
    return {
      expectRegisteredBeforeThrow: () => expect(registeredBeforeThrow, 'the session was not in the map when handleRequest threw').toBe(true),
    };
  };

  const expectFixedInternalError = (reply: Reply): void => {
    expect(reply.status).toBe(500);
    expect(reply.text).toContain(INTERNAL_ERROR_MESSAGE);
    expect(reply.text).not.toContain(CANARY);
  };

  test('connect throws: server and transport are closed once, no session is left, the slot is free, the answer is the fixed 500', async () => {
    const node = await startNode({ maxSessions: 1 });
    const closes = watchCloses();
    const built = watchBuilds(node);
    failConnectOnce();

    const reply = await initializeOnly(node);
    expectFixedInternalError(reply);
    expect(reply.headers.get('mcp-session-id')).toBeNull();

    expect(built).toHaveLength(1);
    expect(closes.servers.get(built[0].server)).toBe(1);
    expect(closes.transports.get(built[0].transport)).toBe(1);
    expect(internalsOf(node).sessions.size).toBe(0);
    // With a cap of 1, the next initialize can only succeed if the failed one gave its slot back.
    expect((await initializeOnly(node)).status).toBe(200);
  });

  test('the first handleRequest throws after onsessioninitialized: the session is removed and closed, the slot is free, the answer is the fixed 500', async () => {
    const node = await startNode({ maxSessions: 1 });
    const closes = watchCloses();
    const built = watchBuilds(node);
    const seam = failHandleRequestAfterRegistering(node);

    expectFixedInternalError(await initializeOnly(node));

    seam.expectRegisteredBeforeThrow();
    expect(built).toHaveLength(1);
    expect(closes.servers.get(built[0].server)).toBe(1);
    // The server closes the transport it is attached to, so the handler does not close it a second time.
    expect(closes.transports.get(built[0].transport)).toBe(1);
    expect(internalsOf(node).sessions.size).toBe(0);
    expect((await initializeOnly(node)).status).toBe(200);
  });

  test('a registered session is gone from the map before the answer, and a client that learnt its id gets 404', async () => {
    const node = await startNode();
    const seam = failHandleRequestAfterRegistering(node);
    const built = watchBuilds(node);

    expectFixedInternalError(await initializeOnly(node));
    seam.expectRegisteredBeforeThrow();
    const sessionId = built[0].transport.sessionId!;
    expect(internalsOf(node).sessions.has(sessionId)).toBe(false);
    expect((await post(node, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, sessionId)).status).toBe(404);
  });

  test('a real first handleRequest that fails after answering still leaves no session behind', async () => {
    const node = await startNode({ maxSessions: 1 });
    const realHandle = StreamableHTTPServerTransport.prototype.handleRequest;
    spies.push(
      vi.spyOn(StreamableHTTPServerTransport.prototype, 'handleRequest').mockImplementationOnce(async function (this: StreamableHTTPServerTransport, ...args) {
        await realHandle.apply(this, args);
        throw new Error(`late ${CANARY}`);
      })
    );

    // The answer was written before the throw, so the client sees the initialize reply; the server must not keep what the failure left.
    expect((await initializeOnly(node)).status).toBe(200);
    await waitFor(() => internalsOf(node).sessions.size === 0, 'the failed initialize to drop its session');
    expect((await initializeOnly(node)).status).toBe(200);
  });

  test.each([
    ['the server', 'failServerClose'],
    ['the transport', 'failTransportClose'],
  ] as const)('%s failing to close does not replace the original 500 and does not skip the other close', async (_which, fail) => {
    const node = await startNode({ maxSessions: 1 });
    const closes = watchCloses();
    const built = watchBuilds(node);
    failConnectOnce();
    closes[fail]();

    expectFixedInternalError(await initializeOnly(node));

    expect(closes.servers.get(built[0].server)).toBe(1);
    expect(closes.transports.get(built[0].transport)).toBe(1);
    expect(internalsOf(node).sessions.size).toBe(0);
    expect(callsAt('Error handling MCP HTTP request')).toHaveLength(1);
    expect((await initializeOnly(node)).status).toBe(200);
  });

  test('the close failure is logged, not thrown, and the cleanup logs no session id', async () => {
    const node = await startNode();
    const closes = watchCloses();
    const seam = failHandleRequestAfterRegistering(node);
    const built = watchBuilds(node);
    closes.failServerClose();

    expectFixedInternalError(await initializeOnly(node));
    seam.expectRegisteredBeforeThrow();

    expect(loggerCalls.some(entry => entry.level === 'error' && entry.serialized.includes(`server close ${CANARY}`))).toBe(true);
    expect(anyCallCarries(built[0].transport.sessionId!)).toBe(false);
  });

  test('closing a failed initialize does not remove another live session that has the same id (CR-002)', async () => {
    const node = await startNode();
    const liveId = await openSession(node);
    // Only a collision of two random ids can do this; the ownership check is what makes the cleanup safe when it happens.
    failHandleRequestAfterRegistering(node, { sessionId: liveId, register: false });

    expectFixedInternalError(await initializeOnly(node));

    expect(internalsOf(node).sessions.has(liveId)).toBe(true);
    expect(resultText(await post(node, call(9, 'live-survives'), liveId))).toBe('live-survives');
  });

  test('a getter that throws while the cleanup looks at the server does not skip the closes or replace the 500 (CR-004)', async () => {
    const node = await startNode({ maxSessions: 1 });
    const closes = watchCloses();
    const built = watchBuilds(node);
    spies.push(
      vi.spyOn(McpServer.prototype, 'connect').mockImplementationOnce(async function (this: McpServer) {
        Object.defineProperty(this.server, 'transport', {
          get: () => {
            throw new Error(`transport getter ${CANARY}`);
          },
        });
        throw new Error(`connect ${CANARY}`);
      })
    );

    expectFixedInternalError(await initializeOnly(node));

    expect(closes.servers.get(built[0].server)).toBe(1);
    expect(closes.transports.get(built[0].transport)).toBe(1);
    expect((await initializeOnly(node)).status).toBe(200);
  });

  test('a successful initialize is not closed and keeps its session', async () => {
    const node = await startNode();
    const closes = watchCloses();
    const built = watchBuilds(node);

    const sessionId = await openSession(node);
    expect(built).toHaveLength(1);
    expect(closes.servers.size).toBe(0);
    expect(closes.transports.size).toBe(0);
    expect(internalsOf(node).sessions.has(sessionId)).toBe(true);
    expect(resultText(await post(node, call(5, 'still-open'), sessionId))).toBe('still-open');
  });

  test('a refusal at the cap builds nothing, closes nothing, and leaves the held session open', async () => {
    const node = await startNode({ maxSessions: 1 });
    const sessionId = await openSession(node);
    const closes = watchCloses();
    const built = watchBuilds(node);

    expect((await initializeOnly(node)).status).toBe(503);
    expect(built).toHaveLength(0);
    expect(closes.servers.size).toBe(0);
    expect(closes.transports.size).toBe(0);
    expect(internalsOf(node).sessions.has(sessionId)).toBe(true);
  });
});
