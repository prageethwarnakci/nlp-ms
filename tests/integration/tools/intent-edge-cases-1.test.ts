/**
 * Integration Test: Intent Resolution NLP — Edge Cases (Part 1 of 3)
 *
 * Tests NLP pipeline via REST API against the 5-domain KB declared by
 * EDGE_FIXTURES in helpers/kb-fixture-ensure.ts: surgical-slice, load-balancer
 * and ran-energy (this file's own domains) plus the override gate's
 * mobile-connectivity and fixed-connectivity.
 * Endpoint: POST /api/v1/nlp/resolutions
 *
 * Split from intent-edge-cases.test.ts (originally 43 sequential AI-driven
 * tests in one file, ~40min+ runtime) so the parts can run in separate
 * batch-script forks. Each part runs its own tests one at a time. This file was
 * cut a second time (GitHub issue #775, OpenSpec change
 * rebalance-ai-integration-shards): its first 13 tests, up to and including
 * "resolves RAN energy across multiple phrasings", moved unchanged to
 * intent-edge-cases-3.test.ts, because this one file set the length of the
 * whole intent-edge-cases CI job. The tests here are the rest of the original
 * Part 1, from "handles extreme verbose intent with all domains" on.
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
 * runs this file, parts 2 and 3, domain-ambiguity-override-gate,
 * dispatch-intent-no-bearer-in-response and dispatch-verdict-tokens as
 * concurrent forks (config default maxWorkers); the local `--batch
 * intent-edge` runs them one at a time. That is a property of how the job is
 * invoked, not of this file. The six files write the same content to the same
 * URIs, as they already did for the location registry. No test of this file
 * reads anything another test of this file or of another part left behind:
 * each posts its own intent, and the sessionIds fixed below are used once.
 */

import { describe, test, expect } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { EDGE_FIXTURES, installKbFixtureHooks } from './helpers/kb-fixture-ensure.js';

const NLP_URL = '/api/v1/nlp/resolutions';
const AUDIT_RESOLUTIONS_URL = '/api/v1/nlp/audit/resolutions';

/** A recognizable sessionId of exactly `length` characters (issue #345 caps it at 256). */
function sessionIdOfLength(length: number): string {
  const head = `session-345-resolve-${length}-`;
  return `${head}${'s'.repeat(length - head.length)}`;
}

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  /**
   * PRD #49 regression guard: with a real AI provider configured (this
   * environment's default), a deterministic/canonical intent should still
   * resolve via the concurrent AI+regex merge path (resolution_path:
   * 'both'), unchanged from before the concurrent refactor. Only applied to
   * a representative test whose assertion was already strict about
   * resolved:true — most tests in this file explicitly tolerate "AI may
   * resolve differently," where asserting a specific resolution_path would
   * reintroduce the flakiness those tests were written to avoid.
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
    test('handles extreme verbose intent with all domains', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'urgent HA surgical slice with LB and RAN energy in Sydney Hospital with 99.999% availability and 5ms latency',
        submit: true,
      });

      const result = response?.data?.result;
      // Should resolve to surgical (highest priority) or request refinement
      if (result?.resolved) {
        expect(result.constraints?.serviceType).toBe('surgical-connectivity');
        expect(result.constraints?.redundancyRequired).toBe(true);
      } else {
        expect(result?.refinementNeeded || result?.errors).toBeDefined();
      }
    }, 300000);

    test('detects draft keyword in NLP', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'draft a surgical slice for Sydney Hospital',
        submit: true,
      });

      const result = response?.data?.result;
      if (result?.resolved) {
        expect(result.draftDetectedInNLP).toBe(true);
        // explicit submit:true overrides the NLP draft keyword
        if (result.requestBody?.submit !== undefined) {
          expect(result.requestBody.submit).toBe(true);
        }
      }
    }, 300000);

    test('handles ALL CAPS intent', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'CREATE SURGICAL SLICE IN SYDNEY HOSPITAL',
        submit: true,
      });

      const result = response?.data?.result;
      if (result?.resolved) {
        expect(result.constraints?.serviceType).toBe('surgical-connectivity');
        // locationId may be a registry ID or the raw extracted phrase — both are valid.
        // NLP passes unresolved locations through to II-MS for deeper validation.
        expect(result.constraints?.locationId).toBeTruthy();
      }
    }, 300000);

    // ── Ambiguity & candidates coverage ──────────────────────────────

    test('returns ambiguous:false and no candidates when single domain matches', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgical slice in Sydney', submit: true,
      });

      const result = response?.data?.result;
      expect(result?.resolved).toBe(true);
      expect(result?.ambiguous).toBeUndefined();
      expect(result?.candidates).toBeUndefined();

      await expectAuditResolutionPath(result.requestId, 'both');
    }, 300000);

    test('surfaces meaningful guidance text when ambiguous', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgical slice with load balancing in Sydney', submit: true,
      });

      const result = response?.data?.result;
      if (result?.ambiguous) {
        expect(result.guidance).toContain('surgical');
        expect(result.guidance).toContain('load');
      }
    }, 300000);

    test('candidates contain domainKey, serviceType, and confidence', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgical slice with load balancing in Sydney', submit: true,
      });

      const result = response?.data?.result;
      if (result?.candidates) {
        for (const c of result.candidates) {
          // Truthy (non-empty) checks, not just key-presence: the output
          // schema requires these as real strings, and a prior live bug
          // (mergeAIandRegexResultsInner's ambiguity branch returning
          // before any candidate sanitization) let an AI-omitted field
          // survive the response's null-to-undefined JSON round-trip as a
          // genuinely absent key, which toHaveProperty alone wouldn't
          // catch reliably.
          expect(c.domainKey).toBeTruthy();
          expect(c.serviceType).toBeTruthy();
          expect(c.matchedAlias).toBeTruthy();
          expect(typeof c.confidence).toBe('number');
        }
      }
    }, 300000);

    // Live bug: "create delete lb in melbourne" (both a create verb and a
    // delete verb detected) hit an ambiguity branch that, when the AI path
    // won, could return a candidates item or a constraints object with
    // fields missing/null — passing straight through to a Zod output-schema
    // rejection at the MCP boundary (-32602 Output validation error).
    // mergeAIandRegexResultsInner now sanitizes both before returning the
    // ambiguity branch. This is REST, not MCP, so it can't reproduce the
    // -32602 itself (only the MCP SDK's tool registration enforces
    // RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA — see src/interfaces/mcp.ts:386),
    // but REST shares the exact same handleResolveIntentTool /
    // wrapMcpResponse response-construction path, so the same
    // missing-field shape would appear here too if the fix regressed.
    test('ambiguous create/delete verb intent returns a well-formed, non-dispatchable response', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'create delete lb in melbourne', submit: true,
      });

      const result = response?.data?.result;
      expect(result?.dispatch?.ready).toBe(false);

      // Which operation the response carries depends on what the AI path
      // answers, and that is nondeterministic. The deterministic classifier
      // reads this intent as createIntent with createIntent/deleteIntent
      // candidates, and mergeAIandRegexResultsInner keeps the AI's operation
      // whenever the two paths disagree. Two outcomes are therefore both
      // legitimate, and at least one must hold:
      //  - ambiguity surfaced: the classifier's operation survives the merge
      //    (the AI agreed, or omitted its operation, or failed), so
      //    operation.candidates is present;
      //  - single verb kept: the AI answered one of the two verbs outright
      //    (CI saw deleteIntent, with an OPERATION_DIVERGENCE warning), so the
      //    AI's operation is returned with no candidates, and dispatch is
      //    still withheld (asserted above).
      // A response with no operation, or one naming any other verb, matches
      // neither and fails.
      const operation = result?.operation;
      const operationCandidates = operation?.candidates ?? [];
      expect(Array.isArray(operationCandidates)).toBe(true);
      const ambiguitySurfaced = operationCandidates.length > 0;
      const singleVerbKept = operation?.operation === 'createIntent' || operation?.operation === 'deleteIntent';
      expect(
        [ambiguitySurfaced, singleVerbKept],
        `neither ambiguity candidates nor a single create/delete operation in: ${JSON.stringify(operation)}`
      ).toContain(true);
      // Any operation candidates present are well formed, whichever outcome.
      for (const c of operationCandidates) {
        expect(c.operation).toBeTruthy();
        expect(typeof c.confidence).toBe('number');
      }
      if (result?.candidates) {
        for (const c of result.candidates) {
          expect(c.domainKey).toBeTruthy();
          expect(c.serviceType).toBeTruthy();
          expect(c.matchedAlias).toBeTruthy();
        }
      }
      if (result?.constraints) {
        expect(result.constraints).toMatchObject({
          locationId: expect.any(String),
          serviceType: expect.any(String),
          serviceClass: expect.any(String),
          priority: expect.any(String),
          redundancyRequired: expect.any(Boolean),
        });
      }
    }, 300000);

    // Issue #286. "surgical slice" and "RAN energy" are both exact aliases in
    // this KB, so the deterministic path always flags this intent as ambiguous
    // between two domains. The rest of the response depends on the live AI's
    // answer. The service guarantees only the following, and
    // tests/unit/tools/intent-resolution-domain-candidates-contract.test.ts
    // pins each merge branch with a scripted AI:
    //  - the ambiguity is flagged and dispatch is withheld, either as the hard
    //    block (resolved:false, refinementNeeded:true) or, when the AI resolved
    //    one service, as the override-gated divergence (resolved:true with a
    //    DOMAIN_AMBIGUITY_DIVERGENCE warning, PRD #68);
    //  - there is at least one candidate, and each has a non-empty domainKey,
    //    serviceType and matchedAlias and a numeric confidence.
    // Confidence is not checked against the 0.9 ambiguity threshold. When the
    // AI flagged the ambiguity, the response carries the AI's own list with
    // the AI's own numbers, and CI saw 0.85 (run 47100742902). Only the
    // deterministic path's candidates are held to the threshold (pinned by the
    // unit test). The service does not sort candidates, so no order is
    // asserted.
    test('a two-service intent is flagged ambiguous with well-formed candidates and is not dispatch-ready', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgical slice with RAN energy in Sydney', submit: true,
      });

      const result = response?.data?.result;
      expect(result).toMatchObject({ ambiguous: true, dispatch: { ready: false } });
      const hardBlock = result?.resolved === false && result?.refinementNeeded === true;
      const overrideGated = result?.resolved === true
        && (result?.warnings ?? []).some((w: { reason?: string }) => w.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE');
      expect(
        [hardBlock, overrideGated],
        `neither the hard block nor the override-gated divergence in: ${JSON.stringify(result)}`
      ).toContain(true);
      const candidates: unknown[] = result?.candidates ?? [];
      expect(candidates.length, `no candidates in: ${JSON.stringify(result)}`).toBeGreaterThan(0);
      const nonEmpty = expect.stringMatching(/\S/);
      expect(candidates).toMatchObject(
        candidates.map(() => ({ domainKey: nonEmpty, serviceType: nonEmpty, matchedAlias: nonEmpty, confidence: expect.any(Number) }))
      );
    }, 300000);

    // ── Location extraction edge cases ───────────────────────────────

    test('extracts location with "on" preposition', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgical slice on Sydney Hospital', submit: true,
      });

      const result = response?.data?.result;
      if (result?.resolved) {
        // NLP resolves to registry ID when alias is in KB, otherwise passes the
        // extracted phrase through to II-MS — both are syntactically valid.
        expect(result.constraints?.locationId).toBeTruthy();
      }
    }, 300000);

    test('extracts location with "near" preposition', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'configure load balancer near Sydney', submit: true,
      });

      const result = response?.data?.result;
      if (result?.resolved) {
        // NLP resolves to registry ID when alias is in KB, otherwise passes the
        // extracted phrase through to II-MS — both are syntactically valid.
        expect(result.constraints?.locationId).toBeTruthy();
      }
    }, 300000);

    test('extracts location with "at" preposition', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'provision RAN energy at Sydney Hospital', submit: true,
      });

      const result = response?.data?.result;
      if (result?.resolved) {
        // NLP resolves to registry ID when alias is in KB, otherwise passes the
        // extracted phrase through to II-MS — both are syntactically valid.
        expect(result.constraints?.locationId).toBeTruthy();
      }
    }, 300000);

    // ── Extreme / non-standard inputs ────────────────────────────────

    test('returns refinement for empty or whitespace-only intent', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: '   ', submit: true,
      });

      const result = response?.data?.result;
      expect(result?.resolved).toBe(false);
      expect(result?.refinementNeeded).toBe(true);
    }, 300000);

    test('returns refinement for intent with only punctuation', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: '!@#$%^&*()', submit: true,
      });

      const result = response?.data?.result;
      expect(result?.resolved === false || result?.refinementNeeded === true).toBe(true);
    }, 300000);

    test('handles non-ASCII / emoji gracefully', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: '🏥 surgical slice in Sydney', submit: true,
      });

      const result = response?.data?.result;
      // Should not crash — may resolve or return refinement
      expect(result?.resolved !== undefined).toBe(true);
    }, 300000);

    test('handles very long intent gracefully', async () => {
      const longLocation = 'Sydney Hospital '.repeat(50);
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: `provision surgical slice in ${longLocation}with 99.99% availability`,
        submit: true,
      });

      const result = response?.data?.result;
      // Should not crash — may resolve to surgical or return refinement
      if (result?.resolved) {
        expect(result.constraints?.serviceType).toBe('surgical-connectivity');
      } else {
        expect(result?.refinementNeeded || result?.errors).toBeDefined();
      }
    }, 300000);

    // Issue #318: past 2,000 characters the intent is refused before the AI, the knowledge base and the audit trail.
    test('refuses an intent over 2,000 characters with INTENT_TOO_LONG and writes no audit row', async () => {
      const head = 'provision surgical slice in Sydney Hospital ';
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: `${head}${'x'.repeat(2001 - head.length)}`,
        submit: true,
        sessionId: 'session-318-intent-too-long',
      });

      expect(response).toMatchObject({
        success: true,
        data: {
          result: {
            resolved: false,
            refinementNeeded: true,
            dispatch: { ready: false },
            sessionId: 'session-318-intent-too-long',
            errors: [
              {
                code: 'VALIDATION_FAILED',
                reason: 'INTENT_TOO_LONG',
                message: 'The intent is 2001 characters long; at most 2000 are accepted. Please shorten it.',
                httpStatus: 422,
              },
            ],
          },
        },
      });

      // Same settle time as expectAuditResolutionPath: an audit write would have landed by now.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const auditResponse = await integrationTest.httpClient.get(`${AUDIT_RESOLUTIONS_URL}/${response.data.result.requestId}`);
      expect(auditResponse).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    }, 300000);

    // Issue #344: the server decodes a body once, over all its bytes. This 900,000-byte body reaches it through the
    // ingress in many socket reads, and most read boundaries fall inside a three-byte €. Before the fix each read was
    // decoded on its own, a € cut in two became replacement characters, and the intent came out longer than sent.
    test('reads an intent of 300,000 € characters whole: INTENT_TOO_LONG counts 300,000 characters and echoes the sessionId', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: '€'.repeat(300_000),
        sessionId: 'session-344-€-utf8',
      });

      expect(response).toMatchObject({
        success: true,
        data: {
          result: {
            resolved: false,
            refinementNeeded: true,
            dispatch: { ready: false },
            sessionId: 'session-344-€-utf8',
            errors: [
              {
                code: 'VALIDATION_FAILED',
                reason: 'INTENT_TOO_LONG',
                message: 'The intent is 300000 characters long; at most 2000 are accepted. Please shorten it.',
                httpStatus: 422,
              },
            ],
          },
        },
      });
    }, 300000);

    // Issue #345: a sessionId is at most 256 characters. At the limit the resolution is handled as before and the
    // sessionId is echoed (the same intent resolves in "returns ambiguous:false and no candidates ..." above).
    test('resolves with a 256-character sessionId as before and echoes it', async () => {
      const sessionId = sessionIdOfLength(256);
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgical slice in Sydney', submit: true, sessionId,
      });

      expect(response).toMatchObject({
        success: true,
        data: { result: { resolved: true, sessionId } },
      });
      expect(response.data.result.errors ?? []).not.toContainEqual(expect.objectContaining({ reason: 'SESSION_ID_TOO_LONG' }));
    }, 300000);

    // One character over, the call is refused before the AI, the knowledge base and the audit trail, and the
    // sessionId is not echoed.
    test('refuses a 257-character sessionId with SESSION_ID_TOO_LONG, does not echo it and writes no audit row', async () => {
      const sessionId = sessionIdOfLength(257);
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgical slice in Sydney', submit: true, sessionId,
      });

      expect(response).toMatchObject({
        success: true,
        data: {
          result: {
            resolved: false,
            refinementNeeded: true,
            dispatch: { ready: false },
            requestId: expect.any(String),
            errors: [
              {
                code: 'VALIDATION_FAILED',
                reason: 'SESSION_ID_TOO_LONG',
                // The message states the length and the limit, in either order.
                message: expect.stringMatching(/^(?=.*\b257\b)(?=.*\b256\b)/s),
                httpStatus: 422,
              },
            ],
          },
        },
      });
      expect(response.data.result).not.toHaveProperty('sessionId');
      expect(JSON.stringify(response)).not.toContain(sessionId);

      // Same settle time as expectAuditResolutionPath: an audit write would have landed by now.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const auditResponse = await integrationTest.httpClient.get(`${AUDIT_RESOLUTIONS_URL}/${response.data.result.requestId}`);
      expect(auditResponse).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    }, 300000);

    // Issue #345 design D7 (audit M2): REST does not validate the body against the schema, so a sessionId can be any
    // JSON value. One that is present and neither a string nor null is refused like an over-long one: before the AI,
    // the knowledge base and the audit trail, and never echoed. The marker inside each value shows it is not echoed.
    test.each([
      ['an array', ['session-345-array-marker'], 'session-345-array-marker'],
      ['an object', { k: 'session-345-object-marker' }, 'session-345-object-marker'],
    ])('refuses a sessionId that is %s with SESSION_ID_INVALID, does not echo it and writes no audit row', async (_label, sessionId, marker) => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgical slice in Sydney', submit: true, sessionId,
      });

      expect(response).toMatchObject({
        success: true,
        data: {
          result: {
            resolved: false,
            refinementNeeded: true,
            dispatch: { ready: false },
            requestId: expect.any(String),
            errors: [
              {
                code: 'VALIDATION_FAILED',
                reason: 'SESSION_ID_INVALID',
                message: 'sessionId must be a string.',
                httpStatus: 422,
              },
            ],
          },
        },
      });
      expect(response.data.result).not.toHaveProperty('sessionId');
      expect(JSON.stringify(response)).not.toContain(marker);

      // Same settle time as expectAuditResolutionPath: an audit write would have landed by now.
      await new Promise((resolve) => setTimeout(resolve, 2000));
      const auditResponse = await integrationTest.httpClient.get(`${AUDIT_RESOLUTIONS_URL}/${response.data.result.requestId}`);
      expect(auditResponse).toMatchObject({ success: false, error: { code: 'NOT_FOUND' } });
    }, 300000);

    // A null sessionId is what REST clients send for "no session": it keeps today's handling, as absent.
    test('resolves with a null sessionId as before', async () => {
      const response = await integrationTest.httpClient.post(NLP_URL, {
        intent: 'surgical slice in Sydney', submit: true, sessionId: null,
      });

      expect(response).toMatchObject({
        success: true,
        data: { result: { resolved: true } },
      });
      expect(response.data.result.errors ?? []).not.toContainEqual(expect.objectContaining({ reason: 'SESSION_ID_INVALID' }));
    }, 300000);

  });
});
