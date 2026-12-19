/**
 * The knowledge workers make no plugin call that the plugin refuses the worker credential (GitHub #644, OpenSpec change
 * scope-worker-credential-to-knowledge-collection).
 *
 * The ingest Job, the KB sync and the KB reconcile run against the in-memory store fake, and every call they make is put
 * to the plugin's own permission functions, the ones `POST /execute` decides with. A worker path that starts using another
 * tool or another collection fails here, not as a 403 in a cluster.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

vi.mock('../../../src/core/git-utils.js', () => ({ cloneRepo: vi.fn() }));
vi.mock('../../../src/core/embedding-service.js', () => ({ EmbeddingService: vi.fn() }));

import { cloneRepo } from '../../../src/core/git-utils.js';
import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { ingestKnowledgeDocument } from '../../../src/core/knowledge-ingestion.js';
import { runKnowledgeGitSync } from '../../../src/jobs/knowledge-git-sync-worker.js';
import { runKnowledgeReconcile } from '../../../src/jobs/knowledge-reconcile-worker.js';
import type { Logger } from '../../../src/core/error-handling.js';
import { isCollectionPermitted, isToolPermitted } from '../../../packages/agentic-tools/src/auth';
import { buildVersion, installKnowledgeStoreFake, type KnowledgeStoreFake } from './_helpers/knowledge-store-fake';

const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const URI = 'https://example.test/docs/scope.md';
const REQUEST_ID = 'req-scope';

let fake: KnowledgeStoreFake;

/** The tools the run called, and the calls the plugin would answer 403 to the worker token. */
function workerCalls() {
  const calls = fake.spy.mock.calls.map(([, tool, args]) => ({ tool: tool as string, args: args as Record<string, unknown> }));
  return {
    tools: [...new Set(calls.map((call) => call.tool))].sort(),
    refused: calls.filter((call) => !isToolPermitted('worker', call.tool) || !isCollectionPermitted('worker', call.tool, call.args)),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  fake = installKnowledgeStoreFake();
  vi.mocked(EmbeddingService).mockImplementation(function () {
    return {
      isAvailable: () => true,
      getStatus: () => ({ provider: 'fake', model: 'fake' }),
      getDimensions: () => 3,
      generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
    } as unknown as EmbeddingService;
  });
});

describe('what the knowledge workers call is allowed to the worker credential', () => {
  test('the ingest Job: a new document, a changed one, and a failed store that rolls back', async () => {
    await expect(ingestKnowledgeDocument({ uri: URI, content: 'first version' }, logger, REQUEST_ID)).resolves.toMatchObject({ success: true });
    await expect(ingestKnowledgeDocument({ uri: URI, content: 'second version' }, logger, REQUEST_ID)).resolves.toMatchObject({ success: true });
    fake.failOn('vector_store', (args) => (args.id as string).endsWith('#v3#1'), 'disk full', { kind: 'tool' });
    await expect(ingestKnowledgeDocument({ uri: URI, content: 'third version' }, logger, REQUEST_ID)).resolves.toMatchObject({ success: false });

    expect(workerCalls()).toEqual({
      tools: ['collection_initialize', 'knowledge_chunk', 'vector_delete', 'vector_query', 'vector_store', 'vector_update_payload'],
      refused: [],
    });
  });

  test('the KB sync: ingests the repository and deletes the document that left it', async () => {
    fake.seed(buildVersion('https://example.test/repo/blob/main/kb/gone.md', 1));
    vi.mocked(cloneRepo).mockImplementation(async (_url: string, directory: string) => {
      fs.mkdirSync(path.join(directory, 'kb'), { recursive: true });
      const frontmatter = "type: intent-resolution-config\ntitle: Kept\ndescription: fixture\ntags: [test]\ntimestamp: '2026-09-07'\nscope: internal\nservice: [surgical-connectivity]";
      fs.writeFileSync(path.join(directory, 'kb', 'kept.md'), `---\n${frontmatter}\n---\nbody text`);
      return { localPath: directory, branch: 'main' };
    });

    const summary = await runKnowledgeGitSync(
      { repoUrl: 'https://example.test/repo', branch: 'main', basePath: 'kb', sourceIdentifier: 'scope', requestId: REQUEST_ID },
      logger
    );

    expect(summary.documentsDeleted).toBe(1);
    expect(summary.errors).toEqual([]);
    expect(workerCalls()).toEqual({
      tools: ['collection_initialize', 'knowledge_chunk', 'vector_delete', 'vector_list', 'vector_query', 'vector_store'],
      refused: [],
    });
  });

  test('the KB reconcile: scans the knowledge base and retires the older of two active versions', async () => {
    fake.seed([...buildVersion(URI, 1), ...buildVersion(URI, 2)]);

    const { summary } = await runKnowledgeReconcile({ logger, requestId: REQUEST_ID, settings: { graceMs: 1000, dryRun: false }, write: () => undefined });

    expect(summary.converged).toBe(1);
    expect(workerCalls()).toEqual({ tools: ['vector_query', 'vector_update_payload'], refused: [] });
  });
});
