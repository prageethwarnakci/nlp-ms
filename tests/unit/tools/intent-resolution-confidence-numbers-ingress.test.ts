/**
 * GitHub issue #313 (OpenSpec change check-ai-confidence-numbers-at-ingress): the AI's own confidence numbers (the top-level
 * `confidence` and the three `entityConfidence` numbers) are checked once, in validateAIResolvedResult, before any path reads
 * them; and the AI's domain `candidates` list is capped at 8.
 *
 * Before, nothing checked these numbers. On a path that returns the AI's object, a missing entity number, a string, `1e999`
 * (JSON for Infinity) or a non-object `entityConfidence` made the response fail RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA (on the agree
 * path, and on a read, beside dispatch.ready: true), a string `entityConfidence` made the agree path throw, and -0.2 or 1.5
 * was returned as written. A domain list of 50 entries was returned whole.
 *
 * Every case runs through the real handler from the AI's raw text (the shared answer paths, ai-answer-paths.ts). `NaN` is not
 * JSON (the AI cannot write it), so it is given to validateAIResolvedResult directly.
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { validateAIResolvedResult, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { nlpMsAnsweringText, silentLogger, SYDNEY_ID } from './helpers/reasoning-summary-harness.js';
import { expectInNoSink, expectSchemaValid, runCapturing } from './helpers/operation-candidates-harness.js';
import {
  AMBIGUITY_MERGES, ONE_SERVICE_INTENT, OTHER_PATHS, OVERFLOW, comparable, infoCalls, resolveAnswer, type AnswerFields, type AnswerPath,
} from './helpers/ai-answer-paths.js';
import { decisionOf } from './helpers/dispatch-decision.js';

const [AGREE, AI_ONLY, BOTH_FAILED] = OTHER_PATHS;
const [HARD_BLOCK, DIVERGENCE_AI_RESOLVED, DIVERGENCE_AI_FLAGGED] = AMBIGUITY_MERGES;
const ALL_PATHS = [...OTHER_PATHS, ...AMBIGUITY_MERGES];
/** The paths on which the deterministic path did not resolve, so there is no deterministic number for an AI entity. */
const NO_DETERMINISTIC_NUMBER = [AI_ONLY, BOTH_FAILED, HARD_BLOCK, DIVERGENCE_AI_RESOLVED, DIVERGENCE_AI_FLAGGED];
/** The paths that resolve on the AI's answer, where the service recomputes `confidence` from the entity numbers. */
const AI_RESOLVED_PATHS = [AGREE, AI_ONLY, DIVERGENCE_AI_RESOLVED];

const ENTITY_FIELDS = ['location', 'serviceType', 'spec'] as const;
type EntityField = typeof ENTITY_FIELDS[number];

/** The AI's own honest numbers on every path. serviceType is below the deterministic 1, so a rewrite of it would show. */
const HONEST_ENTITY = { location: 1, serviceType: 0.5, spec: 1 };
const HONEST: AnswerFields = { confidence: 0.5, entityConfidence: HONEST_ENTITY };
/** The deterministic path's own numbers for the harness's knowledge base (Sydney grounded, exact alias, exact spec). */
const DETERMINISTIC_NUMBER = 1;

/** Each broken number, as the AI's raw JSON writes it (`undefined`: the key is left out). */
const BROKEN_NUMBERS: Array<[string, unknown]> = [
  ['1e999', OVERFLOW],
  ['-0.2', -0.2],
  ['1.5', 1.5],
  ['a string', 'high'],
];
const BROKEN_CONFIDENCE: Array<[string, unknown]> = [...BROKEN_NUMBERS, ['null', null]];
const BROKEN_ENTITY_NUMBERS: Array<[string, unknown]> = [...BROKEN_NUMBERS, ['missing', undefined], ['null', null]];
const NON_OBJECT_ENTITY: Array<[string, unknown]> = [['a string', 'high'], ['a number', 7], ['a boolean', true], ['an array', [1, 1, 1]], ['null', null]];

/** A complete domain candidate the knowledge base does not hold, so no deterministic number ever replaces its 0.5. */
const entry = (index: number) => ({ domainKey: `domain-${index}`, serviceType: `service-${index}`, matchedAlias: `alias ${index}`, confidence: 0.5 });
const entries = (count: number) => Array.from({ length: count }, (_, index) => entry(index));

const withEntityField = (field: EntityField, value: unknown, base: AnswerFields = HONEST): AnswerFields => ({
  ...base,
  entityConfidence: { ...(base.entityConfidence as Record<string, unknown>), [field]: value },
});

/**
 * comparable() of the result's dispatch decision. Since issue #237 Phase 2 every gated result carries a verdict signed with its
 * issue time, so two resolves are compared through decisionOf: everything the verdict signed but that time must still agree.
 */
const comparableDecision = (result: IntentResolutionResult): unknown => comparable(decisionOf(result));
const numbersLogCalls = (): unknown[][] => infoCalls('AI confidence numbers checked');
const ingressLogCalls = (): unknown[][] => infoCalls('AI domain candidates checked');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the AI\'s top-level confidence is checked once, on every path (issue #313, design D3)', () => {
  describe('Negative Cases: a broken value is answered as no value', () => {
    const cases = ALL_PATHS.flatMap((path) => BROKEN_CONFIDENCE.map(([label, value]) => [path.name, label, path, value] as const));
    test.each(cases)('%s, %s: the response passes the output schema and equals the one without `confidence`', async (_path, _label, path, value) => {
      const result = await resolveAnswer(path, { ...HONEST, confidence: value });

      expectSchemaValid(result);
      expect(comparableDecision(result)).toEqual(comparableDecision(await resolveAnswer(path, { ...HONEST, confidence: undefined })));
    });

    test.each([BOTH_FAILED, HARD_BLOCK].flatMap((path) => BROKEN_CONFIDENCE.map(([label, value]) => [path.name, label, path, value] as const)))(
      '%s, %s: the AI\'s failure is returned with no `confidence`', async (_path, _label, path, value) => {
        const result = await resolveAnswer(path, { ...HONEST, confidence: value });

        expect(result).not.toHaveProperty('confidence');
      }
    );

    test.each(AI_RESOLVED_PATHS.flatMap((path) => BROKEN_CONFIDENCE.map(([label, value]) => [path.name, label, path, value] as const)))(
      '%s with no entity numbers, %s: removed, and nothing boosts it to 1', async (_path, _label, path, value) => {
        const result = await resolveAnswer(path, { confidence: value, entityConfidence: undefined });

        expectSchemaValid(result);
        expect(result).not.toHaveProperty('confidence');
      }
    );
  });

  describe('Positive Cases: a number from 0 to 1 is kept', () => {
    test.each([BOTH_FAILED, HARD_BLOCK].flatMap((path) => [0, 0.5, 1].map((value) => [path.name, value, path] as const)))(
      '%s: the AI\'s %s is returned as written, with no log line', async (_path, value, path) => {
        const result = await resolveAnswer(path, { ...HONEST, confidence: value });

        expect(result.confidence).toBe(value);
        expect(numbersLogCalls()).toEqual([]);
      }
    );

    test.each(AI_RESOLVED_PATHS.map((path) => [path.name, path] as const))(
      '%s: a broken confidence beside valid entity numbers is the entity minimum, as a valid one is', async (_label, path) => {
        const result = await resolveAnswer(path, { ...HONEST, confidence: 'high' });

        expect(result.confidence).toBe(Math.min(...Object.values(HONEST_ENTITY)));
      }
    );
  });
});

describe('the AI\'s entity numbers are checked once, on every path (issue #313, design D4)', () => {
  describe('Negative Cases: both paths resolved the same entities, so a broken number takes the deterministic one', () => {
    const cases = ENTITY_FIELDS.flatMap((field) => BROKEN_ENTITY_NUMBERS.map(([label, value]) => [field, label, value] as const));
    test.each(cases)('both paths agree, %s %s: answered as the deterministic number written there, still dispatch-ready', async (field, _label, value) => {
      const result = await resolveAnswer(AGREE, withEntityField(field, value));

      expectSchemaValid(result);
      expect(result.entityConfidence?.[field]).toBe(DETERMINISTIC_NUMBER);
      expect(result.dispatch?.ready).toBe(true);
      expect(comparableDecision(result)).toEqual(comparableDecision(await resolveAnswer(AGREE, withEntityField(field, DETERMINISTIC_NUMBER))));
    });

    test('every number broken at once: all three take the deterministic numbers', async () => {
      const result = await resolveAnswer(AGREE, { ...HONEST, entityConfidence: { location: 'high', serviceType: OVERFLOW } });

      expect(result.entityConfidence).toMatchObject({ location: 1, serviceType: 1, spec: 1 });
      expectSchemaValid(result);
    });
  });

  describe('Negative Cases: no deterministic number for it, so the object is removed', () => {
    const cases = NO_DETERMINISTIC_NUMBER.flatMap((path) =>
      ENTITY_FIELDS.flatMap((field) => BROKEN_ENTITY_NUMBERS.map(([label, value]) => [path.name, field, label, path, value] as const))
    );
    test.each(cases)('%s, %s %s: the response passes the output schema and equals the one without `entityConfidence`', async (_path, field, _label, path, value) => {
      const result = await resolveAnswer(path, withEntityField(field, value));

      expectSchemaValid(result);
      expect(comparableDecision(result)).toEqual(comparableDecision(await resolveAnswer(path, { ...HONEST, entityConfidence: undefined })));
    });

    test.each<[string, AnswerFields]>([
      ['a different specification', { specification: { specId: 'ispec-other-001', specKey: 'other-spec', expressionIri: 'https://example.com/other' } }],
      ['a different location', { constraints: { locationId: 'AU-WA-PER-001', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true } }],
    ])('both paths agree on everything but %s: that entity\'s broken number takes no deterministic number', async (_label, differs) => {
      const field = differs.specification ? 'spec' : 'location';
      const result = await resolveAnswer(AGREE, { ...withEntityField(field, 'high'), ...differs });

      expectSchemaValid(result);
      expect(result).not.toHaveProperty('entityConfidence');
      expect(comparableDecision(result)).toEqual(comparableDecision(await resolveAnswer(AGREE, { ...HONEST, ...differs, entityConfidence: undefined })));
    });

    test('a read both paths resolved: the deterministic read has no entity numbers, so the object goes and the read stays dispatch-ready', async () => {
      const read = (entityConfidence: unknown): AnswerPath => ({
        name: 'read', intent: 'show intent int-12345', kb: {},
        answer: () => ({
          resolved: true, confidence: 0.9, entityConfidence,
          operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 0.9, reason: 'defined', target: { intentId: 'int-12345' } },
        }),
      });
      const result = await resolveAnswer(read({ location: 0, serviceType: 0, spec: 'high' }), {});

      expectSchemaValid(result);
      expect(result).toMatchObject({ resolved: true, dispatch: { ready: true } });
      expect(comparableDecision(result)).toEqual(comparableDecision(await resolveAnswer(read(undefined), {})));
    });

    test('a forged grounding status beside a broken number does not lift LOCATION_NOT_GROUNDED on the AI-only path', async () => {
      const result = await resolveAnswer(AI_ONLY, { ...HONEST, entityConfidence: { ...HONEST_ENTITY, spec: 'high', locationStatus: 'grounded' } });

      expect(result.warnings?.map((warning) => warning.reason)).toContain('LOCATION_NOT_GROUNDED');
      expect(result.dispatch?.ready).toBe(false);
    });
  });

  describe('Negative Cases: an entityConfidence that is not an object is removed', () => {
    const cases = ALL_PATHS.flatMap((path) => NON_OBJECT_ENTITY.map(([label, value]) => [path.name, label, path, value] as const));
    test.each(cases)('%s, %s: no UNEXPECTED_ERROR, and the response equals the one without `entityConfidence`', async (_path, _label, path, value) => {
      const result = await resolveAnswer(path, { ...HONEST, entityConfidence: value });

      expectSchemaValid(result);
      expect(result.errors?.map((error) => error.reason) ?? []).not.toContain('UNEXPECTED_ERROR');
      expect(comparableDecision(result)).toEqual(comparableDecision(await resolveAnswer(path, { ...HONEST, entityConfidence: undefined })));
    });

    // Issue #326 item 2 (OpenSpec change settle-resolve-intent-open-questions) changed this pin, by decision: the object is
    // still removed here at ingress and never rebuilt from what the AI wrote, but where both paths name the same grounded
    // location, service type and specification the merge gives the result the deterministic numbers and status, so the
    // location is no longer read as ungrounded. Before, this result was held by LOCATION_NOT_GROUNDED.
    test('both paths agree with no object: the merge carries the deterministic numbers and grounded status, and the result is ready', async () => {
      const result = await resolveAnswer(AGREE, { ...HONEST, entityConfidence: 'high' });

      expect(result).toMatchObject({ resolved: true, dispatch: { ready: true }, entityConfidence: { location: 1, serviceType: 1, spec: 1, locationStatus: 'grounded' } });
      expect(result.warnings?.map((warning) => warning.reason) ?? []).not.toContain('LOCATION_NOT_GROUNDED');
    });
  });

  describe('Positive Cases: honest numbers are unchanged', () => {
    test('both paths agree: the AI\'s 0.5 is not replaced by the deterministic 1', async () => {
      const result = await resolveAnswer(AGREE, HONEST);

      expect(result.entityConfidence).toMatchObject(HONEST_ENTITY);
      expect(result.dispatch?.ready).toBe(true);
      expect(numbersLogCalls()).toEqual([]);
    });

    test.each([BOTH_FAILED, HARD_BLOCK].map((path) => [path.name, path] as const))(
      '%s: the AI\'s numbers, at the bounds 0 and 1 too, are returned as written', async (_label, path) => {
        const honest = { location: 0, serviceType: 1, spec: 0.25 };
        const result = await resolveAnswer(path, { ...HONEST, entityConfidence: honest });

        expect(result.entityConfidence).toEqual(honest);
        expectSchemaValid(result);
        expect(numbersLogCalls()).toEqual([]);
      }
    );
  });
});

describe('what validateAIResolvedResult does with the numbers, directly', () => {
  const RESOLVED_ENTITIES = {
    constraints: { locationId: SYDNEY_ID, serviceType: 'surgical-connectivity' },
    specification: { specId: 'ispec-hss-001' },
  };
  const deterministic = (resolved: boolean) =>
    ({ resolved, entityConfidence: { location: 1, serviceType: 1, spec: 1 }, ...RESOLVED_ENTITIES }) as unknown as IntentResolutionResult;
  const check = (fields: Record<string, unknown>, against?: IntentResolutionResult): IntentResolutionResult =>
    validateAIResolvedResult({ resolved: false, ...RESOLVED_ENTITIES, ...fields } as unknown as IntentResolutionResult, silentLogger, 'req-313', against);

  describe('Negative Cases', () => {
    test.each<[string, unknown]>([
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['just above 1', 1.0000001],
      ['just below 0', -0.0000001],
      ['a numeric string', '0.9'],
    ])('a confidence of %s is removed', (_label, value) => {
      expect(check({ confidence: value })).not.toHaveProperty('confidence');
    });

    test.each<[string, unknown]>([['NaN', Number.NaN], ['a numeric string', '1']])(
      'an entity number of %s with no deterministic result: the object is removed', (_label, value) => {
        expect(check({ entityConfidence: { ...HONEST_ENTITY, spec: value } })).not.toHaveProperty('entityConfidence');
      }
    );

    test('a deterministic result that did not resolve gives no number, even for the same entities', () => {
      expect(check({ entityConfidence: { ...HONEST_ENTITY, spec: 'high' } }, deterministic(false))).not.toHaveProperty('entityConfidence');
    });

    test('a deterministic number that is not from 0 to 1 is not given either', () => {
      const broken = { ...deterministic(true), entityConfidence: { location: 1, serviceType: 1, spec: 7 } } as unknown as IntentResolutionResult;

      expect(check({ entityConfidence: { ...HONEST_ENTITY, spec: 'high' } }, broken)).not.toHaveProperty('entityConfidence');
    });

    test('the input is never written to', () => {
      const entityConfidence = { ...HONEST_ENTITY, spec: 'high' };
      const ai = { resolved: false, ...RESOLVED_ENTITIES, confidence: 'high', entityConfidence };
      const before = JSON.stringify(ai);
      check(ai, deterministic(true));

      expect(JSON.stringify(ai)).toBe(before);
    });
  });

  describe('Positive Cases', () => {
    test('the deterministic number fills a broken field when it resolved the same entity; the valid fields are kept', () => {
      expect(check({ entityConfidence: { ...HONEST_ENTITY, spec: 'high' } }, deterministic(true)).entityConfidence).toEqual({ ...HONEST_ENTITY, spec: 1 });
    });

    test('honest numbers: the same result object and the same entity object, and no log line', () => {
      const ai = { resolved: false, ...RESOLVED_ENTITIES, confidence: 0, entityConfidence: { location: 0, serviceType: 1, spec: 0.5 } } as unknown as IntentResolutionResult;
      const checked = validateAIResolvedResult(ai, silentLogger, 'req-313', deterministic(true));

      expect(checked).toBe(ai);
      expect(checked.entityConfidence).toBe(ai.entityConfidence);
      expect(numbersLogCalls()).toEqual([]);
    });
  });
});

describe('the number check logs field names, outcomes and types, never a value (design D7)', () => {
  const CANARY = 'AI-WROTE-THIS-NUMBER-313';

  describe('Negative Cases', () => {
    test('a replaced and a removed number: one line, with each field\'s outcome and received type', async () => {
      await resolveAnswer(AGREE, { confidence: 'high', entityConfidence: { location: OVERFLOW, serviceType: 0.5, spec: 'high' } });

      expect(numbersLogCalls()).toEqual([[
        'AI confidence numbers checked',
        {
          requestId: 'req-reasoning-summary',
          fields: {
            confidence: { outcome: 'removed', receivedType: 'string' },
            'entityConfidence.location': { outcome: 'replaced', receivedType: 'number' },
            'entityConfidence.spec': { outcome: 'replaced', receivedType: 'string' },
          },
        },
      ]]);
    });

    test('an entity number with no deterministic one: the field and the removed object are named', async () => {
      await resolveAnswer(AI_ONLY, { ...HONEST, entityConfidence: { location: 1, serviceType: 0.5 } });

      expect(numbersLogCalls()).toEqual([[
        'AI confidence numbers checked',
        {
          requestId: 'req-reasoning-summary',
          fields: {
            'entityConfidence.spec': { outcome: 'removed', receivedType: 'undefined' },
            entityConfidence: { outcome: 'removed', receivedType: 'object' },
          },
        },
      ]]);
    });

    test('text the AI wrote in place of a number is in no sink: the response, a log line, the audit row', async () => {
      const answer = { resolved: false, refinementNeeded: true, confidence: CANARY, entityConfidence: { location: CANARY, serviceType: 1, spec: 1 } };
      const run = await runCapturing(ONE_SERVICE_INTENT, nlpMsAnsweringText(JSON.stringify(answer)), { emptyPasses: 99 });

      expectSchemaValid(run.response);
      expectInNoSink(run, [CANARY]);
    });
  });
});

describe('the AI\'s domain candidate list is capped at 8, after the entry check (issue #313, design D5)', () => {
  describe('Negative Cases', () => {
    test.each(ALL_PATHS.map((path) => [path.name, path] as const))(
      '%s, 50 complete entries: the first 8 are returned, as for an answer of those 8', async (_label, path) => {
        const result = await resolveAnswer(path, { candidates: entries(50) });

        expect(result.candidates).toEqual(entries(8));
        expectSchemaValid(result);
        expect(comparableDecision(result)).toEqual(comparableDecision(await resolveAnswer(path, { candidates: entries(8) })));
      }
    );

    test('invalid entries ahead of the cap: the first 8 valid entries are kept', async () => {
      const result = await resolveAnswer(AGREE, { candidates: [null, { ...entry(90), confidence: 1.5 }, 'x', ...entries(12)] });

      expect(result.candidates).toEqual(entries(8));
    });

    test('the log line counts the dropped entries, with no content', async () => {
      await resolveAnswer(AGREE, { candidates: entries(50) });

      expect(ingressLogCalls()).toEqual([[
        'AI domain candidates checked',
        { requestId: 'req-reasoning-summary', receivedType: 'array', receivedCount: 50, entriesKept: 8, entriesInvalid: 0, entriesTrimmed: 0, entriesBounded: 0, confidenceRepaired: 0, entriesDropped: 42 },
      ]]);
    });
  });

  describe('Positive Cases', () => {
    test('exactly 8 complete entries: the same array, and no log line', () => {
      const honest = entries(8);
      const checked = validateAIResolvedResult({ resolved: false, candidates: honest } as unknown as IntentResolutionResult, silentLogger, 'req-313');

      expect(checked.candidates).toBe(honest);
      expect(ingressLogCalls()).toEqual([]);
    });
  });
});

describe('every honest answer is unchanged (issue #313: pin)', () => {
  describe('Positive Cases', () => {
    test.each(ALL_PATHS.map((path) => [path.name, path] as const))(
      '%s: the honest numbers write no line of either check', async (_label, path) => {
        const result = await resolveAnswer(path, { ...HONEST, candidates: entries(3) });

        expectSchemaValid(result);
        expect(numbersLogCalls()).toEqual([]);
        expect(ingressLogCalls()).toEqual([]);
      }
    );

    test('the prompt\'s own resolved example comes back with its numbers as the merge leaves them', async () => {
      const result = await resolveAnswer(AGREE, { confidence: 0.85, entityConfidence: { location: 0.85, serviceType: 1, spec: 1 } });

      expect(result).toMatchObject({ resolved: true, dispatch: { ready: true } });
      expect(numbersLogCalls()).toEqual([]);
    });
  });
});
