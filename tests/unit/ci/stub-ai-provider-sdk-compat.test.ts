/**
 * The deterministic AI provider stub against the REAL provider code and the REAL AI SDK
 * (OpenSpec change add-ai-provider-stub-for-integration-tests, design D1, D4 and D8; GitHub issue #241).
 *
 * Nothing here mocks `ai` or `@ai-sdk/openai`. The existing provider tests mock both entirely
 * (tests/unit/core/providers/custom-headers-base-url.test.ts:23-46), so nothing else proves that the
 * stub's wire format is one the SDK accepts: @ai-sdk/openai 3.0.73 needs choices[0].index and
 * choices[0].message, and a response without them is a non-retryable "Invalid JSON response" that
 * would make every scripted call look like a provider failure.
 *
 * The test starts the stub on an ephemeral port, registers scripts through its admin API, selects it
 * the way the integration runner does (AI_PROVIDER=custom, AI_MODEL, AI_PROVIDER_KEY,
 * AI_PROVIDER_BASE_URL), builds the provider with createAIProvider() and calls toolLoop() with the
 * same shape resolveIntent uses (src/tools/intent-resolution.ts:2351-2365) and sendMessage().
 *
 * To assert the raw request the stub receives (message order, string content, no `stream`), the
 * provider is pointed at a recording proxy that forwards each request to the stub unchanged. That
 * keeps the check independent of how the stub itself reads requests.
 *
 * The stub is plain CommonJS and tsconfig.test.json has no allowJs: it is loaded with createRequire
 * inside the test setup, so a missing stub fails each test by name.
 */

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createAIProvider } from '../../../src/core/ai-provider-factory';
import type { AIProvider, ToolLoopConfig } from '../../../src/core/ai-provider.interface';

const STUB_PATH = join(__dirname, '../../integration/infrastructure/stub-ai-provider-server.js');

interface StubModule {
  createServer: () => Server;
}

function loadStub(): StubModule {
  return createRequire(import.meta.url)(STUB_PATH) as StubModule;
}

// ---------------------------------------------------------------------------------------
// Environment: select the stub the way the integration runner does, and restore afterwards
// ---------------------------------------------------------------------------------------

// Every variable createAIProvider() reads that could change which provider or endpoint is built
// (CUSTOM_LLM_BASE_URL takes priority over AI_PROVIDER_BASE_URL; DEBUG_NLP_MS writes debug files).
const ENV_KEYS = ['AI_PROVIDER', 'AI_MODEL', 'AI_PROVIDER_KEY', 'AI_PROVIDER_BASE_URL', 'CUSTOM_LLM_BASE_URL', 'CUSTOM_LLM_HEADERS', 'ANTHROPIC_API_KEY', 'DEBUG_NLP_MS'];

let savedEnv: Array<[string, string | undefined]> = [];

function selectStub(baseURL: string): void {
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.AI_PROVIDER = 'custom';
  process.env.AI_MODEL = 'ai-stub';
  process.env.AI_PROVIDER_KEY = 'ai-stub';
  process.env.AI_PROVIDER_BASE_URL = baseURL;
}

// ---------------------------------------------------------------------------------------
// Servers: the stub, and a recording proxy in front of it
// ---------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

interface ChatMessage {
  role: string;
  content: unknown;
}

interface RecordedRequest {
  method: string;
  url: string;
  body: { model?: string; messages: ChatMessage[]; stream?: unknown; tools?: unknown };
}

interface CallRecord {
  lastUserMessage: string;
  model: string;
  tools: string[];
}

let stub: Server | undefined;
let proxy: Server | undefined;
let stubBase = '';
let proxyBase = '';
let recorded: RecordedRequest[] = [];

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

async function forward(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  recorded.push({ method: request.method ?? '', url: request.url ?? '', body: JSON.parse(raw) as RecordedRequest['body'] });
  const upstream = await fetch(`${stubBase}${request.url ?? ''}`, { method: request.method, headers: { 'content-type': 'application/json' }, body: raw });
  response.writeHead(upstream.status, { 'content-type': 'application/json' });
  response.end(await upstream.text());
}

async function adminPut(id: string, spec: Json): Promise<void> {
  const reply = await fetch(`${stubBase}/__admin/scripts/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(spec) });
  expect(await reply.json()).toMatchObject({ ok: true });
}

async function adminCalls(scriptId: string): Promise<CallRecord[]> {
  const reply = await fetch(`${stubBase}/__admin/calls?scriptId=${encodeURIComponent(scriptId)}`);
  const body = (await reply.json()) as { ok: boolean; calls: CallRecord[] };
  expect(body.ok).toBe(true);
  return body.calls;
}

beforeEach(async () => {
  savedEnv = ENV_KEYS.map((key) => [key, process.env[key]]);
  recorded = [];
  stub = loadStub().createServer();
  stubBase = await listen(stub);
  proxy = createHttpServer((request, response) => {
    forward(request, response).catch((error: unknown) => {
      response.writeHead(502, { 'content-type': 'text/plain' });
      response.end(`recording proxy failed: ${String(error)}`);
    });
  });
  proxyBase = await listen(proxy);
});

afterEach(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  const servers = [proxy, stub];
  proxy = undefined;
  stub = undefined;
  for (const running of servers) if (running?.listening) await close(running);
});

// ---------------------------------------------------------------------------------------
// The calls resolveIntent makes
// ---------------------------------------------------------------------------------------

const SYSTEM_PROMPT = 'You are the intent resolver under test. This system prompt never contains the intent.';

/** The user message resolveIntent builds (src/tools/intent-resolution.ts:2353-2358), for an explicit submit. */
const userMessageFor = (intent: string): string => `Resolve this natural language intent into a structured POST /intentManagement/v5/intent request:\n\n"${intent}"\n\nSubmit: true`;

function loopConfig(intent: string): ToolLoopConfig {
  return {
    systemPrompt: SYSTEM_PROMPT,
    userMessage: userMessageFor(intent),
    tools: [],
    toolExecutor: async () => {
      throw new Error('the stub answers with a final message, so no tool should be called');
    },
    maxIterations: 8,
    operation: 'intent.vector.rag',
  };
}

function providerFor(baseURL: string): AIProvider {
  selectStub(baseURL);
  return createAIProvider();
}

const BASES: Array<[string, string]> = [
  ['with /v1', '/v1'],
  ['without /v1', ''],
];

// An intent with quotes and a parenthesis: the SDK JSON-escapes it, the stub must still match the raw text.
const INTENT = 'Create an intent for "site-a" (priority 5) with sdk-compat-marker';

describe('the stub against the real AI SDK (no mocks)', () => {
  test('createAIProvider() builds the real custom provider for the stub, not a no-op', () => {
    const provider = providerFor(`${proxyBase}/v1`);
    expect(provider.getProviderType()).toBe('custom');
    expect(provider.getModelName()).toBe('ai-stub');
    expect(provider.isInitialized()).toBe(true);
  });

  describe.each(BASES)('base URL %s', (_label, suffix) => {
    test('toolLoop() returns the scripted JSON as the final message of one step', async () => {
      const answer = { resolved: true, nested: { count: 2 }, text: 'with "quotes"' };
      await adminPut('compat-json', { match: INTENT, json: answer });
      const provider = providerFor(`${proxyBase}${suffix}`);

      const result = await provider.toolLoop(loopConfig(INTENT));

      expect(result).toMatchObject({ status: 'success', completionReason: 'investigation_complete', finalMessage: JSON.stringify(answer), iterations: 1, toolCallsExecuted: [] });
    });

    test('toolLoop() sends the system message first, a string last user message with the intent, and no stream', async () => {
      await adminPut('compat-wire', { match: INTENT, json: { ok: true } });
      const provider = providerFor(`${proxyBase}${suffix}`);

      await provider.toolLoop(loopConfig(INTENT));

      expect(recorded).toHaveLength(1);
      const [request] = recorded;
      expect(request.method).toBe('POST');
      expect(request.url).toBe(`${suffix}/chat/completions`);
      expect(request.body.model).toBe('ai-stub');
      expect(request.body.stream).not.toBe(true);
      expect(request.body.messages).toHaveLength(2);
      expect(request.body.messages[0]).toEqual({ role: 'system', content: SYSTEM_PROMPT });
      const last = request.body.messages[request.body.messages.length - 1];
      expect(last.role).toBe('user');
      expect(typeof last.content).toBe('string');
      expect(last.content).toContain(INTENT);
    });

    test('the stub records the intent in the last user message, the model, and no tools', async () => {
      await adminPut('compat-calls', { match: INTENT, json: { ok: true } });
      const provider = providerFor(`${proxyBase}${suffix}`);

      await provider.toolLoop(loopConfig(INTENT));

      expect(await adminCalls('compat-calls')).toMatchObject([{ lastUserMessage: expect.stringContaining(INTENT), model: 'ai-stub', tools: [] }]);
    });

    test('a text script reaches toolLoop() unchanged as the final message, whatever it is', async () => {
      await adminPut('compat-text', { match: INTENT, text: 'this is not json {' });
      const provider = providerFor(`${proxyBase}${suffix}`);

      const result = await provider.toolLoop(loopConfig(INTENT));

      expect(result).toMatchObject({ status: 'success', finalMessage: 'this is not json {' });
    });

    test('sendMessage() returns the scripted content, from a request that ends with the user message', async () => {
      await adminPut('compat-send', { match: 'sdk-send-marker', text: 'a plain scripted reply' });
      const provider = providerFor(`${proxyBase}${suffix}`);

      const response = await provider.sendMessage('Please answer sdk-send-marker', 'sdk-compat');

      expect(response.content).toBe('a plain scripted reply');
      expect(recorded).toHaveLength(1);
      expect(recorded[0].url).toBe(`${suffix}/chat/completions`);
      expect(recorded[0].body.stream).not.toBe(true);
      const last = recorded[0].body.messages[recorded[0].body.messages.length - 1];
      expect(last.role).toBe('user');
      expect(JSON.stringify(last.content)).toContain('sdk-send-marker');
    });

    test('a status script is a provider error: toolLoop() fails with that status, once, without retrying', async () => {
      await adminPut('compat-status', { match: INTENT, status: 400, body: { error: { message: 'scripted provider failure', type: 'invalid_request_error' } } });
      const provider = providerFor(`${proxyBase}${suffix}`);

      const result = await provider.toolLoop(loopConfig(INTENT));

      expect(result).toMatchObject({ status: 'failed', completionReason: 'error', errorStatusCode: 400, finalMessage: expect.stringContaining('scripted provider failure') });
      expect(recorded).toHaveLength(1);
    });

    test('an unscripted intent makes toolLoop() return a failed result, without throwing and without a retry', async () => {
      const provider = providerFor(`${proxyBase}${suffix}`);

      const result = await provider.toolLoop(loopConfig('an intent nobody scripted'));

      expect(result).toMatchObject({ status: 'failed', completionReason: 'error', errorStatusCode: 400, finalMessage: expect.stringContaining('no script matches') });
      expect(recorded).toHaveLength(1);
      expect(await adminCalls('unmatched')).toMatchObject([{ lastUserMessage: expect.stringContaining('an intent nobody scripted'), model: 'ai-stub' }]);
    });
  });

  test('two intents resolved at the same time through the real SDK each get their own scripted answer', async () => {
    await adminPut('compat-concurrent-a', { match: 'concurrent-intent-a', json: { who: 'a' } });
    await adminPut('compat-concurrent-b', { match: 'concurrent-intent-b', json: { who: 'b' } });
    const provider = providerFor(`${proxyBase}/v1`);

    const [a, b] = await Promise.all([provider.toolLoop(loopConfig('concurrent-intent-a')), provider.toolLoop(loopConfig('concurrent-intent-b'))]);

    expect(a).toMatchObject({ status: 'success', finalMessage: JSON.stringify({ who: 'a' }) });
    expect(b).toMatchObject({ status: 'success', finalMessage: JSON.stringify({ who: 'b' }) });
    expect(await adminCalls('compat-concurrent-a')).toHaveLength(1);
    expect(await adminCalls('compat-concurrent-b')).toHaveLength(1);
  });
});
