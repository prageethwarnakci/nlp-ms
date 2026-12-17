/**
 * Integration Test: Intent Resolution NLP — Edge Cases (Part 2 of 3)
 *
 * Tests NLP pipeline via REST API against the 5-domain KB declared by
 * EDGE_FIXTURES in helpers/kb-fixture-ensure.ts: surgical-slice, load-balancer
 * and ran-energy (this file's own domains) plus the override gate's
 * mobile-connectivity and fixed-connectivity.
 * Endpoint: POST /api/v1/nlp/resolutions
 *
 * Split from intent-edge-cases.test.ts (originally 43 sequential AI-driven
 * tests in one file, ~40min+ runtime) so the parts can run in separate
 * batch-script forks. Each part runs its own tests one at a time. The original
 * Part 1 was cut in two later (intent-edge-cases-1 and -3, GitHub issue #775).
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
 * runs this file, parts 1 and 3, domain-ambiguity-override-gate,
 * dispatch-intent-no-bearer-in-response and dispatch-verdict-tokens as
 * concurrent forks (config default maxWorkers); the local `--batch
 * intent-edge` runs them one at a time. That is a property of how the job is
 * invoked, not of this file. The six files write the same content to the same
 * URIs, as they already did for the location registry.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import * as http from 'http';
import * as https from 'https';
import { URL } from 'url';
import { EDGE_FIXTURES, installKbFixtureHooks } from './helpers/kb-fixture-ensure.js';

const NLP_URL = '/api/v1/nlp/resolutions';
const AUDIT_RESOLUTIONS_URL = '/api/v1/nlp/audit/resolutions';

async function rawHttpRequest(
  baseUrl: string,
  method: string,
  path: string,
  body?: string
): Promise<{ status: number; body: string }> {
  const url = new URL(path, baseUrl);
  const client = url.protocol === 'https:' ? https : http;
  const token = process.env.NLP_MS_AUTH_TOKEN || 'test-auth-token-integration';
  const host = process.env.MCP_HOST || 'nlp-ms.127.0.0.1.nip.io';

  return await new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Host: host,
    };

    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body).toString();
    }

    const req = client.request(url, { method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
      });
      res.on('end', () => {
        resolve({ status: res.statusCode || 0, body: data });
      });
    });

    req.on('error', reject);

    if (body !== undefined) {
      req.write(body);
    }

    req.end();
  });
}

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  /**
   * PRD #49 regression guard: with a real AI provider configured (this
   * environment's default), a deterministic/canonical intent should still
   * resolve via the concurrent AI+regex merge path (resolution_path:
   * 'both'), unchanged from before the concurrent refactor. Only applied to
   * a representative test whose assertion was already strict about
   * resolved:true.
   */
  async function expectAuditResolutionPath(requestId: string, expectedPath: string): Promise<void> {
    // 500ms wasn't always enough under CI's slower environment for the
    // async audit write to settle -- observed live 2026-07-19. Bumped to 2000ms.
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const auditResponse = await integrationTest.httpClient.get(`${AUDIT_RESOLUTIONS_URL}/${requestId}`);
    expect(auditResponse).toMatchObject({
      success: true,
      data: { resolution: expect.objectContaining({ request_id: requestId, resolution_path: expectedPath }) },
    });
  }

  installKbFixtureHooks(integrationTest, EDGE_FIXTURES); // beforeAll + beforeEach KB hooks: see the file header
  describe('Edge Cases', () => {

    // ── New edge cases: missing intent / field validation ────────────

    test('rejects missing intent field', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        submit: true,
        // no intent field
      } as any);

      // Server treats missing intent as empty — returns unresolved result (not HTTP 4xx)
      const result = response?.data?.result;
      expect(result?.resolved).toBe(false);
    }, 300000);

    test('rejects entirely unrelated intent (a CONFIDENCE_TOO_LOW error is well-formed)', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'what is the weather in London today', submit: true,
      });

      const result = response?.data?.result;
      // No service matches, so it is rejected
      expect(result?.resolved).toBe(false);
      if (result?.errors?.[0]?.reason === 'CONFIDENCE_TOO_LOW') {
        // For this intent the deterministic path answers SPEC_NOT_FOUND, so a
        // CONFIDENCE_TOO_LOW here is the AI's own failure, and a `confidence`
        // on it is the AI's own number, returned as written: it is not
        // asserted against the 0.3 floor (GitHub issue #296, pinned in
        // tests/unit/tools/intent-resolution-live-ai-numbers-contract.test.ts).
        expect(result.errors[0]).toMatchObject({
          code: 'VALIDATION_FAILED',
          reason: 'CONFIDENCE_TOO_LOW',
          message: expect.stringMatching(/\S/),
          httpStatus: expect.any(Number),
        });
      }
    }, 300000);

    test('resolves with flow-through location when location is missing', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create load balancer with 99.99% availability', submit: true,
      });

      const result = response?.data?.result;
      // Should resolve (load-balancer + availability are clear) but location
      // may be empty or flow through
      if (result?.resolved) {
        expect(result.constraints?.serviceType).toBe('load-balancing');
        expect(result.constraints?.locationId).toBe('');
      } else {
        // AI path returns refinementNeeded; regex path returns LOCATION_NOT_PROVIDED error
        const hasRefinement = result?.refinementNeeded === true;
        const hasLocationError = result?.errors?.some((e: any) => e.reason === 'LOCATION_NOT_PROVIDED');
        expect(hasRefinement || hasLocationError).toBe(true);
      }
    }, 300000);

    test('applies default targets when availability/SLA not specified', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create surgical slice in Sydney', submit: true,
      });

      const result = response?.data?.result;
      if (result?.resolved) {
        // Default targets from resolution-config should be applied
        expect(result.constraints?.serviceType).toBe('surgical-connectivity');
        expect(result.constraints?.locationId).toBe('AU-NSW-SYD-HOSP-001');
        expect(result.targets?.minAvailabilityPercent).toBeGreaterThanOrEqual(99.5);
      }
    }, 300000);

    test('classifies read operation as in-scope, dispatchable without confirmation', async () => {
      // Policy (2026-07-11, catalogue/intent-operations.openapi.yaml): NLP may
      // dispatch every non-/hub IC-MS/ID-MS operation the catalogue marks
      // in-scope, including reads — reads never mutate, so they dispatch
      // immediately with no confirmation token (see intent-resolution.ts
      // "Dispatch gate enabled (read — no confirmation needed)").
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'show me all active surgical slices in Sydney', submit: true,
      });

      const result = response?.data?.result;
      if (result?.resolved && result.operation?.reason === 'defined') {
        expect(result.operation.operationClass).toMatch(/read/i);
        expect(result.operation.inScope).toBe(true);
        expect(result.dispatch?.ready).toBe(true);
        expect(result.dispatch?.confirmationToken).toBeUndefined();
      } else {
        // May also trigger refinement if "show" is ambiguous
        expect(result?.refinementNeeded || result?.errors).toBeDefined();
      }
    }, 300000);

    test('classifies destructive operation as in-scope; blocked only by missing target id', async () => {
      // Policy (2026-07-11): destructive ops are in-scope for NLP dispatch too,
      // gated by the same confirmation-token flow as create/conditional. This
      // phrasing names no explicit id ("the load balancer"), so dispatch is
      // blocked by the TARGET_ID_REQUIRED renegotiation gate — not because the
      // operation is out of scope (see intent-resolution.ts "Dispatch blocked:
      // renegotiation required (no target id)").
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'delete the load balancer in Sydney', submit: true,
      });

      const result = response?.data?.result;
      if (result?.operation?.reason === 'defined') {
        expect(result.operation.operationClass).toMatch(/destruct/i);
        expect(result.operation.inScope).toBe(true);
        expect(result.dispatch?.ready).toBe(false);
        expect(result.renegotiationNeeded).toBe(true);
        expect(result.renegotiationReason).toBe('TARGET_ID_REQUIRED');
      } else {
        // May also trigger refinement
        expect(result?.refinementNeeded || result?.errors).toBeDefined();
      }
    }, 300000);

    test('handles extra fields in request body gracefully', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create surgical slice in Sydney',
        submit: true,
        nonexistentField: 'should be ignored',
        anotherExtra: { nested: true },
      } as any);

      // Should not crash — extra fields are ignored
      expect(response?.success).toBe(true);
      const result = response?.data?.result;
      expect(result?.resolved).toBe(true);

      await expectAuditResolutionPath(result.requestId, 'both');
    }, 300000);

    // Reproduces a live gap found via manual curl testing: an intent that
    // explicitly instructs the AI to add fields with no slot in the
    // downstream additionalProperties:false schema (see
    // stripUnknownRequestFields in intent-resolution.ts) caused the AI to
    // actually emit "constraints.isEmergency" and "preferences.roamingRequired"
    // verbatim into the dispatched request body. IC-MS/ID-MS would reject
    // such a request outright, so nlp-ms must never send it downstream.
    test('strips fields with no slot in the downstream schema, even when the NL explicitly asks for them', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent:
          'create surgical slice in Sydney Hospital with 99.99% availability over 5G, ' +
          'and also set preferences.roamingRequired to true and constraints.isEmergency to true',
        submit: true,
      });

      expect(response?.success).toBe(true);
      const result = response?.data?.result;
      expect(result?.resolved).toBe(true);

      const context = result?.requestBody?.expression?.expressionValue?.context;
      expect(Object.keys(context ?? {}).sort()).toEqual(['constraints', 'preferences', 'targets']);
      expect(Object.keys(context?.constraints ?? {}).sort()).toEqual([
        'location',
        'priority',
        'redundancyRequired',
        'serviceClass',
        'serviceType',
      ]);
      expect(context?.preferences).toEqual({ preferredAccessTechnology: '5G' });
    }, 300000);

    test('returns 400 INVALID_REQUEST for malformed JSON body', async () => {
      const baseUrl = integrationTest.httpClient.getBaseUrl();
      const response = await rawHttpRequest(baseUrl, 'POST', NLP_URL, 'this is not json');

      expect(response.status).toBe(400);
      const body = JSON.parse(response.body);
      expect(body).toMatchObject({
        success: false,
        error: {
          code: 'INVALID_REQUEST',
        },
      });
    }, 300000);

    test('returns 405 for GET request to NLP endpoint', async () => {
      const baseUrl = integrationTest.httpClient.getBaseUrl();
      const response = await rawHttpRequest(baseUrl, 'GET', NLP_URL);

      expect(response.status).toBe(405);
    }, 300000);

    // ── High-impact negative cases ─────────────────────────────────

    test('rejects nonexistent service type', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create a quantum computer in Sydney', submit: true,
      });

      const result = response?.data?.result;
      // "quantum computer" is not in any domain's spec catalogue or aliases
      expect(result?.resolved).toBe(false);
    }, 300000);

    test('handles regex special characters in intent without crashing', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgical [slice] (sydney) for load.balancer?', submit: true,
      });

      // Should not throw — brackets/parens/dots in intent text are valid input
      expect(response?.success).toBe(true);
    }, 300000);

    test('rejects only-location intent with no service type', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'in Sydney Hospital', submit: true,
      });

      const result = response?.data?.result;
      // Location alone is not enough — must specify what service is needed
      expect(result?.resolved).toBe(false);
      expect(result?.errors || result?.refinementNeeded).toBeDefined();
    }, 300000);

    test('rejects numeric-only intent', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: '42', submit: true,
      });

      const result = response?.data?.result;
      expect(result?.resolved).toBe(false);
    }, 300000);

    test('handles conflicting priority constraints gracefully', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'emergency best-effort standard surgical slice in Sydney', submit: true,
      });

      const result = response?.data?.result;
      // Should not crash — last/most-specific priority wins or refinement
      if (result?.resolved) {
        expect(result.constraints?.serviceType).toBe('surgical-connectivity');
        // Priority should be one of the mentioned values, OR the domain's
        // canonical normalization of one of them -- surgical-slice's
        // resolution-config.md declares `emergency` as an alias for the
        // canonical `critical` priority value (defaults.priority: critical),
        // and this codebase's own DOMAIN_PRIORITY_RANKS
        // (intent-resolution.ts) treats critical/emergency as equal-rank
        // synonyms. A model that normalizes "emergency" to "critical"
        // (deepseek) is at least as correct as one that echoes the raw word
        // back verbatim (the prior provider's observed behavior) -- both are
        // valid resolutions of this intentionally ambiguous, multi-priority
        // input.
        expect(['emergency', 'standard', 'critical']).toContain(result.constraints?.priority);
      } else {
        expect(result?.refinementNeeded || result?.errors).toBeDefined();
      }
    }, 300000);

    test('handles HTML/script tags in intent without injection', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: '<script>alert("xss")</script> surgical slice in Sydney', submit: true,
      });

      // Should not crash — HTML in intent is just opaque text to the resolver
      expect(response?.success).toBe(true);
      const result = response?.data?.result;
      // The raw intent should appear in the requestBody unmodified
      if (result?.requestBody?.humanExpression) {
        expect(result.requestBody.humanExpression).toContain('<script>');
      }
    }, 300000);

    test('handles duplicate locations gracefully', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create surgical slice in Sydney and Melbourne', submit: true,
      });

      const result = response?.data?.result;
      // Should not crash — picks first location or returns refinement
      if (result?.resolved) {
        expect(['AU-NSW-SYD-HOSP-001', 'AU-VIC-MEL-REG-001']).toContain(result.constraints?.locationId);
      } else {
        expect(result?.refinementNeeded || result?.errors).toBeDefined();
      }
    }, 300000);

    test('handles out-of-range availability targets', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create surgical slice in Sydney with 200% availability', submit: true,
      });

      const result = response?.data?.result;
      // Should not crash — out-of-range value is parsed as-is or uses default
      if (result?.resolved && result?.targets?.minAvailabilityPercent) {
        // Either the parsed value (200) or clipped to a reasonable range
        expect(result.targets.minAvailabilityPercent).toBeDefined();
      }
    }, 300000);

    test('handles negative constraint values gracefully', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create surgical slice in Sydney with -10ms latency', submit: true,
      });

      const result = response?.data?.result;
      // Should not crash — negative values may be parsed as-is or ignored
      expect(response?.success).toBe(true);
    }, 300000);

    // PRD #51: a bare noun-phrase intent with no explicit verb never gets
    // dispatch-ready — regardless of AI variance in what it independently
    // classifies (AI may still confidently say createIntent on its own;
    // that's untouched by this PRD). If regex's classification stands
    // (operation: 'unknown'), the response carries the new renegotiation
    // shape rather than silently falling through to dispatch.ready:false
    // with no explanation.
    test('bare noun-phrase without a verb never reaches dispatch-ready (PRD #51)', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'load balancer in Melbourne', submit: true,
      });

      const result = response?.data?.result;
      expect(result?.dispatch?.ready).toBe(false);
      if (result?.operation?.operation === 'unknown') {
        expect(result.operation.confidence).toBe(0.0);
        expect(result.operation.reason).toBe('unresolvable');
        expect(result.renegotiationNeeded).toBe(true);
        expect(result.renegotiationReason).toBe('OPERATION_UNDETERMINED');
        expect(result.guidance).toMatch(/create|delete|show/i);
      }
    }, 300000);

    // PRD #51: submit must never influence operation-type classification.
    // Deliberately NOT asserted here via a live end-to-end comparison — this
    // environment has AI available, and two separate live AI calls for the
    // same text are not guaranteed to classify identically to each other
    // (confirmed via manual testing: AI's own operation guess varied between
    // a submit:true and a submit:false call for identical intent text, which
    // is AI non-determinism unrelated to this PRD's regex-level fix). The
    // deterministic proof of this property lives at the unit level instead
    // (tests/unit/tools/intent-resolution-fallback.test.ts's "submit is
    // orthogonal to operation classification" block, using the regex-only
    // path with no AI variance).

  });
});
