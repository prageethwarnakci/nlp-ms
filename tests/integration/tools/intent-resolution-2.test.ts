/**
 * Integration Test: Intent Resolution NLP (one of a 10-file split, see
 * helpers/intent-resolution-shared.ts for why and endpoint details).
 * This file (2 of 10) covers "Multi-Domain Spec Matching".
 */

import { describe, test, expect, beforeAll, beforeEach } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { NLP_URL, setupIntentResolutionKb, expectUnverifiedLocationFlowThrough } from './helpers/intent-resolution-shared.js';

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  // ── Multi-Domain Spec Matching ─────────────────────────────────────────

  describe('Multi-Domain Spec Matching', () => {
    test('selects correct spec for load-balancer when multiple domains in KB', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create load balancer in sydney dc', submit: true,
      });

      const result = response?.data?.result;
      if (result?.resolved && result?.specification?.specId) {
        // When load-balancer KB is ingested, should use ispec-lb-001 (not ispec-hss-001)
        expect(result.specification.specId).toBe('ispec-lb-001');
        expect(result.constraints.serviceType).toBe('load-balancing');
      }
      // If load-balancer KB not fully retrieved, service type should not be surgical
      if (!result?.resolved && result?.constraints?.serviceType) {
        expect(result.constraints.serviceType).not.toBe('surgical-connectivity');
      }
    });

    test('selects correct spec for RAN energy when multiple domains in KB', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'optimize RAN energy in sydney with 30% power reduction', submit: true,
      });

      const result = response?.data?.result;
      if (result?.resolved && result?.specification?.specId) {
        // When RAN KB is ingested, should use ispec-ran-eo-001 (not ispec-hss-001)
        expect(result.specification.specId).toBe('ispec-ran-eo-001');
      }
      // If RAN KB not fully retrieved, service type should not be surgical
      if (!result?.resolved && result?.constraints?.serviceType) {
        expect(result.constraints.serviceType).not.toBe('surgical-connectivity');
      }
    });

    test('does not incorrectly default to surgical-slice spec for other domains', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'setup load balancer in melbourne dc', submit: true,
      });

      const result = response?.data?.result;
      // Spec should NOT be surgical-slice (ispec-hss-001) just because it's first in KB
      if (result?.specification?.specId) {
        if (result.constraints.serviceType === 'load-balancing') {
          expect(result.specification.specId).not.toBe('ispec-hss-001');
        }
      }
    });

    test('extracts service types from all domains with improved KB search', async () => {
      // Test that all three service types are recognized
      const testCases = [
        { intent: 'create surgical slice in Sydney', expectedType: 'surgical-connectivity', expectedSpec: 'ispec-hss-001' },
        { intent: 'create load balancer in Sydney', expectedType: 'load-balancing', expectedSpec: 'ispec-lb-001' },
        { intent: 'optimize RAN energy in Sydney', expectedType: 'ran-energy-optimisation', expectedSpec: 'ispec-ran-eo-001' },
      ];

      for (const testCase of testCases) {
        const response = await integrationTest.httpClient.post(NLP_URL, {
          intent: testCase.intent,
          submit: true,
        });

        const result = response?.data?.result;
        if (result?.resolved) {
          expect(result.constraints.serviceType).toBe(testCase.expectedType);
          expect(result.specification.specId).toBe(testCase.expectedSpec);
        }
      }
      // Bumped from 180000: 3 sequential AI calls can exceed 180s under a
      // slower model (e.g. gpt-5-mini via Copilot ran 20-130s per call in
      // observed testing, vs. claude-haiku-4.5's tighter 2-53s) — matches
      // the more generous timeout already used by other multi-call loops
      // in this file.
    }, 300000);

    // Reproduces a live bug: preferredAccessTechnology validation used ONE
    // global enum (surgical-slice's own 5G|fibre|private-wireless) regardless
    // of which domain resolved, so a value valid for load-balancing (per its
    // own KB resolution-config.md) but not for surgical was silently dropped.
    test('keeps "ethernet" access-technology preference for load-balancer (valid in that domain, not in surgical\'s)', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create load balancer in Sydney DC with ethernet connection', submit: false,
      });

      const result = response?.data?.result;
      if (result?.resolved) {
        expect(result.constraints.serviceType).toBe('load-balancing');
        const context = (result.requestBody as any)?.expression?.expressionValue?.context;
        expect(context?.preferences).toEqual({ preferredAccessTechnology: 'ethernet' });
      }
    });

    // "wireless" (and the common "wireles" single-s typo) normalizes to 5G —
    // the only wireless-capable value in load-balancing's enum. But
    // "private wireless" and "fixed wireless" describe technologies this
    // domain's enum has no value for, so they must be excluded from the
    // bare "wireless" alias and resolve with NO access-technology
    // preference at all — the key must be absent, not '5G' and not an
    // empty preferences object (see the "omits the preferences key
    // entirely" test above for why that distinction matters).
    //
    // Previously this exclusion lived in a hardcoded regex table with a
    // negative lookahead — `(?<!private\s)(?<!fixed\s)\bwireles+\b`. That
    // table was replaced by a flat KB-declared alias list (load-balancer/
    // resolution-config.md's preferredAccessTechnology block), which had no
    // way to express the exclusion, so "private wireless"/"fixed wireless"
    // regressed to matching the bare "wireless" alias and resolving to 5G
    // (root-caused this session). The KB now declares a sibling
    // preferredAccessTechnologyExclusions: ["private wireless", "fixed
    // wireless"] key in resolution-config.md to restore it.
    test('normalizes "wireless"/"wireles" (typo) to 5G for load-balancing while correctly excluding "private/fixed wireless"', async () => {
      const testCases: Array<{ intent: string; expected: '5G' | null }> = [
        { intent: 'provision LB in Sydney DC with 99.99% availability, preffered wireless', expected: '5G' },
        { intent: 'provision LB in Sydney DC with 99.99% availability, preffered wireles', expected: '5G' },
        { intent: 'provision LB in Sydney DC with 99.99% availability, preffered private wireless', expected: null },
        { intent: 'provision LB in Sydney DC with 99.99% availability, preffered fixed wireless', expected: null },
      ];
      for (const { intent, expected } of testCases) {
        const response = await integrationTest.httpClient.post(NLP_URL, { intent, submit: false });
        const result = response?.data?.result;
        if (result?.resolved) {
          expect(result.constraints.serviceType).toBe('load-balancing');
          const context = (result.requestBody as any)?.expression?.expressionValue?.context;
          if (expected) {
            expect(context?.preferences).toEqual({ preferredAccessTechnology: expected });
          } else {
            expect(context?.preferences).toBeUndefined();
          }
        }
      }
      // Bumped from 240000: 4 sequential AI calls, same rationale as the
      // other bumped timeouts in this file.
    }, 600000);

    // Reproduces a live bug: the surgical-connectivity domain's fibre-synonym
    // regex only recognized "wired"/"cable"/"fibre" phrasing, so "fixed" (a
    // common way to describe a wired-line connection), its typo "fix", and
    // "constant link"/"hard link" were all silently omitted instead of
    // normalizing to the domain's valid `fibre` enum value.
    test('normalizes "fixed"/"fix" (typo)/"constant link"/"hard link" phrasing to the fibre enum value for surgical-connectivity', async () => {
      const testCases = [
        'create surgical slice in Sydney Hospital with a fixed connection',
        'create surgical slice in Sydney Hospital, prefered fix connection',
        'create surgical slice in Sydney Hospital with a constant link',
        'create surgical slice in Sydney Hospital with a hard link',
      ];

      for (const intent of testCases) {
        const response = await integrationTest.httpClient.post(NLP_URL, { intent, submit: false });
        const result = response?.data?.result;
        if (result?.resolved) {
          expect(result.constraints.serviceType).toBe('surgical-connectivity');
          const context = (result.requestBody as any)?.expression?.expressionValue?.context;
          expect(context?.preferences).toEqual({ preferredAccessTechnology: 'fibre' });
        }
      }
      // Bumped from 180000 — same rationale as the other 180000 timeout in
      // this file (4 sequential AI calls, slower models can exceed 180s).
    }, 300000);

    // REMOVED: 'never resolves "wireless than wired" comparative preference
    // to fibre'. That test verified a deterministic guarantee provided by
    // detectSurgicalWirelessPreferredOverWired, a sentence-structure check
    // that corrected AI's answer for this specific comparative phrasing
    // regardless of what AI said. Per kb-driven-access-technology-prd.txt
    // (accepted regression, confirmed with the user), that check was
    // removed — it detects sentence structure, not a value-to-alias
    // mapping, so it can't be expressed in the KB-declared alias schema
    // that replaced ACCESS_TECHNOLOGY_RULES. Without it, the outcome for
    // this phrasing depends on AI's own (non-deterministic) answer, so
    // there is no longer a fixed guarantee to assert here.

    // The prompt instructs "OMIT preferences entirely if no access tech
    // preference is mentioned" — but AI sometimes emitted a literal empty
    // object ("preferences": {}) instead of dropping the key. Verify the
    // key is absent entirely, not present-but-empty, for an intent that
    // mentions no access-technology preference at all.
    test('omits the preferences key entirely (not an empty object) when no access-technology preference is mentioned', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create load balancer in Sydney DC with 99.99% availability', submit: false,
      });

      const result = response?.data?.result;
      if (result?.resolved) {
        const context = (result.requestBody as any)?.expression?.expressionValue?.context;
        expect(context ? Object.prototype.hasOwnProperty.call(context, 'preferences') : false).toBe(false);
      }
    });

    test('handles unknown location consistently across all domains', async () => {
      const testCases = [
        { intent: 'create surgical slice in unknown place', domain: 'surgical' },
        { intent: 'create load balancer in unknown place', domain: 'load-balancer' },
        { intent: 'optimize ran energy in unknown place', domain: 'ran-energy' },
      ];

      for (const testCase of testCases) {
        const response = await integrationTest.httpClient.post(NLP_URL, {
          intent: testCase.intent,
          submit: true,
        });

        // Every domain flows the unknown location through unverified. The old check keyed on a location number of
        // exactly 0.85, which may be the AI's own, and then required the deterministic id, which the AI's tie keeps out
        // (GitHub issue #296, see expectUnverifiedLocationFlowThrough).
        expectUnverifiedLocationFlowThrough(response?.data?.result, 'unknown place');
      }
    }, 300000);

    test('correctly prioritizes explicit service type over first available spec', async () => {
      // Even though surgical-slice spec might appear first, load-balancer should get its own spec
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'spin up LB in sydney', submit: true,
      });

      const result = response?.data?.result;
      // If service type is resolved, spec must match that service type
      if (result?.resolved && result?.constraints?.serviceType === 'load-balancing') {
        expect(result.specification.specId).toBe('ispec-lb-001');
      }
    });
  });
});
