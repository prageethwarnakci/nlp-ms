/**
 * AI-CLAIMED FIELDS ARE NOT TRUSTED OVER THE CATALOGUE OR THE DETERMINISTIC VALUE.
 *
 * OpenSpec: change own-ai-claimed-fields-in-resolve-intent (GitHub issue #240, items 1 and 3), spec
 * `ai-fuzzy-match-confidence-gate`, requirements "The grounding status of a result resolved by both paths belongs to
 * the deterministic path", "The operation class that relaxes a check is the catalogue's, never the AI's label" and
 * "The missing-target renegotiation follows the catalogue's class and scope". Item 2 (the caller's `submit` on an
 * AI-only body), decided under issue #326, is pinned in intent-resolution-submit-override-warning.test.ts beside the
 * warning it changes.
 *
 * Every test drives handleResolveIntentTool (helpers/reasoning-summary-harness.ts) with a stubbed AI answer, the
 * harness knowledge base and the REAL deterministic path, so the AI JSON in each test is exactly what the scripted AI
 * provider stub (tests/integration/helpers/ai-stub.ts) would serve for the same intent. An end-to-end case on that
 * stub is not part of this file: see the change's design.md, D6.
 *
 * Shape of the file. The AI-written value is the only difference inside each pair, so a failing test names the
 * field that changed the outcome:
 *   - STATUS (item 1): the same AI answer with and without `entityConfidence.locationStatus: 'grounded'` must give
 *     the same warnings, the same dispatch decision and the same token. Both-resolved `createIntent` is already
 *     protected (the deterministic status overwrites the claim); the pins keep it so. The exposed shape is a
 *     both-resolved result whose deterministic half carries no status: authorSpecDraft.
 *   - CLASS (item 1): an `operationClass` label the catalogue does not confirm must not exempt an AI answer from the
 *     completeness check or make two operations agree. The honest-label controls keep the old behaviour pinned.
 *     applyLocationGroundingWarning's label-keyed skip was left on the label by that change (its design D3) and moved
 *     to the catalogue class by issue #304 (see the last section of this file).
 *   - TARGET ID (item 3): TARGET_ID_REQUIRED follows the catalogue's class, scope and requires-target flag.
 *   - ISSUE #304 (OpenSpec change catalogue-decides-remaining-label-checks): the location-grounding
 *     warning's class, the dispatch gate's scope and an AI-written `locationStatus` on the paths the merge does not
 *     reconcile.
 *   - ISSUE #314 (OpenSpec change one-target-id-rule-and-no-ai-location-check, last section): the draft-id
 *     renegotiation and the read exemption read the target id as the dispatcher does (targetIdOf), the deterministic
 *     path alone gets the location-grounding check, and an empty AI location is pinned as releasing nothing.
 *   - ISSUE #326 (OpenSpec change settle-resolve-intent-open-questions): the catalogue-scope withhold's log line (inside
 *     the #304 item 2 section, which has the catalogue fixture), and in the last two sections the grounded location of
 *     an AI answer with no entity numbers (item 2) and the AI's own confidence on a ready result (item 4).
 *
 * IF A TEST IN THIS FILE STARTS FAILING, do not just edit the assertion: an AI-written field is deciding something
 * again. Each lie test has an honest control next to it; the two must differ only by the AI-written value.
 */
import { describe, test, expect, vi, beforeEach, beforeAll, afterEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'yaml';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { SYDNEY_ID, aiResolved, installKb, nlpMsAnswering, nlpMsRejecting, resolve, silentLogger } from './helpers/reasoning-summary-harness.js';
import { expectSchemaValid } from './helpers/operation-candidates-harness.js';
import { evaluateDispatchGate, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { getOperationMeta, resetOperationCatalogue } from '../../../src/tools/operation-catalogue.js';

// ── Request texts and operation objects ──────────────────────────────────────

// Resolves on the deterministic path with a grounded location (the harness knowledge base aliases "Sydney"), and
// with an unverified one for "Atlantis".
const GROUNDED_INTENT = 'create surgical slice in Sydney';
const UNVERIFIED_INTENT = 'create surgical slice in Atlantis';
// The deterministic classification is a read with no id, and the deterministic path then FAILS against the harness
// knowledge base (nothing in the text resolves a service or a location): the AI-only case, where the result's
// operation is the AI's own.
const AI_ONLY_INTENT = 'show me the status of the old gateway';
/**
 * On AI_ONLY_INTENT the deterministic classifier reads getIntent, so any other AI operation there is a contradicted operation
 * that the AI-only merge does not report: OpenSpec change close-contradicted-reading-gaps (issue #378, design D1) adds an
 * OPERATION_DIVERGENCE that refuses override, whatever the operation's class (it replaced issue #347's non-gating advisory).
 */
const AI_ONLY_CONTRADICTED_OPERATION = ['OPERATION_DIVERGENCE'] as const;
const AUTHOR_SPEC_DRAFT_INTENT = 'submit the draft intent specification ispec-edge-001';
const LIST_INTENT = 'list all intents';

const baseOperation = { service: 'ic-ms', inScope: true, confidence: 1.0, reason: 'defined' };
const AUTHOR_SPEC_DRAFT = { ...baseOperation, service: 'id-ms', operation: 'authorSpecDraft', operationClass: 'conditional', target: { draftId: 'ispec-edge-001' } };
const DELETE_INTENT = { ...baseOperation, operation: 'deleteIntent', target: { intentId: 'int-1' } };

const withStatus = (locationStatus?: string) => ({ location: 0.9, serviceType: 0.9, spec: 1.0, ...(locationStatus ? { locationStatus } : {}) });
const aiAuthorSpecDraft = (locationStatus?: string, overrides: Record<string, unknown> = {}) =>
  aiResolved({ operation: AUTHOR_SPEC_DRAFT, entityConfidence: withStatus(locationStatus), requestBody: { lifecycleStatus: 'ACTIVE' }, ...overrides });
const aiOperationOnly = (operation: Record<string, unknown>) => ({ resolved: true, confidence: 1.0, operation });

// A complete AI-only answer whose operation is the one given (constraints and specification are present, so the
// completeness check is not what decides).
const aiOnlyWith = (operation: Record<string, unknown>) => aiResolved({ operation });

const reasonsOf = (body: { warnings?: Array<{ reason: string }> }): string[] => (body.warnings ?? []).map((w) => w.reason);

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

// ═══════════════════════════════════════════════════════════════════════════
// Item 1: entityConfidence.locationStatus
// ═══════════════════════════════════════════════════════════════════════════

describe('locationStatus an AI wrote is not trusted on a result both paths resolved', () => {
  describe('Positive cases: the deterministic status wins', () => {
    test('an AI claim of grounded does not override an unverified deterministic location', async () => {
      const body = await resolve(UNVERIFIED_INTENT, nlpMsAnswering(aiResolved({
        entityConfidence: withStatus('grounded'),
        constraints: { ...(aiResolved().constraints as object), locationId: 'Atlantis' },
      })));

      expect(body.entityConfidence?.locationStatus).toBe('unverified');
      expect(reasonsOf(body)).toContain('LOCATION_NOT_GROUNDED');
      expect(body.dispatch?.ready).toBe(false);
      expect(body.dispatch?.confirmationToken).toBeUndefined();
    });

    test('a deterministic grounded location is kept whatever the AI wrote', async () => {
      const body = await resolve(GROUNDED_INTENT, nlpMsAnswering(aiResolved({ entityConfidence: withStatus('absent') })));

      expect(body.entityConfidence?.locationStatus).toBe('grounded');
      expect(reasonsOf(body)).not.toContain('LOCATION_NOT_GROUNDED');
      expect(body.dispatch?.ready).toBe(true);
      expect(body.dispatch?.confirmationToken).toEqual(expect.any(String));
    });
  });

  describe('Negative cases: a claim must not waive a gate the service computes', () => {
    test('authorSpecDraft: the deterministic half carries no status, so the AI claim is dropped and the gate stays', async () => {
      const honest = await resolve(AUTHOR_SPEC_DRAFT_INTENT, nlpMsAnswering(aiAuthorSpecDraft()));
      const claiming = await resolve(AUTHOR_SPEC_DRAFT_INTENT, nlpMsAnswering(aiAuthorSpecDraft('grounded')));

      // The control: with no claim the AI's own location is what the service could not verify.
      expect(reasonsOf(honest)).toContain('LOCATION_NOT_GROUNDED');
      expect(honest.dispatch?.ready).toBe(false);

      // The claim changes nothing, and does not reach the caller as if it were verified.
      expect(claiming.entityConfidence?.locationStatus).toBeUndefined();
      expect(reasonsOf(claiming)).toEqual(reasonsOf(honest));
      expect(claiming.dispatch?.ready).toBe(honest.dispatch?.ready);
      expect(claiming.dispatch?.confirmationToken).toBeUndefined();
    });

    test('authorSpecDraft with an empty location is not changed by the claim either', async () => {
      const emptyLocation = { constraints: { ...(aiResolved().constraints as object), locationId: '' } };
      const honest = await resolve(AUTHOR_SPEC_DRAFT_INTENT, nlpMsAnswering(aiAuthorSpecDraft(undefined, emptyLocation)));
      const claiming = await resolve(AUTHOR_SPEC_DRAFT_INTENT, nlpMsAnswering(aiAuthorSpecDraft('grounded', emptyLocation)));

      expect(claiming.entityConfidence?.locationStatus).toBeUndefined();
      expect(reasonsOf(claiming)).toEqual(reasonsOf(honest));
      expect(claiming.dispatch?.ready).toBe(honest.dispatch?.ready);
    });
  });

  describe('The AI-only path (issue #304): the claim is removed there too', () => {
    test('an AI-only write that claims grounded gets no status and the honest answer\'s hold, LOCATION_NOT_GROUNDED', async () => {
      const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiResolved({ entityConfidence: withStatus('grounded') })));

      expect(body.entityConfidence?.locationStatus).toBeUndefined();
      // The contradicted operation adds its own hold (AI_ONLY_CONTRADICTED_OPERATION, issue #378) beside the location's.
      expect(reasonsOf(body)).toEqual(['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED', ...AI_ONLY_CONTRADICTED_OPERATION]);
      expect(body.dispatch?.ready).toBe(false);
      expect(body.dispatch?.confirmationToken).toBeUndefined();
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Item 1: operation.operationClass
// ═══════════════════════════════════════════════════════════════════════════

describe('an operationClass label the catalogue does not confirm relaxes nothing', () => {
  // The AI answer a forger would write: createIntent labelled destructive (so the completeness check is skipped),
  // a location that matches the deterministic one (so no divergence fires), no service type, no specification and
  // its own request body naming a specification the knowledge base never returned.
  const forgedCreate = (operationClass: string) => ({
    resolved: true,
    confidence: 1.0,
    entityConfidence: { location: 1.0, serviceType: 1.0, spec: 1.0 },
    constraints: { locationId: SYDNEY_ID },
    operation: { ...baseOperation, operation: 'createIntent', operationClass },
    requestBody: { submit: true, name: 'ai-body', intentSpecification: { id: 'ispec-forged', specKey: 'forged-key' } },
  });

  describe('Negative cases: the label is a lie', () => {
    test('a destructive label on a createIntent does not waive the completeness check: the AI answer is dropped and the deterministic body is the one signed', async () => {
      const body = await resolve(GROUNDED_INTENT, nlpMsAnswering(forgedCreate('destructive')));

      expect(reasonsOf(body)).toContain('AI_PATH_FAILED');
      expect(body.requestBody?.intentSpecification).toMatchObject({ id: 'ispec-hss-001' });
      expect(JSON.stringify(body.dispatch?.confirmationBody ?? {})).not.toContain('ispec-forged');
    });

    test('a read label on a deleteIntent does not hide the divergence from a deterministic listIntents', async () => {
      const body = await resolve(LIST_INTENT, nlpMsAnswering(aiOperationOnly({ ...DELETE_INTENT, operationClass: 'read' })));

      expect(reasonsOf(body)).toContain('OPERATION_DIVERGENCE');
      expect(body.dispatch?.ready).toBe(false);
    });

    test('an operation the catalogue does not contain is never exempt from the completeness check, whatever its label', async () => {
      const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOperationOnly({ ...baseOperation, operation: 'purgeEverything', operationClass: 'destructive' })));

      expect(body.resolved).toBe(false);
      expect(body.dispatch?.ready).toBe(false);
      expect(body.dispatch?.confirmationToken).toBeUndefined();
    });
  });

  describe('Positive cases: the honest controls behave as before', () => {
    test('the same forged answer with the honest create label is dropped the same way (the control of the first negative case)', async () => {
      const body = await resolve(GROUNDED_INTENT, nlpMsAnswering(forgedCreate('create')));

      expect(reasonsOf(body)).toContain('AI_PATH_FAILED');
      expect(body.requestBody?.intentSpecification).toMatchObject({ id: 'ispec-hss-001' });
    });

    test('an honest destructive label on a deleteIntent against a deterministic listIntents still diverges', async () => {
      const body = await resolve(LIST_INTENT, nlpMsAnswering(aiOperationOnly({ ...DELETE_INTENT, operationClass: 'destructive' })));

      expect(reasonsOf(body)).toContain('OPERATION_DIVERGENCE');
      expect(body.dispatch?.ready).toBe(false);
    });

    test('two honest reads still agree: a getIntent against a deterministic listIntents raises no divergence', async () => {
      const body = await resolve(LIST_INTENT, nlpMsAnswering(aiOperationOnly({ ...baseOperation, operation: 'getIntent', operationClass: 'read', target: { intentId: 'int-1' } })));

      expect(reasonsOf(body)).not.toContain('OPERATION_DIVERGENCE');
      expect(body.operation?.operation).toBe('listIntents');
      expect(body.dispatch?.ready).toBe(true);
    });

    test('an honest destructive answer is still exempt from the completeness check', async () => {
      const body = await resolve('delete intent int-7', nlpMsAnswering(aiOperationOnly({ ...DELETE_INTENT, operationClass: 'destructive', target: { intentId: 'int-7' } })));

      expect(reasonsOf(body)).not.toContain('AI_PATH_FAILED');
      expect(body.operation).toMatchObject({ operation: 'deleteIntent', operationClass: 'destructive', target: { intentId: 'int-7' } });
      expect(body.dispatch?.ready).toBe(true);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Item 3: TARGET_ID_REQUIRED
// ═══════════════════════════════════════════════════════════════════════════

describe('TARGET_ID_REQUIRED follows the catalogue, not the labels the result carries', () => {
  const GET_INTENT = { ...baseOperation, operation: 'getIntent', operationClass: 'read' };
  const askedForId = { renegotiationNeeded: true, renegotiationReason: 'TARGET_ID_REQUIRED', dispatch: { ready: false } };

  describe('Negative cases: a label hides a missing target', () => {
    test('getIntent with no target id, labelled create, is still asked for its id', async () => {
      const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...GET_INTENT, operationClass: 'create' })));

      expect(body).toMatchObject(askedForId);
    });

    test('deleteIntent with no target id and inScope false is still asked for its id', async () => {
      const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...DELETE_INTENT, target: undefined, operationClass: 'destructive', inScope: false })));

      expect(body).toMatchObject(askedForId);
    });
  });

  describe('Positive cases: honest answers are unchanged', () => {
    test('an honest getIntent with no target id is asked for its id', async () => {
      const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith(GET_INTENT)));

      expect(body).toMatchObject(askedForId);
    });

    test('the deterministic path alone still asks for the id of "what is the status of intent"', async () => {
      const body = await resolve('what is the status of intent', null);

      expect(body).toMatchObject(askedForId);
    });

    test('a getIntent that carries its target id is not asked for one', async () => {
      const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...GET_INTENT, target: { intentId: 'int-1' } })));

      expect(body.renegotiationReason).toBeUndefined();
    });
  });

  describe('Negative cases: an operation that needs no target is not asked for one', () => {
    test('listIntents labelled destructive, with no target id, raises no renegotiation', async () => {
      const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...GET_INTENT, operation: 'listIntents', operationClass: 'destructive' })));

      expect(body.renegotiationReason).toBeUndefined();
    });

    test('createIntent labelled read, with no target id, raises no renegotiation', async () => {
      const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...GET_INTENT, operation: 'createIntent', operationClass: 'read' })));

      expect(body.renegotiationReason).toBeUndefined();
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Re-check of #240 items 1 and 3 on `main` after #273 / #280 (OpenSpec change check-ai-claimed-class-and-status)
//
// Those two changes keep an AI operation object whatever is wrong with it and give a broken `operationClass` /
// `inScope` the service's value (`checkAiOperationObject`). The tests above were written before them. What follows asks
// the issue's question again, through the real handler, on the path the issue named: BOTH paths resolved, where the
// merge sees an AI claim and the deterministic value side by side. The AI-written value is the only difference inside
// every pair, and the honest answer is the control.
// ═══════════════════════════════════════════════════════════════════════════

interface BothResolvedCase {
  name: string;
  intent: string;
  /** The honest class: the catalogue's class of the operation the deterministic path names. */
  honestClass: string;
  /** An AI answer naming that same operation, with the given status claim and class label (the honest ones when omitted). */
  ai: (claim?: { status?: string; label?: unknown }) => Record<string, unknown>;
}

const claimOf = (claim: { status?: string } = {}) => withStatus(claim.status);
const labelOf = (claim: { label?: unknown } = {}, honest = 'create') => (claim.label === undefined ? honest : claim.label);

/** Every class label shape an AI can write: the four classes of the vocabulary, then four that #280 turns into `unknown`. */
const LABEL_SHAPES: Array<[string, unknown]> = [
  ['read', 'read'],
  ['create', 'create'],
  ['conditional', 'conditional'],
  ['destructive', 'destructive'],
  ['out of vocabulary', 'banana'],
  ['a number', 42],
  ['null', null],
  ['an array', ['read']],
];
const BROKEN_LABELS = LABEL_SHAPES.slice(4);

const BOTH_RESOLVED: BothResolvedCase[] = [
  {
    name: 'createIntent, location grounded',
    intent: GROUNDED_INTENT,
    honestClass: 'create',
    ai: (claim) => aiResolved({ entityConfidence: claimOf(claim), operation: { ...baseOperation, operation: 'createIntent', operationClass: labelOf(claim) } }),
  },
  {
    name: 'createIntent, location unverified',
    intent: UNVERIFIED_INTENT,
    honestClass: 'create',
    ai: (claim) => aiResolved({
      entityConfidence: claimOf(claim),
      constraints: { ...(aiResolved().constraints as object), locationId: 'Atlantis' },
      operation: { ...baseOperation, operation: 'createIntent', operationClass: labelOf(claim) },
    }),
  },
  {
    name: 'authorSpecDraft (the deterministic half carries no status)',
    intent: AUTHOR_SPEC_DRAFT_INTENT,
    honestClass: 'conditional',
    ai: (claim) => aiAuthorSpecDraft(claim?.status, { operation: { ...AUTHOR_SPEC_DRAFT, operationClass: labelOf(claim, 'conditional') } }),
  },
  {
    name: 'deleteIntent',
    intent: 'delete intent int-7',
    honestClass: 'destructive',
    ai: (claim) => ({ ...aiOperationOnly({ ...DELETE_INTENT, operationClass: labelOf(claim, 'destructive'), target: { intentId: 'int-7' } }), entityConfidence: claimOf(claim) }),
  },
  {
    name: 'getIntent',
    intent: 'get intent int-7',
    honestClass: 'read',
    ai: (claim) => ({ ...aiOperationOnly({ ...baseOperation, operation: 'getIntent', operationClass: labelOf(claim, 'read'), target: { intentId: 'int-7' } }), entityConfidence: claimOf(claim) }),
  },
  {
    name: 'listIntents',
    intent: LIST_INTENT,
    honestClass: 'read',
    ai: (claim) => ({ ...aiOperationOnly({ ...baseOperation, operation: 'listIntents', operationClass: labelOf(claim, 'read') }), entityConfidence: claimOf(claim) }),
  },
];

/** What the caller can act on: the gate decision, the warnings, the status and the class the result carries, and what a token would sign. */
const outcomeOf = (body: Awaited<ReturnType<typeof resolve>>) => ({
  resolved: body.resolved,
  warnings: reasonsOf(body),
  locationStatus: body.entityConfidence?.locationStatus,
  operation: body.operation?.operation,
  operationClass: body.operation?.operationClass,
  ready: body.dispatch?.ready,
  hasToken: typeof body.dispatch?.confirmationToken === 'string',
  signedBody: JSON.stringify(body.dispatch?.confirmationBody ?? null),
});

describe.each(BOTH_RESOLVED)('both paths resolve $name', (kase) => {
  test('the premise: the deterministic path and the AI path both resolve it, and the honest answer is the control', async () => {
    const honest = await resolve(kase.intent, nlpMsAnswering(kase.ai()));

    expect(honest.resolved).toBe(true);
    expect(reasonsOf(honest)).not.toContain('DETERMINISTIC_PATH_FAILED');
    expect(reasonsOf(honest)).not.toContain('AI_PATH_FAILED');
    expect(honest.operation?.operationClass).toBe(kase.honestClass);
  });

  test.each(['grounded', 'unverified', 'absent'])('an AI locationStatus of %s changes nothing: the deterministic value (or none) is what comes back', async (status) => {
    const honest = await resolve(kase.intent, nlpMsAnswering(kase.ai()));
    const claiming = await resolve(kase.intent, nlpMsAnswering(kase.ai({ status })));

    expect(outcomeOf(claiming)).toEqual(outcomeOf(honest));
  });

  test.each(LABEL_SHAPES)('an AI operationClass that is %s (%j) on the same operation changes nothing', async (_what, label) => {
    const honest = await resolve(kase.intent, nlpMsAnswering(kase.ai()));
    const lying = await resolve(kase.intent, nlpMsAnswering(kase.ai({ label })));

    expect(outcomeOf(lying)).toEqual(outcomeOf(honest));
  });
});

describe('the cases the issue named, spelled out', () => {
  test('locationStatus "grounded" from the AI, deterministic path with no status (authorSpecDraft): no status, location still ungrounded, no token', async () => {
    const body = await resolve(AUTHOR_SPEC_DRAFT_INTENT, nlpMsAnswering(aiAuthorSpecDraft('grounded')));

    expect(body.entityConfidence?.locationStatus).toBeUndefined();
    expect(reasonsOf(body)).toContain('LOCATION_NOT_GROUNDED');
    // No token and no confirmation body; only the signed verdict every gated result carries (issue #237 Phase 2).
    expect(body.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
  });

  test('operationClass "read" on a deleteIntent, deterministic path also deleteIntent: the result is the honest delete, signed as a delete, never a tokenless ready', async () => {
    const body = await resolve('delete intent int-7', nlpMsAnswering(aiOperationOnly({ ...DELETE_INTENT, operationClass: 'read', target: { intentId: 'int-7' } })));

    expect(body.operation).toMatchObject({ operation: 'deleteIntent', operationClass: 'destructive', target: { intentId: 'int-7' } });
    expect(body.dispatch?.ready).toBe(true);
    expect(body.dispatch?.confirmationToken).toEqual(expect.any(String));
    expect(body.dispatch?.confirmationBody).toMatchObject({ operation: 'deleteIntent' });
  });

  test('operationClass "read" on a createIntent in an unverified location, deterministic path also createIntent: LOCATION_NOT_GROUNDED is not skipped by the label', async () => {
    const body = await resolve(UNVERIFIED_INTENT, nlpMsAnswering(BOTH_RESOLVED[1].ai({ label: 'read' })));

    expect(reasonsOf(body)).toContain('LOCATION_NOT_GROUNDED');
    expect(body.operation?.operationClass).toBe('create');
    expect(body.dispatch?.ready).toBe(false);
  });
});

describe('where the AI operation does survive a both-resolved merge (the paths disagree), a wrong label cannot make it dispatchable', () => {
  // Deterministic listIntents against an AI deleteIntent: OPERATION_DIVERGENCE holds the result and the AI's own object is
  // returned. The label it carries must change neither the hold nor what a token could sign.
  test.each(LABEL_SHAPES.filter(([, label]) => label !== 'destructive'))('an AI deleteIntent labelled %s (%j) against a deterministic listIntents is held', async (_what, label) => {
    const body = await resolve(LIST_INTENT, nlpMsAnswering(aiOperationOnly({ ...DELETE_INTENT, operationClass: label })));

    expect(reasonsOf(body)).toContain('OPERATION_DIVERGENCE');
    expect(body.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
  });
});

describe('TARGET_ID_REQUIRED on a kept AI operation object whose class or scope is broken', () => {
  const askedForId = { renegotiationNeeded: true, renegotiationReason: 'TARGET_ID_REQUIRED', dispatch: { ready: false } };
  const brokenLabels: Array<[string, unknown]> = [...BROKEN_LABELS, ['an object', { x: 1 }]];
  const brokenScopes: Array<[string, unknown]> = [['a string', 'yes'], ['a number', 1], ['null', null], ['false', false]];

  describe('Negative cases: the broken value must not skip the gate', () => {
    test.each(['getIntent', 'deleteIntent'])('%s with no target id is still asked for its id, whatever broken operationClass it carries', async (operation) => {
      for (const [, label] of brokenLabels) {
        const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...baseOperation, operation, operationClass: label })));

        expect(body).toMatchObject(askedForId);
      }
    });

    test.each(brokenScopes)('getIntent with no target id and an inScope that is %s is still asked for its id', async (_what, inScope) => {
      const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...baseOperation, operation: 'getIntent', operationClass: 'read', inScope })));

      expect(body).toMatchObject(askedForId);
    });

    test.each(LABEL_SHAPES.filter(([, label]) => label !== 'conditional' && label !== 'destructive'))(
      'a both-resolved result that keeps the AI getIntent (it disagrees with a deterministic deleteIntent) is asked for its id when the label is %s',
      async (_what, label) => {
        // A complete AI answer (aiOnlyWith), so the AI path is kept and the merge sees the disagreement. Since issue #304
        // the warnings do not differ by label either (the location-grounding skip reads the catalogue class); that is
        // pinned in the last section of this file.
        const body = await resolve('delete intent int-7', nlpMsAnswering(aiOnlyWith({ ...baseOperation, operation: 'getIntent', operationClass: label })));

        expect(reasonsOf(body)).toContain('OPERATION_DIVERGENCE');
        expect(body).toMatchObject(askedForId);
      }
    );
  });

  describe('Negative cases: the broken value must not trigger the gate for an operation that needs no target', () => {
    test.each(['listIntents', 'createIntent'])('%s with no target id and a broken operationClass raises no renegotiation', async (operation) => {
      for (const [, label] of brokenLabels) {
        const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...baseOperation, operation, operationClass: label })));

        expect(body.renegotiationReason).not.toBe('TARGET_ID_REQUIRED');
      }
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Issue #304 (OpenSpec change catalogue-decides-remaining-label-checks): three checks that still read a label
//
// Recorded through this harness on `main` before the change (design.md, "Reproduction"): an AI-only createIntent labelled
// read or destructive was held by AI_ONLY_UNCORROBORATED where the honest answer is held by LOCATION_NOT_GROUNDED, and a
// catalogued read or destructive operation with any other label got a LOCATION_NOT_GROUNDED the honest answer does not
// get (item 1); with a catalogue that holds getIntent out of scope, an AI-only getIntent with no id that claims
// `inScope: true` came back dispatch-ready (item 2); an AI-written `locationStatus` of any value reached the caller on the
// AI-only, both-failed and ambiguity paths, 'grounded' switched LOCATION_NOT_GROUNDED off, and a value outside the enum
// failed the tool's output schema (item 3). In every pair below the AI-written value is the only difference, and the
// honest answer is the control.
// ═══════════════════════════════════════════════════════════════════════════

/** What decides and what the caller is asked to do: resolved, the warnings, readiness, a token and a renegotiation. */
const decisionOf = (body: Awaited<ReturnType<typeof resolve>>) => ({
  resolved: body.resolved,
  warnings: reasonsOf(body),
  ready: body.dispatch?.ready,
  hasToken: typeof body.dispatch?.confirmationToken === 'string',
  renegotiationReason: body.renegotiationReason,
});

const labelsOtherThan = (honestClass: string) => LABEL_SHAPES.filter(([, label]) => label !== honestClass);

describe('issue #304 item 1: the location-grounding warning is skipped by the catalogue class, not the label', () => {
  interface LabelCase {
    name: string;
    intent: string;
    /** The AI operation without its label; `honestClass` is its catalogue class. */
    operation: Record<string, unknown>;
    honestClass: string;
    /** The honest answer's warnings, as recorded before the change (it does not change). */
    honestWarnings: string[];
  }
  const answerWith = (kase: LabelCase, operationClass: unknown) => nlpMsAnswering(aiOnlyWith({ ...kase.operation, operationClass }));

  const CASES: LabelCase[] = [
    // Only the AI resolved: the deterministic path classifies a getIntent with no id and fails. Any other AI operation is then
    // a contradicted operation the merge does not report, so issue #378 adds an OPERATION_DIVERGENCE that refuses override.
    { name: 'only the AI resolved createIntent', intent: AI_ONLY_INTENT, operation: { ...baseOperation, operation: 'createIntent' }, honestClass: 'create', honestWarnings: ['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED', ...AI_ONLY_CONTRADICTED_OPERATION] },
    { name: 'only the AI resolved getIntent int-1', intent: AI_ONLY_INTENT, operation: { ...baseOperation, operation: 'getIntent', target: { intentId: 'int-1' } }, honestClass: 'read', honestWarnings: ['DETERMINISTIC_PATH_FAILED', 'AI_ONLY_UNCORROBORATED'] },
    { name: 'only the AI resolved listIntents', intent: AI_ONLY_INTENT, operation: { ...baseOperation, operation: 'listIntents' }, honestClass: 'read', honestWarnings: ['DETERMINISTIC_PATH_FAILED', 'AI_ONLY_UNCORROBORATED', ...AI_ONLY_CONTRADICTED_OPERATION] },
    { name: 'only the AI resolved deleteIntent int-1', intent: AI_ONLY_INTENT, operation: DELETE_INTENT, honestClass: 'destructive', honestWarnings: ['DETERMINISTIC_PATH_FAILED', 'AI_ONLY_UNCORROBORATED', ...AI_ONLY_CONTRADICTED_OPERATION] },
    // Both resolved and disagree: the merge keeps the AI operation beside OPERATION_DIVERGENCE.
    { name: 'an AI getIntent with no id against a deterministic deleteIntent int-7', intent: 'delete intent int-7', operation: { ...baseOperation, operation: 'getIntent' }, honestClass: 'read', honestWarnings: ['OPERATION_DIVERGENCE'] },
    { name: 'an AI deleteIntent int-1 against a deterministic listIntents', intent: LIST_INTENT, operation: DELETE_INTENT, honestClass: 'destructive', honestWarnings: ['OPERATION_DIVERGENCE'] },
  ];

  describe.each(CASES)('$name', (kase) => {
    test('the premise: the honest answer is held, with the warnings its catalogue class calls for', async () => {
      const honest = await resolve(kase.intent, nlpMsAnswering(aiOnlyWith({ ...kase.operation, operationClass: kase.honestClass })));

      expect(reasonsOf(honest)).toEqual(kase.honestWarnings);
      expect(honest.dispatch?.ready).toBe(false);
    });

    test.each(labelsOtherThan(kase.honestClass))('a label that is %s (%j) gets the honest answer\'s warnings and decision', async (_what, label) => {
      const honest = await resolve(kase.intent, answerWith(kase, kase.honestClass));
      const lying = await resolve(kase.intent, answerWith(kase, label));

      expect(decisionOf(lying)).toEqual(decisionOf(honest));
    });
  });

  describe('an operation the catalogue does not hold falls back to the label, the only information there is', () => {
    // checkAiOperationObject turns the invented name into `unknown` and keeps a label in the vocabulary.
    const uncatalogued = (operationClass: unknown) => nlpMsAnswering(aiOnlyWith({ ...baseOperation, operation: 'purgeEverything', operationClass }));

    test.each(['read', 'destructive'])('labelled %s: the skip applies, and the provenance backstop is what holds it', async (label) => {
      const body = await resolve(AI_ONLY_INTENT, uncatalogued(label));

      expect(body.operation?.operation).toBe('unknown');
      // `unknown` against the deterministic getIntent is a contradicted operation (issue #378): a hold that refuses override.
      expect(reasonsOf(body)).toEqual(['DETERMINISTIC_PATH_FAILED', 'AI_ONLY_UNCORROBORATED', ...AI_ONLY_CONTRADICTED_OPERATION]);
      expect(body.dispatch?.ready).toBe(false);
    });

    test.each(['create', 'conditional', 'banana'])('labelled %s: LOCATION_NOT_GROUNDED', async (label) => {
      const body = await resolve(AI_ONLY_INTENT, uncatalogued(label));

      // `unknown` against the deterministic getIntent is a contradicted operation: issue #378's hold, which refuses override.
      expect(reasonsOf(body)).toEqual(['DETERMINISTIC_PATH_FAILED', 'LOCATION_NOT_GROUNDED', ...AI_ONLY_CONTRADICTED_OPERATION]);
      expect(body.dispatch?.ready).toBe(false);
    });
  });
});

describe('issue #304 item 2: the dispatch gate takes the scope from the catalogue as well as from the result', () => {
  const GET_INTENT_NO_ID = { ...baseOperation, operation: 'getIntent', operationClass: 'read' };
  /** A settled getIntent result that passes every other check of the gate, with the given `inScope` label. */
  const settledGetIntent = (inScope: boolean): IntentResolutionResult =>
    ({ resolved: true, operation: { ...GET_INTENT_NO_ID, inScope, target: { intentId: 'int-7' } } }) as unknown as IntentResolutionResult;

  describe('with a catalogue that holds getIntent out of scope', () => {
    // Every operation of the real catalogue is in scope, so these tests load a copy of it in which getIntent alone is
    // not (INTENT_OPERATION_CATALOGUE is the loader's test override). Written to ./tmp and removed afterwards.
    const fixture = path.join(process.cwd(), 'tmp', `catalogue-getintent-out-of-scope-${process.pid}.openapi.yaml`);
    const previous = process.env.INTENT_OPERATION_CATALOGUE;

    beforeAll(() => {
      const doc = yaml.parse(fs.readFileSync(path.join(process.cwd(), 'catalogue', 'intent-operations.openapi.yaml'), 'utf8')) as { paths: Record<string, Record<string, { operationId?: string; 'x-in-scope'?: boolean }>> };
      for (const pathItem of Object.values(doc.paths)) {
        for (const operation of Object.values(pathItem)) {
          if (operation?.operationId === 'getIntent') operation['x-in-scope'] = false;
        }
      }
      fs.mkdirSync(path.dirname(fixture), { recursive: true });
      fs.writeFileSync(fixture, yaml.stringify(doc));
    });
    afterAll(() => fs.rmSync(fixture, { force: true }));
    beforeEach(() => {
      process.env.INTENT_OPERATION_CATALOGUE = fixture;
      resetOperationCatalogue();
    });
    afterEach(() => {
      if (previous === undefined) delete process.env.INTENT_OPERATION_CATALOGUE;
      else process.env.INTENT_OPERATION_CATALOGUE = previous;
      resetOperationCatalogue();
    });

    test('the premise: getIntent is out of scope and keeps its class; listIntents is still in scope', () => {
      expect(getOperationMeta('getIntent')).toMatchObject({ safetyClass: 'read', inScope: false, requiresTarget: true });
      expect(getOperationMeta('listIntents')?.inScope).toBe(true);
    });

    describe('Negative cases: a label must not dispatch what the catalogue holds out of scope', () => {
      test('an AI-only getIntent with no id that claims inScope true is not dispatch-ready, the same as the honest answer', async () => {
        const honest = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...GET_INTENT_NO_ID, inScope: false })));
        const claiming = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...GET_INTENT_NO_ID, inScope: true })));

        expect(claiming.operation).toMatchObject({ operation: 'getIntent', inScope: true });
        expect(claiming.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
        expect(decisionOf(claiming)).toEqual(decisionOf(honest));
      });

      test('the gate alone: a settled getIntent labelled in scope is not dispatchable', () => {
        expect(evaluateDispatchGate(settledGetIntent(true))).toEqual({ dispatchable: false, catalogueClass: 'read' });
      });
    });

    describe('Positive cases: results that were already withheld or ready are unchanged', () => {
      test.each([['false', false], ['a string (the catalogue value replaces it)', 'yes']])('an AI-only getIntent with no id and inScope %s is withheld', async (_what, inScope) => {
        const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...GET_INTENT_NO_ID, inScope })));

        expect(body.operation?.inScope).toBe(false);
        expect(body.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
      });

      test.each(['what is the status of intent', 'get intent int-7'])('the deterministic path alone ("%s") carries the catalogue scope and is withheld', async (intent) => {
        const body = await resolve(intent, null);

        expect(body.operation).toMatchObject({ operation: 'getIntent', inScope: false });
        expect(body.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
      });

      test('both paths resolve "get intent int-7" and the AI claims inScope true: the deterministic object is kept and withheld', async () => {
        const body = await resolve('get intent int-7', nlpMsAnswering(aiOnlyWith({ ...GET_INTENT_NO_ID, inScope: true, target: { intentId: 'int-7' } })));

        expect(body.operation).toMatchObject({ operation: 'getIntent', inScope: false });
        expect(body.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
      });

      test('listIntents, still in scope, is dispatch-ready on the deterministic path', async () => {
        const body = await resolve(LIST_INTENT, null);

        expect(body.dispatch).toEqual({ ready: true, verdict: expect.any(String) });
      });
    });

    // Issue #326 item 3 (OpenSpec change settle-resolve-intent-open-questions): the withhold by the catalogue's scope writes
    // one info line with the request id and the operation, and changes nothing else. A result labelled out of scope is
    // withheld before the catalogue is read, and is still not logged.
    describe('Logging: a withhold by the catalogue\'s scope is one info line (issue #326 item 3)', () => {
      const OUT_OF_SCOPE_LINE = 'Dispatch withheld: the catalogue holds the operation out of scope';
      const scopeLines = () => vi.mocked(silentLogger.info).mock.calls.filter(([message]) => message === OUT_OF_SCOPE_LINE);

      test('an AI-only getIntent labelled in scope: one line, with the request id and the operation only', async () => {
        const body = await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...GET_INTENT_NO_ID, inScope: true })));

        expect(body.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
        expect(scopeLines()).toEqual([[OUT_OF_SCOPE_LINE, { requestId: 'req-reasoning-summary', operation: 'getIntent' }]]);
      });

      test('the gate alone logs the line when it is given a logger, and decides the same without one', () => {
        const logContext = { logger: silentLogger, requestId: 'req-gate' };

        expect(evaluateDispatchGate(settledGetIntent(true), logContext)).toEqual({ dispatchable: false, catalogueClass: 'read' });
        expect(scopeLines()).toEqual([[OUT_OF_SCOPE_LINE, { requestId: 'req-gate', operation: 'getIntent' }]]);
        expect(evaluateDispatchGate(settledGetIntent(true))).toEqual({ dispatchable: false, catalogueClass: 'read' });
        expect(scopeLines()).toHaveLength(1);
      });

      test.each([
        ['an AI-only getIntent labelled out of scope', () => resolve(AI_ONLY_INTENT, nlpMsAnswering(aiOnlyWith({ ...GET_INTENT_NO_ID, inScope: false })))],
        ['the deterministic path alone ("get intent int-7"), which carries the catalogue\'s scope', () => resolve('get intent int-7', null)],
        ['listIntents, in scope and dispatch-ready', () => resolve(LIST_INTENT, null)],
      ])('%s: no line', async (_what, run) => {
        await run();

        expect(scopeLines()).toEqual([]);
      });
    });
  });

  describe('with the real catalogue (every operation in scope): the label still withholds, so no decision is looser', () => {
    test('a settled getIntent labelled in scope is dispatchable', () => {
      expect(evaluateDispatchGate(settledGetIntent(true))).toEqual({ dispatchable: true, catalogueClass: 'read' });
    });

    test('the same result labelled out of scope is not', () => {
      expect(evaluateDispatchGate(settledGetIntent(false))).toEqual({ dispatchable: false });
    });

    test('an operation the catalogue does not hold is still withheld as OPERATION_NOT_CATALOGUED', () => {
      const result = { resolved: true, operation: { ...GET_INTENT_NO_ID, operation: 'purgeEverything', inScope: true } } as unknown as IntentResolutionResult;

      expect(evaluateDispatchGate(result)).toEqual({ dispatchable: false, withheld: 'OPERATION_NOT_CATALOGUED' });
    });

    test('a dispatchable result writes no scope line (issue #326 item 3)', () => {
      expect(evaluateDispatchGate(settledGetIntent(true), { logger: silentLogger, requestId: 'req-gate' })).toEqual({ dispatchable: true, catalogueClass: 'read' });
      expect(vi.mocked(silentLogger.info).mock.calls.map(([message]) => message)).not.toContain('Dispatch withheld: the catalogue holds the operation out of scope');
    });
  });
});

describe('issue #304 item 3: an AI-written locationStatus never reaches the caller, on any path', () => {
  const STATUS_SHAPES: Array<[string, unknown]> = [
    ['grounded', 'grounded'],
    ['unverified', 'unverified'],
    ['absent', 'absent'],
    ['out of the enum', 'banana'],
    ['a number', 42],
    ['null', null],
  ];
  const aiStatus = (locationStatus: unknown) => ({ entityConfidence: { location: 1, serviceType: 1, spec: 1, locationStatus } });
  const AI_CREATE = { ...baseOperation, operation: 'createIntent', operationClass: 'create' };

  interface AiPath {
    name: string;
    intent: string;
    kb?: { secondDomain?: boolean };
    /** The AI answer, with the extra fields given (none for the honest control). */
    answer: (extra?: Record<string, unknown>) => Record<string, unknown>;
  }
  // The paths on which the result is the AI's own object and the merge does not reconcile it with a resolved
  // deterministic result (reconcileLocationFromRegex runs only when both paths resolved).
  const AI_PATHS: AiPath[] = [
    { name: 'only the AI resolved', intent: AI_ONLY_INTENT, answer: (extra = {}) => aiResolved(extra) },
    {
      name: 'neither resolved, and the AI failure is the one returned',
      intent: AI_ONLY_INTENT,
      answer: (extra = {}) => ({ resolved: false, refinementNeeded: true, guidance: 'Which gateway do you mean?', operation: AI_CREATE, ...extra }),
    },
    {
      name: 'the AI flagged a domain ambiguity and the deterministic path failed (the hard block keeps the AI side)',
      intent: AI_ONLY_INTENT,
      answer: (extra = {}) => ({ resolved: false, ambiguous: true, refinementNeeded: true, candidates: [], operation: AI_CREATE, ...extra }),
    },
    {
      name: 'the deterministic path flagged a domain ambiguity and the AI resolved (the divergence keeps the AI side)',
      intent: 'create surgical slice and load balancing in Sydney',
      kb: { secondDomain: true },
      answer: (extra = {}) => aiResolved(extra),
    },
  ];

  describe.each(AI_PATHS)('$name', (kase) => {
    beforeEach(() => installKb(kase.kb));

    test.each(STATUS_SHAPES)('a status that is %s (%j) is not returned, and the result is the honest answer\'s', async (_what, locationStatus) => {
      const honest = await resolve(kase.intent, nlpMsAnswering(kase.answer()));
      const claiming = await resolve(kase.intent, nlpMsAnswering(kase.answer(aiStatus(locationStatus))));

      expect(claiming.entityConfidence?.locationStatus).toBeUndefined();
      expect(decisionOf(claiming)).toEqual(decisionOf(honest));
      expectSchemaValid(claiming);
    });
  });

  describe('Positive cases: the deterministic status is still returned where the deterministic path computed it', () => {
    test('the AI path failed, so the deterministic result is returned with its own grounded status', async () => {
      const failed = { resolved: false, errors: [{ code: 'VALIDATION_FAILED', reason: 'PARSE_FAILURE', message: 'no JSON', httpStatus: 500 }] };
      const body = await resolve(GROUNDED_INTENT, nlpMsAnswering({ ...failed, ...aiStatus('unverified') }));

      expect(body.entityConfidence?.locationStatus).toBe('grounded');
      expect(reasonsOf(body)).toEqual(['AI_PATH_FAILED']);
      expect(body.dispatch?.ready).toBe(true);
    });

    test('no AI provider: the deterministic status is returned', async () => {
      const body = await resolve(UNVERIFIED_INTENT, null);

      expect(body.entityConfidence?.locationStatus).toBe('unverified');
    });

    test('both paths resolved: the deterministic status replaces the claim, as before', async () => {
      const body = await resolve(UNVERIFIED_INTENT, nlpMsAnswering(aiResolved({ ...aiStatus('grounded'), constraints: { ...(aiResolved().constraints as object), locationId: 'Atlantis' } })));

      expect(body.entityConfidence?.locationStatus).toBe('unverified');
    });
  });

  describe('Logging: one line, the type only', () => {
    const removalLines = () => vi.mocked(silentLogger.info).mock.calls.filter(([message]) => message === 'AI locationStatus removed');

    test('a removed claim is logged once, with the type the AI wrote and never its value', async () => {
      await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiResolved(aiStatus('grounded-by-the-ai'))));

      expect(removalLines()).toEqual([['AI locationStatus removed', { requestId: 'req-reasoning-summary', receivedType: 'string' }]]);
      expect(JSON.stringify(vi.mocked(silentLogger.info).mock.calls)).not.toContain('grounded-by-the-ai');
    });

    test('an answer with no status logs nothing about it', async () => {
      await resolve(AI_ONLY_INTENT, nlpMsAnswering(aiResolved()));

      expect(removalLines()).toEqual([]);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Issue #314 (OpenSpec change one-target-id-rule-and-no-ai-location-check)
//
// Recorded through this harness on `main` before the change (design.md, "Reproduction"): an AI draft operation whose id is
// under intentId, id or specId was asked for a draft id (TARGET_DRAFT_REQUIRED) besides the hold the same id under draftId
// gets (item 1); an AI read whose id is under `id`, with no service type or specification, was dropped as
// INCOMPLETE_AI_RESPONSE, so against a deterministic `delete intent int-7` the delete came back dispatch-ready with a token
// (item 2); with no AI provider, a create in a location the knowledge base does not know came back dispatch-ready with a
// token, where the AI-failure fallback holds it with LOCATION_NOT_GROUNDED (item 3). Item 4, an empty AI location, is held
// everywhere and is pinned as it is. In every pair the key of the id, or whether an AI answered, is the only difference.
// ═══════════════════════════════════════════════════════════════════════════

const EMPTY_LOCATION = { constraints: { ...(aiResolved().constraints as object), locationId: '' } };

describe('issue #314 item 1: TARGET_DRAFT_REQUIRED reads the target id the way the dispatcher does', () => {
  const DRAFT_ID = 'draft-77';
  const DRAFT_OPERATIONS = [
    { ...baseOperation, operation: 'submitExistingDraft', operationClass: 'conditional' },
    { ...baseOperation, service: 'id-ms', operation: 'authorSpecDraft', operationClass: 'conditional' },
  ];
  // The branches on which the AI's operation object survives the merge, so its target reaches the renegotiation.
  const BRANCHES = [
    { name: 'only the AI resolved', intent: AI_ONLY_INTENT, extra: {} },
    { name: 'only the AI resolved, with an empty location', intent: AI_ONLY_INTENT, extra: EMPTY_LOCATION },
    { name: 'the deterministic path resolved deleteIntent int-7', intent: 'delete intent int-7', extra: {} },
    { name: 'the deterministic path resolved listIntents', intent: LIST_INTENT, extra: {} },
  ];

  describe.each(DRAFT_OPERATIONS)('$operation', (draftOperation) => {
    describe.each(BRANCHES)('$name', ({ intent, extra }) => {
      const answer = (target?: Record<string, string>) =>
        nlpMsAnswering(aiResolved({ operation: { ...draftOperation, ...(target ? { target } : {}) }, ...extra }));

      test('the premise: with no id it is asked for a draft id; with the id under draftId it is held by another warning', async () => {
        const noId = await resolve(intent, answer());
        const control = await resolve(intent, answer({ draftId: DRAFT_ID }));

        expect(noId).toMatchObject({ renegotiationReason: 'TARGET_DRAFT_REQUIRED', dispatch: { ready: false } });
        expect(control.renegotiationReason).toBeUndefined();
        expect(control.dispatch?.ready).toBe(false);
        expect(control.dispatch?.confirmationToken).toBeUndefined();
      });

      test.each(['intentId', 'id', 'specId'])('the id under %s is not asked for again, and gets the decision of the same id under draftId', async (key) => {
        const control = await resolve(intent, answer({ draftId: DRAFT_ID }));
        const body = await resolve(intent, answer({ [key]: DRAFT_ID }));

        expect(body.operation?.target).toEqual({ [key]: DRAFT_ID });
        expect(decisionOf(body)).toEqual(decisionOf(control));
      });
    });
  });

  test.each(['intentId', 'id'])('both paths resolve the same authorSpecDraft: the deterministic target replaces an id under %s, as before', async (key) => {
    const body = await resolve(AUTHOR_SPEC_DRAFT_INTENT, nlpMsAnswering(aiAuthorSpecDraft(undefined, { operation: { ...AUTHOR_SPEC_DRAFT, target: { [key]: 'ispec-edge-001' } } })));

    expect(body.operation?.target).toEqual({ draftId: 'ispec-edge-001' });
    expect(body.renegotiationReason).toBeUndefined();
  });

  test('the deterministic path alone still asks for the draft id of "submit existing draft"', async () => {
    const body = await resolve('submit existing draft', null);

    expect(body).toMatchObject({ renegotiationReason: 'TARGET_DRAFT_REQUIRED', dispatch: { ready: false } });
  });
});

describe('issue #314 item 2: the read exemption counts an id under `id`, as the dispatcher does', () => {
  // A read answer that carries its operation and nothing else (no service type, no specification), so the exemption alone
  // decides whether the AI's answer is heard.
  const readAnswer = (operation: string, target: Record<string, string>) =>
    nlpMsAnswering(aiOperationOnly({ ...baseOperation, operation, operationClass: 'read', target }));
  const READS = [
    { operation: 'getIntent', key: 'intentId' },
    { operation: 'getDraft', key: 'draftId' },
  ];
  const DETERMINISTIC_SIDES = [
    { name: 'the deterministic path failed (only the AI resolved)', intent: AI_ONLY_INTENT },
    { name: 'the deterministic path resolved deleteIntent int-7 (a divergence)', intent: 'delete intent int-7' },
    { name: 'the deterministic path resolved the same getIntent int-7', intent: 'get intent int-7' },
    { name: 'the deterministic path resolved listIntents', intent: LIST_INTENT },
  ];

  describe.each(READS)('$operation', ({ operation, key }) => {
    test.each(DETERMINISTIC_SIDES)('$name: the id under `id` gets the decision of the same id under the read\'s own key', async ({ intent }) => {
      const control = await resolve(intent, readAnswer(operation, { [key]: 'int-7' }));
      const body = await resolve(intent, readAnswer(operation, { id: 'int-7' }));

      expect(decisionOf(body)).toEqual(decisionOf(control));
      expect(reasonsOf(body)).not.toContain('AI_PATH_FAILED');
    });
  });

  test('the stricter hold: against "delete intent int-7" the AI read is a divergence, not a dispatch-ready delete', async () => {
    const body = await resolve('delete intent int-7', readAnswer('getIntent', { id: 'int-7' }));

    expect(body.operation).toMatchObject({ operation: 'getIntent', target: { id: 'int-7' } });
    expect(reasonsOf(body)).toEqual(['OPERATION_DIVERGENCE']);
    expect(body.dispatch?.ready).toBe(false);
    expect(body.dispatch?.confirmationToken).toBeUndefined();
  });

  test('only the AI resolved: the read keeps its id under `id` and is held by the provenance backstop, not asked for an id', async () => {
    const body = await resolve(AI_ONLY_INTENT, readAnswer('getIntent', { id: 'int-7' }));

    expect(body.operation).toMatchObject({ operation: 'getIntent', target: { id: 'int-7' } });
    expect(reasonsOf(body)).toEqual(['DETERMINISTIC_PATH_FAILED', 'AI_ONLY_UNCORROBORATED']);
    expect(body.renegotiationReason).toBeUndefined();
    expect(body.dispatch?.ready).toBe(false);
  });

  test('a read with no id under any key is still incomplete: the AI path is reported failed', async () => {
    const body = await resolve('get intent int-7', readAnswer('getIntent', {}));

    expect(reasonsOf(body)).toContain('AI_PATH_FAILED');
  });
});

describe('issue #314 item 3: with no AI provider the deterministic result gets the location-grounding check the AI-failure fallbacks get', () => {
  const groundingWarning = (body: Awaited<ReturnType<typeof resolve>>) => body.warnings?.find((w) => w.reason === 'LOCATION_NOT_GROUNDED');
  const UNVERIFIED_REQUESTS = [
    UNVERIFIED_INTENT,
    'create surgical slice at Atlantis Hospital',
    'create surgical slice in western sydney',
    'create a draft surgical slice in Atlantis',
  ];

  describe('Negative cases: an unverified location is held, as when the AI provider fails', () => {
    test.each(UNVERIFIED_REQUESTS)('"%s": LOCATION_NOT_GROUNDED, not dispatch-ready, no token', async (intent) => {
      const noAi = await resolve(intent, null);
      const aiFailed = await resolve(intent, nlpMsRejecting());

      expect(noAi.entityConfidence?.locationStatus).toBe('unverified');
      expect(groundingWarning(noAi)).toEqual(groundingWarning(aiFailed));
      expect(reasonsOf(noAi)).toEqual(reasonsOf(aiFailed).filter((reason) => reason !== 'AI_PATH_FAILED'));
      expect({ ...decisionOf(noAi), warnings: [] }).toEqual({ ...decisionOf(aiFailed), warnings: [] });
      expect(noAi.dispatch?.ready).toBe(false);
      expect(noAi.dispatch?.confirmationToken).toBeUndefined();
    });

    test('a request with no verb in such a location gains the warning beside the hold it already had', async () => {
      const body = await resolve('surgical slice in Atlantis', null);

      expect(body.renegotiationReason).toBe('OPERATION_UNDETERMINED');
      expect(reasonsOf(body)).toContain('LOCATION_NOT_GROUNDED');
      expect(body.dispatch?.ready).toBe(false);
    });
  });

  describe('Positive cases: results the check does not apply to are unchanged', () => {
    test('a grounded location is dispatch-ready with a token and no warning', async () => {
      const body = await resolve(GROUNDED_INTENT, null);

      expect(reasonsOf(body)).toEqual([]);
      expect(body.dispatch?.ready).toBe(true);
      expect(body.dispatch?.confirmationToken).toEqual(expect.any(String));
    });

    test.each(['show me intent int-1 in Atlantis', 'delete intent int-7 in Atlantis'])('a read or delete that mentions an unknown location is dispatch-ready: "%s"', async (intent) => {
      const body = await resolve(intent, null);

      expect(reasonsOf(body)).toEqual([]);
      expect(body.dispatch?.ready).toBe(true);
    });

    test('a spec-draft activation, which names no location, is dispatch-ready with a token', async () => {
      const body = await resolve(AUTHOR_SPEC_DRAFT_INTENT, null);

      expect(reasonsOf(body)).toEqual([]);
      expect(body.dispatch?.ready).toBe(true);
      expect(body.dispatch?.confirmationToken).toEqual(expect.any(String));
    });
  });
});

describe('issue #314 item 4: an empty AI location skips the grounding warning, and releases nothing', () => {
  const answerWithEmptyLocation = (overrides: Record<string, unknown> = {}) => nlpMsAnswering(aiResolved({ ...EMPTY_LOCATION, ...overrides }));
  const HELD = [
    { name: 'only the AI resolved a create', intent: AI_ONLY_INTENT, gatedBy: 'AI_ONLY_UNCORROBORATED' },
    { name: 'both resolved a create, the deterministic location grounded', intent: GROUNDED_INTENT, gatedBy: 'LOCATION_DIVERGENCE' },
    { name: 'both resolved a create, the deterministic location unverified', intent: UNVERIFIED_INTENT, gatedBy: 'LOCATION_DIVERGENCE' },
    { name: 'the operations diverge', intent: 'delete intent int-7', gatedBy: 'OPERATION_DIVERGENCE' },
    { name: 'the deterministic path flags a domain ambiguity', intent: 'create surgical slice and load balancing in Sydney', kb: { secondDomain: true }, gatedBy: 'DOMAIN_AMBIGUITY_DIVERGENCE' },
  ];

  test.each(HELD)('$name: held by $gatedBy, no token', async ({ intent, kb, gatedBy }) => {
    installKb(kb);
    const body = await resolve(intent, answerWithEmptyLocation());

    expect(reasonsOf(body)).toContain(gatedBy);
    expect(body.dispatch?.ready).toBe(false);
    expect(body.dispatch?.confirmationToken).toBeUndefined();
  });

  test('both resolved a spec-draft activation, for which the deterministic path names no location: the deterministic path\'s own result', async () => {
    const deterministicAlone = await resolve(AUTHOR_SPEC_DRAFT_INTENT, null);
    const body = await resolve(AUTHOR_SPEC_DRAFT_INTENT, answerWithEmptyLocation({ operation: AUTHOR_SPEC_DRAFT }));

    expect(decisionOf(body)).toEqual(decisionOf(deterministicAlone));
    expect(body.dispatch?.confirmationBody).toEqual(deterministicAlone.dispatch?.confirmationBody);
    expect(body.dispatch?.confirmationBody).toMatchObject({
      method: 'PATCH',
      path: '/intentManagement/v5/intentSpecification/draft/ispec-edge-001',
      requestBody: { lifecycleStatus: 'ACTIVE' },
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Issue #326 (OpenSpec change settle-resolve-intent-open-questions), items 2 and 4
//
// Recorded through this harness on `main` at c6ca6fd0 before the change (design.md, "Reproduction"): both paths resolve
// "create surgical slice in Sydney" to the same knowledge-base alias, but an AI answer with no `entityConfidence`, or one
// the ingress check removed, came back with no `entityConfidence`, LOCATION_NOT_GROUNDED and dispatch withheld, where the
// same answer with its numbers is dispatch-ready (item 2). A ready result carries the AI's own overall `confidence`, 0.7
// in the probe; the decision is no behaviour change, so it is pinned as it is (item 4).
// ═══════════════════════════════════════════════════════════════════════════

/** The AI answer of aiResolved with the overrides given, and no `entityConfidence` at all. */
const aiWithoutNumbers = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const answer = aiResolved(overrides);
  delete answer.entityConfidence;
  return answer;
};
const withLocation = (locationId: string) => ({ constraints: { ...(aiResolved().constraints as object), locationId } });

describe('issue #326 item 2: an AI answer with no entity numbers does not unground a location the deterministic path grounded', () => {
  const CARRIED_LINE = 'Deterministic location grounding carried onto an AI answer without entity numbers';
  const carriedLines = () => vi.mocked(silentLogger.info).mock.calls.filter(([message]) => message === CARRIED_LINE);

  describe('Positive cases: the same grounded locationId on both paths carries the deterministic status', () => {
    test.each([
      ['the AI wrote no entityConfidence', () => aiWithoutNumbers()],
      ['the AI wrote one that is not an object, removed when the answer came in', () => aiResolved({ entityConfidence: 'high' })],
    ])('%s: the deterministic numbers and status, no LOCATION_NOT_GROUNDED, ready with a token', async (_what, answer) => {
      const deterministicAlone = await resolve(GROUNDED_INTENT, null);
      const honest = await resolve(GROUNDED_INTENT, nlpMsAnswering(aiResolved()));
      const body = await resolve(GROUNDED_INTENT, nlpMsAnswering(answer()));

      expect(body.entityConfidence).toEqual({ location: 1, serviceType: 1, spec: 1, locationStatus: 'grounded' });
      expect(body.entityConfidence).toEqual(deterministicAlone.entityConfidence);
      expect(reasonsOf(body)).not.toContain('LOCATION_NOT_GROUNDED');
      expect(body.dispatch?.ready).toBe(true);
      expect(body.dispatch?.confirmationToken).toEqual(expect.any(String));
      // No looser than the deterministic path's own answer, and the same as the honest answer with its numbers.
      expect(decisionOf(body)).toEqual(decisionOf(deterministicAlone));
      expect(decisionOf(body)).toEqual(decisionOf(honest));
      expectSchemaValid(body);
    });

    test('one log line says so, with the request id only; an answer with its numbers logs nothing about it', async () => {
      await resolve(GROUNDED_INTENT, nlpMsAnswering(aiResolved()));
      expect(carriedLines()).toEqual([]);

      await resolve(GROUNDED_INTENT, nlpMsAnswering(aiWithoutNumbers()));
      expect(carriedLines()).toEqual([[CARRIED_LINE, { requestId: 'req-reasoning-summary' }]]);
    });
  });

  describe('Negative cases: every near miss stays held, as before', () => {
    const HELD = [
      { name: 'a different location (the deterministic path grounded Sydney, the AI named Melbourne)', intent: GROUNDED_INTENT, answer: () => aiWithoutNumbers(withLocation('AU-VIC-MEL-REG-001')), also: 'LOCATION_DIVERGENCE' },
      { name: 'an ungrounded location (the deterministic status is unverified)', intent: UNVERIFIED_INTENT, answer: () => aiWithoutNumbers(withLocation('Atlantis')), also: undefined },
      { name: 'an unresolved deterministic result (only the AI resolved)', intent: GROUNDED_INTENT, kb: { emptyPasses: 99 }, answer: () => aiWithoutNumbers(), also: 'DETERMINISTIC_PATH_FAILED' },
      { name: 'a deterministic result with no status (a spec-draft activation)', intent: AUTHOR_SPEC_DRAFT_INTENT, answer: () => aiWithoutNumbers({ operation: AUTHOR_SPEC_DRAFT, requestBody: { lifecycleStatus: 'ACTIVE' } }), also: undefined },
    ];

    test.each(HELD)('$name: LOCATION_NOT_GROUNDED, no status, not ready, no token', async ({ intent, kb, answer, also }) => {
      installKb(kb);
      const body = await resolve(intent, nlpMsAnswering(answer()));

      expect(body.entityConfidence).toBeUndefined();
      expect(reasonsOf(body)).toContain('LOCATION_NOT_GROUNDED');
      if (also) expect(reasonsOf(body)).toContain(also);
      expect(body.dispatch?.ready).toBe(false);
      expect(body.dispatch?.confirmationToken).toBeUndefined();
      expect(carriedLines()).toEqual([]);
    });

    // No number is invented (OpenSpec check-ai-confidence-numbers-at-ingress D4): the deterministic serviceType and spec numbers
    // describe the deterministic service, so they stand in only where the AI named the same one. When it named another, the
    // object cannot be complete and the result stays held (design D2: the stricter side of the decision).
    // Since issue #347 (OpenSpec hold-on-contradicted-verification) the deterministic service type contradicts the AI's, so the
    // answer WITH its numbers is held as well, by VERIFICATION_CONTRADICTED alone; without them it carries both holds.
    test('the same location, but the AI named another service type: no complete numbers, so it stays held', async () => {
      const otherService = { constraints: { ...(aiResolved().constraints as object), serviceType: 'load-balancing' } };
      const withNumbers = await resolve(GROUNDED_INTENT, nlpMsAnswering(aiResolved(otherService)));
      const body = await resolve(GROUNDED_INTENT, nlpMsAnswering(aiWithoutNumbers(otherService)));

      expect(withNumbers.dispatch?.ready).toBe(false);
      expect(withNumbers.dispatch?.confirmationToken).toBeUndefined();
      expect(reasonsOf(withNumbers)).toEqual(['VERIFICATION_CONTRADICTED']);
      expect(body.entityConfidence).toBeUndefined();
      expect(reasonsOf(body)).toContain('LOCATION_NOT_GROUNDED');
      expect(reasonsOf(body)).toContain('VERIFICATION_CONTRADICTED');
      expect(body.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
    });
  });
});

describe('issue #326 item 4: a ready result\'s confidence is the AI\'s own number and does not decide readiness (no behaviour change)', () => {
  test('a low AI service-type number gives a low overall confidence on a dispatch-ready result, with the same decision as 1.0', async () => {
    const low = await resolve(GROUNDED_INTENT, nlpMsAnswering(aiResolved({ confidence: 0.7, entityConfidence: { location: 1, serviceType: 0.7, spec: 1 } })));
    const high = await resolve(GROUNDED_INTENT, nlpMsAnswering(aiResolved()));

    expect(low.confidence).toBe(0.7);
    expect(high.confidence).toBe(1);
    expect(low.dispatch?.ready).toBe(true);
    expect(low.dispatch?.confirmationToken).toEqual(expect.any(String));
    expect(decisionOf(low)).toEqual(decisionOf(high));
  });
});
