/**
 * Unit Tests: Policy Vector Service
 *
 * CR-009 coverage gap: src/core/policy-vector-service.ts had no unit test
 * file.
 *
 * Like PatternVectorService this is a thin BaseVectorService subclass, so the
 * base class's behaviour is NOT re-asserted here (covered once in
 * base-vector-service.test.ts). What this file pins is what the subclass
 * itself decides, and specifically where it differs from its sibling:
 *  - its collection name is hardcoded to "policies" (unlike the pattern and
 *    capability services, its constructor takes no collection override),
 *  - suggestedResources has no analogue here — the search text is
 *    description + triggers + rationale only,
 *  - deployedPolicies round-trips, defaulting to [] in both directions.
 *
 * Qdrant and the embedding provider are faked at their boundaries — no
 * running Qdrant, no network, no key.
 */

import { describe, test, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { PolicyVectorService } from '../../../src/core/policy-vector-service';
import type { PolicyIntent } from '../../../src/core/organizational-types';
import {
  pluginOk,
  pluginFail,
  useToolMap,
  clearPluginStub,
  createEmbeddingStub,
} from './_helpers/vector-plugin-stub';

function policyIntent(overrides: Partial<PolicyIntent> = {}): PolicyIntent {
  return {
    id: 'policy-1',
    description: 'All workloads must set resource limits',
    triggers: ['Limits', 'Resources'],
    rationale: 'Prevents noisy-neighbour outages',
    createdAt: '2026-07-01T00:00:00.000Z',
    createdBy: 'platform-team',
    ...overrides,
  };
}

describe('PolicyVectorService', () => {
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
    test('always targets the "policies" collection — the constructor takes no override', async () => {
      invokeToolOnPlugin = useToolMap({ vector_delete: pluginOk(undefined) });

      await new PolicyVectorService(embeddingService).deletePolicyIntent('policy-1');

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_delete', {
        collection: 'policies',
        id: 'policy-1',
      });
    });
  });

  describe('storePolicyIntent — search text and payload', () => {
    test('embeds description, triggers and rationale (lowercased) and nothing else', async () => {
      useToolMap({ vector_store: pluginOk(undefined) });
      const stub = createEmbeddingStub();

      await new PolicyVectorService(stub.embeddingService).storePolicyIntent(policyIntent());

      expect(stub.generateEmbedding).toHaveBeenCalledWith(
        'all workloads must set resource limits limits resources prevents noisy-neighbour outages'
      );
    });

    test('uses the policy intent id as the point id', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });

      await new PolicyVectorService(embeddingService).storePolicyIntent(
        policyIntent({ id: 'policy-42' })
      );

      expect(invokeToolOnPlugin.mock.calls[0][2]).toMatchObject({ id: 'policy-42' });
    });

    test('lowercases triggers in the stored payload but leaves other fields verbatim', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });

      await new PolicyVectorService(embeddingService).storePolicyIntent(policyIntent());

      expect(invokeToolOnPlugin.mock.calls[0][2].payload).toMatchObject({
        description: 'All workloads must set resource limits',
        triggers: ['limits', 'resources'],
        rationale: 'Prevents noisy-neighbour outages',
        createdAt: '2026-07-01T00:00:00.000Z',
        createdBy: 'platform-team',
      });
    });

    test('persists deployedPolicies when present', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });
      const deployed = [{ name: 'require-limits', appliedAt: '2026-07-02T00:00:00.000Z' }];

      await new PolicyVectorService(embeddingService).storePolicyIntent(
        policyIntent({ deployedPolicies: deployed })
      );

      expect(invokeToolOnPlugin.mock.calls[0][2].payload).toMatchObject({
        deployedPolicies: deployed,
      });
    });

    test('writes an empty deployedPolicies array when the intent has none', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });

      await new PolicyVectorService(embeddingService).storePolicyIntent(policyIntent());

      expect(invokeToolOnPlugin.mock.calls[0][2].payload).toMatchObject({
        deployedPolicies: [],
      });
    });
  });

  describe('getPolicyIntent — payloadToData', () => {
    test('reconstructs the intent and takes its id from the document, not the payload', async () => {
      useToolMap({
        vector_get: pluginOk({
          id: 'doc-id-from-qdrant',
          payload: {
            description: 'All workloads must set resource limits',
            triggers: ['limits'],
            rationale: 'Prevents noisy-neighbour outages',
            createdAt: '2026-07-01T00:00:00.000Z',
            createdBy: 'platform-team',
            deployedPolicies: [
              { name: 'require-limits', appliedAt: '2026-07-02T00:00:00.000Z' },
            ],
          },
        }),
      });

      const result = await new PolicyVectorService(embeddingService).getPolicyIntent(
        'doc-id-from-qdrant'
      );

      expect(result).toEqual({
        id: 'doc-id-from-qdrant',
        description: 'All workloads must set resource limits',
        triggers: ['limits'],
        rationale: 'Prevents noisy-neighbour outages',
        createdAt: '2026-07-01T00:00:00.000Z',
        createdBy: 'platform-team',
        deployedPolicies: [{ name: 'require-limits', appliedAt: '2026-07-02T00:00:00.000Z' }],
      });
    });

    test('defaults deployedPolicies to [] for a payload written before that field existed', async () => {
      useToolMap({
        vector_get: pluginOk({
          id: 'doc-1',
          payload: {
            description: 'd',
            triggers: [],
            rationale: 'r',
            createdAt: 'c',
            createdBy: 'b',
          },
        }),
      });

      const result = await new PolicyVectorService(embeddingService).getPolicyIntent('doc-1');

      expect(result?.deployedPolicies).toEqual([]);
    });

    test('returns null for an unknown policy intent', async () => {
      useToolMap({ vector_get: pluginOk(null) });

      await expect(
        new PolicyVectorService(embeddingService).getPolicyIntent('nope')
      ).resolves.toBeNull();
    });
  });

  describe('delegating public API', () => {
    test('searchPolicyIntents forwards the query and options to the base search', async () => {
      const service = new PolicyVectorService(embeddingService);
      const searchData = vi.spyOn(service, 'searchData').mockResolvedValue([]);

      await service.searchPolicyIntents('limits', { limit: 3 });

      expect(searchData).toHaveBeenCalledWith('limits', { limit: 3 });
    });

    test('getAllPolicyIntents lists the policies collection', async () => {
      invokeToolOnPlugin = useToolMap({ vector_list: pluginOk([]) });

      await new PolicyVectorService(embeddingService).getAllPolicyIntents();

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_list', {
        collection: 'policies',
        limit: 10000,
      });
    });

    test('getPolicyIntentsCount reads collection_stats rather than counting a listing', async () => {
      invokeToolOnPlugin = useToolMap({ collection_stats: pluginOk({ pointsCount: 4 }) });

      await expect(
        new PolicyVectorService(embeddingService).getPolicyIntentsCount()
      ).resolves.toBe(4);
      expect(invokeToolOnPlugin).toHaveBeenCalledTimes(1);
    });
  });

  describe('Negative Cases', () => {
    test('storePolicyIntent refuses to write when the embedding service is unavailable', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });
      const { embeddingService: unavailable } = createEmbeddingStub({ available: false });

      await expect(
        new PolicyVectorService(unavailable).storePolicyIntent(policyIntent())
      ).rejects.toThrow('Embedding service not available');
      expect(invokeToolOnPlugin).not.toHaveBeenCalled();
    });

    test('deletePolicyIntent surfaces a plugin failure instead of reporting success', async () => {
      useToolMap({ vector_delete: pluginFail('collection missing') });

      await expect(
        new PolicyVectorService(embeddingService).deletePolicyIntent('policy-1')
      ).rejects.toThrow('collection missing');
    });
  });
});
