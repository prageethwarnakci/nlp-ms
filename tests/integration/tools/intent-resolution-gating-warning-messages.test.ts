/**
 * Integration Test: dispatch-gating warning messages
 * (OpenSpec change state-dispatch-withheld-in-gating-warnings, design D8)
 *
 * Every reason in DISPATCH_GATING_WARNING_REASONS withholds dispatch on its own, so each warning's
 * `message` ends with one closing sentence that says so (see helpers/gating-warning-text.ts). It has two
 * forms that matter here (a third ends VERIFICATION_CONTRADICTED only, and a fourth ends AI_ONLY_UNCORROBORATED on a domain ambiguity only; see below). The override form names what to confirm: " Dispatch is withheld. Confirm the <thing>, then use
 * override:true to dispatch if the operation allows an override." The re-send form never mentions
 * override: " Dispatch is withheld. Re-send the request with an explicit operation and, for an existing
 * resource, its id." (OpenSpec change audit-accepted-dispatch-overrides, issue #237 Phase 1). The re-send
 * form ends the ordinary AI_ONLY_UNCORROBORATED (the one on a domain ambiguity has its own text, "Name the
 * service, the operation and the intent you mean and send it again.", pinned in ai-stub-resolve-intent.test.ts)
 * and an OPERATION_DIVERGENCE whose deterministic operation is
 * concrete (neither absent nor `unknown`); every other reason, and an OPERATION_DIVERGENCE against an
 * absent or `unknown` deterministic operation, keeps the override form. This file proves, on live AI +
 * deterministic resolutions, that the text reaches the public response for the reasons a frozen
 * input can reach, with dispatch.ready false and no confirmation token, and that a result with no
 * gating warning is dispatch-ready. The other integration files that read these reasons match on
 * `reason`, never on `message`, so none of them can detect a wording regression.
 *
 * Every case below is an override-form case, so none of their expected messages changes with that issue:
 * this file is the guard that the kept reasons did not lose the override sentence. In particular the
 * OPERATION_DIVERGENCE case ("surgical slice in Sydney") is against an `unknown` deterministic operation:
 * the classifier has no verb to read in a bare service phrase (src/tools/operation-classifier.ts, "A bare
 * service description with no explicit verb", pinned by tests/unit/tools/operation-classifier.test.ts),
 * the AI infers createIntent, and that inferred-operation flow (PRD #57) is the one an override exists for.
 *
 * Endpoint: POST /api/v1/nlp/resolutions. RESOLVE ONLY: nothing is dispatched and no override is passed.
 *
 * Inputs are FROZEN fixtures: pass them verbatim, never normalize or reword them ("LB" is
 * deliberate shorthand). The AI path is nondeterministic, so an input is in this file only because it
 * returned the same set of warning reasons on five consecutive sequential resolve-only runs against the
 * test cluster (2026-11-23, copilot / gpt-6-luna, KB from setupIntentResolutionKb). Run reason sets:
 *   "surgical slice in Sydney"                                       5/5 [OPERATION_DIVERGENCE]
 *   "create a low priority load balancer in Sydney DC"               5/5 [AI_VALUE_UNCORROBORATED, CONSTRAINTS_DIVERGENCE]
 *   "create load balancer in Sydney DC with sub-millisecond latency" 5/5 [AI_VALUE_UNCORROBORATED, TARGETS_DIVERGENCE]
 *   "create load balancer in Sydney DC using fixed wireless"         5/5 [DOMAIN_AMBIGUITY_DIVERGENCE, LOCATION_NOT_GROUNDED]
 *   "spin up LB in Sydney DC"                                        5/5 [] (no warnings)
 * AI_VALUE_UNCORROBORATED is a severity refinement that never gates dispatch (it is not in
 * DISPATCH_GATING_WARNING_REASONS), so no test asserts on it. The diverging field names in the
 * TARGETS and CONSTRAINTS messages ("maxLatencyMs", "priority") appear nowhere else in the response, so they
 * are written into the expectations; they were identical on every admission run.
 *
 * Covered in other files: LOCATION_DIVERGENCE (the kept variant) and LOCATION_NOT_GROUNDED in
 * intent-resolution-location-gate-messages.test.ts, DOMAIN_AMBIGUITY_DIVERGENCE also in
 * domain-ambiguity-override-gate.test.ts (its own KB fixture, where the divergent response feeds the
 * dispatch override round trip).
 *
 * Not reachable with a frozen input, so unit-only (tests/unit/tools/intent-resolution-merge.test.ts and
 * intent-resolution-ai-only-dispatch-gate.test.ts pin their exact text):
 *   - PREFERENCE_DIVERGENCE (all four variants): the AI never emitted a preferredAccessTechnology value
 *     that the deterministic path disagreed with. 18 distinct inputs naming an access technology (private and
 *     fixed wireless, 5G, wired, ethernet, fibre, wifi, LTE, "preferred access technology ...", in the
 *     load-balancer and surgical-slice domains), two or five resolutions each, returned none of the four;
 *     the server log of that cluster shows no preference-reconciliation event other than two silent gap fills.
 *   - LOCATION_DIVERGENCE, "deterministic location replaces AI's" variant: it needs the AI to return a
 *     location id different from a grounded deterministic match. Eight inputs (bare and qualified city names,
 *     two multi-location intents) never produced it; the multi-location intents returned AI_PATH_FAILED
 *     ("unknown reason") on every run instead; the server log has no "exact location match AI missed" event.
 *   - AI_ONLY_UNCORROBORATED: it is added only when no other gating warning is present (the exceptions are an AI-chosen
 *     destructive operation, and a conditional one whose target id the request does not carry, on a domain-ambiguity result,
 *     which get it beside DOMAIN_AMBIGUITY_DIVERGENCE with the name-it text, issues #408 and #471;
 *     ai-stub-resolve-intent.test.ts pins those cases), and an AI-only write
 *     with a typo'd service always carries LOCATION_NOT_GROUNDED because the AI supplies a non-empty
 *     location (eight inputs, none reached the backstop; the server log has no provenance-backstop event).
 *     Reaching it needs an AI result with an empty location or a self-reported grounded one, which cannot be
 *     forced from outside. Its ordinary re-send text is pinned by the unit tests only.
 *   - OPERATION_DIVERGENCE against a concrete deterministic operation (the re-send form): it needs the
 *     deterministic path to classify a verb and the AI to answer a different operation, and the AI's
 *     answer is not controllable (intent-edge-cases-1.test.ts saw it once, as a deleteIntent against a
 *     createIntent classification, and asserts the operation, not the message). Its re-send text is pinned
 *     by the unit tests only.
 *   - VERIFICATION_CONTRADICTED (OpenSpec change hold-on-contradicted-verification, issue #347): it needs the AI
 *     to answer a specification or service type other than the one the deterministic path resolved, and a live
 *     AI's answer is not controllable. It ends with its own third closing sentence, which offers no override
 *     (helpers/gating-warning-text.ts). It is produced with a scripted AI in ai-stub-resolve-intent.test.ts
 *     (eleventh phase), and its text is pinned by the unit tests.
 *
 * One resolution per input and the AI path guard follow intent-resolution-location-gate-messages.test.ts
 * (change harden-location-gate-message-test): resolve() (createMemoizedResolver, helpers/memoized-resolution.ts,
 * shared with that file) memoizes the in-flight promise per intent, the shared result object is read-only, and
 * expectAiPathRan (helpers/ai-path-guard.ts) runs first in every test, including the negative one, so a provider
 * failure is reported as `AI path failed for "<intent>": AI resolution failed (Error during investigation: ...)`,
 * which CI's one-shot rerun recognises. The guard only reports: it never skips a test, never retries and never
 * classifies a failure as transient, and there is no in-test retry. What stays exposed: a semantic miss (the AI
 * returns a different value without AI_PATH_FAILED) has no signature and fails loudly on the exact assertions.
 *
 * Registered in BATCH_INTENT (run-integration-tests.sh), the local batch, and in BATCH_INTENT_A, the shard
 * CI's intent-resolution-a job runs on its own cluster. Both run with `--maxWorkers=1`. setupIntentResolutionKb wipes
 * and re-ingests the shared KB, which is safe only because a batch's files run one at a time on a cluster no
 * other shard uses. KB setup is that once-per-file call, like the other intent-resolution files: the
 * kb-fixture-ensure helper (OpenSpec change speed-up-ai-integration-jobs) replaces a per-test re-ingest in the
 * AI edge files, and this file never had one.
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { expectAiPathRan } from './helpers/ai-path-guard.js';
import { dispatchWithheldResendSentence, dispatchWithheldSentence } from './helpers/gating-warning-text.js';
import { NLP_URL, setupIntentResolutionKb } from './helpers/intent-resolution-shared.js';
import { createMemoizedResolver, warningsWithReason } from './helpers/memoized-resolution.js';

// Copy of DISPATCH_GATING_WARNING_REASONS in src/tools/intent-resolution.ts: the reasons that withhold dispatch
// on their own. Used to show that the warning under test is the only gate in the response.
const GATING_REASONS = new Set([
  'OPERATION_DIVERGENCE',
  'LOCATION_DIVERGENCE',
  'PREFERENCE_DIVERGENCE',
  'TARGETS_DIVERGENCE',
  'CONSTRAINTS_DIVERGENCE',
  'LOCATION_NOT_GROUNDED',
  'DOMAIN_AMBIGUITY_DIVERGENCE',
  'AI_ONLY_UNCORROBORATED',
  'VERIFICATION_CONTRADICTED',
]);

// Frozen inputs (see the header): shared constants so every test on one input hits the memo key.
const OPERATION_INTENT = 'surgical slice in Sydney';
const CONSTRAINTS_INTENT = 'create a low priority load balancer in Sydney DC';
const TARGETS_INTENT = 'create load balancer in Sydney DC with sub-millisecond latency';
const DOMAIN_INTENT = 'create load balancer in Sydney DC using fixed wireless';
const NO_GATING_INTENT = 'spin up LB in Sydney DC';

describe.concurrent('Dispatch-gating warning messages Integration', () => {
  const integrationTest = new IntegrationTest();

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  // One live resolution per distinct input: concurrent tests asking for the same intent get the same
  // in-flight promise. Treat the resolved object as read-only.
  const resolve = createMemoizedResolver(integrationTest, NLP_URL);

  function gatingReasons(result: any): string[] {
    const reasons = (result?.warnings ?? []).map((w: any) => w.reason).filter((r: string) => GATING_REASONS.has(r));
    return [...new Set<string>(reasons)].sort();
  }

  // The warning carries the exact new text (built by the caller from the response's own values),
  // says that dispatch is withheld, ends with the override form (every case in this file is an
  // override-form case; see the header for the two reasons that carry the re-send form instead),
  // names no "regex", no longer ends with the retired "Use override:true to dispatch anyway." and the
  // response is not dispatch-ready.
  function expectGatingWarning(result: any, reason: string, expectedMessage: string): void {
    const matching = warningsWithReason(result, reason);
    expect(matching).toMatchObject([
      { code: 'VALIDATION_WARNING', reason, httpStatus: 200, message: expectedMessage },
    ]);
    expect(matching[0]).toMatchObject({ message: expect.stringMatching(/dispatch is withheld/i) });
    expect(matching[0]).toMatchObject({ message: expect.stringMatching(/if the operation allows an override\.$/) });
    expect(matching[0]).toMatchObject({ message: expect.not.stringMatching(/regex/i) });
    expect(matching[0]).toMatchObject({ message: expect.not.stringMatching(/Use override:true to dispatch anyway/) });
    expect(result).toMatchObject({ resolved: true, dispatch: { ready: false } });
    expect(result.dispatch.confirmationToken).toBeUndefined();
  }

  describe.concurrent('Positive Cases', () => {
    test('OPERATION_DIVERGENCE: names the operation to confirm and states that dispatch is withheld', async () => {
      const result = await resolve(OPERATION_INTENT);
      expectAiPathRan(result, OPERATION_INTENT);

      expectGatingWarning(
        result,
        'OPERATION_DIVERGENCE',
        'AI and deterministic operations differ. AI operation returned as authoritative.' +
          dispatchWithheldSentence('operation')
      );
      // The deterministic path classifies this bare service phrase as `unknown`, so this is the
      // absent-or-`unknown` case, which keeps the override form and must not take the re-send form.
      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')[0]).toMatchObject({
        message: expect.not.stringContaining(dispatchWithheldResendSentence()),
      });
      // The only gate: the warning under test is what withholds dispatch here.
      expect(gatingReasons(result)).toMatchObject(['OPERATION_DIVERGENCE']);
    }, 300000);

    test('CONSTRAINTS_DIVERGENCE: names the constraints to confirm and states that dispatch is withheld', async () => {
      const result = await resolve(CONSTRAINTS_INTENT);
      expectAiPathRan(result, CONSTRAINTS_INTENT);

      expectGatingWarning(
        result,
        'CONSTRAINTS_DIVERGENCE',
        'AI and deterministic resolution disagreed on constraints (priority). AI values returned as authoritative.' +
          dispatchWithheldSentence('constraints')
      );
      expect(gatingReasons(result)).toMatchObject(['CONSTRAINTS_DIVERGENCE']);
    }, 300000);

    test('TARGETS_DIVERGENCE: names the targets to confirm and states that dispatch is withheld', async () => {
      const result = await resolve(TARGETS_INTENT);
      expectAiPathRan(result, TARGETS_INTENT);

      expectGatingWarning(
        result,
        'TARGETS_DIVERGENCE',
        'AI and deterministic resolution disagreed on targets (maxLatencyMs). AI values returned as authoritative.' +
          dispatchWithheldSentence('targets')
      );
      expect(gatingReasons(result)).toMatchObject(['TARGETS_DIVERGENCE']);
    }, 300000);

    test('DOMAIN_AMBIGUITY_DIVERGENCE: names the service to confirm, replaces the old override tail and states that dispatch is withheld', async () => {
      const result = await resolve(DOMAIN_INTENT);
      expectAiPathRan(result, DOMAIN_INTENT);

      // The deterministic path flags the alias overlap and the AI path resolves confidently, so this is the
      // "Deterministic resolution flagged ..." direction. The competing services and the confident service
      // are built from the response's own values.
      const competingServices = (result?.candidates ?? []).map((candidate: any) => candidate.serviceType).join(', ');
      expectGatingWarning(
        result,
        'DOMAIN_AMBIGUITY_DIVERGENCE',
        `Deterministic resolution flagged competing services (${competingServices}), ` +
          `but AI resolved confidently to "${result?.constraints?.serviceType}".` +
          dispatchWithheldSentence('service')
      );
      expect(result).toMatchObject({ ambiguous: true });
      // The unverified location also gates this response (it carries its own, separately asserted, warning).
      expect(gatingReasons(result)).toMatchObject(['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED']);
    }, 300000);
  });

  describe.concurrent('Negative Cases', () => {
    test('a result with no gating warning is dispatch-ready with a confirmation token', async () => {
      const result = await resolve(NO_GATING_INTENT);
      expectAiPathRan(result, NO_GATING_INTENT);

      expect(result).toMatchObject({
        resolved: true,
        constraints: { serviceType: 'load-balancing', locationId: 'AU-NSW-SYD-DC-001' },
        dispatch: { ready: true, confirmationToken: expect.stringMatching(/\S/) },
      });
      expect(gatingReasons(result)).toMatchObject([]);
      // No warning in the response states that dispatch is withheld.
      expect(
        (result.warnings ?? []).filter((w: any) => /dispatch is withheld/i.test(String(w?.message)))
      ).toMatchObject([]);
    }, 300000);
  });
});
