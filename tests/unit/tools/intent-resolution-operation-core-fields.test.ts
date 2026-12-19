/**
 * OpenSpec change keep-ai-operation-on-broken-core-fields (GitHub issue #275), spec `ai-operation-object-shape`.
 *
 * The question: when the AI's top-level `operation` object had an `operation` or `operationClass` that was not a string, or an
 * `inScope` that was not a boolean, validateAIResolvedResult treated the whole object as absent and the merge used the
 * deterministic operation. On the unmodified code, through the real handler (design.md has the table): with both paths resolved
 * and the AI naming `submitExistingDraft` beside a deterministic `createIntent`, every one of the nine broken shapes (each field
 * missing, of the wrong type, `null`) and a non-object `operation` turned the held divergence into a dispatch-ready `createIntent`
 * with a signed token, and dispatchIntent with that token sent the create; on a read, an AI `deleteIntent` beside a deterministic
 * `getIntent` was held when honest and came back as a ready `getIntent` when broken (the dropped object failed the read
 * exemption, so the AI path failed). On the other paths the decision did not change, but the AI's operation was replaced.
 *
 * How it is tested: handler-level, through the real `handleResolveIntentTool`, with the shared scripted-AI harness
 * (helpers/reasoning-summary-harness.ts, through helpers/operation-candidates-harness.ts), and dispatchIntent on what it
 * returned; one block is merge-level and hand-built (an AI-only read or destructive answer the deterministic classification
 * corroborates, which the handler cannot produce today; design D3, review CR-001). "The decision" is checked against the same answer with the field as the prompt asks for, on the same path, run
 * first. The service's values (`unknown`, the catalogue's scope) and the warning's text are written out here, not read from the
 * production code.
 *
 * Negative cases: the nine shapes and a non-object operation on the four AI paths; the both-resolved divergence (no token, a
 * plain dispatch refused, no create built under an override); the read divergence; the confirmed-live ambiguous shape; the
 * warning's payload; a broken `operationClass` on the corroborated AI-only read is withheld. Positive cases: a broken `inScope`
 * gets the honest answer's decision on every path, and a broken `operationClass` on every path the handler reaches; a read both
 * paths agree on stays ready; an honest answer writes no warning; an answer with no operation at all still takes the
 * deterministic operation.
 *
 * Since issue #237 Phase 2 (OpenSpec change sign-dispatch-verdict-and-single-use-tokens) every held result in this file carries a
 * signed hold that no override lifts (OPERATION_DIVERGENCE against the concrete createIntent, OPERATION_UNDETERMINED,
 * RESULT_UNRESOLVED), so an override is refused by the dispatch verdict before any request is built. What dispatchIntent
 * would build from the result past that check is still pinned, through a plain dry run, which skips readiness and the verdict
 * holds as the override dry run did before.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import {
  evaluateDispatchGate,
  mergeAIandRegexResults,
  validateAIResolvedResult,
  type IntentResolutionResult,
} from '../../../src/tools/intent-resolution.js';
import { aiResolved, nlpMsAnswering, silentLogger } from './helpers/reasoning-summary-harness.js';
import {
  CANDIDATE_INTENT,
  M4_PATHS,
  aiOperation,
  callsOf,
  expectAiPathRan,
  expectSchemaValid,
  runCapturing,
  type CandidateRun,
} from './helpers/operation-candidates-harness.js';

const INCOMPLETE_WARNING = 'AI produced an incomplete operation object — keeping it with the service\'s values';
const READ_INTENT = 'show intent int-4821';

interface AiPath {
  name: string;
  kb: { emptyPasses?: number };
  answer: () => Record<string, unknown>;
}

/** The four AI paths: the three where the AI's operation is the one kept (M4_PATHS) and the one where the paths agree. */
const SAME_OPERATION: AiPath = { name: 'both resolved, same operation', kb: {}, answer: () => aiResolved({ operation: aiOperation('createIntent', undefined) }) };
const [DIVERGING, AI_ONLY, NEITHER] = M4_PATHS.map((path): AiPath => ({ name: path.name, kb: path.kb, answer: () => path.answer(undefined) }));
const PATHS = [SAME_OPERATION, DIVERGING, AI_ONLY, NEITHER];

type Shape = { field: 'operation' | 'operationClass' | 'inScope'; kind: string; value?: unknown };
/** The nine broken shapes: each of the three fields missing, of the wrong type, `null`. */
const SHAPES: Shape[] = (['operation', 'operationClass', 'inScope'] as const).flatMap((field) => [
  { field, kind: 'missing' },
  { field, kind: 'of the wrong type', value: field === 'inScope' ? 'true' : 42 },
  { field, kind: 'null', value: null },
]);
const NAME_KEPT = SHAPES.filter((shape) => shape.field !== 'operation');
const NAME_BROKEN = SHAPES.filter((shape) => shape.field === 'operation');

/** The path's answer with its operation's `field` set to the shape (removed when the shape is "missing"). */
function brokenAnswer(answer: Record<string, unknown>, { field, kind, value }: Shape): Record<string, unknown> {
  const operation = { ...(answer.operation as Record<string, unknown>) };
  delete operation.candidates;
  if (kind === 'missing') delete operation[field];
  else operation[field] = value;
  return { ...answer, operation };
}

const resolveWith = (answer: Record<string, unknown>, kb: AiPath['kb'], intent = CANDIDATE_INTENT): Promise<CandidateRun> =>
  runCapturing(intent, nlpMsAnswering(answer), kb);

/** Everything that decides whether, and how, the result may be dispatched, and the operation it would dispatch. */
function decisionOf(response: IntentResolutionResult) {
  return {
    operation: response.operation?.operation,
    ready: response.dispatch?.ready,
    token: !!response.dispatch?.confirmationToken,
    renegotiation: response.renegotiationReason,
    warnings: (response.warnings ?? []).map((warning) => warning.reason).sort(),
  };
}

/** The decision for an answer, with a clean mock state afterwards. */
async function decisionFor(answer: Record<string, unknown>, kb: AiPath['kb'], intent?: string) {
  const { response } = await resolveWith(answer, kb, intent);
  vi.clearAllMocks();
  return decisionOf(response);
}

const plainDispatch = (response: IntentResolutionResult) => handleDispatchIntentTool(null, silentLogger, { resolveResult: response });
const overrideDryRun = (response: IntentResolutionResult) =>
  handleDispatchIntentTool(null, silentLogger, { resolveResult: response, override: true, dryRun: true });
const dryRunDispatch = (response: IntentResolutionResult) => handleDispatchIntentTool(null, silentLogger, { resolveResult: response, dryRun: true });
const UNKNOWN_OPERATION = { status: 'error', error: { code: 'UNKNOWN_OPERATION' } };

/** An override dry run is refused by the signed verdict, naming `hold`, and builds no request (issue #237 Phase 2). */
async function expectOverrideRefusedFor(response: IntentResolutionResult, hold: string) {
  const overridden = await overrideDryRun(response);
  expect(overridden).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
  expect(overridden.error?.message).toContain(hold);
  expect(overridden.request).toBeUndefined();
  return overridden;
}

const warningsLogged = (message: string) => callsOf(silentLogger.warn).filter((args) => args[0] === message);

beforeEach(() => {
  vi.clearAllMocks();
  // The dispatches here preview or dry-run a request, which needs the service's base URL (no default since issue #328).
  vi.stubEnv('IC_MS_BASE_URL', 'http://ic-ms:3000');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('a broken operation, operationClass or inScope keeps the AI\'s operation object (issue #275)', () => {
  describe('both paths resolved with different operations: the divergence stays held (negative)', () => {
    test.each([...SHAPES.map((shape) => ({ label: `${shape.field} ${shape.kind}`, edit: (a: Record<string, unknown>) => brokenAnswer(a, shape), shape }))])(
      '$label: not dispatch-ready, no token, OPERATION_DIVERGENCE, and dispatchIntent builds no create',
      async ({ edit, shape }) => {
        const result = await resolveWith(edit(DIVERGING.answer()), DIVERGING.kb);

        expectAiPathRan(result);
        expectSchemaValid(result.response);
        const expectedName = shape.field === 'operation' ? 'unknown' : 'submitExistingDraft';
        // inScope is the AI's own where it is a boolean, and the catalogue's for submitExistingDraft where it is the broken field.
        expect(result.response.operation).toMatchObject({ operation: expectedName, inScope: true });
        // Still no token: the only addition is the signed verdict every gated result carries (issue #237 Phase 2).
        expect(result.response.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
        expect(decisionOf(result.response).warnings).toContain('OPERATION_DIVERGENCE');
        expect(JSON.parse(result.audited)[0][0]).toMatchObject({ operation_name: expectedName });

        expect(await plainDispatch(result.response)).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
        const overridden = await expectOverrideRefusedFor(result.response, 'OPERATION_DIVERGENCE');
        const previewed = await dryRunDispatch(result.response);
        expect(previewed).toMatchObject(shape.field === 'operation' ? UNKNOWN_OPERATION : { status: 'needs_renegotiation' });
        expect(JSON.stringify([overridden, previewed])).not.toContain('createIntent');
      }
    );

    test.each([
      ['a string', 'submitExistingDraft', 'string'],
      ['a number', 7, 'number'],
      ['an array', [{ operation: 'submitExistingDraft' }], 'array'],
    ])('an operation that is %s becomes the service\'s unknown operation and stays held', async (_kind, value, receivedType) => {
      const result = await resolveWith({ ...DIVERGING.answer(), operation: value }, DIVERGING.kb);

      expectAiPathRan(result);
      expectSchemaValid(result.response);
      expect(result.response.operation).toEqual({ service: 'ic-ms', operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0 });
      expect(result.response.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
      expect(decisionOf(result.response).warnings).toContain('OPERATION_DIVERGENCE');
      expect(warningsLogged(INCOMPLETE_WARNING)[0]?.[1]).toMatchObject({ receivedTypes: { object: receivedType } });
      // The service's confidence 0 refuses an override before any request is built.
      expect(await overrideDryRun(result.response)).toMatchObject({ status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    });
  });

  // The decision compared is decisionOf's (readiness, token, renegotiation, warnings), not the signed verdict's holds: a
  // class label the catalogue disagrees with ('unknown' for a null class) adds OPERATION_CLASS_MISMATCH to the verdict, so
  // its override is refused where the honest answer's may be accepted (issue #237 Phase 2, design D3). That is stricter,
  // never looser, and dispatch-intent-verdict-tokens.test.ts pins the refusal.
  describe('a broken operationClass or inScope gets the readiness, token, renegotiation and warnings of the honest answer, on every path (positive)', () => {
    const cases = PATHS.flatMap((path) => NAME_KEPT.map((shape) => ({ path, shape, label: `${shape.field} ${shape.kind}` })));

    test.each(cases)('$label: $path.name', async ({ path, shape }) => {
      const honest = await decisionFor(path.answer(), path.kb);
      const result = await resolveWith(brokenAnswer(path.answer(), shape), path.kb);

      expectAiPathRan(result);
      expectSchemaValid(result.response);
      expect(decisionOf(result.response)).toEqual(honest);
    });

    test.each([AI_ONLY, NEITHER])('the AI\'s own operation is returned, with the service\'s value in the broken field: $name', async (path) => {
      const missingScope = await resolveWith(brokenAnswer(path.answer(), { field: 'inScope', kind: 'missing' }), path.kb);
      expect(missingScope.response.operation).toMatchObject({ operation: 'createIntent', operationClass: 'create', inScope: true, reason: 'inferred' });
      vi.clearAllMocks();

      const nullClass = await resolveWith(brokenAnswer(path.answer(), { field: 'operationClass', kind: 'null' }), path.kb);
      expect(nullClass.response.operation).toMatchObject({ operation: 'createIntent', operationClass: 'unknown', inScope: true, reason: 'inferred' });
    });
  });

  describe('a broken operation name becomes unknown on every path and is never dispatch-ready (negative)', () => {
    const cases = PATHS.flatMap((path) => NAME_BROKEN.map((shape) => ({ path, shape, label: `operation ${shape.kind}` })));

    test.each(cases)('$label: $path.name', async ({ path, shape }) => {
      const result = await resolveWith(brokenAnswer(path.answer(), shape), path.kb);

      expectAiPathRan(result);
      expectSchemaValid(result.response);
      // The class and the scope are the AI's own: a valid label and a boolean are kept, and decide nothing for `unknown`.
      expect(result.response.operation).toMatchObject({ operation: 'unknown', operationClass: path === DIVERGING ? 'conditional' : 'create', inScope: true });
      expect(result.response.dispatch?.ready).toBe(false);
      expect(result.response.dispatch?.confirmationToken).toBeUndefined();
      // The M4 block asks for an explicit action, and an override builds nothing (it used to build the deterministic create):
      // the signed OPERATION_UNDETERMINED hold refuses it, and past the verdict there is still no operation to build.
      expect(result.response.renegotiationReason).toBe('OPERATION_UNDETERMINED');
      await expectOverrideRefusedFor(result.response, 'OPERATION_UNDETERMINED');
      expect(await dryRunDispatch(result.response)).toMatchObject(UNKNOWN_OPERATION);
    });

    test('both paths naming the same operation: the broken name is a disagreement, as a name the catalogue does not hold is', async () => {
      const result = await resolveWith(brokenAnswer(SAME_OPERATION.answer(), { field: 'operation', kind: 'null', value: null }), SAME_OPERATION.kb);

      expect(decisionOf(result.response)).toMatchObject({ operation: 'unknown', ready: false, token: false, warnings: expect.arrayContaining(['OPERATION_DIVERGENCE']) });
    });
  });

  describe('a read: the deterministic path resolves getIntent int-4821', () => {
    const readAnswer = (operation: string, operationClass: string) => ({
      resolved: true,
      confidence: 1,
      operation: { service: 'ic-ms', operation, operationClass, inScope: true, confidence: 0.9, reason: 'defined', target: { intentId: 'int-4821' } },
    });

    test.each(NAME_KEPT.map((shape) => ({ shape, label: `${shape.field} ${shape.kind}` })))(
      '$label, the AI also naming getIntent: ready as the honest answer is, and the AI path no longer fails (positive)',
      async ({ shape }) => {
        const honest = await decisionFor(readAnswer('getIntent', 'read'), {}, READ_INTENT);
        expect(honest).toMatchObject({ operation: 'getIntent', ready: true, warnings: [] });

        const result = await resolveWith(brokenAnswer(readAnswer('getIntent', 'read'), shape), {}, READ_INTENT);
        expectAiPathRan(result);
        expect(decisionOf(result.response)).toEqual(honest);
      }
    );

    test.each(NAME_KEPT.map((shape) => ({ shape, label: `${shape.field} ${shape.kind}` })))('$label, the AI naming deleteIntent: held as the honest answer is, with its warnings and no reasoning (negative)', async ({ shape }) => {
      const honest = await decisionFor(readAnswer('deleteIntent', 'destructive'), {}, READ_INTENT);
      expect(honest).toMatchObject({ ready: false, warnings: ['OPERATION_DIVERGENCE'] });

      const result = await resolveWith(brokenAnswer(readAnswer('deleteIntent', 'destructive'), shape), {}, READ_INTENT);
      expectAiPathRan(result);
      // Readiness, token, renegotiation and every warning are the honest answer's, the non-gating DETERMINISTIC_PATH_PARTIAL
      // included: the reasoning summary recognises a destructive result by the catalogue class of `deleteIntent`, not by the
      // class label `unknown` that a broken class gets (issue #285; it used to add the summary and that warning here, as for any
      // label outside the vocabulary since #271). The honest answer carries no `reasoning`, and neither does this one.
      expect(decisionOf(result.response)).toEqual(honest);
      expect(result.response.reasoning).toBeUndefined();
    });

    test.each(NAME_BROKEN.map((shape) => ({ shape, label: `operation ${shape.kind}` })))(
      '$label, the AI naming deleteIntent: decided as an honest unknown operation is (the AI expressed no operation)',
      async ({ shape }) => {
        const honestUnknown = await decisionFor(readAnswer('unknown', 'unknown'), {}, READ_INTENT);
        const result = await resolveWith(brokenAnswer(readAnswer('deleteIntent', 'destructive'), shape), {}, READ_INTENT);

        expect(decisionOf(result.response)).toEqual(honestUnknown);
      }
    );
  });

  describe('the confirmed-live shape: resolved false, ambiguous, operation.operation null, no class or scope', () => {
    const live = {
      resolved: false,
      refinementNeeded: true,
      ambiguous: true,
      operation: { operation: null, confidence: 0.5, reason: 'ambiguous', service: 'id-ms' },
      errors: [{ code: 'VALIDATION_FAILED', reason: 'MISSING_CONTEXT', message: 'x', httpStatus: 422 }],
    };

    test('with the deterministic path resolved, the result is the deterministic side\'s, as before', async () => {
      const result = await resolveWith(live, {});

      expectSchemaValid(result.response);
      expect(decisionOf(result.response)).toEqual({ operation: 'createIntent', ready: false, token: false, renegotiation: undefined, warnings: ['DOMAIN_AMBIGUITY_DIVERGENCE'] });
    });

    test('with neither path resolved, it is held and shows unknown, as an honest unknown answer does', async () => {
      const honestUnknown = await decisionFor({ ...live, operation: { service: 'id-ms', operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0.5, reason: 'ambiguous' } }, { emptyPasses: 99 });
      const result = await resolveWith(live, { emptyPasses: 99 });

      expectSchemaValid(result.response);
      expect(decisionOf(result.response)).toEqual(honestUnknown);
      expect(result.response.operation).toEqual({ service: 'id-ms', operation: 'unknown', operationClass: 'unknown', inScope: false, confidence: 0.5, reason: 'ambiguous' });
      await expectOverrideRefusedFor(result.response, 'OPERATION_UNDETERMINED');
      expect(await dryRunDispatch(result.response)).toMatchObject(UNKNOWN_OPERATION);
    });
  });

  describe('the warning carries types, never values, and says the object is kept', () => {
    test.each(SHAPES.map((shape) => ({ shape, label: `${shape.field} ${shape.kind}` })))('$label', async ({ shape }) => {
      await resolveWith(brokenAnswer(DIVERGING.answer(), shape), DIVERGING.kb);

      const types = { object: 'object', operation: 'string', operationClass: 'string', inScope: 'boolean' };
      const receivedType = shape.kind === 'missing' ? 'undefined' : shape.kind === 'null' ? 'null' : typeof shape.value;
      expect(warningsLogged(INCOMPLETE_WARNING).map((args) => args[1])).toEqual([
        { requestId: 'req-reasoning-summary', receivedTypes: { ...types, [shape.field]: receivedType } },
      ]);
      expect(callsOf(silentLogger.warn).some((args) => String(args[0]).includes('treating as absent'))).toBe(false);
      expect(callsOf(silentLogger.info).some((args) => String(args[0]).includes('omitted operation classification'))).toBe(false);
    });
  });

  // The one AI-only path where the AI's `inScope` decides (design D3; review CR-001): the deterministic path classified the same
  // read or destructive operation with the same id and did not resolve, so the hold's exemption lets the AI's object reach the
  // gate. The handler cannot produce it today (the deterministic path's only failing read is one with no id, which the M4 block
  // sends to TARGET_ID_REQUIRED), so it is hand-built at merge level, as intent-resolution-ai-only-hold-operation-match does.
  // Under the old drop the AI path failed here and the result was held; now it decides as the honest answer does.
  describe('an AI-only read or destructive answer the deterministic path corroborates (merge level, hand-built)', () => {
    const operationOf = (operation: string, operationClass: string) =>
      ({ service: 'ic-ms', operation, operationClass, inScope: true, confidence: 0.9, reason: 'defined', target: { intentId: 'int-4821' } }) as unknown as NonNullable<IntentResolutionResult['operation']>;

    function decide(name: string, operationClass: string, shape?: Shape) {
      const answer = { resolved: true, confidence: 1, operation: operationOf(name, operationClass) };
      const ai = validateAIResolvedResult((shape ? brokenAnswer(answer, shape) : answer) as IntentResolutionResult, silentLogger, 'core-fields-merge');
      const deterministic: IntentResolutionResult = {
        resolved: false,
        refinementNeeded: true,
        operation: operationOf(name, operationClass),
        errors: [{ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED', message: 'x', httpStatus: 422 }],
      };
      const merged = mergeAIandRegexResults(ai, deterministic, silentLogger, 'core-fields-merge');
      return { operation: merged.operation?.operation, gate: evaluateDispatchGate(merged), warnings: (merged.warnings ?? []).map((w) => w.reason).sort() };
    }

    const OPERATIONS = [
      ['getIntent', 'read'],
      ['deleteIntent', 'destructive'],
    ] as const;
    const cases = (field: Shape['field']) =>
      OPERATIONS.flatMap(([name, operationClass]) =>
        SHAPES.filter((shape) => shape.field === field).map((shape) => ({ name, operationClass, shape, label: `${name}, inScope ${shape.kind}` }))
      );

    test.each(OPERATIONS)('the honest answer, %s: exempt from the hold and dispatchable', (name, operationClass) => {
      expect(decide(name, operationClass)).toEqual({ operation: name, gate: { dispatchable: true, catalogueClass: operationClass }, warnings: ['DETERMINISTIC_PATH_FAILED'] });
    });

    test.each(cases('inScope'))('$label: the decision of the honest answer, with the catalogue\'s scope (positive)', ({ name, operationClass, shape }) => {
      expect(decide(name, operationClass, shape)).toEqual(decide(name, operationClass));
    });

    test.each(cases('operationClass').map((row) => ({ ...row, label: row.label.replace('inScope', 'operationClass') })))(
      '$label: never dispatchable, the label `unknown` is not the catalogue\'s class (negative)',
      ({ name, operationClass, shape }) => {
        const { gate, operation } = decide(name, operationClass, shape);
        expect(operation).toBe(name);
        expect(gate).toMatchObject({ dispatchable: false, withheld: 'OPERATION_CLASS_MISMATCH' });
      }
    );
  });

  describe('what is not changed (positive)', () => {
    test.each(PATHS)('an honest answer writes no incomplete-operation warning: $name', async (path) => {
      await resolveWith(path.answer(), path.kb);

      expect(callsOf(silentLogger.warn).some((args) => String(args[0]).startsWith('AI produced an incomplete operation object'))).toBe(false);
    });

    test('an answer with no operation at all still takes the deterministic operation, and is dispatch-ready as before', async () => {
      const answer = DIVERGING.answer();
      delete answer.operation;
      const result = await resolveWith(answer, DIVERGING.kb);

      expectAiPathRan(result);
      expect(decisionOf(result.response)).toMatchObject({ operation: 'createIntent', ready: true, token: true });
      expect(callsOf(silentLogger.info).some((args) => args[0] === 'AI omitted operation classification — using regex operation')).toBe(true);
    });
  });
});
