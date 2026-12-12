/**
 * Unit tests for vector tools
 *
 * Tests tool definitions, validation, and handler behavior.
 * Note: These tests mock Qdrant operations to avoid cluster dependencies.
 *
 * PRD #359: Qdrant Operations Plugin Migration
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TOOLS, TOOL_HANDLERS } from '../../src/tools';
import * as operations from '../../src/qdrant/operations';

// Mock Qdrant operations to avoid actual Qdrant calls
vi.mock('../../src/qdrant/operations', async () => {
  return {
    search: vi.fn(),
    searchByKeywords: vi.fn(),
    store: vi.fn(),
    storeIfAbsent: vi.fn(),
    storeGuarded: vi.fn(),
    query: vi.fn(),
    queryPage: vi.fn(),
    queryGuarded: vi.fn(),
    updatePayload: vi.fn(),
    updatePayloadGuarded: vi.fn(),
    get: vi.fn(),
    remove: vi.fn(),
    removeAll: vi.fn(),
    list: vi.fn(),
    initializeCollection: vi.fn(),
    getCollectionStats: vi.fn(),
  };
});

describe('Vector Tool Definitions', () => {
  it('should have all required vector tools', () => {
    const toolNames = TOOLS.map((t) => t.name);

    expect(toolNames).toContain('vector_search');
    expect(toolNames).toContain('vector_search_keywords');
    expect(toolNames).toContain('vector_store');
    expect(toolNames).toContain('vector_query');
    expect(toolNames).toContain('vector_get');
    expect(toolNames).toContain('vector_delete');
    expect(toolNames).toContain('vector_delete_all');
    expect(toolNames).toContain('vector_list');
    expect(toolNames).toContain('collection_initialize');
    expect(toolNames).toContain('collection_stats');
  });

  it('should have matching handlers for all vector tools', () => {
    const vectorToolNames = [
      'vector_search',
      'vector_search_keywords',
      'vector_store',
      'vector_query',
      'vector_get',
      'vector_delete',
      'vector_delete_all',
      'vector_list',
      'collection_initialize',
      'collection_stats',
    ];

    for (const toolName of vectorToolNames) {
      expect(TOOL_HANDLERS[toolName]).toBeDefined();
      expect(typeof TOOL_HANDLERS[toolName]).toBe('function');
    }
  });

  describe('Tool definition structure', () => {
    const vectorToolNames = [
      'vector_search',
      'vector_search_keywords',
      'vector_store',
      'vector_query',
      'vector_get',
      'vector_delete',
      'vector_delete_all',
      'vector_list',
      'collection_initialize',
      'collection_stats',
    ];

    for (const toolName of vectorToolNames) {
      describe(toolName, () => {
        it('should have correct type', () => {
          const tool = TOOLS.find((t) => t.name === toolName);
          expect(tool?.type).toBe('agentic');
        });

        it('should have a description', () => {
          const tool = TOOLS.find((t) => t.name === toolName);
          expect(tool?.description).toBeTruthy();
          expect(typeof tool?.description).toBe('string');
        });

        it('should have valid inputSchema', () => {
          const tool = TOOLS.find((t) => t.name === toolName);
          expect(tool?.inputSchema).toBeDefined();
          expect(tool?.inputSchema.type).toBe('object');
          expect(tool?.inputSchema.properties).toBeDefined();
        });

        it('should have required array', () => {
          const tool = TOOLS.find((t) => t.name === toolName);
          expect(Array.isArray(tool?.inputSchema.required)).toBe(true);
        });
      });
    }
  });
});

describe('Vector Tool Handlers', () => {
  const mockSearch = vi.mocked(operations.search);
  const mockSearchByKeywords = vi.mocked(operations.searchByKeywords);
  const mockStore = vi.mocked(operations.store);
  const mockQuery = vi.mocked(operations.query);
  const mockQueryPage = vi.mocked(operations.queryPage);
  const mockGet = vi.mocked(operations.get);
  const mockRemove = vi.mocked(operations.remove);
  const mockRemoveAll = vi.mocked(operations.removeAll);
  const mockList = vi.mocked(operations.list);
  const mockInitializeCollection = vi.mocked(operations.initializeCollection);
  const mockGetCollectionStats = vi.mocked(operations.getCollectionStats);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('vector_search', () => {
    it('should require collection parameter', async () => {
      const handler = TOOL_HANDLERS['vector_search'];
      const result = await handler({ embedding: [0.1, 0.2, 0.3] });

      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('collection'),
      });
    });

    it('should require embedding parameter', async () => {
      const handler = TOOL_HANDLERS['vector_search'];
      const result = await handler({ collection: 'test' });

      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('embedding'),
      });
    });

    it('should call search with correct parameters', async () => {
      mockSearch.mockResolvedValue([
        { id: 'doc-1', score: 0.95, payload: { text: 'test' } },
      ]);

      const handler = TOOL_HANDLERS['vector_search'];
      const result = await handler({
        collection: 'capabilities',
        embedding: [0.1, 0.2, 0.3],
        limit: 5,
        scoreThreshold: 0.7,
      });

      expect(mockSearch).toHaveBeenCalledWith('capabilities', [0.1, 0.2, 0.3], {
        limit: 5,
        filter: undefined,
        scoreThreshold: 0.7,
      });
      expect(result).toMatchObject({
        success: true,
        data: expect.arrayContaining([
          expect.objectContaining({ id: 'doc-1', score: 0.95 }),
        ]),
      });
    });

    it('should use default values when optional params not provided', async () => {
      mockSearch.mockResolvedValue([]);

      const handler = TOOL_HANDLERS['vector_search'];
      await handler({
        collection: 'capabilities',
        embedding: [0.1, 0.2, 0.3],
      });

      expect(mockSearch).toHaveBeenCalledWith('capabilities', [0.1, 0.2, 0.3], {
        limit: 10,
        filter: undefined,
        scoreThreshold: 0.5,
      });
    });

    it('should handle errors', async () => {
      mockSearch.mockRejectedValue(new Error('Connection failed'));

      const handler = TOOL_HANDLERS['vector_search'];
      const result = await handler({
        collection: 'capabilities',
        embedding: [0.1, 0.2, 0.3],
      });

      expect(result).toMatchObject({
        success: false,
        error: 'Connection failed',
      });
    });
  });

  describe('vector_search_keywords', () => {
    it('should require collection parameter', async () => {
      const handler = TOOL_HANDLERS['vector_search_keywords'];
      const result = await handler({ keywords: ['test'] });

      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('collection'),
      });
    });

    it('should require keywords parameter', async () => {
      const handler = TOOL_HANDLERS['vector_search_keywords'];
      const result = await handler({ collection: 'test' });

      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('keywords'),
      });
    });

    it('should call searchByKeywords with correct parameters', async () => {
      mockSearchByKeywords.mockResolvedValue([
        { id: 'doc-1', score: 0.9, payload: { text: 'test' } },
      ]);

      const handler = TOOL_HANDLERS['vector_search_keywords'];
      const result = await handler({
        collection: 'capabilities',
        keywords: ['postgres', 'database'],
        limit: 5,
      });

      expect(mockSearchByKeywords).toHaveBeenCalledWith('capabilities', ['postgres', 'database'], {
        limit: 5,
        filter: undefined,
      });
      expect(result).toMatchObject({
        success: true,
        data: expect.arrayContaining([
          expect.objectContaining({ id: 'doc-1', score: 0.9 }),
        ]),
      });
    });

    it('should use default values when optional params not provided', async () => {
      mockSearchByKeywords.mockResolvedValue([]);

      const handler = TOOL_HANDLERS['vector_search_keywords'];
      await handler({
        collection: 'capabilities',
        keywords: ['test'],
      });

      expect(mockSearchByKeywords).toHaveBeenCalledWith('capabilities', ['test'], {
        limit: 10,
        filter: undefined,
      });
    });

    it('should pass filter when provided', async () => {
      mockSearchByKeywords.mockResolvedValue([]);

      const handler = TOOL_HANDLERS['vector_search_keywords'];
      await handler({
        collection: 'capabilities',
        keywords: ['test'],
        filter: { must: [{ key: 'type', match: { value: 'db' } }] },
      });

      expect(mockSearchByKeywords).toHaveBeenCalledWith('capabilities', ['test'], {
        limit: 10,
        filter: { must: [{ key: 'type', match: { value: 'db' } }] },
      });
    });

    it('should handle errors', async () => {
      mockSearchByKeywords.mockRejectedValue(new Error('Search failed'));

      const handler = TOOL_HANDLERS['vector_search_keywords'];
      const result = await handler({
        collection: 'capabilities',
        keywords: ['test'],
      });

      expect(result).toMatchObject({
        success: false,
        error: 'Search failed',
      });
    });
  });

  describe('vector_store', () => {
    it('should require all parameters', async () => {
      const handler = TOOL_HANDLERS['vector_store'];

      const result1 = await handler({});
      expect(result1).toMatchObject({ success: false, error: expect.stringContaining('collection') });

      const result2 = await handler({ collection: 'test' });
      expect(result2).toMatchObject({ success: false, error: expect.stringContaining('id') });

      const result3 = await handler({ collection: 'test', id: 'doc-1' });
      expect(result3).toMatchObject({ success: false, error: expect.stringContaining('embedding') });

      const result4 = await handler({ collection: 'test', id: 'doc-1', embedding: [0.1] });
      expect(result4).toMatchObject({ success: false, error: expect.stringContaining('payload') });
    });

    it('should call store with correct parameters', async () => {
      mockStore.mockResolvedValue(undefined);

      const handler = TOOL_HANDLERS['vector_store'];
      const result = await handler({
        collection: 'capabilities',
        id: 'doc-1',
        embedding: [0.1, 0.2, 0.3],
        payload: { text: 'test document' },
      });

      expect(mockStore).toHaveBeenCalledWith('capabilities', 'doc-1', [0.1, 0.2, 0.3], {
        text: 'test document',
      });
      expect(result).toMatchObject({
        success: true,
        data: { id: 'doc-1' },
      });
    });

    it('should handle errors', async () => {
      mockStore.mockRejectedValue(new Error('Storage failed'));

      const handler = TOOL_HANDLERS['vector_store'];
      const result = await handler({
        collection: 'capabilities',
        id: 'doc-1',
        embedding: [0.1, 0.2, 0.3],
        payload: { text: 'test' },
      });

      expect(result).toMatchObject({
        success: false,
        error: 'Storage failed',
      });
    });

    describe('ifAbsent (insert-if-absent, GitHub issue #246)', () => {
      const mockStoreIfAbsent = vi.mocked(operations.storeIfAbsent);
      const args = {
        collection: 'knowledge-base',
        id: 'chunk-1',
        embedding: [0.1, 0.2, 0.3],
        payload: { content: 'hello' },
      };

      it('declares ifAbsent as an optional boolean input', () => {
        const definition = TOOLS.find((tool) => tool.name === 'vector_store')!;
        const schema = definition.inputSchema as {
          properties: Record<string, { type: string; description: string }>;
          required: string[];
        };

        expect(schema.properties.ifAbsent).toMatchObject({ type: 'boolean' });
        expect(schema.properties.ifAbsent.description).toEqual(expect.stringContaining('created'));
        expect(schema.required).not.toContain('ifAbsent');
      });

      it('with ifAbsent: true stores through storeIfAbsent and reports created: true', async () => {
        mockStoreIfAbsent.mockResolvedValue(true);

        const result = await TOOL_HANDLERS['vector_store']({ ...args, ifAbsent: true });

        expect(mockStoreIfAbsent).toHaveBeenCalledWith('knowledge-base', 'chunk-1', [0.1, 0.2, 0.3], {
          content: 'hello',
        });
        expect(mockStore).not.toHaveBeenCalled();
        expect(result).toMatchObject({ success: true, data: { id: 'chunk-1', created: true } });
      });

      it('with ifAbsent: true reports created: false, still as a success, when the point already exists', async () => {
        mockStoreIfAbsent.mockResolvedValue(false);

        const result = await TOOL_HANDLERS['vector_store']({ ...args, ifAbsent: true });

        expect(result).toMatchObject({
          success: true,
          data: { id: 'chunk-1', created: false },
          message: expect.stringContaining('already exists'),
        });
        expect(mockStore).not.toHaveBeenCalled();
      });

      it('without ifAbsent it upserts as before and the result has no created field', async () => {
        mockStore.mockResolvedValue(undefined);

        const result = await TOOL_HANDLERS['vector_store'](args);

        expect(mockStore).toHaveBeenCalledTimes(1);
        expect(mockStoreIfAbsent).not.toHaveBeenCalled();
        expect(result).toMatchObject({ success: true });
        expect((result as { data: Record<string, unknown> }).data).toEqual({ id: 'chunk-1' });
      });

      it('with ifAbsent: false it upserts as before and the result has no created field', async () => {
        mockStore.mockResolvedValue(undefined);

        const result = await TOOL_HANDLERS['vector_store']({ ...args, ifAbsent: false });

        expect(mockStore).toHaveBeenCalledTimes(1);
        expect(mockStoreIfAbsent).not.toHaveBeenCalled();
        expect((result as { data: Record<string, unknown> }).data).toEqual({ id: 'chunk-1' });
      });

      it('rejects an ifAbsent that is not a boolean instead of silently writing unguarded', async () => {
        const result = await TOOL_HANDLERS['vector_store']({ ...args, ifAbsent: 'true' });

        expect(result).toMatchObject({ success: false, error: expect.stringContaining('ifAbsent') });
        expect(mockStore).not.toHaveBeenCalled();
        expect(mockStoreIfAbsent).not.toHaveBeenCalled();
      });

      it('returns a tool error when the check or the write fails', async () => {
        mockStoreIfAbsent.mockRejectedValue(new Error('qdrant unavailable'));

        const result = await TOOL_HANDLERS['vector_store']({ ...args, ifAbsent: true });

        expect(result).toMatchObject({ success: false, error: 'qdrant unavailable' });
      });
    });
  });

  describe('vector_query', () => {
    it('should require collection and filter parameters', async () => {
      const handler = TOOL_HANDLERS['vector_query'];

      const result1 = await handler({});
      expect(result1).toMatchObject({ success: false, error: expect.stringContaining('collection') });

      const result2 = await handler({ collection: 'test' });
      expect(result2).toMatchObject({ success: false, error: expect.stringContaining('filter') });
    });

    it('should call query with correct parameters', async () => {
      mockQuery.mockResolvedValue([{ id: 'doc-1', payload: { type: 'capability' } }]);

      const handler = TOOL_HANDLERS['vector_query'];
      const result = await handler({
        collection: 'capabilities',
        filter: { must: [{ key: 'type', match: { value: 'capability' } }] },
        limit: 50,
      });

      expect(mockQuery).toHaveBeenCalledWith(
        'capabilities',
        { must: [{ key: 'type', match: { value: 'capability' } }] },
        { limit: 50 }
      );
      expect(result).toMatchObject({
        success: true,
        data: expect.arrayContaining([expect.objectContaining({ id: 'doc-1' })]),
      });
    });

    it('should use default limit', async () => {
      mockQuery.mockResolvedValue([]);

      const handler = TOOL_HANDLERS['vector_query'];
      await handler({
        collection: 'capabilities',
        filter: { must: [] },
      });

      expect(mockQuery).toHaveBeenCalledWith('capabilities', { must: [] }, { limit: 100 });
    });

    // GitHub issue #266, OpenSpec change page-the-cutover-reconciler-scan (design D1, D2): an
    // optional `offset` continues a paged read with Qdrant's scroll cursor. Only a request that
    // carries `offset` gets `nextOffset`, beside the same bare `data` array.
    describe('paging with offset (issue #266)', () => {
      const filter = { must_not: [{ key: 'lifecycleState', match: { value: 'retired' } }] };
      const points = [
        { id: '0b5c8f2e-1c1a-5b8e-9a51-1d2f3e4a5b6c', payload: { uri: 'a.md' } },
        { id: '1e7d9a3b-2d2b-5c9f-8b62-2e3f4a5b6c7d', payload: { uri: 'b.md' } },
      ];
      const NEXT = '6d13c0cf-e7a6-4be8-8afc-3fa1c7cb1f4d';

      it('declares offset in the schema and leaves the required inputs as they were', () => {
        const tool = TOOLS.find((t) => t.name === 'vector_query');
        expect(tool?.inputSchema.properties).toHaveProperty('offset');
        expect((tool?.inputSchema.properties as Record<string, { type?: unknown }>).offset.type).toEqual(['string', 'integer', 'null']);
        expect(tool?.inputSchema.required).toEqual(['collection', 'filter']);
      });

      it('a request without offset reads through query exactly as before and gets no nextOffset', async () => {
        mockQuery.mockResolvedValue(points);

        const result = await TOOL_HANDLERS['vector_query']({ collection: 'knowledge-base', filter, limit: 2 });

        expect(mockQuery).toHaveBeenCalledWith('knowledge-base', filter, { limit: 2 });
        expect(mockQueryPage).not.toHaveBeenCalled();
        expect(result).toEqual({ success: true, data: points, message: "Found 2 documents matching filter in 'knowledge-base'" });
        expect(result).not.toHaveProperty('nextOffset');
      });

      it('offset: null reads the first page and returns the same bare data array plus the cursor of the next page', async () => {
        mockQueryPage.mockResolvedValue({ points, nextOffset: NEXT });

        const result = await TOOL_HANDLERS['vector_query']({ collection: 'knowledge-base', filter, limit: 2, offset: null });

        expect(mockQueryPage).toHaveBeenCalledWith('knowledge-base', filter, { limit: 2, offset: null });
        expect(mockQuery).not.toHaveBeenCalled();
        expect(result).toEqual({
          success: true,
          data: points,
          message: "Found 2 documents matching filter in 'knowledge-base'",
          nextOffset: NEXT,
        });
        expect(Array.isArray((result as { data: unknown }).data)).toBe(true);
      });

      it('a cursor continues the read from that point, and the last page answers nextOffset: null', async () => {
        mockQueryPage.mockResolvedValue({ points: points.slice(1), nextOffset: null });

        const result = await TOOL_HANDLERS['vector_query']({ collection: 'knowledge-base', filter, limit: 2, offset: NEXT });

        expect(mockQueryPage).toHaveBeenCalledWith('knowledge-base', filter, { limit: 2, offset: NEXT });
        expect(result).toMatchObject({ success: true, data: points.slice(1), nextOffset: null });
        expect(result).toHaveProperty('nextOffset', null);
      });

      it('accepts an unsigned integer point id as the cursor', async () => {
        mockQueryPage.mockResolvedValue({ points: [], nextOffset: null });

        const result = await TOOL_HANDLERS['vector_query']({ collection: 'numbers', filter, offset: 42 });

        expect(mockQueryPage).toHaveBeenCalledWith('numbers', filter, { limit: 100, offset: 42 });
        expect(result).toMatchObject({ success: true, data: [], nextOffset: null });
      });

      for (const [label, offset] of [
        ['a boolean', true],
        ['an object', { id: 'x' }],
        ['a negative number', -1],
        ['a fraction', 1.5],
        ['an empty string', ''],
        ['not a number', Number.NaN],
      ] as Array<[string, unknown]>) {
        it(`answers ${label} as offset with a tool error that names offset, and reads nothing`, async () => {
          const result = await TOOL_HANDLERS['vector_query']({ collection: 'knowledge-base', filter, offset });

          expect(result).toMatchObject({ success: false, error: expect.stringContaining('offset') });
          expect(mockQueryPage).not.toHaveBeenCalled();
          expect(mockQuery).not.toHaveBeenCalled();
        });
      }

      it('a paged read that fails (Qdrant rejects the id, or is down) is a tool error with its message', async () => {
        mockQueryPage.mockRejectedValue(new Error('Bad Request: value 1.5 is not a valid point ID'));

        const result = await TOOL_HANDLERS['vector_query']({ collection: 'knowledge-base', filter, offset: NEXT });

        expect(result).toMatchObject({ success: false, error: 'Bad Request: value 1.5 is not a valid point ID' });
        expect(result).not.toHaveProperty('nextOffset');
      });
    });
  });

  describe('vector_get', () => {
    it('should require collection and id parameters', async () => {
      const handler = TOOL_HANDLERS['vector_get'];

      const result1 = await handler({});
      expect(result1).toMatchObject({ success: false, error: expect.stringContaining('collection') });

      const result2 = await handler({ collection: 'test' });
      expect(result2).toMatchObject({ success: false, error: expect.stringContaining('id') });
    });

    it('should call get with correct parameters', async () => {
      mockGet.mockResolvedValue({
        id: 'doc-1',
        payload: { text: 'test' },
        vector: [0.1, 0.2, 0.3],
      });

      const handler = TOOL_HANDLERS['vector_get'];
      const result = await handler({
        collection: 'capabilities',
        id: 'doc-1',
      });

      expect(mockGet).toHaveBeenCalledWith('capabilities', 'doc-1');
      expect(result).toMatchObject({
        success: true,
        data: expect.objectContaining({ id: 'doc-1' }),
      });
    });

    it('should handle document not found', async () => {
      mockGet.mockResolvedValue(null);

      const handler = TOOL_HANDLERS['vector_get'];
      const result = await handler({
        collection: 'capabilities',
        id: 'nonexistent',
      });

      expect(result).toMatchObject({
        success: true,
        data: null,
        message: expect.stringContaining('not found'),
      });
    });
  });

  describe('vector_delete', () => {
    it('should require collection and id parameters', async () => {
      const handler = TOOL_HANDLERS['vector_delete'];

      const result1 = await handler({});
      expect(result1).toMatchObject({ success: false, error: expect.stringContaining('collection') });

      const result2 = await handler({ collection: 'test' });
      expect(result2).toMatchObject({ success: false, error: expect.stringContaining('id') });
    });

    it('should call remove with correct parameters', async () => {
      mockRemove.mockResolvedValue(undefined);

      const handler = TOOL_HANDLERS['vector_delete'];
      const result = await handler({
        collection: 'capabilities',
        id: 'doc-1',
      });

      expect(mockRemove).toHaveBeenCalledWith('capabilities', 'doc-1');
      expect(result).toMatchObject({
        success: true,
        data: { id: 'doc-1' },
      });
    });

    it('should handle errors', async () => {
      mockRemove.mockRejectedValue(new Error('Delete failed'));

      const handler = TOOL_HANDLERS['vector_delete'];
      const result = await handler({
        collection: 'capabilities',
        id: 'doc-1',
      });

      expect(result).toMatchObject({
        success: false,
        error: 'Delete failed',
      });
    });
  });

  describe('vector_delete_all', () => {
    it('should require collection parameter', async () => {
      const handler = TOOL_HANDLERS['vector_delete_all'];
      const result = await handler({});

      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('collection'),
      });
    });

    it('should call removeAll with correct parameters', async () => {
      mockRemoveAll.mockResolvedValue(undefined);

      const handler = TOOL_HANDLERS['vector_delete_all'];
      const result = await handler({
        collection: 'capabilities',
      });

      expect(mockRemoveAll).toHaveBeenCalledWith('capabilities');
      expect(result).toMatchObject({
        success: true,
        data: { collection: 'capabilities' },
      });
    });

    it('should handle errors', async () => {
      mockRemoveAll.mockRejectedValue(new Error('Delete all failed'));

      const handler = TOOL_HANDLERS['vector_delete_all'];
      const result = await handler({
        collection: 'capabilities',
      });

      expect(result).toMatchObject({
        success: false,
        error: 'Delete all failed',
      });
    });
  });

  describe('vector_list', () => {
    it('should require collection parameter', async () => {
      const handler = TOOL_HANDLERS['vector_list'];
      const result = await handler({});

      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('collection'),
      });
    });

    it('should call list with correct parameters', async () => {
      mockList.mockResolvedValue([
        { id: 'doc-1', payload: { text: 'test 1' } },
        { id: 'doc-2', payload: { text: 'test 2' } },
      ]);

      const handler = TOOL_HANDLERS['vector_list'];
      const result = await handler({
        collection: 'capabilities',
        limit: 100,
      });

      expect(mockList).toHaveBeenCalledWith('capabilities', { limit: 100, filter: undefined });
      expect(result).toMatchObject({
        success: true,
        data: expect.arrayContaining([
          expect.objectContaining({ id: 'doc-1' }),
          expect.objectContaining({ id: 'doc-2' }),
        ]),
      });
    });

    it('should use default limit', async () => {
      mockList.mockResolvedValue([]);

      const handler = TOOL_HANDLERS['vector_list'];
      await handler({ collection: 'capabilities' });

      expect(mockList).toHaveBeenCalledWith('capabilities', { limit: 10000, filter: undefined });
    });

    it('should pass filter when provided', async () => {
      mockList.mockResolvedValue([]);

      const handler = TOOL_HANDLERS['vector_list'];
      await handler({
        collection: 'capabilities',
        filter: { must: [{ key: 'type', match: { value: 'database' } }] },
      });

      expect(mockList).toHaveBeenCalledWith('capabilities', {
        limit: 10000,
        filter: { must: [{ key: 'type', match: { value: 'database' } }] },
      });
    });
  });

  describe('collection_initialize', () => {
    it('should require collection and vectorSize parameters', async () => {
      const handler = TOOL_HANDLERS['collection_initialize'];

      const result1 = await handler({});
      expect(result1).toMatchObject({ success: false, error: expect.stringContaining('collection') });

      const result2 = await handler({ collection: 'test' });
      expect(result2).toMatchObject({ success: false, error: expect.stringContaining('vectorSize') });
    });

    it('should call initializeCollection with correct parameters', async () => {
      mockInitializeCollection.mockResolvedValue(undefined);

      const handler = TOOL_HANDLERS['collection_initialize'];
      const result = await handler({
        collection: 'capabilities',
        vectorSize: 1536,
        createTextIndex: false,
      });

      expect(mockInitializeCollection).toHaveBeenCalledWith('capabilities', {
        vectorSize: 1536,
        createTextIndex: false,
      });
      expect(result).toMatchObject({
        success: true,
        data: { collection: 'capabilities', vectorSize: 1536, createTextIndex: false },
      });
    });

    it('should use default createTextIndex', async () => {
      mockInitializeCollection.mockResolvedValue(undefined);

      const handler = TOOL_HANDLERS['collection_initialize'];
      await handler({
        collection: 'capabilities',
        vectorSize: 1536,
      });

      expect(mockInitializeCollection).toHaveBeenCalledWith('capabilities', {
        vectorSize: 1536,
        createTextIndex: true,
      });
    });
  });

  describe('collection_stats', () => {
    it('should require collection parameter', async () => {
      const handler = TOOL_HANDLERS['collection_stats'];
      const result = await handler({});

      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('collection'),
      });
    });

    it('should call getCollectionStats with correct parameters', async () => {
      // getCollectionStats always reports the Qdrant URL (PRD #359), and the server's version tool reads
      // data.url from collection_stats, so the stand-in carries it too (#372).
      mockGetCollectionStats.mockResolvedValue({
        pointsCount: 1000,
        vectorSize: 1536,
        status: 'green',
        exists: true,
        url: 'http://qdrant:6333',
      });

      const handler = TOOL_HANDLERS['collection_stats'];
      const result = await handler({ collection: 'capabilities' });

      expect(mockGetCollectionStats).toHaveBeenCalledWith('capabilities');
      expect(result).toMatchObject({
        success: true,
        data: {
          pointsCount: 1000,
          vectorSize: 1536,
          status: 'green',
          exists: true,
          url: 'http://qdrant:6333',
        },
      });
    });

    it('should handle non-existent collection', async () => {
      mockGetCollectionStats.mockResolvedValue({
        pointsCount: 0,
        vectorSize: 0,
        status: 'not_found',
        exists: false,
        url: 'http://qdrant:6333',
      });

      const handler = TOOL_HANDLERS['collection_stats'];
      const result = await handler({ collection: 'nonexistent' });

      expect(result).toMatchObject({
        success: true,
        data: { exists: false, url: 'http://qdrant:6333' },
        message: expect.stringContaining('does not exist'),
      });
    });
  });
});

// GitHub issue #263, OpenSpec change make-kb-lifecycle-flips-conditional (design D2, delta spec
// vector-write-guard): an optional `guard` on vector_query (a key: the result then carries
// `guardToken`) and on vector_store ({ key, token }: the point is stored only while the token is
// current, and the result says whether it was). Without `guard` both tools are unchanged.
describe('write guard (issue #263)', () => {
  const mockStore = vi.mocked(operations.store);
  const mockStoreIfAbsent = vi.mocked(operations.storeIfAbsent);
  const mockStoreGuarded = vi.mocked(operations.storeGuarded);
  const mockQuery = vi.mocked(operations.query);
  const mockQueryPage = vi.mocked(operations.queryPage);
  const mockQueryGuarded = vi.mocked(operations.queryGuarded);

  const filter = { must: [{ key: 'uri', match: { value: 'doc.md' } }] };
  const points = [{ id: 'c1', payload: { uri: 'doc.md', lifecycleState: 'active' } }];
  const storeArgs = {
    collection: 'knowledge-base',
    id: 'c1',
    embedding: [0.1, 0.2],
    payload: { uri: 'doc.md', lifecycleState: 'retired' },
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('vector_query', () => {
    it('declares guard as an optional string input and leaves the required inputs as they were', () => {
      const tool = TOOLS.find((t) => t.name === 'vector_query')!;
      const properties = tool.inputSchema.properties as Record<string, { type?: unknown; description?: string }>;

      expect(properties.guard).toMatchObject({ type: 'string' });
      expect(properties.guard.description).toEqual(expect.stringContaining('guardToken'));
      expect(tool.inputSchema.required).toEqual(['collection', 'filter']);
    });

    it('without guard reads through query exactly as before and the result has no guardToken', async () => {
      mockQuery.mockResolvedValue(points);

      const result = await TOOL_HANDLERS['vector_query']({ collection: 'knowledge-base', filter, limit: 5 });

      expect(mockQuery).toHaveBeenCalledWith('knowledge-base', filter, { limit: 5 });
      expect(mockQueryGuarded).not.toHaveBeenCalled();
      expect(result).toEqual({ success: true, data: points, message: "Found 1 documents matching filter in 'knowledge-base'" });
    });

    it('with guard reads through queryGuarded and returns the same bare data array plus guardToken', async () => {
      mockQueryGuarded.mockResolvedValue({ points, token: 'tok-1' });

      const result = await TOOL_HANDLERS['vector_query']({ collection: 'knowledge-base', filter, limit: 5, guard: 'doc.md' });

      expect(mockQueryGuarded).toHaveBeenCalledWith('knowledge-base', filter, { limit: 5 }, 'doc.md');
      expect(mockQuery).not.toHaveBeenCalled();
      expect(result).toEqual({
        success: true,
        data: points,
        message: "Found 1 documents matching filter in 'knowledge-base'",
        guardToken: 'tok-1',
      });
    });

    for (const [label, guard] of [
      ['an empty string', ''],
      ['a number', 7],
      ['null', null],
      ['an object', { key: 'doc.md' }],
      ['a boolean', true],
    ] as Array<[string, unknown]>) {
      it(`answers ${label} as guard with a tool error that names guard, and reads nothing`, async () => {
        const result = await TOOL_HANDLERS['vector_query']({ collection: 'knowledge-base', filter, guard });

        expect(result).toMatchObject({ success: false, error: expect.stringContaining('guard') });
        expect(mockQuery).not.toHaveBeenCalled();
        expect(mockQueryGuarded).not.toHaveBeenCalled();
      });
    }

    it('refuses guard together with offset (a guarded read is one page), and reads nothing', async () => {
      const result = await TOOL_HANDLERS['vector_query']({ collection: 'knowledge-base', filter, guard: 'doc.md', offset: null });

      expect(result).toMatchObject({ success: false, error: expect.stringContaining('guard') });
      expect(mockQueryPage).not.toHaveBeenCalled();
      expect(mockQueryGuarded).not.toHaveBeenCalled();
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('a guarded read that fails is a tool error with its message and no guardToken', async () => {
      mockQueryGuarded.mockRejectedValue(new Error('qdrant unavailable'));

      const result = await TOOL_HANDLERS['vector_query']({ collection: 'knowledge-base', filter, guard: 'doc.md' });

      expect(result).toMatchObject({ success: false, error: 'qdrant unavailable' });
      expect(result).not.toHaveProperty('guardToken');
    });
  });

  describe('vector_store', () => {
    it('declares guard as an optional object input with key and token', () => {
      const tool = TOOLS.find((t) => t.name === 'vector_store')!;
      const properties = tool.inputSchema.properties as Record<
        string,
        { type?: unknown; description?: string; properties?: Record<string, unknown>; required?: string[] }
      >;

      expect(properties.guard).toMatchObject({ type: 'object', required: ['key', 'token'] });
      expect(Object.keys(properties.guard.properties ?? {})).toEqual(['key', 'token']);
      expect(properties.guard.description).toEqual(expect.stringContaining('stored'));
      expect(tool.inputSchema.required).toEqual(['collection', 'id', 'embedding', 'payload']);
    });

    it('without guard upserts through store exactly as before and the result has no stored field', async () => {
      mockStore.mockResolvedValue(undefined);

      const result = await TOOL_HANDLERS['vector_store'](storeArgs);

      expect(mockStore).toHaveBeenCalledWith('knowledge-base', 'c1', [0.1, 0.2], storeArgs.payload);
      expect(mockStoreGuarded).not.toHaveBeenCalled();
      expect(result).toEqual({ success: true, data: { id: 'c1' }, message: "Stored document 'c1' in 'knowledge-base'" });
    });

    it('with a current token stores through storeGuarded and answers stored: true with the next guardToken', async () => {
      mockStoreGuarded.mockResolvedValue({ stored: true, token: 'tok-2' });

      const result = await TOOL_HANDLERS['vector_store']({ ...storeArgs, guard: { key: 'doc.md', token: 'tok-1' } });

      expect(mockStoreGuarded).toHaveBeenCalledWith('knowledge-base', 'c1', [0.1, 0.2], storeArgs.payload, {
        key: 'doc.md',
        token: 'tok-1',
      });
      expect(mockStore).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: true, data: { id: 'c1', stored: true, guardToken: 'tok-2' } });
    });

    it('with a stale token answers stored: false, as a success, with no guardToken', async () => {
      mockStoreGuarded.mockResolvedValue({ stored: false });

      const result = await TOOL_HANDLERS['vector_store']({ ...storeArgs, guard: { key: 'doc.md', token: 'old' } });

      expect(result).toMatchObject({ success: true, message: expect.stringContaining('nothing was stored') });
      expect((result as { data: Record<string, unknown> }).data).toEqual({ id: 'c1', stored: false });
      expect(mockStore).not.toHaveBeenCalled();
    });

    for (const [label, guard] of [
      ['a string', 'doc.md'],
      ['a number', 1],
      ['null', null],
      ['an array', ['doc.md', 'tok']],
      ['an object without token', { key: 'doc.md' }],
      ['an object without key', { token: 'tok' }],
      ['an empty key', { key: '', token: 'tok' }],
      ['an empty token', { key: 'doc.md', token: '' }],
      ['a token that is not a string', { key: 'doc.md', token: 3 }],
    ] as Array<[string, unknown]>) {
      it(`answers ${label} as guard with a tool error that names guard, and writes nothing`, async () => {
        const result = await TOOL_HANDLERS['vector_store']({ ...storeArgs, guard });

        expect(result).toMatchObject({ success: false, error: expect.stringContaining('guard') });
        expect(mockStore).not.toHaveBeenCalled();
        expect(mockStoreGuarded).not.toHaveBeenCalled();
        expect(mockStoreIfAbsent).not.toHaveBeenCalled();
      });
    }

    it('refuses guard together with ifAbsent: true, and writes nothing', async () => {
      const result = await TOOL_HANDLERS['vector_store']({
        ...storeArgs,
        ifAbsent: true,
        guard: { key: 'doc.md', token: 'tok-1' },
      });

      expect(result).toMatchObject({ success: false, error: expect.stringContaining('guard') });
      expect(mockStore).not.toHaveBeenCalled();
      expect(mockStoreGuarded).not.toHaveBeenCalled();
      expect(mockStoreIfAbsent).not.toHaveBeenCalled();
    });

    it('a guarded write that fails is a tool error with its message', async () => {
      mockStoreGuarded.mockRejectedValue(new Error('write timed out'));

      const result = await TOOL_HANDLERS['vector_store']({ ...storeArgs, guard: { key: 'doc.md', token: 'tok-1' } });

      expect(result).toMatchObject({ success: false, error: 'write timed out' });
    });
  });
});

describe('vector_update_payload (issue #278)', () => {
  const mockUpdatePayload = vi.mocked(operations.updatePayload);
  const mockUpdatePayloadGuarded = vi.mocked(operations.updatePayloadGuarded);
  const mockStore = vi.mocked(operations.store);
  const mockStoreGuarded = vi.mocked(operations.storeGuarded);

  const updateArgs = {
    collection: 'knowledge-base',
    id: 'c1',
    payload: { uri: 'doc.md', lifecycleState: 'retired' },
  };
  const nothingCalled = () => {
    expect(mockUpdatePayload).not.toHaveBeenCalled();
    expect(mockUpdatePayloadGuarded).not.toHaveBeenCalled();
    expect(mockStore).not.toHaveBeenCalled();
    expect(mockStoreGuarded).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('is a registered agentic tool whose schema requires collection, id and payload and declares an optional guard', () => {
    const tool = TOOLS.find((t) => t.name === 'vector_update_payload')!;
    expect(tool).toBeDefined();
    expect(tool.type).toBe('agentic');
    expect(typeof TOOL_HANDLERS['vector_update_payload']).toBe('function');
    const properties = tool.inputSchema.properties as Record<string, { type?: unknown; properties?: Record<string, unknown> }>;
    expect(Object.keys(properties).sort((a, b) => a.localeCompare(b))).toEqual(['collection', 'guard', 'id', 'payload']);
    expect(properties.payload.type).toBe('object');
    expect(properties.guard.type).toBe('object');
    expect(Object.keys(properties.guard.properties ?? {})).toEqual(['key', 'token']);
    expect(tool.inputSchema.required).toEqual(['collection', 'id', 'payload']);
    expect(tool.description).toEqual(expect.stringContaining('never creates'));
  });

  it('updates an existing point through updatePayload and answers updated: true', async () => {
    mockUpdatePayload.mockResolvedValue(true);

    const result = await TOOL_HANDLERS['vector_update_payload'](updateArgs);

    expect(mockUpdatePayload).toHaveBeenCalledWith('knowledge-base', 'c1', updateArgs.payload);
    expect(mockUpdatePayloadGuarded).not.toHaveBeenCalled();
    expect(mockStore).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: true, data: { id: 'c1', updated: true } });
    expect((result as { data: Record<string, unknown> }).data).toEqual({ id: 'c1', updated: true });
  });

  it('answers updated: false, as a success, when the point does not exist (nothing was written)', async () => {
    mockUpdatePayload.mockResolvedValue(false);

    const result = await TOOL_HANDLERS['vector_update_payload'](updateArgs);

    expect(result).toMatchObject({ success: true, message: expect.stringContaining('nothing was written') });
    expect((result as { data: Record<string, unknown> }).data).toEqual({ id: 'c1', updated: false });
  });

  it('with guard updates through updatePayloadGuarded and passes updated and the new guardToken through', async () => {
    mockUpdatePayloadGuarded.mockResolvedValue({ refused: false, updated: true, token: 'tok-2' });

    const result = await TOOL_HANDLERS['vector_update_payload']({ ...updateArgs, guard: { key: 'doc.md', token: 'tok-1' } });

    expect(mockUpdatePayloadGuarded).toHaveBeenCalledWith('knowledge-base', 'c1', updateArgs.payload, { key: 'doc.md', token: 'tok-1' });
    expect(mockUpdatePayload).not.toHaveBeenCalled();
    expect((result as { data: Record<string, unknown> }).data).toEqual({ id: 'c1', updated: true, guardToken: 'tok-2' });
  });

  it('with guard and a point that does not exist answers updated: false with the new guardToken', async () => {
    mockUpdatePayloadGuarded.mockResolvedValue({ refused: false, updated: false, token: 'tok-2' });

    const result = await TOOL_HANDLERS['vector_update_payload']({ ...updateArgs, guard: { key: 'doc.md', token: 'tok-1' } });

    expect(result).toMatchObject({ success: true });
    expect((result as { data: Record<string, unknown> }).data).toEqual({ id: 'c1', updated: false, guardToken: 'tok-2' });
  });

  it('with a stale token answers updated: false, refused: true, as a success, with no guardToken', async () => {
    mockUpdatePayloadGuarded.mockResolvedValue({ refused: true });

    const result = await TOOL_HANDLERS['vector_update_payload']({ ...updateArgs, guard: { key: 'doc.md', token: 'old' } });

    expect(result).toMatchObject({ success: true, message: expect.stringContaining('no longer current') });
    expect((result as { data: Record<string, unknown> }).data).toEqual({ id: 'c1', updated: false, refused: true });
  });

  for (const [label, payload] of [
    ['a string', 'retired'],
    ['an array', [{ lifecycleState: 'retired' }]],
    ['null', null],
    ['a number', 3],
  ] as Array<[string, unknown]>) {
    it(`answers ${label} as payload with a tool error that names payload, and calls nothing`, async () => {
      const result = await TOOL_HANDLERS['vector_update_payload']({ ...updateArgs, payload });

      expect(result).toMatchObject({ success: false, error: expect.stringContaining('payload') });
      nothingCalled();
    });
  }

  for (const [label, guard] of [
    ['a string', 'doc.md'],
    ['a number', 1],
    ['null', null],
    ['an array', ['doc.md', 'tok']],
    ['an object without token', { key: 'doc.md' }],
    ['an object without key', { token: 'tok' }],
    ['an empty key', { key: '', token: 'tok' }],
    ['an empty token', { key: 'doc.md', token: '' }],
  ] as Array<[string, unknown]>) {
    it(`answers ${label} as guard with a tool error that names guard, and calls nothing`, async () => {
      const result = await TOOL_HANDLERS['vector_update_payload']({ ...updateArgs, guard });

      expect(result).toMatchObject({ success: false, error: expect.stringContaining('guard') });
      nothingCalled();
    });
  }

  it('answers a missing id or collection with a tool error, and calls nothing', async () => {
    for (const args of [{ collection: 'knowledge-base', payload: {} }, { id: 'c1', payload: {} }]) {
      const result = await TOOL_HANDLERS['vector_update_payload'](args);
      expect(result).toMatchObject({ success: false });
    }
    nothingCalled();
  });

  it('a Qdrant failure is a tool error with its message, guarded or not', async () => {
    mockUpdatePayload.mockRejectedValue(new Error('qdrant unavailable'));
    mockUpdatePayloadGuarded.mockRejectedValue(new Error('write timed out'));

    expect(await TOOL_HANDLERS['vector_update_payload'](updateArgs)).toMatchObject({ success: false, error: 'qdrant unavailable' });
    expect(
      await TOOL_HANDLERS['vector_update_payload']({ ...updateArgs, guard: { key: 'doc.md', token: 'tok-1' } })
    ).toMatchObject({ success: false, error: 'write timed out' });
  });

  it('leaves vector_store as it was: its required inputs, and no update path', async () => {
    const store = TOOLS.find((t) => t.name === 'vector_store')!;
    expect(store.inputSchema.required).toEqual(['collection', 'id', 'embedding', 'payload']);
    expect(Object.keys(store.inputSchema.properties as Record<string, unknown>).sort((a, b) => a.localeCompare(b))).toEqual(['collection', 'embedding', 'guard', 'id', 'ifAbsent', 'payload']);
    mockStore.mockResolvedValue(undefined);

    await TOOL_HANDLERS['vector_store']({ collection: 'knowledge-base', id: 'c1', embedding: [0.1], payload: {} });

    expect(mockStore).toHaveBeenCalledTimes(1);
    expect(mockUpdatePayload).not.toHaveBeenCalled();
  });
});
