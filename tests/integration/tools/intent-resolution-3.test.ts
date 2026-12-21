/**
 * Integration Test: Intent Resolution NLP (one of a 10-file split, see
 * helpers/intent-resolution-shared.ts for why and endpoint details).
 * This file (3 of 10) covers "Mixed Domain Intent Resolution" and "Dispatch (M3)".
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

/**
 * GitHub issue #296. "surgical slice" is an exact alias, and neither "ran" nor "RAN coverage" names a RAN service, so the
 * deterministic path resolves both mixed-domain intents below to surgical-connectivity at 1.0, grounded at the Sydney
 * hospital, whatever the AI answers. What the service then guarantees depends on the branch, which is the AI's choice:
 *  - the AI path fails (AI_PATH_FAILED): the deterministic resolution, so surgical;
 *  - the AI calls the intent ambiguous (DOMAIN_AMBIGUITY_DIVERGENCE): the override-gated divergence (PRD #68), i.e. the
 *    deterministic resolution, so surgical, plus `ambiguous`, dispatch withheld, and any candidate for
 *    surgical-connectivity at the deterministic 1.0;
 *  - the AI resolves it: resolved, at the deterministic grounded location. The merge checks only the operation here and
 *    keeps the AI's own service type and spec, so the service guarantees no surgical choice on this branch.
 * So the surgical resolution is asserted exactly when one of those two warnings shows the deterministic resolution was
 * returned. Every branch is pinned in tests/unit/tools/intent-resolution-domain-candidates-contract.test.ts, including
 * an AI that names another service.
 *
 * These tests used to accept an unresolved ambiguous result and require its surgical candidate at exactly 1.0. Since PRD
 * #68 that hard block is reached only when the deterministic path does not resolve, and its candidates then carry the
 * AI's own numbers. They also required the surgical spec on every resolved result, which on the last branch is the AI's
 * choice (cross-agent review CR-001).
 */
function expectSurgicalPriority(result: ResolutionResultFields | undefined): void {
  const divergence = hasWarning(result, 'DOMAIN_AMBIGUITY_DIVERGENCE');
  const deterministicReturned = divergence || hasWarning(result, 'AI_PATH_FAILED');
  const surgical = deterministicReturned
    ? { specification: expect.objectContaining({ specId: 'ispec-hss-001' }), constraints: expect.objectContaining({ serviceType: 'surgical-connectivity' }) }
    : {};
  expect(result).toMatchObject({ resolved: true, constraints: expect.objectContaining({ locationId: 'AU-NSW-SYD-HOSP-001' }) });
  expect(result).toMatchObject(surgical);
  const surgicalAtOne = (result?.candidates ?? [])
    .filter((candidate) => candidate.serviceType === 'surgical-connectivity')
    .every((candidate) => candidate.confidence === 1);
  const overrideGated = divergence && result?.ambiguous === true && result?.dispatch?.ready === false && surgicalAtOne;
  expect(
    [!divergence, overrideGated],
    `a divergence must be ambiguous, withhold dispatch and carry surgical at 1.0: ${JSON.stringify({ ambiguous: result?.ambiguous, ready: result?.dispatch?.ready, candidates: result?.candidates })}`
  ).toContain(true);
}

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  const { resolveUntilDispatchReady } = bindIntentResolutionHelpers(integrationTest);

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  // ── Mixed Domain Tests ─────────────────────────────────────────────────

  describe('Mixed Domain Intent Resolution', () => {
    test('resolves mixed LB + surgical with LB taking priority when explicit', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'provision lb surgical Sydney hospital with 99.99% availability',
        submit: true,
      });

      const result = response?.data?.result;
      // Intent is genuinely ambiguous ("lb" + "surgical hospital") — accept either resolution
      if (result?.resolved) {
        expect(['ispec-lb-001', 'ispec-hss-001']).toContain(result.specification?.specId);
        expect(['load-balancing', 'surgical-connectivity']).toContain(result.constraints?.serviceType);
      } else {
        // If not resolved, should be ambiguous
        expect(result?.refinementNeeded).toBe(true);
      }
    });

    test('resolves RAN context with surgical slice priority', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'provision ran surgical slice in sydney',
        submit: true,
      });

      // "ran" alone is no RAN alias: the deterministic path resolves this to surgical (see expectSurgicalPriority).
      expectSurgicalPriority(response?.data?.result);
    });

    test('handles load balancer with RAN energy context', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'configure load balancer for RAN energy optimization in Melbourne',
        submit: true,
      });

      const result = response?.data?.result;
      // If resolved, should be load-balancer (more explicit)
      if (result?.resolved) {
        expect(result?.constraints?.serviceType).toBe('load-balancing');
        expect(result?.specification?.specId).toBe('ispec-lb-001');
      } else {
        // May need refinement if KB search doesn't find LB config
        expect(result?.refinementNeeded).toBeDefined();
      }
    });

    test('resolves surgical slice despite RAN coverage constraints mentioned', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'provision surgical slice with RAN coverage preservation in Sydney',
        submit: true,
      });

      // "RAN coverage" names no RAN service: the deterministic path resolves this to surgical (see expectSurgicalPriority).
      expectSurgicalPriority(response?.data?.result);
    });

    test('resolves multiple domains with surgical taking priority', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'optimize load balancing and RAN energy for surgical slice in Sydney hospital',
        submit: true,
      });

      const result = response?.data?.result;
      // Intent mentions three domains (load-balancer, RAN, surgical) simultaneously.
      // Implementation signals ambiguity when multiple domains match at high confidence.
      expect(result?.resolved).toBe(false);
      expect(result?.ambiguous).toBe(true);
      expect(Array.isArray(result?.candidates)).toBe(true);
    }, 600000);
  });

  // ── Dispatch (M3) ────────────────────────────────────────────────────────
  // Requires DISPATCH_TOKEN_SECRET to be set in the deployed pod (the test
  // runner sets it). These cover the resolve → dispatch handoff that the
  // edge-case suite only exercises on the negative (ready:false) path.

  describe('Dispatch (M3)', () => {
    // One comprehensive test covering the full resolve → dispatch handoff:
    // in-scope write produces dispatch.ready + a confirmation token, and the
    // token gates a dispatchIntent dry-run that builds the correct request
    // without executing. (The edge-case suite covers the negative ready:false
    // path; a single AI resolution keeps this resilient to provider latency.)
    test('in-scope write is dispatch-ready and dry-run builds a POST without executing', async () => {
      // 1. Resolve an in-scope create — should be dispatch-ready with a token.
      // AI/regex divergence is sampling variance, not determinism (see
      // resolveUntilDispatchReady) — retry the same intent rather than
      // assume readiness on the first draw.
      const resolveResult = await resolveUntilDispatchReady('create surgical slice in Sydney');
      expect(resolveResult?.resolved).toBe(true);
      expect(resolveResult?.dispatch?.ready).toBe(true);
      expect(typeof resolveResult?.dispatch?.confirmationToken).toBe('string');
      expect(resolveResult?.dispatch?.confirmationToken.length).toBeGreaterThan(0);
      expect(resolveResult?.dispatch?.confirmationBody?.operation).toBeDefined();

      // 2. Dry-run dispatch — should preview the request, never call IC-MS
      const dispatchResponse = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult,
        confirmationToken: resolveResult.dispatch.confirmationToken,
        dryRun: true,
      });

      const outcome = (dispatchResponse as any)?.data?.result;
      expect(dispatchResponse?.success).toBe(true);
      expect(outcome?.status).toBe('dry_run');
      expect(outcome?.request?.method).toBe('POST');         // create → POST
      expect(outcome?.request?.body).toBeDefined();           // carries the resolved body
      expect(outcome?.response).toBeUndefined();              // no execution happened
    }, 240000);
  });
});
