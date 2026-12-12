import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import type { NlpMs } from '../../../src/core/index.js';
import type { ToolLoopConfig, AgenticResult } from '../../../src/core/ai-provider.interface.js';

// ── Mocks (hoisted so vi.mock factories can reference them) ────────────────

const { mockSearchKnowledgeBase, mockIsPluginInitialized } = vi.hoisted(() => ({
  mockSearchKnowledgeBase: vi.fn(),
  mockIsPluginInitialized: vi.fn(),
}));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: mockSearchKnowledgeBase,
}));

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: mockIsPluginInitialized,
}));

import { z } from 'zod';
import { handleKnowledgeAskTool, KnowledgeAskInput, KNOWLEDGE_ASK_TOOL_OUTPUT_SCHEMA } from '../../../src/tools/knowledge-ask.js';
import { canaryError, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

/**
 * Builds a mock toolLoop that simulates the AI calling the search tool
 * `searchCalls` times (once per element), then returning `finalMessage`.
 * Mirrors how the real AI provider drives ToolLoopConfig.toolExecutor.
 */
function mockToolLoop(searchQueries: string[], finalMessage: string) {
  return vi.fn(async (config: ToolLoopConfig): Promise<AgenticResult> => {
    for (const query of searchQueries) {
      await config.toolExecutor('search_knowledge_base', { query });
    }
    return {
      finalMessage,
      iterations: searchQueries.length || 1,
      toolCallsExecuted: searchQueries.map((query) => ({ tool: 'search_knowledge_base', input: { query }, output: {} })),
    };
  });
}

function makeNlpMs(toolLoopImpl: ReturnType<typeof vi.fn>, isInitialized = true): NlpMs {
  return { ai: { isInitialized: vi.fn(() => isInitialized), toolLoop: toolLoopImpl } } as unknown as NlpMs;
}

function chunk(overrides: Partial<{ content: string; uri: string; score: number; chunkIndex: number; matchType: string; metadata: Record<string, unknown>; totalChunks: number; id: string }> = {}) {
  return {
    id: overrides.id ?? 'chunk-1',
    content: overrides.content ?? 'Some KB content.',
    uri: overrides.uri ?? 'https://x/doc.md',
    score: overrides.score ?? 0.9,
    matchType: overrides.matchType ?? 'semantic',
    metadata: overrides.metadata ?? {},
    chunkIndex: overrides.chunkIndex ?? 0,
    totalChunks: overrides.totalChunks ?? 1,
  };
}

const baseInput: KnowledgeAskInput = { query: 'What is the surgical slice availability target?' };

describe('handleKnowledgeAskTool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockIsPluginInitialized.mockReturnValue(true);
  });

  describe('Positive Cases', () => {
    test('returns {answer, sources, chunks} for a successful ask', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({
        success: true,
        totalMatches: 1,
        chunks: [chunk({ uri: 'https://x/surgical-slice/spec.md', content: 'Availability target is 99.99%.' })],
      });
      const nlpMs = makeNlpMs(mockToolLoop(['availability target'], 'The availability target is 99.99%.'));

      const result = await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-1');

      expect(result).toMatchObject({
        success: true,
        answer: 'The availability target is 99.99%.',
        sources: [{ uri: 'https://x/surgical-slice/spec.md' }],
        chunks: [{ content: 'Availability target is 99.99%.', uri: 'https://x/surgical-slice/spec.md', score: 0.9, chunkIndex: 0 }],
      });
    });

    test('deduplicates sources across multiple chunks sharing the same URI', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({
        success: true,
        totalMatches: 2,
        chunks: [
          chunk({ uri: 'https://x/doc.md', chunkIndex: 0, id: 'a' }),
          chunk({ uri: 'https://x/doc.md', chunkIndex: 1, id: 'b' }),
        ],
      });
      const nlpMs = makeNlpMs(mockToolLoop(['query'], 'answer'));

      const result = await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-2');

      expect(result.sources).toEqual([{ uri: 'https://x/doc.md' }]);
      expect(result.chunks).toHaveLength(2);
    });

    test('passes custom limit and uriFilter through to the search executor', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 0, chunks: [] });
      const nlpMs = makeNlpMs(mockToolLoop(['query'], 'answer'));

      await handleKnowledgeAskTool({ query: 'q', limit: 5, uriFilter: 'https://x/only-this.md' }, nlpMs, mockLogger, 'req-3');

      expect(mockSearchKnowledgeBase).toHaveBeenCalledWith({ query: 'query', limit: 5, uriFilter: 'https://x/only-this.md' });
    });

    test('aggregates chunks across multiple tool-loop iterations without duplicating identical (uri, chunkIndex) pairs', async () => {
      mockSearchKnowledgeBase
        .mockResolvedValueOnce({ success: true, totalMatches: 1, chunks: [chunk({ uri: 'https://x/a.md', chunkIndex: 0, id: 'a0' })] })
        .mockResolvedValueOnce({ success: true, totalMatches: 1, chunks: [chunk({ uri: 'https://x/a.md', chunkIndex: 0, id: 'a0-again' })] }) // same (uri, chunkIndex) — duplicate
        .mockResolvedValueOnce({ success: true, totalMatches: 1, chunks: [chunk({ uri: 'https://x/b.md', chunkIndex: 0, id: 'b0' })] });
      const nlpMs = makeNlpMs(mockToolLoop(['q1', 'q2', 'q3'], 'answer'));

      const result = await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-4');

      expect(result.chunks).toHaveLength(2);
      expect(result.sources).toEqual(expect.arrayContaining([{ uri: 'https://x/a.md' }, { uri: 'https://x/b.md' }]));
      expect(result.sources).toHaveLength(2);
    });

    test('defaults limit to 20 when omitted', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 0, chunks: [] });
      const nlpMs = makeNlpMs(mockToolLoop(['query'], 'answer'));

      await handleKnowledgeAskTool({ query: 'q' }, nlpMs, mockLogger, 'req-5');

      expect(mockSearchKnowledgeBase).toHaveBeenCalledWith(expect.objectContaining({ limit: 20 }));
    });

    test('passes a valid metadataFilter through to the search executor (PRD #108 Milestone 4)', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 0, chunks: [] });
      const nlpMs = makeNlpMs(mockToolLoop(['query'], 'answer'));

      await handleKnowledgeAskTool(
        { query: 'q', metadataFilter: { domain: 'network' } },
        nlpMs,
        mockLogger,
        'req-filter-1'
      );

      expect(mockSearchKnowledgeBase).toHaveBeenCalledWith(
        expect.objectContaining({ metadataFilter: { domain: 'network' } })
      );
    });
  });

  describe('Negative Cases', () => {
    test('missing query returns a structured BAD_REQUEST error, does not call the AI', async () => {
      const nlpMs = makeNlpMs(mockToolLoop([], ''));

      const result = await handleKnowledgeAskTool({} as KnowledgeAskInput, nlpMs, mockLogger, 'req-6');

      expect(result).toMatchObject({ success: false, error: { code: 'BAD_REQUEST' } });
      expect(nlpMs.ai!.toolLoop).not.toHaveBeenCalled();
    });

    test('empty/whitespace-only query returns BAD_REQUEST', async () => {
      const nlpMs = makeNlpMs(mockToolLoop([], ''));

      const result = await handleKnowledgeAskTool({ query: '   ' }, nlpMs, mockLogger, 'req-7');

      expect(result).toMatchObject({ success: false, error: { code: 'BAD_REQUEST' } });
    });

    test('non-string query returns BAD_REQUEST, does not throw', async () => {
      const nlpMs = makeNlpMs(mockToolLoop([], ''));

      const result = await handleKnowledgeAskTool({ query: 42 as unknown as string }, nlpMs, mockLogger, 'req-8');

      expect(result).toMatchObject({ success: false, error: { code: 'BAD_REQUEST' } });
    });

    test.each([0, -1, 1.5, 'ten' as unknown as number])('invalid limit %p returns INVALID_PARAMETER', async (badLimit) => {
      const nlpMs = makeNlpMs(mockToolLoop([], ''));

      const result = await handleKnowledgeAskTool({ query: 'q', limit: badLimit }, nlpMs, mockLogger, 'req-9');

      expect(result).toMatchObject({ success: false, error: { code: 'INVALID_PARAMETER' } });
    });

    test('nlpMs is null returns AI_NOT_CONFIGURED, does not throw', async () => {
      const result = await handleKnowledgeAskTool(baseInput, null, mockLogger, 'req-10');

      expect(result).toMatchObject({ success: false, error: { code: 'AI_NOT_CONFIGURED' } });
    });

    test('an invalid metadataFilter returns a structured error before the AI/search is invoked (PRD #108 Milestone 4)', async () => {
      const nlpMs = makeNlpMs(mockToolLoop([], ''));

      const result = await handleKnowledgeAskTool(
        { query: 'q', metadataFilter: { owner: 'team-a' } as any },
        nlpMs,
        mockLogger,
        'req-filter-invalid'
      );

      expect(result).toMatchObject({ success: false, error: { code: 'INVALID_FILTER' } });
      expect(nlpMs.ai!.toolLoop).not.toHaveBeenCalled();
      expect(mockSearchKnowledgeBase).not.toHaveBeenCalled();
    });

    test('AI provider not initialized returns AI_NOT_CONFIGURED', async () => {
      const nlpMs = makeNlpMs(mockToolLoop([], ''), false);

      const result = await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-11');

      expect(result).toMatchObject({ success: false, error: { code: 'AI_NOT_CONFIGURED' } });
      expect(nlpMs.ai!.toolLoop).not.toHaveBeenCalled();
    });

    test('plugin system not initialized returns PLUGIN_UNAVAILABLE', async () => {
      mockIsPluginInitialized.mockReturnValue(false);
      const nlpMs = makeNlpMs(mockToolLoop([], ''));

      const result = await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-12');

      expect(result).toMatchObject({ success: false, error: { code: 'PLUGIN_UNAVAILABLE' } });
      expect(nlpMs.ai!.toolLoop).not.toHaveBeenCalled();
    });

    test('search tool executor failure is surfaced to the AI as a tool result, not thrown', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: false, totalMatches: 0, chunks: [], error: 'Qdrant unavailable' });
      const nlpMs = makeNlpMs(mockToolLoop(['query'], 'I could not find an answer.'));

      const result = await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-13');

      expect(result.success).toBe(true);
      expect(result.answer).toBe('I could not find an answer.');
      expect(result.chunks).toEqual([]);
    });

    // GitHub issue #375: the exception's text used to be returned in `details.error` (and forwarded by POST
    // /api/v1/nlp/queries). It is logged server-side only; `details.error` is a fixed text naming the requestId.
    test('an unexpected exception during the tool loop returns a structured SYNTHESIS_ERROR, not a throw, without its text', async () => {
      const nlpMs = makeNlpMs(vi.fn().mockRejectedValue(canaryError()));

      const result = await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-14');

      expect(result).toEqual({
        success: false,
        error: {
          code: 'SYNTHESIS_ERROR',
          message: 'Failed to process knowledge ask request',
          details: { error: 'An unexpected error occurred while answering the question (requestId req-14)' },
        },
      });
      expectNoCanaryIn(result);
      expectCanaryLogged(mockLogger, 'Knowledge ask request failed', { requestId: 'req-14' });
    });

    // vercel-provider.ts's toolLoop catches its own internal errors (e.g. an
    // AI SDK APICallError from a live 403/429) rather than letting the
    // promise reject -- it returns a *resolved* AgenticResult with
    // status:'failed' and finalMessage "Error during investigation:
    // <message>" instead. Confirmed live 2026-07-22: askQueries returned
    // that raw string as `answer` with success:true, even though the search
    // itself (and its chunks) succeeded fine -- the only thing that failed
    // was AI's answer synthesis on top.
    test('AI toolLoop status:\'failed\' (internal error caught, not rethrown) degrades gracefully: chunks/sources still returned, answer reflects the real failure instead of the raw error text', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({
        success: true,
        totalMatches: 1,
        chunks: [chunk({ uri: 'https://x/load-balancer/spec.md', content: 'load balancer aliases: LB, ALB' })],
      });
      const toolLoop = vi.fn(async (config: ToolLoopConfig): Promise<AgenticResult> => {
        await config.toolExecutor('search_knowledge_base', { query: 'load balancer aliases' });
        return {
          finalMessage: 'Error during investigation: Forbidden',
          iterations: 1,
          toolCallsExecuted: [{ tool: 'search_knowledge_base', input: { query: 'load balancer aliases' }, output: {} }],
          status: 'failed',
          completionReason: 'error',
        };
      });
      const nlpMs = makeNlpMs(toolLoop);

      const result = await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-15');

      expect(result.success).toBe(true);
      expect(result.chunks).toHaveLength(1);
      expect(result.sources).toEqual([{ uri: 'https://x/load-balancer/spec.md' }]);
      expect(result.answer).not.toBe('Error during investigation: Forbidden');
      // GitHub issue #385: the provider's text is logged only; the answer names the requestId in its place.
      expect(result.answer).toBe(
        'AI answer synthesis failed (An unexpected error occurred while synthesizing the answer (requestId req-15)). ' +
          'Returning matched knowledge base chunks below.'
      );
    });

    // 2026-09-14: confirmed live the same transient-403 symptom already
    // fixed for resolveIntent's own toolLoop call (PR #131) also hits this
    // call site (CI run 34761349296) -- both now share toolLoopWithRetry()
    // (tests/unit/core/tool-loop-retry.test.ts covers the retry/classification
    // logic itself in full; these two tests only confirm the wiring here).
    test('a retryable status:\'failed\' (403) succeeds on a later attempt: full answer, not a degraded one', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({
        success: true,
        totalMatches: 1,
        chunks: [chunk({ uri: 'https://x/load-balancer/spec.md', content: 'load balancer aliases: LB, ALB' })],
      });
      const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>()
        .mockResolvedValueOnce({
          finalMessage: 'Error during investigation: Forbidden',
          iterations: 0,
          toolCallsExecuted: [],
          status: 'failed',
          completionReason: 'error',
          errorStatusCode: 403,
        })
        .mockResolvedValueOnce({ finalMessage: 'The load balancer is aliased as LB or ALB.', iterations: 1, toolCallsExecuted: [] });
      const nlpMs = makeNlpMs(toolLoop);

      const result = await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-16');

      expect(result.answer).toBe('The load balancer is aliased as LB or ALB.');
      expect(toolLoop).toHaveBeenCalledTimes(2);
    });

    test('a non-retryable status:\'failed\' (400) is not retried: toolLoop called exactly once', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 0, chunks: [] });
      const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>().mockResolvedValue({
        finalMessage: 'Error during investigation: Bad Request',
        iterations: 0,
        toolCallsExecuted: [],
        status: 'failed',
        completionReason: 'error',
        errorStatusCode: 400,
      });
      const nlpMs = makeNlpMs(toolLoop);

      await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-17');

      expect(toolLoop).toHaveBeenCalledTimes(1);
    });
  });
});

/**
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length, design D5): a caller's query is at most
 * 2,000 characters as received. A longer one gets QUERY_TOO_LONG before any AI call or search, and no log line carries
 * its text. The limit is written out, not read from the module. The AI's own sub-queries are internal searches and are
 * not subject to it.
 */
describe('handleKnowledgeAskTool refuses a query over 2,000 characters (#345)', () => {
  const LIMIT = 2000;
  const CANARY = 'ASKQUERYCANARY';
  const queryOfLength = (length: number) => `${CANARY} ${'q'.repeat(length - CANARY.length - 1)}`;
  const tooLong = (length: number) => ({
    success: false,
    error: {
      code: 'QUERY_TOO_LONG',
      message: `The query is ${length} characters long; at most ${LIMIT} are accepted. Please shorten it.`,
      details: { queryLength: length, maxLength: LIMIT },
    },
  });
  const logged = () =>
    (['debug', 'info', 'warn', 'error', 'fatal'] as const)
      .flatMap((level) => vi.mocked(mockLogger[level]).mock.calls.map((call) => JSON.stringify(call)))
      .join('\n');

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsPluginInitialized.mockReturnValue(true);
  });

  test('a 2,001-character query gets QUERY_TOO_LONG with its length and the limit, and no AI call or search runs', async () => {
    const nlpMs = makeNlpMs(mockToolLoop(['query'], 'answer'));

    const result = await handleKnowledgeAskTool({ query: queryOfLength(LIMIT + 1) }, nlpMs, mockLogger, 'req-query-length');

    expect(result).toEqual(tooLong(LIMIT + 1));
    expect(nlpMs.ai!.toolLoop).not.toHaveBeenCalled();
    expect(mockSearchKnowledgeBase).not.toHaveBeenCalled();
  });

  test('the refusal passes the MCP output schema', async () => {
    const result = await handleKnowledgeAskTool({ query: queryOfLength(LIMIT + 1) }, makeNlpMs(mockToolLoop([], '')), mockLogger, 'req-query-length');

    expect(z.object(KNOWLEDGE_ASK_TOOL_OUTPUT_SCHEMA).safeParse(result).success).toBe(true);
  });

  test('no log line carries the refused query\'s text; the refusal is logged with its length', async () => {
    await handleKnowledgeAskTool({ query: queryOfLength(LIMIT + 1) }, makeNlpMs(mockToolLoop([], '')), mockLogger, 'req-query-length');

    expect(logged()).not.toContain(CANARY);
    expect(mockLogger.warn).toHaveBeenCalledWith('Knowledge ask rejected: query too long', {
      requestId: 'req-query-length',
      queryLength: LIMIT + 1,
      maxLength: LIMIT,
    });
  });

  test('the query is measured as received: surrounding whitespace counts', async () => {
    const result = await handleKnowledgeAskTool({ query: `${'q'.repeat(LIMIT)} ` }, makeNlpMs(mockToolLoop([], '')), mockLogger, 'req-query-length');

    expect(result).toEqual(tooLong(LIMIT + 1));
  });

  test('it is checked before the metadata filter: an over-long query with an invalid filter gets QUERY_TOO_LONG', async () => {
    const result = await handleKnowledgeAskTool(
      { query: queryOfLength(LIMIT + 1), metadataFilter: { owner: 'team-a' } as unknown as KnowledgeAskInput['metadataFilter'] },
      makeNlpMs(mockToolLoop([], '')),
      mockLogger,
      'req-query-length'
    );

    expect(result).toMatchObject({ success: false, error: { code: 'QUERY_TOO_LONG' } });
  });

  test('a missing or empty query keeps BAD_REQUEST', async () => {
    const result = await handleKnowledgeAskTool({ query: '   ' }, makeNlpMs(mockToolLoop([], '')), mockLogger, 'req-query-length');

    expect(result).toMatchObject({ success: false, error: { code: 'BAD_REQUEST' } });
  });

  test('a query of exactly 2,000 characters is answered as before', async () => {
    mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 0, chunks: [] });
    const nlpMs = makeNlpMs(mockToolLoop(['sub-query'], 'answer'));

    const result = await handleKnowledgeAskTool({ query: queryOfLength(LIMIT) }, nlpMs, mockLogger, 'req-query-length');

    expect(result).toMatchObject({ success: true, answer: 'answer' });
    expect(nlpMs.ai!.toolLoop).toHaveBeenCalledTimes(1);
  });

  test('the AI\'s own sub-queries are internal searches: one longer than 2,000 characters is still searched', async () => {
    mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 0, chunks: [] });
    const longSubQuery = 's'.repeat(LIMIT + 500);
    const nlpMs = makeNlpMs(mockToolLoop([longSubQuery], 'answer'));

    const result = await handleKnowledgeAskTool(baseInput, nlpMs, mockLogger, 'req-query-length');

    expect(result.success).toBe(true);
    expect(mockSearchKnowledgeBase).toHaveBeenCalledWith(expect.objectContaining({ query: longSubQuery }));
  });
});
