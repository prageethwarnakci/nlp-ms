/**
 * Shared helpers for the intent-resolution-N.test.ts split files.
 *
 * `tests/integration/tools/intent-resolution.test.ts` (76 tests, testing the
 * NLP pipeline via REST API POST /api/v1/nlp/resolutions with a
 * multi-domain KB of surgical/LB/RAN fixtures) was split into
 * `intent-resolution-1.test.ts` through `intent-resolution-10.test.ts` (see
 * CLAUDE.md's CI Failure Triage section for why: CI's gated auto-rerun
 * mechanism reruns a whole failed file on a transient AI-provider hiccup,
 * and one 76-test/~1920-line file made that far too expensive). Each of the
 * 10 files originally carried its own copy of these constants/helpers,
 * which drove SonarCloud's duplication gate to 38.6% on the new code (limit
 * 3%). This module centralizes them; each split file now imports only what
 * it uses.
 *
 * Every helper that talks to the API takes `integrationTest` as an explicit
 * parameter rather than closing over a module-scoped instance, since each
 * split file still constructs its own `new IntegrationTest()` inside its own
 * outer `describe` block (unchanged, intentionally — see the task that
 * created this module).
 */

import { expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { IntegrationTest } from '../../helpers/test-base.js';
import { deleteAllKnowledge } from '../../helpers/kb-delete-all.js';

export const NLP_URL = '/api/v1/nlp/resolutions';
export const DISPATCH_URL = '/api/v1/nlp/dispatches';
export const AUDIT_RESOLUTIONS_URL = '/api/v1/nlp/audit/resolutions';

/**
 * PRD #49 regression guard: with a real AI provider configured (this
 * environment's default), a deterministic/canonical intent should resolve
 * via the concurrent AI+regex merge path (resolution_path: 'both'), same
 * as before the concurrent refactor. Only applied to tests whose
 * assertions were already strict/non-defensive about resolved:true —
 * tests that explicitly tolerate "AI may resolve differently" are left
 * alone, since asserting a specific resolution_path there would just
 * reintroduce the flakiness those tests were written to avoid.
 */
export async function expectAuditResolutionPath(
  integrationTest: IntegrationTest,
  requestId: string,
  expectedPath: string
): Promise<void> {
  // 500ms wasn't always enough under CI's slower environment for the
  // async audit write to settle -- observed live 2026-07-19, both
  // "resolves surgical slice"/"resolves load balancer" tests failed in
  // CI while passing locally where the write is faster. Bumped to 2000ms.
  await new Promise((resolve) => setTimeout(resolve, 2000));
  const auditResponse = await integrationTest.httpClient.get(`${AUDIT_RESOLUTIONS_URL}/${requestId}`);
  expect(auditResponse).toMatchObject({
    success: true,
    data: { resolution: expect.objectContaining({ request_id: requestId, resolution_path: expectedPath }) },
  });
}

/**
 * GitHub issue #296: what the service guarantees for a location phrase the knowledge base does not know. The
 * deterministic path flows it through `unverified` at 0.85, with the phrase as its id. The merge keeps the AI's own
 * location number when it is not lower, and the AI's own id with it (with LOCATION_DIVERGENCE when the two ids differ);
 * a lower AI number is raised to 0.85. So neither the number nor the id is asserted exactly: the status, the 0.85 floor
 * and "the phrase, or a LOCATION_DIVERGENCE warning" are. Pinned in
 * tests/unit/tools/intent-resolution-live-ai-numbers-contract.test.ts.
 */
export function expectUnverifiedLocationFlowThrough(result: ResolutionResultFields | undefined, phrase: string): void {
  expect(result).toMatchObject({ resolved: true, entityConfidence: expect.objectContaining({ locationStatus: 'unverified' }) });
  expect(result?.entityConfidence?.location).toBeGreaterThanOrEqual(0.85);
  expect(
    [result?.constraints?.locationId === phrase, hasWarning(result, 'LOCATION_DIVERGENCE')],
    `neither the phrase "${phrase}" nor a LOCATION_DIVERGENCE warning: ${JSON.stringify(result?.constraints?.locationId)}`
  ).toContain(true);
}

/** The fields of a resolution result that the issue #296 assertions read. */
export interface ResolutionResultFields {
  resolved?: boolean;
  ambiguous?: boolean;
  candidates?: Array<{ serviceType?: string; confidence?: number }>;
  entityConfidence?: { location?: number; locationStatus?: string };
  constraints?: { locationId?: string };
  operation?: { operation?: string; confidence?: number; reason?: string };
  dispatch?: { ready?: boolean };
  warnings?: Array<{ reason?: string }>;
}

/** Whether the result carries a warning with this reason code. */
export function hasWarning(result: ResolutionResultFields | undefined, reason: string): boolean {
  return (result?.warnings ?? []).some((warning) => warning.reason === reason);
}

/** Ingest the 8 domain KB documents. Safe to call multiple times (replaces chunks). */
export async function ingestKbData(integrationTest: IntegrationTest): Promise<void> {
  const kbBase = path.resolve(process.cwd(), 'examples/knowledgebase/im/baseline/nlp-kb');

  // Ingest location registry first so location aliases are resolvable
  const locationRegistry = fs.readFileSync(path.join(kbBase, 'location-registry.md'), 'utf-8');
  const locResponse = await integrationTest.httpClient.post('/api/v1/knowledge', {
    uri: 'https://x/nlp-kb/location-registry.md',
    content: locationRegistry,
  });
  expect(locResponse?.success, `Ingest location-registry.md: ${JSON.stringify(locResponse)}`).toBe(true);
  await new Promise(resolve => setTimeout(resolve, 2000));

  const domains = ['surgical-slice', 'load-balancer', 'ran-energy', 'fixed-connectivity'];
  for (const domain of domains) {
    for (const doc of ['resolution-config.md', 'spec-identity-catalogue.md']) {
      const content = fs.readFileSync(path.join(kbBase, domain, doc), 'utf-8');
      const response = await integrationTest.httpClient.post('/api/v1/knowledge', {
        uri: `https://x/${domain}/${doc}`,
        content,
      });
      expect(response?.success, `Ingest ${domain}/${doc}: ${JSON.stringify(response)}`).toBe(true);
      // Wait for job to complete before next ingestion (cluster resource throttling)
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
}

// Helper to log NLP command
export function logNLPCommand(intent: string, status: 'PASS' | 'FAIL' = 'PASS'): void {
  console.log(`[${status}] NLP: "${intent}"`);
}

/**
 * Shared `beforeAll` body for every intent-resolution-N.test.ts split file:
 * confirm the test kubeconfig is active, wipe any KB documents a prior
 * batch (e.g. `kb`, ingesting the external NLP-KB repo under a
 * `nlp-kb:`-prefixed domain key) may have left behind on a reused cluster
 * (--skip-cluster) — those alias-collide with this file's own domain
 * fixtures (surgical-slice, load-balancer, ran-energy), causing spurious
 * ambiguous-resolution failures — then ingest this file's own KB data so
 * it's self-contained regardless of what ran before it. A delete-all that
 * fails stops the setup with its own response, instead of surfacing later as
 * a misleading 409 DUPLICATE_URI from the first ingest (#371).
 */
export async function setupIntentResolutionKb(integrationTest: IntegrationTest): Promise<void> {
  const kubeconfig = process.env.KUBECONFIG;
  expect(kubeconfig).toContain('kubeconfig-test.yaml');
  await deleteAllKnowledge(integrationTest.httpClient);
  await ingestKbData(integrationTest);
}

/**
 * Resolve `intent` via NLP, retrying (same intent, same divergence
 * sampling-variance rationale as createAndDispatchViaOverride above) up to
 * 3 attempts until dispatch.ready comes back true. For tests that assert
 * on dispatch.ready/readiness-derived fields (dry-run semantics, operation
 * confidence) rather than just the eventual dispatch outcome — those can't
 * use createAndDispatchViaOverride's override:true bootstrap, since
 * override intentionally bypasses the same readiness gate they're testing.
 */
export async function resolveUntilDispatchReady(
  integrationTest: IntegrationTest,
  intent: string,
  submit = true
): Promise<any> {
  let result: any;
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await integrationTest.httpClient.post(NLP_URL, { intent, submit });
    result = (response as any)?.data?.result;
    if (result?.dispatch?.ready) break;
    // Only the documented AI/regex divergence shape (resolved: true, but
    // dispatch gated not-ready) is expected to be flaky and worth
    // retrying. Anything else — an unresolved intent, a missing
    // `dispatch` object, or any other unexpected shape — is a real
    // failure and must surface immediately rather than being masked
    // behind up to 3 silent retries.
    if (!(result?.resolved === true && result?.dispatch?.ready === false)) {
      // Redact confirmationToken/confirmationBody before stringifying —
      // dispatch.confirmationToken is a usable HMAC-SHA256 approval
      // credential (see src/tools/confirmation-tokens.ts:4-8) and
      // confirmationBody is the full pending request; neither should ever
      // land in a thrown error message (typically surfaced in test/CI logs).
      const sanitized = {
        resolved: result?.resolved,
        dispatch: result?.dispatch
          ? {
              ready: result.dispatch.ready,
              hasConfirmationToken: Boolean(result.dispatch.confirmationToken),
              hasConfirmationBody: result.dispatch.confirmationBody !== undefined,
            }
          : result?.dispatch,
      };
      throw new Error(
        `resolveUntilDispatchReady("${intent}") got an unexpected response shape ` +
          `(not the documented resolved:true/dispatch.ready:false divergence): ${JSON.stringify(sanitized)}`
      );
    }
  }
  return result;
}

/**
 * Create an intent via NLP and dispatch it with override:true, robust to
 * dispatch.ready being false for ANY of the 5 divergence types (location,
 * operation, constraints, targets, preference) — not just an ungrounded
 * location. AI/regex can diverge on any field purely from LLM sampling
 * variance, even for a simple, unambiguous phrase (a prior CI failure
 * hit this via "create load balancer in Darwin", a grounded location).
 * Used by PUT/DELETE/ETag setup steps that only need an admitted intent,
 * not by anything testing dispatch-gating semantics itself (that's
 * covered by intent-resolution-divergence-gate.test.ts and the dedicated
 * "AI/regex divergence gates dispatch" test elsewhere in this file).
 *
 * Since issue #237 Phase 2 an override is refused (OVERRIDE_NOT_ALLOWED) for a
 * hold whose warning does not offer one, such as an OPERATION_DIVERGENCE
 * against a concrete deterministic operation, which LLM sampling can produce
 * for any phrase. Such a resolve is not the request this setup needs, so it is
 * resolved again, up to OVERRIDE_SETUP_ATTEMPTS times in all.
 */
const OVERRIDE_SETUP_ATTEMPTS = 3;

export async function createAndDispatchViaOverride(
  integrationTest: IntegrationTest,
  intent: string,
  submit = true
): Promise<any> {
  let createResult: { dispatch?: { confirmationToken?: string } } | undefined;
  let firstOutcome: { status?: string; confirmationToken?: string; error?: { code?: string } } | undefined;
  for (let attempt = 1; attempt <= OVERRIDE_SETUP_ATTEMPTS; attempt++) {
    const createRes = await integrationTest.httpClient.post(NLP_URL, {
      intent, submit,
    });
    createResult = createRes.data?.result;

    const firstDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
      resolveResult: createResult,
      confirmationToken: createResult?.dispatch?.confirmationToken,
      override: true,
    });
    firstOutcome = firstDispatch.data?.result;
    if (firstOutcome?.error?.code !== 'OVERRIDE_NOT_ALLOWED') break;
  }
  if (firstOutcome?.status === 'dispatched') {
    return firstOutcome;
  }

  // dispatch.ready was false (any divergence type) — complete the
  // override round-trip using the bootstrapped token instead of assuming
  // one already exists.
  expect(
    firstOutcome?.status,
    `Setup dispatch for "${intent}" neither dispatched nor needed confirmation: ${JSON.stringify(firstOutcome)}`
  ).toBe('needs_confirmation');
  const confirmedDispatch = await integrationTest.httpClient.post(DISPATCH_URL, {
    resolveResult: createResult,
    override: true,
    confirmationToken: firstOutcome?.confirmationToken,
  });
  return (confirmedDispatch as any)?.data?.result;
}

/**
 * Bind the above helpers to one `integrationTest` instance, so each split
 * file needs only a single `const { ... } = bindIntentResolutionHelpers(integrationTest);`
 * line instead of its own per-helper wrapper closure (further reduces
 * cross-file duplication beyond centralizing the helper bodies themselves).
 */
export function bindIntentResolutionHelpers(integrationTest: IntegrationTest) {
  return {
    expectAuditResolutionPath: (requestId: string, expectedPath: string) =>
      expectAuditResolutionPath(integrationTest, requestId, expectedPath),
    resolveUntilDispatchReady: (intent: string, submit = true) =>
      resolveUntilDispatchReady(integrationTest, intent, submit),
    createAndDispatchViaOverride: (intent: string, submit = true) =>
      createAndDispatchViaOverride(integrationTest, intent, submit),
  };
}
