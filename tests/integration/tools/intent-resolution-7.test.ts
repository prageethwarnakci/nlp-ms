/**
 * Integration Test: Intent Resolution NLP (one of a 10-file split, see
 * helpers/intent-resolution-shared.ts for why and endpoint details).
 * This file (7 of 10) covers "M3 Write Flows (Stub IC-MS)" > "Operation Confidence & Override Model".
 */

import { describe, test, expect, beforeAll, beforeEach } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import {
  NLP_URL,
  DISPATCH_URL,
  setupIntentResolutionKb,
  bindIntentResolutionHelpers,
} from './helpers/intent-resolution-shared.js';
import { signedHolds } from './helpers/signed-dispatch-verdict.js';

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  const { resolveUntilDispatchReady } = bindIntentResolutionHelpers(integrationTest);

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  describe('M3 Write Flows (Stub IC-MS)', () => {
    describe('Operation Confidence & Override Model', () => {
      test('EXPLICIT operation: confidence 1.0, reason "defined", dispatch ready', async () => {
        // NLP Command: "create surgical slice in Sydney" — explicit "create" verb.
        // Retry on AI/regex divergence (see resolveUntilDispatchReady) since
        // this test specifically asserts dispatch.ready, not just resolved.
        const result = await resolveUntilDispatchReady('create surgical slice in Sydney');

        if (result?.resolved) {
          expect(result?.operation?.confidence).toBe(1.0);
          expect(result?.operation?.reason).toBe('defined');
          expect(result?.dispatch?.ready).toBe(true);
          expect(result?.operation?.confidenceReason).toBeUndefined(); // Only for inferred
        }
      }, 300000);

      // PRD #51: the regex classifier no longer guesses createIntent at
      // 0.6-0.9 confidence for a bare noun-phrase with no explicit verb —
      // that's now operation: 'unknown', reason: 'unresolvable' (the same
      // tier as the UNRESOLVABLE test below). This test runs through the
      // full AI+regex pipeline (AI is available in this environment), and
      // AI's own independent classification is untouched by this PRD — on
      // divergence, AI's classification is kept authoritative (see
      // OPERATION_DIVERGENCE handling), so the *merged* result may still
      // show a confident operation if AI itself found one. What this PRD
      // guarantees, and what's safe to assert regardless of AI's behavior:
      // dispatch is never ready for a bare noun-phrase with no verb, and if
      // AI also couldn't tell, the surfaced operation is genuinely 'unknown'
      // rather than a silent regex guess.
      test('bare noun-phrase with no verb: regex no longer guesses createIntent (PRD #51)', async () => {
        const res = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'surgical slice in Sydney', submit: true,
        });
        const result = (res as any)?.data?.result;

        expect(result?.dispatch?.ready).toBe(false);
        if (result?.operation?.operation === 'unknown') {
          expect(result?.operation?.confidence).toBe(0.0);
          expect(result?.operation?.reason).toBe('unresolvable');
          expect(result?.renegotiationReason).toBe('OPERATION_UNDETERMINED');
        }
      }, 300000);

      test('UNRESOLVABLE operation: confidence 0.0, no operation, block dispatch, no override', async () => {
        // NLP Command: empty or gibberish — can't determine operation at all
        const res = await integrationTest.httpClient.post(NLP_URL, {
          intent: '', submit: true,
        });
        const result = (res as any)?.data?.result;

        expect(result?.resolved).toBe(false);
        // 'unknown' sentinel, not undefined — OperationClassification's fields
        // (service/operation/operationClass/inScope) are all required, mirroring
        // classifyOperation's own 'unknown' fallback (operation-classifier.ts's
        // make('unknown', ...)). A previous `as OperationClassification` cast
        // here silently lied to the type system with a partial object;
        // RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA's runtime validation caught it
        // (2026-07-10) — see mcp-structured-output-prd.txt.
        expect(result?.operation?.operation).toBe('unknown');
        expect(result?.operation?.confidence).toBe(0.0);
        expect(result?.dispatch?.ready).toBe(false);
        expect(result?.refinementNeeded).toBe(true);
      }, 300000);

      // PRD #51: previously asserted operation.reason === 'inferred'
      // unconditionally for this exact bare-noun intent — that assumed
      // regex's old 0.6-confidence guess. Regex itself no longer produces
      // 'inferred' for this input; the *merged* result's reason now depends
      // on whatever AI independently classifies (unaffected by this PRD).
      // What stays true regardless: dispatch is never ready for a
      // non-'defined' operation reason, whether that reason is AI's own
      // 'inferred' or regex's 'unresolvable'.
      test('bare-noun intent without a "defined" operation reason: dispatch not ready, override still meaningful to discuss', async () => {
        const nlpRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'surgical slice in Sydney', submit: true,
        });
        const result = (nlpRes as any)?.data?.result;

        expect(result?.operation?.reason).not.toBe('defined');
        expect(result?.dispatch?.ready).toBe(false);
        // confidenceReason is regex-classifier-specific (operation-classifier.ts's
        // make() helper) — when AI and regex diverge, mergeAIandRegexResults
        // deliberately keeps AI's operation object as authoritative (see
        // intent-resolution-merge.test.ts's "regex operation 'unknown' against
        // a confident AI operation still fires OPERATION_DIVERGENCE" test),
        // and AI's own structured output has no confidenceReason field. Either
        // field being present is sufficient evidence for a human to review.
        expect(result?.operation?.confidenceReason || result?.operation?.reason).toBeTruthy();

        // Step 2: Human decides to override ("I know it's uncertain, dispatch
        // anyway"). Whether this succeeds depends on live AI output (not
        // deterministic in this environment, same non-determinism the
        // "AI/regex divergence gates dispatch" test above branches on):
        //   - confidence 0.0 (regex-only 'unresolvable' fallback) -> override
        //     is correctly REJECTED (OVERRIDE_NOT_ALLOWED); cannot override
        //     a truly unresolvable operation.
        //   - confidence > 0.0 (AI classified something, just not 'defined')
        //     -> override bootstraps a token, and confirming it dispatches,
        //     unless (issue #237 Phase 2) the signed verdict names a hold no
        //     override lifts (an unresolved result, say): then it is refused.
        const overrideAttempt = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: result,
          override: true,
        });
        const overrideOutcome = (overrideAttempt as any)?.data?.result;

        if ((result?.operation?.confidence ?? 0) === 0.0) {
          expect(overrideOutcome?.status).toBe('rejected');
          expect(overrideOutcome?.error?.code).toBe('OVERRIDE_NOT_ALLOWED');
        } else if ((signedHolds(result)?.noOverride ?? []).length > 0) {
          expect(overrideOutcome).toMatchObject({
            status: 'rejected',
            reason: 'HOLD_NOT_OVERRIDABLE',
            error: { code: 'OVERRIDE_NOT_ALLOWED' },
          });
        } else {
          expect(overrideOutcome?.status).toBe('needs_confirmation');
          expect(typeof overrideOutcome?.confirmationToken).toBe('string');

          const confirmedDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
            resolveResult: result,
            override: true,
            confirmationToken: overrideOutcome.confirmationToken,
          });
          const confirmedOutcome = (confirmedDispatch as any)?.data?.result;
          expect(confirmedOutcome?.status).toBe('dispatched');
        }
      }, 300000);

      test('UNRESOLVABLE → OVERRIDE REJECTED: cannot override zero confidence operations', async () => {
        // Step 1: Get unresolvable operation (empty intent)
        const nlpRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: '', submit: true,
        });
        const result = (nlpRes as any)?.data?.result;

        // Verify confidence is 0.0 (unresolvable)
        expect(result?.operation?.confidence).toBe(0.0);
        expect(result?.resolved).toBe(false);
        expect(result?.refinementNeeded).toBe(true);

        // Step 2: Try to override (human says: "dispatch anyway")
        // This MUST be rejected - cannot guess when confidence is 0.0
        const dispatchRes = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: result,
          override: true, // Human tries to override zero confidence
        });
        const outcome = (dispatchRes as any)?.data?.result;
        expect(outcome?.status).toBe('rejected');
        expect(outcome?.error?.code).toBe('OVERRIDE_NOT_ALLOWED');
        expect(outcome?.error?.message).toContain('Cannot override unresolvable operation');
      }, 300000);

      test('AMBIGUOUS → OVERRIDE REJECTED: cannot override ambiguous operations with candidates', async () => {
        // Step 1: Get ambiguous operation (multiple candidates)
        // Example: "submit the load balancer" could be submitExistingDraft OR createIntent
        const nlpRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'submit the load balancer', submit: true,
        });
        const result = (nlpRes as any)?.data?.result;

        // Verify it's ambiguous with candidates
        if (result?.ambiguous) {
          expect(result?.dispatch?.ready).toBe(false);

          // No location was given, so this can also land on the unrelated
          // LOCATION_NOT_PROVIDED refinement path (issue #82), which also
          // sets ambiguous:true but never attaches top-level
          // operationCandidates — that path is out of scope for this test
          // (it isn't the operation-ambiguity-with-candidates scenario
          // being verified here), so just confirm operationCandidates is
          // correctly absent rather than attempting the override/dispatch
          // steps below, which target a different rejection reason. Same
          // refinementNeeded-branching technique as commit 91198b05.
          if (result?.refinementNeeded) {
            expect(result?.operationCandidates).toBeUndefined();
          } else {
            expect(Array.isArray(result?.operationCandidates)).toBe(true);
            expect(result?.operationCandidates?.length).toBeGreaterThanOrEqual(2);

            // Step 2: Try to override ambiguous operation. This MUST be
            // rejected — needs clarification on WHICH operation, not just
            // confidence (dispatch-intent.ts gates on resolveResult.operation
            // .candidates, populated alongside the top-level operationCandidates
            // whenever ambiguous — see intent-resolution.ts's gatedResult
            // .operationCandidates assignment).
            const dispatchRes = await integrationTest.httpClient.post(DISPATCH_URL, {
              resolveResult: result,
              override: true, // Human tries to override ambiguity
            });
            const outcome = (dispatchRes as any)?.data?.result;
            expect(outcome?.status).toBe('rejected');
            expect(outcome?.error?.code).toBe('OVERRIDE_NOT_ALLOWED');
            expect(outcome?.error?.message).toContain('Cannot override ambiguous operation');
          }
        }
      }, 300000);
    });
  });
});
