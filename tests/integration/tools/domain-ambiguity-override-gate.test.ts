/**
 * Integration Test: Domain-Ambiguity Override Gate (PRD #68)
 *
 * Reproduces the live bug that motivated this PRD: "create mobile broadband
 * in Sydney" matches BOTH mobile-connectivity's "mobile broadband" alias AND
 * fixed-connectivity's bare "broadband" alias at confidence 1.0 each — a KB
 * alias-table overlap, confirmed via manual testing against the real
 * nlp-ms-dev cluster (regex flags ambiguous:true while the AI path
 * independently resolves confidently to mobile-connectivity).
 *
 * KB fixture: GATE_FIXTURES in helpers/kb-fixture-ensure.ts (location registry
 * + mobile-connectivity + fixed-connectivity). This file does not write the
 * surgical-slice/load-balancer/ran-energy domains. intent-edge-cases-{1,2,3}.test.ts,
 * which run in the same CI job, declare mobile-connectivity and
 * fixed-connectivity as well (their EDGE_FIXTURES are a superset of
 * GATE_FIXTURES), so all four files write the same content to the same URIs
 * and the edge KB does not depend on when this file finishes its own setup.
 *
 * KB setup (OpenSpec change speed-up-ai-integration-jobs): beforeAll ingests
 * the fixture unconditionally; beforeEach only restores declared documents that
 * are no longer present (one document-listing read, no embedding call).
 *
 * Endpoints: POST /api/v1/nlp/resolutions, POST /api/v1/nlp/dispatches
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { GATE_FIXTURES, installKbFixtureHooks } from './helpers/kb-fixture-ensure.js';
import { dispatchWithheldSentence } from './helpers/gating-warning-text.js';

const NLP_URL = '/api/v1/nlp/resolutions';
const DISPATCH_URL = '/api/v1/nlp/dispatches';

describe.concurrent('Domain-Ambiguity Override Gate Integration (PRD #68)', () => {
  const integrationTest = new IntegrationTest();

  // KB setup (see the file header): beforeAll ingests GATE_FIXTURES unconditionally; beforeEach
  // restores any declared document that is no longer present, instead of re-ingesting all of them
  // (same pattern as intent-edge-cases-{1,2,3}.test.ts). Both hooks live in the helper.
  installKbFixtureHooks(integrationTest, GATE_FIXTURES);

  describe('one path ambiguous, the other resolves confidently', () => {
    // Live AI behavior is not fully deterministic across runs, but only on
    // ONE side of this: regex deterministically flags ambiguous:true for
    // this fixture (the "mobile broadband"/"broadband" alias overlap is a
    // structural KB fact, not a judgment call), while it's the AI path's
    // confidence/resolution that varies run to run. So retry the resolve
    // call a bounded number of times specifically looking for the
    // divergence branch, rather than accepting whichever of the three
    // outcomes shows up on attempt 1 (CR-002, cross-agent review
    // 2026-07-28: the single-attempt version could pass forever even if the
    // PRD #68 merge branch were removed, as long as the live system never
    // happened to diverge on that one attempt).
    //
    // If the divergence branch is never reached across all attempts, this
    // test now FAILS loudly instead of silently accepting a fallback
    // outcome — under a working feature, hitting it should be achievable
    // within a handful of tries given the deterministic regex half; failing
    // to ever observe it is a real signal something regressed.
    const DIVERGENCE_ATTEMPTS = 5;

    async function resolveMobileBroadband(): Promise<any> {
      const nlpRes = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create mobile broadband in Sydney', submit: true,
      });
      return (nlpRes as any)?.data?.result;
    }

    function hasDivergenceWarning(result: any): boolean {
      return Array.isArray(result?.warnings) &&
        result.warnings.some((w: any) => w?.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE');
    }

    test('"create mobile broadband in Sydney" — override-gated divergence dispatches successfully', async () => {
      let divergentResult: any;
      const observedOutcomes: string[] = [];

      for (let attempt = 1; attempt <= DIVERGENCE_ATTEMPTS && !divergentResult; attempt++) {
        const result = await resolveMobileBroadband();
        if (hasDivergenceWarning(result)) {
          divergentResult = result;
        } else if (result?.ambiguous) {
          observedOutcomes.push(`attempt ${attempt}: fully ambiguous`);
        } else {
          observedOutcomes.push(`attempt ${attempt}: fully resolved (no divergence)`);
        }
      }

      expect(
        divergentResult,
        `DOMAIN_AMBIGUITY_DIVERGENCE was never observed across ${DIVERGENCE_ATTEMPTS} attempts ` +
          `(outcomes: ${observedOutcomes.join('; ')}). Since regex reliably flags ambiguous:true for ` +
          `this fixture, this most likely means the PRD #68 merge-divergence path itself is broken, ` +
          `not just live-AI variance.`
      ).toBeDefined();

      const result = divergentResult;

      // The PRD #68 path: a confident resolution was surfaced, not discarded.
      expect(result).toMatchObject({
        resolved: true,
        ambiguous: true,
        dispatch: { ready: false },
      });
      expect(result.requestBody).toBeDefined();
      expect(result.specification?.specId).toBeDefined();
      expect(Array.isArray(result.candidates)).toBe(true);
      expect(result.candidates.length).toBeGreaterThanOrEqual(2);

      // The warning says that dispatch is withheld and what to confirm (change
      // state-dispatch-withheld-in-gating-warnings). The deterministic path flags the alias
      // overlap here (see the comment above) and the AI path resolves confidently, so this is
      // the "Deterministic resolution flagged ..." direction. The competing services and the
      // confident service are built from the response's own values.
      const competingServices = result.candidates.map((candidate: any) => candidate.serviceType).join(', ');
      const domainWarnings = result.warnings.filter((w: any) => w?.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE');
      expect(domainWarnings).toMatchObject([
        {
          code: 'VALIDATION_WARNING',
          reason: 'DOMAIN_AMBIGUITY_DIVERGENCE',
          httpStatus: 200,
          message:
            `Deterministic resolution flagged competing services (${competingServices}), ` +
            `but AI resolved confidently to "${result.constraints?.serviceType}".` +
            dispatchWithheldSentence('service'),
        },
      ]);
      expect(result.dispatch?.confirmationToken).toBeUndefined();

      // Without override, dispatch is correctly refused.
      const plainDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: result,
      });
      expect((plainDispatch as any)?.data?.result?.status).toBe('error');
      expect((plainDispatch as any)?.data?.result?.error?.code).toBe('DISPATCH_NOT_READY');

      // With override:true, a human validating the outcome can proceed —
      // full round-trip: needs_confirmation -> confirm with returned token.
      const preview = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: result,
        override: true,
      });
      const previewOutcome = (preview as any)?.data?.result;
      expect(previewOutcome?.status).toBe('needs_confirmation');
      expect(typeof previewOutcome?.confirmationToken).toBe('string');

      const confirmed = await integrationTest.httpClient.post(DISPATCH_URL, {
        resolveResult: result,
        override: true,
        confirmationToken: previewOutcome.confirmationToken,
        dryRun: true,
      });
      expect((confirmed as any)?.data?.result?.status).toBe('dry_run');
    }, 300000);
  });
});
