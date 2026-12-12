/**
 * OpenSpec change show-interpreted-query-and-reasoning-status, specs/resolution-reasoning-summary,
 * requirement "The result reports which resolution paths succeeded" (task 2.2): every row of the
 * Decision 2 truth table in design.md is one named test, first as a pure function of the AI outcome,
 * the deterministic snapshot and the returned result, then through the real handler so that every
 * exit of doIntentResolution is proven to record the snapshot.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import {
  buildReasoningSummary,
  snapshotDeterministic,
  type AiOutcome,
  type DeterministicSnapshot,
  type ReasoningSummary,
} from '../../../src/tools/intent-reasoning-summary.js';
import { getOperationCatalogue } from '../../../src/tools/operation-catalogue.js';
import { aiResolved, installKb, nlpMsAnswering, nlpMsFailing, nlpMsRejecting, resolve } from './helpers/reasoning-summary-harness.js';

type Operation = NonNullable<IntentResolutionResult['operation']>;

const operationOf = (operation: Operation['operation'], operationClass: Operation['operationClass'] = 'create'): Operation => ({
  service: 'ic-ms',
  operation,
  operationClass,
  inScope: true,
  confidence: 1,
  reason: 'defined',
});

const returned = (operation: Operation['operation'] = 'createIntent'): IntentResolutionResult => ({ resolved: true, operation: operationOf(operation) });

/** A snapshot of a deterministic result that resolved, grounded its location and classified createIntent. */
const snapshot = (overrides: Partial<DeterministicSnapshot> = {}): DeterministicSnapshot => ({
  resolved: true,
  operation: 'createIntent',
  serviceTypeConfidence: 1,
  locationStatus: 'grounded',
  namesLocation: true,
  ...overrides,
});

const summary = (aiOutcome: AiOutcome, deterministic: DeterministicSnapshot | undefined, final: IntentResolutionResult = returned()) =>
  buildReasoningSummary(aiOutcome, deterministic, final);

const ALL_GOOD = { deterministic: 'SUCCESS', operation: 'MATCHED', serviceType: 'MATCHED', location: 'GROUNDED' } as const;
const TYPO_SNAPSHOT = snapshot({ operation: 'unknown', locationStatus: 'unverified' });

describe('buildReasoningSummary: the Decision 2 truth table', () => {
  describe('the AI path and what the deterministic path did with a query it can resolve', () => {
    test('row 1: provider unavailable, deterministic resolved and grounded -> SKIPPED, everything else good', () => {
      expect(summary('not-run', snapshot())).toEqual({ semanticAi: 'SKIPPED', ...ALL_GOOD });
    });

    test('row 2: AI rejected or failed, deterministic resolved and grounded -> FAILED, everything else good', () => {
      expect(summary('failed', snapshot())).toEqual({ semanticAi: 'FAILED', ...ALL_GOOD });
    });

    test('row 3: AI ran but was unresolved, deterministic resolved and grounded -> FAILED, everything else good', () => {
      expect(summary('unresolved', snapshot())).toEqual({ semanticAi: 'FAILED', ...ALL_GOOD });
    });

    test('row 4: both resolved and agree -> everything SUCCESS and MATCHED and GROUNDED', () => {
      expect(summary('resolved', snapshot())).toEqual({ semanticAi: 'SUCCESS', ...ALL_GOOD });
    });

    test('row 5: both resolved, deterministic classified no verb and could not verify the location (crat lb in melb)', () => {
      expect(summary('resolved', TYPO_SNAPSHOT)).toEqual({
        semanticAi: 'SUCCESS',
        deterministic: 'FAILED',
        operation: 'DIVERGED',
        serviceType: 'MATCHED',
        location: 'NOT_GROUNDED',
      });
    });

    test.each([
      ['not run', 'not-run', 'SKIPPED'],
      ['failed', 'failed', 'FAILED'],
    ] as const)('row 6: AI %s, the returned result is the no-verb deterministic result -> operation DIVERGED, deterministic FAILED', (_label, aiOutcome, semanticAi) => {
      expect(summary(aiOutcome, TYPO_SNAPSHOT, returned('unknown'))).toEqual({
        semanticAi,
        deterministic: 'FAILED',
        operation: 'DIVERGED',
        serviceType: 'MATCHED',
        location: 'NOT_GROUNDED',
      });
    });
  });

  describe('the deterministic path found nothing, or stopped before establishing entity confidence', () => {
    test('row 7: AI resolved, deterministic unresolved but with entity confidence (confidence too low)', () => {
      const tooLow = snapshot({ resolved: false, serviceTypeConfidence: 0, locationStatus: 'unverified' });

      expect(summary('resolved', tooLow)).toEqual({
        semanticAi: 'SUCCESS',
        deterministic: 'FAILED',
        operation: 'MATCHED',
        serviceType: 'UNMATCHED',
        location: 'NOT_GROUNDED',
      });
    });

    test.each([
      ['no location', 'LOCATION_NOT_PROVIDED'],
      ['no specification', 'SPEC_NOT_FOUND'],
      ['an empty knowledge base', 'KB_UNAVAILABLE'],
      ['no service type', 'NO_SERVICE_TYPE'],
    ])('row 8: AI resolved, deterministic stopped on %s (%s) and carries no entity confidence', (_label, _reason) => {
      const stopped = snapshot({ resolved: false, serviceTypeConfidence: undefined, locationStatus: undefined });

      expect(summary('resolved', { ...stopped, namesLocation: false })).toEqual({
        semanticAi: 'SUCCESS',
        deterministic: 'FAILED',
        operation: 'MATCHED',
        serviceType: 'UNMATCHED',
        location: 'ABSENT',
      });
      expect(summary('resolved', { ...stopped, namesLocation: true })).toMatchObject({ serviceType: 'UNMATCHED', location: 'NOT_GROUNDED' });
    });

    test.each([
      ['with entity confidence', snapshot({ resolved: false, serviceTypeConfidence: 0, locationStatus: 'unverified' }), 'NOT_GROUNDED'],
      ['without entity confidence', snapshot({ resolved: false, serviceTypeConfidence: undefined, locationStatus: undefined, namesLocation: false }), 'ABSENT'],
    ] as const)('row 9: neither path resolved, deterministic %s -> both FAILED and the part statuses follow the same rules', (_label, deterministic, location) => {
      const result = summary('unresolved', deterministic);

      expect(result).toMatchObject({ semanticAi: 'FAILED', deterministic: 'FAILED', operation: 'MATCHED', serviceType: 'UNMATCHED', location });
    });
  });

  describe('the returned result, the operation and the service type', () => {
    test('row 10: the returned result has no operation -> operation omitted, deterministic FAILED', () => {
      const result = summary('resolved', snapshot(), { resolved: true });

      expect(result).toMatchObject({ semanticAi: 'SUCCESS', deterministic: 'FAILED', serviceType: 'MATCHED', location: 'GROUNDED' });
      expect(result).not.toHaveProperty('operation');
    });

    test('a partial alias service type (confidence 0.7) still counts as MATCHED', () => {
      expect(summary('resolved', snapshot({ serviceTypeConfidence: 0.7 }))).toEqual({ semanticAi: 'SUCCESS', ...ALL_GOOD });
    });

    test('a service type confidence of exactly 0 is UNMATCHED', () => {
      expect(summary('resolved', snapshot({ serviceTypeConfidence: 0 }))).toMatchObject({ serviceType: 'UNMATCHED', deterministic: 'FAILED' });
    });

    test('a returned operation that differs from the deterministic one is DIVERGED', () => {
      expect(summary('resolved', snapshot(), returned('submitExistingDraft'))).toMatchObject({ operation: 'DIVERGED', deterministic: 'FAILED' });
    });

    test('a deterministic result with no operation is DIVERGED, not MATCHED (fails closed)', () => {
      expect(summary('resolved', snapshot({ operation: undefined }))).toMatchObject({ operation: 'DIVERGED', deterministic: 'FAILED' });
    });

    test('when the AI answered and the deterministic result is unresolved, operation is compared with the returned one', () => {
      const unresolved = snapshot({ resolved: false });

      expect(summary('resolved', unresolved, returned('createIntent'))).toMatchObject({ operation: 'MATCHED' });
      expect(summary('resolved', unresolved, returned('submitExistingDraft'))).toMatchObject({ operation: 'DIVERGED' });
    });

    test('an absent location status falls back to the text: a named location is NOT_GROUNDED, none is ABSENT', () => {
      const noStatus = { locationStatus: undefined };

      expect(summary('resolved', snapshot({ ...noStatus, namesLocation: true }))).toMatchObject({ location: 'NOT_GROUNDED' });
      expect(summary('resolved', snapshot({ ...noStatus, namesLocation: false }))).toMatchObject({ location: 'ABSENT' });
    });

    test('an absent location fails the deterministic status, as the deterministic path itself does', () => {
      expect(summary('resolved', snapshot({ locationStatus: 'absent', namesLocation: false }))).toMatchObject({ location: 'ABSENT', deterministic: 'FAILED' });
    });
  });

  describe('omitted: the intent did not go through entity resolution', () => {
    test('no deterministic snapshot (too-short or missing query) -> no reasoning', () => {
      expect(summary('resolved', undefined)).toBeUndefined();
    });

    test.each([
      ['a read operation', operationOf('listIntents', 'read')],
      ['a destructive operation', operationOf('deleteIntent', 'destructive')],
      ['the authoring of a specification', operationOf('createSpecification')],
      ['the activation of a specification draft', operationOf('authorSpecDraft', 'conditional')],
    ])('%s -> no reasoning', (_label, operation) => {
      expect(summary('resolved', snapshot(), { resolved: true, operation })).toBeUndefined();
    });
  });

  // OpenSpec change summary-uses-catalogue-class-and-dry-run-status (issue #285), requirement "A read or destructive result is
  // recognised by the catalogue class of its operation". The catalogue's class for every operation is written out here, not read
  // from the code under test; the guard below fails when the catalogue and this table drift apart.
  describe('a read or destructive result is recognised by the catalogue class of its operation, not by its label (issue #285)', () => {
    const NO_SUMMARY: Array<[Operation['operation'], Operation['operationClass']]> = [
      ['listIntents', 'read'],
      ['getIntent', 'read'],
      ['listIntentReports', 'read'],
      ['getIntentReport', 'read'],
      ['listSpecifications', 'read'],
      ['getSpecification', 'read'],
      ['getDraft', 'read'],
      ['deleteIntent', 'destructive'],
      ['retireSpecification', 'destructive'],
      ['deleteDraft', 'destructive'],
      ['createSpecification', 'create'],
      ['authorSpecDraft', 'conditional'],
      ['replaceDraft', 'conditional'],
    ];
    const SUMMARISED: Array<[Operation['operation'], Operation['operationClass']]> = [
      ['createIntent', 'create'],
      ['replaceIntent', 'conditional'],
      ['submitExistingDraft', 'conditional'],
    ];
    const READ_OR_DESTRUCTIVE = NO_SUMMARY.filter(([, operationClass]) => operationClass === 'read' || operationClass === 'destructive');
    // A label that is not the operation's class: the one a broken class becomes (#271, #275), a valid class that is wrong, and
    // one outside the vocabulary.
    const WRONG_LABELS: Array<[string, Operation['operationClass']]> = [
      ['unknown', 'unknown'],
      ['a wrong valid class', 'create'],
      ['outside the vocabulary', 'not-a-class' as never],
    ];

    test('guard: the table holds every catalogued operation with the catalogue class, and nothing else', () => {
      const catalogue = getOperationCatalogue();
      const table = [...NO_SUMMARY, ...SUMMARISED];

      expect(table.map(([operation]) => operation).sort()).toEqual([...catalogue.keys()].sort());
      for (const [operation, operationClass] of table) expect(catalogue.get(operation)?.safetyClass, operation).toBe(operationClass);
    });

    test.each(NO_SUMMARY)('honest, unchanged: %s labelled %s -> no reasoning', (operation, operationClass) => {
      expect(summary('resolved', snapshot(), { resolved: true, operation: operationOf(operation, operationClass) })).toBeUndefined();
    });

    test.each(SUMMARISED)('honest, unchanged: %s labelled %s -> a reasoning block', (operation, operationClass) => {
      expect(summary('resolved', snapshot(), { resolved: true, operation: operationOf(operation, operationClass) })).toMatchObject({ semanticAi: 'SUCCESS' });
    });

    test.each(READ_OR_DESTRUCTIVE.flatMap(([operation]) => WRONG_LABELS.map(([label, operationClass]) => [operation, label, operationClass] as const)))(
      '%s with a label that is %s -> no reasoning (the catalogue class decides)',
      (operation, _label, operationClass) => {
        expect(summary('resolved', snapshot(), { resolved: true, operation: operationOf(operation, operationClass) })).toBeUndefined();
      }
    );

    test.each(SUMMARISED.flatMap(([operation]) => (['read', 'destructive'] as const).map((operationClass) => [operation, operationClass] as const)))(
      '%s labelled %s (a write labelled as one that is skipped) -> a reasoning block (the catalogue class decides)',
      (operation, operationClass) => {
        expect(summary('resolved', snapshot(), { resolved: true, operation: operationOf(operation, operationClass) })).toMatchObject({ semanticAi: 'SUCCESS' });
      }
    );

    test.each([
      ['unknown', 'read', undefined],
      ['unknown', 'destructive', undefined],
      ['an invented name', 'read', undefined],
      ['an invented name', 'destructive', undefined],
      ['unknown', 'unknown', 'a block'],
      ['an invented name', 'create', 'a block'],
    ] as const)('an operation the catalogue does not hold (%s) falls back to the label: %s -> %s', (name, operationClass, expected) => {
      const operation = operationOf(name === 'unknown' ? 'unknown' : ('getEverything' as never), operationClass);
      const result = summary('resolved', snapshot(), { resolved: true, operation });

      if (expected === undefined) expect(result).toBeUndefined();
      else expect(result).toMatchObject({ semanticAi: 'SUCCESS' });
    });
  });

  test('the summary has exactly the five documented keys when an operation is returned', () => {
    expect(Object.keys(summary('resolved', snapshot()) as ReasoningSummary).sort()).toEqual(['deterministic', 'location', 'operation', 'semanticAi', 'serviceType']);
  });
});

describe('snapshotDeterministic', () => {
  test('keeps resolved, operation, service type confidence and location status, plus whether the text names a location', () => {
    const result: IntentResolutionResult = {
      resolved: true,
      operation: operationOf('createIntent'),
      entityConfidence: { location: 1, serviceType: 0.7, spec: 1, locationStatus: 'grounded' },
      warnings: [{ code: 'VALIDATION_WARNING', reason: 'X', message: 'm', httpStatus: 200 }],
    };

    expect(snapshotDeterministic(result, true)).toEqual({
      resolved: true,
      operation: 'createIntent',
      serviceTypeConfidence: 0.7,
      locationStatus: 'grounded',
      namesLocation: true,
    });
  });

  test('a result with no entity confidence and no operation leaves those parts undefined', () => {
    expect(snapshotDeterministic({ resolved: false }, false)).toEqual({
      resolved: false,
      operation: undefined,
      serviceTypeConfidence: undefined,
      locationStatus: undefined,
      namesLocation: false,
    });
  });

  test('is a copy of plain values: later changes to the result do not change it', () => {
    const result: IntentResolutionResult = { resolved: true, operation: operationOf('createIntent'), entityConfidence: { location: 1, serviceType: 1, spec: 1, locationStatus: 'grounded' } };

    const taken = snapshotDeterministic(result, true);
    result.resolved = false;
    result.operation!.operation = 'submitExistingDraft';
    result.entityConfidence!.serviceType = 0;

    expect(taken).toMatchObject({ resolved: true, operation: 'createIntent', serviceTypeConfidence: 1 });
  });
});

const TYPED_INTENT = 'create surgical slice in Sydney';
const TYPO_INTENT = 'crat surgical slice in Sydni';
const UNRESOLVED_AI = { resolved: false, errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'Unknown.', httpStatus: 422 }] };
const SPEC_INTENT = 'create an intent specification for surgical slice';
const DELETE_INTENT = 'delete intent 958c5c98-1f83-4b53-ac83-7244fa9e4800';
const READ_INTENT = 'show me all surgical slices';

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

describe('resolveIntent: reasoning on every exit of the resolution pipeline', () => {
  describe('Positive Cases: a query the deterministic path resolves', () => {
    test('AI provider unavailable -> SKIPPED, deterministic SUCCESS', async () => {
      const result = await resolve(TYPED_INTENT, null);

      expect(result.reasoning).toEqual({ semanticAi: 'SKIPPED', ...ALL_GOOD });
    });

    test('AI rejected -> FAILED, deterministic SUCCESS', async () => {
      const result = await resolve(TYPED_INTENT, nlpMsRejecting());

      expect(result.reasoning).toEqual({ semanticAi: 'FAILED', ...ALL_GOOD });
    });

    test('AI returned a failed result -> FAILED, deterministic SUCCESS', async () => {
      const result = await resolve(TYPED_INTENT, nlpMsFailing());

      expect(result.reasoning).toEqual({ semanticAi: 'FAILED', ...ALL_GOOD });
    });

    test('AI returned an unresolved result -> FAILED, deterministic SUCCESS, the result falls back to the deterministic one', async () => {
      const result = await resolve(TYPED_INTENT, nlpMsAnswering(UNRESOLVED_AI));

      expect(result.reasoning).toEqual({ semanticAi: 'FAILED', ...ALL_GOOD });
      expect(result.warnings).toContainEqual(expect.objectContaining({ reason: 'AI_PATH_FAILED' }));
    });

    test('both resolved and agreeing -> every status good', async () => {
      const result = await resolve(TYPED_INTENT, nlpMsAnswering(aiResolved()));

      expect(result.reasoning).toEqual({ semanticAi: 'SUCCESS', ...ALL_GOOD });
      expect(result.dispatch?.ready).toBe(true);
    });

    test('a partial alias (create surgical slices in Sydney) still counts as a matched service type', async () => {
      const result = await resolve('create surgical slices in Sydney', null);

      expect(result.reasoning).toMatchObject({ serviceType: 'MATCHED', deterministic: 'SUCCESS' });
    });
  });

  describe('Positive Cases: a query only the AI path resolves', () => {
    test('both resolved, deterministic classified no verb and could not verify the location -> DIVERGED and NOT_GROUNDED', async () => {
      const result = await resolve(TYPO_INTENT, nlpMsAnswering(aiResolved()));

      expect(result.reasoning).toEqual({ semanticAi: 'SUCCESS', deterministic: 'FAILED', operation: 'DIVERGED', serviceType: 'MATCHED', location: 'NOT_GROUNDED' });
      expect(result.dispatch?.ready).toBe(false);
    });

    test.each([
      ['not available', null, 'SKIPPED'],
      ['rejected', nlpMsRejecting(), 'FAILED'],
      ['failed', nlpMsFailing(), 'FAILED'],
    ] as const)('the AI path %s and the returned result is the no-verb deterministic result -> DIVERGED, deterministic FAILED', async (_label, nlpMs, semanticAi) => {
      const result = await resolve(TYPO_INTENT, nlpMs);

      expect(result.reasoning).toEqual({ semanticAi, deterministic: 'FAILED', operation: 'DIVERGED', serviceType: 'MATCHED', location: 'NOT_GROUNDED' });
    });

    test('AI resolved and the deterministic path stopped for want of a location -> UNMATCHED and ABSENT', async () => {
      const result = await resolve('create surgical slice', nlpMsAnswering(aiResolved({ constraints: { locationId: '', serviceType: 'surgical-connectivity', serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true } })));

      expect(result.reasoning).toEqual({ semanticAi: 'SUCCESS', deterministic: 'FAILED', operation: 'MATCHED', serviceType: 'UNMATCHED', location: 'ABSENT' });
      expect(result.warnings).toContainEqual(expect.objectContaining({ reason: 'DETERMINISTIC_PATH_FAILED' }));
    });

    test('neither path resolved -> both FAILED, part statuses by the same rules', async () => {
      const noLocation = { resolved: false, errors: [{ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED', message: 'No location.', httpStatus: 422 }] };

      const result = await resolve('create surgical slice', nlpMsAnswering(noLocation));

      expect(result.resolved).toBe(false);
      expect(result.reasoning).toEqual({ semanticAi: 'FAILED', deterministic: 'FAILED', operation: 'MATCHED', serviceType: 'UNMATCHED', location: 'ABSENT' });
    });

    test('a rescued location: the replacing deterministic result is what the statuses describe', async () => {
      // The first deterministic pass finds nothing, the AI refuses on confidence with no location, and the
      // post-resolution location check re-runs the deterministic path, which now resolves and grounds Sydney.
      installKb({ emptyPasses: 1 });
      const aiRefusal = { ...UNRESOLVED_AI, entityConfidence: { location: 0, serviceType: 1, spec: 1 } };

      const result = await resolve(TYPED_INTENT, nlpMsAnswering(aiRefusal));

      expect(result.resolved).toBe(true);
      expect(result.entityConfidence?.locationStatus).toBe('grounded');
      expect(result.reasoning).toEqual({ semanticAi: 'FAILED', ...ALL_GOOD });
    });
  });

  describe('Negative Cases: no reasoning block', () => {
    test.each([
      ['a read operation, AI unavailable', READ_INTENT, null],
      ['a destructive operation, AI unavailable', DELETE_INTENT, null],
      ['the authoring of a specification, AI unavailable', SPEC_INTENT, null],
      ['the authoring of a specification, AI available (it never runs)', SPEC_INTENT, nlpMsRejecting()],
      ['a too-short query', 'abc', null],
      ['a too-short query, AI available', 'abc', nlpMsAnswering(aiResolved())],
      ['a missing query', '', null],
    ])('%s', async (_label, intent, nlpMs) => {
      const result = await resolve(intent, nlpMs);

      expect(result.reasoning).toBeUndefined();
    });

    test('a read operation the AI answers carries no reasoning', async () => {
      const read = aiResolved({
        operation: { service: 'ic-ms', operation: 'listIntents', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined' },
        constraints: undefined,
        specification: undefined,
      });

      const result = await resolve(READ_INTENT, nlpMsAnswering(read));

      expect(result.operation?.operationClass).toBe('read');
      expect(result.reasoning).toBeUndefined();
    });
  });
});

describe('the output schema accepts the new fields and stays permissive without them', () => {
  const schema = z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA);
  const full = { semanticAi: 'SUCCESS', deterministic: 'FAILED', operation: 'DIVERGED', serviceType: 'MATCHED', location: 'NOT_GROUNDED' };

  test('a result without any of the three fields is still valid', () => {
    expect(schema.safeParse({ resolved: true }).success).toBe(true);
  });

  test('a result with all three fields is valid and the parse keeps them', () => {
    const parsed = schema.safeParse({ resolved: true, interpretedQuery: 'create lb in melbourne', interpretedQueryVerified: false, reasoning: full });

    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ resolved: true, interpretedQuery: 'create lb in melbourne', interpretedQueryVerified: false, reasoning: full });
  });

  test('reasoning without operation is valid, and each documented value is accepted', () => {
    const withoutOperation = { semanticAi: 'SUCCESS', deterministic: 'FAILED', serviceType: 'MATCHED', location: 'NOT_GROUNDED' };
    expect(schema.safeParse({ resolved: true, reasoning: withoutOperation }).data).toEqual({ resolved: true, reasoning: withoutOperation });
    for (const semanticAi of ['SUCCESS', 'FAILED', 'SKIPPED']) expect(schema.safeParse({ resolved: true, reasoning: { ...full, semanticAi } }).success).toBe(true);
    for (const location of ['GROUNDED', 'NOT_GROUNDED', 'ABSENT']) expect(schema.safeParse({ resolved: true, reasoning: { ...full, location } }).success).toBe(true);
  });

  test.each([
    ['an unknown semanticAi value', { ...full, semanticAi: 'MAYBE' }],
    ['an unknown location value', { ...full, location: 'GROUNDED_ISH' }],
    ['SKIPPED as the deterministic status', { ...full, deterministic: 'SKIPPED' }],
    ['a missing serviceType', { ...full, serviceType: undefined }],
  ])('rejects %s', (_label, reasoning) => {
    expect(schema.safeParse({ resolved: true, reasoning }).success).toBe(false);
  });

  test('rejects a verified flag that is not a boolean', () => {
    expect(schema.safeParse({ resolved: true, interpretedQuery: 'x', interpretedQueryVerified: 'yes' }).success).toBe(false);
  });
});
