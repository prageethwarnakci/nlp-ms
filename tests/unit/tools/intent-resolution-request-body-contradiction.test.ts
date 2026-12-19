/**
 * GitHub issue #374 (OpenSpec change compare-request-body-ids-in-verification, capability resolution-reasoning-summary).
 *
 * The confirmation token and the signed dispatch verdict bind a digest of `requestBody`, and dispatchIntent sends that body. On an
 * AI-resolved path the body is the AI's own JSON, with its own copies of the specification id (`intentSpecification.id`), the
 * specification IRI (`expression.iri`) and the service type (`expression.expressionValue.context.constraints.serviceType`).
 * Before this change the per-field comparison (`compareReading`) read only the top-level `specification.specId` and
 * `constraints.serviceType`, so an answer whose top level agreed with the deterministic reading and whose body named another
 * specification or service type came back `verified` and dispatch-ready, with a token, for a body the deterministic reading
 * contradicts. That is the bypass this file pins closed.
 *
 * The rule (design D1, D2, D5): `specification` compares the top-level id and the body's id with the deterministic id, and the
 * body's IRI with the deterministic body's IRI when there is one; `serviceType` compares the top-level and the body's service
 * type with the deterministic one. A field is `unverified` when the deterministic value is absent, otherwise `contradicted` when
 * any compared copy is not the same string (missing, empty, not a string, or under a parent that is not an object included),
 * otherwise `verified`. The comparison never throws. The hold and the display stay one comparison (design D3), so the
 * existing VERIFICATION_CONTRADICTED hold, which no override lifts, follows.
 *
 * First as a pure function, then through the real handler from the AI's raw text with the shared scripted-AI harness, then
 * through dispatchIntent. The display==hold invariant for the new rows is in intent-resolution-verification.test.ts (its
 * PRESENT table), and the same body-only cases run against the AI stub in
 * tests/integration/tools/ai-stub-resolve-intent.test.ts (its eleventh phase).
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
// auditDispatch too: the dispatchIntent tests run the handler's refusal path.
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined), auditDispatch: vi.fn().mockResolvedValue(undefined) }));

import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import type { IntentResolutionResult, ResolutionError } from '../../../src/tools/intent-resolution.js';
import { compareReading, type DeterministicSnapshot } from '../../../src/tools/intent-reasoning-summary.js';
import { verdictDecision } from './helpers/dispatch-decision.js';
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
  nlpMsAnswering,
  resolve,
  silentLogger,
  SYDNEY_ID,
} from './helpers/reasoning-summary-harness.js';
import { ONE_SERVICE_INTENT } from './helpers/ai-answer-paths.js';
import { expectSchemaValid } from './helpers/operation-candidates-harness.js';

type Verification = NonNullable<IntentResolutionResult['verification']>;
type HeldField = 'specification' | 'serviceType';

const ALL_VERIFIED: Verification = { overall: 'verified', operation: 'verified', serviceType: 'verified', location: 'verified', specification: 'verified' };
/** ALL_VERIFIED with the given fields contradicted, and so the overall state. */
const contradicting = (...fields: HeldField[]): Verification => ({ ...ALL_VERIFIED, ...Object.fromEntries(fields.map((field) => [field, 'contradicted'])), overall: 'contradicted' });

const OTHER_SPEC_ID = 'ispec-other-001';
const OTHER_IRI = 'https://example.com/other';
const OTHER_SERVICE_TYPE = 'load-balancing';
const CONSTRAINTS = { locationId: SYDNEY_ID, serviceType: AI_SERVICE_TYPE, serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true };
const OTHER_SPEC = { specId: OTHER_SPEC_ID, specKey: 'other-spec', expressionIri: OTHER_IRI };

/** The four body copies (the specKey since issue #391), the field each belongs to, its label in the hold's message, and another value. */
const BODY_COPIES = [
  { copy: 'intentSpecification.id', path: BODY_COPY_PATHS.specId, field: 'specification', label: 'specification', other: OTHER_SPEC_ID },
  { copy: 'intentSpecification.specKey', path: BODY_COPY_PATHS.specKey, field: 'specification', label: 'specification', other: 'application-load-balancer-spec' },
  { copy: 'expression.iri', path: BODY_COPY_PATHS.iri, field: 'specification', label: 'specification', other: OTHER_IRI },
  { copy: 'expression.expressionValue.context.constraints.serviceType', path: BODY_COPY_PATHS.serviceType, field: 'serviceType', label: 'service type', other: OTHER_SERVICE_TYPE },
] as const;

/** A value at a copy that is not the deterministic string (design D2: each is a difference). */
const NOT_THE_STRING: Array<[string, unknown]> = [
  ['missing', undefined],
  ['empty', ''],
  ['a number', 42],
  ['null', null],
  ['a boolean', true],
  ['an object', { id: AI_SPEC_ID, iri: AI_EXPRESSION_IRI, serviceType: AI_SERVICE_TYPE }],
  ['an array', [AI_SPEC_ID]],
  ['the same text in another letter case', 'ISPEC-HSS-001'],
];

/** A parent on the way to a copy, as a value that is not an object (design D5: defensive reads). */
const MALFORMED_PARENTS: Array<[string, unknown]> = [
  ['an array', []],
  ['an array holding the copies', [{ id: AI_SPEC_ID, iri: AI_EXPRESSION_IRI, serviceType: AI_SERVICE_TYPE }]],
  ['a number', 7],
  ['null', null],
  ['a string', 'not-an-object'],
  ['a boolean', true],
];

/** Each level of the body above a copy, and the fields whose copies sit under it. */
const PARENT_LEVELS: Array<{ level: string; path: readonly string[]; fields: HeldField[] }> = [
  { level: 'intentSpecification', path: ['intentSpecification'], fields: ['specification'] },
  { level: 'expression', path: ['expression'], fields: ['specification', 'serviceType'] },
  { level: 'expression.expressionValue', path: ['expression', 'expressionValue'], fields: ['serviceType'] },
  { level: 'expression.expressionValue.context', path: ['expression', 'expressionValue', 'context'], fields: ['serviceType'] },
  { level: 'expression.expressionValue.context.constraints', path: ['expression', 'expressionValue', 'context', 'constraints'], fields: ['serviceType'] },
];

// ── compareReading as a pure function ───────────────────────────────────────

/** The deterministic result for the honest query: resolved, with the canned values, including its request body's IRI. */
const snapshot = (overrides: Partial<DeterministicSnapshot> = {}): DeterministicSnapshot => ({
  resolved: true,
  operation: 'createIntent',
  serviceTypeConfidence: 1,
  locationStatus: 'grounded',
  namesLocation: true,
  serviceType: AI_SERVICE_TYPE,
  specId: AI_SPEC_ID,
  specKey: AI_SPEC_KEY,
  expressionIri: AI_EXPRESSION_IRI,
  groundedLocationId: SYDNEY_ID,
  ...overrides,
});

/** A returned result whose top level is the deterministic reading, with the given request body (undefined: no body). */
const returned = (requestBody: unknown, overrides: Record<string, unknown> = {}): IntentResolutionResult =>
  ({
    resolved: true,
    operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1, reason: 'defined' },
    constraints: CONSTRAINTS,
    specification: { specId: AI_SPEC_ID, specKey: AI_SPEC_KEY, expressionIri: AI_EXPRESSION_IRI },
    requestBody,
    ...overrides,
  }) as IntentResolutionResult;

describe('compareReading: every copy the request body carries is compared (design D1, D2)', () => {
  describe('Positive Cases: a copy that differs is contradicted', () => {
    test('every copy, top level and body, is the deterministic one: all verified', () => {
      expect(compareReading(snapshot(), returned(aiRequestBody()))).toEqual(ALL_VERIFIED);
    });

    test.each(BODY_COPIES)('the body\'s $copy differs, the top level agrees: $field contradicted, and so is the overall state', ({ path, field, other }) => {
      expect(compareReading(snapshot(), returned(aiRequestBodyWith(path, other)))).toEqual(contradicting(field));
    });

    test.each(BODY_COPIES.flatMap((copy) => NOT_THE_STRING.map(([label, value]) => [copy.copy, label, copy, value] as const)))(
      'the body\'s %s is %s: contradicted (strict, as for the top-level copy)',
      (_copy, _label, { path, field }, value) => {
        expect(compareReading(snapshot(), returned(aiRequestBodyWith(path, value)))).toEqual(contradicting(field));
      }
    );

    test.each(PARENT_LEVELS.flatMap((level) => MALFORMED_PARENTS.map(([label, value]) => [level.level, label, level, value] as const)))(
      'the body\'s %s is %s: every copy under it is a difference, and nothing throws',
      (_level, _label, { path, fields }, value) => {
        const result = returned(aiRequestBodyWith(path, value));

        expect(() => compareReading(snapshot(), result)).not.toThrow();
        expect(compareReading(snapshot(), result)).toEqual(contradicting(...fields));
      }
    );

    test.each([
      ['missing', undefined],
      ...MALFORMED_PARENTS,
    ])('the request body itself is %s: both fields contradicted, and nothing throws', (_label, requestBody) => {
      const result = returned(requestBody);

      expect(() => compareReading(snapshot(), result)).not.toThrow();
      expect(compareReading(snapshot(), result)).toEqual(contradicting('specification', 'serviceType'));
    });

    test('the reverse: the top-level specification id differs over an agreeing body: contradicted', () => {
      expect(compareReading(snapshot(), returned(aiRequestBody(), { specification: OTHER_SPEC }))).toEqual(contradicting('specification'));
    });

    test('the reverse: the top-level service type differs over an agreeing body: contradicted', () => {
      expect(compareReading(snapshot(), returned(aiRequestBody(), { constraints: { ...CONSTRAINTS, serviceType: OTHER_SERVICE_TYPE } }))).toEqual(contradicting('serviceType'));
    });

    test('one field contradicted at the top level and the other in the body: both contradicted', () => {
      const result = returned(aiRequestBodyWith(BODY_COPY_PATHS.serviceType, OTHER_SERVICE_TYPE), { specification: OTHER_SPEC });

      expect(compareReading(snapshot(), result)).toEqual(contradicting('specification', 'serviceType'));
    });

    test('the body\'s id and IRI both name the other specification, the top level agrees: contradicted', () => {
      const body = aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID);
      (body.expression as Record<string, unknown>).iri = OTHER_IRI;

      expect(compareReading(snapshot(), returned(body))).toEqual(contradicting('specification'));
    });

    test('the IRI is compared with the deterministic body\'s IRI, not with the returned top-level specification.expressionIri', () => {
      const result = returned(aiRequestBodyWith(BODY_COPY_PATHS.iri, OTHER_IRI), { specification: { specId: AI_SPEC_ID, specKey: 'k', expressionIri: OTHER_IRI } });

      expect(compareReading(snapshot(), result).specification).toBe('contradicted');
    });
  });

  describe('Negative Cases: no deterministic value to compare with', () => {
    test.each([
      ['an agreeing body', aiRequestBody()],
      ['a body naming another specification id', aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID)],
      ['a body naming another IRI', aiRequestBodyWith(BODY_COPY_PATHS.iri, OTHER_IRI)],
      ['a body with no intentSpecification', aiRequestBodyWith(['intentSpecification'], undefined)],
      ['a body whose intentSpecification is an array', aiRequestBodyWith(['intentSpecification'], [])],
      ['no body', undefined],
    ])('no deterministic specification id (nor IRI), %s: specification unverified, whatever the copies', (_label, requestBody) => {
      expect(compareReading(snapshot({ specId: undefined, expressionIri: undefined }), returned(requestBody)).specification).toBe('unverified');
    });

    test('no deterministic specification id, though the snapshot has an IRI: specification unverified (the id is the field\'s value)', () => {
      expect(compareReading(snapshot({ specId: undefined }), returned(aiRequestBodyWith(BODY_COPY_PATHS.iri, OTHER_IRI))).specification).toBe('unverified');
    });

    test.each([
      ['an agreeing body', aiRequestBody()],
      ['a body naming another service type', aiRequestBodyWith(BODY_COPY_PATHS.serviceType, OTHER_SERVICE_TYPE)],
      ['a body with no service type', aiRequestBodyWith(BODY_COPY_PATHS.serviceType, undefined)],
      ['a body whose constraints is a string', aiRequestBodyWith(['expression', 'expressionValue', 'context', 'constraints'], 'x')],
      ['no body', undefined],
    ])('no deterministic service type, %s: serviceType unverified, whatever the copies', (_label, requestBody) => {
      expect(compareReading(snapshot({ serviceType: undefined }), returned(requestBody)).serviceType).toBe('unverified');
    });

    test('only the AI path resolved, and its top level and body disagree with each other: unverified (design D4, no self-consistency hold)', () => {
      const unresolved = snapshot({ resolved: false, serviceType: undefined, specId: undefined, expressionIri: undefined, groundedLocationId: undefined });
      const result = returned(aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID));

      expect(compareReading(unresolved, result)).toMatchObject({ specification: 'unverified', serviceType: 'unverified' });
    });

    test.each([
      ['another IRI', OTHER_IRI],
      ['no IRI', undefined],
      ['a number', 42],
    ])('no deterministic IRI: the body\'s IRI is not compared (%s), so the specification is verified when both ids agree', (_label, iri) => {
      expect(compareReading(snapshot({ expressionIri: undefined }), returned(aiRequestBodyWith(BODY_COPY_PATHS.iri, iri)))).toEqual(ALL_VERIFIED);
    });

    test('no deterministic IRI: the body\'s specification id is still compared', () => {
      expect(compareReading(snapshot({ expressionIri: undefined }), returned(aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID))).specification).toBe('contradicted');
    });

    test('pure: it changes neither the result nor the snapshot, and reads a frozen body without writing to it', () => {
      const deepFreeze = <T>(value: T): T => {
        if (value && typeof value === 'object') {
          for (const child of Object.values(value)) deepFreeze(child);
          Object.freeze(value);
        }
        return value;
      };
      const result = deepFreeze(returned(aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID)));
      const deterministic = deepFreeze(snapshot());
      const before = JSON.stringify([result, deterministic]);

      expect(() => compareReading(deterministic, result)).not.toThrow();
      expect(JSON.stringify([result, deterministic])).toBe(before);
    });
  });
});

// ── Through the real handler ─────────────────────────────────────────────────

/** The hold's message, written out here: a test that read the production text could not catch a change to it. */
const holdWarning = (labels: string): ResolutionError => ({
  code: 'VALIDATION_WARNING',
  reason: 'VERIFICATION_CONTRADICTED',
  message: `The deterministic reading of the query contradicts the ${labels} this result returns. Dispatch is withheld. Re-send the request naming the specification and service type you want.`,
  httpStatus: 200,
});

const signedHolds = (result: IntentResolutionResult) => verdictDecision(result.dispatch?.verdict) as { ready: boolean; withheld: string[]; noOverride: string[] };
const reasonsOf = (result: IntentResolutionResult): string[] => (result.warnings ?? []).map((warning) => warning.reason);
const errorCodesOf = (result: IntentResolutionResult): string[] => (result.errors ?? []).map((error) => error.code);

/** One resolveIntent call, the AI answering the honest query with the agreeing answer and these overrides. */
const resolveWith = (overrides: Record<string, unknown>): Promise<IntentResolutionResult> => resolve(ONE_SERVICE_INTENT, nlpMsAnswering(aiResolved(overrides)), true);

/** The held result: resolved, the fields contradicted, exactly the hold naming them, not ready, no token, signed with no override. */
function expectHeld(result: IntentResolutionResult, fields: HeldField[], labels: string): void {
  expect(result).toMatchObject({ resolved: true, verification: contradicting(...fields), dispatch: { ready: false } });
  expect(result.dispatch).not.toHaveProperty('confirmationToken');
  expect(result.warnings).toEqual([holdWarning(labels)]);
  expect(signedHolds(result)).toMatchObject({ ready: false, withheld: ['VERIFICATION_CONTRADICTED'], noOverride: ['VERIFICATION_CONTRADICTED'] });
  expect(JSON.stringify(result.guidance ?? '')).not.toMatch(/override/i);
  expect(errorCodesOf(result)).not.toContain('INTERNAL_ERROR');
  expectSchemaValid(result);
}

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

describe('resolveIntent holds a result whose request body the deterministic reading contradicts (the issue\'s bypass)', () => {
  describe('Positive Cases', () => {
    test.each(BODY_COPIES)('the body\'s $copy names another value, every top-level field agrees: held, naming the $label', async ({ path, field, label, other }) => {
      const result = await resolveWith({ requestBody: aiRequestBodyWith(path, other) });

      // The premise of the bypass: the top level is the deterministic reading, and the body keeps the AI's value.
      expect(result).toMatchObject({ specification: { specId: AI_SPEC_ID }, constraints: { serviceType: AI_SERVICE_TYPE } });
      expect(JSON.stringify(result.requestBody)).toContain(other);
      expectHeld(result, [field], label);
      // The message is fixed text: the AI's value is not in it.
      expect(JSON.stringify(result.warnings)).not.toContain(other);
    });

    test('the reverse: the top-level specification names another one over an agreeing body: held', async () => {
      const result = await resolveWith({ specification: OTHER_SPEC });

      expect(result.requestBody).toMatchObject({ intentSpecification: { id: AI_SPEC_ID }, expression: { iri: AI_EXPRESSION_IRI } });
      expectHeld(result, ['specification'], 'specification');
    });

    test('the reverse: the top-level service type names another one over an agreeing body: held', async () => {
      const result = await resolveWith({ constraints: { ...CONSTRAINTS, serviceType: OTHER_SERVICE_TYPE } });

      expect(result.requestBody).toMatchObject({ expression: { expressionValue: { context: { constraints: { serviceType: AI_SERVICE_TYPE } } } } });
      expectHeld(result, ['serviceType'], 'service type');
    });

    test('the body names another specification and another service type: one hold naming both', async () => {
      const body = aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID);
      (body.expression as { expressionValue: { context: { constraints: Record<string, unknown> } } }).expressionValue.context.constraints.serviceType = OTHER_SERVICE_TYPE;

      expectHeld(await resolveWith({ requestBody: body }), ['specification', 'serviceType'], 'specification and service type');
    });

    test.each(BODY_COPIES)('the body has no $copy: held, naming the $label (design D2, strict)', async ({ path, field, label }) => {
      expectHeld(await resolveWith({ requestBody: aiRequestBodyWith(path, undefined) }), [field], label);
    });

    // A level inside `expression` that is not an object (`expressionValue`, `context`, `constraints`, ...) is not held here: since
    // issue #390 it makes the AI path fail at ingress (the block below).
    test.each([
      ['intentSpecification is an array', ['intentSpecification'], [{ id: AI_SPEC_ID }], ['specification'], 'specification'],
      ['intentSpecification is a number', ['intentSpecification'], 42, ['specification'], 'specification'],
      ['intentSpecification.id is a number', BODY_COPY_PATHS.specId, 1, ['specification'], 'specification'],
      ['expression.iri is a number', BODY_COPY_PATHS.iri, 1, ['specification'], 'specification'],
      ['expression.iri is an object', BODY_COPY_PATHS.iri, { href: AI_EXPRESSION_IRI }, ['specification'], 'specification'],
      ['the body\'s service type is a number', BODY_COPY_PATHS.serviceType, 1, ['serviceType'], 'service type'],
      ['the body\'s service type is an array', BODY_COPY_PATHS.serviceType, [AI_SERVICE_TYPE], ['serviceType'], 'service type'],
      ['expression is a string', ['expression'], 'not-an-object', ['specification', 'serviceType'], 'specification and service type'],
      ['expression is a number', ['expression'], 3, ['specification', 'serviceType'], 'specification and service type'],
    ] as const)('a malformed copy (%s), with object constraints: held, not an internal error', async (_label, path, value, fields, labels) => {
      expectHeld(await resolveWith({ requestBody: aiRequestBodyWith(path, value) }), [...fields], labels);
    });
  });

  describe('Negative Cases', () => {
    test('the agreeing control: every copy is the deterministic one, so the result is ready with a token, every field verified and no warning', async () => {
      const result = await resolveWith({});

      expect(result.requestBody).toMatchObject({
        intentSpecification: { id: AI_SPEC_ID },
        expression: { iri: AI_EXPRESSION_IRI, expressionValue: { context: { constraints: { serviceType: AI_SERVICE_TYPE } } } },
      });
      expect(result).toMatchObject({ verification: ALL_VERIFIED, dispatch: { ready: true, confirmationToken: expect.any(String) } });
      expect(result).not.toHaveProperty('warnings');
      expect(signedHolds(result)).toMatchObject({ ready: true, withheld: [], noOverride: [] });
    });

    test('only the AI path resolved, its body naming another specification: unverified, no VERIFICATION_CONTRADICTED, and held by REQUEST_BODY_INCONSISTENT instead (issue #388)', async () => {
      installKb({ emptyPasses: 99 });
      const result = await resolveWith({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, OTHER_SPEC_ID) });

      expect(result.verification).toMatchObject({ specification: 'unverified', serviceType: 'unverified' });
      expect(reasonsOf(result)).not.toContain('VERIFICATION_CONTRADICTED');
      // The deterministic path has no value to compare the copies with, so the body is compared with the result's own top level
      // (OpenSpec change close-contradicted-reading-gaps, design D3): see intent-resolution-request-body-inconsistent.test.ts.
      expect(reasonsOf(result)).toContain('REQUEST_BODY_INCONSISTENT');
      expect(signedHolds(result).noOverride).toContain('REQUEST_BODY_INCONSISTENT');
    });

    test('no AI provider: the deterministic body, no verification and no hold', async () => {
      const result = await resolve(ONE_SERVICE_INTENT, null, true);

      expect(result).not.toHaveProperty('verification');
      expect(reasonsOf(result)).not.toContain('VERIFICATION_CONTRADICTED');
      expect(result.dispatch?.ready).toBe(true);
    });
  });
});

describe('a level inside the body\'s expression that is not an object makes the AI path fail, so the malformed body is never returned, signed or sent (issue #390)', () => {
  // Pinned here as fail-closed by #374 (design Risks, review CR-001): earlier merge steps wrote into the AI body, and a truthy
  // primitive where they expect an object made them throw, ending in INTERNAL_ERROR with no token. Since issue #390 ingress
  // (validateAIResolvedResult) treats such an answer as a failed AI path, before the merge. The deterministic path resolved this
  // query, so the result is its result, with AI_PATH_FAILED: what the same query returns with no AI provider, dispatch-ready as
  // that is, its token and signed verdict binding the deterministic body. No part of the AI's body is in it, so no token binds
  // that. The AI-only path (no deterministic result: not dispatch-ready, no token, an override sends nothing) and every level are
  // pinned by intent-resolution-malformed-ai-body.test.ts. A body, `intentSpecification` or `expression` that is not an object
  // is still held by the comparison (the table above).
  const CONTEXT_PATH = ['expression', 'expressionValue', 'context'];
  const AI_LOCATION_ID = 'AU-VIC-MEL-001';
  test.each([
    [
      'the body\'s constraints is a string, under a grounded deterministic location the merge writes over the AI\'s',
      { constraints: { ...CONSTRAINTS, locationId: AI_LOCATION_ID }, requestBody: aiRequestBodyWith([...CONTEXT_PATH, 'constraints'], 'not-an-object') },
    ],
    [
      'the body\'s constraints is a number, under a grounded deterministic location the merge writes over the AI\'s',
      { constraints: { ...CONSTRAINTS, locationId: AI_LOCATION_ID }, requestBody: aiRequestBodyWith([...CONTEXT_PATH, 'constraints'], 5) },
    ],
    ['the body\'s constraints.location is a string', { requestBody: aiRequestBodyWith([...CONTEXT_PATH, 'constraints', 'location'], 'not-an-object') }],
    ['the body\'s constraints.location is a number', { requestBody: aiRequestBodyWith([...CONTEXT_PATH, 'constraints', 'location'], 1) }],
    ['the body\'s constraints is a string and no step writes into it (no location override)', { requestBody: aiRequestBodyWith([...CONTEXT_PATH, 'constraints'], 'not-an-object') }],
    ['the body\'s context is a number', { requestBody: aiRequestBodyWith(CONTEXT_PATH, 7) }],
    ['the body\'s expressionValue is a string', { requestBody: aiRequestBodyWith(['expression', 'expressionValue'], 'not-an-object') }],
  ])('%s: the deterministic result, as with no AI provider, and nothing of the AI\'s body', async (_label, overrides) => {
    const result = await resolveWith(overrides);
    const control = await resolve(ONE_SERVICE_INTENT, null, true);

    expect(errorCodesOf(result)).not.toContain('INTERNAL_ERROR');
    expect(reasonsOf(result)).toEqual(['AI_PATH_FAILED']);
    expect(result.requestBody).toEqual(control.requestBody);
    expect(result.dispatch?.ready).toBe(control.dispatch?.ready);
    expect(signedHolds(result)).toEqual(signedHolds(control));
    expect(JSON.stringify(result)).not.toContain('not-an-object');
    expect(JSON.stringify(result)).not.toContain(AI_LOCATION_ID);
    expectSchemaValid(result);
  });
});

describe('dispatchIntent refuses the bypass result, with and without override', () => {
  beforeEach(() => {
    vi.stubEnv('IC_MS_BASE_URL', 'http://ic-ms:3000');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each(BODY_COPIES)('the body\'s $copy contradicted: DISPATCH_NOT_READY (HOLDS) without override, HOLD_NOT_OVERRIDABLE with it, and nothing sent', async ({ path, other }) => {
    const result = await resolveWith({ requestBody: aiRequestBodyWith(path, other) });

    const plain = await handleDispatchIntentTool(null, silentLogger, { resolveResult: result });
    const override = await handleDispatchIntentTool(null, silentLogger, { resolveResult: result, override: true });

    expect(plain).toMatchObject({ status: 'error', reason: 'HOLDS', error: { code: 'DISPATCH_NOT_READY' } });
    expect(plain.error?.message).toContain('VERIFICATION_CONTRADICTED');
    expect(override).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(override.error?.message).toContain('VERIFICATION_CONTRADICTED');
    for (const refusal of [plain, override]) {
      expect(refusal).not.toHaveProperty('confirmationToken');
      expect(refusal).not.toHaveProperty('request');
    }
  });
});
