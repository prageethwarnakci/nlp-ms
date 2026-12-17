/**
 * manageKnowledge's unexpected-error paths keep the exception's text out of the response (GitHub issue #375).
 *
 * Each operation's catch answered a fixed message with the exception's text beside it, in `error.error`; the REST routes
 * forward that object as `details`. The plugin is made to throw (the agentic-tools call rejects, as a dropped connection to
 * the plugin does), so each operation reaches its own catch. The message and the shape stay (review CR-003: a client reading
 * `error.error` still gets a string); `error.error` is a fixed text naming the requestId; the exception's text reaches the
 * server log only.
 *
 * Positive cases: an invalid metadataFilter on search is the caller's error, a controlled validation message, and is still
 * returned; rollback's controlled refusals (a plugin older than the server, a uri that kept changing) are returned before
 * its catch and are pinned in knowledge-lifecycle-interleavings.test.ts.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));

import type { Logger } from '../../../src/core/error-handling';
import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry.js';
import { handleManageKnowledgeTool, type ManageKnowledgeInput } from '../../../src/tools/manage-knowledge.js';
import { canaryError, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';

const URI = 'https://github.com/test-org/test-repo/blob/main/docs/issue-375.md';
const CONTENT = 'A document long enough to pass the fifty-character content minimum for an ingest.';
const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

async function manage(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await handleManageKnowledgeTool(args as unknown as ManageKnowledgeInput, null, logger, 'req-375');
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.KNOWLEDGE_INGESTION_MODE;
  vi.mocked(isPluginInitialized).mockReturnValue(true);
  vi.mocked(invokePluginTool).mockRejectedValue(canaryError());
  vi.mocked(EmbeddingService).mockImplementation(function () {
    return {
      isAvailable: () => true,
      getStatus: () => ({ reason: undefined }),
      getDimensions: () => 3,
      generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
    } as never;
  });
});

describe.each([
  ['search', { operation: 'search', query: 'kubernetes' }, 'Search failed', 'Knowledge base search failed', 'searching the knowledge base'],
  ['deleteByUri', { operation: 'deleteByUri', uri: URI }, 'Delete operation failed', 'DeleteByUri operation failed', "deleting the document's chunks"],
  ['deleteAll', { operation: 'deleteAll' }, 'Delete all operation failed', 'DeleteAll knowledge base operation failed', 'deleting all knowledge base chunks'],
  ['listVersions', { operation: 'listVersions', uri: URI }, 'List versions operation failed', 'ListVersions operation failed', "listing the document's versions"],
  ['rollback', { operation: 'rollback', uri: URI, version: 1 }, 'Rollback operation failed', 'Rollback operation failed', 'rolling back the document'],
  ['ingest (direct mode)', { operation: 'ingest', uri: URI, content: CONTENT }, 'Document ingestion failed', 'Document ingestion failed', 'ingesting the document'],
])('%s, when the plugin throws', (_label, args, message, logMessage, action) => {
  const operation = (args as { operation: string }).operation;

  test('answers its fixed message, and a fixed error naming the requestId in place of the exception text', async () => {
    expect(await manage(args)).toEqual({
      success: false,
      error: { message, operation, error: `An unexpected error occurred while ${action} (requestId req-375)` },
    });
  });

  test('keeps the exception text out of the response, and logs it', async () => {
    expectNoCanaryIn(await manage(args));
    expectCanaryLogged(logger, logMessage, { requestId: 'req-375' });
  });
});

describe('search with an invalid metadataFilter', () => {
  test('still answers the validation message: it is the caller\'s error, not an exception\'s text', async () => {
    const result = await manage({ operation: 'search', query: 'kubernetes', metadataFilter: { trustLevel: 42 } });

    expect(result).toEqual({
      success: false,
      error: { message: 'Search failed', operation: 'search', error: 'Invalid knowledge filter: Invalid input' },
    });
    expect(invokePluginTool).not.toHaveBeenCalled();
  });
});
