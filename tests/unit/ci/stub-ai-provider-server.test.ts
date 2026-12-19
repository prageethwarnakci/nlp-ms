/**
 * Unit tests for the deterministic AI provider stub
 * (OpenSpec change add-ai-provider-stub-for-integration-tests, design D1-D5 and D7; GitHub issue #241).
 *
 * The stub is tests/integration/infrastructure/stub-ai-provider-server.js: an OpenAI-compatible
 * chat-completions server whose answers a test scripts beforehand through an admin API. It runs in
 * the integration cluster, so nothing there can be run on a developer machine; these tests start it
 * in-process on an ephemeral port (and, for the "run directly" contract, as a child process) and
 * pin its behaviour: response shape, script kinds, matching, loud failure for an unscripted
 * request, the recorded calls and the acknowledgement of every admin call.
 *
 * Decisions taken where the spec leaves room (the stub follows these tests):
 *  - a known route with the wrong method answers 405 (an unknown route answers 404);
 *  - a `status` script accepts 400-599, anything else is malformed;
 *  - removing a script that is not registered is not an error (200 and ok:true), so a `finally`
 *    that clears twice cannot hide the real failure of a test;
 *  - the calls kept per script are capped at 50, oldest first, and the newest 50 are kept;
 *  - reading the calls of a script with none recorded answers an empty list.
 *
 * The stub is plain CommonJS and tsconfig.test.json has no allowJs, so a static import would fail
 * with TS7016: it is loaded with createRequire inside each test. Loading in the test (not at the top
 * of the file) means a missing stub fails each test by name instead of failing the whole file.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { createRequire } from 'node:module';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const STUB_PATH = join(__dirname, '../../integration/infrastructure/stub-ai-provider-server.js');

/** The limits createServer() accepts (design D11); every one defaults to the number the spec fixes. */
interface StubOptions {
  maxAdminBodyBytes?: number;
  maxChatBodyBytes?: number;
  maxScripts?: number;
  maxDelayMs?: number;
  requestTimeoutMs?: number;
  maxConnections?: number;
}

interface StubModule {
  createServer: (options?: StubOptions) => Server;
}

function loadStub(): StubModule {
  return createRequire(import.meta.url)(STUB_PATH) as StubModule;
}

// ---------------------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

interface Reply {
  status: number;
  headers: Headers;
  body: Json | undefined;
  text: string;
}

interface CallRecord {
  lastUserMessage: string;
  model: string;
  tools: string[];
}

interface Completion {
  choices: Array<{ message: { content: string } }>;
}

let server: Server | undefined;
let base = '';

function listen(target: Server): Promise<string> {
  return new Promise((resolve, reject) => {
    target.once('error', reject);
    target.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(target.address() as AddressInfo).port}`));
  });
}

function close(target: Server): Promise<void> {
  return new Promise((resolve) => {
    target.close(() => resolve());
    target.closeAllConnections();
  });
}

async function send(method: string, path: string, body?: unknown, options: { base?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  const payload = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
  const response = await fetch(`${options.base ?? base}${path}`, {
    method,
    headers: { ...(payload !== undefined && { 'content-type': 'application/json' }), ...options.headers },
    body: payload,
  });
  const text = await response.text();
  let parsed: Json | undefined;
  try {
    parsed = JSON.parse(text) as Json;
  } catch {
    parsed = undefined;
  }
  return { status: response.status, headers: response.headers, body: parsed, text };
}

type UserContent = string | Array<{ type: 'text'; text: string }>;

interface ChatOptions {
  model?: string;
  system?: string;
  history?: Array<{ role: string; content: string }>;
  tools?: string[];
}

/** The request @ai-sdk/openai sends: model and messages, plus tools only when some are offered; no stream. */
function chatBody(user: UserContent, options: ChatOptions = {}): Json {
  const { model = 'model-under-test', system = 'You resolve intents.', history = [], tools } = options;
  return {
    model,
    messages: [{ role: 'system', content: system }, ...history, { role: 'user', content: user }],
    ...(tools && {
      tools: tools.map((name) => ({ type: 'function', function: { name, description: `${name} tool`, parameters: { type: 'object', properties: {} } } })),
      tool_choice: 'auto',
    }),
  };
}

const chat = (user: UserContent, options?: ChatOptions, path = '/v1/chat/completions'): Promise<Reply> => send('POST', path, chatBody(user, options));
const putScript = (id: string, spec: unknown): Promise<Reply> => send('PUT', `/__admin/scripts/${id}`, spec);
const deleteScript = (id: string): Promise<Reply> => send('DELETE', `/__admin/scripts/${id}`);
const readCalls = (scriptId: string): Promise<Reply> => send('GET', `/__admin/calls?scriptId=${encodeURIComponent(scriptId)}`);

const contentOf = (reply: Reply): string => (reply.body as unknown as Completion).choices[0].message.content;
const callsOf = (reply: Reply): CallRecord[] => (reply.body as unknown as { calls: CallRecord[] }).calls;

/** The body the stub must return for a scripted answer: exactly what @ai-sdk/openai 3.0.73 needs (index is essential). */
const completion = (model: string, content: string): Json => ({
  id: expect.any(String),
  object: 'chat.completion',
  created: expect.any(Number),
  model,
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  usage: { prompt_tokens: expect.any(Number), completion_tokens: expect.any(Number), total_tokens: expect.any(Number) },
});

const UNMATCHED_ERROR = { error: { message: expect.stringContaining('no script matches'), type: 'invalid_request_error' } };
const FAILURE_ACK = { ok: false, error: expect.stringMatching(/\S/) };

// ---------------------------------------------------------------------------------------
// The module contract
// ---------------------------------------------------------------------------------------

describe('stub-ai-provider-server: module contract', () => {
  test('exports createServer(), which returns an http.Server that is not yet listening', () => {
    const stub = loadStub();
    expect(typeof stub.createServer).toBe('function');
    const created = stub.createServer();
    expect(typeof created.listen).toBe('function');
    expect(created.listening).toBe(false);
  });
});

describe('stub-ai-provider-server: served in-process', () => {
  beforeEach(async () => {
    server = loadStub().createServer();
    base = await listen(server);
  });

  afterEach(async () => {
    const running = server;
    server = undefined;
    if (running?.listening) await close(running);
  });

  // -------------------------------------------------------------------------------------
  // Health and routing
  // -------------------------------------------------------------------------------------

  describe('health and routing', () => {
    test('GET /health answers 200', async () => {
      expect((await send('GET', '/health')).status).toBe(200);
    });

    test.each([
      ['GET', '/'],
      ['GET', '/nope'],
      ['POST', '/v1/embeddings'],
      ['POST', '/v1/chat/completions/extra'],
      ['GET', '/__admin/unknown'],
    ])('%s %s is an unknown route and answers 404', async (method, path) => {
      expect((await send(method, path, method === 'POST' ? {} : undefined)).status).toBe(404);
    });

    test.each([
      ['GET', '/v1/chat/completions'],
      ['PUT', '/chat/completions'],
      ['DELETE', '/v1/chat/completions'],
    ])('%s %s uses the wrong method on the completions route and answers 405', async (method, path) => {
      expect((await send(method, path, method === 'PUT' ? {} : undefined)).status).toBe(405);
    });

    test('each createServer() call keeps its own scripts: a script registered on one server is unknown to another', async () => {
      const other = loadStub().createServer();
      const otherBase = await listen(other);
      try {
        expect((await putScript('only-here', { match: 'closure-intent', json: { where: 'first' } })).status).toBe(200);
        expect((await chat('Resolve "closure-intent"')).status).toBe(200);

        const onOther = await send('POST', '/v1/chat/completions', chatBody('Resolve "closure-intent"'), { base: otherBase });
        expect(onOther.status).toBe(400);
        expect(onOther.body).toMatchObject(UNMATCHED_ERROR);
        const otherCalls = await send('GET', '/__admin/calls?scriptId=only-here', undefined, { base: otherBase });
        expect(otherCalls.body).toEqual({ ok: true, calls: [] });
      } finally {
        await close(other);
      }
    });
  });

  // -------------------------------------------------------------------------------------
  // The completion response
  // -------------------------------------------------------------------------------------

  describe('completion response for a json script', () => {
    test('answers 200 with the completion shape the SDK needs, including choices[0].index = 0', async () => {
      const answer = { resolved: true, nested: { count: 2, names: ['a', 'b'] } };
      const registered = await putScript('json-1', { match: 'json-intent', json: answer });
      expect(registered.status).toBe(200);
      expect(registered.body).toMatchObject({ ok: true });

      const reply = await chat('Resolve "json-intent" now', { model: 'model-x' });

      expect(reply.status).toBe(200);
      expect(reply.headers.get('content-type')).toMatch(/application\/json/);
      expect(reply.body).toEqual(completion('model-x', JSON.stringify(answer)));
    });

    test('echoes the model name the request carried', async () => {
      await putScript('json-model', { match: 'model-intent', json: { ok: 1 } });
      expect((await chat('Resolve "model-intent"', { model: 'some-other-model' })).body).toMatchObject({ model: 'some-other-model' });
    });

    test('created is a unix time in seconds, not milliseconds', async () => {
      await putScript('json-created', { match: 'created-intent', json: { ok: 1 } });
      const created = (await chat('Resolve "created-intent"')).body?.created;
      expect(typeof created).toBe('number');
      expect(Math.abs((created as number) - Date.now() / 1000)).toBeLessThan(120);
    });

    test.each([
      ['/chat/completions (no /v1)', '/chat/completions'],
      ['/v1/chat/completions with a query string', '/v1/chat/completions?api-version=2024-01-01'],
      ['/chat/completions with a query string', '/chat/completions?a=1&b=2'],
    ])('serves %s', async (_label, path) => {
      await putScript('json-path', { match: 'path-intent', json: { via: 'path' } });
      const reply = await chat('Resolve "path-intent"', undefined, path);
      expect(reply.status).toBe(200);
      expect(contentOf(reply)).toBe(JSON.stringify({ via: 'path' }));
    });

    test('needs no Authorization header, and ignores one when it is sent', async () => {
      await putScript('json-auth', { match: 'auth-intent', json: { auth: 'none' } });
      const without = await send('POST', '/v1/chat/completions', chatBody('Resolve "auth-intent"'));
      const withBearer = await send('POST', '/v1/chat/completions', chatBody('Resolve "auth-intent"'), { headers: { authorization: 'Bearer anything-at-all' } });
      expect([without.status, withBearer.status]).toEqual([200, 200]);
      expect(contentOf(withBearer)).toBe(JSON.stringify({ auth: 'none' }));
    });
  });

  // -------------------------------------------------------------------------------------
  // The other script kinds
  // -------------------------------------------------------------------------------------

  describe('script kinds', () => {
    test('a text script returns the raw string, not JSON, as the message content of a well-formed completion', async () => {
      await putScript('text-1', { match: 'text-intent', text: 'this is not json {' });
      const reply = await chat('Resolve "text-intent"', { model: 'model-t' });
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual(completion('model-t', 'this is not json {'));
    });

    test('a status script answers with that status and the given body', async () => {
      const errorBody = { error: { message: 'slow down', type: 'rate_limit_error' } };
      await putScript('status-1', { match: 'status-intent', status: 429, body: errorBody });
      const reply = await chat('Resolve "status-intent"');
      expect(reply.status).toBe(429);
      expect(reply.body).toEqual(errorBody);
    });

    test('a status script without a body answers with an OpenAI-style error body', async () => {
      await putScript('status-2', { match: 'bare-status-intent', status: 400 });
      const reply = await chat('Resolve "bare-status-intent"');
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject({ error: { message: expect.stringMatching(/\S/), type: expect.any(String) } });
    });

    test.each([400, 599])('a status script accepts the boundary status %i', async (status) => {
      const registered = await putScript(`status-edge-${status}`, { match: `edge-intent-${status}`, status });
      expect(registered.body).toMatchObject({ ok: true });
      expect((await chat(`Resolve "edge-intent-${status}"`)).status).toBe(status);
    });

    test('delayMs delays the reply by at least that long, and the reply is still the scripted one', async () => {
      await putScript('delay-1', { match: 'delay-intent', json: { slow: true }, delayMs: 50 });
      const started = performance.now();
      const reply = await chat('Resolve "delay-intent"');
      const elapsed = performance.now() - started;
      expect(reply.status).toBe(200);
      expect(contentOf(reply)).toBe(JSON.stringify({ slow: true }));
      expect(elapsed).toBeGreaterThanOrEqual(45);
    });
  });

  // -------------------------------------------------------------------------------------
  // Choosing the script
  // -------------------------------------------------------------------------------------

  describe('script selection', () => {
    test('a script matches when its text is a substring of the last user message', async () => {
      await putScript('sub-1', { match: 'middle-intent', json: { pick: 'sub-1' } });
      const reply = await chat('Resolve this natural language intent:\n\n"before middle-intent after"\n\nSubmit: true');
      expect(reply.status).toBe(200);
      expect(contentOf(reply)).toBe(JSON.stringify({ pick: 'sub-1' }));
    });

    test('a user message given as an array of text parts is matched on its text', async () => {
      await putScript('parts-1', { match: 'parts-intent', json: { pick: 'parts-1' } });
      const reply = await chat([
        { type: 'text', text: 'Resolve this natural language intent: ' },
        { type: 'text', text: '"parts-intent"' },
      ]);
      expect(reply.status).toBe(200);
      expect(contentOf(reply)).toBe(JSON.stringify({ pick: 'parts-1' }));
      const calls = callsOf(await readCalls('parts-1'));
      expect(calls).toHaveLength(1);
      expect(calls[0].lastUserMessage).toContain('parts-intent');
    });

    test.each([
      ['the short script registered first', ['short', 'long']],
      ['the long script registered first', ['long', 'short']],
    ])('the script with the longer match wins, with %s', async (_label, order) => {
      const scripts: Record<string, Json> = {
        short: { match: 'delete the', json: { winner: 'short' } },
        long: { match: 'delete the widget', json: { winner: 'long' } },
      };
      for (const id of order) await putScript(`longest-${id}`, scripts[id]);

      const reply = await chat('please delete the widget today');

      expect(contentOf(reply)).toBe(JSON.stringify({ winner: 'long' }));
      expect(callsOf(await readCalls('longest-long'))).toHaveLength(1);
      expect(callsOf(await readCalls('longest-short'))).toHaveLength(0);
    });

    test('a shorter script still answers a request the longer one does not match', async () => {
      await putScript('both-short', { match: 'delete the', json: { winner: 'short' } });
      await putScript('both-long', { match: 'delete the widget', json: { winner: 'long' } });
      expect(contentOf(await chat('please delete the gadget'))).toBe(JSON.stringify({ winner: 'short' }));
    });

    test.each<[string, ChatOptions]>([
      ['the system message', { system: 'The system prompt mentions hidden-intent here.' }],
      ['an earlier user message', { history: [{ role: 'user', content: 'hidden-intent was asked first' }, { role: 'assistant', content: 'noted' }] }],
      ['an assistant message', { history: [{ role: 'assistant', content: 'the model said hidden-intent' }] }],
    ])('a script whose text occurs only in %s does not match', async (_label, options) => {
      await putScript('hidden-1', { match: 'hidden-intent', json: { leaked: true } });

      const reply = await chat('Resolve something else entirely', options);

      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject(UNMATCHED_ERROR);
      expect(callsOf(await readCalls('hidden-1'))).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------------------
  // A request nothing matches
  // -------------------------------------------------------------------------------------

  describe('an unscripted request', () => {
    test('answers HTTP 400 with an OpenAI-style error that names the missing script, and invents no answer', async () => {
      const reply = await chat('Resolve "nobody-scripted-this"');
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject(UNMATCHED_ERROR);
      expect(reply.body).not.toHaveProperty('choices');
    });

    test('is recorded as unmatched with its last user message, model and offered tools', async () => {
      await chat('Resolve "unscripted-intent"', { model: 'model-u', tools: ['search_kb', 'other_tool'] });

      const calls = await readCalls('unmatched');

      expect(calls.status).toBe(200);
      expect(calls.body).toMatchObject({ ok: true, calls: [{ lastUserMessage: 'Resolve "unscripted-intent"', model: 'model-u', tools: ['search_kb', 'other_tool'] }] });
    });

    test('is not recorded against a script that did not answer it', async () => {
      await putScript('bystander', { match: 'bystander-intent', json: { ok: 1 } });
      await chat('Resolve "some-other-intent"');
      expect(callsOf(await readCalls('bystander'))).toEqual([]);
      expect(callsOf(await readCalls('unmatched'))).toHaveLength(1);
    });

    test.each([
      ['has no messages', { model: 'm' }],
      ['has an empty messages list', { model: 'm', messages: [] }],
      ['has no user message', { model: 'm', messages: [{ role: 'system', content: 'only a system message' }] }],
    ])('a request that %s answers 400, not a server error', async (_label, body) => {
      const reply = await send('POST', '/v1/chat/completions', body);
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject(UNMATCHED_ERROR);
    });

    test('a request body that is not JSON answers 400 and leaves the server running', async () => {
      const reply = await send('POST', '/v1/chat/completions', 'this is { not json');
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject({ error: { message: expect.stringMatching(/\S/), type: 'invalid_request_error' } });
      expect((await send('GET', '/health')).status).toBe(200);
    });
  });

  // -------------------------------------------------------------------------------------
  // The admin API
  // -------------------------------------------------------------------------------------

  describe('admin: registering, replacing and removing scripts', () => {
    test('PUT stores a script and acknowledges with ok:true', async () => {
      const ack = await putScript('admin-1', { match: 'admin-intent', json: { a: 1 } });
      expect(ack.status).toBe(200);
      expect(ack.body).toMatchObject({ ok: true });
    });

    test('registering the same id again replaces the script, including its match text', async () => {
      await putScript('replace-1', { match: 'first-match', json: { version: 1 } });
      await putScript('replace-1', { match: 'second-match', json: { version: 2 } });

      expect((await chat('Resolve "first-match"')).status).toBe(400);
      expect(contentOf(await chat('Resolve "second-match"'))).toBe(JSON.stringify({ version: 2 }));
    });

    test('DELETE removes only that script: the others still answer and the removed one is unscripted again', async () => {
      await putScript('del-a', { match: 'del-intent-a', json: { who: 'a' } });
      await putScript('del-b', { match: 'del-intent-b', json: { who: 'b' } });

      const ack = await deleteScript('del-a');

      expect(ack.status).toBe(200);
      expect(ack.body).toMatchObject({ ok: true });
      expect(contentOf(await chat('Resolve "del-intent-b"'))).toBe(JSON.stringify({ who: 'b' }));
      const removed = await chat('Resolve "del-intent-a"');
      expect(removed.status).toBe(400);
      expect(removed.body).toMatchObject(UNMATCHED_ERROR);
    });

    test('removing a script that is not registered is acknowledged ok:true, so clearing twice cannot fail', async () => {
      const ack = await deleteScript('never-registered');
      expect(ack.status).toBe(200);
      expect(ack.body).toMatchObject({ ok: true });
    });
  });

  describe('admin: reading the recorded calls', () => {
    test('returns ok:true and the last user message, model and tool names of each call, oldest first', async () => {
      await putScript('calls-1', { match: 'calls-intent', json: { ok: 1 } });
      await chat('Resolve "calls-intent" first', { model: 'model-1', tools: ['search_kb'] });
      await chat('Resolve "calls-intent" second', { model: 'model-2' });

      const calls = await readCalls('calls-1');

      expect(calls.status).toBe(200);
      expect(calls.body).toMatchObject({
        ok: true,
        calls: [
          { lastUserMessage: 'Resolve "calls-intent" first', model: 'model-1', tools: ['search_kb'] },
          { lastUserMessage: 'Resolve "calls-intent" second', model: 'model-2', tools: [] },
        ],
      });
    });

    test('a registered script nobody has called has an empty list', async () => {
      await putScript('calls-none', { match: 'calls-none-intent', json: { ok: 1 } });
      const calls = await readCalls('calls-none');
      expect(calls.status).toBe(200);
      expect(calls.body).toEqual({ ok: true, calls: [] });
    });

    test('keeps at most 50 calls per script, the newest 50, oldest first', async () => {
      await putScript('cap-1', { match: 'cap-intent', json: { ok: 1 } });
      for (let i = 0; i < 60; i++) expect((await chat(`Resolve "cap-intent-${i}"`)).status).toBe(200);

      const calls = callsOf(await readCalls('cap-1'));

      expect(calls).toHaveLength(50);
      expect(calls[0].lastUserMessage).toContain('cap-intent-10');
      expect(calls[49].lastUserMessage).toContain('cap-intent-59');
    });

    test('a request without scriptId is rejected with a failure acknowledgement', async () => {
      const reply = await send('GET', '/__admin/calls');
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject(FAILURE_ACK);
    });
  });

  describe('admin: malformed requests are rejected and store nothing', () => {
    const MALFORMED: Array<[string, unknown]> = [
      ['no match', { json: { a: 1 } }],
      ['an empty match', { match: '', json: { a: 1 } }],
      ['a match that is not a string', { match: 5, json: { a: 1 } }],
      ['no answer kind', { match: 'probe-intent' }],
      ['json and text together', { match: 'probe-intent', json: { a: 1 }, text: 'hello' }],
      ['json and status together', { match: 'probe-intent', json: { a: 1 }, status: 400 }],
      ['text and status together', { match: 'probe-intent', text: 'hello', status: 400 }],
      ['all three answer kinds', { match: 'probe-intent', json: { a: 1 }, text: 'hello', status: 400 }],
      ['a json answer that is a string', { match: 'probe-intent', json: 'a string' }],
      ['a json answer that is null', { match: 'probe-intent', json: null }],
      ['a text answer that is not a string', { match: 'probe-intent', text: 5 }],
      ['a status that is not an integer', { match: 'probe-intent', status: 400.5 }],
      ['a status that is a string', { match: 'probe-intent', status: '400' }],
      ['a status of 200, which is not an error', { match: 'probe-intent', status: 200 }],
      ['a status below the error range', { match: 'probe-intent', status: 399 }],
      ['a status above the error range', { match: 'probe-intent', status: 600 }],
      ['a negative delayMs', { match: 'probe-intent', json: { a: 1 }, delayMs: -1 }],
      ['a delayMs that is not a number', { match: 'probe-intent', json: { a: 1 }, delayMs: 'soon' }],
      ['a body that is a JSON array', [1, 2]],
      ['a body that is JSON null', null],
      ['a body that is not JSON', 'this is { not json'],
    ];

    test.each(MALFORMED)('rejects %s with 400 and ok:false, and the script is not stored', async (_label, body) => {
      const reply = await putScript('bad-1', body);

      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject(FAILURE_ACK);
      const probe = await chat('Resolve "probe-intent"');
      expect(probe.status).toBe(400);
      expect(probe.body).toMatchObject(UNMATCHED_ERROR);
    });

    test('a script with no id in the path is rejected with a failure acknowledgement', async () => {
      const reply = await send('PUT', '/__admin/scripts/', { match: 'probe-intent', json: { a: 1 } });
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject(FAILURE_ACK);
      expect((await chat('Resolve "probe-intent"')).status).toBe(400);
    });

    test('a malformed replacement leaves the script already registered under that id in place', async () => {
      await putScript('keep-1', { match: 'keep-intent', json: { original: true } });

      const rejected = await putScript('keep-1', { match: 'keep-intent', json: { a: 1 }, text: 'two kinds' });

      expect(rejected.status).toBe(400);
      expect(contentOf(await chat('Resolve "keep-intent"'))).toBe(JSON.stringify({ original: true }));
    });
  });

  // -------------------------------------------------------------------------------------
  // Isolation between scripts
  // -------------------------------------------------------------------------------------

  describe('isolation', () => {
    test('two scripts for two intents answer independently under concurrent requests, and each records only its own calls', async () => {
      await putScript('iso-a', { match: 'iso-intent-a', json: { who: 'a' } });
      await putScript('iso-b', { match: 'iso-intent-b', json: { who: 'b' } });
      const requests = Array.from({ length: 10 }, (_, i) => ({ who: i % 2 === 0 ? 'a' : 'b', index: i }));

      const replies = await Promise.all(requests.map(({ who, index }) => chat(`Resolve "iso-intent-${who}" request ${index}`)));

      replies.forEach((reply, i) => {
        expect(reply.status).toBe(200);
        expect(JSON.parse(contentOf(reply))).toEqual({ who: requests[i].who });
      });
      const callsA = callsOf(await readCalls('iso-a'));
      const callsB = callsOf(await readCalls('iso-b'));
      expect(callsA).toHaveLength(5);
      expect(callsB).toHaveLength(5);
      expect(callsA.every((call) => call.lastUserMessage.includes('iso-intent-a') && !call.lastUserMessage.includes('iso-intent-b'))).toBe(true);
      expect(callsB.every((call) => call.lastUserMessage.includes('iso-intent-b') && !call.lastUserMessage.includes('iso-intent-a'))).toBe(true);
      expect(callsOf(await readCalls('unmatched'))).toEqual([]);
    });

    test('replacing one script leaves another script and its recorded calls untouched', async () => {
      await putScript('iso-keep', { match: 'iso-keep-intent', json: { who: 'keep' } });
      await putScript('iso-swap', { match: 'iso-swap-intent', json: { version: 1 } });
      await chat('Resolve "iso-keep-intent"');

      await putScript('iso-swap', { match: 'iso-swap-intent', json: { version: 2 } });

      expect(contentOf(await chat('Resolve "iso-keep-intent"'))).toBe(JSON.stringify({ who: 'keep' }));
      expect(callsOf(await readCalls('iso-keep'))).toHaveLength(2);
    });
  });
});

// ---------------------------------------------------------------------------------------
// Resource bounds (design D11, requirement "The stub bounds the resources a request can use")
//
// The control interface has no authentication and every pod in the test cluster reaches it, while the
// pod asks for 128Mi (limit 512Mi). One request, or one client, must not be able to make it hold
// unbounded memory or time. The spec fixes the numbers: 256 KiB of body on /__admin, 1 MiB on the
// completion route, 30 s to finish sending a request, 100 scripts, a delayMs of at most 30000, and the
// recorded calls (50 per script) bounded field by field. After rejecting any of them the stub keeps
// answering. The limits are options of createServer() so a test can use a short timeout instead of
// waiting 30 s; the defaults must equal the spec numbers, which these tests pin at the boundary.
// ---------------------------------------------------------------------------------------

const KIB = 1024;
const MIB = 1024 * KIB;
const ADMIN_BODY_LIMIT = 256 * KIB;
const CHAT_BODY_LIMIT = MIB;
const MAX_SCRIPTS = 100;
const MAX_DELAY_MS = 30_000;

const started: Server[] = [];
const rawSockets: Socket[] = [];

/** Start a stub with the given limits; returns its base URL. Every server started here is closed after the test. */
async function startStub(options?: StubOptions): Promise<string> {
  const created = loadStub().createServer(options);
  started.push(created);
  return listen(created);
}

function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface RawExchange {
  socket: Socket;
  /** Everything the server has written to the socket so far. */
  received: () => string;
  /** Resolves once a whole response (headers and a Content-Length body) has been read. */
  answered: Promise<void>;
  /** Resolves when the socket is closed, by either side. */
  closed: Promise<void>;
}

/** True once `raw` holds the headers of a response and as many body bytes as its Content-Length announces. */
function responseComplete(raw: string): boolean {
  const end = raw.indexOf('\r\n\r\n');
  if (end < 0) return false;
  const length = /content-length: (\d+)/i.exec(raw.slice(0, end))?.[1];
  return length !== undefined && Buffer.byteLength(raw.slice(end + 4)) >= Number(length);
}

/** A plain TCP connection, for requests fetch cannot make: no Content-Length, a body that stalls, a body that never ends. */
function openRaw(url: string): Promise<RawExchange> {
  return new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port: Number(new URL(url).port) });
    rawSockets.push(socket);
    let received = '';
    let answeredNow: () => void = () => undefined;
    const answered = new Promise<void>((done) => (answeredNow = done));
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      received += chunk;
      if (responseComplete(received)) answeredNow();
    });
    // The stub resets the connection when it gives up on a sender that is still writing: expected.
    socket.on('error', () => undefined);
    const closed = new Promise<void>((done) => socket.once('close', () => done()));
    socket.once('connect', () => resolve({ socket, received: () => received, answered, closed }));
    socket.once('error', reject);
  });
}

/** The status and the JSON body of the first response on a raw socket. */
function parseRawResponse(raw: string): { status: number | undefined; body: Json | undefined } {
  const status = /^HTTP\/1\.1 (\d{3})/.exec(raw)?.[1];
  let body: Json | undefined;
  try {
    body = JSON.parse(raw.split('\r\n\r\n')[1] ?? '') as Json;
  } catch {
    body = undefined;
  }
  return { status: status === undefined ? undefined : Number(status), body };
}

const chunkedHead = (method: string, path: string): string => `${method} ${path} HTTP/1.1\r\nHost: stub\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n`;
const chunkFrame = (data: Buffer): Buffer => Buffer.concat([Buffer.from(`${data.length.toString(16)}\r\n`), data, Buffer.from('\r\n')]);

/** Send `payload` with no Content-Length (chunked, in 64 KiB pieces) and read the answer. */
async function sendChunked(method: string, path: string, payload: string): Promise<{ status: number | undefined; body: Json | undefined }> {
  const raw = await openRaw(base);
  const data = Buffer.from(payload, 'utf8');
  raw.socket.write(chunkedHead(method, path));
  for (let offset = 0; offset < data.length; offset += 64 * KIB) raw.socket.write(chunkFrame(data.subarray(offset, offset + 64 * KIB)));
  raw.socket.write('0\r\n\r\n');
  await withDeadline(raw.answered, 10_000, 'the stub did not answer within 10 s');
  raw.socket.destroy();
  return parseRawResponse(raw.received());
}

/**
 * Stream a chunked body in 64 KiB pieces, respecting back-pressure, until `totalBytes` are sent or the connection is
 * closed, or (by default) until the server has started to answer; the body is ended only when all of it was sent.
 * Returns the bytes sent.
 */
async function streamChunkedBody(raw: RawExchange, totalBytes: number, options: { stopWhenAnswered?: boolean } = {}): Promise<number> {
  const stopWhenAnswered = options.stopWhenAnswered ?? true;
  const frame = chunkFrame(Buffer.alloc(64 * KIB, 'x'));
  let sent = 0;
  while (sent < totalBytes && !raw.socket.destroyed && !(stopWhenAnswered && raw.received().includes('\r\n\r\n'))) {
    if (!raw.socket.write(frame)) {
      const drained = new Promise<void>((resolve) => raw.socket.once('drain', () => resolve()));
      await Promise.race(stopWhenAnswered ? [drained, raw.answered, raw.closed] : [drained, raw.closed]);
    }
    sent += 64 * KIB;
  }
  if (sent >= totalBytes && !raw.socket.destroyed) raw.socket.write('0\r\n\r\n');
  return sent;
}

/** Poll until `predicate` holds. */
async function waitUntil(predicate: () => boolean, ms: number, message: string): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await sleep(10);
  }
}

/** One request over a raw socket with an exact request target: fetch resolves "." and ".." segments away before sending. */
async function sendRaw(method: string, path: string, body = ''): Promise<{ status: number | undefined; body: Json | undefined }> {
  const raw = await openRaw(base);
  raw.socket.write(`${method} ${path} HTTP/1.1\r\nHost: stub\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  await withDeadline(raw.answered, 10_000, 'the stub did not answer within 10 s');
  raw.socket.destroy();
  return parseRawResponse(raw.received());
}

/** The number of connections the server holds open right now. */
function connectionCount(target: Server): Promise<number> {
  return new Promise((resolve, reject) => target.getConnections((error, count) => (error ? reject(error) : resolve(count))));
}

/** The most recent server started with startStub(). */
function lastStarted(): Server {
  const running = started[started.length - 1];
  if (running === undefined) throw new Error('no stub was started');
  return running;
}

/** A valid text script whose JSON is exactly `bytes` long (ASCII only, so characters are bytes). */
function scriptJsonOfSize(match: string, bytes: number): string {
  return JSON.stringify({ match, text: 'x'.repeat(bytes - JSON.stringify({ match, text: '' }).length) });
}

/** A valid completion request whose JSON is exactly `bytes` long; the user message carries `intent` first. */
function chatJsonOfSize(intent: string, bytes: number): string {
  const unpadded = JSON.stringify(chatBody(`Resolve "${intent}" `));
  return JSON.stringify(chatBody(`Resolve "${intent}" ${'y'.repeat(bytes - unpadded.length)}`));
}

const TOO_LARGE_ACK = { ok: false, error: expect.stringMatching(/larger|too large|exceeds/i) };
const TOO_LARGE_ERROR = { error: { message: expect.stringMatching(/larger|too large|exceeds/i), type: 'invalid_request_error' } };

describe('stub-ai-provider-server: resource bounds', () => {
  afterEach(async () => {
    for (const socket of rawSockets.splice(0)) socket.destroy();
    for (const running of started.splice(0)) {
      if (running.listening) await close(running);
    }
  });

  // -------------------------------------------------------------------------------------
  // Request bodies
  // -------------------------------------------------------------------------------------

  describe('request body limit', () => {
    test('a control request body of 256 KiB + 1 byte is rejected with 413 and a failure acknowledgement, and nothing is stored', async () => {
      base = await startStub();

      const reply = await send('PUT', '/__admin/scripts/big-admin', scriptJsonOfSize('big-admin-intent', ADMIN_BODY_LIMIT + 1));

      expect(reply.status).toBe(413);
      expect(reply.body).toMatchObject(TOO_LARGE_ACK);
      expect((await chat('Resolve "big-admin-intent"')).status).toBe(400);
      expect((await send('GET', '/health')).status).toBe(200);
    });

    test('a control request body of exactly 256 KiB is accepted', async () => {
      base = await startStub();

      const reply = await send('PUT', '/__admin/scripts/edge-admin', scriptJsonOfSize('edge-admin-intent', ADMIN_BODY_LIMIT));

      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ ok: true });
      expect(contentOf(await chat('Resolve "edge-admin-intent"'))).toHaveLength(ADMIN_BODY_LIMIT - JSON.stringify({ match: 'edge-admin-intent', text: '' }).length);
    });

    test('a completion request body of 1 MiB + 1 byte is rejected with 413 in the OpenAI error shape, and no call is recorded', async () => {
      base = await startStub();
      await putScript('big-chat', { match: 'big-chat-intent', json: { ok: 1 } });

      const reply = await send('POST', '/v1/chat/completions', chatJsonOfSize('big-chat-intent', CHAT_BODY_LIMIT + 1));

      expect(reply.status).toBe(413);
      expect(reply.body).toMatchObject(TOO_LARGE_ERROR);
      expect(reply.body).not.toHaveProperty('choices');
      expect(callsOf(await readCalls('big-chat'))).toEqual([]);
      expect(callsOf(await readCalls('unmatched'))).toEqual([]);
      expect((await send('GET', '/health')).status).toBe(200);
    });

    test('a completion request body of exactly 1 MiB is processed', async () => {
      base = await startStub();
      await putScript('edge-chat', { match: 'edge-chat-intent', json: { edge: true } });

      const reply = await send('POST', '/v1/chat/completions', chatJsonOfSize('edge-chat-intent', CHAT_BODY_LIMIT));

      expect(reply.status).toBe(200);
      expect(contentOf(reply)).toBe(JSON.stringify({ edge: true }));
      expect(callsOf(await readCalls('edge-chat'))).toHaveLength(1);
    });

    test('the limit is enforced while streaming when there is no Content-Length: 256 KiB + 1 byte on the control interface is 413, exactly 256 KiB is accepted', async () => {
      base = await startStub();

      const over = await sendChunked('PUT', '/__admin/scripts/chunk-admin-over', scriptJsonOfSize('chunk-admin-over-intent', ADMIN_BODY_LIMIT + 1));
      const exact = await sendChunked('PUT', '/__admin/scripts/chunk-admin-exact', scriptJsonOfSize('chunk-admin-exact-intent', ADMIN_BODY_LIMIT));

      expect(over).toMatchObject({ status: 413, body: TOO_LARGE_ACK });
      expect(exact).toMatchObject({ status: 200, body: { ok: true } });
      expect((await chat('Resolve "chunk-admin-over-intent"')).status).toBe(400);
      expect((await chat('Resolve "chunk-admin-exact-intent"')).status).toBe(200);
    });

    test('the limit is enforced while streaming when there is no Content-Length: 1 MiB + 1 byte on the completion route is 413, exactly 1 MiB is processed', async () => {
      base = await startStub();
      await putScript('chunk-chat', { match: 'chunk-chat-intent', json: { chunked: true } });

      const over = await sendChunked('POST', '/v1/chat/completions', chatJsonOfSize('chunk-chat-intent', CHAT_BODY_LIMIT + 1));
      const exact = await sendChunked('POST', '/v1/chat/completions', chatJsonOfSize('chunk-chat-intent', CHAT_BODY_LIMIT));

      expect(over).toMatchObject({ status: 413, body: TOO_LARGE_ERROR });
      expect(exact.status).toBe(200);
      expect(callsOf(await readCalls('chunk-chat'))).toHaveLength(1);
    });

    test('a Content-Length above the limit is rejected up front, before any of the body is sent', async () => {
      base = await startStub();
      const raw = await openRaw(base);

      raw.socket.write(`POST /v1/chat/completions HTTP/1.1\r\nHost: stub\r\nContent-Type: application/json\r\nContent-Length: ${50 * MIB}\r\n\r\n`);
      await withDeadline(raw.answered, 3_000, 'the stub waited for a body it had already declared too large');

      expect(parseRawResponse(raw.received())).toMatchObject({ status: 413, body: TOO_LARGE_ERROR });
      expect((await send('GET', '/health')).status).toBe(200);
    });

    test.each([
      ['the control interface', 'PUT', '/__admin/scripts/endless-admin', TOO_LARGE_ACK],
      ['the completion route', 'POST', '/v1/chat/completions', TOO_LARGE_ERROR],
    ])('a body that never ends on %s is answered 413 as soon as it passes the limit, long before the sender is done, and the stub keeps answering', async (_label, method, path, expected) => {
      base = await startStub();
      const raw = await openRaw(base);

      raw.socket.write(chunkedHead(method, path));
      const sent = await streamChunkedBody(raw, 64 * MIB);
      await withDeadline(raw.answered, 10_000, 'the stub never answered');

      expect(parseRawResponse(raw.received())).toMatchObject({ status: 413, body: expected });
      // 64 MiB were on offer and the sender stops when it sees the answer: the answer came right after the limit, not at the end of the body.
      expect(sent).toBeLessThan(32 * MIB);
      expect((await send('GET', '/health')).status).toBe(200);
    }, 30_000);

    test('after a 413 the same connection serves the next request: the rest of the body was discarded, not left in the stream', async () => {
      base = await startStub();
      const raw = await openRaw(base);

      raw.socket.write(chunkedHead('PUT', '/__admin/scripts/too-big-keepalive'));
      raw.socket.write(chunkFrame(Buffer.alloc(ADMIN_BODY_LIMIT + 4 * KIB, 'x')));
      raw.socket.write('0\r\n\r\n');
      await withDeadline(raw.answered, 5_000, 'the stub never answered');
      expect(parseRawResponse(raw.received()).status).toBe(413);

      const answeredLength = raw.received().length;
      raw.socket.write('GET /health HTTP/1.1\r\nHost: stub\r\n\r\n');
      await waitUntil(() => raw.received().length > answeredLength, 5_000, 'the connection did not answer a second request after the 413');
      expect(raw.received().slice(answeredLength)).toMatch(/^HTTP\/1\.1 200 /);
    });

    test('after a 413 the stub still serves a script registered before it, and another client is unaffected', async () => {
      base = await startStub();
      await putScript('survivor', { match: 'survivor-intent', json: { alive: true } });

      expect((await send('PUT', '/__admin/scripts/too-big', scriptJsonOfSize('too-big-intent', ADMIN_BODY_LIMIT + 1))).status).toBe(413);

      expect(contentOf(await chat('Resolve "survivor-intent"'))).toBe(JSON.stringify({ alive: true }));
      expect((await putScript('after-413', { match: 'after-413-intent', json: { ok: 1 } })).status).toBe(200);
    });

    test('the limits are options: a smaller control limit and a smaller completion limit apply at their own boundary', async () => {
      base = await startStub({ maxAdminBodyBytes: 120, maxChatBodyBytes: 600 });

      expect((await send('PUT', '/__admin/scripts/opt-admin-ok', scriptJsonOfSize('opt-intent', 120))).status).toBe(200);
      expect((await send('PUT', '/__admin/scripts/opt-admin-big', scriptJsonOfSize('opt-intent', 121))).status).toBe(413);
      expect((await send('POST', '/v1/chat/completions', chatJsonOfSize('opt-intent', 600))).status).toBe(200);
      expect((await send('POST', '/v1/chat/completions', chatJsonOfSize('opt-intent', 601))).status).toBe(413);
    });
  });

  // -------------------------------------------------------------------------------------
  // The time a request may take to arrive
  // -------------------------------------------------------------------------------------

  describe('request timeout', () => {
    test('the defaults are the spec numbers: 30 s to finish sending a request, 10 s of that for its headers', () => {
      const created = loadStub().createServer();
      expect(created.requestTimeout).toBe(30_000);
      expect(created.headersTimeout).toBe(10_000);
    });

    // Node requires headersTimeout <= requestTimeout, so the header limit is the smaller of 10 s and the request timeout.
    test.each([
      [300, 300],
      [1, 1],
      [10_000, 10_000],
      [10_001, 10_000],
      [60_000, 10_000],
    ])('with requestTimeoutMs %i the request timeout is that and the header limit is %i (never above it, never above 10 s)', (requestTimeoutMs, expectedHeadersTimeout) => {
      const created = loadStub().createServer({ requestTimeoutMs });
      expect(created.requestTimeout).toBe(requestTimeoutMs);
      expect(created.headersTimeout).toBe(expectedHeadersTimeout);
    });

    test('a request whose body stalls is closed within the request timeout, stores nothing, and the stub keeps answering', async () => {
      base = await startStub({ requestTimeoutMs: 300 });
      const raw = await openRaw(base);
      const begun = performance.now();

      raw.socket.write('PUT /__admin/scripts/stalled-body HTTP/1.1\r\nHost: stub\r\nContent-Type: application/json\r\nContent-Length: 200\r\n\r\n{"match":"stalled-body-intent",');
      await withDeadline(raw.closed, 5_000, 'a request with a stalled body was still open after 5 s although requestTimeoutMs is 300');

      const elapsed = performance.now() - begun;
      expect(elapsed).toBeGreaterThanOrEqual(200);
      expect(elapsed).toBeLessThan(3_000);
      expect((await send('GET', '/health')).status).toBe(200);
      expect((await chat('Resolve "stalled-body-intent"')).status).toBe(400);
    });

    test('a request whose headers stall is closed within the request timeout too', async () => {
      base = await startStub({ requestTimeoutMs: 300 });
      const raw = await openRaw(base);

      raw.socket.write('GET /health HTTP/1.1\r\nHost: stub\r\nX-Slow: ');
      await withDeadline(raw.closed, 5_000, 'a request with stalled headers was still open after 5 s although requestTimeoutMs is 300');

      expect((await send('GET', '/health')).status).toBe(200);
    });

    test('a sender that stalls after its 413 is closed by the request timeout, so a body that never ends cannot hold the connection', async () => {
      base = await startStub({ requestTimeoutMs: 400 });
      const raw = await openRaw(base);

      raw.socket.write(chunkedHead('PUT', '/__admin/scripts/stalls-after-413'));
      raw.socket.write(chunkFrame(Buffer.alloc(ADMIN_BODY_LIMIT + 1, 'x')));
      await withDeadline(raw.answered, 5_000, 'the stub never answered');
      expect(parseRawResponse(raw.received()).status).toBe(413);

      await withDeadline(raw.closed, 5_000, 'the connection of a sender that stalled after its 413 was still open after 5 s although requestTimeoutMs is 400');
      expect((await send('GET', '/health')).status).toBe(200);
    });

    test('a request that finishes arriving inside the timeout is served, even when its parts come slowly', async () => {
      base = await startStub({ requestTimeoutMs: 1_000 });
      const raw = await openRaw(base);
      const payload = JSON.stringify({ match: 'slow-sender-intent', json: { ok: 1 } });

      raw.socket.write(`PUT /__admin/scripts/slow-sender HTTP/1.1\r\nHost: stub\r\nContent-Type: application/json\r\nContent-Length: ${payload.length}\r\nConnection: close\r\n\r\n${payload.slice(0, 10)}`);
      await sleep(150);
      raw.socket.write(payload.slice(10));
      await withDeadline(raw.closed, 5_000, 'the stub did not answer');

      expect(parseRawResponse(raw.received())).toMatchObject({ status: 200, body: { ok: true } });
    });

    test('the timeout covers only the arrival of the request: a scripted delay longer than it is still answered', async () => {
      base = await startStub({ requestTimeoutMs: 300 });
      await putScript('slow-answer', { match: 'slow-answer-intent', json: { slow: true }, delayMs: 900 });

      const reply = await chat('Resolve "slow-answer-intent"');

      expect(reply.status).toBe(200);
      expect(contentOf(reply)).toBe(JSON.stringify({ slow: true }));
    });
  });

  // -------------------------------------------------------------------------------------
  // The number of scripts and their identifiers
  // -------------------------------------------------------------------------------------

  describe('script count', () => {
    const spec = (i: number): Json => ({ match: `<cap-${i}>`, json: { n: i } });

    test('at most 100 scripts: the 101st distinct id is rejected with 429 and a failure acknowledgement, and is not stored', async () => {
      base = await startStub();
      for (let i = 0; i < MAX_SCRIPTS; i++) expect((await putScript(`cap-${i}`, spec(i))).status).toBe(200);

      const rejected = await putScript('cap-extra', { match: '<cap-extra>', json: { n: 'extra' } });

      expect(rejected.status).toBe(429);
      expect(rejected.body).toMatchObject(FAILURE_ACK);
      expect((await chat('Resolve "<cap-extra>"')).status).toBe(400);
      expect((await chat('Resolve "<cap-99>"')).status).toBe(200);
    });

    test('replacing one of the 100 existing ids still succeeds at the cap', async () => {
      base = await startStub();
      for (let i = 0; i < MAX_SCRIPTS; i++) await putScript(`cap-${i}`, spec(i));

      const replaced = await putScript('cap-0', { match: '<cap-0-again>', json: { n: 'replaced' } });

      expect(replaced.status).toBe(200);
      expect(contentOf(await chat('Resolve "<cap-0-again>"'))).toBe(JSON.stringify({ n: 'replaced' }));
      expect((await putScript('cap-still-extra', { match: '<cap-still-extra>', json: { n: 1 } })).status).toBe(429);
    });

    test('deleting a script frees a slot for a new id', async () => {
      base = await startStub();
      for (let i = 0; i < MAX_SCRIPTS; i++) await putScript(`cap-${i}`, spec(i));
      expect((await putScript('cap-new', { match: '<cap-new>', json: { n: 'new' } })).status).toBe(429);

      expect((await deleteScript('cap-7')).status).toBe(200);

      expect((await putScript('cap-new', { match: '<cap-new>', json: { n: 'new' } })).status).toBe(200);
      expect((await putScript('cap-newer', { match: '<cap-newer>', json: { n: 'newer' } })).status).toBe(429);
    });

    test('deleting an id that was never registered frees nothing', async () => {
      base = await startStub();
      for (let i = 0; i < MAX_SCRIPTS; i++) await putScript(`cap-${i}`, spec(i));

      expect((await deleteScript('never-registered')).status).toBe(200);

      expect((await putScript('cap-extra', { match: '<cap-extra>', json: { n: 1 } })).status).toBe(429);
    });

    test('the cap is an option: with maxScripts 2 the third distinct id is rejected, a replacement is not', async () => {
      base = await startStub({ maxScripts: 2 });
      await putScript('two-a', { match: '<two-a>', json: { n: 1 } });
      await putScript('two-b', { match: '<two-b>', json: { n: 2 } });

      expect((await putScript('two-c', { match: '<two-c>', json: { n: 3 } })).status).toBe(429);
      expect((await putScript('two-a', { match: '<two-a>', json: { n: 4 } })).status).toBe(200);
    });
  });

  describe('script identifiers', () => {
    test.each([
      ['a space', 'has%20space'],
      ['a slash', 'a/b'],
      ['an encoded slash', 'a%2Fb'],
      ['a colon', 'a:b'],
      ['a non-ASCII letter', 'caf%C3%A9'],
      ['121 characters', 'a'.repeat(121)],
    ])('an id with %s is rejected with 400 and a failure acknowledgement, and nothing is stored', async (_label, id) => {
      base = await startStub();

      const reply = await putScript(id, { match: 'bad-id-intent', json: { a: 1 } });

      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject(FAILURE_ACK);
      expect((await chat('Resolve "bad-id-intent"')).status).toBe(400);
    });

    test.each([
      ['120 characters', 'a'.repeat(120)],
      ['letters, digits, dots, dashes and underscores', 'Mixed.id_1-2'],
      ['a single character', 'x'],
    ])('an id of %s is accepted', async (_label, id) => {
      base = await startStub();
      expect((await putScript(id, { match: 'good-id-intent', json: { a: 1 } })).status).toBe(200);
    });

    test('the reserved id "unmatched" is still rejected', async () => {
      base = await startStub();
      const reply = await putScript('unmatched', { match: 'reserved-intent', json: { a: 1 } });
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject(FAILURE_ACK);
    });

    test('removing an id that cannot be registered is rejected with 400 too, while a well-formed unknown id is still acknowledged', async () => {
      base = await startStub();
      const bad = await deleteScript('has%20space');
      expect(bad.status).toBe(400);
      expect(bad.body).toMatchObject(FAILURE_ACK);
      expect((await deleteScript('well-formed-unknown')).status).toBe(200);
    });

    // "." and ".." match the character pattern but are URL dot-segments: an HTTP client resolves them away, so the
    // tester's helper refuses them and the request never reaches /__admin/scripts/<id>. A client that does not
    // normalise the path (these tests send the request target as it is, over a raw socket) must get the same answer
    // from the stub. The stub used to route a normalised path, which turned ".." into /__admin/ (404) and "." into
    // an empty id.
    test.each([
      ['"."', '.'],
      ['".."', '..'],
      ['an encoded "."', '%2e'],
      ['an encoded ".."', '%2E%2E'],
      ['a half-encoded ".."', '.%2e'],
    ])('the id %s is a URL dot-segment: PUT and DELETE are rejected with 400 and a failure acknowledgement, and nothing is stored', async (_label, id) => {
      base = await startStub();
      const spec = JSON.stringify({ match: 'dot-id-intent', json: { a: 1 } });

      const put = await sendRaw('PUT', `/__admin/scripts/${id}`, spec);
      const del = await sendRaw('DELETE', `/__admin/scripts/${id}`);

      for (const reply of [put, del]) {
        expect(reply.status).toBe(400);
        expect(reply.body).toMatchObject({ ok: false, error: expect.stringContaining('script id must be') });
      }
      expect((await chat('Resolve "dot-id-intent"')).status).toBe(400);
    });

    test.each([
      ['starts with two dots', '..x'],
      ['ends with two dots', 'x..'],
      ['is three dots', '...'],
      ['starts with a dot', '.hidden'],
      ['has a dot inside', 'a.b'],
    ])('an id that %s is not a dot-segment and is accepted by PUT and removed by DELETE', async (_label, id) => {
      base = await startStub();

      expect((await sendRaw('PUT', `/__admin/scripts/${id}`, JSON.stringify({ match: 'dotted-id-intent', json: { dotted: true } }))).status).toBe(200);
      expect(contentOf(await chat('Resolve "dotted-id-intent"'))).toBe(JSON.stringify({ dotted: true }));
      expect((await sendRaw('DELETE', `/__admin/scripts/${id}`)).status).toBe(200);
      expect((await chat('Resolve "dotted-id-intent"')).status).toBe(400);
    });
  });

  // -------------------------------------------------------------------------------------
  // delayMs
  // -------------------------------------------------------------------------------------

  describe('delayMs limit', () => {
    test('30000 is accepted (the script is registered; the test does not wait for it)', async () => {
      base = await startStub();
      const reply = await putScript('delay-max', { match: 'delay-max-intent', json: { a: 1 }, delayMs: MAX_DELAY_MS });
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ ok: true });
    });

    test.each([
      ['30001', MAX_DELAY_MS + 1],
      ['2147483647 (about 24.8 days)', 2_147_483_647],
      ['Number.MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER],
    ])('a delayMs of %s is rejected as malformed with 400 and a failure acknowledgement, and nothing is stored', async (_label, delayMs) => {
      base = await startStub();

      const reply = await putScript('delay-over', { match: 'delay-over-intent', json: { a: 1 }, delayMs });

      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject(FAILURE_ACK);
      expect((await chat('Resolve "delay-over-intent"')).status).toBe(400);
    });

    test('a replacement with an excessive delayMs is rejected and leaves the script already registered in place', async () => {
      base = await startStub();
      await putScript('delay-keep', { match: 'delay-keep-intent', json: { original: true } });

      const rejected = await putScript('delay-keep', { match: 'delay-keep-intent', json: { a: 1 }, delayMs: MAX_DELAY_MS + 1 });

      expect(rejected.status).toBe(400);
      expect(contentOf(await chat('Resolve "delay-keep-intent"'))).toBe(JSON.stringify({ original: true }));
    });

    test('the maximum is an option: with maxDelayMs 100, 100 is accepted and applied, 101 is rejected', async () => {
      base = await startStub({ maxDelayMs: 100 });

      expect((await putScript('delay-opt-over', { match: 'delay-opt-over-intent', json: { a: 1 }, delayMs: 101 })).status).toBe(400);
      expect((await putScript('delay-opt-ok', { match: 'delay-opt-ok-intent', json: { a: 1 }, delayMs: 100 })).status).toBe(200);
      const begun = performance.now();
      expect((await chat('Resolve "delay-opt-ok-intent"')).status).toBe(200);
      expect(performance.now() - begun).toBeGreaterThanOrEqual(95);
    });
  });

  // -------------------------------------------------------------------------------------
  // What a recorded call keeps
  // -------------------------------------------------------------------------------------

  describe('recorded calls are bounded field by field', () => {
    test('a 100 KiB user message is recorded as its first 8192 characters', async () => {
      base = await startStub();
      await putScript('trunc-message', { match: 'trunc-message-intent', json: { ok: 1 } });
      const user = `Resolve "trunc-message-intent" ${'z'.repeat(100 * KIB)}`;

      expect((await chat(user)).status).toBe(200);

      const [call] = callsOf(await readCalls('trunc-message'));
      expect(call.lastUserMessage).toHaveLength(8192);
      expect(call.lastUserMessage).toBe(user.slice(0, 8192));
    });

    test('a user message of exactly 8192 characters is recorded whole', async () => {
      base = await startStub();
      await putScript('edge-message', { match: 'edge-message-intent', json: { ok: 1 } });
      const user = `Resolve "edge-message-intent" ${'z'.repeat(8192)}`.slice(0, 8192);

      await chat(user);

      expect(callsOf(await readCalls('edge-message'))[0].lastUserMessage).toBe(user);
    });

    test('the longest-match rule still sees the whole message, not the recorded prefix', async () => {
      base = await startStub();
      await putScript('late-match', { match: 'needle-at-the-end', json: { found: true } });

      const reply = await chat(`${'z'.repeat(20 * KIB)} needle-at-the-end`);

      expect(reply.status).toBe(200);
      expect(contentOf(reply)).toBe(JSON.stringify({ found: true }));
    });

    test('a model name of 1000 characters is recorded as 200, and one of 200 is recorded whole', async () => {
      base = await startStub();
      await putScript('trunc-model', { match: 'trunc-model-intent', json: { ok: 1 } });
      const long = 'm'.repeat(1000);
      const exact = 'n'.repeat(200);

      await chat('Resolve "trunc-model-intent"', { model: long });
      await chat('Resolve "trunc-model-intent"', { model: exact });

      const calls = callsOf(await readCalls('trunc-model'));
      expect(calls.map((call) => call.model)).toEqual([long.slice(0, 200), exact]);
    });

    test('at most 50 tool names of at most 200 characters each are recorded', async () => {
      base = await startStub();
      await putScript('trunc-tools', { match: 'trunc-tools-intent', json: { ok: 1 } });
      const names = Array.from({ length: 60 }, (_, i) => `tool-${i}-${'t'.repeat(300)}`);

      await chat('Resolve "trunc-tools-intent"', { tools: names });

      const [call] = callsOf(await readCalls('trunc-tools'));
      expect(call.tools).toHaveLength(50);
      expect(call.tools).toEqual(names.slice(0, 50).map((name) => name.slice(0, 200)));
    });

    test('an unmatched request is bounded the same way', async () => {
      base = await startStub();
      const user = `nobody-scripted-this ${'u'.repeat(100 * KIB)}`;

      expect((await chat(user, { model: 'q'.repeat(1000) })).status).toBe(400);

      const [call] = callsOf(await readCalls('unmatched'));
      expect(call.lastUserMessage).toHaveLength(8192);
      expect(call.model).toHaveLength(200);
    });
  });

  // -------------------------------------------------------------------------------------
  // The memory a recorded call keeps (audit A-004)
  //
  // Truncating with String.prototype.slice does not bound memory: in V8 a slice of a large string is a
  // SlicedString that keeps the WHOLE parent alive, here the parsed ~1 MiB request field. 100 scripts by 50 calls
  // by near-1 MiB requests could pin about 5 GiB in a 512 MiB pod. The recorded fields must be independent copies.
  // Vitest has no `gc`, so the measurement runs in a child process started with --expose-gc that loads the stub
  // in-process, sends the requests, forces a GC and prints how much the heap grew.
  // -------------------------------------------------------------------------------------

  describe('the memory kept for recorded calls does not depend on the size of the requests', () => {
    // Each request carries about 0.9 MiB (under the 1 MiB limit) in ONE field: the user message, the model name,
    // or 20 tool names of 40 KiB. The 128 requests are spread over 4 scripts (32 calls each, under the 50 kept per
    // script) so that every recorded call is kept (the unmatched ones share one list of 50). Measured on Node 26,
    // growth of the heap after the GC: with `slice` 100.6 (tool names), 112.9 (message) and 113.8 (model) MiB, and
    // 43.4 MiB for the unmatched message (only its newest 50 calls are kept), about the size of the requests kept;
    // with independent copies 0.4 to 1.4 MiB, which is the truncated fields themselves (33 calls of 8 KiB, 200
    // characters, 20 names of 200 characters) plus noise.
    const HEAP_PROBE = [
      `'use strict';`,
      `const http = require('node:http');`,
      `const { createServer } = require(process.env.STUB_PATH);`,
      `const FIELD = process.env.FIELD;`,
      `const REQUESTS = Number(process.env.REQUESTS);`,
      `const SCRIPTS = 4;`,
      `const BIG = 900 * 1024;`,
      `const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });`,
      `const server = createServer();`,
      `let port = 0;`,
      `function call(method, path, body) {`,
      `  return new Promise((resolve, reject) => {`,
      `    const payload = body === undefined ? undefined : JSON.stringify(body);`,
      `    const req = http.request({ agent, host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json' } }, (res) => {`,
      `      const chunks = [];`,
      `      res.on('data', (chunk) => chunks.push(chunk));`,
      `      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));`,
      `    });`,
      `    req.on('error', reject);`,
      `    req.end(payload);`,
      `  });`,
      `}`,
      `function request(i) {`,
      `  const big = 'z'.repeat(BIG);`,
      `  const small = 'Resolve "heap-intent-' + (i % SCRIPTS) + '" ' + i;`,
      `  const body = { model: 'probe-model', messages: [{ role: 'system', content: 's' }, { role: 'user', content: small }] };`,
      `  if (FIELD === 'message') body.messages[1].content = small + ' ' + big;`,
      `  if (FIELD === 'unmatched') body.messages[1].content = 'nobody-scripted-' + i + ' ' + big;`,
      `  if (FIELD === 'model') body.model = 'model-' + i + '-' + big;`,
      `  if (FIELD === 'tools') {`,
      `    body.tools = Array.from({ length: 20 }, (_, j) => ({ type: 'function', function: { name: 't' + j + '-' + i + '-' + 'n'.repeat(40 * 1024), parameters: { type: 'object', properties: {} } } }));`,
      `  }`,
      `  return body;`,
      `}`,
      `async function settledHeap() {`,
      `  for (let n = 0; n < 3; n++) {`,
      `    await new Promise((resolve) => setImmediate(resolve));`,
      `    global.gc();`,
      `  }`,
      `  return process.memoryUsage().heapUsed;`,
      `}`,
      `server.listen(0, '127.0.0.1', async () => {`,
      `  port = server.address().port;`,
      `  for (let k = 0; k < SCRIPTS; k++) await call('PUT', '/__admin/scripts/heap-' + k, { match: 'heap-intent-' + k, json: { k } });`,
      `  await call('POST', '/v1/chat/completions', request(0));`,
      `  const before = await settledHeap();`,
      `  for (let i = 0; i < REQUESTS; i++) {`,
      `    const reply = await call('POST', '/v1/chat/completions', request(i));`,
      `    if (reply.status !== (FIELD === 'unmatched' ? 400 : 200)) throw new Error('unexpected status ' + reply.status);`,
      `  }`,
      `  const after = await settledHeap();`,
      `  const recorded = JSON.parse((await call('GET', '/__admin/calls?scriptId=' + (FIELD === 'unmatched' ? 'unmatched' : 'heap-0'))).text).calls;`,
      `  const first = recorded[0];`,
      `  console.log(JSON.stringify({`,
      `    growthMiB: Math.round(((after - before) / 1048576) * 10) / 10,`,
      `    calls: recorded.length,`,
      `    messageLength: first.lastUserMessage.length,`,
      `    modelLength: first.model.length,`,
      `    toolCount: first.tools.length,`,
      `    toolNameMaxLength: Math.max(0, ...first.tools.map((name) => name.length)),`,
      `  }));`,
      `  agent.destroy();`,
      `  server.close();`,
      `  server.closeAllConnections();`,
      `});`,
    ].join('\n');

    interface HeapProbeResult {
      growthMiB: number;
      calls: number;
      messageLength: number;
      modelLength: number;
      toolCount: number;
      toolNameMaxLength: number;
    }

    async function measureHeapGrowth(field: string): Promise<HeapProbeResult> {
      const { stdout } = await execFileAsync(process.execPath, ['--expose-gc', '-e', HEAP_PROBE], {
        env: { ...process.env, STUB_PATH, FIELD: field, REQUESTS: '128' },
        timeout: 60_000,
      });
      const lines = stdout.trim().split('\n');
      return JSON.parse(lines[lines.length - 1]) as HeapProbeResult;
    }

    // At least 13 times the worst copy measured (1.4 MiB) and under half of the smallest slice result (43.4 MiB).
    const HEAP_GROWTH_LIMIT_MIB = 20;

    test.each([
      ['the user message', 'message'],
      ['the user message of an unmatched request', 'unmatched'],
      ['the model name', 'model'],
      ['the tool names', 'tools'],
    ])('128 requests of 0.9 MiB that differ in %s leave the heap under 20 MiB after a forced GC', async (_label, field) => {
      const result = await measureHeapGrowth(field);

      expect(result.growthMiB).toBeLessThan(HEAP_GROWTH_LIMIT_MIB);
      // The record itself is still truncated as before: whole-message matching is untouched, only the copy is new.
      if (field === 'message' || field === 'unmatched') expect(result.messageLength).toBe(8192);
      if (field === 'model') expect(result.modelLength).toBe(200);
      if (field === 'tools') expect(result).toMatchObject({ toolCount: 20, toolNameMaxLength: 200 });
    }, 60_000);

    test('the copy keeps the characters: a recorded message and tool name are equal to the prefix of what was sent, accents and astral characters included', async () => {
      base = await startStub();
      await putScript('copy-chars', { match: 'copy-chars-intent', json: { ok: 1 } });
      const user = `Resolve "copy-chars-intent" café ✓ 日本語 😀 ${'é'.repeat(9000)}`;
      const model = `modèle-😀-${'m'.repeat(500)}`;
      const tool = `outil-😀-${'t'.repeat(500)}`;

      await chat(user, { model, tools: [tool] });

      const [call] = callsOf(await readCalls('copy-chars'));
      expect(call.lastUserMessage).toBe(user.slice(0, 8192));
      expect(call.model).toBe(model.slice(0, 200));
      expect(call.tools).toEqual([tool.slice(0, 200)]);
    });
  });

  // -------------------------------------------------------------------------------------
  // The memory a delayed answer holds while it waits (audit A-006)
  //
  // The completion handler used to keep the request body text, the parsed request and the full message in its activation
  // across `await waitUnlessClientGone(...)`: in V8 the registers of a suspended async function stay alive for the whole
  // await, so N concurrent delayed near-1 MiB requests pinned N x (text + parsed object) for up to 30 s (the auditor
  // measured 16 MiB for six of 0.9 MiB). The body is now read, parsed, recorded and matched by an activation that has
  // FINISHED before the delay starts, and the delay is waited by a function that is only given the script and the model.
  // The probe runs in a child started with --expose-gc that loads the stub in-process, parks 8 requests of about 0.9 MiB
  // (a distinct message each, all matching one script with a 5 s delay) and reads the heap after a forced GC while every
  // one of them is still waiting. The client sends Buffers (outside the V8 heap), built before the baseline, so the
  // client adds nothing to the measurement.
  // -------------------------------------------------------------------------------------

  describe('a delayed answer does not hold the request it answers', () => {
    const DELAYED_HEAP_PROBE = [
      `'use strict';`,
      `const http = require('node:http');`,
      `const { createServer } = require(process.env.STUB_PATH);`,
      `const REQUESTS = 8;`,
      `const BIG = 900 * 1024;`,
      `const server = createServer();`,
      `let port = 0;`,
      `function call(method, path, body) {`,
      `  return new Promise((resolve, reject) => {`,
      `    const payload = body === undefined ? undefined : JSON.stringify(body);`,
      `    const req = http.request({ agent: false, host: '127.0.0.1', port, method, path, headers: { 'content-type': 'application/json', connection: 'close' } }, (res) => {`,
      `      const chunks = [];`,
      `      res.on('data', (chunk) => chunks.push(chunk));`,
      `      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));`,
      `    });`,
      `    req.on('error', reject);`,
      `    req.end(payload);`,
      `  });`,
      `}`,
      `function payloadOf(i) {`,
      `  const user = 'Resolve "delayed-heap-intent" ' + i + ' ' + String.fromCharCode(97 + i).repeat(BIG);`,
      `  return Buffer.from(JSON.stringify({ model: 'probe-model', messages: [{ role: 'system', content: 's' }, { role: 'user', content: user }] }));`,
      `}`,
      `async function settledMemory() {`,
      `  for (let n = 0; n < 3; n++) {`,
      `    await new Promise((resolve) => setImmediate(resolve));`,
      `    global.gc();`,
      `  }`,
      `  const usage = process.memoryUsage();`,
      `  return usage.heapUsed + usage.arrayBuffers;`,
      `}`,
      `server.listen(0, '127.0.0.1', async () => {`,
      `  port = server.address().port;`,
      `  await call('PUT', '/__admin/scripts/delayed-heap', { match: 'delayed-heap-intent', json: { ok: 1 }, delayMs: 5000 });`,
      `  const payloads = Array.from({ length: REQUESTS }, (_, i) => payloadOf(i));`,
      `  const before = await settledMemory();`,
      `  let answered = 0;`,
      `  const pending = payloads.map((payload) => {`,
      `    const req = http.request({ agent: false, host: '127.0.0.1', port, method: 'POST', path: '/v1/chat/completions', headers: { 'content-type': 'application/json' } }, (res) => {`,
      `      answered++;`,
      `      res.resume();`,
      `    });`,
      `    req.on('error', () => undefined);`,
      `    req.end(payload);`,
      `    return req;`,
      `  });`,
      `  let recorded = [];`,
      `  const deadline = Date.now() + 20000;`,
      `  while (recorded.length < REQUESTS) {`,
      `    if (Date.now() > deadline) throw new Error('only ' + recorded.length + ' of ' + REQUESTS + ' calls were recorded');`,
      `    await new Promise((resolve) => setTimeout(resolve, 10));`,
      `    recorded = JSON.parse((await call('GET', '/__admin/calls?scriptId=delayed-heap')).text).calls;`,
      `  }`,
      `  const after = await settledMemory();`,
      `  console.log(JSON.stringify({`,
      `    growthMiB: Math.round(((after - before) / 1048576) * 10) / 10,`,
      `    answered,`,
      `    calls: recorded.length,`,
      `    messageLengths: recorded.map((call) => call.lastUserMessage.length),`,
      `  }));`,
      `  for (const req of pending) req.destroy();`,
      `  server.close();`,
      `  server.closeAllConnections();`,
      `});`,
    ].join('\n');

    interface DelayedHeapResult {
      growthMiB: number;
      answered: number;
      calls: number;
      messageLengths: number[];
    }

    // The memory counted is the V8 heap plus the ArrayBuffers (the raw body chunks are Buffers, outside the heap, and a
    // request that keeps its read closure alive keeps them too). Growth with 8 x 0.9 MiB in flight, measured on Node 26
    // and on Node 20.20.2 (node:20-alpine): the old handler 21.9 and 21.6 MiB; only splitting the function, with the
    // old readBody (whose listeners keep the chunks and the text alive through the request), 7.8 and 14.5 MiB; the fixed
    // stub 0.8 and 0.4 MiB (the 8 recorded copies of 8 KiB plus noise). 6 MiB is 7 times the fixed value and under both
    // half-fixes, so each of the two changes is pinned.
    const DELAYED_HEAP_GROWTH_LIMIT_MIB = 6;

    test('8 concurrent delayed requests of 0.9 MiB are all recorded and still waiting, yet the heap and buffers hold under 6 MiB of growth after a forced GC', async () => {
      const { stdout, stderr } = await execFileAsync(process.execPath, ['--expose-gc', '-e', DELAYED_HEAP_PROBE], {
        env: { ...process.env, STUB_PATH },
        timeout: 60_000,
      });

      const lines = stdout.trim().split('\n');
      const result = JSON.parse(lines[lines.length - 1]) as DelayedHeapResult;
      expect(result.calls).toBe(8);
      // Every delay (5 s) was still pending when the heap was read, so nothing had been answered and released by then.
      expect(result.answered).toBe(0);
      expect(result.messageLengths).toEqual(Array.from({ length: 8 }, () => 8192));
      expect(result.growthMiB).toBeLessThan(DELAYED_HEAP_GROWTH_LIMIT_MIB);
      expect(stderr).toBe('');
    }, 60_000);

    test('behaviour is unchanged: the call is recorded before the delay, a delayed answer is still written once it has elapsed, and the matching still uses the whole message', async () => {
      base = await startStub();
      // The delay is long (1 s) so that "recorded before the delay ends" tolerates a stall of most of a second (a GC pause
      // or a scheduling hiccup on a loaded CI runner) before the first successful poll, and the 950 ms bounds still sit
      // 50 ms inside the delay on both sides.
      const DELAY_MS = 1_000;
      const BOUND_MS = DELAY_MS - 50;
      await putScript('delayed-same', { match: 'delayed-same-intent', json: { still: 'answered' }, delayMs: DELAY_MS });
      const filler = 'q'.repeat(20_000);

      const begun = performance.now();
      const pending = chat(`${filler} Resolve "delayed-same-intent" ${filler}`);
      while (callsOf(await readCalls('delayed-same')).length === 0) {
        if (performance.now() - begun > 5_000) throw new Error('the call was not recorded while its answer was still delayed');
        await sleep(5);
      }
      expect(performance.now() - begun).toBeLessThan(BOUND_MS);
      const reply = await pending;

      expect(performance.now() - begun).toBeGreaterThanOrEqual(BOUND_MS);
      expect(reply.status).toBe(200);
      expect(contentOf(reply)).toBe(JSON.stringify({ still: 'answered' }));
      expect(callsOf(await readCalls('delayed-same'))[0].lastUserMessage).toHaveLength(8192);
    });
  });

  // -------------------------------------------------------------------------------------
  // Options (review R-004)
  // -------------------------------------------------------------------------------------

  describe('createServer options', () => {
    // Node treats requestTimeout 0 and headersTimeout 0 as DISABLED, so a 0 must not get through (R-004); every
    // numeric option except maxDelayMs (0 means "no delay allowed") needs a positive integer.
    const POSITIVE_INTEGER_OPTIONS = ['requestTimeoutMs', 'maxAdminBodyBytes', 'maxChatBodyBytes', 'maxScripts', 'maxConnections'];
    const NOT_INTEGERS: Array<[string, unknown]> = [
      ['a negative integer', -1],
      ['a non-integer', 1.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['a numeric string', '1000'],
      ['null', null],
      ['a boolean', true],
      ['an object', {}],
    ];

    function constructionError(options: unknown): Error | undefined {
      try {
        loadStub().createServer(options as StubOptions);
      } catch (error) {
        return error as Error;
      }
      return undefined;
    }

    test.each(POSITIVE_INTEGER_OPTIONS.flatMap((option) => [[option, '0', 0] as [string, string, unknown], ...NOT_INTEGERS.map(([label, value]) => [option, label, value] as [string, string, unknown])]))(
      '%s of %s is rejected with a RangeError that names the option',
      (option, _label, value) => {
        const error = constructionError({ [option]: value });

        expect(error?.name).toBe('RangeError');
        expect(error?.message).toContain(option);
      },
    );

    test.each(NOT_INTEGERS)('maxDelayMs of %s is rejected with a RangeError that names the option', (_label, value) => {
      const error = constructionError({ maxDelayMs: value });

      expect(error?.name).toBe('RangeError');
      expect(error?.message).toContain('maxDelayMs');
    });

    test('maxDelayMs may be 0: no delay is allowed, so a script with delayMs 0 is accepted and one with delayMs 1 is rejected', async () => {
      expect(constructionError({ maxDelayMs: 0 })).toBeUndefined();
      base = await startStub({ maxDelayMs: 0 });

      expect((await putScript('no-delay-ok', { match: 'no-delay-intent', json: { a: 1 }, delayMs: 0 })).status).toBe(200);
      expect((await putScript('no-delay-over', { match: 'no-delay-over-intent', json: { a: 1 }, delayMs: 1 })).status).toBe(400);
    });

    test('an unknown option is a TypeError that names it, so a typo cannot silently leave a limit at its default', () => {
      const error = constructionError({ requestTimeout: 100 });

      expect(error?.name).toBe('TypeError');
      expect(error?.message).toContain('requestTimeout');
    });

    test('positive values are accepted and reach the server; an option left undefined keeps its default', () => {
      const created = loadStub().createServer({ requestTimeoutMs: 1, maxAdminBodyBytes: 1, maxChatBodyBytes: 1, maxScripts: 1, maxDelayMs: 1, maxConnections: 1 });
      expect(created.requestTimeout).toBe(1);
      expect(created.headersTimeout).toBe(1);
      expect(created.maxConnections).toBe(1);

      const defaults = loadStub().createServer({ requestTimeoutMs: undefined, maxConnections: undefined });
      expect(defaults.requestTimeout).toBe(30_000);
      expect(defaults.headersTimeout).toBe(10_000);
      expect(defaults.maxConnections).toBe(64);
    });
  });

  // -------------------------------------------------------------------------------------
  // The number of connections (audit A-005)
  // -------------------------------------------------------------------------------------

  describe('connection cap', () => {
    const HEALTH_REQUEST = 'GET /health HTTP/1.1\r\nHost: stub\r\n\r\n';
    const served = (raw: RawExchange): number => raw.received().split('HTTP/1.1 200 OK').length - 1;

    /** Open `count` connections and prove the server accepted and served every one. */
    async function openServed(count: number): Promise<RawExchange[]> {
      const held = await Promise.all(Array.from({ length: count }, () => openRaw(base)));
      for (const raw of held) raw.socket.write(HEALTH_REQUEST);
      await Promise.all(held.map((raw) => withDeadline(raw.answered, 15_000, 'a connection under the cap was not served')));
      return held;
    }

    async function waitForConnectionCount(target: Server, expected: number): Promise<void> {
      const deadline = Date.now() + 10_000;
      while ((await connectionCount(target)) !== expected) {
        if (Date.now() > deadline) throw new Error(`the server did not reach ${expected} open connections`);
        await sleep(10);
      }
    }

    /** At the cap: one more connection is refused, the held ones are still served, and freeing slots lets new ones in. */
    async function exerciseCap(cap: number): Promise<void> {
      const held = await openServed(cap);
      expect(await connectionCount(lastStarted())).toBe(cap);

      const extra = await openRaw(base);
      extra.socket.write(HEALTH_REQUEST);
      await withDeadline(extra.closed, 10_000, 'the connection over the cap was not closed');
      expect(extra.received()).toBe('');

      for (const raw of held) raw.socket.write(HEALTH_REQUEST);
      await waitUntil(() => held.every((raw) => served(raw) === 2), 15_000, 'a connection that was already open stopped being served once the cap was hit');

      held[0].socket.destroy();
      held[1].socket.destroy();
      await waitForConnectionCount(lastStarted(), cap - 2);
      const again = await openRaw(base);
      again.socket.write(HEALTH_REQUEST);
      await withDeadline(again.answered, 10_000, 'a new connection was refused after slots were freed');
      expect(parseRawResponse(again.received()).status).toBe(200);
    }

    test('the default is 64 connections and it is an option', () => {
      expect(loadStub().createServer().maxConnections).toBe(64);
      expect(loadStub().createServer({ maxConnections: 7 }).maxConnections).toBe(7);
    });

    test('with maxConnections 3 the 4th connection is closed without an answer, the 3 held ones are still served, and freed slots are usable again', async () => {
      base = await startStub({ maxConnections: 3 });

      await exerciseCap(3);
    });

    // 64 client sockets plus 64 server sockets in this process: about 130 descriptors, so skip where the soft limit
    // is below 512 or unknown (non-Linux); the 3-connection test above covers the logic everywhere.
    const softFileLimit = ((): number => {
      try {
        const match = /^Max open files\s+(\d+)/m.exec(readFileSync('/proc/self/limits', 'utf8'));
        return match ? Number(match[1]) : 0;
      } catch {
        return 0;
      }
    })();

    test.skipIf(softFileLimit < 512)('by default 64 connections are served at once, the 65th is closed without an answer, and the 64 are still served', async () => {
      base = await startStub();

      await exerciseCap(64);
    }, 60_000);
  });

  // -------------------------------------------------------------------------------------
  // A client that goes away while its answer is delayed (audit A-005)
  // -------------------------------------------------------------------------------------

  describe('a client that goes away while its answer is delayed', () => {
    function chatRequestBytes(user: string): string {
      const payload = JSON.stringify(chatBody(user));
      return `POST /v1/chat/completions HTTP/1.1\r\nHost: stub\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`;
    }

    async function waitForCall(scriptId: string): Promise<void> {
      const deadline = Date.now() + 10_000;
      while (callsOf(await readCalls(scriptId)).length === 0) {
        if (Date.now() > deadline) throw new Error(`the stub never recorded a call for ${scriptId}`);
        await sleep(10);
      }
    }

    test('the stub keeps serving, writes nothing to the gone client and logs no error once the delay has elapsed', async () => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        base = await startStub();
        // The client must be gone BEFORE the delay ends, so the delay (1 s) leaves room for a stall of most of a second
        // between the call being recorded and the destroy; the wait after the destroy then has to outlast what is left
        // of that delay, so the check really is made after the delay has elapsed.
        await putScript('gone-slow', { match: 'gone-slow-intent', json: { slow: true }, delayMs: 1_000 });
        await putScript('gone-fast', { match: 'gone-fast-intent', json: { fast: true } });
        const raw = await openRaw(base);
        raw.socket.write(chatRequestBytes('Resolve "gone-slow-intent"'));
        await waitForCall('gone-slow');

        await sleep(50);
        raw.socket.destroy();
        await sleep(1_300);

        expect(raw.received()).toBe('');
        expect(errors).not.toHaveBeenCalled();
        expect(contentOf(await chat('Resolve "gone-fast-intent"'))).toBe(JSON.stringify({ fast: true }));
        expect(callsOf(await readCalls('gone-slow'))).toHaveLength(1);
      } finally {
        errors.mockRestore();
      }
    });

    // The scripted delay is 8 s. A stub that only waits (setTimeout) keeps its timer, and so the whole process, alive
    // for those 8 s after its client is gone and its server is closed; one that cancels the wait on the client's
    // disconnect lets the process end at once. The child loads the stub in-process, so nothing else holds it open.
    const CANCEL_PROBE = [
      `'use strict';`,
      `const net = require('node:net');`,
      `const http = require('node:http');`,
      `const started = Date.now();`,
      `const { createServer } = require(process.env.STUB_PATH);`,
      `const server = createServer();`,
      `const result = {};`,
      `process.on('exit', () => {`,
      `  result.exitedAfterMs = Date.now() - started;`,
      `  console.log(JSON.stringify(result));`,
      `});`,
      `function call(method, path, body) {`,
      `  return new Promise((resolve, reject) => {`,
      `    const payload = body === undefined ? undefined : JSON.stringify(body);`,
      `    const req = http.request({ agent: false, host: '127.0.0.1', port: server.address().port, method, path, headers: { 'content-type': 'application/json', connection: 'close' } }, (res) => {`,
      `      const chunks = [];`,
      `      res.on('data', (chunk) => chunks.push(chunk));`,
      `      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));`,
      `    });`,
      `    req.on('error', reject);`,
      `    req.end(payload);`,
      `  });`,
      `}`,
      `server.listen(0, '127.0.0.1', async () => {`,
      `  await call('PUT', '/__admin/scripts/slow', { match: 'slow-intent', json: { a: 1 }, delayMs: 8000 });`,
      `  const socket = net.connect(server.address().port, '127.0.0.1');`,
      `  socket.on('error', () => undefined);`,
      `  const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'slow-intent' }] });`,
      `  socket.write('POST /v1/chat/completions HTTP/1.1\\r\\nHost: stub\\r\\nContent-Type: application/json\\r\\nContent-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);`,
      `  for (;;) {`,
      `    const calls = JSON.parse((await call('GET', '/__admin/calls?scriptId=slow')).text).calls;`,
      `    if (calls.length > 0) break;`,
      `    await new Promise((resolve) => setTimeout(resolve, 10));`,
      `  }`,
      `  await new Promise((resolve) => setTimeout(resolve, 50));`,
      `  socket.destroy();`,
      `  result.healthStatus = (await call('GET', '/health')).status;`,
      `  server.close();`,
      `  server.closeAllConnections();`,
      `});`,
    ].join('\n');

    test('the pending delay is released as soon as the client disconnects: a process that closed its server exits at once, not after the 8 s delay', async () => {
      const { stdout, stderr } = await execFileAsync(process.execPath, ['-e', CANCEL_PROBE], { env: { ...process.env, STUB_PATH }, timeout: 30_000 });

      const lines = stdout.trim().split('\n');
      const result = JSON.parse(lines[lines.length - 1]) as { healthStatus: number; exitedAfterMs: number };
      expect(result.healthStatus).toBe(200);
      expect(result.exitedAfterMs).toBeLessThan(3000);
      expect(stderr).toBe('');
    }, 40_000);
  });
});

// ---------------------------------------------------------------------------------------
// Run directly with node (how the pod starts it: `node stub-ai-provider-server.js`)
// ---------------------------------------------------------------------------------------

/** The resident set size of a process in bytes, from /proc (Linux). */
function rssBytes(pid: number): number {
  const match = /^VmRSS:\s+(\d+) kB$/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'));
  if (!match) throw new Error(`no VmRSS for process ${pid}`);
  return Number(match[1]) * KIB;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function externalIPv4(): string | undefined {
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) return address.address;
    }
  }
  return undefined;
}

describe('stub-ai-provider-server: run directly with node', () => {
  let child: ChildProcess | undefined;

  afterEach(() => {
    for (const socket of rawSockets.splice(0)) socket.destroy();
    child?.kill('SIGKILL');
    child = undefined;
  });

  async function startDirect(): Promise<number> {
    const port = await freePort();
    let output = '';
    const spawned = spawn(process.execPath, [STUB_PATH], { env: { ...process.env, AI_STUB_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child = spawned;
    spawned.stdout?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    spawned.stderr?.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const deadline = Date.now() + 10_000;
    for (;;) {
      if (spawned.exitCode !== null) throw new Error(`the stub exited with code ${spawned.exitCode} before it listened: ${output}`);
      try {
        if ((await fetch(`http://127.0.0.1:${port}/health`)).status === 200) return port;
      } catch {
        // not listening yet
      }
      if (Date.now() > deadline) throw new Error(`the stub did not answer /health within 10 s: ${output}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  test('listens on AI_STUB_PORT and serves /health and a scripted completion', async () => {
    const port = await startDirect();
    const url = `http://127.0.0.1:${port}`;

    expect((await send('GET', '/health', undefined, { base: url })).status).toBe(200);
    expect((await send('PUT', '/__admin/scripts/direct-1', { match: 'direct-intent', json: { direct: true } }, { base: url })).body).toMatchObject({ ok: true });
    const reply = await send('POST', '/v1/chat/completions', chatBody('Resolve "direct-intent"'), { base: url });
    expect(reply.status).toBe(200);
    expect(contentOf(reply)).toBe(JSON.stringify({ direct: true }));
  });

  test.skipIf(externalIPv4() === undefined)('listens on all interfaces (0.0.0.0), so the kubelet probes and other pods can reach it', async () => {
    const port = await startDirect();
    const reply = await send('GET', '/health', undefined, { base: `http://${externalIPv4()}:${port}` });
    expect(reply.status).toBe(200);
  });

  // The server runs in its own process here so its memory can be measured on its own: in-process the sender's
  // buffers would be counted too. All 200 MiB are sent, past the 413 (the stub reads and discards them).
  //
  // The bound is a fraction of the bytes streamed, because that is what separates the two behaviours: a stub that holds
  // the body it is sent has the whole body resident, so it grows by at least 200 MiB, and one that discards it does not.
  // RSS growth of the stub process for this stream, measured (the CI run of this file failed a 64 MiB bound at 74.6 MiB
  // on Node 24, with the whole unit suite running at once):
  //   the bounded stub   Node 26: idle 26.9-28.8 MiB, under 32 busy loops 27.0-34.9, pinned to a CPU shared with 8 busy
  //                      loops up to 38.1, beside 4 parallel copies of this file 17.5-29.3, beside tests/unit/ci and a
  //                      second copy of this file 16.6-29.0; Node 24.19: idle 31.9-44.1, under 32 busy loops 33.4-47.5
  //   a reader that buffers the body with no limit      608-613 MiB on Node 26 and 24 (idle and under 32 busy loops)
  //   one that buffers it all and answers 413 at the end   207-213 MiB on Node 26 and 24 (the least a body-holding stub can show)
  // 160 MiB (80% of the stream) is 2.1 times the CI run's 74.6 MiB and 3.4 times the worst local value, and under what any
  // stub that holds the body shows.
  const STREAMED_BYTES = 200 * MIB;
  const MAX_GROWTH_BYTES = 0.8 * STREAMED_BYTES;
  test.skipIf(process.platform !== 'linux')('streaming 200 MiB at the completion route is answered 413 and the stub process grows by less than 160 MiB, not by the 200 MiB a stub that held the body would', async () => {
    const port = await startDirect();
    const url = `http://127.0.0.1:${port}`;
    const pid = child?.pid;
    if (pid === undefined) throw new Error('the stub process has no pid');
    const before = rssBytes(pid);
    const raw = await openRaw(url);

    raw.socket.write(chunkedHead('POST', '/v1/chat/completions'));
    const sent = await streamChunkedBody(raw, STREAMED_BYTES, { stopWhenAnswered: false });
    await withDeadline(raw.answered, 30_000, 'the stub never answered');
    const grown = rssBytes(pid) - before;

    expect(sent).toBeGreaterThanOrEqual(STREAMED_BYTES);
    expect(parseRawResponse(raw.received()).status).toBe(413);
    expect(grown).toBeLessThan(MAX_GROWTH_BYTES);
    expect((await send('GET', '/health', undefined, { base: url })).status).toBe(200);
  }, 60_000);

  test('requiring the module does not start a listener', async () => {
    const port = await freePort();
    const script = [
      `require(${JSON.stringify(STUB_PATH)});`,
      `console.log('loaded');`,
      `setTimeout(() => {`,
      `  require('node:http')`,
      `    .get({ host: '127.0.0.1', port: ${port}, path: '/health' }, (res) => { console.log('listening ' + res.statusCode); process.exit(0); })`,
      `    .on('error', () => { console.log('refused'); process.exit(0); });`,
      `}, 500);`,
    ].join('\n');

    const { stdout } = await execFileAsync(process.execPath, ['-e', script], { env: { ...process.env, AI_STUB_PORT: String(port) }, timeout: 15_000 });

    expect(stdout.trim().split('\n')).toEqual(['loaded', 'refused']);
  });
});
