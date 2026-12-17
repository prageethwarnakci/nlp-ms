/**
 * Unit Tests: the version claim and the ordered cutover of an ingest
 *
 * GitHub issue #246, OpenSpec change guard-concurrent-kb-ingest-versions
 * (design D1, D2, D3, D6; specs knowledge-ingest-concurrency and
 * okf-document-lifecycle-versioning). The two-writer interleavings live in
 * knowledge-ingestion-concurrent-version.test.ts against a stateful fake; this
 * file drives ONE ingest against a scripted plugin so each branch of the
 * protocol is pinned alone: a lost claim, five lost claims, a plugin that does
 * not honor `ifAbsent`, a failure after the claim, a superseded writer, a
 * higher version that is not complete yet, and a failed fresh read.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));

import { isPluginInitialized, invokePluginTool } from '../../../src/core/plugin-registry.js';
import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { ingestKnowledgeDocument } from '../../../src/core/knowledge-ingestion.js';
import type { Logger } from '../../../src/core/error-handling.js';
import type { InvokeResponse } from '../../../src/core/plugin-types.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

const URI = 'https://github.com/test-org/test-repo/blob/main/docs/claim.md';
const REQUEST_ID = 'req-claim';
const CHUNK_TEXTS = ['Chunk one.', 'Chunk two.'];

type Point = { id: string; payload: Record<string, unknown> };

const ok = (data: unknown): InvokeResponse => ({
  sessionId: 'fake-session',
  success: true,
  result: { success: true, data },
  state: {},
});
const rpcFailure = (message: string): InvokeResponse => ({
  sessionId: 'fake-session',
  success: false,
  error: { code: 'FAKE', message },
  state: {},
});

/** A point as `vector_query` returns it: some other writer's, or an earlier version's. */
function point(version: number, chunkIndex: number, options: { state?: 'active' | 'retired'; totalChunks?: number } = {}): Point {
  return {
    id: `existing-v${version}-${chunkIndex}`,
    payload: {
      uri: URI,
      version,
      chunkIndex,
      totalChunks: options.totalChunks ?? 2,
      lifecycleState: options.state ?? 'active',
      content: `existing v${version} chunk ${chunkIndex}`,
    },
  };
}

interface Script {
  /** The answer to the Nth `vector_query` (0-based); the last entry answers every later call. 'fail' is a failed query. */
  queries: Array<Point[] | 'fail'>;
  /** The answer to the Nth claim, a `vector_store` with `ifAbsent` (0-based). Default: created. */
  claim?: (attempt: number, args: { id: string; payload: Record<string, unknown> }) => InvokeResponse;
  /** The answer to a plain `vector_store` (a chunk after the first). Default: stored. */
  plainStore?: (args: { id: string; payload: Record<string, unknown> }) => InvokeResponse | undefined;
  /**
   * The answer to `vector_update_payload` (a retire: the payload-only update of GitHub issue #278).
   * Default: updated, with the next guard token when the call is guarded, as a current plugin answers.
   */
  updatePayload?: (args: { id: string; payload: Record<string, unknown> }) => InvokeResponse | undefined;
  chunkTexts?: string[];
}

function installScriptedPlugin(script: Script) {
  let queryCount = 0;
  let claimCount = 0;

  vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string, args: Record<string, unknown>) => {
    const params = args as { id: string; payload: Record<string, unknown>; ifAbsent?: boolean; version?: number };
    switch (tool) {
      case 'vector_query': {
        const answer = script.queries[Math.min(queryCount, script.queries.length - 1)];
        queryCount += 1;
        if (answer === 'fail') return rpcFailure('Qdrant is unavailable');
        // A guarded read (GitHub issue #263) answers with the key's token, as a current plugin does.
        return typeof args.guard === 'string'
          ? { sessionId: 'fake-session', success: true, result: { success: true, data: answer, guardToken: `token-${queryCount}` }, state: {} }
          : ok(answer);
      }
      case 'knowledge_chunk': {
        const texts = script.chunkTexts ?? CHUNK_TEXTS;
        return ok({
          chunks: texts.map((text, chunkIndex) => ({
            id: `new-v${params.version}-${chunkIndex}`,
            content: text,
            chunkIndex,
            totalChunks: texts.length,
            checksum: `checksum-${chunkIndex}`,
          })),
          totalChunks: texts.length,
          uri: URI,
        });
      }
      case 'collection_initialize':
        return ok({});
      case 'vector_update_payload':
        return (
          script.updatePayload?.(params) ??
          ok({ id: params.id, updated: true, ...(args.guard ? { guardToken: `token-after-${params.id}` } : {}) })
        );
      case 'vector_store': {
        if (params.ifAbsent === true) {
          const attempt = claimCount;
          claimCount += 1;
          return script.claim ? script.claim(attempt, params) : ok({ id: params.id, created: true });
        }
        return script.plainStore?.(params) ?? ok({ id: params.id });
      }
      case 'vector_delete':
        return ok({});
      default:
        throw new Error(`Unexpected plugin tool invocation: ${tool}`);
    }
  });
}

const callsOf = (tool: string) => vi.mocked(invokePluginTool).mock.calls.filter(([, name]) => name === tool);
const claimCalls = () => callsOf('vector_store').filter(([, , args]) => (args as { ifAbsent?: boolean }).ifAbsent === true);
const plainStoreCalls = () => callsOf('vector_store').filter(([, , args]) => (args as { ifAbsent?: boolean }).ifAbsent !== true);
const storedIds = (calls: ReturnType<typeof callsOf>) => calls.map(([, , args]) => (args as { id: string }).id);
const retiredIds = () =>
  callsOf('vector_update_payload')
    .filter(([, , args]) => (args as { payload: { lifecycleState: string } }).payload.lifecycleState === 'retired')
    .map(([, , args]) => (args as { id: string }).id);

describe('ingestKnowledgeDocument: version claim and ordered cutover (GitHub issue #246)', () => {
  let generateEmbedding: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invokePluginTool).mockReset();
    vi.mocked(isPluginInitialized).mockReturnValue(true);
    generateEmbedding = vi.fn().mockResolvedValue([0.1, 0.2, 0.3]);
    vi.mocked(EmbeddingService).mockImplementation(function () {
      return {
        isAvailable: () => true,
        getStatus: () => ({ reason: undefined }),
        getDimensions: () => 3,
        generateEmbedding,
      } as unknown as EmbeddingService;
    });
  });

  const ingest = () => ingestKnowledgeDocument({ content: 'irrelevant, chunking is mocked', uri: URI }, mockLogger, REQUEST_ID);

  describe('the claim', () => {
    test('claims the version by storing the FIRST chunk with ifAbsent: true, before any other chunk is stored', async () => {
      installScriptedPlugin({ queries: [[point(1, 0), point(1, 1)]] });

      const result = await ingest();

      expect(result).toMatchObject({ success: true, chunksCreated: 2, chunkIds: ['new-v2-0', 'new-v2-1'] });
      const stores = callsOf('vector_store').map(([, , args]) => args as { id: string; ifAbsent?: boolean });
      expect(stores[0]).toMatchObject({ id: 'new-v2-0', ifAbsent: true });
      // The remaining chunk is a plain upsert: only the claimant can write at its own version.
      expect(stores[1]).toMatchObject({ id: 'new-v2-1' });
      expect(stores[1].ifAbsent).toBeUndefined();
      expect(claimCalls()).toHaveLength(1);
    });

    test('a claim that is lost once is retried at the next version, re-reading the uri, and the caller gets a success', async () => {
      installScriptedPlugin({
        queries: [
          [point(1, 0), point(1, 1)], // the read both writers made
          [point(1, 0), point(1, 1), point(2, 0)], // the re-read: another writer's chunk 0 of version 2 is there now
          [point(1, 0), point(1, 1), point(2, 0)],
        ],
        claim: (attempt, args) => (attempt === 0 ? ok({ id: args.id, created: false }) : ok({ id: args.id, created: true })),
      });

      const result = await ingest();

      expect(result).toMatchObject({ success: true, chunksCreated: 2, chunkIds: ['new-v3-0', 'new-v3-1'] });
      // The plugin was asked to chunk at version 2, then (the IDs contain the version) at version 3.
      expect(callsOf('knowledge_chunk').map(([, , args]) => (args as { version: number }).version)).toEqual([2, 3]);
      expect(storedIds(claimCalls())).toEqual(['new-v2-0', 'new-v3-0']);
      // Nothing at the lost version 2 was stored besides the refused claim.
      expect(storedIds(plainStoreCalls()).filter((id) => id.startsWith('new-v2'))).toEqual([]);
      // The winning attempt supersedes the highest ACTIVE version it saw on the re-read: the other writer's version 2.
      const claimed = (claimCalls()[1][2] as { payload: { version: number; supersedesVersion: number } }).payload;
      expect(claimed).toMatchObject({ version: 3, supersedesVersion: 2 });
      expect(vi.mocked(mockLogger.info)).toHaveBeenCalledWith(
        expect.stringContaining('claim'),
        expect.objectContaining({ requestId: REQUEST_ID, uri: URI, version: 2 })
      );
    });

    test('the embedding of each chunk is computed once, even when the claim is retried', async () => {
      installScriptedPlugin({
        queries: [
          [point(1, 0), point(1, 1)],
          [point(1, 0), point(1, 1), point(2, 0)],
          [point(1, 0), point(1, 1), point(2, 0), point(3, 0)],
        ],
        claim: (attempt, args) => (attempt < 2 ? ok({ id: args.id, created: false }) : ok({ id: args.id, created: true })),
      });

      const result = await ingest();

      expect(result).toMatchObject({ success: true, chunksCreated: 2 });
      expect(claimCalls()).toHaveLength(3);
      expect(generateEmbedding).toHaveBeenCalledTimes(CHUNK_TEXTS.length);
    });

    test('five lost claims in a row end in INGEST_VERSION_CONFLICT, and nothing was stored', async () => {
      // Every attempt finds that yet another writer claimed the version it derived.
      const queries: Point[][] = Array.from({ length: 6 }, (_, round) =>
        Array.from({ length: round + 1 }, (_, v) => point(v + 1, 0))
      );
      installScriptedPlugin({ queries, claim: (_attempt, args) => ok({ id: args.id, created: false }) });

      const result = await ingest();

      expect(result).toMatchObject({
        success: false,
        error: { operation: 'ingest', code: 'INGEST_VERSION_CONFLICT', uri: URI, attempts: 5 },
      });
      expect((result as { error: { message: string } }).error.message).toEqual(expect.stringContaining('retry'));
      expect(claimCalls()).toHaveLength(5);
      expect(plainStoreCalls()).toHaveLength(0);
      expect(callsOf('vector_delete')).toHaveLength(0);
      expect(callsOf('knowledge_chunk')).toHaveLength(5);
    });

    test('a plugin that answers the claim without a created field fails the ingest closed and stores nothing else', async () => {
      installScriptedPlugin({
        queries: [[point(1, 0), point(1, 1)]],
        claim: (_attempt, args) => ok({ id: args.id }), // an older plugin: it ignored ifAbsent and upserted
      });

      const result = await ingest();

      expect(result).toMatchObject({
        success: false,
        error: { operation: 'ingest', message: expect.stringContaining('insert-if-absent') },
      });
      // Not one of the two conflict codes: the REST layer answers this one with a plain 500.
      expect((result as { error: { code?: string } }).error.code).toBeUndefined();
      expect(callsOf('vector_store')).toHaveLength(1);
      expect(callsOf('vector_delete')).toHaveLength(0);
      expect(vi.mocked(mockLogger.error)).toHaveBeenCalled();
    });

    test('a claim call that fails outright is the existing "Failed to store chunk" error, with nothing to roll back', async () => {
      installScriptedPlugin({
        queries: [[point(1, 0), point(1, 1)]],
        claim: () => rpcFailure('Qdrant write rejected'),
      });

      const result = await ingest();

      expect(result).toMatchObject({
        success: false,
        // GitHub issue #385: the plugin's text is logged only; error.error is a fixed text naming the requestId.
        error: {
          message: 'Failed to store chunk',
          operation: 'ingest',
          chunkId: 'new-v2-0',
          error: `An unexpected error occurred while storing the document's chunks (requestId ${REQUEST_ID})`,
        },
      });
      expect(callsOf('vector_delete')).toHaveLength(0);
      expect(plainStoreCalls()).toHaveLength(0);
    });

    test('a store failure AFTER the claim deletes this ingest\'s own points, the claimed first chunk included, and nothing else', async () => {
      installScriptedPlugin({
        queries: [[point(1, 0), point(1, 1)]],
        chunkTexts: ['One.', 'Two.', 'Three.'],
        plainStore: (args) => (args.id === 'new-v2-2' ? rpcFailure('Qdrant write rejected') : undefined),
      });

      const result = await ingest();

      expect(result).toMatchObject({ success: false, error: { message: 'Failed to store chunk', chunkId: 'new-v2-2' } });
      expect(callsOf('vector_delete').map(([, , args]) => (args as { id: string }).id)).toEqual(['new-v2-0', 'new-v2-1']);
      // The previous version was never touched.
      expect(retiredIds()).toEqual([]);
    });

    test('a chunking failure on a retry is the existing "Document chunking failed" error', async () => {
      installScriptedPlugin({
        queries: [[point(1, 0)], [point(1, 0), point(2, 0)]],
        claim: (_attempt, args) => ok({ id: args.id, created: false }),
      });
      let chunkCalls = 0;
      const base = vi.mocked(invokePluginTool).getMockImplementation()!;
      vi.mocked(invokePluginTool).mockImplementation(async (plugin: string, tool: string, args: Record<string, unknown>) => {
        if (tool === 'knowledge_chunk' && ++chunkCalls === 2) return rpcFailure('chunker crashed');
        return base(plugin, tool, args);
      });

      const result = await ingest();

      expect(result).toMatchObject({
        success: false,
        error: { message: 'Document chunking failed', error: `An unexpected error occurred while chunking the document (requestId ${REQUEST_ID})` },
      });
      expect(claimCalls()).toHaveLength(1);
    });

    test('content that produces no chunks claims nothing', async () => {
      installScriptedPlugin({ queries: [[]], chunkTexts: [] });

      const result = await ingest();

      expect(result).toMatchObject({ success: true, chunksCreated: 0 });
      expect(callsOf('vector_store')).toHaveLength(0);
    });
  });

  // The plugin answers success: true at the invoke level even when the tool itself reports an error
  // (its handlers return { success: false, error } as the tool result), so a failed Qdrant write arrives
  // nested. Reading only the invoke level let a failed chunk write pass as stored.
  describe('a tool-level failure of vector_store (invoke succeeded, the tool result says success: false)', () => {
    const toolFailure = (message: string): InvokeResponse => ({
      sessionId: 'fake-session',
      success: true,
      result: { success: false, error: message, message: `Failed to store document: ${message}` },
      state: {},
    });

    test('on the claim is a "Failed to store chunk" error, not a lost claim and not an unguarded plugin', async () => {
      installScriptedPlugin({ queries: [[point(1, 0)]], claim: () => toolFailure('Qdrant rejected the point') });

      const result = await ingest();

      expect(result).toMatchObject({
        success: false,
        error: {
          message: 'Failed to store chunk',
          chunkId: 'new-v2-0',
          error: `An unexpected error occurred while storing the document's chunks (requestId ${REQUEST_ID})`,
        },
      });
      expect(claimCalls()).toHaveLength(1);
      expect(callsOf('vector_delete')).toHaveLength(0);
    });

    test('on a chunk after the claim fails the ingest and rolls back its own points', async () => {
      installScriptedPlugin({
        queries: [[point(1, 0)]],
        plainStore: (args) => (args.id === 'new-v2-1' ? toolFailure('Qdrant rejected the point') : undefined),
      });

      const result = await ingest();

      expect(result).toMatchObject({ success: false, error: { message: 'Failed to store chunk', chunkId: 'new-v2-1' } });
      expect(callsOf('vector_delete').map(([, , args]) => (args as { id: string }).id)).toEqual(['new-v2-0']);
      expect(retiredIds()).toEqual([]);
    });

    // Cross-Agent Review CR-002 (codex). A retire that fails does not fail an ingest whose new version is
    // already stored and correct: the lifecycle design accepts a "stuck retirement" (two versions active
    // until the next ingest retires every lower active chunk), and a reconciler for it is GitHub issue #242.
    // It must not be invisible, though: the ingest logs how many chunks it left active.
    test('on the retire of a LOWER version does not fail a finished ingest, and is logged with the number of chunks left active', async () => {
      installScriptedPlugin({
        queries: [[point(1, 0), point(1, 1)]],
        updatePayload: (args) =>
          (args.payload as { lifecycleState: string }).lifecycleState === 'retired' ? toolFailure('Qdrant rejected the point') : undefined,
      });

      const result = await ingest();

      expect(result).toMatchObject({ success: true, chunksCreated: 2, chunkIds: ['new-v2-0', 'new-v2-1'] });
      expect(vi.mocked(mockLogger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('could not retire'),
        expect.objectContaining({ requestId: REQUEST_ID, uri: URI, version: 2, chunksNotRetired: 2 })
      );
    });

    test('on the retire of a superseded ingest\'s own chunks is reported as retired: false', async () => {
      installScriptedPlugin({
        queries: [[point(1, 0)], [point(1, 0), point(3, 0), point(3, 1)]],
        updatePayload: (args) =>
          (args.payload as { lifecycleState: string }).lifecycleState === 'retired' ? toolFailure('Qdrant rejected the point') : undefined,
      });

      const result = await ingest();

      expect(result).toMatchObject({ success: false, error: { code: 'INGEST_SUPERSEDED', retired: false } });
    });
  });

  describe('the ordered cutover', () => {
    test('re-reads the uri after the last chunk is stored, and never retires a chunk of its own version that the fresh read returns too', async () => {
      installScriptedPlugin({
        queries: [
          [point(1, 0), point(1, 1)], // the read at the start
          // the fresh read: this ingest's own two chunks of version 2 are in the store now
          [point(1, 0), point(1, 1), point(2, 0), point(2, 1)],
        ],
      });

      const result = await ingest();

      expect(result).toMatchObject({ success: true });
      expect(retiredIds().sort()).toEqual(['existing-v1-0', 'existing-v1-1']);
      expect(callsOf('vector_query')).toHaveLength(2);
    });

    test('retires an active lower version that appeared after the start read (a writer that claimed before us and is still running)', async () => {
      // The start read shows version 1 only, but the first claim is refused, so we re-read and claim version 3;
      // between that re-read and our cutover a chunk of version 2 and of version 1 are active.
      installScriptedPlugin({
        queries: [
          [point(1, 0), point(1, 1)],
          [point(1, 0), point(1, 1), point(2, 0)],
          [point(1, 0), point(1, 1), point(2, 0), point(2, 1)], // the fresh read: version 2 stored its second chunk since
        ],
        claim: (attempt, args) => (attempt === 0 ? ok({ id: args.id, created: false }) : ok({ id: args.id, created: true })),
      });

      const result = await ingest();

      expect(result).toMatchObject({ success: true, chunkIds: ['new-v3-0', 'new-v3-1'] });
      // existing-v2-1 was not in the read the claim was derived from; it is retired because the cutover re-read.
      expect(retiredIds().sort()).toEqual(['existing-v1-0', 'existing-v1-1', 'existing-v2-0', 'existing-v2-1']);
    });

    test('never changes a chunk of a higher version that is not complete, and the ingest still succeeds', async () => {
      installScriptedPlugin({
        queries: [
          [point(1, 0), point(1, 1)],
          // a version 3 whose writer has stored one of its two chunks so far
          [point(1, 0), point(1, 1), point(3, 0, { totalChunks: 2 })],
        ],
      });

      const result = await ingest();

      expect(result).toMatchObject({ success: true, chunksCreated: 2 });
      expect(retiredIds().sort()).toEqual(['existing-v1-0', 'existing-v1-1']);
      expect(storedIds(plainStoreCalls())).not.toContain('existing-v3-0');
      // Our own chunks stay active.
      expect(retiredIds().some((id) => id.startsWith('new-v'))).toBe(false);
    });

    test('a higher version that is complete but fully retired does not supersede', async () => {
      installScriptedPlugin({
        queries: [
          [point(1, 0), point(1, 1)],
          [point(1, 0), point(1, 1), point(3, 0, { state: 'retired' }), point(3, 1, { state: 'retired' })],
        ],
      });

      const result = await ingest();

      expect(result).toMatchObject({ success: true });
      expect(retiredIds().sort()).toEqual(['existing-v1-0', 'existing-v1-1']);
    });

    test('a higher version that is complete and active supersedes: the ingest retires its OWN chunks, touches no other version, and returns INGEST_SUPERSEDED', async () => {
      installScriptedPlugin({
        queries: [
          [point(1, 0), point(1, 1)],
          [point(1, 0), point(1, 1), point(3, 0), point(3, 1)], // version 3: both of its two chunks, active
        ],
      });

      const result = await ingest();

      expect(result).toMatchObject({
        success: false,
        error: { operation: 'ingest', code: 'INGEST_SUPERSEDED', uri: URI, version: 2, currentVersion: 3, retired: true },
      });
      expect((result as { error: { message: string } }).error.message).toEqual(expect.stringContaining('version 2'));
      expect((result as { error: { message: string } }).error.message).toEqual(expect.stringContaining('version 3'));
      // Its own two chunks were retired; the higher writer owns the retirement of everything else.
      expect(retiredIds().sort()).toEqual(['new-v2-0', 'new-v2-1']);
      // The retired chunks keep their content and version (a rollback can restore them).
      const retire = callsOf('vector_update_payload').find(
        ([, , args]) =>
          (args as { id: string }).id === 'new-v2-1' &&
          (args as { payload: { lifecycleState: string } }).payload.lifecycleState === 'retired'
      )![2] as { embedding?: number[]; payload: Record<string, unknown> };
      // A payload-only update (GitHub issue #278): the vector is kept, none is sent.
      expect(retire).not.toHaveProperty('embedding');
      expect(retire.payload).toMatchObject({ content: 'Chunk two.', version: 2, lifecycleState: 'retired' });
      expect(vi.mocked(mockLogger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('superseded'),
        expect.objectContaining({ requestId: REQUEST_ID, uri: URI, version: 2, currentVersion: 3 })
      );
    });

    test('a superseded ingest whose own retire fails still returns INGEST_SUPERSEDED, says retired: false, and logs the failure', async () => {
      installScriptedPlugin({
        queries: [
          [point(1, 0), point(1, 1)],
          [point(1, 0), point(1, 1), point(3, 0), point(3, 1)],
        ],
        updatePayload: () => rpcFailure('Qdrant is unavailable'),
      });

      const result = await ingest();

      expect(result).toMatchObject({
        success: false,
        error: { code: 'INGEST_SUPERSEDED', version: 2, currentVersion: 3, retired: false },
      });
      expect(vi.mocked(mockLogger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('retire'),
        expect.objectContaining({ requestId: REQUEST_ID, uri: URI })
      );
    });

    test('a failed fresh read falls back to the read from the start, still retires, still succeeds, and logs it', async () => {
      installScriptedPlugin({ queries: [[point(1, 0), point(1, 1)], 'fail'] });

      const result = await ingest();

      expect(result).toMatchObject({ success: true, chunksCreated: 2 });
      expect(retiredIds().sort()).toEqual(['existing-v1-0', 'existing-v1-1']);
      expect(vi.mocked(mockLogger.warn)).toHaveBeenCalledWith(
        expect.stringContaining('re-read'),
        expect.objectContaining({ requestId: REQUEST_ID, uri: URI })
      );
    });

    test('a first ingestion with nothing else running retires nothing and reads the uri twice (start and cutover)', async () => {
      installScriptedPlugin({ queries: [[], []] });

      const result = await ingest();

      expect(result).toMatchObject({ success: true, chunksCreated: 2 });
      expect(retiredIds()).toEqual([]);
      expect(callsOf('vector_get')).toHaveLength(0);
      expect(callsOf('vector_update_payload')).toHaveLength(0);
    });

    test('points without a version field count as version 1 in the fresh read too', async () => {
      const legacy: Point = { id: 'legacy-0', payload: { uri: URI, content: 'Legacy body.', chunkIndex: 0, totalChunks: 1 } };
      installScriptedPlugin({ queries: [[legacy], [legacy]] });

      const result = await ingest();

      expect(result).toMatchObject({ success: true });
      expect(retiredIds()).toEqual(['legacy-0']);
    });
  });
});
