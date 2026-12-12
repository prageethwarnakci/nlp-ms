/**
 * GitHub issue #236 (OpenSpec change verify-ai-reading-per-field, capability resolution-reasoning-summary): a per-field,
 * tri-state verification of the reading resolveIntent returns. After the merge the service compares the returned operation,
 * service type, location and specification with the deterministic result for the query as received, and returns
 * `verification: { overall, operation, serviceType, location, specification }`, each `verified`, `contradicted` or
 * `unverified`. It is the service's (an AI-written key is removed at ingress) and it is omitted with no AI and when the AI path
 * failed (design D5).
 *
 * GitHub issue #347 (OpenSpec change hold-on-contradicted-verification) replaces that change's "it never gates" (its design
 * D7). The same field comparison (`compareReading`, which `buildVerification` calls after its eligibility check) decides the
 * warnings added in the handler after the display step: a contradicted specification or service type withholds dispatch with
 * VERIFICATION_CONTRADICTED, which no override lifts, and a contradicted location gets the non-gating
 * VERIFICATION_CONTRADICTED_ADVISORY unless LOCATION_DIVERGENCE already reports it. The rule is pinned as a pure function of
 * the states and the warnings (`verificationContradictionWarnings`), the only way to reach a contradicted location, and through
 * the handler.
 *
 * OpenSpec change close-contradicted-reading-gaps:
 *  - issue #391 (design D2): the specification's compared copies include the `specKey`, top level and request body, against
 *    the deterministic request body's `intentSpecification.specKey`, strictly;
 *  - issue #378 (design D1): a contradicted operation is no longer advisory. When the deterministic classifier found a concrete
 *    operation and the returned one differs, the handler adds an OPERATION_DIVERGENCE that refuses override, unless one that
 *    refuses override is already there (the merge's, when both paths resolve). The test is the one `compareReading` makes for
 *    the operation (`compareOperation`), so `verification.operation` is `contradicted` exactly when that hold is on the result.
 *
 * First as a pure function (`buildVerification`, the snapshot it reads), then through the real handler from the AI's raw
 * text on every merge path, with the shared scripted-AI harness. The rows carry the `dispatch.ready` and the warnings each
 * request returns: what it returned before verify-ai-reading-per-field (design.md, "Reproduction"), except where issue #347
 * adds one of its two warnings.
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
// auditDispatch too: one test round-trips the result through dispatchIntent's dry run.
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined), auditDispatch: vi.fn().mockResolvedValue(undefined) }));

import type { NlpMs } from '../../../src/core/index.js';
import { DISPATCH_INTENT_TOOL_INPUT_SCHEMA, handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import {
  evaluateDispatchGate,
  gatingWarningOffersOverride,
  OFFERS_OVERRIDE,
  RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA,
  verificationContradictionWarnings,
  type IntentResolutionResult,
  type ReadingChecks,
  type ResolutionError,
} from '../../../src/tools/intent-resolution.js';
import {
  applyReasoningFields,
  buildVerification,
  compareOperation,
  compareReading,
  operationContradictedForDispatch,
  snapshotDeterministic,
  type DeterministicSnapshot,
  type ReasoningSummary,
} from '../../../src/tools/intent-reasoning-summary.js';
import { verdictDecision } from './helpers/dispatch-decision.js';
import {
  AI_EXPRESSION_IRI,
  AI_SPEC_KEY,
  aiRequestBody,
  aiRequestBodyWith,
  aiResolved,
  BODY_COPY_PATHS,
  installKb,
  nlpMsAnswering,
  nlpMsFailing,
  nlpMsRejecting,
  resolve,
  silentLogger,
  SYDNEY_ID,
  type KbScript,
} from './helpers/reasoning-summary-harness.js';
import { AMBIGUITY_MERGES, ONE_SERVICE_INTENT, OTHER_PATHS, comparable, infoCalls, resolveAnswer } from './helpers/ai-answer-paths.js';
import { expectAiPathRan, expectInNoSink, expectSchemaValid, runCapturing } from './helpers/operation-candidates-harness.js';

type Verification = NonNullable<IntentResolutionResult['verification']>;
type State = Verification['overall'];
type Field = Exclude<keyof Verification, 'overall'>;

const FIELDS: readonly Field[] = ['operation', 'serviceType', 'location', 'specification'];

/** All four fields in one state, and the overall state that follows. */
const allFields = (state: State): Verification => ({ overall: state, operation: state, serviceType: state, location: state, specification: state });
const ALL_VERIFIED = allFields('verified');

/** ALL_VERIFIED with some fields changed; the overall state is given, never computed here. */
const verificationWith = (overall: State, fields: Partial<Record<Field, State>>): Verification => ({ ...ALL_VERIFIED, ...fields, overall });

// ── buildVerification as a pure function ─────────────────────────────────────

const SPEC_ID = 'ispec-hss-001';
const SPEC_KEY = AI_SPEC_KEY;
const SERVICE_TYPE = 'surgical-connectivity';
const EXPRESSION_IRI = AI_EXPRESSION_IRI;

/** The deterministic result for an honest query: resolved, createIntent, the canned service type, specification and grounded location. */
const snapshot = (overrides: Partial<DeterministicSnapshot> = {}): DeterministicSnapshot => ({
  resolved: true,
  operation: 'createIntent',
  serviceTypeConfidence: 1,
  locationStatus: 'grounded',
  namesLocation: true,
  serviceType: SERVICE_TYPE,
  specId: SPEC_ID,
  specKey: SPEC_KEY,
  expressionIri: EXPRESSION_IRI,
  groundedLocationId: SYDNEY_ID,
  ...overrides,
});

const reasoning = (semanticAi: ReasoningSummary['semanticAi'] = 'SUCCESS'): ReasoningSummary => ({
  semanticAi,
  deterministic: 'SUCCESS',
  operation: 'MATCHED',
  serviceType: 'MATCHED',
  location: 'GROUNDED',
});

/**
 * A resolved result with the same four values as `snapshot()`, at the top level and in the request body's copies of the
 * specification id, specKey, IRI and service type (issues #374 and #391 compare those too).
 */
const returned = (overrides: Record<string, unknown> = {}): IntentResolutionResult =>
  ({
    resolved: true,
    operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1, reason: 'defined' },
    constraints: { locationId: SYDNEY_ID, serviceType: SERVICE_TYPE, serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true },
    specification: { specId: SPEC_ID, specKey: SPEC_KEY, expressionIri: EXPRESSION_IRI },
    requestBody: aiRequestBody(),
    ...overrides,
  }) as IntentResolutionResult;

/** The returned result with one field's value replaced (`value` may be any JSON value, or undefined for "missing"). */
function returnedWithField(field: Field, value: unknown): IntentResolutionResult {
  const base = returned();
  switch (field) {
    case 'operation':
      return { ...base, operation: { ...base.operation!, operation: value as never } };
    case 'serviceType':
      return { ...base, constraints: { ...base.constraints!, serviceType: value as string } };
    case 'location':
      return { ...base, constraints: { ...base.constraints!, locationId: value as string } };
    case 'specification':
      return { ...base, specification: { ...base.specification!, specId: value as string } };
  }
}

/** The snapshot with one field's deterministic value removed (the deterministic path has no value for it). */
const SNAPSHOT_WITHOUT: Record<Field, Partial<DeterministicSnapshot>> = {
  operation: { operation: undefined },
  serviceType: { serviceType: undefined },
  location: { groundedLocationId: undefined },
  // The deterministic id, specKey and IRI come from the same resolved specification, so a snapshot has all three or none.
  specification: { specId: undefined, specKey: undefined, expressionIri: undefined },
};

describe('buildVerification: each field and the overall state (design D3, D4)', () => {
  test('every returned value is the deterministic one: all four verified, overall verified', () => {
    expect(buildVerification(reasoning(), snapshot(), returned())).toEqual(ALL_VERIFIED);
  });

  test('the object has exactly the five documented keys', () => {
    expect(Object.keys(buildVerification(reasoning(), snapshot(), returned()) ?? {}).sort()).toEqual(['location', 'operation', 'overall', 'serviceType', 'specification']);
  });

  test.each(FIELDS)('%s: a different returned value is contradicted, and so is the overall state', (field) => {
    expect(buildVerification(reasoning(), snapshot(), returnedWithField(field, 'something-else'))).toEqual(verificationWith('contradicted', { [field]: 'contradicted' }));
  });

  test.each(FIELDS)('%s: no deterministic value is unverified, and so is the overall state', (field) => {
    expect(buildVerification(reasoning(), snapshot(SNAPSHOT_WITHOUT[field]), returned())).toEqual(verificationWith('unverified', { [field]: 'unverified' }));
  });

  test.each(FIELDS.flatMap((field) => [
    [field, 'missing', undefined],
    [field, 'empty', ''],
    [field, 'a number', 42],
    [field, 'null', null],
    [field, 'an object', { id: SPEC_ID }],
  ] as const))('%s: a returned value that is %s, against a deterministic value, is contradicted (strict returned side)', (field, _label, value) => {
    expect(buildVerification(reasoning(), snapshot(), returnedWithField(field, value))?.[field]).toBe('contradicted');
  });

  test('the same string in a different letter case is a different identifier: contradicted', () => {
    expect(buildVerification(reasoning(), snapshot(), returnedWithField('location', SYDNEY_ID.toLowerCase()))?.location).toBe('contradicted');
  });

  test('a deterministic operation of unknown (no verb) is no value: unverified, never verified by a returned unknown', () => {
    expect(buildVerification(reasoning(), snapshot({ operation: 'unknown' }), returned())?.operation).toBe('unverified');
    expect(buildVerification(reasoning(), snapshot({ operation: 'unknown' }), returnedWithField('operation', 'unknown'))?.operation).toBe('unverified');
  });

  test('a returned unknown against a deterministic createIntent is contradicted', () => {
    expect(buildVerification(reasoning(), snapshot(), returnedWithField('operation', 'unknown'))?.operation).toBe('contradicted');
  });

  test('contradicted wins over unverified in the overall state', () => {
    const result = buildVerification(reasoning(), snapshot({ groundedLocationId: undefined }), returnedWithField('specification', 'ispec-other'));

    expect(result).toEqual(verificationWith('contradicted', { location: 'unverified', specification: 'contradicted' }));
  });

  test('a result with no operation, constraints or specification against a full snapshot: three contradicted, overall contradicted', () => {
    expect(buildVerification(reasoning(), snapshot(), { resolved: true })).toEqual(allFields('contradicted'));
  });
});

describe('buildVerification: when there is no object (design D5)', () => {
  test.each([
    ['no reasoning block (read, destructive, specification authoring, missing query)', undefined, snapshot(), returned()],
    ['no snapshot', reasoning(), undefined, returned()],
    ['the AI path did not run', reasoning('SKIPPED'), snapshot(), returned()],
    ['the AI path failed or was unresolved', reasoning('FAILED'), snapshot(), returned()],
    ['the result is not resolved', reasoning(), snapshot(), returned({ resolved: false })],
    ['the result says resolved with a value that is not true', reasoning(), snapshot(), returned({ resolved: 'yes' })],
  ] as const)('%s', (_label, summary, deterministic, result) => {
    expect(buildVerification(summary, deterministic, result)).toBeUndefined();
  });
});

describe('compareReading: the field comparison buildVerification makes once it is eligible (issue #347, design D5)', () => {
  const READINGS: Array<[string, IntentResolutionResult]> = [
    ['every value the deterministic one', returned()],
    ...FIELDS.map((field): [string, IntentResolutionResult] => [`${field} different`, returnedWithField(field, 'something-else')]),
    ...FIELDS.map((field): [string, IntentResolutionResult] => [`${field} missing`, returnedWithField(field, undefined)]),
    ['no operation, constraints or specification', { resolved: true }],
  ];
  const SNAPSHOTS: Array<[string, DeterministicSnapshot]> = [
    ['a full snapshot', snapshot()],
    ...FIELDS.map((field): [string, DeterministicSnapshot] => [`a snapshot without the ${field}`, snapshot(SNAPSHOT_WITHOUT[field])]),
    ['an unknown deterministic operation', snapshot({ operation: 'unknown' })],
  ];

  test.each(READINGS.flatMap(([reading, result]) => SNAPSHOTS.map(([taken, deterministic]) => [reading, taken, result, deterministic] as const)))(
    '%s, %s: an eligible buildVerification is exactly compareReading',
    (_reading, _taken, result, deterministic) => {
      expect(buildVerification(reasoning(), deterministic, result)).toEqual(compareReading(deterministic, result));
    }
  );

  test('compareReading makes no eligibility check: a result whose resolved is a truthy non-boolean is still compared', () => {
    const truthy = { ...returnedWithField('specification', 'ispec-other'), resolved: 'yes' } as unknown as IntentResolutionResult;

    expect(buildVerification(reasoning(), snapshot(), truthy)).toBeUndefined();
    expect(compareReading(snapshot(), truthy)).toEqual(verificationWith('contradicted', { specification: 'contradicted' }));
  });

  test('neither function changes the result or the snapshot it is given', () => {
    const result = returnedWithField('specification', 'ispec-other');
    const deterministic = snapshot();
    const before = JSON.stringify([result, deterministic]);

    compareReading(deterministic, result);
    buildVerification(reasoning(), deterministic, result);

    expect(JSON.stringify([result, deterministic])).toBe(before);
  });
});

// ── The specKey (issue #391; OpenSpec change close-contradicted-reading-gaps, design D2) ──

/** The specKey of another catalogue entry. */
const OTHER_SPEC_KEY = 'application-load-balancer-spec';
/** A value at a specKey copy that is not the deterministic string (design D2: strict, as for the other copies). */
const NOT_THE_SPEC_KEY: Array<[string, unknown]> = [
  ['another catalogue entry\'s key', OTHER_SPEC_KEY],
  ['missing', undefined],
  ['empty', ''],
  ['a number', 42],
  ['null', null],
  ['an object', { specKey: SPEC_KEY }],
  ['an array', [SPEC_KEY]],
  ['the same text in another letter case', SPEC_KEY.toUpperCase()],
];

/** The returned result with its top-level `specification.specKey` replaced, or removed when `value` is undefined. */
function returnedWithTopLevelSpecKey(value: unknown): IntentResolutionResult {
  const base = returned();
  const specification: Record<string, unknown> = { ...base.specification };
  if (value === undefined) delete specification.specKey;
  else specification.specKey = value;
  return { ...base, specification } as IntentResolutionResult;
}

describe('compareReading: the specKey is part of the specification (issue #391, design D2)', () => {
  describe('Positive Cases: a specKey copy that is not the deterministic one contradicts the specification', () => {
    test.each(NOT_THE_SPEC_KEY)('the request body\'s intentSpecification.specKey is %s, every other copy agrees: specification contradicted', (_label, value) => {
      const result = returned({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specKey, value) });

      expect(compareReading(snapshot(), result)).toEqual(verificationWith('contradicted', { specification: 'contradicted' }));
    });

    test.each(NOT_THE_SPEC_KEY)('the top-level specification.specKey is %s over an agreeing body: specification contradicted', (_label, value) => {
      expect(compareReading(snapshot(), returnedWithTopLevelSpecKey(value))).toEqual(verificationWith('contradicted', { specification: 'contradicted' }));
    });

    test.each([
      ['an array', [{ id: SPEC_ID, specKey: SPEC_KEY }]],
      ['a string', 'not-an-object'],
      ['null', null],
    ])('the body\'s intentSpecification is %s: its specKey is no copy, so the specification is contradicted, and nothing throws', (_label, value) => {
      const result = returned({ requestBody: aiRequestBodyWith(['intentSpecification'], value) });

      expect(() => compareReading(snapshot(), result)).not.toThrow();
      expect(compareReading(snapshot(), result).specification).toBe('contradicted');
    });

    test('the deterministic specKey is the request body\'s, not the top-level one\'s: a returned copy equal to another key is contradicted', () => {
      expect(compareReading(snapshot({ specKey: OTHER_SPEC_KEY }), returned()).specification).toBe('contradicted');
    });
  });

  describe('Negative Cases', () => {
    test('both specKey copies are the deterministic one: verified', () => {
      expect(compareReading(snapshot(), returned())).toEqual(ALL_VERIFIED);
    });

    test.each(NOT_THE_SPEC_KEY)('a deterministic body with no specKey: neither specKey copy is compared (the body\'s is %s), so the specification is verified', (_label, value) => {
      const result = { ...returnedWithTopLevelSpecKey(value), requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specKey, value) } as IntentResolutionResult;

      expect(compareReading(snapshot({ specKey: undefined }), result)).toEqual(ALL_VERIFIED);
    });

    test('a deterministic body with no specKey still compares the ids: another id is contradicted', () => {
      expect(compareReading(snapshot({ specKey: undefined }), returnedWithField('specification', 'ispec-other')).specification).toBe('contradicted');
    });

    test('no deterministic specification id: the specification is unverified, whatever the specKey copies say', () => {
      const result = returned({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specKey, OTHER_SPEC_KEY) });

      expect(compareReading(snapshot({ specId: undefined }), result).specification).toBe('unverified');
    });
  });
});

describe('snapshotDeterministic: the deterministic request body\'s specKey (issue #391, design D2)', () => {
  const resolvedWithBody = (requestBody: unknown, overrides: Record<string, unknown> = {}): IntentResolutionResult =>
    returned({ entityConfidence: { location: 1, serviceType: 1, spec: 1, locationStatus: 'grounded' }, requestBody, ...overrides });

  test('a resolved result: the specKey its request body carries', () => {
    expect(snapshotDeterministic(resolvedWithBody(aiRequestBody()), true).specKey).toBe(SPEC_KEY);
  });

  test('read from the request body, not from the top-level specification.specKey', () => {
    const result = resolvedWithBody(aiRequestBodyWith(BODY_COPY_PATHS.specKey, 'body-key'), { specification: { specId: SPEC_ID, specKey: 'top-level-key', expressionIri: EXPRESSION_IRI } });

    expect(snapshotDeterministic(result, true).specKey).toBe('body-key');
  });

  test.each([
    ['an unresolved result', resolvedWithBody(aiRequestBody(), { resolved: false })],
    ['a truthy resolved that is not true', resolvedWithBody(aiRequestBody(), { resolved: 'yes' })],
    ['a body with no specKey, though the top level has one', resolvedWithBody(aiRequestBodyWith(BODY_COPY_PATHS.specKey, undefined))],
    ['an empty specKey', resolvedWithBody(aiRequestBodyWith(BODY_COPY_PATHS.specKey, ''))],
    ['a specKey that is a number', resolvedWithBody(aiRequestBodyWith(BODY_COPY_PATHS.specKey, 7))],
    ['an intentSpecification that is an array', resolvedWithBody(aiRequestBodyWith(['intentSpecification'], [{ specKey: SPEC_KEY }]))],
    ['no request body', resolvedWithBody(undefined)],
  ])('%s gives no specKey, and nothing throws', (_label, result) => {
    expect(() => snapshotDeterministic(result, true)).not.toThrow();
    expect(snapshotDeterministic(result, true).specKey).toBeUndefined();
  });
});

// ── The operation test (issue #378; OpenSpec change close-contradicted-reading-gaps, design D1) ──

/** The reasoning context of a result the AI path resolved, against this snapshot. */
const aiResolvedContext = (deterministic: DeterministicSnapshot | undefined = snapshot()) => ({ aiOutcome: 'resolved' as const, deterministic });
const DELETE_OPERATION = { service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1, reason: 'defined', target: { intentId: 'int-1' } };

describe('operationContradictedForDispatch: when the deterministic classifier contradicts the returned operation (design D1)', () => {
  describe('Positive Cases', () => {
    test('a concrete deterministic createIntent, a returned submitExistingDraft: contradicted', () => {
      expect(operationContradictedForDispatch(aiResolvedContext(), returnedWithField('operation', 'submitExistingDraft'))).toBe(true);
    });

    test('no reasoning is needed: a returned deleteIntent (destructive, so no reasoning block) against a deterministic createIntent', () => {
      expect(operationContradictedForDispatch(aiResolvedContext(), returned({ operation: DELETE_OPERATION }))).toBe(true);
    });

    test('a deterministic result that did not resolve still classified a concrete operation (the AI-only path)', () => {
      const unresolved = snapshot({ resolved: false, serviceType: undefined, specId: undefined, specKey: undefined, expressionIri: undefined, groundedLocationId: undefined });

      expect(operationContradictedForDispatch(aiResolvedContext(unresolved), returnedWithField('operation', 'submitExistingDraft'))).toBe(true);
    });

    test('a result the gate treats as resolved (a truthy resolved that is not true) is tested', () => {
      const truthy = { ...returnedWithField('operation', 'submitExistingDraft'), resolved: 'yes' } as unknown as IntentResolutionResult;

      expect(operationContradictedForDispatch(aiResolvedContext(), truthy)).toBe(true);
    });

    test.each([
      ['missing', undefined],
      ['unknown', 'unknown'],
      ['a number', 42],
      ['null', null],
    ])('a returned operation that is %s, against a concrete deterministic one: contradicted (strict returned side)', (_label, value) => {
      expect(operationContradictedForDispatch(aiResolvedContext(), returnedWithField('operation', value))).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test('the same operation: not contradicted', () => {
      expect(operationContradictedForDispatch(aiResolvedContext(), returned())).toBe(false);
    });

    test.each([
      ['absent', undefined],
      ['empty', ''],
      ['unknown (no verb)', 'unknown'],
    ])('a deterministic operation that is %s is no concrete operation: not contradicted', (_label, operation) => {
      expect(operationContradictedForDispatch(aiResolvedContext(snapshot({ operation })), returnedWithField('operation', 'submitExistingDraft'))).toBe(false);
    });

    test.each([
      ['the AI path did not run', { aiOutcome: 'not-run' as const, deterministic: snapshot() }],
      ['the AI path failed', { aiOutcome: 'failed' as const, deterministic: snapshot() }],
      ['the AI path was unresolved', { aiOutcome: 'unresolved' as const, deterministic: snapshot() }],
      ['no AI outcome recorded', { deterministic: snapshot() }],
      ['no snapshot', { aiOutcome: 'resolved' as const }],
    ])('%s: not contradicted', (_label, context) => {
      expect(operationContradictedForDispatch(context, returnedWithField('operation', 'submitExistingDraft'))).toBe(false);
    });

    test.each([
      ['false', false],
      ['undefined', undefined],
      ['0', 0],
    ])('a result whose resolved is %s: not contradicted', (_label, resolved) => {
      const result = { ...returnedWithField('operation', 'submitExistingDraft'), resolved } as unknown as IntentResolutionResult;

      expect(operationContradictedForDispatch(aiResolvedContext(), result)).toBe(false);
    });

    test('pure: it changes neither the result nor the context', () => {
      const result = returnedWithField('operation', 'submitExistingDraft');
      const context = aiResolvedContext();
      const before = JSON.stringify([result, context]);

      operationContradictedForDispatch(context, result);

      expect(JSON.stringify([result, context])).toBe(before);
    });
  });

  test('the invariant: wherever the verification exists, its operation is contradicted exactly when the operation test fires', () => {
    const OPERATIONS = [undefined, '', 'unknown', 'createIntent', 'submitExistingDraft', 'getIntent', 42];
    let contradicted = 0;
    for (const deterministicOperation of OPERATIONS) for (const returnedOperation of OPERATIONS) {
      const deterministic = snapshot({ operation: deterministicOperation as string | undefined });
      const result = returnedWithField('operation', returnedOperation);
      const verification = buildVerification(reasoning(), deterministic, result);
      const fires = operationContradictedForDispatch(aiResolvedContext(deterministic), result);

      expect({ deterministicOperation, returnedOperation, fires }).toEqual({ deterministicOperation, returnedOperation, fires: verification?.operation === 'contradicted' });
      expect(compareOperation(deterministic, result)).toBe(verification?.operation);
      if (fires) contradicted += 1;
    }
    // The grid reaches both outcomes, so the invariant is not vacuous.
    expect(contradicted).toBeGreaterThan(0);
    expect(contradicted).toBeLessThan(OPERATIONS.length * OPERATIONS.length);
  });
});

// ── The contradiction rule as a pure function (issues #347, #378; design D1, D3, D4, D7) ──

/** The hold's own closing sentence (design D4), written out here: a test that read the production text could not catch a change. */
const HOLD_CLOSING_SENTENCE = ' Dispatch is withheld. Re-send the request naming the specification and service type you want.';
/** The closing sentence of an OPERATION_DIVERGENCE that refuses override (issue #378, design D1), written out for the same reason. */
const OPERATION_CLOSING_SENTENCE = ' Dispatch is withheld. Re-send the request with an explicit operation and, for an existing resource, its id.';
/** The fixed label of each field in the messages (design D4). */
const FIELD_LABELS: Record<Field, string> = { specification: 'specification', serviceType: 'service type', operation: 'operation', location: 'location' };
const HELD_FIELDS = ['specification', 'serviceType'] as const;

/** No check beyond the per-field states: the operation test does not fire, and every request-body copy is consistent. */
const NO_CHECKS: ReadingChecks = { operationContradicted: false, inconsistentBodyFields: [], specNotInCatalogue: false, specServiceTypeDomainMismatch: false };
/** The operation test fires (issue #378, design D1). */
const OPERATION_CHECK: ReadingChecks = { operationContradicted: true, inconsistentBodyFields: [], specNotInCatalogue: false, specServiceTypeDomainMismatch: false };

const holdWarning = (labels: string): ResolutionError => ({
  code: 'VALIDATION_WARNING',
  reason: 'VERIFICATION_CONTRADICTED',
  message: `The deterministic reading of the query contradicts the ${labels} this result returns.${HOLD_CLOSING_SENTENCE}`,
  httpStatus: 200,
});
const advisoryWarning = (labels: string): ResolutionError => ({
  code: 'VALIDATION_WARNING',
  reason: 'VERIFICATION_CONTRADICTED_ADVISORY',
  message: `The deterministic reading of the query contradicts the ${labels} this result returns.`,
  httpStatus: 200,
});
/** The OPERATION_DIVERGENCE a contradicted operation adds (issue #378, design D1): fixed text, unmarked, so it refuses override. */
const operationHold = (): ResolutionError => ({
  code: 'VALIDATION_WARNING',
  reason: 'OPERATION_DIVERGENCE',
  message: `The deterministic reading of the query contradicts the operation this result returns.${OPERATION_CLOSING_SENTENCE}`,
  httpStatus: 200,
});
const otherWarning = (reason: string): ResolutionError => ({ code: 'VALIDATION_WARNING', reason, message: 'm', httpStatus: 200 });
/** The merge's OPERATION_DIVERGENCE against no deterministic operation: marked, so it offers override. */
const markedDivergence = (): ResolutionError => ({ ...otherWarning('OPERATION_DIVERGENCE'), [OFFERS_OVERRIDE]: true });

/** ALL_VERIFIED with the given fields contradicted (and so the overall state). */
const contradicting = (...fields: Field[]): Verification =>
  verificationWith(fields.length > 0 ? 'contradicted' : 'verified', Object.fromEntries(fields.map((field) => [field, 'contradicted'])));

describe('verificationContradictionWarnings: which warnings each state and check adds', () => {
  describe('Positive Cases', () => {
    test.each(HELD_FIELDS)('a contradicted %s: one VERIFICATION_CONTRADICTED naming it, with the hold\'s own closing sentence', (field) => {
      expect(verificationContradictionWarnings(contradicting(field), [], NO_CHECKS)).toEqual([holdWarning(FIELD_LABELS[field])]);
    });

    test.each(HELD_FIELDS)('a contradicted %s: the first sentence names it and not the other held field, and the message never offers an override', (field) => {
      const [warning] = verificationContradictionWarnings(contradicting(field), [], NO_CHECKS);
      const other = HELD_FIELDS.find((held) => held !== field)!;
      const firstSentence = warning.message.split(HOLD_CLOSING_SENTENCE)[0];

      expect(warning.message.endsWith(HOLD_CLOSING_SENTENCE)).toBe(true);
      expect(firstSentence).toContain(FIELD_LABELS[field]);
      expect(firstSentence).not.toContain(FIELD_LABELS[other]);
      expect(warning.message).not.toMatch(/override/i);
    });

    test('both held fields contradicted: exactly one hold, naming the specification first and then the service type', () => {
      expect(verificationContradictionWarnings(contradicting('serviceType', 'specification'), [], NO_CHECKS)).toEqual([holdWarning('specification and service type')]);
    });

    test('a contradicted location with nothing reporting it: one VERIFICATION_CONTRADICTED_ADVISORY naming it, which says nothing of withholding or override', () => {
      const warnings = verificationContradictionWarnings(contradicting('location'), [], NO_CHECKS);

      expect(warnings).toEqual([advisoryWarning('location')]);
      expect(warnings[0].message).not.toMatch(/withheld|override/i);
    });

    test('the operation test fires: one OPERATION_DIVERGENCE with the fixed message, unmarked, so it refuses override (issue #378)', () => {
      const warnings = verificationContradictionWarnings(contradicting('operation'), [], OPERATION_CHECK);

      expect(warnings).toEqual([operationHold()]);
      expect(warnings[0][OFFERS_OVERRIDE]).toBeUndefined();
      expect(gatingWarningOffersOverride(warnings[0])).toBe(false);
      // The first sentence names the operation only, and the message carries no value of the result.
      const firstSentence = warnings[0].message.split(OPERATION_CLOSING_SENTENCE)[0];
      expect(firstSentence).toContain('operation');
      expect(firstSentence).not.toContain('specification');
    });

    test('the operation test fires on a result with no reading (a read or destructive operation, no reasoning block): the operation hold alone', () => {
      expect(verificationContradictionWarnings(undefined, [], OPERATION_CHECK)).toEqual([operationHold()]);
    });

    test.each([
      ['LOCATION_NOT_GROUNDED', otherWarning('LOCATION_NOT_GROUNDED')],
      ['AI_ONLY_UNCORROBORATED', otherWarning('AI_ONLY_UNCORROBORATED')],
      ['DOMAIN_AMBIGUITY_DIVERGENCE', otherWarning('DOMAIN_AMBIGUITY_DIVERGENCE')],
      ['LOCATION_DIVERGENCE', otherWarning('LOCATION_DIVERGENCE')],
      ['DETERMINISTIC_PATH_FAILED', otherWarning('DETERMINISTIC_PATH_FAILED')],
      ['VERIFICATION_CONTRADICTED_ADVISORY', advisoryWarning('operation')],
      ['an OPERATION_DIVERGENCE that offers override (marked)', markedDivergence()],
    ])('the operation test fires beside %s: the operation hold is still added (only a divergence that refuses override suppresses it)', (_label, warning) => {
      expect(verificationContradictionWarnings(contradicting('operation'), [warning], OPERATION_CHECK)).toEqual([operationHold()]);
    });

    test('all four contradicted, the operation test fires, nothing reporting them: the hold, the operation hold, then the advisory naming the location', () => {
      expect(verificationContradictionWarnings(allFields('contradicted'), [], OPERATION_CHECK)).toEqual([
        holdWarning('specification and service type'),
        operationHold(),
        advisoryWarning('location'),
      ]);
    });
  });

  describe('Negative Cases', () => {
    test('every field verified, no check fires: no warning', () => {
      expect(verificationContradictionWarnings(ALL_VERIFIED, [], NO_CHECKS)).toEqual([]);
    });

    test('no reading and no check fires: no warning', () => {
      expect(verificationContradictionWarnings(undefined, [], NO_CHECKS)).toEqual([]);
    });

    test.each(FIELDS)('%s unverified, the rest verified: no warning', (field) => {
      expect(verificationContradictionWarnings(verificationWith('unverified', { [field]: 'unverified' }), [], NO_CHECKS)).toEqual([]);
    });

    test('every field unverified: no warning', () => {
      expect(verificationContradictionWarnings(allFields('unverified'), [], NO_CHECKS)).toEqual([]);
    });

    test('the operation is never named in the advisory any more: a contradicted operation state alone adds nothing (issue #378, design D1)', () => {
      expect(verificationContradictionWarnings(contradicting('operation'), [], NO_CHECKS)).toEqual([]);
      expect(verificationContradictionWarnings(contradicting('operation', 'location'), [], NO_CHECKS)).toEqual([advisoryWarning('location')]);
    });

    test('the operation test fires beside an OPERATION_DIVERGENCE that refuses override (the merge\'s): no second one', () => {
      expect(verificationContradictionWarnings(contradicting('operation'), [otherWarning('OPERATION_DIVERGENCE')], OPERATION_CHECK)).toEqual([]);
    });

    test('a contradicted location already reported by LOCATION_DIVERGENCE: no advisory', () => {
      expect(verificationContradictionWarnings(contradicting('location'), [otherWarning('LOCATION_DIVERGENCE')], NO_CHECKS)).toEqual([]);
    });

    test('a contradicted location beside OPERATION_DIVERGENCE or LOCATION_NOT_GROUNDED is still named: only LOCATION_DIVERGENCE reports it (design D7)', () => {
      for (const reason of ['LOCATION_NOT_GROUNDED', 'OPERATION_DIVERGENCE']) {
        expect(verificationContradictionWarnings(contradicting('location'), [otherWarning(reason)], NO_CHECKS)).toEqual([advisoryWarning('location')]);
      }
    });

    test('a divergence warning never suppresses the hold: a contradicted specification beside both divergences is still held', () => {
      const reported = [otherWarning('OPERATION_DIVERGENCE'), otherWarning('LOCATION_DIVERGENCE')];

      expect(verificationContradictionWarnings(allFields('contradicted'), reported, OPERATION_CHECK)).toEqual([holdWarning('specification and service type')]);
    });

    test('an existing VERIFICATION_CONTRADICTED_ADVISORY suppresses nothing: only the divergence warnings do', () => {
      expect(verificationContradictionWarnings(contradicting('location'), [advisoryWarning('location')], NO_CHECKS)).toEqual([advisoryWarning('location')]);
    });

    test('the warnings it is given are read, never changed, and a missing list is no warning', () => {
      const given = [otherWarning('OPERATION_DIVERGENCE')];
      const before = JSON.stringify(given);

      verificationContradictionWarnings(allFields('contradicted'), given, OPERATION_CHECK);

      expect(JSON.stringify(given)).toBe(before);
      expect(verificationContradictionWarnings(contradicting('operation'), undefined, OPERATION_CHECK)).toEqual([operationHold()]);
    });
  });
});

describe('snapshotDeterministic: the four values the verification compares', () => {
  const resolvedResult = (overrides: Record<string, unknown> = {}): IntentResolutionResult =>
    returned({ entityConfidence: { location: 1, serviceType: 1, spec: 1, locationStatus: 'grounded' }, ...overrides });

  test('a resolved result with a grounded location keeps its service type, specification id, request-body IRI and location id', () => {
    expect(snapshotDeterministic(resolvedResult(), true)).toMatchObject({
      serviceType: SERVICE_TYPE,
      specId: SPEC_ID,
      expressionIri: EXPRESSION_IRI,
      groundedLocationId: SYDNEY_ID,
    });
  });

  test.each(['unverified', 'absent', undefined] as const)('a location status of %s is no location value; the other two are kept', (locationStatus) => {
    const taken = snapshotDeterministic(resolvedResult({ entityConfidence: { location: 0.85, serviceType: 1, spec: 1, locationStatus } }), true);

    expect(taken.groundedLocationId).toBeUndefined();
    expect(taken).toMatchObject({ serviceType: SERVICE_TYPE, specId: SPEC_ID });
  });

  test('an unresolved result gives none of the four, even when it carries them', () => {
    const taken = snapshotDeterministic(resolvedResult({ resolved: false }), true);

    expect([taken.serviceType, taken.specId, taken.expressionIri, taken.groundedLocationId]).toEqual([undefined, undefined, undefined, undefined]);
  });

  test('empty strings are no value', () => {
    const empty = resolvedResult({
      constraints: { locationId: '', serviceType: '', serviceClass: 'x', priority: 'x', redundancyRequired: false },
      specification: { specId: '', specKey: 'k', expressionIri: 'i' },
      requestBody: { expression: { iri: '' } },
    });

    const taken = snapshotDeterministic(empty, true);

    expect([taken.serviceType, taken.specId, taken.expressionIri, taken.groundedLocationId]).toEqual([undefined, undefined, undefined, undefined]);
  });

  test('is a copy: later changes to the result do not change it', () => {
    const result = resolvedResult();
    const taken = snapshotDeterministic(result, true);
    result.constraints!.locationId = 'AU-VIC-MEL-001';
    result.constraints!.serviceType = 'load-balancing';
    result.specification!.specId = 'ispec-other';
    (result.requestBody as { expression: { iri: string } }).expression.iri = 'https://example.com/other';

    expect(taken).toMatchObject({ serviceType: SERVICE_TYPE, specId: SPEC_ID, expressionIri: EXPRESSION_IRI, groundedLocationId: SYDNEY_ID });
  });
});

describe('snapshotDeterministic: the deterministic request body\'s expression IRI (issue #374, design D5)', () => {
  const resolvedWithBody = (requestBody: unknown, overrides: Record<string, unknown> = {}): IntentResolutionResult =>
    returned({ entityConfidence: { location: 1, serviceType: 1, spec: 1, locationStatus: 'grounded' }, requestBody, ...overrides });

  describe('Positive Cases', () => {
    test('a resolved result: the IRI its request body carries', () => {
      expect(snapshotDeterministic(resolvedWithBody({ expression: { iri: EXPRESSION_IRI } }), true).expressionIri).toBe(EXPRESSION_IRI);
    });

    test('read from the request body, not from the top-level specification.expressionIri', () => {
      const result = resolvedWithBody(
        { expression: { iri: 'https://example.com/body-iri' } },
        { specification: { specId: SPEC_ID, specKey: 'k', expressionIri: 'https://example.com/top-level-iri' } }
      );

      expect(snapshotDeterministic(result, true).expressionIri).toBe('https://example.com/body-iri');
    });
  });

  describe('Negative Cases', () => {
    test('an unresolved result gives none, though its body carries one', () => {
      expect(snapshotDeterministic(resolvedWithBody({ expression: { iri: EXPRESSION_IRI } }, { resolved: false }), true).expressionIri).toBeUndefined();
    });

    test('a truthy resolved that is not true gives none, as for the other values', () => {
      expect(snapshotDeterministic(resolvedWithBody({ expression: { iri: EXPRESSION_IRI } }, { resolved: 'yes' }), true).expressionIri).toBeUndefined();
    });

    test('a top-level specification.expressionIri alone gives none: the body carries no IRI', () => {
      expect(snapshotDeterministic(resolvedWithBody({ humanExpression: 'q' }), true).expressionIri).toBeUndefined();
    });

    test.each([
      ['an empty string', ''],
      ['a number', 42],
      ['null', null],
      ['an object', { iri: EXPRESSION_IRI }],
      ['an array', [EXPRESSION_IRI]],
      ['a boolean', true],
    ])('an IRI that is %s gives none', (_label, iri) => {
      expect(snapshotDeterministic(resolvedWithBody({ expression: { iri } }), true).expressionIri).toBeUndefined();
    });

    test.each([
      ['no request body', undefined],
      ['a null request body', null],
      ['a request body that is a string', 'not-an-object'],
      ['a request body that is an array', [{ expression: { iri: EXPRESSION_IRI } }]],
      ['an expression that is null', { expression: null }],
      ['an expression that is a string', { expression: EXPRESSION_IRI }],
      ['an expression that is an array', { expression: [{ iri: EXPRESSION_IRI }] }],
    ])('%s: none, and no throw', (_label, requestBody) => {
      expect(() => snapshotDeterministic(resolvedWithBody(requestBody), true)).not.toThrow();
      expect(snapshotDeterministic(resolvedWithBody(requestBody), true).expressionIri).toBeUndefined();
    });
  });
});

// ── Through the real handler ─────────────────────────────────────────────────

const CONSTRAINTS = { locationId: SYDNEY_ID, serviceType: SERVICE_TYPE, serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true };
const OTHER_SPEC = { specId: 'ispec-other-001', specKey: 'other-spec', expressionIri: 'https://example.com/other' };
const DRAFT_OPERATION = { service: 'ic-ms', operation: 'submitExistingDraft', operationClass: 'conditional', inScope: true, confidence: 1, reason: 'defined', target: { draftId: 'draft-1' } };
const TYPO_INTENT = 'crat surgical slice in Sydni';
const UNGROUNDED_INTENT = 'create surgical slice in Sydni';
/**
 * A create that names no location: the deterministic path classifies createIntent, parses the catalogue and fails with
 * LOCATION_NOT_PROVIDED. The controls that expect today's holds only (an override accepted) use it instead of an empty knowledge
 * base, which parses no catalogue and so holds the AI's specification with SPEC_NOT_IN_CATALOGUE (issue #407).
 */
const LOCATIONLESS_INTENT = 'create surgical slice';
/**
 * Two services by exact alias with a create verb (issue #378): the deterministic path flags the domain ambiguity and has
 * classified a concrete createIntent (AMBIGUITY_MERGES' text has no verb, so its operation is unknown).
 */
const AMBIGUOUS_CREATE_INTENT = 'create a surgical slice with load balancing in Sydney';
const TWO_DOMAINS: KbScript = { secondDomain: true };

interface Row {
  name: string;
  intent: string;
  kb?: KbScript;
  /** The scripted AI provider, or null for none. */
  nlpMs: () => NlpMs | null;
  verification: Verification | undefined;
  /** What the same request returns: as before verify-ai-reading-per-field, except where issue #347 adds a warning. */
  ready: boolean;
  warnings: string[];
}

const answering = (overrides: Record<string, unknown> = {}) => () => nlpMsAnswering(aiResolved(overrides));

/** The paths of design D5, with the dispatch decision and warnings each returns. */
const PRESENT: Row[] = [
  { name: 'both agree (honest control)', intent: ONE_SERVICE_INTENT, nlpMs: answering(), verification: ALL_VERIFIED, ready: true, warnings: [] },
  {
    // Issue #347: was dispatch-ready with no warning.
    name: 'both resolved, the AI chose another specification',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ specification: OTHER_SPEC }),
    verification: verificationWith('contradicted', { specification: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    // Issue #347: was dispatch-ready with no warning.
    name: 'both resolved, the AI chose another service type',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ constraints: { ...CONSTRAINTS, serviceType: 'load-balancing' } }),
    verification: verificationWith('contradicted', { serviceType: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    name: 'both resolved, the AI chose another specification and another service type',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ specification: OTHER_SPEC, constraints: { ...CONSTRAINTS, serviceType: 'load-balancing' } }),
    verification: verificationWith('contradicted', { specification: 'contradicted', serviceType: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    // Issue #374: was dispatch-ready with every field verified (only the top level was compared).
    name: 'both resolved, the top level agrees and the AI\'s request body names another specification id',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC.specId) }),
    verification: verificationWith('contradicted', { specification: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    // Issue #374: as above.
    name: 'both resolved, the top level agrees and the AI\'s request body names another specification IRI',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.iri, OTHER_SPEC.expressionIri) }),
    verification: verificationWith('contradicted', { specification: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    // Issue #391: was dispatch-ready with every field verified (the specKey was not compared).
    name: 'both resolved, every other copy agrees and the AI\'s request body names another specKey',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specKey, OTHER_SPEC.specKey) }),
    verification: verificationWith('contradicted', { specification: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    // Issue #391 (design D2, strict): as above.
    name: 'both resolved, every other copy agrees and the AI\'s request body carries no specKey',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specKey, undefined) }),
    verification: verificationWith('contradicted', { specification: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    // Issue #391: the top-level copy, over an agreeing body.
    name: 'both resolved, the request body agrees and the AI\'s top-level specKey is another entry\'s',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ specification: { specId: SPEC_ID, specKey: OTHER_SPEC.specKey, expressionIri: EXPRESSION_IRI } }),
    verification: verificationWith('contradicted', { specification: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    // Issue #374: as above.
    name: 'both resolved, the top level agrees and the AI\'s request body names another service type',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.serviceType, 'load-balancing') }),
    verification: verificationWith('contradicted', { serviceType: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    // Issue #374 (design D2, strict): a body that carries none of the copies, as the harness's own body did before.
    name: 'both resolved, the top level agrees and the AI\'s request body carries no specification id, IRI or service type',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ requestBody: { humanExpression: 'the AI paraphrase of the query', submit: true } }),
    verification: verificationWith('contradicted', { specification: 'contradicted', serviceType: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    // Issue #374: one field contradicted at the top level, the other in the body only.
    name: 'both resolved, the AI chose another specification at the top level and another service type in its request body',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ specification: OTHER_SPEC, requestBody: aiRequestBodyWith(BODY_COPY_PATHS.serviceType, 'load-balancing') }),
    verification: verificationWith('contradicted', { specification: 'contradicted', serviceType: 'contradicted' }),
    ready: false,
    warnings: ['VERIFICATION_CONTRADICTED'],
  },
  {
    name: 'both resolved, the merge replaced the AI\'s location with the deterministic grounded one',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ constraints: { ...CONSTRAINTS, locationId: 'AU-VIC-MEL-001' } }),
    verification: ALL_VERIFIED,
    ready: false,
    warnings: ['LOCATION_DIVERGENCE'],
  },
  {
    name: 'the operations diverge',
    intent: ONE_SERVICE_INTENT,
    nlpMs: answering({ operation: DRAFT_OPERATION }),
    verification: verificationWith('contradicted', { operation: 'contradicted' }),
    ready: false,
    warnings: ['OPERATION_DIVERGENCE', 'DETERMINISTIC_PATH_PARTIAL'],
  },
  {
    name: 'a verb the deterministic path does not know and a location it cannot ground (honest control)',
    intent: TYPO_INTENT,
    nlpMs: answering(),
    verification: verificationWith('unverified', { operation: 'unverified', location: 'unverified' }),
    ready: false,
    warnings: ['LOCATION_DIVERGENCE', 'OPERATION_DIVERGENCE', 'LOCATION_NOT_GROUNDED', 'DETERMINISTIC_PATH_PARTIAL'],
  },
  {
    name: 'both paths keep the same ungrounded location',
    intent: UNGROUNDED_INTENT,
    nlpMs: answering({ constraints: { ...CONSTRAINTS, locationId: 'Sydni' } }),
    verification: verificationWith('unverified', { location: 'unverified' }),
    ready: false,
    warnings: ['LOCATION_NOT_GROUNDED', 'DETERMINISTIC_PATH_PARTIAL'],
  },
  {
    // A locationless create, not an empty knowledge base: the deterministic path parses the catalogue and fails on the location, so
    // the AI's specification is one catalogue row and this control carries today's holds only (issue #407).
    name: 'only the AI resolved (honest control)',
    intent: LOCATIONLESS_INTENT,
    nlpMs: answering(),
    verification: verificationWith('unverified', { serviceType: 'unverified', location: 'unverified', specification: 'unverified' }),
    ready: false,
    warnings: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED'],
  },
  {
    // Issue #378 (design D1): the merge adds no OPERATION_DIVERGENCE on this path, so the handler adds one that refuses
    // override. Before, the non-gating advisory named the operation and LOCATION_NOT_GROUNDED let an override through.
    name: 'only the AI resolved, with an operation the deterministic path did not classify',
    intent: ONE_SERVICE_INTENT,
    kb: { emptyPasses: 99 },
    nlpMs: answering({ operation: DRAFT_OPERATION }),
    verification: { overall: 'contradicted', operation: 'contradicted', serviceType: 'unverified', location: 'unverified', specification: 'unverified' },
    ready: false,
    // The knowledge base returns nothing, so the deterministic path parses no catalogue and the AI's specification is no catalogue
    // row: the handler adds SPEC_NOT_IN_CATALOGUE before the operation hold (issue #407).
    warnings: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED', 'SPEC_NOT_IN_CATALOGUE', 'OPERATION_DIVERGENCE'],
  },
  {
    name: 'the deterministic path flagged a domain ambiguity, the AI resolved (honest control)',
    intent: AMBIGUITY_MERGES[1].intent,
    kb: AMBIGUITY_MERGES[1].kb,
    nlpMs: answering(),
    verification: allFields('unverified'),
    ready: false,
    warnings: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED'],
  },
  {
    // Issue #378 (design D1): the domain-ambiguity merge keeps the AI's operation and adds no OPERATION_DIVERGENCE either. Issue #471:
    // the AI's draft id is not one the request typed, so the conditional operation also carries the hold no override lifts.
    name: 'the deterministic path flagged a domain ambiguity of a create, the AI resolved another operation',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_DOMAINS,
    nlpMs: answering({ operation: DRAFT_OPERATION }),
    verification: { overall: 'contradicted', operation: 'contradicted', serviceType: 'unverified', location: 'unverified', specification: 'unverified' },
    ready: false,
    warnings: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED', 'AI_ONLY_UNCORROBORATED', 'OPERATION_DIVERGENCE'],
  },
];

const aiUnresolved = { resolved: false, refinementNeeded: true, guidance: 'Please say more.' };
const aiAmbiguous = { ...aiUnresolved, ambiguous: true };

const OMITTED: Row[] = [
  { name: 'no AI provider', intent: ONE_SERVICE_INTENT, nlpMs: () => null, verification: undefined, ready: true, warnings: [] },
  { name: 'no AI provider, an ungrounded location', intent: UNGROUNDED_INTENT, nlpMs: () => null, verification: undefined, ready: false, warnings: ['LOCATION_NOT_GROUNDED', 'DETERMINISTIC_PATH_PARTIAL'] },
  { name: 'the AI provider rejected', intent: ONE_SERVICE_INTENT, nlpMs: () => nlpMsRejecting(), verification: undefined, ready: true, warnings: ['AI_PATH_FAILED'] },
  { name: 'the AI returned a failed result', intent: ONE_SERVICE_INTENT, nlpMs: () => nlpMsFailing(), verification: undefined, ready: true, warnings: ['AI_PATH_FAILED'] },
  { name: 'the AI answer was unresolved', intent: ONE_SERVICE_INTENT, nlpMs: () => nlpMsAnswering(aiUnresolved), verification: undefined, ready: true, warnings: ['AI_PATH_FAILED'] },
  { name: 'the AI flagged a domain ambiguity, the deterministic path resolved', intent: ONE_SERVICE_INTENT, nlpMs: () => nlpMsAnswering(aiAmbiguous), verification: undefined, ready: false, warnings: ['DOMAIN_AMBIGUITY_DIVERGENCE'] },
  { name: 'the hard block (both ambiguous)', intent: AMBIGUITY_MERGES[0].intent, kb: AMBIGUITY_MERGES[0].kb, nlpMs: () => nlpMsAnswering(aiAmbiguous), verification: undefined, ready: false, warnings: [] },
  { name: 'both failed', intent: ONE_SERVICE_INTENT, kb: { emptyPasses: 99 }, nlpMs: () => nlpMsAnswering(aiUnresolved), verification: undefined, ready: false, warnings: [] },
];

async function resolveRow(row: Row): Promise<IntentResolutionResult> {
  installKb(row.kb);
  return resolve(row.intent, row.nlpMs(), true);
}

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

describe('resolveIntent: the verification on every path (design D5)', () => {
  describe('Positive Cases: the AI path resolved and the result is resolved', () => {
    test.each(PRESENT.map((row) => [row.name, row] as const))('%s', async (_label, row) => {
      const result = await resolveRow(row);

      expect(result.reasoning?.semanticAi).toBe('SUCCESS');
      expect(result.verification).toEqual(row.verification);
      expectSchemaValid(result);
    });
  });

  describe('Negative Cases: no AI reading in the result, or no result to act on', () => {
    test.each(OMITTED.map((row) => [row.name, row] as const))('%s: no verification', async (_label, row) => {
      const result = await resolveRow(row);

      expect(result).not.toHaveProperty('verification');
      expect(result.reasoning).toBeDefined();
      expectSchemaValid(result);
    });

    test('a rescued location (the post-resolution check replaced the AI\'s refusal with the deterministic result): no verification', async () => {
      installKb({ emptyPasses: 1 });
      const refusal = { resolved: false, entityConfidence: { location: 0, serviceType: 1, spec: 1 }, errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'm', httpStatus: 422 }] };

      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(refusal), true);

      expect(result).toMatchObject({ resolved: true, reasoning: { semanticAi: 'FAILED' } });
      expect(result).not.toHaveProperty('verification');
    });

    test('the AI resolved but the merge held the result for refinement (the AI flagged an ambiguity, the deterministic path failed): no verification', async () => {
      installKb({ emptyPasses: 99 });

      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ ambiguous: true })), true);

      expect(result).toMatchObject({ resolved: false, reasoning: { semanticAi: 'SUCCESS' } });
      expect(result).not.toHaveProperty('verification');
    });

    test.each([
      ['a read the AI resolved', 'show me all surgical slices', aiResolved({ operation: { service: 'ic-ms', operation: 'listIntents', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined' }, constraints: undefined, specification: undefined })],
      ['a delete the AI resolved', 'delete intent 958c5c98-1f83-4b53-ac83-7244fa9e4800', aiResolved({ operation: { service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1, reason: 'defined', target: { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' } }, constraints: undefined, specification: undefined })],
      ['the authoring of a specification (the AI never runs)', 'create an intent specification for surgical slice', aiResolved()],
      ['a too-short query', 'abc', aiResolved()],
    ])('%s: no reasoning, so no verification', async (_label, intent, answer) => {
      const result = await resolve(intent, nlpMsAnswering(answer), true);

      expect(result.reasoning).toBeUndefined();
      expect(result).not.toHaveProperty('verification');
    });
  });

  describe('the dispatch decision and the warnings: as before, except that a contradicted specification or service type holds and an unreported contradicted operation warns (issue #347)', () => {
    test.each([...PRESENT, ...OMITTED].map((row) => [row.name, row] as const))('%s', async (_label, row) => {
      const result = await resolveRow(row);

      expect({
        ready: result.dispatch?.ready,
        token: result.dispatch?.confirmationToken !== undefined,
        warnings: (result.warnings ?? []).map((warning) => warning.reason),
      }).toEqual({ ready: row.ready, token: row.ready, warnings: row.warnings });
    });
  });

  describe('the warnings agree with the verification the response carries (design Risks: one comparison for both)', () => {
    test.each(PRESENT.map((row) => [row.name, row] as const))('%s', async (_label, row) => {
      const result = await resolveRow(row);
      const verification = result.verification!;
      const reasons = (result.warnings ?? []).map((warning) => warning.reason);
      const locationUnreported = verification.location === 'contradicted' && !reasons.includes('LOCATION_DIVERGENCE');

      expect(reasons.includes('VERIFICATION_CONTRADICTED')).toBe(HELD_FIELDS.some((field) => verification[field] === 'contradicted'));
      expect(reasons.includes('VERIFICATION_CONTRADICTED_ADVISORY')).toBe(locationUnreported);
      // Issue #378 (design D1, Risks): the operation is contradicted exactly when the result carries an OPERATION_DIVERGENCE that
      // refuses override, signed as such; the advisory never names it.
      expect(signedHolds(result).noOverride.includes('OPERATION_DIVERGENCE')).toBe(verification.operation === 'contradicted');
      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE').length).toBeLessThanOrEqual(1);
    });
  });
});

// ── The service owns the key (design D6) ─────────────────────────────────────

const FORGERY_CANARY = 'AI-WROTE-THIS-VERIFICATION-236';
const FORGED_SHAPES: Array<[string, unknown]> = [
  ['every state contradicted, with an extra key', { ...allFields('contradicted'), note: FORGERY_CANARY }],
  ['every state verified, with an extra key', { ...ALL_VERIFIED, note: FORGERY_CANARY }],
  ['a string', FORGERY_CANARY],
  ['an array', [FORGERY_CANARY]],
  ['null', null],
];

describe('an AI-written verification never reaches the result', () => {
  test.each([...OTHER_PATHS, ...AMBIGUITY_MERGES].flatMap((path) => FORGED_SHAPES.map(([label, value]) => [path.name, label, path, value] as const)))(
    '%s, %s: the response is the one the same answer gets without the key',
    async (_path, _label, path, value) => {
      const forged = await resolveAnswer(path, { verification: value });
      const honest = await resolveAnswer(path, {});

      expect(comparable(forged)).toEqual(comparable(honest));
      expect(JSON.stringify(forged)).not.toContain(FORGERY_CANARY);
    }
  );

  test('a forged all-verified object on an answer with another specification: the service\'s contradicted states are returned', async () => {
    const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ specification: OTHER_SPEC, verification: ALL_VERIFIED })), true);

    expect(result.verification).toEqual(verificationWith('contradicted', { specification: 'contradicted' }));
  });

  test('the forged text is in no sink: not the response, not a log line, not the audit row', async () => {
    const run = await runCapturing(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ verification: { ...ALL_VERIFIED, note: FORGERY_CANARY } })));

    expectAiPathRan(run);
    expect(run.response.verification).toEqual(ALL_VERIFIED);
    expectInNoSink(run, [FORGERY_CANARY]);
  });
});

// ── The hold through the handler (issue #347; design D2, D5) ─────────────────

/** A copy of the result with no `verification` key. */
function withoutVerification(result: IntentResolutionResult): IntentResolutionResult {
  const copy = { ...result };
  delete copy.verification;
  return copy;
}

const warningsWithReason = (result: IntentResolutionResult, reason: string): ResolutionError[] => (result.warnings ?? []).filter((warning) => warning.reason === reason);
const signedHolds = (result: IntentResolutionResult) => verdictDecision(result.dispatch?.verdict) as { ready: boolean; withheld: string[]; noOverride: string[] };

const OTHER_SERVICE_TYPE = 'load-balancing';
const HELD_ANSWERS = [
  { case: 'specification', field: 'specification', answer: { specification: OTHER_SPEC }, aiValue: OTHER_SPEC.specId },
  { case: 'serviceType', field: 'serviceType', answer: { constraints: { ...CONSTRAINTS, serviceType: OTHER_SERVICE_TYPE } }, aiValue: OTHER_SERVICE_TYPE },
  // Issue #391 (design D2): the specKey alone, in the request body or at the top level; every other copy agrees.
  { case: 'request-body specKey', field: 'specification', answer: { requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specKey, OTHER_SPEC.specKey) }, aiValue: OTHER_SPEC.specKey },
  {
    case: 'top-level specKey',
    field: 'specification',
    answer: { specification: { specId: SPEC_ID, specKey: OTHER_SPEC.specKey, expressionIri: EXPRESSION_IRI } },
    aiValue: OTHER_SPEC.specKey,
  },
] as const;

describe('a contradicted specification or service type withholds dispatch, and no override lifts it', () => {
  describe('Positive Cases', () => {
    test.each(HELD_ANSWERS)('the AI\'s $case contradicted: one VERIFICATION_CONTRADICTED naming the $field, not ready, no token, the AI\'s value kept', async ({ field, answer, aiValue }) => {
      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved(answer)), true);

      expect(result).toMatchObject({ resolved: true, verification: { [field]: 'contradicted' }, dispatch: { ready: false } });
      expect(result.dispatch).not.toHaveProperty('confirmationToken');
      expect(warningsWithReason(result, 'VERIFICATION_CONTRADICTED')).toEqual([holdWarning(FIELD_LABELS[field])]);
      // The result keeps the AI's reading (design non-goal: no reconciliation); the message carries none of it.
      expect(JSON.stringify(result)).toContain(aiValue);
      expect(JSON.stringify(result.warnings)).not.toContain(aiValue);
      expectSchemaValid(result);
    });

    test.each(HELD_ANSWERS)('the AI\'s $case contradicted: the signed verdict holds it as one no override lifts, and the guidance offers no override', async ({ answer }) => {
      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved(answer)), true);

      expect(signedHolds(result)).toMatchObject({ ready: false, withheld: ['VERIFICATION_CONTRADICTED'], noOverride: ['VERIFICATION_CONTRADICTED'] });
      expect(JSON.stringify(result.guidance ?? '')).not.toMatch(/override/i);
    });

    test('a truthy non-boolean `resolved` the dispatch gate treats as resolved is held too, though it carries no verification (design D5)', async () => {
      const premise = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ resolved: 'yes' })), true);
      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ resolved: 'yes', specification: OTHER_SPEC })), true);

      // The premise: the gate passes such a result, and the display step skips it.
      expect(premise.resolved as unknown).toBe('yes');
      expect(premise.dispatch?.ready).toBe(true);

      expect(result.resolved as unknown).toBe('yes');
      expect(result).not.toHaveProperty('verification');
      expect(warningsWithReason(result, 'VERIFICATION_CONTRADICTED')).toEqual([holdWarning('specification')]);
      expect(result.dispatch?.ready).toBe(false);
      expect(result.dispatch).not.toHaveProperty('confirmationToken');
    });

    test('the hold does not depend on the display step: when it throws, the result has no verification but is still held (design D5)', async () => {
      vi.mocked(silentLogger.info).mockImplementation((message: string) => {
        if (message === 'Reasoning summary recorded') throw new Error('log sink unavailable');
      });
      try {
        const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ specification: OTHER_SPEC })), true);

        expect(result).not.toHaveProperty('verification');
        expect(result).not.toHaveProperty('reasoning');
        expect(warningsWithReason(result, 'VERIFICATION_CONTRADICTED')).toEqual([holdWarning('specification')]);
        expect(result.dispatch?.ready).toBe(false);
        expect(signedHolds(result).noOverride).toEqual(['VERIFICATION_CONTRADICTED']);
      } finally {
        vi.mocked(silentLogger.info).mockReset();
      }
    });

    test('the hold is the only change: every other field is the one the same answer gets when its specification is not contradicted', async () => {
      const held = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ specification: OTHER_SPEC })), true);
      const honest = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved()), true);
      // Everything but what the hold changes (the dispatch decision, the warnings) and what the two answers differ in.
      const without = (result: IntentResolutionResult): Record<string, unknown> => {
        const rest: Record<string, unknown> = { ...result };
        for (const key of ['dispatch', 'warnings', 'verification', 'specification', 'requestBody']) delete rest[key];
        return rest;
      };

      expect(without(held)).toEqual(without(honest));
      expect(held.warnings).toEqual([holdWarning('specification')]);
    });
  });

  describe('Negative Cases', () => {
    test('the verified control: the same answer with the deterministic specification and service type is ready with a token and neither warning', async () => {
      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved()), true);

      expect(result).toMatchObject({ verification: ALL_VERIFIED, dispatch: { ready: true, confirmationToken: expect.any(String) } });
      expect(result).not.toHaveProperty('warnings');
    });

    test('an unverified specification and service type (only the AI resolved) add no hold', async () => {
      installKb({ emptyPasses: 99 });
      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ specification: OTHER_SPEC })), true);

      expect(result.verification).toMatchObject({ specification: 'unverified', serviceType: 'unverified' });
      expect(warningsWithReason(result, 'VERIFICATION_CONTRADICTED')).toEqual([]);
    });

    test.each(OMITTED.map((row) => [row.name, row] as const))('%s: no AI reading to compare, so neither warning', async (_label, row) => {
      const result = await resolveRow(row);
      const reasons = (result.warnings ?? []).map((warning) => warning.reason);

      expect(reasons).not.toContain('VERIFICATION_CONTRADICTED');
      expect(reasons).not.toContain('VERIFICATION_CONTRADICTED_ADVISORY');
    });
  });
});

/**
 * The AI-only answer whose operation the deterministic classifier contradicts: a draft submission on a create text. The
 * knowledge base returns nothing, so no catalogue is parsed and the handler also adds SPEC_NOT_IN_CATALOGUE (issue #407): the
 * tests below whose subject is the operation hold keep this fixture and list that hold as well.
 */
const resolveAiOnlyContradictedOperation = async (operation: Record<string, unknown> = DRAFT_OPERATION, overrides: Record<string, unknown> = {}) => {
  installKb({ emptyPasses: 99 });
  return resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ operation, ...overrides })), true);
};

describe('a contradicted operation refuses override wherever only the AI path resolved a reading (issue #378, design D1)', () => {
  describe('Positive Cases', () => {
    test('both paths resolved with different operations: the merge\'s OPERATION_DIVERGENCE reports it, so no second one and no advisory', async () => {
      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ operation: DRAFT_OPERATION })), true);

      expect(result.verification?.operation).toBe('contradicted');
      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')).toHaveLength(1);
      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')[0].message).toContain('AI and deterministic operations differ');
      expect(warningsWithReason(result, 'VERIFICATION_CONTRADICTED_ADVISORY')).toEqual([]);
    });

    test('only the AI resolved, with another operation and a location: one OPERATION_DIVERGENCE with the fixed text, no advisory, and the verdict refuses override', async () => {
      const result = await resolveAiOnlyContradictedOperation();

      expect(result).toMatchObject({ resolved: true, verification: { operation: 'contradicted' }, dispatch: { ready: false } });
      expect(result.dispatch).not.toHaveProperty('confirmationToken');
      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')).toEqual([operationHold()]);
      expect(warningsWithReason(result, 'VERIFICATION_CONTRADICTED_ADVISORY')).toEqual([]);
      // Before issue #378 the ungrounded location was the only hold and an override was accepted.
      expect(signedHolds(result)).toMatchObject({
        ready: false,
        withheld: ['LOCATION_NOT_GROUNDED', 'OPERATION_DIVERGENCE', 'SPEC_NOT_IN_CATALOGUE'],
        noOverride: ['OPERATION_DIVERGENCE', 'SPEC_NOT_IN_CATALOGUE'],
      });
      expect(JSON.stringify(result.warnings)).not.toContain(DRAFT_OPERATION.target.draftId);
      expect(JSON.stringify(result.guidance ?? '')).not.toMatch(/override/i);
      expectSchemaValid(result);
    });

    test('only the AI resolved, with another operation and no location: AI_ONLY_UNCORROBORATED and the operation hold, both refusing override', async () => {
      const result = await resolveAiOnlyContradictedOperation(DRAFT_OPERATION, { constraints: { ...CONSTRAINTS, locationId: '' } });

      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')).toEqual([operationHold()]);
      expect(signedHolds(result)).toMatchObject({ noOverride: ['AI_ONLY_UNCORROBORATED', 'OPERATION_DIVERGENCE', 'SPEC_NOT_IN_CATALOGUE'] });
    });

    test('the premise of the domain-ambiguity cases: with no AI, the deterministic path flags the ambiguity and classifies a concrete createIntent', async () => {
      installKb(TWO_DOMAINS);
      const deterministic = await resolve(AMBIGUOUS_CREATE_INTENT, null, true);

      expect(deterministic).toMatchObject({ resolved: false, ambiguous: true, operation: { operation: 'createIntent' } });
    });

    test('the domain-ambiguity merge with another operation: DOMAIN_AMBIGUITY_DIVERGENCE and the operation hold, so no override', async () => {
      installKb(TWO_DOMAINS);
      const result = await resolve(AMBIGUOUS_CREATE_INTENT, nlpMsAnswering(aiResolved({ operation: DRAFT_OPERATION })), true);

      expect(result).toMatchObject({ ambiguous: true, verification: { operation: 'contradicted' } });
      expect(warningsWithReason(result, 'DOMAIN_AMBIGUITY_DIVERGENCE')).toHaveLength(1);
      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')).toEqual([operationHold()]);
      expect(signedHolds(result).noOverride).toContain('OPERATION_DIVERGENCE');
    });

    test('the domain-ambiguity merge with a deleteIntent by id, which carries no reasoning: the operation hold is still added, so no override', async () => {
      installKb(TWO_DOMAINS);
      const deleteById = { service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1, reason: 'defined', target: { intentId: 'int-378' } };
      const result = await resolve(AMBIGUOUS_CREATE_INTENT, nlpMsAnswering(aiResolved({ operation: deleteById, constraints: undefined, specification: undefined, requestBody: undefined })), true);

      // The premise: the deterministic path flagged the ambiguity and classified a create; the AI's delete is kept.
      expect(result).toMatchObject({ resolved: true, ambiguous: true, operation: { operation: 'deleteIntent' } });
      expect(result.reasoning).toBeUndefined();
      expect(result).not.toHaveProperty('verification');
      expect(warningsWithReason(result, 'DOMAIN_AMBIGUITY_DIVERGENCE')).toHaveLength(1);

      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')).toEqual([operationHold()]);
      // The merge adds the AI-only hold for a destructive operation nothing corroborates on a domain ambiguity (issue #408, change
      // hold-ai-destructive-on-domain-ambiguity), before the handler adds the operation hold: the shape an AI-only delete carries.
      expect(signedHolds(result)).toMatchObject({ ready: false, noOverride: ['AI_ONLY_UNCORROBORATED', 'OPERATION_DIVERGENCE'] });
    });
  });

  describe('Negative Cases', () => {
    test('only the AI resolved, with the operation the classifier found (honest control): no operation hold, and the location hold still offers override', async () => {
      // A locationless create, so the catalogue is parsed and the AI's specification is one row: the location is the only hold.
      installKb();
      const result = await resolve(LOCATIONLESS_INTENT, nlpMsAnswering(aiResolved({ operation: aiResolved().operation })), true);

      expect(result.verification?.operation).toBe('verified');
      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')).toEqual([]);
      expect(signedHolds(result)).toMatchObject({ ready: false, withheld: ['LOCATION_NOT_GROUNDED'], noOverride: [] });
    });

    test('a deterministic operation of unknown (no verb): the merge\'s marked OPERATION_DIVERGENCE stays the only one, and still offers override', async () => {
      const result = await resolve(TYPO_INTENT, nlpMsAnswering(aiResolved()), true);

      expect(result.verification?.operation).toBe('unverified');
      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')).toHaveLength(1);
      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')[0].message).toContain('AI and deterministic operations differ');
      expect(signedHolds(result).noOverride).not.toContain('OPERATION_DIVERGENCE');
    });

    test('the domain-ambiguity merge with the classifier\'s operation (honest control): no operation hold', async () => {
      installKb(TWO_DOMAINS);
      const result = await resolve(AMBIGUOUS_CREATE_INTENT, nlpMsAnswering(aiResolved()), true);

      expect(warningsWithReason(result, 'OPERATION_DIVERGENCE')).toEqual([]);
      expect(signedHolds(result).noOverride).toEqual([]);
    });

    test('the merge replaced the AI\'s location with the deterministic one: verified, LOCATION_DIVERGENCE, and no advisory', async () => {
      const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ constraints: { ...CONSTRAINTS, locationId: 'AU-VIC-MEL-001' } })), true);

      expect(result.verification?.location).toBe('verified');
      expect(warningsWithReason(result, 'VERIFICATION_CONTRADICTED_ADVISORY')).toEqual([]);
    });
  });
});

describe('dispatchIntent refuses the held result, with and without override', () => {
  beforeEach(() => {
    vi.stubEnv('IC_MS_BASE_URL', 'http://ic-ms:3000');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each(HELD_ANSWERS)('a contradicted $case: DISPATCH_NOT_READY (HOLDS) without override, HOLD_NOT_OVERRIDABLE with it, each naming the hold, and no token', async ({ answer }) => {
    const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved(answer)), true);

    const plain = await handleDispatchIntentTool(null, silentLogger, { resolveResult: result });
    const override = await handleDispatchIntentTool(null, silentLogger, { resolveResult: result, override: true });

    expect(plain).toMatchObject({ status: 'error', reason: 'HOLDS', error: { code: 'DISPATCH_NOT_READY' } });
    expect(plain.error?.message).toContain('VERIFICATION_CONTRADICTED');
    expect(override).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(override.error?.message).toContain('VERIFICATION_CONTRADICTED');
    // Issue #377: the refusal closes with this hold's own re-send instruction, the one its warning gives, never the
    // operation-and-id instruction.
    expect(override.error?.message).toMatch(/ Re-send the request naming the specification and service type you want\.$/);
    expect(override.error?.message).not.toContain('explicit operation');
    for (const refusal of [plain, override]) {
      expect(refusal).not.toHaveProperty('confirmationToken');
      expect(refusal).not.toHaveProperty('request');
    }
  });

  test('an AI-only contradicted operation (issue #378): HOLDS without override, HOLD_NOT_OVERRIDABLE naming OPERATION_DIVERGENCE with it, closing with the operation instruction', async () => {
    const result = await resolveAiOnlyContradictedOperation();

    const plain = await handleDispatchIntentTool(null, silentLogger, { resolveResult: result });
    const override = await handleDispatchIntentTool(null, silentLogger, { resolveResult: result, override: true });

    expect(plain).toMatchObject({ status: 'error', reason: 'HOLDS', error: { code: 'DISPATCH_NOT_READY' } });
    expect(plain.error?.message).toContain('OPERATION_DIVERGENCE');
    expect(override).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    // Both holds refuse the override (the signed list is sorted), and each closes with its own instruction, once (issue #407: the
    // empty knowledge base also holds the AI's specification with SPEC_NOT_IN_CATALOGUE).
    expect(override.error?.message).toBe(
      `Cannot override: dispatch is withheld for OPERATION_DIVERGENCE, SPEC_NOT_IN_CATALOGUE, which an override cannot lift.${OPERATION_CLOSING_SENTENCE.replace(' Dispatch is withheld.', '')} Re-send the request naming the specification and service type you want.`
    );
    for (const refusal of [plain, override]) {
      expect(refusal).not.toHaveProperty('confirmationToken');
      expect(refusal).not.toHaveProperty('request');
    }
  });
});

describe('the dispatch gate itself never reads the verification key: the hold is a warning the handler computes', () => {
  test.each([
    ['a dispatch-ready result', ONE_SERVICE_INTENT, answering()],
    ['a result a gating warning holds', TYPO_INTENT, answering()],
  ])('%s: the dispatch gate decides the same whatever the verification says, or with none', async (_label, intent, nlpMs) => {
    const result = withoutVerification(await resolve(intent, nlpMs(), true));

    const decisions = [undefined, ALL_VERIFIED, allFields('contradicted'), allFields('unverified')].map((verification) =>
      evaluateDispatchGate({ ...result, ...(verification ? { verification } : {}) })
    );

    expect(new Set(decisions.map((decision) => JSON.stringify(decision))).size).toBe(1);
  });

  test('a verified result still needs override:true when a gating warning holds it', async () => {
    const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ constraints: { ...CONSTRAINTS, locationId: 'AU-VIC-MEL-001' } })), true);

    expect(result).toMatchObject({ verification: ALL_VERIFIED, dispatch: { ready: false } });
    expect(result.dispatch).not.toHaveProperty('confirmationToken');
  });
});

// ── The contract (design D8) ─────────────────────────────────────────────────

describe('the output schema declares the field as optional, with the three states', () => {
  const schema = z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA);

  test('a result without it is valid', () => {
    expect(schema.safeParse({ resolved: true }).success).toBe(true);
  });

  test.each(['verified', 'contradicted', 'unverified'] as const)('every key accepts %s, and the parse keeps the object', (state) => {
    const parsed = schema.safeParse({ resolved: true, verification: allFields(state) });

    expect(parsed.success && parsed.data.verification).toEqual(allFields(state));
  });

  test.each([
    ['an unknown state', { ...ALL_VERIFIED, location: 'maybe' }],
    ['an upper-case state', { ...ALL_VERIFIED, overall: 'VERIFIED' }],
    ['a missing field', { overall: 'verified', operation: 'verified', serviceType: 'verified', location: 'verified' }],
    ['a boolean', true],
  ])('rejects %s', (_label, verification) => {
    expect(schema.safeParse({ resolved: true, verification }).success).toBe(false);
  });
});

describe('dispatchIntent accepts a resolve result carrying the verification it was given', () => {
  // A dry run needs the service's base URL: dispatch fails closed without one (no default since issue #328).
  beforeEach(() => {
    vi.stubEnv('IC_MS_BASE_URL', 'http://ic-ms:3000');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test('the input schema accepts it and keeps it, and a dry run gives the same preview as without it', async () => {
    const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved()), true);
    expect(result.verification).toEqual(ALL_VERIFIED);
    const confirmationToken = result.dispatch?.confirmationToken;

    const parsed = z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA).safeParse({ resolveResult: result, confirmationToken, dryRun: true });
    expect(parsed.success && (parsed.data.resolveResult as IntentResolutionResult).verification).toEqual(ALL_VERIFIED);

    const dispatch = (resolveResult: IntentResolutionResult) => handleDispatchIntentTool(null, silentLogger, { resolveResult, confirmationToken, dryRun: true });
    const withIt = await dispatch(result);
    expect(withIt).toEqual(await dispatch(withoutVerification(result)));
    expect(withIt).toMatchObject({ status: 'dry_run' });
  });
});

// ── The reasoning summary shows the states (design D9) ───────────────────────

describe('the reasoning summary log line carries the states and no value', () => {
  test('the line carries the verification the response carries, and none of the compared values', async () => {
    const result = await resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved({ specification: OTHER_SPEC })), true);

    const lines = infoCalls('Reasoning summary recorded');
    expect(lines).toHaveLength(1);
    expect(lines[0][1]).toMatchObject({ verification: result.verification });
    for (const value of [OTHER_SPEC.specId, SPEC_ID, SYDNEY_ID, SERVICE_TYPE]) expect(JSON.stringify(lines[0])).not.toContain(value);
  });

  test('with no verification the line has none', async () => {
    await resolve(ONE_SERVICE_INTENT, null, true);

    const lines = infoCalls('Reasoning summary recorded');
    expect(lines).toHaveLength(1);
    expect((lines[0][1] as Record<string, unknown>).verification).toBeUndefined();
  });
});

describe('a failure in the step omits the verification and does not fail the request', () => {
  const run = (logger: typeof silentLogger) => {
    const result = returned();
    return applyReasoningFields(
      result,
      { aiOutcome: 'resolved', deterministic: snapshot() },
      ONE_SERVICE_INTENT,
      vi.fn().mockResolvedValue({ resolved: false }),
      logger,
      'req-236-failure'
    ).then(() => result);
  };

  test('control: the same inputs give a verification', async () => {
    expect((await run(silentLogger)).verification).toEqual(ALL_VERIFIED);
  });

  test('when the step throws after the verification is computed, the result carries none, and the call resolves', async () => {
    const throwingLogger = { ...silentLogger, info: vi.fn(() => { throw new Error('log sink unavailable'); }) };

    const result = await run(throwingLogger);

    expect(result.verification).toBeUndefined();
    expect(result.reasoning).toBeUndefined();
  });
});
