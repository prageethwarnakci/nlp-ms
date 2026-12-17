/**
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length, design D8, review finding CR-001): with
 * tracing on, a value a tool refuses under the input limits never reaches the tool span, on either transport.
 *
 * A real nlp-ms HTTP server runs with a tracer provider registered globally for this file, exporting to memory. Each
 * case calls a tool over REST or MCP and reads the `execute_tool <tool>` span's `gen_ai.tool.input`:
 * - a refused `sessionId` (257 characters; over REST also an array and an object), `intent` (2,001) or `query` (2,001)
 *   is recorded as a marker, `[refused: 257 characters]` or `[refused: array]`, and no span holds any part of it;
 * - a value at its limit is recorded as sent.
 *
 * REST's `POST /api/v1/nlp/queries` calls the askQueries handler directly, not through the traced tool registry, so it
 * creates no askQueries tool span; its case checks that no span holds the query.
 *
 * The AI provider is left unconfigured, so no case can reach a live AI.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace-node';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { sendRaw, startTestServer, type RawResponse, type TestServer } from './_helpers/http-test-server';

process.env.AI_PROVIDER = 'anthropic';
for (const name of ['ANTHROPIC_API_KEY', 'AI_PROVIDER_KEY', 'CUSTOM_LLM_BASE_URL', 'AI_PROVIDER_BASE_URL']) delete process.env[name];
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));

const RESOLUTIONS = '/api/v1/nlp/resolutions';
const DISPATCHES = '/api/v1/nlp/dispatches';
const INTENT = 'create a surgical slice in Sydney';
const CANARY = 'TRACEREDACTIONCANARY';

/** A string of `length` characters that starts with a distinctive substring, so a case can tell whether any of it is traced. */
const valueOf = (length: number): string => `${CANARY}${'v'.repeat(length - CANARY.length)}`;

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
let testServer: TestServer;

beforeAll(async () => {
  trace.setGlobalTracerProvider(provider);
  testServer = await startTestServer();
});

afterAll(async () => {
  await testServer?.server.stop();
  trace.disable();
  await provider.shutdown();
});

beforeEach(() => {
  exporter.reset();
});

const postJson = (path: string, body: unknown): Promise<RawResponse> => sendRaw(testServer.port, { path, body: Buffer.from(JSON.stringify(body)) });

/** One MCP SDK client session against the test server, calling `name` with `args`. */
async function callOverMcp(name: string, args: Record<string, unknown>): Promise<void> {
  const client = new Client({ name: 'tool-trace-input-redaction-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`${testServer.baseUrl}/`));
  await client.connect(transport);
  try {
    await client.listTools();
    await client.callTool({ name, arguments: args });
  } finally {
    await transport.close();
    await client.close();
  }
}

async function finishedSpans(): Promise<ReadableSpan[]> {
  await provider.forceFlush();
  return exporter.getFinishedSpans();
}

/** The parsed `gen_ai.tool.input` of the one `execute_tool <toolName>` span. */
async function tracedToolInput(toolName: string): Promise<Record<string, unknown>> {
  const spans = (await finishedSpans()).filter((span) => span.name === `execute_tool ${toolName}`);
  expect(spans, `one execute_tool ${toolName} span`).toHaveLength(1);
  const input = spans[0].attributes['gen_ai.tool.input'];
  expect(typeof input).toBe('string');
  return JSON.parse(input as string) as Record<string, unknown>;
}

/** No attribute of any exported span (tool, HTTP or other) holds any part of the canary. */
async function expectNoSpanHolds(text: string): Promise<void> {
  for (const span of await finishedSpans()) {
    expect(JSON.stringify(span.attributes), `span ${span.name}`).not.toContain(text);
  }
}

type Transport = 'REST' | 'MCP';

const call = {
  resolveIntent: (transport: Transport, args: Record<string, unknown>) =>
    transport === 'REST' ? postJson(RESOLUTIONS, args) : callOverMcp('resolveIntent', args),
  dispatchIntent: (transport: Transport, args: Record<string, unknown>) =>
    transport === 'REST' ? postJson(DISPATCHES, args) : callOverMcp('dispatchIntent', args),
  /** Over REST, the knowledge search route, which runs the manageKnowledge tool's search. */
  manageKnowledgeSearch: (transport: Transport, query: string) =>
    transport === 'REST'
      ? fetch(`${testServer.baseUrl}/api/v1/knowledge?q=${query}`).then((response) => response.text())
      : callOverMcp('manageKnowledge', { operation: 'search', query }),
};

describe.each(['REST', 'MCP'] as const)('%s: a refused value is traced as a marker (#345 D8)', (transport) => {
  test('resolveIntent with a 257-character sessionId', async () => {
    await call.resolveIntent(transport, { intent: INTENT, sessionId: valueOf(257) });

    expect(await tracedToolInput('resolveIntent')).toEqual({ intent: INTENT, sessionId: '[refused: 257 characters]' });
    await expectNoSpanHolds(CANARY);
  });

  test('dispatchIntent with a 257-character sessionId', async () => {
    await call.dispatchIntent(transport, { resolveResult: {}, sessionId: valueOf(257) });

    expect(await tracedToolInput('dispatchIntent')).toMatchObject({ resolveResult: {}, sessionId: '[refused: 257 characters]' });
    await expectNoSpanHolds(CANARY);
  });

  test('resolveIntent with a 2,001-character intent', async () => {
    await call.resolveIntent(transport, { intent: valueOf(2001), sessionId: 'session-345' });

    expect(await tracedToolInput('resolveIntent')).toEqual({ intent: '[refused: 2001 characters]', sessionId: 'session-345' });
    await expectNoSpanHolds(CANARY);
  });

  test('the manageKnowledge search with a 2,001-character query', async () => {
    await call.manageKnowledgeSearch(transport, valueOf(2001));

    expect(await tracedToolInput('manageKnowledge')).toMatchObject({ operation: 'search', query: '[refused: 2001 characters]' });
    await expectNoSpanHolds(CANARY);
  });
});

describe('REST: a sessionId that is neither a string nor null is traced by its type (#345 D8)', () => {
  const shapes = [
    ['an array', [CANARY, 's'.repeat(300)], '[refused: array]'],
    ['an object', { id: CANARY }, '[refused: object]'],
  ] as const;

  test.each(shapes)('resolveIntent with %s', async (_name, sessionId, marker) => {
    await postJson(RESOLUTIONS, { intent: INTENT, sessionId });

    expect(await tracedToolInput('resolveIntent')).toEqual({ intent: INTENT, sessionId: marker });
    await expectNoSpanHolds(CANARY);
  });

  test.each(shapes)('dispatchIntent with %s', async (_name, sessionId, marker) => {
    await postJson(DISPATCHES, { resolveResult: {}, sessionId });

    expect(await tracedToolInput('dispatchIntent')).toEqual({ resolveResult: {}, sessionId: marker });
    await expectNoSpanHolds(CANARY);
  });
});

describe('askQueries with a 2,001-character query (#345 D8)', () => {
  test('MCP: traced as a marker', async () => {
    await callOverMcp('askQueries', { query: valueOf(2001) });

    expect(await tracedToolInput('askQueries')).toMatchObject({ query: '[refused: 2001 characters]' });
    await expectNoSpanHolds(CANARY);
  });

  test('REST: POST /api/v1/nlp/queries creates no askQueries tool span, and no span holds the query', async () => {
    const response = await postJson('/api/v1/nlp/queries', { query: valueOf(2001) });

    expect(response.status).toBe(400);
    expect((await finishedSpans()).some((span) => span.name === 'execute_tool askQueries')).toBe(false);
    await expectNoSpanHolds(CANARY);
  });
});

describe.each(['REST', 'MCP'] as const)('%s: a value at its limit is traced as sent (#345 D8)', (transport) => {
  test('resolveIntent with a 256-character sessionId', async () => {
    const sessionId = valueOf(256);

    await call.resolveIntent(transport, { intent: INTENT, sessionId });

    expect(await tracedToolInput('resolveIntent')).toEqual({ intent: INTENT, sessionId });
  });

  test('dispatchIntent with a 256-character sessionId', async () => {
    const sessionId = valueOf(256);

    await call.dispatchIntent(transport, { resolveResult: {}, sessionId });

    expect(await tracedToolInput('dispatchIntent')).toMatchObject({ resolveResult: {}, sessionId });
  });

  test('resolveIntent with a 2,000-character intent', async () => {
    const intent = valueOf(2000);

    await call.resolveIntent(transport, { intent, sessionId: 'session-345' });

    expect(await tracedToolInput('resolveIntent')).toEqual({ intent, sessionId: 'session-345' });
  });

  test('the manageKnowledge search with a 2,000-character query', async () => {
    const query = valueOf(2000);

    await call.manageKnowledgeSearch(transport, query);

    expect(await tracedToolInput('manageKnowledge')).toMatchObject({ operation: 'search', query });
  });
});

describe('MCP: askQueries with a 2,000-character query is traced as sent (#345 D8)', () => {
  test('the query is recorded whole', async () => {
    const query = valueOf(2000);

    await callOverMcp('askQueries', { query });

    expect(await tracedToolInput('askQueries')).toMatchObject({ query });
  });
});
