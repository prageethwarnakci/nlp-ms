/**
 * Unit Tests: Pattern Vector Service
 *
 * CR-009 coverage gap: src/core/pattern-vector-service.ts had no unit test
 * file.
 *
 * This is a thin BaseVectorService subclass, so the base class's own
 * behaviour is NOT re-asserted here (it is covered once in
 * base-vector-service.test.ts). What this file pins is only what the subclass
 * itself decides:
 *  - the collection it targets,
 *  - the search text it builds for the embedding,
 *  - the payload it writes (notably: triggers are lowercased on the way in,
 *    but not on the way out),
 *  - that its payloadToData placeholder id is replaced by the document id.
 *
 * Qdrant and the embedding provider are faked at their boundaries — no
 * running Qdrant, no network, no key.
 */

import { describe, test, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { PatternVectorService } from '../../../src/core/pattern-vector-service';
import type { OrganizationalPattern } from '../../../src/core/organizational-types';
import {
  pluginOk,
  pluginFail,
  useToolMap,
  clearPluginStub,
  createEmbeddingStub,
} from './_helpers/vector-plugin-stub';

function pattern(overrides: Partial<OrganizationalPattern> = {}): OrganizationalPattern {
  return {
    id: 'pattern-1',
    description: 'Use a managed database',
    triggers: ['Database', 'PostgreSQL'],
    suggestedResources: ['sqls.devopstoolkit.live'],
    rationale: 'Reduces operational burden',
    createdAt: '2026-07-01T00:00:00.000Z',
    createdBy: 'platform-team',
    ...overrides,
  };
}

describe('PatternVectorService', () => {
  let invokeToolOnPlugin: Mock;
  const { embeddingService } = createEmbeddingStub();

  beforeEach(() => {
    clearPluginStub();
    vi.clearAllMocks();
  });

  afterEach(() => {
    clearPluginStub();
    vi.restoreAllMocks();
  });

  describe('collection naming', () => {
    test('defaults to the "patterns" collection', async () => {
      invokeToolOnPlugin = useToolMap({ vector_delete: pluginOk(undefined) });

      await new PatternVectorService(undefined, embeddingService).deletePattern('p1');

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_delete', {
        collection: 'patterns',
        id: 'p1',
      });
    });

    test('honours an explicit collection name', async () => {
      invokeToolOnPlugin = useToolMap({ vector_delete: pluginOk(undefined) });

      await new PatternVectorService('patterns-v2', embeddingService).deletePattern('p1');

      expect(invokeToolOnPlugin.mock.calls[0][2]).toMatchObject({
        collection: 'patterns-v2',
      });
    });
  });

  describe('storePattern — search text and payload', () => {
    test('embeds description, triggers, suggested resources and rationale, all lowercased', async () => {
      useToolMap({ vector_store: pluginOk(undefined) });
      const stub = createEmbeddingStub();

      await new PatternVectorService('patterns', stub.embeddingService).storePattern(pattern());

      expect(stub.generateEmbedding).toHaveBeenCalledWith(
        'use a managed database database postgresql sqls.devopstoolkit.live reduces operational burden'
      );
    });

    test('uses the pattern id as the point id', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });

      await new PatternVectorService('patterns', embeddingService).storePattern(
        pattern({ id: 'pattern-42' })
      );

      expect(invokeToolOnPlugin.mock.calls[0][2]).toMatchObject({ id: 'pattern-42' });
    });

    test('lowercases triggers in the stored payload but leaves other fields verbatim', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });

      await new PatternVectorService('patterns', embeddingService).storePattern(pattern());

      expect(invokeToolOnPlugin.mock.calls[0][2].payload).toMatchObject({
        description: 'Use a managed database',
        triggers: ['database', 'postgresql'],
        suggestedResources: ['sqls.devopstoolkit.live'],
        rationale: 'Reduces operational burden',
        createdAt: '2026-07-01T00:00:00.000Z',
        createdBy: 'platform-team',
      });
    });

    test('does not persist the pattern id inside the payload — it is the point key only', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });

      await new PatternVectorService('patterns', embeddingService).storePattern(pattern());

      expect(invokeToolOnPlugin.mock.calls[0][2].payload).not.toHaveProperty('id');
    });
  });

  describe('getPattern — payloadToData', () => {
    test('reconstructs the pattern and takes its id from the document, not the payload', async () => {
      useToolMap({
        vector_get: pluginOk({
          id: 'doc-id-from-qdrant',
          payload: {
            description: 'Use a managed database',
            triggers: ['database'],
            suggestedResources: ['sqls.devopstoolkit.live'],
            rationale: 'Reduces operational burden',
            createdAt: '2026-07-01T00:00:00.000Z',
            createdBy: 'platform-team',
          },
        }),
      });

      const result = await new PatternVectorService('patterns', embeddingService).getPattern(
        'doc-id-from-qdrant'
      );

      expect(result).toEqual({
        id: 'doc-id-from-qdrant',
        description: 'Use a managed database',
        triggers: ['database'],
        suggestedResources: ['sqls.devopstoolkit.live'],
        rationale: 'Reduces operational burden',
        createdAt: '2026-07-01T00:00:00.000Z',
        createdBy: 'platform-team',
      });
    });

    test('returns null for an unknown pattern', async () => {
      useToolMap({ vector_get: pluginOk(null) });

      await expect(
        new PatternVectorService('patterns', embeddingService).getPattern('nope')
      ).resolves.toBeNull();
    });
  });

  describe('delegating public API', () => {
    test('searchPatterns forwards the query and options to the base search', async () => {
      const service = new PatternVectorService('patterns', embeddingService);
      const searchData = vi.spyOn(service, 'searchData').mockResolvedValue([]);

      await service.searchPatterns('database', { limit: 3 });

      expect(searchData).toHaveBeenCalledWith('database', { limit: 3 });
    });

    test('getAllPatterns lists the collection', async () => {
      invokeToolOnPlugin = useToolMap({ vector_list: pluginOk([]) });

      await new PatternVectorService('patterns', embeddingService).getAllPatterns();

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_list', {
        collection: 'patterns',
        limit: 10000,
      });
    });

    test('getPatternsCount reads collection_stats rather than counting a listing', async () => {
      invokeToolOnPlugin = useToolMap({ collection_stats: pluginOk({ pointsCount: 7 }) });

      await expect(
        new PatternVectorService('patterns', embeddingService).getPatternsCount()
      ).resolves.toBe(7);
      expect(invokeToolOnPlugin).toHaveBeenCalledTimes(1);
    });
  });

  describe('Negative Cases', () => {
    test('storePattern refuses to write when the embedding service is unavailable', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });
      const { embeddingService: unavailable } = createEmbeddingStub({ available: false });

      await expect(
        new PatternVectorService('patterns', unavailable).storePattern(pattern())
      ).rejects.toThrow('Embedding service not available');
      expect(invokeToolOnPlugin).not.toHaveBeenCalled();
    });

    test('deletePattern surfaces a plugin failure instead of reporting success', async () => {
      useToolMap({ vector_delete: pluginFail('collection missing') });

      await expect(
        new PatternVectorService('patterns', embeddingService).deletePattern('p1')
      ).rejects.toThrow('collection missing');
    });
  });
});
