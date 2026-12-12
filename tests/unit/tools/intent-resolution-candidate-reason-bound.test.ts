/**
 * OpenSpec change bound-ai-candidate-reasons-in-resolve-intent (GitHub issue #257), spec `operation-ambiguity-candidates`,
 * requirement "A candidate reason the AI wrote is bounded before a caller or a log sees it".
 *
 * The question: when the AI's answer names an ambiguous operation, does the `reason` text of its `operation.candidates[]`
 * reach a caller or a log unbounded? It reaches four places, not the three the issue names: the response's own
 * `operation.candidates[].reason` (the AI's `operation` object IS the result's `operation`), the service-built
 * `operationCandidates[].reason`, the `guidance` join, and the `Dispatch blocked: ambiguous operation` log line. The audit
 * write carries none of it, and the case with `refinementNeeded: true` shows the first place is reached even when the M4
 * block (which builds the other three) does not run, which is why the bound sits where the AI's JSON is cleaned.
 *
 * How it is tested: handler-level, through the real `handleResolveIntentTool`, with the shared scripted-AI harness
 * (helpers/reasoning-summary-harness.ts, through helpers/operation-candidates-harness.ts, which this file shares with the shape
 * check of issue #265). Each case reads every sink: the three response fields, every call to the logger at
 * all five levels, and every call to the audit write. Each case also proves the AI answer was the one used (the scripted
 * tool loop was called and the response has no AI_PATH_FAILED warning), so "the text is absent" cannot be the result of a
 * failed AI path.
 *
 * The expected numbers are written out (500 characters, 8 candidates, the service's own reason strings), not read from the
 * production constants, so a change to a constant has to change this file too.
 *
 * Negative cases: a long, a credential-shaped and a multi-line reason, more than 8 candidates, reasons that are not text,
 * an unresolved answer and a `refinementNeeded` answer. Positive cases: an honest short AI reason, and the reasons the
 * deterministic classifier writes (both of its ambiguity branches), all byte for byte.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA } from '../../../src/tools/intent-resolution.js';
import { aiResolved, nlpMsAnswering, nlpMsRejecting } from './helpers/reasoning-summary-harness.js';
import { CANDIDATE_INTENT as INTENT, M4_PATHS, aiOperation, expectAiPathRan, runCapturing as run } from './helpers/operation-candidates-harness.js';

const MARKER = '...(truncated)';
const MAX_REASON = 500;
const MAX_CANDIDATES = 8;

/** 5,000 characters; the marker text `LONGCANARY-` shows the cut kept the front of it. */
const LONG = `LONGCANARY-${'x'.repeat(5000)}`;
/** What the cut leaves of LONG: 500 characters in total, marker included. */
const LONG_BOUNDED = `${LONG.slice(0, MAX_REASON - MARKER.length)}${MARKER}`;
/** More `x` than the cut can leave (475), so finding this in a sink means the long text got through. */
const TOO_MANY_X = 'x'.repeat(MAX_REASON - 'LONGCANARY-'.length - MARKER.length + 1);
const CREDENTIAL = 'Authorization: Bearer sk-live-CREDCANARY123 password=hunter2CREDCANARY';

const outputSchema = z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA);

const twoCandidates = (createReason: unknown, submitReason: unknown) => [
  { operation: 'createIntent', confidence: 0.5, reason: createReason },
  { operation: 'submitExistingDraft', confidence: 0.5, reason: submitReason },
];

const reasonsOf = (candidates: Array<{ reason?: unknown }> | undefined) => (candidates ?? []).map((candidate) => candidate.reason);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('an AI-written candidate reason is bounded before a caller or a log sees it', () => {
  describe('a long reason (negative)', () => {
    test.each(M4_PATHS)('is cut to 500 characters in all four places: $name', async ({ kb, answer }) => {
      const result = await run(INTENT, nlpMsAnswering(answer(twoCandidates(LONG, 'a short second reason'))), kb);

      expectAiPathRan(result);
      const { response } = result;
      expect(reasonsOf(response.operation?.candidates)).toEqual([LONG_BOUNDED, 'a short second reason']);
      expect(reasonsOf(response.operationCandidates)).toEqual([LONG_BOUNDED, 'a short second reason']);
      expect(response.guidance).toBe(`Ambiguous operation — please clarify: ${LONG_BOUNDED}; a short second reason`);
      expect(result.logged).toContain(LONG_BOUNDED);
      for (const sink of [JSON.stringify(response), result.logged, result.audited]) expect(sink).not.toContain(TOO_MANY_X);
    });

    test('is cut on a response where the service builds no operationCandidates (refinementNeeded)', async () => {
      const result = await run(
        INTENT,
        nlpMsAnswering({ resolved: false, refinementNeeded: true, guidance: 'Please clarify.', operation: aiOperation('createIntent', twoCandidates(LONG, 'short')) }),
        { emptyPasses: 99 }
      );

      expect(result.response.refinementNeeded).toBe(true);
      expect(result.response.operationCandidates).toBeUndefined();
      expect(reasonsOf(result.response.operation?.candidates)).toEqual([LONG_BOUNDED, 'short']);
      for (const sink of [JSON.stringify(result.response), result.logged]) expect(sink).not.toContain(TOO_MANY_X);
    });
  });

  describe('a credential-shaped reason (negative)', () => {
    test.each(M4_PATHS)('is masked in all four places: $name', async ({ kb, answer }) => {
      const result = await run(INTENT, nlpMsAnswering(answer(twoCandidates('a short reason', CREDENTIAL))), kb);

      expectAiPathRan(result);
      for (const sink of [JSON.stringify(result.response), result.logged, result.audited]) {
        expect(sink).not.toContain('CREDCANARY');
      }
      expect(result.response.operationCandidates?.[1].reason).toContain('***');
      expect(result.response.guidance).toContain('***');
    });

    test('is masked on a response where the service builds no operationCandidates (refinementNeeded)', async () => {
      const result = await run(
        INTENT,
        nlpMsAnswering({ resolved: false, refinementNeeded: true, operation: aiOperation('createIntent', twoCandidates('short', CREDENTIAL)) }),
        { emptyPasses: 99 }
      );

      expect(result.response.refinementNeeded).toBe(true);
      expect(JSON.stringify(result.response)).not.toContain('CREDCANARY');
      expect(result.logged).not.toContain('CREDCANARY');
    });
  });

  describe('the shape of a reason (negative)', () => {
    test('a multi-line reason is one line in every place', async () => {
      const result = await run(INTENT, nlpMsAnswering(aiResolved({ operation: aiOperation('submitExistingDraft', twoCandidates('first line\n\n   second\tline', 'ok')) })));

      expectAiPathRan(result);
      expect(reasonsOf(result.response.operation?.candidates)).toEqual(['first line second line', 'ok']);
      expect(reasonsOf(result.response.operationCandidates)).toEqual(['first line second line', 'ok']);
      expect(result.response.guidance).toBe('Ambiguous operation — please clarify: first line second line; ok');
    });

    test('a reason that is not text, or is blank, is removed and the guidance names the operation', async () => {
      const candidates = [
        { operation: 'createIntent', confidence: 0.5, reason: 12345 },
        { operation: 'submitExistingDraft', confidence: 0.5, reason: { nested: 'x'.repeat(100) } },
        { operation: 'deleteIntent', confidence: 0.5, reason: '   ' },
      ];
      const result = await run(INTENT, nlpMsAnswering(aiResolved({ operation: aiOperation('submitExistingDraft', candidates) })));

      expectAiPathRan(result);
      const { response } = result;
      expect(response.operation?.candidates).toEqual([
        { operation: 'createIntent', confidence: 0.5 },
        { operation: 'submitExistingDraft', confidence: 0.5 },
        { operation: 'deleteIntent', confidence: 0.5 },
      ]);
      expect(response.operationCandidates).toEqual(response.operation?.candidates);
      expect(response.guidance).toBe('Ambiguous operation — please clarify: createIntent; submitExistingDraft; deleteIntent');
      expect(outputSchema.safeParse(response).success, 'the response must satisfy the output schema').toBe(true);
    });
  });

  describe('the number of candidates (negative)', () => {
    test('more than 8 are cut to the first 8, the result stays ambiguous and dispatch stays withheld', async () => {
      const many = Array.from({ length: 30 }, (_, index) => ({ operation: index % 2 === 0 ? 'createIntent' : 'submitExistingDraft', confidence: 0.5, reason: `reason ${index}` }));
      const result = await run(INTENT, nlpMsAnswering(aiResolved({ operation: aiOperation('submitExistingDraft', many) })));

      expectAiPathRan(result);
      const { response } = result;
      expect(reasonsOf(response.operation?.candidates)).toEqual(many.slice(0, MAX_CANDIDATES).map((candidate) => candidate.reason));
      expect(reasonsOf(response.operationCandidates)).toEqual(many.slice(0, MAX_CANDIDATES).map((candidate) => candidate.reason));
      expect(response.guidance).toBe(`Ambiguous operation — please clarify: ${many.slice(0, MAX_CANDIDATES).map((candidate) => candidate.reason).join('; ')}`);
      expect(response.ambiguous).toBe(true);
      expect(response.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
      expect(result.logged).not.toContain('reason 8');
    });
  });

  describe('what is not changed (positive)', () => {
    test.each(M4_PATHS)('an honest short AI reason is returned byte for byte in all four places: $name', async ({ kb, answer }) => {
      const candidates = twoCandidates('could be creating a new service', 'could be submitting the existing draft');
      const result = await run(INTENT, nlpMsAnswering(answer(candidates)), kb);

      expectAiPathRan(result);
      const { response } = result;
      // The candidates, with their operation, confidence and order, exactly as the AI wrote them.
      expect(response.operation?.candidates).toEqual(candidates);
      expect(response.operationCandidates).toEqual(candidates);
      expect(response.guidance).toBe('Ambiguous operation — please clarify: could be creating a new service; could be submitting the existing draft');
      expect(result.logged).toContain('could be submitting the existing draft');
      expect(response.ambiguous).toBe(true);
      expect(response.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
    });

    test('a candidate without a reason is named by its operation in the guidance', async () => {
      const candidates = [
        { operation: 'createIntent', confidence: 0.5 },
        { operation: 'submitExistingDraft', confidence: 0.5 },
      ];
      const result = await run(INTENT, nlpMsAnswering(aiResolved({ operation: aiOperation('submitExistingDraft', candidates) })));

      expectAiPathRan(result);
      expect(result.response.operationCandidates).toEqual(candidates);
      expect(result.response.guidance).toBe('Ambiguous operation — please clarify: createIntent; submitExistingDraft');
    });

    test('a reason of exactly 500 characters is returned whole', async () => {
      const exact = 'e'.repeat(MAX_REASON);
      const result = await run(INTENT, nlpMsAnswering(aiResolved({ operation: aiOperation('submitExistingDraft', twoCandidates(exact, 'ok')) })));

      expect(reasonsOf(result.response.operationCandidates)).toEqual([exact, 'ok']);
      expect(result.response.guidance).toBe(`Ambiguous operation — please clarify: ${exact}; ok`);
    });

    test.each([
      ['a create verb and a delete verb', 'create and delete the surgical slice in Sydney', ['create verb detected', 'delete verb also detected']],
      ['a submit verb and a definite reference', 'submit the surgical slice in Sydney', ['definite reference to a service, no explicit draft', 'could be create-then-acknowledge']],
    ])('the reasons the deterministic classifier writes are returned byte for byte: %s', async (_name, intent, reasons) => {
      const result = await run(intent, nlpMsRejecting());

      const { response } = result;
      expect(response.ambiguous).toBe(true);
      expect(reasonsOf(response.operation?.candidates)).toEqual(reasons);
      expect(reasonsOf(response.operationCandidates)).toEqual(reasons);
      expect(response.guidance).toBe(`Ambiguous operation — please clarify: ${reasons.join('; ')}`);
      expect(result.logged).toContain(reasons[0]);
    });
  });
});
