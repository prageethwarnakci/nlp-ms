/**
 * GitHub issue #388 (OpenSpec change close-contradicted-reading-gaps, design D3, D4, D5; capabilities resolution-reasoning-summary
 * and dispatch-confirmation-gate).
 *
 * The signed verdict binds a digest of `requestBody`, and dispatchIntent sends that body. Where the deterministic path has a
 * value for the specification or the service type, the per-field verification compares every body copy with it (issues #374,
 * #391). Where it has none (only the AI path resolved, the deterministic path flagged a domain ambiguity, or it resolved an
 * operation that carries no specification), nothing compared the body: an answer whose top level names one specification and
 * whose body names another was held only by overridable holds, so `override: true` dispatched a body the result does not
 * describe.
 *
 * The rule: for each field whose deterministic value is absent, the body's copies are compared with the result's own top level:
 *   specification  `requestBody.intentSpecification.id`        with `specification.specId`
 *                  `requestBody.intentSpecification.specKey`   with `specification.specKey`
 *                  `requestBody.expression.iri`                 with `specification.expressionIri`
 *   service type   `requestBody.expression.expressionValue.context.constraints.serviceType`   with `constraints.serviceType`
 * A pair agrees only when both copies are the same non-empty string; anything else, a malformed parent included, is a
 * difference, and the comparison never throws. A disagreeing field adds one REQUEST_BODY_INCONSISTENT, which withholds
 * dispatch, is signed into the verdict and refuses `override: true`. The eligibility is the per-field verification's (an
 * entity-resolution result whose AI path resolved and that the gate treats as resolved), and `verification` is unchanged.
 *
 * First as a pure function (`inconsistentBodyFields` and its eligibility, `inconsistentBodyFieldsForDispatch`), then the
 * warning (`verificationContradictionWarnings`), then through the real handler with the shared scripted-AI harness, then
 * through dispatchIntent.
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
// auditDispatch too: the dispatchIntent tests run the handler's refusal and confirmation paths.
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined), auditDispatch: vi.fn().mockResolvedValue(undefined) }));

import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import {
  gatingWarningOffersOverride,
  resendInstructionOf,
  verificationContradictionWarnings,
  type IntentResolutionResult,
  type ResolutionError,
} from '../../../src/tools/intent-resolution.js';
import {
  inconsistentBodyFields,
  inconsistentBodyFieldsForDispatch,
  type DeterministicSnapshot,
  type ReasoningContext,
} from '../../../src/tools/intent-reasoning-summary.js';
import {
  AI_EXPRESSION_IRI,
  AI_SERVICE_TYPE,
  AI_SPEC_ID,
  AI_SPEC_KEY,
  aiRequestBody,
  aiRequestBodyWith,
  aiResolved,
  BODY_COPY_PATHS,
  installKb,
  silentLogger,
  SYDNEY_ID,
  type KbScript,
} from './helpers/reasoning-summary-harness.js';
import { ONE_SERVICE_INTENT } from './helpers/ai-answer-paths.js';
import {
  CONTEXTS_WITHOUT_A_COMPARISON,
  deepFreeze,
  expectForgedWarningDropped,
  expectHeldWithNoToken,
  expectHoldRefused,
  expectOverrideNeedsConfirmation,
  logLinesNaming,
  NOT_A_NON_EMPTY_STRING,
  OPERATIONS_WITHOUT_AN_INTENT_BODY,
  reasonsOf,
  resolveCase,
  resolveWithoutAnAiReading,
  signedHolds,
  whileTheDisplayStepThrows,
  withReason,
  type ResolveInput,
} from './helpers/hold-assertions.js';
import { expectSchemaValid } from './helpers/operation-candidates-harness.js';
import { useInMemorySpentNonceStore } from './helpers/spent-nonce-store.js';

// Spends go to a fresh in-memory store per test, never to a database the shell's POSTGRES_HOST names (#350, CR-003).
useInMemorySpentNonceStore();

type BodyField = 'specification' | 'serviceType';

const OTHER_SPEC_ID = 'ispec-lb-001';
const OTHER_SPEC_KEY = 'application-load-balancer-spec';
const OTHER_IRI = 'https://example.com/other';
const OTHER_SERVICE_TYPE = 'load-balancing';
const CONSTRAINTS = { locationId: SYDNEY_ID, serviceType: AI_SERVICE_TYPE, serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true };
const SPECIFICATION = { specId: AI_SPEC_ID, specKey: AI_SPEC_KEY, expressionIri: AI_EXPRESSION_IRI };

/** Each body copy, the top-level copy it is compared with, the field both belong to, and another value for it. */
const PAIRS = [
  { copy: 'intentSpecification.id', body: BODY_COPY_PATHS.specId, top: ['specification', 'specId'], field: 'specification', other: OTHER_SPEC_ID },
  { copy: 'intentSpecification.specKey', body: BODY_COPY_PATHS.specKey, top: ['specification', 'specKey'], field: 'specification', other: OTHER_SPEC_KEY },
  { copy: 'expression.iri', body: BODY_COPY_PATHS.iri, top: ['specification', 'expressionIri'], field: 'specification', other: OTHER_IRI },
  {
    copy: 'expression.expressionValue.context.constraints.serviceType',
    body: BODY_COPY_PATHS.serviceType,
    top: ['constraints', 'serviceType'],
    field: 'serviceType',
    other: OTHER_SERVICE_TYPE,
  },
] as const;

/** A parent on the way to a body copy, as a value that is not an object, and the fields whose copies sit under it. */
const MALFORMED_BODY_PARENTS: Array<{ level: string; path: readonly string[]; fields: BodyField[] }> = [
  { level: 'intentSpecification', path: ['intentSpecification'], fields: ['specification'] },
  { level: 'expression', path: ['expression'], fields: ['specification', 'serviceType'] },
  { level: 'expression.expressionValue.context.constraints', path: ['expression', 'expressionValue', 'context', 'constraints'], fields: ['serviceType'] },
];
const MALFORMED_VALUES: Array<[string, unknown]> = [
  ['an array', []],
  ['a number', 7],
  ['null', null],
  ['a string', 'not-an-object'],
];

// ── inconsistentBodyFields as a pure function ────────────────────────────────

/** The snapshot of a deterministic result that has no value for either field (it did not resolve). */
const noValues = (overrides: Partial<DeterministicSnapshot> = {}): DeterministicSnapshot => ({
  resolved: false,
  operation: 'createIntent',
  namesLocation: true,
  ...overrides,
});

/** A returned result whose top level and body agree: the AI's honest reading. */
const returned = (overrides: Record<string, unknown> = {}): IntentResolutionResult =>
  ({
    resolved: true,
    operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1, reason: 'defined' },
    constraints: CONSTRAINTS,
    specification: SPECIFICATION,
    requestBody: aiRequestBody(),
    ...overrides,
  }) as IntentResolutionResult;

/** `returned()` with the top-level value at `path` replaced, or removed when `value` is undefined. */
function returnedWithTopLevel(path: readonly string[], value: unknown): IntentResolutionResult {
  const result = JSON.parse(JSON.stringify(returned())) as Record<string, Record<string, unknown>>;
  const [parent, key] = path;
  if (value === undefined) delete result[parent][key];
  else result[parent][key] = value;
  return result as unknown as IntentResolutionResult;
}

describe('inconsistentBodyFields: a body copy against the result\'s own top level, where the deterministic path has no value (design D3)', () => {
  describe('Positive Cases: a pair that disagrees names its field', () => {
    test.each(PAIRS)('the body\'s $copy names another value: [$field]', ({ body, field, other }) => {
      expect(inconsistentBodyFields(noValues(), returned({ requestBody: aiRequestBodyWith(body, other) }))).toEqual([field]);
    });

    test.each(PAIRS)('the top-level counterpart of $copy names another value: [$field]', ({ top, field, other }) => {
      expect(inconsistentBodyFields(noValues(), returnedWithTopLevel(top, other))).toEqual([field]);
    });

    test.each(PAIRS.flatMap((pair) => NOT_A_NON_EMPTY_STRING.map(([label, value]) => [pair.copy, label, pair, value] as const)))(
      'the body\'s %s is %s: a difference (strict)',
      (_copy, _label, { body, field }, value) => {
        expect(inconsistentBodyFields(noValues(), returned({ requestBody: aiRequestBodyWith(body, value) }))).toEqual([field]);
      }
    );

    test.each(PAIRS.flatMap((pair) => NOT_A_NON_EMPTY_STRING.map(([label, value]) => [pair.copy, label, pair, value] as const)))(
      'the top-level counterpart of %s is %s: a difference (strict on the top level too)',
      (_copy, _label, { top, field }, value) => {
        expect(inconsistentBodyFields(noValues(), returnedWithTopLevel(top, value))).toEqual([field]);
      }
    );

    test.each(PAIRS)('both copies of $copy are the empty string: a difference (a pair agrees only on a non-empty string)', ({ body, top, field }) => {
      const result = { ...returnedWithTopLevel(top, ''), requestBody: aiRequestBodyWith(body, '') } as IntentResolutionResult;

      expect(inconsistentBodyFields(noValues(), result)).toEqual([field]);
    });

    test.each(MALFORMED_BODY_PARENTS.flatMap((level) => MALFORMED_VALUES.map(([label, value]) => [level.level, label, level, value] as const)))(
      'the body\'s %s is %s: every copy under it is a difference, and nothing throws',
      (_level, _label, { path, fields }, value) => {
        const result = returned({ requestBody: aiRequestBodyWith(path, value) });

        expect(() => inconsistentBodyFields(noValues(), result)).not.toThrow();
        expect(inconsistentBodyFields(noValues(), result)).toEqual(fields);
      }
    );

    test.each([['missing', undefined], ...MALFORMED_VALUES])('the request body itself is %s: both fields, and nothing throws', (_label, requestBody) => {
      const result = returned({ requestBody });

      expect(() => inconsistentBodyFields(noValues(), result)).not.toThrow();
      expect(inconsistentBodyFields(noValues(), result)).toEqual(['specification', 'serviceType']);
    });

    test.each([
      ['the top-level specification is a string', { specification: 'not-an-object' }, ['specification']],
      ['the top-level specification is missing', { specification: undefined }, ['specification']],
      ['the top-level constraints is null', { constraints: null }, ['serviceType']],
    ] as const)('%s: its copies are differences, and nothing throws', (_label, overrides, fields) => {
      const result = returned(overrides);

      expect(() => inconsistentBodyFields(noValues(), result)).not.toThrow();
      expect(inconsistentBodyFields(noValues(), result)).toEqual(fields);
    });

    test('both fields disagree: the specification first, then the service type', () => {
      const body = aiRequestBodyWith(BODY_COPY_PATHS.serviceType, OTHER_SERVICE_TYPE);
      (body.intentSpecification as Record<string, unknown>).id = OTHER_SPEC_ID;

      expect(inconsistentBodyFields(noValues(), returned({ requestBody: body }))).toEqual(['specification', 'serviceType']);
    });

    test('keyed on the field\'s value, not on whether the deterministic result resolved: a resolved result with no specification or service type is compared', () => {
      const resolvedWithout = noValues({ resolved: true, operation: 'deleteIntent' });

      expect(inconsistentBodyFields(resolvedWithout, returned({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID) }))).toEqual(['specification']);
    });
  });

  describe('Negative Cases', () => {
    test('every body copy is the same string as its top-level counterpart: nothing', () => {
      expect(inconsistentBodyFields(noValues(), returned())).toEqual([]);
    });

    test('a field with a deterministic value is not compared here (the per-field verification compares it): the specification', () => {
      const result = returned({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID) });

      expect(inconsistentBodyFields(noValues({ specId: AI_SPEC_ID }), result)).toEqual([]);
    });

    test('a field with a deterministic value is not compared here: the service type', () => {
      const result = returned({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.serviceType, OTHER_SERVICE_TYPE) });

      expect(inconsistentBodyFields(noValues({ serviceType: AI_SERVICE_TYPE }), result)).toEqual([]);
    });

    test('one field with a deterministic value, the other without: only the other is compared', () => {
      const body = aiRequestBodyWith(BODY_COPY_PATHS.serviceType, OTHER_SERVICE_TYPE);
      (body.intentSpecification as Record<string, unknown>).id = OTHER_SPEC_ID;

      expect(inconsistentBodyFields(noValues({ specId: AI_SPEC_ID }), returned({ requestBody: body }))).toEqual(['serviceType']);
    });

    test('the copies are compared with each other only: an agreeing pair of another specification\'s values is consistent', () => {
      const result = returned({
        specification: { specId: OTHER_SPEC_ID, specKey: OTHER_SPEC_KEY, expressionIri: OTHER_IRI },
        requestBody: { ...aiRequestBody(), intentSpecification: { id: OTHER_SPEC_ID, specKey: OTHER_SPEC_KEY }, expression: { iri: OTHER_IRI, expressionValue: { context: { constraints: { serviceType: AI_SERVICE_TYPE } } } } },
      });

      expect(inconsistentBodyFields(noValues(), result)).toEqual([]);
    });

    test('pure: it changes neither the result nor the snapshot, and reads a frozen body without writing to it', () => {
      const result = deepFreeze(returned({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID) }));
      const deterministic = deepFreeze(noValues());
      const before = JSON.stringify([result, deterministic]);

      expect(() => inconsistentBodyFields(deterministic, result)).not.toThrow();
      expect(JSON.stringify([result, deterministic])).toBe(before);
    });
  });
});

describe('inconsistentBodyFieldsForDispatch: the eligibility of the per-field verification (design D3)', () => {
  const inconsistent = returned({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID) });
  const context = (overrides: Partial<ReasoningContext> = {}): ReasoningContext => ({ aiOutcome: 'resolved', deterministic: noValues(), ...overrides });

  test('an AI-resolved entity-resolution result: compared', () => {
    expect(inconsistentBodyFieldsForDispatch(context(), inconsistent)).toEqual(['specification']);
  });

  test('a result the gate treats as resolved (a truthy resolved that is not true): compared', () => {
    expect(inconsistentBodyFieldsForDispatch(context(), { ...inconsistent, resolved: 'yes' } as unknown as IntentResolutionResult)).toEqual(['specification']);
  });

  test.each(CONTEXTS_WITHOUT_A_COMPARISON)('%s: nothing', (_label, overrides) => {
    expect(inconsistentBodyFieldsForDispatch(context(overrides), inconsistent)).toEqual([]);
  });

  test('an unresolved result: nothing', () => {
    expect(inconsistentBodyFieldsForDispatch(context(), { ...inconsistent, resolved: false })).toEqual([]);
  });

  test.each(OPERATIONS_WITHOUT_AN_INTENT_BODY)('%s sends no Intent body, so it is not compared', (_label, operation) => {
    expect(inconsistentBodyFieldsForDispatch(context(), { ...inconsistent, operation } as IntentResolutionResult)).toEqual([]);
  });
});

// ── The warning (design D3, D4) ──────────────────────────────────────────────

/** The closing sentence of the hold, written out here: a test that read the production text could not catch a change to it. */
const CLOSING_SENTENCE = ' Dispatch is withheld. Re-send the request naming the specification and service type you want.';
const RESEND_SPECIFICATION = 'Re-send the request naming the specification and service type you want.';

const inconsistentWarning = (labels: string): ResolutionError => ({
  code: 'VALIDATION_WARNING',
  reason: 'REQUEST_BODY_INCONSISTENT',
  message: `The request body this result would dispatch does not carry the ${labels} this result returns.${CLOSING_SENTENCE}`,
  httpStatus: 200,
});

describe('verificationContradictionWarnings: the REQUEST_BODY_INCONSISTENT hold', () => {
  const checks = (inconsistentBodyFields: BodyField[]) => ({ operationContradicted: false, inconsistentBodyFields, specNotInCatalogue: false, specServiceTypeDomainMismatch: false });

  test.each([
    [['specification'], 'specification'],
    [['serviceType'], 'service type'],
    [['specification', 'serviceType'], 'specification and service type'],
  ] as const)('the fields %j: one hold naming %s, with the fixed text', (fields, labels) => {
    expect(verificationContradictionWarnings(undefined, [], checks([...fields]))).toEqual([inconsistentWarning(labels)]);
  });

  test('a specification-only disagreement does not name the service type, and the message never offers an override', () => {
    const [warning] = verificationContradictionWarnings(undefined, [], checks(['specification']));
    const firstSentence = warning.message.split(CLOSING_SENTENCE)[0];

    expect(firstSentence).toContain('specification');
    expect(firstSentence).not.toContain('service type');
    expect(warning.message).not.toMatch(/override/i);
  });

  test('the hold refuses override, and its re-send instruction is the specification and service type one', () => {
    const [warning] = verificationContradictionWarnings(undefined, [], checks(['serviceType']));

    expect(gatingWarningOffersOverride(warning)).toBe(false);
    expect(resendInstructionOf('REQUEST_BODY_INCONSISTENT')).toBe(RESEND_SPECIFICATION);
  });

  test('no inconsistent field: no hold', () => {
    expect(verificationContradictionWarnings(undefined, [], checks([]))).toEqual([]);
  });

  test('beside a contradicted reading: VERIFICATION_CONTRADICTED first, then this hold', () => {
    const reading = { overall: 'contradicted', operation: 'verified', serviceType: 'contradicted', location: 'verified', specification: 'verified' } as const;

    expect(verificationContradictionWarnings(reading, [], checks(['specification'])).map((warning) => warning.reason)).toEqual([
      'VERIFICATION_CONTRADICTED',
      'REQUEST_BODY_INCONSISTENT',
    ]);
  });
});

// ── Through the real handler ─────────────────────────────────────────────────

/** A locationless create: the deterministic path classifies createIntent and fails (LOCATION_NOT_PROVIDED). */
const LOCATIONLESS_CREATE = 'create surgical slice';
/** Two services by exact alias with a create verb: the deterministic path flags the domain ambiguity. */
const AMBIGUOUS_CREATE_INTENT = 'create a surgical slice with load balancing in Sydney';
const TWO_DOMAINS: KbScript = { secondDomain: true };
/** A read with no id the deterministic path classifies (getIntent) and then fails on: the AI-only read case. */
const READ_TEXT = 'show me the status of the old gateway';
const DRAFT_ID = 'draft-388';
const SUBMIT_DRAFT = { service: 'ic-ms', operation: 'submitExistingDraft', operationClass: 'conditional', inScope: true, confidence: 1, reason: 'defined', target: { draftId: DRAFT_ID } };
const GET_WITHOUT_ID = { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined' };

interface Case extends ResolveInput {
  name: string;
  /** The disagreeing fields' labels, in the hold's message. */
  labels: string;
  /** The AI-written value that must not reach any message. */
  aiValue: string;
  /** The other holds the result carries before this change, in order (the gating ones are signed too). */
  otherReasons: string[];
}

const HELD: Case[] = [
  {
    name: 'an AI-only create whose body names another specification id than its top level',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID) }),
    labels: 'specification',
    aiValue: OTHER_SPEC_ID,
    otherReasons: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED'],
  },
  {
    name: 'an AI-only create whose body carries another catalogue entry\'s specKey',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specKey, OTHER_SPEC_KEY) }),
    labels: 'specification',
    aiValue: OTHER_SPEC_KEY,
    otherReasons: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED'],
  },
  {
    name: 'an AI-only create whose body carries no intentSpecification',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({ requestBody: aiRequestBodyWith(['intentSpecification'], undefined) }),
    labels: 'specification',
    aiValue: AI_SPEC_ID,
    otherReasons: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED'],
  },
  {
    name: 'an AI-only create whose body carries no service type, and whose expression.iri is a number (malformed: held, not an error)',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({
      requestBody: { ...aiRequestBody(), expression: { iri: 7, expressionValue: { context: { constraints: {} } } } },
    }),
    labels: 'specification and service type',
    aiValue: AI_EXPRESSION_IRI,
    otherReasons: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED'],
  },
  {
    // The AI's submitExistingDraft also contradicts the classifier's createIntent (issue #378), a second hold no override lifts.
    name: 'an AI-only submitExistingDraft on a draftId whose body names another service type',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({ operation: SUBMIT_DRAFT, requestBody: aiRequestBodyWith(BODY_COPY_PATHS.serviceType, OTHER_SERVICE_TYPE) }),
    labels: 'service type',
    aiValue: OTHER_SERVICE_TYPE,
    otherReasons: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED', 'OPERATION_DIVERGENCE'],
  },
  {
    name: 'a domain ambiguity whose body carries another specKey than its top level',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_DOMAINS,
    answer: aiResolved({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specKey, OTHER_SPEC_KEY) }),
    labels: 'specification',
    aiValue: OTHER_SPEC_KEY,
    otherReasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED'],
  },
  {
    name: 'a domain ambiguity whose body carries another IRI than its top level',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_DOMAINS,
    answer: aiResolved({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.iri, OTHER_IRI) }),
    labels: 'specification',
    aiValue: OTHER_IRI,
    otherReasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED'],
  },
];

/** The same results, every copy agreeing: today's holds and override permissions. */
const AGREEING: Array<{ name: string; intent: string; kb?: KbScript; answer: Record<string, unknown>; reasons: string[]; overridable: boolean }> = [
  {
    name: 'an AI-only create',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved(),
    reasons: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED'],
    overridable: true,
  },
  {
    // Not overridable, but for the contradicted operation alone (issue #378).
    name: 'an AI-only submitExistingDraft on a draftId',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({ operation: SUBMIT_DRAFT }),
    reasons: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED', 'OPERATION_DIVERGENCE'],
    overridable: false,
  },
  {
    name: 'a domain ambiguity',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_DOMAINS,
    answer: aiResolved(),
    reasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED'],
    overridable: true,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

describe('resolveIntent holds a result whose request body does not carry its own identity (issue #388)', () => {
  describe('Positive Cases', () => {
    test.each(HELD.map((row) => [row.name, row] as const))('%s: REQUEST_BODY_INCONSISTENT, not ready, no token, signed with no override', async (_label, row) => {
      const result = await resolveCase(row);

      expectHeldWithNoToken(result);
      expect(reasonsOf(result)).toEqual([...row.otherReasons, 'REQUEST_BODY_INCONSISTENT'].sort((a, b) => order(a) - order(b)));
      expect(withReason(result, 'REQUEST_BODY_INCONSISTENT')).toEqual([inconsistentWarning(row.labels)]);
      expect(JSON.stringify(result.warnings)).not.toContain(row.aiValue);
      expect(signedHolds(result)).toMatchObject({ ready: false });
      expect(signedHolds(result).withheld).toContain('REQUEST_BODY_INCONSISTENT');
      expect(signedHolds(result).noOverride).toContain('REQUEST_BODY_INCONSISTENT');
      expect(JSON.stringify(result.guidance ?? '')).not.toMatch(/override/i);
      // The field stays unverified: the hold leaves the verification as it was (design D3).
      if (result.verification) expect(result.verification).toMatchObject({ specification: 'unverified', serviceType: 'unverified' });
      expect((result.errors ?? []).map((error) => error.code)).not.toContain('INTERNAL_ERROR');
    });

    test('the AI-only create of the issue: the specification stays unverified, and the AI\'s body is kept as written', async () => {
      const result = await resolveCase(HELD[0]);

      expect(result).toMatchObject({
        specification: { specId: AI_SPEC_ID },
        requestBody: { intentSpecification: { id: OTHER_SPEC_ID } },
        verification: { overall: 'unverified', operation: 'verified', serviceType: 'unverified', location: 'unverified', specification: 'unverified' },
      });
      expect(signedHolds(result)).toMatchObject({ withheld: ['LOCATION_NOT_GROUNDED', 'REQUEST_BODY_INCONSISTENT'], noOverride: ['REQUEST_BODY_INCONSISTENT'] });
      expectSchemaValid(result);
    });

    test('a deterministic result resolved with no specification (a delete) beside an AI write whose body disagrees: compared, and held', async () => {
      const result = await resolveCase({ intent: 'delete intent int-7', answer: aiResolved({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID) }) });

      // The premise: both paths resolved and disagree on the operation, so the merge's OPERATION_DIVERGENCE refuses override.
      expect(withReason(result, 'OPERATION_DIVERGENCE')).toHaveLength(1);
      expect(withReason(result, 'REQUEST_BODY_INCONSISTENT')).toEqual([inconsistentWarning('specification')]);
    });

    test('the hold does not depend on the display step: when it throws, the result has no verification but is still held', () =>
      whileTheDisplayStepThrows(async () => {
        const result = await resolveCase(HELD[0]);

        expect(result).not.toHaveProperty('verification');
        expect(withReason(result, 'REQUEST_BODY_INCONSISTENT')).toEqual([inconsistentWarning('specification')]);
        expect(signedHolds(result).noOverride).toEqual(['REQUEST_BODY_INCONSISTENT']);
      }));

    test('the log line names the reason and the field, never a compared value', async () => {
      await resolveCase(HELD[0]);

      const lines = logLinesNaming('REQUEST_BODY_INCONSISTENT');
      expect(lines).toHaveLength(1);
      expect(lines[0][1]).toMatchObject({ reasons: ['REQUEST_BODY_INCONSISTENT'], inconsistentFields: ['specification'] });
      for (const value of [OTHER_SPEC_ID, AI_SPEC_ID, AI_SPEC_KEY, AI_EXPRESSION_IRI, AI_SERVICE_TYPE, SYDNEY_ID]) {
        expect(JSON.stringify(lines[0])).not.toContain(value);
      }
    });
  });

  describe('Negative Cases', () => {
    test.each(AGREEING.map((row) => [row.name, row] as const))('%s whose copies all agree: no REQUEST_BODY_INCONSISTENT, and today\'s holds', async (_label, row) => {
      const result = await resolveCase(row);

      expect(withReason(result, 'REQUEST_BODY_INCONSISTENT')).toEqual([]);
      expect(reasonsOf(result)).toEqual(row.reasons);
      expect(signedHolds(result).noOverride.length === 0).toBe(row.overridable);
    });

    test('an AI-only corroborated read (no reasoning) gains nothing, whatever its body carries', async () => {
      const result = await resolveCase({ intent: READ_TEXT, answer: aiResolved({ operation: GET_WITHOUT_ID, requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID) }) });

      expect(result.reasoning).toBeUndefined();
      expect(reasonsOf(result)).toEqual(['DETERMINISTIC_PATH_FAILED']);
    });

    test('a field the deterministic path resolved is not compared by this rule: a body naming another specification gets VERIFICATION_CONTRADICTED alone', async () => {
      const result = await resolveCase({ intent: ONE_SERVICE_INTENT, answer: aiResolved({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID) }) });

      expect(reasonsOf(result)).toEqual(['VERIFICATION_CONTRADICTED']);
    });

    test('no AI provider, or an AI path that failed: no hold', async () => {
      for (const result of await resolveWithoutAnAiReading(LOCATIONLESS_CREATE)) expect(reasonsOf(result)).not.toContain('REQUEST_BODY_INCONSISTENT');
    });

    test('an AI-written REQUEST_BODY_INCONSISTENT on an agreeing answer is dropped: the result is the one the same answer gets without it', () =>
      expectForgedWarningDropped('REQUEST_BODY_INCONSISTENT'));
  });
});

/** The order the service adds its warnings in: the merge's first, then the handler's (the hold before the operation hold). */
function order(reason: string): number {
  return ['DETERMINISTIC_PATH_FAILED', 'DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED', 'REQUEST_BODY_INCONSISTENT', 'OPERATION_DIVERGENCE'].indexOf(reason);
}

describe('dispatchIntent refuses the held result, with and without override, and accepts an agreeing control\'s override', () => {
  beforeEach(() => {
    vi.stubEnv('IC_MS_BASE_URL', 'http://ic-ms:3000');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each(HELD.map((row) => [row.name, row] as const))('%s: HOLDS without override, HOLD_NOT_OVERRIDABLE with it, closing with the specification instruction', async (_label, row) => {
    await expectHoldRefused(await resolveCase(row), 'REQUEST_BODY_INCONSISTENT', RESEND_SPECIFICATION);
  });

  test.each(AGREEING.filter((row) => row.overridable).map((row) => [row.name, row] as const))('%s whose copies agree: override returns needs_confirmation with a token, as before', async (_label, row) => {
    await expectOverrideNeedsConfirmation(await resolveCase(row));
  });
});

// ── The #390 probe's shapes (issue #388 comment; spec scenario "A malformed copy is held, not an error") ───

/**
 * The #390 fix fails the AI path at ingress for a non-object level inside `expression`, but leaves the body itself,
 * `intentSpecification` and `expression` to the per-field comparison. Its probe found that on the AI-only path these three
 * shapes were held only by the overridable LOCATION_NOT_GROUNDED, so `override: true` returned a token. Each lacks a
 * specification id or service-type copy, so D3's strict rule holds it. The probe's setup: the real handlers, a knowledge base
 * that answers nothing (the deterministic path resolves nothing), and the query "create a surgical slice in Sydney".
 *
 * That knowledge base returns no chunk, so the deterministic path parses no catalogue and the AI's own (correct) specification
 * is no catalogue row: since issue #407 each shape also carries SPEC_NOT_IN_CATALOGUE. The subject here is the body rule, so the
 * fixture stays and the expected holds gain the reason. The agreeing control, which expects an accepted override, does not use
 * this knowledge base (see its test).
 */
const PROBE_KB: KbScript = { emptyPasses: 99 };
const PROBE_SHAPES = [
  { name: 'the request body itself is the string "x"', requestBody: 'x', labels: 'specification and service type' },
  // The service-type copy sits under `expression`, which is intact: only the specification's copies are missing.
  { name: 'intentSpecification is 42', requestBody: aiRequestBodyWith(['intentSpecification'], 42), labels: 'specification' },
  { name: 'expression is the string "x"', requestBody: aiRequestBodyWith(['expression'], 'x'), labels: 'specification and service type' },
] as const;

const resolveProbe = (requestBody: unknown): Promise<IntentResolutionResult> =>
  resolveCase({ intent: ONE_SERVICE_INTENT, kb: PROBE_KB, answer: aiResolved({ requestBody }) });

describe('the #390 probe\'s shapes on the AI-only path: held by REQUEST_BODY_INCONSISTENT, and override refused (issue #388)', () => {
  beforeEach(() => {
    vi.stubEnv('IC_MS_BASE_URL', 'http://ic-ms:3000');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('Positive Cases', () => {
    test.each(PROBE_SHAPES.map((shape) => [shape.name, shape] as const))('%s: resolved, not ready, no token, signed with no override', async (_label, shape) => {
      const result = await resolveProbe(shape.requestBody);

      expect((result.errors ?? []).map((error) => error.code)).not.toContain('INTERNAL_ERROR');
      expect(result).toMatchObject({ resolved: true, dispatch: { ready: false } });
      expect(result.dispatch).not.toHaveProperty('confirmationToken');
      expect(reasonsOf(result)).toEqual(['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED', 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE']);
      expect(withReason(result, 'REQUEST_BODY_INCONSISTENT')).toEqual([inconsistentWarning(shape.labels)]);
      expect(withReason(result, 'REQUEST_BODY_INCONSISTENT')[0].message).toContain(RESEND_SPECIFICATION);
      expect(signedHolds(result)).toMatchObject({
        ready: false,
        withheld: ['LOCATION_NOT_GROUNDED', 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
        noOverride: ['REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
      });
      expect(JSON.stringify(result.guidance ?? '')).not.toMatch(/override/i);
    });

    test.each(PROBE_SHAPES.map((shape) => [shape.name, shape] as const))('%s: dispatchIntent refuses override with HOLD_NOT_OVERRIDABLE, and issues no token', async (_label, shape) => {
      const result = await resolveProbe(shape.requestBody);

      const override = await handleDispatchIntentTool(null, silentLogger, { resolveResult: result, override: true });

      expect(override).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
      expect(override.error?.message).toContain('REQUEST_BODY_INCONSISTENT');
      expect(override.error?.message).toContain(RESEND_SPECIFICATION);
      expect(override).not.toHaveProperty('confirmationToken');
      expect(override).not.toHaveProperty('request');
    });
  });

  describe('Negative Cases', () => {
    test('the probe\'s agreeing control: no REQUEST_BODY_INCONSISTENT, held by LOCATION_NOT_GROUNDED alone, and the override returns a token as before', async () => {
      // A locationless create instead of the probe's empty knowledge base: the deterministic path then parses the catalogue (and
      // fails on the missing location), so the AI's correct specification is one catalogue row and nothing holds it but the
      // overridable location (issue #407). Against the empty knowledge base it would also carry SPEC_NOT_IN_CATALOGUE.
      const result = await resolveCase({ intent: LOCATIONLESS_CREATE, answer: aiResolved({ requestBody: aiRequestBody() }) });

      expect(reasonsOf(result)).toEqual(['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED']);
      expect(signedHolds(result).noOverride).toEqual([]);

      await expectOverrideNeedsConfirmation(result);
    });
  });
});
