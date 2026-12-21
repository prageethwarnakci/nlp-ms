/**
 * Cross-agent review finding CR-004 (2026-07-28): the AI resolution prompt
 * is designed exclusively around the createIntent shape (it asks the model
 * for constraints.serviceType + specification.specId), so a read/destructive
 * intent — which only carries a target id, never a create-body — correctly
 * gets understood by the AI (resolved:true, operationClass:'read'/
 * 'destructive') but validateAIResolvedResult's required-field check used to
 * demand serviceType/specId unconditionally, downgrading every such response
 * to INCOMPLETE_AI_RESPONSE and producing a confusing AI_PATH_FAILED
 * warning even though the AI understood the intent correctly.
 *
 * Fix (validateAIResolvedResult, intent-resolution.ts:~458): only require
 * constraints.serviceType/specification.specId when the AI's own reported
 * operation.operationClass is NOT 'read'/'destructive' — mirroring
 * intentRegexResolution's own read/destructive early-return, which already
 * returns `{ resolved: true, operation }` with no constraints/specification
 * either (intent-resolution.ts:~2686).
 *
 * Deliberately does NOT short-circuit read/destructive intents to a
 * regex-only path before AI is called: an earlier version of this fix did
 * that, and broke intent-resolution-divergence-gate.test.ts's class-level
 * divergence case (regex misclassifies a genuine create as read due to
 * verb-phrasing overlap; AI's cross-check is what catches it). AI must still
 * run and participate in divergence detection for every intent.
 *
 * Follow-up fix (live regression, CI on PR #69, 2026-07-29): the exemption
 * above was too broad — it accepted ANY operationClass:'read' response with
 * no further check, re-opening the exact hole intentRegexResolution's own
 * read/destructive early-return already guards against. classifyOperation's
 * READ_VERB pattern matches ANY "what is X" phrasing, so a fully
 * out-of-domain nonsense intent ("what is the weather in London today") is
 * classified as a confident getIntent read by AI with no target id and zero
 * domain relevance — and the exemption let that resolved:true sail through
 * unvalidated, winning the merge over regex's own (correct) rejection. The
 * exemption now additionally requires the same actionable-signal strength
 * intentRegexResolution's read gate requires: an explicit target id, or
 * operation === 'listIntents'. 'destructive' keeps its unconditional
 * exemption (DELETE_VERB is a deliberately low-false-positive pattern, same
 * reasoning as intentRegexResolution's own destructive exemption).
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

import { handleResolveIntentTool, validateAIResolvedResult } from '../../../src/tools/intent-resolution.js';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

function aiReadJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    resolved: true,
    confidence: 0.95,
    entityConfidence: {},
    operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 0.95, reason: 'inferred', target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' } },
    ...overrides,
  });
}

function nlpMsWith(finalMessage: string): NlpMs {
  const toolLoop = vi.fn(async (_config: ToolLoopConfig): Promise<AgenticResult> => ({ finalMessage, iterations: 1, toolCallsExecuted: [] }));
  return { ai: { isInitialized: vi.fn(() => true), toolLoop } } as unknown as NlpMs;
}

describe('read/destructive AI responses are no longer downgraded to INCOMPLETE_AI_RESPONSE (CR-004)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockAuditResolution.mockResolvedValue(undefined);
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  describe('Positive Cases — validateAIResolvedResult unit behavior', () => {
    test('resolved:true with operationClass "read" and no constraints/specification passes through unmodified', () => {
      const input = JSON.parse(aiReadJson());
      const result = validateAIResolvedResult(input, mockLogger, 'req-unit-read');

      expect(result.resolved).toBe(true);
      expect(result.errors).toBeUndefined();
      expect(result.operation).toMatchObject({ operation: 'getIntent', operationClass: 'read' });
    });

    test('resolved:true with operationClass "destructive" and no constraints/specification passes through unmodified', () => {
      const input = JSON.parse(aiReadJson({
        operation: { service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 0.95, reason: 'inferred', target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' } },
      }));
      const result = validateAIResolvedResult(input, mockLogger, 'req-unit-destructive');

      expect(result.resolved).toBe(true);
      expect(result.errors).toBeUndefined();
      expect(result.operation).toMatchObject({ operation: 'deleteIntent', operationClass: 'destructive' });
    });
  });

  describe('Positive Cases — end-to-end resolveIntent no longer emits AI_PATH_FAILED for a correct read', () => {
    test('"check status of intent <uuid>" resolves without an AI_PATH_FAILED warning', async () => {
      const nlpMs = nlpMsWith(aiReadJson());

      const response = await handleResolveIntentTool(
        { intent: 'check status of intent 958c5c98-1f83-4b53-ac83-7244fa9e4800' },
        nlpMs,
        mockLogger,
        'req-getintent-e2e'
      );

      expect(nlpMs.ai!.toolLoop).toHaveBeenCalledTimes(1);
      const body = JSON.parse((response as any).content[0].text);
      expect(body.resolved).toBe(true);
      expect(body.warnings?.some((w: any) => w.reason === 'AI_PATH_FAILED')).toBeFalsy();
    });
  });

  describe('Negative / Regression Cases', () => {
    test('resolved:true with operationClass "create" and no serviceType is still downgraded to INCOMPLETE_AI_RESPONSE', () => {
      const input = JSON.parse(aiReadJson({
        operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.95, reason: 'defined' },
      }));
      const result = validateAIResolvedResult(input, mockLogger, 'req-unit-create-incomplete');

      expect(result.resolved).toBe(false);
      expect(result.errors).toContainEqual(expect.objectContaining({ reason: 'INCOMPLETE_AI_RESPONSE' }));
    });

    test('resolved:true with no operation object at all still requires serviceType/specId (unaffected by the read/destructive exemption)', () => {
      const input = JSON.parse(aiReadJson({ operation: undefined }));
      const result = validateAIResolvedResult(input, mockLogger, 'req-unit-no-operation');

      expect(result.resolved).toBe(false);
      expect(result.errors).toContainEqual(expect.objectContaining({ reason: 'INCOMPLETE_AI_RESPONSE', message: expect.stringContaining('serviceType') }));
    });

    // Live regression, CI on PR #69, 2026-07-29 ("rejects entirely unrelated
    // intent (confidence floor)"). Regression guard for the too-broad
    // version of the exemption: operationClass:'read' with NO target id and
    // not listIntents must NOT be exempted — it's exactly the confidence-
    // floor scenario ("what is the weather in London today") the exemption
    // must not swallow.
    test('resolved:true with operationClass "read" but no target id is NOT exempted — still requires serviceType/specId', () => {
      const input = JSON.parse(aiReadJson({
        operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 0.95, reason: 'defined' },
      }));
      const result = validateAIResolvedResult(input, mockLogger, 'req-unit-read-no-target');

      expect(result.resolved).toBe(false);
      expect(result.errors).toContainEqual(expect.objectContaining({ reason: 'INCOMPLETE_AI_RESPONSE', message: expect.stringContaining('serviceType') }));
    });

    // listIntents needs no target id to be exempted — mirrors
    // intentRegexResolution's own gate (requiresTarget:false).
    test('resolved:true with operationClass "read" and operation "listIntents" IS exempted despite no target id', () => {
      const input = JSON.parse(aiReadJson({
        operation: { service: 'ic-ms', operation: 'listIntents', operationClass: 'read', inScope: true, confidence: 0.95, reason: 'defined' },
      }));
      const result = validateAIResolvedResult(input, mockLogger, 'req-unit-listintents-no-target');

      expect(result.resolved).toBe(true);
      expect(result.errors).toBeUndefined();
    });
  });
});
