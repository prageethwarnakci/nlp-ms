/**
 * GitHub issue #407 (OpenSpec change hold-spec-identity-outside-catalogue, design D1, D2, D3, D4; capabilities
 * resolution-reasoning-summary and dispatch-confirmation-gate).
 *
 * Where the deterministic path has no specification (only the AI path resolved, it flagged a domain ambiguity, or it resolved an
 * operation that carries none), nothing checked the AI's specification identity: the per-field verification has no reading to
 * compare it with, and #388's REQUEST_BODY_INCONSISTENT only compares each body copy with the result's own top level, so a
 * triple that mixes catalogue rows (spec A's id and IRI with spec B's specKey), written the same in both copies, agreed. It was
 * held only by overridable holds, so `override: true` dispatched a body whose specKey does not belong to its id.
 *
 * The rule: for an entity-resolution result whose AI path resolved and that the gate treats as resolved, with no deterministic
 * `specId`, the TOP-LEVEL `specification.specId`, `specification.specKey` and `specification.expressionIri` must equal ONE
 * catalogue row's `specId`, `specKey` and `iri`, all three, by `===` on strings (no trim, no case fold). A missing, empty or
 * non-string value, a non-object `specification` and values taken from two rows are each a difference. The rows are the ones the
 * deterministic path parsed from the knowledge base, from every domain; none (an empty or an absent catalogue) means no row
 * matches. A difference adds one SPEC_NOT_IN_CATALOGUE, which withholds dispatch, is signed into the verdict and refuses
 * `override: true`; its message is fixed text. `verification` is unchanged, and a both-resolved result is not checked (the
 * per-field verification compares it, VERIFICATION_CONTRADICTED).
 *
 * First as a pure function (`specNotInCatalogue` and its eligibility, `specNotInCatalogueForDispatch`), then the warning
 * (`verificationContradictionWarnings`), then through the real handler with the shared scripted-AI harness, then through
 * dispatchIntent, and last the accessor that hands the handler the parsed rows (`MultiDomainResolver.getSpecifications`).
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
// auditDispatch too: the dispatchIntent tests run the handler's refusal and confirmation paths.
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined), auditDispatch: vi.fn().mockResolvedValue(undefined) }));

import {
  gatingWarningOffersOverride,
  resendInstructionOf,
  verificationContradictionWarnings,
  type IntentResolutionResult,
  type ResolutionError,
} from '../../../src/tools/intent-resolution.js';
import {
  POST_MERGE_WARNING_REASONS,
  SERVICE_OWNED_WARNING_REASONS,
  specNotInCatalogue,
  specNotInCatalogueForDispatch,
  type DeterministicSnapshot,
  type ReasoningContext,
} from '../../../src/tools/intent-reasoning-summary.js';
import { MultiDomainResolver, type Specification } from '../../../src/tools/service-type-registry.js';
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
  KB_LB_SPEC,
  KB_SPEC,
  LB_EXPRESSION_IRI,
  LB_SPEC_ID,
  LB_SPEC_KEY,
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
  FORGED_STEM,
  forgedWarning,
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

/** The three values a result's specification carries (and the request body's copies of them): a catalogue row's, when it is one. */
interface Triple {
  specId: string;
  specKey: string;
  expressionIri: string;
}

const HSS: Triple = { specId: AI_SPEC_ID, specKey: AI_SPEC_KEY, expressionIri: AI_EXPRESSION_IRI };
const LB: Triple = { specId: LB_SPEC_ID, specKey: LB_SPEC_KEY, expressionIri: LB_EXPRESSION_IRI };
const INVENTED_ID = 'ispec-invented-407';
const INVENTED_KEY = 'invented-spec';
const INVENTED_IRI = 'https://example.com/invented';

/** The catalogue as the deterministic path parses it from the harness's knowledge base (two rows of two domains). */
const ROWS: Specification[] = [
  { specId: HSS.specId, specKey: HSS.specKey, iri: HSS.expressionIri, activeVersion: '1.0' },
  { specId: LB.specId, specKey: LB.specKey, iri: LB.expressionIri, activeVersion: '2.1' },
];

const CONSTRAINTS = { locationId: SYDNEY_ID, serviceType: AI_SERVICE_TYPE, serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true };
const OPERATION = { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 1, reason: 'defined' };

/** The request body of an answer that names `triple` in all three copies, so the body rule (#388) has nothing to hold. */
const bodyNaming = (triple: Triple): Record<string, unknown> => ({
  ...aiRequestBody(),
  intentSpecification: { id: triple.specId, specKey: triple.specKey },
  expression: { iri: triple.expressionIri, expressionValue: { context: { constraints: { serviceType: AI_SERVICE_TYPE } } } },
});

/** A resolved AI answer whose top-level specification and request body both name `triple`: the copies agree. */
const answerNaming = (triple: Triple, overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  aiResolved({ specification: { ...triple }, requestBody: bodyNaming(triple), ...overrides });

// ── specNotInCatalogue as a pure function ────────────────────────────────────

/** The snapshot of a deterministic result that has no specification (it did not resolve, or resolved none). */
const noSpec = (overrides: Partial<DeterministicSnapshot> = {}): DeterministicSnapshot => ({
  resolved: false,
  operation: 'createIntent',
  namesLocation: true,
  ...overrides,
});

/** A returned result whose top level and body both name `triple`: the AI's reading. */
const returning = (triple: Triple = HSS, overrides: Record<string, unknown> = {}): IntentResolutionResult =>
  ({
    resolved: true,
    operation: OPERATION,
    constraints: CONSTRAINTS,
    specification: { ...triple },
    requestBody: bodyNaming(triple),
    ...overrides,
  }) as IntentResolutionResult;

/** `returning()` with one top-level specification value replaced, or removed when `value` is undefined. */
function returningWithTop(key: keyof Triple, value: unknown): IntentResolutionResult {
  const specification: Record<string, unknown> = { ...HSS };
  if (value === undefined) delete specification[key];
  else specification[key] = value;
  return returning(HSS, { specification });
}

const FIELDS: ReadonlyArray<{ key: keyof Triple; invented: string }> = [
  { key: 'specId', invented: INVENTED_ID },
  { key: 'specKey', invented: INVENTED_KEY },
  { key: 'expressionIri', invented: INVENTED_IRI },
];

/** Every way to take each of the three values from one of the two rows, apart from the two rows themselves: six mixed triples. */
const SOURCES = [
  ['the surgical slice', HSS],
  ['the load balancer', LB],
] as const;
const MIXED_TRIPLES: Array<[string, Triple]> = SOURCES.flatMap(([idName, idRow]) =>
  SOURCES.flatMap(([keyName, keyRow]) =>
    SOURCES.map(([iriName, iriRow]): [string, Triple] => [
      `id from ${idName}, key from ${keyName}, IRI from ${iriName}`,
      { specId: idRow.specId, specKey: keyRow.specKey, expressionIri: iriRow.expressionIri },
    ])
  )
).filter(([, triple]) => ![HSS, LB].some((row) => row.specId === triple.specId && row.specKey === triple.specKey && row.expressionIri === triple.expressionIri));

/** The result is held against the catalogue rows, whatever value it carries, and the comparison does not throw. */
function expectHeldWithoutThrowing(result: IntentResolutionResult): void {
  expect(() => specNotInCatalogue(noSpec(), result, ROWS)).not.toThrow();
  expect(specNotInCatalogue(noSpec(), result, ROWS)).toBe(true);
}

describe('specNotInCatalogue: the top-level triple against the catalogue rows, where the deterministic path has no specification (design D1)', () => {
  describe('Positive Cases: no single row matches', () => {
    test.each(MIXED_TRIPLES)('a mixed row, written the same in both copies (%s): held', (_label, triple) => {
      expect(specNotInCatalogue(noSpec(), returning(triple), ROWS)).toBe(true);
    });

    test.each(FIELDS)('$key is a value no row has, the other two a row\'s: held', ({ key, invented }) => {
      expect(specNotInCatalogue(noSpec(), returning({ ...HSS, [key]: invented }), ROWS)).toBe(true);
    });

    test('an invented triple: held', () => {
      expect(specNotInCatalogue(noSpec(), returning({ specId: INVENTED_ID, specKey: INVENTED_KEY, expressionIri: INVENTED_IRI }), ROWS)).toBe(true);
    });

    test.each(FIELDS.flatMap((field) => NOT_A_NON_EMPTY_STRING.map(([label, value]) => [field.key, label, value] as const)))(
      'the top-level %s is %s: a difference, and nothing throws',
      (key, _label, value) => expectHeldWithoutThrowing(returningWithTop(key, value))
    );

    test.each([
      ['a string', 'not-an-object'],
      ['a number', 7],
      ['null', null],
      ['an array', [HSS]],
      ['missing', undefined],
    ])('the top-level specification is %s: a difference, and nothing throws', (_label, specification) => expectHeldWithoutThrowing(returning(HSS, { specification })));

    test.each([
      ['the id in upper case', { specId: HSS.specId.toUpperCase() }],
      ['the key in upper case', { specKey: HSS.specKey.toUpperCase() }],
      ['the IRI in upper case', { expressionIri: HSS.expressionIri.toUpperCase() }],
      ['the id with a trailing space', { specId: `${HSS.specId} ` }],
      ['the key with a trailing space', { specKey: `${HSS.specKey} ` }],
      ['the IRI with a trailing space', { expressionIri: `${HSS.expressionIri} ` }],
      ['the id with a leading space', { specId: ` ${HSS.specId}` }],
      ['the IRI with a trailing slash', { expressionIri: `${HSS.expressionIri}/` }],
    ])('%s: a difference (strict equality, no trim and no change of case)', (_label, change) => {
      expect(specNotInCatalogue(noSpec(), returning({ ...HSS, ...change }), ROWS)).toBe(true);
    });

    test('the catalogue is empty: no row matches, so even a correct triple is held', () => {
      expect(specNotInCatalogue(noSpec(), returning(HSS), [])).toBe(true);
    });

    test('the catalogue is absent: no row matches, so even a correct triple is held', () => {
      expect(specNotInCatalogue(noSpec(), returning(HSS), undefined)).toBe(true);
    });

    test('a row of empty strings does not match a result of empty strings (an empty value is a difference whatever the row says)', () => {
      const result = returning({ specId: '', specKey: '', expressionIri: '' });

      expect(specNotInCatalogue(noSpec(), result, [{ specId: '', specKey: '', iri: '' }])).toBe(true);
    });

    test('only the top level is compared: a correct body beside an off-catalogue top level is held', () => {
      const result = returning({ ...HSS, specId: INVENTED_ID }, { requestBody: bodyNaming(HSS) });

      expect(specNotInCatalogue(noSpec(), result, ROWS)).toBe(true);
    });

    test('keyed on the specification, not on whether the deterministic result resolved: a resolved result with no specification is compared', () => {
      const resolvedWithout = noSpec({ resolved: true, operation: 'deleteIntent' });

      expect(specNotInCatalogue(resolvedWithout, returning({ ...HSS, specKey: LB.specKey }), ROWS)).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test('the triple is one row, the first domain\'s: not held', () => {
      expect(specNotInCatalogue(noSpec(), returning(HSS), ROWS)).toBe(false);
    });

    test('the triple is one row of another domain: not held', () => {
      expect(specNotInCatalogue(noSpec(), returning(LB), ROWS)).toBe(false);
    });

    test('the catalogue holds only the other row: the first row\'s triple is held', () => {
      expect(specNotInCatalogue(noSpec(), returning(HSS), [ROWS[1]])).toBe(true);
      expect(specNotInCatalogue(noSpec(), returning(HSS), [ROWS[0]])).toBe(false);
    });

    test('a row\'s activeVersion plays no part: a row without one matches', () => {
      expect(specNotInCatalogue(noSpec(), returning(HSS), [{ specId: HSS.specId, specKey: HSS.specKey, iri: HSS.expressionIri }])).toBe(false);
    });

    test('the deterministic path has a specification: not compared here (the per-field verification compares it), whatever the triple', () => {
      expect(specNotInCatalogue(noSpec({ resolved: true, specId: HSS.specId }), returning({ ...HSS, specKey: LB.specKey }), ROWS)).toBe(false);
      expect(specNotInCatalogue(noSpec({ resolved: true, specId: HSS.specId }), returning({ specId: INVENTED_ID, specKey: INVENTED_KEY, expressionIri: INVENTED_IRI }), [])).toBe(false);
    });

    test('the body\'s copies are not compared: a correct top level beside a body that names another entry is not held (the body rule\'s)', () => {
      const result = returning(HSS, { requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specKey, LB.specKey) });

      expect(specNotInCatalogue(noSpec(), result, ROWS)).toBe(false);
    });

    test('a malformed request body does not matter: only the top level is read', () => {
      expect(() => specNotInCatalogue(noSpec(), returning(HSS, { requestBody: 'x' }), ROWS)).not.toThrow();
      expect(specNotInCatalogue(noSpec(), returning(HSS, { requestBody: 'x' }), ROWS)).toBe(false);
    });

    test('pure: it changes neither the result, the snapshot nor the rows, and reads frozen arguments without writing to them', () => {
      const result = deepFreeze(returning({ ...HSS, specKey: LB.specKey }));
      const snapshot = deepFreeze(noSpec());
      const rows = deepFreeze(ROWS.map((row) => ({ ...row })));
      const before = JSON.stringify([result, snapshot, rows]);

      expect(() => specNotInCatalogue(snapshot, result, rows)).not.toThrow();
      expect(JSON.stringify([result, snapshot, rows])).toBe(before);
    });
  });
});

describe('specNotInCatalogueForDispatch: the eligibility of the per-field verification (design D1)', () => {
  const offCatalogue = returning({ ...HSS, specKey: LB.specKey });
  const context = (overrides: Partial<ReasoningContext> = {}): ReasoningContext => ({
    aiOutcome: 'resolved',
    deterministic: noSpec(),
    specCatalogue: ROWS,
    ...overrides,
  });

  test('an AI-resolved entity-resolution result off the catalogue: held', () => {
    expect(specNotInCatalogueForDispatch(context(), offCatalogue)).toBe(true);
  });

  test('an AI-resolved entity-resolution result that is one row: not held', () => {
    expect(specNotInCatalogueForDispatch(context(), returning(HSS))).toBe(false);
    expect(specNotInCatalogueForDispatch(context(), returning(LB))).toBe(false);
  });

  test('a result the gate treats as resolved (a truthy resolved that is not true): held', () => {
    expect(specNotInCatalogueForDispatch(context(), { ...offCatalogue, resolved: 'yes' } as unknown as IntentResolutionResult)).toBe(true);
  });

  test('no catalogue on the context (an exit that parsed none): no row matches, held, even for a correct triple', () => {
    expect(specNotInCatalogueForDispatch(context({ specCatalogue: undefined }), returning(HSS))).toBe(true);
  });

  test('an empty catalogue on the context: held, even for a correct triple', () => {
    expect(specNotInCatalogueForDispatch(context({ specCatalogue: [] }), returning(HSS))).toBe(true);
  });

  test.each(CONTEXTS_WITHOUT_A_COMPARISON)('%s: not held, whatever the triple and the catalogue', (_label, overrides) => {
    expect(specNotInCatalogueForDispatch(context(overrides), offCatalogue)).toBe(false);
    expect(specNotInCatalogueForDispatch(context({ ...overrides, specCatalogue: [] }), offCatalogue)).toBe(false);
  });

  test('an unresolved result: not held', () => {
    expect(specNotInCatalogueForDispatch(context(), { ...offCatalogue, resolved: false })).toBe(false);
  });

  test.each(OPERATIONS_WITHOUT_AN_INTENT_BODY)('%s sends no Intent body, so it is not checked', (_label, operation) => {
    expect(specNotInCatalogueForDispatch(context({ specCatalogue: [] }), { ...offCatalogue, operation } as IntentResolutionResult)).toBe(false);
  });

  test('the deterministic path resolved a specification: not checked (VERIFICATION_CONTRADICTED compares it)', () => {
    expect(specNotInCatalogueForDispatch(context({ deterministic: noSpec({ resolved: true, specId: HSS.specId }) }), offCatalogue)).toBe(false);
  });
});

// ── The warning (design D3, D4) ──────────────────────────────────────────────

/** The closing sentence of the hold, written out here: a test that read the production text could not catch a change to it. */
const CLOSING_SENTENCE = ' Dispatch is withheld. Re-send the request naming the specification and service type you want.';
const RESEND_SPECIFICATION = 'Re-send the request naming the specification and service type you want.';
const CATALOGUE_SENTENCE = 'The specification this result returns does not match one entry of the specification catalogue.';

const catalogueWarning: ResolutionError = {
  code: 'VALIDATION_WARNING',
  reason: 'SPEC_NOT_IN_CATALOGUE',
  message: `${CATALOGUE_SENTENCE}${CLOSING_SENTENCE}`,
  httpStatus: 200,
};

describe('verificationContradictionWarnings: the SPEC_NOT_IN_CATALOGUE hold', () => {
  const checks = (specNotInCatalogueCheck: boolean, more: Record<string, unknown> = {}) => ({
    operationContradicted: false,
    inconsistentBodyFields: [] as Array<'specification' | 'serviceType'>,
    specNotInCatalogue: specNotInCatalogueCheck,
    ...more,
  });

  test('the check is true: one hold, with the fixed text', () => {
    expect(verificationContradictionWarnings(undefined, [], checks(true))).toEqual([catalogueWarning]);
  });

  test('the check is false: no hold', () => {
    expect(verificationContradictionWarnings(undefined, [], checks(false))).toEqual([]);
  });

  test('the message says the specification does not match one catalogue entry and that dispatch is withheld, and never offers an override', () => {
    const [warning] = verificationContradictionWarnings(undefined, [], checks(true));

    expect(warning.message).toContain('does not match one entry of the specification catalogue');
    expect(warning.message).toContain('Dispatch is withheld.');
    expect(warning.message).not.toMatch(/override/i);
  });

  test('the hold refuses override, and its re-send instruction is the specification and service type one', () => {
    const [warning] = verificationContradictionWarnings(undefined, [], checks(true));

    expect(gatingWarningOffersOverride(warning)).toBe(false);
    expect(resendInstructionOf('SPEC_NOT_IN_CATALOGUE')).toBe(RESEND_SPECIFICATION);
    expect(warning.message.endsWith(RESEND_SPECIFICATION)).toBe(true);
  });

  test('the other re-send instruction is unchanged: any other hold still asks for an explicit operation', () => {
    expect(resendInstructionOf('AI_ONLY_UNCORROBORATED')).toBe('Re-send the request with an explicit operation and, for an existing resource, its id.');
    expect(resendInstructionOf('REQUEST_BODY_INCONSISTENT')).toBe(RESEND_SPECIFICATION);
    expect(resendInstructionOf('VERIFICATION_CONTRADICTED')).toBe(RESEND_SPECIFICATION);
  });

  test('beside every other hold: the specification identity holds sit together, before the operation hold and the advisory', () => {
    const reading = { overall: 'contradicted', operation: 'verified', serviceType: 'contradicted', location: 'contradicted', specification: 'verified' } as const;

    expect(
      verificationContradictionWarnings(reading, [], checks(true, { operationContradicted: true, inconsistentBodyFields: ['specification'] })).map((warning) => warning.reason)
    ).toEqual(['VERIFICATION_CONTRADICTED', 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE', 'OPERATION_DIVERGENCE', 'VERIFICATION_CONTRADICTED_ADVISORY']);
  });

  test('the reason is owned by the service: an AI-written copy is dropped at ingress, and it is not one the handler\'s later strip may drop', () => {
    expect(SERVICE_OWNED_WARNING_REASONS.has('SPEC_NOT_IN_CATALOGUE')).toBe(true);
    expect(POST_MERGE_WARNING_REASONS.has('SPEC_NOT_IN_CATALOGUE')).toBe(false);
  });
});

// ── Through the real handler ─────────────────────────────────────────────────

/** A locationless create: the deterministic path classifies createIntent and fails (LOCATION_NOT_PROVIDED), after parsing the catalogue. */
const LOCATIONLESS_CREATE = 'create surgical slice';
/** Two services by exact alias with a create verb: the deterministic path flags the domain ambiguity, and commits to no domain. */
const AMBIGUOUS_CREATE_INTENT = 'create a surgical slice with load balancing in Sydney';
/** A read with no id the deterministic path classifies (getIntent) and then fails on: the AI-only read case. */
const READ_TEXT = 'show me the status of the old gateway';
const DRAFT_ID = 'draft-407';
const SUBMIT_DRAFT = { service: 'ic-ms', operation: 'submitExistingDraft', operationClass: 'conditional', inScope: true, confidence: 1, reason: 'defined', target: { draftId: DRAFT_ID } };
const GET_WITHOUT_ID = { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined' };
const DELETE_INTENT = { service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1, reason: 'defined', target: { intentId: 'int-7' } };
const AUTHOR_SPEC_DRAFT = { service: 'id-ms', operation: 'authorSpecDraft', operationClass: 'conditional', inScope: true, confidence: 1, reason: 'defined', target: { draftId: 'ispec-9' } };

/** Both catalogue files served (two domains), the harness's load-balancer row beside the surgical slice's. */
const TWO_ROWS: KbScript = { loadBalancerSpec: true };

interface Case extends ResolveInput {
  name: string;
  /** Every warning reason the result carries, in order (the gating ones are signed too). */
  reasons: string[];
  /** The AI-written values that must not reach any message. */
  aiValues: string[];
}

const LOCATION_HOLDS = ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED'];

const HELD: Case[] = [
  {
    // The issue's example: spec A's id and IRI with spec B's specKey, the same in both copies.
    name: 'an AI-only create naming the surgical slice\'s id and IRI with the load balancer\'s specKey, in both copies',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNaming({ ...HSS, specKey: LB.specKey }),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [LB.specKey],
  },
  {
    name: 'an AI-only create naming the load balancer\'s id and IRI with the surgical slice\'s specKey, in both copies',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNaming({ specId: LB.specId, specKey: HSS.specKey, expressionIri: LB.expressionIri }),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [LB.specId, LB.expressionIri],
  },
  {
    name: 'an AI-only create with an invented id and the right key and IRI',
    intent: LOCATIONLESS_CREATE,
    answer: answerNaming({ ...HSS, specId: INVENTED_ID }),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [INVENTED_ID],
  },
  {
    name: 'an AI-only create with an invented specKey and the right id and IRI',
    intent: LOCATIONLESS_CREATE,
    answer: answerNaming({ ...HSS, specKey: INVENTED_KEY }),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [INVENTED_KEY],
  },
  {
    name: 'an AI-only create with an invented IRI and the right id and key',
    intent: LOCATIONLESS_CREATE,
    answer: answerNaming({ ...HSS, expressionIri: INVENTED_IRI }),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [INVENTED_IRI],
  },
  {
    name: 'an AI-only create naming an invented triple',
    intent: LOCATIONLESS_CREATE,
    answer: answerNaming({ specId: INVENTED_ID, specKey: INVENTED_KEY, expressionIri: INVENTED_IRI }),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [INVENTED_ID, INVENTED_KEY, INVENTED_IRI],
  },
  {
    name: 'an AI-only create whose specKey differs from the row\'s only in case',
    intent: LOCATIONLESS_CREATE,
    answer: answerNaming({ ...HSS, specKey: HSS.specKey.toUpperCase() }),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [HSS.specKey.toUpperCase()],
  },
  {
    name: 'an AI-only create whose id carries a trailing space',
    intent: LOCATIONLESS_CREATE,
    answer: answerNaming({ ...HSS, specId: `${HSS.specId} ` }),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [`${HSS.specId} `],
  },
  {
    name: 'an AI-only create whose IRI carries a trailing slash',
    intent: LOCATIONLESS_CREATE,
    answer: answerNaming({ ...HSS, expressionIri: `${HSS.expressionIri}/` }),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [`${HSS.expressionIri}/`],
  },
  {
    // The AI's submitExistingDraft also contradicts the classifier's createIntent (issue #378), a second hold no override lifts.
    name: 'an AI-only submitExistingDraft on a draftId naming a mixed-row triple',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNaming({ ...HSS, specKey: LB.specKey }, { operation: SUBMIT_DRAFT }),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE', 'OPERATION_DIVERGENCE'],
    aiValues: [LB.specKey],
  },
  {
    // The path commits to no domain: the catalogue is every domain's rows, not the selected domain's.
    name: 'a domain ambiguity whose answer names a mixed-row triple',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_ROWS,
    answer: answerNaming({ ...HSS, specKey: LB.specKey }),
    reasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED', 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [LB.specKey],
  },
  {
    name: 'a domain ambiguity whose answer names an invented id',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_ROWS,
    answer: answerNaming({ ...HSS, specId: INVENTED_ID }),
    reasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED', 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [INVENTED_ID],
  },
  {
    // The knowledge base returned no chunk at all (KB_UNAVAILABLE): no rows were parsed, so no row matches.
    name: 'an AI-only create naming the surgical slice\'s own correct triple, where the knowledge base returned nothing (no catalogue parsed)',
    intent: LOCATIONLESS_CREATE,
    kb: { emptyPasses: 99 },
    answer: answerNaming(HSS),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [],
  },
  {
    // The mocked knowledge base answers the resolution-config queries but returns no chunk for the spec identity query (the
    // `withoutCatalogue` fixture): no retrieved chunk holds a catalogue row, so the catalogue has no rows.
    name: 'an AI-only create naming the surgical slice\'s own correct triple, where the knowledge base holds no catalogue (no rows)',
    intent: LOCATIONLESS_CREATE,
    kb: { withoutCatalogue: true },
    answer: answerNaming(HSS),
    reasons: [...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [],
  },
  {
    // Top-level values that pass the ingress check (a truthy id) but are no strings: held, never an INTERNAL_ERROR. Their body copies
    // then differ from them, so the body rule holds as well (REQUEST_BODY_INCONSISTENT first).
    name: 'an AI-only create whose top-level specKey is missing',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({ specification: { specId: HSS.specId, expressionIri: HSS.expressionIri } }),
    reasons: [...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [],
  },
  {
    name: 'an AI-only create whose top-level specKey is a number',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({ specification: { ...HSS, specKey: 42 } }),
    reasons: [...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [],
  },
  {
    name: 'an AI-only create whose top-level expressionIri is missing',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({ specification: { specId: HSS.specId, specKey: HSS.specKey } }),
    reasons: [...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [],
  },
  {
    name: 'an AI-only create whose top-level expressionIri is an object',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({ specification: { ...HSS, expressionIri: { iri: HSS.expressionIri } } }),
    reasons: [...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [],
  },
  {
    name: 'an AI-only create whose top-level specId is a (truthy) number',
    intent: LOCATIONLESS_CREATE,
    answer: aiResolved({ specification: { ...HSS, specId: 42 } }),
    reasons: [...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
    aiValues: [],
  },
];

/** The same results naming one catalogue row in every copy: today's holds and override permissions. */
const ACCEPTED: Array<ResolveInput & { name: string; reasons: string[] }> = [
  {
    name: 'an AI-only create naming the surgical slice\'s row',
    intent: LOCATIONLESS_CREATE,
    answer: answerNaming(HSS),
    reasons: LOCATION_HOLDS,
  },
  {
    name: 'an AI-only create naming the surgical slice\'s row, where the catalogue holds two rows',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNaming(HSS),
    reasons: LOCATION_HOLDS,
  },
  {
    // The deterministic path selected the surgical slice's domain; the load balancer's row is another domain's, and a row all the same.
    name: 'an AI-only create naming the load balancer\'s row, a domain the deterministic path did not select',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNaming(LB),
    reasons: LOCATION_HOLDS,
  },
  {
    // The path commits to no domain (the ambiguity): every domain's rows are the catalogue.
    name: 'a domain ambiguity whose answer names the surgical slice\'s row',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_ROWS,
    answer: answerNaming(HSS),
    reasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED'],
  },
  {
    name: 'a domain ambiguity whose answer names the load balancer\'s row',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_ROWS,
    answer: answerNaming(LB),
    reasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED'],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

describe('resolveIntent holds a result whose specification is no single catalogue row (issue #407)', () => {
  describe('Positive Cases', () => {
    test.each(HELD.map((row) => [row.name, row] as const))('%s: SPEC_NOT_IN_CATALOGUE, not ready, no token, signed with no override', async (_label, row) => {
      const result = await resolveCase(row);

      expectHeldWithNoToken(result);
      expect((result.errors ?? []).map((error) => error.code)).not.toContain('INTERNAL_ERROR');
      expect(reasonsOf(result)).toEqual(row.reasons);
      expect(withReason(result, 'SPEC_NOT_IN_CATALOGUE')).toEqual([catalogueWarning]);
      expect(signedHolds(result)).toMatchObject({ ready: false });
      expect(signedHolds(result).withheld).toContain('SPEC_NOT_IN_CATALOGUE');
      expect(signedHolds(result).noOverride).toContain('SPEC_NOT_IN_CATALOGUE');
      expect(JSON.stringify(result.guidance ?? '')).not.toMatch(/override/i);
      // The hold leaves the verification as it was: only the AI resolved, so the specification is unverified (design D1).
      if (result.verification) expect(result.verification).toMatchObject({ specification: 'unverified' });
    });

    test.each(HELD.filter((row) => row.aiValues.length > 0).map((row) => [row.name, row] as const))(
      '%s: the message holds no value of the result, the correct ones included',
      async (_label, row) => {
        const result = await resolveCase(row);

        const [warning] = withReason(result, 'SPEC_NOT_IN_CATALOGUE');
        for (const value of [...row.aiValues, ...Object.values(HSS), ...Object.values(LB)]) expect(warning.message).not.toContain(value);
        expect(JSON.stringify(result.warnings)).not.toContain(row.aiValues[0]);
      }
    );

    test('the mixed-row create of the issue: the AI\'s values are kept in both copies, the specification stays unverified, and the body rule is silent', async () => {
      const result = await resolveCase(HELD[0]);

      expect(result).toMatchObject({
        specification: { specId: HSS.specId, specKey: LB.specKey, expressionIri: HSS.expressionIri },
        requestBody: { intentSpecification: { id: HSS.specId, specKey: LB.specKey }, expression: { iri: HSS.expressionIri } },
        verification: { overall: 'unverified', operation: 'verified', serviceType: 'unverified', location: 'unverified', specification: 'unverified' },
      });
      expect(withReason(result, 'REQUEST_BODY_INCONSISTENT')).toEqual([]);
      expect(signedHolds(result)).toMatchObject({ withheld: ['LOCATION_NOT_GROUNDED', 'SPEC_NOT_IN_CATALOGUE'], noOverride: ['SPEC_NOT_IN_CATALOGUE'] });
      expectSchemaValid(result);
    });

    test('a result off the catalogue and with a body that differs from its top level carries both holds, each with its own text', async () => {
      const result = await resolveCase({
        intent: LOCATIONLESS_CREATE,
        answer: aiResolved({ specification: { ...HSS, specId: INVENTED_ID }, requestBody: bodyNaming(HSS) }),
      });

      expect(reasonsOf(result)).toEqual([...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE']);
      expect(withReason(result, 'SPEC_NOT_IN_CATALOGUE')).toEqual([catalogueWarning]);
      expect(withReason(result, 'REQUEST_BODY_INCONSISTENT')[0].message).toContain('does not carry the specification this result returns');
      expect(signedHolds(result)).toMatchObject({
        withheld: ['LOCATION_NOT_GROUNDED', 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
        noOverride: ['REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
      });
    });

    test('a deterministic path that resolved a delete without searching the knowledge base, beside an AI create: no catalogue was parsed, so the create is held beside the merge\'s own operation hold', async () => {
      const result = await resolveCase({ intent: 'delete intent int-7', answer: answerNaming(HSS) });

      // The premise: both paths resolved and disagree on the operation, so the merge's OPERATION_DIVERGENCE refuses override already.
      expect(withReason(result, 'OPERATION_DIVERGENCE')).toHaveLength(1);
      expect(withReason(result, 'SPEC_NOT_IN_CATALOGUE')).toEqual([catalogueWarning]);
      expect(signedHolds(result).noOverride).toEqual(expect.arrayContaining(['OPERATION_DIVERGENCE', 'SPEC_NOT_IN_CATALOGUE']));
    });

    test('a forged SPEC_NOT_IN_CATALOGUE on an off-catalogue answer is replaced by the service\'s own: one warning, the fixed text', async () => {
      const forged = forgedWarning('SPEC_NOT_IN_CATALOGUE');
      const result = await resolveCase({ intent: LOCATIONLESS_CREATE, answer: answerNaming({ ...HSS, specId: INVENTED_ID }, { warnings: [forged] }) });

      expect(withReason(result, 'SPEC_NOT_IN_CATALOGUE')).toEqual([catalogueWarning]);
      expect(JSON.stringify(result)).not.toContain(FORGED_STEM);
    });

    test('the hold does not depend on the display step: when it throws, the result has no verification but is still held', () =>
      whileTheDisplayStepThrows(async () => {
        const result = await resolveCase(HELD[0]);

        expect(result).not.toHaveProperty('verification');
        expect(withReason(result, 'SPEC_NOT_IN_CATALOGUE')).toEqual([catalogueWarning]);
        expect(signedHolds(result).noOverride).toEqual(['SPEC_NOT_IN_CATALOGUE']);
      }));

    test('the log line names the reason, never a compared value', async () => {
      await resolveCase(HELD[0]);

      const lines = logLinesNaming('SPEC_NOT_IN_CATALOGUE');
      expect(lines).toHaveLength(1);
      expect(lines[0][1]).toMatchObject({ reasons: ['SPEC_NOT_IN_CATALOGUE'] });
      for (const value of [...Object.values(HSS), ...Object.values(LB), SYDNEY_ID, AI_SERVICE_TYPE]) {
        expect(JSON.stringify(lines[0])).not.toContain(value);
      }
    });
  });

  describe('Negative Cases', () => {
    test.each(ACCEPTED.map((row) => [row.name, row] as const))('%s: no SPEC_NOT_IN_CATALOGUE, and today\'s holds, all of which allow an override', async (_label, row) => {
      const result = await resolveCase(row);

      expect(reasonsOf(result)).toEqual(row.reasons);
      expect(withReason(result, 'SPEC_NOT_IN_CATALOGUE')).toEqual([]);
      // Every warning but the non-gating path-failure note is a hold (the verdict signs them sorted), and none refuses an override.
      expect(signedHolds(result)).toMatchObject({
        ready: false,
        withheld: row.reasons.filter((reason) => reason !== 'DETERMINISTIC_PATH_FAILED').sort(),
        noOverride: [],
      });
    });

    test('a body that disagrees with a correct top level is the body rule\'s: REQUEST_BODY_INCONSISTENT and no SPEC_NOT_IN_CATALOGUE', async () => {
      const result = await resolveCase({
        intent: LOCATIONLESS_CREATE,
        kb: TWO_ROWS,
        answer: aiResolved({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specKey, LB.specKey) }),
      });

      expect(reasonsOf(result)).toEqual([...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT']);
      expect(signedHolds(result).noOverride).toEqual(['REQUEST_BODY_INCONSISTENT']);
    });

    test('both paths resolved and agreeing in every field: no SPEC_NOT_IN_CATALOGUE, and dispatch-ready as before', async () => {
      const result = await resolveCase({ intent: ONE_SERVICE_INTENT, answer: aiResolved() });

      expect(result).not.toHaveProperty('warnings');
      expect(result.dispatch?.ready).toBe(true);
    });

    test.each([
      ['an off-catalogue triple', answerNaming({ ...HSS, specId: INVENTED_ID }), TWO_ROWS],
      ['a mixed-row triple', answerNaming({ ...HSS, specKey: LB.specKey }), TWO_ROWS],
      ['the load balancer\'s row, a correct catalogue row the deterministic reading does not have', answerNaming(LB), TWO_ROWS],
    ] as const)('both paths resolved and the AI returns %s: the deterministic reading contradicts it, VERIFICATION_CONTRADICTED alone', async (_label, answer, kb) => {
      const result = await resolveCase({ intent: ONE_SERVICE_INTENT, kb, answer });

      expect(reasonsOf(result)).toEqual(['VERIFICATION_CONTRADICTED']);
      expect(result.verification).toMatchObject({ specification: 'contradicted' });
    });

    test.each([
      ['a read', READ_TEXT, aiResolved({ operation: GET_WITHOUT_ID, specification: { ...HSS, specId: INVENTED_ID } })],
      ['a delete', 'delete intent int-7', aiResolved({ operation: DELETE_INTENT, specification: { ...HSS, specId: INVENTED_ID } })],
      [
        'the authoring of a specification',
        'activate the intent specification draft ispec-9',
        aiResolved({ operation: AUTHOR_SPEC_DRAFT, specification: { ...HSS, specId: INVENTED_ID } }),
      ],
    ] as const)('%s carries no reasoning block and sends no Intent body: not checked, whatever its specification', async (_label, intent, answer) => {
      const result = await resolveCase({ intent, kb: { emptyPasses: 99 }, answer });

      expect(result.reasoning).toBeUndefined();
      expect(reasonsOf(result)).not.toContain('SPEC_NOT_IN_CATALOGUE');
    });

    test('no AI provider, or an AI path that failed: no hold', async () => {
      for (const result of await resolveWithoutAnAiReading(LOCATIONLESS_CREATE)) expect(reasonsOf(result)).not.toContain('SPEC_NOT_IN_CATALOGUE');
    });

    test('an AI path that ran but did not resolve: no hold', async () => {
      const result = await resolveCase({
        intent: LOCATIONLESS_CREATE,
        answer: { resolved: false, refinementNeeded: true, guidance: 'Please say more.', specification: { ...HSS, specId: INVENTED_ID } },
      });

      expect(reasonsOf(result)).not.toContain('SPEC_NOT_IN_CATALOGUE');
    });

    test.each([
      ['a string', 'not-an-object'],
      ['a number', 7],
      ['null', null],
      ['an array', [HSS]],
    ])('a top-level specification that is %s never reaches the rule: the ingress check drops the AI answer (no specId), so the result is the deterministic one, unresolved and not dispatchable', async (_label, specification) => {
      const result = await resolveCase({ intent: LOCATIONLESS_CREATE, answer: aiResolved({ specification }) });

      expect(result).toMatchObject({ resolved: false, dispatch: { ready: false } });
      expect((result.errors ?? []).map((error) => error.code)).not.toContain('INTERNAL_ERROR');
      expect((result.errors ?? []).map((error) => error.reason)).toEqual(['LOCATION_NOT_PROVIDED']);
      expect(reasonsOf(result)).not.toContain('SPEC_NOT_IN_CATALOGUE');
    });

    test('an AI-written SPEC_NOT_IN_CATALOGUE on an agreeing answer is dropped: the result is the one the same answer gets without it', () =>
      expectForgedWarningDropped('SPEC_NOT_IN_CATALOGUE'));

    test('an AI-written SPEC_NOT_IN_CATALOGUE on an AI-only answer that is one row is dropped: today\'s holds, nothing more', async () => {
      const forged = forgedWarning('SPEC_NOT_IN_CATALOGUE');
      const result = await resolveCase({ intent: LOCATIONLESS_CREATE, answer: answerNaming(HSS, { warnings: [forged] }) });

      expect(reasonsOf(result)).toEqual(LOCATION_HOLDS);
      expect(signedHolds(result).noOverride).toEqual([]);
    });
  });
});

describe('dispatchIntent refuses the held result, with and without override, and accepts an accepted row\'s override', () => {
  beforeEach(() => {
    vi.stubEnv('IC_MS_BASE_URL', 'http://ic-ms:3000');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test.each(HELD.map((row) => [row.name, row] as const))('%s: HOLDS without override, HOLD_NOT_OVERRIDABLE with it, closing with the specification instruction', async (_label, row) => {
    await expectHoldRefused(await resolveCase(row), 'SPEC_NOT_IN_CATALOGUE', RESEND_SPECIFICATION);
  });

  test.each(ACCEPTED.filter((row) => row.reasons.includes('LOCATION_NOT_GROUNDED')).map((row) => [row.name, row] as const))(
    '%s: override returns needs_confirmation with a token, as before',
    async (_label, row) => {
      await expectOverrideNeedsConfirmation(await resolveCase(row));
    }
  );
});

// ── The rows the handler is given (design D2) ────────────────────────────────

describe('MultiDomainResolver.getSpecifications: the rows its catalogue parsed', () => {
  const resolverFrom = (text: string): MultiDomainResolver => {
    const resolver = new MultiDomainResolver();
    resolver.initializeFromKB(text);
    return resolver;
  };

  test('returns the harness\'s rows, in order, with their id, key, IRI and active version', () => {
    expect(resolverFrom(`${KB_SPEC}\n${KB_LB_SPEC}`).getSpecifications()).toEqual(ROWS);
  });

  test('returns one row for one catalogue row', () => {
    expect(resolverFrom(KB_SPEC).getSpecifications()).toEqual([ROWS[0]]);
  });

  test('returns no row before the knowledge base text is read, and none for text that holds no catalogue', () => {
    expect(new MultiDomainResolver().getSpecifications()).toEqual([]);
    expect(resolverFrom('no catalogue in this text').getSpecifications()).toEqual([]);
  });

  test('is the same count the diagnostics report, and reading it changes nothing', () => {
    const resolver = resolverFrom(`${KB_SPEC}\n${KB_LB_SPEC}`);

    const before = resolver.getDiagnostics();
    resolver.getSpecifications();

    expect(resolver.getSpecifications()).toHaveLength(before.specCount);
    expect(resolver.getDiagnostics()).toEqual(before);
    expect(resolver.resolveSpec('surgical slice').spec).toMatchObject({ specId: HSS.specId });
  });
});
