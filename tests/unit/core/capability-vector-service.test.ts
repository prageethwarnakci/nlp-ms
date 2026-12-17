/**
 * Two things live in this file:
 *
 * 1. CR-006 (2026-07-28) regression coverage — the original contents, below.
 * 2. CR-009 subclass coverage — what CapabilityVectorService adds on top of
 *    BaseVectorService (payload shape, id derivation, kind/apiVersion lookup).
 *    Base-class behaviour is covered once in base-vector-service.test.ts and
 *    is deliberately not repeated here.
 *
 * Cross-agent review CR-006 (2026-07-28) regression coverage:
 * - searchCapabilities previously applied complexityFilter as an early
 *   return, making providerFilter unreachable whenever both were supplied.
 * - getCapabilitiesCount previously reimplemented counting via getAllData()
 *   (default limit 10000) instead of delegating to the base class's
 *   getDataCount() (collection_stats-backed).
 *
 * searchData/getAllData/getDataCount all go through the plugin system —
 * mocked at the prototype level here rather than standing up a real plugin,
 * since these two bugs are pure post-processing logic on top of whatever
 * the base class returns.
 */
import { describe, test, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { CapabilityVectorService } from '../../../src/core/capability-vector-service';
import { CapabilityInferenceEngine, type ResourceCapability } from '../../../src/core/capabilities';
import type { BaseSearchResult } from '../../../src/core/base-vector-service';
import type { InvokeResponse } from '../../../src/core/plugin-types';
import type { EmbeddingService } from '../../../src/core/embedding-service';
import {
  pluginOk,
  useToolMap as registerToolMap,
  clearPluginStub,
  createEmbeddingStub,
} from './_helpers/vector-plugin-stub';

function capability(overrides: Partial<ResourceCapability> = {}): ResourceCapability {
  return {
    resourceName: 'test.example.com',
    capabilities: ['database'],
    providers: ['aws'],
    abstractions: [],
    complexity: 'low',
    description: 'test',
    useCase: 'test',
    analyzedAt: '2026-07-28T00:00:00.000Z',
    confidence: 0.9,
    ...overrides,
  };
}

function result(data: ResourceCapability, score = 1): BaseSearchResult<ResourceCapability> {
  return { data, score, matchType: 'keyword' };
}

describe('CapabilityVectorService (CR-006)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('searchCapabilities — complexityFilter + providerFilter combined', () => {
    test('applies BOTH filters when both are supplied (previously providerFilter was unreachable)', async () => {
      const service = new CapabilityVectorService();
      const lowAws = capability({ complexity: 'low', providers: ['aws'] });
      const lowGcp = capability({ complexity: 'low', providers: ['gcp'] });
      const highAws = capability({ complexity: 'high', providers: ['aws'] });
      vi.spyOn(service, 'searchData').mockResolvedValue([result(lowAws), result(lowGcp), result(highAws)]);

      const results = await service.searchCapabilities('database', {
        complexityFilter: 'low',
        providerFilter: ['aws'],
      });

      expect(results).toHaveLength(1);
      expect(results[0].data).toBe(lowAws);
    });

    test('complexityFilter alone still works (regression guard)', async () => {
      const service = new CapabilityVectorService();
      const low = capability({ complexity: 'low' });
      const high = capability({ complexity: 'high' });
      vi.spyOn(service, 'searchData').mockResolvedValue([result(low), result(high)]);

      const results = await service.searchCapabilities('database', { complexityFilter: 'low' });

      expect(results).toEqual([result(low)]);
    });

    test('providerFilter alone still works (regression guard)', async () => {
      const service = new CapabilityVectorService();
      const aws = capability({ providers: ['aws'] });
      const gcp = capability({ providers: ['gcp'] });
      vi.spyOn(service, 'searchData').mockResolvedValue([result(aws), result(gcp)]);

      const results = await service.searchCapabilities('database', { providerFilter: ['aws'] });

      expect(results).toEqual([result(aws)]);
    });

    test('no filters returns everything unmodified', async () => {
      const service = new CapabilityVectorService();
      const items = [result(capability()), result(capability())];
      vi.spyOn(service, 'searchData').mockResolvedValue(items);

      const results = await service.searchCapabilities('database', {});

      expect(results).toEqual(items);
    });
  });

  describe('getCapabilitiesCount — delegates to getDataCount', () => {
    test('returns getDataCount()\'s value rather than getAllData().length', async () => {
      const service = new CapabilityVectorService();
      vi.spyOn(service, 'getDataCount').mockResolvedValue(12345);
      const getAllDataSpy = vi.spyOn(service, 'getAllData');

      const count = await service.getCapabilitiesCount();

      expect(count).toBe(12345);
      expect(getAllDataSpy).not.toHaveBeenCalled();
    });
  });
});

/**
 * CR-009: coverage for what this subclass adds on top of BaseVectorService.
 */
describe('CapabilityVectorService (CR-009 subclass behaviour)', () => {
  let invokeToolOnPlugin: Mock;

  function useToolMap(map: Record<string, InvokeResponse>): void {
    invokeToolOnPlugin = registerToolMap(map);
  }

  const { embeddingService } = createEmbeddingStub();

  function fullCapability(overrides: Partial<ResourceCapability> = {}): ResourceCapability {
    return {
      resourceName: 'sqls.devopstoolkit.live',
      apiVersion: 'devopstoolkit.live/v1beta1',
      version: 'v1beta1',
      group: 'devopstoolkit.live',
      capabilities: ['postgresql', 'database'],
      providers: ['aws', 'gcp'],
      abstractions: ['high-availability'],
      complexity: 'low',
      description: 'Managed SQL',
      useCase: 'Simple database deployment',
      confidence: 0.9,
      analyzedAt: '2026-07-28T00:00:00.000Z',
      ...overrides,
    };
  }

  beforeEach(() => {
    clearPluginStub();
    vi.clearAllMocks();
  });

  afterEach(() => {
    clearPluginStub();
    vi.restoreAllMocks();
  });

  describe('collection naming', () => {
    test('defaults to the "capabilities" collection', async () => {
      useToolMap({ vector_delete_all: pluginOk(undefined) });

      await new CapabilityVectorService(undefined, embeddingService).deleteAllCapabilities();

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_delete_all', {
        collection: 'capabilities',
      });
    });

    test('honours an explicit collection name', async () => {
      useToolMap({ vector_delete_all: pluginOk(undefined) });

      await new CapabilityVectorService('caps-v2', embeddingService).deleteAllCapabilities();

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_delete_all', {
        collection: 'caps-v2',
      });
    });
  });

  describe('storeCapability — search text, id and payload', () => {
    test('flattens every capability field into the embedded search text', async () => {
      useToolMap({ vector_store: pluginOk(undefined) });
      const stub = createEmbeddingStub();
      const service = new CapabilityVectorService('capabilities', stub.embeddingService);

      await service.storeCapability(fullCapability());
      const generateEmbedding = stub.generateEmbedding;

      expect(generateEmbedding).toHaveBeenCalledWith(
        'sqls.devopstoolkit.live postgresql database aws gcp high-availability Managed SQL Simple database deployment low'
      );
    });

    test('derives the point id from the resource name via generateCapabilityId', async () => {
      useToolMap({ vector_store: pluginOk(undefined) });

      await new CapabilityVectorService('capabilities', embeddingService).storeCapability(
        fullCapability()
      );

      expect(invokeToolOnPlugin.mock.calls[0][2]).toMatchObject({
        id: CapabilityInferenceEngine.generateCapabilityId('sqls.devopstoolkit.live'),
      });
    });

    test('stores the capability-specific payload fields (embedding itself is not persisted)', async () => {
      useToolMap({ vector_store: pluginOk(undefined) });

      await new CapabilityVectorService('capabilities', embeddingService).storeCapability(
        fullCapability({ printerColumns: [{ name: 'Ready', type: 'string', jsonPath: '.status.ready' }] })
      );

      const payload = invokeToolOnPlugin.mock.calls[0][2].payload;
      expect(payload).toMatchObject({
        resourceName: 'sqls.devopstoolkit.live',
        apiVersion: 'devopstoolkit.live/v1beta1',
        version: 'v1beta1',
        group: 'devopstoolkit.live',
        capabilities: ['postgresql', 'database'],
        providers: ['aws', 'gcp'],
        abstractions: ['high-availability'],
        complexity: 'low',
        confidence: 0.9,
        analyzedAt: '2026-07-28T00:00:00.000Z',
        printerColumns: [{ name: 'Ready', type: 'string', jsonPath: '.status.ready' }],
      });
      expect(payload).not.toHaveProperty('embedding');
    });
  });

  describe('getCapability — payloadToData defaults', () => {
    test('round-trips a fully populated payload', async () => {
      const stored = fullCapability();
      useToolMap({
        vector_get: pluginOk({
          id: 'doc-1',
          payload: {
            resourceName: stored.resourceName,
            apiVersion: stored.apiVersion,
            version: stored.version,
            group: stored.group,
            capabilities: stored.capabilities,
            providers: stored.providers,
            abstractions: stored.abstractions,
            complexity: stored.complexity,
            description: stored.description,
            useCase: stored.useCase,
            confidence: stored.confidence,
            analyzedAt: stored.analyzedAt,
          },
        }),
      });

      const result = await new CapabilityVectorService(
        'capabilities',
        embeddingService
      ).getCapability('doc-1');

      expect(result).toMatchObject({
        resourceName: 'sqls.devopstoolkit.live',
        capabilities: ['postgresql', 'database'],
        complexity: 'low',
        confidence: 0.9,
      });
    });

    test('supplies safe defaults for a payload written by an older/partial writer', async () => {
      useToolMap({
        vector_get: pluginOk({ id: 'doc-1', payload: { resourceName: 'pods' } }),
      });

      const result = await new CapabilityVectorService(
        'capabilities',
        embeddingService
      ).getCapability('doc-1');

      expect(result).toMatchObject({
        resourceName: 'pods',
        capabilities: [],
        providers: [],
        abstractions: [],
        complexity: 'medium',
        description: '',
        useCase: '',
        confidence: 0,
      });
      expect(typeof result!.analyzedAt).toBe('string');
    });
  });

  describe('getCapabilityByKindApiVersion', () => {
    function serviceReturning(resourceNames: string[]) {
      const service = new CapabilityVectorService('capabilities', embeddingService);
      vi.spyOn(service, 'queryWithFilter').mockResolvedValue(
        resourceNames.map(resourceName => fullCapability({ resourceName }))
      );
      return service;
    }

    test('filters on apiVersion via an exact-match Qdrant filter', async () => {
      const service = new CapabilityVectorService('capabilities', embeddingService);
      const spy = vi.spyOn(service, 'queryWithFilter').mockResolvedValue([]);

      await service.getCapabilityByKindApiVersion('Deployment', 'apps/v1');

      expect(spy).toHaveBeenCalledWith(
        { must: [{ key: 'apiVersion', match: { value: 'apps/v1' } }] },
        100
      );
    });

    test('matches a standard resource case-insensitively', async () => {
      const result = await serviceReturning(['deployment']).getCapabilityByKindApiVersion(
        'Deployment',
        'apps/v1'
      );

      expect(result?.resourceName).toBe('deployment');
    });

    test('matches the pluralized form ("Deployment" -> "deployments")', async () => {
      const result = await serviceReturning(['deployments']).getCapabilityByKindApiVersion(
        'Deployment',
        'apps/v1'
      );

      expect(result?.resourceName).toBe('deployments');
    });

    test('matches the CRD Kind.group form', async () => {
      const result = await serviceReturning([
        'sql.devopstoolkit.live',
      ]).getCapabilityByKindApiVersion('SQL', 'devopstoolkit.live/v1beta1');

      expect(result?.resourceName).toBe('sql.devopstoolkit.live');
    });

    test('matches the CRD plural.group form', async () => {
      const result = await serviceReturning([
        'clusters.devopstoolkit.live',
      ]).getCapabilityByKindApiVersion('Cluster', 'devopstoolkit.live/v1beta1');

      expect(result?.resourceName).toBe('clusters.devopstoolkit.live');
    });

    test('handles -y -> -ies pluralization ("Policy" -> "policies.group")', async () => {
      const result = await serviceReturning([
        'policies.kyverno.io',
      ]).getCapabilityByKindApiVersion('Policy', 'kyverno.io/v1');

      expect(result?.resourceName).toBe('policies.kyverno.io');
    });

    test('does NOT let a prefix-only name match ("Cluster" must not match "clusterroles")', async () => {
      const result = await serviceReturning(['clusterroles']).getCapabilityByKindApiVersion(
        'Cluster',
        'rbac.authorization.k8s.io/v1'
      );

      expect(result).toBeNull();
    });

    test('returns null when the apiVersion filter yields nothing', async () => {
      const result = await serviceReturning([]).getCapabilityByKindApiVersion(
        'Deployment',
        'apps/v1'
      );

      expect(result).toBeNull();
    });

    test('returns null when candidates exist but none matches the kind', async () => {
      const result = await serviceReturning([
        'services',
        'configmaps',
      ]).getCapabilityByKindApiVersion('Deployment', 'apps/v1');

      expect(result).toBeNull();
    });
  });

  describe('deleteCapability', () => {
    test('deletes by the hashed id derived from the resource name', async () => {
      useToolMap({ vector_delete: pluginOk(undefined) });

      await new CapabilityVectorService('capabilities', embeddingService).deleteCapability(
        'sqls.devopstoolkit.live'
      );

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_delete', {
        collection: 'capabilities',
        id: CapabilityInferenceEngine.generateCapabilityId('sqls.devopstoolkit.live'),
      });
    });

    test('deleteCapabilityById passes the id straight through, unhashed', async () => {
      useToolMap({ vector_delete: pluginOk(undefined) });

      await new CapabilityVectorService('capabilities', embeddingService).deleteCapabilityById(
        'already-a-uuid'
      );

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_delete', {
        collection: 'capabilities',
        id: 'already-a-uuid',
      });
    });
  });
});
