/**
 * Unit Tests: Knowledge Git Sync Worker
 *
 * Covers the in-repo replacement for the buggy GitKnowledgeSource controller
 * sync: cloning a repo, ingesting matching markdown files, and removing
 * chunks for files no longer present upstream.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../../src/core/git-utils.js', () => ({
  cloneRepo: vi.fn(),
}));

vi.mock('../../../src/core/knowledge-ingestion.js', () => ({
  ingestKnowledgeDocument: vi.fn(),
  deleteChunksByUri: vi.fn(),
}));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  listKnowledgeBaseDocuments: vi.fn(),
}));

import { cloneRepo } from '../../../src/core/git-utils.js';
import { ingestKnowledgeDocument, deleteChunksByUri } from '../../../src/core/knowledge-ingestion.js';
import { listKnowledgeBaseDocuments } from '../../../src/tools/manage-knowledge.js';
import {
  buildDocumentUri,
  collectMarkdownFiles,
  runKnowledgeGitSync,
  type KnowledgeGitSyncSummary,
} from '../../../src/jobs/knowledge-git-sync-worker.js';

const mockLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

describe('buildDocumentUri', () => {
  test('builds the preserved github blob URI format', () => {
    expect(
      buildDocumentUri('https://github.com/prageethwarnak/im', 'main', 'baseline/nlp-kb/surgical-slice/resolution-config.md')
    ).toBe('https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/surgical-slice/resolution-config.md');
  });

  test('handles a repo URL with a trailing .git suffix', () => {
    expect(
      buildDocumentUri('https://github.com/prageethwarnak/im.git', 'main', 'docs/readme.md')
    ).toBe('https://github.com/prageethwarnak/im/blob/main/docs/readme.md');
  });
});

describe('collectMarkdownFiles', () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-sync-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  test('recursively collects only .md files under the base path, sorted', () => {
    fs.mkdirSync(path.join(tmpRoot, 'baseline/nlp-kb/surgical-slice'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'baseline/nlp-kb/load-balancer'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'baseline/nlp-kb/surgical-slice/spec-identity-catalogue.md'), '# Surgical');
    fs.writeFileSync(path.join(tmpRoot, 'baseline/nlp-kb/surgical-slice/resolution-config.md'), '# Resolution');
    fs.writeFileSync(path.join(tmpRoot, 'baseline/nlp-kb/load-balancer/resolution-config.md'), '# LB');
    fs.writeFileSync(path.join(tmpRoot, 'baseline/nlp-kb/location-registry.md'), '# Locations');
    fs.writeFileSync(path.join(tmpRoot, 'baseline/nlp-kb/not-markdown.txt'), 'ignore me');
    fs.writeFileSync(path.join(tmpRoot, 'baseline/README.md'), '# Outside base path — should not match');

    const files = collectMarkdownFiles(path.join(tmpRoot, 'baseline/nlp-kb'));
    const relative = files.map((f) => path.relative(tmpRoot, f)).sort();

    expect(relative).toEqual([
      'baseline/nlp-kb/load-balancer/resolution-config.md',
      'baseline/nlp-kb/location-registry.md',
      'baseline/nlp-kb/surgical-slice/resolution-config.md',
      'baseline/nlp-kb/surgical-slice/spec-identity-catalogue.md',
    ].map((p) => p.split('/').join(path.sep)));
  });

  test('returns an empty array when the base path has no markdown files', () => {
    fs.mkdirSync(path.join(tmpRoot, 'empty'), { recursive: true });
    expect(collectMarkdownFiles(path.join(tmpRoot, 'empty'))).toEqual([]);
  });

  test('excludes README.md and index.md — navigation/meta files, not KB concept content', () => {
    fs.mkdirSync(path.join(tmpRoot, 'baseline/nlp-kb/load-balancer'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'baseline/nlp-kb/README.md'), '# KB docs — should not be ingested');
    fs.writeFileSync(path.join(tmpRoot, 'baseline/nlp-kb/index.md'), '# Root index — should not be ingested');
    fs.writeFileSync(path.join(tmpRoot, 'baseline/nlp-kb/load-balancer/index.md'), '# Domain index — should not be ingested');
    fs.writeFileSync(path.join(tmpRoot, 'baseline/nlp-kb/load-balancer/resolution-config.md'), '# LB');
    // Case-insensitive: Readme.MD / INDEX.MD should also be excluded.
    fs.writeFileSync(path.join(tmpRoot, 'baseline/nlp-kb/load-balancer/Readme.MD'), '# should not be ingested either');

    const files = collectMarkdownFiles(path.join(tmpRoot, 'baseline/nlp-kb'));
    const relative = files.map((f) => path.relative(tmpRoot, f)).sort();

    expect(relative).toEqual([
      'baseline/nlp-kb/load-balancer/resolution-config.md'.split('/').join(path.sep),
    ]);
  });
});

describe('runKnowledgeGitSync', () => {
  // The worker mkdtemp's its own clone target directory internally, so the
  // mock must write fixture files into whatever targetDir it's actually
  // invoked with (matching cloneRepo's real contract: localPath === the
  // targetDir passed in) rather than into some pre-made directory the test
  // decides ahead of time — otherwise the worker reads from an empty dir.
  const clonedDirs: string[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    clonedDirs.length = 0;

    vi.mocked(cloneRepo).mockImplementation(async (_repoUrl, targetDir, opts) => {
      clonedDirs.push(targetDir);
      fs.mkdirSync(path.join(targetDir, 'baseline/nlp-kb/surgical-slice'), { recursive: true });
      fs.writeFileSync(
        path.join(targetDir, 'baseline/nlp-kb/surgical-slice/spec-identity-catalogue.md'),
        '---\ntitle: Surgical Spec Identity Catalogue\n---\n# Surgical spec identity catalogue'
      );
      fs.writeFileSync(
        path.join(targetDir, 'baseline/nlp-kb/surgical-slice/resolution-config.md'),
        '---\ntitle: Surgical Resolution Config\n---\n# Surgical resolution config'
      );
      return { localPath: targetDir, branch: opts?.branch || 'main' };
    });
  });

  afterEach(() => {
    for (const dir of clonedDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const config = {
    repoUrl: 'https://github.com/prageethwarnak/im',
    branch: 'main',
    basePath: 'baseline/nlp-kb',
    sourceIdentifier: 'company-standards',
    requestId: 'req-test-1',
  };

  test('ingests every discovered file with the preserved URI scheme and sourceIdentifier metadata', async () => {
    vi.mocked(ingestKnowledgeDocument).mockResolvedValue({
      success: true,
      operation: 'ingest',
      chunksCreated: 2,
      chunkIds: ['a', 'b'],
      uri: 'https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/surgical-slice/resolution-config.md',
      message: 'ok',
    });
    vi.mocked(listKnowledgeBaseDocuments).mockResolvedValue({
      success: true,
      documents: [],
      totalDocuments: 0,
      chunksScanned: 0,
      limit: 10000,
      sourceIdentifier: 'company-standards',
    });

    const summary = await runKnowledgeGitSync(config, mockLogger as any);

    expect(cloneRepo).toHaveBeenCalledWith(
      config.repoUrl,
      expect.any(String),
      expect.objectContaining({ branch: 'main', depth: 1 })
    );

    expect(ingestKnowledgeDocument).toHaveBeenCalledTimes(2);
    expect(ingestKnowledgeDocument).toHaveBeenCalledWith(
      {
        content: '---\ntitle: Surgical Spec Identity Catalogue\n---\n# Surgical spec identity catalogue',
        uri: 'https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/surgical-slice/spec-identity-catalogue.md',
        metadata: { sourceIdentifier: 'company-standards' },
      },
      mockLogger,
      config.requestId
    );
    expect(ingestKnowledgeDocument).toHaveBeenCalledWith(
      {
        content: '---\ntitle: Surgical Resolution Config\n---\n# Surgical resolution config',
        uri: 'https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/surgical-slice/resolution-config.md',
        metadata: { sourceIdentifier: 'company-standards' },
      },
      mockLogger,
      config.requestId
    );

    expect(summary).toMatchObject({
      sourceIdentifier: 'company-standards',
      filesProcessed: 2,
      filesFailed: 0,
      chunksCreated: 4,
      documentsDeleted: 0,
      errors: [],
    });
  });

  test('continues past a single failed file and records it in errors, without aborting the run', async () => {
    vi.mocked(ingestKnowledgeDocument)
      .mockResolvedValueOnce({
        success: false,
        error: { message: 'embedding service unavailable' },
      } as any)
      .mockResolvedValueOnce({
        success: true,
        operation: 'ingest',
        chunksCreated: 1,
        chunkIds: ['a'],
        uri: 'https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/surgical-slice/resolution-config.md',
        message: 'ok',
      });
    vi.mocked(listKnowledgeBaseDocuments).mockResolvedValue({
      success: true,
      documents: [],
      totalDocuments: 0,
      chunksScanned: 0,
      limit: 10000,
      sourceIdentifier: 'company-standards',
    });

    const summary = await runKnowledgeGitSync(config, mockLogger as any);

    expect(summary.filesProcessed).toBe(1);
    expect(summary.filesFailed).toBe(1);
    expect(summary.chunksCreated).toBe(1);
    expect(summary.errors).toHaveLength(1);
    // collectMarkdownFiles sorts alphabetically, so resolution-config.md
    // (r < s) is processed — and fails — before spec-identity-catalogue.md.
    expect(summary.errors[0].uri).toContain('resolution-config.md');
  });

  test('counts a file whose active version already holds it as processed and unchanged, with no chunks created (GitHub issue #264)', async () => {
    vi.mocked(ingestKnowledgeDocument)
      .mockResolvedValueOnce({ success: true, operation: 'ingest', chunksCreated: 0, chunkIds: [], uri: 'r', unchanged: true, activeVersion: 3, message: 'unchanged' })
      .mockResolvedValueOnce({ success: true, operation: 'ingest', chunksCreated: 2, chunkIds: ['a', 'b'], uri: 's', message: 'ok' });
    vi.mocked(listKnowledgeBaseDocuments).mockResolvedValue({
      success: true,
      documents: [],
      totalDocuments: 0,
      chunksScanned: 0,
      limit: 10000,
      sourceIdentifier: 'company-standards',
    });

    expect(await runKnowledgeGitSync(config, mockLogger as unknown as Parameters<typeof runKnowledgeGitSync>[1])).toMatchObject({
      filesProcessed: 2,
      filesUnchanged: 1,
      filesFailed: 0,
      chunksCreated: 2,
      errors: [],
    });
  });

  test('counts a pre-retired file whose retired version already holds it as processed and unchanged (GitHub issue #346)', async () => {
    vi.mocked(ingestKnowledgeDocument)
      .mockResolvedValueOnce({ success: true, operation: 'ingest', chunksCreated: 0, chunkIds: [], uri: 'r', unchanged: true, retiredVersion: 2, message: 'unchanged' })
      .mockResolvedValueOnce({ success: true, operation: 'ingest', chunksCreated: 0, chunkIds: [], uri: 's', unchanged: true, activeVersion: 1, message: 'unchanged' });
    vi.mocked(listKnowledgeBaseDocuments).mockResolvedValue({
      success: true,
      documents: [],
      totalDocuments: 0,
      chunksScanned: 0,
      limit: 10000,
      sourceIdentifier: 'company-standards',
    });

    expect(await runKnowledgeGitSync(config, mockLogger as unknown as Parameters<typeof runKnowledgeGitSync>[1])).toMatchObject({
      filesProcessed: 2,
      filesUnchanged: 2,
      filesFailed: 0,
      chunksCreated: 0,
      errors: [],
    });
  });

  test('deletes chunks for documents no longer present in the current file set', async () => {
    vi.mocked(ingestKnowledgeDocument).mockResolvedValue({
      success: true,
      operation: 'ingest',
      chunksCreated: 1,
      chunkIds: ['a'],
      uri: 'irrelevant-for-this-test',
      message: 'ok',
    });
    vi.mocked(listKnowledgeBaseDocuments).mockResolvedValue({
      success: true,
      documents: [
        {
          uri: 'https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/surgical-slice/resolution-config.md',
          chunkCount: 1,
          totalChunks: 1,
          metadata: {},
        },
        {
          uri: 'https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/ran-energy/spec-identity-catalogue.md',
          chunkCount: 1,
          totalChunks: 1,
          metadata: {},
        },
      ],
      totalDocuments: 2,
      chunksScanned: 2,
      limit: 10000,
      sourceIdentifier: 'company-standards',
    });
    vi.mocked(deleteChunksByUri).mockResolvedValue(1);

    const summary = await runKnowledgeGitSync(config, mockLogger as any);

    // ran-energy/spec-identity-catalogue.md is no longer on disk in this run's clone.
    expect(deleteChunksByUri).toHaveBeenCalledTimes(1);
    expect(deleteChunksByUri).toHaveBeenCalledWith(
      'https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/ran-energy/spec-identity-catalogue.md',
      mockLogger,
      config.requestId
    );
    expect(summary.documentsDeleted).toBe(1);
  });

  test('skips a file with no frontmatter block at all, rather than silently ingesting it (CR-001)', async () => {
    vi.mocked(cloneRepo).mockImplementation(async (_repoUrl, targetDir, opts) => {
      clonedDirs.push(targetDir);
      fs.mkdirSync(path.join(targetDir, 'baseline/nlp-kb/surgical-slice'), { recursive: true });
      fs.writeFileSync(
        path.join(targetDir, 'baseline/nlp-kb/surgical-slice/no-frontmatter.md'),
        '# No frontmatter block at all here'
      );
      fs.writeFileSync(
        path.join(targetDir, 'baseline/nlp-kb/surgical-slice/resolution-config.md'),
        '---\ntitle: Surgical Resolution Config\n---\n# Surgical resolution config'
      );
      return { localPath: targetDir, branch: opts?.branch || 'main' };
    });

    vi.mocked(ingestKnowledgeDocument).mockResolvedValue({
      success: true,
      operation: 'ingest',
      chunksCreated: 1,
      chunkIds: ['a'],
      uri: 'https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/surgical-slice/resolution-config.md',
      message: 'ok',
    });
    vi.mocked(listKnowledgeBaseDocuments).mockResolvedValue({
      success: true,
      documents: [],
      totalDocuments: 0,
      chunksScanned: 0,
      limit: 10000,
      sourceIdentifier: 'company-standards',
    });

    const summary = await runKnowledgeGitSync(config, mockLogger as any);

    // Only resolution-config.md (has a frontmatter block) reaches ingestKnowledgeDocument;
    // no-frontmatter.md is rejected before ever being handed to it.
    expect(ingestKnowledgeDocument).toHaveBeenCalledTimes(1);
    expect(ingestKnowledgeDocument).toHaveBeenCalledWith(
      expect.objectContaining({ uri: expect.stringContaining('resolution-config.md') }),
      mockLogger,
      config.requestId
    );

    expect(summary.filesProcessed).toBe(1);
    expect(summary.filesFailed).toBe(1);
    // collectMarkdownFiles sorts alphabetically, so no-frontmatter.md (n < r)
    // is evaluated before resolution-config.md.
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0].uri).toContain('no-frontmatter.md');
    expect(summary.errors[0].error).toMatch(/frontmatter/i);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.stringMatching(/frontmatter/i),
      undefined,
      expect.objectContaining({ uri: expect.stringContaining('no-frontmatter.md') })
    );
  });

  test('propagates a clone failure as a fatal error (not swallowed into the summary)', async () => {
    vi.mocked(cloneRepo).mockRejectedValue(new Error('git clone exited with code 128'));

    await expect(runKnowledgeGitSync(config, mockLogger as any)).rejects.toThrow(
      'git clone exited with code 128'
    );

    expect(ingestKnowledgeDocument).not.toHaveBeenCalled();
  });
});

/**
 * OpenSpec change kb-sync-embeddings-fallback (#329 item 8), knowledge-git-sync spec, requirement "A sync that
 * ingested nothing exits non-zero" (design D2): the exit decision main() applies after printing the summary.
 * The module is loaded with a dynamic import and read through a Record view, so this block compiles and
 * type-checks before the export exists; importing it does not run main() (the `require.main === module` guard).
 */
describe('decideKnowledgeGitSyncExit', () => {
  const requestId = 'req-exit-1';
  const summaryOf = (counts: Partial<KnowledgeGitSyncSummary>): KnowledgeGitSyncSummary => ({
    sourceIdentifier: 'company-operations',
    filesProcessed: 0,
    filesUnchanged: 0,
    filesFailed: 0,
    chunksCreated: 0,
    documentsDeleted: 0,
    errors: [],
    ...counts,
  });

  async function loadDecide(): Promise<(summary: KnowledgeGitSyncSummary, requestId: string) => unknown> {
    const worker = (await import('../../../src/jobs/knowledge-git-sync-worker')) as Record<string, unknown>;
    const decide = worker.decideKnowledgeGitSyncExit;
    expect(typeof decide).toBe('function');
    return decide as (summary: KnowledgeGitSyncSummary, requestId: string) => unknown;
  }

  test('every file failed: exit 1, with the error line\'s requestId, source, failed count and first error', async () => {
    const decide = await loadDecide();
    const errors = Array.from({ length: 11 }, (_, i) => ({
      uri: `https://github.com/prageethwarnak/im/blob/main/baseline/nlp-kb/doc-${i}.md`,
      error: 'Embedding service not available',
    }));

    expect(decide(summaryOf({ filesFailed: 11, errors }), requestId)).toEqual({
      exitCode: 1,
      error: {
        requestId,
        sourceIdentifier: 'company-operations',
        filesFailed: 11,
        firstError: 'Embedding service not available',
      },
    });
  });

  test('some files failed but at least one was ingested: exit 0', async () => {
    const decide = await loadDecide();
    const summary = summaryOf({ filesProcessed: 10, filesFailed: 1, chunksCreated: 30, errors: [{ uri: 'u', error: 'Document has no frontmatter block' }] });

    expect(decide(summary, requestId)).toEqual({ exitCode: 0 });
  });

  test('no files under the base path: exit 0', async () => {
    const decide = await loadDecide();

    expect(decide(summaryOf({}), requestId)).toEqual({ exitCode: 0 });
  });

  test('every file unchanged (counted as processed, no chunks created): exit 0', async () => {
    const decide = await loadDecide();

    expect(decide(summaryOf({ filesProcessed: 3, filesUnchanged: 3 }), requestId)).toEqual({ exitCode: 0 });
  });
});
