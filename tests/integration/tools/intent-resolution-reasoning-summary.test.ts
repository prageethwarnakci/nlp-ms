/**
 * Integration Test: resolveIntent reasoning summary
 * (OpenSpec change show-interpreted-query-and-reasoning-status, task 2.7)
 *
 * Proves that the three optional response fields the change adds reach the public resolution
 * response: `reasoning` (which resolution paths succeeded, computed by the service),
 * `interpretedQuery` (the AI's rewrite of the whole query, kept only as safe display text) and
 * `interpretedQueryVerified` (set by the service from one extra deterministic pass over the
 * rewrite), plus the `guidance` text that is written only for a rewrite. The statuses are asserted
 * with exact values because the service computes them; the AI-written rewrite is asserted by
 * shape, never by wording, and only when the AI chose to produce one.
 * Endpoint: POST /api/v1/nlp/resolutions. RESOLVE ONLY: nothing is dispatched and no override is
 * passed.
 *
 * Inputs are FROZEN fixtures: pass them verbatim (shorthand "lb" and the typo "crat" are
 * deliberate), never normalize or reword them. The AI path is nondeterministic, so an input is in
 * this file only because it returned the same set of warning reasons, the same operation and the
 * same entityConfidence.locationStatus on five consecutive resolve-only runs against the test
 * cluster, with the code that predates this change (the new fields did not exist yet, so the
 * evidence is in the fields that did), 2026-11-29, copilot / gpt-6-luna:
 *   "create lb in sydney"   5/5 [] (no warnings); operation createIntent; entityConfidence.locationStatus
 *                           grounded; dispatch.ready true with a confirmation token; no guidance
 *   "crat lb in melb"       5/5 [AI_SEMANTICALLY_REASONED, LOCATION_DIVERGENCE, LOCATION_NOT_GROUNDED,
 *                           OPERATION_DIVERGENCE]; operation createIntent (confidence 0.9);
 *                           locationStatus unverified; dispatch.ready false, no token, no guidance
 *   "show me all active surgical slices in Sydney"
 *                           5/5 [] (no warnings); operation listIntents, operationClass read;
 *                           dispatch.ready true, no token; no entityConfidence
 * Not frozen: "get surgical slice in Sydney" (the read input of intent-resolution-6) returned
 * AI_PATH_FAILED (INCOMPLETE_AI_RESPONSE) on 5/5 probe runs, so it is a deterministic-only result and
 * cannot show what the AI path does.
 *
 * Added by OpenSpec change warn-partial-deterministic-and-show-original-query (task 1.1), two more
 * additive fields, both set by the service and neither read from the AI:
 *   - `warnings[].reason` DETERMINISTIC_PATH_PARTIAL: non-gating, added when the final result is
 *     resolved, the deterministic path resolved the query, and reasoning.deterministic is FAILED
 *     (operation DIVERGED, service type UNMATCHED or location not GROUNDED). Its message is built from
 *     the three status values only, so it holds no query text and does not say dispatch is withheld.
 *   - `originalQuery`: the intent as received, present exactly when `interpretedQuery` is present.
 * The partial-resolution warning is asserted on the new input "create lb in sydni" (verb and service
 * type match, no knowledge-base alias for the location) and on the existing typo input, and its
 * absence on the typed input and the read input. `originalQuery` is a conditional property on every
 * input, because whether the AI rewrites a query at all is its own choice.
 * NOT YET FROZEN: "create lb in sydni" has no five-run admission evidence. No test cluster could be
 * built when this was written (kind could not publish host port 8443, held by another project's
 * running kind cluster), so its statuses (operation MATCHED, service type MATCHED, location
 * NOT_GROUNDED, dispatch.ready false) come from reading the code and from the evidence above for
 * "spin up LB in Sydni DC" in intent-resolution-location-gate-messages.test.ts, not from a run.
 * The partial warning on "crat lb in melb" is inferred the same way: the service adds
 * DETERMINISTIC_PATH_FAILED only when the AI path resolved and the deterministic path did not
 * (intent-resolution.ts, the "only AI succeeded" merge branch). The five runs above show the AI path
 * resolved it (reasoning.semanticAi SUCCESS) and no DETERMINISTIC_PATH_FAILED, so the deterministic
 * path resolved it. Replace this paragraph with the measured counts once the input has been run five
 * times resolve-only.
 * Not constructible here: a result that carries DETERMINISTIC_PATH_FAILED beside a partial
 * deterministic reading. That warning exists only when the deterministic path resolved nothing, and no
 * input is known to do that reliably against the test knowledge base ("provision broadband in Sydney"
 * did until the knowledge base gained the alias). The two reasons being mutually exclusive is asserted
 * from the other side: the inputs that carry the new warning carry no DETERMINISTIC_PATH_FAILED, and
 * the no-duplicate and unresolved-deterministic cases are covered at unit level only (tasks.md 1.2).
 *
 * Why test 3 also asserts reasoning.semanticAi: the rewrite rules are conditional on the AI's own
 * choice to rewrite, so on code without this change the conditional part alone passes vacuously
 * (no rewrite, no verified flag). The spec says a rewrite is omitted when the AI path did not run
 * or failed, so the test states that precondition with a field the service computes. Without it
 * the test could not fail before the feature exists. Whether a rewrite was present, and whether it
 * was verified, on live data is printed by test 3 (a console line of booleans and status words
 * only, never the query or the rewrite) for the PR description; the test does not require either.
 *
 * Not constructible here, covered at unit level only (tasks.md 2.1 to 2.4): the SKIPPED and
 * FAILED values of reasoning.semanticAi (the test cluster always has a configured AI provider and
 * the resolution endpoint has no per-request switch to skip or fail the AI path), the unsafe-
 * rewrite omissions, the rewrite that differs only in case or spacing, a verification pass that
 * throws, and the guidance variants for a query that is not safe display text. Every test calls
 * expectAiPathRan first, so none of them can pass on a deterministic-only fallback result.
 *
 * One resolution per input: createMemoizedResolver (helpers/memoized-resolution.ts) memoizes the
 * in-flight promise per intent inside the describe, so the tests on one input await the same live
 * call and cannot disagree with each other. The shared result object is read-only.
 *
 * No skip and no in-test retry: a skipped test is neither a failure nor a rerun trigger. The
 * server already retries the AI call (src/core/tool-loop-retry.ts) and CI adds one rerun on a
 * known provider-transient failure (see helpers/ai-path-guard.ts).
 *
 * Registered in BATCH_INTENT (run-integration-tests.sh), the local batch, and in
 * BATCH_INTENT_B, the shard CI's intent-resolution-b job runs on its own cluster. Both run with
 * `--maxWorkers=1`. setupIntentResolutionKb wipes and re-ingests the shared KB, which is safe
 * only because a batch's files run one at a time on a cluster no other shard uses.
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { expectAiPathRan } from './helpers/ai-path-guard.js';
import { NLP_URL, setupIntentResolutionKb } from './helpers/intent-resolution-shared.js';
import { createMemoizedResolver, warningsWithReason, type ResolutionResult } from './helpers/memoized-resolution.js';

// Frozen inputs (see the header): shared constants so tests on one input hit the memo key.
const TYPED_INTENT = 'create lb in sydney';
const TYPO_INTENT = 'crat lb in melb';
const READ_INTENT = 'show me all active surgical slices in Sydney';
// Misspelled location with a correct verb and service type (OpenSpec change
// warn-partial-deterministic-and-show-original-query): the deterministic path resolves the operation
// and the service type but has no alias for the location.
const PARTIAL_INTENT = 'create lb in sydni';

// The non-gating warning the change adds when the deterministic path resolved only part of the query,
// and the one it must never appear beside (nothing resolved versus only part resolved).
const PARTIAL_REASON = 'DETERMINISTIC_PATH_PARTIAL';
const FAILED_REASON = 'DETERMINISTIC_PATH_FAILED';

// Safe display text as the spec defines it: a non-empty single line of at most 200 characters
// made only of letters, digits, spaces and `. , % ' ’ - / ( ) & + : _ #` (so no double quotation
// mark, which is what lets guidance quote it without escaping).
const SAFE_DISPLAY_TEXT = /^(?=.*\S)[\p{L}\p{N} .,%'’\-/()&+:_#]{1,200}$/u;

// The two guidance sentences the spec fixes word for word. They are identical for every query and
// every rewrite: no text from the received query or from the AI is ever in them.
const VERIFIED_GUIDANCE =
  'Your query was semantically reasoned to the reading in interpretedQuery, which also resolves ' +
  'deterministically. Proceed with it (dispatch with override:true), or re-send the query.';

const UNVERIFIED_GUIDANCE =
  'Your query was semantically reasoned to a different reading, but that reading could not be ' +
  'verified deterministically. Please re-send the query.';

// `originalQuery` is set by the service beside the rewrite (spec: resolution-reasoning-summary): it is
// the intent as received, character for character (the text `requestBody.humanExpression` carries),
// present exactly when `interpretedQuery` is present and absent otherwise. The AI's wording is never
// asserted: whether it rewrote the query at all is its own choice, so this is a conditional property.
function expectOriginalQueryPairing(result: ResolutionResult, intent: string): void {
  if (result.interpretedQuery === undefined) {
    expect(result.originalQuery).toBeUndefined();
    return;
  }
  expect(result).toMatchObject({ originalQuery: intent, requestBody: { humanExpression: intent } });
}

describe.concurrent('Resolution reasoning summary Integration', () => {
  const integrationTest = new IntegrationTest();

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  // One live resolution per distinct input: concurrent tests asking for the same intent get the
  // same in-flight promise. Treat the resolved object as read-only.
  const resolve = createMemoizedResolver(integrationTest, NLP_URL);

  describe.concurrent('Positive Cases', () => {
    test('correctly typed query: both paths succeed, location grounded, dispatch-ready, no guidance', async () => {
      const result = await resolve(TYPED_INTENT);
      expectAiPathRan(result, TYPED_INTENT);

      expect(result).toMatchObject({
        resolved: true,
        reasoning: {
          semanticAi: 'SUCCESS',
          deterministic: 'SUCCESS',
          operation: 'MATCHED',
          serviceType: 'MATCHED',
          location: 'GROUNDED',
        },
        dispatch: { ready: true, confirmationToken: expect.stringMatching(/\S/) },
      });
      // The AI may expand "lb", so a rewrite is optional; when present it is flagged by the service.
      if (result.interpretedQuery !== undefined) {
        expect(result).toMatchObject({ interpretedQueryVerified: expect.any(Boolean) });
      }
      // Guidance is written only when dispatch is withheld, never for a dispatch-ready result.
      expect(result.guidance).toBeUndefined();
      // The deterministic path fully resolved it (reasoning.deterministic SUCCESS), so it is not
      // named as partial; and if the AI did expand "lb", the original query rides beside the rewrite.
      expect(warningsWithReason(result, PARTIAL_REASON)).toHaveLength(0);
      expectOriginalQueryPairing(result, TYPED_INTENT);
    }, 300000);

    test('misspelled location: the deterministic path only partly resolved, so a non-gating DETERMINISTIC_PATH_PARTIAL warning names the three statuses', async () => {
      const result = await resolve(PARTIAL_INTENT);
      expectAiPathRan(result, PARTIAL_INTENT);

      // Service-computed statuses: the verb and the service type match the deterministic reading, the
      // location phrase has no knowledge-base alias. The gate that withholds dispatch is the existing
      // LOCATION_NOT_GROUNDED one, so dispatch.ready is false with or without the new warning.
      // reasoning.semanticAi is not asserted: the warning depends only on the deterministic path
      // (the spec adds it whatever the AI path did), and the AI's outcome for a misspelled location
      // is its own.
      expect(result).toMatchObject({
        resolved: true,
        reasoning: {
          deterministic: 'FAILED',
          operation: 'MATCHED',
          serviceType: 'MATCHED',
          location: 'NOT_GROUNDED',
        },
        dispatch: { ready: false },
        requestBody: { humanExpression: PARTIAL_INTENT },
      });
      expect(result.dispatch.confirmationToken).toBeUndefined();
      expect(result).toMatchObject({
        warnings: expect.arrayContaining([expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' })]),
      });

      // Exactly one warning of the new reason (an array in toMatchObject must match in length).
      const partial = warningsWithReason(result, PARTIAL_REASON);
      expect(partial).toMatchObject([{ code: 'VALIDATION_WARNING', reason: PARTIAL_REASON, httpStatus: 200 }]);
      // The message gives the three statuses and says the deterministic path did not confirm the
      // result on its own; it is built from enum values only, so none of the query is in it, and it
      // does not claim that dispatch is withheld (the gating warnings say that, this one does not).
      expect(partial[0]).toMatchObject({ message: expect.stringMatching(/partly|partial/i) });
      expect(partial[0]).toMatchObject({ message: expect.stringMatching(/operation\W+MATCHED/) });
      expect(partial[0]).toMatchObject({ message: expect.stringMatching(/service ?type\W+MATCHED/i) });
      expect(partial[0]).toMatchObject({ message: expect.stringMatching(/location\W+NOT_GROUNDED/) });
      expect(partial[0]).toMatchObject({ message: expect.stringMatching(/did not confirm/i) });
      expect(partial[0]).toMatchObject({ message: expect.not.stringMatching(/sydni/i) });
      expect(partial[0]).toMatchObject({ message: expect.not.stringMatching(/withheld/i) });
      // Nothing resolved (DETERMINISTIC_PATH_FAILED) and only part resolved never appear together.
      expect(warningsWithReason(result, FAILED_REASON)).toHaveLength(0);
      expectOriginalQueryPairing(result, PARTIAL_INTENT);
    }, 300000);

    test('misspelled verb: only the AI path succeeds, the deterministic path diverges, dispatch is withheld', async () => {
      const result = await resolve(TYPO_INTENT);
      expectAiPathRan(result, TYPO_INTENT);

      expect(result).toMatchObject({
        resolved: true,
        reasoning: {
          semanticAi: 'SUCCESS',
          deterministic: 'FAILED',
          operation: 'DIVERGED',
          serviceType: 'MATCHED',
          location: 'NOT_GROUNDED',
        },
        dispatch: { ready: false },
      });
      expect(result.dispatch.confirmationToken).toBeUndefined();
      // The new fields change nothing that is gated today: the existing warnings are still there.
      expect(result).toMatchObject({
        warnings: expect.arrayContaining([
          expect.objectContaining({ reason: 'OPERATION_DIVERGENCE' }),
          expect.objectContaining({ reason: 'LOCATION_NOT_GROUNDED' }),
        ]),
      });
      // A diverged operation is also a partial deterministic resolution (the deterministic path
      // resolved the query, so DETERMINISTIC_PATH_FAILED is absent): the new warning is added beside
      // the existing ones, which are all still there (asserted above).
      expect(result).toMatchObject({
        warnings: expect.arrayContaining([expect.objectContaining({ reason: PARTIAL_REASON })]),
      });
      expect(warningsWithReason(result, PARTIAL_REASON)).toHaveLength(1);
      expect(warningsWithReason(result, FAILED_REASON)).toHaveLength(0);
    }, 300000);

    test('misspelled verb: a rewrite, when the AI gives one, is safe display text with a service-set verified flag and matching guidance', async () => {
      const result = await resolve(TYPO_INTENT);
      expectAiPathRan(result, TYPO_INTENT);

      // Precondition from the spec: a rewrite exists only when the AI path ran and succeeded.
      expect(result).toMatchObject({
        reasoning: { semanticAi: 'SUCCESS' },
        dispatch: { ready: false },
        requestBody: { humanExpression: TYPO_INTENT },
      });
      expect(result.dispatch.confirmationToken).toBeUndefined();

      const rewrite: string | undefined = result.interpretedQuery;
      // Booleans and status words only: no query text, no rewrite text and no `originalQuery` value
      // reaches a test log (spec: resolution-reasoning-summary).
      console.log(
        `[INFO] rewrite present: ${rewrite !== undefined}, ` +
          `interpretedQueryVerified: ${String(result.interpretedQueryVerified)}, ` +
          `originalQuery present: ${result.originalQuery !== undefined}`
      );
      // The query as received rides beside the rewrite, and is absent when there is no rewrite.
      expectOriginalQueryPairing(result, TYPO_INTENT);
      if (rewrite === undefined) {
        // No rewrite, so nothing was verified.
        expect(result.interpretedQueryVerified).toBeUndefined();
        return;
      }

      expect(rewrite).toMatch(SAFE_DISPLAY_TEXT);
      expect(result).toMatchObject({ interpretedQueryVerified: expect.any(Boolean) });
      // Verified or not, the dispatch gate is unchanged, so guidance is written for the typo input.
      expect(result.guidance).toBe(result.interpretedQueryVerified ? VERIFIED_GUIDANCE : UNVERIFIED_GUIDANCE);
      // Verified or not, the sentence is fixed text: it carries nothing from the AI's rewrite and
      // nothing from the query as received.
      expect(result.guidance).not.toContain(rewrite);
      expect(result.guidance).not.toContain(TYPO_INTENT);
      if (!result.interpretedQueryVerified) {
        // The unverified text does not offer an override.
        expect(result.guidance).not.toContain('override:true');
      }
    }, 300000);
  });

  describe.concurrent('Negative Cases', () => {
    test('read operation: classified as read and carries no reasoning block', async () => {
      const result = await resolve(READ_INTENT);
      expectAiPathRan(result, READ_INTENT);

      expect(result).toMatchObject({ operation: { operation: 'listIntents', operationClass: 'read' } });
      expect(result.reasoning).toBeUndefined();
      // No reasoning block means nothing to call partial: the new warning is absent for a read.
      expect(warningsWithReason(result, PARTIAL_REASON)).toHaveLength(0);
      expectOriginalQueryPairing(result, READ_INTENT);
    }, 300000);
  });
});
