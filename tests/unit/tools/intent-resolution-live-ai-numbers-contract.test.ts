/**
 * GitHub issue #296: where the numbers come from that the live integration tests asserted, and what the service
 * guarantees about each. Run through the real handler with the shared scripted-AI harness, one case per AI answer, so a
 * change that breaks a guarantee fails here every time, and the live tests assert only what is guaranteed.
 *
 *  - The overall `confidence` of a resolved result is the AI's own number below 0.95: the merge sets 1 only when both
 *    paths report at least 0.95 (intent-resolution-1 "resolves surgical slice in Sydney", intent-resolution-8).
 *  - A known location is grounded at 1 whatever number the AI writes (intent-resolution-1).
 *  - The operation of an explicit verb is the deterministic classification when the two paths agree; the AI's own is
 *    kept only with an OPERATION_DIVERGENCE warning, which withholds dispatch (intent-resolution-8).
 *  - A location the knowledge base does not know flows through unverified at 0.85. The AI's own number is kept when it
 *    is not lower, with the AI's own id (LOCATION_DIVERGENCE when the ids differ); a lower number is raised to 0.85
 *    (intent-resolution-location-type, intent-resolution-2).
 *  - For an unrelated intent the deterministic path answers SPEC_NOT_FOUND, so a CONFIDENCE_TOO_LOW is the AI's own
 *    failure and any `confidence` on it is the AI's own number (intent-edge-cases-2 "rejects entirely unrelated intent").
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { aiResolved, installKb, nlpMsAnswering, nlpMsFailing, resolve, SYDNEY_ID } from './helpers/reasoning-summary-harness.js';
import { expectSchemaValid } from './helpers/operation-candidates-harness.js';

const KNOWN_LOCATION_INTENT = 'create surgical slice in Sydney';
const UNKNOWN_LOCATION = 'Nowhereville';
const UNKNOWN_LOCATION_INTENT = `create surgical slice in ${UNKNOWN_LOCATION}`;
const UNRELATED_INTENT = 'what is the weather in London today';

/** The deterministic classification of an explicit "create". */
const DETERMINISTIC_CREATE = { operation: 'createIntent', confidence: 1, reason: 'defined' };

const reasonsOf = (result: IntentResolutionResult): string[] => (result.warnings ?? []).map((warning) => warning.reason);

/** An AI answer that resolves the canned domain with its own entity numbers and, optionally, its own location id. */
function aiWithNumbers(entityConfidence: Record<string, number>, locationId = SYDNEY_ID): Record<string, unknown> {
  const base = aiResolved();
  return {
    ...base,
    confidence: Math.min(...Object.values(entityConfidence)),
    entityConfidence,
    constraints: { ...(base.constraints as Record<string, unknown>), locationId },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

describe('the overall confidence and the location number of a known location (issue #296)', () => {
  describe('Positive Cases', () => {
    test('the AI reports every number at 1: the overall confidence is 1, the location grounded at 1', async () => {
      const result = await resolve(KNOWN_LOCATION_INTENT, nlpMsAnswering(aiWithNumbers({ location: 1, serviceType: 1, spec: 1 })), true);

      expect(result).toMatchObject({ resolved: true, confidence: 1, entityConfidence: { location: 1, locationStatus: 'grounded' } });
      expectSchemaValid(result);
    });
  });

  describe('Negative Cases', () => {
    test.each([
      ['a service-type number of 0.9', 0.9, { location: 1, serviceType: 0.9, spec: 1 }],
      ['0.7 for every entity', 0.7, { location: 0.7, serviceType: 0.7, spec: 0.7 }],
    ])('the AI reports %s: the overall confidence is the AI\'s own %s, while the known location is still grounded at 1', async (_label, overall, entityConfidence) => {
      const result = await resolve(KNOWN_LOCATION_INTENT, nlpMsAnswering(aiWithNumbers(entityConfidence)), true);

      expect(result).toMatchObject({ resolved: true, confidence: overall, entityConfidence: { location: 1, locationStatus: 'grounded' } });
    });
  });
});

describe('the operation of an explicit create verb (issue #296)', () => {
  describe('Positive Cases', () => {
    test('the AI agrees on the operation with its own number and reason: the deterministic classification replaces them', async () => {
      const aiOperation = { ...(aiResolved().operation as Record<string, unknown>), confidence: 0.6, reason: 'inferred' };

      const result = await resolve(KNOWN_LOCATION_INTENT, nlpMsAnswering(aiResolved({ operation: aiOperation })), true);

      expect(result).toMatchObject({ resolved: true, operation: DETERMINISTIC_CREATE, dispatch: { ready: true } });
      expect(reasonsOf(result)).not.toContain('OPERATION_DIVERGENCE');
    });
  });

  describe('Negative Cases', () => {
    test('the AI names another operation: its own is kept, with OPERATION_DIVERGENCE, and dispatch is withheld', async () => {
      const aiOperation = { service: 'ic-ms', operation: 'replaceIntent', operationClass: 'create', inScope: true, confidence: 0.6, reason: 'defined' };

      const result = await resolve(KNOWN_LOCATION_INTENT, nlpMsAnswering(aiResolved({ operation: aiOperation })), true);

      expect(result).toMatchObject({ resolved: true, operation: { operation: 'replaceIntent', confidence: 0.6 }, dispatch: { ready: false } });
      expect(reasonsOf(result)).toContain('OPERATION_DIVERGENCE');
    });
  });
});

describe('a location the knowledge base does not know (issue #296)', () => {
  /** Holds on every row: the deterministic path's status and floor, and the gate that withholds dispatch. */
  function expectUnverifiedFlowThrough(result: IntentResolutionResult): void {
    expect(result).toMatchObject({ resolved: true, entityConfidence: { locationStatus: 'unverified' }, dispatch: { ready: false } });
    expect(result.entityConfidence?.location).toBeGreaterThanOrEqual(0.85);
    expect(reasonsOf(result)).toContain('LOCATION_NOT_GROUNDED');
    expectSchemaValid(result);
  }

  describe('Positive Cases', () => {
    test.each([
      ['the deterministic 0.85 and the same id', 0.85, UNKNOWN_LOCATION, 0.85, UNKNOWN_LOCATION],
      ['a lower number and the same id: raised to the deterministic 0.85', 0.5, UNKNOWN_LOCATION, 0.85, UNKNOWN_LOCATION],
      ['a lower number and its own id: the deterministic number and id', 0.5, 'Nowhere Ville', 0.85, UNKNOWN_LOCATION],
    ])('the AI writes %s', async (_label, aiLocation, aiLocationId, location, locationId) => {
      const ai = aiWithNumbers({ location: aiLocation, serviceType: 1, spec: 1 }, aiLocationId);

      const result = await resolve(UNKNOWN_LOCATION_INTENT, nlpMsAnswering(ai), true);

      expectUnverifiedFlowThrough(result);
      expect(result).toMatchObject({ entityConfidence: { location }, constraints: { locationId } });
      expect(reasonsOf(result).includes('LOCATION_DIVERGENCE')).toBe(aiLocationId !== UNKNOWN_LOCATION);
    });

    test('the AI path fails: the deterministic 0.85 and id', async () => {
      const result = await resolve(UNKNOWN_LOCATION_INTENT, nlpMsFailing(), true);

      expectUnverifiedFlowThrough(result);
      expect(result).toMatchObject({ entityConfidence: { location: 0.85 }, constraints: { locationId: UNKNOWN_LOCATION } });
    });
  });

  describe('Negative Cases', () => {
    test.each([
      ['a higher number: the AI\'s own is kept', 0.9, UNKNOWN_LOCATION, false],
      ['its own id at 0.85: the AI\'s own id is kept, with LOCATION_DIVERGENCE', 0.85, 'Nowhere Ville', true],
    ])('the AI writes %s, so neither the number nor the id can be asserted exactly', async (_label, aiLocation, aiLocationId, divergence) => {
      const ai = aiWithNumbers({ location: aiLocation, serviceType: 1, spec: 1 }, aiLocationId);

      const result = await resolve(UNKNOWN_LOCATION_INTENT, nlpMsAnswering(ai), true);

      expectUnverifiedFlowThrough(result);
      expect(result).toMatchObject({ entityConfidence: { location: aiLocation }, constraints: { locationId: aiLocationId } });
      expect(reasonsOf(result).includes('LOCATION_DIVERGENCE')).toBe(divergence);
    });
  });
});

describe('an intent unrelated to every service (issue #296)', () => {
  const aiTooLow = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    resolved: false,
    refinementNeeded: true,
    guidance: 'No service matches.',
    errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'No service matches.', httpStatus: 422 }],
    ...extra,
  });

  describe('Positive Cases', () => {
    test('the AI path fails: the deterministic answer is SPEC_NOT_FOUND, not CONFIDENCE_TOO_LOW', async () => {
      const result = await resolve(UNRELATED_INTENT, nlpMsFailing(), true);

      expect(result).toMatchObject({ resolved: false, refinementNeeded: true, errors: [{ reason: 'SPEC_NOT_FOUND' }] });
    });
  });

  describe('Negative Cases', () => {
    test('the AI fails it with CONFIDENCE_TOO_LOW and its own number: the number is returned as the AI wrote it, above the 0.3 floor', async () => {
      const ai = aiTooLow({ confidence: 0.5, entityConfidence: { location: 1, serviceType: 0, spec: 0 } });

      const result = await resolve(UNRELATED_INTENT, nlpMsAnswering(ai), true);

      expect(result).toMatchObject({ resolved: false, confidence: 0.5, errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW' }] });
    });
  });
});
