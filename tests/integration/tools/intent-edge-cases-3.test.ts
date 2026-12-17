/**
 * Integration Test: Intent Resolution NLP — Edge Cases (Part 3 of 3)
 *
 * Tests NLP pipeline via REST API against the 5-domain KB declared by
 * EDGE_FIXTURES in helpers/kb-fixture-ensure.ts: surgical-slice, load-balancer
 * and ran-energy (this file's own domains) plus the override gate's
 * mobile-connectivity and fixed-connectivity.
 * Endpoint: POST /api/v1/nlp/resolutions
 *
 * Split from intent-edge-cases.test.ts (originally 43 sequential AI-driven
 * tests in one file, ~40min+ runtime) so the parts can run in separate
 * batch-script forks. Each part runs its own tests one at a time. This file
 * holds the first 13 tests of the original Part 1 (from "returns refinement
 * when intent field is missing" to "resolves RAN energy across multiple
 * phrasings"), moved unchanged out of intent-edge-cases-1.test.ts by GitHub
 * issue #775 (OpenSpec change rebalance-ai-integration-shards): that one file
 * set the length of the whole intent-edge-cases CI job, and the two halves take
 * about the same time.
 *
 * KB setup (OpenSpec change speed-up-ai-integration-jobs): beforeAll ingests
 * the fixture unconditionally, so this file never starts on content older than
 * the working tree. beforeEach does not re-ingest: it checks that every
 * declared document is still present (one document-listing read, no embedding
 * or AI call) and re-ingests only what is missing. That keeps the protection
 * against another test file deleting the shared KB mid-run (relevant when
 * several files share one cluster locally) without re-ingesting the whole
 * fixture before every test.
 *
 * Concurrency: CI's intent-edge-cases job passes bare file names, so vitest
 * runs this file, parts 1 and 2, domain-ambiguity-override-gate,
 * dispatch-intent-no-bearer-in-response and dispatch-verdict-tokens as
 * concurrent forks (config default maxWorkers); the local `--batch
 * intent-edge` runs them one at a time. That is a property of how the job is
 * invoked, not of this file. The six files write the same content to the same
 * URIs, as they already did for the location registry. No test of this file
 * reads anything another test of this file or of another part left behind:
 * each posts its own intent.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { EDGE_FIXTURES, installKbFixtureHooks } from './helpers/kb-fixture-ensure.js';

const NLP_URL = '/api/v1/nlp/resolutions';

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  installKbFixtureHooks(integrationTest, EDGE_FIXTURES); // beforeAll + beforeEach KB hooks: see the file header
  describe('Edge Cases', () => {

    test('returns refinement when intent field is missing', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        submit: true,
      });

      const result = response?.data?.result;
      // Should not crash — missing intent should be rejected with refinement.
      expect(result?.resolved).toBe(false);
      expect(result?.refinementNeeded).toBe(true);
      expect(result?.guidance).toContain('intent');
      expect(result?.guidance).toContain('required');
    }, 300000);

    test('returns refinement for gibberish/nonsense intent', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'purple monkey dishwasher quantum flux capacitor', submit: true,
      });

      const result = response?.data?.result;
      // Should not crash — nonsense input should be rejected with refinement.
      expect(result?.resolved).toBe(false);
      expect(result?.refinementNeeded).toBe(true);
    }, 300000);

    test('returns refinement when all three domains mentioned at once', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create surgical slice, load balancer, and RAN energy optimization in Sydney Hospital all at once', submit: true,
      });

      const result = response?.data?.result;
      // Three conflicting domains — may resolve to one or request refinement
      if (result?.resolved) {
        expect(['surgical-connectivity', 'load-balancing', 'ran-energy-optimisation']).toContain(result.constraints?.serviceType);
      } else {
        expect(result?.refinementNeeded || result?.errors).toBeDefined();
      }
    }, 300000);

    test('returns refinement when only targets specified, no service or location', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'need 99.999% availability with under 5ms latency and zero packet loss', submit: true,
      });

      const result = response?.data?.result;
      expect(result?.resolved).toBe(false);
      // AI path returns refinementNeeded; regex path returns LOCATION_NOT_PROVIDED — both are valid
      const hasLocationError = result?.errors?.some((e: any) => e.reason === 'LOCATION_NOT_PROVIDED');
      const hasRefinement = result?.refinementNeeded === true;
      expect(hasLocationError || hasRefinement).toBe(true);
      expect(result?.dispatch?.ready).toBe(false);
    }, 300000);

    test('handles self-contradicting priority gracefully', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'provision a standard best-effort surgical slice with critical emergency priority in Sydney', submit: true,
      });

      const result = response?.data?.result;
      // Should resolve despite contradiction, or request refinement
      if (result?.resolved) {
        expect(result.constraints?.serviceType).toBe('surgical-connectivity');
      } else {
        expect(result?.refinementNeeded || result?.errors).toBeDefined();
      }
    }, 300000);

    test('handles typo-heavy intent', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'provision surgicle slise in sidny wif 99% availabelity', submit: true,
      });

      const result = response?.data?.result;
      // Should still resolve or request refinement despite typos
      if (result?.resolved) {
        expect(result.constraints?.serviceType).toBe('surgical-connectivity');
      }
    }, 300000);

    // ── AI fuzzy-match confidence gate (OpenSpec change fix-ai-typo-confidence-gate) ──
    //
    // The conditional "handles typo-heavy intent" test above only asserts when
    // `resolved` is true, so it passes while the AI path intermittently refuses
    // an unambiguous typo'd intent (CONFIDENCE_TOO_LOW). The three tests below
    // assert unconditionally. Their intents are FROZEN fixtures — do not
    // reword them.
    //
    // Deliberately sequential, not describe.concurrent: parallelism inside this
    // file is outside the KB-setup change (a recorded follow-up of OpenSpec
    // change speed-up-ai-integration-jobs); the beforeEach ensure step (see the
    // file header) has only been considered for one test at a time.

    test('resolves a typo-heavy service type and location, gated as LOCATION_NOT_GROUNDED and not dispatch-ready', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'lonch laodbanse in Sydni DC', submit: true,
      });

      const result = response?.data?.result;
      expect(result).toMatchObject({
        resolved: true,
        constraints: { serviceType: 'load-balancing', locationId: 'AU-NSW-SYD-DC-001' },
        specification: { specId: 'ispec-lb-001' },
        // Resolving more typo'd intents must not make any AI-only result
        // dispatch-ready: the typo'd service phrase never matches a KB alias on
        // the deterministic path, so this resolves on the AI path alone and
        // that path never verifies the location — it stays gated by
        // LOCATION_NOT_GROUNDED until the caller passes override:true.
        warnings: expect.arrayContaining([
          expect.objectContaining({
            code: 'VALIDATION_WARNING',
            reason: 'LOCATION_NOT_GROUNDED',
            httpStatus: 200,
          }),
        ]),
        dispatch: { ready: false },
      });
      expect(result.dispatch.confirmationToken).toBeUndefined();
      // A fuzzy (0.85) match must resolve, not fail with CONFIDENCE_TOO_LOW —
      // neither as a canonical entry (reason) nor as the malformed shape the AI
      // used to improvise (code).
      expect(result.errors ?? []).not.toContainEqual(expect.objectContaining({ reason: 'CONFIDENCE_TOO_LOW' }));
      expect(result.errors ?? []).not.toContainEqual(expect.objectContaining({ code: 'CONFIDENCE_TOO_LOW' }));
      // This ordinary AI-only result is already gated by LOCATION_NOT_GROUNDED,
      // so the provenance backstop must add nothing here (its warning is only
      // for the bypass shapes that the location gate lets through).
      expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ reason: 'AI_ONLY_UNCORROBORATED' }));
    }, 300000);

    test('does not resolve an intent that names no recognisable service type', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'book me a table in Sydney', submit: true,
      });

      const result = response?.data?.result;
      expect(result).toMatchObject({
        resolved: false,
        dispatch: { ready: false },
      });
      expect(result.dispatch.confirmationToken).toBeUndefined();
      // The refusal reason varies by path (e.g. SPEC_NOT_FOUND, or a refinement
      // request with no error), but any error entry present must be canonical.
      for (const error of result.errors ?? []) {
        expect(error).toMatchObject({
          code: 'VALIDATION_FAILED',
          reason: expect.stringMatching(/^[A-Z][A-Z_]+$/),
          message: expect.stringMatching(/\S/),
          httpStatus: expect.any(Number),
        });
      }
    }, 300000);

    test('requests refinement for a misspelled two-domain intent instead of picking one', async () => {
      // This KB is EDGE_FIXTURES (5 domains: surgical-slice, load-balancer,
      // ran-energy, mobile-connectivity, fixed-connectivity; see the file
      // header), so a request naming both a surgical slice and a load balancer
      // is genuinely ambiguous between two of its domains. The relaxed typo
      // handling must not pick one of the two services.
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgicle slise with load balncer in Sydney', submit: true,
      });

      const result = response?.data?.result;
      expect(result).toMatchObject({
        resolved: false,
        refinementNeeded: true,
        dispatch: { ready: false },
      });
    }, 300000);

    test('handles extremely brief shorthand', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'lb syd', submit: true,
      });

      const result = response?.data?.result;
      // AI may resolve brief shorthand or request refinement — both are valid
      if (result?.resolved) {
        expect(result.constraints?.serviceType).toBe('load-balancing');
      } else {
        expect(result?.refinementNeeded || result?.errors).toBeDefined();
      }
    }, 300000);

    test('resolves surgical across multiple phrasings', async () => {
      const phrasings = [
        'need surgical connectivity at Sydney Hospital stats',
        'set up a hospital network slice in Sydney',
        'emergency surgical network for Sydney Hospital',
      ];

      for (const intent of phrasings) {
        const response = await integrationTest.httpClient.post(NLP_URL, { intent, submit: true });
        const result = response?.data?.result;
        if (result?.resolved) {
          expect(result.constraints?.serviceType).toBe('surgical-connectivity');
        }
      }
    }, 600000);

    test('resolves all LB shorthand variations', async () => {
      const phrasings = [
        'configure ALB in Sydney',
        'set up traffic distribution for Sydney data centre',
      ];

      for (const intent of phrasings) {
        const response = await integrationTest.httpClient.post(NLP_URL, { intent, submit: true });
        const result = response?.data?.result;
        if (result?.resolved) {
          expect(result.constraints?.serviceType).toBe('load-balancing');
        }
      }
    }, 600000);

    test('resolves RAN energy across multiple phrasings', async () => {
      const phrasings = [
        'save power on radio network in Sydney',
        'optimise base station energy in Sydney metro',
      ];

      for (const intent of phrasings) {
        const response = await integrationTest.httpClient.post(NLP_URL, { intent, submit: true });
        const result = response?.data?.result;
        if (result?.resolved) {
          expect(result.constraints?.serviceType).toBe('ran-energy-optimisation');
        }
      }
    }, 600000);
  });
});
