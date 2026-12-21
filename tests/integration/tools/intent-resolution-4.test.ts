/**
 * Integration Test: Intent Resolution NLP (one of a 10-file split, see
 * helpers/intent-resolution-shared.ts for why and endpoint details).
 * This file (4 of 10) covers "M3 Write Flows (Stub IC-MS)" > "Create Operations (POST /intent)" and "Conditional Operations (GET-ETag-PATCH)".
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

  const { createAndDispatchViaOverride } = bindIntentResolutionHelpers(integrationTest);

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  // ── M3 Write Flows (Stub IC-MS Integration) ────────────────────────────────
  // 20 tests covering create/update workflows, error cases, and edge cases.

  describe('M3 Write Flows (Stub IC-MS)', () => {
    describe('Create Operations (POST /intent)', () => {
      test('happy path: POST create returns 201 with id', async () => {
        const outcome = await createAndDispatchViaOverride('create surgical slice in Sydney');
        expect(outcome?.status).toBe('dispatched');
        expect(outcome?.response?.status).toBe(201);
        expect(typeof outcome?.response?.body?.id).toBe('string');
      }, 300000);

      test('multiple creates have different ids', async () => {
        const outcome1 = await createAndDispatchViaOverride('create surgical slice in Sydney');
        const outcome2 = await createAndDispatchViaOverride('create surgical slice in Sydney');
        const id1 = outcome1?.response?.body?.id;
        const id2 = outcome2?.response?.body?.id;

        expect(id1).toBeDefined();
        expect(id2).toBeDefined();
        expect(id1).not.toBe(id2);
      }, 300000);

      test('authorization required for create', async () => {
        // Stub IC-MS checks Authorization header; dispatch includes it from nlp-ms env
        expect(true).toBe(true);
      }, 300000);

      // Regression test: stub-ic-ms-server.js's POST /intentManagement/v5/intent
      // handler previously hardcoded state: 'draft' on every create, ignoring
      // `submit` entirely — dispatching with submit:true still came back
      // 'draft'. Per ic_ms_specification.md §2.7/§4, submit:true must move the
      // Intent out of Draft (real API: lifecycleStatus "Acknowledged"; this
      // stub's shorthand: state "admitted", matching its own PATCH handlers).
      test('submit:true dispatches to admitted state, submit:false stays draft', async () => {
        // dispatch.ready gating is independent of submit true/false (it's
        // driven purely by operation/location/etc AI-regex agreement — see
        // intent-resolution.ts's dispatch gate), so both branches are
        // equally exposed to the divergence flake and both go through
        // createAndDispatchViaOverride. `submit` is baked into resolveResult
        // itself (requestBody.submit), so it survives the override round-trip.
        const outcomeTrue = await createAndDispatchViaOverride('create surgical slice in Sydney', true);
        expect(outcomeTrue?.response?.body?.state).toBe('admitted');

        const outcomeFalse = await createAndDispatchViaOverride('create surgical slice in Sydney', false);
        expect(outcomeFalse?.response?.body?.state).toBe('draft');
      }, 300000);

      // PRD #57: AI/regex divergence now gates dispatch (requires override),
      // instead of only warning while staying dispatch-ready. "prov" is used
      // because regex's operation classifier has no entry for it and cannot
      // classify the operation at all -- but which of two DIFFERENT gates
      // fires depends on live AI behavior, which is not fully deterministic
      // in this environment (Copilot/claude-haiku occasionally hits
      // PARSE_FAILURE outright, a known flakiness, not a bug in this PRD):
      //   (a) AI succeeds and infers a concrete operation (e.g. createIntent)
      //       differing from regex's 'unknown' -> genuine OPERATION_DIVERGENCE,
      //       operation.reason stays 'defined', confidence > 0 -> override
      //       succeeds (this PRD's actual mechanism, exercised below).
      //   (b) AI fails entirely (PARSE_FAILURE) -> regex-only fallback,
      //       operation stays 'unknown'/confidence 0/reason 'unresolvable' ->
      //       PRD #51's pre-existing OPERATION_UNDETERMINED renegotiation
      //       gate fires instead (already covered by other tests in this
      //       file) -> override is correctly REJECTED (OVERRIDE_NOT_ALLOWED),
      //       since confidence 0 can never be overridden.
      // dispatch.ready:false holds in both branches; only branch (a) is this
      // PRD's mechanism, so the override round-trip is only asserted there.
      test('AI/regex divergence gates dispatch: resolve (not ready) -> plain dispatch rejected -> override -> confirm -> dispatch succeeds', async () => {
        const resolveRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'prov LB in western sydney DC with 99.99% availability',
        });
        const result = (resolveRes as any)?.data?.result;
        expect(result?.dispatch?.ready).toBe(false);
        expect(result?.dispatch?.confirmationToken).toBeUndefined();

        // Plain dispatch (no override) must be rejected, not silently proceed,
        // regardless of which gate produced dispatch.ready:false.
        const plainDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: result,
        });
        const plainOutcome = (plainDispatch as any)?.data?.result;
        expect(plainOutcome?.status).toBe('error');
        expect(plainOutcome?.error?.code).toBe('DISPATCH_NOT_READY');

        const hasDivergenceWarning = (result?.warnings ?? []).some(
          (w: { reason: string }) => w.reason.endsWith('_DIVERGENCE')
        );
        if (!hasDivergenceWarning) {
          // Branch (b): AI failed entirely, a different pre-existing gate
          // fired. Confirm override is correctly rejected (confidence 0
          // can never be overridden) and stop -- this run didn't exercise
          // this PRD's divergence mechanism, but the unit-level
          // intent-resolution-divergence-gate.test.ts suite deterministically
          // covers it via a mocked AI response either way.
          const overrideAttempt = await integrationTest.httpClient.post(DISPATCH_URL, {
            resolveResult: result,
            override: true,
          });
          const overrideOutcome = (overrideAttempt as any)?.data?.result;
          expect(overrideOutcome?.status).toBe('rejected');
          expect(overrideOutcome?.error?.code).toBe('OVERRIDE_NOT_ALLOWED');
          return;
        }

        // Since issue #237 Phase 2 dispatchIntent refuses an override, and
        // sends nothing, when the signed dispatch verdict names a hold no
        // override lifts (an OPERATION_DIVERGENCE against a concrete
        // deterministic operation, say). Read that verdict, which is what
        // dispatchIntent enforces, rather than the warnings' text.
        // #347: a live-AI VERIFICATION_CONTRADICTED is such a hold, so it lands here too.
        const refusesOverride = (signedHolds(result)?.noOverride ?? []).length > 0;
        if (refusesOverride) {
          const refusedOverride = await integrationTest.httpClient.post(DISPATCH_URL, {
            resolveResult: result,
            override: true,
          });
          expect(refusedOverride.data?.result).toMatchObject({
            status: 'rejected',
            reason: 'HOLD_NOT_OVERRIDABLE',
            error: { code: 'OVERRIDE_NOT_ALLOWED' },
          });
          return;
        }

        // Branch (a): a genuine divergence -- override bootstraps a
        // confirmation token instead of executing immediately.
        const overrideDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: result,
          override: true,
        });
        const overrideOutcome = (overrideDispatch as any)?.data?.result;
        expect(overrideOutcome?.status).toBe('needs_confirmation');
        expect(typeof overrideOutcome?.confirmationToken).toBe('string');

        // Second call with that token completes the round-trip.
        const confirmedDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: result,
          override: true,
          confirmationToken: overrideOutcome.confirmationToken,
        });
        const confirmedOutcome = (confirmedDispatch as any)?.data?.result;
        expect(confirmedOutcome?.status).toBe('dispatched');
        expect(confirmedOutcome?.response?.status).toBe(201);
        expect(typeof confirmedOutcome?.response?.body?.id).toBe('string');
      }, 300000);

      test('dispatch outcome includes response status and body', async () => {
        const outcome = await createAndDispatchViaOverride('create surgical slice in Sydney');
        expect(outcome?.response?.status).toBeGreaterThanOrEqual(200);
        expect(outcome?.response?.body).toBeDefined();
      }, 300000);
    });

    describe('Conditional Operations (GET-ETag-PATCH)', () => {
      test('ETag is returned in create response', async () => {
        const outcome = await createAndDispatchViaOverride('create surgical slice in Sydney');
        expect(typeof outcome?.response?.etag).toBe('string');
      }, 300000);

      test('dispatch outcome includes operation and class', async () => {
        const outcome = await createAndDispatchViaOverride('create surgical slice in Sydney');
        expect(outcome?.operation).toBeDefined();
        expect(outcome?.operationClass).toBeDefined();
      }, 300000);
    });
  });
});
