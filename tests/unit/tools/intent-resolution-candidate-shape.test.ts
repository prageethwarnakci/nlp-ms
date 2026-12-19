/**
 * OpenSpec change validate-ai-operation-candidates-in-resolve-intent (GitHub issue #265), spec
 * `operation-ambiguity-candidates`, requirement "The shape of each operation candidate the AI wrote is checked before a
 * caller or a log sees it".
 *
 * The question: an entry of the AI's `operation.candidates[]` was checked for nothing but its `reason` (#259). On the
 * unmodified code, through the real handler, each of the issue's three impact items reproduced (design.md has the table):
 * (a) a candidate with no reason and a long or credential-shaped `operation` put that text into `guidance` and the
 * `Dispatch blocked: ambiguous operation` log line through `reason ?? operation`; (b) a missing or non-number `confidence`, or
 * a non-string `operation`, made the response fail RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA (an MCP protocol error); (c) a string
 * `candidates`, or a `null` entry, made the M4 block throw, and the handler returned an INTERNAL_ERROR instead of the
 * resolution. One more, not in the issue: (d) an extra key on an entry reached the response and the log.
 *
 * How it is tested: handler-level, through the real `handleResolveIntentTool`, with the shared scripted-AI harness
 * (helpers/reasoning-summary-harness.ts, through helpers/operation-candidates-harness.ts). Each case reads every sink (the
 * response, every logger call at all five levels, every audit write), parses the response with the tool's output schema the
 * way the MCP SDK does, and proves the AI answer was the one used, so "the entry is gone" cannot be a failed AI path.
 *
 * The stand-in entry, its guidance and the cap of 8 are written out here, not read from the production code, so a change to
 * them has to change this file too.
 *
 * Negative cases: (a) to (d) above, a `refinementNeeded` answer, a list whose every entry is removed (it must keep its hold,
 * including dispatchIntent's refusal of override:true), and invalid entries in front of eight valid ones. Positive cases: a
 * list in the prompt's own shape on every path, and the prompt's own `candidates: null`, both unchanged with nothing logged.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import { aiResolved, nlpMsAnswering, silentLogger } from './helpers/reasoning-summary-harness.js';
import {
  CANDIDATE_INTENT,
  M4_PATHS,
  aiOperation,
  callsOf,
  expectAiPathRan,
  expectInNoSink,
  expectSchemaValid,
  runCapturing,
  type CandidateRun,
} from './helpers/operation-candidates-harness.js';

/** 5,000 characters of AI text where an operation name belongs. */
const LONG_OPERATION = `OPCANARY-${'y'.repeat(5000)}`;
const CREDENTIAL_OPERATION = 'Authorization: Bearer sk-live-CREDCANARY123 password=hunter2CREDCANARY';
/** Strings no sink may hold once the check ran. */
const CANARIES = ['OPCANARY', 'CREDCANARY'];

const STAND_IN = { operation: 'unknown', confidence: 0, reason: 'competing operation not recognised' };
const AMBIGUOUS = 'Ambiguous operation — please clarify: ';
const CHECK_LOG = 'AI operation candidates bounded';

/** A valid entry, kept by the check, next to the invalid one each case is about. */
const KEPT = { operation: 'deleteIntent', confidence: 0.4 };

const expectNoCanaryAnywhere = (run: CandidateRun): void => expectInNoSink(run, CANARIES);

function expectNoInternalError(run: CandidateRun): void {
  expect((run.response.errors ?? []).map((error) => error.reason)).not.toContain('UNEXPECTED_ERROR');
  expect(run.logged).not.toContain('Intent resolution failed');
}

/** The fields of the check's count-only log line, or undefined when it was not written. */
function checkLogOf(): Record<string, unknown> | undefined {
  const call = callsOf(silentLogger.info).find((args) => args[0] === CHECK_LOG);
  return call?.[1] as Record<string, unknown> | undefined;
}

const run = (answer: Record<string, unknown>, kb: { emptyPasses?: number } = {}) => runCapturing(CANDIDATE_INTENT, nlpMsAnswering(answer), kb);
/** The path every single-path case uses: both resolved, the AI names submitExistingDraft, so its operation is kept. */
const [BOTH_RESOLVED] = M4_PATHS;

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the shape of an AI-written operation candidate is checked before a caller or a log sees it', () => {
  describe('(a) an operation name that is AI text (negative)', () => {
    test.each(M4_PATHS)('a long and a credential-shaped operation with no reason are removed from every sink: $name', async ({ kb, answer }) => {
      const candidates = [
        { operation: LONG_OPERATION, confidence: 0.5 },
        { operation: 'createIntent', confidence: 0.5 },
        { operation: CREDENTIAL_OPERATION, confidence: 0.5 },
      ];
      const result = await run(answer(candidates), kb);

      expectAiPathRan(result);
      const { response } = result;
      expect(response.operation?.candidates).toEqual([{ operation: 'createIntent', confidence: 0.5 }]);
      expect(response.operationCandidates).toEqual([{ operation: 'createIntent', confidence: 0.5 }]);
      expect(response.guidance).toBe(`${AMBIGUOUS}createIntent`);
      expect(response.ambiguous).toBe(true);
      expect(response.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
      expectNoCanaryAnywhere(result);
      expectSchemaValid(response);
      expect(checkLogOf()).toMatchObject({ requestId: 'req-reasoning-summary', entriesInvalid: 2, entriesTrimmed: 0, notAList: false, standIn: false });
    });

    test('an operation that is not in the catalogue is removed even when it is short', async () => {
      const result = await run(BOTH_RESOLVED.answer([{ operation: 'launchMissiles', confidence: 0.5 }, KEPT]), BOTH_RESOLVED.kb);

      expectAiPathRan(result);
      expect(result.response.operation?.candidates).toEqual([KEPT]);
      expect(result.response.guidance).toBe(`${AMBIGUOUS}deleteIntent`);
      expect(result.logged).not.toContain('launchMissiles');
    });
  });

  describe('(b) a candidate of the wrong shape (negative)', () => {
    test.each([
      ['confidence missing', { operation: 'createIntent' }],
      ['confidence a string', { operation: 'createIntent', confidence: '0.9' }],
      ['confidence null', { operation: 'createIntent', confidence: null }],
      ['operation a number', { operation: 42, confidence: 0.5 }],
      ['operation an object', { operation: { x: CREDENTIAL_OPERATION }, confidence: 0.5 }],
      ['operation null', { operation: null, confidence: 0.5 }],
      ['operation missing', { confidence: 0.5 }],
      ['the entry a string', 'createIntent'],
      ['the entry an array', ['createIntent', 0.5]],
      // Issue #327 (OpenSpec trim-ai-answer-to-contract D3): a number outside 0 to 1 is removed, never clamped.
      ['confidence above 1', { operation: 'createIntent', confidence: 1.5 }],
      ['confidence below 0', { operation: 'createIntent', confidence: -0.2 }],
    ])('%s: the entry is removed and the response satisfies the output schema', async (_name, bad) => {
      const result = await run(BOTH_RESOLVED.answer([bad, KEPT]), BOTH_RESOLVED.kb);

      expectAiPathRan(result);
      const { response } = result;
      expectSchemaValid(response);
      expect(response.operation?.candidates).toEqual([KEPT]);
      expect(response.operationCandidates).toEqual([KEPT]);
      expect(response.guidance).toBe(`${AMBIGUOUS}deleteIntent`);
      expectNoCanaryAnywhere(result);
      expect(checkLogOf()).toMatchObject({ entriesInvalid: 1, standIn: false });
    });

    test('the response satisfies the output schema where the service builds no operationCandidates (refinementNeeded)', async () => {
      const result = await run(
        { resolved: false, refinementNeeded: true, guidance: 'Please clarify.', operation: aiOperation('createIntent', [{ operation: 'createIntent' }, KEPT]) },
        { emptyPasses: 99 }
      );

      expect(result.response.refinementNeeded).toBe(true);
      expect(result.response.operationCandidates).toBeUndefined();
      expect(result.response.operation?.candidates).toEqual([KEPT]);
      expectSchemaValid(result.response);
    });
  });

  describe('(c) a candidates value that is not a list, or entries that are not objects (negative)', () => {
    const notALists = [
      ['a string', 'createIntent or submitExistingDraft'],
      ['an object with a numeric length', { length: 2, 0: { operation: 'createIntent', confidence: 0.5 } }],
      ['an object', { first: 'createIntent', second: 'submitExistingDraft' }],
      ['a number', 42],
    ] as const;
    const rows = M4_PATHS.flatMap((path) => notALists.map(([kind, value]) => ({ kind, value, path })));

    test.each(rows)('$kind is absent, with no internal error: $path.name', async ({ value, path }) => {
      const result = await run(path.answer(value), path.kb);

      expectAiPathRan(result);
      expectNoInternalError(result);
      const { response } = result;
      expect(response.resolved).toBe(path.name !== 'neither resolved');
      expect(response.operation).toBeDefined();
      expect(response.operation).not.toHaveProperty('candidates');
      expect(response.operationCandidates).toBeUndefined();
      expect(response.ambiguous).toBeFalsy();
      expect(response.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
      expectSchemaValid(response);
      expect(checkLogOf()).toMatchObject({ notAList: true });
    });

    test('a null, a number and a string entry are removed, with no internal error', async () => {
      const result = await run(BOTH_RESOLVED.answer([null, 7, 'createIntent', KEPT]), BOTH_RESOLVED.kb);

      expectAiPathRan(result);
      expectNoInternalError(result);
      expect(result.response.operation?.candidates).toEqual([KEPT]);
      expect(result.response.guidance).toBe(`${AMBIGUOUS}deleteIntent`);
      expectSchemaValid(result.response);
    });
  });

  describe('(d) a key other than operation, confidence and reason (negative)', () => {
    test('is removed from the response and the log, and the entry is otherwise kept', async () => {
      const result = await run(
        BOTH_RESOLVED.answer([{ operation: 'createIntent', confidence: 0.5, reason: 'could be a new service', note: CREDENTIAL_OPERATION }, KEPT]),
        BOTH_RESOLVED.kb
      );

      expectAiPathRan(result);
      expect(result.response.operation?.candidates).toEqual([{ operation: 'createIntent', confidence: 0.5, reason: 'could be a new service' }, KEPT]);
      expectNoCanaryAnywhere(result);
      expect(checkLogOf()).toMatchObject({ entriesInvalid: 0, entriesTrimmed: 1 });
    });
  });

  describe('a list whose every entry is removed keeps its hold (negative)', () => {
    test.each(M4_PATHS)('one service-written entry takes its place, and override:true is still refused: $name', async ({ kb, answer }) => {
      // Issue #327: an out-of-range confidence is one of the removed entries (1.5 and -0.2 used to be kept).
      const result = await run(answer([{ operation: 'launchMissiles', confidence: 0.5 }, { operation: 42 }, null, { operation: 'createIntent', confidence: 1.5 }, { operation: 'deleteIntent', confidence: -0.2 }]), kb);

      expectAiPathRan(result);
      expectNoInternalError(result);
      const { response } = result;
      expect(response.operation?.candidates).toEqual([STAND_IN]);
      expect(response.operationCandidates).toEqual([STAND_IN]);
      expect(response.guidance).toBe(`${AMBIGUOUS}competing operation not recognised`);
      expect(response.ambiguous).toBe(true);
      expect(response.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
      expectSchemaValid(response);
      expect(checkLogOf()).toMatchObject({ entriesInvalid: 5, standIn: true });

      // The list is what dispatchIntent reads to refuse an override: it must still be refused.
      const dispatched = await handleDispatchIntentTool(null, silentLogger, { resolveResult: response, override: true, dryRun: true });
      expect(dispatched).toMatchObject({ status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
      expect(dispatched.error?.message).toContain('ambiguous operation');
    });
  });

  describe('the check runs before the cap of 8 (negative)', () => {
    test('invalid entries in front of eight valid ones do not push any valid one out', async () => {
      const invalid = Array.from({ length: 10 }, () => ({ operation: 'launchMissiles', confidence: 0.5 }));
      const valid = Array.from({ length: 8 }, (_, index) => ({ operation: index % 2 === 0 ? 'createIntent' : 'deleteIntent', confidence: 0.5, reason: `valid ${index}` }));
      const result = await run(BOTH_RESOLVED.answer([...invalid, ...valid]), BOTH_RESOLVED.kb);

      expectAiPathRan(result);
      expect(result.response.operation?.candidates).toEqual(valid);
      expect(checkLogOf()).toMatchObject({ entriesInvalid: 10, entriesDropped: 0 });
    });
  });

  describe('what is not changed (positive)', () => {
    test.each(M4_PATHS)('a list in the prompt\'s own shape is returned exactly as written, and nothing is logged about it: $name', async ({ kb, answer }) => {
      // prompts/intent-resolution.md, "Ambiguity Handling".
      const candidates = [
        { operation: 'submitExistingDraft', confidence: 0.5 },
        { operation: 'createIntent', confidence: 0.5 },
      ];
      const result = await run(answer(candidates), kb);

      expectAiPathRan(result);
      const { response } = result;
      expect(response.operation?.candidates).toEqual(candidates);
      expect(response.operationCandidates).toEqual(candidates);
      expect(response.guidance).toBe(`${AMBIGUOUS}submitExistingDraft; createIntent`);
      expect(response.ambiguous).toBe(true);
      expect(response.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
      expectSchemaValid(response);
      expect(checkLogOf()).toBeUndefined();
    });

    test('the prompt\'s own "candidates": null is left as it is, and nothing is logged about it', async () => {
      const result = await run(aiResolved({ operation: aiOperation('createIntent', null) }), { emptyPasses: 99 });

      expectAiPathRan(result);
      expect(result.response.operation).not.toHaveProperty('candidates');
      expect(result.response.ambiguous).toBeFalsy();
      expectSchemaValid(result.response);
      expect(checkLogOf()).toBeUndefined();
    });
  });
});
