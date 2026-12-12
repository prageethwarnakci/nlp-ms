/**
 * GitHub issue #303 (OpenSpec change check-ai-domain-candidates-at-ingress): the AI's top-level `candidates` (the competing
 * domains of an ambiguous request) is checked once, in validateAIResolvedResult, so every merge path sees a clean list.
 *
 * Before, only the two ambiguity merges dropped incomplete entries (#294), and they accepted any `typeof number` confidence.
 * On the other paths (both agree, only the AI resolved, both failed) an incomplete entry, a `null` entry or a string reached
 * the response, which then failed RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA (on the agree path beside dispatch.ready: true). A
 * confidence of `1e999` (JSON for Infinity) failed the schema on every path, and -0.2 or 1.5 was returned as written.
 *
 * Every case runs through the real handler from the AI's raw text, so parseAIResponse, the check, the merge and the response
 * all run as in production. `NaN` is not JSON (the AI cannot write it), so it is fed to validateAIResolvedResult directly.
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { MAX_AI_IDENTIFIER_LENGTH, MAX_AI_TEXT_LENGTH } from '../../../src/core/safe-error-text.js';
import { validateAIResolvedResult, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { aiResolved, nlpMsAnswering, silentLogger } from './helpers/reasoning-summary-harness.js';
import { expectInNoSink, expectSchemaValid, runCapturing } from './helpers/operation-candidates-harness.js';
import { decisionOf } from './helpers/dispatch-decision.js';
import {
  AMBIGUITY_MERGES, ONE_SERVICE_INTENT, OTHER_PATHS, OVERFLOW, comparable, infoCalls, resolveAnswer, type AnswerPath,
} from './helpers/ai-answer-paths.js';

/** An AI candidate for each harness domain, with the AI's own number (below the deterministic 1.0). */
const SURGICAL = { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 0.85 };
const LOAD_BALANCING = { domainKey: 'load-balancer', serviceType: 'load-balancing', matchedAlias: 'load balancing', confidence: 0.85 };
const DETERMINISTIC_CANDIDATES = [
  { ...SURGICAL, confidence: 1 },
  { ...LOAD_BALANCING, confidence: 1 },
];

/** Each malformed value, and the complete entries it holds (`undefined`: none, so the answer carries no `candidates`). */
const MALFORMED: Array<[string, unknown, unknown[] | undefined]> = [
  ['an incomplete entry', [LOAD_BALANCING, { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', confidence: 0.85 }], [LOAD_BALANCING]],
  ['a null entry', [LOAD_BALANCING, null], [LOAD_BALANCING]],
  ['a string', 'surgical slice, load balancing', undefined],
  ['a confidence of 1e999', [{ ...LOAD_BALANCING, confidence: OVERFLOW }], undefined],
  ['a confidence of -0.2', [{ ...LOAD_BALANCING, confidence: -0.2 }], undefined],
  ['a confidence of 1.5', [{ ...LOAD_BALANCING, confidence: 1.5 }], undefined],
];

/** One handler call with the AI's candidates as given (any shape). */
const resolveWith = (path: AnswerPath, candidates: unknown): Promise<IntentResolutionResult> => resolveAnswer(path, { candidates });

const ingressLogCalls = (): unknown[][] => infoCalls('AI domain candidates checked');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('the AI\'s top-level candidates are checked once, on every path (issue #303)', () => {
  describe('Negative Cases: a malformed value is answered as its complete entries are', () => {
    const cases = [...OTHER_PATHS, ...AMBIGUITY_MERGES].flatMap((path) =>
      MALFORMED.map(([label, value, complete]) => [path.name, label, path, value, complete] as const)
    );
    test.each(cases)('%s, %s: the response passes the output schema and equals the one for its complete entries', async (_path, _label, path, value, complete) => {
      const result = await resolveWith(path, value);

      expectSchemaValid(result);
      // Each resolve signs its own verdict at its own time: compare the signed decision (issue #237 Phase 2).
      expect(comparable(decisionOf(result))).toEqual(comparable(decisionOf(await resolveWith(path, complete))));
    });

    test.each(OTHER_PATHS.flatMap((path) => MALFORMED.map(([label, value, complete]) => [path.name, label, path, value, complete] as const)))(
      '%s, %s: only the complete entries are returned, or no key', async (_path, _label, path, value, complete) => {
        const result = await resolveWith(path, value);

        if (complete) expect(result.candidates).toEqual(complete);
        else expect(result).not.toHaveProperty('candidates');
      }
    );

    test('both paths agree with a malformed list: still dispatch-ready, as without one', async () => {
      const result = await resolveWith(OTHER_PATHS[0], [LOAD_BALANCING, null]);

      expect(result).toMatchObject({ resolved: true, dispatch: { ready: true }, candidates: [LOAD_BALANCING] });
    });

    test.each([
      ['the hard block', AMBIGUITY_MERGES[0]],
      ['the divergence, the AI resolved', AMBIGUITY_MERGES[1]],
    ])('%s: an AI list with no confidence in range falls back to the deterministic candidates', async (_label, path) => {
      const result = await resolveWith(path, [{ ...LOAD_BALANCING, confidence: 1.5 }, { ...SURGICAL, confidence: -0.2 }]);

      expect(result).toMatchObject({ ambiguous: true, dispatch: { ready: false }, candidates: DETERMINISTIC_CANDIDATES });
    });

    test('an AI-written empty list is returned as no key, with no log line', async () => {
      const result = await resolveWith(OTHER_PATHS[0], []);

      expect(result).not.toHaveProperty('candidates');
      expect(ingressLogCalls()).toEqual([]);
    });
  });

  describe('Positive Cases: an honest list is returned as written', () => {
    test.each([...OTHER_PATHS, AMBIGUITY_MERGES[0]].map((path) => [path.name, path] as const))(
      '%s: the AI\'s own numbers, at the bounds 0 and 1 too, and no log line', async (_label, path) => {
        const honest = [{ ...SURGICAL, confidence: 0 }, { ...LOAD_BALANCING, confidence: 1 }];
        const result = await resolveWith(path, honest);

        expect(result.candidates).toEqual(honest);
        expectSchemaValid(result);
        expect(ingressLogCalls()).toEqual([]);
      }
    );

    test.each<[string, unknown]>([['null', null], ['no value', undefined]])('%s: no candidates and no log line', async (_label, value) => {
      const result = await resolveWith(OTHER_PATHS[0], value);

      expect(result).not.toHaveProperty('candidates');
      expect(ingressLogCalls()).toEqual([]);
    });
  });
});

describe('the deterministic number completes a candidate whose only gap is its confidence (design D3)', () => {
  describe('Positive Cases', () => {
    test.each<[string, unknown]>([['a string', 'high'], ['1e999', OVERFLOW], ['-0.2', -0.2], ['1.5', 1.5]])(
      'both paths agree, the AI\'s confidence for the resolved service is %s: it takes the deterministic 1', async (_label, confidence) => {
        const result = await resolveWith(OTHER_PATHS[0], [{ ...SURGICAL, confidence }, LOAD_BALANCING]);

        expect(result.candidates).toEqual([{ ...SURGICAL, confidence: 1 }, LOAD_BALANCING]);
        expectSchemaValid(result);
      }
    );

    test('the divergence where the AI flagged the ambiguity: the same candidate is completed there, as before #303', async () => {
      const result = await resolveWith(AMBIGUITY_MERGES[2], [{ ...SURGICAL, confidence: OVERFLOW }, LOAD_BALANCING]);

      expect(result).toMatchObject({ resolved: true, ambiguous: true, candidates: [{ ...SURGICAL, confidence: 1 }, LOAD_BALANCING] });
      expectSchemaValid(result);
    });

    test('a valid AI number on the agree path is not replaced: only an invalid one is repaired', async () => {
      const result = await resolveWith(OTHER_PATHS[0], [SURGICAL]);

      expect(result.candidates).toEqual([SURGICAL]);
    });
  });

  describe('Negative Cases', () => {
    test('only the AI resolved: there is no deterministic number, so the entry is dropped', async () => {
      const result = await resolveWith(OTHER_PATHS[1], [{ ...SURGICAL, confidence: 'high' }, LOAD_BALANCING]);

      expect(result.candidates).toEqual([LOAD_BALANCING]);
    });

    test('a service type that only matches once trimmed is not repaired: identifiers are never trimmed', async () => {
      const result = await resolveWith(OTHER_PATHS[0], [{ ...SURGICAL, serviceType: ` ${SURGICAL.serviceType}`, confidence: 'high' }, LOAD_BALANCING]);

      expect(result.candidates).toEqual([LOAD_BALANCING]);
    });

    test('validateAIResolvedResult with no deterministic result repairs nothing', () => {
      const ai = { resolved: false, candidates: [{ ...SURGICAL, confidence: 'high' }, LOAD_BALANCING] } as unknown as IntentResolutionResult;

      expect(validateAIResolvedResult(ai, silentLogger, 'req-303').candidates).toEqual([LOAD_BALANCING]);
    });
  });
});

describe('what each entry must be, checked at validateAIResolvedResult (issue #303)', () => {
  const check = (entry: unknown): IntentResolutionResult['candidates'] =>
    validateAIResolvedResult({ resolved: false, candidates: [entry, LOAD_BALANCING] } as unknown as IntentResolutionResult, silentLogger, 'req-303').candidates;

  describe('Negative Cases', () => {
    test.each<[string, unknown]>([
      ['a NaN confidence', { ...SURGICAL, confidence: Number.NaN }],
      ['an Infinity confidence', { ...SURGICAL, confidence: Number.POSITIVE_INFINITY }],
      ['a -Infinity confidence', { ...SURGICAL, confidence: Number.NEGATIVE_INFINITY }],
      ['a confidence just above 1', { ...SURGICAL, confidence: 1.0000001 }],
      ['a numeric-string confidence', { ...SURGICAL, confidence: '0.9' }],
      ['an empty domainKey', { ...SURGICAL, domainKey: '' }],
      ['a serviceType that is not a string', { ...SURGICAL, serviceType: 7 }],
      ['a matchedAlias of spaces only', { ...SURGICAL, matchedAlias: '   ' }],
      ['an array', [SURGICAL]],
      ['a number', 7],
    ])('%s is dropped', (_label, entry) => {
      expect(check(entry)).toEqual([LOAD_BALANCING]);
    });
  });

  describe('Positive Cases', () => {
    test('a list in the prompt\'s shape comes back as the same array and the same objects', () => {
      const honest = [SURGICAL, LOAD_BALANCING];
      const checked = validateAIResolvedResult({ resolved: false, candidates: honest } as unknown as IntentResolutionResult, silentLogger, 'req-303');

      expect(checked.candidates).toBe(honest);
    });
  });
});

describe('AI text in a candidate is bounded, and its other keys removed (design D4)', () => {
  const ALIAS_FRONT = 'AI-WROTE-THIS-ALIAS-303';
  const EXTRA_KEY_CANARY = 'AI-WROTE-THIS-EXTRA-KEY-303';
  const SECRET = 'sk-303-not-for-anyone';
  const longAlias = `${ALIAS_FRONT} ${'x'.repeat(2_000)}`;
  const longServiceType = `load-balancing-${'y'.repeat(100)}`;
  const answer = [
    { ...LOAD_BALANCING, matchedAlias: longAlias },
    { ...SURGICAL, matchedAlias: `surgical slice, Authorization: Bearer ${SECRET}`, note: EXTRA_KEY_CANARY },
    { ...LOAD_BALANCING, serviceType: longServiceType },
    null,
  ];

  describe('Negative Cases', () => {
    test('a long alias, a credential, a long service type and an extra key: bounded or removed in every sink', async () => {
      const run = await runCapturing(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ candidates: answer })));
      const [alias, credential, serviceType] = run.response.candidates ?? [];

      expect(run.response.candidates).toHaveLength(3);
      expect(alias?.matchedAlias.length).toBeLessThanOrEqual(MAX_AI_TEXT_LENGTH);
      expect(alias?.matchedAlias.startsWith(ALIAS_FRONT)).toBe(true);
      expect(credential).toEqual({ ...SURGICAL, matchedAlias: 'surgical slice, Authorization: ***' });
      expect(serviceType?.serviceType).toBe(longServiceType.slice(0, MAX_AI_IDENTIFIER_LENGTH));
      expectSchemaValid(run.response);
      expectInNoSink(run, [SECRET, EXTRA_KEY_CANARY, longAlias.slice(0, MAX_AI_TEXT_LENGTH + 1), longServiceType]);
      expect(run.logged).not.toContain(ALIAS_FRONT);
    });

    test('one info line says what the check did, as types and counts only', async () => {
      await runCapturing(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ candidates: answer })));

      expect(ingressLogCalls()).toEqual([[
        'AI domain candidates checked',
        { requestId: 'req-reasoning-summary', receivedType: 'array', receivedCount: 4, entriesKept: 3, entriesInvalid: 1, entriesTrimmed: 1, entriesBounded: 3, confidenceRepaired: 0, entriesDropped: 0 },
      ]]);
    });

    test('a value that is not a list: one info line with its type', async () => {
      await resolveWith(OTHER_PATHS[0], 'surgical slice, load balancing');

      expect(ingressLogCalls()).toEqual([[
        'AI domain candidates checked',
        { requestId: 'req-reasoning-summary', receivedType: 'string', entriesKept: 0, entriesInvalid: 0, entriesTrimmed: 0, entriesBounded: 0, confidenceRepaired: 0, entriesDropped: 0 },
      ]]);
    });
  });
});

describe('the ambiguity merges still say when the AI\'s list was replaced (#294 D5, design D6)', () => {
  const mergeLogCalls = (): unknown[][] => infoCalls('Domain candidates incomplete');

  describe('Negative Cases', () => {
    test.each<[string, AnswerPath, unknown, Record<string, unknown>]>([
      ['the hard block, every confidence out of range', AMBIGUITY_MERGES[0], [{ ...LOAD_BALANCING, confidence: 1.5 }, { ...SURGICAL, confidence: -0.2 }], { merge: 'hard-block', receivedType: 'array', receivedCount: 2 }],
      ['the divergence, the AI resolved with a string', AMBIGUITY_MERGES[1], 'surgical slice, load balancing', { merge: 'divergence', receivedType: 'string' }],
    ])('%s: the deterministic list is returned and the merge logs it, with no candidate text', async (_label, path, value, received) => {
      await resolveWith(path, value);

      expect(mergeLogCalls()).toEqual([['Domain candidates incomplete', { requestId: 'req-reasoning-summary', ...received, outcome: 'other-path' }]]);
    });
  });

  describe('Positive Cases', () => {
    test('a list with a complete entry left: no merge line (the kept side was not replaced)', async () => {
      await resolveWith(AMBIGUITY_MERGES[0], [LOAD_BALANCING, null]);

      expect(mergeLogCalls()).toEqual([]);
    });

    test('the divergence where the AI flagged the ambiguity: no merge line (the AI\'s list is the other side)', async () => {
      await resolveWith(AMBIGUITY_MERGES[2], [{ ...LOAD_BALANCING, confidence: 1.5 }]);

      expect(mergeLogCalls()).toEqual([]);
    });
  });
});
