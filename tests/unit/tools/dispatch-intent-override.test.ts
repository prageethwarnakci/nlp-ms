/**
 * Dispatch Intent Tool — Override / Dispatch-Gate Edge Cases
 *
 * Covers the `override` flag logic in handleDispatchIntentTool
 * (src/tools/dispatch-intent.ts) at the unit level. Prior to this file,
 * override behavior was only exercised indirectly through the M3
 * integration suite (tests/integration/tools/intent-resolution.test.ts) —
 * there was no unit-level coverage of the confidence/candidates branching.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { z } from 'zod';
import { handleDispatchIntentTool, DISPATCH_INTENT_TOOL_INPUT_SCHEMA } from '../../../src/tools/dispatch-intent';
import { applyInterpretedGuidance } from '../../../src/tools/intent-reasoning-summary';
import { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { signConfirmation } from '../../../src/tools/confirmation-tokens';
import { withVerdict } from './helpers/dispatch-intent-harness';
import { useInMemorySpentNonceStore } from './helpers/spent-nonce-store';

// Spends go to a fresh in-memory store per test, never to a database the shell's POSTGRES_HOST names (#350, CR-003).
useInMemorySpentNonceStore();

// Issue #237 Phase 2: dispatchIntent reads readiness and holds only from the dispatch verdict resolveIntent signs, so each
// result below that stands in for a resolve output is signed with withVerdict, naming the hold resolveIntent would sign.
const INFERRED = { withheld: ['OPERATION_INFERRED'] };

const mockLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

/**
 * A createIntent result with an inferred operation (no `reason: 'defined'`): withheld as OPERATION_INFERRED, which an override
 * may lift, or ready when `ready` is true (a result the gate made ready).
 */
function inferredResolveResult(overrides: {
  confidence?: number;
  candidates?: unknown;
  ready?: boolean;
} = {}): IntentResolutionResult {
  const ready = overrides.ready ?? false;
  return withVerdict({
    resolved: true,
    operation: {
      service: 'ic-ms',
      operation: 'createIntent',
      operationClass: 'create',
      inScope: true,
      confidence: overrides.confidence ?? 0.5,
      ...(overrides.candidates !== undefined ? { candidates: overrides.candidates } : {}),
    } as IntentResolutionResult['operation'],
    dispatch: { ready },
    requestBody: { name: 'Test' },
  }, ready ? {} : INFERRED);
}

describe('Dispatch Intent Tool — Override Edge Cases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
    process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
  });

  describe('Confidence boundary', () => {
    test('override=true with confidence exactly 0.0 is rejected (unresolvable)', async () => {
      const resolveResult = inferredResolveResult({ confidence: 0.0 });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        dryRun: true,
      });
      expect(result.status).toBe('rejected');
      expect(result.error?.code).toBe('OVERRIDE_NOT_ALLOWED');
      expect(result.error?.message).toMatch(/unresolvable/);
    });

    test('override=true with confidence just above 0.0 is allowed through the gate', async () => {
      const resolveResult = inferredResolveResult({ confidence: 0.01 });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        dryRun: true,
      });
      expect(result.status).not.toBe('rejected');
      expect(result.status).toBe('dry_run');
    });

    test('override=true with confidence undefined defaults to 0 and is rejected', async () => {
      // Built directly (not via inferredResolveResult) because that helper's
      // `confidence ?? 0.5` default would swallow an explicit undefined.
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
        } as IntentResolutionResult['operation'],
        dispatch: { ready: false },
        requestBody: { name: 'Test' },
      };
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        dryRun: true,
      });
      expect(result.status).toBe('rejected');
      expect(result.error?.code).toBe('OVERRIDE_NOT_ALLOWED');
    });
  });

  describe('Ambiguous candidates', () => {
    test('override=true with candidates: null does not throw and is not treated as ambiguous', async () => {
      const resolveResult = inferredResolveResult({ confidence: 0.6, candidates: null });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        dryRun: true,
      });
      expect(result.status).toBe('dry_run');
    });

    test('override=true with candidates: undefined does not throw and is not treated as ambiguous', async () => {
      const resolveResult = inferredResolveResult({ confidence: 0.6, candidates: undefined });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        dryRun: true,
      });
      expect(result.status).toBe('dry_run');
    });

    test('override=true with an empty candidates array is not treated as ambiguous', async () => {
      const resolveResult = inferredResolveResult({ confidence: 0.6, candidates: [] });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        dryRun: true,
      });
      expect(result.status).toBe('dry_run');
    });

    test('override=true with a non-empty candidates array is rejected as ambiguous', async () => {
      const resolveResult = inferredResolveResult({
        confidence: 0.6,
        candidates: [{ operation: 'createIntent' }, { operation: 'createDraft' }],
      });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        dryRun: true,
      });
      expect(result.status).toBe('rejected');
      expect(result.error?.code).toBe('OVERRIDE_NOT_ALLOWED');
      expect(result.error?.message).toMatch(/ambiguous/);
      expect(result.error?.message).toMatch(/2 candidates/);
    });
  });

  describe('override must never bypass confirmation-token verification (security regression)', () => {
    // These cover the dangerous combination the pre-existing suite never
    // exercised: dispatch.ready=false (bypassed via override) AND dryRun=false
    // (real, non-preview execution). Previously, dispatch-intent.ts's token
    // verification block ran only `if (resolveResult.dispatch?.ready && !dryRun)`
    // -- so when override bypassed the readiness gate while ready stayed false,
    // verification was skipped entirely and ANY truthy confirmationToken string
    // reached dispatchOperation unverified, which for destructive/conditional
    // ops only checks token *presence*, not validity.

    function destructiveResolveResult(target = 'int-victim-001'): IntentResolutionResult {
      return withVerdict({
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'deleteIntent',
          operationClass: 'destructive',
          inScope: true,
          confidence: 1.0,
          target: { intentId: target },
        } as IntentResolutionResult['operation'],
        dispatch: { ready: false }, // no confirmationBody or token: the verdict withholds it as an inferred operation
        requestBody: {},
      }, INFERRED);
    }

    test('override=true, ready=false, NO token, dryRun=false -> needs_confirmation (does not execute)', async () => {
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: destructiveResolveResult(),
        override: true,
        // no confirmationToken, no dryRun
      });
      expect(result.status).toBe('needs_confirmation');
      // Must hand back a freshly-signed token bound to THIS body -- there was
      // no prior resolveIntent call to have already issued one (ready was false).
      expect(typeof (result as any).confirmationToken).toBe('string');
      expect((result as any).confirmationToken.length).toBeGreaterThan(0);
    });

    test('override=true, ready=false, BOGUS unverified token, dryRun=false -> rejected, not dispatched', async () => {
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: destructiveResolveResult(),
        override: true,
        confirmationToken: 'literally-anything-unverified',
        // dryRun omitted -> defaults to false -> would be REAL execution if the bug were still present
      });
      expect(result.status).toBe('rejected');
      expect(result.error?.code).toBe('INVALID_TOKEN');
    });

    test('override=true, ready=false, VALID token from the preview step, dryRun=true -> proceeds (dry_run)', async () => {
      // Prove the fix doesn't just reject everything -- a token honestly signed
      // over the real current operation/body, obtained via the needs_confirmation
      // bootstrap response, must still be accepted.
      const resolveResult = destructiveResolveResult();
      const preview = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
      });
      expect(preview.status).toBe('needs_confirmation');

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        confirmationToken: (preview as any).confirmationToken,
        dryRun: true,
      });
      expect(result.status).toBe('dry_run');
    });

    test('override=true, ready=false, VALID preview token, dryRun=false -> actually executes (real dispatch still works end-to-end)', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        status: 204,
        headers: { get: () => null },
        json: async () => { throw new Error('no json body'); },
        text: async () => '',
      });
      vi.stubGlobal('fetch', fetchMock);

      const resolveResult = destructiveResolveResult();
      const preview = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
      });
      expect(preview.status).toBe('needs_confirmation');

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        confirmationToken: (preview as any).confirmationToken,
      });
      expect(result.status).toBe('dispatched');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toContain('/intent/int-victim-001');

      vi.unstubAllGlobals();
    });

    test('a token signed for a DIFFERENT target is rejected (proves body-binding, not just presence)', async () => {
      const legitBody = { method: 'DELETE', path: '/intentManagement/v5/intent/int-OTHER', operation: 'deleteIntent', requestBody: {}, target: { intentId: 'int-OTHER' } };
      const tokenForDifferentTarget = signConfirmation(legitBody, process.env.DISPATCH_TOKEN_SECRET!);

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: destructiveResolveResult('int-victim-001'),
        override: true,
        confirmationToken: tokenForDifferentTarget,
      });
      expect(result.status).toBe('rejected');
      expect(result.error?.code).toBe('INVALID_TOKEN');
    });
  });

  describe('Override is a no-op once dispatch.ready is already true', () => {
    test('override=true with dispatch.ready=true still requires a confirmation token', async () => {
      const resolveResult = inferredResolveResult({ confidence: 0.8, ready: true });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        // no confirmationToken, no dryRun — override must not bypass the token gate
      });
      expect(result.status).toBe('needs_confirmation');
    });

    test('override=true with dispatch.ready=true and a valid token dispatches normally', async () => {
      const confirmationBody = { operation: 'createIntent', requestBody: { name: 'Test' } };
      const token = signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!);
      const resolveResult: IntentResolutionResult = withVerdict({
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence: 0.8,
        },
        dispatch: { ready: true, confirmationBody, confirmationToken: token },
        requestBody: { name: 'Test' },
      });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        confirmationToken: token,
        dryRun: true, // avoid a real HTTP call; just prove routing is unaffected by override
      });
      expect(result.status).toBe('dry_run');
    });
  });

  // PRD #57: dispatch.ready is now false when AI/regex diverge, not just
  // when the operation is 'inferred'. Prove dispatchIntent's override
  // mechanism handles this not-ready reason: its rejection rules key off
  // confidence===0.0, a non-empty candidates[] and (since issue #237 Phase 2)
  // a verdict hold that refuses override, none of which apply to a
  // divergence-only not-ready result whose warning offers override.
  describe('override with divergence-caused dispatch.ready:false (PRD #57)', () => {
    // Signed with the warning as its only hold, which an override may lift. For OPERATION_DIVERGENCE that is the variant
    // against a missing or `unknown` deterministic operation; against a concrete one the verdict refuses the override
    // (issue #237 Phase 2, pinned in dispatch-intent-verdict-tokens.test.ts).
    function divergentResolveResult(warningReason: string, confidence = 0.85): IntentResolutionResult {
      return withVerdict({
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence,
          reason: 'defined',
        } as IntentResolutionResult['operation'],
        warnings: [{ code: 'VALIDATION_WARNING', reason: warningReason, message: 'AI and deterministic resolution disagreed.', httpStatus: 200 }],
        dispatch: { ready: false },
        requestBody: { name: 'Test' },
      }, { withheld: [warningReason] });
    }

    test.each([
      'TARGETS_DIVERGENCE',
      'CONSTRAINTS_DIVERGENCE',
      'OPERATION_DIVERGENCE',
      'LOCATION_DIVERGENCE',
      'PREFERENCE_DIVERGENCE',
      'DOMAIN_AMBIGUITY_DIVERGENCE',
    ])('override=true succeeds for %s (dispatch.ready:false, confidence>0, no candidates) -> needs_confirmation', async (reason) => {
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: divergentResolveResult(reason),
        override: true,
        dryRun: false,
        // no confirmationToken -- none was issued when not-ready
      });
      expect(result.status).toBe('needs_confirmation');
      expect(typeof (result as any).confirmationToken).toBe('string');
      expect((result as any).confirmationToken.length).toBeGreaterThan(0);
      expect(result.error).toBeUndefined();
    });

    test('regression: confidence===0.0 still rejects override even with a divergence warning present', async () => {
      const resolveResult = divergentResolveResult('TARGETS_DIVERGENCE', 0.0);
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        dryRun: true,
      });
      expect(result.status).toBe('rejected');
      expect(result.error?.code).toBe('OVERRIDE_NOT_ALLOWED');
      expect(result.error?.message).toMatch(/unresolvable/);
    });

    test('regression: ambiguous candidates still rejects override even with a divergence warning present', async () => {
      const resolveResult: IntentResolutionResult = {
        ...divergentResolveResult('OPERATION_DIVERGENCE'),
        operation: {
          ...divergentResolveResult('OPERATION_DIVERGENCE').operation,
          candidates: [{ operation: 'createIntent' }, { operation: 'createDraft' }],
        } as IntentResolutionResult['operation'],
      };
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        dryRun: true,
      });
      expect(result.status).toBe('rejected');
      expect(result.error?.code).toBe('OVERRIDE_NOT_ALLOWED');
      expect(result.error?.message).toMatch(/ambiguous/);
    });

    // The base case override:true is meant to bypass: without it, a
    // divergence-caused not-ready result must still be blocked, exactly
    // like the pre-existing inferred-operation not-ready case.
    test('plain dispatch (override omitted) against a divergence-caused not-ready result is rejected with DISPATCH_NOT_READY', async () => {
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: divergentResolveResult('TARGETS_DIVERGENCE'),
        dryRun: false,
        // override omitted entirely
      });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('DISPATCH_NOT_READY');
    });

    test('plain dispatch with override explicitly false against a divergence-caused not-ready result is rejected with DISPATCH_NOT_READY', async () => {
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: divergentResolveResult('CONSTRAINTS_DIVERGENCE'),
        override: false,
        dryRun: false,
      });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('DISPATCH_NOT_READY');
    });

    test('full round-trip: override -> needs_confirmation -> dispatch with returned token -> dry_run succeeds', async () => {
      const resolveResult = divergentResolveResult('LOCATION_DIVERGENCE');
      const preview = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
      });
      expect(preview.status).toBe('needs_confirmation');

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        confirmationToken: (preview as any).confirmationToken,
        dryRun: true,
      });
      expect(result.status).toBe('dry_run');
    });
  });

  // PRD #68: domain-ambiguity divergence is shaped differently from every
  // other divergence reason above — it's the ONE case that also sets the
  // TOP-LEVEL `resolveResult.ambiguous`/`resolveResult.candidates` fields
  // (mergeAIandRegexResultsInner's PRD #68 branch carries the ambiguous
  // side's candidates through as informational context), not just
  // `resolveResult.operation.candidates`. This proves the override
  // mechanism's ambiguity rejection — which only ever inspects
  // `resolveResult.operation.candidates` (dispatch-intent.ts:210) — is
  // genuinely indifferent to the top-level fields, so a real
  // mergeAIandRegexResults output for this new divergence type dispatches
  // successfully with override, exactly like every other divergence type.
  describe('override with domain-ambiguity-divergence-caused dispatch.ready:false (PRD #68)', () => {
    function domainAmbiguityResolveResult(): IntentResolutionResult {
      return withVerdict({
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence: 1.0,
          reason: 'defined',
          // No `candidates` here — this is the field the override gate
          // actually inspects, and it must stay absent/empty for this case.
        } as IntentResolutionResult['operation'],
        // Top-level ambiguous/candidates — the shape unique to this
        // divergence type, populated by the merge branch for caller
        // visibility into the contested domains, NOT read by the override
        // gate.
        ambiguous: true,
        candidates: [
          { domainKey: 'mobile-connectivity', serviceType: 'mobile-broadband', matchedAlias: 'mobile broadband', confidence: 1.0 },
          { domainKey: 'fixed-connectivity', serviceType: 'fixed-broadband', matchedAlias: 'broadband', confidence: 1.0 },
        ],
        warnings: [{ code: 'VALIDATION_WARNING', reason: 'DOMAIN_AMBIGUITY_DIVERGENCE', message: 'AI flagged competing services (mobile-broadband, fixed-broadband), but deterministic resolution resolved confidently to "mobile-broadband". Dispatch is withheld. Confirm the service, then use override:true to dispatch if the operation allows an override.', httpStatus: 200 }],
        dispatch: { ready: false },
        requestBody: { name: 'Mobile Broadband Intent' },
      }, { withheld: ['DOMAIN_AMBIGUITY_DIVERGENCE'] });
    }

    test('override=true succeeds despite top-level ambiguous:true + candidates (only operation.candidates gates ambiguity) -> needs_confirmation', async () => {
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: domainAmbiguityResolveResult(),
        override: true,
        dryRun: false,
      });
      expect(result.status).toBe('needs_confirmation');
      expect(typeof (result as any).confirmationToken).toBe('string');
      expect((result as any).confirmationToken.length).toBeGreaterThan(0);
      expect(result.error).toBeUndefined();
    });

    test('plain dispatch (override omitted) against a domain-ambiguity-divergence result is rejected with DISPATCH_NOT_READY', async () => {
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: domainAmbiguityResolveResult(),
        dryRun: false,
      });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('DISPATCH_NOT_READY');
    });

    test('full round-trip: override -> needs_confirmation -> dispatch with returned token -> dry_run succeeds (end-to-end proof for PRD #68)', async () => {
      const resolveResult = domainAmbiguityResolveResult();
      const preview = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
      });
      expect(preview.status).toBe('needs_confirmation');

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        override: true,
        confirmationToken: (preview as any).confirmationToken,
        dryRun: true,
      });
      expect(result.status).toBe('dry_run');
    });
  });
});

describe('Dispatch Intent Tool — a resolveResult carrying the reasoning-summary fields', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
    process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
  });

  const reasoning = { semanticAi: 'SUCCESS', deterministic: 'FAILED', operation: 'DIVERGED', serviceType: 'MATCHED', location: 'NOT_GROUNDED' } as const;
  const withNewFields = (base: IntentResolutionResult): IntentResolutionResult => ({
    ...base,
    interpretedQuery: 'create lb in melbourne',
    interpretedQueryVerified: true,
    reasoning,
  });

  test('override=true with the new fields is processed the same as without them', async () => {
    const base = inferredResolveResult({ confidence: 0.6 });

    const plain = await handleDispatchIntentTool(null, mockLogger, { resolveResult: base, override: true, dryRun: true });
    const carrying = await handleDispatchIntentTool(null, mockLogger, { resolveResult: withNewFields(base), override: true, dryRun: true });

    expect(plain.status).toBe('dry_run');
    expect(carrying).toEqual(plain);
  });

  test('without override the new fields do not make a withheld result dispatchable', async () => {
    const result = await handleDispatchIntentTool(null, mockLogger, {
      resolveResult: withNewFields(inferredResolveResult({ confidence: 0.6 })),
      dryRun: false,
    });

    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('DISPATCH_NOT_READY');
  });

  test('the tool input schema accepts a resolveResult that carries them', () => {
    const parsed = z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA).safeParse({
      resolveResult: withNewFields(inferredResolveResult({ confidence: 0.6 })),
      override: true,
    });

    expect(parsed.success).toBe(true);
  });

  // The proceed offer in `guidance` must only appear where dispatchIntent would accept override:true.
  test.each([
    ['confidence 0', { confidence: 0.0 }],
    ['confidence undefined', { confidence: undefined }],
    ['confidence above 0', { confidence: 0.6 }],
    ['one candidate', { confidence: 0.6, candidates: [{ operation: 'createIntent', confidence: 0.6 }] }],
    ['an empty candidate list', { confidence: 0.6, candidates: [] }],
    ['candidates null', { confidence: 0.6, candidates: null }],
  ])('guidance is offered exactly when dispatchIntent accepts override:true (%s)', async (_label, overrides) => {
    const resolveResult = withNewFields(inferredResolveResult(overrides));
    if (overrides.confidence === undefined) delete (resolveResult.operation as { confidence?: number }).confidence;
    const dispatched = await handleDispatchIntentTool(null, mockLogger, { resolveResult, override: true, dryRun: true });
    const offered: IntentResolutionResult = { ...resolveResult, guidance: undefined };

    applyInterpretedGuidance(offered, true);

    expect(offered.guidance !== undefined).toBe(dispatched.status !== 'rejected');
  });
});

// OpenSpec change warn-partial-deterministic-and-show-original-query (task 1.3): the result now may also
// carry `originalQuery` and a non-gating DETERMINISTIC_PATH_PARTIAL warning. dispatchIntent builds its
// resolveResult input from the resolve output schema with `.partial().passthrough()`
// (src/tools/dispatch-intent.ts), so neither may change how a result is accepted, gated or dispatched.
describe('Dispatch Intent Tool — a resolveResult carrying originalQuery and a DETERMINISTIC_PATH_PARTIAL warning', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
    process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
  });

  const partialWarning = {
    code: 'VALIDATION_WARNING',
    reason: 'DETERMINISTIC_PATH_PARTIAL',
    message: 'Deterministic resolution only partly succeeded (operation: MATCHED, service type: MATCHED, location: NOT_GROUNDED); it did not confirm this result on its own.',
    httpStatus: 200,
  };
  const withNewFields = (base: IntentResolutionResult): IntentResolutionResult => ({
    ...base,
    interpretedQuery: 'create lb in melbourne',
    originalQuery: 'crat lb in melb',
    warnings: [...(base.warnings ?? []), partialWarning],
  });

  test('override=true is processed the same as without the new field and warning', async () => {
    const base = inferredResolveResult({ confidence: 0.6 });

    const plain = await handleDispatchIntentTool(null, mockLogger, { resolveResult: base, override: true, dryRun: true });
    const carrying = await handleDispatchIntentTool(null, mockLogger, { resolveResult: withNewFields(base), override: true, dryRun: true });

    expect(plain.status).toBe('dry_run');
    expect(carrying).toEqual(plain);
  });

  test('a dispatch-ready result that carries them still dispatches with its confirmation token', async () => {
    const confirmationBody = { operation: 'createIntent', requestBody: { name: 'Test' } };
    const token = signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!);
    const ready: IntentResolutionResult = {
      resolved: true,
      operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.8 } as IntentResolutionResult['operation'],
      dispatch: { ready: true, confirmationBody, confirmationToken: token },
      requestBody: { name: 'Test' },
    };

    const result = await handleDispatchIntentTool(null, mockLogger, { resolveResult: withNewFields(ready), confirmationToken: token, dryRun: true });

    expect(result.status).toBe('dry_run');
  });

  test('without override the warning does not make a withheld result dispatchable, and it is not what withholds it', async () => {
    const result = await handleDispatchIntentTool(null, mockLogger, {
      resolveResult: withNewFields(inferredResolveResult({ confidence: 0.6 })),
      dryRun: false,
    });

    expect(result.status).toBe('error');
    expect(result.error?.code).toBe('DISPATCH_NOT_READY');
  });

  test('the tool input schema accepts a resolveResult that carries them, and keeps them', () => {
    const parsed = z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA).safeParse({
      resolveResult: withNewFields(inferredResolveResult({ confidence: 0.6 })),
      override: true,
    });

    expect(parsed.success).toBe(true);
    expect(parsed.data?.resolveResult).toMatchObject({ originalQuery: 'crat lb in melb', warnings: [partialWarning] });
  });

  test('the tool input schema rejects an originalQuery that is not a string', () => {
    const parsed = z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA).safeParse({
      resolveResult: { ...inferredResolveResult({ confidence: 0.6 }), originalQuery: 42 },
      override: true,
    });

    expect(parsed.success).toBe(false);
  });
});
