/**
 * GitHub issue #318 (OpenSpec change cap-request-body-and-intent-length): the two input limits, seen from a client of a
 * real nlp-ms HTTP server.
 *
 * - Every POST and PUT body is capped before it is buffered, on the REST routes and on the MCP endpoint, with the
 *   existing 413 PAYLOAD_TOO_LARGE, whether the request declares Content-Length or not (design D1, D2).
 * - An intent over 2,000 characters gets the INTENT_TOO_LONG result through the REST route and the MCP tool (D3, D4).
 *
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length) adds, each at the limit and one above, on
 * both interfaces: the MCP ingest's content-length rule (INVALID_CONTENT, as REST), the knowledge query limit of askQueries
 * and the manageKnowledge search (QUERY_TOO_LONG, 400 over REST), and the sessionId limit of resolveIntent and
 * dispatchIntent (SESSION_ID_TOO_LONG).
 *
 * The knowledge-base content limit is lowered to 400,000 characters, so the cap is 6 × 400,000 + 1 MiB = 3,448,576
 * bytes and every body here is a few megabytes. The AI provider is left unconfigured, so no case can reach a live AI.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { chunksOf, padJson, sendRaw, split, startTestServer, type RawResponse, type TestServer } from './_helpers/http-test-server';

process.env.AI_PROVIDER = 'anthropic';
for (const name of ['ANTHROPIC_API_KEY', 'AI_PROVIDER_KEY', 'CUSTOM_LLM_BASE_URL', 'AI_PROVIDER_BASE_URL']) delete process.env[name];
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));
process.env.KNOWLEDGE_CONTENT_MAX_LENGTH = '400000';

const CONTENT_MAX = 400_000;
/** 6 × 400,000 + 1,048,576, written out. */
const CAP = 3_448_576;
const RESOLUTIONS = '/api/v1/nlp/resolutions';
const MCP_HEADERS = { Accept: 'application/json, text/event-stream' };
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'request-input-limits-test', version: '1.0.0' } },
};

const TOO_LARGE = { success: false, error: { code: 'PAYLOAD_TOO_LARGE', message: `Request body exceeds ${CAP} bytes` } };

function expectRefusedTooLarge(response: RawResponse): void {
  expect(response.status).toBe(413);
  expect(response.headers.connection).toBe('close');
  expect(JSON.parse(response.body)).toEqual(TOO_LARGE);
}

function expectBriefIntentRefinement(response: RawResponse): void {
  expect(response.status).toBe(200);
  expect(JSON.parse(response.body)).toMatchObject({ success: true, data: { result: { resolved: false, refinementNeeded: true } } });
}

let testServer: TestServer;

beforeAll(async () => {
  testServer = await startTestServer();
});

afterAll(async () => {
  await testServer?.server.stop();
});

describe('every POST and PUT body is capped before it is buffered (#318)', () => {
  test('a body declared one byte over the cap gets 413 PAYLOAD_TOO_LARGE with Connection: close', async () => {
    const response = await sendRaw(testServer.port, {
      path: RESOLUTIONS,
      headers: { 'Content-Length': CAP + 1 },
      body: () => chunksOf(CAP + 1),
    });

    expectRefusedTooLarge(response);
  });

  test('a body sent without Content-Length gets the 413 as soon as it passes the cap, not a reset connection', async () => {
    const response = await sendRaw(testServer.port, { path: RESOLUTIONS, body: () => chunksOf(CAP + 8 * 1024 * 1024) });

    expectRefusedTooLarge(response);
  });

  test('a PUT is capped too', async () => {
    const response = await sendRaw(testServer.port, {
      method: 'PUT',
      path: '/api/v1/knowledge',
      headers: { 'Content-Length': CAP + 1 },
      body: () => chunksOf(CAP + 1),
    });

    expectRefusedTooLarge(response);
  });

  test('the MCP endpoint is capped: an initialize over the cap gets 413 and opens no session', async () => {
    const response = await sendRaw(testServer.port, {
      path: '/',
      headers: { ...MCP_HEADERS, 'Content-Length': CAP + 1 },
      body: padJson(INITIALIZE, CAP + 1),
    });

    expectRefusedTooLarge(response);
    expect(response.headers['mcp-session-id']).toBeUndefined();
  });

  test('the server keeps serving after a 413', async () => {
    expectRefusedTooLarge(await sendRaw(testServer.port, { path: RESOLUTIONS, body: () => chunksOf(CAP + 1) }));

    const next = await sendRaw(testServer.port, { path: RESOLUTIONS, body: Buffer.from(JSON.stringify({ intent: 'hi' })) });
    expectBriefIntentRefinement(next);
  });
});

describe('a body of exactly the cap is read and handled as before (#318)', () => {
  test('declared with Content-Length', async () => {
    const body = padJson({ intent: 'hi' }, CAP);
    expectBriefIntentRefinement(await sendRaw(testServer.port, { path: RESOLUTIONS, headers: { 'Content-Length': CAP }, body }));
  });

  test('sent without Content-Length', async () => {
    expectBriefIntentRefinement(await sendRaw(testServer.port, { path: RESOLUTIONS, body: split(padJson({ intent: 'hi' }, CAP)) }));
  });

  test('an MCP initialize of exactly the cap opens a session', async () => {
    const response = await sendRaw(testServer.port, {
      path: '/',
      headers: { ...MCP_HEADERS, 'Content-Length': CAP },
      body: padJson(INITIALIZE, CAP),
    });

    expect(response.status).toBe(200);
    expect(response.headers['mcp-session-id']).toEqual(expect.any(String));
  });

  /** An ingest body: `content` of CONTENT_MAX + 1 characters, each a six-byte escape, and `metadata` padded so the body is `bytes` long. */
  function escapedIngest(bytes: number): Buffer {
    const head = `{"uri":"test:request-input-limits.md","content":"${'\\u00e9'.repeat(CONTENT_MAX + 1)}","metadata":{"note":"`;
    const tail = '"}}';
    return Buffer.from(`${head}${'m'.repeat(bytes - head.length - tail.length)}${tail}`);
  }

  test('an ingest whose content is one character over the content limit, every character a six-byte escape, reaches the ingest check', async () => {
    const escaped = '\\u00e9'.repeat(CONTENT_MAX + 1);
    const body = Buffer.from(`{"uri":"test:request-input-limits.md","content":"${escaped}"}`);
    expect(body.length).toBeGreaterThan(6 * CONTENT_MAX);

    const response = await sendRaw(testServer.port, { path: '/api/v1/knowledge', headers: { 'Content-Length': body.length }, body });

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_CONTENT',
        message: `Content must not exceed ${CONTENT_MAX} characters`,
        details: { contentLength: CONTENT_MAX + 1, maxLength: CONTENT_MAX },
      },
    });
  });

  // CR-001: the uri, the metadata and the JSON around them share the 1 MiB envelope (design D1). These two cases pin
  // that bound exactly: the same escaped content, with metadata filling the body to the cap, and then one byte more.
  test('the envelope: escaped content and metadata filling the body to exactly the cap still reach the ingest check', async () => {
    const body = escapedIngest(CAP);
    expect(body.length).toBe(CAP);

    const response = await sendRaw(testServer.port, { path: '/api/v1/knowledge', headers: { 'Content-Length': body.length }, body });

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body)).toMatchObject({ success: false, error: { code: 'INVALID_CONTENT', details: { contentLength: CONTENT_MAX + 1 } } });
  });

  test('the envelope: one byte of metadata more gets the 413', async () => {
    const body = escapedIngest(CAP + 1);

    expectRefusedTooLarge(await sendRaw(testServer.port, { path: '/api/v1/knowledge', headers: { 'Content-Length': body.length }, body }));
  });
});

describe('an intent over 2,000 characters gets INTENT_TOO_LONG on both interfaces (#318)', () => {
  const intent = `create a surgical slice in Sydney ${'x'.repeat(2001 - 'create a surgical slice in Sydney '.length)}`;
  const tooLong = {
    resolved: false,
    refinementNeeded: true,
    dispatch: { ready: false },
    errors: [
      {
        code: 'VALIDATION_FAILED',
        reason: 'INTENT_TOO_LONG',
        message: 'The intent is 2001 characters long; at most 2000 are accepted. Please shorten it.',
        httpStatus: 422,
      },
    ],
    sessionId: 'session-318',
  };

  test('POST /api/v1/nlp/resolutions answers 200 with the result in data.result', async () => {
    expect(intent).toHaveLength(2001);
    const response = await sendRaw(testServer.port, { path: RESOLUTIONS, body: Buffer.from(JSON.stringify({ intent, sessionId: 'session-318' })) });

    expect(response.status).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({ success: true, data: { result: { ...tooLong, requestId: expect.any(String) } } });
  });

  test('the MCP tool answers the same result as structuredContent, which the SDK client validates against the output schema', async () => {
    const client = new Client({ name: 'request-input-limits-test', version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(`${testServer.baseUrl}/`));
    await client.connect(transport);
    try {
      await client.listTools();
      const result = await client.callTool({ name: 'resolveIntent', arguments: { intent, sessionId: 'session-318' } });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ ...tooLong, requestId: expect.any(String) });
    } finally {
      await transport.close();
      await client.close();
    }
  });
});

// ── GitHub issue #345 ────────────────────────────────────────────────────────────────────────────────────────────────

/** One MCP SDK client session against the test server. Tools are listed first, so the client validates structuredContent. */
async function withMcpClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'request-input-limits-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(`${testServer.baseUrl}/`));
  await client.connect(transport);
  try {
    await client.listTools();
    return await fn(client);
  } finally {
    await transport.close();
    await client.close();
  }
}

/** A parsed JSON answer (a REST body or a tool result), with the fields the cases read. */
interface Answer {
  success?: boolean;
  status?: string;
  error?: { code?: string; message?: string; details?: unknown; [field: string]: unknown };
  data?: { result: Answer };
  errors?: Array<{ reason: string }>;
  sessionId?: string;
  [field: string]: unknown;
}

const postJson = (path: string, body: unknown): Promise<RawResponse> => sendRaw(testServer.port, { path, body: Buffer.from(JSON.stringify(body)) });
const parsedBody = (response: RawResponse): Answer => JSON.parse(response.body) as Answer;
/** The JSON a tool without an output schema (manageKnowledge) answers in its text content. */
const toolText = (result: Awaited<ReturnType<Client['callTool']>>): Answer => JSON.parse((result.content as Array<{ text: string }>)[0].text) as Answer;

describe('the MCP ingest applies the content-length rule REST applies (#345)', () => {
  const URI = 'test:request-input-limits.md';
  const ingestOverMcp = (content: string) =>
    withMcpClient(async (client) => client.callTool({ name: 'manageKnowledge', arguments: { operation: 'ingest', uri: URI, content } }));

  test('content one character over the maximum: MCP returns INVALID_CONTENT with the message REST answers with its 400', async () => {
    const content = 'a'.repeat(CONTENT_MAX + 1);

    const rest = await postJson('/api/v1/knowledge', { uri: URI, content });
    const mcp = await ingestOverMcp(content);

    expect(rest.status).toBe(400);
    expect(parsedBody(rest).error).toMatchObject({ code: 'INVALID_CONTENT', details: { contentLength: CONTENT_MAX + 1, maxLength: CONTENT_MAX } });
    expect(mcp.isError).toBeFalsy();
    expect(toolText(mcp)).toEqual({
      success: false,
      error: {
        message: parsedBody(rest).error?.message,
        code: 'INVALID_CONTENT',
        operation: 'ingest',
        contentLength: CONTENT_MAX + 1,
        maxLength: CONTENT_MAX,
      },
    });
    expect(parsedBody(rest).error?.message).toBe(`Content must not exceed ${CONTENT_MAX} characters`);
  });

  test('content of exactly the maximum over MCP: no INVALID_CONTENT', async () => {
    const result = toolText(await ingestOverMcp('a'.repeat(CONTENT_MAX)));

    expect(result.error?.code).not.toBe('INVALID_CONTENT');
  });

  test('content of 49 characters: MCP returns INVALID_CONTENT with the message REST answers with its 400', async () => {
    const content = 'a'.repeat(49);

    const rest = await postJson('/api/v1/knowledge', { uri: URI, content });
    const mcp = toolText(await ingestOverMcp(content));

    expect(rest.status).toBe(400);
    expect(parsedBody(rest).error).toMatchObject({ code: 'INVALID_CONTENT', message: 'Content must be at least 50 characters' });
    expect(mcp).toEqual({
      success: false,
      error: { message: 'Content must be at least 50 characters', code: 'INVALID_CONTENT', operation: 'ingest', contentLength: 49, minLength: 50 },
    });
  });

  test('content of exactly 50 characters over MCP: no INVALID_CONTENT', async () => {
    const result = toolText(await ingestOverMcp('a'.repeat(50)));

    expect(result.error?.code).not.toBe('INVALID_CONTENT');
  });
});

/**
 * GitHub issue #617 (OpenSpec change ingest-job-content-byte-limit): in Job mode the shared content check also counts UTF-8
 * bytes, at most 131,043, on both interfaces and before anything else runs (REST before its duplicate search, MCP before the
 * plugin check). The server here has no plugin, so an ingest that passes the check ends in some other error: what each case
 * pins is the 400 INVALID_CONTENT of the check, or that it is absent.
 */
describe('a Job-mode ingest over 131,043 bytes gets INVALID_CONTENT on both interfaces (#617)', () => {
  const URI = 'test:job-byte-limit.md';
  const CANARY = 'JOBBYTECANARY';
  const bytesOf = (count: number) => `${CANARY} ${'a'.repeat(count - CANARY.length - 1)}`;
  const ingestOverMcp = (content: string) =>
    withMcpClient(async (client) => client.callTool({ name: 'manageKnowledge', arguments: { operation: 'ingest', uri: URI, content } }));

  let savedMode: string | undefined;
  beforeAll(() => {
    savedMode = process.env.KNOWLEDGE_INGESTION_MODE;
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';
  });
  afterAll(() => {
    if (savedMode === undefined) delete process.env.KNOWLEDGE_INGESTION_MODE;
    else process.env.KNOWLEDGE_INGESTION_MODE = savedMode;
  });

  test('131,044 bytes: REST answers 400 INVALID_CONTENT before anything else, with the numbers in details and no part of the content', async () => {
    const response = await sendRaw(testServer.port, { method: 'PUT', path: '/api/v1/knowledge', body: Buffer.from(JSON.stringify({ uri: URI, content: bytesOf(131_044) })) });

    expect(response.status).toBe(400);
    expect(parsedBody(response)).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_CONTENT',
        message: expect.stringContaining('131,043 bytes'),
        details: { contentLength: 131_044, contentBytes: 131_044, maxBytes: 131_043 },
      },
    });
    expect(response.body).not.toContain(CANARY);
  });

  test('131,044 bytes: MCP returns the same message and numbers, flat inside error', async () => {
    const content = bytesOf(131_044);

    const rest = await postJson('/api/v1/knowledge', { uri: URI, content });
    const mcp = toolText(await ingestOverMcp(content));

    expect(rest.status).toBe(400);
    expect(mcp).toEqual({
      success: false,
      error: {
        message: parsedBody(rest).error?.message,
        code: 'INVALID_CONTENT',
        operation: 'ingest',
        contentLength: 131_044,
        contentBytes: 131_044,
        maxBytes: 131_043,
      },
    });
    expect(JSON.stringify(mcp)).not.toContain(CANARY);
  });

  test('bytes, not characters: 43,682 x U+20AC are refused with 131,046 bytes; 43,681 are not', async () => {
    const refused = await postJson('/api/v1/knowledge', { uri: URI, content: '€'.repeat(43_682) });
    const accepted = await postJson('/api/v1/knowledge', { uri: URI, content: '€'.repeat(43_681) });

    expect(refused.status).toBe(400);
    expect(parsedBody(refused).error).toMatchObject({ code: 'INVALID_CONTENT', details: { contentLength: 43_682, contentBytes: 131_046, maxBytes: 131_043 } });
    expect(parsedBody(accepted).error?.code).not.toBe('INVALID_CONTENT');
  });

  test('exactly 131,043 bytes pass the content check on both interfaces', async () => {
    const content = bytesOf(131_043);

    expect(parsedBody(await postJson('/api/v1/knowledge', { uri: URI, content })).error?.code).not.toBe('INVALID_CONTENT');
    expect(toolText(await ingestOverMcp(content)).error?.code).not.toBe('INVALID_CONTENT');
  });

  test('direct mode takes 200,000 bytes, on both interfaces', async () => {
    delete process.env.KNOWLEDGE_INGESTION_MODE;
    try {
      const content = bytesOf(200_000);

      expect(parsedBody(await postJson('/api/v1/knowledge', { uri: URI, content })).error?.code).not.toBe('INVALID_CONTENT');
      expect(toolText(await ingestOverMcp(content)).error?.code).not.toBe('INVALID_CONTENT');
    } finally {
      process.env.KNOWLEDGE_INGESTION_MODE = 'job';
    }
  });

  test('content over the character maximum gets the character message, in Job mode too', async () => {
    const response = await postJson('/api/v1/knowledge', { uri: URI, content: 'a'.repeat(CONTENT_MAX + 1) });

    expect(response.status).toBe(400);
    expect(parsedBody(response).error).toMatchObject({
      code: 'INVALID_CONTENT',
      message: `Content must not exceed ${CONTENT_MAX} characters`,
      details: { contentLength: CONTENT_MAX + 1, maxLength: CONTENT_MAX },
    });
  });
});

describe('a knowledge query over 2,000 characters gets QUERY_TOO_LONG on both interfaces (#345)', () => {
  const tooLongError = (length: number) => ({
    code: 'QUERY_TOO_LONG',
    message: `The query is ${length} characters long; at most 2000 are accepted. Please shorten it.`,
  });

  describe('askQueries and POST /api/v1/nlp/queries', () => {
    test('a 2,001-character query: REST answers 400 QUERY_TOO_LONG with the length and the limit', async () => {
      const response = await postJson('/api/v1/nlp/queries', { query: 'q'.repeat(2001) });

      expect(response.status).toBe(400);
      expect(parsedBody(response)).toMatchObject({
        success: false,
        error: { ...tooLongError(2001), details: { queryLength: 2001, maxLength: 2000 } },
      });
    });

    test('a 2,000-character query over REST: no QUERY_TOO_LONG', async () => {
      const response = await postJson('/api/v1/nlp/queries', { query: 'q'.repeat(2000) });

      expect(parsedBody(response).error?.code).not.toBe('QUERY_TOO_LONG');
    });

    test('a 2,001-character query: the MCP tool answers QUERY_TOO_LONG as structuredContent, valid against its output schema', async () => {
      const result = await withMcpClient((client) => client.callTool({ name: 'askQueries', arguments: { query: 'q'.repeat(2001) } }));

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        success: false,
        error: { ...tooLongError(2001), details: { queryLength: 2001, maxLength: 2000 } },
      });
    });

    test('a 2,000-character query over MCP: no QUERY_TOO_LONG', async () => {
      const result = await withMcpClient((client) => client.callTool({ name: 'askQueries', arguments: { query: 'q'.repeat(2000) } }));

      expect((result.structuredContent as Answer).error?.code).not.toBe('QUERY_TOO_LONG');
    });
  });

  describe('the manageKnowledge search and GET /api/v1/knowledge', () => {
    const search = (param: 'q' | 'query', length: number) => fetch(`${testServer.baseUrl}/api/v1/knowledge?${param}=${'q'.repeat(length)}`);

    test.each(['q', 'query'] as const)('a 2,001-character %s: REST answers 400 QUERY_TOO_LONG, not 500 SEARCH_ERROR', async (param) => {
      const response = await search(param, 2001);

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        success: false,
        error: { ...tooLongError(2001), details: { queryLength: 2001, maxLength: 2000 } },
      });
    });

    test.each(['q', 'query'] as const)('a 2,000-character %s over REST: no QUERY_TOO_LONG', async (param) => {
      const response = await search(param, 2000);

      expect(response.status).not.toBe(400);
      expect(((await response.json()) as Answer).error?.code).not.toBe('QUERY_TOO_LONG');
    });

    test('a 2,001-character query: the MCP tool answers QUERY_TOO_LONG with its length and the limit', async () => {
      const result = await withMcpClient((client) => client.callTool({ name: 'manageKnowledge', arguments: { operation: 'search', query: 'q'.repeat(2001) } }));

      expect(result.isError).toBeFalsy();
      expect(toolText(result)).toEqual({
        success: false,
        error: { ...tooLongError(2001), operation: 'search', queryLength: 2001, maxLength: 2000 },
      });
    });

    test('a 2,000-character query over MCP: no QUERY_TOO_LONG', async () => {
      const result = await withMcpClient((client) => client.callTool({ name: 'manageKnowledge', arguments: { operation: 'search', query: 'q'.repeat(2000) } }));

      expect(toolText(result).error?.code).not.toBe('QUERY_TOO_LONG');
    });
  });
});

describe('a sessionId over 256 characters gets SESSION_ID_TOO_LONG on both interfaces (#345)', () => {
  const INTENT = 'create a surgical slice in Sydney';
  const sessionIdOf = (length: number) => 's'.repeat(length);
  const message = (length: number) => `The sessionId is ${length} characters long; at most 256 are accepted. Please use a shorter one.`;

  describe('resolveIntent and POST /api/v1/nlp/resolutions', () => {
    const refused = {
      resolved: false,
      refinementNeeded: true,
      dispatch: { ready: false },
      errors: [{ code: 'VALIDATION_FAILED', reason: 'SESSION_ID_TOO_LONG', message: message(257), httpStatus: 422 }],
      requestId: expect.any(String),
    };

    test('a 257-character sessionId: REST answers 200 with the refusal in data.result, without the sessionId', async () => {
      const response = await postJson(RESOLUTIONS, { intent: INTENT, sessionId: sessionIdOf(257) });

      expect(response.status).toBe(200);
      expect(parsedBody(response).data?.result).toEqual(refused);
    });

    test('a 257-character sessionId: the MCP tool answers the same result as structuredContent, valid against its output schema', async () => {
      const result = await withMcpClient((client) => client.callTool({ name: 'resolveIntent', arguments: { intent: INTENT, sessionId: sessionIdOf(257) } }));

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(refused);
    });

    test('a 256-character sessionId: no SESSION_ID_TOO_LONG on either interface, and it is echoed', async () => {
      const sessionId = sessionIdOf(256);

      const rest = parsedBody(await postJson(RESOLUTIONS, { intent: INTENT, sessionId })).data!.result;
      const mcp = (await withMcpClient((client) => client.callTool({ name: 'resolveIntent', arguments: { intent: INTENT, sessionId } })))
        .structuredContent as Answer;

      for (const result of [rest, mcp]) {
        expect((result.errors ?? []).map((error) => error.reason)).not.toContain('SESSION_ID_TOO_LONG');
        expect(result.sessionId).toBe(sessionId);
      }
    });
  });

  describe('dispatchIntent and POST /api/v1/nlp/dispatches', () => {
    const refused = { status: 'error', error: { code: 'SESSION_ID_TOO_LONG', message: message(257) } };

    test.each([
      ['alone', {}],
      ['with a non-boolean dryRun', { dryRun: 'yes' }],
      ['with a non-boolean override', { override: 'yes' }],
    ])('a 257-character sessionId %s: REST answers 200 with SESSION_ID_TOO_LONG in data.result, without the sessionId', async (_name, extra) => {
      const response = await postJson('/api/v1/nlp/dispatches', { resolveResult: {}, sessionId: sessionIdOf(257), ...extra });

      expect(response.status).toBe(200);
      expect(parsedBody(response).data?.result).toEqual(refused);
    });

    test('a 257-character sessionId: the MCP tool answers SESSION_ID_TOO_LONG as structuredContent, valid against its output schema', async () => {
      const result = await withMcpClient((client) =>
        client.callTool({ name: 'dispatchIntent', arguments: { resolveResult: {}, sessionId: sessionIdOf(257) } })
      );

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual(refused);
    });

    test('a 256-character sessionId: handled as before on both interfaces (NO_OPERATION, with the sessionId echoed)', async () => {
      const sessionId = sessionIdOf(256);
      const expected = { status: 'error', error: { code: 'NO_OPERATION' }, sessionId };

      const rest = parsedBody(await postJson('/api/v1/nlp/dispatches', { resolveResult: {}, sessionId })).data?.result;
      const mcp = (await withMcpClient((client) => client.callTool({ name: 'dispatchIntent', arguments: { resolveResult: {}, sessionId } })))
        .structuredContent;

      expect(rest).toMatchObject(expected);
      expect(mcp).toMatchObject(expected);
    });
  });
});

/**
 * Design D7 (audit M2): REST hands the raw body to the tool handlers, so a sessionId can be any JSON value. One that is
 * present and neither a string nor null is refused (resolveIntent SESSION_ID_INVALID, dispatchIntent INVALID_INPUT) and
 * never echoed. `null` keeps today's handling. Over MCP the SDK's input schema already refuses a non-string.
 */
describe('a sessionId that is neither a string nor null is refused over REST (#345 D7)', () => {
  const INTENT = 'create a surgical slice in Sydney';
  const CANARY = 'RESTSESSIONTYPECANARY';
  const shapes = [
    ['an array', [CANARY, 's'.repeat(300)]],
    ['an object', { id: CANARY }],
  ] as const;

  test.each(shapes)('POST /api/v1/nlp/resolutions with %s: 200 with SESSION_ID_INVALID in data.result, nothing echoed', async (_name, sessionId) => {
    const response = await postJson(RESOLUTIONS, { intent: INTENT, sessionId });

    expect(response.status).toBe(200);
    expect(parsedBody(response).data?.result).toEqual({
      resolved: false,
      refinementNeeded: true,
      dispatch: { ready: false },
      errors: [{ code: 'VALIDATION_FAILED', reason: 'SESSION_ID_INVALID', message: 'sessionId must be a string.', httpStatus: 422 }],
      requestId: expect.any(String),
    });
    expect(response.body).not.toContain(CANARY);
  });

  test.each(shapes)('POST /api/v1/nlp/dispatches with %s: 200 with INVALID_INPUT in data.result, nothing echoed', async (_name, sessionId) => {
    const response = await postJson('/api/v1/nlp/dispatches', { resolveResult: {}, sessionId });

    expect(response.status).toBe(200);
    expect(parsedBody(response).data?.result).toEqual({ status: 'error', error: { code: 'INVALID_INPUT', message: 'sessionId must be a string.' } });
    expect(response.body).not.toContain(CANARY);
  });

  test('a null sessionId is still accepted on both routes', async () => {
    const resolution = parsedBody(await postJson(RESOLUTIONS, { intent: INTENT, sessionId: null })).data!.result;
    const dispatch = parsedBody(await postJson('/api/v1/nlp/dispatches', { resolveResult: {}, sessionId: null })).data?.result;

    expect((resolution.errors ?? []).map((error) => error.reason)).not.toContain('SESSION_ID_INVALID');
    expect(resolution.requestId).toEqual(expect.any(String));
    expect(dispatch).toMatchObject({ status: 'error', error: { code: 'NO_OPERATION' } });
  });
});
