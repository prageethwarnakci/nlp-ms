/**
 * The REST routes' unexpected-error paths keep the exception's text out of the response (GitHub issue #375).
 *
 * The routes that run a tool (GET /api/v1/version, POST /api/v1/nlp/resolutions and /dispatches) answered EXECUTION_ERROR
 * with the exception's text as the message; the knowledge routes answered a fixed message with the text in
 * `details.error`. Each request here goes through the real RestApiRouter, with a tool registry whose handlers throw and a
 * plugin whose calls reject, so each route reaches its own catch. Status, code and shape stay (review CR-003: the knowledge
 * routes keep `details.error`, now a fixed text); every fixed text names the requestId, which meta.requestId also carries;
 * the exception's text reaches the server log only.
 *
 * Positive case: the tool routes' own timeout is a controlled message, not an exception's text, and is still returned.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/core/plugin-registry', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/tools/manage-knowledge', async (importActual) => ({
  ...(await importActual<object>()),
  listKnowledgeBaseDocuments: vi.fn(),
}));

import type { Logger } from '../../../src/core/error-handling';
import type { NlpMs } from '../../../src/core/index';
import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry';
import { RestApiRouter } from '../../../src/interfaces/rest-api';
import { RestToolRegistry } from '../../../src/interfaces/rest-registry';
import { listKnowledgeBaseDocuments } from '../../../src/tools/manage-knowledge';
import { canaryError, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';

const URI = 'https://github.com/test-org/test-repo/blob/main/docs/issue-375.md';
const CONTENT = 'A document long enough to pass the fifty-character content minimum for an ingest.';
const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

interface Answer {
  status: number;
  body: { success: boolean; error: { code: string; message: string; details?: unknown }; meta: { requestId: string } };
}

/** What the router answers when every registered tool's handler runs `handler`. */
async function answer(
  method: string,
  url: string,
  body?: unknown,
  handler: () => Promise<unknown> = () => Promise.reject(canaryError()),
  requestTimeout?: number
): Promise<Answer> {
  const registry = new RestToolRegistry(logger);
  for (const name of ['version', 'resolveIntent', 'dispatchIntent', 'manageKnowledge']) {
    registry.registerTool({ name, description: name, inputSchema: {}, handler });
  }
  const router = new RestApiRouter(registry, {} as NlpMs, logger, undefined, requestTimeout ? { requestTimeout } : {});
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
  await router.handleRequest({ method, url, headers: {} } as unknown as IncomingMessage, res, body);
  return { status, body: JSON.parse(text) };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(isPluginInitialized).mockReturnValue(true);
  vi.mocked(invokePluginTool).mockRejectedValue(canaryError());
  vi.mocked(listKnowledgeBaseDocuments).mockRejectedValue(canaryError());
});

describe.each([
  ['GET /api/v1/version', 'GET', '/api/v1/version', undefined, 'EXECUTION_ERROR', 'Tool execution failed', 'running the version tool'],
  ['POST /api/v1/nlp/resolutions', 'POST', '/api/v1/nlp/resolutions', { intent: 'x' }, 'EXECUTION_ERROR', 'Tool execution failed', 'running the resolveIntent tool'],
  ['POST /api/v1/nlp/dispatches', 'POST', '/api/v1/nlp/dispatches', {}, 'EXECUTION_ERROR', 'Tool execution failed', 'running the dispatchIntent tool'],
])('%s, when the tool throws', (_label, method, url, body, code, logMessage, action) => {
  test('answers 500 and its code with a fixed message naming the requestId', async () => {
    const { status, body: response } = await answer(method, url, body);

    expect(status).toBe(500);
    expect(response.error).toEqual({
      code,
      message: `An unexpected error occurred while ${action} (requestId ${response.meta.requestId})`,
    });
  });

  test('keeps the exception text out of the response, and logs it', async () => {
    const { body: response } = await answer(method, url, body);

    expectNoCanaryIn(response);
    expectCanaryLogged(logger, logMessage, { requestId: response.meta.requestId, toolName: expect.any(String) });
  });
});

describe.each([
  ['GET /api/v1/knowledge', 'GET', '/api/v1/knowledge?q=kubernetes', undefined, 'SEARCH_ERROR', 'Failed to search knowledge base', 'Knowledge search request failed', 'searching the knowledge base'],
  ['DELETE /api/v1/knowledge', 'DELETE', '/api/v1/knowledge', undefined, 'DELETE_ERROR', 'Failed to delete all knowledge base chunks', 'Knowledge delete request failed', 'deleting all knowledge base chunks'],
  ['DELETE /api/v1/knowledge?uri=', 'DELETE', `/api/v1/knowledge?uri=${encodeURIComponent(URI)}`, undefined, 'DELETE_ERROR', 'Failed to delete knowledge base chunks for URI', 'Knowledge delete request failed', "deleting the document's chunks"],
  ['GET /api/v1/knowledge/versions', 'GET', `/api/v1/knowledge/versions?uri=${encodeURIComponent(URI)}`, undefined, 'LIST_VERSIONS_ERROR', 'Failed to list document versions', 'Knowledge list versions request failed', "listing the document's versions"],
  ['POST /api/v1/knowledge/rollback', 'POST', '/api/v1/knowledge/rollback', { uri: URI, version: 1 }, 'ROLLBACK_ERROR', 'Failed to roll back document', 'Knowledge rollback request failed', 'rolling back the document'],
  ['POST /api/v1/knowledge', 'POST', '/api/v1/knowledge', { uri: URI, content: CONTENT }, 'INGEST_ERROR', 'Failed to ingest document', 'Knowledge ingest request failed', 'ingesting the document'],
  ['DELETE /api/v1/knowledge/source/:id', 'DELETE', '/api/v1/knowledge/source/issue-375-source', undefined, 'DELETE_SOURCE_ERROR', 'Failed to delete knowledge source', 'Delete knowledge source request failed', 'deleting the knowledge source'],
  ['GET /api/v1/knowledge/documents', 'GET', '/api/v1/knowledge/documents', undefined, 'LIST_DOCUMENTS_ERROR', 'Failed to list knowledge documents', 'List knowledge documents request failed', 'listing knowledge documents'],
])('%s, when the tool or the plugin throws', (_label, method, url, body, code, message, logMessage, action) => {
  test('answers 500 and its code with its fixed message, and details.error a fixed text naming the requestId', async () => {
    const { status, body: response } = await answer(method, url, body);

    expect(status).toBe(500);
    expect(response.error).toEqual({
      code,
      message,
      details: { error: `An unexpected error occurred while ${action} (requestId ${response.meta.requestId})` },
    });
  });

  test('keeps the exception text out of the response, and logs it', async () => {
    const { body: response } = await answer(method, url, body);

    expectNoCanaryIn(response);
    expectCanaryLogged(logger, logMessage, { requestId: response.meta.requestId });
  });
});

describe('a tool route that times out', () => {
  test('still answers its own timeout message: it is not an exception\'s text', async () => {
    const { status, body: response } = await answer('GET', '/api/v1/version', undefined, () => new Promise(() => {}), 20);

    expect(status).toBe(500);
    expect(response.error).toEqual({ code: 'EXECUTION_ERROR', message: 'Request timeout exceeded' });
  });
});
