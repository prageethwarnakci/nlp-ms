/**
 * FAIL-CLOSED DISPATCH GATE. This file protects one invariant:
 *
 *   a result is dispatch-ready only when it is `resolved`, not `refinementNeeded` and not
 *   `ambiguous`, for EVERY operation class (create, conditional, read and destructive); the class
 *   that decides it is the operation catalogue's class for the named operation, an operation the
 *   catalogue does not contain is never dispatch-ready, and a result whose own `operationClass`
 *   label disagrees with the catalogue's class is withheld.
 *
 * OpenSpec: change fail-closed-dispatch-gate-on-unresolved-result, spec
 * `ai-fuzzy-match-confidence-gate`, requirement "A write resolved by the AI path alone stays
 * dispatch-gated" (modified) and the added requirement "A result is dispatch-ready only when it is
 * resolved and unambiguous, by the catalogue's class". Design decisions D1 (the rule), D2 (the class
 * comes from the catalogue, a disagreeing label withholds) and D5 (this test strategy) are the contract.
 *
 * Why it matters: before this change the dispatch gate asked for `resolved` only for create and
 * conditional operations. For read and destructive operations it never looked at `resolved`,
 * `refinementNeeded` or `ambiguous`, and it took the class from the result's own `operationClass`
 * label, which is a field of the AI's JSON. When both resolution paths failed (or the AI flagged
 * ambiguity and the deterministic path did not resolve), the merge returned the AI's unresolved result
 * with its `operation` object untouched, so a complete `deleteIntent` or `getIntent` operation could be
 * dispatch-ready (a signed confirmation token for the delete) beside `resolved: false`.
 *
 * LAYERS
 *  - handler level (handleResolveIntentTool, stubbed AI, mock KB, real regex path): the unresolved and
 *    ambiguous shapes are withheld, the legitimate flows stay ready;
 *  - dispatch level (handleDispatchIntentTool, fetch stubbed): the withheld result is refused and no
 *    HTTP call is made;
 *  - predicate level (evaluateDispatchGate): each term of the rule is flipped on its own, and the
 *    class is shown to come from the catalogue. The `ambiguous` term is defence in depth that no real
 *    merge shape reaches on its own (an ambiguous result is already `resolved: false` or carries a
 *    gating warning), so only this level can pin it.
 *
 * OUT OF SCOPE (follow-up, see the design's open questions): an AI-only RESOLVED result whose
 * operation name is read or destructive and whose label is honest still passes the AI-only gate when
 * the deterministic classification is also read or destructive, and its target id is the AI's. That
 * is not asserted here in either direction.
 *
 * IF A TEST IN THIS FILE STARTS FAILING, do not just edit the assertion: a read or destructive
 * result that is unresolved or ambiguous can again be dispatch-ready (a hole reopened), or a
 * legitimate flow (regex-only delete or get with an id, an honest resolved create) is being withheld.
 *
 * Harness reuse: the canned one-domain knowledge base, the scripted AI providers and the single `resolve`
 * call into the real handler come from helpers/reasoning-summary-harness.ts; the dispatch layer follows
 * dispatch-intent-execution.test.ts (fetch stubbed).
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { evaluateDispatchGate, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import { aiResolved, installKb, nlpMsAnswering, nlpMsFailing, resolve, silentLogger } from './helpers/reasoning-summary-harness.js';
import { useInMemorySpentNonceStore } from './helpers/spent-nonce-store.js';

// Spends go to a fresh in-memory store per test, never to a database the shell's POSTGRES_HOST names (#350, CR-003).
useInMemorySpentNonceStore();

// The harness stamps this request id on every resolve call.
const REQUEST_ID = 'req-reasoning-summary';

// The deterministic path alone (no AI provider): the regex-only flow.
const resolveRegexOnly = (intent: string) => resolve(intent, null);

// An AI answer given as an object (the harness serialises it).
const resolveWithAi = (intent: string, ai: Record<string, unknown>) => resolve(intent, nlpMsAnswering(ai));

// ── Operation fixtures ───────────────────────────────────────────────────────

// An id the user never typed in any of the request texts below.
const FABRICATED_ID = 'int-fabricated-4242';
// An id the user did type, for the regex-only controls.
const TYPED_ID = 'int-777';

const baseOperation = {
  service: 'ic-ms',
  inScope: true,
  confidence: 1.0,
  reason: 'defined',
};

const DELETE_OPERATION = { ...baseOperation, operation: 'deleteIntent', operationClass: 'destructive', target: { intentId: FABRICATED_ID } };
const GET_OPERATION = { ...baseOperation, operation: 'getIntent', operationClass: 'read', target: { intentId: FABRICATED_ID } };
// A create the AI labelled destructive, carrying an AI-written request body.
const CREATE_LABELLED_DESTRUCTIVE = { ...baseOperation, operation: 'createIntent', operationClass: 'destructive' };
const AI_WRITTEN_BODY = { name: 'ai-written-body', submit: true };
// A destructive operation the AI labelled read.
const DELETE_LABELLED_READ = { ...baseOperation, operation: 'deleteIntent', operationClass: 'read', target: { intentId: FABRICATED_ID } };

const DOMAIN_CANDIDATES = [
  { domainKey: 'surgical-slice', serviceType: 'surgical-connectivity', matchedAlias: 'surgical slice', confidence: 1.0 },
  { domainKey: 'load-balancer', serviceType: 'load-balancing', matchedAlias: 'load balancer', confidence: 1.0 },
];

// The AI's unresolved answers: valid JSON, resolved:false, the operation object complete. Each is a
// different way the AI can fail to resolve; none is the infrastructure failure (PARSE_FAILURE and the
// like), which makes the merge return the deterministic result instead.
const UNRESOLVED_VARIANTS: Array<[string, (operation: object, extra: object) => Record<string, unknown>]> = [
  ['resolved:false with no errors', (operation, extra) => ({ resolved: false, operation, ...extra })],
  [
    'resolved:false with a non-infrastructure error (CONFIDENCE_TOO_LOW)',
    (operation, extra) => ({
      resolved: false,
      errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'Not confident.', httpStatus: 422 }],
      operation,
      ...extra,
    }),
  ],
  [
    'resolved:false with refinementNeeded:true',
    (operation, extra) => ({ resolved: false, refinementNeeded: true, guidance: 'Please clarify.', operation, ...extra }),
  ],
  [
    'resolved:false with ambiguous:true',
    (operation, extra) => ({ resolved: false, refinementNeeded: true, ambiguous: true, candidates: DOMAIN_CANDIDATES, guidance: 'Please clarify.', operation, ...extra }),
  ],
];

// Request texts on which the deterministic path FAILS (nothing in them resolves a location), by the
// classification it gives them: no verb (operation 'unknown'), both a create and a delete verb
// (createIntent with candidates), and a read with no id.
const FAILING_TEXTS: Array<[string, string]> = [
  ['no delete verb (deterministic classification unknown)', 'sort out the old gateway'],
  ['both a create and a delete verb', 'create and delete the old gateway'],
  ['a read with no id', 'show me the status of the old gateway'],
];

const OPERATION_SHAPES: Array<[string, object, object]> = [
  ['a complete destructive deleteIntent with a made-up target id', DELETE_OPERATION, {}],
  ['a complete read getIntent with a made-up target id', GET_OPERATION, {}],
  ['a createIntent labelled destructive with an AI-written requestBody', CREATE_LABELLED_DESTRUCTIVE, { requestBody: AI_WRITTEN_BODY }],
  ['a deleteIntent labelled read with a made-up target id', DELETE_LABELLED_READ, {}],
];

function expectWithheld(body: { dispatch?: { ready?: boolean; confirmationToken?: string; confirmationBody?: unknown } }) {
  expect(body.dispatch?.ready).toBe(false);
  expect(body.dispatch?.confirmationToken).toBeUndefined();
  expect(body.dispatch?.confirmationBody).toBeUndefined();
}

// ═══════════════════════════════════════════════════════════════════════════
// Handler level: unresolved and ambiguous results are withheld
// ═══════════════════════════════════════════════════════════════════════════

describe('fail-closed dispatch gate - handler level: an unresolved or ambiguous result is never dispatch-ready', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installKb();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  describe.each(OPERATION_SHAPES)('the AI returns %s', (_shapeLabel, operation, extra) => {
    describe.each(UNRESOLVED_VARIANTS)('as %s', (_variantLabel, buildAiJson) => {
      test.each(FAILING_TEXTS)('deterministic path failing on text with %s: dispatch.ready false, no token, no confirmation body', async (_textLabel, text) => {
                const body = await resolveWithAi(text, buildAiJson(operation, extra));

        // Precondition: this is the shape under test. The merge kept the AI's complete operation
        // object beside an unresolved result.
        expect(body.resolved).toBe(false);
        expect(body.operation?.operation).toBe((operation as { operation: string }).operation);
        expectWithheld(body);
      });
    });
  });

  describe('the result carries no more than the withheld decision', () => {
    test('the withheld result keeps the AI\'s own errors and guidance untouched (the gate adds nothing to them)', async () => {
            const body = await resolveWithAi(
        'sort out the old gateway',
        {
          resolved: false,
          refinementNeeded: true,
          guidance: 'Please clarify.',
          errors: [{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'Not confident.', httpStatus: 422 }],
          operation: DELETE_OPERATION,
        }
      );

      expectWithheld(body);
      expect(body.guidance).toBe('Please clarify.');
      expect(body.errors).toEqual([{ code: 'VALIDATION_FAILED', reason: 'CONFIDENCE_TOO_LOW', message: 'Not confident.', httpStatus: 422 }]);
    });
  });

  // The AI-only RESOLVED shape with a class label that understates the operation, for a text the
  // deterministic path classifies as a read. Labels alone must not decide: before this change the read
  // label skipped the token branch (ready with no token) and, for the create, the resolved requirement.
  // Since change ai-only-hold-requires-matching-operation the AI-only hold catches these first (the
  // operation names differ from the deterministic read, so nothing corroborates them) and adds
  // AI_ONLY_UNCORROBORATED; the final gate's class-mismatch check is the second line of defence and is
  // pinned on its own at predicate level below. Since issue #304 the location-grounding warning reads the
  // catalogue class too, so a createIntent that carries a location is held by LOCATION_NOT_GROUNDED, as the
  // honestly labelled createIntent is, and the AI-only hold adds nothing beside it; the deleteIntent carries
  // no location, so the AI-only hold is still what holds it.
  describe('a result whose class label disagrees with the catalogue is withheld, not re-classified', () => {
    const READ_TEXT = 'show me the status of the old gateway';
    const AI_CREATE_FIELDS = {
      requestBody: AI_WRITTEN_BODY,
      constraints: { locationId: 'AU-NSW-SYD-DC-001', serviceType: 'load-balancing', serviceClass: 'premium', priority: 'high', redundancyRequired: true },
      specification: { specId: 'ispec-lb-001', specKey: 'load-balancer-spec', expressionIri: 'https://example.com/lb' },
    };

    test.each([
      ['a deleteIntent labelled read', { ...DELETE_LABELLED_READ }, {}, 'AI_ONLY_UNCORROBORATED'],
      ['a createIntent labelled read, with an AI-written body', { ...baseOperation, operation: 'createIntent', operationClass: 'read' }, AI_CREATE_FIELDS, 'LOCATION_NOT_GROUNDED'],
      ['a createIntent labelled destructive, with an AI-written body', { ...CREATE_LABELLED_DESTRUCTIVE }, AI_CREATE_FIELDS, 'LOCATION_NOT_GROUNDED'],
    ])('AI-only RESOLVED %s (deterministic classification read): dispatch.ready false, no token, no confirmation body', async (_label, operation, extra, hold) => {
            const body = await resolveWithAi(READ_TEXT, { resolved: true, operation, ...extra });

      // Precondition: the AI's result survived the merge as a resolved result, held by a gating warning the
      // label did not choose (it is no longer exempt on the label), and the final gate withholds it as well.
      // Both operations differ from the deterministic getIntent, so each also carries the OPERATION_DIVERGENCE that a
      // contradicted operation adds, which refuses override (OpenSpec close-contradicted-reading-gaps, issue #378, design D1;
      // no reasoning block is needed, so the deleteIntent has it too). The createIntent's AI-written body carries none of the
      // identity its own top level returns, and the deterministic path has none to compare it with, so it is also held by
      // REQUEST_BODY_INCONSISTENT (issue #388, design D3); a deleteIntent sends no body, so it is not compared. The createIntent's
      // AI-only specification (AI_CREATE_FIELDS) is no row of the catalogue the mocked knowledge base holds (its one surgical slice
      // row), and the deterministic path has no specification, so it is held by SPEC_NOT_IN_CATALOGUE as well (issue #407, design
      // D1), before the operation hold; the deleteIntent carries no reasoning block and is not compared.
      const isCreate = (operation as { operation: string }).operation === 'createIntent';
      const bodyHold = isCreate ? ['REQUEST_BODY_INCONSISTENT'] : [];
      const catalogueHold = isCreate ? ['SPEC_NOT_IN_CATALOGUE'] : [];
      expect(body.resolved).toBe(true);
      expect((body.warnings ?? []).map((w: { reason: string }) => w.reason)).toEqual(['DETERMINISTIC_PATH_FAILED', hold, ...bodyHold, ...catalogueHold, 'OPERATION_DIVERGENCE']);
      expectWithheld(body);
    });
  });

  describe('an AI answer that contradicts itself (resolved:true with refinementNeeded:true) is withheld even when the deterministic path resolved', () => {
    test.each([
      ['delete', `delete intent ${TYPED_ID}`, { ...DELETE_OPERATION, target: { intentId: TYPED_ID } }],
      ['get', `get intent ${TYPED_ID}`, { ...GET_OPERATION, target: { intentId: TYPED_ID } }],
    ])('%s with an id both paths agree on: dispatch.ready false, no token', async (_label, text, operation) => {
      const body = await resolveWithAi(text, { resolved: true, refinementNeeded: true, guidance: 'Please clarify.', operation });

      expect(body.resolved).toBe(true);
      expect(body.refinementNeeded).toBe(true);
      expectWithheld(body);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Dispatch level: the withheld result is refused and nothing is sent
// ═══════════════════════════════════════════════════════════════════════════

describe('fail-closed dispatch gate - dispatch level (handleDispatchIntentTool, fetch stubbed)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    installKb();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
    process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('the unresolved destructive result, passed to dispatchIntent with a caller-supplied token, is refused as not ready and makes no HTTP call', async () => {
        const body = await resolveWithAi('sort out the old gateway', { resolved: false, operation: DELETE_OPERATION });
    // Precondition: the result being dispatched really is the withheld unresolved one.
    expect(body.resolved).toBe(false);
    expect(body.operation?.target?.intentId).toBe(FABRICATED_ID);
    expectWithheld(body);

    for (const confirmationToken of [undefined, 'a-token-the-caller-made-up']) {
      const outcome = await handleDispatchIntentTool(null, silentLogger, { resolveResult: body, confirmationToken, dryRun: false });

      expect(outcome.status).toBe('error');
      expect(outcome.error?.code).toBe('DISPATCH_NOT_READY');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('the unresolved read result is refused as not ready and makes no HTTP call', async () => {
        const body = await resolveWithAi('show me the status of the old gateway', { resolved: false, operation: GET_OPERATION });
    expect(body.resolved).toBe(false);
    expectWithheld(body);

    const outcome = await handleDispatchIntentTool(null, silentLogger, { resolveResult: body, dryRun: false });

    expect(outcome.status).toBe('error');
    expect(outcome.error?.code).toBe('DISPATCH_NOT_READY');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('control: the honest regex-only delete result, with its own token, still dispatches (the gate is not closed for legitimate flows)', async () => {
    fetchMock.mockImplementation(async (_url: string, init?: { method?: string }) => ({
      status: init?.method === 'GET' ? 200 : 204,
      headers: { get: (name: string) => (name.toLowerCase() === 'etag' ? 'W/"v1"' : name.toLowerCase() === 'content-type' ? 'application/json' : null) },
      json: async () => ({}),
      text: async () => '{}',
    }));
    const body = await resolveRegexOnly(`delete intent ${TYPED_ID}`);
    expect(body.dispatch?.ready).toBe(true);

    const outcome = await handleDispatchIntentTool(null, silentLogger, { resolveResult: body, confirmationToken: body.dispatch?.confirmationToken });

    expect(outcome.error).toBeUndefined();
    expect(outcome.status).toBe('dispatched');
    expect(fetchMock).toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Negative controls: legitimate flows are unchanged
// ═══════════════════════════════════════════════════════════════════════════

describe('fail-closed dispatch gate - negative controls: legitimate flows stay dispatch-ready', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    installKb();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  });

  test('regex-only delete with an id: dispatch.ready true with a signed token over a DELETE confirmation body', async () => {
    const body = await resolveRegexOnly(`delete intent ${TYPED_ID}`);

    expect(body.resolved).toBe(true);
    expect(body.operation).toMatchObject({ operation: 'deleteIntent', operationClass: 'destructive', target: { intentId: TYPED_ID } });
    expect(body.dispatch?.ready).toBe(true);
    expect(typeof body.dispatch?.confirmationToken).toBe('string');
    expect(body.dispatch?.confirmationBody).toMatchObject({ method: 'DELETE', operation: 'deleteIntent' });
  });

  test('regex-only get with an id: dispatch.ready true with no token', async () => {
    const body = await resolveRegexOnly(`get intent ${TYPED_ID}`);

    expect(body.resolved).toBe(true);
    expect(body.operation).toMatchObject({ operation: 'getIntent', operationClass: 'read', target: { intentId: TYPED_ID } });
    expect(body.dispatch?.ready).toBe(true);
    expect(body.dispatch?.confirmationToken).toBeUndefined();
  });

  test('regex-only list (no id needed): dispatch.ready true with no token', async () => {
    const body = await resolveRegexOnly('show me all intents');

    expect(body.resolved).toBe(true);
    expect(body.operation).toMatchObject({ operation: 'listIntents', operationClass: 'read' });
    expect(body.dispatch?.ready).toBe(true);
    expect(body.dispatch?.confirmationToken).toBeUndefined();
  });

  test.each([
    ['an unresolved AI answer', () => nlpMsAnswering({ resolved: false, operation: DELETE_OPERATION })],
    ['a failed AI provider call', () => nlpMsFailing()],
  ])('delete with an id when the AI path fails (%s) and the deterministic path resolves: the deterministic result is ready with a token', async (_label, buildAi) => {
    const body = await resolve(`delete intent ${TYPED_ID}`, buildAi());

    expect(body.resolved).toBe(true);
    // The id is the one the user typed, not the AI's made-up one.
    expect(body.operation?.target?.intentId).toBe(TYPED_ID);
    expect(body.warnings).toContainEqual(expect.objectContaining({ reason: 'AI_PATH_FAILED' }));
    expect(body.dispatch?.ready).toBe(true);
    expect(typeof body.dispatch?.confirmationToken).toBe('string');
  });

  test('both paths resolve a delete with an id: dispatch.ready true with a token', async () => {
    const body = await resolveWithAi(`delete intent ${TYPED_ID}`, { resolved: true, operation: { ...DELETE_OPERATION, target: { intentId: TYPED_ID } } });

    expect(body.resolved).toBe(true);
    expect(body.dispatch?.ready).toBe(true);
    expect(typeof body.dispatch?.confirmationToken).toBe('string');
  });

  test('both paths resolve a get with an id: dispatch.ready true with no token', async () => {
    const body = await resolveWithAi(`get intent ${TYPED_ID}`, { resolved: true, operation: { ...GET_OPERATION, target: { intentId: TYPED_ID } } });

    expect(body.resolved).toBe(true);
    expect(body.dispatch?.ready).toBe(true);
    expect(body.dispatch?.confirmationToken).toBeUndefined();
  });

  test('an honest resolved create (both paths resolve against a KB location alias): dispatch.ready true with a token', async () => {
    const body = await resolve('create surgical slice in Sydney', nlpMsAnswering(aiResolved()));

    expect(body.resolved).toBe(true);
    expect(body.dispatch?.ready).toBe(true);
    expect(body.dispatch?.confirmationBody).toMatchObject({ method: 'POST', operation: 'createIntent' });
    expect(typeof body.dispatch?.confirmationToken).toBe('string');
  });

  test.each([
    [
      'an unresolved result',
      'sort out the old gateway',
      { resolved: false, guidance: 'ai-guidance-text-91c2', operation: DELETE_OPERATION },
      { withheld: 'RESULT_NOT_SETTLED', catalogueClass: 'destructive', resolved: false, refinementNeeded: true, ambiguous: false },
    ],
    [
      'a result whose class label disagrees with the catalogue',
      'show me the status of the old gateway',
      { resolved: true, guidance: 'ai-guidance-text-91c2', operation: DELETE_LABELLED_READ },
      { withheld: 'OPERATION_CLASS_MISMATCH', catalogueClass: 'destructive', resolved: true, refinementNeeded: false, ambiguous: false },
    ],
  ])('the withheld decision for %s is logged once, without the query, the target id or any AI text', async (_label, text, ai, expectedFields) => {
        await resolveWithAi(text, ai);

    const calls = vi.mocked(silentLogger.info).mock.calls.filter(([message]) => message === 'Dispatch withheld by the fail-closed gate');
    expect(calls).toHaveLength(1);
    const [, fields] = calls[0];
    expect(fields).toEqual({ requestId: REQUEST_ID, ...expectedFields });
    const serialised = JSON.stringify(calls[0]);
    for (const fragment of ['gateway', FABRICATED_ID, 'ai-guidance-text-91c2', 'test-secret-123', 'read']) {
      expect(serialised).not.toContain(fragment);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Predicate level: each term of the rule, and the class from the catalogue
// ═══════════════════════════════════════════════════════════════════════════

type Operation = NonNullable<IntentResolutionResult['operation']>;

function resultWith(operation: Partial<Operation> & { operation: string }, overrides: Partial<IntentResolutionResult> = {}): IntentResolutionResult {
  return {
    resolved: true,
    operation: { service: 'ic-ms', operationClass: 'create', inScope: true, confidence: 1.0, reason: 'defined', ...operation } as Operation,
    ...overrides,
  };
}

const HONEST: Array<[string, Partial<Operation> & { operation: string }, string]> = [
  ['create', { operation: 'createIntent', operationClass: 'create' }, 'create'],
  ['conditional', { operation: 'submitExistingDraft', operationClass: 'conditional', target: { draftId: 'draft-1' } }, 'conditional'],
  ['read', { operation: 'getIntent', operationClass: 'read', target: { intentId: 'int-1' } }, 'read'],
  ['destructive', { operation: 'deleteIntent', operationClass: 'destructive', target: { intentId: 'int-1' } }, 'destructive'],
];

describe('fail-closed dispatch gate - predicate level (evaluateDispatchGate)', () => {
  describe('Positive: a resolved, settled result with an eligible catalogued operation is dispatchable, for every class', () => {
    test.each(HONEST)('%s operation: dispatchable, with the catalogue class', (_label, operation, catalogueClass) => {
      expect(evaluateDispatchGate(resultWith(operation))).toEqual({ dispatchable: true, catalogueClass });
    });
  });

  describe('Negative: each term of the rule withholds on its own, for every class', () => {
    describe.each(HONEST)('%s operation', (_label, operation, catalogueClass) => {
      test('resolved:false', () => {
        expect(evaluateDispatchGate(resultWith(operation, { resolved: false }))).toEqual({ dispatchable: false, catalogueClass, withheld: 'RESULT_NOT_SETTLED' });
      });

      test('resolved absent', () => {
        expect(evaluateDispatchGate(resultWith(operation, { resolved: undefined as unknown as boolean })).dispatchable).toBe(false);
      });

      test('refinementNeeded:true on an otherwise resolved result', () => {
        expect(evaluateDispatchGate(resultWith(operation, { refinementNeeded: true }))).toEqual({ dispatchable: false, catalogueClass, withheld: 'RESULT_NOT_SETTLED' });
      });

      test('ambiguous:true on an otherwise resolved result', () => {
        expect(evaluateDispatchGate(resultWith(operation, { ambiguous: true }))).toEqual({ dispatchable: false, catalogueClass, withheld: 'RESULT_NOT_SETTLED' });
      });

      test('a dispatch-gating warning', () => {
        const warnings = [{ code: 'VALIDATION_WARNING', reason: 'OPERATION_DIVERGENCE', message: 'x', httpStatus: 200 }];
        expect(evaluateDispatchGate(resultWith(operation, { warnings })).dispatchable).toBe(false);
      });

      test('a non-gating warning does not withhold', () => {
        const warnings = [{ code: 'VALIDATION_WARNING', reason: 'AI_PATH_FAILED', message: 'x', httpStatus: 200 }];
        expect(evaluateDispatchGate(resultWith(operation, { warnings })).dispatchable).toBe(true);
      });

      test('an operation that is not in scope', () => {
        expect(evaluateDispatchGate(resultWith({ ...operation, inScope: false })).dispatchable).toBe(false);
      });

      test("an operation that is not explicitly defined (reason 'inferred')", () => {
        expect(evaluateDispatchGate(resultWith({ ...operation, reason: 'inferred' })).dispatchable).toBe(false);
      });
    });

    test('no operation at all', () => {
      expect(evaluateDispatchGate({ resolved: true }).dispatchable).toBe(false);
    });

    test('resolved is tested for truthiness, as before (the AI\'s JSON is not schema-validated): a truthy non-boolean still counts as resolved, a truthy refinementNeeded still withholds', () => {
      const operation = HONEST[0][1];
      expect(evaluateDispatchGate(resultWith(operation, { resolved: 'true' as unknown as boolean })).dispatchable).toBe(true);
      expect(evaluateDispatchGate(resultWith(operation, { refinementNeeded: 'false' as unknown as boolean })).dispatchable).toBe(false);
      expect(evaluateDispatchGate(resultWith(operation, { ambiguous: 'false' as unknown as boolean })).dispatchable).toBe(false);
    });
  });

  describe("The class that decides is the catalogue's; a label that disagrees withholds", () => {
    test.each([
      ['a deleteIntent labelled read', { operation: 'deleteIntent', operationClass: 'read', target: { intentId: 'int-1' } }, 'destructive'],
      ['a deleteIntent labelled create', { operation: 'deleteIntent', operationClass: 'create', target: { intentId: 'int-1' } }, 'destructive'],
      ['a createIntent labelled destructive', { operation: 'createIntent', operationClass: 'destructive' }, 'create'],
      ['a createIntent labelled read', { operation: 'createIntent', operationClass: 'read' }, 'create'],
      ['a getIntent labelled destructive', { operation: 'getIntent', operationClass: 'destructive', target: { intentId: 'int-1' } }, 'read'],
      ['a createIntent with a label that is not a class at all', { operation: 'createIntent', operationClass: 'nonsense' as unknown as Operation['operationClass'] }, 'create'],
      ['a createIntent with the label unknown', { operation: 'createIntent', operationClass: 'unknown' }, 'create'],
      ['a createIntent with no label', { operation: 'createIntent', operationClass: undefined as unknown as Operation['operationClass'] }, 'create'],
    ])('%s: withheld as a class mismatch, reporting the catalogue class %s, even when resolved and settled', (_label, operation, catalogueClass) => {
      expect(evaluateDispatchGate(resultWith(operation as Partial<Operation> & { operation: string }))).toEqual({
        dispatchable: false,
        catalogueClass,
        withheld: 'OPERATION_CLASS_MISMATCH',
      });
    });

    test('a mislabelled operation that is also unresolved is withheld whatever the label says (not settled is reported first)', () => {
      for (const operationClass of ['read', 'destructive', 'create', 'conditional'] as const) {
        const decision = evaluateDispatchGate(resultWith({ operation: 'createIntent', operationClass }, { resolved: false }));
        expect(decision).toEqual({ dispatchable: false, catalogueClass: 'create', withheld: 'RESULT_NOT_SETTLED' });
      }
    });

    test.each([
      ['an operation the catalogue does not contain, labelled destructive', { operation: 'dropEverything', operationClass: 'destructive' }],
      ['an operation the catalogue does not contain, labelled read', { operation: 'dropEverything', operationClass: 'read' }],
      ["the 'unknown' sentinel", { operation: 'unknown', operationClass: 'read' }],
    ])('%s: not dispatchable, withheld as not catalogued, even when resolved', (_label, operation) => {
      expect(evaluateDispatchGate(resultWith(operation as Partial<Operation> & { operation: string }))).toEqual({
        dispatchable: false,
        withheld: 'OPERATION_NOT_CATALOGUED',
      });
    });

    test('the rule is a narrowing: whatever the gate calls dispatchable carries a label equal to the catalogue class, for every catalogued in-scope operation', () => {
      // The honest label of each catalogued operation is its catalogue class; the gate accepts exactly
      // that and no other label. (The catalogue is the real one: operation-catalogue.ts.)
      const classes = ['create', 'conditional', 'read', 'destructive', 'unknown'] as const;
      for (const [, operation, catalogueClass] of HONEST) {
        for (const label of classes) {
          const decision = evaluateDispatchGate(resultWith({ ...operation, operationClass: label }));
          expect(decision.dispatchable).toBe(label === catalogueClass);
        }
      }
    });
  });
});
