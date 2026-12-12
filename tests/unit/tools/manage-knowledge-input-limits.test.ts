/**
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length): the manageKnowledge tool's input limits.
 *
 * - ingest (design D1): the knowledge-base content-length rule REST applies, from the shared check: at least
 *   KNOWLEDGE_CONTENT_MIN_LENGTH characters after trimming, at most KNOWLEDGE_CONTENT_MAX_LENGTH as received. A refusal is
 *   the tool's error result with code INVALID_CONTENT, REST's message and details, before the plugin check and before
 *   anything is embedded, stored or submitted as a job.
 * - search (design D5): a query of at most 2,000 characters as received. A longer one gets QUERY_TOO_LONG with its length
 *   and the limit, before any embedding or vector search, and no log line carries its text.
 *
 * The limits are written out, not read from the module, so a change to either fails here. The HTTP-level cases (REST and
 * the MCP SDK client) are in tests/unit/interfaces/request-input-limits-http.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/knowledge-ingestion-job.js', () => ({
  runKnowledgeIngestionJob: vi.fn(),
}));

vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));

import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry.js';
import { runKnowledgeIngestionJob } from '../../../src/core/knowledge-ingestion-job.js';
import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { handleManageKnowledgeTool } from '../../../src/tools/manage-knowledge.js';

const URI = 'https://github.com/test-org/test-repo/blob/main/docs/input-limits.md';
const QUERY_LIMIT = 2000;
const CANARY = 'QUERYLENGTHCANARY';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const generateEmbedding = vi.fn();

async function manage(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await handleManageKnowledgeTool(args as never, null, logger as never, 'req-input-limits');
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

const ingest = (content: unknown, extra: Record<string, unknown> = {}) => manage({ operation: 'ingest', uri: URI, content, ...extra });
const search = (query: unknown) => manage({ operation: 'search', query });

/** Every logger call of the test, as one string. */
const logged = () =>
  (['debug', 'info', 'warn', 'error', 'fatal'] as const).flatMap((level) => logger[level].mock.calls.map((call) => JSON.stringify(call))).join('\n');

/** A query of exactly `length` characters that carries the canary. */
const queryOfLength = (length: number) => `${CANARY} ${'q'.repeat(length - CANARY.length - 1)}`;

const savedEnv = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.KNOWLEDGE_CONTENT_MIN_LENGTH;
  delete process.env.KNOWLEDGE_CONTENT_MAX_LENGTH;
  delete process.env.KNOWLEDGE_INGESTION_MODE;
  vi.mocked(isPluginInitialized).mockReturnValue(true);
  vi.mocked(invokePluginTool).mockResolvedValue({ success: true, result: { success: true, data: [] } } as never);
  vi.mocked(runKnowledgeIngestionJob).mockResolvedValue({
    success: true,
    operation: 'ingest',
    chunksCreated: 1,
    chunkIds: ['chunk-1'],
    uri: URI,
    message: 'Successfully ingested document into 1 chunks',
  } as never);
  generateEmbedding.mockResolvedValue([0.1, 0.2, 0.3]);
  vi.mocked(EmbeddingService).mockImplementation(function () {
    return { isAvailable: () => true, getStatus: () => ({ reason: undefined }), generateEmbedding } as never;
  });
});

afterEach(() => {
  process.env = { ...savedEnv };
});

describe('the MCP ingest applies the content-length rule REST applies (#345, design D1)', () => {
  const tooLong = (contentLength: number, maxLength: number) => ({
    success: false,
    error: { message: `Content must not exceed ${maxLength} characters`, code: 'INVALID_CONTENT', operation: 'ingest', contentLength, maxLength },
  });
  const tooShort = (contentLength: number, minLength: number) => ({
    success: false,
    error: { message: `Content must be at least ${minLength} characters`, code: 'INVALID_CONTENT', operation: 'ingest', contentLength, minLength },
  });

  /** Nothing was embedded, stored or submitted as a job, and the plugin was not consulted. */
  function expectNothingIngested(): void {
    expect(runKnowledgeIngestionJob).not.toHaveBeenCalled();
    expect(invokePluginTool).not.toHaveBeenCalled();
    expect(generateEmbedding).not.toHaveBeenCalled();
    expect(isPluginInitialized).not.toHaveBeenCalled();
  }

  describe('the maximum (lowered to 100 characters through KNOWLEDGE_CONTENT_MAX_LENGTH)', () => {
    beforeEach(() => {
      process.env.KNOWLEDGE_CONTENT_MAX_LENGTH = '100';
    });

    test('content one character over the maximum gets INVALID_CONTENT with REST\'s message, and nothing is ingested', async () => {
      expect(await ingest('a'.repeat(101))).toEqual(tooLong(101, 100));
      expectNothingIngested();
    });

    test('in job mode no Kubernetes Job is submitted for it', async () => {
      process.env.KNOWLEDGE_INGESTION_MODE = 'job';

      expect(await ingest('a'.repeat(101))).toEqual(tooLong(101, 100));
      expectNothingIngested();
    });

    test('the maximum counts the content as received: trailing whitespace counts', async () => {
      expect(await ingest(`${'a'.repeat(100)}\n`)).toEqual(tooLong(101, 100));
    });

    test('content of exactly the maximum is ingested as before', async () => {
      process.env.KNOWLEDGE_INGESTION_MODE = 'job';
      const content = 'a'.repeat(100);

      expect(await ingest(content)).toMatchObject({ success: true, operation: 'ingest', chunksCreated: 1 });
      expect(runKnowledgeIngestionJob).toHaveBeenCalledWith({ content, uri: URI, metadata: undefined, requestId: 'req-input-limits' }, logger);
    });
  });

  describe('the default maximum, 10,485,760 characters', () => {
    test('10,485,761 characters are refused', async () => {
      expect(await ingest('a'.repeat(10_485_761))).toEqual(tooLong(10_485_761, 10_485_760));
      expectNothingIngested();
    });

    test('10,485,760 characters are ingested', async () => {
      process.env.KNOWLEDGE_INGESTION_MODE = 'job';

      expect(await ingest('a'.repeat(10_485_760))).toMatchObject({ success: true });
      expect(runKnowledgeIngestionJob).toHaveBeenCalledTimes(1);
    });
  });

  describe('the minimum, 50 characters after trimming (a behavior change for MCP callers)', () => {
    test('49 characters get INVALID_CONTENT "Content must be at least 50 characters", and nothing is ingested', async () => {
      expect(await ingest('a'.repeat(49))).toEqual(tooShort(49, 50));
      expectNothingIngested();
    });

    test('the minimum counts the trimmed content; the reported length is the content as received', async () => {
      expect(await ingest(`   ${'a'.repeat(49)}   `)).toEqual(tooShort(55, 50));
    });

    test('whitespace-only content gets the minimum error', async () => {
      expect(await ingest(' '.repeat(60))).toEqual(tooShort(60, 50));
    });

    test('content of exactly 50 characters after trimming is ingested', async () => {
      process.env.KNOWLEDGE_INGESTION_MODE = 'job';

      expect(await ingest(`  ${'a'.repeat(50)}  `)).toMatchObject({ success: true });
      expect(runKnowledgeIngestionJob).toHaveBeenCalledTimes(1);
    });

    test('KNOWLEDGE_CONTENT_MIN_LENGTH moves it, as it does for REST', async () => {
      process.env.KNOWLEDGE_CONTENT_MIN_LENGTH = '10';
      process.env.KNOWLEDGE_INGESTION_MODE = 'job';

      expect(await ingest('a'.repeat(9))).toEqual(tooShort(9, 10));
      expect(await ingest('a'.repeat(10))).toMatchObject({ success: true });
    });
  });

  describe('order: the presence checks keep their answers, and the content rule runs before the plugin check', () => {
    test('a missing content keeps "Missing required parameter: content"', async () => {
      expect(await manage({ operation: 'ingest', uri: URI })).toEqual({
        success: false,
        error: { message: 'Missing required parameter: content', operation: 'ingest', hint: 'Provide the document content to ingest' },
      });
    });

    test('an empty content keeps "Missing required parameter: content"', async () => {
      expect(await ingest('')).toMatchObject({ success: false, error: { message: 'Missing required parameter: content' } });
    });

    test('a missing uri keeps "Missing required parameter: uri", even when the content is too short', async () => {
      expect(await manage({ operation: 'ingest', content: 'short' })).toMatchObject({
        success: false,
        error: { message: 'Missing required parameter: uri', operation: 'ingest' },
      });
    });

    test('with the plugin unavailable, too-short content still gets INVALID_CONTENT, not "Plugin system not available"', async () => {
      vi.mocked(isPluginInitialized).mockReturnValue(false);

      expect(await ingest('short')).toEqual(tooShort(5, 50));
    });

    test('in job mode, too-short content with invalid frontmatter gets INVALID_CONTENT before the frontmatter check', async () => {
      process.env.KNOWLEDGE_INGESTION_MODE = 'job';

      expect(await ingest('---\ntitle: X\n---\nBody.')).toEqual(tooShort(22, 50));
      expectNothingIngested();
    });
  });
});

describe('the manageKnowledge search refuses a query over 2,000 characters (#345, design D5)', () => {
  test('a 2,001-character query gets QUERY_TOO_LONG with its length and the limit; nothing is embedded or searched', async () => {
    const result = await search(queryOfLength(QUERY_LIMIT + 1));

    expect(result).toEqual({
      success: false,
      error: {
        message: `The query is ${QUERY_LIMIT + 1} characters long; at most ${QUERY_LIMIT} are accepted. Please shorten it.`,
        code: 'QUERY_TOO_LONG',
        operation: 'search',
        queryLength: QUERY_LIMIT + 1,
        maxLength: QUERY_LIMIT,
      },
    });
    expect(generateEmbedding).not.toHaveBeenCalled();
    expect(invokePluginTool).not.toHaveBeenCalled();
  });

  test('no log line carries the refused query\'s text; the refusal is logged with its length', async () => {
    await search(queryOfLength(QUERY_LIMIT + 1));

    expect(logged()).not.toContain(CANARY);
    expect(logger.warn).toHaveBeenCalledWith('Knowledge search rejected: query too long', {
      requestId: 'req-input-limits',
      queryLength: QUERY_LIMIT + 1,
      maxLength: QUERY_LIMIT,
    });
  });

  test('the query is measured as received: surrounding whitespace counts', async () => {
    const result = await search(` ${'q'.repeat(QUERY_LIMIT)}`);

    expect(result).toMatchObject({ success: false, error: { code: 'QUERY_TOO_LONG', queryLength: QUERY_LIMIT + 1 } });
  });

  test('a query of exactly 2,000 characters is embedded and searched as before', async () => {
    const query = queryOfLength(QUERY_LIMIT);

    const result = await search(query);

    expect(result).toMatchObject({ success: true, operation: 'search', query });
    expect(generateEmbedding).toHaveBeenCalledWith(query);
    expect(invokePluginTool).toHaveBeenCalledWith('agentic-tools', 'vector_search', expect.any(Object));
  });

  test('a missing query keeps "Missing required parameter: query"', async () => {
    expect(await manage({ operation: 'search' })).toEqual({
      success: false,
      error: { message: 'Missing required parameter: query', operation: 'search', hint: 'Provide a natural language search query' },
    });
  });
});
