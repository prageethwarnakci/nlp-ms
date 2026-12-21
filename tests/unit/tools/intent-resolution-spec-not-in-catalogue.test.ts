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
 * Issue #430 (OpenSpec change hold-service-type-outside-spec-domain, design D1 to D3) adds the second half of the same rule: when the
 * triple IS one catalogue row, the result's top-level `constraints.serviceType` must belong to the domain of a row those three
 * values equal, else SPEC_SERVICE_TYPE_DOMAIN_MISMATCH (service-owned, withholding, non-overridable). It is tested beside #407's
 * because the two rules exclude each other by construction (no row matched is #407's, a row matched is #430's): the pure function
 * `specServiceTypeDomainMismatch` and its dispatch wrapper, the warning, the real handler, and dispatchIntent.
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
  specServiceTypeDomainMismatch,
  specServiceTypeDomainMismatchForDispatch,
  type DeterministicSnapshot,
  type ReasoningContext,
  type SpecDomain,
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
  domainConfig,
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
const bodyNaming = (triple: Triple, serviceType: unknown = AI_SERVICE_TYPE): Record<string, unknown> => ({
  ...aiRequestBody(),
  intentSpecification: { id: triple.specId, specKey: triple.specKey },
  expression: { iri: triple.expressionIri, expressionValue: { context: { constraints: { serviceType } } } },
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
    specServiceTypeDomainMismatch: false,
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

// ── specServiceTypeDomainMismatch (issue #430) ───────────────────────────────

const LB_SERVICE_TYPE = 'load-balancing';
const SHARED_SERVICE_TYPE = 'shared-type';
const UNDECLARED_SERVICE_TYPE = 'quantum-teleport';
const DOMAIN_HOLD = 'SPEC_SERVICE_TYPE_DOMAIN_MISMATCH';

/** The per-domain data the deterministic path writes for the harness's two domains: each domain's canonical service types and its rows. */
const DOMAINS: readonly SpecDomain[] = [
  { serviceTypes: [AI_SERVICE_TYPE], rows: [ROWS[0]] },
  { serviceTypes: [LB_SERVICE_TYPE], rows: [ROWS[1]] },
];

/** `returning(triple)` with its top-level service type replaced by `serviceType`; the rule does not read the request body. */
const returningType = (triple: Triple, serviceType: unknown, overrides: Record<string, unknown> = {}): IntentResolutionResult =>
  returning(triple, { constraints: { ...CONSTRAINTS, serviceType }, ...overrides });

/** The result is held against the per-domain data, whatever service type it carries, and the check does not throw. */
function expectDomainHeldWithoutThrowing(result: IntentResolutionResult): void {
  expect(() => specServiceTypeDomainMismatch(noSpec(), result, ROWS, DOMAINS)).not.toThrow();
  expect(specServiceTypeDomainMismatch(noSpec(), result, ROWS, DOMAINS)).toBe(true);
}

describe('specServiceTypeDomainMismatch: the top-level service type against the domains that hold the row the result names, where the deterministic path has no specification (issue #430, design D2)', () => {
  describe('Positive Cases: a row matched, and no domain holds both it and the service type', () => {
    test('the issue: the load balancer\'s row with the surgical slice\'s service type: held', () => {
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(LB, AI_SERVICE_TYPE), ROWS, DOMAINS)).toBe(true);
    });

    test('the other way round: the surgical slice\'s row with the load balancer\'s service type: held', () => {
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, LB_SERVICE_TYPE), ROWS, DOMAINS)).toBe(true);
    });

    test.each([
      ['the surgical slice\'s row', HSS],
      ['the load balancer\'s row', LB],
    ] as const)('a service type no domain declares, with %s: held', (_label, triple) => {
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(triple, UNDECLARED_SERVICE_TYPE), ROWS, DOMAINS)).toBe(true);
    });

    test.each([
      ['the canonical value in upper case', AI_SERVICE_TYPE.toUpperCase()],
      ['the canonical value in title case', 'Surgical-connectivity'],
      ['the canonical value with a trailing space', `${AI_SERVICE_TYPE} `],
      ['the canonical value with a leading space', ` ${AI_SERVICE_TYPE}`],
      ['the canonical value with a trailing newline', `${AI_SERVICE_TYPE}\n`],
      ['the canonical value with underscores for hyphens', 'surgical_connectivity'],
      ['an alias of the canonical value', 'surgical slice'],
      ['an alias of the canonical value in title case', 'Surgical Slice'],
    ])('%s: a difference (strict equality: no trim, no change of case, no alias resolution)', (_label, serviceType) => {
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, serviceType), ROWS, DOMAINS)).toBe(true);
    });

    test.each(NOT_A_NON_EMPTY_STRING)('the top-level service type is %s: a difference, and nothing throws', (_label, value) => {
      expectDomainHeldWithoutThrowing(returningType(HSS, value));
    });

    test.each([
      ['a string', 'not-an-object'],
      ['a number', 7],
      ['null', null],
      ['an array', [CONSTRAINTS]],
      ['missing', undefined],
    ])('the top-level constraints is %s: a difference, and nothing throws', (_label, constraints) => {
      expectDomainHeldWithoutThrowing(returning(HSS, { constraints }));
    });

    test('no per-domain information (absent): the matched row is held, never passed (fail closed, design D3)', () => {
      expect(() => specServiceTypeDomainMismatch(noSpec(), returningType(HSS, AI_SERVICE_TYPE), ROWS, undefined)).not.toThrow();
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, AI_SERVICE_TYPE), ROWS, undefined)).toBe(true);
    });

    test('no per-domain information (an empty list): the matched row is held, even with the right service type', () => {
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, AI_SERVICE_TYPE), ROWS, [])).toBe(true);
    });

    test('a domain that holds the row and declares no service type: held', () => {
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, AI_SERVICE_TYPE), ROWS, [{ serviceTypes: [], rows: [ROWS[0]] }])).toBe(true);
    });

    test('a domain that declares the service type and does not hold the row: held (the pairing is one domain\'s, not the union)', () => {
      const split: readonly SpecDomain[] = [{ serviceTypes: [AI_SERVICE_TYPE], rows: [ROWS[1]] }, { serviceTypes: [LB_SERVICE_TYPE], rows: [ROWS[0]] }];

      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, AI_SERVICE_TYPE), ROWS, split)).toBe(true);
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(LB, LB_SERVICE_TYPE), ROWS, split)).toBe(true);
    });

    test('the flat catalogue holds the row but no domain holds it (data that disagrees): held', () => {
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, AI_SERVICE_TYPE), ROWS, [{ serviceTypes: [AI_SERVICE_TYPE], rows: [ROWS[1]] }])).toBe(true);
    });

    test('a domain row that shares the id and the IRI but not the specKey is not the matched row: held', () => {
      const otherKey: readonly SpecDomain[] = [{ serviceTypes: [AI_SERVICE_TYPE], rows: [{ ...ROWS[0], specKey: LB.specKey }] }];

      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, AI_SERVICE_TYPE), ROWS, otherKey)).toBe(true);
    });

    test('only the top level is read: a body that carries a service type of the row\'s domain beside a mismatching top level is held', () => {
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(LB, AI_SERVICE_TYPE, { requestBody: bodyNaming(LB, LB_SERVICE_TYPE) }), ROWS, DOMAINS)).toBe(true);
    });

    test('keyed on the specification, not on whether the deterministic result resolved: a resolved result with no specification is compared', () => {
      const resolvedWithout = noSpec({ resolved: true, operation: 'deleteIntent' });

      expect(specServiceTypeDomainMismatch(resolvedWithout, returningType(LB, AI_SERVICE_TYPE), ROWS, DOMAINS)).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test.each([
      ['the surgical slice\'s row with the surgical slice\'s service type', HSS, AI_SERVICE_TYPE],
      ['the load balancer\'s row with the load balancer\'s service type', LB, LB_SERVICE_TYPE],
    ] as const)('%s: not held', (_label, triple, serviceType) => {
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(triple, serviceType), ROWS, DOMAINS)).toBe(false);
    });

    test('a service type that two domains declare: held only when no domain holds both the row and the type', () => {
      const shared: readonly SpecDomain[] = [
        { serviceTypes: [AI_SERVICE_TYPE, SHARED_SERVICE_TYPE], rows: [ROWS[0]] },
        { serviceTypes: [LB_SERVICE_TYPE, SHARED_SERVICE_TYPE], rows: [ROWS[1]] },
      ];

      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, SHARED_SERVICE_TYPE), ROWS, shared)).toBe(false);
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(LB, SHARED_SERVICE_TYPE), ROWS, shared)).toBe(false);
      // The shared type does not carry a row over to the domain that lacks it: each row still needs its own domain's types.
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, LB_SERVICE_TYPE), ROWS, shared)).toBe(true);
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(LB, AI_SERVICE_TYPE), ROWS, shared)).toBe(true);
    });

    test('a row that two domains hold: held only when no domain holds both the row and the type', () => {
      const twice: readonly SpecDomain[] = [
        { serviceTypes: [AI_SERVICE_TYPE], rows: [ROWS[0]] },
        { serviceTypes: [LB_SERVICE_TYPE], rows: [ROWS[1], ROWS[0]] },
      ];

      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, AI_SERVICE_TYPE), ROWS, twice)).toBe(false);
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, LB_SERVICE_TYPE), ROWS, twice)).toBe(false);
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(LB, LB_SERVICE_TYPE), ROWS, twice)).toBe(false);
      // The load balancer's row is held by one domain only, which does not declare the surgical slice's service type.
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(LB, AI_SERVICE_TYPE), ROWS, twice)).toBe(true);
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, UNDECLARED_SERVICE_TYPE), ROWS, twice)).toBe(true);
    });

    test.each(MIXED_TRIPLES)('no row matched (%s): not held, that is SPEC_NOT_IN_CATALOGUE\'s, whatever the service type', (_label, triple) => {
      for (const serviceType of [AI_SERVICE_TYPE, LB_SERVICE_TYPE, UNDECLARED_SERVICE_TYPE]) {
        expect(specServiceTypeDomainMismatch(noSpec(), returningType(triple, serviceType), ROWS, DOMAINS)).toBe(false);
      }
    });

    test('an invented triple: not held, that is SPEC_NOT_IN_CATALOGUE\'s', () => {
      const invented = { specId: INVENTED_ID, specKey: INVENTED_KEY, expressionIri: INVENTED_IRI };

      expect(specServiceTypeDomainMismatch(noSpec(), returningType(invented, UNDECLARED_SERVICE_TYPE), ROWS, DOMAINS)).toBe(false);
    });

    test.each([
      ['empty', [] as Specification[]],
      ['absent', undefined],
    ])('the catalogue is %s: no row matched, so not held (SPEC_NOT_IN_CATALOGUE\'s), even with a service type no domain declares', (_label, catalogue) => {
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, UNDECLARED_SERVICE_TYPE), catalogue, DOMAINS)).toBe(false);
      expect(specServiceTypeDomainMismatch(noSpec(), returningType(HSS, UNDECLARED_SERVICE_TYPE), catalogue, undefined)).toBe(false);
    });

    test('a triple with a missing or non-string value matches no row: not held, whatever the service type', () => {
      for (const [, value] of NOT_A_NON_EMPTY_STRING) {
        for (const { key } of FIELDS) {
          const result = returningWithTop(key, value);
          expect(() => specServiceTypeDomainMismatch(noSpec(), result, ROWS, DOMAINS)).not.toThrow();
          expect(specServiceTypeDomainMismatch(noSpec(), result, ROWS, DOMAINS)).toBe(false);
        }
      }
    });

    test('the deterministic path has a specification: not compared here (the per-field verification compares the service type), whatever the service type', () => {
      const withSpec = noSpec({ resolved: true, specId: HSS.specId });

      expect(specServiceTypeDomainMismatch(withSpec, returningType(LB, AI_SERVICE_TYPE), ROWS, DOMAINS)).toBe(false);
      expect(specServiceTypeDomainMismatch(withSpec, returningType(HSS, UNDECLARED_SERVICE_TYPE), ROWS, undefined)).toBe(false);
    });

    test('the body\'s copy is not compared: a correct top level beside a body that names another service type is not held (the body rule\'s)', () => {
      const result = returningType(HSS, AI_SERVICE_TYPE, { requestBody: bodyNaming(HSS, LB_SERVICE_TYPE) });

      expect(specServiceTypeDomainMismatch(noSpec(), result, ROWS, DOMAINS)).toBe(false);
    });

    test('a malformed request body does not matter: only the top level is read', () => {
      expect(() => specServiceTypeDomainMismatch(noSpec(), returning(HSS, { requestBody: 'x' }), ROWS, DOMAINS)).not.toThrow();
      expect(specServiceTypeDomainMismatch(noSpec(), returning(HSS, { requestBody: 'x' }), ROWS, DOMAINS)).toBe(false);
    });

    test('the two catalogue rules exclude each other: no result, row or service type is held by both', () => {
      const triples = [HSS, LB, { specId: INVENTED_ID, specKey: INVENTED_KEY, expressionIri: INVENTED_IRI }, ...MIXED_TRIPLES.map(([, triple]) => triple)];
      const serviceTypes: unknown[] = [AI_SERVICE_TYPE, LB_SERVICE_TYPE, UNDECLARED_SERVICE_TYPE, '', 42, undefined];
      const catalogues: Array<readonly Specification[] | undefined> = [ROWS, [ROWS[0]], [ROWS[1]], [], undefined];
      const domainsList: Array<readonly SpecDomain[] | undefined> = [DOMAINS, [], undefined];
      let held = 0;

      for (const triple of triples) {
        for (const serviceType of serviceTypes) {
          for (const catalogue of catalogues) {
            for (const domains of domainsList) {
              const result = returningType(triple, serviceType);
              const notInCatalogue = specNotInCatalogue(noSpec(), result, catalogue);
              const domainMismatch = specServiceTypeDomainMismatch(noSpec(), result, catalogue, domains);
              expect(notInCatalogue && domainMismatch).toBe(false);
              if (domainMismatch) held += 1;
            }
          }
        }
      }
      // The premise: the loop reaches the held branch too, so the exclusion is not vacuous.
      expect(held).toBeGreaterThan(0);
    });

    test('pure: it changes neither the result, the snapshot, the rows nor the domains, and reads frozen arguments without writing to them', () => {
      const result = deepFreeze(returningType(LB, AI_SERVICE_TYPE));
      const snapshot = deepFreeze(noSpec());
      const rows = deepFreeze(ROWS.map((row) => ({ ...row })));
      const domains = deepFreeze(DOMAINS.map((domain) => ({ serviceTypes: [...domain.serviceTypes], rows: domain.rows.map((row) => ({ ...row })) })));
      const before = JSON.stringify([result, snapshot, rows, domains]);

      expect(() => specServiceTypeDomainMismatch(snapshot, result, rows, domains)).not.toThrow();
      expect(specServiceTypeDomainMismatch(snapshot, result, rows, domains)).toBe(true);
      expect(JSON.stringify([result, snapshot, rows, domains])).toBe(before);
    });
  });
});

describe('specServiceTypeDomainMismatchForDispatch: the eligibility of the catalogue rule, and the per-domain data on the context (design D2, D3)', () => {
  const mismatched = returningType(LB, AI_SERVICE_TYPE);
  const context = (overrides: Partial<ReasoningContext> = {}): ReasoningContext => ({
    aiOutcome: 'resolved',
    deterministic: noSpec(),
    specCatalogue: ROWS,
    specDomains: DOMAINS,
    ...overrides,
  });

  test('an AI-resolved entity-resolution result whose service type is outside its row\'s domain: held', () => {
    expect(specServiceTypeDomainMismatchForDispatch(context(), mismatched)).toBe(true);
  });

  test('an AI-resolved entity-resolution result whose service type is its row\'s domain\'s: not held', () => {
    expect(specServiceTypeDomainMismatchForDispatch(context(), returningType(HSS, AI_SERVICE_TYPE))).toBe(false);
    expect(specServiceTypeDomainMismatchForDispatch(context(), returningType(LB, LB_SERVICE_TYPE))).toBe(false);
  });

  test('a result the gate treats as resolved (a truthy resolved that is not true): held', () => {
    expect(specServiceTypeDomainMismatchForDispatch(context(), { ...mismatched, resolved: 'yes' } as unknown as IntentResolutionResult)).toBe(true);
  });

  test.each([
    ['absent', undefined],
    ['empty', [] as SpecDomain[]],
  ])('the context carries no per-domain information (%s), and a row matched: held, even for a correct pair (fail closed)', (_label, specDomains) => {
    expect(specServiceTypeDomainMismatchForDispatch(context({ specDomains }), returningType(HSS, AI_SERVICE_TYPE))).toBe(true);
  });

  test.each([
    ['absent', undefined],
    ['empty', [] as Specification[]],
  ])('the context carries no catalogue (%s): no row matched, so not held (SPEC_NOT_IN_CATALOGUE\'s), with or without per-domain data', (_label, specCatalogue) => {
    expect(specServiceTypeDomainMismatchForDispatch(context({ specCatalogue }), mismatched)).toBe(false);
    expect(specServiceTypeDomainMismatchForDispatch(context({ specCatalogue, specDomains: undefined }), mismatched)).toBe(false);
  });

  test('a result that matches no row is SPEC_NOT_IN_CATALOGUE\'s alone', () => {
    const offCatalogue = returningType({ ...HSS, specKey: LB.specKey }, UNDECLARED_SERVICE_TYPE);

    expect(specNotInCatalogueForDispatch(context(), offCatalogue)).toBe(true);
    expect(specServiceTypeDomainMismatchForDispatch(context(), offCatalogue)).toBe(false);
    expect(specNotInCatalogueForDispatch(context(), mismatched)).toBe(false);
  });

  test.each(CONTEXTS_WITHOUT_A_COMPARISON)('%s: not held, whatever the pair and the data', (_label, overrides) => {
    expect(specServiceTypeDomainMismatchForDispatch(context(overrides), mismatched)).toBe(false);
    expect(specServiceTypeDomainMismatchForDispatch(context({ ...overrides, specDomains: undefined }), mismatched)).toBe(false);
  });

  test('an unresolved result: not held', () => {
    expect(specServiceTypeDomainMismatchForDispatch(context(), { ...mismatched, resolved: false })).toBe(false);
  });

  test.each(OPERATIONS_WITHOUT_AN_INTENT_BODY)('%s sends no Intent body, so it is not checked', (_label, operation) => {
    expect(specServiceTypeDomainMismatchForDispatch(context(), { ...mismatched, operation } as IntentResolutionResult)).toBe(false);
  });

  test('the deterministic path resolved a specification: not checked (VERIFICATION_CONTRADICTED compares the service type)', () => {
    expect(specServiceTypeDomainMismatchForDispatch(context({ deterministic: noSpec({ resolved: true, specId: HSS.specId }) }), mismatched)).toBe(false);
  });

  test('pure: it changes neither the context nor the result', () => {
    const frozenContext = deepFreeze(context());
    const frozenResult = deepFreeze(returningType(LB, AI_SERVICE_TYPE));
    const before = JSON.stringify([frozenContext, frozenResult]);

    expect(() => specServiceTypeDomainMismatchForDispatch(frozenContext, frozenResult)).not.toThrow();
    expect(JSON.stringify([frozenContext, frozenResult])).toBe(before);
  });
});

// ── The warning (design D1) ──────────────────────────────────────────────────

const DOMAIN_SENTENCE = 'The service type this result returns does not belong to the domain of the specification it names.';

const domainWarning: ResolutionError = {
  code: 'VALIDATION_WARNING',
  reason: DOMAIN_HOLD,
  message: `${DOMAIN_SENTENCE}${CLOSING_SENTENCE}`,
  httpStatus: 200,
};

describe('verificationContradictionWarnings: the SPEC_SERVICE_TYPE_DOMAIN_MISMATCH hold', () => {
  const checks = (domainCheck: boolean, more: Record<string, unknown> = {}) => ({
    operationContradicted: false,
    inconsistentBodyFields: [] as Array<'specification' | 'serviceType'>,
    specNotInCatalogue: false,
    specServiceTypeDomainMismatch: domainCheck,
    ...more,
  });

  test('the check is true: one hold, with the fixed text', () => {
    expect(verificationContradictionWarnings(undefined, [], checks(true))).toEqual([domainWarning]);
  });

  test('the check is false: no hold', () => {
    expect(verificationContradictionWarnings(undefined, [], checks(false))).toEqual([]);
  });

  test('the message says the service type does not belong to the domain of the specification and that dispatch is withheld, and never offers an override', () => {
    const [warning] = verificationContradictionWarnings(undefined, [], checks(true));

    expect(warning.message).toContain('The service type this result returns does not belong to the domain of the specification it names.');
    expect(warning.message).toContain('Dispatch is withheld.');
    expect(warning.message).not.toMatch(/override/i);
  });

  test('the hold refuses override, and its re-send instruction is the specification and service type one', () => {
    const [warning] = verificationContradictionWarnings(undefined, [], checks(true));

    expect(gatingWarningOffersOverride(warning)).toBe(false);
    expect(resendInstructionOf(DOMAIN_HOLD)).toBe(RESEND_SPECIFICATION);
    expect(warning.message.endsWith(RESEND_SPECIFICATION)).toBe(true);
  });

  test('the message is the same whatever else the result carries: no value reaches it', () => {
    const reading = { overall: 'contradicted', operation: 'verified', serviceType: 'contradicted', location: 'verified', specification: 'verified' } as const;
    const warnings = verificationContradictionWarnings(reading, [], checks(true));

    expect(warnings.find((warning) => warning.reason === DOMAIN_HOLD)).toEqual(domainWarning);
  });

  test('beside every other hold: it follows SPEC_NOT_IN_CATALOGUE and precedes the operation hold and the advisory', () => {
    const reading = { overall: 'contradicted', operation: 'verified', serviceType: 'contradicted', location: 'contradicted', specification: 'verified' } as const;

    expect(
      verificationContradictionWarnings(
        reading,
        [],
        checks(true, { operationContradicted: true, inconsistentBodyFields: ['specification'], specNotInCatalogue: true })
      ).map((warning) => warning.reason)
    ).toEqual(['VERIFICATION_CONTRADICTED', 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE', DOMAIN_HOLD, 'OPERATION_DIVERGENCE', 'VERIFICATION_CONTRADICTED_ADVISORY']);
  });

  test('it does not stand in for SPEC_NOT_IN_CATALOGUE: each check adds only its own reason', () => {
    expect(verificationContradictionWarnings(undefined, [], checks(false, { specNotInCatalogue: true })).map((warning) => warning.reason)).toEqual(['SPEC_NOT_IN_CATALOGUE']);
    expect(verificationContradictionWarnings(undefined, [], checks(true)).map((warning) => warning.reason)).toEqual([DOMAIN_HOLD]);
  });

  test('the reason is owned by the service: an AI-written copy is dropped at ingress, and it is not one the handler\'s later strip may drop', () => {
    expect(SERVICE_OWNED_WARNING_REASONS.has(DOMAIN_HOLD)).toBe(true);
    expect(POST_MERGE_WARNING_REASONS.has(DOMAIN_HOLD)).toBe(false);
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
const REPLACE_DRAFT = { service: 'id-ms', operation: 'replaceDraft', operationClass: 'conditional', inScope: true, confidence: 1, reason: 'defined', target: { draftId: 'ispec-9' } };
const CREATE_SPECIFICATION = { service: 'id-ms', operation: 'createSpecification', operationClass: 'create', inScope: true, confidence: 1, reason: 'defined' };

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

// ── Issue #430: a service type outside the domain of the catalogue row the result names ─────────────────────────────────────

/** The AI's answer naming `triple` and the service type `serviceType`, in the top level and in the body: every copy agrees, so only the catalogue rules can hold it. */
const answerNamingType = (triple: Triple, serviceType: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> =>
  aiResolved({ specification: { ...triple }, constraints: { ...CONSTRAINTS, serviceType }, requestBody: bodyNaming(triple, serviceType), ...overrides });

/** A request none of the domains' patterns names, with a location: the deterministic path parses the catalogue and then fails with SPEC_NOT_FOUND (an exit after the parse). */
const SPEC_NOT_FOUND_INTENT = 'create a widget in Sydney';

/** Both domains, the surgical slice's text with `serviceTypes` aliases that name `shared-type`, and the load balancer's too: two domains declare the one canonical service type. */
const SHARED_TYPE_KB: KbScript = {
  loadBalancerSpec: true,
  domainText: {
    surgicalConfig: domainConfig({ defaultServiceType: AI_SERVICE_TYPE, serviceTypes: { 'surgical slice': AI_SERVICE_TYPE, 'surgical shared': SHARED_SERVICE_TYPE } }),
    loadBalancerConfig: domainConfig({ defaultServiceType: LB_SERVICE_TYPE, serviceTypes: { 'load balancing': LB_SERVICE_TYPE, 'lb shared': SHARED_SERVICE_TYPE } }),
  },
};
/** The load balancer's catalogue file holds the surgical slice's row beside its own: two domains hold the one row. */
const ROW_TWICE_KB: KbScript = { loadBalancerSpec: true, domainText: { loadBalancerCatalogue: `${KB_LB_SPEC}\n${KB_SPEC}` } };
/** The surgical slice's `serviceTypes` block was not retrieved (its text has none), so its only service type is its default, which the canonical values it declares do not include anywhere. */
const DEFAULT_ONLY_KB: KbScript = { loadBalancerSpec: true, domainText: { surgicalConfig: domainConfig({ defaultServiceType: AI_SERVICE_TYPE }) } };
/** The surgical slice declares `surgical-connectivity` and has another default service type: the default is one of its service types too. */
const DEFAULT_BESIDE_TYPES_KB: KbScript = {
  loadBalancerSpec: true,
  domainText: { surgicalConfig: domainConfig({ defaultServiceType: 'surgical-default', serviceTypes: { 'surgical slice': AI_SERVICE_TYPE } }) },
};
/** The surgical slice's text declares no service type and has no default: the domain has none, so its row cannot be paired with any. */
const NO_SERVICE_TYPE_KB: KbScript = { loadBalancerSpec: true, domainText: { surgicalConfig: domainConfig({ defaultServiceType: '' }) } };

/** The results whose service type is not one of the domain of the catalogue row they name: one SPEC_SERVICE_TYPE_DOMAIN_MISMATCH each, and never SPEC_NOT_IN_CATALOGUE. */
const HELD_DOMAIN: Case[] = [
  {
    // The issue's example: the load balancer's complete row with the surgical slice's service type, the same in both copies.
    name: 'an AI-only create naming the load balancer\'s row with the surgical slice\'s service type, in both copies (a domain the deterministic path did not select)',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNaming(LB),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: [AI_SERVICE_TYPE, ...Object.values(LB)],
  },
  {
    name: 'an AI-only create naming the surgical slice\'s row with the load balancer\'s service type, in both copies',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNamingType(HSS, LB_SERVICE_TYPE),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: [LB_SERVICE_TYPE, ...Object.values(HSS)],
  },
  {
    name: 'an AI-only create naming the surgical slice\'s row with a service type no domain declares',
    intent: LOCATIONLESS_CREATE,
    answer: answerNamingType(HSS, UNDECLARED_SERVICE_TYPE),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: [UNDECLARED_SERVICE_TYPE],
  },
  {
    name: 'an AI-only create naming the surgical slice\'s row with a service type no domain declares, where the catalogue holds two rows',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNamingType(LB, UNDECLARED_SERVICE_TYPE),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: [UNDECLARED_SERVICE_TYPE],
  },
  {
    // An alias of the canonical value is a difference: the prompt asks for the canonical values (design D2).
    name: 'an AI-only create whose service type is an alias of the row\'s canonical service type',
    intent: LOCATIONLESS_CREATE,
    answer: answerNamingType(HSS, 'surgical slice'),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: ['surgical slice'],
  },
  {
    name: 'an AI-only create whose service type differs from the canonical value only in case',
    intent: LOCATIONLESS_CREATE,
    answer: answerNamingType(HSS, AI_SERVICE_TYPE.toUpperCase()),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: [AI_SERVICE_TYPE.toUpperCase()],
  },
  {
    name: 'an AI-only create whose service type carries a trailing space',
    intent: LOCATIONLESS_CREATE,
    answer: answerNamingType(HSS, `${AI_SERVICE_TYPE} `),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: [`${AI_SERVICE_TYPE} `],
  },
  {
    name: 'an AI-only create whose service type carries a leading space',
    intent: LOCATIONLESS_CREATE,
    answer: answerNamingType(HSS, ` ${AI_SERVICE_TYPE}`),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: [` ${AI_SERVICE_TYPE}`],
  },
  {
    // A truthy non-string passes the ingress check (a truthy service type); the body copy is no non-empty string either, so the body rule holds as well.
    name: 'an AI-only create whose service type is a (truthy) number',
    intent: LOCATIONLESS_CREATE,
    answer: answerNamingType(HSS, 42),
    reasons: [...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT', DOMAIN_HOLD],
    aiValues: [],
  },
  {
    // Both the service type rule and the body rule hold: the top level is outside the domain and the body carries another service type.
    name: 'an AI-only create whose mismatching service type is not the one its request body carries',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNaming(LB, { requestBody: bodyNaming(LB, LB_SERVICE_TYPE) }),
    reasons: [...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT', DOMAIN_HOLD],
    aiValues: [AI_SERVICE_TYPE, ...Object.values(LB)],
  },
  {
    // The AI's submitExistingDraft also contradicts the classifier's createIntent (issue #378), a second hold no override lifts.
    name: 'an AI-only submitExistingDraft on a draftId naming the load balancer\'s row with the surgical slice\'s service type',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNaming(LB, { operation: SUBMIT_DRAFT }),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD, 'OPERATION_DIVERGENCE'],
    aiValues: [AI_SERVICE_TYPE, ...Object.values(LB)],
  },
  {
    // The path commits to no domain: the catalogue is every domain's rows, but the pair is one domain's.
    name: 'a domain ambiguity whose answer names the load balancer\'s row with the surgical slice\'s service type',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_ROWS,
    answer: answerNaming(LB),
    reasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED', DOMAIN_HOLD],
    aiValues: [AI_SERVICE_TYPE, ...Object.values(LB)],
  },
  {
    // A row of one candidate domain with the service type of the other candidate: mixed domains.
    name: 'a domain ambiguity whose answer names one candidate\'s row and the other candidate\'s service type',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_ROWS,
    answer: answerNamingType(HSS, LB_SERVICE_TYPE),
    reasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED', DOMAIN_HOLD],
    aiValues: [LB_SERVICE_TYPE, ...Object.values(HSS)],
  },
  {
    // No domain holds both: the load balancer's row is held by the load balancer's domain, which does not declare the surgical slice's type.
    name: 'an AI-only create naming the load balancer\'s row with the surgical slice\'s service type, where two domains hold the surgical slice\'s row',
    intent: LOCATIONLESS_CREATE,
    kb: ROW_TWICE_KB,
    answer: answerNaming(LB),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: [AI_SERVICE_TYPE, ...Object.values(LB)],
  },
  {
    // A service type two domains declare does not move a row between domains: the surgical slice's row with the load balancer's own type is still held.
    name: 'an AI-only create naming the surgical slice\'s row with the load balancer\'s service type, where both domains declare a shared one',
    intent: LOCATIONLESS_CREATE,
    kb: SHARED_TYPE_KB,
    answer: answerNamingType(HSS, LB_SERVICE_TYPE),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: [LB_SERVICE_TYPE, ...Object.values(HSS)],
  },
  {
    // The deterministic path ends with SPEC_NOT_FOUND after the parse: the per-domain data is written there too.
    name: 'an AI-only create naming the load balancer\'s row with the surgical slice\'s service type, where the deterministic path ends with SPEC_NOT_FOUND',
    intent: SPEC_NOT_FOUND_INTENT,
    kb: TWO_ROWS,
    answer: answerNaming(LB),
    reasons: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED', DOMAIN_HOLD],
    aiValues: [AI_SERVICE_TYPE, ...Object.values(LB)],
  },
  {
    // A domain with no service type at all (no `serviceTypes` block retrieved and no default): its row cannot be paired, so a partial retrieval holds even a correct pair (design risk "Partial retrieval").
    name: 'an AI-only create naming the surgical slice\'s own row and service type, where its domain\'s text declares no service type and no default',
    intent: LOCATIONLESS_CREATE,
    kb: NO_SERVICE_TYPE_KB,
    answer: answerNaming(HSS),
    reasons: [...LOCATION_HOLDS, DOMAIN_HOLD],
    aiValues: [AI_SERVICE_TYPE, ...Object.values(HSS)],
  },
];

/** The same results naming one catalogue row in every copy, with a service type of that row's domain: today's holds and override permissions. */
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
    // The path commits to no domain (the ambiguity): every domain's rows are the catalogue.
    name: 'a domain ambiguity whose answer names the surgical slice\'s row',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_ROWS,
    answer: answerNaming(HSS),
    reasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED'],
  },
  {
    // Issue #430: the load balancer's row with the load balancer's own service type is a pair of one domain, the one the deterministic path did not select.
    name: 'an AI-only create naming the load balancer\'s row with the load balancer\'s service type, a domain the deterministic path did not select',
    intent: LOCATIONLESS_CREATE,
    kb: TWO_ROWS,
    answer: answerNamingType(LB, LB_SERVICE_TYPE),
    reasons: LOCATION_HOLDS,
  },
  {
    name: 'a domain ambiguity whose answer names the load balancer\'s row with the load balancer\'s service type',
    intent: AMBIGUOUS_CREATE_INTENT,
    kb: TWO_ROWS,
    answer: answerNamingType(LB, LB_SERVICE_TYPE),
    reasons: ['DOMAIN_AMBIGUITY_DIVERGENCE', 'LOCATION_NOT_GROUNDED'],
  },
  {
    name: 'an AI-only create naming the load balancer\'s row with the load balancer\'s service type, where the deterministic path ends with SPEC_NOT_FOUND',
    intent: SPEC_NOT_FOUND_INTENT,
    kb: TWO_ROWS,
    answer: answerNamingType(LB, LB_SERVICE_TYPE),
    reasons: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED'],
  },
  {
    // Two domains declare `shared-type`: each row with it is the pair of the domain that holds the row and declares the type.
    name: 'an AI-only create naming the surgical slice\'s row with a service type two domains declare',
    intent: LOCATIONLESS_CREATE,
    kb: SHARED_TYPE_KB,
    answer: answerNamingType(HSS, SHARED_SERVICE_TYPE),
    reasons: LOCATION_HOLDS,
  },
  {
    name: 'an AI-only create naming the load balancer\'s row with a service type two domains declare',
    intent: LOCATIONLESS_CREATE,
    kb: SHARED_TYPE_KB,
    answer: answerNamingType(LB, SHARED_SERVICE_TYPE),
    reasons: LOCATION_HOLDS,
  },
  {
    // Two domains hold the surgical slice's row: the load balancer's domain declares the load balancer's service type, and holds that row.
    name: 'an AI-only create naming the surgical slice\'s row with the load balancer\'s service type, where two domains hold the surgical slice\'s row',
    intent: LOCATIONLESS_CREATE,
    kb: ROW_TWICE_KB,
    answer: answerNamingType(HSS, LB_SERVICE_TYPE),
    reasons: LOCATION_HOLDS,
  },
  {
    name: 'an AI-only create naming the surgical slice\'s row with the surgical slice\'s service type, where two domains hold that row',
    intent: LOCATIONLESS_CREATE,
    kb: ROW_TWICE_KB,
    answer: answerNaming(HSS),
    reasons: LOCATION_HOLDS,
  },
  {
    // The domain's `serviceTypes` block was not retrieved: its default service type is its service type (design D2).
    name: 'an AI-only create naming the surgical slice\'s row with its domain\'s default service type, where the domain\'s serviceTypes block was not retrieved',
    intent: LOCATIONLESS_CREATE,
    kb: DEFAULT_ONLY_KB,
    answer: answerNaming(HSS),
    reasons: LOCATION_HOLDS,
  },
  {
    name: 'an AI-only create naming the surgical slice\'s row with its domain\'s default service type, which its declared service types do not include',
    intent: LOCATIONLESS_CREATE,
    kb: DEFAULT_BESIDE_TYPES_KB,
    answer: answerNamingType(HSS, 'surgical-default'),
    reasons: LOCATION_HOLDS,
  },
  {
    name: 'an AI-only create naming the surgical slice\'s row with a service type its domain declares, beside a default of another value',
    intent: LOCATIONLESS_CREATE,
    kb: DEFAULT_BESIDE_TYPES_KB,
    answer: answerNaming(HSS),
    reasons: LOCATION_HOLDS,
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
      expect(withReason(result, DOMAIN_HOLD)).toEqual([]);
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
      // Issue #623. Neither is read from the text here: a text-classified createSpecification never reaches the AI (resolveIntent
      // returns the deterministic reading for it), and the classifier has no text for replaceDraft, so each is the AI's choice for a request it reads as a create.
      ['the replacement of a specification draft', LOCATIONLESS_CREATE, aiResolved({ operation: REPLACE_DRAFT, specification: { ...HSS, specId: INVENTED_ID } })],
      ['the creation of a specification', LOCATIONLESS_CREATE, aiResolved({ operation: CREATE_SPECIFICATION, specification: { ...HSS, specId: INVENTED_ID } })],
    ] as const)('%s carries no reasoning block and sends no Intent body: not checked, whatever its specification', async (_label, intent, answer) => {
      const result = await resolveCase({ intent, kb: { emptyPasses: 99 }, answer });

      // The premise: the AI's answer survived with its invented specId, so the absence below is the exclusion's, not a dropped answer.
      expect(result).toMatchObject({ resolved: true, specification: { specId: INVENTED_ID } });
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

  test.each(HELD_DOMAIN.map((row) => [row.name, row] as const))('%s: HOLDS without override, HOLD_NOT_OVERRIDABLE with it, closing with the specification instruction', async (_label, row) => {
    await expectHoldRefused(await resolveCase(row), DOMAIN_HOLD, RESEND_SPECIFICATION);
  });

  test.each(ACCEPTED.filter((row) => row.reasons.includes('LOCATION_NOT_GROUNDED')).map((row) => [row.name, row] as const))(
    '%s: override returns needs_confirmation with a token, as before',
    async (_label, row) => {
      await expectOverrideNeedsConfirmation(await resolveCase(row));
    }
  );
});

// ── Through the real handler: a service type outside the domain of the catalogue row (issue #430) ───────────────────────────────

describe('resolveIntent holds a result whose service type is outside the domain of the catalogue row it names (issue #430)', () => {
  describe('Positive Cases', () => {
    test.each(HELD_DOMAIN.map((row) => [row.name, row] as const))('%s: SPEC_SERVICE_TYPE_DOMAIN_MISMATCH, not ready, no token, signed with no override', async (_label, row) => {
      const result = await resolveCase(row);

      expectHeldWithNoToken(result);
      expect((result.errors ?? []).map((error) => error.code)).not.toContain('INTERNAL_ERROR');
      expect(reasonsOf(result)).toEqual(row.reasons);
      expect(withReason(result, DOMAIN_HOLD)).toEqual([domainWarning]);
      // The row is one catalogue row, so the other rule is silent: one result never carries both.
      expect(withReason(result, 'SPEC_NOT_IN_CATALOGUE')).toEqual([]);
      expect(signedHolds(result)).toMatchObject({ ready: false });
      expect(signedHolds(result).withheld).toContain(DOMAIN_HOLD);
      expect(signedHolds(result).noOverride).toContain(DOMAIN_HOLD);
      expect(JSON.stringify(result.guidance ?? '')).not.toMatch(/override/i);
      // The hold leaves the verification as it was: only the AI resolved, so the specification and the service type are unverified.
      if (result.verification) expect(result.verification).toMatchObject({ specification: 'unverified', serviceType: 'unverified' });
    });

    test.each(HELD_DOMAIN.filter((row) => row.aiValues.length > 0).map((row) => [row.name, row] as const))(
      '%s: the message holds no value of the result, the correct ones included',
      async (_label, row) => {
        const result = await resolveCase(row);

        const [warning] = withReason(result, DOMAIN_HOLD);
        for (const value of [...row.aiValues, ...Object.values(HSS), ...Object.values(LB), AI_SERVICE_TYPE, LB_SERVICE_TYPE]) {
          expect(warning.message).not.toContain(value);
        }
        expect(JSON.stringify(withReason(result, DOMAIN_HOLD))).not.toContain(row.aiValues[0]);
      }
    );

    test('the create of the issue: the AI\'s values are kept in both copies, the specification and the service type stay unverified, and the other rules are silent', async () => {
      const result = await resolveCase(HELD_DOMAIN[0]);

      expect(result).toMatchObject({
        specification: { specId: LB.specId, specKey: LB.specKey, expressionIri: LB.expressionIri },
        constraints: { serviceType: AI_SERVICE_TYPE },
        requestBody: {
          intentSpecification: { id: LB.specId, specKey: LB.specKey },
          expression: { iri: LB.expressionIri, expressionValue: { context: { constraints: { serviceType: AI_SERVICE_TYPE } } } },
        },
        verification: { overall: 'unverified', operation: 'verified', serviceType: 'unverified', location: 'unverified', specification: 'unverified' },
      });
      for (const reason of ['REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE', 'VERIFICATION_CONTRADICTED', 'VERIFICATION_CONTRADICTED_ADVISORY', 'OPERATION_DIVERGENCE']) {
        expect(withReason(result, reason)).toEqual([]);
      }
      expect(signedHolds(result)).toMatchObject({ withheld: ['LOCATION_NOT_GROUNDED', DOMAIN_HOLD], noOverride: [DOMAIN_HOLD] });
      expectSchemaValid(result);
    });

    test('a mismatching service type beside a body that carries another one carries both holds, each with its own text', async () => {
      const row = HELD_DOMAIN.find((candidate) => candidate.name.includes('is not the one its request body carries'));
      const result = await resolveCase(row as Case);

      expect(reasonsOf(result)).toEqual([...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT', DOMAIN_HOLD]);
      expect(withReason(result, DOMAIN_HOLD)).toEqual([domainWarning]);
      expect(withReason(result, 'REQUEST_BODY_INCONSISTENT')[0].message).toContain('does not carry the service type this result returns');
      expect(signedHolds(result)).toMatchObject({
        withheld: ['LOCATION_NOT_GROUNDED', 'REQUEST_BODY_INCONSISTENT', DOMAIN_HOLD],
        noOverride: ['REQUEST_BODY_INCONSISTENT', DOMAIN_HOLD],
      });
    });

    test('the per-domain data reaches the check on the ambiguity return too: one candidate\'s row with the other\'s service type is held, and one candidate\'s own pair is not', async () => {
      const mixed = await resolveCase({ intent: AMBIGUOUS_CREATE_INTENT, kb: TWO_ROWS, answer: answerNamingType(LB, AI_SERVICE_TYPE) });
      const own = await resolveCase({ intent: AMBIGUOUS_CREATE_INTENT, kb: TWO_ROWS, answer: answerNamingType(LB, LB_SERVICE_TYPE) });

      // The premise: the deterministic path flagged the ambiguity and chose no domain.
      expect(reasonsOf(mixed)).toContain('DOMAIN_AMBIGUITY_DIVERGENCE');
      expect(reasonsOf(mixed)).toContain(DOMAIN_HOLD);
      expect(reasonsOf(own)).toContain('DOMAIN_AMBIGUITY_DIVERGENCE');
      expect(reasonsOf(own)).not.toContain(DOMAIN_HOLD);
    });

    test.each([
      ['LOCATION_NOT_PROVIDED', LOCATIONLESS_CREATE, TWO_ROWS],
      ['SPEC_NOT_FOUND', SPEC_NOT_FOUND_INTENT, TWO_ROWS],
    ] as const)('the per-domain data is written on the deterministic path\'s %s exit too: the load balancer\'s row with the surgical slice\'s service type is held, with its own service type it is not', async (exit, intent, kb) => {
      const mismatched = await resolveCase({ intent, kb, answer: answerNaming(LB) });
      const paired = await resolveCase({ intent, kb, answer: answerNamingType(LB, LB_SERVICE_TYPE) });

      // The premise: the deterministic path ended with this reason after it parsed the catalogue, and the AI path alone resolved.
      expect(withReason(mismatched, 'DETERMINISTIC_PATH_FAILED')[0].message).toContain(exit);
      expect(reasonsOf(mismatched)).toContain(DOMAIN_HOLD);
      expect(reasonsOf(mismatched)).not.toContain('SPEC_NOT_IN_CATALOGUE');
      expect(reasonsOf(paired)).not.toContain(DOMAIN_HOLD);
      expect(reasonsOf(paired)).not.toContain('SPEC_NOT_IN_CATALOGUE');
    });

    test('a forged SPEC_SERVICE_TYPE_DOMAIN_MISMATCH on a mismatching answer is replaced by the service\'s own: one warning, the fixed text', async () => {
      const forged = forgedWarning(DOMAIN_HOLD);
      const result = await resolveCase({ intent: LOCATIONLESS_CREATE, kb: TWO_ROWS, answer: answerNaming(LB, { warnings: [forged] }) });

      expect(withReason(result, DOMAIN_HOLD)).toEqual([domainWarning]);
      expect(JSON.stringify(result)).not.toContain(FORGED_STEM);
    });

    test('the hold does not depend on the display step: when it throws, the result has no verification but is still held', () =>
      whileTheDisplayStepThrows(async () => {
        const result = await resolveCase(HELD_DOMAIN[0]);

        expect(result).not.toHaveProperty('verification');
        expect(withReason(result, DOMAIN_HOLD)).toEqual([domainWarning]);
        expect(signedHolds(result).noOverride).toEqual([DOMAIN_HOLD]);
      }));

    test('the log line names the reason, never a compared value', async () => {
      await resolveCase(HELD_DOMAIN[0]);

      const lines = logLinesNaming(DOMAIN_HOLD);
      expect(lines).toHaveLength(1);
      expect(lines[0][1]).toMatchObject({ reasons: [DOMAIN_HOLD] });
      for (const value of [...Object.values(HSS), ...Object.values(LB), SYDNEY_ID, AI_SERVICE_TYPE, LB_SERVICE_TYPE]) {
        expect(JSON.stringify(lines[0])).not.toContain(value);
      }
    });
  });

  describe('Negative Cases', () => {
    test('a body that disagrees with a correct top-level service type is the body rule\'s: REQUEST_BODY_INCONSISTENT and no SPEC_SERVICE_TYPE_DOMAIN_MISMATCH', async () => {
      const result = await resolveCase({
        intent: LOCATIONLESS_CREATE,
        kb: TWO_ROWS,
        answer: aiResolved({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.serviceType, LB_SERVICE_TYPE) }),
      });

      expect(reasonsOf(result)).toEqual([...LOCATION_HOLDS, 'REQUEST_BODY_INCONSISTENT']);
      expect(signedHolds(result).noOverride).toEqual(['REQUEST_BODY_INCONSISTENT']);
    });

    test.each([
      ['an off-catalogue triple', answerNamingType({ ...HSS, specId: INVENTED_ID }, UNDECLARED_SERVICE_TYPE), TWO_ROWS],
      ['a mixed-row triple', answerNamingType({ ...HSS, specKey: LB.specKey }, LB_SERVICE_TYPE), TWO_ROWS],
    ] as const)('%s with a service type no row declares is SPEC_NOT_IN_CATALOGUE\'s alone: no row matched, so the service type rule does not run', async (_label, answer, kb) => {
      const result = await resolveCase({ intent: LOCATIONLESS_CREATE, kb, answer });

      expect(reasonsOf(result)).toEqual([...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE']);
      expect(signedHolds(result).noOverride).toEqual(['SPEC_NOT_IN_CATALOGUE']);
    });

    test.each([
      ['no knowledge base chunk at all (no catalogue parsed)', { emptyPasses: 99 }],
      ['no chunk that holds a catalogue row (a catalogue with no rows)', { withoutCatalogue: true }],
    ] as const)('where the knowledge base gives %s, a result is SPEC_NOT_IN_CATALOGUE\'s alone, whatever its service type', async (_label, kb) => {
      const result = await resolveCase({ intent: LOCATIONLESS_CREATE, kb, answer: answerNamingType(HSS, UNDECLARED_SERVICE_TYPE) });

      expect(reasonsOf(result)).toEqual([...LOCATION_HOLDS, 'SPEC_NOT_IN_CATALOGUE']);
      expect(withReason(result, DOMAIN_HOLD)).toEqual([]);
    });

    test('a deterministic path that resolved a delete without searching the knowledge base, beside an AI create: no catalogue was parsed, so the service type rule does not run', async () => {
      const result = await resolveCase({ intent: 'delete intent int-7', answer: answerNamingType(HSS, UNDECLARED_SERVICE_TYPE) });

      expect(withReason(result, 'SPEC_NOT_IN_CATALOGUE')).toEqual([catalogueWarning]);
      expect(withReason(result, DOMAIN_HOLD)).toEqual([]);
    });

    test.each([
      ['a read', READ_TEXT, aiResolved({ operation: GET_WITHOUT_ID, specification: { ...LB }, constraints: { ...CONSTRAINTS, serviceType: AI_SERVICE_TYPE } })],
      ['a delete', 'delete intent int-7', aiResolved({ operation: DELETE_INTENT, specification: { ...LB }, constraints: { ...CONSTRAINTS, serviceType: AI_SERVICE_TYPE } })],
      [
        'the authoring of a specification',
        'activate the intent specification draft ispec-9',
        aiResolved({ operation: AUTHOR_SPEC_DRAFT, specification: { ...LB }, constraints: { ...CONSTRAINTS, serviceType: AI_SERVICE_TYPE } }),
      ],
    ] as const)('%s carries no reasoning block and sends no Intent body: not checked, with a catalogue that holds the row and a service type outside its domain', async (_label, intent, answer) => {
      const result = await resolveCase({ intent, kb: TWO_ROWS, answer });

      expect(result.reasoning).toBeUndefined();
      expect(reasonsOf(result)).not.toContain(DOMAIN_HOLD);
    });

    test('no AI provider, or an AI path that failed: no hold', async () => {
      installKb(TWO_ROWS);
      for (const result of await resolveWithoutAnAiReading(LOCATIONLESS_CREATE)) expect(reasonsOf(result)).not.toContain(DOMAIN_HOLD);
    });

    test('an AI path that ran but did not resolve: no hold', async () => {
      const result = await resolveCase({
        intent: LOCATIONLESS_CREATE,
        kb: TWO_ROWS,
        answer: { resolved: false, refinementNeeded: true, guidance: 'Please say more.', specification: { ...LB }, constraints: { ...CONSTRAINTS, serviceType: AI_SERVICE_TYPE } },
      });

      expect(reasonsOf(result)).not.toContain(DOMAIN_HOLD);
    });

    test.each([
      ['the load balancer\'s row with the surgical slice\'s service type', answerNaming(LB), 'specification'],
      ['the surgical slice\'s row with the load balancer\'s service type', answerNamingType(HSS, LB_SERVICE_TYPE), 'serviceType'],
      ['the surgical slice\'s row with a service type no domain declares', answerNamingType(HSS, UNDECLARED_SERVICE_TYPE), 'serviceType'],
    ] as const)('both paths resolved and the AI returns %s: the deterministic reading compares it, VERIFICATION_CONTRADICTED and no SPEC_SERVICE_TYPE_DOMAIN_MISMATCH', async (_label, answer, field) => {
      const result = await resolveCase({ intent: ONE_SERVICE_INTENT, kb: TWO_ROWS, answer });

      expect(reasonsOf(result)).toContain('VERIFICATION_CONTRADICTED');
      expect(reasonsOf(result)).not.toContain(DOMAIN_HOLD);
      expect(result.verification).toMatchObject({ [field]: 'contradicted' });
    });

    test('an AI-written SPEC_SERVICE_TYPE_DOMAIN_MISMATCH on an agreeing answer is dropped: the result is the one the same answer gets without it', () =>
      expectForgedWarningDropped(DOMAIN_HOLD));

    test('an AI-written SPEC_SERVICE_TYPE_DOMAIN_MISMATCH on an AI-only answer whose pair is one domain\'s is dropped: today\'s holds, nothing more', async () => {
      const forged = forgedWarning(DOMAIN_HOLD);
      const result = await resolveCase({ intent: LOCATIONLESS_CREATE, kb: TWO_ROWS, answer: answerNamingType(LB, LB_SERVICE_TYPE, { warnings: [forged] }) });

      expect(reasonsOf(result)).toEqual(LOCATION_HOLDS);
      expect(signedHolds(result).noOverride).toEqual([]);
      expect(JSON.stringify(result)).not.toContain(FORGED_STEM);
    });
  });
});

// ── The rows the handler is given (design D2) ────────────────────────────────

describe('MultiDomainResolver.getSpecifications: the rows its catalogue parsed', () => {
  const resolverFrom = (text: string): MultiDomainResolver => {
    const resolver = new MultiDomainResolver();
    resolver.initializeFromKB(text, text);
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
