/**
 * Integration Test: Intent Resolution NLP (one of a 10-file split, see
 * helpers/intent-resolution-shared.ts for why and endpoint details).
 * This file (6 of 10) covers "M3 Write Flows (Stub IC-MS)" > "Error Cases & Validation".
 */

import { describe, test, expect, beforeAll, beforeEach } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import {
  NLP_URL,
  DISPATCH_URL,
  setupIntentResolutionKb,
  bindIntentResolutionHelpers,
} from './helpers/intent-resolution-shared.js';
import { signedHolds, withSignedVerdict } from './helpers/signed-dispatch-verdict.js';

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  const { resolveUntilDispatchReady } = bindIntentResolutionHelpers(integrationTest);

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  describe('M3 Write Flows (Stub IC-MS)', () => {
    describe('Error Cases & Validation', () => {
      test('read operation with no target id → renegotiation, not dispatch', async () => {
        // Reads are in-scope for NLP dispatch (policy 2026-07-11), but
        // "get surgical slice in Sydney" names no explicit id, so getIntent's
        // x-requires-target blocks dispatch via TARGET_ID_REQUIRED
        // renegotiation rather than dispatching against a literal "{id}".
        const readRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'get surgical slice in Sydney', submit: true,
        });
        const result = (readRes as any)?.data?.result;
        expect(result?.dispatch?.ready).not.toBe(true);
      }, 300000);

      test('destructive operation with no target id → renegotiation, not dispatch', async () => {
        // Destructive ops are in-scope for NLP dispatch too (policy
        // 2026-07-11), gated by the same confirmation-token flow as
        // create/conditional — but "delete surgical slice" names no explicit
        // id, so deleteIntent's x-requires-target blocks dispatch via
        // TARGET_ID_REQUIRED renegotiation instead.
        const deleteRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'delete surgical slice', submit: true,
        });
        const result = (deleteRes as any)?.data?.result;
        expect(result?.dispatch?.ready).not.toBe(true);
      }, 300000);

      test('ambiguous operation → refinement guidance', async () => {
        const ambigRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'slice', submit: true,
        });
        const result = (ambigRes as any)?.data?.result;
        // 'slice' alone has no location — implementation returns LOCATION_NOT_PROVIDED
        expect(result?.resolved).toBe(false);
      }, 300000);

      test('missing intent field → validation error', async () => {
        const noIntentRes = await integrationTest.httpClient.post(NLP_URL, {
          submit: true,
        });
        const result = (noIntentRes as any)?.data?.result;
        expect(result?.resolved).toBe(false);
      }, 300000);

      test('dispatch without valid token → rejected', async () => {
        const response = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'create surgical slice in Sydney', submit: true,
        });
        const result = (response as any)?.data?.result;
        const badDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: result,
          confirmationToken: 'invalid-token',
        });
        const outcome = (badDispatch as any)?.data?.result;
        expect(outcome?.status).toBe('rejected');
      }, 300000);

      test('submitExistingDraft without draftId → renegotiation needed', async () => {
        // "submit existing draft" without an ID requires renegotiation
        const res = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'submit my existing draft', submit: true,
        });
        const result = (res as any)?.data?.result;
        expect(result?.renegotiationNeeded).toBe(true);
        expect(result?.renegotiationReason).toBe('TARGET_DRAFT_REQUIRED');
        expect(result?.dispatch?.ready).toBe(false);
        expect(result?.guidance).toContain('draft intent ID');
      }, 300000);

      test('invalid location flows through but is gated (PRD #64: ungrounded locations require override)', async () => {
        // Location not in KB → resolves, but PRD #64's grounding gate now
        // blocks dispatch until the caller explicitly overrides — previously
        // this sailed through to II-MS with no local check at all.
        const res = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'create surgical slice in NonExistentCity', submit: true,
        });
        const result = (res as any)?.data?.result;
        // Spec + operation resolved, explicit verb → resolved:true
        expect(result?.resolved).toBe(true);
        // Location flows through as unknown (not in KB) — regex never
        // verified it, so entityConfidence.locationStatus is 'unverified'.
        expect(result?.constraints?.locationId).toBe('NonExistentCity');
        expect(result?.entityConfidence?.locationStatus).toBe('unverified');
        // Gated: LOCATION_NOT_GROUNDED requires override:true before dispatch.
        expect(result?.warnings).toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
        expect(result?.dispatch?.ready).toBe(false);
        expect(result?.dispatch?.confirmationToken).toBeUndefined();

        // Plain dispatch (no override) must be rejected, not silently proceed.
        const plainDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: result,
        });
        const plainOutcome = (plainDispatch as any)?.data?.result;
        expect(plainOutcome?.status).toBe('error');
        expect(plainOutcome?.error?.code).toBe('DISPATCH_NOT_READY');

        // override:true bootstraps a confirmation token instead of executing
        // immediately — this is the positive half: an ungrounded location can
        // still be dispatched, but only via an explicit human-confirmed
        // override round-trip, never silently.
        const overrideDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: result,
          override: true,
        });
        const overrideOutcome = (overrideDispatch as any)?.data?.result;

        // #347: a live-AI VERIFICATION_CONTRADICTED is a signed hold no override lifts, so the override is refused then.
        if ((signedHolds(result)?.noOverride ?? []).length > 0) {
          expect(overrideOutcome).toMatchObject({
            status: 'rejected',
            reason: 'HOLD_NOT_OVERRIDABLE',
            error: { code: 'OVERRIDE_NOT_ALLOWED' },
          });
        } else {
          expect(overrideOutcome?.status).toBe('needs_confirmation');
          expect(typeof overrideOutcome?.confirmationToken).toBe('string');

          // Second call with that token completes the round-trip: the
          // ungrounded location genuinely flows through to IC-MS once a human
          // has explicitly confirmed it.
          const confirmedDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
            resolveResult: result,
            override: true,
            confirmationToken: overrideOutcome.confirmationToken,
          });
          const confirmedOutcome = (confirmedDispatch as any)?.data?.result;
          expect(confirmedOutcome?.status).toBe('dispatched');
          expect(confirmedOutcome?.response?.status).toBe(201);
          expect(typeof confirmedOutcome?.response?.body?.id).toBe('string');
        }
      }, 300000);

      test('AMBIGUOUS: multi-operation "submit [service]" (submitExistingDraft vs createIntent)', async () => {
        // NLP Command: "submit the load balancer"
        // Expected: operation.candidates with 2+ options, ambiguous=true, dispatch blocked, guidance provided
        const res = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'submit the load balancer', submit: true,
        });
        const result = (res as any)?.data?.result;

        // Either ambiguous with candidates OR successfully resolved (if "the" doesn't trigger DEFINITE_REF)
        if (result?.ambiguous) {
          expect(result?.dispatch?.ready).toBe(false);

          // No location was given, so this can also land on the unrelated
          // LOCATION_NOT_PROVIDED refinement path (issue #82), which also
          // sets ambiguous:true but never attaches top-level
          // operationCandidates — branch on refinementNeeded so both
          // correctly-behaving outcomes pass, same technique as commit
          // 91198b05.
          if (result?.refinementNeeded) {
            expect(result?.operationCandidates).toBeUndefined();
          } else {
            expect(Array.isArray(result?.operationCandidates)).toBe(true);
            expect(result?.operationCandidates?.length).toBeGreaterThanOrEqual(2);
            expect(result?.guidance).toBeTruthy();
          }
        }
      }, 300000);

      test('AMBIGUOUS: domain-ambiguity-first + operation-ambiguity co-occur (operationCandidates must not be dropped)', async () => {
        // Regression guard for the bug tracked by
        // openspec/changes/archive/2026-08-06-fix-operation-candidates-ambiguous-guard: when
        // domain-ambiguity sets `ambiguous:true` BEFORE operation
        // classification runs, the `!gatedResult.ambiguous` guard of the M4
        // operation-candidates block in `handleResolveIntentTool`
        // (src/tools/intent-resolution.ts) used to skip attaching
        // `operationCandidates` even though `gatedResult.operation.candidates`
        // was populated -- confirmed live via 3 separate PR #81 CI failures,
        // each on a different pre-existing test case (occurring by chance,
        // not by design, hence "intermittent").
        //
        // This intent combines two triggers:
        //  - Domain half: "surgical slice with load balancing in Sydney" is
        //    the exact phrase the comment above that M4 block cites as the
        //    historical (2026-07-28) trigger for the PRD #68
        //    domain-ambiguity-divergence merge (the "exactly one path
        //    flagged domain ambiguity" branch of `mergeAIandRegexResultsInner`),
        //    where regex flags domain ambiguity (two literal high-confidence
        //    alias hits: "surgical slice", "load balancing") while AI
        //    resolves confidently, landing in the "exactly one path
        //    ambiguous" branch that sets `ambiguous:true` WITHOUT
        //    `refinementNeeded`.
        //  - Operation half: prefixing with "submit the " deterministically
        //    trips classifyOperation's SUBMIT_VERB + DEFINITE_REF branch --
        //    verified directly (no server, no AI) by calling
        //    classifyOperation('submit the surgical slice with load
        //    balancing in Sydney') from operation-classifier.ts, which
        //    returns candidates: [submitExistingDraft, createIntent].
        //
        // IMPORTANT — verified live 2026-08-03 (13 consecutive calls, same
        // AI provider/model as CI): with the CURRENT AI behavior, this
        // exact intent reliably lands in the OTHER branch instead --
        // AI now also independently agrees the domain is ambiguous (not
        // resolving confidently the way the 2026-07-28 comment describes),
        // which takes the "both paths ambiguous" branch
        // (refinementNeeded:true) every time observed, not the "exactly one
        // ambiguous" divergence branch this test was originally written to
        // force. That branch is a DIFFERENT, deliberately-unaffected code
        // path (design.md's own non-goal: operationCandidates is correctly
        // NOT attached when refinementNeeded is true, before or after the
        // fix) -- so the original unconditional assertions here were
        // failing for a reason unrelated to the guard bug, not because the
        // fix was wrong. AI's live domain-ambiguity judgment cannot be
        // forced deterministically without stubbing the AI provider, which
        // is out of scope for an integration test hitting the real server.
        //
        // Assertions below therefore branch on `refinementNeeded` so the
        // test is correct (and passes) under EITHER outcome, while still
        // acting as a real regression guard: if a future run (this
        // provider/model, or any other) DOES land in the divergence branch
        // (refinementNeeded:false), operationCandidates MUST be populated --
        // exactly the invariant the fix introduces.
        const res = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'submit the surgical slice with load balancing in Sydney', submit: true,
        });
        const result = (res as any)?.data?.result;

        expect(result?.ambiguous).toBe(true);
        expect(result?.dispatch?.ready).toBe(false);

        if (result?.refinementNeeded) {
          // "Both paths ambiguous" hard-block branch -- resolved stays false,
          // and operationCandidates is correctly never attached here,
          // unaffected by the fix.
          expect(result?.resolved).toBe(false);
          expect(result?.operationCandidates).toBeUndefined();
        } else {
          // The PRD #68 divergence branch this test targets -- it starts
          // from the confidently-resolved side (`chosen = {...confidentResult}`
          // in `mergeAIandRegexResultsInner`) and deliberately preserves
          // resolved:true while adding ambiguous:true, so asserting
          // resolved:false here would be wrong (CR-001). operationCandidates
          // must be populated (the bug this change fixes).
          expect(result?.resolved).toBe(true);
          expect(Array.isArray(result?.operationCandidates)).toBe(true);
          expect(result?.operationCandidates?.length).toBeGreaterThanOrEqual(2);
        }
      }, 300000);

      test('AMBIGUOUS: multi-location "create in Sydney and Melbourne"', async () => {
        // NLP Command: "create surgical slice in Sydney and Melbourne"
        // Expected: multiple locations → ambiguity or resolution with multi-location guidance
        const res = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'create surgical slice in Sydney and Melbourne', submit: true,
        });
        const result = (res as any)?.data?.result;

        // Should either have multiple locations or guidance about location ambiguity
        expect(result?.resolved || result?.ambiguous || result?.refinementNeeded).toBe(true);
      }, 300000);

      test('AMBIGUOUS: vague intent "slice" (no location, no operation)', async () => {
        // NLP Command: "slice"
        // Expected: unresolved because too vague (could be surgical, RAN, etc. without location)
        const res = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'slice', submit: true,
        });
        const result = (res as any)?.data?.result;

        // Vague intent should not resolve
        expect(result?.resolved).toBe(false);
      }, 300000);

      test('M3 returns 500 → dispatch outcome reflects server error', async () => {
        // Resolve a valid intent first.
        // Retry on AI/regex divergence (see resolveUntilDispatchReady) —
        // this deterministic intent is still exposed to sampling variance.
        const result = await resolveUntilDispatchReady('create surgical slice in Sydney');
        expect(result?.dispatch?.ready).toBe(true);

        // Inject error-500 trigger into the request body sent to IC-MS
        // The stub fires 500 when it sees name: "error-500" in the body.
        // A dispatch executes only the request its verdict and token signed,
        // so the edited body has to be signed itself. Since issue #237 Phase 2
        // the edited result carries a ready verdict signed for it, standing in
        // for a resolve of that body (helpers/signed-dispatch-verdict.ts), and
        // no confirmation body, so the preview hands back a token for the
        // edited body, which then dispatches. The original token would be
        // refused (see the next test).
        const errorResult = withSignedVerdict({
          ...result,
          requestBody: { ...result.requestBody, name: 'error-500' },
          dispatch: { ready: true },
        });

        const confirmRes = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: errorResult,
        });
        const confirmOutcome = confirmRes.data?.result;
        // The token handed back is for the edited body, which is the request previewed for confirmation.
        expect(confirmOutcome).toMatchObject({
          status: 'needs_confirmation',
          confirmationToken: expect.any(String),
          request: { body: { name: 'error-500' } },
        });

        const dispatchRes = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: errorResult,
          confirmationToken: confirmOutcome.confirmationToken,
        });
        const outcome = dispatchRes.data?.result;

        // nlp-ms should surface the M3 error rather than crash or swallow it
        expect(outcome).toMatchObject({
          status: 'needs_renegotiation',
          response: { status: 500 },
        });
      }, 300000);

      test('a request body edited after signing is refused and nothing reaches IC-MS', async () => {
        const result = await resolveUntilDispatchReady('create surgical slice in Sydney');
        expect(result?.dispatch?.ready).toBe(true);

        // Same edit as above, but the result keeps the token and confirmation
        // body that were issued for the original request. The body that would
        // be sent is no longer the one that was signed, so the dispatch is
        // refused before any call to IC-MS. Had the edited body been sent, the
        // stub would answer 500 and the outcome would carry that response.
        const editedResult = {
          ...result,
          requestBody: { ...result.requestBody, name: 'error-500' },
        };

        const dispatchRes = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: editedResult,
          confirmationToken: result.dispatch.confirmationToken,
        });
        const outcome = dispatchRes.data?.result;

        expect(outcome).toMatchObject({
          status: 'rejected',
          error: {
            code: 'CONFIRMATION_MISMATCH',
            message: expect.stringContaining('differs in: requestBody'),
          },
        });
        expect(outcome).not.toHaveProperty('response');
      }, 300000);
    });
  });
});
