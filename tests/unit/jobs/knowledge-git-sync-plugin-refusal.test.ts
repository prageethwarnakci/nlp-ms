/**
 * Unit Test: a KB sync file whose chunk call the plugin refuses for its size (GitHub issue #643, OpenSpec change
 * limit-plugin-execute-body, review finding CR-002).
 *
 * The sync applies no content limit, so a synced file can make a knowledge_chunk call over the plugin's body limit.
 * `knowledge-git-sync-worker.test.ts` fakes the ingest, so it cannot show what such a refusal leaves behind. Here the
 * real worker and the real ingest run against the stateful fake of the plugin calls, which refuses the chunk call of
 * one file.
 */
import * as fs from 'fs';
import * as path from 'path';
import { describe, test, expect, vi, afterEach } from 'vitest';

vi.mock('../../../src/core/git-utils.js', () => ({ cloneRepo: vi.fn() }));
vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));
vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  listKnowledgeBaseDocuments: vi.fn(),
}));

import { cloneRepo } from '../../../src/core/git-utils.js';
import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { listKnowledgeBaseDocuments } from '../../../src/tools/manage-knowledge.js';
import {
  buildDocumentUri,
  runKnowledgeGitSync,
} from '../../../src/jobs/knowledge-git-sync-worker.js';
import type { Logger } from '../../../src/core/error-handling.js';
import {
  clearPluginStub,
  createEmbeddingStub,
} from '../core/_helpers/vector-plugin-stub';
import {
  buildVersion,
  installKnowledgeStoreFake,
} from '../core/_helpers/knowledge-store-fake';

const REPO = 'https://github.com/test-org/test-repo';
const DOCUMENT = [
  '---',
  'type: kb-index',
  'title: A document',
  'description: A document the sync accepts',
  'tags: [sync]',
  'timestamp: 2026-01-01T00:00:00Z',
  'scope: public',
  '---',
  'A document.',
].join('\n');
const uriOf = (file: string) => buildDocumentUri(REPO, 'main', `kb/${file}`);

afterEach(() => {
  clearPluginStub();
});

describe('KB sync against a plugin that refuses a file as too large (#643)', () => {
  test('fails that file alone, keeps its stored version and ingests the others', async () => {
    const tooLarge = uriOf('too-large.md');
    const small = uriOf('small.md');
    const fake = installKnowledgeStoreFake();
    fake.seed(buildVersion(tooLarge, 1));
    const stored = fake.pointsOf(tooLarge);
    fake.failOn(
      'knowledge_chunk',
      args => args.uri === tooLarge,
      'Plugin returned HTTP 413'
    );
    const embeddings = createEmbeddingStub({
      dimensions: 3,
      status: {
        available: true,
        provider: 'openai',
        model: 'model-a',
        dimensions: 3,
      },
    });
    vi.mocked(EmbeddingService).mockImplementation(function () {
      return embeddings.embeddingService as never;
    });
    vi.mocked(cloneRepo).mockImplementation(async (_url, targetDir) => {
      fs.mkdirSync(path.join(targetDir, 'kb'), { recursive: true });
      for (const file of ['too-large.md', 'small.md']) {
        fs.writeFileSync(path.join(targetDir, 'kb', file), DOCUMENT);
      }
      return { localPath: targetDir, branch: 'main' };
    });
    vi.mocked(listKnowledgeBaseDocuments).mockResolvedValue({
      documents: [{ uri: tooLarge }, { uri: small }],
    } as never);
    const logger: Logger = {
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
    };

    const summary = await runKnowledgeGitSync(
      {
        repoUrl: REPO,
        branch: 'main',
        basePath: 'kb',
        sourceIdentifier: 'source-a',
        requestId: 'req-413',
      },
      logger
    );

    expect(summary).toMatchObject({
      filesProcessed: 1,
      filesFailed: 1,
      documentsDeleted: 0,
      errors: [{ uri: tooLarge, error: 'Document chunking failed' }],
    });
    expect(fake.pointsOf(tooLarge)).toEqual(stored);
    expect(fake.deletes).toEqual([]);
    expect(fake.writes.filter(w => w.payload.uri === tooLarge)).toEqual([]);
    expect(fake.pointsOf(small).length).toBeGreaterThan(0);
    // The status the plugin answered reaches the operator in the log, not in the sync's error list.
    expect(logger.error).toHaveBeenCalledWith(
      'Plugin chunking failed',
      undefined,
      expect.objectContaining({
        errorText: expect.stringContaining('Plugin returned HTTP 413'),
      })
    );
  });
});
