/**
 * askQueries keeps the AI provider's and the plugin's text out of what it answers (GitHub issue #385).
 *
 * Path 4, the degraded answer: when answer synthesis fails, the AI tool loop resolves with status 'failed' and the
 * provider's text in finalMessage (`Error during investigation: <message>`), and `answer` was
 * `AI answer synthesis failed (<finalMessage>). ...`. The answer keeps its place, its prefix and the chunks and sources the
 * search found; the provider's text is replaced by a fixed text naming the requestId and reaches the server log only.
 *
 * Path 1, the search tool's error result: the AI's search tool handed the AI the plugin's error text, which the AI could
 * repeat in its answer. The tool now hands it a fixed text naming the requestId, and logs the plugin's text; the service's
 * own reasons ("Plugin system not available") still reach the AI as they are.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import type { NlpMs } from '../../../src/core/index.js';
import type { AgenticResult, ToolLoopConfig } from '../../../src/core/ai-provider.interface.js';

const { mockSearchKnowledgeBase } = vi.hoisted(() => ({ mockSearchKnowledgeBase: vi.fn() }));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: mockSearchKnowledgeBase,
}));

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(() => true),
}));

import { handleKnowledgeAskTool } from '../../../src/tools/knowledge-ask.js';
import { CANARY_TEXT, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';

const REQUEST_ID = 'req-385';
const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const CHUNK = { id: 'c1', content: 'Availability target is 99.99%.', uri: 'https://x/spec.md', score: 0.9, chunkIndex: 0, totalChunks: 1, matchType: 'semantic', metadata: {} };

/** An AI tool loop that searches once, records what the search tool answered, and then ends with `outcome`. */
function aiThatSearchesThen(outcome: Partial<AgenticResult>, seen: unknown[] = []): NlpMs {
  const toolLoop = vi.fn(async (config: ToolLoopConfig): Promise<AgenticResult> => {
    seen.push(await config.toolExecutor('search_knowledge_base', { query: 'availability target' }));
    return { finalMessage: 'The availability target is 99.99%.', iterations: 1, toolCallsExecuted: [], ...outcome } as AgenticResult;
  });
  return { ai: { isInitialized: () => true, toolLoop } } as unknown as NlpMs;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSearchKnowledgeBase.mockResolvedValue({ success: true, totalMatches: 1, chunks: [CHUNK] });
});

describe('the degraded answer, when the AI cannot synthesize one', () => {
  const failedSynthesis = { status: 'failed', completionReason: 'error', finalMessage: `Error during investigation: ${CANARY_TEXT}` } as const;

  test('keeps the chunks and sources, and answers a fixed text naming the requestId in place of the provider\'s text', async () => {
    const result = await handleKnowledgeAskTool({ query: 'What is the availability target?' }, aiThatSearchesThen(failedSynthesis), logger, REQUEST_ID);

    expect(result).toEqual({
      success: true,
      answer:
        `AI answer synthesis failed (An unexpected error occurred while synthesizing the answer (requestId ${REQUEST_ID})). ` +
        'Returning matched knowledge base chunks below.',
      sources: [{ uri: 'https://x/spec.md' }],
      chunks: [{ content: CHUNK.content, uri: CHUNK.uri, score: 0.9, chunkIndex: 0 }],
    });
  });

  test("keeps the provider's text out of the answer, and logs it", async () => {
    const result = await handleKnowledgeAskTool({ query: 'What is the availability target?' }, aiThatSearchesThen(failedSynthesis), logger, REQUEST_ID);

    expectNoCanaryIn(result);
    expectCanaryLogged(
      logger,
      'Knowledge ask AI synthesis failed — returning search chunks without a synthesized answer',
      { requestId: REQUEST_ID },
      'string'
    );
  });

  test('a synthesized answer is still returned as it is', async () => {
    const result = await handleKnowledgeAskTool({ query: 'What is the availability target?' }, aiThatSearchesThen({}), logger, REQUEST_ID);

    expect(result).toMatchObject({ success: true, answer: 'The availability target is 99.99%.' });
  });
});

describe('the search tool the AI calls, when the plugin answers with an error', () => {
  test("hands the AI a fixed error naming the requestId, not the plugin's text, and logs it", async () => {
    mockSearchKnowledgeBase.mockResolvedValue({ success: false, chunks: [], totalMatches: 0, error: CANARY_TEXT, errorFromPlugin: true });
    const seen: unknown[] = [];

    await handleKnowledgeAskTool({ query: 'What is the availability target?' }, aiThatSearchesThen({}, seen), logger, REQUEST_ID);

    expect(seen).toEqual([
      {
        success: false,
        error: `An unexpected error occurred while searching the knowledge base (requestId ${REQUEST_ID})`,
        message: 'Search failed',
      },
    ]);
    expectNoCanaryIn(seen);
    expectCanaryLogged(logger, 'Knowledge ask search failed', { requestId: REQUEST_ID }, 'string');
  });

  test("still hands the AI the service's own reason as it is", async () => {
    mockSearchKnowledgeBase.mockResolvedValue({ success: false, chunks: [], totalMatches: 0, error: 'Plugin system not available' });
    const seen: unknown[] = [];

    await handleKnowledgeAskTool({ query: 'What is the availability target?' }, aiThatSearchesThen({}, seen), logger, REQUEST_ID);

    expect(seen).toEqual([{ success: false, error: 'Plugin system not available', message: 'Search failed' }]);
    expect(logger.error).not.toHaveBeenCalled();
  });
});
