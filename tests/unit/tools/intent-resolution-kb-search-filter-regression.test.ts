/**
 * Regression test: PRD #108 Milestone 4 (metadata-filtered search).
 *
 * intent-resolution.ts's internal KB lookup call sites (kbSearchExecutor and
 * the four-way parallel search inside intentRegexResolution) received no
 * production code change this milestone — see
 * openspec/changes/archive/2026-09-10-okf-metadata-filtered-search/design.md Decision 5
 * ("Further revised during implementation"). This confirms they still call
 * searchKnowledgeBase() with exactly {query, limit} — no metadataFilter key
 * — so Task 3's change to searchKnowledgeBase() (which now always builds a
 * filter object internally, including a default retired-exclusion) has no
 * effect on what these call sites send or how they behave.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

const { mockSearchKnowledgeBase } = vi.hoisted(() => ({
  mockSearchKnowledgeBase: vi.fn(),
}));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: mockSearchKnowledgeBase,
}));

import { intentRegexResolution, kbSearchExecutor } from '../../../src/tools/intent-resolution.js';

const mockLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

const KB_RESULT = {
  success: true,
  totalMatches: 0,
  chunks: [],
};

describe('intent-resolution.ts KB search call sites — no metadataFilter (PRD #108 Milestone 4)', () => {
  test('the four-way parallel search calls searchKnowledgeBase with exactly {query, limit} — no metadataFilter key', async () => {
    mockSearchKnowledgeBase.mockResolvedValue(KB_RESULT);

    await intentRegexResolution('create a load balancer in Sydney', undefined, mockLogger as any, 'req-regression-1');

    expect(mockSearchKnowledgeBase).toHaveBeenCalled();
    for (const call of mockSearchKnowledgeBase.mock.calls) {
      const args = call[0] as Record<string, unknown>;
      expect(Object.keys(args).sort()).toEqual(['limit', 'query']);
      expect(args.limit).toBe(40);
    }
  });
});

/**
 * resolveIntent's AI tool-loop KB search opts out of reranking (GitHub issue
 * #145, PR #146 follow-up).
 *
 * kbSearchExecutor is the executor behind the tool loop's knowledge-base
 * search tool. It fetches 5 chunks and hands every one of them to the model
 * as tool output; nothing downstream reads rerankScore. After #145 made
 * reranking actually succeed on gpt-5-mini, each of those calls cost 7-30s
 * (3-4 per resolution), which doubled resolve latency in CI (49s -> 124s on
 * audit-trail-e2e's "resolve writes an audit row", past its 120s timeout).
 * So the executor passes `rerank: false`. The regex path's four-way
 * parallel search (limit: 40) is unchanged: it already sits above
 * RERANK_CANDIDATE_CAP and is covered by the describe block above.
 */
describe('kbSearchExecutor — tool-loop KB search skips reranking (issue #145 follow-up)', () => {
  const CHUNKS = [
    { id: 'c1', content: 'Load balancer spec', score: 0.9, matchType: 'semantic', uri: 'u1', metadata: {}, chunkIndex: 0, totalChunks: 1 },
    { id: 'c2', content: 'Location registry', score: 0.5, matchType: 'semantic', uri: 'u2', metadata: {}, chunkIndex: 0, totalChunks: 1 },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Positive Cases', () => {
    test('calls searchKnowledgeBase with limit 5 and rerank: false', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 2, chunks: CHUNKS });

      await kbSearchExecutor('search_knowledge_base', { query: 'load balancer in sydney' });

      expect(mockSearchKnowledgeBase).toHaveBeenCalledTimes(1);
      expect(mockSearchKnowledgeBase).toHaveBeenCalledWith({
        query: 'load balancer in sydney',
        limit: 5,
        rerank: false,
      });
    });

    test('returns every chunk from the search, in the order returned, together with the query', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 2, chunks: CHUNKS });

      const result = await kbSearchExecutor('search_knowledge_base', { query: 'load balancer in sydney' });

      expect(result).toEqual({ chunks: CHUNKS, query: 'load balancer in sydney' });
    });
  });

  describe('Negative Cases', () => {
    test('a search result with no chunks field yields an empty chunk list, not a crash', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 0 });

      const result = await kbSearchExecutor('search_knowledge_base', { query: 'nothing here' });

      expect(result).toEqual({ chunks: [], query: 'nothing here' });
    });

    test('never passes rerank: true or omits the flag, even if the query is empty', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 0, chunks: [] });

      await kbSearchExecutor('search_knowledge_base', { query: '' });

      const args = mockSearchKnowledgeBase.mock.calls[0][0] as Record<string, unknown>;
      expect(args.rerank).toBe(false);
    });
  });
});
