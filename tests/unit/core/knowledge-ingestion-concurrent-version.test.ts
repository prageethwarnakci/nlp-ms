/**
 * Unit Tests: two concurrent ingests of the same uri
 *
 * GitHub issue #246, OpenSpec change guard-concurrent-kb-ingest-versions
 * (design D1, D2, D3, D7). This file used to CHARACTERIZE a defect: two ingests
 * that both read the existing chunks before either wrote derived the same
 * version number, wrote the same point ids (uuidv5 of uri#v<version>#<chunkIndex>)
 * and both reported success, so one document was lost or the stored version
 * was a blend of both (chunks 0 and 1 of a 2-chunk document and chunk 2 of a
 * 3-chunk one, `totalChunks` 2, 2 and 3 in one version). The fix flipped every
 * assertion that pinned that behavior; this file now asserts that two
 * concurrent ingests never share a version, never write the same point id
 * twice, never leave a version that mixes two documents, and that each caller
 * is told what happened.
 *
 * The mechanism (design D1): an ingest claims its version by storing its first
 * chunk with `vector_store { ifAbsent: true }`. Exactly one of two writers that
 * derived the same version wins; the other re-reads, derives the next version
 * and claims that. The cutover is ordered by version (design D2): after storing,
 * a writer re-reads the uri, retires every active version LOWER than its own,
 * and, when a complete active HIGHER version exists, retires itself and returns
 * `INGEST_SUPERSEDED`.
 *
 * Method. `invokePluginTool` is replaced by an in-memory fake of every plugin
 * call `ingestKnowledgeDocument` makes (`vector_query`, `knowledge_chunk`,
 * `collection_initialize`, `vector_store` as an upsert by id or, with
 * `ifAbsent`, an insert-if-absent whose check and write have no `await`
 * between them, which is what the plugin's per-point lock guarantees,
 * `vector_update_payload` for the retire step, a payload-only update that
 * never creates a point, GitHub issue #278). A barrier makes the interleaving
 * deterministic: BOTH first `vector_query` calls return before EITHER
 * `vector_store` runs, which is the window the missing guard used to leave
 * open (the barrier test below pins that it is still open, so the passing
 * assertions are not an accident of ordering). A second gate fixes which
 * document finishes its whole ingest first, so the final store contents do
 * not depend on microtask order. Two documents for one uri with different
 * chunk counts (A: 3 chunks, B: 2 chunks) are ingested with `Promise.all`; A
 * is started first and therefore claims the lower version, which a test
 * asserts rather than assumes.
 *
 * The strongest check is `expectNoPointContentWasRewritten`: every `vector_store`
 * that lands on an id that already holds a point may change its lifecycleState
 * and nothing else. The defect was exactly a write that replaced another
 * document's content at the same id.
 *
 * Chunk ids. The real `generateChunkId` lives in
 * packages/agentic-tools/src/tools/knowledge.ts, which imports
 * `@langchain/textsplitters`; that dependency exists only under
 * packages/agentic-tools, and CI runs `npm run test:unit` after a root-only
 * `npm ci`, so a root unit test cannot import it. The same uuidv5 scheme is
 * pinned here instead, and the last test reads the plugin source to fail if
 * the scheme or the namespace ever drifts from this copy.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { v5 as uuidv5 } from 'uuid';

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

const URI = 'https://github.com/test-org/test-repo/blob/main/docs/concurrent.md';

// A copy of the plugin's chunk-id scheme (see the header): uuidv5 of
// `<uri>#v<version>#<chunkIndex>` in the knowledge namespace.
const KNOWLEDGE_NAMESPACE = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
const chunkId = (uri: string, chunkIndex: number, version: number): string =>
  uuidv5(`${uri}#v${version}#${chunkIndex}`, KNOWLEDGE_NAMESPACE);

// A fixed-size chunker, so the chunk count is controllable: 6 characters per chunk.
const CHUNK_SIZE = 6;
const DOC_A = 'AAAA-0AAAA-1AAAA-2'; // 3 chunks: AAAA-0, AAAA-1, AAAA-2
const DOC_B = 'BBBB-0BBBB-1'; //       2 chunks: BBBB-0, BBBB-1
const CHUNKS_OF = { A: 3, B: 2 } as const;

type Doc = 'A' | 'B';
type Writer = Doc | 'OLD';

const writerOf = (content: string): Writer =>
  content.startsWith('AAAA') ? 'A' : content.startsWith('BBBB') ? 'B' : 'OLD';

// The part of a stored chunk payload these tests read; the ingest writes more.
interface StoredPayload {
  content: string;
  uri: string;
  chunkIndex: number;
  totalChunks: number;
  version: number;
  supersedesVersion?: number;
  lifecycleState: string;
  [key: string]: unknown;
}

interface Point {
  id: string;
  vector: number[];
  payload: StoredPayload;
}

// The arguments of the plugin calls the fake answers, one optional field per call.
interface PluginArgs {
  id?: string;
  embedding?: number[];
  payload?: StoredPayload;
  ifAbsent?: boolean;
  filter?: { must: Array<{ key: string; match: { value: string } }> };
  content?: string;
  uri?: string;
  version?: number;
}

interface WriteRecord {
  writer: Writer;
  id: string;
  version: number;
  supersedesVersion?: number;
  chunkIndex: number;
  totalChunks: number;
  lifecycleState: string;
  content: string;
  /** The write was an insert-if-absent claim. */
  claim: boolean;
  /** A point with this id already existed when the write ran. */
  overwrote: boolean;
  /** The content that was at the id before an overwrite. */
  previousContent?: string;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const ok = (data: unknown): InvokeResponse => ({
  sessionId: 'fake-session',
  success: true,
  result: { success: true, data },
  state: {},
});

interface FakeOptions {
  /** The store already holds an active version 1 of the uri (two chunks, OLD-0 and OLD-1). */
  seedPriorVersion: boolean;
  /** Hold every vector_store until both first vector_query calls have returned (two overlapping ingests). */
  barrier: boolean;
  /**
   * Which document finishes its whole ingest first. The other document does not
   * store its remaining chunks until the first has finished; its claim and its
   * retire writes are never held.
   */
  firstFinisher?: Doc;
}

/** Installs the in-memory plugin fake and returns what it recorded. */
function installFakePlugin(options: FakeOptions) {
  const store = new Map<string, Point>();
  const writes: WriteRecord[] = [];
  const claims: Array<{ writer: Writer; version: number; created: boolean }> = [];
  // The order in which queries returned and stores took effect.
  const events: Array<'query-returned' | 'store-applied'> = [];

  if (options.seedPriorVersion) {
    for (const chunkIndex of [0, 1]) {
      const id = chunkId(URI, chunkIndex, 1);
      store.set(id, {
        id,
        vector: [0.1, 0.2, 0.3],
        payload: {
          content: `OLD-${chunkIndex}`,
          uri: URI,
          metadata: {},
          checksum: 'old',
          ingestedAt: '2026-01-01T00:00:00.000Z',
          chunkIndex,
          totalChunks: 2,
          extractedPolicyIds: [],
          version: 1,
          lifecycleState: 'active',
        },
      });
    }
  }

  // The plugin's lifecycle write guard (GitHub issue #263), as a current plugin answers it: a guarded
  // read returns the key's token; a guarded write is stored only with the current token, which it replaces.
  const guardTokens = new Map<string, string>();
  let guardCounter = 0;
  const currentToken = (key: string) => guardTokens.get(key) ?? guardTokens.set(key, `token-${++guardCounter}`).get(key)!;

  // The barrier: no vector_store runs until both first vector_query calls have returned.
  const bothQueried = deferred();
  if (!options.barrier) bothQueried.resolve();
  let queriesAnswered = 0;
  // The ordering gate: the second finisher stores its remaining chunks only after the first ingest has finished.
  const firstFinished = deferred();

  vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string, args: Record<string, unknown>) => {
    const params = args as PluginArgs;
    switch (tool) {
      case 'vector_query': {
        const must = params.filter!.must[0];
        const snapshot = [...store.values()]
          .filter((point) => point.payload[must.key] === must.match.value)
          .map((point) => ({ id: point.id, payload: structuredClone(point.payload) }));
        queriesAnswered += 1;
        events.push('query-returned');
        if (queriesAnswered === 2) bothQueried.resolve();
        if (typeof args.guard === 'string') {
          return { sessionId: 'fake-session', success: true, result: { success: true, data: snapshot, guardToken: currentToken(args.guard) }, state: {} };
        }
        return ok(snapshot);
      }
      case 'knowledge_chunk': {
        const content = params.content!;
        const pieces: string[] = [];
        for (let offset = 0; offset < content.length; offset += CHUNK_SIZE) {
          pieces.push(content.slice(offset, offset + CHUNK_SIZE));
        }
        return ok({
          chunks: pieces.map((text, chunkIndex) => ({
            id: chunkId(params.uri!, chunkIndex, params.version!),
            content: text,
            chunkIndex,
            totalChunks: pieces.length,
            checksum: createHash('sha256').update(text).digest('hex'),
          })),
          totalChunks: pieces.length,
          uri: params.uri,
        });
      }
      case 'collection_initialize':
        return ok({});
      case 'vector_update_payload': {
        // The lifecycle flip (GitHub issue #278): the payload of a point that exists is replaced and its
        // vector kept; a missing point is not created. Guarded as `vector_store` is, with no `await` between
        // the token check and the write.
        await bothQueried.promise;
        const payload = params.payload!;
        const guard = args.guard as { key: string; token: string } | undefined;
        if (guard && currentToken(guard.key) !== guard.token) {
          return ok({ id: params.id, updated: false, refused: true });
        }
        const existing = store.get(params.id!);
        if (existing) {
          store.set(params.id!, { id: params.id!, vector: existing.vector, payload: structuredClone(payload) });
          events.push('store-applied');
          writes.push({
            writer: writerOf(payload.content),
            id: params.id!,
            version: payload.version,
            supersedesVersion: payload.supersedesVersion,
            chunkIndex: payload.chunkIndex,
            totalChunks: payload.totalChunks,
            lifecycleState: payload.lifecycleState,
            content: payload.content,
            claim: false,
            overwrote: true,
            previousContent: existing.payload.content,
          });
        }
        if (guard) {
          guardTokens.set(guard.key, `token-${++guardCounter}`);
          return ok({ id: params.id, updated: existing !== undefined, guardToken: guardTokens.get(guard.key) });
        }
        return ok({ id: params.id, updated: existing !== undefined });
      }
      case 'vector_store': {
        await bothQueried.promise;
        const payload = params.payload!;
        const writer = writerOf(payload.content);
        if (
          options.firstFinisher &&
          writer !== 'OLD' &&
          writer !== options.firstFinisher &&
          !params.ifAbsent &&
          payload.lifecycleState === 'active'
        ) {
          await firstFinished.promise;
        }

        // Everything below has no `await`: the check and the write are one step, which is
        // what the plugin's per-point lock gives an `ifAbsent` call.
        const existing = store.get(params.id!);
        const guard = args.guard as { key: string; token: string } | undefined;
        if (guard && currentToken(guard.key) !== guard.token) {
          return ok({ id: params.id, stored: false });
        }
        if (params.ifAbsent && existing) {
          claims.push({ writer, version: payload.version, created: false });
          return ok({ id: params.id, created: false });
        }
        store.set(params.id!, { id: params.id!, vector: params.embedding!, payload: structuredClone(payload) });
        events.push('store-applied');
        writes.push({
          writer,
          id: params.id!,
          version: payload.version,
          supersedesVersion: payload.supersedesVersion,
          chunkIndex: payload.chunkIndex,
          totalChunks: payload.totalChunks,
          lifecycleState: payload.lifecycleState,
          content: payload.content,
          claim: params.ifAbsent === true,
          overwrote: existing !== undefined,
          previousContent: existing?.payload.content,
        });
        if (params.ifAbsent) {
          claims.push({ writer, version: payload.version, created: true });
          return ok({ id: params.id, created: true });
        }
        if (guard) {
          guardTokens.set(guard.key, `token-${++guardCounter}`);
          return ok({ id: params.id, stored: true, guardToken: guardTokens.get(guard.key) });
        }
        return ok({ id: params.id });
      }
      default:
        throw new Error(`Unexpected plugin tool invocation: ${tool}`);
    }
  });

  return { store, writes, claims, events, firstFinished };
}

function chunkCallsMade() {
  return vi
    .mocked(invokePluginTool)
    .mock.calls.filter(([, tool]) => tool === 'knowledge_chunk')
    .map(([, , params]) => params as { content: string; uri: string; version: number });
}

async function ingestBothConcurrently(options: { seedPriorVersion: boolean; firstFinisher: Doc }) {
  const fake = installFakePlugin({ ...options, barrier: true });

  // A is started first, so it reaches the claim first.
  const ingestA = ingestKnowledgeDocument({ content: DOC_A, uri: URI }, mockLogger, 'req-A');
  const ingestB = ingestKnowledgeDocument({ content: DOC_B, uri: URI }, mockLogger, 'req-B');
  const first = options.firstFinisher === 'A' ? ingestA : ingestB;
  void first.finally(() => fake.firstFinished.resolve());

  const [resultA, resultB] = await Promise.all([ingestA, ingestB]);
  return { ...fake, resultA, resultB, chunkCalls: chunkCallsMade() };
}

/** The stored points of one version, in chunk order, as the facts the assertions compare. */
function storedVersion(store: Map<string, Point>, version: number) {
  return [...store.values()]
    .filter((point) => point.payload.version === version)
    .sort((a, b) => a.payload.chunkIndex - b.payload.chunkIndex)
    .map((point) => ({
      id: point.id,
      chunkIndex: point.payload.chunkIndex,
      content: point.payload.content,
      totalChunks: point.payload.totalChunks,
      lifecycleState: point.payload.lifecycleState,
    }));
}

/** One version's chunks as the whole document `doc`, all in one lifecycle state. */
function wholeDocument(doc: Doc, version: number, lifecycleState: 'active' | 'retired') {
  const text = doc === 'A' ? DOC_A : DOC_B;
  return Array.from({ length: CHUNKS_OF[doc] }, (_, index) => ({
    id: chunkId(URI, index, version),
    chunkIndex: index,
    content: text.slice(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
    totalChunks: CHUNKS_OF[doc],
    lifecycleState,
  }));
}

/** The versions that hold at least one active point. */
function activeVersions(store: Map<string, Point>): number[] {
  return [...new Set([...store.values()].filter((p) => p.payload.lifecycleState === 'active').map((p) => p.payload.version))].sort((a, b) => a - b);
}

/**
 * The inverse of the defect: a `vector_store` that lands on an id that already
 * holds a point may only flip its lifecycleState. A write that changes the
 * content of a point that was already there is the lost update (or the blend).
 */
function expectNoPointContentWasRewritten(writes: WriteRecord[]) {
  for (const write of writes.filter((candidate) => candidate.overwrote)) {
    expect(write.claim, `claim of ${write.id} must never overwrite`).toBe(false);
    expect(write.lifecycleState, `overwrite of ${write.id} must be a retire`).toBe('retired');
    expect(write.content, `overwrite of ${write.id} must keep its content`).toBe(write.previousContent);
  }
  const creations = writes.filter((candidate) => !candidate.overwrote).map((candidate) => candidate.id);
  expect(new Set(creations).size, 'no point id is created twice').toBe(creations.length);
}

describe('concurrent ingests of one uri (GitHub issue #246, guard-concurrent-kb-ingest-versions)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(invokePluginTool).mockReset();
    vi.mocked(isPluginInitialized).mockReturnValue(true);
    vi.mocked(EmbeddingService).mockImplementation(function () {
      return {
        isAvailable: () => true,
        getStatus: () => ({ reason: undefined }),
        getDimensions: () => 3,
        generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
      } as unknown as EmbeddingService;
    });
  });

  describe('the barrier still opens the window the old code lost in', () => {
    test('both first reads have returned before any store takes effect', async () => {
      const { events } = await ingestBothConcurrently({ seedPriorVersion: true, firstFinisher: 'A' });

      expect(events.slice(0, 2)).toEqual(['query-returned', 'query-returned']);
      const firstStore = events.indexOf('store-applied');
      expect(firstStore).toBeGreaterThanOrEqual(2);
      expect(events.slice(0, firstStore).every((event) => event === 'query-returned')).toBe(true);
    });

    test('both calls do derive the same first version and do try to claim it, and the claim lets only one of them have it', async () => {
      const { claims, chunkCalls } = await ingestBothConcurrently({ seedPriorVersion: true, firstFinisher: 'A' });

      // Both asked the plugin for chunks at version 2 (highest existing 1, plus 1): the old defect's premise.
      expect(chunkCalls.slice(0, 2).map((call) => call.version)).toEqual([2, 2]);
      // Exactly one of the two claims of version 2 was created; the other was refused.
      expect(claims.filter((claim) => claim.version === 2)).toEqual([
        { writer: 'A', version: 2, created: true },
        { writer: 'B', version: 2, created: false },
      ]);
      // The loser re-derived and claimed the next version.
      expect(claims.filter((claim) => claim.version === 3)).toEqual([{ writer: 'B', version: 3, created: true }]);
    });
  });

  describe('a uri that already has an active version 1', () => {
    test('the earlier claimer finishing first: both callers succeed, versions are distinct and whole, the later claim is current', async () => {
      const { store, writes, resultA, resultB, chunkCalls } = await ingestBothConcurrently({
        seedPriorVersion: true,
        firstFinisher: 'A',
      });

      expect(resultA).toMatchObject({ success: true, chunksCreated: 3 });
      expect(resultB).toMatchObject({ success: true, chunksCreated: 2 });

      // A asked for version 2 once; B asked for 2, lost the claim, re-chunked at 3.
      expect(chunkCalls.map((call) => [call.content, call.version])).toEqual([
        [DOC_A, 2],
        [DOC_B, 2],
        [DOC_B, 3],
      ]);

      // Each version is one whole document with one totalChunks: no blend.
      expect(storedVersion(store, 2)).toEqual(wholeDocument('A', 2, 'retired'));
      expect(storedVersion(store, 3)).toEqual(wholeDocument('B', 3, 'active'));
      expect(storedVersion(store, 1).map((point) => point.lifecycleState)).toEqual(['retired', 'retired']);
      expect(store.size).toBe(2 + 3 + 2);
      expect(activeVersions(store)).toEqual([3]);

      // supersedesVersion names the highest active version the writer saw when it claimed.
      const newWrites = writes.filter((write) => !write.overwrote);
      expect(newWrites.filter((write) => write.writer === 'A').map((write) => write.supersedesVersion)).toEqual([1, 1, 1]);
      expect(newWrites.filter((write) => write.writer === 'B').map((write) => write.supersedesVersion)).toEqual([2, 2]);

      expectNoPointContentWasRewritten(writes);
    });

    test('the later claimer finishing first: it is current, and the earlier claimer is told it was superseded and keeps its document as a retired version', async () => {
      const { store, writes, resultA, resultB } = await ingestBothConcurrently({
        seedPriorVersion: true,
        firstFinisher: 'B',
      });

      expect(resultB).toMatchObject({ success: true, chunksCreated: 2 });
      // A stored all of its document, then found the complete active version 3: a controlled conflict, not a success.
      expect(resultA).toMatchObject({
        success: false,
        error: {
          operation: 'ingest',
          code: 'INGEST_SUPERSEDED',
          uri: URI,
          version: 2,
          currentVersion: 3,
          retired: true,
        },
      });

      expect(storedVersion(store, 2)).toEqual(wholeDocument('A', 2, 'retired'));
      expect(storedVersion(store, 3)).toEqual(wholeDocument('B', 3, 'active'));
      expect(storedVersion(store, 1).map((point) => point.lifecycleState)).toEqual(['retired', 'retired']);
      expect(store.size).toBe(2 + 3 + 2);
      expect(activeVersions(store)).toEqual([3]);

      expectNoPointContentWasRewritten(writes);
    });

    test('the loser is not silently dropped: the superseded document is still in the store, restorable by rollback', async () => {
      const { store } = await ingestBothConcurrently({ seedPriorVersion: true, firstFinisher: 'B' });

      const contents = [...store.values()].map((point) => point.payload.content);
      expect(contents).toEqual(expect.arrayContaining(['AAAA-0', 'AAAA-1', 'AAAA-2', 'BBBB-0', 'BBBB-1']));
    });
  });

  describe('a uri that does not exist yet', () => {
    test('versions 1 and 2, whole documents, the later claim current, in both finishing orders', async () => {
      const aFirst = await ingestBothConcurrently({ seedPriorVersion: false, firstFinisher: 'A' });

      expect(aFirst.resultA).toMatchObject({ success: true, chunksCreated: 3 });
      expect(aFirst.resultB).toMatchObject({ success: true, chunksCreated: 2 });
      expect(storedVersion(aFirst.store, 1)).toEqual(wholeDocument('A', 1, 'retired'));
      expect(storedVersion(aFirst.store, 2)).toEqual(wholeDocument('B', 2, 'active'));
      expect(aFirst.store.size).toBe(5);
      expect(activeVersions(aFirst.store)).toEqual([2]);
      // Nothing was active when A started, so its chunks carry no supersedesVersion.
      expect(aFirst.writes.filter((write) => write.writer === 'A' && !write.overwrote).every((write) => write.supersedesVersion === undefined)).toBe(true);
      expectNoPointContentWasRewritten(aFirst.writes);

      vi.mocked(invokePluginTool).mockReset();
      const bFirst = await ingestBothConcurrently({ seedPriorVersion: false, firstFinisher: 'B' });

      expect(bFirst.resultB).toMatchObject({ success: true, chunksCreated: 2 });
      expect(bFirst.resultA).toMatchObject({ success: false, error: { code: 'INGEST_SUPERSEDED', version: 1, currentVersion: 2, retired: true } });
      expect(storedVersion(bFirst.store, 1)).toEqual(wholeDocument('A', 1, 'retired'));
      expect(storedVersion(bFirst.store, 2)).toEqual(wholeDocument('B', 2, 'active'));
      expect(activeVersions(bFirst.store)).toEqual([2]);
      expectNoPointContentWasRewritten(bFirst.writes);
    });
  });

  describe('negative case: ingests that do not overlap are unchanged', () => {
    test('a second ingest that starts after the first has finished succeeds, takes the next version, and retires the previous version', async () => {
      const { store, writes, claims } = installFakePlugin({ seedPriorVersion: true, barrier: false });

      const first = await ingestKnowledgeDocument({ content: DOC_A, uri: URI }, mockLogger, 'req-first');
      const second = await ingestKnowledgeDocument({ content: DOC_B, uri: URI }, mockLogger, 'req-second');

      expect(first).toMatchObject({ success: true, chunksCreated: 3 });
      expect(second).toMatchObject({ success: true, chunksCreated: 2 });

      // Versions 2 and 3, each claimed at the first attempt: no claim was ever refused.
      expect(chunkCallsMade().map((call) => call.version)).toEqual([2, 3]);
      expect(claims).toEqual([
        { writer: 'A', version: 2, created: true },
        { writer: 'B', version: 3, created: true },
      ]);

      // The previous version was retired by the next ingest, every time.
      expect(storedVersion(store, 1).map((point) => point.lifecycleState)).toEqual(['retired', 'retired']);
      expect(storedVersion(store, 2)).toEqual(wholeDocument('A', 2, 'retired'));
      expect(storedVersion(store, 3)).toEqual(wholeDocument('B', 3, 'active'));
      expect(activeVersions(store)).toEqual([3]);
      expect(second).not.toHaveProperty('error');
      expectNoPointContentWasRewritten(writes);
    });

    test('for a new uri a sequential pair gives versions 1 and 2 and leaves only version 2 active', async () => {
      const { store } = installFakePlugin({ seedPriorVersion: false, barrier: false });

      await ingestKnowledgeDocument({ content: DOC_A, uri: URI }, mockLogger, 'req-first');
      await ingestKnowledgeDocument({ content: DOC_B, uri: URI }, mockLogger, 'req-second');

      expect(chunkCallsMade().map((call) => call.version)).toEqual([1, 2]);
      expect(storedVersion(store, 1)).toEqual(wholeDocument('A', 1, 'retired'));
      expect(storedVersion(store, 2)).toEqual(wholeDocument('B', 2, 'active'));
    });

    test('a single ingest on its own never loses a claim and logs no conflict', async () => {
      const { claims } = installFakePlugin({ seedPriorVersion: true, barrier: false });

      const result = await ingestKnowledgeDocument({ content: DOC_A, uri: URI }, mockLogger, 'req-alone');

      expect(result).toMatchObject({ success: true, chunksCreated: 3 });
      expect(claims).toEqual([{ writer: 'A', version: 2, created: true }]);
      expect(vi.mocked(mockLogger.warn)).not.toHaveBeenCalled();
      expect(vi.mocked(mockLogger.error)).not.toHaveBeenCalled();
    });
  });

  test("the chunk-id scheme pinned in this file is the plugin's (a drift in the plugin's source fails here)", () => {
    const pluginSource = readFileSync(
      fileURLToPath(new URL('../../../packages/agentic-tools/src/tools/knowledge.ts', import.meta.url)),
      'utf8'
    );

    expect(pluginSource).toContain(`const KNOWLEDGE_NAMESPACE = '${KNOWLEDGE_NAMESPACE}';`);
    expect(pluginSource).toContain('uuidv5(`${uri}#v${version}#${chunkIndex}`, KNOWLEDGE_NAMESPACE)');
    expect(pluginSource).toContain('export function generateChunkId(uri: string, chunkIndex: number, version: number)');
  });
});
