/**
 * Unit Tests: Resource Vector Service
 *
 * CR-009 coverage gap: src/core/resource-vector-service.ts had no unit test
 * file. It is the largest of the four BaseVectorService subclasses and the
 * only one with exported module-level helpers of its own.
 *
 * Base-class behaviour (plugin envelope handling, hybrid ranking, embedding
 * guards) is covered once in base-vector-service.test.ts; this file covers
 * only what this module adds:
 *  - the exported pure helpers (apiGroup/embedding text/id/uuid/change diff),
 *  - the human-readable-id -> UUID conversion the class layers on top,
 *  - the idempotent delete,
 *  - the Qdrant filter it builds from simple search parameters,
 *  - diffAndSync's insert/update/delete classification.
 *
 * Qdrant and the embedding provider are faked at their boundaries (see
 * _helpers/vector-plugin-stub.ts) — no running Qdrant, no network, no key.
 */

import { describe, test, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import {
  ResourceVectorService,
  extractApiGroup,
  buildEmbeddingText,
  generateResourceId,
  generateResourceUuid,
  hasResourceChanged,
  type ClusterResource,
} from '../../../src/core/resource-vector-service';
import {
  pluginOk,
  pluginFail,
  usePluginHandler,
  useToolMap,
  clearPluginStub,
  createEmbeddingStub,
} from './_helpers/vector-plugin-stub';

function resource(overrides: Partial<ClusterResource> = {}): ClusterResource {
  return {
    namespace: 'default',
    name: 'web',
    kind: 'Deployment',
    apiVersion: 'apps/v1',
    labels: {},
    createdAt: '2026-07-01T00:00:00.000Z',
    updatedAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('extractApiGroup', () => {
  test('returns the group for a grouped apiVersion', () => {
    expect(extractApiGroup('apps/v1')).toBe('apps');
    expect(extractApiGroup('devopstoolkit.live/v1beta1')).toBe('devopstoolkit.live');
  });

  test('returns an empty string for a core-group apiVersion', () => {
    expect(extractApiGroup('v1')).toBe('');
  });

  test('returns an empty string for an empty apiVersion rather than throwing', () => {
    expect(extractApiGroup('')).toBe('');
  });
});

describe('buildEmbeddingText', () => {
  test('always includes kind/name, namespace and apiVersion', () => {
    const text = buildEmbeddingText(resource());

    expect(text).toContain('Deployment web');
    expect(text).toContain('namespace: default');
    expect(text).toContain('apiVersion: apps/v1');
  });

  test('derives the group from apiVersion when apiGroup is not supplied', () => {
    expect(buildEmbeddingText(resource())).toContain('group: apps');
  });

  test('prefers an explicitly supplied apiGroup over the derived one', () => {
    expect(buildEmbeddingText(resource({ apiGroup: 'custom' }))).toContain('group: custom');
  });

  test('omits the group entirely for a core-group resource', () => {
    const text = buildEmbeddingText(resource({ apiVersion: 'v1', kind: 'Service' }));

    expect(text).not.toContain('group:');
  });

  test('includes user labels but filters out standard Kubernetes label prefixes', () => {
    const text = buildEmbeddingText(
      resource({
        labels: {
          tier: 'backend',
          'app.kubernetes.io/name': 'checkout',
          'helm.sh/chart': 'web-1.0.0',
          'kubernetes.io/os': 'linux',
          'k8s.io/thing': 'x',
        },
      })
    );

    expect(text).toContain('tier=backend');
    expect(text).not.toContain('helm.sh/chart');
    expect(text).not.toContain('kubernetes.io/os');
    expect(text).not.toContain('k8s.io/thing');
  });

  test('still surfaces the app name from an otherwise-filtered standard label', () => {
    const text = buildEmbeddingText(
      resource({ labels: { 'app.kubernetes.io/name': 'checkout' } })
    );

    expect(text).toContain('app: checkout');
    expect(text).not.toContain('labels:');
  });

  test('falls back through app.kubernetes.io/name -> app -> name for the app label', () => {
    expect(buildEmbeddingText(resource({ labels: { app: 'cart' } }))).toContain('app: cart');
    expect(buildEmbeddingText(resource({ labels: { name: 'cart' } }))).toContain('app: cart');
  });

  test('includes meaningful annotations but drops system prefixes and oversized values', () => {
    const text = buildEmbeddingText(
      resource({
        annotations: {
          owner: 'payments-team',
          'kubectl.kubernetes.io/last-applied-configuration': '{}',
          'meta.helm.sh/release-name': 'web',
          'argocd.argoproj.io/sync-wave': '1',
          'checksum/config': 'abc',
          blob: 'x'.repeat(500),
        },
      })
    );

    expect(text).toContain('owner=payments-team');
    expect(text).not.toContain('last-applied-configuration');
    expect(text).not.toContain('meta.helm.sh');
    expect(text).not.toContain('argocd.argoproj.io');
    expect(text).not.toContain('checksum/config');
    expect(text).not.toContain('blob=');
  });

  test('emits no labels/annotations sections when both are empty', () => {
    const text = buildEmbeddingText(resource({ labels: {}, annotations: {} }));

    expect(text).not.toContain('labels:');
    expect(text).not.toContain('annotations:');
  });
});

describe('generateResourceId / generateResourceUuid', () => {
  test('composes the id as namespace:apiVersion:kind:name', () => {
    expect(generateResourceId('default', 'apps/v1', 'Deployment', 'web')).toBe(
      'default:apps/v1:Deployment:web'
    );
  });

  test('produces a UUID-shaped, deterministic hash', () => {
    const uuid = generateResourceUuid('default:apps/v1:Deployment:web');

    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(generateResourceUuid('default:apps/v1:Deployment:web')).toBe(uuid);
  });

  test('produces different UUIDs for different resource ids', () => {
    expect(generateResourceUuid('a')).not.toBe(generateResourceUuid('b'));
  });
});

describe('hasResourceChanged', () => {
  test('reports no change for identical resources', () => {
    expect(hasResourceChanged(resource(), resource())).toBe(false);
  });

  test('detects an updatedAt change', () => {
    expect(
      hasResourceChanged(resource(), resource({ updatedAt: '2026-07-02T00:00:00.000Z' }))
    ).toBe(true);
  });

  test('detects a label change', () => {
    expect(hasResourceChanged(resource({ labels: { a: '1' } }), resource({ labels: { a: '2' } }))).toBe(
      true
    );
  });

  test('detects an annotation change', () => {
    expect(
      hasResourceChanged(
        resource({ annotations: { a: '1' } }),
        resource({ annotations: { a: '2' } })
      )
    ).toBe(true);
  });

  test('ignores key insertion order — the comparison is order-independent', () => {
    expect(
      hasResourceChanged(
        resource({ labels: { a: '1', b: '2' } }),
        resource({ labels: { b: '2', a: '1' } })
      )
    ).toBe(false);
  });

  test('treats an absent annotations object and an empty one as equivalent', () => {
    expect(hasResourceChanged(resource(), resource({ annotations: {} }))).toBe(false);
  });
});

describe('ResourceVectorService', () => {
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

  describe('collection naming and payload', () => {
    test('defaults to the "resources" collection', async () => {
      invokeToolOnPlugin = useToolMap({ vector_delete_all: pluginOk(undefined) });

      await new ResourceVectorService(undefined, embeddingService).deleteAllResources();

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_delete_all', {
        collection: 'resources',
      });
    });

    test('stores the human-readable id in the payload while keying the point by its UUID', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });

      await new ResourceVectorService('resources', embeddingService).storeResource(resource());

      const args = invokeToolOnPlugin.mock.calls[0][2];
      expect(args.id).toBe(generateResourceUuid('default:apps/v1:Deployment:web'));
      expect(args.payload).toMatchObject({
        id: 'default:apps/v1:Deployment:web',
        namespace: 'default',
        name: 'web',
        kind: 'Deployment',
        apiVersion: 'apps/v1',
        apiGroup: 'apps',
        labels: {},
        annotations: {},
      });
    });

    test('upsertResource is an alias for storeResource', async () => {
      invokeToolOnPlugin = useToolMap({ vector_store: pluginOk(undefined) });

      await new ResourceVectorService('resources', embeddingService).upsertResource(resource());

      expect(invokeToolOnPlugin).toHaveBeenCalledWith(
        'agentic-tools',
        'vector_store',
        expect.objectContaining({ collection: 'resources' })
      );
    });

    test('payloadToData fills in empty defaults for a partial payload', async () => {
      invokeToolOnPlugin = useToolMap({
        vector_get: pluginOk({ id: 'uuid', payload: { name: 'web' } }),
      });

      const result = await new ResourceVectorService('resources', embeddingService).getResource(
        'default:apps/v1:Deployment:web'
      );

      expect(result).toMatchObject({
        name: 'web',
        namespace: '',
        kind: '',
        apiVersion: '',
        apiGroup: '',
        labels: {},
        annotations: {},
      });
    });
  });

  describe('getResource — human-readable id to UUID conversion', () => {
    test('hashes the supplied id before asking the plugin for the point', async () => {
      invokeToolOnPlugin = useToolMap({
        vector_get: pluginOk({ id: 'uuid', payload: { name: 'web' } }),
      });

      await new ResourceVectorService('resources', embeddingService).getResource(
        'default:apps/v1:Deployment:web'
      );

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_get', {
        collection: 'resources',
        id: generateResourceUuid('default:apps/v1:Deployment:web'),
      });
    });

    test('returns null for an unknown resource', async () => {
      useToolMap({ vector_get: pluginOk(null) });

      await expect(
        new ResourceVectorService('resources', embeddingService).getResource('missing')
      ).resolves.toBeNull();
    });
  });

  describe('deleteResource — idempotent delete', () => {
    test('deletes by the hashed UUID', async () => {
      invokeToolOnPlugin = useToolMap({ vector_delete: pluginOk(undefined) });

      await new ResourceVectorService('resources', embeddingService).deleteResource(
        'default:apps/v1:Deployment:web'
      );

      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_delete', {
        collection: 'resources',
        id: generateResourceUuid('default:apps/v1:Deployment:web'),
      });
    });

    test('swallows a "not found" failure so repeated deletes stay idempotent', async () => {
      useToolMap({ vector_delete: pluginFail('Point Not Found in collection') });

      await expect(
        new ResourceVectorService('resources', embeddingService).deleteResource('gone')
      ).resolves.toBeUndefined();
    });

    test('rethrows any other failure rather than masking it as a successful delete', async () => {
      useToolMap({ vector_delete: pluginFail('connection refused') });

      await expect(
        new ResourceVectorService('resources', embeddingService).deleteResource('x')
      ).rejects.toThrow('connection refused');
    });
  });

  describe('searchResources — Qdrant filter construction', () => {
    test('sends no filter when no filters are supplied', async () => {
      const service = new ResourceVectorService('resources', embeddingService);
      const searchData = vi.spyOn(service, 'searchData').mockResolvedValue([]);

      await service.searchResources('web app');

      expect(searchData).toHaveBeenCalledWith('web app', {
        limit: 10,
        filter: undefined,
        scoreThreshold: undefined,
      });
    });

    test('sends no filter when the filters object is present but empty', async () => {
      const service = new ResourceVectorService('resources', embeddingService);
      const searchData = vi.spyOn(service, 'searchData').mockResolvedValue([]);

      await service.searchResources('web app', {});

      expect(searchData.mock.calls[0][1]).toMatchObject({ filter: undefined });
    });

    test('builds a must-clause per supplied filter field', async () => {
      const service = new ResourceVectorService('resources', embeddingService);
      const searchData = vi.spyOn(service, 'searchData').mockResolvedValue([]);

      await service.searchResources(
        'web app',
        { namespace: 'prod', kind: 'Deployment', apiVersion: 'apps/v1' },
        5,
        0.4
      );

      expect(searchData).toHaveBeenCalledWith('web app', {
        limit: 5,
        scoreThreshold: 0.4,
        filter: {
          must: [
            { key: 'namespace', match: { value: 'prod' } },
            { key: 'kind', match: { value: 'Deployment' } },
            { key: 'apiVersion', match: { value: 'apps/v1' } },
          ],
        },
      });
    });

    test('flattens hits into {resource, score} pairs', async () => {
      const service = new ResourceVectorService('resources', embeddingService);
      const hit = resource({ name: 'api' });
      vi.spyOn(service, 'searchData').mockResolvedValue([
        { data: hit, score: 0.77, matchType: 'hybrid' },
      ]);

      await expect(service.searchResources('api')).resolves.toEqual([
        { resource: hit, score: 0.77 },
      ]);
    });
  });

  describe('diffAndSync', () => {
    /**
     * Drives a whole diff cycle against a stub plugin: vector_list returns the
     * "existing" set, and the stores/deletes the service issues are recorded.
     */
    function trackedService(existing: ClusterResource[]) {
      const stored: string[] = [];
      const deleted: string[] = [];
      usePluginHandler((_plugin, tool, args) => {
        if (tool === 'vector_list') {
          return pluginOk(
            existing.map(r => ({
              id: generateResourceUuid(
                generateResourceId(r.namespace, r.apiVersion, r.kind, r.name)
              ),
              payload: { ...r },
            }))
          );
        }
        if (tool === 'vector_store') {
          stored.push(String((args.payload as Record<string, unknown>).id));
          return pluginOk(undefined);
        }
        if (tool === 'vector_delete') {
          deleted.push(String(args.id));
          return pluginOk(undefined);
        }
        throw new Error(`unexpected plugin tool call: ${tool}`);
      });
      return {
        service: new ResourceVectorService('resources', embeddingService),
        stored,
        deleted,
      };
    }

    test('classifies a brand-new resource as an insert and stores it', async () => {
      const incoming = resource({ name: 'api' });
      const { service, stored } = trackedService([]);

      const result = await service.diffAndSync([incoming]);

      expect(result).toMatchObject({ inserted: 1, updated: 0, deleted: 0 });
      expect(result.insertedResources).toEqual([
        { namespace: 'default', kind: 'Deployment', name: 'api', apiVersion: 'apps/v1' },
      ]);
      expect(stored).toEqual(['default:apps/v1:Deployment:api']);
    });

    test('classifies a changed resource as an update', async () => {
      const existing = resource({ name: 'api' });
      const incoming = resource({ name: 'api', updatedAt: '2026-07-09T00:00:00.000Z' });
      const { service, stored } = trackedService([existing]);

      const result = await service.diffAndSync([incoming]);

      expect(result).toMatchObject({ inserted: 0, updated: 1, deleted: 0 });
      expect(result.updatedResources).toHaveLength(1);
      expect(stored).toEqual(['default:apps/v1:Deployment:api']);
    });

    test('leaves an unchanged resource alone — no store, no delete', async () => {
      const unchanged = resource({ name: 'api' });
      const { service, stored, deleted } = trackedService([unchanged]);

      const result = await service.diffAndSync([unchanged]);

      expect(result).toMatchObject({ inserted: 0, updated: 0, deleted: 0 });
      expect(stored).toEqual([]);
      expect(deleted).toEqual([]);
    });

    test('classifies a resource missing from the incoming set as a delete', async () => {
      const gone = resource({ name: 'old' });
      const { service, deleted } = trackedService([gone]);

      const result = await service.diffAndSync([]);

      expect(result).toMatchObject({ inserted: 0, updated: 0, deleted: 1 });
      expect(result.deletedResources).toEqual([
        { namespace: 'default', kind: 'Deployment', name: 'old', apiVersion: 'apps/v1' },
      ]);
      expect(deleted).toEqual([
        generateResourceUuid('default:apps/v1:Deployment:old'),
      ]);
    });

    test('handles inserts, updates and deletes in a single pass', async () => {
      const unchanged = resource({ name: 'stable' });
      const stale = resource({ name: 'changed' });
      const gone = resource({ name: 'removed' });
      const { service } = trackedService([unchanged, stale, gone]);

      const result = await service.diffAndSync([
        unchanged,
        resource({ name: 'changed', updatedAt: '2026-07-09T00:00:00.000Z' }),
        resource({ name: 'brand-new' }),
      ]);

      expect(result).toMatchObject({ inserted: 1, updated: 1, deleted: 1 });
      expect(result.insertedResources[0].name).toBe('brand-new');
      expect(result.updatedResources[0].name).toBe('changed');
      expect(result.deletedResources[0].name).toBe('removed');
    });

    test('an empty incoming set against an empty collection is a no-op', async () => {
      const { service, stored, deleted } = trackedService([]);

      const result = await service.diffAndSync([]);

      expect(result).toMatchObject({
        inserted: 0,
        updated: 0,
        deleted: 0,
        insertedResources: [],
        updatedResources: [],
        deletedResources: [],
      });
      expect(stored).toEqual([]);
      expect(deleted).toEqual([]);
    });
  });
});
