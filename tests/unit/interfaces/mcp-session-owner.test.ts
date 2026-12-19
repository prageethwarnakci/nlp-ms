/**
 * An MCP session belongs to the caller that initialized it (OpenSpec change add-per-caller-authentication, design D8;
 * capabilities mcp-session-handling and server-horizontal-scaling; GitHub #436).
 *
 * Real MCPServer instances on loopback ports in per-caller mode. `holder` keeps its sessions; `replica` runs with the
 * stateless fallback and the same DISPATCH_TOKEN_SECRET, as a second pod of one release does.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { startTestServer, type TestServer } from './_helpers/http-test-server';
import { MCP_TOOL_ACCESS } from '../../../src/interfaces/authorization';
import { SESSION_REFUSED_LOG_MESSAGE, sessionSigningKey, signSessionId } from '../../../src/interfaces/mcp-session-id';
import { shortSessionRef } from '../../../src/interfaces/mcp-session-limits';
import { ConsoleLogger } from '../../../src/core/error-handling';

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
delete process.env.MCP_STATELESS_FALLBACK;
delete process.env.DISPATCH_TOKEN_SECRET;
mkdirSync('./tmp', { recursive: true });
const dir = mkdtempSync('./tmp/mcp-session-owner-');
process.env.NLP_MS_SESSION_DIR = dir;

const SECRET = 'dispatch-secret-of-the-session-owner-test';
const KEY = sessionSigningKey(SECRET);
const SHARED = 'shared-token-of-the-session-owner-test';
const ALICE = 'alice-token-of-the-session-owner-test';
const ALICE_ROTATED = 'alice-second-token-of-the-session-owner-test';
const BOB = 'bob-token-of-the-session-owner-test';

function callersFile(name: string, aliceToken: string): string {
  const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
  const path = join(dir, name);
  const callers = [
    { id: 'alice', tokenSha256: [sha256(aliceToken)] },
    { id: 'bob', tokenSha256: [sha256(BOB)] },
  ];
  writeFileSync(path, JSON.stringify({ callers }));
  return path;
}

const CALLERS = callersFile('callers.json', ALICE);
const CALLERS_AFTER_ROTATION = callersFile('rotated.json', ALICE_ROTATED);
const SIGNED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.[A-Za-z0-9_-]{43}$/;
const UUID_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface NodeOptions {
  /** The callers file; `null` for single-token mode. */
  callers?: string | null;
  secret?: string;
  fallback?: boolean;
  authDisabled?: boolean;
}

/** The variables a server reads while it is built are set for the build only. */
async function node({ callers = CALLERS, secret = SECRET, fallback = false, authDisabled = false }: NodeOptions = {}): Promise<TestServer> {
  if (callers) process.env.NLP_MS_CALLERS_FILE = callers;
  if (secret) process.env.DISPATCH_TOKEN_SECRET = secret;
  try {
    const auth = authDisabled ? { disabled: 'true' } : { token: SHARED };
    return await startTestServer({ statelessFallback: fallback }, auth);
  } finally {
    delete process.env.NLP_MS_CALLERS_FILE;
    delete process.env.DISPATCH_TOKEN_SECRET;
  }
}

interface Answer {
  status: number;
  sessionId: string | null;
  text: string;
}

async function send(target: TestServer, token: string, method: string, sessionId?: string, message?: Record<string, unknown>): Promise<Answer> {
  const response = await fetch(target.baseUrl, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: method === 'GET' ? 'text/event-stream' : 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'mcp-protocol-version': '2025-06-18',
      ...(sessionId !== undefined && { 'mcp-session-id': sessionId }),
    },
    ...(message && { body: JSON.stringify({ jsonrpc: '2.0', ...message }) }),
    signal: AbortSignal.timeout(15_000),
  });
  const answered = { status: response.status, sessionId: response.headers.get('mcp-session-id') };
  // A served GET is an event stream that stays open: its status is the answer.
  if (method === 'GET' && response.status === 200) {
    await response.body?.cancel();
    return { ...answered, text: '' };
  }
  return { ...answered, text: await response.text() };
}

const listTools = { id: 'list', method: 'tools/list' };
const cancel = (requestId: number) => ({ method: 'notifications/cancelled', params: { requestId } });
const gateCall = (id: number, label: string) => ({ id, method: 'tools/call', params: { name: 'gate', arguments: { label } } });

const initialize = (target: TestServer, token: string): Promise<Answer> =>
  send(target, token, 'POST', undefined, {
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'session-owner-test', version: '1.0.0' } },
  });

async function open(target: TestServer, token: string): Promise<string> {
  const { status, sessionId } = await initialize(target, token);
  expect(status).toBe(200);
  expect((await send(target, token, 'POST', sessionId!, { method: 'notifications/initialized' })).status).toBe(202);
  return sessionId!;
}

/** What the `gate` tool started, and what lets each call finish. A call whose label starts with `hold` waits. */
const started: string[] = [];
const releases: Array<() => void> = [];

interface HeldSession {
  used: boolean;
  lastActivity: number;
  inFlight: Set<string | number>;
  transport: { handleRequest: (...args: unknown[]) => Promise<void> };
}

const heldSession = (target: TestServer, sessionId: string): HeldSession =>
  (target.server as unknown as { sessions: Map<string, HeldSession> }).sessions.get(sessionId)!;

let holder: TestServer;
let replica: TestServer;

beforeAll(async () => {
  const { MCPServer } = await import('../../../src/interfaces/mcp');
  const prototype = MCPServer.prototype as unknown as { getToolDefs(): unknown[] };
  const realGetToolDefs = prototype.getToolDefs;
  vi.spyOn(prototype, 'getToolDefs').mockImplementation(function (this: unknown) {
    return [
      ...realGetToolDefs.call(this),
      {
        name: 'gate',
        description: 'Unit-test tool: records its start and waits when asked to.',
        schema: { label: z.string() },
        handler: async ({ label }: { label: string }) => {
          started.push(label);
          if (label.startsWith('hold')) await new Promise<void>((resolve) => releases.push(resolve));
          return { content: [{ type: 'text' as const, text: `ran ${label}` }] };
        },
      },
    ];
  });
  // In per-caller mode a tool with no entry is refused.
  (MCP_TOOL_ACCESS as Record<string, unknown>).gate = 'any';

  holder = await node();
  replica = await node({ fallback: true });
});

afterEach(() => {
  releases.splice(0).forEach((release) => release());
});

afterAll(async () => {
  await holder?.server.stop();
  await replica?.server.stop();
  delete (MCP_TOOL_ACCESS as Record<string, unknown>).gate;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** What another caller may try on a session id, and how an id the process does not hold is answered without the fallback. */
const ATTEMPTS = [
  { what: 'a request', method: 'POST', message: listTools, status: 404 },
  { what: 'a cancellation', method: 'POST', message: cancel(7), status: 404 },
  { what: 'a DELETE', method: 'DELETE', message: undefined, status: 404 },
  { what: 'a GET', method: 'GET', message: undefined, status: 405 },
  { what: 'another method', method: 'PUT', message: listTools, status: 404 },
];

describe('a held session', () => {
  test('has an id signed for its caller', async () => {
    const sessionId = await open(holder, ALICE);
    expect(sessionId).toMatch(SIGNED_ID);
    expect(sessionId).toBe(signSessionId(KEY, 'alice', sessionId.split('.')[0]));
  });

  test.each(ATTEMPTS)('answers $what from another caller as an id it does not hold, and still serves its owner', async ({ method, message, status }) => {
    const sessionId = await open(holder, ALICE);

    for (const token of [BOB, SHARED]) {
      const answer = await send(holder, token, method, sessionId, message);
      expect(answer.status).toBe(status);
      if (status === 404) expect(JSON.parse(answer.text)).toMatchObject({ error: { code: 'SESSION_NOT_FOUND' } });
    }

    expect((await send(holder, ALICE, 'POST', sessionId, listTools)).status).toBe(200);
  });

  test('binds the shared token too: a named caller cannot act on its session', async () => {
    const sessionId = await open(holder, SHARED);

    expect((await send(holder, ALICE, 'DELETE', sessionId)).status).toBe(404);
    expect((await send(holder, SHARED, 'POST', sessionId, listTools)).status).toBe(200);
  });

  test('a refused caller reaches no transport, claims no request id and is not activity', async () => {
    // Initialized and no more: `used` is still false.
    const sessionId = (await initialize(holder, ALICE)).sessionId!;
    const session = heldSession(holder, sessionId);
    const claimed = vi.spyOn(session.inFlight, 'add');
    const handled = vi.spyOn(session.transport, 'handleRequest');
    const lastActivity = session.lastActivity;
    await new Promise((resolve) => setTimeout(resolve, 5));

    for (const { method, message } of ATTEMPTS) await send(holder, BOB, method, sessionId, message);
    await send(holder, BOB, 'POST', sessionId, gateCall(7, 'never-run'));

    expect(claimed).not.toHaveBeenCalled();
    expect(handled).not.toHaveBeenCalled();
    expect(session).toMatchObject({ used: false, lastActivity });
    expect(started).not.toContain('never-run');
  });

  test("the owner's call in flight is answered on their stream while another caller tries to take it over", async () => {
    const sessionId = await open(holder, ALICE);
    const owners = send(holder, ALICE, 'POST', sessionId, gateCall(7, 'hold-owner'));
    await vi.waitFor(() => expect(started).toContain('hold-owner'));

    expect((await send(holder, BOB, 'POST', sessionId, gateCall(7, 'take-over'))).status).toBe(404);
    expect((await send(holder, BOB, 'POST', sessionId, cancel(7))).status).toBe(404);
    expect((await send(holder, BOB, 'DELETE', sessionId)).status).toBe(404);
    releases.splice(0).forEach((release) => release());

    const answer = await owners;
    expect(answer.status).toBe(200);
    expect(answer.text).toContain('ran hold-owner');
    expect(started).not.toContain('take-over');
  });

  test('logs a refusal with the reference and the caller, never the id', async () => {
    const sessionId = await open(holder, ALICE);
    const logs = (['debug', 'info', 'warn', 'error'] as const).map((level) => vi.spyOn(ConsoleLogger.prototype, level));
    try {
      await send(holder, BOB, 'DELETE', sessionId);

      expect(logs[2]).toHaveBeenCalledWith(SESSION_REFUSED_LOG_MESSAGE, { sessionRef: shortSessionRef(sessionId), caller: 'bob' });
      const logged = JSON.stringify(logs.flatMap((log) => log.mock.calls));
      expect(logged).not.toContain(sessionId.split('.')[0]);
      expect(logged).not.toContain(sessionId.split('.')[1]);
      expect(logged).not.toContain(SECRET);
      expect(logged).not.toContain(KEY.toString('hex'));
    } finally {
      logs.forEach((log) => log.mockRestore());
    }
  });

  test('its owner may end it', async () => {
    const sessionId = await open(holder, ALICE);

    expect((await send(holder, ALICE, 'DELETE', sessionId)).status).toBe(200);
    expect((await send(holder, ALICE, 'POST', sessionId, listTools)).status).toBe(404);
  });
});

describe('a replica that does not hold the session', () => {
  test('serves its owner', async () => {
    const sessionId = await open(holder, ALICE);

    const answer = await send(replica, ALICE, 'POST', sessionId, gateCall(2, 'owner-elsewhere'));

    expect(answer).toMatchObject({ status: 200, sessionId: null });
    expect(answer.text).toContain('ran owner-elsewhere');
  });

  const owned = signSessionId(KEY, 'alice');
  const [uuid, mac] = owned.split('.');

  test.each([
    { what: "another caller's id", token: BOB, sessionId: owned },
    { what: "a named caller's id sent with the shared token", token: SHARED, sessionId: owned },
    { what: 'a uuid with no signature', token: ALICE, sessionId: randomUUID() },
    { what: 'an id signed under another key', token: ALICE, sessionId: signSessionId(sessionSigningKey('other'), 'alice') },
    { what: 'a changed signature', token: ALICE, sessionId: `${uuid}.${mac[0] === 'A' ? 'B' : 'A'}${mac.slice(1)}` },
  ])('answers a POST with $what with 404 and runs nothing', async ({ token, sessionId }) => {
    const label = `refused-${randomUUID()}`;
    const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
    try {
      const answer = await send(replica, token, 'POST', sessionId, gateCall(2, label));

      expect(answer.status).toBe(404);
      expect(JSON.parse(answer.text)).toMatchObject({ error: { code: 'SESSION_NOT_FOUND' } });
      expect(started).not.toContain(label);
      expect(warn).toHaveBeenCalledWith(SESSION_REFUSED_LOG_MESSAGE, expect.objectContaining({ sessionRef: shortSessionRef(sessionId) }));
      expect(JSON.stringify(warn.mock.calls)).not.toContain(sessionId.split('.')[0]);
    } finally {
      warn.mockRestore();
    }
  });

  test.each(['GET', 'DELETE'])('answers %s with 405, for the owner and for another caller', async (method) => {
    const sessionId = await open(holder, ALICE);

    for (const token of [ALICE, BOB]) expect((await send(replica, token, method, sessionId)).status).toBe(405);
    expect((await send(holder, ALICE, 'POST', sessionId, listTools)).status).toBe(200);
  });

  test("keeps serving a caller's ids after their token is replaced", async () => {
    const sessionId = await open(holder, ALICE);
    const after = await node({ callers: CALLERS_AFTER_ROTATION, fallback: true });
    try {
      expect((await send(after, ALICE_ROTATED, 'POST', sessionId, listTools)).status).toBe(200);
      expect((await send(after, ALICE, 'POST', sessionId, listTools)).status).toBe(401);
    } finally {
      await after.server.stop();
    }
  });

  test('refuses an id made before the key changed, and serves a new session', async () => {
    const before = await open(holder, ALICE);
    const rekeyed = await node({ secret: 'the-next-dispatch-secret', fallback: true });
    try {
      expect((await send(rekeyed, ALICE, 'POST', before, listTools)).status).toBe(404);
      const next = await open(rekeyed, ALICE);
      expect((await send(rekeyed, ALICE, 'POST', next, listTools)).status).toBe(200);
    } finally {
      await rekeyed.server.stop();
    }
  });

  test('without the fallback answers an id it does not hold with 404, the owner included', async () => {
    expect((await send(holder, ALICE, 'POST', signSessionId(KEY, 'alice'), listTools)).status).toBe(404);
  });
});

describe('start-up in per-caller mode', () => {
  const build = async (env: Record<string, string>, statelessFallback?: boolean): Promise<void> => {
    const { MCPServer } = await import('../../../src/interfaces/mcp');
    const { NlpMs } = await import('../../../src/core');
    Object.assign(process.env, { NLP_MS_AUTH_TOKEN: SHARED, NLP_MS_CALLERS_FILE: CALLERS, ...env });
    try {
      new MCPServer(new NlpMs(), { name: 'nlp-ms-test', version: '0.0.0-test', description: 'unit-test server', statelessFallback });
    } finally {
      for (const name of ['NLP_MS_AUTH_TOKEN', 'NLP_MS_CALLERS_FILE', ...Object.keys(env)]) delete process.env[name];
    }
  };

  test.each<{ name: string; env: Record<string, string>; fallback?: boolean }>([
    { name: 'the fallback set on the server', env: {}, fallback: true },
    { name: 'MCP_STATELESS_FALLBACK=true', env: { MCP_STATELESS_FALLBACK: 'true' } },
    { name: 'an empty secret', env: { DISPATCH_TOKEN_SECRET: '' }, fallback: true },
  ])('refuses to start with $name and no DISPATCH_TOKEN_SECRET', async ({ env, fallback }) => {
    await expect(build(env, fallback)).rejects.toThrow(/DISPATCH_TOKEN_SECRET/);
  });

  test('needs no secret for one replica: ids are signed with a key of the process', async () => {
    const single = await node({ secret: '' });
    try {
      const sessionId = await open(single, ALICE);
      expect(sessionId).toMatch(SIGNED_ID);
      expect((await send(single, BOB, 'DELETE', sessionId)).status).toBe(404);
      expect((await send(single, ALICE, 'POST', sessionId, listTools)).status).toBe(200);
    } finally {
      await single.server.stop();
    }
  });
});

describe('outside per-caller mode ids are as before', () => {
  test.each([
    { mode: 'single-token mode', authDisabled: false },
    { mode: 'authentication switched off', authDisabled: true },
  ])('in $mode an id is a uuid, and the fallback serves any id with no secret set', async ({ authDisabled }) => {
    const single = await node({ callers: null, secret: '', authDisabled, fallback: true });
    try {
      const sessionId = await open(single, SHARED);
      expect(sessionId).toMatch(UUID_ID);
      expect((await send(single, SHARED, 'POST', sessionId, listTools)).status).toBe(200);
      expect((await send(single, SHARED, 'POST', randomUUID(), listTools)).status).toBe(200);
      expect((await send(single, SHARED, 'DELETE', sessionId)).status).toBe(200);
    } finally {
      await single.server.stop();
    }
  });
});
