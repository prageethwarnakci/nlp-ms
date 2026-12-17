/**
 * Unit tests for Qdrant operations
 *
 * Tests shared internal functions with mocked Qdrant client.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as clientModule from '../../src/qdrant/client';
import * as operations from '../../src/qdrant/operations';
import { resetWriteGuard } from '../../src/qdrant/write-guard';

// Mock the client module
vi.mock('../../src/qdrant/client', () => ({
  getQdrantClient: vi.fn(),
  resetQdrantClient: vi.fn(),
  isClientInitialized: vi.fn(),
  getQdrantConfig: vi.fn(),
}));

// Create a mock Qdrant client
function createMockClient() {
  return {
    upsert: vi.fn().mockResolvedValue(undefined),
    overwritePayload: vi.fn().mockResolvedValue({ operation_id: 1, status: 'completed' }),
    query: vi.fn().mockResolvedValue({ points: [] }),
    scroll: vi.fn().mockResolvedValue({ points: [] }),
    retrieve: vi.fn().mockResolvedValue([]),
    delete: vi.fn().mockResolvedValue(undefined),
    getCollections: vi.fn().mockResolvedValue({ collections: [] }),
    getCollection: vi.fn().mockResolvedValue({
      points_count: 0,
      config: { params: { vectors: { size: 1536 } } },
      status: 'green',
      payload_schema: {},
    }),
    createCollection: vi.fn().mockResolvedValue(undefined),
    deleteCollection: vi.fn().mockResolvedValue(undefined),
    createPayloadIndex: vi.fn().mockResolvedValue(undefined),
  };
}

describe('Qdrant Operations', () => {
  let mockClient: ReturnType<typeof createMockClient>;
  const mockGetQdrantClient = vi.mocked(clientModule.getQdrantClient);
  const mockGetQdrantConfig = vi.mocked(clientModule.getQdrantConfig);

  beforeEach(() => {
    mockClient = createMockClient();
    mockGetQdrantClient.mockReturnValue(mockClient as unknown as ReturnType<typeof clientModule.getQdrantClient>);
    mockGetQdrantConfig.mockReturnValue({ url: 'http://localhost:6333', hasApiKey: false });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('store', () => {
    it('should store document with embedding and payload', async () => {
      const collection = 'test-collection';
      const id = 'doc-1';
      const embedding = [0.1, 0.2, 0.3];
      const payload = { name: 'test', description: 'A test document' };

      await operations.store(collection, id, embedding, payload);

      expect(mockClient.upsert).toHaveBeenCalledWith(collection, {
        wait: true,
        points: [
          {
            id,
            vector: embedding,
            payload,
          },
        ],
      });
    });

    it('should respect wait option', async () => {
      await operations.store('collection', 'id', [0.1], { key: 'value' }, { wait: false });

      expect(mockClient.upsert).toHaveBeenCalledWith(
        'collection',
        expect.objectContaining({ wait: false })
      );
    });

    it('should throw error if embedding is empty', async () => {
      await expect(operations.store('collection', 'id', [], { key: 'value' })).rejects.toThrow(
        'Vector embedding is required'
      );
    });
  });

  describe('storeIfAbsent', () => {
    /**
     * An in-memory stand-in for the collection behind the mocked client, so the
     * tests can tell a create from an overwrite. `retrieve` yields to the event
     * loop before it answers, which is what makes overlapping callers really
     * interleave: without the per-id lock, every one of them would see "absent".
     */
    function installInMemoryStore(options: { retrieveDelayMs?: number } = {}) {
      const stored = new Map<string, Record<string, unknown>>();
      mockClient.retrieve.mockImplementation(async (collection: string, args: { ids: string[] }) => {
        await new Promise((resolve) => setTimeout(resolve, options.retrieveDelayMs ?? 5));
        return args.ids
          .filter((id) => stored.has(`${collection}/${id}`))
          .map((id) => ({ id, payload: stored.get(`${collection}/${id}`) }));
      });
      mockClient.upsert.mockImplementation(
        async (collection: string, args: { points: Array<{ id: string; payload: Record<string, unknown> }> }) => {
          for (const point of args.points) {
            stored.set(`${collection}/${point.id}`, point.payload);
          }
        }
      );
      return stored;
    }

    it('stores the point and reports created: true when no point with that id exists', async () => {
      const stored = installInMemoryStore();

      const created = await operations.storeIfAbsent('kb', 'doc-1', [0.1, 0.2], { name: 'first' });

      expect(created).toBe(true);
      expect(mockClient.upsert).toHaveBeenCalledTimes(1);
      expect(mockClient.upsert).toHaveBeenCalledWith('kb', {
        wait: true,
        points: [{ id: 'doc-1', vector: [0.1, 0.2], payload: { name: 'first' } }],
      });
      expect(stored.get('kb/doc-1')).toEqual({ name: 'first' });
    });

    it('checks for the point without fetching its payload or vector', async () => {
      installInMemoryStore();

      await operations.storeIfAbsent('kb', 'doc-1', [0.1], { name: 'first' });

      expect(mockClient.retrieve).toHaveBeenCalledWith('kb', {
        ids: ['doc-1'],
        with_payload: false,
        with_vector: false,
      });
    });

    it('leaves an existing point unchanged, does not upsert, and reports created: false', async () => {
      const stored = installInMemoryStore();
      stored.set('kb/doc-1', { name: 'already here' });

      const created = await operations.storeIfAbsent('kb', 'doc-1', [0.1], { name: 'late comer' });

      expect(created).toBe(false);
      expect(mockClient.upsert).not.toHaveBeenCalled();
      expect(stored.get('kb/doc-1')).toEqual({ name: 'already here' });
    });

    it('creates exactly once when several callers race for one id, and the winner payload is the one that is stored', async () => {
      const stored = installInMemoryStore();

      const results = await Promise.all([
        operations.storeIfAbsent('kb', 'same-id', [0.1], { writer: 'A' }),
        operations.storeIfAbsent('kb', 'same-id', [0.1], { writer: 'B' }),
        operations.storeIfAbsent('kb', 'same-id', [0.1], { writer: 'C' }),
      ]);

      expect(results.filter((created) => created)).toHaveLength(1);
      expect(results).toEqual([true, false, false]);
      expect(mockClient.upsert).toHaveBeenCalledTimes(1);
      expect(stored.get('kb/same-id')).toEqual({ writer: 'A' });
    });

    it('does not make a call for a different id wait for one that is still checking', async () => {
      let releaseSlowCheck!: () => void;
      const slowCheck = new Promise<void>((resolve) => {
        releaseSlowCheck = resolve;
      });
      mockClient.retrieve.mockImplementation(async (_collection: string, args: { ids: string[] }) => {
        if (args.ids[0] === 'slow-id') await slowCheck;
        return [];
      });

      const slow = operations.storeIfAbsent('kb', 'slow-id', [0.1], { writer: 'slow' });
      const fastCreated = await operations.storeIfAbsent('kb', 'fast-id', [0.1], { writer: 'fast' });

      // The fast call finished while the slow one is still blocked in its check.
      expect(fastCreated).toBe(true);
      expect(mockClient.upsert).toHaveBeenCalledTimes(1);

      releaseSlowCheck();
      await expect(slow).resolves.toBe(true);
      expect(mockClient.upsert).toHaveBeenCalledTimes(2);
    });

    it('treats the same id in a different collection as a different point', async () => {
      installInMemoryStore();

      const results = await Promise.all([
        operations.storeIfAbsent('kb-one', 'same-id', [0.1], { writer: 'A' }),
        operations.storeIfAbsent('kb-two', 'same-id', [0.1], { writer: 'B' }),
      ]);

      expect(results).toEqual([true, true]);
    });

    it('releases the lock when the existence check fails, so a later call for the same id runs', async () => {
      installInMemoryStore();
      mockClient.retrieve.mockRejectedValueOnce(new Error('qdrant unavailable'));

      await expect(operations.storeIfAbsent('kb', 'doc-1', [0.1], { name: 'x' })).rejects.toThrow('qdrant unavailable');
      expect(mockClient.upsert).not.toHaveBeenCalled();

      await expect(operations.storeIfAbsent('kb', 'doc-1', [0.1], { name: 'x' })).resolves.toBe(true);
    });

    it('releases the lock when the write fails, and the point is not reported as created', async () => {
      installInMemoryStore();
      mockClient.upsert.mockRejectedValueOnce(new Error('write rejected'));

      await expect(operations.storeIfAbsent('kb', 'doc-1', [0.1], { name: 'x' })).rejects.toThrow('write rejected');

      await expect(operations.storeIfAbsent('kb', 'doc-1', [0.1], { name: 'x' })).resolves.toBe(true);
    });

    it('lets a waiting caller run after the call ahead of it failed', async () => {
      installInMemoryStore();
      mockClient.retrieve.mockRejectedValueOnce(new Error('qdrant unavailable'));

      const [first, second] = await Promise.allSettled([
        operations.storeIfAbsent('kb', 'doc-1', [0.1], { writer: 'A' }),
        operations.storeIfAbsent('kb', 'doc-1', [0.1], { writer: 'B' }),
      ]);

      expect(first.status).toBe('rejected');
      expect(second).toEqual({ status: 'fulfilled', value: true });
    });

    it('respects the wait option', async () => {
      installInMemoryStore();

      await operations.storeIfAbsent('kb', 'doc-1', [0.1], { name: 'x' }, { wait: false });

      expect(mockClient.upsert).toHaveBeenCalledWith('kb', expect.objectContaining({ wait: false }));
    });

    it('throws if the embedding is empty, before it checks or writes anything', async () => {
      await expect(operations.storeIfAbsent('kb', 'doc-1', [], { name: 'x' })).rejects.toThrow(
        'Vector embedding is required'
      );
      expect(mockClient.retrieve).not.toHaveBeenCalled();
      expect(mockClient.upsert).not.toHaveBeenCalled();
    });
  });

  describe('search', () => {
    // @qdrant/js-client-rest 1.19 removed `search`; the Query API (`query`, Qdrant server 1.10+) replaces it
    // (GitHub issue #379, which moved the plugin to client 1.20).
    it('should search with embedding through the Query API and return results', async () => {
      const mockResults = [
        { id: 'doc-1', score: 0.95, payload: { name: 'match1' } },
        { id: 'doc-2', score: 0.85, payload: { name: 'match2' } },
      ];
      mockClient.query.mockResolvedValue({ points: mockResults });

      const results = await operations.search('collection', [0.1, 0.2, 0.3]);

      expect(mockClient.query).toHaveBeenCalledWith('collection', {
        query: [0.1, 0.2, 0.3],
        limit: 10,
        score_threshold: 0.5,
        with_payload: true,
      });
      expect(results).toHaveLength(2);
      expect(results[0]).toEqual({ id: 'doc-1', score: 0.95, payload: { name: 'match1' } });
    });

    it('should apply custom options', async () => {
      mockClient.query.mockResolvedValue({ points: [] });

      await operations.search('collection', [0.1], {
        limit: 5,
        scoreThreshold: 0.7,
        filter: { must: [{ key: 'type', match: { value: 'pattern' } }] },
      });

      expect(mockClient.query).toHaveBeenCalledWith('collection', {
        query: [0.1],
        limit: 5,
        score_threshold: 0.7,
        with_payload: true,
        filter: { must: [{ key: 'type', match: { value: 'pattern' } }] },
      });
    });

    it('should return an empty list when no point scores above the threshold', async () => {
      mockClient.query.mockResolvedValue({ points: [] });

      await expect(operations.search('collection', [0.1])).resolves.toEqual([]);
    });

    it('should propagate a Query API failure', async () => {
      mockClient.query.mockRejectedValue(new Error('Bad Request'));

      await expect(operations.search('collection', [0.1])).rejects.toThrow('Bad Request');
    });
  });

  describe('query', () => {
    it('should query with filter and return documents', async () => {
      const mockPoints = [
        { id: 'doc-1', payload: { name: 'item1' } },
        { id: 'doc-2', payload: { name: 'item2' } },
      ];
      mockClient.scroll.mockResolvedValue({ points: mockPoints });

      const filter = { must: [{ key: 'type', match: { value: 'capability' } }] };
      const results = await operations.query('collection', filter);

      expect(mockClient.scroll).toHaveBeenCalledWith('collection', {
        filter,
        limit: 100,
        with_payload: true,
        with_vector: false,
      });
      expect(results).toHaveLength(2);
      expect(results[0]).toEqual({ id: 'doc-1', payload: { name: 'item1' } });
    });

    it('should apply custom limit', async () => {
      mockClient.scroll.mockResolvedValue({ points: [] });

      await operations.query('collection', {}, { limit: 50 });

      expect(mockClient.scroll).toHaveBeenCalledWith(
        'collection',
        expect.objectContaining({ limit: 50 })
      );
    });
  });

  // GitHub issue #266, OpenSpec change page-the-cutover-reconciler-scan (design D1): one page of
  // a filtered scroll, continued from Qdrant's own cursor. `query` above stays unchanged.
  describe('queryPage', () => {
    const filter = { must_not: [{ key: 'lifecycleState', match: { value: 'retired' } }] };
    const CURSOR = '6d13c0cf-e7a6-4be8-8afc-3fa1c7cb1f4d';

    it('reads the first page without an offset and returns the next page offset as nextOffset', async () => {
      mockClient.scroll.mockResolvedValue({
        points: [{ id: 'a1', payload: { uri: 'a.md' } }, { id: 'b2', payload: null }],
        next_page_offset: CURSOR,
      });

      const page = await operations.queryPage('knowledge-base', filter, { limit: 2, offset: null });

      expect(mockClient.scroll).toHaveBeenCalledWith('knowledge-base', {
        filter,
        limit: 2,
        with_payload: true,
        with_vector: false,
      });
      expect(page).toEqual({
        points: [{ id: 'a1', payload: { uri: 'a.md' } }, { id: 'b2', payload: {} }],
        nextOffset: CURSOR,
      });
    });

    it('continues from a cursor, sent as the scroll offset', async () => {
      mockClient.scroll.mockResolvedValue({ points: [{ id: CURSOR, payload: {} }], next_page_offset: null });

      const page = await operations.queryPage('knowledge-base', filter, { limit: 2, offset: CURSOR });

      expect(mockClient.scroll).toHaveBeenCalledWith('knowledge-base', {
        filter,
        limit: 2,
        offset: CURSOR,
        with_payload: true,
        with_vector: false,
      });
      expect(page.nextOffset).toBeNull();
    });

    it('keeps an integer cursor as an integer, both ways', async () => {
      mockClient.scroll.mockResolvedValue({ points: [{ id: 7, payload: {} }], next_page_offset: 8 });

      const page = await operations.queryPage('numbers', filter, { limit: 1, offset: 7 });

      expect(mockClient.scroll).toHaveBeenCalledWith('numbers', expect.objectContaining({ offset: 7 }));
      expect(page).toEqual({ points: [{ id: '7', payload: {} }], nextOffset: 8 });
    });

    it('a missing next_page_offset means there is no next page', async () => {
      mockClient.scroll.mockResolvedValue({ points: [] });

      expect(await operations.queryPage('knowledge-base', filter)).toEqual({ points: [], nextOffset: null });
      expect(mockClient.scroll).toHaveBeenCalledWith('knowledge-base', expect.objectContaining({ limit: 100 }));
    });

    it('rejects a next_page_offset that is not a point id, instead of ending the read as if it were the last page', async () => {
      mockClient.scroll.mockResolvedValue({ points: [], next_page_offset: { uuid: CURSOR } });

      await expect(operations.queryPage('knowledge-base', filter, { offset: null })).rejects.toThrow(/next_page_offset/);
    });

    // CR-001 of the #268 review: a string or a number is not yet a point id. The same rule as the
    // `offset` vector_query accepts: a non-empty string or an unsigned safe integer.
    it.each([
      ['an empty string', ''],
      ['a negative number', -1],
      ['a fraction', 1.5],
      ['NaN', Number.NaN],
      ['an integer past 2^53, which JSON has already rounded', Number.MAX_SAFE_INTEGER + 1],
    ])('rejects %s as a next_page_offset', async (_label, nextPageOffset) => {
      mockClient.scroll.mockResolvedValue({ points: [{ id: CURSOR, payload: {} }], next_page_offset: nextPageOffset });

      await expect(operations.queryPage('knowledge-base', filter, { offset: null })).rejects.toThrow(/next_page_offset/);
    });

    it('query still sends no offset', async () => {
      mockClient.scroll.mockResolvedValue({ points: [], next_page_offset: CURSOR });

      await operations.query('knowledge-base', filter, { limit: 5 });

      expect(mockClient.scroll.mock.calls[0][1]).not.toHaveProperty('offset');
    });
  });

  // GitHub issue #263, OpenSpec change make-kb-lifecycle-flips-conditional (design D2): a read that
  // returns the key's token, and a write that is stored only while that token is current and then
  // replaces it. `query` and `store` above stay unchanged.
  describe('queryGuarded and storeGuarded', () => {
    const filter = { must: [{ key: 'uri', match: { value: 'doc.md' } }] };
    const KEY = 'doc.md';

    beforeEach(() => {
      resetWriteGuard();
    });

    /** An in-memory collection behind the mocked client; `gate`, when set, holds every upsert until it resolves. */
    function installInMemoryCollection() {
      const stored = new Map<string, Record<string, unknown>>();
      const control: { gate?: Promise<void> } = {};
      mockClient.scroll.mockImplementation(async (collection: string) => ({
        points: [...stored.entries()]
          .filter(([key]) => key.startsWith(`${collection}/`))
          .map(([key, payload]) => ({ id: key.slice(collection.length + 1), payload })),
      }));
      mockClient.upsert.mockImplementation(
        async (collection: string, args: { points: Array<{ id: string; payload: Record<string, unknown> }> }) => {
          if (control.gate) await control.gate;
          for (const point of args.points) {
            stored.set(`${collection}/${point.id}`, point.payload);
          }
        }
      );
      return { stored, control };
    }

    function gate() {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { promise, open };
    }

    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

    it('reads exactly as query does, and returns a non-empty token beside the points', async () => {
      const { stored } = installInMemoryCollection();
      stored.set('kb/c1', { uri: 'doc.md' });

      const result = await operations.queryGuarded('kb', filter, { limit: 7 }, KEY);

      expect(mockClient.scroll).toHaveBeenCalledWith('kb', {
        filter,
        limit: 7,
        with_payload: true,
        with_vector: false,
      });
      expect(result.points).toEqual([{ id: 'c1', payload: { uri: 'doc.md' } }]);
      expect(typeof result.token).toBe('string');
      expect(result.token.length).toBeGreaterThan(0);
    });

    it('returns the same token to two reads with no guarded write between them', async () => {
      installInMemoryCollection();

      const first = await operations.queryGuarded('kb', filter, {}, KEY);
      const second = await operations.queryGuarded('kb', filter, {}, KEY);

      expect(second.token).toBe(first.token);
    });

    it('stores the point when the token is current, as store does, and answers a new token that the next read returns', async () => {
      const { stored } = installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);

      const result = await operations.storeGuarded('kb', 'c1', [0.1, 0.2], { uri: 'doc.md' }, { key: KEY, token });

      expect(mockClient.upsert).toHaveBeenCalledWith('kb', {
        wait: true,
        points: [{ id: 'c1', vector: [0.1, 0.2], payload: { uri: 'doc.md' } }],
      });
      expect(stored.get('kb/c1')).toEqual({ uri: 'doc.md' });
      expect(result.stored).toBe(true);
      const next = result.stored ? result.token : '';
      expect(next).not.toBe(token);
      expect(next.length).toBeGreaterThan(0);
      expect((await operations.queryGuarded('kb', filter, {}, KEY)).token).toBe(next);
    });

    it('writes nothing and answers stored: false when another guarded write replaced the token', async () => {
      const { stored } = installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      await operations.storeGuarded('kb', 'c1', [0.1], { writer: 'A' }, { key: KEY, token });

      const late = await operations.storeGuarded('kb', 'c2', [0.1], { writer: 'B' }, { key: KEY, token });

      expect(late).toEqual({ stored: false });
      expect(mockClient.upsert).toHaveBeenCalledTimes(1);
      expect(stored.has('kb/c2')).toBe(false);
    });

    it('refuses a token that was never issued', async () => {
      installInMemoryCollection();
      await operations.queryGuarded('kb', filter, {}, KEY);

      expect(await operations.storeGuarded('kb', 'c1', [0.1], {}, { key: KEY, token: 'made-up' })).toEqual({ stored: false });
      expect(mockClient.upsert).not.toHaveBeenCalled();
    });

    it('stores exactly once when two overlapping writes carry the same current token', async () => {
      const { stored } = installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);

      const results = await Promise.all([
        operations.storeGuarded('kb', 'c1', [0.1], { writer: 'A' }, { key: KEY, token }),
        operations.storeGuarded('kb', 'c1', [0.1], { writer: 'B' }, { key: KEY, token }),
      ]);

      expect(results.map((result) => result.stored)).toEqual([true, false]);
      expect(mockClient.upsert).toHaveBeenCalledTimes(1);
      expect(stored.get('kb/c1')).toEqual({ writer: 'A' });
    });

    it('answers a guarded read issued while a guarded write of the key is in flight after that write, with its token', async () => {
      const { control } = installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      const held = gate();
      control.gate = held.promise;

      const write = operations.storeGuarded('kb', 'c1', [0.1], { writer: 'A' }, { key: KEY, token });
      await settle();
      const scrollsBefore = mockClient.scroll.mock.calls.length;
      const read = operations.queryGuarded('kb', filter, {}, KEY);
      await settle();

      // The read has not reached Qdrant while the write holds the key.
      expect(mockClient.scroll.mock.calls.length).toBe(scrollsBefore);

      held.open();
      const written = await write;
      const afterWrite = await read;
      expect(written.stored).toBe(true);
      expect(afterWrite.token).toBe(written.stored ? written.token : 'unreachable');
      expect(afterWrite.points).toEqual([{ id: 'c1', payload: { writer: 'A' } }]);
    });

    it('does not make a call for another key wait for a guarded write in flight', async () => {
      const { control } = installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      const held = gate();
      control.gate = held.promise;

      const write = operations.storeGuarded('kb', 'c1', [0.1], {}, { key: KEY, token });
      await settle();
      const other = await operations.queryGuarded('kb', filter, {}, 'other.md');

      expect(other.token.length).toBeGreaterThan(0);
      held.open();
      await expect(write).resolves.toMatchObject({ stored: true });
    });

    it('replaces the token when the upsert fails, rejects, and lets the next call for the key run', async () => {
      installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      mockClient.upsert.mockRejectedValueOnce(new Error('write timed out'));

      await expect(
        operations.storeGuarded('kb', 'c1', [0.1], {}, { key: KEY, token })
      ).rejects.toThrow('write timed out');

      // The failed write may have been applied, so the token it carried is no longer current...
      expect(await operations.storeGuarded('kb', 'c1', [0.1], {}, { key: KEY, token })).toEqual({ stored: false });
      // ...and the key is not wedged: a fresh read and write go through.
      const fresh = await operations.queryGuarded('kb', filter, {}, KEY);
      expect(fresh.token).not.toBe(token);
      await expect(
        operations.storeGuarded('kb', 'c1', [0.1], {}, { key: KEY, token: fresh.token })
      ).resolves.toMatchObject({ stored: true });
    });

    it('lets a guarded call waiting behind a failed write run', async () => {
      installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      mockClient.upsert.mockRejectedValueOnce(new Error('write rejected'));

      const [failed, read] = await Promise.allSettled([
        operations.storeGuarded('kb', 'c1', [0.1], {}, { key: KEY, token }),
        operations.queryGuarded('kb', filter, {}, KEY),
      ]);

      expect(failed.status).toBe('rejected');
      expect(read.status).toBe('fulfilled');
      expect(read.status === 'fulfilled' && read.value.token).not.toBe(token);
    });

    it('scopes a key by collection', async () => {
      const { stored } = installInMemoryCollection();
      const one = await operations.queryGuarded('kb-one', filter, {}, KEY);
      const two = await operations.queryGuarded('kb-two', filter, {}, KEY);

      await operations.storeGuarded('kb-one', 'c1', [0.1], {}, { key: KEY, token: one.token });
      const result = await operations.storeGuarded('kb-two', 'c1', [0.1], {}, { key: KEY, token: two.token });

      expect(result.stored).toBe(true);
      expect(stored.has('kb-two/c1')).toBe(true);
    });

    it('refuses a token issued before the plugin process started over', async () => {
      installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);

      resetWriteGuard();

      expect(await operations.storeGuarded('kb', 'c1', [0.1], {}, { key: KEY, token })).toEqual({ stored: false });
      expect(mockClient.upsert).not.toHaveBeenCalled();
      expect((await operations.queryGuarded('kb', filter, {}, KEY)).token).not.toBe(token);
    });

    it('respects the wait option', async () => {
      installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);

      await operations.storeGuarded('kb', 'c1', [0.1], {}, { key: KEY, token }, { wait: false });

      expect(mockClient.upsert).toHaveBeenCalledWith('kb', expect.objectContaining({ wait: false }));
    });

    it('throws if the embedding is empty, before it writes anything or replaces the token', async () => {
      installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);

      await expect(operations.storeGuarded('kb', 'c1', [], {}, { key: KEY, token })).rejects.toThrow(
        'Vector embedding is required'
      );
      expect(mockClient.upsert).not.toHaveBeenCalled();
      expect((await operations.queryGuarded('kb', filter, {}, KEY)).token).toBe(token);
    });

    it('rejects a failed guarded read without replacing the token', async () => {
      installInMemoryCollection();
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      mockClient.scroll.mockRejectedValueOnce(new Error('qdrant unavailable'));

      await expect(operations.queryGuarded('kb', filter, {}, KEY)).rejects.toThrow('qdrant unavailable');

      expect((await operations.queryGuarded('kb', filter, {}, KEY)).token).toBe(token);
    });
  });

  describe('updatePayload and updatePayloadGuarded (issue #278)', () => {
    const filter = { must: [{ key: 'uri', match: { value: 'doc.md' } }] };
    const KEY = 'doc.md';
    const payload = { uri: 'doc.md', lifecycleState: 'retired' };

    /** The error @qdrant/js-client-rest 1.18.0 throws for an HTTP error answer (measured, design N4). */
    function qdrantError(status: number, text: string) {
      return Object.assign(new Error(status === 404 ? 'Not Found' : 'Internal Server Error'), {
        status,
        statusText: status === 404 ? 'Not Found' : 'Internal Server Error',
        data: { status: { error: text }, time: 0 },
      });
    }
    const noSuchPoint = () => qdrantError(404, 'Not found: No point with id c1 found');
    const noSuchCollection = () => qdrantError(404, "Not found: Collection `kb` doesn't exist!");

    function gate() {
      let open!: () => void;
      const promise = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { promise, open };
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

    beforeEach(() => {
      resetWriteGuard();
    });

    it('overwrites the payload of the point by id, with wait: true, and answers true', async () => {
      expect(await operations.updatePayload('kb', 'c1', payload)).toBe(true);

      expect(mockClient.overwritePayload).toHaveBeenCalledWith('kb', { wait: true, points: ['c1'], payload });
      expect(mockClient.upsert).not.toHaveBeenCalled();
      expect(mockClient.retrieve).not.toHaveBeenCalled();
    });

    it('respects the wait option', async () => {
      await operations.updatePayload('kb', 'c1', payload, { wait: false });

      expect(mockClient.overwritePayload).toHaveBeenCalledWith('kb', expect.objectContaining({ wait: false }));
    });

    it('answers false, and makes no other call, when Qdrant answers 404 for the point', async () => {
      mockClient.overwritePayload.mockRejectedValueOnce(noSuchPoint());

      expect(await operations.updatePayload('kb', 'c1', payload)).toBe(false);
      expect(mockClient.upsert).not.toHaveBeenCalled();
    });

    it('answers false when Qdrant answers 404 for the collection', async () => {
      mockClient.overwritePayload.mockRejectedValueOnce(noSuchCollection());

      expect(await operations.updatePayload('kb', 'c1', payload)).toBe(false);
    });

    it('throws any other failure, a status other than 404 or an error without a status', async () => {
      mockClient.overwritePayload.mockRejectedValueOnce(qdrantError(500, 'Service internal error'));
      await expect(operations.updatePayload('kb', 'c1', payload)).rejects.toThrow('Internal Server Error');

      mockClient.overwritePayload.mockRejectedValueOnce(new Error('fetch failed'));
      await expect(operations.updatePayload('kb', 'c1', payload)).rejects.toThrow('fetch failed');
    });

    it('guarded, with a current token: updates, and answers updated: true with a new token that the next read returns', async () => {
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);

      const result = await operations.updatePayloadGuarded('kb', 'c1', payload, { key: KEY, token });

      expect(mockClient.overwritePayload).toHaveBeenCalledWith('kb', { wait: true, points: ['c1'], payload });
      expect(result).toMatchObject({ refused: false, updated: true });
      const next = result.refused ? '' : result.token;
      expect(next.length).toBeGreaterThan(0);
      expect(next).not.toBe(token);
      expect((await operations.queryGuarded('kb', filter, {}, KEY)).token).toBe(next);
    });

    it('guarded, with a stale token: answers refused and does not call Qdrant', async () => {
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      await operations.updatePayloadGuarded('kb', 'c1', payload, { key: KEY, token });
      mockClient.overwritePayload.mockClear();

      expect(await operations.updatePayloadGuarded('kb', 'c2', payload, { key: KEY, token })).toEqual({ refused: true });
      expect(await operations.updatePayloadGuarded('kb', 'c2', payload, { key: KEY, token: 'made-up' })).toEqual({ refused: true });
      expect(mockClient.overwritePayload).not.toHaveBeenCalled();
    });

    it('guarded, a point that is gone: answers updated: false and still replaces the token', async () => {
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      mockClient.overwritePayload.mockRejectedValueOnce(noSuchPoint());

      const result = await operations.updatePayloadGuarded('kb', 'c1', payload, { key: KEY, token });

      expect(result).toMatchObject({ refused: false, updated: false });
      const next = result.refused ? '' : result.token;
      expect(next).not.toBe(token);
      expect((await operations.queryGuarded('kb', filter, {}, KEY)).token).toBe(next);
      expect(await operations.updatePayloadGuarded('kb', 'c1', payload, { key: KEY, token })).toEqual({ refused: true });
    });

    it('guarded, a failure: rejects, replaces the token, and lets the next call for the key run', async () => {
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      mockClient.overwritePayload.mockRejectedValueOnce(new Error('write timed out'));

      const [failed, waiting] = await Promise.allSettled([
        operations.updatePayloadGuarded('kb', 'c1', payload, { key: KEY, token }),
        operations.updatePayloadGuarded('kb', 'c1', payload, { key: KEY, token }),
      ]);

      expect(failed).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: 'write timed out' }) });
      // The failed update may have been applied, so its token is not current for the call that waited behind it.
      expect(waiting).toEqual({ status: 'fulfilled', value: { refused: true } });
      const fresh = await operations.queryGuarded('kb', filter, {}, KEY);
      expect(fresh.token).not.toBe(token);
      await expect(
        operations.updatePayloadGuarded('kb', 'c1', payload, { key: KEY, token: fresh.token })
      ).resolves.toMatchObject({ refused: false, updated: true });
    });

    it('shares the lock and the tokens with storeGuarded: a guarded store waits for an update in flight and is refused after it', async () => {
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      const held = gate();
      mockClient.overwritePayload.mockImplementationOnce(async () => {
        await held.promise;
        return { operation_id: 1, status: 'completed' };
      });

      const update = operations.updatePayloadGuarded('kb', 'c1', payload, { key: KEY, token });
      await settle();
      const store = operations.storeGuarded('kb', 'c1', [0.1], { writer: 'B' }, { key: KEY, token });
      await settle();
      expect(mockClient.upsert).not.toHaveBeenCalled();

      held.open();
      expect(await update).toMatchObject({ refused: false, updated: true });
      expect(await store).toEqual({ stored: false });
      expect(mockClient.upsert).not.toHaveBeenCalled();
    });

    it('shares the tokens the other way: a guarded store makes an update with the old token refused', async () => {
      const { token } = await operations.queryGuarded('kb', filter, {}, KEY);
      await operations.storeGuarded('kb', 'c9', [0.1], { writer: 'A' }, { key: KEY, token });

      expect(await operations.updatePayloadGuarded('kb', 'c1', payload, { key: KEY, token })).toEqual({ refused: true });
      expect(mockClient.overwritePayload).not.toHaveBeenCalled();
    });

    it('scopes a key by collection', async () => {
      const one = await operations.queryGuarded('kb-one', filter, {}, KEY);
      const two = await operations.queryGuarded('kb-two', filter, {}, KEY);

      await operations.updatePayloadGuarded('kb-one', 'c1', payload, { key: KEY, token: one.token });

      await expect(
        operations.updatePayloadGuarded('kb-two', 'c1', payload, { key: KEY, token: two.token })
      ).resolves.toMatchObject({ refused: false, updated: true });
    });
  });

  describe('get', () => {
    it('should retrieve document by ID', async () => {
      const mockPoint = {
        id: 'doc-1',
        payload: { name: 'test' },
        vector: [0.1, 0.2, 0.3],
      };
      mockClient.retrieve.mockResolvedValue([mockPoint]);

      const result = await operations.get('collection', 'doc-1');

      expect(mockClient.retrieve).toHaveBeenCalledWith('collection', {
        ids: ['doc-1'],
        with_payload: true,
        with_vector: true,
      });
      expect(result).toEqual({
        id: 'doc-1',
        payload: { name: 'test' },
        vector: [0.1, 0.2, 0.3],
      });
    });

    it('should return null if document not found', async () => {
      mockClient.retrieve.mockResolvedValue([]);

      const result = await operations.get('collection', 'nonexistent');

      expect(result).toBeNull();
    });
  });

  describe('remove', () => {
    it('should delete document by ID', async () => {
      await operations.remove('collection', 'doc-1');

      expect(mockClient.delete).toHaveBeenCalledWith('collection', {
        wait: true,
        points: ['doc-1'],
      });
    });
  });

  describe('removeAll', () => {
    it('should delete all documents when collection exists', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'collection' }],
      });

      await operations.removeAll('collection');

      expect(mockClient.delete).toHaveBeenCalledWith('collection', {
        filter: { must: [] },
        wait: true,
      });
    });

    it('should do nothing if collection does not exist', async () => {
      mockClient.getCollections.mockResolvedValue({ collections: [] });

      await operations.removeAll('nonexistent');

      expect(mockClient.delete).not.toHaveBeenCalled();
    });
  });

  describe('list', () => {
    it('should list all documents in collection', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'collection' }],
      });
      mockClient.scroll.mockResolvedValue({
        points: [
          { id: 'doc-1', payload: { name: 'item1' } },
          { id: 'doc-2', payload: { name: 'item2' } },
        ],
      });

      const results = await operations.list('collection');

      expect(mockClient.scroll).toHaveBeenCalledWith('collection', {
        limit: 10000,
        with_payload: true,
        with_vector: false,
      });
      expect(results).toHaveLength(2);
    });

    it('should apply custom limit', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'collection' }],
      });
      mockClient.scroll.mockResolvedValue({ points: [] });

      await operations.list('collection', { limit: 50 });

      expect(mockClient.scroll).toHaveBeenCalledWith(
        'collection',
        expect.objectContaining({ limit: 50 })
      );
    });

    it('should apply filter when provided', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'collection' }],
      });
      mockClient.scroll.mockResolvedValue({ points: [] });

      const filter = { must: [{ key: 'type', match: { value: 'pattern' } }] };
      await operations.list('collection', { filter });

      expect(mockClient.scroll).toHaveBeenCalledWith(
        'collection',
        expect.objectContaining({ filter })
      );
    });

    it('should throw error if collection does not exist', async () => {
      mockClient.getCollections.mockResolvedValue({ collections: [] });

      await expect(operations.list('nonexistent')).rejects.toThrow(
        "Collection 'nonexistent' does not exist"
      );
    });
  });

  describe('initializeCollection', () => {
    it('should create new collection if not exists', async () => {
      mockClient.getCollections.mockResolvedValue({ collections: [] });

      await operations.initializeCollection('new-collection', { vectorSize: 1536 });

      expect(mockClient.createCollection).toHaveBeenCalledWith('new-collection', {
        vectors: {
          size: 1536,
          distance: 'Cosine',
          on_disk: true,
        },
        optimizers_config: {
          default_segment_number: 2,
        },
      });
    });

    it('should skip creation if collection exists with same dimensions', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'existing' }],
      });
      mockClient.getCollection.mockResolvedValue({
        config: { params: { vectors: { size: 1536 } } },
        payload_schema: {},
      });

      await operations.initializeCollection('existing', { vectorSize: 1536 });

      expect(mockClient.createCollection).not.toHaveBeenCalled();
    });

    it('should recreate collection if dimensions mismatch', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'existing' }],
      });
      mockClient.getCollection.mockResolvedValue({
        config: { params: { vectors: { size: 384 } } },
        payload_schema: {},
      });

      await operations.initializeCollection('existing', { vectorSize: 1536 });

      expect(mockClient.deleteCollection).toHaveBeenCalledWith('existing');
      expect(mockClient.createCollection).toHaveBeenCalled();
    });

    it('should create text index when requested', async () => {
      mockClient.getCollections.mockResolvedValue({ collections: [] });

      await operations.initializeCollection('collection', {
        vectorSize: 1536,
        createTextIndex: true,
      });

      expect(mockClient.createPayloadIndex).toHaveBeenCalledWith('collection', {
        field_name: 'searchText',
        field_schema: 'text',
      });
    });

    it('should skip text index when not requested', async () => {
      mockClient.getCollections.mockResolvedValue({ collections: [] });

      await operations.initializeCollection('collection', {
        vectorSize: 1536,
        createTextIndex: false,
      });

      expect(mockClient.createPayloadIndex).not.toHaveBeenCalled();
    });

    it('should create OKF field keyword indexes when creating the knowledge-base collection', async () => {
      mockClient.getCollections.mockResolvedValue({ collections: [] });

      await operations.initializeCollection('knowledge-base', {
        vectorSize: 1536,
        createTextIndex: true,
      });

      for (const field of ['domain', 'scope', 'service', 'trustLevel', 'lifecycleState']) {
        expect(mockClient.createPayloadIndex).toHaveBeenCalledWith('knowledge-base', {
          field_name: field,
          field_schema: 'keyword',
        });
      }
      // constraints gets no index in this milestone (design.md Decision 3)
      expect(mockClient.createPayloadIndex).not.toHaveBeenCalledWith(
        'knowledge-base',
        expect.objectContaining({ field_name: 'constraints' })
      );
    });

    it('CR-002: createTextIndex: false skips only the searchText text index -- OKF field indexes are still created', async () => {
      // createTextIndex's documented contract (packages/agentic-tools/src/tools/
      // vector.ts:384-388) only scopes the `searchText` text index.
      // ensureOkfFieldIndexes() already self-guards to the knowledge-base
      // collection, so it must not be gated on createTextIndex too.
      mockClient.getCollections.mockResolvedValue({ collections: [] });

      await operations.initializeCollection('knowledge-base', {
        vectorSize: 1536,
        createTextIndex: false,
      });

      expect(mockClient.createPayloadIndex).not.toHaveBeenCalledWith(
        'knowledge-base',
        expect.objectContaining({ field_name: 'searchText' })
      );

      for (const field of ['domain', 'scope', 'service', 'trustLevel', 'lifecycleState']) {
        expect(mockClient.createPayloadIndex).toHaveBeenCalledWith('knowledge-base', {
          field_name: field,
          field_schema: 'keyword',
        });
      }
    });

    it('should create OKF field indexes for a pre-existing knowledge-base collection missing them', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'knowledge-base' }],
      });
      mockClient.getCollection.mockResolvedValue({
        config: { params: { vectors: { size: 1536 } } },
        payload_schema: {},
      });

      await operations.initializeCollection('knowledge-base', {
        vectorSize: 1536,
        createTextIndex: true,
      });

      for (const field of ['domain', 'scope', 'service', 'trustLevel', 'lifecycleState']) {
        expect(mockClient.createPayloadIndex).toHaveBeenCalledWith('knowledge-base', {
          field_name: field,
          field_schema: 'keyword',
        });
      }
    });

    it('should skip OKF field index creation for fields that already have a keyword index', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'knowledge-base' }],
      });
      mockClient.getCollection.mockResolvedValue({
        config: { params: { vectors: { size: 1536 } } },
        payload_schema: {
          domain: { data_type: 'keyword' },
          scope: { data_type: 'keyword' },
        },
      });

      await operations.initializeCollection('knowledge-base', {
        vectorSize: 1536,
        createTextIndex: true,
      });

      expect(mockClient.createPayloadIndex).not.toHaveBeenCalledWith(
        'knowledge-base',
        expect.objectContaining({ field_name: 'domain' })
      );
      expect(mockClient.createPayloadIndex).not.toHaveBeenCalledWith(
        'knowledge-base',
        expect.objectContaining({ field_name: 'scope' })
      );
      for (const field of ['service', 'trustLevel', 'lifecycleState']) {
        expect(mockClient.createPayloadIndex).toHaveBeenCalledWith('knowledge-base', {
          field_name: field,
          field_schema: 'keyword',
        });
      }
    });

    it('re-running against an already-indexed knowledge-base collection is a no-op (no duplicate calls, no error)', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'knowledge-base' }],
      });
      mockClient.getCollection.mockResolvedValue({
        config: { params: { vectors: { size: 1536 } } },
        payload_schema: {
          searchText: { data_type: 'text' },
          domain: { data_type: 'keyword' },
          scope: { data_type: 'keyword' },
          service: { data_type: 'keyword' },
          trustLevel: { data_type: 'keyword' },
          lifecycleState: { data_type: 'keyword' },
        },
      });

      await expect(
        operations.initializeCollection('knowledge-base', {
          vectorSize: 1536,
          createTextIndex: true,
        })
      ).resolves.not.toThrow();

      expect(mockClient.createPayloadIndex).not.toHaveBeenCalled();
    });

    describe('CR-001 review fix — OKF indexes must not leak to non-knowledge-base collections', () => {
      async function expectOnlySearchTextIndexCreated(collectionName: string) {
        await operations.initializeCollection(collectionName, {
          vectorSize: 1536,
          createTextIndex: true,
        });

        expect(mockClient.createPayloadIndex).toHaveBeenCalledWith(collectionName, {
          field_name: 'searchText',
          field_schema: 'text',
        });
        for (const field of ['domain', 'scope', 'service', 'trustLevel', 'lifecycleState']) {
          expect(mockClient.createPayloadIndex).not.toHaveBeenCalledWith(
            collectionName,
            expect.objectContaining({ field_name: field })
          );
        }
      }

      it('creates the searchText index but NOT any OKF field index when creating a non-knowledge-base collection (e.g. patterns)', async () => {
        mockClient.getCollections.mockResolvedValue({ collections: [] });

        await expectOnlySearchTextIndexCreated('patterns');
      });

      it('creates the searchText index but NOT any OKF field index for a pre-existing non-knowledge-base collection (transparent-upgrade path)', async () => {
        mockClient.getCollections.mockResolvedValue({
          collections: [{ name: 'policies' }],
        });
        mockClient.getCollection.mockResolvedValue({
          config: { params: { vectors: { size: 1536 } } },
          payload_schema: {},
        });

        await expectOnlySearchTextIndexCreated('policies');
      });

      it('creates the searchText index but NOT any OKF field index on the create-race path (collection already exists on create)', async () => {
        mockClient.getCollections.mockResolvedValue({ collections: [] });
        mockClient.createCollection.mockRejectedValue(new Error('Collection already exists'));

        await operations.initializeCollection('capabilities', {
          vectorSize: 1536,
          createTextIndex: true,
        });

        expect(mockClient.createPayloadIndex).toHaveBeenCalledWith('capabilities', {
          field_name: 'searchText',
          field_schema: 'text',
        });
        for (const field of ['domain', 'scope', 'service', 'trustLevel', 'lifecycleState']) {
          expect(mockClient.createPayloadIndex).not.toHaveBeenCalledWith(
            'capabilities',
            expect.objectContaining({ field_name: field })
          );
        }
      });
    });
  });

  describe('getCollectionStats', () => {
    it('should return stats for existing collection', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'collection' }],
      });
      mockClient.getCollection.mockResolvedValue({
        points_count: 100,
        config: { params: { vectors: { size: 1536 } } },
        status: 'green',
      });

      const stats = await operations.getCollectionStats('collection');

      expect(stats).toEqual({
        pointsCount: 100,
        vectorSize: 1536,
        status: 'green',
        exists: true,
        url: 'http://localhost:6333',
      });
    });

    it('should return not_found status for non-existent collection', async () => {
      mockClient.getCollections.mockResolvedValue({ collections: [] });

      const stats = await operations.getCollectionStats('nonexistent');

      expect(stats).toEqual({
        pointsCount: 0,
        vectorSize: 0,
        status: 'not_found',
        exists: false,
        url: 'http://localhost:6333',
      });
    });
  });

  describe('healthCheck', () => {
    it('should return true when Qdrant is healthy', async () => {
      mockClient.getCollections.mockResolvedValue({ collections: [] });

      const result = await operations.healthCheck();

      expect(result).toBe(true);
    });

    it('should return false when Qdrant is unavailable', async () => {
      mockClient.getCollections.mockRejectedValue(new Error('Connection refused'));

      const result = await operations.healthCheck();

      expect(result).toBe(false);
    });
  });

  describe('collectionExists', () => {
    it('should return true if collection exists', async () => {
      mockClient.getCollections.mockResolvedValue({
        collections: [{ name: 'collection' }],
      });

      const result = await operations.collectionExists('collection');

      expect(result).toBe(true);
    });

    it('should return false if collection does not exist', async () => {
      mockClient.getCollections.mockResolvedValue({ collections: [] });

      const result = await operations.collectionExists('nonexistent');

      expect(result).toBe(false);
    });
  });
});

describe('Qdrant Client (integration)', () => {
  // Note: Client initialization tests require unmocked module
  // These are tested via integration tests with a real Qdrant instance

  it('should export required functions', () => {
    // Verify the mock returns expected functions
    const { getQdrantClient, resetQdrantClient, isClientInitialized, getQdrantConfig } =
      clientModule;

    expect(typeof getQdrantClient).toBe('function');
    expect(typeof resetQdrantClient).toBe('function');
    expect(typeof isClientInitialized).toBe('function');
    expect(typeof getQdrantConfig).toBe('function');
  });
});
