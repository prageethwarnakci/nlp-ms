/**
 * Unit tests for the knowledge-rerank prompt's completeness instruction
 * (GitHub issue #145).
 *
 * Copilot gpt-5-mini answered the original prompt by returning only the
 * candidate(s) it judged relevant (typically one `{id, score: 1.0}` entry)
 * and silently omitting the rest, so `validateAndBuildScoreMap()` rejected
 * every response ("response is missing score(s) for candidate id(s)") and
 * reranking never succeeded on that model -- 7/7 rerank calls in the dev
 * pod log over 7 days, 5/5 direct reproductions on 2026-09-27. Appending an
 * explicit "every candidate needs an entry, non-relevant ones score low,
 * omitting is an error, expected array length is N" instruction produced
 * 5/5 complete responses on the same input.
 *
 * These tests pin that instruction in the rendered prompt (the real
 * prompts/knowledge-rerank.md, via the real loadPrompt()) so a future prompt
 * edit can't silently drop it. They do not -- and cannot, without a live
 * model -- assert the model's behaviour; the integration test in
 * tests/integration/tools/manage-knowledge.test.ts ("returns chunks sorted
 * descending by rerankScore") covers that end to end.
 */

import { describe, test, expect, vi } from 'vitest';
import type { AIProvider, AIResponse } from '../../../src/core/ai-provider.interface.js';
import { rerankCandidates } from '../../../src/tools/knowledge-rerank.js';

function capturingProvider(content: string): { provider: AIProvider; prompts: string[] } {
  const prompts: string[] = [];
  const provider = {
    sendMessage: vi.fn((prompt: string): Promise<AIResponse> => {
      prompts.push(prompt);
      return Promise.resolve({ content, usage: { input_tokens: 10, output_tokens: 10 } });
    }),
    isInitialized: () => true,
    getDefaultModel: () => 'fake-model',
    getProviderType: () => 'fake',
    getModelName: () => 'fake-model',
    toolLoop: vi.fn(),
  } as unknown as AIProvider;
  return { provider, prompts };
}

const THREE_CANDIDATES = [
  { id: 'chunk-1', content: 'Load balancers distribute traffic across backends.' },
  { id: 'chunk-2', content: 'Scope defines the network boundary for a service.' },
  { id: 'chunk-3', content: 'Garden vegetable rotation plans for next season.' },
];

const FIVE_CANDIDATES = [
  ...THREE_CANDIDATES,
  { id: 'chunk-4', content: 'Composting guidelines recommend turning the pile every two weeks.' },
  { id: 'chunk-5', content: 'Domains classify a document by subject area.' },
];

// The AI answers with the short key the prompt showed it (c1, c2, ...), not
// the chunk id (GitHub issue #348).
function fullResponse(candidates: { id: string }[]): string {
  return JSON.stringify(candidates.map((_c, i) => ({ id: `c${i + 1}`, score: i === 0 ? 1 : 0 })));
}

describe('knowledge-rerank prompt completeness instruction (issue #145)', () => {
  describe('Positive Cases', () => {
    test('rendered prompt tells the model that non-relevant candidates still need a low-score entry', async () => {
      const { provider, prompts } = capturingProvider(fullResponse(THREE_CANDIDATES));

      await rerankCandidates('load balancer configuration', THREE_CANDIDATES, provider);

      expect(prompts).toHaveLength(1);
      const prompt = prompts[0];
      // The instruction the model actually honoured in the live reproduction:
      // an explicit statement that omission is an error, and that irrelevant
      // candidates get a low score rather than being left out.
      expect(prompt).toMatch(/omitting a candidate is an error/i);
      expect(prompt).toMatch(/not relevant[^.]*still[^.]*(entry|score)/i);
    });

    test('rendered prompt states the exact expected array length for the candidate set', async () => {
      const { provider, prompts } = capturingProvider(fullResponse(THREE_CANDIDATES));

      await rerankCandidates('load balancer configuration', THREE_CANDIDATES, provider);

      expect(prompts[0]).toMatch(/exactly 3 entries/i);
    });

    test('expected array length tracks the candidate count, not a fixed number', async () => {
      const { provider, prompts } = capturingProvider(fullResponse(FIVE_CANDIDATES));

      await rerankCandidates('load balancer configuration', FIVE_CANDIDATES, provider);

      expect(prompts[0]).toMatch(/exactly 5 entries/i);
      expect(prompts[0]).not.toMatch(/exactly 3 entries/i);
    });

    test('every candidate still appears in the rendered prompt, under its short key, alongside the new instruction', async () => {
      // Since GitHub issue #348 a candidate is listed under a short key
      // (c1..cN), not its chunk id: the AI copied UUIDs back wrong.
      const { provider, prompts } = capturingProvider(fullResponse(FIVE_CANDIDATES));

      await rerankCandidates('load balancer configuration', FIVE_CANDIDATES, provider);

      FIVE_CANDIDATES.forEach((candidate, index) => {
        expect(prompts[0]).toContain(`### c${index + 1}\n\n${candidate.content}`);
        expect(prompts[0]).not.toContain(candidate.id);
      });
    });
  });

  describe('Negative Cases', () => {
    test('a partial response (the gpt-5-mini failure shape) is still rejected, not partially accepted', async () => {
      // The fix is to the prompt, not the validator: design.md Decision 3's
      // all-or-nothing rule must survive unchanged. A one-entry response for
      // a five-candidate set is exactly what gpt-5-mini returned live.
      const { provider } = capturingProvider(JSON.stringify([{ id: 'c1', score: 1.0 }]));

      const result = await rerankCandidates('load balancer configuration', FIVE_CANDIDATES, provider);

      expect(result).toBeNull();
    });

    test('the instruction is not rendered when there is nothing to rerank (0 or 1 candidates short-circuit without a prompt)', async () => {
      const { provider, prompts } = capturingProvider(fullResponse(THREE_CANDIDATES));

      await rerankCandidates('load balancer configuration', [THREE_CANDIDATES[0]], provider);
      await rerankCandidates('load balancer configuration', [], provider);

      expect(prompts).toHaveLength(0);
      expect(provider.sendMessage).not.toHaveBeenCalled();
    });
  });
});
