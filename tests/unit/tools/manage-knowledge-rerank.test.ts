/**
 * Unit tests: LLM-based candidate reranking helper (PRD #108 Milestone 5).
 *
 * Covers `rerankCandidates()` per
 * openspec/changes/archive/2026-09-15-okf-hybrid-retrieval-reranking/{design,tasks}.md Task 1.2:
 * successful reranking, every malformed-response shape treated as a full
 * failure (design.md Decision 3's exact-validation rule), AI provider
 * rejection, a deterministic timeout via the actual Promise.race path
 * (design.md Decision 2), and the 0/1-candidate short-circuit (design.md
 * Risk 1 — nothing to reorder, so no AI call is made at all).
 *
 * Since GitHub issue #348 the prompt shows each candidate to the AI under a
 * short per-request key (`c1` for the first candidate, `c2` for the second,
 * ...) instead of its chunk id, and the AI answers with those keys. So the
 * AI's answers below use `c1`..`c3` while the returned Map is keyed by the
 * chunk ids `chunk-1`..`chunk-3`. Decision 3's rules apply to the keys: an
 * unknown, missing or duplicate key fails the whole rerank. The
 * "Short per-request keys" block pins the mapping itself.
 */

import { describe, test, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import type { AIProvider, AIResponse } from '../../../src/core/ai-provider.interface.js';
import * as sharedPromptLoader from '../../../src/core/shared-prompt-loader.js';

// Spies on the real implementation by default (every existing test below
// still loads the actual prompts/knowledge-rerank.md file) -- only the
// dedicated CR-001 test overrides it with mockImplementationOnce to throw.
vi.mock('../../../src/core/shared-prompt-loader.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/core/shared-prompt-loader.js')>();
  return { ...actual, loadPrompt: vi.fn(actual.loadPrompt) };
});

import { rerankCandidates, RERANK_TIMEOUT_MS } from '../../../src/tools/knowledge-rerank.js';

function mockProvider(impl: () => Promise<AIResponse>): AIProvider {
  return {
    sendMessage: vi.fn(impl),
    isInitialized: () => true,
    getDefaultModel: () => 'fake-model',
    getProviderType: () => 'fake',
    getModelName: () => 'fake-model',
    toolLoop: vi.fn(),
  } as unknown as AIProvider;
}

function aiResponse(content: string): AIResponse {
  return { content, usage: { input_tokens: 10, output_tokens: 10 } };
}

const CANDIDATES = [
  { id: 'chunk-1', content: 'Load balancers distribute traffic across backends.' },
  { id: 'chunk-2', content: 'Scope defines the network boundary for a service.' },
  { id: 'chunk-3', content: 'Domains classify a document by subject area.' },
];

describe('rerankCandidates', () => {
  describe('Positive Cases', () => {
    test('returns a Map of id -> score for a valid [{id, score}] response', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: 0.9 },
              { id: 'c2', score: 0.4 },
              { id: 'c3', score: 0.1 },
            ])
          )
        )
      );

      const result = await rerankCandidates('load balancer configuration', CANDIDATES, provider);

      expect(result).toBeInstanceOf(Map);
      expect(result?.get('chunk-1')).toBe(0.9);
      expect(result?.get('chunk-2')).toBe(0.4);
      expect(result?.get('chunk-3')).toBe(0.1);
      expect(result?.size).toBe(3);
      expect(provider.sendMessage).toHaveBeenCalledTimes(1);
    });

    test('accepts boundary scores of exactly 0 and 1', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: 1 },
              { id: 'c2', score: 0 },
              { id: 'c3', score: 0.5 },
            ])
          )
        )
      );

      const result = await rerankCandidates('query', CANDIDATES, provider);

      expect(result?.get('chunk-1')).toBe(1);
      expect(result?.get('chunk-2')).toBe(0);
    });
  });

  describe('Negative Cases — malformed response shapes (each returns null, never throws)', () => {
    test('missing candidate ID returns null', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: 0.9 },
              { id: 'c2', score: 0.4 },
              // c3 (chunk-3) missing
            ])
          )
        )
      );

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();
    });

    test('duplicate candidate ID returns null', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: 0.9 },
              { id: 'c1', score: 0.1 },
              { id: 'c2', score: 0.4 },
              { id: 'c3', score: 0.2 },
            ])
          )
        )
      );

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();
    });

    test('unrecognized ID not in the candidate set returns null', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: 0.9 },
              { id: 'c2', score: 0.4 },
              { id: 'chunk-unknown', score: 0.2 },
            ])
          )
        )
      );

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();
    });

    test('non-numeric score (string) returns null', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: '0.9' },
              { id: 'c2', score: 0.4 },
              { id: 'c3', score: 0.1 },
            ])
          )
        )
      );

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();
    });

    test.each([-0.1, 1.5])('score outside [0, 1] (%s) returns null', async (badScore) => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: badScore },
              { id: 'c2', score: 0.4 },
              { id: 'c3', score: 0.1 },
            ])
          )
        )
      );

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();
    });

    test('Infinity score returns null', async () => {
      // Built via a JS-eval-free JSON string since JSON.stringify(Infinity) -> "null";
      // hand-construct the payload text to exercise the actual Infinity value.
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            '[{"id":"c1","score":Infinity},{"id":"c2","score":0.4},{"id":"c3","score":0.1}]'
          )
        )
      );

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();
    });

    test('NaN score returns null', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            '[{"id":"c1","score":NaN},{"id":"c2","score":0.4},{"id":"c3","score":0.1}]'
          )
        )
      );

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();
    });

    test('response that is not valid JSON at all returns null', async () => {
      const provider = mockProvider(() => Promise.resolve(aiResponse('this is not json at all')));

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();
    });
  });

  describe('Negative Cases — provider failure', () => {
    test('AI provider rejection returns null, never throws', async () => {
      const provider = mockProvider(() => Promise.reject(new Error('provider unavailable')));

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();
    });
  });

  describe('Negative Cases — prompt load failure (CR-001, codex review, PR #129)', () => {
    test('loadPrompt() throwing returns null, never throws, without calling the AI provider', async () => {
      vi.mocked(sharedPromptLoader.loadPrompt).mockImplementationOnce(() => {
        throw new Error('prompt not found: knowledge-rerank');
      });
      const provider = mockProvider(() => Promise.resolve(aiResponse('[]')));

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();
      expect(provider.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('Negative Cases — timeout (design.md Decision 2, actual Promise.race path)', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    test('resolves to null once RERANK_TIMEOUT_MS elapses without the provider ever resolving', async () => {
      // A deliberately never-resolving deferred promise — the helper must
      // still resolve via the timeout side of Promise.race, not by the
      // provider promise settling (that's the rejected-promise case above,
      // a different code path per design.md Decision 2).
      const provider = mockProvider(() => new Promise<AIResponse>(() => {}));

      const resultPromise = rerankCandidates('query', CANDIDATES, provider);
      await vi.advanceTimersByTimeAsync(RERANK_TIMEOUT_MS);

      await expect(resultPromise).resolves.toBeNull();
    });
  });

  // GitHub issue #242 item 3; OpenSpec change cancel-kb-work-when-caller-moves-on
  // (design D4), requirement "A reranking call that times out is cancelled, not
  // left running". `rerankCandidates` hands the provider an AbortSignal as the
  // fourth argument of `sendMessage` (`options.abortSignal`) and aborts it when
  // RERANK_TIMEOUT_MS elapses; the Promise.race stays as the backstop for a
  // provider that ignores the signal. The fail-open contract (null, never
  // throws) and the timeout value are unchanged.
  describe('Abort of the provider call when the timeout elapses (issue #242, design D4)', () => {
    let warnSpy: MockInstance<typeof console.warn>;

    beforeEach(() => {
      vi.useFakeTimers();
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      warnSpy.mockRestore();
      vi.useRealTimers();
    });

    // A provider whose behavior is chosen per case and that records the
    // arguments `sendMessage` received, so the tests can read the signal.
    function recordingProvider(impl: (signal: AbortSignal | undefined) => Promise<AIResponse>) {
      const sendMessage = vi.fn(
        (_message: string, _operation?: string, _evaluationContext?: unknown, options?: { abortSignal?: AbortSignal }) =>
          impl(options?.abortSignal)
      );
      const provider = {
        sendMessage,
        isInitialized: () => true,
        getDefaultModel: () => 'fake-model',
        getProviderType: () => 'fake',
        getModelName: () => 'fake-model',
        toolLoop: vi.fn(),
      } as unknown as AIProvider;
      return { provider, sendMessage };
    }

    // The signal the provider was given; failing here (not on a later
    // `.aborted` of undefined) is the signature of "no signal was passed".
    function signalGivenTo(sendMessage: { mock: { calls: unknown[][] } }): AbortSignal {
      expect(sendMessage.mock.calls).toHaveLength(1);
      const options = sendMessage.mock.calls[0][3] as { abortSignal?: AbortSignal } | undefined;
      expect(options?.abortSignal).toBeInstanceOf(AbortSignal);
      return options!.abortSignal as AbortSignal;
    }

    const validScores = () =>
      aiResponse(
        JSON.stringify([
          { id: 'c1', score: 0.9 },
          { id: 'c2', score: 0.4 },
          { id: 'c3', score: 0.1 },
        ])
      );

    test('passes the operation name and an AbortSignal, as the fourth argument, to sendMessage', async () => {
      const { provider, sendMessage } = recordingProvider(() => Promise.resolve(validScores()));

      await rerankCandidates('query', CANDIDATES, provider);

      const call = sendMessage.mock.calls[0];
      expect(call[0]).toEqual(expect.any(String));
      expect(call[1]).toBe('knowledge-rerank');
      expect(call[2]).toBeUndefined();
      expect(call[3]).toEqual({ abortSignal: expect.any(AbortSignal) });
    });

    test('aborts the signal the provider received when RERANK_TIMEOUT_MS elapses, and resolves to null', async () => {
      const { provider, sendMessage } = recordingProvider(() => new Promise<AIResponse>(() => {}));

      const resultPromise = rerankCandidates('query', CANDIDATES, provider);
      await vi.advanceTimersByTimeAsync(RERANK_TIMEOUT_MS - 1);

      // Not before the timeout.
      const signal = signalGivenTo(sendMessage);
      expect(signal.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(1);

      expect(signal.aborted).toBe(true);
      await expect(resultPromise).resolves.toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      expect(sendMessage).toHaveBeenCalledTimes(1);
    });

    test('a provider that honors the signal by rejecting still yields null, and the logged reason is the timeout, not the abort', async () => {
      const { provider, sendMessage } = recordingProvider(
        (signal) =>
          new Promise<AIResponse>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')));
          })
      );

      const resultPromise = rerankCandidates('query', CANDIDATES, provider);
      await vi.advanceTimersByTimeAsync(RERANK_TIMEOUT_MS);

      expect(signalGivenTo(sendMessage).aborted).toBe(true);
      await expect(resultPromise).resolves.toBeNull();
      const failureLogs = warnSpy.mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes('Knowledge reranking failed'));
      expect(failureLogs).toHaveLength(1);
      expect(failureLogs[0]).toContain('timed out');
    });

    test('a provider that ignores the signal and never answers still yields null exactly at the timeout', async () => {
      const { provider } = recordingProvider(() => new Promise<AIResponse>(() => {}));
      const state = { settled: false };

      const resultPromise = rerankCandidates('query', CANDIDATES, provider).then((result) => {
        state.settled = true;
        return result;
      });
      await vi.advanceTimersByTimeAsync(RERANK_TIMEOUT_MS - 1);
      expect(state.settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);

      await expect(resultPromise).resolves.toBeNull();
      expect(state.settled).toBe(true);
    });

    test('a provider that answers in time is never aborted, and no timer is left pending', async () => {
      const { provider, sendMessage } = recordingProvider(() => Promise.resolve(validScores()));

      const result = await rerankCandidates('query', CANDIDATES, provider);

      expect(result).toBeInstanceOf(Map);
      expect(result?.get('chunk-1')).toBe(0.9);
      const signal = signalGivenTo(sendMessage);
      expect(signal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      // Running the clock far past the timeout changes nothing: the timeout
      // was cleared when the call settled.
      await vi.advanceTimersByTimeAsync(RERANK_TIMEOUT_MS * 2);
      expect(signal.aborted).toBe(false);
    });

    test.each([
      { outcome: 'rejects', impl: () => Promise.reject(new Error('provider unavailable')) },
      {
        outcome: 'returns a score list with a missing id',
        impl: () =>
          Promise.resolve(
            aiResponse(
              JSON.stringify([
                { id: 'c1', score: 0.9 },
                { id: 'c2', score: 0.4 },
              ])
            )
          ),
      },
      { outcome: 'returns text that is not JSON', impl: () => Promise.resolve(aiResponse('this is not json at all')) },
    ])('a provider that $outcome before the timeout yields null and is not aborted by the timeout', async ({ impl }) => {
      const { provider, sendMessage } = recordingProvider(impl);

      const result = await rerankCandidates('query', CANDIDATES, provider);

      expect(result).toBeNull();
      const signal = signalGivenTo(sendMessage);
      expect(signal.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(RERANK_TIMEOUT_MS * 2);
      expect(signal.aborted).toBe(false);
    });

    test('RERANK_TIMEOUT_MS is unchanged at 30000', () => {
      expect(RERANK_TIMEOUT_MS).toBe(30000);
    });
  });

  describe('Negative Cases — nothing to reorder (design.md Risk 1)', () => {
    test('0 candidates returns null without calling the AI provider', async () => {
      const provider = mockProvider(() => Promise.resolve(aiResponse('[]')));

      const result = await rerankCandidates('query', [], provider);

      expect(result).toBeNull();
      expect(provider.sendMessage).not.toHaveBeenCalled();
    });

    test('1 candidate returns null without calling the AI provider', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(aiResponse(JSON.stringify([{ id: 'c1', score: 1 }])))
      );

      const result = await rerankCandidates('query', [CANDIDATES[0]], provider);

      expect(result).toBeNull();
      expect(provider.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('Diagnostic logging on validation failure (2026-09-16, session follow-up)', () => {
    // The 4 live occurrences this session (chunk[0].rerankScore missing,
    // fast completion well under RERANK_TIMEOUT_MS) landed in this branch
    // -- a syntactically-valid AI response that fails semantic validation
    // -- which previously logged zero detail beyond "validation failed".
    // Every other fail-open path (provider error, timeout, unparseable
    // JSON) already logs a real error.message; these tests pin that this
    // path now logs an equally specific, actionable reason.
    let warnSpy: MockInstance<typeof console.warn>;

    beforeEach(() => {
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    test('an unrecognized candidate id names the offending id in the logged reason', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: 0.9 },
              { id: 'c2', score: 0.4 },
              { id: 'not-a-real-candidate', score: 0.1 },
            ])
          )
        )
      );

      const result = await rerankCandidates('query', CANDIDATES, provider);

      expect(result).toBeNull();
      // ConsoleLogger.warn(message, data) pre-formats everything into a
      // single string argument passed to console.warn (message + a
      // trailing JSON.stringify(data)) -- assert on that combined string
      // rather than a separate data argument.
      const logLine = warnSpy.mock.calls
        .map(([msg]) => String(msg))
        .find((msg) => msg.includes('AI response failed validation'));
      expect(logLine).toContain('not-a-real-candidate');
      expect(logLine).toContain('"candidateCount":3');
    });

    test('a response missing a candidate score names the missing id(s) in the logged reason', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: 0.9 },
              { id: 'c2', score: 0.4 },
              // c3 (chunk-3) omitted entirely
            ])
          )
        )
      );

      const result = await rerankCandidates('query', CANDIDATES, provider);

      expect(result).toBeNull();
      const logLine = warnSpy.mock.calls
        .map(([msg]) => String(msg))
        .find((msg) => msg.includes('AI response failed validation'));
      // Both the key the AI was asked for and the chunk it stands for, so
      // the log names the lost chunk, not just a per-request key.
      expect(logLine).toContain('c3');
      expect(logLine).toContain('chunk-3');
    });

    test('a successful rerank logs nothing', async () => {
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: 0.9 },
              { id: 'c2', score: 0.4 },
              { id: 'c3', score: 0.1 },
            ])
          )
        )
      );

      const result = await rerankCandidates('query', CANDIDATES, provider);

      expect(result).toBeInstanceOf(Map);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    test('an oversized unrecognized id in the response does not blow past the bounded log preview (CR-001, codex review, PR #139)', async () => {
      // Candidate content/response text is untrusted AI-response data
      // (design.md: candidate chunks come from the KB, but the AI's own
      // response is model-controlled). Before this fix, an unrecognized
      // "id" this long was interpolated into `failureReason` verbatim,
      // defeating the 500-char `responsePreview` bound already applied at
      // the rerankCandidates() call site and risking log-flooding / secret
      // exfiltration via an oversized/crafted id.
      const oversizedId = 'x'.repeat(10_000);
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1', score: 0.9 },
              { id: 'c2', score: 0.4 },
              { id: oversizedId, score: 0.1 },
            ])
          )
        )
      );

      const result = await rerankCandidates('query', CANDIDATES, provider);

      expect(result).toBeNull();
      const logLine = warnSpy.mock.calls
        .map(([msg]) => String(msg))
        .find((msg) => msg.includes('AI response failed validation'));
      expect(logLine).toBeDefined();
      expect(logLine!.length).toBeLessThan(1000);
      expect(logLine).toContain('...(truncated)');
      expect(logLine).not.toContain(oversizedId);
    });

    test('a response entry with a missing score fails open and logs the reason, rather than throwing (CR-003, codex review, PR #139)', async () => {
      // `{ id: 'c1' }` has no "score" key at all, so it destructures to
      // `score === undefined`. JSON.stringify(undefined) returns the
      // `undefined` *value*, not a string -- boundedPreview() previously
      // called .length on that undefined result and threw, turning a
      // syntactically-valid-but-incomplete AI response into an unhandled
      // exception instead of the designed fail-open null.
      const provider = mockProvider(() =>
        Promise.resolve(
          aiResponse(
            JSON.stringify([
              { id: 'c1' },
              { id: 'c2', score: 0.4 },
              { id: 'c3', score: 0.1 },
            ])
          )
        )
      );

      await expect(rerankCandidates('query', CANDIDATES, provider)).resolves.toBeNull();

      const logLine = warnSpy.mock.calls
        .map(([msg]) => String(msg))
        .find((msg) => msg.includes('AI response failed validation'));
      expect(logLine).toContain('invalid score');
    });
  });

  // GitHub issue #348. The prompt used to show each candidate under its full
  // chunk UUID and ask the AI to copy it back; one mistyped UUID out of ten
  // failed validation and the whole search fell back to vector order. The AI
  // now sees short per-request keys (c1..cN, in candidate order) and the
  // reranker maps them back to chunk ids. Decision 3 is unchanged and applies
  // to the keys: no unknown, missing or duplicate key, and no partial answer.
  describe('Short per-request keys (issue #348)', () => {
    // UUIDs shaped like real chunk ids (the first is the one the AI mistyped
    // in the CI run named in the issue), so the prompt assertions can tell a
    // chunk id from a key.
    const UUID_CANDIDATES = [
      { id: '109ef45e-18ae-57a6-92bf-e502b3c26bbc', content: 'Load balancers distribute traffic across backends.' },
      { id: '6b0f7d0c-3a51-5c3e-8f4e-0d6c2a9b1e27', content: 'Scope defines the network boundary for a service.' },
      { id: 'e4a2c9d8-71f0-5b6a-9c3d-2f8e5a4b7c10', content: 'Domains classify a document by subject area.' },
    ];
    const [FIRST, SECOND, THIRD] = UUID_CANDIDATES.map((candidate) => candidate.id);

    let warnSpy: MockInstance<typeof console.warn>;

    beforeEach(() => {
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    // A provider that answers `content` and keeps every prompt it was sent.
    function capturingProvider(content: string): { provider: AIProvider; prompts: string[] } {
      const prompts: string[] = [];
      const provider = mockProvider(() => Promise.resolve(aiResponse(content)));
      vi.mocked(provider.sendMessage).mockImplementation((prompt: string) => {
        prompts.push(prompt);
        return Promise.resolve(aiResponse(content));
      });
      return { provider, prompts };
    }

    function answer(entries: unknown[]): string {
      return JSON.stringify(entries);
    }

    // The `reason` of the validation-failure warning. ConsoleLogger.warn
    // writes `<message> <JSON data>` as one string; the message has no `{`,
    // so the data starts at the first one.
    function validationFailureReason(): string | undefined {
      const line = warnSpy.mock.calls
        .map(([msg]) => String(msg))
        .find((msg) => msg.includes('AI response failed validation'));
      if (line === undefined) return undefined;
      return (JSON.parse(line.slice(line.indexOf('{'))) as { reason: string }).reason;
    }

    describe('Positive Cases', () => {
      test('the prompt lists each candidate under c1..cN in candidate order and never shows a chunk id', async () => {
        const { provider, prompts } = capturingProvider(
          answer([
            { id: 'c1', score: 0.1 },
            { id: 'c2', score: 0.2 },
            { id: 'c3', score: 0.3 },
          ])
        );

        await rerankCandidates('load balancer configuration', UUID_CANDIDATES, provider);

        expect(prompts).toHaveLength(1);
        const prompt = prompts[0];
        // Each key heads its own candidate's content, in order.
        const first = prompt.indexOf('### c1\n\nLoad balancers distribute traffic across backends.');
        const second = prompt.indexOf('### c2\n\nScope defines the network boundary for a service.');
        const third = prompt.indexOf('### c3\n\nDomains classify a document by subject area.');
        expect(first).toBeGreaterThan(-1);
        expect(second).toBeGreaterThan(first);
        expect(third).toBeGreaterThan(second);
        expect(prompt).not.toContain('### c4');
        // No chunk id reaches the AI, so there is nothing for it to copy back wrong.
        for (const candidate of UUID_CANDIDATES) {
          expect(prompt).not.toContain(candidate.id);
        }
      });

      test('maps the short keys in the AI answer back to the chunk ids', async () => {
        const { provider } = capturingProvider(
          answer([
            { id: 'c1', score: 0.2 },
            { id: 'c2', score: 0.9 },
            { id: 'c3', score: 0.5 },
          ])
        );

        const result = await rerankCandidates('load balancer configuration', UUID_CANDIDATES, provider);

        expect(result).toBeInstanceOf(Map);
        expect(result?.get(FIRST)).toBe(0.2);
        expect(result?.get(SECOND)).toBe(0.9);
        expect(result?.get(THIRD)).toBe(0.5);
        // Keyed by chunk id only: no short key leaks into the caller's map.
        expect([...result!.keys()].sort()).toEqual([FIRST, SECOND, THIRD].sort());
        expect(warnSpy).not.toHaveBeenCalled();
      });

      test('maps correctly whatever order the AI lists the keys in', async () => {
        const { provider } = capturingProvider(
          answer([
            { id: 'c3', score: 0.7 },
            { id: 'c1', score: 0.0 },
            { id: 'c2', score: 1 },
          ])
        );

        const result = await rerankCandidates('query', UUID_CANDIDATES, provider);

        expect(result?.get(FIRST)).toBe(0.0);
        expect(result?.get(SECOND)).toBe(1);
        expect(result?.get(THIRD)).toBe(0.7);
        expect(result?.size).toBe(3);
      });

      test('keys are per request: every call numbers its own candidates from c1', async () => {
        const { provider, prompts } = capturingProvider(
          answer([
            { id: 'c1', score: 0.1 },
            { id: 'c2', score: 0.2 },
            { id: 'c3', score: 0.3 },
          ])
        );
        await rerankCandidates('first query', UUID_CANDIDATES, provider);

        // A second call with two candidates in a different order: c1 is now
        // the third chunk, and there is no c3.
        vi.mocked(provider.sendMessage).mockImplementation((prompt: string) => {
          prompts.push(prompt);
          return Promise.resolve(
            aiResponse(
              answer([
                { id: 'c1', score: 0.8 },
                { id: 'c2', score: 0.3 },
              ])
            )
          );
        });
        const result = await rerankCandidates('second query', [UUID_CANDIDATES[2], UUID_CANDIDATES[0]], provider);

        expect(prompts).toHaveLength(2);
        expect(prompts[1]).toContain('### c1\n\nDomains classify a document by subject area.');
        expect(prompts[1]).toContain('### c2\n\nLoad balancers distribute traffic across backends.');
        expect(prompts[1]).not.toContain('### c3');
        expect(result?.get(THIRD)).toBe(0.8);
        expect(result?.get(FIRST)).toBe(0.3);
        expect(result?.size).toBe(2);
      });

      test('a full candidate set at the cap (20) uses c1..c20, and c1, c2, c10, c20 each map to their own chunk', async () => {
        const twenty = Array.from({ length: 20 }, (_unused, index) => ({
          id: `00000000-0000-5000-8000-${String(index + 1).padStart(12, '0')}`,
          content: `Candidate body number ${index + 1}.`,
        }));
        const { provider, prompts } = capturingProvider(
          answer(twenty.map((_candidate, index) => ({ id: `c${index + 1}`, score: (index + 1) / 20 })))
        );

        const result = await rerankCandidates('query', twenty, provider);

        expect(prompts[0]).toContain('### c20\n\nCandidate body number 20.');
        expect(prompts[0]).not.toContain('### c21');
        expect(result?.size).toBe(20);
        expect(result?.get(twenty[0].id)).toBe(0.05);
        expect(result?.get(twenty[1].id)).toBe(0.1);
        expect(result?.get(twenty[9].id)).toBe(0.5);
        expect(result?.get(twenty[19].id)).toBe(1);
      });
    });

    describe('Negative Cases — Decision 3 applied to the keys (each returns null and logs why)', () => {
      test('an unknown key (c4 for three candidates) fails the whole rerank', async () => {
        const { provider } = capturingProvider(
          answer([
            { id: 'c1', score: 0.9 },
            { id: 'c2', score: 0.4 },
            { id: 'c4', score: 0.1 },
          ])
        );

        await expect(rerankCandidates('query', UUID_CANDIDATES, provider)).resolves.toBeNull();

        const reason = validationFailureReason();
        expect(reason).toContain('"c4"');
        expect(reason).toMatch(/not one of the keys/);
      });

      test.each([
        { label: 'c0', key: 'c0' },
        { label: 'upper case C1', key: 'C1' },
        { label: 'padded " c1"', key: ' c1' },
        { label: 'zero-padded c01', key: 'c01' },
        { label: 'bare number "1"', key: '1' },
      ])('a key that is not exactly one given in the prompt ($label) fails the whole rerank', async ({ key }) => {
        const { provider } = capturingProvider(
          answer([
            { id: key, score: 0.9 },
            { id: 'c2', score: 0.4 },
            { id: 'c3', score: 0.1 },
          ])
        );

        await expect(rerankCandidates('query', UUID_CANDIDATES, provider)).resolves.toBeNull();
        expect(validationFailureReason()).toMatch(/not one of the keys/);
      });

      test('the chunk id copied back instead of its key is an unknown key, not an alias', async () => {
        const { provider } = capturingProvider(
          answer([
            { id: FIRST, score: 0.9 },
            { id: 'c2', score: 0.4 },
            { id: 'c3', score: 0.1 },
          ])
        );

        await expect(rerankCandidates('query', UUID_CANDIDATES, provider)).resolves.toBeNull();
        expect(validationFailureReason()).toMatch(/not one of the keys/);
      });

      test('a non-string key (the number 1) fails the whole rerank', async () => {
        const { provider } = capturingProvider(
          answer([
            { id: 1, score: 0.9 },
            { id: 'c2', score: 0.4 },
            { id: 'c3', score: 0.1 },
          ])
        );

        await expect(rerankCandidates('query', UUID_CANDIDATES, provider)).resolves.toBeNull();
        expect(validationFailureReason()).toMatch(/missing or non-string "id"/);
      });

      test('a missing key fails the whole rerank, and the log names the key and its chunk id', async () => {
        const { provider } = capturingProvider(
          answer([
            { id: 'c1', score: 0.9 },
            { id: 'c3', score: 0.1 },
          ])
        );

        await expect(rerankCandidates('query', UUID_CANDIDATES, provider)).resolves.toBeNull();

        const reason = validationFailureReason();
        expect(reason).toMatch(/missing/);
        expect(reason).toContain('c2');
        expect(reason).toContain(SECOND);
      });

      test('a duplicate key fails the whole rerank, even when every key is also present', async () => {
        const { provider } = capturingProvider(
          answer([
            { id: 'c1', score: 0.9 },
            { id: 'c2', score: 0.4 },
            { id: 'c3', score: 0.1 },
            { id: 'c2', score: 0.5 },
          ])
        );

        await expect(rerankCandidates('query', UUID_CANDIDATES, provider)).resolves.toBeNull();
        expect(validationFailureReason()).toMatch(/duplicate entry for candidate key "c2"/);
      });

      test('a duplicate key standing in for a missing one (right entry count, c3 absent) fails the whole rerank', async () => {
        const { provider } = capturingProvider(
          answer([
            { id: 'c1', score: 0.9 },
            { id: 'c2', score: 0.4 },
            { id: 'c1', score: 0.1 },
          ])
        );

        await expect(rerankCandidates('query', UUID_CANDIDATES, provider)).resolves.toBeNull();
        expect(validationFailureReason()).toMatch(/duplicate entry for candidate key "c1"/);
      });

      test('a partial answer (only the relevant candidate) is still a full failure, never a partial reorder', async () => {
        const { provider } = capturingProvider(answer([{ id: 'c2', score: 1 }]));

        await expect(rerankCandidates('query', UUID_CANDIDATES, provider)).resolves.toBeNull();

        const reason = validationFailureReason();
        expect(reason).toContain(FIRST);
        expect(reason).toContain(THIRD);
      });
    });
  });
});
