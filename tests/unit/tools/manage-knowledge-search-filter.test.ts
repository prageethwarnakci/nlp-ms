/**
 * Unit tests: searchKnowledgeBase() structured metadataFilter integration
 * (PRD #108 Milestone 4, Task 3).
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
import { searchKnowledgeBase } from '../../../src/tools/manage-knowledge.js';
import { KnowledgeFilterValidationError } from '../../../src/tools/knowledge-filter.js';

function mockSuccessfulSearch() {
  vi.mocked(invokePluginTool).mockResolvedValue({
    success: true,
    result: { success: true, data: [] },
  } as any);
}

describe('searchKnowledgeBase — metadataFilter (PRD #108 Milestone 4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(isPluginInitialized).mockReturnValue(true);
    vi.mocked(EmbeddingService).mockImplementation(function () {
      return {
        isAvailable: () => true,
        getStatus: () => ({ reason: undefined }),
        generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
      } as any;
    });
  });

  describe('Positive Cases', () => {
    test('a metadataFilter combines with an existing uriFilter in the same must array', async () => {
      mockSuccessfulSearch();

      await searchKnowledgeBase({
        query: 'test',
        uriFilter: 'https://x/doc.md',
        metadataFilter: { domain: 'network' },
      });

      const call = vi.mocked(invokePluginTool).mock.calls[0];
      const filter = (call[2] as any).filter;
      expect(filter.must).toContainEqual({ key: 'uri', match: { value: 'https://x/doc.md' } });
      expect(filter.must).toContainEqual({ key: 'domain', match: { value: 'network' } });
      // default retired-exclusion still applies since lifecycleState wasn't set
      expect(filter.must_not).toContainEqual({ key: 'lifecycleState', match: { value: 'retired' } });
    });

    test('omitting metadataFilter still applies the default retired-exclusion must_not', async () => {
      mockSuccessfulSearch();

      await searchKnowledgeBase({ query: 'test' });

      const call = vi.mocked(invokePluginTool).mock.calls[0];
      const filter = (call[2] as any).filter;
      expect(filter.must_not).toContainEqual({ key: 'lifecycleState', match: { value: 'retired' } });
    });

    test('omitting both uriFilter and metadataFilter preserves a filter object (retired-exclusion only)', async () => {
      mockSuccessfulSearch();

      await searchKnowledgeBase({ query: 'test' });

      const call = vi.mocked(invokePluginTool).mock.calls[0];
      const filter = (call[2] as any).filter;
      expect(filter.must).toEqual([]);
      expect(filter.must_not).toHaveLength(1);
    });
  });

  describe('Negative Cases', () => {
    test('an invalid metadataFilter throws KnowledgeFilterValidationError before the plugin tool is called', async () => {
      await expect(
        searchKnowledgeBase({ query: 'test', metadataFilter: { owner: 'team-a' } as any })
      ).rejects.toThrow(KnowledgeFilterValidationError);

      expect(invokePluginTool).not.toHaveBeenCalled();
    });
  });
});
