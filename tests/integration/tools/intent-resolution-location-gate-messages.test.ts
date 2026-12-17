/**
 * Integration Test: location-gate warning messages
 * (OpenSpec change clarify-location-gate-warning-messages, design D7)
 *
 * Proves that the wording of the two location-gate warnings reaches the public
 * resolution response: LOCATION_NOT_GROUNDED says dispatch is withheld and that
 * the location could not be verified deterministically, and the kept variant of
 * LOCATION_DIVERGENCE says the deterministic value could not be verified against
 * knowledge base aliases. Neither message says "regex", and LOCATION_NOT_GROUNDED
 * does not name the AI. The other integration files that read these reasons
 * (intent-edge-cases-1, intent-edge-cases-3, intent-resolution-1, intent-resolution-6,
 * intent-resolution-location-type) match on `reason`, never on `message`, so none of
 * them can detect a wording regression.
 * Endpoint: POST /api/v1/nlp/resolutions. RESOLVE ONLY: nothing is dispatched and no
 * override is passed.
 *
 * Inputs are FROZEN fixtures: pass them verbatim (shorthand "LB" and the typo
 * "Sydni" are deliberate), never normalize or reword them. The AI path is
 * nondeterministic, so an input is in this file only because it returned the same set
 * of warning reasons on five consecutive resolve-only runs against the test cluster
 * (2026-11-23, copilot / gpt-6-luna):
 *   "spin up LB in Sydni DC"               5/5 [AI_SEMANTICALLY_REASONED, LOCATION_DIVERGENCE,
 *                                               LOCATION_NOT_GROUNDED]; constraints.locationId
 *                                               AU-NSW-SYD-DC-001, deterministic value "Sydni DC"
 *   "spin up LB in Sydney DC"              5/5 [] (no warnings), locationStatus grounded
 *   "create load balancer in Nowhereville" 5/5 [LOCATION_NOT_GROUNDED]; both paths returned
 *                                               "Nowhereville"
 *
 * Not constructible here, covered at unit level only (tasks.md 3.2):
 *   - a deterministic-only result (AI unavailable, AI tool-loop failure, or AI returning
 *     resolved:false, which add AI_PATH_FAILED). The test cluster always has a configured
 *     AI provider, the resolution endpoint has no per-request switch to skip or fail the AI
 *     path, and no input can force an AI failure stably. The only deterministic-only route
 *     that needs no AI failure, createSpecification, carries no location.
 *   - the "replaces AI's" LOCATION_DIVERGENCE variant: its text is unchanged by this change.
 * Every test calls expectAiPathRan first (see "AI path guard" below), so none of them can pass
 * on a deterministic-only fallback result.
 *
 * One resolution per input (OpenSpec change harden-location-gate-message-test, design D1):
 * resolve() (createMemoizedResolver in helpers/memoized-resolution.ts, shared with
 * intent-resolution-gating-warning-messages.test.ts) memoizes the in-flight promise per intent
 * inside the describe, so the two tests on the misspelled input await the same live call and
 * cannot disagree with each other, and the file makes three POST /api/v1/nlp/resolutions calls,
 * not four. The tests stay concurrent; the shared result object is read-only (the helpers only
 * filter and read it).
 *
 * AI path guard (design D2): the expected values below exist only if the AI path ran. When the
 * provider fails, the server falls back to the deterministic result and adds AI_PATH_FAILED, and
 * the assertions would then fail on an empty array with no hint why. expectAiPathRan
 * (helpers/ai-path-guard.ts) therefore runs first in each test and throws an Error naming the
 * input and quoting the warning's own message ("AI resolution failed (Error during
 * investigation: ...)"). CI's step "Re-run failed test file on known AI-provider-transient
 * failure" (.github/workflows/ci.yml) greps the log for `Error during investigation|API
 * error:|sampling error` and reruns the file once, so a transient provider failure is reported
 * in a form that rerun recognises.
 *
 * No skip and no in-test retry (design D3 and D4): a skipped test is neither a failure nor a
 * rerun trigger, so an outage, or a code change that breaks the AI path, would silently turn
 * the AI-dependent coverage into skips. The server already retries the AI call up to three
 * times (src/core/tool-loop-retry.ts) and CI adds one rerun, so a third layer would only
 * multiply latency. The guard reports; it never classifies a failure as transient.
 *
 * What stays exposed (design D6): a semantic miss, where the AI returns resolved:true with a
 * different location and no AI_PATH_FAILED, has no signature. It fails loudly on the exact
 * assertions, is not retried by CI, and is mitigated only by the admission rule above (an input
 * is frozen only after five identical resolve-only runs). A provider failure whose message
 * carries none of the three CI phrases is also reported but not rerun.
 *
 * Registered in BATCH_INTENT (run-integration-tests.sh), the local batch, and in
 * BATCH_INTENT_C, the shard CI's intent-resolution-c job runs on its own cluster. Both run
 * with `--maxWorkers=1`. setupIntentResolutionKb wipes and re-ingests the shared KB, which is safe
 * only because a batch's files run one at a time on a cluster no other shard uses.
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { expectAiPathRan } from './helpers/ai-path-guard.js';
import { dispatchWithheldSentence } from './helpers/gating-warning-text.js';
import { NLP_URL, setupIntentResolutionKb } from './helpers/intent-resolution-shared.js';
import { createMemoizedResolver, warningsWithReason } from './helpers/memoized-resolution.js';

const NOT_GROUNDED = 'LOCATION_NOT_GROUNDED';
const DIVERGENCE = 'LOCATION_DIVERGENCE';

// Frozen inputs (see the header): shared constants so tests on one input hit the memo key.
const MISSPELLED_INTENT = 'spin up LB in Sydni DC';
const AGREEING_INTENT = 'create load balancer in Nowhereville';
const GROUNDED_INTENT = 'spin up LB in Sydney DC';

// The deterministic path's own value for the literal phrase in the misspelled intent.
const MISSPELLED_DETERMINISTIC_VALUE = 'Sydni DC';

// Both messages end with the shared closing sentence (change state-dispatch-withheld-in-gating-
// warnings): "Dispatch is withheld. Confirm the location, then use override:true to dispatch if
// the operation allows an override." LOCATION_NOT_GROUNDED, worded in one sentence plus a
// separate "so dispatch is withheld" clause by change clarify-location-gate-warning-messages,
// now has the same two-sentence form as every other gating warning.
function expectedNotGroundedMessage(locationId: string): string {
  return (
    `Location "${locationId}" was resolved but could not be verified deterministically ` +
    'against knowledge base aliases.' +
    dispatchWithheldSentence('location')
  );
}

function expectedKeptDivergenceMessage(aiLocationId: string, deterministicValue: string): string {
  return (
    `AI and deterministic resolution disagreed on location; AI's value was kept ("${aiLocationId}"), ` +
    `but the deterministic path computed a different value ("${deterministicValue}") ` +
    'that it could not verify against knowledge base aliases.' +
    dispatchWithheldSentence('location')
  );
}

describe.concurrent('Location gate warning messages Integration', () => {
  const integrationTest = new IntegrationTest();

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  // One live resolution per distinct input: concurrent tests asking for the same intent get the
  // same in-flight promise. Treat the resolved object as read-only.
  const resolve = createMemoizedResolver(integrationTest, NLP_URL);

  function expectNotGroundedWarning(result: any): void {
    const notGrounded = warningsWithReason(result, NOT_GROUNDED);
    expect(notGrounded).toMatchObject([
      {
        code: 'VALIDATION_WARNING',
        reason: NOT_GROUNDED,
        httpStatus: 200,
        message: expectedNotGroundedMessage(result.constraints.locationId),
      },
    ]);
    expect(notGrounded[0]).toMatchObject({ message: expect.stringMatching(/deterministically/) });
    expect(notGrounded[0]).toMatchObject({ message: expect.not.stringMatching(/regex/i) });
    expect(notGrounded[0]).toMatchObject({ message: expect.not.stringMatching(/\bAI\b/) });
  }

  describe.concurrent('Positive Cases', () => {
    test('misspelled location: LOCATION_NOT_GROUNDED says dispatch is withheld, deterministically, without regex or AI wording', async () => {
      const result = await resolve(MISSPELLED_INTENT);
      expectAiPathRan(result, MISSPELLED_INTENT);

      expect(result).toMatchObject({
        resolved: true,
        constraints: { serviceType: 'load-balancing', locationId: expect.stringMatching(/\S/) },
        dispatch: { ready: false },
      });
      expect(result.dispatch.confirmationToken).toBeUndefined();
      expectNotGroundedWarning(result);
    }, 300000);

    test('misspelled location: the kept LOCATION_DIVERGENCE says the deterministic value could not be verified', async () => {
      const result = await resolve(MISSPELLED_INTENT);
      expectAiPathRan(result, MISSPELLED_INTENT);

      expect(result).toMatchObject({
        resolved: true,
        constraints: { locationId: expect.stringMatching(/\S/) },
      });
      const divergence = warningsWithReason(result, DIVERGENCE);
      expect(divergence).toMatchObject([
        {
          code: 'VALIDATION_WARNING',
          reason: DIVERGENCE,
          httpStatus: 200,
          message: expectedKeptDivergenceMessage(result.constraints.locationId, MISSPELLED_DETERMINISTIC_VALUE),
        },
      ]);
      expect(divergence[0]).toMatchObject({ message: expect.stringMatching(/deterministic/) });
      expect(divergence[0]).toMatchObject({ message: expect.not.stringMatching(/regex/i) });
    }, 300000);

    test('both paths agree on an unverified location: same LOCATION_NOT_GROUNDED message and no divergence', async () => {
      const result = await resolve(AGREEING_INTENT);
      // expectAiPathRan also covers what this test used to assert on its own: no AI_PATH_FAILED,
      // so this is not the deterministic-only fallback.
      expectAiPathRan(result, AGREEING_INTENT);

      expect(result).toMatchObject({
        resolved: true,
        constraints: { serviceType: 'load-balancing', locationId: 'Nowhereville' },
        entityConfidence: { locationStatus: 'unverified' },
        dispatch: { ready: false },
      });
      expect(result.dispatch.confirmationToken).toBeUndefined();
      // No divergence: the AI path agreed with the deterministic path.
      expect(warningsWithReason(result, DIVERGENCE)).toMatchObject([]);
      expectNotGroundedWarning(result);
    }, 300000);
  });

  describe.concurrent('Negative Cases', () => {
    test('grounded location: no LOCATION_NOT_GROUNDED, no LOCATION_DIVERGENCE, dispatch-ready with a confirmation token', async () => {
      const result = await resolve(GROUNDED_INTENT);
      expectAiPathRan(result, GROUNDED_INTENT);

      expect(result).toMatchObject({
        resolved: true,
        constraints: { serviceType: 'load-balancing', locationId: 'AU-NSW-SYD-DC-001' },
        entityConfidence: { locationStatus: 'grounded' },
        dispatch: { ready: true, confirmationToken: expect.stringMatching(/\S/) },
      });
      expect(warningsWithReason(result, NOT_GROUNDED)).toMatchObject([]);
      expect(warningsWithReason(result, DIVERGENCE)).toMatchObject([]);
    }, 300000);
  });
});
