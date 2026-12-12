/**
 * GET /api/v1/knowledge/documents keeps the plugin's text out of its answer (GitHub issue #385, path 1).
 *
 * listKnowledgeBaseDocuments returns the plugin's error text in `error` when the plugin answers `success: false` (at the
 * call level, or inside the tool's result, as it does when Qdrant fails), and the route used that text as the 500 message.
 * The request goes through the real RestApiRouter and the real listKnowledgeBaseDocuments; only the plugin is a fake. The
 * status, the code and the details stay; the message is a fixed text naming the requestId (meta.requestId carries the same
 * one); the plugin's text reaches the server log only.
 *
 * Positive cases: the route's own reason for a plugin system that is not available is still answered (503
 * PLUGIN_UNAVAILABLE), and a collection that does not exist yet is still an empty list.
 *
 * DELETE /api/v1/knowledge/source/:sourceIdentifier, the route the controller calls to clean up a GitKnowledgeSource,
 * forwarded the plugin's text the same way, in `details.error` of its 500 DELETE_SOURCE_ERROR answers: when the chunk query
 * fails (at the call level or in the tool's result) and when deleting a chunk fails. Code, status, message and the other
 * details stay; `details.error` holds the fixed text. A collection that does not exist yet still deletes nothing (200).
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/core/plugin-registry', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

import type { Logger } from '../../../src/core/error-handling';
import type { NlpMs } from '../../../src/core/index';
import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry';
import { RestApiRouter } from '../../../src/interfaces/rest-api';
import { RestToolRegistry } from '../../../src/interfaces/rest-registry';
import { CANARY_TEXT, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';

type InvokeAnswer = Awaited<ReturnType<typeof invokePluginTool>>;

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

interface Answer {
  status: number;
  body: {
    success: boolean;
    data?: { documents: unknown[] };
    error?: { code: string; message: string; details?: unknown };
    meta: { requestId: string };
  };
}

async function listDocuments(query = ''): Promise<Answer> {
  const router = new RestApiRouter(new RestToolRegistry(logger), {} as NlpMs, logger);
  let status = 0;
  let text = '';
  const res = {
    setHeader: vi.fn(),
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: string) => {
      text = chunk ?? '';
    },
  } as unknown as ServerResponse;
  await router.handleRequest(
    { method: 'GET', url: `/api/v1/knowledge/documents${query}`, headers: {} } as unknown as IncomingMessage,
    res,
    undefined
  );
  return { status, body: JSON.parse(text) };
}

async function deleteSource(sourceIdentifier: string): Promise<Answer> {
  const router = new RestApiRouter(new RestToolRegistry(logger), {} as NlpMs, logger);
  let status = 0;
  let text = '';
  const res = {
    setHeader: vi.fn(),
    writeHead: (code: number) => {
      status = code;
    },
    end: (chunk?: string) => {
      text = chunk ?? '';
    },
  } as unknown as ServerResponse;
  await router.handleRequest(
    { method: 'DELETE', url: `/api/v1/knowledge/source/${sourceIdentifier}`, headers: {} } as unknown as IncomingMessage,
    res,
    undefined
  );
  return { status, body: JSON.parse(text) };
}

const pluginCallFails = { sessionId: 's', success: false, error: { code: 'FAKE', message: CANARY_TEXT }, state: {} };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isPluginInitialized).mockReturnValue(true);
});

describe.each([
  ['the plugin call fails', { sessionId: 's', success: false, error: { code: 'FAKE', message: CANARY_TEXT }, state: {} }],
  ["the tool's result says it failed", { sessionId: 's', success: true, result: { success: false, error: CANARY_TEXT, message: CANARY_TEXT }, state: {} }],
])('GET /api/v1/knowledge/documents, when %s', (_label, answer) => {
  beforeEach(() => {
    vi.mocked(invokePluginTool).mockResolvedValue(answer as InvokeAnswer);
  });

  test('answers 500 LIST_DOCUMENTS_ERROR with a fixed message naming the requestId, and the same details', async () => {
    const { status, body } = await listDocuments('?sourceIdentifier=docs-385&limit=5');

    expect(status).toBe(500);
    expect(body.error).toEqual({
      code: 'LIST_DOCUMENTS_ERROR',
      message: `An unexpected error occurred while listing knowledge documents (requestId ${body.meta.requestId})`,
      details: { sourceIdentifier: 'docs-385', limit: 5 },
    });
  });

  test("keeps the plugin's text out of the answer, and logs it", async () => {
    const { body } = await listDocuments();

    expectNoCanaryIn(body);
    expectCanaryLogged(logger, 'List knowledge documents request failed', { requestId: body.meta.requestId }, 'string');
  });
});

describe("GET /api/v1/knowledge/documents, the route's own answers", () => {
  test('a plugin system that is not available is still 503 PLUGIN_UNAVAILABLE with its reason', async () => {
    vi.mocked(isPluginInitialized).mockReturnValue(false);

    const { status, body } = await listDocuments();

    expect(status).toBe(503);
    expect(body.error).toMatchObject({ code: 'PLUGIN_UNAVAILABLE', message: 'Plugin system not available' });
  });

  test('a collection that does not exist yet is still an empty list', async () => {
    vi.mocked(invokePluginTool).mockResolvedValue({
      sessionId: 's',
      success: false,
      error: { code: 'FAKE', message: 'Collection knowledge-base Not Found' },
      state: {},
    } as InvokeAnswer);

    const { status, body } = await listDocuments();

    expect(status).toBe(200);
    expect(body.data).toMatchObject({ documents: [] });
  });
});

describe.each([
  ['the chunk query call fails', pluginCallFails],
  ["the chunk query's result says it failed", { sessionId: 's', success: true, result: { success: false, error: CANARY_TEXT, message: CANARY_TEXT }, state: {} }],
])('DELETE /api/v1/knowledge/source/:sourceIdentifier, when %s', (_label, answer) => {
  beforeEach(() => {
    vi.mocked(invokePluginTool).mockResolvedValue(answer as InvokeAnswer);
  });

  test('answers 500 DELETE_SOURCE_ERROR with the same message, and the fixed text in details.error', async () => {
    const { status, body } = await deleteSource('docs-385');

    expect(status).toBe(500);
    expect(body.error).toEqual({
      code: 'DELETE_SOURCE_ERROR',
      message: 'Failed to query chunks for deletion',
      details: { error: `An unexpected error occurred while deleting the knowledge source (requestId ${body.meta.requestId})` },
    });
  });

  test("keeps the plugin's text out of the answer, and logs it", async () => {
    const { body } = await deleteSource('docs-385');

    expectNoCanaryIn(body);
    expectCanaryLogged(logger, 'Plugin query failed', { requestId: body.meta.requestId, sourceIdentifier: 'docs-385' }, 'string');
  });
});

describe('DELETE /api/v1/knowledge/source/:sourceIdentifier, when deleting a chunk fails', () => {
  beforeEach(() => {
    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce({
        sessionId: 's',
        success: true,
        result: { success: true, data: [{ id: 'chunk-1', payload: {} }, { id: 'chunk-2', payload: {} }], message: 'ok' },
        state: {},
      } as InvokeAnswer)
      .mockResolvedValueOnce({ sessionId: 's', success: true, result: { success: true }, state: {} } as InvokeAnswer)
      .mockResolvedValueOnce(pluginCallFails as InvokeAnswer);
  });

  test('answers 500 DELETE_SOURCE_ERROR with the same message and details, and the fixed text in details.error', async () => {
    const { status, body } = await deleteSource('docs-385');

    expect(status).toBe(500);
    expect(body.error).toEqual({
      code: 'DELETE_SOURCE_ERROR',
      message: 'Failed to delete chunk',
      details: {
        chunkId: 'chunk-2',
        error: `An unexpected error occurred while deleting the knowledge source (requestId ${body.meta.requestId})`,
        chunksDeletedBeforeFailure: 1,
      },
    });
    expectNoCanaryIn(body);
    expectCanaryLogged(logger, 'Failed to delete chunk', { requestId: body.meta.requestId, chunkId: 'chunk-2', deletedSoFar: 1 }, 'string');
  });
});

describe("DELETE /api/v1/knowledge/source/:sourceIdentifier, the route's own answers", () => {
  test('a collection that does not exist yet still deletes nothing', async () => {
    vi.mocked(invokePluginTool).mockResolvedValue({
      sessionId: 's',
      success: false,
      error: { code: 'FAKE', message: 'Collection knowledge-base Not Found' },
      state: {},
    } as InvokeAnswer);

    const { status, body } = await deleteSource('docs-385');

    expect(status).toBe(200);
    expect(body.data).toEqual({ sourceIdentifier: 'docs-385', chunksDeleted: 0 });
  });
});
