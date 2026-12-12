/**
 * Integration Test: Intent Resolution NLP (one of a 10-file split, see
 * helpers/intent-resolution-shared.ts for why and endpoint details).
 * This file (8 of 10) covers "M3 Write Flows (Stub IC-MS)" > "Edge Cases & Validation".
 */

import { describe, test, expect, beforeAll, beforeEach } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import {
  NLP_URL,
  DISPATCH_URL,
  setupIntentResolutionKb,
  bindIntentResolutionHelpers,
  hasWarning,
  type ResolutionResultFields,
} from './helpers/intent-resolution-shared.js';

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  const { resolveUntilDispatchReady } = bindIntentResolutionHelpers(integrationTest);

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  describe('M3 Write Flows (Stub IC-MS)', () => {
    describe('Edge Cases & Validation', () => {
      test('empty intent → refinement needed', async () => {
        const emptyRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: '', submit: true,
        });
        const result = (emptyRes as any)?.data?.result;
        expect(result?.resolved).toBe(false);
        expect(result?.refinementNeeded).toBe(true);
      }, 300000);

      test('submit:false → returns draft, not submitted', async () => {
        const draftRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'create surgical slice in Sydney', submit: false,
        });
        const result = (draftRes as any)?.data?.result;
        if (result?.resolved) {
          expect(result?.requestBody?.submit).toBe(false);
        }
      }, 600000);

      test('default submit to true when omitted', async () => {
        const defaultRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'create surgical slice in Sydney',
        });
        const result = (defaultRes as any)?.data?.result;
        if (result?.resolved) {
          expect(result?.requestBody?.submit).toBe(true);
        }
      }, 600000);

      // GitHub issue #296. This test used to require the overall `confidence` to be at least 0.8, which below 0.95 is the
      // AI's own number (the merge sets 1.0 only when both paths report at least 0.95). What the service guarantees for
      // an explicit verb is the operation: when the two paths agree it returns the deterministic classification
      // (createIntent, confidence 1, reason "defined") in place of the AI's own; it keeps the AI's operation only with an
      // OPERATION_DIVERGENCE warning, which withholds dispatch. Which happens is the AI's choice, so either is accepted.
      // Both pinned in tests/unit/tools/intent-resolution-live-ai-numbers-contract.test.ts.
      test('an explicit create verb gets the deterministic operation classification, or the AI\'s is kept and flagged', async () => {
        const response = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'create surgical slice in Sydney', submit: true,
        });
        const result: ResolutionResultFields | undefined = response?.data?.result;

        expect(result).toMatchObject({ resolved: true });
        const { operation, confidence, reason } = result?.operation ?? {};
        const deterministic = operation === 'createIntent' && confidence === 1 && reason === 'defined';
        const aiKept = hasWarning(result, 'OPERATION_DIVERGENCE') && result?.dispatch?.ready === false;
        expect(
          [deterministic, aiKept],
          `neither the deterministic operation nor a flagged AI one: ${JSON.stringify({ operation: result?.operation, ready: result?.dispatch?.ready })}`
        ).toContain(true);
      }, 300000);

      test('confirmation token is present and non-empty for writes', async () => {
        const tokenRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'create surgical slice in Sydney', submit: true,
        });
        const result = (tokenRes as any)?.data?.result;
        if (result?.dispatch?.ready) {
          expect(typeof result.dispatch.confirmationToken).toBe('string');
          expect(result.dispatch.confirmationToken.length).toBeGreaterThan(0);
        }
      }, 300000);

      test('confirmation body contains operation and request metadata', async () => {
        const cbodyRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'create surgical slice in Sydney', submit: true,
        });
        const result = (cbodyRes as any)?.data?.result;
        if (result?.dispatch?.ready) {
          expect(result.dispatch.confirmationBody).toBeDefined();
          expect(typeof result.dispatch.confirmationBody?.method).toBe('string');
          expect(typeof result.dispatch.confirmationBody?.path).toBe('string');
          expect(result.dispatch.confirmationBody?.method).toBe('POST');
        }
      }, 300000);

      test('sessionId echo in dispatch response', async () => {
        // Retry on AI/regex divergence (see resolveUntilDispatchReady) —
        // this test unconditionally reads dispatch.confirmationToken below.
        const result = await resolveUntilDispatchReady('create surgical slice in Sydney');
        const sessionId = 'test-session-123';
        const dispatchRes = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: result,
          confirmationToken: result.dispatch.confirmationToken,
          sessionId,
        });
        const outcome = (dispatchRes as any)?.data?.result;
        expect(outcome?.sessionId).toBe(sessionId);
      }, 300000);
    });
  });
});
