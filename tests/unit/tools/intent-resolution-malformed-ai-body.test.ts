/**
 * GitHub issue #390: an AI answer that resolves, with a request body one of whose object levels is not an object.
 *
 * The merge writes into the AI's `requestBody` assuming each level is an object. A truthy primitive `constraints` under a
 * grounded deterministic location the merge writes over the AI's (reconcileLocationValueFromRegex), a primitive
 * `constraints.location` (applyLocationSemanticsCorrection), or a primitive `context` under a domain with access-technology
 * aliases and a query that names one (reconcilePreferencesFromRegex) made those writes throw in strict mode, and resolveIntent
 * returned INTERNAL_ERROR. The #374 security audit widened it: a primitive `targets` passed through unchanged into a
 * dispatch-ready body with a confirmation token, and on the AI-only path every such body was held only by
 * LOCATION_NOT_GROUNDED, which an override lifts, so an override sent it.
 *
 * The fix is at ingress (validateAIResolvedResult): a resolved AI answer one of whose object levels inside the body's
 * `expression` (`expressionValue`, its `context`, and the context's `targets`, `constraints`, `constraints.location` and
 * `preferences`: the levels the Intent allowlist strip walks there) is present but not a plain object counts as a failed AI
 * path (INCOMPLETE_AI_RESPONSE), as an answer missing its service type does. The deterministic result is then used. So:
 *  - no such answer ends in INTERNAL_ERROR;
 *  - no part of the AI's answer, its malformed body included, is in the result, so it is never dispatch-ready and no token or
 *    signed verdict binds it;
 *  - where the deterministic path resolved, the result is the deterministic one, dispatch-ready exactly as the same query is
 *    with no AI provider (AI_PATH_FAILED does not gate), its token binding the deterministic body;
 *  - where it did not (the AI-only path), the result is the deterministic failure: not dispatch-ready, no token, and an
 *    override sends nothing.
 *
 * Not checked: the body itself, `intentSpecification` and `expression`. The merge writes into none of them, and when one is not
 * an object the per-field verification holds the result (OpenSpec compare-request-body-ids-in-verification, scenario "A
 * malformed id copy is held, not an error"); the negative cases pin that this check leaves them to it.
 *
 * First the check as a pure function, then through the real handler from the AI's raw text with the shared scripted-AI harness,
 * then through dispatchIntent with override:true. The same case runs against the AI stub in
 * tests/integration/tools/ai-stub-resolve-intent.test.ts (its twelfth phase).
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
// auditDispatch too: the dispatchIntent tests run the handler.
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined), auditDispatch: vi.fn().mockResolvedValue(undefined) }));

import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import { validateAIResolvedResult, type IntentResolutionResult, type ResolutionError } from '../../../src/tools/intent-resolution.js';
import { verdictDecision } from './helpers/dispatch-decision.js';
import { fetchMock, mockLogger, TWO_SERVICE_ENV, useDispatchHarness } from './helpers/dispatch-intent-harness.js';
import { ONE_SERVICE_INTENT } from './helpers/ai-answer-paths.js';
import { callsOf, expectSchemaValid } from './helpers/operation-candidates-harness.js';
import {
  AI_SERVICE_TYPE,
  AI_SPEC_ID,
  aiRequestBody,
  aiRequestBodyWith,
  aiResolved,
  installKb,
  nlpMsAnswering,
  resolve,
  silentLogger,
  SYDNEY_ID,
  type KbScript,
} from './helpers/reasoning-summary-harness.js';

const CONTEXT = ['expression', 'expressionValue', 'context'] as const;

/** Each object level of the body the check covers: its key path and the name the check gives it. */
const LEVELS = [
  { level: 'requestBody.expression.expressionValue', path: ['expression', 'expressionValue'] },
  { level: 'requestBody.expression.expressionValue.context', path: [...CONTEXT] },
  { level: 'requestBody.expression.expressionValue.context.targets', path: [...CONTEXT, 'targets'] },
  { level: 'requestBody.expression.expressionValue.context.constraints', path: [...CONTEXT, 'constraints'] },
  { level: 'requestBody.expression.expressionValue.context.constraints.location', path: [...CONTEXT, 'constraints', 'location'] },
  { level: 'requestBody.expression.expressionValue.context.preferences', path: [...CONTEXT, 'preferences'] },
] as const;

/** A string no response or log may hold unless the AI's malformed value reached it. */
const CANARY = 'AI-WROTE-THIS-MALFORMED-LEVEL-390';

/** A value where an object belongs, and the type the log line names for it. */
const MALFORMED: Array<[string, unknown, string]> = [
  ['a string', CANARY, 'string'],
  ['an empty string', '', 'string'],
  ['a number', 7, 'number'],
  ['zero', 0, 'number'],
  ['true', true, 'boolean'],
  ['false', false, 'boolean'],
  ['null', null, 'null'],
  ['an empty array', [], 'array'],
  ['an array of objects', [{ locationId: CANARY }], 'array'],
];

/** The levels this check leaves to the per-field verification (#374), by key path, with the label its hold gives them. */
const LEFT_TO_VERIFICATION = [
  { level: 'the request body itself', path: [] as string[], labels: 'specification and service type' },
  { level: 'intentSpecification', path: ['intentSpecification'], labels: 'specification' },
  { level: 'expression', path: ['expression'], labels: 'specification and service type' },
] as const;

const OTHER_LOCATION_ID = 'AU-VIC-MEL-001';
const CONSTRAINTS = { locationId: SYDNEY_ID, serviceType: AI_SERVICE_TYPE, serviceClass: 'critical-gold', priority: 'critical', redundancyRequired: true };
// The technology before the location: the deterministic location phrase runs to the end of the query.
const ACCESS_TECHNOLOGY_INTENT = 'create a surgical slice over fiber in Sydney';

/** The failure the check returns, written out here: a test that read the production text could not catch a change to it. */
const incomplete = (level: string): IntentResolutionResult => ({
  resolved: false,
  errors: [{ code: 'INTERNAL_ERROR', reason: 'INCOMPLETE_AI_RESPONSE', message: `AI response claimed success but "${level}" was not an object.`, httpStatus: 500 }],
});

const AI_PATH_FAILED: ResolutionError = {
  code: 'VALIDATION_WARNING',
  reason: 'AI_PATH_FAILED',
  message: 'AI resolution failed (INCOMPLETE_AI_RESPONSE); this result is from the deterministic path only.',
  httpStatus: 200,
};

/** A request body in the prompt's shape with every level the check covers present, and each an object. */
function fullBody(): Record<string, unknown> {
  const body = aiRequestBody();
  const context = (body.expression as { expressionValue: { context: Record<string, unknown> } }).expressionValue.context;
  context.targets = { maxLatencyMs: 50, minAvailabilityPercent: 99.9, maxJitterMs: 10, maxPacketLossPercent: 0.1 };
  context.constraints = {
    location: { locationId: SYDNEY_ID, locationType: 'hospital', geographicScope: 'metro' },
    serviceType: AI_SERVICE_TYPE,
    serviceClass: 'critical-gold',
    priority: 'critical',
    redundancyRequired: true,
  };
  context.preferences = { preferredAccessTechnology: 'fibre' };
  return body;
}

/** aiRequestBodyWith for any of LEVELS, the levels a default body does not carry (targets, location, preferences) included. */
const bodyWith = (path: readonly string[], value: unknown): Record<string, unknown> => {
  const body = fullBody();
  let node = body;
  for (const key of path.slice(0, -1)) node = node[key] as Record<string, unknown>;
  const last = path[path.length - 1];
  if (value === undefined) delete node[last];
  else node[last] = value;
  return body;
};

const answer = (overrides: Record<string, unknown>): IntentResolutionResult => aiResolved(overrides) as unknown as IntentResolutionResult;
const validate = (result: IntentResolutionResult): IntentResolutionResult => validateAIResolvedResult(result, silentLogger, 'req-390');
const checkLogLines = () => callsOf(silentLogger.warn).filter(([message]) => String(message).includes('request body has a level that is not an object'));

/** Every level of a body that LEVELS covers, as a value: what a test reads to say the body is well-formed. */
function levelValues(body: unknown): unknown[] {
  return LEVELS.map(({ path }) => path.reduce<unknown>((node, key) => (node && typeof node === 'object' ? (node as Record<string, unknown>)[key] : undefined), body));
}
const isPlainObjectOrAbsent = (value: unknown): boolean => value === undefined || (typeof value === 'object' && value !== null && !Array.isArray(value));

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

// ── validateAIResolvedResult as a pure function ─────────────────────────────

describe('validateAIResolvedResult: a resolved answer whose request body has a level that is not an object counts as failed', () => {
  describe('Positive Cases', () => {
    test.each(LEVELS.flatMap(({ level, path }) => MALFORMED.map(([label, value, type]) => [level, label, path, value, type] as const)))(
      '%s is %s: INCOMPLETE_AI_RESPONSE naming the level, and a log line with its type, never its value',
      (level, _label, path, value, type) => {
        expect(validate(answer({ requestBody: bodyWith(path, value) }))).toEqual(incomplete(level));

        expect(checkLogLines()).toEqual([
          ['AI claimed resolved:true but its request body has a level that is not an object — treating as failed', { requestId: 'req-390', level, receivedType: type }],
        ]);
        expect(JSON.stringify(callsOf(silentLogger.warn))).not.toContain(CANARY);
      }
    );

    test('two malformed levels: the first in body order is the one named (targets before preferences)', () => {
      const body = bodyWith([...CONTEXT, 'preferences'], 1);
      ((body.expression as { expressionValue: { context: Record<string, unknown> } }).expressionValue.context).targets = 'x';

      expect(validate(answer({ requestBody: body }))).toEqual(incomplete('requestBody.expression.expressionValue.context.targets'));
    });

    test('an outer level that is not an object is named, not the levels it would hold', () => {
      expect(validate(answer({ requestBody: aiRequestBodyWith(['expression', 'expressionValue'], CANARY) }))).toEqual(
        incomplete('requestBody.expression.expressionValue')
      );
    });

    test('a read the completeness check exempts is checked too: its body is the result\'s', () => {
      const read = answer({
        operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined', target: { intentId: 'intent-1' } },
        constraints: undefined,
        specification: undefined,
        requestBody: { expression: { expressionValue: 'x' } },
      });

      expect(validate(read)).toEqual(incomplete('requestBody.expression.expressionValue'));
    });

    test('it runs on an answer that would also fail the completeness check: the body is named, not the missing service type', () => {
      expect(validate(answer({ constraints: undefined, requestBody: aiRequestBodyWith([...CONTEXT], 5) }))).toEqual(
        incomplete('requestBody.expression.expressionValue.context')
      );
    });
  });

  describe('Negative Cases', () => {
    test('a body in the prompt\'s shape, every level an object: the answer comes back as the same object, and nothing is logged', () => {
      const honest = answer({ requestBody: fullBody() });

      expect(validate(honest)).toBe(honest);
      expect(honest).toMatchObject({ resolved: true, requestBody: fullBody() });
      expect(checkLogLines()).toEqual([]);
    });

    test.each(LEVELS)('$level absent: not this check\'s business, the answer stays resolved', ({ path }) => {
      const result = validate(answer({ requestBody: bodyWith(path, undefined) }));

      expect(result.resolved).toBe(true);
      expect(checkLogLines()).toEqual([]);
    });

    test.each([
      ['no request body', undefined],
      ['a null request body', null],
      ['an empty request body', {}],
    ])('%s: the answer stays resolved', (_label, requestBody) => {
      expect(validate(answer({ requestBody })).resolved).toBe(true);
      expect(checkLogLines()).toEqual([]);
    });

    test.each(LEFT_TO_VERIFICATION.flatMap(({ level, path }) => MALFORMED.map(([label, value]) => [level, label, path, value] as const)))(
      '%s is %s: left to the per-field verification (#374), the answer stays resolved',
      (_level, _label, path, value) => {
        const requestBody = path.length === 0 ? value : aiRequestBodyWith(path, value);

        expect(validate(answer({ requestBody })).resolved).toBe(true);
        expect(checkLogLines()).toEqual([]);
      }
    );

    test.each([
      ['an empty targets', [...CONTEXT, 'targets'], {}],
      ['an empty preferences (the merge strips it)', [...CONTEXT, 'preferences'], {}],
      ['an empty location', [...CONTEXT, 'constraints', 'location'], {}],
    ] as const)('a level that is an object, whatever it holds (%s): the answer stays resolved', (_label, path, value) => {
      expect(validate(answer({ requestBody: bodyWith(path, value) })).resolved).toBe(true);
    });

    test.each([
      ['the body\'s service type is a number (a copy the #374 comparison holds)', [...CONTEXT, 'constraints', 'serviceType'], 42],
      ['the body\'s specification id is a number (a copy the #374 comparison holds)', ['intentSpecification', 'id'], 1],
      ['a target is a string', [...CONTEXT, 'targets', 'maxLatencyMs'], 'fast'],
      ['the location id is a number', [...CONTEXT, 'constraints', 'location', 'locationId'], 5],
      ['the access technology is an object', [...CONTEXT, 'preferences', 'preferredAccessTechnology'], { kind: 'fibre' }],
      ['the expression IRI is an array', ['expression', 'iri'], ['https://example.com/surgical']],
    ] as const)('a value below the levels that is malformed is not this check\'s (%s): the answer stays resolved', (_label, path, value) => {
      expect(validate(answer({ requestBody: bodyWith(path, value) })).resolved).toBe(true);
      expect(checkLogLines()).toEqual([]);
    });

    test('an unresolved answer is not checked: it is never dispatch-ready, and no merge step writes into its body', () => {
      const unresolved = { resolved: false, refinementNeeded: true, guidance: 'Please say more.', requestBody: aiRequestBodyWith([...CONTEXT], CANARY) } as IntentResolutionResult;

      const result = validate(unresolved);

      expect(result.errors).toBeUndefined();
      expect(result.requestBody).toEqual(aiRequestBodyWith([...CONTEXT], CANARY));
      expect(checkLogLines()).toEqual([]);
    });

    test('a specification body (no expression, no intentSpecification) is not an Intent body: the answer stays resolved', () => {
      const body = { specKey: 'k', name: 'n', expressionSpecification: { iri: 'https://example.com/surgical' } };

      expect(validate(answer({ requestBody: body })).resolved).toBe(true);
    });
  });
});

// ── Through the real handler ─────────────────────────────────────────────────

/** One resolveIntent call, the AI answering `intent` with the agreeing answer and these overrides. */
async function resolveWith(overrides: Record<string, unknown>, kb: KbScript = {}, intent = ONE_SERVICE_INTENT): Promise<IntentResolutionResult> {
  installKb(kb);
  return resolve(intent, nlpMsAnswering(aiResolved(overrides)), true);
}

/** The same query with no AI provider: the deterministic result the fallback must equal. */
async function deterministicOnly(kb: KbScript = {}, intent = ONE_SERVICE_INTENT): Promise<IntentResolutionResult> {
  installKb(kb);
  return resolve(intent, null, true);
}

/** No error is an internal one, the response passes the output schema, and nothing the AI wrote for the level is in it. */
function expectControlled(result: IntentResolutionResult): void {
  expect((result.errors ?? []).map((error) => error.code)).not.toContain('INTERNAL_ERROR');
  expect(JSON.stringify(result)).not.toContain(CANARY);
  expect(JSON.stringify(result)).not.toContain(OTHER_LOCATION_ID);
  expect(levelValues(result.requestBody).every(isPlainObjectOrAbsent)).toBe(true);
  expectSchemaValid(result);
}

/**
 * The deterministic path resolved: the result is its result, with AI_PATH_FAILED, and the dispatch decision (readiness, holds and
 * the body digest the verdict signs) is the one the same query gets with no AI provider. So any token binds the deterministic
 * body, never the AI's.
 */
async function expectDeterministicFallback(result: IntentResolutionResult, kb: KbScript = {}, intent = ONE_SERVICE_INTENT): Promise<void> {
  const control = await deterministicOnly(kb, intent);

  expectControlled(result);
  expect(result.warnings).toContainEqual(AI_PATH_FAILED);
  expect(result).toMatchObject({ resolved: true, specification: { specId: AI_SPEC_ID }, constraints: { serviceType: AI_SERVICE_TYPE } });
  expect(result.requestBody).toEqual(control.requestBody);
  expect(result.dispatch?.ready).toBe(control.dispatch?.ready);
  expect(verdictDecision(result.dispatch?.verdict)).toEqual(verdictDecision(control.dispatch?.verdict));
}

/** The deterministic path did not resolve: not resolved, not dispatch-ready, no token, and no body (the AI's is gone). */
function expectWithheld(result: IntentResolutionResult): void {
  expectControlled(result);
  expect(result.resolved).toBe(false);
  expect(result.requestBody).toBeUndefined();
  expect(result.dispatch?.ready ?? false).toBe(false);
  expect(JSON.stringify(result)).not.toContain('confirmationToken');
  expect(verdictDecision(result.dispatch?.verdict)).toMatchObject({ ready: false, noOverride: expect.arrayContaining(['RESULT_UNRESOLVED']) });
}

const AI_ONLY: KbScript = { emptyPasses: 99 };

describe('resolveIntent: a malformed body level never ends in INTERNAL_ERROR, and never becomes dispatch-ready (issue #390)', () => {
  describe('Positive Cases: the issue\'s shapes, under a grounded deterministic location the merge writes over the AI\'s', () => {
    test.each([
      ['constraints is a string', [...CONTEXT, 'constraints'], CANARY],
      ['constraints is a number', [...CONTEXT, 'constraints'], 42],
      ['constraints is true', [...CONTEXT, 'constraints'], true],
      ['constraints is null', [...CONTEXT, 'constraints'], null],
      ['constraints is an array', [...CONTEXT, 'constraints'], [{ serviceType: AI_SERVICE_TYPE }]],
      ['constraints.location is a string', [...CONTEXT, 'constraints', 'location'], CANARY],
      ['constraints.location is a number', [...CONTEXT, 'constraints', 'location'], 1],
      ['constraints.location is null', [...CONTEXT, 'constraints', 'location'], null],
    ] as const)('%s: the deterministic result, as with no AI provider', async (_label, path, value) => {
      const result = await resolveWith({ constraints: { ...CONSTRAINTS, locationId: OTHER_LOCATION_ID }, requestBody: bodyWith(path, value) });

      await expectDeterministicFallback(result);
    });

    test.each([
      ['constraints.location is a string', [...CONTEXT, 'constraints', 'location'], CANARY],
      ['constraints.location is a number', [...CONTEXT, 'constraints', 'location'], 1],
      ['constraints.location is true', [...CONTEXT, 'constraints', 'location'], true],
    ] as const)('the AI agrees on the location and %s (the location-semantics correction writes into it): the deterministic result', async (_label, path, value) => {
      await expectDeterministicFallback(await resolveWith({ requestBody: bodyWith(path, value) }));
    });
  });

  describe('Positive Cases: a primitive context under a domain with access-technology aliases, the query naming one', () => {
    test.each([
      ['a string', 'not-an-object'],
      ['a number', 7],
      ['true', true],
    ])('context is %s: the deterministic result, with its access technology', async (_label, value) => {
      const kb: KbScript = { accessTechnology: true };
      const result = await resolveWith({ requestBody: aiRequestBodyWith([...CONTEXT], value) }, kb, ACCESS_TECHNOLOGY_INTENT);

      await expectDeterministicFallback(result, kb, ACCESS_TECHNOLOGY_INTENT);
      expect(result.requestBody).toMatchObject({ expression: { expressionValue: { context: { preferences: { preferredAccessTechnology: 'fibre' } } } } });
    });
  });

  describe('Positive Cases: the levels the #374 audit widened it to', () => {
    test.each([
      ['a string', CANARY],
      ['a number', 5],
      ['an array', [50]],
    ])('targets is %s on the both-resolved path (it used to come back dispatch-ready, with a token, for the AI\'s body): the deterministic result', async (_label, value) => {
      await expectDeterministicFallback(await resolveWith({ requestBody: bodyWith([...CONTEXT, 'targets'], value) }));
    });

    test.each([
      ['a string', CANARY],
      ['a number', 5],
      ['an array', ['fibre']],
    ])('preferences is %s on the AI-only path: not resolved, not dispatch-ready, no token', async (_label, value) => {
      expectWithheld(await resolveWith({ requestBody: bodyWith([...CONTEXT, 'preferences'], value) }, AI_ONLY));
    });
  });

  describe('Positive Cases: every level, on the AI-only path (no deterministic result to fall back to)', () => {
    test.each(LEVELS.flatMap(({ level, path }) => [[level, 'a string', path, CANARY], [level, 'a number', path, 3]] as const))(
      '%s is %s: not resolved, not dispatch-ready, no token, and the deterministic finding instead of INTERNAL_ERROR',
      async (_level, _label, path, value) => {
        const result = await resolveWith({ requestBody: bodyWith(path, value) }, AI_ONLY);
        const control = await deterministicOnly(AI_ONLY);

        expectWithheld(result);
        expect(result.errors).toEqual(control.errors);
      }
    );
  });

  describe('Negative Cases', () => {
    test('the agreeing control: a body in the prompt\'s shape is the AI\'s result, dispatch-ready with a token, with no warning', async () => {
      // The access-technology domain and query, so the body's `fibre` is the deterministic preference too.
      const result = await resolveWith({ requestBody: fullBody() }, { accessTechnology: true }, ACCESS_TECHNOLOGY_INTENT);

      expect(result).toMatchObject({ resolved: true, dispatch: { ready: true, confirmationToken: expect.any(String) } });
      expect(result).not.toHaveProperty('warnings');
      expect(result.requestBody).toMatchObject({ expression: { expressionValue: { context: { targets: { maxLatencyMs: 50 } } } } });
    });

    test('the access-technology control: an object context is reconciled with the deterministic access technology, not discarded', async () => {
      const result = await resolveWith({}, { accessTechnology: true }, ACCESS_TECHNOLOGY_INTENT);

      expect((result.warnings ?? []).map((warning) => warning.reason)).not.toContain('AI_PATH_FAILED');
      expect(result.requestBody).toMatchObject({ expression: { expressionValue: { context: { preferences: { preferredAccessTechnology: 'fibre' } } } } });
    });

    test.each(LEFT_TO_VERIFICATION.flatMap(({ level, path, labels }) => [[level, 'a string', path, 'not-an-object', labels], [level, 'a number', path, 3, labels]] as const))(
      '%s is %s on the both-resolved path: still held by the per-field verification (#374), not a failed AI path',
      async (_level, _label, path, value, labels) => {
        const result = await resolveWith({ requestBody: path.length === 0 ? value : aiRequestBodyWith(path, value) });

        expect((result.warnings ?? []).map((warning) => warning.reason)).toEqual(['VERIFICATION_CONTRADICTED']);
        expect(result.warnings?.[0]?.message).toContain(`contradicts the ${labels} this result returns`);
        expect(result).toMatchObject({ resolved: true, dispatch: { ready: false } });
        expect(result.dispatch).not.toHaveProperty('confirmationToken');
        expect((result.errors ?? []).map((error) => error.code)).not.toContain('INTERNAL_ERROR');
      }
    );

    test('a malformed value below the levels (a body copy the #374 comparison reads) is still held by it, not turned into a failed AI path', async () => {
      const result = await resolveWith({ requestBody: aiRequestBodyWith([...CONTEXT, 'constraints', 'serviceType'], 42) });

      expect((result.warnings ?? []).map((warning) => warning.reason)).toEqual(['VERIFICATION_CONTRADICTED']);
      expect(result.dispatch).toMatchObject({ ready: false });
      expect(result.dispatch).not.toHaveProperty('confirmationToken');
    });
  });
});

/** The body with one level malformed, plus a malformed id copy the #374 comparison would hold on its own. */
function withMalformedIdCopy(body: Record<string, unknown>, copy: 'intentSpecification' | 'id' | 'serviceType'): Record<string, unknown> {
  if (copy === 'intentSpecification') body.intentSpecification = 42;
  if (copy === 'id') (body.intentSpecification as Record<string, unknown>).id = 1;
  if (copy === 'serviceType') ((body.expression as { expressionValue: { context: { constraints: Record<string, unknown> } } }).expressionValue.context.constraints).serviceType = 42;
  return body;
}

describe('resolveIntent: a malformed level together with a malformed id copy is a failed AI path, as any other invalid answer is (review CR-001)', () => {
  // The #374 scenario "A malformed id copy is held, not an error" is about an answer both paths resolve. An answer that fails
  // ingress is a failed AI path, and the same spec's scenario "No AI reading, no new warning" (WHEN the AI path ... failed)
  // says it carries no VERIFICATION_CONTRADICTED. So a malformed id copy with a malformed level gets the deterministic result,
  // exactly as a malformed id copy with no service type has since before #390 (the last case). The AI's body is in neither.
  describe('Positive Cases', () => {
    test.each([
      ['intentSpecification is a number, targets a string', 'intentSpecification', [...CONTEXT, 'targets'], CANARY],
      ['intentSpecification.id is a number, preferences a string', 'id', [...CONTEXT, 'preferences'], CANARY],
      ['the body\'s service type is a number, targets an array', 'serviceType', [...CONTEXT, 'targets'], [50]],
      ['intentSpecification is a number, constraints.location a string', 'intentSpecification', [...CONTEXT, 'constraints', 'location'], CANARY],
    ] as const)('%s: the deterministic result, as with no AI provider, and no VERIFICATION_CONTRADICTED', async (_label, copy, path, value) => {
      const result = await resolveWith({ requestBody: withMalformedIdCopy(bodyWith(path, value), copy) });

      await expectDeterministicFallback(result);
      expect((result.warnings ?? []).map((warning) => warning.reason)).toEqual(['AI_PATH_FAILED']);
    });

    test('a malformed id copy on the AI-only path with a malformed level: not resolved, not dispatch-ready, no token', async () => {
      expectWithheld(await resolveWith({ requestBody: withMalformedIdCopy(bodyWith([...CONTEXT, 'targets'], CANARY), 'intentSpecification') }, AI_ONLY));
    });
  });

  describe('Negative Cases', () => {
    test('before #390 too: a malformed id copy in an answer with no service type is a failed AI path, not held', async () => {
      const result = await resolveWith({ constraints: undefined, requestBody: withMalformedIdCopy(fullBody(), 'intentSpecification') });

      await expectDeterministicFallback(result);
      expect((result.warnings ?? []).map((warning) => warning.reason)).toEqual(['AI_PATH_FAILED']);
      expect(checkLogLines()).toEqual([]);
    });
  });
});

// ── Through dispatchIntent, with override ────────────────────────────────────

describe('dispatchIntent with override:true sends nothing for an AI-only answer with a malformed level (the issue\'s override path)', () => {
  useDispatchHarness(TWO_SERVICE_ENV);

  test.each([
    ['constraints.location is a string', [...CONTEXT, 'constraints', 'location'], CANARY],
    ['targets is a string', [...CONTEXT, 'targets'], CANARY],
    ['preferences is a string', [...CONTEXT, 'preferences'], CANARY],
    ['constraints is a number', [...CONTEXT, 'constraints'], 5],
  ] as const)('%s: refused as unresolved, with no override, and nothing sent', async (_label, path, value) => {
    const result = await resolveWith({ requestBody: bodyWith(path, value) }, AI_ONLY);

    const dispatched = await handleDispatchIntentTool(null, mockLogger, { resolveResult: result, override: true });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(dispatched).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(dispatched.error?.message).toContain('RESULT_UNRESOLVED');
    expect(dispatched).not.toHaveProperty('request');
    expect(JSON.stringify(dispatched)).not.toContain(CANARY);
  });
});
