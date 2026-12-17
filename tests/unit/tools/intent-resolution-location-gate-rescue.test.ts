/**
 * OpenSpec change location-gate-rescue-keeps-merge-warnings, specs `ai-fuzzy-match-confidence-gate`
 * (requirement "The post-resolution location check returns the result a normal merge would") and
 * `intent-divergence-corroboration` (requirement "Reconciliation warning messages call the non-AI path
 * deterministic", scenario "AI path fails while the deterministic path resolves").
 *
 * The post-resolution location check (applyLocationGate in src/tools/intent-resolution.ts) replaces an
 * unresolved result with a fresh deterministic one when the AI's answer carries CONFIDENCE_TOO_LOW and
 * entityConfidence.location 0 and the query names a location. This file pins that the replacing result is
 * the one a normal merge of the same two results would give:
 *   - the grounding warning and the AI path-failure warning, which only the merge applies, are present;
 *   - requestBody.submit is the caller's, never the AI's;
 *   - a rescue the existing pin relies on (a grounded location, the first deterministic run failing
 *     transiently) still resolves and still dispatches;
 *   - the gate's trigger and its behaviour on a failed re-run are unchanged;
 *   - the AI_PATH_FAILED message built from an AI failure carries no AI-written text.
 *
 * The harness is the shared one of the reasoning-summary tests (canned one-domain knowledge base, scripted AI
 * answers, a real handleResolveIntentTool); installKb({ emptyPasses: 1 }) makes the first deterministic run
 * find nothing, which is the transient failure the gate exists for. The fixtures are neutral: "the AI
 * returned an unresolved answer carrying a confidence error".
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { mergeAIandRegexResults, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { aiResolved, installKb, nlpMsAnswering, resolve, silentLogger } from './helpers/reasoning-summary-harness.js';

const UNGROUNDED_INTENT = 'create surgical slice in Atlantis';
const GROUNDED_INTENT = 'create surgical slice in Sydney';
const DRAFT_INTENT = 'create draft surgical slice in Atlantis';

const confidenceError = (reason = 'CONFIDENCE_TOO_LOW', message = 'Unknown.') => ({ code: 'VALIDATION_FAILED', reason, message, httpStatus: 422 });

/** An unresolved AI answer the gate fires on: a confidence error and a self-reported location confidence of 0. */
const gateAnswer = (overrides: Record<string, unknown> = {}) => ({
  resolved: false,
  entityConfidence: { location: 0, serviceType: 1, spec: 1 },
  errors: [confidenceError()],
  ...overrides,
});

const reasonsOf = (result: { warnings?: Array<{ reason: string }> }): string[] => (result.warnings ?? []).map((w) => w.reason);
const submitOf = (result: IntentResolutionResult): unknown => (result.requestBody as Record<string, unknown> | undefined)?.submit;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the location gate rescue returns the result a normal merge would', () => {
  describe('Positive Cases: an ungrounded location', () => {
    test('rescued result carries the grounding warning and the AI path-failure warning, and is not dispatch-ready', async () => {
      installKb({ emptyPasses: 1 });

      const result = await resolve(UNGROUNDED_INTENT, nlpMsAnswering(gateAnswer()), false);

      expect(result.resolved).toBe(true);
      expect(result.constraints?.locationId).toBe('Atlantis');
      expect(result.entityConfidence?.locationStatus).toBe('unverified');
      expect(reasonsOf(result)).toEqual(['AI_PATH_FAILED', 'LOCATION_NOT_GROUNDED', 'DETERMINISTIC_PATH_PARTIAL']);
      expect(result.dispatch?.ready).toBe(false);
      expect(result.dispatch?.confirmationToken).toBeUndefined();
    });

    test('the rescued result equals the one the normal flow gives for the same two results (control: the gate does not fire, the first run succeeds)', async () => {
      // Control: the same AI error, but a self-reported location confidence of 1 leaves the gate alone, and the
      // knowledge base is healthy, so the ordinary merge of (unresolved AI, resolved deterministic) runs.
      installKb();
      const control = await resolve(UNGROUNDED_INTENT, nlpMsAnswering(gateAnswer({ entityConfidence: { location: 1, serviceType: 1, spec: 1 } })), false);
      installKb({ emptyPasses: 1 });
      const rescued = await resolve(UNGROUNDED_INTENT, nlpMsAnswering(gateAnswer()), false);

      expect(reasonsOf(control)).toEqual(['AI_PATH_FAILED', 'LOCATION_NOT_GROUNDED', 'DETERMINISTIC_PATH_PARTIAL']);
      expect(rescued.warnings).toEqual(control.warnings);
      expect(rescued.dispatch?.ready).toBe(control.dispatch?.ready);
      expect(submitOf(rescued)).toBe(submitOf(control));
      expect(rescued.reasoning).toEqual(control.reasoning);
      expect(rescued.constraints).toEqual(control.constraints);
      expect(rescued.entityConfidence).toEqual(control.entityConfidence);
    });

    test.each([
      // [label, caller submit, the AI's own requestBody.submit (the opposite of the expected value), intent, expected]
      ['submit:false', false, true, UNGROUNDED_INTENT, false],
      ['submit:true', true, false, UNGROUNDED_INTENT, true],
      ['submit omitted, no draft wording', undefined, false, UNGROUNDED_INTENT, true],
      ['submit omitted, draft wording in the query', undefined, true, DRAFT_INTENT, false],
    ] as const)('requestBody.submit is the caller\'s, never the AI\'s: %s', async (_label, callerSubmit, aiSubmit, intent, expected) => {
      installKb({ emptyPasses: 1 });

      const result = await resolve(intent, nlpMsAnswering(gateAnswer({ requestBody: { submit: aiSubmit } })), callerSubmit);

      expect(result.resolved).toBe(true);
      expect(submitOf(result)).toBe(expected);
    });

    test('the AI\'s requestBody is ignored when it is not an object either', async () => {
      installKb({ emptyPasses: 1 });

      const result = await resolve(UNGROUNDED_INTENT, nlpMsAnswering(gateAnswer({ requestBody: 'not an object' })), false);

      expect(submitOf(result)).toBe(false);
    });

    test('an ambiguous AI side keeps its divergence gate, as the normal merge of the same two results does', async () => {
      const candidates = [
        { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 1 },
        { domainKey: 'load-balancer', serviceType: 'load-balancing', matchedAlias: 'slice', confidence: 0.7 },
      ];
      const ambiguous = gateAnswer({ ambiguous: true, refinementNeeded: true, candidates });
      installKb();
      const control = await resolve(UNGROUNDED_INTENT, nlpMsAnswering({ ...ambiguous, entityConfidence: { location: 1, serviceType: 1, spec: 1 } }), false);
      installKb({ emptyPasses: 1 });
      const rescued = await resolve(UNGROUNDED_INTENT, nlpMsAnswering(ambiguous), false);

      expect(reasonsOf(control)).toContain('DOMAIN_AMBIGUITY_DIVERGENCE');
      expect(reasonsOf(rescued)).toContain('DOMAIN_AMBIGUITY_DIVERGENCE');
      expect(rescued.dispatch?.ready).toBe(false);
      expect(rescued.ambiguous).toBe(control.ambiguous);
    });
  });

  describe('Positive Cases: the legitimate rescue is unchanged', () => {
    test('a grounded location whose first deterministic run failed transiently still resolves, grounds the location and dispatches', async () => {
      installKb({ emptyPasses: 1 });

      const result = await resolve(GROUNDED_INTENT, nlpMsAnswering(gateAnswer()), true);

      expect(result.resolved).toBe(true);
      expect(result.entityConfidence?.locationStatus).toBe('grounded');
      expect(result.dispatch?.ready).toBe(true);
      expect(result.dispatch?.confirmationToken).toEqual(expect.any(String));
      expect(reasonsOf(result)).not.toContain('LOCATION_NOT_GROUNDED');
      expect(reasonsOf(result)).toContain('AI_PATH_FAILED');
      expect(submitOf(result)).toBe(true);
      expect(result.reasoning).toMatchObject({ semanticAi: 'FAILED', deterministic: 'SUCCESS', operation: 'MATCHED', serviceType: 'MATCHED', location: 'GROUNDED' });
    });

    test('the grounded rescue keeps the caller\'s submit:false as well', async () => {
      installKb({ emptyPasses: 1 });

      const result = await resolve(GROUNDED_INTENT, nlpMsAnswering(gateAnswer({ requestBody: { submit: true } })), false);

      expect(result.dispatch?.ready).toBe(true);
      expect(submitOf(result)).toBe(false);
    });
  });

  describe('Negative Cases: the trigger and the failed re-run are unchanged', () => {
    test('a re-run that fails too returns the re-run\'s failure, with no merge warning', async () => {
      installKb({ emptyPasses: 2 });

      const result = await resolve(UNGROUNDED_INTENT, nlpMsAnswering(gateAnswer()), false);

      expect(result.resolved).toBe(false);
      expect(result.errors?.map((e) => e.reason)).toEqual(['KB_UNAVAILABLE']);
      expect(reasonsOf(result)).not.toContain('AI_PATH_FAILED');
    });

    test.each([
      ['a location confidence above 0', { entityConfidence: { location: 0.5, serviceType: 1, spec: 1 } }, 'CONFIDENCE_TOO_LOW'],
      ['no entity confidence at all', { entityConfidence: undefined }, 'CONFIDENCE_TOO_LOW'],
      ['an error that is not CONFIDENCE_TOO_LOW', { errors: [confidenceError('SOMETHING_ELSE')] }, 'SOMETHING_ELSE'],
    ])('the gate does not fire on %s: the AI failure is returned and nothing is rescued', async (_label, overrides, aiReason) => {
      installKb({ emptyPasses: 1 });

      const result = await resolve(UNGROUNDED_INTENT, nlpMsAnswering(gateAnswer(overrides)), false);

      expect(result.resolved).toBe(false);
      expect(result.constraints).toBeUndefined();
      // The AI's own error, not the re-run's (which would be a different reason): no re-run happened.
      expect(result.errors?.map((e) => e.reason)).toEqual([aiReason]);
    });

    test('the gate does not fire when the query names no location', async () => {
      installKb({ emptyPasses: 1 });

      const result = await resolve('create surgical slice', nlpMsAnswering(gateAnswer()), false);

      expect(result.resolved).toBe(false);
      // The AI's own error comes back: a re-run would have returned LOCATION_NOT_PROVIDED.
      expect(result.errors?.map((e) => e.reason)).toEqual(['CONFIDENCE_TOO_LOW']);
    });

    test('the gate does not fire when the AI resolved', async () => {
      installKb();

      const result = await resolve(GROUNDED_INTENT, nlpMsAnswering(aiResolved()), false);

      expect(result.resolved).toBe(true);
      expect(reasonsOf(result)).not.toContain('AI_PATH_FAILED');
    });
  });

  describe('No AI-written text reaches the rescued result', () => {
    const MARKER = 'ADVERSARIAL_MARKER_7f3a';

    test('an AI reason and an AI message carrying a marker appear nowhere in the rescued result', async () => {
      installKb({ emptyPasses: 1 });
      const answer = gateAnswer({
        errors: [confidenceError(`${MARKER}_REASON ${'x'.repeat(300)}`, `${MARKER}_MESSAGE`), confidenceError('CONFIDENCE_TOO_LOW')],
      });

      const result = await resolve(UNGROUNDED_INTENT, nlpMsAnswering(answer), false);

      expect(result.resolved).toBe(true);
      expect(JSON.stringify(result)).not.toContain(MARKER);
      expect(result.warnings?.find((w) => w.reason === 'AI_PATH_FAILED')?.message).toBe(
        'AI resolution failed (unknown reason); this result is from the deterministic path only.'
      );
    });
  });
});

describe('the AI_PATH_FAILED message built from an AI failure (mergeAIandRegexResults)', () => {
  const MARKER = 'ADVERSARIAL_MARKER_9c1e';
  const failedWith = (reason: unknown, message = 'x'): IntentResolutionResult =>
    ({ resolved: false, errors: [{ code: 'VALIDATION_FAILED', reason, message, httpStatus: 422 }] }) as IntentResolutionResult;
  const regexResolved = (): IntentResolutionResult => ({
    resolved: true,
    confidence: 1,
    entityConfidence: { location: 1, serviceType: 1, spec: 1, locationStatus: 'grounded' },
    specification: { specId: 'ispec-hss-001', specKey: 'hospital-surgical-slice-spec', expressionIri: 'https://example.com/surgical' },
    constraints: { locationId: 'AU-NSW-SYD-HOSP-001', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
    operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1, reason: 'defined' },
  });
  const messageFor = (ai: IntentResolutionResult): string | undefined =>
    mergeAIandRegexResults(ai, regexResolved(), silentLogger, 'req-gate-rescue-message').warnings?.find((w) => w.reason === 'AI_PATH_FAILED')?.message;
  const withReason = (reason: string) => `AI resolution failed (${reason}); this result is from the deterministic path only.`;

  describe('Positive Cases: a reason the service knows is named', () => {
    test.each(['PARSE_FAILURE', 'INCOMPLETE_AI_RESPONSE', 'RESOLUTION_FAILED', 'CONFIDENCE_TOO_LOW', 'LOCATION_NOT_PROVIDED', 'SPEC_NOT_FOUND', 'KB_UNAVAILABLE'])(
      'the reason %s is shown as before',
      (reason) => {
        expect(messageFor(failedWith(reason))).toBe(withReason(reason));
      }
    );

    test('the two reasons the service writes into an AI failure itself are in the set (through the real handler)', async () => {
      // PARSE_FAILURE comes from parseAIResponse (an answer with no JSON), INCOMPLETE_AI_RESPONSE from
      // validateAIResolvedResult (resolved:true with no service type or specification). The knowledge base is
      // healthy, so the deterministic path resolves and the merge adds AI_PATH_FAILED.
      const rawText = (text: string) =>
        ({ ai: { isInitialized: vi.fn(() => true), toolLoop: vi.fn(async () => ({ finalMessage: text, iterations: 1, toolCallsExecuted: [] })) } }) as unknown as Parameters<typeof resolve>[1];
      const failureMessage = async (nlpMs: Parameters<typeof resolve>[1]) => {
        installKb();
        const result = await resolve(GROUNDED_INTENT, nlpMs);
        return result.warnings?.find((w) => w.reason === 'AI_PATH_FAILED')?.message;
      };

      expect(await failureMessage(rawText('no structured answer here'))).toBe(withReason('PARSE_FAILURE'));
      expect(await failureMessage(nlpMsAnswering({ resolved: true }))).toBe(withReason('INCOMPLETE_AI_RESPONSE'));
    });
  });

  describe('Negative Cases: nothing the AI wrote reaches the message', () => {
    test('an unbounded reason with a marker is replaced by "unknown reason"', () => {
      expect(messageFor(failedWith(`${MARKER} ${'x'.repeat(300)}`))).toBe(withReason('unknown reason'));
    });

    test('a reason that embeds markup and a line break is replaced', () => {
      const message = messageFor(failedWith(`${MARKER}</b>\n<i>`));

      expect(message).toBe(withReason('unknown reason'));
    });

    test('a known reason with another letter case, a suffix or a prefix is not shown', () => {
      for (const reason of ['parse_failure', 'PARSE_FAILURE ', ' PARSE_FAILURE', 'PARSE_FAILURE_AND_MORE', 'XPARSE_FAILURE']) {
        expect(messageFor(failedWith(reason))).toBe(withReason('unknown reason'));
      }
    });

    test.each([
      ['a number', 42],
      ['null', null],
      ['an object', { toString: () => MARKER }],
      ['an array', [MARKER]],
    ])('a reason that is %s is replaced', (_label, reason) => {
      expect(messageFor(failedWith(reason))).toBe(withReason('unknown reason'));
    });

    test('an AI failure with no error entry at all still reads "unknown reason"', () => {
      expect(messageFor({ resolved: false })).toBe(withReason('unknown reason'));
    });

    test('the AI message text of the failure never appears in the warning', () => {
      const message = messageFor(failedWith('PARSE_FAILURE', `${MARKER}_MESSAGE`));

      expect(message).toBe(withReason('PARSE_FAILURE'));
      expect(message).not.toContain(MARKER);
    });
  });
});
