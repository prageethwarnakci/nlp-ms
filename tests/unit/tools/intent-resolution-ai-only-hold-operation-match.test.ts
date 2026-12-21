/**
 * AI-ONLY HOLD, OPERATION MATCH. This file protects one invariant:
 *
 *   a result that only the AI path resolved is exempt from the AI-only hold (AI_ONLY_UNCORROBORATED) only
 *   when the deterministic path's own classification of the request genuinely agrees with it: both
 *   operations are in the operation catalogue with a read or destructive class, the two operation NAMES
 *   are equal, and every target id the AI carries is one the deterministic classification extracted.
 *   Every class is the catalogue's class of the named operation; a class label the catalogue does not
 *   confirm is never trusted for the exemption.
 *
 * OpenSpec: change ai-only-hold-requires-matching-operation, spec `ai-fuzzy-match-confidence-gate`,
 * requirement "A write resolved by the AI path alone stays dispatch-gated" (modified). The design's D1
 * (the rule), D2 (labels), D3 (ids) and D6 (test strategy) are the contract. It builds on
 * `harden-ai-only-dispatch-gate` (the hold) and `fail-closed-dispatch-gate-on-unresolved-result` (the
 * final gate); the tripwire for the hold itself stays in intent-resolution-ai-only-dispatch-gate.test.ts.
 *
 * Why it matters: before this change the exemption treated a read classification and a destructive
 * classification as the same thing and read the result's own class label. When the deterministic path
 * classified a text as a read and failed (a read with no id), an AI answer of `resolved: true` carrying a
 * delete operation, an honest `destructive` label and an id the user never typed was exempt, passed the
 * target-id gate (which only checks that an id is present) and came back `dispatch.ready: true` with a
 * signed confirmation token. The same held for a create operation the AI labelled `destructive`.
 *
 * REACHABILITY (the reason several rows below are hand-built, merge level only): the deterministic path
 * returns `resolved: true` for every destructive classification and for a read that carries an id or is a
 * list, so the only deterministic read/destructive result that FAILS is a read with no id (operation
 * `getIntent`). A failing destructive classification, and a failing read carrying an id, cannot be
 * produced through the handler; they are built by hand to pin the rule for the day they can.
 *
 * IF A TEST IN THIS FILE STARTS FAILING, do not just edit the assertion: either an AI-only read or
 * destructive answer can again corroborate itself with a different operation or an id nothing
 * corroborates (the "held" rows), or the hold has widened onto a result it must not touch (the "exempt"
 * rows and the controls).
 *
 * Layers: handler level (handleResolveIntentTool, stubbed AI, mock KB, real regex path, harness shared with
 * the other gate tests), dispatch level (handleDispatchIntentTool, fetch stubbed) and merge level
 * (mergeAIandRegexResults, hand-built results).
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { mergeAIandRegexResults, evaluateDispatchGate, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import { buildConfirmationBody } from '../../../src/tools/operation-dispatcher.js';
import { signConfirmation } from '../../../src/tools/confirmation-tokens.js';
import { aiResolved, installKb, nlpMsAnswering, nlpMsRejecting, resolve, silentLogger } from './helpers/reasoning-summary-harness.js';
import { verdictDecision } from './helpers/dispatch-decision.js';

const HOLD = 'AI_ONLY_UNCORROBORATED';
/**
 * The hold a contradicted operation adds when the merge reported none (OpenSpec change close-contradicted-reading-gaps, issue
 * #378, design D1): an OPERATION_DIVERGENCE that refuses override. It replaced issue #347's non-gating advisory, and it does not
 * need a reasoning block, so an AI read or destructive operation the classifier contradicts carries it too.
 */
const CONTRADICTED_OPERATION_HOLD = ['OPERATION_DIVERGENCE'] as const;
const HOLD_LOG_MESSAGE = 'AI-only write gated by provenance backstop';
// The harness stamps this request id on every resolve call.
const REQUEST_ID = 'req-reasoning-summary';
// An id the user never typed in any request text below.
const MADE_UP_ID = 'int-made-up-4242';
const TYPED_ID = 'int-777';

type Operation = NonNullable<IntentResolutionResult['operation']>;

/** A minimal fetch Response for the stubbed IC-MS: the ETag read answers with a version, every other call is a plain 200. */
function stubResponse(status: number, etag?: string) {
  return {
    status,
    headers: {
      get(name: string) {
        const key = name.toLowerCase();
        if (key === 'content-type') return 'application/json';
        if (key === 'etag') return etag ?? null;
        return null;
      },
    },
    json: async () => ({ ok: true }),
    text: async () => '{"ok":true}',
  };
}

const reasonsOf = (result: { warnings?: Array<{ reason: string }> }): string[] => (result.warnings ?? []).map((w) => w.reason);
const holdLogCalls = () => vi.mocked(silentLogger.info).mock.calls.filter(([message]) => message === HOLD_LOG_MESSAGE);

function expectWithheld(body: { dispatch?: { ready?: boolean; confirmationToken?: string; confirmationBody?: unknown } }) {
  expect(body.dispatch?.ready).toBe(false);
  expect(body.dispatch?.confirmationToken).toBeUndefined();
  expect(body.dispatch?.confirmationBody).toBeUndefined();
}

/** dispatchIntent's refusal of override:true for the AI-only hold (issue #237 Phase 2): named in the message, and no token. */
function expectOverrideRefused(result: { status: string; reason?: string; confirmationToken?: string; error?: { code?: string; message?: string } }) {
  expect(result).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
  expect(result.error?.message).toContain(HOLD);
  expect(result.confirmationToken).toBeUndefined();
}

// ── Operation objects, as the classifier / the AI write them ────────────────

const baseOperation = { service: 'ic-ms', inScope: true, confidence: 1.0, reason: 'defined' };
const DELETE_WITH_MADE_UP_ID = { ...baseOperation, operation: 'deleteIntent', operationClass: 'destructive', target: { intentId: MADE_UP_ID } };
const GET_WITH_MADE_UP_ID = { ...baseOperation, operation: 'getIntent', operationClass: 'read', target: { intentId: MADE_UP_ID } };
const GET_WITHOUT_ID = { ...baseOperation, operation: 'getIntent', operationClass: 'read' };
const LIST_WITHOUT_ID = { ...baseOperation, operation: 'listIntents', operationClass: 'read' };
const CREATE_LABELLED_DESTRUCTIVE = { ...baseOperation, operation: 'createIntent', operationClass: 'destructive' };
const CREATE_LABELLED_READ = { ...baseOperation, operation: 'createIntent', operationClass: 'read' };

// Request texts that the deterministic classifier labels a READ with no id (getIntent) and on which the
// deterministic path then FAILS against the harness knowledge base: nothing in them resolves a service or a
// location (real classifier output, see tests/unit/tools/operation-classifier.test.ts for the classifier).
const READ_TEXTS = ['show me the status of the old gateway', 'what is the weather in London today'];

// ═══════════════════════════════════════════════════════════════════════════
// Handler level: the shapes the old exemption let through are now held
// ═══════════════════════════════════════════════════════════════════════════

describe('AI-only hold operation match - handler level: an AI answer that the read classification cannot corroborate is held', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installKb();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  // The third element is the AI's constraints override. A createIntent with a wrong read/destructive label carries an EMPTY
  // location: since issue #304 the location-grounding warning reads the catalogue class (create), so with a location the
  // label no longer skips it and LOCATION_NOT_GROUNDED holds the answer as it holds the honest createIntent (pinned just
  // below). An empty location is the AI-controlled input that still turns that warning off, so the hold is what decides.
  const EMPTY_LOCATION = { constraints: { ...(aiResolved().constraints as object), locationId: '' } };
  // The fourth element is what issue #378 (OpenSpec close-contradicted-reading-gaps, design D1) adds: an AI operation other than
  // the deterministic getIntent is a contradicted operation that no OPERATION_DIVERGENCE reports on the AI-only path, so the
  // handler adds one that refuses override, whatever the operation's class (no reasoning block is needed). Only the getIntent
  // answer, the classifier's own operation, gets none.
  const HELD_ANSWERS: Array<[string, Operation | object, Record<string, unknown>, readonly string[]]> = [
    ['a deleteIntent with an honest destructive label and an id the user never typed (the reported shape)', DELETE_WITH_MADE_UP_ID, {}, CONTRADICTED_OPERATION_HOLD],
    ['a createIntent the AI labelled destructive, with an empty location', CREATE_LABELLED_DESTRUCTIVE, EMPTY_LOCATION, CONTRADICTED_OPERATION_HOLD],
    ['a createIntent the AI labelled read, with an empty location', CREATE_LABELLED_READ, EMPTY_LOCATION, CONTRADICTED_OPERATION_HOLD],
    ['a getIntent (the same operation) carrying an id the user never typed', GET_WITH_MADE_UP_ID, {}, []],
    ['a listIntents (a different read operation, the documented consequence of requiring equal names)', LIST_WITHOUT_ID, {}, CONTRADICTED_OPERATION_HOLD],
  ];

  describe.each(READ_TEXTS)('deterministic classification: a read with no id that fails (%s)', (text) => {
    test.each(HELD_ANSWERS)('AI-only resolved %s: carries AI_ONLY_UNCORROBORATED, dispatch.ready false, no token, no confirmation body', async (_label, operation, extra, operationHold) => {
      const body = await resolve(text, nlpMsAnswering(aiResolved({ operation, ...extra })));

      // Precondition: the AI path resolved alone (the deterministic path failed) and kept its operation.
      expect(body.resolved).toBe(true);
      expect(reasonsOf(body)).toEqual(['DETERMINISTIC_PATH_FAILED', HOLD, ...operationHold]);
      expect(body.operation?.operation).toBe((operation as { operation: string }).operation);
      expectWithheld(body);
    });

    test.each([
      ['destructive', CREATE_LABELLED_DESTRUCTIVE],
      ['read', CREATE_LABELLED_READ],
    ])('AI-only resolved a createIntent the AI labelled %s, with a location: held by LOCATION_NOT_GROUNDED, as the honest createIntent is (issue #304), and by the contradicted operation, which refuses override (issue #378)', async (_label, operation) => {
      const honest = await resolve(text, nlpMsAnswering(aiResolved({ operation: { ...operation, operationClass: 'create' } })));
      const body = await resolve(text, nlpMsAnswering(aiResolved({ operation })));

      expect(reasonsOf(body)).toEqual(['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED', ...CONTRADICTED_OPERATION_HOLD]);
      expect(reasonsOf(body)).toEqual(reasonsOf(honest));
      expectWithheld(body);
      expect(verdictDecision(body.dispatch?.verdict)).toMatchObject({ noOverride: expect.arrayContaining(['OPERATION_DIVERGENCE']) });
    });
  });

  test('the warning keeps the unchanged shape and message, and the decision is logged once with the catalogue classes and no query or AI text', async () => {
    const text = READ_TEXTS[0];
    const label = 'ai-supplied-class-label';
    // An empty location keeps LOCATION_NOT_GROUNDED off (the label is neither read nor destructive), so the hold decides.
    const constraints = { ...(aiResolved().constraints as object), locationId: '' };
    const body = await resolve(text, nlpMsAnswering(aiResolved({ constraints, operation: { ...CREATE_LABELLED_DESTRUCTIVE, operationClass: label } })));

    const warning = (body.warnings ?? []).find((w) => w.reason === HOLD);
    expect(warning).toMatchObject({ code: 'VALIDATION_WARNING', httpStatus: 200 });
    expect(warning?.message).toBe(
      // Issue #237 Phase 1: the hold no longer tells the caller to use override:true (the re-send form).
      'This write was resolved by the AI path alone; the deterministic path failed (LOCATION_NOT_PROVIDED) and nothing corroborates the result. Dispatch is withheld. Re-send the request with an explicit operation and, for an existing resource, its id.',
    );
    expect(warning?.message).not.toContain('override');
    const calls = holdLogCalls();
    expect(calls).toHaveLength(1);
    const [, fields] = calls[0];
    // The classes are the catalogue's (createIntent: create, getIntent: read), never the label the AI wrote.
    expect(fields).toEqual({
      requestId: REQUEST_ID,
      deterministicReason: 'LOCATION_NOT_PROVIDED',
      resultOperationClass: 'create',
      deterministicOperationClass: 'read',
    });
    const serialised = JSON.stringify(calls[0]);
    for (const fragment of [label, 'gateway', MADE_UP_ID, 'test-secret-123']) expect(serialised).not.toContain(fragment);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Dispatch level: the held result is refused, and nothing is sent
// ═══════════════════════════════════════════════════════════════════════════

describe('AI-only hold operation match - dispatch level (handleDispatchIntentTool, fetch stubbed)', () => {
  const fetchMock = vi.fn();
  // The environment the dispatch layer reads; stubbed and restored per test (the resolve harness sets the token secret itself).
  const DISPATCH_ENV: Record<string, string> = { IC_MS_BASE_URL: 'http://ic-ms:3000', IC_MS_BEARER_TOKEN: 'test-bearer-token' };

  beforeEach(() => {
    vi.clearAllMocks();
    installKb();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    for (const [name, value] of Object.entries(DISPATCH_ENV)) vi.stubEnv(name, value);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  test('the reported shape (a deleteIntent with an id the user never typed): a plain dispatch is refused as not ready, override:true is refused as not overridable, and no request is sent', async () => {
    const body = await resolve(READ_TEXTS[0], nlpMsAnswering(aiResolved({ operation: DELETE_WITH_MADE_UP_ID })));
    // Precondition: the result being dispatched really is the held one.
    expect(reasonsOf(body)).toContain(HOLD);
    expectWithheld(body);

    for (const confirmationToken of [undefined, 'a-token-the-caller-made-up']) {
      const refused = await handleDispatchIntentTool(null, silentLogger, { resolveResult: body, confirmationToken, dryRun: false });
      expect(refused.status).toBe('error');
      expect(refused.error?.code).toBe('DISPATCH_NOT_READY');
    }
    expect(fetchMock).not.toHaveBeenCalled();

    // Issue #237 Phase 2: the hold's text does not offer override:true, and dispatchIntent no longer accepts one for it.
    expectOverrideRefused(await handleDispatchIntentTool(null, silentLogger, { resolveResult: body, override: true }));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // Issue #237 Phase 2 (this test documented the gap before it). The override used to return a confirmation request with a
  // token signed over the posted body, and the second call sent the ETag GET and then the DELETE for the id the user never
  // typed. Now the signed verdict names AI_ONLY_UNCORROBORATED as a hold no override lifts: the first call returns no token,
  // and even a token the service signed over this exact body does not get the second call past the override check.
  test('an AI_ONLY_UNCORROBORATED hold dispatched with override:true is refused with no token, and a token signed over its body does not complete the handshake: nothing is sent', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => (init?.method === 'GET' ? stubResponse(200, 'W/"v1"') : stubResponse(200)));
    const body = await resolve(READ_TEXTS[0], nlpMsAnswering(aiResolved({ operation: DELETE_WITH_MADE_UP_ID })));
    // Precondition: the result being dispatched really is the held one.
    expect(reasonsOf(body)).toContain(HOLD);
    expectWithheld(body);

    const first = await handleDispatchIntentTool(null, silentLogger, { resolveResult: body, override: true });
    expectOverrideRefused(first);

    const signedOverBody = signConfirmation(buildConfirmationBody(body.operation!, body.requestBody), 'test-secret-123');
    const second = await handleDispatchIntentTool(null, silentLogger, { resolveResult: body, override: true, confirmationToken: signedOverBody });

    expectOverrideRefused(second);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Handler level: legitimate flows are unchanged (negative controls)
// ═══════════════════════════════════════════════════════════════════════════

describe('AI-only hold operation match - negative controls through the handler: legitimate flows are unchanged', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installKb();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  test('AI-only read, the same operation as the deterministic classification and no id on either side: still exempt (only DETERMINISTIC_PATH_FAILED); the target-id gate, not the hold, keeps it from dispatching', async () => {
    const body = await resolve(READ_TEXTS[0], nlpMsAnswering(aiResolved({ operation: GET_WITHOUT_ID })));

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).toEqual(['DETERMINISTIC_PATH_FAILED']);
    expect(holdLogCalls()).toHaveLength(0);
    expect(body.renegotiationReason).toBe('TARGET_ID_REQUIRED');
    expectWithheld(body);
  });

  test('the honest AI-only create is held by LOCATION_NOT_GROUNDED exactly as before, with no AI_ONLY_UNCORROBORATED and no hold log line', async () => {
    // No location in the text, so the deterministic path fails with LOCATION_NOT_PROVIDED.
    const body = await resolve('create surgical slice', nlpMsAnswering(aiResolved()));

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).toEqual(['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED']);
    expectWithheld(body);
    expect(holdLogCalls()).toHaveLength(0);
  });

  test('both paths resolve a delete with the id the user typed: dispatch-ready with a signed token, no hold, no DETERMINISTIC_PATH_FAILED', async () => {
    const operation = { ...DELETE_WITH_MADE_UP_ID, target: { intentId: TYPED_ID } };
    const body = await resolve(`delete intent ${TYPED_ID}`, nlpMsAnswering({ resolved: true, operation }));

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).toEqual([]);
    expect(body.dispatch?.ready).toBe(true);
    expect(body.dispatch?.confirmationBody).toMatchObject({ method: 'DELETE', operation: 'deleteIntent' });
    expect(typeof body.dispatch?.confirmationToken).toBe('string');
    expect(holdLogCalls()).toHaveLength(0);
  });

  test('both paths resolve a get with the id the user typed: dispatch-ready with no token and no hold', async () => {
    const operation = { ...GET_WITH_MADE_UP_ID, target: { intentId: TYPED_ID } };
    const body = await resolve(`get intent ${TYPED_ID}`, nlpMsAnswering({ resolved: true, operation }));

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).toEqual([]);
    expect(body.dispatch?.ready).toBe(true);
    expect(body.dispatch?.confirmationToken).toBeUndefined();
    expect(holdLogCalls()).toHaveLength(0);
  });

  test('both paths resolve and the AI names a different operation than the deterministic delete (the reverse direction): already held by OPERATION_DIVERGENCE, not by the hold, which never sees it', async () => {
    // The deterministic path resolves every destructive classification, so the AI's answer is never AI-only here.
    const body = await resolve(`delete intent ${TYPED_ID}`, nlpMsAnswering({ resolved: true, operation: GET_WITH_MADE_UP_ID }));

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).toContain('OPERATION_DIVERGENCE');
    expect(reasonsOf(body)).not.toContain(HOLD);
    expectWithheld(body);
    expect(holdLogCalls()).toHaveLength(0);
  });

  test('the deterministic result alone (the AI answer is unusable): a regex-only delete with an id is dispatch-ready with a token and carries no hold', async () => {
    const body = await resolve(`delete intent ${TYPED_ID}`, nlpMsRejecting());

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).toEqual(['AI_PATH_FAILED']);
    expect(body.dispatch?.ready).toBe(true);
    expect(typeof body.dispatch?.confirmationToken).toBe('string');
    expect(holdLogCalls()).toHaveLength(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Merge level: the rule, term by term
// ═══════════════════════════════════════════════════════════════════════════

const IDS = { A: 'int-aaa-1', B: 'int-bbb-2' };

function operationOf(operation: string, operationClass: string, target?: Record<string, unknown>): Operation {
  return { service: 'ic-ms', operation, operationClass, inScope: true, confidence: 1.0, reason: 'defined', ...(target ? { target } : {}) } as unknown as Operation;
}

// A resolved AI-only answer for a read or destructive operation: no `constraints`, so the location grounding
// warning cannot fire and the hold alone decides (the shape the real AI sends for these operations).
const aiOnly = (operation: Operation | undefined): IntentResolutionResult => ({ resolved: true, confidence: 1.0, ...(operation ? { operation } : {}) });

// A deterministic failure that carries the classification of the request, as every real one does.
const deterministicFailure = (operation: Operation): IntentResolutionResult => ({
  resolved: false,
  refinementNeeded: true,
  operation,
  errors: [{ code: 'VALIDATION_FAILED', reason: 'LOCATION_NOT_PROVIDED', message: 'x', httpStatus: 422 }],
});

interface Row {
  label: string;
  ai: Operation;
  det: Operation;
}

const HELD_ROWS: Row[] = [
  // Rule 1: the operation names must be equal, and a read never corroborates a destructive operation.
  { label: 'read result, destructive deterministic classification (hand-built: the real path always resolves a destructive one)', ai: operationOf('getIntent', 'read'), det: operationOf('deleteIntent', 'destructive') },
  { label: 'destructive result, read deterministic classification, no id', ai: operationOf('deleteIntent', 'destructive'), det: operationOf('getIntent', 'read') },
  { label: 'destructive result with an id, read deterministic classification with none (the reported shape)', ai: operationOf('deleteIntent', 'destructive', { intentId: IDS.A }), det: operationOf('getIntent', 'read') },
  { label: 'a createIntent the AI labelled destructive, read deterministic classification', ai: operationOf('createIntent', 'destructive'), det: operationOf('getIntent', 'read') },
  { label: 'a createIntent the AI labelled read, read deterministic classification', ai: operationOf('createIntent', 'read'), det: operationOf('getIntent', 'read') },
  { label: 'a deleteIntent the AI labelled read, read deterministic classification', ai: operationOf('deleteIntent', 'read', { intentId: IDS.A }), det: operationOf('getIntent', 'read') },
  { label: 'two different read operations (getIntent versus listIntents)', ai: operationOf('listIntents', 'read'), det: operationOf('getIntent', 'read') },
  // Rule 2: a target id the AI carries must be one the deterministic classification extracted.
  { label: 'same read operation, the AI id differs from the extracted id', ai: operationOf('getIntent', 'read', { intentId: IDS.B }), det: operationOf('getIntent', 'read', { intentId: IDS.A }) },
  { label: 'same destructive operation, the AI id differs from the extracted id', ai: operationOf('deleteIntent', 'destructive', { intentId: IDS.B }), det: operationOf('deleteIntent', 'destructive', { intentId: IDS.A }) },
  { label: 'same read operation, an AI id and none extracted', ai: operationOf('getIntent', 'read', { intentId: IDS.A }), det: operationOf('getIntent', 'read') },
  { label: 'same destructive operation, an AI id and none extracted', ai: operationOf('deleteIntent', 'destructive', { intentId: IDS.A }), det: operationOf('deleteIntent', 'destructive') },
  { label: 'same destructive operation, an AI draftId and none extracted', ai: operationOf('deleteIntent', 'destructive', { draftId: IDS.A }), det: operationOf('deleteIntent', 'destructive') },
  { label: 'same read operation, an AI specId and none extracted', ai: operationOf('getIntent', 'read', { specId: IDS.A }), det: operationOf('getIntent', 'read') },
  { label: 'same read operation, the AI id is under a different field than the extracted one', ai: operationOf('getIntent', 'read', { draftId: IDS.A }), det: operationOf('getIntent', 'read', { intentId: IDS.A }) },
  { label: "same read operation, an AI id under `id` (the key the dispatch layer reads first) and none extracted", ai: operationOf('getIntent', 'read', { id: IDS.A }), det: operationOf('getIntent', 'read') },
  { label: "same destructive operation, an AI `id` beside the extracted intentId (the dispatch layer prefers `id`)", ai: operationOf('deleteIntent', 'destructive', { id: IDS.B, intentId: IDS.A }), det: operationOf('deleteIntent', 'destructive', { intentId: IDS.A }) },
  { label: 'same read operation, an AI id that is not a string (4242) and none extracted', ai: operationOf('getIntent', 'read', { intentId: 4242 }), det: operationOf('getIntent', 'read') },
  // Classes come from the catalogue: a class label the catalogue does not confirm is never trusted.
  { label: 'same name, the result label disagrees with the catalogue (getIntent labelled create)', ai: operationOf('getIntent', 'create'), det: operationOf('getIntent', 'read') },
  { label: 'same name, the result label disagrees with the catalogue (deleteIntent labelled read)', ai: operationOf('deleteIntent', 'read', { intentId: IDS.A }), det: operationOf('deleteIntent', 'destructive', { intentId: IDS.A }) },
  { label: 'same name, the deterministic label disagrees with the catalogue (hand-built)', ai: operationOf('getIntent', 'read'), det: operationOf('getIntent', 'create') },
  { label: 'an operation the catalogue does not contain, labelled destructive on both sides', ai: operationOf('dropEverything', 'destructive'), det: operationOf('dropEverything', 'destructive') },
  { label: 'an operation the catalogue does not contain, labelled read on both sides', ai: operationOf('dropEverything', 'read'), det: operationOf('dropEverything', 'read') },
  { label: "the 'unknown' sentinel labelled read on both sides", ai: operationOf('unknown', 'read'), det: operationOf('unknown', 'read') },
  // Classes that are neither read nor destructive were never exempt (unchanged).
  { label: 'a create on both sides', ai: operationOf('createIntent', 'create'), det: operationOf('createIntent', 'create') },
  { label: 'a conditional on both sides', ai: operationOf('submitExistingDraft', 'conditional', { draftId: IDS.A }), det: operationOf('submitExistingDraft', 'conditional', { draftId: IDS.A }) },
];

const EXEMPT_ROWS: Row[] = [
  { label: 'the same read operation, no id on either side', ai: operationOf('getIntent', 'read'), det: operationOf('getIntent', 'read') },
  { label: 'the same read operation, the same id on both sides', ai: operationOf('getIntent', 'read', { intentId: IDS.A }), det: operationOf('getIntent', 'read', { intentId: IDS.A }) },
  { label: 'the same destructive operation, the same id on both sides', ai: operationOf('deleteIntent', 'destructive', { intentId: IDS.A }), det: operationOf('deleteIntent', 'destructive', { intentId: IDS.A }) },
  { label: 'the same destructive operation, no id on either side', ai: operationOf('deleteIntent', 'destructive'), det: operationOf('deleteIntent', 'destructive') },
  { label: 'the same list operation, no id (a list needs none)', ai: operationOf('listIntents', 'read'), det: operationOf('listIntents', 'read') },
  { label: 'the same read operation, an id extracted and none carried by the AI', ai: operationOf('getIntent', 'read'), det: operationOf('getIntent', 'read', { intentId: IDS.A }) },
  { label: 'the same read operation, the AI writes null for the id fields it does not have', ai: operationOf('getIntent', 'read', { intentId: null, draftId: null, specId: null }), det: operationOf('getIntent', 'read') },
  { label: 'the same read operation, the AI also repeats the extracted draftId and specId', ai: operationOf('getIntent', 'read', { intentId: IDS.A, draftId: IDS.B, specId: IDS.B }), det: operationOf('getIntent', 'read', { intentId: IDS.A, draftId: IDS.B, specId: IDS.B }) },
];

describe('AI-only hold operation match - merge level (mergeAIandRegexResults): results the hold must now catch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test.each(HELD_ROWS)('AI-only result: $label -> exactly [DETERMINISTIC_PATH_FAILED, AI_ONLY_UNCORROBORATED], logged once', ({ ai, det }) => {
    const merged = mergeAIandRegexResults(aiOnly(ai), deterministicFailure(det), silentLogger, 'om-held');

    expect(merged.resolved).toBe(true);
    expect(reasonsOf(merged)).toEqual(['DETERMINISTIC_PATH_FAILED', HOLD]);
    expect(holdLogCalls()).toHaveLength(1);
  });
});

describe('AI-only hold operation match - merge level: the exemption that stays (unchanged behaviour)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test.each(EXEMPT_ROWS)('AI-only result: $label -> exempt, only DETERMINISTIC_PATH_FAILED, no hold log line', ({ ai, det }) => {
    const merged = mergeAIandRegexResults(aiOnly(ai), deterministicFailure(det), silentLogger, 'om-exempt');

    expect(merged.resolved).toBe(true);
    expect(reasonsOf(merged)).toEqual(['DETERMINISTIC_PATH_FAILED']);
    expect(holdLogCalls()).toHaveLength(0);
  });

  test('the AI omitted its operation and the merge took the deterministic one: the same object on both sides, exempt', () => {
    const det = deterministicFailure(operationOf('getIntent', 'read', { intentId: IDS.A }));
    const merged = mergeAIandRegexResults(aiOnly(undefined), det, silentLogger, 'om-omitted');

    expect(merged.operation).toBe(det.operation);
    expect(reasonsOf(merged)).toEqual(['DETERMINISTIC_PATH_FAILED']);
    expect(holdLogCalls()).toHaveLength(0);
  });

  test('a label the catalogue does not confirm is held by the hold and, independently, withheld by the final gate as a class mismatch', () => {
    // The final gate decides the class mismatch before it looks at the warnings, so the two defences do not hide each other.
    const merged = mergeAIandRegexResults(aiOnly(operationOf('getIntent', 'create')), deterministicFailure(operationOf('getIntent', 'read')), silentLogger, 'om-gate');

    expect(evaluateDispatchGate(merged)).toMatchObject({ dispatchable: false, withheld: 'OPERATION_CLASS_MISMATCH' });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Property: the change only ever adds the hold, it never removes it (strictly narrowing)
// ═══════════════════════════════════════════════════════════════════════════

describe('AI-only hold operation match - narrowing property over names, labels and ids', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const NAMES = ['getIntent', 'listIntents', 'deleteIntent', 'createIntent', 'submitExistingDraft', 'unknown', 'dropEverything'];
  const LABELS = ['read', 'destructive', 'create', 'conditional', 'unknown'];
  const TARGETS: Array<Record<string, unknown> | undefined> = [undefined, { intentId: IDS.A }, { intentId: IDS.B }, { draftId: IDS.A }];
  const isReadOrDestructiveLabel = (label: string) => label === 'read' || label === 'destructive';

  test('every (result, deterministic) pair the hold lets through was already let through by the old rule (both class LABELS read or destructive)', () => {
    const counterexamples: string[] = [];
    let held = 0;
    let exempt = 0;
    for (const aiName of NAMES) for (const aiLabel of LABELS) for (const aiTarget of TARGETS)
      for (const detName of NAMES) for (const detLabel of LABELS) for (const detTarget of TARGETS) {
        const merged = mergeAIandRegexResults(
          aiOnly(operationOf(aiName, aiLabel, aiTarget)),
          deterministicFailure(operationOf(detName, detLabel, detTarget)),
          silentLogger,
          'om-property'
        );
        if (reasonsOf(merged).includes(HOLD)) {
          held += 1;
          continue;
        }
        exempt += 1;
        // The old exemption: the result's label and the deterministic label were both read or destructive.
        if (!(isReadOrDestructiveLabel(aiLabel) && isReadOrDestructiveLabel(detLabel))) {
          counterexamples.push(`${aiName}/${aiLabel}/${JSON.stringify(aiTarget)} vs ${detName}/${detLabel}/${JSON.stringify(detTarget)}`);
        }
      }

    expect(counterexamples).toEqual([]);
    // The grid reaches both outcomes, so the property is not vacuous.
    expect(held).toBeGreaterThan(0);
    expect(exempt).toBeGreaterThan(0);
  });
});
