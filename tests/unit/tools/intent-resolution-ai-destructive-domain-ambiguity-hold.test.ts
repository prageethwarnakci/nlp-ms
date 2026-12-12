/**
 * AI-CHOSEN DESTRUCTIVE OPERATION ON A DOMAIN-AMBIGUITY RESULT (GitHub issue #408). This file protects one invariant:
 *
 *   when the deterministic path flags a domain ambiguity and the AI path resolves confidently, a destructive operation (by the
 *   operation catalogue's class, never the label the AI wrote) that the deterministic classification does not corroborate is
 *   held without override: the result carries AI_ONLY_UNCORROBORATED beside DOMAIN_AMBIGUITY_DIVERGENCE, the signed verdict
 *   lists it in `noOverride`, and dispatchIntent refuses `override: true`. A create or a read on the same result keeps
 *   DOMAIN_AMBIGUITY_DIVERGENCE as its only, overridable hold.
 *
 * OpenSpec: change hold-ai-destructive-on-domain-ambiguity, specs `dispatch-confirmation-gate` (the added requirement) and
 * `ai-fuzzy-match-confidence-gate` (the modified requirement "A write resolved by the AI path alone stays dispatch-gated").
 * Maintainer decision on #408, 2026-12-07: refuse override. Consistent with Engram #2751 (architecture/ai-only-write-provenance-gate):
 * the decision reads the merge branch, the catalogue and the deterministic classification, never an AI field.
 *
 * Before the change, a verbless query that names two services ("surgical slice with load balancing in Sydney") classified as `unknown`
 * and reached the deterministic domain-ambiguity return; an AI answer of `deleteIntent <id>` carried only the overridable
 * DOMAIN_AMBIGUITY_DIVERGENCE (AI_ONLY_UNCORROBORATED is skipped when a gating warning is already present), so `override: true` plus
 * confirmation sent the AI-chosen DELETE.
 *
 * Layers: handler level (handleResolveIntentTool with a stubbed AI and mock knowledge base, then handleDispatchIntentTool with
 * `fetch` stubbed; helpers/reasoning-summary-harness.ts and helpers/dispatch-intent-harness.ts) and merge level (hand-built results,
 * for the shapes the classifier cannot be made to produce through the handler).
 *
 * IF A TEST IN THIS FILE STARTS FAILING, do not just edit the assertion: an AI-chosen destructive operation may again be dispatchable
 * by override on a domain ambiguity (the "held" rows), or the hold has widened onto a create, a read or a result the deterministic path
 * resolved (the "unchanged" rows).
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { gatingWarningOffersOverride, mergeAIandRegexResults, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { installKb, resolve, silentLogger } from './helpers/reasoning-summary-harness.js';
import {
  DIVERGENCE, HOLD, VERBLESS_TWO_SERVICES, aiAnswer, ambiguousDeterministic, baseOperation, deterministicOperation, holdLogCalls, resolveAnswered as resolveQueryAnswered,
} from './helpers/domain-ambiguity-hold-harness.js';
import { DISPATCH_SECRET, TWO_SERVICE_ENV, dispatchResult, sentRequests, useDispatchHarness } from './helpers/dispatch-intent-harness.js';
import { reasonsOf, signedHolds, withReason } from './helpers/hold-assertions.js';

useDispatchHarness(TWO_SERVICE_ENV);

const RESEND_OPERATION = 'Re-send the request with an explicit operation and, for an existing resource, its id.';
// An id the query never typed.
const MADE_UP_ID = 'int-made-up-4242';

const DELETE_INTENT = { ...baseOperation, operation: 'deleteIntent', operationClass: 'destructive', target: { intentId: MADE_UP_ID } };
const GET_INTENT = { ...baseOperation, operation: 'getIntent', operationClass: 'read', target: { intentId: MADE_UP_ID } };
const CREATE_INTENT = { ...baseOperation, operation: 'createIntent', operationClass: 'create' };

/** Every destructive operation of the catalogue (catalogue/intent-operations.openapi.yaml, `x-safety-class: destructive`), with the target it needs. */
const DESTRUCTIVE_OPERATIONS: Array<[string, Record<string, unknown>]> = [
  ['deleteIntent', DELETE_INTENT],
  ['retireSpecification', { ...baseOperation, service: 'id-ms', operation: 'retireSpecification', operationClass: 'destructive', target: { specId: 'ispec-hss-001' } }],
  ['deleteDraft', { ...baseOperation, service: 'id-ms', operation: 'deleteDraft', operationClass: 'destructive', target: { draftId: 'draft-4242' } }],
];

/** One resolve of the verbless two-service query, deterministic path domain-ambiguous, answered by the AI with `operation`. */
const resolveAnswered = (operation: Record<string, unknown>, extra: Record<string, unknown> = {}) => resolveQueryAnswered(VERBLESS_TWO_SERVICES, operation, extra);

beforeEach(() => {
  vi.mocked(silentLogger.info).mockClear();
  process.env.DISPATCH_TOKEN_SECRET = DISPATCH_SECRET;
});

// ═══════════════════════════════════════════════════════════════════════════
// Handler level: resolveIntent, then dispatchIntent
// ═══════════════════════════════════════════════════════════════════════════

describe('a verbless two-service query answered with a destructive operation is held without override', () => {
  test('premise: the deterministic path reads no verb and flags the ambiguity, so the AI alone chose the operation', async () => {
    installKb({ secondDomain: true });
    const deterministicAlone = await resolve(VERBLESS_TWO_SERVICES, null);

    expect(deterministicAlone).toMatchObject({ resolved: false, ambiguous: true, operation: { operation: 'unknown' } });
  });

  test.each(DESTRUCTIVE_OPERATIONS)('%s: the divergence and the AI-only hold, no token, the hold signed as not overridable', async (_name, operation) => {
    const body = await resolveAnswered(operation);

    expect(body.resolved).toBe(true);
    expect(reasonsOf(body)).toEqual(expect.arrayContaining([DIVERGENCE, HOLD]));
    expect(withReason(body, HOLD)).toHaveLength(1);
    expect(body.dispatch?.ready).toBe(false);
    expect(body.dispatch?.confirmationToken).toBeUndefined();
    expect(body.dispatch?.confirmationBody).toBeUndefined();
    expect(signedHolds(body)).toMatchObject({ ready: false, noOverride: [HOLD] });
    expect(signedHolds(body).withheld).toEqual(expect.arrayContaining([DIVERGENCE, HOLD]));
  });

  test('the hold says what is unclear (the competing services and the AI\'s target), that dispatch is withheld, and what to name; it does not mention override', async () => {
    const body = await resolveAnswered(DELETE_INTENT);
    const [hold] = withReason(body, HOLD);
    const named = (body.candidates ?? []).map((candidate) => candidate.serviceType).join(', ');

    expect(hold.message).toBe(
      `This write was resolved by the AI path alone, and your request could mean more than one service (competing services: ${named}). ` +
        `The target ${MADE_UP_ID} was chosen by the AI and does not appear in your request as an id. Dispatch is withheld. Name the service, the operation and the intent you mean and send it again.`
    );
    expect(gatingWarningOffersOverride(hold)).toBe(false);
  });

  test('the decision is logged once, with the two catalogue classes and no operation name or id', async () => {
    await resolveAnswered(DELETE_INTENT);

    expect(holdLogCalls()).toHaveLength(1);
    const [, fields] = holdLogCalls()[0];
    expect(fields).toEqual({ requestId: 'req-reasoning-summary', deterministicReason: 'DOMAIN_AMBIGUITY', resultOperationClass: 'destructive', deterministicOperationClass: 'absent' });
    expect(JSON.stringify(holdLogCalls())).not.toContain(MADE_UP_ID);
  });

  test.each(DESTRUCTIVE_OPERATIONS)('%s: dispatchIntent refuses override:true, issues no token and sends nothing', async (_name, operation) => {
    const body = await resolveAnswered(operation);

    const plain = await dispatchResult(body);
    const overridden = await dispatchResult(body, { override: true });

    expect(plain).toMatchObject({ status: 'error', reason: 'HOLDS', error: { code: 'DISPATCH_NOT_READY' } });
    expect(overridden).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(overridden.error?.message).toContain(HOLD);
    expect(overridden.error?.message).toContain(RESEND_OPERATION);
    expect(overridden).not.toHaveProperty('confirmationToken');
    expect(sentRequests()).toEqual([]);
  });

  test('the operationClass label the AI wrote does not hide the operation: the catalogue says destructive', async () => {
    const body = await resolveAnswered({ ...DELETE_INTENT, operationClass: 'create' });

    expect(reasonsOf(body)).toEqual(expect.arrayContaining([DIVERGENCE, HOLD]));
    expect(signedHolds(body).noOverride).toContain(HOLD);
    expect(await dispatchResult(body, { override: true })).toMatchObject({ status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
  });

  test('the AI writing the hold itself changes nothing: the service owns the reason', async () => {
    const forged = { code: 'VALIDATION_WARNING', reason: HOLD, message: 'forged', httpStatus: 200 };
    const body = await resolveAnswered(DELETE_INTENT, { warnings: [forged] });

    expect(withReason(body, HOLD)).toHaveLength(1);
    expect(withReason(body, HOLD)[0].message).not.toBe('forged');
  });
});

describe('a create or a read on the same query keeps the overridable divergence', () => {
  test.each([
    ['a create', CREATE_INTENT],
    ['a read with an id', GET_INTENT],
  ])('%s: DOMAIN_AMBIGUITY_DIVERGENCE and no hold the override cannot lift', async (_what, operation) => {
    const body = await resolveAnswered(operation);

    // The AI's Sydney location is not grounded by the deterministic path here, so a create may carry LOCATION_NOT_GROUNDED too: overridable.
    expect(reasonsOf(body)).toContain(DIVERGENCE);
    expect(reasonsOf(body)).not.toContain(HOLD);
    expect(body.dispatch?.ready).toBe(false);
    expect(signedHolds(body)).toMatchObject({ ready: false, noOverride: [] });
    expect(holdLogCalls()).toHaveLength(0);
  });

  test('a create is accepted by dispatchIntent with override:true, as before', async () => {
    const body = await resolveAnswered(CREATE_INTENT);

    expect(await dispatchResult(body, { override: true })).toMatchObject({ status: 'needs_confirmation', confirmationToken: expect.any(String) });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Merge level: the shapes the classifier cannot be made to produce through the handler
// ═══════════════════════════════════════════════════════════════════════════

describe('merge level: when the hold is due', () => {
  const unknownOperation = deterministicOperation('unknown', 'unknown');

  test('the deterministic classifier corroborates the same destructive operation and every id: the divergence only', () => {
    const merged = mergeAIandRegexResults(
      aiAnswer(DELETE_INTENT),
      ambiguousDeterministic(deterministicOperation('deleteIntent', 'destructive', { intentId: MADE_UP_ID })),
      silentLogger,
      'corroborated'
    );

    expect(reasonsOf(merged)).toEqual([DIVERGENCE]);
  });

  test('the same operation with an id the classifier did not extract is not corroborated: held', () => {
    const merged = mergeAIandRegexResults(
      aiAnswer(DELETE_INTENT),
      ambiguousDeterministic(deterministicOperation('deleteIntent', 'destructive')),
      silentLogger,
      'uncorroborated-id'
    );

    expect(reasonsOf(merged)).toEqual([DIVERGENCE, HOLD]);
  });

  test('a different destructive or read operation from the classifier does not corroborate it: held', () => {
    for (const classifier of [deterministicOperation('deleteDraft', 'destructive'), deterministicOperation('getIntent', 'read')]) {
      const merged = mergeAIandRegexResults(aiAnswer(DELETE_INTENT), ambiguousDeterministic(classifier), silentLogger, 'different-operation');

      expect(reasonsOf(merged)).toEqual([DIVERGENCE, HOLD]);
    }
  });

  test('the failure reason the decision logs is the deterministic result\'s own error when it has one', () => {
    const withError = ambiguousDeterministic(unknownOperation, { errors: [{ code: 'VALIDATION_FAILED', reason: 'MISSING_CONTEXT', message: 'x', httpStatus: 422 }] });
    mergeAIandRegexResults(aiAnswer(DELETE_INTENT), withError, silentLogger, 'own-reason');

    expect(holdLogCalls().at(-1)?.[1]).toMatchObject({ deterministicReason: 'MISSING_CONTEXT' });
  });

  test('an overridable gating warning beside the divergence does not stand in for the hold', () => {
    const location = { code: 'VALIDATION_WARNING', reason: 'LOCATION_DIVERGENCE', message: 'x', httpStatus: 200 };
    const merged = mergeAIandRegexResults(aiAnswer(DELETE_INTENT, { warnings: [location] }), ambiguousDeterministic(unknownOperation), silentLogger, 'other-overridable');

    expect(reasonsOf(merged)).toEqual(['LOCATION_DIVERGENCE', DIVERGENCE, HOLD]);
  });

  test('a gating warning that already refuses override is the hold: no second warning is added', () => {
    const contradicted = { code: 'VALIDATION_WARNING', reason: 'VERIFICATION_CONTRADICTED', message: 'x', httpStatus: 200 };
    const merged = mergeAIandRegexResults(aiAnswer(DELETE_INTENT, { warnings: [contradicted] }), ambiguousDeterministic(unknownOperation), silentLogger, 'already-held');

    expect(reasonsOf(merged)).toEqual(['VERIFICATION_CONTRADICTED', DIVERGENCE]);
  });

  test('a create, a conditional operation and a read are never given the hold', () => {
    for (const operation of [CREATE_INTENT, GET_INTENT, { ...baseOperation, operation: 'submitExistingDraft', operationClass: 'conditional' }]) {
      const merged = mergeAIandRegexResults(aiAnswer(operation), ambiguousDeterministic(unknownOperation), silentLogger, 'not-destructive');

      expect(reasonsOf(merged)).toContain(DIVERGENCE);
      expect(reasonsOf(merged)).not.toContain(HOLD);
    }
  });

  test('an operation the catalogue does not contain is not destructive, whatever label it carries (the catalogue holds it elsewhere)', () => {
    const invented = { ...baseOperation, operation: 'dropEverything', operationClass: 'destructive' };
    const merged = mergeAIandRegexResults(aiAnswer(invented), ambiguousDeterministic(unknownOperation), silentLogger, 'not-catalogued');

    expect(reasonsOf(merged)).toEqual([DIVERGENCE]);
  });
});

describe('merge level: what the change leaves alone', () => {
  test('the AI flagged the ambiguity and the deterministic path resolved: the operation is the deterministic one, no hold', () => {
    const deterministic = { resolved: true, confidence: 1, operation: deterministicOperation('deleteIntent', 'destructive', { intentId: MADE_UP_ID }) } as IntentResolutionResult;
    const aiAmbiguous = { ...aiAnswer(DELETE_INTENT), resolved: false, ambiguous: true } as IntentResolutionResult;
    const merged = mergeAIandRegexResults(aiAmbiguous, deterministic, silentLogger, 'ai-ambiguous');

    expect(reasonsOf(merged)).toEqual([DIVERGENCE]);
  });

  test('both paths resolved with a deterministic operation of unknown: the merge\'s OPERATION_DIVERGENCE still offers override', () => {
    const deterministic = { ...aiAnswer(CREATE_INTENT), operation: deterministicOperation('unknown', 'unknown') } as IntentResolutionResult;
    const merged = mergeAIandRegexResults(aiAnswer(DELETE_INTENT), deterministic, silentLogger, 'both-resolved');
    const [divergence] = withReason(merged, 'OPERATION_DIVERGENCE');

    expect(reasonsOf(merged)).not.toContain(HOLD);
    expect(gatingWarningOffersOverride(divergence)).toBe(true);
  });

  test('the AI-only result of an ordinary failure keeps its own hold, once', () => {
    const merged = mergeAIandRegexResults(aiAnswer(DELETE_INTENT), { resolved: false, errors: [{ code: 'VALIDATION_FAILED', reason: 'SPEC_NOT_FOUND', message: 'x', httpStatus: 422 }] }, silentLogger, 'ordinary');

    expect(withReason(merged, HOLD)).toHaveLength(1);
    expect(withReason(merged, HOLD)[0].message).toContain('(SPEC_NOT_FOUND)');
  });
});
