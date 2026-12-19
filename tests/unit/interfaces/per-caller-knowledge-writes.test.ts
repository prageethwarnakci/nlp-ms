/**
 * Unit tests: who may change the knowledge base (OpenSpec change add-per-caller-authentication, group 4; capability
 * knowledge-write-authorization, GitHub issue #431).
 *
 * A real MCPServer on a loopback port, with the agentic-tools plugin, the ingest Job runner and the embedding service faked,
 * so that whatever a write would chunk, embed, store, delete or submit is seen. In per-caller mode every write route and
 * every write operation of manageKnowledge is refused without the role knowledge-writer and does none of that; a caller with
 * the role gets through, and the log names it; reading and asking stay open to every authenticated caller; and without a
 * callers file, or with authentication switched off, nothing is restricted.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';

const { generateEmbedding } = vi.hoisted(() => ({ generateEmbedding: vi.fn(async () => [0.1, 0.2, 0.3]) }));

vi.mock('../../../src/core/plugin-registry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/core/plugin-registry')>()),
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/knowledge-ingestion-job', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/core/knowledge-ingestion-job')>()),
  runKnowledgeIngestionJob: vi.fn(),
}));

vi.mock('../../../src/core/embedding-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/core/embedding-service')>()),
  EmbeddingService: vi.fn(function () {
    return { isAvailable: () => true, getStatus: () => ({}), getDimensions: () => 3, generateEmbedding };
  }),
}));

// Asking runs an AI tool loop: faked, as whether it is reached is all that matters here.
vi.mock('../../../src/tools/knowledge-ask', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/tools/knowledge-ask')>()),
  handleKnowledgeAskTool: vi.fn(async () => ({ success: true, answer: 'answered', sources: [], chunks: [] })),
}));

import { ConsoleLogger } from '../../../src/core/error-handling';
import { runKnowledgeIngestionJob } from '../../../src/core/knowledge-ingestion-job';
import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry';
import { handleKnowledgeAskTool } from '../../../src/tools/knowledge-ask';
import type { TestServer } from './_helpers/http-test-server';
import { bearer, mcpCall, mcpClient, sha256, startCallerServer } from './_helpers/per-caller-server';

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
mkdirSync('./tmp', { recursive: true });
const dir = mkdtempSync('./tmp/per-caller-knowledge-');
process.env.NLP_MS_SESSION_DIR = dir;

const SHARED = 'shared-token-of-the-knowledge-write-test';
const CURATOR = randomBytes(32).toString('hex');
const OPERATOR = randomBytes(32).toString('hex');

const callersFile = join(dir, 'callers.json');
writeFileSync(
  callersFile,
  JSON.stringify({
    callers: [
      { id: 'curator', tokenSha256: [sha256(CURATOR)], roles: ['knowledge-writer'] },
      // Every other role: none of them lets a caller change the knowledge base.
      { id: 'operator', tokenSha256: [sha256(OPERATOR)], roles: ['override-approver', 'proxy-writer'] },
    ],
  })
);

const REFUSED = [
  { caller: 'operator', token: OPERATOR },
  { caller: 'shared-token', token: SHARED },
];

/** The document a caller would change to define the specification catalogue that dispatch trusts. */
const URI = 'test:kb/spec-identity-catalogue.md';
const DOCUMENT = { uri: URI, content: 'A catalogue document long enough to pass the fifty-character minimum of an ingest.' };

/** Every REST route that changes the knowledge base, with the line that names who changed it. */
const REST_WRITES: Array<{ method: string; url: string; body?: Record<string, unknown>; line: string }> = [
  { method: 'POST', url: '/api/v1/knowledge', body: DOCUMENT, line: 'Knowledge ingest request completed' },
  { method: 'PUT', url: '/api/v1/knowledge', body: DOCUMENT, line: 'Knowledge ingest request completed' },
  { method: 'DELETE', url: '/api/v1/knowledge', line: 'Knowledge delete all request completed' },
  { method: 'DELETE', url: `/api/v1/knowledge?uri=${encodeURIComponent(URI)}`, line: 'Knowledge delete-by-uri request completed' },
  { method: 'DELETE', url: '/api/v1/knowledge/source/my-source', line: 'Delete knowledge source operation completed' },
  { method: 'POST', url: '/api/v1/knowledge/rollback', body: { uri: URI, version: 1 }, line: 'Knowledge rollback request completed' },
  { method: 'POST', url: '/api/v1/knowledge/source/my-source/reingest', line: 'KB chunks deleted for re-ingestion request' },
];

/** Every manageKnowledge operation that changes the knowledge base, with the line that names who changed it. */
const MCP_WRITES: Array<{ operation: string; args: Record<string, unknown>; line: string }> = [
  { operation: 'ingest', args: DOCUMENT, line: 'Knowledge ingestion job completed' },
  { operation: 'deleteByUri', args: { uri: URI }, line: 'DeleteByUri operation completed' },
  { operation: 'deleteAll', args: {}, line: 'DeleteAll knowledge base operation completed' },
  { operation: 'rollback', args: { uri: URI, version: 1 }, line: 'Rollback operation completed' },
];

const reply = (data: unknown) => ({ success: true, result: { success: true, data } }) as never;

/** One active version of the document, stored in one chunk. */
const CHUNK = { id: 'chunk-1', payload: { uri: URI, content: DOCUMENT.content, chunkIndex: 0, totalChunks: 1, version: 1, lifecycleState: 'active' } };

/** What a request did to the knowledge base, or set out to do: plugin calls, ingest Jobs and embeddings. */
const work = () => ({
  plugin: vi.mocked(invokePluginTool).mock.calls.map(([, tool]) => tool),
  jobs: vi.mocked(runKnowledgeIngestionJob).mock.calls.length,
  embeddings: generateEmbedding.mock.calls.length,
});
const NO_WORK = { plugin: [], jobs: 0, embeddings: 0 };

async function rest(target: TestServer, token: string, method: string, url: string, body?: unknown) {
  const response = await fetch(`${target.baseUrl}${url}`, {
    method,
    headers: { ...bearer(token), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, body: (await response.json()) as { success?: boolean; error?: { code?: string; message?: string } } };
}

let perCaller: TestServer;
const clients = new Map<string, Client>();

beforeAll(async () => {
  perCaller = await startCallerServer(SHARED, callersFile);
  for (const token of [CURATOR, OPERATOR, SHARED]) clients.set(token, await mcpClient(perCaller, token));
});

afterAll(async () => {
  for (const client of clients.values()) await client.close();
  await perCaller?.server.stop();
  rmSync(dir, { recursive: true, force: true });
});

let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  process.env.KNOWLEDGE_INGESTION_MODE = 'job';
  info = vi.spyOn(ConsoleLogger.prototype, 'info');
  warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
  vi.mocked(isPluginInitialized).mockReturnValue(true);
  vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string) => {
    // The guard token and the updated flag are what a rollback needs to flip a version.
    if (tool === 'vector_query') return { success: true, result: { success: true, data: [CHUNK], guardToken: 'guard-1' } } as never;
    if (tool === 'vector_update_payload') return reply({ updated: true, guardToken: 'guard-2' });
    if (tool === 'collection_stats') return reply({ pointsCount: 1 });
    return reply([]);
  });
  vi.mocked(runKnowledgeIngestionJob).mockResolvedValue({ success: true, operation: 'ingest', chunksCreated: 1, chunkIds: ['chunk-1'], uri: URI } as never);
});

afterEach(() => {
  delete process.env.KNOWLEDGE_INGESTION_MODE;
  info.mockRestore();
  warn.mockRestore();
});

describe('a write over REST', () => {
  test.each(REST_WRITES)('$method $url is refused without knowledge-writer and does nothing', async ({ method, url, body }) => {
    for (const { caller, token } of REFUSED) {
      const answer = await rest(perCaller, token, method, url, body);

      expect(answer).toMatchObject({ status: 403, body: { success: false, error: { code: 'FORBIDDEN', message: expect.stringContaining('knowledge-writer') } } });
      expect(warn).toHaveBeenCalledWith('Access refused', expect.objectContaining({ caller, role: 'knowledge-writer' }));
    }
    expect(work()).toEqual(NO_WORK);
  });

  test.each(REST_WRITES)('$method $url is served to a caller with the role, and the log names it', async ({ method, url, body, line }) => {
    const answer = await rest(perCaller, CURATOR, method, url, body);

    expect(answer).toMatchObject({ status: 200, body: { success: true } });
    expect(work()).not.toEqual(NO_WORK);
    expect(info).toHaveBeenCalledWith(line, expect.objectContaining({ caller: 'curator' }));
  });
});

describe('a write over MCP', () => {
  test.each(MCP_WRITES)('$operation is refused without knowledge-writer and does nothing', async ({ operation, args }) => {
    for (const { caller, token } of REFUSED) {
      const refused = await mcpCall(clients.get(token) as Client, 'manageKnowledge', { operation, ...args });

      expect(refused.isError).toBe(true);
      expect(refused.content[0].text).toContain('knowledge-writer');
      expect(warn).toHaveBeenCalledWith('Access refused', expect.objectContaining({ caller, tool: 'manageKnowledge', role: 'knowledge-writer' }));
    }
    expect(work()).toEqual(NO_WORK);
  });

  test.each(MCP_WRITES)('$operation is run for a caller with the role, and the log names it', async ({ operation, args, line }) => {
    const answer = await mcpCall(clients.get(CURATOR) as Client, 'manageKnowledge', { operation, ...args });

    expect(answer.isError).toBeFalsy();
    expect(JSON.parse(answer.content[0].text)).toMatchObject({ success: true, operation });
    expect(work()).not.toEqual(NO_WORK);
    expect(info).toHaveBeenCalledWith('Processing manageKnowledge tool request', expect.objectContaining({ operation, caller: 'curator' }));
    expect(info).toHaveBeenCalledWith(line, expect.objectContaining({ caller: 'curator' }));
  });

  test('an ingest in the server process names the caller too', async () => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'direct';

    await mcpCall(clients.get(CURATOR) as Client, 'manageKnowledge', { operation: 'ingest', ...DOCUMENT });

    expect(runKnowledgeIngestionJob).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledWith('Processing manageKnowledge tool request', expect.objectContaining({ operation: 'ingest', caller: 'curator' }));
  });
});

describe('reading needs no role', () => {
  test.each([
    '/api/v1/knowledge?q=catalogue',
    '/api/v1/knowledge/documents',
    `/api/v1/knowledge/versions?uri=${encodeURIComponent(URI)}`,
  ])('GET %s is served to every authenticated caller', async (url) => {
    for (const { token } of REFUSED) expect((await rest(perCaller, token, 'GET', url)).status).toBe(200);
    expect(warn).not.toHaveBeenCalledWith('Access refused', expect.anything());
  });

  test.each([
    { operation: 'search', args: { query: 'catalogue' } },
    { operation: 'listVersions', args: { uri: URI } },
  ])('manageKnowledge $operation is run for every authenticated caller', async ({ operation, args }) => {
    for (const { token } of REFUSED) {
      const answer = await mcpCall(clients.get(token) as Client, 'manageKnowledge', { operation, ...args });
      expect(answer.isError).toBeFalsy();
      expect(JSON.parse(answer.content[0].text)).toMatchObject({ success: true, operation });
    }
  });

  test('a question is answered for every authenticated caller, over REST and MCP', async () => {
    for (const { token } of REFUSED) {
      expect(await rest(perCaller, token, 'POST', '/api/v1/nlp/queries', { query: 'catalogue' })).toMatchObject({ status: 200, body: { success: true } });
      const answer = await mcpCall(clients.get(token) as Client, 'askQueries', { query: 'catalogue' });
      expect(answer.isError).toBeFalsy();
      expect(answer.content[0].text).toContain('answered');
    }
    expect(handleKnowledgeAskTool).toHaveBeenCalledTimes(2 * REFUSED.length);
  });
});

describe('the shared token', () => {
  test('writes when the operator gives it the role', async () => {
    const granted = await startCallerServer(SHARED, callersFile, { NLP_MS_SHARED_TOKEN_ROLES: 'knowledge-writer' });
    try {
      expect((await rest(granted, SHARED, 'DELETE', '/api/v1/knowledge')).status).toBe(200);
      expect(work().plugin).toContain('vector_delete_all');
    } finally {
      await granted.server.stop();
    }
  });

});

describe('without a callers file nothing is restricted', () => {
  test.each([
    { mode: 'the one shared token', disabled: undefined },
    { mode: 'authentication switched off', disabled: 'true' },
  ])('with $mode every write runs as before, over REST and MCP', async ({ disabled }) => {
    const unrestricted = await startCallerServer(SHARED, null, {}, disabled);
    const client = await mcpClient(unrestricted, SHARED);
    try {
      for (const { method, url, body } of REST_WRITES) {
        expect(await rest(unrestricted, SHARED, method, url, body)).toMatchObject({ status: 200, body: { success: true } });
      }
      for (const { operation, args } of MCP_WRITES) {
        const answer = await mcpCall(client, 'manageKnowledge', { operation, ...args });
        expect(answer.isError).toBeFalsy();
        expect(JSON.parse(answer.content[0].text)).toMatchObject({ success: true, operation });
      }
      // POST, PUT and the MCP ingest.
      expect(runKnowledgeIngestionJob).toHaveBeenCalledTimes(3);
      expect(work().plugin).toContain('vector_delete_all');
      expect(warn).not.toHaveBeenCalledWith('Access refused', expect.anything());
    } finally {
      await client.close();
      await unrestricted.server.stop();
    }
  });
});
