/**
 * OpenSpec change check-ai-operation-object-in-resolve-intent (GitHub issue #271), spec `ai-operation-object-shape`.
 *
 * The question: the AI's top-level `operation` object was checked on three fields only (`operation` and `operationClass`
 * strings, `inScope` a boolean). On the unmodified code, through the real handler, on the three paths where the result keeps
 * the AI's operation (design.md has the table): a missing, `null` or string `confidence`, a missing or unknown `service`, a
 * non-string `reason` or `confidenceReason`, a non-object `target` or a non-string target id made the response fail
 * RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA (an MCP protocol error); a long or credential-shaped `operation` or `operationClass` reached
 * the response, the audit row and the `Operation classified` log line; the same text in `reason`, `confidenceReason`, a target
 * id or an extra key reached the response; an AI target id reached the request path dispatchIntent builds under
 * `override: true` as written (`/intent/../../admin/x?y=1`); and the incomplete-operation warning logged the whole object.
 *
 * How it is tested: handler-level, through the real `handleResolveIntentTool`, with the shared scripted-AI harness
 * (helpers/reasoning-summary-harness.ts, through helpers/operation-candidates-harness.ts). Each case reads every sink (the
 * response, every logger call at all five levels, every audit write), parses the response with the tool's output schema the
 * way the MCP SDK does, and proves the AI answer was the one used. "The decision is unchanged" is checked against the same
 * answer with an honest operation object on the same path, run first.
 *
 * The service's own values (`unknown`, `0`, the catalogue's service), the 500-character bound and the log line's name are
 * written out here, not read from the production code, so a change to them has to change this file too. The guidance the M4
 * block writes for an `unknown` operation is not asserted (a neighbouring change, issue #270, owns who writes guidance).
 *
 * Negative cases: every malformed field above, on the paths it applies to; a malformed operation on the both-resolved path is
 * never replaced by the deterministic one (the existing fallback's way of releasing a hold); a removed target id leads to a
 * renegotiation. Positive cases: the prompt's own shape on every path (including `reason: null`, `candidates: null` and the
 * prompt's own target), unchanged with no check log line; a well-shaped target id unchanged in the request path.
 *
 * Since issue #237 Phase 2 (OpenSpec change sign-dispatch-verdict-and-single-use-tokens) the signed dispatch verdict refuses an
 * override on two of the three paths (a concrete OPERATION_DIVERGENCE; RESULT_UNRESOLVED), so an override dry run there builds
 * no request at all. The request-path checks therefore use a plain dry run, which still skips the readiness check and builds
 * the request from the posted target, as the override dry run did before.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { aiResolved, nlpMsAnswering, silentLogger } from './helpers/reasoning-summary-harness.js';
import {
  CANDIDATE_INTENT,
  M4_PATHS,
  aiOperation,
  callsOf,
  expectAiPathRan,
  expectInNoSink,
  expectSchemaValid,
  runCapturing,
  type CandidateRun,
} from './helpers/operation-candidates-harness.js';

/** 5,000 characters of AI text, and a credential-shaped value: neither may reach any sink once the check ran. */
const LONG_TEXT = `OBJCANARY-${'z'.repeat(5000)}`;
const CREDENTIAL = 'Authorization: Bearer sk-live-OBJCRED123 password=hunter2OBJCRED';
const CANARIES = ['OBJCANARY', 'OBJCRED'];

const CHECK_LOG = 'AI operation object checked';
// The suffix since OpenSpec keep-ai-operation-on-broken-core-fields (issue #275): the object is kept, not treated as absent.
const INCOMPLETE_LOG = 'AI produced an incomplete operation object — keeping it with the service\'s values';
const TRUNCATED = '...(truncated)';

type Path = (typeof M4_PATHS)[number];
type OperationEdit = (operation: Record<string, unknown>) => void;
const [BOTH_RESOLVED] = M4_PATHS;

/** The path's AI answer, its operation object (without candidates) changed by `edit`. */
function answerWith(path: Path, edit: OperationEdit): Record<string, unknown> {
  const answer = path.answer(undefined) as Record<string, unknown>;
  const operation = { ...(answer.operation as Record<string, unknown>) };
  delete operation.candidates;
  edit(operation);
  return { ...answer, operation };
}

const run = (path: Path, edit: OperationEdit): Promise<CandidateRun> => runCapturing(CANDIDATE_INTENT, nlpMsAnswering(answerWith(path, edit)), path.kb);

/** What decides whether, and how, the result may be dispatched. */
function decisionOf(response: IntentResolutionResult) {
  return {
    ready: response.dispatch?.ready,
    token: !!response.dispatch?.confirmationToken,
    warnings: (response.warnings ?? []).map((warning) => warning.reason).sort(),
  };
}

/** The decision for the same path with the operation object as the harness writes it (honest), and a clean mock state. */
async function honestDecisionOn(path: Path) {
  const { response } = await run(path, () => {});
  vi.clearAllMocks();
  return decisionOf(response);
}

/** The fields of the check's log line, or undefined when it was not written. */
function checkLogOf(): Record<string, unknown> | undefined {
  const call = callsOf(silentLogger.info).find((args) => args[0] === CHECK_LOG);
  return call?.[1] as Record<string, unknown> | undefined;
}

/** The one audit row the handler wrote for the resolution. */
const auditRowOf = (result: CandidateRun): Record<string, unknown> => (JSON.parse(result.audited) as Array<Array<Record<string, unknown>>>)[0][0];

const overrideDryRun = (response: IntentResolutionResult) =>
  handleDispatchIntentTool(null, silentLogger, { resolveResult: response, override: true, dryRun: true });

/** The request dispatchIntent would build from the result, previewed: a dry run needs no readiness, verdict hold or token. */
const dryRunDispatch = (response: IntentResolutionResult) =>
  handleDispatchIntentTool(null, silentLogger, { resolveResult: response, dryRun: true });

beforeEach(() => {
  vi.clearAllMocks();
  // The dispatches here preview or dry-run a request, which needs the service's base URL (no default since issue #328).
  vi.stubEnv('IC_MS_BASE_URL', 'http://ic-ms:3000');
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('every field of the AI-written operation object is checked before a caller, a log or the audit row sees it', () => {
  describe('a required field that is missing or malformed gets the service\'s own value (negative)', () => {
    const rows: Array<[string, OperationEdit, Record<string, unknown>, Record<string, unknown>]> = [
      ['confidence missing', (operation) => { delete operation.confidence; }, { confidence: 0 }, { confidence: { outcome: 'replaced', receivedType: 'undefined' } }],
      ['confidence null', (operation) => { operation.confidence = null; }, { confidence: 0 }, { confidence: { outcome: 'replaced', receivedType: 'null' } }],
      ['confidence a string', (operation) => { operation.confidence = '0.9'; }, { confidence: 0 }, { confidence: { outcome: 'replaced', receivedType: 'string' } }],
      // Issue #327 (OpenSpec trim-ai-answer-to-contract D2): outside 0 to 1, the existing rule's replacement, never clamped.
      ['confidence above 1', (operation) => { operation.confidence = 1.5; }, { confidence: 0 }, { confidence: { outcome: 'replaced', receivedType: 'number' } }],
      ['confidence below 0', (operation) => { operation.confidence = -0.2; }, { confidence: 0 }, { confidence: { outcome: 'replaced', receivedType: 'number' } }],
      ['service missing', (operation) => { delete operation.service; }, { service: 'ic-ms' }, { service: { outcome: 'replaced', receivedType: 'undefined' } }],
      ['service a number', (operation) => { operation.service = 7; }, { service: 'ic-ms' }, { service: { outcome: 'replaced', receivedType: 'number' } }],
      ['service an unknown value', (operation) => { operation.service = 'evil-ms'; }, { service: 'ic-ms' }, { service: { outcome: 'replaced', receivedType: 'string' } }],
    ];
    const cases = M4_PATHS.flatMap((path) => rows.map(([kind, edit, expected, logged]) => ({ kind, edit, expected, logged, path })));

    test.each(cases)('$kind: the response satisfies the output schema and the decision is unchanged: $path.name', async ({ edit, expected, logged, path }) => {
      const honest = await honestDecisionOn(path);
      const result = await run(path, edit);

      expectAiPathRan(result);
      expectSchemaValid(result.response);
      expect(result.response.operation).toMatchObject(expected);
      expect(decisionOf(result.response)).toEqual(honest);
      expect(checkLogOf()).toMatchObject({ requestId: 'req-reasoning-summary', fields: logged, keysRemoved: 0 });
    });

    test('a service is the catalogue\'s service of the named operation, in the response and the audit row', async () => {
      const result = await run(BOTH_RESOLVED, (operation) => {
        Object.assign(operation, { operation: 'createSpecification', operationClass: 'create', service: 'evil-ms' });
      });

      expectAiPathRan(result);
      expectSchemaValid(result.response);
      expect(result.response.operation).toMatchObject({ operation: 'createSpecification', service: 'id-ms' });
      expect(auditRowOf(result)).toMatchObject({ operation_name: 'createSpecification', operation_service: 'id-ms' });
    });

    test.each(M4_PATHS)('a missing confidence is still refused an override, as a confidence of 0: $name', async (path) => {
      const result = await run(path, (operation) => { delete operation.confidence; });

      const dispatched = await overrideDryRun(result.response);
      expect(dispatched).toMatchObject({ status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    });

    // Issue #327: before, 1.5 and -0.2 were returned as written and dispatchIntent accepted override:true for them on the AI-only
    // and both-failed paths. Read as 0 now, they are refused as 1e999 already was.
    test.each(M4_PATHS.flatMap((path) => [1.5, -0.2].map((confidence) => ({ ...path, confidence }))))(
      'a confidence of $confidence is refused an override, as a confidence of 0: $name', async (path) => {
        const result = await run(path, (operation) => { operation.confidence = path.confidence; });

        const dispatched = await overrideDryRun(result.response);
        expect(dispatched).toMatchObject({ status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
      }
    );
  });

  describe('a malformed operation is never replaced by the deterministic one (negative)', () => {
    // Both paths resolved; the AI names submitExistingDraft, the deterministic path createIntent. Treating the AI's object as
    // absent would hand the result to the deterministic createIntent, dispatch-ready with a token (design D2).
    test.each([
      ['its confidence is missing', ((operation) => { delete operation.confidence; }) as OperationEdit, 'submitExistingDraft'],
      ['its service is unknown', ((operation) => { operation.service = 'evil-ms'; }) as OperationEdit, 'submitExistingDraft'],
      ['its name is not catalogued', ((operation) => { operation.operation = 'updateIntent'; }) as OperationEdit, 'unknown'],
    ])('%s: the result is held, with no token', async (_kind, edit, operationName) => {
      const result = await run(BOTH_RESOLVED, edit);

      expectAiPathRan(result);
      expect(result.response.operation?.operation).toBe(operationName);
      expect(result.response.dispatch?.ready).toBe(false);
      expect(result.response.dispatch?.confirmationToken).toBeUndefined();
      expect(decisionOf(result.response).warnings).toContain('OPERATION_DIVERGENCE');
    });
  });

  describe('an operation name or class that is AI text reaches no sink (negative)', () => {
    const rows: Array<[string, OperationEdit, string, Record<string, unknown>]> = [
      ['a 5,000-character operation', (operation) => { operation.operation = LONG_TEXT; }, 'updateIntent', { operation: 'unknown' }],
      ['a credential-shaped operation', (operation) => { operation.operation = CREDENTIAL; }, 'updateIntent', { operation: 'unknown' }],
      ['an operation the catalogue does not hold', (operation) => { operation.operation = 'updateIntent'; }, 'updateIntent', { operation: 'unknown' }],
      ['a 5,000-character operationClass', (operation) => { operation.operationClass = LONG_TEXT; }, 'OBJCANARY', { operationClass: 'unknown' }],
      ['a credential-shaped operationClass', (operation) => { operation.operationClass = CREDENTIAL; }, 'OBJCRED', { operationClass: 'unknown' }],
    ];
    const cases = M4_PATHS.flatMap((path) => rows.map(([kind, edit, marker, expected]) => ({ kind, edit, marker, expected, path })));

    test.each(cases)('$kind is replaced by unknown in the response, the audit row and the logs: $path.name', async ({ edit, marker, expected, path }) => {
      const result = await run(path, edit);

      expectAiPathRan(result);
      expectSchemaValid(result.response);
      expect(result.response.operation).toMatchObject(expected);
      expectInNoSink(result, [...CANARIES, marker]);
      expect(auditRowOf(result)).toMatchObject(
        'operation' in expected ? { operation_name: 'unknown' } : { operation_class: 'unknown' }
      );
      expect(callsOf(silentLogger.info).find((args) => args[0] === 'Operation classified')?.[1]).toMatchObject(expected);
      expect(result.response.dispatch?.ready).toBe(false);
      expect(result.response.dispatch?.confirmationToken).toBeUndefined();
    });
  });

  describe('reason is an identifier: kept as written or removed (negative)', () => {
    const rows: Array<[string, unknown, string]> = [
      ['a number', 42, 'number'],
      ['5,000 characters', LONG_TEXT, 'string'],
      ['credential-shaped', CREDENTIAL, 'string'],
      ['"defined" with whitespace around it', ' defined ', 'string'],
    ];
    const cases = M4_PATHS.flatMap((path) => rows.map(([kind, value, receivedType]) => ({ kind, value, receivedType, path })));

    test.each(cases)('$kind is removed: $path.name', async ({ value, receivedType, path }) => {
      const result = await run(path, (operation) => { operation.reason = value; });

      expectAiPathRan(result);
      expectSchemaValid(result.response);
      expect(result.response.operation).not.toHaveProperty('reason');
      expectInNoSink(result, CANARIES);
      expect(checkLogOf()).toMatchObject({ fields: { reason: { outcome: 'removed', receivedType } } });
    });
  });

  describe('confidenceReason is bounded like AI text (negative)', () => {
    test.each(M4_PATHS)('a 5,000-character one is cut to 500 characters: $name', async (path) => {
      const result = await run(path, (operation) => { operation.confidenceReason = LONG_TEXT; });

      expectAiPathRan(result);
      const shown = result.response.operation?.confidenceReason ?? '';
      expect(shown).toHaveLength(500);
      expect(shown.startsWith('OBJCANARY-zzz')).toBe(true);
      expect(shown.endsWith(TRUNCATED)).toBe(true);
      expect(result.logged).not.toContain('OBJCANARY');
      expect(checkLogOf()).toMatchObject({ fields: { confidenceReason: { outcome: 'bounded', receivedType: 'string' } } });
    });

    test.each(M4_PATHS)('a credential-shaped one is masked: $name', async (path) => {
      const result = await run(path, (operation) => { operation.confidenceReason = CREDENTIAL; });

      expectAiPathRan(result);
      expect(result.response.operation?.confidenceReason).toContain('***');
      expectInNoSink(result, CANARIES);
    });

    test.each([
      ['a number', 42],
      ['an object', { text: CREDENTIAL }],
      ['blank', '   '],
    ])('%s is removed and the response satisfies the output schema', async (_kind, value) => {
      const result = await run(BOTH_RESOLVED, (operation) => { operation.confidenceReason = value; });

      expectAiPathRan(result);
      expectSchemaValid(result.response);
      expect(result.response.operation).not.toHaveProperty('confidenceReason');
      expectInNoSink(result, CANARIES);
    });
  });

  describe('a target id is validated before it can reach a request path (negative)', () => {
    const malformedTargets: Array<[string, unknown]> = [
      ['a path-shaped intentId', { intentId: '../../admin/x?y=1' }],
      ['a 5,000-character draftId', { draftId: LONG_TEXT }],
      ['a credential-shaped specId', { specId: CREDENTIAL }],
      ['a credential-shaped id', { id: CREDENTIAL }],
      ['a numeric intentId', { intentId: 1234 }],
      ['a string target', 'int-1234'],
    ];
    const cases = M4_PATHS.flatMap((path) => malformedTargets.map(([kind, target]) => ({ kind, target, path })));

    test.each(cases)('$kind is removed, and a dry-run dispatch builds no path from it: $path.name', async ({ target, path }) => {
      const result = await run(path, (operation) => { operation.target = target; });

      expectAiPathRan(result);
      expectSchemaValid(result.response);
      expect(result.response.operation).not.toHaveProperty('target');
      expectInNoSink(result, [...CANARIES, '../../admin']);
      const dispatched = await dryRunDispatch(result.response);
      expect(JSON.stringify(dispatched)).not.toMatch(/admin|OBJCANARY|OBJCRED/);
      expect(dispatched.request?.path ?? '').not.toContain('1234');
    });

    test('an extra key in the target is removed and the well-shaped id kept', async () => {
      const result = await run(BOTH_RESOLVED, (operation) => { operation.target = { draftId: 'draft-77', note: CREDENTIAL }; });

      expectAiPathRan(result);
      expect(result.response.operation?.target).toEqual({ draftId: 'draft-77' });
      expectInNoSink(result, CANARIES);
      expect(checkLogOf()).toMatchObject({ fields: { target: { outcome: 'trimmed', receivedType: 'object' } }, keysRemoved: 1 });
    });

    test('a removed draft id leads to a renegotiation for the id, not to a request', async () => {
      const result = await run(BOTH_RESOLVED, (operation) => { operation.target = { draftId: '../draft-77' }; });

      expectAiPathRan(result);
      expect(result.response).toMatchObject({ renegotiationNeeded: true, renegotiationReason: 'TARGET_DRAFT_REQUIRED', dispatch: { ready: false } });
      const dispatched = await dryRunDispatch(result.response);
      expect(dispatched).toMatchObject({ status: 'needs_renegotiation', error: { code: 'MISSING_TARGET_ID' } });
      // Issue #237 Phase 2: the verdict signed TARGET_ID_REQUIRED, a hold no override lifts, so an override stops before that.
      const overridden = await overrideDryRun(result.response);
      expect(overridden).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
      expect(overridden.error?.message).toContain('TARGET_ID_REQUIRED');
      expect(overridden.request).toBeUndefined();
    });
  });

  describe('any other key on the operation object is removed (negative)', () => {
    test.each(M4_PATHS)('an extra key reaches no sink: $name', async (path) => {
      const result = await run(path, (operation) => { operation.note = CREDENTIAL; });

      expectAiPathRan(result);
      expect(result.response.operation).not.toHaveProperty('note');
      expectInNoSink(result, CANARIES);
      expect(checkLogOf()).toMatchObject({ fields: {}, keysRemoved: 1 });
    });
  });

  describe('the incomplete-operation warning carries types, never values (negative)', () => {
    test.each(M4_PATHS)('a credential in an incomplete operation object is not logged: $name', async (path) => {
      const result = await run(path, (operation) => {
        delete operation.inScope;
        operation.reason = CREDENTIAL;
      });

      expectInNoSink(result, CANARIES);
      const warning = callsOf(silentLogger.warn).find((args) => args[0] === INCOMPLETE_LOG);
      expect(warning?.[1]).toEqual({
        requestId: 'req-reasoning-summary',
        receivedTypes: { object: 'object', operation: 'string', operationClass: 'string', inScope: 'undefined' },
      });
    });
  });

  describe('what is not changed (positive)', () => {
    test.each(M4_PATHS)('the prompt\'s own shape comes back as written, with no check log line: $name', async (path) => {
      // prompts/intent-resolution.md, "Step 2.5": the example operation object, with `reason: null` as its field list allows.
      const edit: OperationEdit = (operation) => Object.assign(operation, { reason: null, candidates: null, target: { draftId: 'optional-explicit-id' } });
      const result = await run(path, edit);

      expectAiPathRan(result);
      expectSchemaValid(result.response);
      // The response drops `null` values (wrapMcpResponse), so the two null fields are not in it.
      const shown = { ...(answerWith(path, edit).operation as Record<string, unknown>) };
      delete shown.reason;
      delete shown.candidates;
      expect(result.response.operation).toEqual(shown);
      expect(checkLogOf()).toBeUndefined();
    });

    test.each([
      ['an intent id', { intentId: 'int-4821' }],
      ['a draft id', { draftId: 'int-draft-001' }],
      ['a spec id', { specId: 'ispec-hss-001' }],
      ['a UUID', { intentId: '958c5c98-1f83-4b53-ac83-7244fa9e4800' }],
    ])('%s is returned unchanged and is the request path\'s id in a dry-run dispatch', async (_kind, target) => {
      const result = await run(BOTH_RESOLVED, (operation) => { operation.target = target; });

      expectAiPathRan(result);
      expect(result.response.operation?.target).toEqual(target);
      expect(checkLogOf()).toBeUndefined();
      const dispatched = await dryRunDispatch(result.response);
      expect(dispatched.request?.path).toBe(`/intentManagement/v5/intent/${Object.values(target)[0]}`);
    });

    test('an answer that agrees with the deterministic one is still dispatch-ready with a token', async () => {
      const result = await runCapturing(CANDIDATE_INTENT, nlpMsAnswering(aiResolved()), {});

      expectAiPathRan(result);
      expect(result.response.dispatch?.ready).toBe(true);
      expect(result.response.dispatch?.confirmationToken).toBeTruthy();
      expect(checkLogOf()).toBeUndefined();
    });

    test('the harness operation object, honest on every path, is returned as written', async () => {
      for (const path of M4_PATHS) {
        vi.clearAllMocks();
        const result = await run(path, () => {});
        const expected = aiOperation(path === BOTH_RESOLVED ? 'submitExistingDraft' : 'createIntent', undefined);
        delete expected.candidates;
        expect(result.response.operation, path.name).toEqual(expected);
        expect(checkLogOf(), path.name).toBeUndefined();
      }
    });
  });
});
