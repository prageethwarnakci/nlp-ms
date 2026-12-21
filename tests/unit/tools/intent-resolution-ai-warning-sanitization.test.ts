/**
 * parseAIResponse() deliberately does not validate the shape of the AI's raw
 * JSON (see its own comment in intent-resolution.ts) — it only checks that
 * the response is valid JSON. If the model emits its own `warnings`/`errors`
 * array entry that's missing a required field (e.g. `reason`/`httpStatus`),
 * that malformed entry previously flowed unchanged through
 * validateAIResolvedResult and the merge pipeline all the way to
 * RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA at the MCP tool boundary, where the
 * strict schema rejected it — turning a cosmetic AI mistake into a hard
 * MCP protocol failure instead of a graceful degrade.
 *
 * Confirmed live, 2026-07-29: mcp__nlp-ms__resolveIntent errored with
 * "Invalid structured content for tool resolveIntent: warnings.0.reason
 * expected string, received undefined" on a real call.
 *
 * Fix (validateAIResolvedResult, intent-resolution.ts): sanitize
 * aiResult.warnings/aiResult.errors the same way the existing "AI produced
 * an incomplete operation object — treating as absent" block already
 * sanitizes aiResult.operation, and the same way chosen.candidates is
 * already filtered elsewhere in this file ("Output-schema safety") —
 * drop any entry that isn't a well-formed ResolutionError, logging what was
 * dropped, and reduce an all-dropped array to undefined rather than [].
 *
 * OpenSpec change fix-ai-typo-confidence-gate (spec `ai-error-entry-shape`)
 * extends this file with the canonical CONFIDENCE_TOO_LOW / AI_SEMANTICALLY_REASONED
 * entries the AI prompt now advertises (they must survive sanitization), the
 * malformed shapes observed in the 2026-11-21 baseline (they must STILL be
 * dropped: this change adds no lenient parsing), and the caller-visible
 * both-paths-failed outcome.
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

import {
  validateAIResolvedResult,
  handleResolveIntentTool,
  type IntentResolutionResult,
} from '../../../src/tools/intent-resolution.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

function nlpMsWith(finalMessage: string): NlpMs {
  const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => ({ finalMessage, iterations: 1, toolCallsExecuted: [] }));
  return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
}

function baseAiResult(overrides: Record<string, unknown> = {}): IntentResolutionResult {
  return {
    resolved: true,
    confidence: 0.95,
    entityConfidence: {},
    operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 0.95, reason: 'inferred', target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' } },
    ...overrides,
    // parseAIResponse() never validates the AI's raw JSON shape — these
    // tests simulate that unchecked runtime data, so a cast (not a real
    // IntentResolutionResult literal) is the point, not a shortcut.
  } as unknown as IntentResolutionResult;
}

describe('validateAIResolvedResult sanitizes malformed AI-supplied warnings/errors entries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('Positive Cases', () => {
    // The reason is CUSTOM_AI_NOTE, not LOCATION_NOT_GROUNDED: this file pins the shape filter, and a warning
    // under a reason the service computes is dropped for its reason before the shape is looked at (OpenSpec
    // drop-ai-forged-service-warning-reasons; see intent-resolution-service-owned-warning-reasons.test.ts).
    test('a well-formed warnings array passes through unchanged', () => {
      const input = baseAiResult({
        warnings: [{ code: 'VALIDATION_WARNING', reason: 'CUSTOM_AI_NOTE', message: 'unverified', httpStatus: 200 }],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-well-formed-warnings');

      expect(result.warnings).toEqual([{ code: 'VALIDATION_WARNING', reason: 'CUSTOM_AI_NOTE', message: 'unverified', httpStatus: 200 }]);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('a well-formed errors array passes through unchanged', () => {
      const input = baseAiResult({
        resolved: false,
        errors: [{ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED', message: 'missing', httpStatus: 422 }],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-well-formed-errors');

      expect(result.errors).toEqual([{ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED', message: 'missing', httpStatus: 422 }]);
    });

    test('a result with no warnings/errors at all is unaffected', () => {
      const input = baseAiResult();
      const result = validateAIResolvedResult(input, mockLogger, 'req-no-warnings');

      expect(result.warnings).toBeUndefined();
      expect(result.errors).toBeUndefined();
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    // ai-error-entry-shape: "Confidence failure in the canonical shape is preserved".
    test('a canonical CONFIDENCE_TOO_LOW error entry (VALIDATION_FAILED / 422) is retained unchanged', () => {
      const entry = { code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'Specification identity incomplete.', httpStatus: 422 };
      const input = baseAiResult({ resolved: false, errors: [entry] });
      const result = validateAIResolvedResult(input, mockLogger, 'req-canonical-confidence-too-low');

      expect(result.errors).toEqual([entry]);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    // ai-error-entry-shape: "Warning in the canonical shape is preserved".
    test('a canonical AI_SEMANTICALLY_REASONED warning entry (VALIDATION_WARNING / 200) is retained unchanged', () => {
      const entry = { code: 'VALIDATION_WARNING', reason: 'AI_SEMANTICALLY_REASONED', message: 'AI semantically reasoned "laodbanse" to "load balancer".', httpStatus: 200 };
      const input = baseAiResult({ warnings: [entry] });
      const result = validateAIResolvedResult(input, mockLogger, 'req-canonical-typo-warning');

      expect(result.warnings).toEqual([entry]);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test('a mix of valid and invalid warnings entries keeps only the valid ones', () => {
      const input = baseAiResult({
        warnings: [
          { code: 'VALIDATION_WARNING', reason: 'CUSTOM_AI_NOTE', message: 'unverified', httpStatus: 200 },
          { code: 'VALIDATION_WARNING', message: 'missing reason and httpStatus' },
        ],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-mixed-warnings');

      expect(result.warnings).toEqual([{ code: 'VALIDATION_WARNING', reason: 'CUSTOM_AI_NOTE', message: 'unverified', httpStatus: 200 }]);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('malformed'),
        expect.objectContaining({ requestId: 'req-mixed-warnings' })
      );
    });
  });

  describe('Negative Cases', () => {
    test('a warnings entry missing "reason" is dropped', () => {
      const input = baseAiResult({
        warnings: [{ code: 'VALIDATION_WARNING', message: 'no reason field', httpStatus: 200 }],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-missing-reason');

      expect(result.warnings).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalled();
    });

    test('a warnings entry missing "httpStatus" is dropped', () => {
      const input = baseAiResult({
        warnings: [{ code: 'VALIDATION_WARNING', reason: 'SOME_REASON', message: 'no httpStatus field' }],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-missing-httpstatus');

      expect(result.warnings).toBeUndefined();
    });

    test('a warnings entry with wrong field types (e.g. numeric reason) is dropped', () => {
      const input = baseAiResult({
        warnings: [{ code: 'VALIDATION_WARNING', reason: 12345, message: 'reason is a number', httpStatus: 200 }],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-wrong-type');

      expect(result.warnings).toBeUndefined();
    });

    test('a non-object entry in warnings (string/null) is dropped without throwing', () => {
      const input = baseAiResult({
        warnings: ['not an object', null, { code: 'VALIDATION_WARNING', reason: 'OK', message: 'fine', httpStatus: 200 }],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-non-object-entries');

      expect(result.warnings).toEqual([{ code: 'VALIDATION_WARNING', reason: 'OK', message: 'fine', httpStatus: 200 }]);
    });

    // ── Malformed shapes observed in the fix-ai-typo-confidence-gate baseline ──
    // Every failed typo'd-intent run on the dev pod produced an improvised,
    // malformed CONFIDENCE_TOO_LOW entry that was dropped, so the caller saw
    // regex's unrelated SPEC_NOT_FOUND instead (proposal.md, Why). The prompt
    // now shows the canonical shape, but this change deliberately does NOT add
    // lenient code-side parsing (ai-error-entry-shape: "Malformed AI entries
    // continue to be rejected") -- these cases pin that boundary.

    // The AI put the failure reason at the top level and emitted no errors array.
    test('a top-level "reason" with no errors array yields no errors (nothing is synthesized from it)', () => {
      const input = baseAiResult({
        resolved: false,
        confidence: 0.85,
        reason: 'CONFIDENCE_TOO_LOW',
        message: 'Overall confidence below threshold.',
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-top-level-reason');

      expect(result.errors).toBeUndefined();
    });

    // The AI put the reason in `code` and omitted `reason`/`httpStatus`.
    test('an errors entry { code: "CONFIDENCE_TOO_LOW", message } with no reason is dropped and logged', () => {
      const input = baseAiResult({
        resolved: false,
        errors: [{ code: 'CONFIDENCE_TOO_LOW', message: 'Confidence too low.' }],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-code-only');

      expect(result.errors).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('malformed errors'),
        expect.objectContaining({ requestId: 'req-code-only' })
      );
    });

    // ai-error-entry-shape: "Entry missing the numeric status is dropped".
    test('an errors entry with code, reason and message but no httpStatus is dropped and logged', () => {
      const input = baseAiResult({
        resolved: false,
        errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'Confidence too low.' }],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-no-httpstatus-error');

      expect(result.errors).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('malformed errors'),
        expect.objectContaining({ requestId: 'req-no-httpstatus-error' })
      );
    });

    test('a malformed CONFIDENCE_TOO_LOW entry is dropped while a canonical sibling entry is kept', () => {
      const canonical = { code: 'VALIDATION_FAILED', reason: 'SPEC_NOT_FOUND', message: 'No spec.', httpStatus: 422 };
      const input = baseAiResult({
        resolved: false,
        errors: [{ code: 'CONFIDENCE_TOO_LOW', message: 'Confidence too low.' }, canonical],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-mixed-errors');

      expect(result.errors).toEqual([canonical]);
    });

    test('an all-malformed errors array is reduced to undefined, not an empty array', () => {
      const input = baseAiResult({
        resolved: false,
        errors: [{ code: 'VALIDATION_FAILED', message: 'incomplete' }],
      });
      const result = validateAIResolvedResult(input, mockLogger, 'req-all-malformed-errors');

      expect(result.errors).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalled();
    });

    // Cross-agent review (CodeRabbit, PR #72): entries.filter is not a
    // function when the AI supplies a non-array warnings/errors value
    // entirely — a plain object or a string — rather than an array with
    // malformed entries (the cases above). parseAIResponse() never
    // validates the raw JSON shape, so this is reachable from live AI
    // output, not just a theoretical type violation.
    test('a warnings value that is a plain object (not an array) is dropped without throwing', () => {
      const input = baseAiResult({
        warnings: { code: 'VALIDATION_WARNING', reason: 'OK', message: 'fine', httpStatus: 200 },
      });

      expect(() => validateAIResolvedResult(input, mockLogger, 'req-warnings-object')).not.toThrow();
      const result = validateAIResolvedResult(input, mockLogger, 'req-warnings-object');
      expect(result.warnings).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('malformed'),
        expect.objectContaining({ requestId: 'req-warnings-object' })
      );
    });

    test('an errors value that is a string (not an array) is dropped without throwing', () => {
      const input = baseAiResult({ resolved: false, errors: 'not an array' });

      expect(() => validateAIResolvedResult(input, mockLogger, 'req-errors-string')).not.toThrow();
      const result = validateAIResolvedResult(input, mockLogger, 'req-errors-string');
      expect(result.errors).toBeUndefined();
    });

    test('a warnings value of null is dropped (not passed through as null)', () => {
      const input = baseAiResult({ warnings: null });
      const result = validateAIResolvedResult(input, mockLogger, 'req-warnings-null');

      expect(result.warnings).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalled();
    });
  });

  describe('End-to-End — the actual reported failure mode no longer occurs', () => {
    test('an AI response carrying a malformed warnings entry resolves cleanly instead of a hard MCP schema failure', async () => {
      const finalMessage = JSON.stringify({
        resolved: true,
        confidence: 0.95,
        entityConfidence: {},
        operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 0.95, reason: 'inferred', target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' } },
        // The malformed entry that reproduced the live bug: no reason/httpStatus.
        warnings: [{ code: 'VALIDATION_WARNING', message: 'AI invented a warning with no reason/httpStatus' }],
      });
      const nlpMs = nlpMsWith(finalMessage);

      const response = await handleResolveIntentTool(
        { intent: 'check status of intent 958c5c98-1f83-4b53-ac83-7244fa9e4800' },
        nlpMs,
        mockLogger,
        'req-e2e-malformed-warning'
      );

      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      // The malformed entry must not have survived into the final output —
      // this is exactly what RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA would have
      // rejected before this fix.
      expect(body.warnings ?? []).not.toContainEqual(
        expect.objectContaining({ message: expect.stringContaining('AI invented') })
      );
    });

    // ── Both paths fail: which failure reason reaches the caller ────────────
    // fix-ai-typo-confidence-gate. The deterministic path fails with a real
    // SPEC_NOT_FOUND (KB has the config but no spec catalogue — same fixture
    // idea as intent-resolution.test.ts); the AI refuses the intent.
    const LB_CONFIG = JSON.stringify({
      resolutionConfig: {
        defaults: { serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
        entityAliases: { locations: { 'Sydney DC': 'AU-NSW-SYD-DC-001' }, serviceTypes: { 'load balancer': 'load-balancing' } },
      },
    });
    function mockConfigOnlyKb() {
      const configChunk = { id: 'lb-0', content: LB_CONFIG, score: 1, matchType: 'keyword' as const, uri: 'https://x/load-balancer/resolution-config.md', metadata: {}, chunkIndex: 0, totalChunks: 1 };
      mockSearchKnowledgeBase.mockReset();
      mockSearchKnowledgeBase
        .mockResolvedValueOnce({ success: true, chunks: [configChunk], totalMatches: 1 })
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 })
        .mockResolvedValueOnce({ success: true, chunks: [], totalMatches: 0 })
        .mockResolvedValueOnce({ success: true, chunks: [configChunk], totalMatches: 1 });
    }
    async function resolveBothFailing(aiErrors: unknown[]) {
      mockConfigOnlyKb();
      const finalMessage = JSON.stringify({ resolved: false, errors: aiErrors });
      const response = await handleResolveIntentTool(
        { intent: 'create load balancer in Sydney DC' },
        nlpMsWith(finalMessage),
        mockLogger,
        'req-e2e-both-fail'
      );
      return JSON.parse((response as any).content[0].text);
    }

    // ai-error-entry-shape: "The AI's failure reason is not replaced by the
    // deterministic path's" — through the real MCP entry point.
    test('both paths fail, AI error in the canonical shape: the caller sees the AI\'s CONFIDENCE_TOO_LOW, not only regex\'s SPEC_NOT_FOUND', async () => {
      const body = await resolveBothFailing([
        { code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'Specification identity incomplete.', httpStatus: 422 },
      ]);

      expect(body.resolved).toBe(false);
      expect(body.errors).toContainEqual({ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'Specification identity incomplete.', httpStatus: 422 });
      expect(body.errors).not.toContainEqual(expect.objectContaining({ reason: 'SPEC_NOT_FOUND' }));
      expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('malformed'), expect.anything());
    });

    // The reported defect: the improvised (malformed) AI entry is dropped and
    // logged, and no lenient parsing resurrects it — the AI's reason never
    // reaches the caller. Pinned so this change cannot silently grow leniency.
    test('both paths fail, AI error is malformed (code only, no reason/httpStatus): it is dropped and logged, not resurrected', async () => {
      const body = await resolveBothFailing([{ code: 'CONFIDENCE_TOO_LOW', message: 'Confidence too low.' }]);

      expect(body.resolved).toBe(false);
      // The deterministic path's own reason is what the caller sees instead —
      // the masking this change's prompt fix exists to avoid. Also proves the
      // fixture really makes regex fail with SPEC_NOT_FOUND (so the canonical
      // test above is not vacuous).
      expect(body.errors).toContainEqual(expect.objectContaining({ reason: 'SPEC_NOT_FOUND' }));
      expect(body.errors ?? []).not.toContainEqual(expect.objectContaining({ code: 'CONFIDENCE_TOO_LOW' }));
      expect(body.errors ?? []).not.toContainEqual(expect.objectContaining({ reason: 'CONFIDENCE_TOO_LOW' }));
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('malformed errors'),
        expect.objectContaining({ requestId: 'req-e2e-both-fail' })
      );
    });

    // Cross-agent review (CodeRabbit, PR #72): the object/string case,
    // through the real MCP entry point rather than validateAIResolvedResult
    // directly — confirms the crash (entries.filter is not a function)
    // cannot reach a live caller via the full resolveIntent path either.
    test('an AI response carrying a non-array warnings value resolves cleanly instead of crashing', async () => {
      const finalMessage = JSON.stringify({
        resolved: true,
        confidence: 0.95,
        entityConfidence: {},
        operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 0.95, reason: 'inferred', target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' } },
        // Malformed at the field level, not just an entry within it.
        warnings: { oops: 'this should have been an array' },
      });
      const nlpMs = nlpMsWith(finalMessage);

      const response = await handleResolveIntentTool(
        { intent: 'check status of intent 958c5c98-1f83-4b53-ac83-7244fa9e4800' },
        nlpMs,
        mockLogger,
        'req-e2e-non-array-warnings'
      );

      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      expect(body.warnings ?? []).toEqual([]);
    });
  });
});
