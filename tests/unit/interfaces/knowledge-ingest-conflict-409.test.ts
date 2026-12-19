/**
 * What a caller of POST /api/v1/knowledge gets for a knowledge-ingestion conflict, in both ingestion modes (GitHub issue #480,
 * OpenSpec change bound-kb-ingest-conflict-409-payload; capability knowledge-ingest-concurrency, "Conflict outcomes are
 * reported as HTTP 409 by the REST API").
 *
 * The request goes through the real RestApiRouter and the real manageKnowledge handler. In job mode the real Job runner runs
 * over a faked cluster (the plugin's kubectl calls), so the worker's result line is whatever the test prints; in direct mode
 * the in-process ingest is faked. A worker error object that is huge, multi-line, credential-shaped and carries extra fields
 * must reach the REST 409 body and the MCP error with only the allow-listed fields and the fixed message of its code. The
 * paths beside it (a non-conflict worker failure, a failed pod) keep their status, code and text.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/core/plugin-registry', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/knowledge-ingestion', async (importActual) => ({
  ...(await importActual<object>()),
  ingestKnowledgeDocument: vi.fn(),
}));

import { ingestKnowledgeDocument } from '../../../src/core/knowledge-ingestion';
import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry';
import { RestToolRegistry } from '../../../src/interfaces/rest-registry';
import { handleManageKnowledgeTool } from '../../../src/tools/manage-knowledge';
import { routerAnswer, routerLogger } from './helpers/rest-router-harness';
import {
  CONFLICT_CODES,
  expectAllowListedKeys,
  expectNoHostileContent,
  hostileConflictError,
  narrowedOf,
} from '../core/_helpers/ingest-conflict-payload';

const BODY = {
  uri: 'https://github.com/test-org/test-repo/blob/main/docs/conflict-480.md',
  content: 'A document long enough to pass the fifty-character content minimum for an ingest.',
};

interface Answer {
  status: number;
  body: { error: { code: string; message: string; details: Record<string, unknown> } };
  tool: { success: boolean; error: Record<string, unknown> };
}

/** POST the ingest through the router; `tool` is what manageKnowledge answered the router (the MCP payload). */
async function ingest(): Promise<Answer> {
  let tool: Answer['tool'] | undefined;
  const registry = new RestToolRegistry(routerLogger);
  registry.registerTool({
    name: 'manageKnowledge',
    description: 'manageKnowledge',
    inputSchema: {},
    handler: async (...args: unknown[]) => {
      const response = await handleManageKnowledgeTool(args[0] as never, null, routerLogger, args[3] as string);
      tool = JSON.parse(response.content[0].text);
      return response;
    },
  });
  const { status, body } = await routerAnswer('POST', '/api/v1/knowledge', BODY, {}, registry);
  return { status, body: body as unknown as Answer['body'], tool: tool as unknown as Answer['tool'] };
}

const reply = (data: string) => ({ success: true, result: { success: true, data } }) as never;

/** The faked cluster: the worker's Job completes and its pod's last log line is `resultLine`. */
function jobPrints(resultLine: string): void {
  vi.mocked(invokePluginTool)
    .mockResolvedValueOnce(reply('applied'))
    .mockResolvedValueOnce(reply('Complete'))
    .mockResolvedValueOnce(reply('kb-ingest-conflict-480-pod'))
    .mockResolvedValueOnce(reply(resultLine));
}

const originalEnv = process.env;

beforeEach(() => {
  vi.resetAllMocks();
  process.env = { ...originalEnv, KNOWLEDGE_DEDUPLICATION_ENABLED: 'false' };
  process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
  process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
  process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '2';
  vi.mocked(isPluginInitialized).mockReturnValue(true);
});

afterEach(() => {
  process.env = originalEnv;
});

describe.each(CONFLICT_CODES)('a %s conflict', (code) => {
  const hostile = hostileConflictError(code);

  test('in job mode: 409 with the code, the fixed message and only the allow-listed fields, in the REST body and the MCP error', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';
    jobPrints(JSON.stringify({ success: false, error: hostile }));

    const { status, body, tool } = await ingest();

    expect(status).toBe(409);
    expect(body.error.code).toBe(code);
    expect(body.error.details).toEqual({ ...narrowedOf(code, body.error.message), error: body.error.message });
    expect(tool).toEqual({ success: false, error: body.error.details });
    expect(body.error.message).toMatch(/^[A-Z][^\n]{40,400}$/);
    expectNoHostileContent({ body, tool });
    expectAllowListedKeys(body.error.details);
  });

  test('in direct mode: 409 with the same code, message and fields as job mode, and no `error` copy', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'direct';
    vi.mocked(ingestKnowledgeDocument).mockResolvedValue({ success: false, error: hostile } as never);

    const { status, body, tool } = await ingest();

    expect(status).toBe(409);
    expect(body.error.code).toBe(code);
    expect(body.error.details).toEqual(narrowedOf(code, body.error.message));
    expect(tool).toEqual({ success: false, error: body.error.details });
    expectNoHostileContent({ body, tool });
  });

  test('in job mode, a worker error with an empty message and fields of the wrong type: 409, the fixed message, only the code and operation', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';
    jobPrints(JSON.stringify({ success: false, error: { message: '', code, version: '2', retired: 'yes', attempts: -1, uri: 5 } }));

    const { status, body } = await ingest();

    expect(status).toBe(409);
    expect(Object.keys(body.error.details).sort()).toEqual(['code', 'error', 'message', 'operation']);
    expect(body.error.message.length).toBeGreaterThan(40);
  });
});

describe('beside a conflict', () => {
  test('a non-conflict worker failure is still a 500 INGEST_ERROR with the worker message, bounded and redacted (GitHub issue #401)', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';
    jobPrints(JSON.stringify({ success: false, error: { message: 'embedding failed', code: 'INGEST_ERROR', extra: 'kept' } }));

    const { status, body } = await ingest();

    expect(status).toBe(500);
    expect(body.error.code).toBe('INGEST_ERROR');
    expect(body.error.message).toBe('Knowledge ingestion job failed: embedding failed');
    expect(body.error.details).toMatchObject({ operation: 'ingest', error: 'Knowledge ingestion job failed: embedding failed' });
  });

  test('a failed pod is still a 500 INGEST_ERROR with the pod summary (GitHub issue #400)', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';
    vi.mocked(invokePluginTool)
      .mockResolvedValueOnce(reply('applied'))
      .mockResolvedValueOnce(reply('Failed'))
      .mockResolvedValueOnce(reply('kb-ingest-pod-1=Failed'))
      .mockResolvedValueOnce(reply('Error: boom\n    at main (worker.js:1)'));

    const { status, body } = await ingest();

    expect(status).toBe(500);
    expect(body.error.code).toBe('INGEST_ERROR');
    expect(body.error.message).toBe(
      'Knowledge ingestion job did not complete (pods: kb-ingest-pod-1=Failed): the Job reported the Failed condition'
    );
  });

});
