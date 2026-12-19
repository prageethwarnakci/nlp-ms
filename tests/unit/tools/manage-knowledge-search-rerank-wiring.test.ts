/**
 * Unit tests: searchKnowledgeBase() <-> rerankCandidates() wiring
 * (PRD #108 Milestone 5, Task 2.3 — revised 2026-09-13, see
 * openspec/changes/archive/2026-09-15-okf-hybrid-retrieval-reranking/design.md's Risks/Trade-offs
 * note and tasks.md's Task 2.3).
 *
 * searchKnowledgeBase() constructs its own AIProvider internally
 * (createAIProvider()) rather than accepting one as a parameter, and every
 * AI-touched integration test in this repo hits a live deployed pod over
 * HTTP -- there is no seam to force a live rerank call to time out or error
 * from an integration test. rerankCandidates() itself already collapses
 * every failure mode (timeout, provider error, malformed/partially-valid
 * response) to a single `null` return, and Task 1.2's unit tests
 * (manage-knowledge-rerank.test.ts) already exhaustively cover which inputs
 * produce that `null`. What's left to verify here is searchKnowledgeBase()'s
 * own wiring: a `null` from rerankCandidates(), for any reason, must leave
 * `rerankScore` unset on every chunk and preserve the original
 * vector-similarity order (design.md Decision 3).
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));

vi.mock('../../../src/core/ai-provider-factory.js', () => ({
  createAIProvider: vi.fn(),
}));

vi.mock('../../../src/tools/knowledge-rerank.js', () => ({
  rerankCandidates: vi.fn(),
  RERANK_CANDIDATE_CAP: 20,
}));

import { isPluginInitialized, invokePluginTool } from '../../../src/core/plugin-registry.js';
import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { createAIProvider } from '../../../src/core/ai-provider-factory.js';
import { rerankCandidates } from '../../../src/tools/knowledge-rerank.js';
import { searchKnowledgeBase } from '../../../src/tools/manage-knowledge.js';

/** Shared beforeEach body: clear mocks and stub the non-rerank collaborators. */
function setupBaseMocks() {
  vi.clearAllMocks();
  vi.mocked(isPluginInitialized).mockReturnValue(true);
  vi.mocked(EmbeddingService).mockImplementation(function () {
    return {
      isAvailable: () => true,
      getStatus: () => ({ reason: undefined }),
      generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
    } as any;
  });
  vi.mocked(createAIProvider).mockReturnValue({} as any);
}

/** Vector-similarity order: high (0.9) -> mid (0.5) -> low (0.3). */
function mockVectorSearchResults() {
  vi.mocked(invokePluginTool).mockResolvedValue({
    success: true,
    result: {
      success: true,
      data: [
        { id: 'high', score: 0.9, payload: { content: 'high relevance', uri: 'doc-high' } },
        { id: 'mid', score: 0.5, payload: { content: 'mid relevance', uri: 'doc-mid' } },
        { id: 'low', score: 0.3, payload: { content: 'low relevance', uri: 'doc-low' } },
      ],
    },
  } as any);
}

describe('searchKnowledgeBase — rerankCandidates() wiring (PRD #108 Milestone 5, Task 2.3)', () => {
  beforeEach(() => {
    setupBaseMocks();
  });

  describe('Negative Cases — rerankCandidates() fails (any reason: timeout, provider error, partially-valid response)', () => {
    test('a null from rerankCandidates() leaves rerankScore unset on every chunk and preserves vector-similarity order', async () => {
      mockVectorSearchResults();
      vi.mocked(rerankCandidates).mockResolvedValue(null);

      const result = await searchKnowledgeBase({ query: 'test query', limit: 10 });

      expect(result.success).toBe(true);
      expect(result.chunks.map((c) => c.id)).toEqual(['high', 'mid', 'low']);
      result.chunks.forEach((chunk) => {
        expect(chunk).not.toHaveProperty('rerankScore');
      });
    });
  });

  describe('Positive Cases — rerankCandidates() succeeds', () => {
    test('a valid score Map from rerankCandidates() populates rerankScore on every chunk and sorts descending by it', async () => {
      mockVectorSearchResults();
      // Deliberately inverted relative to vector-similarity order, so a
      // passing sort assertion actually proves reranking (not vector) order
      // is what's being applied.
      vi.mocked(rerankCandidates).mockResolvedValue(
        new Map([
          ['high', 0.1],
          ['mid', 0.4],
          ['low', 0.95],
        ])
      );

      const result = await searchKnowledgeBase({ query: 'test query', limit: 10 });

      expect(result.success).toBe(true);
      expect(result.chunks.map((c) => c.id)).toEqual(['low', 'mid', 'high']);
      expect(result.chunks.map((c) => c.rerankScore)).toEqual([0.95, 0.4, 0.1]);
    });
  });

  describe('Negative Cases — limit exceeds RERANK_CANDIDATE_CAP (PRD #108 Milestone 5, Task 2.4)', () => {
    test('a limit above RERANK_CANDIDATE_CAP never calls rerankCandidates() at all', async () => {
      mockVectorSearchResults();

      const result = await searchKnowledgeBase({ query: 'test query', limit: 21 });

      expect(result.success).toBe(true);
      expect(rerankCandidates).not.toHaveBeenCalled();
      result.chunks.forEach((chunk) => {
        expect(chunk).not.toHaveProperty('rerankScore');
      });
    });
  });
});

/**
 * searchKnowledgeBase()'s explicit `rerank` opt-out (GitHub issue #145, PR
 * #146 follow-up).
 *
 * Once prompts/knowledge-rerank.md actually made Copilot gpt-5-mini score
 * every candidate (#145), reranking went from failing fast (~3s, always
 * rejected) to succeeding slowly (7-30s per call). resolveIntent's AI tool
 * loop calls searchKnowledgeBase({limit: 5}) on every iteration (3-4 per
 * resolution), so a single resolve absorbed 20-90s of extra latency: CI's
 * audit-trail-e2e "resolve writes an audit row" went from 49s (last green
 * run 35430880420) to 124s (run 36286389531) and blew its 120s timeout.
 *
 * The tool loop hands all 5 chunks to the model wholesale and never reads
 * rerankScore, so it opts out via `rerank: false`. That flag is the only
 * way to skip reranking for a within-cap limit; the default stays `true`
 * so askQueries and manageKnowledge search keep design Decision 1's
 * uniform behaviour.
 */
describe('searchKnowledgeBase — explicit rerank opt-out (issue #145 follow-up)', () => {
  beforeEach(() => {
    setupBaseMocks();
    vi.mocked(rerankCandidates).mockResolvedValue(
      new Map([
        ['high', 0.1],
        ['mid', 0.95],
        ['low', 0.4],
      ])
    );
  });

  describe('Positive Cases', () => {
    test('rerank: false with a within-cap limit never calls rerankCandidates(), never builds an AI provider, and keeps vector order', async () => {
      mockVectorSearchResults();

      const result = await searchKnowledgeBase({ query: 'test query', limit: 5, rerank: false });

      expect(result.success).toBe(true);
      expect(rerankCandidates).not.toHaveBeenCalled();
      expect(createAIProvider).not.toHaveBeenCalled();
      expect(result.chunks.map((c) => c.id)).toEqual(['high', 'mid', 'low']);
      result.chunks.forEach((chunk) => {
        expect(chunk).not.toHaveProperty('rerankScore');
      });
    });

    test('rerank: true behaves exactly like the default (reranked and sorted by rerankScore)', async () => {
      mockVectorSearchResults();

      const result = await searchKnowledgeBase({ query: 'test query', limit: 5, rerank: true });

      expect(rerankCandidates).toHaveBeenCalledTimes(1);
      expect(result.chunks.map((c) => c.id)).toEqual(['mid', 'low', 'high']);
    });
  });

  describe('Negative Cases', () => {
    test('omitting rerank still reranks a within-cap limit — the opt-out must be explicit, not the new default', async () => {
      mockVectorSearchResults();

      const result = await searchKnowledgeBase({ query: 'test query', limit: 5 });

      expect(rerankCandidates).toHaveBeenCalledTimes(1);
      expect(result.chunks.map((c) => c.rerankScore)).toEqual([0.95, 0.4, 0.1]);
    });

    test('rerank: false does not change the returned chunk count or shape', async () => {
      mockVectorSearchResults();

      const withRerank = await searchKnowledgeBase({ query: 'test query', limit: 5 });
      vi.clearAllMocks();
      vi.mocked(isPluginInitialized).mockReturnValue(true);
      mockVectorSearchResults();
      const without = await searchKnowledgeBase({ query: 'test query', limit: 5, rerank: false });

      expect(without.totalMatches).toBe(withRerank.totalMatches);
      expect(without.chunks.map((c) => c.id).sort()).toEqual(withRerank.chunks.map((c) => c.id).sort());
      without.chunks.forEach((chunk) => {
        expect(chunk).toMatchObject({ id: expect.any(String), content: expect.any(String), score: expect.any(Number) });
      });
    });
  });
});
