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

// Direct mode's ingest, replaced so a direct-mode ingest that passes the content check is seen to reach it (#617).
vi.mock('../../../src/core/knowledge-ingestion.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/core/knowledge-ingestion.js')>()),
  ingestKnowledgeDocument: vi.fn(),
}));

import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry.js';
import { runKnowledgeIngestionJob } from '../../../src/core/knowledge-ingestion-job.js';
import { ingestKnowledgeDocument } from '../../../src/core/knowledge-ingestion.js';
import type { KnowledgeIngestionRequestTooLargeDetails } from '../../../src/core/knowledge-ingestion-job-error.js';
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
  vi.mocked(ingestKnowledgeDocument).mockResolvedValue({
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

    // Direct mode: in Job mode the content is also limited to 131,043 UTF-8 bytes (GitHub issue #617, tested below), so the
    // character maximum is the whole limit only here.
    test('10,485,760 characters are ingested in direct mode', async () => {
      process.env.KNOWLEDGE_INGESTION_MODE = 'direct';

      expect(await ingest('a'.repeat(10_485_760))).toMatchObject({ success: true });
      expect(ingestKnowledgeDocument).toHaveBeenCalledTimes(1);
      expect(runKnowledgeIngestionJob).not.toHaveBeenCalled();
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

/**
 * GitHub issue #617 (OpenSpec change ingest-job-content-byte-limit, design D1, D3, D6): in Job mode the shared content check
 * also counts UTF-8 bytes (at most 131,043), and the runner's own refusal of a request the cluster cannot take is returned
 * with the same code and numbers. The numbers are written out, not read from the module.
 */
describe('the MCP ingest in Job mode refuses a request the cluster cannot take, before and after the runner (#617)', () => {
  const CONTENT_CANARY = 'CONTENTBYTECANARY';
  const METADATA_CANARY = 'METADATABYTECANARY';
  const contentOfBytes = (bytes: number) => `${CONTENT_CANARY} ${'a'.repeat(bytes - CONTENT_CANARY.length - 1)}`;

  const tooManyBytes = (contentLength: number, contentBytes: number) => ({
    success: false,
    error: {
      message: expect.stringContaining('131,043 bytes'),
      code: 'INVALID_CONTENT',
      operation: 'ingest',
      contentLength,
      contentBytes,
      maxBytes: 131_043,
    },
  });

  beforeEach(() => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';
  });

  describe('the byte limit of the shared content check', () => {
    test('131,044 bytes get INVALID_CONTENT with the numbers flat inside error, before the plugin check and before any Job is submitted', async () => {
      expect(await ingest(contentOfBytes(131_044))).toEqual(tooManyBytes(131_044, 131_044));

      expect(runKnowledgeIngestionJob).not.toHaveBeenCalled();
      expect(invokePluginTool).not.toHaveBeenCalled();
      expect(isPluginInitialized).not.toHaveBeenCalled();
      expect(generateEmbedding).not.toHaveBeenCalled();
    });

    test('the refusal is logged once, as a warning with the request id, the uri and the numbers, and no log line carries the content', async () => {
      await ingest(contentOfBytes(131_044), { metadata: { note: METADATA_CANARY } });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith('Knowledge ingest rejected: content length out of bounds', {
        requestId: 'req-input-limits',
        uri: URI,
        contentLength: 131_044,
        contentBytes: 131_044,
        maxBytes: 131_043,
      });
      expect(logger.error).not.toHaveBeenCalled();
      expect(logged()).not.toContain(CONTENT_CANARY);
      expect(logged()).not.toContain(METADATA_CANARY);
    });

    test('the answer holds no part of the content or the metadata', async () => {
      const answer = await ingest(contentOfBytes(131_044), { metadata: { note: METADATA_CANARY } });

      expect(JSON.stringify(answer)).not.toContain(CONTENT_CANARY);
      expect(JSON.stringify(answer)).not.toContain(METADATA_CANARY);
    });

    test('bytes, not characters: 43,682 x U+20AC are refused with their 131,046 bytes, and 43,681 are submitted', async () => {
      expect(await ingest('€'.repeat(43_682))).toEqual(tooManyBytes(43_682, 131_046));
      expect(runKnowledgeIngestionJob).not.toHaveBeenCalled();

      expect(await ingest('€'.repeat(43_681))).toMatchObject({ success: true });
      expect(runKnowledgeIngestionJob).toHaveBeenCalledTimes(1);
    });

    test('exactly 131,043 bytes are submitted as a Job', async () => {
      const content = contentOfBytes(131_043);

      expect(await ingest(content)).toMatchObject({ success: true, operation: 'ingest', chunksCreated: 1 });
      expect(runKnowledgeIngestionJob).toHaveBeenCalledWith({ content, uri: URI, metadata: undefined, requestId: 'req-input-limits' }, logger);
      expect(logger.warn).not.toHaveBeenCalled();
    });

    test.each([
      ['unset', undefined],
      ['direct', 'direct'],
    ])('direct mode (%s): 200,000 bytes pass the content check and reach ingestKnowledgeDocument', async (_label, mode) => {
      if (mode === undefined) delete process.env.KNOWLEDGE_INGESTION_MODE;
      else process.env.KNOWLEDGE_INGESTION_MODE = mode;
      const content = 'a'.repeat(200_000);

      expect(await ingest(content)).toMatchObject({ success: true, operation: 'ingest' });

      expect(ingestKnowledgeDocument).toHaveBeenCalledWith({ content, uri: URI, metadata: undefined }, logger, 'req-input-limits');
      expect(runKnowledgeIngestionJob).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    test('content over the character maximum gets the character message, whatever the bytes', async () => {
      process.env.KNOWLEDGE_CONTENT_MAX_LENGTH = '200000';

      expect(await ingest('a'.repeat(200_001))).toEqual({
        success: false,
        error: {
          message: 'Content must not exceed 200000 characters',
          code: 'INVALID_CONTENT',
          operation: 'ingest',
          contentLength: 200_001,
          maxLength: 200_000,
        },
      });
    });
  });

  describe('the runner refuses a request the content check cannot see', () => {
    const annotationRefusal = {
      message: 'The Job for this document would be larger than the 262,144 bytes the cluster takes for a Job\'s annotations.',
      details: { contentLength: 100_000, contentBytes: 100_000, annotationBytes: 600_123, maxAnnotationBytes: 262_144 },
    };

    async function refuse(refusal: { message: string; details: KnowledgeIngestionRequestTooLargeDetails }) {
      const { KnowledgeIngestionRequestTooLargeError } = await import('../../../src/core/knowledge-ingestion-job-error.js');
      vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(new KnowledgeIngestionRequestTooLargeError(refusal.message, refusal.details));
    }

    test('its message, its code and its numbers are returned in the shape of the content check, flat inside error', async () => {
      await refuse(annotationRefusal);

      expect(await ingest(contentOfBytes(100_000), { metadata: { note: METADATA_CANARY } })).toEqual({
        success: false,
        error: {
          message: annotationRefusal.message,
          code: 'INVALID_CONTENT',
          operation: 'ingest',
          contentLength: 100_000,
          contentBytes: 100_000,
          annotationBytes: 600_123,
          maxAnnotationBytes: 262_144,
        },
      });
    });

    test('it is logged once, as a warning with the request id, the uri and the numbers; nothing of the request is logged', async () => {
      await refuse(annotationRefusal);

      await ingest(contentOfBytes(100_000), { metadata: { note: METADATA_CANARY } });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith('Knowledge ingest rejected: job request too large', {
        requestId: 'req-input-limits',
        uri: URI,
        contentLength: 100_000,
        contentBytes: 100_000,
        annotationBytes: 600_123,
        maxAnnotationBytes: 262_144,
      });
      expect(logger.error).not.toHaveBeenCalled();
      expect(logged()).not.toContain(CONTENT_CANARY);
      expect(logged()).not.toContain(METADATA_CANARY);
    });

    test('a refusal of the metadata keeps its message and its numbers: the metadata\'s size and its own limit, no contentBytes', async () => {
      await refuse({
        message: 'The metadata must not exceed 131,042 bytes of JSON text when knowledge ingestion runs as a Job.',
        details: { contentLength: 100, metadataBytes: 131_043, maxBytes: 131_042 },
      });

      expect(await ingest(contentOfBytes(100))).toEqual({
        success: false,
        error: {
          message: 'The metadata must not exceed 131,042 bytes of JSON text when knowledge ingestion runs as a Job.',
          code: 'INVALID_CONTENT',
          operation: 'ingest',
          contentLength: 100,
          metadataBytes: 131_043,
          maxBytes: 131_042,
        },
      });
    });

    test('a refusal of the uri keeps its message and its numbers: the uri\'s size and its own limit, no contentBytes', async () => {
      await refuse({
        message: 'The uri must not exceed 131,047 bytes when knowledge ingestion runs as a Job.',
        details: { contentLength: 100, uriBytes: 131_048, maxBytes: 131_047 },
      });

      expect(await ingest(contentOfBytes(100))).toEqual({
        success: false,
        error: {
          message: 'The uri must not exceed 131,047 bytes when knowledge ingestion runs as a Job.',
          code: 'INVALID_CONTENT',
          operation: 'ingest',
          contentLength: 100,
          uriBytes: 131_048,
          maxBytes: 131_047,
        },
      });
    });

    test('the log line of a metadata or a uri refusal holds the numbers of that input and nothing of the request', async () => {
      await refuse({
        message: 'The metadata must not exceed 131,042 bytes of JSON text when knowledge ingestion runs as a Job.',
        details: { contentLength: 100, metadataBytes: 131_043, maxBytes: 131_042 },
      });
      await ingest(contentOfBytes(100), { metadata: { note: METADATA_CANARY } });
      await refuse({
        message: 'The uri must not exceed 131,047 bytes when knowledge ingestion runs as a Job.',
        details: { contentLength: 100, uriBytes: 131_048, maxBytes: 131_047 },
      });
      await ingest(contentOfBytes(100));

      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenNthCalledWith(1, 'Knowledge ingest rejected: job request too large', {
        requestId: 'req-input-limits',
        uri: URI,
        contentLength: 100,
        metadataBytes: 131_043,
        maxBytes: 131_042,
      });
      // A refusal because the uri is too large holds its size and no uri (GitHub issue #617, audit AU-001).
      expect(logger.warn).toHaveBeenNthCalledWith(2, 'Knowledge ingest rejected: job request too large', {
        requestId: 'req-input-limits',
        contentLength: 100,
        uriBytes: 131_048,
        maxBytes: 131_047,
      });
      expect(logged()).not.toContain(METADATA_CANARY);
    });

    test('any other runner error keeps its old answer: no code, the runner\'s message (a KnowledgeIngestionJobError) or the fixed text (any other)', async () => {
      const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');

      vi.mocked(runKnowledgeIngestionJob).mockRejectedValueOnce(new KnowledgeIngestionJobError('The Job failed.'));
      expect(await ingest(contentOfBytes(100))).toEqual({
        success: false,
        error: { message: 'The Job failed.', operation: 'ingest', error: 'The Job failed.' },
      });

      vi.mocked(runKnowledgeIngestionJob).mockRejectedValueOnce(new Error('kubectl said something private'));
      const answer = (await ingest(contentOfBytes(100))) as { error: { message: string; code?: string } };
      expect(answer.error.code).toBeUndefined();
      expect(JSON.stringify(answer)).not.toContain('kubectl said something private');
    });
  });
});

describe('a refusal line holds at most 2,048 characters of the uri, however long it is (#617, audit AU-001)', () => {
  const MEGABYTE = 1024 * 1024;
  // A uri has no length of its own below the 64 MB body cap, and a refusal is cheap for a caller (one character of content is
  // refused by the minimum rule), so one request must not be able to write the uri whole into the log.
  const hugeUri = `github:${'b'.repeat(60 * MEGABYTE - 'github:'.length)}`;
  const BOUNDED_LINE_BYTES = 4096;

  /** The warnings of the test with this message: the fields the logger was given and the bytes it would write for the call. */
  const warnings = (message: string) =>
    logger.warn.mock.calls
      .filter((call) => call[0] === message)
      .map((call) => ({ fields: call[1] as Record<string, unknown>, bytes: Buffer.byteLength(JSON.stringify(call)) }));

  async function refuseRunnerWith(details: KnowledgeIngestionRequestTooLargeDetails, message = 'The request is too large for the Job.') {
    const { KnowledgeIngestionRequestTooLargeError } = await import('../../../src/core/knowledge-ingestion-job-error.js');
    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(new KnowledgeIngestionRequestTooLargeError(message, details));
  }

  test('the content check refuses one character of content: the line holds the request id, the numbers and the first 2,048 characters of a 60 MB uri', async () => {
    const answer = await ingest('x', { uri: hugeUri });

    expect(answer).toMatchObject({ success: false, error: { code: 'INVALID_CONTENT', contentLength: 1, minLength: 50 } });
    const lines = warnings('Knowledge ingest rejected: content length out of bounds');
    expect(lines).toHaveLength(1);
    expect(lines[0].bytes).toBeLessThan(BOUNDED_LINE_BYTES);
    expect(lines[0].fields.requestId).toBe('req-input-limits');
    expect(lines[0].fields.contentLength).toBe(1);
    expect(lines[0].fields.minLength).toBe(50);
    expect((lines[0].fields.uri as string).length).toBe(2048);
    expect((lines[0].fields.uri as string) === hugeUri.slice(0, 2048)).toBe(true);
  });

  test('in Job mode content over the byte limit with a 60 MB uri: the line holds the numbers and the cut uri', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';

    await ingest('a'.repeat(131_044), { uri: hugeUri });

    const lines = warnings('Knowledge ingest rejected: content length out of bounds');
    expect(lines).toHaveLength(1);
    expect(lines[0].bytes).toBeLessThan(BOUNDED_LINE_BYTES);
    expect(lines[0].fields).toMatchObject({ requestId: 'req-input-limits', contentLength: 131_044, contentBytes: 131_044, maxBytes: 131_043 });
    expect((lines[0].fields.uri as string) === hugeUri.slice(0, 2048)).toBe(true);
  });

  test('the logged uri never grows with the uri: 3 KB and 60 MB of uri write the same size of line', async () => {
    await ingest('x', { uri: `github:${'b'.repeat(3 * 1024)}` });
    await ingest('x', { uri: hugeUri });

    const lines = warnings('Knowledge ingest rejected: content length out of bounds');
    expect(lines).toHaveLength(2);
    expect(lines[1].bytes).toBe(lines[0].bytes);
  });

  test('a uri of up to 2,048 characters is logged whole, as before', async () => {
    const uri = `github:${'b'.repeat(2048 - 'github:'.length)}`;

    await ingest('x', { uri });

    const lines = warnings('Knowledge ingest rejected: content length out of bounds');
    expect((lines[0].fields.uri as string) === uri).toBe(true);
  });

  describe('the runner refuses a request the content check cannot see', () => {
    beforeEach(() => {
      process.env.KNOWLEDGE_INGESTION_MODE = 'job';
    });

    test('a refusal for the annotation: the line holds the request id, the numbers and the first 2,048 characters of a 60 MB uri', async () => {
      await refuseRunnerWith({ contentLength: 100, contentBytes: 100, annotationBytes: 600_123, maxAnnotationBytes: 262_144 });

      const answer = await ingest('c'.repeat(100), { uri: hugeUri });

      expect(answer).toMatchObject({ success: false, error: { code: 'INVALID_CONTENT', annotationBytes: 600_123 } });
      const lines = warnings('Knowledge ingest rejected: job request too large');
      expect(lines).toHaveLength(1);
      expect(lines[0].bytes).toBeLessThan(BOUNDED_LINE_BYTES);
      expect(lines[0].fields).toMatchObject({
        requestId: 'req-input-limits',
        contentLength: 100,
        contentBytes: 100,
        annotationBytes: 600_123,
        maxAnnotationBytes: 262_144,
      });
      expect((lines[0].fields.uri as string) === hugeUri.slice(0, 2048)).toBe(true);
    });

    test('a refusal for the metadata: the same, with the metadata\'s own numbers', async () => {
      await refuseRunnerWith({ contentLength: 100, metadataBytes: 131_043, maxBytes: 131_042 });

      await ingest('c'.repeat(100), { uri: hugeUri });

      const lines = warnings('Knowledge ingest rejected: job request too large');
      expect(lines).toHaveLength(1);
      expect(lines[0].bytes).toBeLessThan(BOUNDED_LINE_BYTES);
      expect(lines[0].fields).toMatchObject({ requestId: 'req-input-limits', contentLength: 100, metadataBytes: 131_043, maxBytes: 131_042 });
      expect((lines[0].fields.uri as string) === hugeUri.slice(0, 2048)).toBe(true);
    });

    test('a refusal because the uri is too large logs uriBytes and no uri: the line is a few hundred bytes', async () => {
      const uriBytes = Buffer.byteLength(hugeUri);
      await refuseRunnerWith({ contentLength: 100, uriBytes, maxBytes: 131_047 });

      await ingest('c'.repeat(100), { uri: hugeUri });

      const lines = warnings('Knowledge ingest rejected: job request too large');
      expect(lines).toHaveLength(1);
      expect(lines[0].bytes).toBeLessThan(512);
      expect(lines[0].fields).toEqual({ requestId: 'req-input-limits', contentLength: 100, uriBytes, maxBytes: 131_047 });
      expect(Object.keys(lines[0].fields)).not.toContain('uri');
    });

    test('a refusal because the uri is too large logs no uri, whatever the size of the uri in the line', async () => {
      await refuseRunnerWith({ contentLength: 100, uriBytes: 131_048, maxBytes: 131_047 });

      await ingest('c'.repeat(100), { uri: `github:${'b'.repeat(40)}` });

      const lines = warnings('Knowledge ingest rejected: job request too large');
      expect(Object.keys(lines[0].fields)).not.toContain('uri');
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
