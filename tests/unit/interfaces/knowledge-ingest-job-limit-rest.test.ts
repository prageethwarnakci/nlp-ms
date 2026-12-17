/**
 * What a caller of PUT /api/v1/knowledge gets for a Job-mode ingest the cluster cannot take (GitHub issue #617, OpenSpec change
 * ingest-job-content-byte-limit; capability knowledge-ingestion-job-content-limit).
 *
 * The request goes through the real RestApiRouter, the real manageKnowledge handler and the real Job runner over a faked
 * cluster (the plugin's kubectl calls). A refusal is a 400 INVALID_CONTENT whose message names the limit in bytes and whose
 * details are numbers; it is made before anything is submitted, so the faked plugin is never called. Content within the byte
 * limit is submitted as before.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/core/plugin-registry', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry';
import { RestToolRegistry } from '../../../src/interfaces/rest-registry';
import { handleManageKnowledgeTool } from '../../../src/tools/manage-knowledge';
import { routerAnswer, routerLogger } from './helpers/rest-router-harness';

const URI = 'https://github.com/test-org/test-repo/blob/main/docs/job-limit-617.md';
const CONTENT_CANARY = 'JOBLIMITCONTENTCANARY';
const METADATA_CANARY = 'JOBLIMITMETADATACANARY';

/** Content of exactly `bytes` ASCII bytes that starts with the canary. */
const contentOfBytes = (bytes: number) => `${CONTENT_CANARY} ${'a'.repeat(bytes - CONTENT_CANARY.length - 1)}`;

interface Answer {
  status: number;
  body: { success?: boolean; error?: { code: string; message: string; details: Record<string, unknown> }; data?: Record<string, unknown> };
  /** What manageKnowledge answered the router, when the router called it: the MCP payload. */
  tool?: { success: boolean; error: Record<string, unknown> };
  toolCalls: number;
}

/** PUT the ingest through the router. */
async function put(body: Record<string, unknown>): Promise<Answer> {
  const answer: Pick<Answer, 'tool' | 'toolCalls'> = { toolCalls: 0 };
  const registry = new RestToolRegistry(routerLogger);
  registry.registerTool({
    name: 'manageKnowledge',
    description: 'manageKnowledge',
    inputSchema: {},
    handler: async (...args: unknown[]) => {
      answer.toolCalls += 1;
      const response = await handleManageKnowledgeTool(args[0] as never, null, routerLogger, args[3] as string);
      answer.tool = JSON.parse(response.content[0].text);
      return response;
    },
  });
  const { status, body: responseBody } = await routerAnswer('PUT', '/api/v1/knowledge', body, {}, registry);
  return { status, body: responseBody as unknown as Answer['body'], ...answer };
}

/** Everything the router and the handler logged, as one string. */
const logged = () =>
  (['debug', 'info', 'warn', 'error', 'fatal'] as const).flatMap((level) => vi.mocked(routerLogger[level]).mock.calls.map((call) => JSON.stringify(call))).join('\n');

const reply = (data: string) => ({ success: true, result: { success: true, data } }) as never;

const originalEnv = process.env;

beforeEach(() => {
  vi.resetAllMocks();
  process.env = { ...originalEnv };
  process.env.KNOWLEDGE_INGESTION_MODE = 'job';
  delete process.env.KNOWLEDGE_CONTENT_MAX_LENGTH;
  delete process.env.KNOWLEDGE_CONTENT_MIN_LENGTH;
  delete process.env.KNOWLEDGE_INGESTION_NAMESPACE;
  process.env.KNOWLEDGE_DEDUPLICATION_ENABLED = 'false';
  process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
  process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
  process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '2';
  vi.mocked(isPluginInitialized).mockReturnValue(true);
});

afterEach(() => {
  process.env = originalEnv;
});

describe('the byte limit of the shared content check, in the REST route', () => {
  test('131,044 bytes: 400 INVALID_CONTENT naming 131,043 bytes, with the numbers in details, before the duplicate search and any Job', async () => {
    process.env.KNOWLEDGE_DEDUPLICATION_ENABLED = 'true'; // the duplicate search would call the tool

    const { status, body, toolCalls } = await put({ uri: URI, content: contentOfBytes(131_044) });

    expect(status).toBe(400);
    expect(body).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_CONTENT',
        message: expect.stringContaining('131,043 bytes'),
        details: { contentLength: 131_044, contentBytes: 131_044, maxBytes: 131_043 },
      },
    });
    expect(toolCalls).toBe(0);
    expect(invokePluginTool).not.toHaveBeenCalled();
  });

  test('the refusal is logged once, as a warning with the request id, the uri and the numbers, and nothing of the content', async () => {
    await put({ uri: URI, content: contentOfBytes(131_044), metadata: { note: METADATA_CANARY } });

    expect(routerLogger.warn).toHaveBeenCalledTimes(1);
    expect(routerLogger.warn).toHaveBeenCalledWith('Knowledge ingest rejected: content length out of bounds', {
      requestId: expect.any(String),
      uri: URI,
      contentLength: 131_044,
      contentBytes: 131_044,
      maxBytes: 131_043,
    });
    expect(logged()).not.toContain(CONTENT_CANARY);
    expect(logged()).not.toContain(METADATA_CANARY);
  });

  test('the answer holds no part of the content or the metadata', async () => {
    const { body } = await put({ uri: URI, content: contentOfBytes(131_044), metadata: { note: METADATA_CANARY } });

    expect(JSON.stringify(body)).not.toContain(CONTENT_CANARY);
    expect(JSON.stringify(body)).not.toContain(METADATA_CANARY);
  });

  test('the MCP tool answers the same message and the same numbers', async () => {
    const content = contentOfBytes(131_044);

    const rest = await put({ uri: URI, content });
    const mcp = JSON.parse((await handleManageKnowledgeTool({ operation: 'ingest', uri: URI, content } as never, null, routerLogger, 'req-mcp')).content[0].text);

    expect(mcp).toEqual({
      success: false,
      error: { message: rest.body.error?.message, code: 'INVALID_CONTENT', operation: 'ingest', ...rest.body.error?.details },
    });
  });

  test('43,682 x U+20AC (131,046 bytes) are refused: bytes are counted, not characters', async () => {
    const { status, body } = await put({ uri: URI, content: '€'.repeat(43_682) });

    expect(status).toBe(400);
    expect(body.error).toMatchObject({ code: 'INVALID_CONTENT', details: { contentLength: 43_682, contentBytes: 131_046, maxBytes: 131_043 } });
  });

  test('direct mode: 200,000 bytes are not refused for their bytes', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'direct';

    const { body } = await put({ uri: URI, content: contentOfBytes(200_000) });

    expect(body.error?.code).not.toBe('INVALID_CONTENT');
  });

  test('exactly 131,043 bytes are submitted as a Job and the ingest answers 200', async () => {
    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce(reply('applied'))
      .mockResolvedValueOnce(reply('Complete'))
      .mockResolvedValueOnce(reply('kb-ingest-pod'))
      .mockResolvedValueOnce(reply(JSON.stringify({ success: true, operation: 'ingest', chunksCreated: 3, chunkIds: ['c1'], uri: URI, message: 'Ingested' })));

    const { status, body } = await put({ uri: URI, content: contentOfBytes(131_043) });

    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, data: { uri: URI, chunksCreated: 3, contentLength: 131_043 } });
    expect(invokePluginTool).toHaveBeenNthCalledWith(1, 'agentic-tools', 'kubectl_apply', expect.objectContaining({ namespace: 'nlp-ms' }));
  });
});

describe('the runner refuses what the content check cannot see, in the REST route', () => {
  test('131,000 bytes of < > &: 400 INVALID_CONTENT naming 262,144 bytes, with the bound in details, and no kubectl call', async () => {
    const content = `${CONTENT_CANARY} ${'<>&'.repeat(43_662)}`.slice(0, 131_000);
    expect(Buffer.byteLength(content)).toBe(131_000);

    const { status, body, tool } = await put({ uri: URI, content });

    expect(status).toBe(400);
    expect(body).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_CONTENT',
        message: expect.stringContaining('262,144 bytes'),
        details: { contentLength: 131_000, contentBytes: 131_000, maxAnnotationBytes: 262_144 },
      },
    });
    expect(body.error?.details.annotationBytes).toBeGreaterThan(262_144);
    expect(Object.keys(body.error?.details ?? {}).sort()).toEqual(['annotationBytes', 'contentBytes', 'contentLength', 'maxAnnotationBytes']);
    // The MCP payload is the same refusal, with the numbers flat inside error.
    expect(tool).toEqual({
      success: false,
      error: { message: body.error?.message, code: 'INVALID_CONTENT', operation: 'ingest', ...body.error?.details },
    });
    expect(invokePluginTool).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain(CONTENT_CANARY);
  });

  test('the refusal is logged once by the handler, with the numbers and nothing of the request', async () => {
    const content = `${CONTENT_CANARY} ${'<>&'.repeat(43_662)}`.slice(0, 131_000);

    await put({ uri: URI, content, metadata: { note: METADATA_CANARY } });

    expect(routerLogger.warn).toHaveBeenCalledTimes(1);
    expect(routerLogger.warn).toHaveBeenCalledWith('Knowledge ingest rejected: job request too large', {
      requestId: expect.any(String),
      uri: URI,
      contentLength: 131_000,
      contentBytes: 131_000,
      annotationBytes: expect.any(Number),
      maxAnnotationBytes: 262_144,
    });
    expect(logged()).not.toContain(CONTENT_CANARY);
    expect(logged()).not.toContain(METADATA_CANARY);
  });

  test('metadata of 131,043 bytes of JSON: 400 INVALID_CONTENT naming the metadata and 131,042 bytes, and no kubectl call', async () => {
    const metadata = { padding: 'p'.repeat(131_043 - Buffer.byteLength(JSON.stringify({ padding: '' }))) };

    const { status, body } = await put({ uri: URI, content: contentOfBytes(4_000), metadata });

    expect(status).toBe(400);
    expect(body.error).toMatchObject({
      code: 'INVALID_CONTENT',
      message: expect.stringMatching(/metadata.*131,042 bytes/i),
    });
    // The metadata's own size and limit, and no contentBytes beside a maxBytes that is not the content's (toEqual: a stray field fails).
    expect(body.error?.details).toEqual({ contentLength: 4_000, metadataBytes: 131_043, maxBytes: 131_042 });
    expect(invokePluginTool).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain('pppppppppppppppp');
  });

  test('a uri of 131,048 bytes: 400 INVALID_CONTENT naming the uri and 131,047 bytes, and no kubectl call', async () => {
    const uri = `https://example.test/${'u'.repeat(131_048 - 'https://example.test/'.length)}`;

    const { status, body } = await put({ uri, content: contentOfBytes(4_000) });

    expect(status).toBe(400);
    expect(body.error).toMatchObject({
      code: 'INVALID_CONTENT',
      message: expect.stringMatching(/uri.*131,047 bytes/i),
    });
    // The uri's own size and limit, and no contentBytes beside a maxBytes that is not the content's (toEqual: a stray field fails).
    expect(body.error?.details).toEqual({ contentLength: 4_000, uriBytes: 131_048, maxBytes: 131_047 });
    expect(invokePluginTool).not.toHaveBeenCalled();
  });
});

describe('a refusal line holds at most 2,048 characters of the uri, however long it is (GitHub issue #617, audit AU-001)', () => {
  const MEGABYTE = 1024 * 1024;
  // The REST uri pattern allows any length and the body cap is 64 MB, so a caller can send a 60 MB uri with one character of
  // content, which the minimum rule refuses: the refusal must not write the uri whole into the log.
  const hugeUri = `github:${'b'.repeat(60 * MEGABYTE - 'github:'.length)}`;
  const BOUNDED_LINE_BYTES = 4096;

  /** The warnings of the test with this message: the fields the logger was given and the bytes it would write for the call. */
  const warnings = (message: string) =>
    vi
      .mocked(routerLogger.warn)
      .mock.calls.filter((call) => call[0] === message)
      .map((call) => ({ fields: call[1] as Record<string, unknown>, bytes: Buffer.byteLength(JSON.stringify(call)) }));

  test('the content check refuses one character of content: 400, and a line of a few KB with the request id, the numbers and the first 2,048 characters of the uri', async () => {
    const { status, body } = await put({ uri: hugeUri, content: 'x' });

    expect(status).toBe(400);
    expect(body.error).toMatchObject({ code: 'INVALID_CONTENT', details: { contentLength: 1, minLength: 50 } });
    expect(JSON.stringify(body).length).toBeLessThan(1000);
    const lines = warnings('Knowledge ingest rejected: content length out of bounds');
    expect(lines).toHaveLength(1);
    expect(lines[0].bytes).toBeLessThan(BOUNDED_LINE_BYTES);
    expect(typeof lines[0].fields.requestId).toBe('string');
    expect(lines[0].fields.contentLength).toBe(1);
    expect(lines[0].fields.minLength).toBe(50);
    expect((lines[0].fields.uri as string).length).toBe(2048);
    expect((lines[0].fields.uri as string) === hugeUri.slice(0, 2048)).toBe(true);
  });

  test('content over the byte limit with a 60 MB uri: the line holds the numbers and the cut uri', async () => {
    const { status } = await put({ uri: hugeUri, content: 'a'.repeat(131_044) });

    expect(status).toBe(400);
    const lines = warnings('Knowledge ingest rejected: content length out of bounds');
    expect(lines).toHaveLength(1);
    expect(lines[0].bytes).toBeLessThan(BOUNDED_LINE_BYTES);
    expect(lines[0].fields).toMatchObject({ contentLength: 131_044, contentBytes: 131_044, maxBytes: 131_043 });
    expect((lines[0].fields.uri as string) === hugeUri.slice(0, 2048)).toBe(true);
  });

  test('the runner refuses a 60 MB uri: 400 naming the uri, and the line holds uriBytes and no uri', async () => {
    const { status, body } = await put({ uri: hugeUri, content: contentOfBytes(4_000) });

    expect(status).toBe(400);
    expect(body.error).toMatchObject({ code: 'INVALID_CONTENT', message: expect.stringMatching(/uri.*131,047 bytes/i) });
    expect(body.error?.details).toEqual({ contentLength: 4_000, uriBytes: Buffer.byteLength(hugeUri), maxBytes: 131_047 });
    const lines = warnings('Knowledge ingest rejected: job request too large');
    expect(lines).toHaveLength(1);
    expect(lines[0].bytes).toBeLessThan(512);
    expect(Object.keys(lines[0].fields)).not.toContain('uri');
    expect(lines[0].fields).toEqual({
      requestId: expect.any(String),
      contentLength: 4_000,
      uriBytes: Buffer.byteLength(hugeUri),
      maxBytes: 131_047,
    });
    expect(invokePluginTool).not.toHaveBeenCalled();
  });

  test('the runner refuses the annotation for a short uri: the line holds it whole, as before', async () => {
    const content = `${CONTENT_CANARY} ${'<>&'.repeat(43_662)}`.slice(0, 131_000);
    const uri = `github:${'c'.repeat(100)}`;

    await put({ uri, content });
    const lines = warnings('Knowledge ingest rejected: job request too large');

    // A uri within the environment limit that is not over 2,048 characters is logged whole, as before.
    expect(lines).toHaveLength(1);
    expect((lines[0].fields.uri as string) === uri).toBe(true);
    expect(lines[0].fields).toMatchObject({ contentLength: 131_000, contentBytes: 131_000, maxAnnotationBytes: 262_144 });
  });

  test('the runner refuses the annotation for a uri of 100,000 characters: the line holds the first 2,048', async () => {
    const content = `${CONTENT_CANARY} ${'<>&'.repeat(43_662)}`.slice(0, 131_000);
    const uri = `github:${'c'.repeat(100_000)}`;

    await put({ uri, content });

    const lines = warnings('Knowledge ingest rejected: job request too large');
    expect(lines).toHaveLength(1);
    expect(lines[0].bytes).toBeLessThan(BOUNDED_LINE_BYTES);
    expect((lines[0].fields.uri as string) === uri.slice(0, 2048)).toBe(true);
    expect(lines[0].fields).toMatchObject({ contentLength: 131_000, contentBytes: 131_000, maxAnnotationBytes: 262_144 });
  });
});

describe('the 400 message of an INVALID_CONTENT result is rebuilt from the numbers, never taken from the result (GitHub issue #617, audit AU-002)', () => {
  const HOSTILE = 'Error: connect ECONNREFUSED 10.0.0.7:6333 at https://user:hunter2@vector-db.internal/x?api-key=sk-live-AbCdEf0123456789';

  /** PUT the ingest to a router whose manageKnowledge tool answers `error` as a failed result. */
  async function putWithToolAnswer(error: Record<string, unknown>) {
    const registry = new RestToolRegistry(routerLogger);
    registry.registerTool({
      name: 'manageKnowledge',
      description: 'manageKnowledge',
      inputSchema: {},
      handler: async () => ({ content: [{ type: 'text', text: JSON.stringify({ success: false, error }) }] }),
    });
    return routerAnswer('PUT', '/api/v1/knowledge', { uri: URI, content: contentOfBytes(4_000) }, {}, registry);
  }

  test.each([
    ['the metadata', { metadataBytes: 131_043, maxBytes: 131_042 }, /^The metadata must not exceed 131,042 bytes of JSON text/],
    ['the uri', { uriBytes: 131_048, maxBytes: 131_047 }, /^The uri must not exceed 131,047 bytes/],
    ['the annotation', { contentBytes: 131_000, annotationBytes: 786_000, maxAnnotationBytes: 262_144 }, /262,144 bytes/],
    ['the content', { contentBytes: 131_044, maxBytes: 131_043 }, /^Content must not exceed 131,043 bytes/],
  ])('a result about %s with a dependency\'s text as its message answers 400 with the built message and the numbers', async (_label, numbers, message) => {
    const { status, body } = await putWithToolAnswer({ message: HOSTILE, code: 'INVALID_CONTENT', operation: 'ingest', contentLength: 4_000, ...numbers });

    expect(status).toBe(400);
    expect(body.error).toMatchObject({ code: 'INVALID_CONTENT', message: expect.stringMatching(message), details: { contentLength: 4_000, ...numbers } });
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|hunter2|api-key/);
  });

  test('a result with no size answers 400 with the fixed text "Ingest failed"', async () => {
    const { status, body } = await putWithToolAnswer({ message: HOSTILE, code: 'INVALID_CONTENT', operation: 'ingest' });

    expect(status).toBe(400);
    expect(body.error).toMatchObject({ code: 'INVALID_CONTENT', message: 'Ingest failed' });
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|hunter2|api-key/);
  });

  test('any other code is still a 500 INGEST_ERROR', async () => {
    const { status, body } = await putWithToolAnswer({ message: 'Qdrant unreachable', code: 'SOMETHING_ELSE' });

    expect(status).toBe(500);
    expect(body.error).toMatchObject({ code: 'INGEST_ERROR', message: 'Qdrant unreachable' });
  });
});

// GitHub issue #629: a container's environment cannot hold U+0000, so the request is refused before any Job.
describe('U+0000 in a Job-mode ingest, through the REST route and the MCP tool', () => {
  const content = `${CONTENT_CANARY} ${'a'.repeat(60)}\u0000`;
  const mcpIngest = async (args: { uri: string; content: string }) =>
    JSON.parse((await handleManageKnowledgeTool({ operation: 'ingest', ...args } as never, null, routerLogger, 'req-mcp')).content[0].text);

  test('content: 400 INVALID_CONTENT naming the cause, before the duplicate search and any Job', async () => {
    process.env.KNOWLEDGE_DEDUPLICATION_ENABLED = 'true';

    const { status, body, toolCalls } = await put({ uri: URI, content });

    expect(status).toBe(400);
    expect(body).toMatchObject({
      success: false,
      error: {
        code: 'INVALID_CONTENT',
        message: expect.stringContaining('U+0000 (NUL)'),
        details: { contentLength: content.length, contentNulIndex: content.length - 1 },
      },
    });
    expect(toolCalls).toBe(0);
    expect(invokePluginTool).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain(CONTENT_CANARY);
    expect(routerLogger.warn).toHaveBeenCalledWith('Knowledge ingest rejected: content holds U+0000', {
      requestId: expect.any(String),
      uri: URI,
      contentLength: content.length,
      contentNulIndex: content.length - 1,
    });
    expect(logged()).not.toContain(CONTENT_CANARY);
  });

  test('content: the MCP tool answers the same message and numbers', async () => {
    const rest = await put({ uri: URI, content });

    expect(await mcpIngest({ uri: URI, content })).toEqual({
      success: false,
      error: { message: rest.body.error?.message, code: 'INVALID_CONTENT', operation: 'ingest', ...rest.body.error?.details },
    });
    expect(invokePluginTool).not.toHaveBeenCalled();
  });

  test('uri on the MCP tool, which has no uri pattern: refused before any Job', async () => {
    const answer = await mcpIngest({ uri: 'docs:a\u0000b', content: 'a'.repeat(60) });

    expect(answer).toEqual({
      success: false,
      error: {
        message: expect.stringMatching(/^The uri must not contain the character U\+0000 \(NUL\)/),
        code: 'INVALID_CONTENT',
        operation: 'ingest',
        contentLength: 60,
        uriNulIndex: 6,
      },
    });
    expect(invokePluginTool).not.toHaveBeenCalled();
    expect(routerLogger.warn).toHaveBeenCalledWith('Knowledge ingest rejected: uri holds U+0000', expect.objectContaining({ uriNulIndex: 6 }));
  });

  test('uri on REST with an operator pattern that lets it through: still 400, not a 500', async () => {
    process.env.KNOWLEDGE_URI_PATTERN = '^docs:';

    const { status, body } = await put({ uri: 'docs:a\u0000b', content: 'a'.repeat(60) });

    expect(status).toBe(400);
    expect(body.error).toMatchObject({ code: 'INVALID_CONTENT', details: { uriNulIndex: 6 } });
    expect(invokePluginTool).not.toHaveBeenCalled();
  });

  // Review CR-001 and CR-002: the uri is checked with the content, before anything else can answer or log.
  const nulUri = 'docs:URINULCANARY\u0000b';
  const badFrontmatter = `---\nbroken: [unclosed\n---\n${'a'.repeat(60)}`;

  test('uri with invalid frontmatter in the content: the U+0000 refusal, not the frontmatter error that repeats the uri', async () => {
    const answer = await mcpIngest({ uri: nulUri, content: badFrontmatter });

    expect(answer).toEqual({
      success: false,
      error: {
        message: expect.stringMatching(/^The uri must not contain the character U\+0000 \(NUL\)/),
        code: 'INVALID_CONTENT',
        operation: 'ingest',
        contentLength: badFrontmatter.length,
        uriNulIndex: 17,
      },
    });
    expect(routerLogger.error).not.toHaveBeenCalled();
    expect(logged()).not.toContain('URINULCANARY');
  });

  test('uri on REST with a pattern that lets it through: refused before the duplicate search, and no log line holds the uri', async () => {
    process.env.KNOWLEDGE_URI_PATTERN = '^docs:';
    process.env.KNOWLEDGE_DEDUPLICATION_ENABLED = 'true';

    const { status, body, toolCalls } = await put({ uri: nulUri, content: 'a'.repeat(60) });

    expect(status).toBe(400);
    expect(body.error).toMatchObject({ code: 'INVALID_CONTENT', details: { contentLength: 60, uriNulIndex: 17 } });
    expect(toolCalls).toBe(0);
    expect(routerLogger.warn).toHaveBeenCalledWith('Knowledge ingest rejected: uri holds U+0000', {
      requestId: expect.any(String),
      contentLength: 60,
      uriNulIndex: 17,
    });
    expect(logged()).not.toContain('URINULCANARY');
  });

  test('uri when a content rule refuses first: that refusal, and its log line holds no uri', async () => {
    const answer = await mcpIngest({ uri: nulUri, content: 'too short' });

    expect(answer.error).toMatchObject({ code: 'INVALID_CONTENT', minLength: 50 });
    expect(logged()).not.toContain('URINULCANARY');
  });
});
