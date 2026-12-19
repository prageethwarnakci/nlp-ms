/**
 * GitHub issue #286: what resolveIntent guarantees about the domain `candidates` of an intent that names two services
 * by exact alias, whichever way the AI answers.
 *
 * tests/integration/tools/intent-edge-cases-1.test.ts asserts these guarantees against a live AI provider, where the
 * AI's answer cannot be chosen. This file pins them through the real handler with a scripted AI, one case per merge
 * branch the live test can land in, so a change that breaks one fails here every time instead of failing the live test
 * at random.
 *
 * Where a candidate's `confidence` comes from:
 *  - the deterministic path (selectDomainContext) lists a domain only when its alias match reaches the ambiguity
 *    threshold (DEFAULT_AMBIGUITY_THRESHOLD, 0.9; an exact word match scores 1.0, a substring 0.7);
 *  - when the AI flagged the ambiguity with its own candidates, the merge returns the AI's list with the AI's own
 *    numbers (mergeAIandRegexResultsInner keeps `chosen = { ...aiResult }`; it replaces a number only for the service
 *    type the deterministic path resolved, and here it resolved none). The service checks only that it is a number.
 * The live test once failed on `expected 0.85 to be greater than or equal to 0.9` (CI run 47100742902): an AI's own
 * number. The first case below reproduces that response.
 *
 * GitHub issue #294: both ambiguity merges took the other path's candidates only when the kept side had none at all, and
 * dropped incomplete ones only afterwards. So an AI list with no complete entry kept the deterministic candidates out and then
 * filtered to nothing (`ambiguous: true` with no candidates), and a list that was not an array, or held a `null`, made the
 * call fail. The last describe block pins the fallback, and what it must not change.
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import type { NlpMs } from '../../../src/core/index.js';
import {
  DEFAULT_AMBIGUITY_THRESHOLD,
  mergeAIandRegexResults,
  validateAIResolvedResult,
  type IntentResolutionResult,
} from '../../../src/tools/intent-resolution.js';
import { aiResolved, installKb, nlpMsAnswering, nlpMsFailing, resolve, silentLogger, SYDNEY_ID, type KbScript } from './helpers/reasoning-summary-harness.js';
import { expectSchemaValid } from './helpers/operation-candidates-harness.js';

/** Both services are named by an exact alias of the harness's two-domain knowledge base, so the deterministic path is ambiguous. */
const TWO_SERVICES_INTENT = 'surgical slice with load balancing in Sydney';

/** The deterministic path's candidates for TWO_SERVICES_INTENT: two exact word matches, 1.0 each. */
const DETERMINISTIC_CANDIDATES = [
  { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 1 },
  { domainKey: 'load-balancer', serviceType: 'load-balancing', matchedAlias: 'load balancing', confidence: 1 },
];

/** The number the live AI wrote in CI run 47100742902. */
const AI_OWN_CONFIDENCE = 0.85;
const AI_CANDIDATES = DETERMINISTIC_CANDIDATES.map((candidate) => ({ ...candidate, confidence: AI_OWN_CONFIDENCE }));

/** Issue #294: AI candidates none of which is complete, the two shapes the issue names (no matchedAlias, a string confidence). */
const [SURGICAL, LOAD_BALANCING] = AI_CANDIDATES;
const NO_ALIAS = { domainKey: SURGICAL.domainKey, serviceType: SURGICAL.serviceType, confidence: SURGICAL.confidence };
const INCOMPLETE_AI_CANDIDATES = [NO_ALIAS, { ...LOAD_BALANCING, confidence: 'high' }];

const aiAmbiguous = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  resolved: false,
  refinementNeeded: true,
  ambiguous: true,
  guidance: 'Please say which service you need.',
  ...extra,
});

/**
 * The guarantees the live integration test asserts. Either the hard block (both paths, or the deterministic path and a
 * failed AI path, are ambiguous) or the override-gated divergence (the AI resolved one service, PRD #68); both flag the
 * ambiguity, withhold the dispatch and carry at least one well-formed candidate.
 */
function expectAmbiguitySurfaced(result: IntentResolutionResult): void {
  expect(result).toMatchObject({ ambiguous: true, dispatch: { ready: false } });
  const hardBlock = result.resolved === false && result.refinementNeeded === true;
  const overrideGated = result.resolved === true && (result.warnings ?? []).some((warning) => warning.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE');
  expect([hardBlock, overrideGated], `neither the hard block nor the override-gated divergence: ${JSON.stringify(result)}`).toContain(true);
  expect(result.candidates?.length).toBeGreaterThan(0);
  expectSchemaValid(result);
}

beforeEach(() => {
  vi.clearAllMocks();
  installKb({ secondDomain: true });
});

describe('domain candidates of a two-service intent (issue #286)', () => {
  describe('Positive Cases', () => {
    test('the AI flags the ambiguity with its own numbers: they are returned as the AI wrote them, below the threshold', async () => {
      const result = await resolve(TWO_SERVICES_INTENT, nlpMsAnswering(aiAmbiguous({ candidates: AI_CANDIDATES })), true);

      expectAmbiguitySurfaced(result);
      expect(result).toMatchObject({ resolved: false, refinementNeeded: true, candidates: AI_CANDIDATES });
      // The service does not raise or filter an AI-written number, so a live test cannot require one at the threshold.
      expect(AI_OWN_CONFIDENCE).toBeLessThan(DEFAULT_AMBIGUITY_THRESHOLD);
    });

    test.each<[string, () => NlpMs, Partial<IntentResolutionResult>]>([
      ['the AI flags the ambiguity without candidates', () => nlpMsAnswering(aiAmbiguous()), { resolved: false, refinementNeeded: true }],
      ['the AI resolves one of the two services', () => nlpMsAnswering(aiResolved()), { resolved: true }],
      ['the AI path fails', () => nlpMsFailing(), { resolved: false, refinementNeeded: true }],
    ])('%s: the deterministic candidates are returned, each at or above the threshold', async (_label, nlpMs, branch) => {
      const result = await resolve(TWO_SERVICES_INTENT, nlpMs(), true);

      expectAmbiguitySurfaced(result);
      expect(result).toMatchObject({ ...branch, candidates: DETERMINISTIC_CANDIDATES });
      for (const candidate of result.candidates ?? []) {
        expect(candidate.confidence).toBeGreaterThanOrEqual(DEFAULT_AMBIGUITY_THRESHOLD);
      }
    });
  });

  describe('Negative Cases', () => {
    test('an intent that names one service is not flagged and carries no candidates', async () => {
      const result = await resolve('surgical slice in Sydney', nlpMsAnswering(aiResolved()), true);

      expect(result.resolved).toBe(true);
      expect(result.ambiguous).toBeUndefined();
      expect(result.candidates).toBeUndefined();
    });
  });
});

describe('an ambiguous result whose kept side has no complete candidate (issue #294)', () => {
  /** A single-service intent: the deterministic path resolves it confidently, so an AI that flags ambiguity reaches the divergence. */
  const ONE_SERVICE_INTENT = 'create a surgical slice in Sydney';
  const fallbackLogCalls = () => vi.mocked(silentLogger.info).mock.calls.filter(([message]) => message === 'Domain candidates incomplete');

  /** validateAIResolvedResult then the merge, as doIntentResolution runs them, for a deterministic result no knowledge base gives. */
  function validateThenMerge(ai: Record<string, unknown>, deterministic: IntentResolutionResult): IntentResolutionResult {
    const validated = validateAIResolvedResult(ai as unknown as IntentResolutionResult, silentLogger, 'req-294');
    return mergeAIandRegexResults(validated, deterministic, silentLogger, 'req-294');
  }

  describe('Negative Cases: the other path\'s complete candidates are not left out', () => {
    test.each<[string, unknown]>([
      ['every entry is incomplete', INCOMPLETE_AI_CANDIDATES],
      ['an entry is not an object', [null, ...INCOMPLETE_AI_CANDIDATES]],
      ['the list is not an array', 'surgical slice, load balancing'],
    ])('the AI flags the ambiguity and %s: the deterministic candidates are returned', async (_label, candidates) => {
      const result = await resolve(TWO_SERVICES_INTENT, nlpMsAnswering(aiAmbiguous({ candidates })), true);

      expectAmbiguitySurfaced(result);
      expect(result).toMatchObject({ resolved: false, refinementNeeded: true, candidates: DETERMINISTIC_CANDIDATES });
    });

    test('the AI resolves one service with incomplete candidates: the divergence returns the deterministic candidates and names both services', async () => {
      const result = await resolve(TWO_SERVICES_INTENT, nlpMsAnswering(aiResolved({ candidates: INCOMPLETE_AI_CANDIDATES })), true);

      expectAmbiguitySurfaced(result);
      expect(result).toMatchObject({ resolved: true, candidates: DETERMINISTIC_CANDIDATES });
      const divergence = (result.warnings ?? []).find((warning) => warning.reason === 'DOMAIN_AMBIGUITY_DIVERGENCE');
      expect(divergence?.message).toContain('(surgical-connectivity, load-balancing)');
    });

    test.each<[string, string, KbScript, string]>([
      ['returned the other path\'s', TWO_SERVICES_INTENT, { secondDomain: true }, 'other-path'],
      ['returned none (the other path has none either)', ONE_SERVICE_INTENT, { emptyPasses: 99 }, 'none'],
    ])('one log line, with a count and no candidate text, says the incomplete list was replaced: %s', async (_label, intent, kb, outcome) => {
      installKb(kb);
      await resolve(intent, nlpMsAnswering(aiAmbiguous({ candidates: INCOMPLETE_AI_CANDIDATES })), true);

      expect(fallbackLogCalls()).toEqual([
        ['Domain candidates incomplete', { requestId: 'req-reasoning-summary', merge: 'hard-block', receivedType: 'array', receivedCount: 2, outcome }],
      ]);
    });
  });

  describe('Positive Cases: what the fallback does not change', () => {
    test('a list with one complete entry keeps that entry alone, not the other path\'s list', async () => {
      const result = await resolve(TWO_SERVICES_INTENT, nlpMsAnswering(aiAmbiguous({ candidates: [INCOMPLETE_AI_CANDIDATES[0], LOAD_BALANCING] })), true);

      expectAmbiguitySurfaced(result);
      expect(result.candidates).toEqual([LOAD_BALANCING]);
      expect(fallbackLogCalls()).toEqual([]);
    });

    test('neither path has a complete candidate: the ambiguity is still returned, blocked, with no candidates', async () => {
      installKb({ emptyPasses: 99 });
      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiAmbiguous({ candidates: INCOMPLETE_AI_CANDIDATES })), true);

      expect(result).toMatchObject({ resolved: false, refinementNeeded: true, ambiguous: true, dispatch: { ready: false } });
      expect(result).not.toHaveProperty('candidates');
      expectSchemaValid(result);
    });

    const DETERMINISTIC_INCOMPLETE: IntentResolutionResult = {
      resolved: false,
      refinementNeeded: true,
      ambiguous: true,
      candidates: INCOMPLETE_AI_CANDIDATES as unknown as IntentResolutionResult['candidates'],
    };
    test.each<[string, Record<string, unknown>]>([
      ['the hard block (both flag the ambiguity)', aiAmbiguous({ candidates: INCOMPLETE_AI_CANDIDATES })],
      ['the divergence (the AI resolved)', aiResolved({ candidates: INCOMPLETE_AI_CANDIDATES })],
    ])('both lists incomplete, %s: no candidates, as before', (_label, ai) => {
      const merged = validateThenMerge(ai, DETERMINISTIC_INCOMPLETE);

      expect(merged.ambiguous).toBe(true);
      expect(merged.candidates).toBeUndefined();
    });

    test('the deterministic number still completes a candidate for the service it resolved before incomplete entries are dropped', async () => {
      const surgicalWithoutNumber = { ...DETERMINISTIC_CANDIDATES[0], confidence: 'high' };
      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiAmbiguous({ candidates: [surgicalWithoutNumber, LOAD_BALANCING] })), true);

      expectAmbiguitySurfaced(result);
      expect(result).toMatchObject({ resolved: true, candidates: [{ ...DETERMINISTIC_CANDIDATES[0], confidence: 1 }, LOAD_BALANCING] });
    });
  });
});

/**
 * GitHub issue #296: tests/integration/tools/intent-resolution-3.test.ts sends two intents that name one service by exact
 * alias ("surgical slice") beside words the knowledge base does not take for a second service ("ran", "RAN coverage").
 * The deterministic path resolves both to surgical-connectivity at 1.0, so the result is resolved whatever the AI
 * answers. An AI that calls them ambiguous gets the override-gated divergence (PRD #68), whose candidate for the
 * resolved service carries the deterministic number (mergeAIandRegexResultsInner's divergence branch). The hard block,
 * the only branch that answers resolved:false, needs the deterministic path to fail, and it returns the AI's own numbers.
 */
const ONE_SERVICE_INTENTS = ['provision ran surgical slice in sydney', 'provision surgical slice with RAN coverage preservation in Sydney'];

/** What the live AI may write when it calls these intents ambiguous: its own numbers, the resolved service below 1.0. */
const AI_ONE_SERVICE_CANDIDATES = [
  { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 0.9 },
  { domainKey: 'ran-energy', serviceType: 'ran-energy-optimisation', matchedAlias: 'ran', confidence: 0.8 },
];

const SURGICAL_RESOLUTION = {
  resolved: true,
  specification: { specId: 'ispec-hss-001' },
  constraints: { serviceType: 'surgical-connectivity', locationId: SYDNEY_ID },
};

const OVERRIDE_GATED = {
  ambiguous: true,
  dispatch: { ready: false },
  warnings: expect.arrayContaining([expect.objectContaining({ reason: 'DOMAIN_AMBIGUITY_DIVERGENCE' })]),
};

describe.each(ONE_SERVICE_INTENTS)('an intent the deterministic path resolves to one service (issue #296): "%s"', (intent) => {
  describe('Positive Cases', () => {
    test('the AI flags it ambiguous with its own numbers: the override-gated divergence, the resolved service at the deterministic 1.0', async () => {
      const result = await resolve(intent, nlpMsAnswering(aiAmbiguous({ candidates: AI_ONE_SERVICE_CANDIDATES })), true);

      expect(result).toMatchObject({
        ...SURGICAL_RESOLUTION,
        ...OVERRIDE_GATED,
        // The candidate for the service the deterministic path resolved takes that path's number; the other keeps the AI's.
        candidates: [{ ...AI_ONE_SERVICE_CANDIDATES[0], confidence: 1 }, AI_ONE_SERVICE_CANDIDATES[1]],
      });
      expectSchemaValid(result);
    });

    test.each<[string, () => NlpMs, Partial<IntentResolutionResult>]>([
      ['the AI flags it ambiguous without candidates', () => nlpMsAnswering(aiAmbiguous()), OVERRIDE_GATED],
      ['the AI resolves it', () => nlpMsAnswering(aiResolved()), { dispatch: { ready: true } }],
      ['the AI path fails', () => nlpMsFailing(), { dispatch: { ready: true } }],
    ])('%s: the deterministic resolution is returned', async (_label, nlpMs, branch) => {
      const result = await resolve(intent, nlpMs(), true);

      expect(result).toMatchObject({ ...SURGICAL_RESOLUTION, ...branch });
      expectSchemaValid(result);
    });
  });

  describe('Negative Cases', () => {
    test('the deterministic path does not resolve: the hard block returns the AI\'s own numbers as written', async () => {
      installKb({ emptyPasses: Number.MAX_SAFE_INTEGER });

      const result = await resolve(intent, nlpMsAnswering(aiAmbiguous({ candidates: AI_ONE_SERVICE_CANDIDATES })), true);

      expect(result).toMatchObject({ resolved: false, refinementNeeded: true, ambiguous: true, candidates: AI_ONE_SERVICE_CANDIDATES });
      expectSchemaValid(result);
    });

    // Why the live test asserts the surgical resolution only when the deterministic one was returned: when both paths
    // resolve, the merge keeps the AI's service type and spec and checks only the operation
    // (mergeAIandRegexResultsInner, "ignore semantic differences"). The grounded location is still the deterministic one.
    test('both paths resolve but the AI names another service: the AI\'s service is kept, with no divergence warning', async () => {
      installKb({ secondDomain: true });
      const ai = aiResolved({
        constraints: { locationId: SYDNEY_ID, serviceType: 'load-balancing', serviceClass: 'gold', priority: 'high', redundancyRequired: false },
        specification: { specId: 'ispec-lb-001', specKey: 'load-balancer-spec', expressionIri: 'https://example.com/lb' },
      });

      const result = await resolve(intent, nlpMsAnswering(ai), true);

      expect(result).toMatchObject({
        resolved: true,
        specification: { specId: 'ispec-lb-001' },
        constraints: { serviceType: 'load-balancing', locationId: SYDNEY_ID },
      });
      expect((result.warnings ?? []).map((warning) => warning.reason)).not.toContain('DOMAIN_AMBIGUITY_DIVERGENCE');
    });
  });
});
