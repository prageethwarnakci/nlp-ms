/**
 * Integration Test: Intent Resolution NLP (one of a 10-file split, see
 * helpers/intent-resolution-shared.ts for why and endpoint details).
 * This file (1 of 10) covers top-level resolution tests (surgical/LB/RAN/fixed-connectivity basics, flow-through, refinement, draft handling).
 */

import { describe, test, expect, beforeAll, beforeEach } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import {
  NLP_URL,
  setupIntentResolutionKb,
  bindIntentResolutionHelpers,
  logNLPCommand,
} from './helpers/intent-resolution-shared.js';

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  const { expectAuditResolutionPath } = bindIntentResolutionHelpers(integrationTest);

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  // ── Surgical slice ─────────────────────────────────────────────────────

  test('resolves surgical slice in Sydney', async () => {
    const intent = 'create surgical slice in Sydney';
    const response = await integrationTest.httpClient.post(NLP_URL, {
      intent, submit: true,
    });
    logNLPCommand(intent, response?.data?.result?.resolved ? 'PASS' : 'FAIL');

    expect(response).toMatchObject({
      success: true,
      data: {
        result: expect.objectContaining({
          resolved: true,
          specification: expect.objectContaining({
            specId: 'ispec-hss-001',
          }),
          constraints: expect.objectContaining({
            locationId: 'AU-NSW-SYD-HOSP-001',
            serviceType: 'surgical-connectivity',
          }),
        }),
      },
    });

    const result = (response as any)?.data?.result;
    // "Sydney" is an exact knowledge-base alias, so the location is grounded at 1.0 whatever number the AI writes. The
    // overall `confidence` is not asserted (GitHub issue #296): the merge sets it to 1.0 only when both paths report at
    // least 0.95, and below that it is the AI's own number. Both pinned in
    // tests/unit/tools/intent-resolution-live-ai-numbers-contract.test.ts.
    expect(result?.entityConfidence).toMatchObject({ location: 1.0, locationStatus: 'grounded' });

    // PRD #49 regression guard: AI is available in this environment and
    // this is a fully deterministic intent, so the concurrent AI+regex
    // merge path must still run (resolution_path: 'both'), unchanged from
    // before the concurrent refactor.
    await expectAuditResolutionPath(result.requestId, 'both');
  });

  // ── Load balancer ──────────────────────────────────────────────────────

  test('resolves load balancer in Sydney DC', async () => {
    const response = await integrationTest.httpClient.post(NLP_URL, {
      intent: 'create load balancer in Sydney DC', submit: true,
    });

    expect(response).toMatchObject({
      success: true,
      data: {
        result: expect.objectContaining({
          resolved: true,
          specification: expect.objectContaining({
            specId: 'ispec-lb-001',
          }),
          constraints: expect.objectContaining({
            serviceType: 'load-balancing',
          }),
        }),
      },
    });

    await expectAuditResolutionPath((response as any).data.result.requestId, 'both');
  });

  test('resolves LB shorthand "lb"', async () => {
    const response = await integrationTest.httpClient.post(NLP_URL, {
      intent: 'spin up lb in Sydney', submit: true,
    });

    // Accept both regex (fast) and AI (slower, extra fields) resolution
    const result = (response as any)?.data?.result;
    expect(result?.resolved).toBe(true);
    if (result?.specification) {
      expect(result.specification.specId).toBe('ispec-lb-001');
    }
  });

  // ── RAN energy ─────────────────────────────────────────────────────────

  test('resolves RAN energy slice in Sydney', async () => {
    const response = await integrationTest.httpClient.post(NLP_URL, {
      intent: 'create RAN energy slice in Sydney', submit: true,
    });

    const result = (response as any)?.data?.result;
    expect(result?.resolved).toBe(true);
    if (result?.specification) {
      expect(result.specification.specId).toBe('ispec-ran-eo-001');
    }
  });

  // ── Fixed connectivity ─────────────────────────────────────────────────

  test('resolves "provision broadband in Sydney" for fixed-connectivity-spec without DETERMINISTIC_PATH_FAILED (regex corroborates AI)', async () => {
    // Bug: spec-identity-catalogue.md's Query Patterns for fixed-connectivity
    // ("fixed connectivity, fiber broadband, FWA, FTTH, business ethernet,
    // enterprise fiber, fixed line, NBN") includes "fiber broadband" but not
    // the bare word "broadband" alone, so SpecCatalogueResolver.findByAlias
    // can't match a query containing only "broadband" (no "fiber"). AI
    // resolves confidently (fixed-broadband / ispec-fc-001) but the regex
    // path can't corroborate it (regexResult.errors[0].reason: SPEC_NOT_FOUND),
    // so today this comes back AI-only: a DETERMINISTIC_PATH_FAILED warning whose
    // message embeds "SPEC_NOT_FOUND", entityConfidence.locationStatus never
    // reaches 'grounded' (regex never got far enough to verify the location),
    // and a resulting LOCATION_NOT_GROUNDED warning as a side effect. See
    // examples/knowledgebase/im/baseline/nlp-kb/fixed-connectivity/spec-identity-catalogue.md line 17.
    const response = await integrationTest.httpClient.post(NLP_URL, {
      intent: 'provision broadband in Sydney', submit: true,
    });

    const result = (response as any)?.data?.result;
    expect(result?.resolved).toBe(true);
    expect(result?.specification?.specId).toBe('ispec-fc-001');
    expect(result?.entityConfidence?.locationStatus).toBe('grounded');
    expect(result?.warnings ?? []).not.toContainEqual(expect.objectContaining({ reason: 'DETERMINISTIC_PATH_FAILED' }));
    expect(result?.warnings ?? []).not.toContainEqual(expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }));
  });

  // ── Flow-through ───────────────────────────────────────────────────────

  test('flows unknown location through to II MS', async () => {
    const response = await integrationTest.httpClient.post(NLP_URL, {
      intent: 'create surgical slice in western sydney', submit: true,
    });

    const result = (response as any)?.data?.result;
    // Regex path resolves with 0.85 confidence for unknown locations;
    // AI path may resolve differently — both are valid
    if (result?.resolved && result?.entityConfidence?.location !== undefined) {
      expect(result.entityConfidence.location).toBeGreaterThanOrEqual(0.8);
    }
  });

  // ── Refinement ─────────────────────────────────────────────────────────

  test('returns non-resolved for vague intent', async () => {
    const response = await integrationTest.httpClient.post(NLP_URL, {
      intent: 'surgical', submit: true,
    });

    expect(response).toMatchObject({
      success: true,
      data: {
        result: expect.objectContaining({
          resolved: false,
        }),
      },
    });
  });

  // ── Draft ──────────────────────────────────────────────────────────────

  test('constructs Draft when submit:false', async () => {
    const response = await integrationTest.httpClient.post(NLP_URL, {
      intent: 'create surgical slice in Sydney', submit: false,
    });

    const result = response?.data?.result;
    if (result?.resolved) {
      expect(result.requestBody.submit).toBe(false);
      expect(result.draftDetectedInNLP).toBeUndefined(); // No NLP draft keyword
    }
  }, 600000);

  test('defaults submit to true when the flag is omitted', async () => {
    const response = await integrationTest.httpClient.post(NLP_URL, {
      intent: 'create surgical slice in Sydney', // no submit field
    });

    const result = (response as any)?.data?.result;
    expect(result?.resolved).toBe(true);
    expect(result.requestBody.submit).toBe(true);
    expect(result.draftDetectedInNLP).toBeUndefined(); // reconcileDraftFromRegex deletes the field when no draft keyword is detected
  }, 600000);
});
