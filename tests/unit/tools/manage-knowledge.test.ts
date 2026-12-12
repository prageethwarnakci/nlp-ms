/**
 * Unit Tests: Manage Knowledge Tool Job Mode
 *
 * Verifies that ingest requests switch to the Kubernetes Job path when
 * KNOWLEDGE_INGESTION_MODE=job.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/knowledge-ingestion-job.js', () => ({
  runKnowledgeIngestionJob: vi.fn(),
}));

import { isPluginInitialized, invokePluginTool } from '../../../src/core/plugin-registry.js';
import { runKnowledgeIngestionJob } from '../../../src/core/knowledge-ingestion-job.js';
import { ConsoleLogger, LogLevel } from '../../../src/core/error-handling.js';
import { CONFLICT_CODES, CONFLICT_SECRET, expectNoHostileContent, hostileConflictError, narrowedOf } from '../core/_helpers/ingest-conflict-payload';

describe('ManageKnowledge job mode', () => {
  const originalEnv = process.env;

  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    process.env = { ...originalEnv };
    vi.mocked(isPluginInitialized).mockReturnValue(true);
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test('routes ingest requests through the Kubernetes job helper', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';

    vi.mocked(runKnowledgeIngestionJob).mockResolvedValue({
      success: true,
      operation: 'ingest',
      chunksCreated: 1,
      chunkIds: ['chunk-1'],
      uri: 'https://github.com/test-org/test-repo/blob/main/docs/job-path.md',
      message: 'Successfully ingested document into 1 chunks',
    } as any);

    const { handleManageKnowledgeTool } = await import('../../../src/tools/manage-knowledge.js');

    const response = await handleManageKnowledgeTool(
      {
        operation: 'ingest',
        uri: 'https://github.com/test-org/test-repo/blob/main/docs/job-path.md',
        content: 'Job mode test document, long enough for the 50-character content minimum.',
        metadata: { source: 'unit-test' },
      },
      null,
      logger as any,
      'req-job-mode'
    );

    expect(runKnowledgeIngestionJob).toHaveBeenCalledWith(
      {
        content: 'Job mode test document, long enough for the 50-character content minimum.',
        uri: 'https://github.com/test-org/test-repo/blob/main/docs/job-path.md',
        metadata: { source: 'unit-test' },
        requestId: 'req-job-mode',
      },
      logger
    );

    expect(response).toEqual({
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            success: true,
            operation: 'ingest',
            chunksCreated: 1,
            chunkIds: ['chunk-1'],
            uri: 'https://github.com/test-org/test-repo/blob/main/docs/job-path.md',
            message: 'Successfully ingested document into 1 chunks',
          }, null, 2),
        },
      ],
    });
  });

  test('returns a structured error if job ingestion fails', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';

    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(new Error('job runner exploded'));

    const { handleManageKnowledgeTool } = await import('../../../src/tools/manage-knowledge.js');

    const response = await handleManageKnowledgeTool(
      {
        operation: 'ingest',
        uri: 'https://github.com/test-org/test-repo/blob/main/docs/job-path.md',
        content: 'Job mode test document, long enough for the 50-character content minimum.',
      },
      null,
      logger as any,
      'req-job-failure'
    );

    const parsed = JSON.parse(response.content[0].text);

    // GitHub issue #385: an error that is not the runner's own message (KnowledgeIngestionJobError) carries plugin,
    // kubectl or exception text, so it is logged and the caller gets a fixed text naming the requestId, in both places.
    const message = 'An unexpected error occurred while ingesting the document (requestId req-job-failure)';
    expect(parsed).toEqual({
      success: false,
      error: {
        message,
        operation: 'ingest',
        error: message,
      },
    });
  });

  // GitHub issue #246, design D4: a controlled conflict outcome of the worker reaches the caller with its code and details, as
  // direct mode returns them, so the REST layer can answer 409 in both modes. GitHub issue #480: whatever the error was built
  // with (here a conflict error that carries a worker's whole raw error object, as a future caller of the class might build
  // one), the caller gets the fixed message and only the allow-listed fields.
  /** A job-mode ingest whose runner rejects with a conflict error built from the worker's raw error object `raw`. */
  async function ingestRejectedWithConflict(code: (typeof CONFLICT_CODES)[number], raw: Record<string, unknown>, log: unknown) {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';
    const { KnowledgeIngestionConflictError } = await import('../../../src/core/knowledge-ingest-conflict.js');
    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(new KnowledgeIngestionConflictError(raw.message as string, code, raw));

    const { handleManageKnowledgeTool } = await import('../../../src/tools/manage-knowledge.js');
    const response = await handleManageKnowledgeTool(
      {
        operation: 'ingest',
        uri: 'https://example.com/d.md',
        content: 'Job mode conflict test document, long enough for the 50-character content minimum.',
      },
      null,
      log as Parameters<typeof handleManageKnowledgeTool>[2],
      'req-job-conflict'
    );
    return JSON.parse(response.content[0].text);
  }

  test.each(CONFLICT_CODES)('returns the %s conflict of a job-mode ingest narrowed, even from raw details', async (code) => {
    const raw = hostileConflictError(code);
    const { narrowIngestConflict } = await import('../../../src/core/knowledge-ingest-conflict.js');

    const payload = await ingestRejectedWithConflict(code, raw, logger);

    const { message } = narrowIngestConflict(code, raw);
    expect(payload).toEqual({ success: false, error: { ...narrowedOf(code, message), error: message } });
    expect(payload.error).not.toHaveProperty('uri');
    expectNoHostileContent(payload);
  });

  // GitHub issue #480, review CR-003: the real logger writes an error's message and stack, so the log line gets a fresh error
  // with the fixed message, never the conflict error itself, whatever message it was built with. The line keeps its fields.
  test.each(CONFLICT_CODES)('%s: the log line of a conflict error built with a hostile message carries only the narrowed message and details', async (code) => {
    const lines: string[] = [];
    const realLogger = new ConsoleLogger('ManageKnowledge', LogLevel.DEBUG, (line) => lines.push(line));
    const raw = hostileConflictError(code);
    const { narrowIngestConflict } = await import('../../../src/core/knowledge-ingest-conflict.js');

    await ingestRejectedWithConflict(code, raw, realLogger);

    const failed = lines.filter((line) => line.includes('Knowledge ingestion job failed'));
    const { message, details } = narrowIngestConflict(code, raw);
    expect(failed).toHaveLength(1);
    // Not `expectNoHostileContent`: the real logger's own `stack` key is expected in a line, the hostile text is not.
    for (const leaked of [CONFLICT_SECRET, 'line one', 'yyyy', 'secretish', 'somewhere (file.js']) {
      expect(lines.join('\n')).not.toContain(leaked);
    }
    expect(failed[0]).toContain(message);
    expect(failed[0]).toContain('"requestId":"req-job-conflict"');
    expect(failed[0]).toContain(`"code":"${code}"`);
    expect(failed[0]).toContain(JSON.stringify(details));
  });

  test('surfaces the real job-mode failure reason at the top-level error.message', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';

    // The real reason reaches the runner as the worker's own message or a failed Job's diagnostics, which the runner
    // throws as its own KnowledgeIngestionJobError (GitHub issue #385).
    const { KnowledgeIngestionJobError } = await import('../../../src/core/knowledge-ingestion-job-error.js');
    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(
      new KnowledgeIngestionJobError("Invalid 'scope' value 'secret' (must be one of: public, internal, restricted)")
    );

    const { handleManageKnowledgeTool } = await import('../../../src/tools/manage-knowledge.js');

    const response = await handleManageKnowledgeTool(
      {
        operation: 'ingest',
        uri: 'https://github.com/test-org/test-repo/blob/main/docs/job-path-scope.md',
        content: 'Job mode scope validation test document, past the 50-character content minimum.',
      },
      null,
      logger as any,
      'req-job-scope-failure'
    );

    const parsed = JSON.parse(response.content[0].text);

    expect(parsed.success).toBe(false);
    expect(parsed.error.message).toContain('scope');
    expect(parsed.error.error).toContain('scope');
  });

  test('rejects job-mode ingestion with invalid frontmatter before ever submitting the Kubernetes Job (CR-003)', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';

    const { handleManageKnowledgeTool } = await import('../../../src/tools/manage-knowledge.js');

    const response = await handleManageKnowledgeTool(
      {
        operation: 'ingest',
        uri: 'https://github.com/test-org/test-repo/blob/main/docs/invalid-frontmatter.md',
        content: '---\ntitle: X\n---\nBody content, long enough for the 50-character content minimum.',
      },
      null,
      logger as any,
      'req-job-invalid-frontmatter'
    );

    // The Job-submission path must never be reached for a synchronously
    // invalid document -- otherwise the caller waits out the Kubernetes Job
    // timeout for a rejection that was knowable immediately (CR-003).
    expect(runKnowledgeIngestionJob).not.toHaveBeenCalled();

    const parsed = JSON.parse(response.content[0].text);
    expect(parsed.success).toBe(false);
    expect(parsed.error.message).toContain("Missing or empty 'type' field");
  });

  test('submits the Kubernetes Job as normal when job-mode content has no frontmatter at all (CR-003)', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';

    vi.mocked(runKnowledgeIngestionJob).mockResolvedValue({
      success: true,
      operation: 'ingest',
      chunksCreated: 1,
      chunkIds: ['chunk-1'],
      uri: 'https://github.com/test-org/test-repo/blob/main/docs/no-frontmatter.md',
      message: 'Successfully ingested document into 1 chunks',
    } as any);

    const { handleManageKnowledgeTool } = await import('../../../src/tools/manage-knowledge.js');

    await handleManageKnowledgeTool(
      {
        operation: 'ingest',
        uri: 'https://github.com/test-org/test-repo/blob/main/docs/no-frontmatter.md',
        content: 'Plain content with no frontmatter block at all, past the 50-character content minimum.',
      },
      null,
      logger as any,
      'req-job-no-frontmatter'
    );

    // Frontmatter-less content is a legitimate, existing use case (generic
    // manageKnowledge ingestion has no obligation to carry OKF frontmatter) --
    // it must still reach the Job path unchanged.
    expect(runKnowledgeIngestionJob).toHaveBeenCalledTimes(1);
  });

  test('deletes all knowledge base chunks when deleteAll is requested', async () => {
    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({
        success: true,
        result: {
          success: true,
          data: {
            pointsCount: 3,
          },
        },
      } as any)
      .mockResolvedValueOnce({
        success: true,
        result: {
          success: true,
          message: 'deleted',
        },
      } as any);

    const { handleManageKnowledgeTool } = await import('../../../src/tools/manage-knowledge.js');

    const response = await handleManageKnowledgeTool(
      {
        operation: 'deleteAll',
      },
      null,
      logger as any,
      'req-delete-all'
    );

    expect(invokePluginTool).toHaveBeenNthCalledWith(
      1,
      'agentic-tools',
      'collection_stats',
      { collection: 'knowledge-base' }
    );
    expect(invokePluginTool).toHaveBeenNthCalledWith(
      2,
      'agentic-tools',
      'vector_delete_all',
      { collection: 'knowledge-base' }
    );

    const parsed = JSON.parse(response.content[0].text);
    expect(parsed).toEqual({
      success: true,
      operation: 'deleteAll',
      chunksDeleted: 3,
      message: 'Successfully deleted all 3 knowledge base chunks',
      confirmation: 'All knowledge base chunks have been permanently removed from the Vector DB',
      method: 'Efficient collection-wide deletion',
    });
  });

  test('returns a no-op success when the knowledge base collection does not exist', async () => {
    vi.mocked(invokePluginTool).mockResolvedValueOnce({
      success: false,
      error: {
        message: 'knowledge-base collection not found',
      },
    } as any);

    const { handleManageKnowledgeTool } = await import('../../../src/tools/manage-knowledge.js');

    const response = await handleManageKnowledgeTool(
      {
        operation: 'deleteAll',
      },
      null,
      logger as any,
      'req-delete-all-empty'
    );

    expect(invokePluginTool).toHaveBeenCalledTimes(1);

    const parsed = JSON.parse(response.content[0].text);
    expect(parsed).toEqual({
      success: true,
      operation: 'deleteAll',
      chunksDeleted: 0,
      message: 'No knowledge base chunks found to delete',
    });
  });

  test('lists deduplicated knowledge base documents with optional source filtering', async () => {
    vi.mocked(invokePluginTool).mockResolvedValueOnce({
      success: true,
      result: {
        success: true,
        data: [
          {
            id: 'chunk-1',
            payload: {
              uri: 'https://github.com/test-org/test-repo/blob/main/docs/doc-a.md',
              metadata: { sourceIdentifier: 'default/source-a', title: 'Doc A' },
              totalChunks: 2,
              ingestedAt: '2026-06-22T00:00:01.000Z',
            },
          },
          {
            id: 'chunk-2',
            payload: {
              uri: 'https://github.com/test-org/test-repo/blob/main/docs/doc-a.md',
              metadata: { sourceIdentifier: 'default/source-a', title: 'Doc A' },
              totalChunks: 2,
              ingestedAt: '2026-06-22T00:00:02.000Z',
            },
          },
        ],
      },
    } as any);

    const { listKnowledgeBaseDocuments } = await import('../../../src/tools/manage-knowledge.js');

    const result = await listKnowledgeBaseDocuments({
      limit: 25,
      sourceIdentifier: 'default/source-a',
    });

    expect(invokePluginTool).toHaveBeenCalledWith(
      'agentic-tools',
      'vector_list',
      {
        collection: 'knowledge-base',
        limit: 25,
        filter: {
          must: [
            {
              key: 'metadata.sourceIdentifier',
              match: {
                value: 'default/source-a',
              },
            },
          ],
        },
      }
    );

    expect(result).toEqual({
      success: true,
      documents: [
        {
          uri: 'https://github.com/test-org/test-repo/blob/main/docs/doc-a.md',
          chunkCount: 2,
          totalChunks: 2,
          ingestedAt: '2026-06-22T00:00:02.000Z',
          sourceIdentifier: 'default/source-a',
          metadata: { sourceIdentifier: 'default/source-a', title: 'Doc A' },
        },
      ],
      totalDocuments: 1,
      chunksScanned: 2,
      limit: 25,
      sourceIdentifier: 'default/source-a',
    });
  });
});
