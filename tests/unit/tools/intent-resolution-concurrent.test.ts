/**
 * PRD #49: doIntentResolution must kick off the AI tool-loop and the regex
 * cross-check concurrently (Promise.allSettled), not sequentially, and must
 * fall back to a regex-only result when the AI promise rejects — instead of
 * today's INTERNAL_ERROR/RESOLUTION_FAILED short-circuit.
 *
 * These tests exercise the public entry point (handleResolveIntentTool)
 * rather than doIntentResolution directly since the latter is module-private.
 * `resolutionPathRef.current` is asserted indirectly by mocking
 * ../../../src/db/audit-repository.js and inspecting the resolution_path
 * field passed to auditResolution — the only externally observable trace of
 * that out-parameter (see buildResolutionAuditData's `resolutionPath` arg).
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import type { Logger } from '../../../src/core/error-handling.js';
import type { NlpMs } from '../../../src/core/index.js';
import type { ToolLoopConfig, AgenticResult } from '../../../src/core/ai-provider.interface.js';

const { mockSearchKnowledgeBase, mockAuditResolution } = vi.hoisted(() => ({
  mockSearchKnowledgeBase: vi.fn(),
  mockAuditResolution: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../../src/tools/manage-knowledge.js', () => ({
  searchKnowledgeBase: mockSearchKnowledgeBase,
}));

vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: mockAuditResolution,
}));

import { handleResolveIntentTool } from '../../../src/tools/intent-resolution.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

// ── Canned KB content: surgical-slice domain (mirrors intent-resolution-fallback.test.ts) ──

const SURGICAL_CONFIG = `
{
  "resolutionConfig": {
    "defaults": {
      "serviceType": "surgical-connectivity",
      "serviceClass": "critical-gold",
      "priority": "critical",
      "redundancyRequired": true
    },
    "entityAliases": {
      "locations": {
        "Sydney": "AU-NSW-SYD-HOSP-001"
      },
      "serviceTypes": {
        "surgical slice": "surgical-connectivity"
      }
    }
  }
}
`;

const SURGICAL_SPEC = `
| surgical slice, hospital connectivity | ispec-hss-001 | hospital-surgical-slice-spec | https://example.com/surgical | 1.0 |
`;

function chunk(uri: string, content: string) {
  return {
    id: `${uri}-0`,
    content,
    score: 1,
    matchType: 'keyword' as const,
    uri,
    metadata: {},
    chunkIndex: 0,
    totalChunks: 1,
  };
}

/** Regex path needs 4 sequential searchKnowledgeBase calls per intentRegexResolution
 *  (configs, specs, location-registry, single-domain re-fetch) — see
 *  intent-resolution-fallback.test.ts for the same 4-call convention. */
function mockSurgicalOnlyKb() {
  mockSearchKnowledgeBase
    .mockResolvedValueOnce({
      success: true,
      chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
      totalMatches: 1,
    })
    .mockResolvedValueOnce({
      success: true,
      chunks: [chunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)],
      totalMatches: 1,
    })
    .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 })
    .mockResolvedValueOnce({
      success: true,
      chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)],
      totalMatches: 1,
    });
}

const RESOLVED_AI_JSON = JSON.stringify({
  resolved: true,
  confidence: 0.95,
  entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 },
  constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity' },
  specification: { specId: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec' },
  operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1.0, reason: 'defined' },
  requestBody: { submit: true },
});

/** Timing-capture toolLoop mock: records invocation order relative to the
 *  regex path's first searchKnowledgeBase call, so tests can prove both
 *  promises were kicked off before either settles (not sequential). */
function makeTimingNlpMs(events: string[], behavior: 'resolve' | 'reject', delayMs = 5): NlpMs {
  const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => {
    events.push('ai-started');
    await new Promise((r) => setTimeout(r, delayMs));
    if (behavior === 'reject') throw new Error('AI provider unavailable');
    return { finalMessage: RESOLVED_AI_JSON, iterations: 1, toolCallsExecuted: [] };
  });
  return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
}

function auditResolutionPaths(): (string | null)[] {
  return mockAuditResolution.mock.calls.map((call) => call[0].resolution_path);
}

// OpenSpec `rename-regex-wording-to-deterministic`: an AI_PATH_FAILED message
// is pinned to its exact text and must call the fallback path "deterministic",
// never "regex" (the audit-trail resolution_path values are a separate,
// intentionally unchanged contract). The merge-stage AI_PATH_FAILED is pinned
// the same way in intent-resolution-merge.test.ts.
function expectDeterministicWording(warningMessage: string, exact: string): void {
  expect(warningMessage).toBe(exact);
  expect(warningMessage).toMatch(/deterministic/i);
  expect(warningMessage).not.toMatch(/regex/i);
}

describe('doIntentResolution concurrent AI+regex execution (PRD #49)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuditResolution.mockResolvedValue(undefined);
  });

  describe('concurrent kickoff', () => {
    test('AI and regex are both invoked when AI is available, before either settles', async () => {
      const timestamps: Record<string, number> = {};
      const queued = [
        { success: true, chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)], totalMatches: 1 },
        { success: true, chunks: [chunk('https://x/surgical-slice/spec-identity-catalogue.md', SURGICAL_SPEC)], totalMatches: 1 },
        { success: true, chunks: [], totalMatches: 0 },
        { success: true, chunks: [chunk('https://x/surgical-slice/resolution-config.md', SURGICAL_CONFIG)], totalMatches: 1 },
      ];
      let call = 0;
      mockSearchKnowledgeBase.mockImplementation(async () => {
        if (call === 0) timestamps.regexStarted = performance.now();
        const result = queued[call] ?? queued[queued.length - 1];
        call += 1;
        return result;
      });

      // AI is deliberately slow (50ms) relative to regex (in-memory, ~instant).
      // Under today's sequential code, regex only starts once this resolves —
      // so timestamps.regexStarted would land ~50ms after timestamps.aiStarted.
      // Under concurrent (Promise.allSettled) kickoff, both start within
      // microtasks of each other, well under that 50ms delay.
      const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => {
        timestamps.aiStarted = performance.now();
        await new Promise((r) => setTimeout(r, 50));
        return { finalMessage: RESOLVED_AI_JSON, iterations: 1, toolCallsExecuted: [] };
      });
      const nlpMs = { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;

      await handleResolveIntentTool({ intent: 'create surgical slice in Sydney' }, nlpMs, mockLogger, 'req-concurrent');

      expect(nlpMs.ai!.toolLoop).toHaveBeenCalledTimes(1);
      expect(mockSearchKnowledgeBase).toHaveBeenCalled();
      expect(timestamps.aiStarted).toBeDefined();
      expect(timestamps.regexStarted).toBeDefined();
      // Proves concurrent kickoff: regex must not wait for the slow AI call.
      expect(Math.abs(timestamps.regexStarted - timestamps.aiStarted)).toBeLessThan(30);
    });
  });

  describe('AI rejects → regex-fallback', () => {
    test('falls back to the regex-only result instead of INTERNAL_ERROR/RESOLUTION_FAILED', async () => {
      mockSurgicalOnlyKb();
      const nlpMs = makeTimingNlpMs([], 'reject', 1);

      const response = await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-reject'
      );

      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      expect(body.specification?.specId).toBe('ispec-hss-001');
      expect(body.errors).toBeUndefined();
      expect(auditResolutionPaths()).toContain('regex-fallback');
      // A caller inspecting only the response (not server logs) must be able
      // to tell this was a degraded, regex-only resolution — otherwise a
      // silent AI outage is indistinguishable from a normal healthy request.
      expect(body.warnings).toBeDefined();
      expect(body.warnings).toContainEqual(
        expect.objectContaining({ reason: 'AI_PATH_FAILED' })
      );
    });

    test('AI rejection warning surfaces the underlying failure reason, not just a generic notice', async () => {
      mockSurgicalOnlyKb();
      const nlpMs = makeTimingNlpMs([], 'reject', 1);
      // Every attempt (not just the first) must reject with this same
      // message: with retry-on-transient-failure below, a mockImplementationOnce
      // covering only attempt 1 would let attempts 2-3 fall through to the
      // base 'reject' mock's generic "AI provider unavailable" message,
      // which would then be the one actually surfaced.
      (nlpMs.ai!.toolLoop as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        throw new Error('403 unauthorized: not authorized to use this Copilot feature');
      });

      const response = await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-reject-detail'
      );

      const body = JSON.parse((response as any).content[0].text);
      const warning = body.warnings?.find((w: { reason: string }) => w.reason === 'AI_PATH_FAILED');
      expect(warning).toBeDefined();
      expectDeterministicWording(
        warning.message,
        'AI resolution failed (403 unauthorized: not authorized to use this Copilot feature); this result is from the deterministic path only.',
      );
    });

    test('AI rejects AND regex is unresolvable → well-formed refinement response, not a crash', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, chunks: [], totalMatches: 0 });
      const nlpMs = makeTimingNlpMs([], 'reject', 1);

      const response = await handleResolveIntentTool(
        { intent: 'do the thing over there sometime' },
        nlpMs,
        mockLogger,
        'req-both-fail'
      );

      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(false);
      expect(body.errors?.[0]?.code).toBe('VALIDATION_FAILED');
      expect(auditResolutionPaths()).toContain('regex-fallback');
    });
  });

  // vercel-provider.ts's toolLoop catches its own internal errors (e.g. an AI
  // SDK APICallError from a live 403/429/etc.) rather than letting the
  // promise reject -- it returns a *resolved* AgenticResult with
  // status:'failed' and finalMessage "Error during investigation: <message>"
  // instead (see vercel-provider.ts's toolLoop catch block, ~line 990-1030).
  // Before this fix, doIntentResolution never checked `.status`, so this
  // case fell through to parseAIResponse, which found no `{...}` JSON in
  // "Error during investigation: Forbidden" and produced a generic
  // PARSE_FAILURE -- discarding the real, actionable error (confirmed live
  // 2026-07-22: a genuine 403 from api.githubcopilot.com was indistinguishable
  // from a malformed-but-received AI response without DEBUG_NLP_MS enabled).
  describe('AI resolves with an internal failure (status:\'failed\') → regex-fallback, real error surfaced', () => {
    function makeFailedStatusNlpMs(errorMessage: string): NlpMs {
      const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => ({
        finalMessage: `Error during investigation: ${errorMessage}`,
        iterations: 0,
        toolCallsExecuted: [],
        status: 'failed',
        completionReason: 'error',
      }));
      return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
    }

    test('falls back to the regex-only result instead of a generic PARSE_FAILURE', async () => {
      mockSurgicalOnlyKb();
      const nlpMs = makeFailedStatusNlpMs('Forbidden');

      const response = await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-status-failed'
      );

      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      expect(body.specification?.specId).toBe('ispec-hss-001');
      expect(body.errors).toBeUndefined();
      expect(auditResolutionPaths()).toContain('regex-fallback');
      expect(body.warnings).toContainEqual(
        expect.objectContaining({ reason: 'AI_PATH_FAILED' })
      );
    });

    test('AI_PATH_FAILED warning surfaces the real underlying error, not the generic PARSE_FAILURE message', async () => {
      mockSurgicalOnlyKb();
      const nlpMs = makeFailedStatusNlpMs('Forbidden');

      const response = await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-status-failed-detail'
      );

      const body = JSON.parse((response as any).content[0].text);
      const warning = body.warnings?.find((w: { reason: string }) => w.reason === 'AI_PATH_FAILED');
      expect(warning).toBeDefined();
      expect(warning.message).not.toContain('Failed to parse AI resolution response');
      expectDeterministicWording(
        warning.message,
        'AI resolution failed (Error during investigation: Forbidden); this result is from the deterministic path only.',
      );
    });
  });

  // Confirmed live 2026-09-13 (PR #129 review discussion): the identical
  // request to Copilot's gateway failed with "Forbidden" on 2 of 3
  // consecutive attempts and succeeded on the 3rd -- a genuinely transient
  // upstream condition (see docs/CHANGELOG.md's 2026-07-22 entry on the
  // same symptom), not a dead credential or a code bug. Retrying the AI
  // tool-loop call up to 3 total attempts before falling back to
  // regex-only reduces how often a transient blip surfaces as a degraded
  // (AI_PATH_FAILED) result instead of a full AI+regex resolution.
  describe('AI tool-loop retries on transient failure before falling back to regex', () => {
    test('succeeds on the 2nd attempt (1st rejects) → resolution_path is "both", toolLoop called twice', async () => {
      mockSurgicalOnlyKb();
      const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>()
        .mockRejectedValueOnce(new Error('Forbidden'))
        .mockResolvedValueOnce({ finalMessage: RESOLVED_AI_JSON, iterations: 1, toolCallsExecuted: [] });
      const nlpMs = { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;

      const response = await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-retry-succeeds-2nd'
      );

      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      expect(body.specification?.specId).toBe('ispec-hss-001');
      expect(body.warnings ?? []).not.toContainEqual(expect.objectContaining({ reason: 'AI_PATH_FAILED' }));
      expect(auditResolutionPaths()).toContain('both');
      expect(toolLoop).toHaveBeenCalledTimes(2);
    });

    test('succeeds on the 3rd attempt (1st rejects, 2nd status:\'failed\') → resolution_path is "both", toolLoop called 3 times', async () => {
      mockSurgicalOnlyKb();
      const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>()
        .mockRejectedValueOnce(new Error('Forbidden'))
        .mockResolvedValueOnce({
          finalMessage: 'Error during investigation: Forbidden',
          iterations: 0,
          toolCallsExecuted: [],
          status: 'failed',
          completionReason: 'error',
          errorStatusCode: 403,
        })
        .mockResolvedValueOnce({ finalMessage: RESOLVED_AI_JSON, iterations: 1, toolCallsExecuted: [] });
      const nlpMs = { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;

      const response = await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-retry-succeeds-3rd'
      );

      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      expect(body.warnings ?? []).not.toContainEqual(expect.objectContaining({ reason: 'AI_PATH_FAILED' }));
      expect(auditResolutionPaths()).toContain('both');
      expect(toolLoop).toHaveBeenCalledTimes(3);
    });

    test('exhausts all 3 attempts (rejects every time) → falls back to regex-only, toolLoop called exactly 3 times (not more)', async () => {
      mockSurgicalOnlyKb();
      const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>()
        .mockRejectedValue(new Error('Forbidden'));
      const nlpMs = { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;

      const response = await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-retry-exhausted'
      );

      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      expect(body.specification?.specId).toBe('ispec-hss-001');
      expect(auditResolutionPaths()).toContain('regex-fallback');
      expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'AI_PATH_FAILED' }));
      expect(toolLoop).toHaveBeenCalledTimes(3);
    });

    test('succeeds on the 1st attempt → toolLoop is not retried (called exactly once)', async () => {
      mockSurgicalOnlyKb();
      const nlpMs = makeTimingNlpMs([], 'resolve', 1);

      await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-retry-not-needed'
      );

      expect(nlpMs.ai!.toolLoop).toHaveBeenCalledTimes(1);
    });

    // codex review CR-001 on PR #131: a status:'failed' result with a
    // deterministic errorStatusCode (or none at all) must NOT be retried --
    // retrying a bad model/tool-schema/config error can't succeed on a
    // later attempt, and would only add latency while hammering an
    // already-misconfigured call.
    test('status:\'failed\' with a non-retryable errorStatusCode (400) → falls back immediately, toolLoop called exactly once', async () => {
      mockSurgicalOnlyKb();
      const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>().mockResolvedValue({
        finalMessage: 'Error during investigation: Bad Request',
        iterations: 0,
        toolCallsExecuted: [],
        status: 'failed',
        completionReason: 'error',
        errorStatusCode: 400,
      });
      const nlpMs = { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;

      const response = await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-retry-non-retryable-status'
      );

      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      expect(auditResolutionPaths()).toContain('regex-fallback');
      expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'AI_PATH_FAILED' }));
      expect(toolLoop).toHaveBeenCalledTimes(1);
    });

    test('status:\'failed\' with no errorStatusCode at all → falls back immediately, toolLoop called exactly once', async () => {
      mockSurgicalOnlyKb();
      const toolLoop = vi.fn<(config: ToolLoopConfig) => Promise<Omit<AgenticResult, 'totalTokens'>>>().mockResolvedValue({
        finalMessage: 'Error during investigation: malformed tool schema',
        iterations: 0,
        toolCallsExecuted: [],
        status: 'failed',
        completionReason: 'error',
      });
      const nlpMs = { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;

      await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-retry-no-status-code'
      );

      expect(toolLoop).toHaveBeenCalledTimes(1);
    });
  });

  describe('AI resolves → merge (unchanged behavior)', () => {
    test('mergeAIandRegexResults path still runs, resolution_path is "both"', async () => {
      mockSurgicalOnlyKb();
      const nlpMs = makeTimingNlpMs([], 'resolve', 1);

      const response = await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-success'
      );

      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      expect(body.specification?.specId).toBe('ispec-hss-001');
      expect(auditResolutionPaths()).toContain('both');
    });
  });

  describe('existing regex-only branches are unchanged', () => {
    test('AI unavailable at config level → resolution_path stays "regex"', async () => {
      mockSurgicalOnlyKb();
      const nlpMs = { ai: { isInitialized: vi.fn(() => false), toolLoop: vi.fn() } } as unknown as NlpMs;

      const response = await handleResolveIntentTool(
        { intent: 'create surgical slice in Sydney' },
        nlpMs,
        mockLogger,
        'req-ai-unavailable'
      );

      expect(nlpMs.ai!.toolLoop).not.toHaveBeenCalled();
      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      expect(auditResolutionPaths()).toContain('regex');
    });

    test('createSpecification always regex → resolution_path stays "regex", AI never called', async () => {
      mockSearchKnowledgeBase.mockResolvedValue({ success: true, chunks: [], totalMatches: 0 });
      const nlpMs = makeTimingNlpMs([], 'resolve', 1);

      await handleResolveIntentTool(
        { intent: 'create a new specification draft for surgical slice' },
        nlpMs,
        mockLogger,
        'req-create-spec'
      );

      expect(nlpMs.ai!.toolLoop).not.toHaveBeenCalled();
      expect(auditResolutionPaths()).toContain('regex');
    });
  });
});
