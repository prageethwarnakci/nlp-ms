/**
 * A delete that names a report or a specification is not deleteIntent, and the classifier keeps the case of the ids it reads
 * (GitHub issue #343).
 *
 * OpenSpec change: refuse-undeletable-deletes-and-keep-id-case (capability dispatch-confirmation-gate)
 *
 * Before this change, on main at aa3a56c2:
 *  - classifyOperation's destructive branch took the id after "intent" and returned deleteIntent with confidence 1 for any text with
 *    a delete verb, so "delete report rep-2 of intent int-1" became a confirmation to delete the whole intent int-1. No operation
 *    deletes a report (the catalogue's IC-MS surface has none), and none the classifier names deletes a specification.
 *  - every id was read from the lowercased text, so "get intent INT-ABC123" carried `int-abc123`. The IC-MS/ID-MS contract types
 *    every id as a plain string with no pattern (catalogue/intent-operations.openapi.yaml), and the stub IC-MS issues report ids
 *    such as `IR-<uuid>-001`, so a lowercased id can name nothing, or another resource.
 *
 * This file pins:
 *  - CLASSIFIER: the four texts of the issue and "delete intent int-1"; a delete that names a report or a specification is the
 *    `unknown` operation with reason `unsupported`, confidence 0, no target and a confidenceReason that names what was asked; every
 *    delete that names neither is deleteIntent as before; every extracted id keeps the case the user typed, on every branch.
 *  - RESOLVE: such a delete is never dispatch-ready, never asks the AI (whose answer could only be deleteIntent or another
 *    operation the text does not ask for), never searches the knowledge base, and its guidance is the classifier's reason; a
 *    delete of an intent and a read with a mixed-case id are ready as before, with the id as typed.
 *  - DISPATCH: the refused delete cannot be dispatched, with or without override, and nothing is sent; the mixed-case ids reach
 *    the request path as typed.
 *
 * Layers: the classifier (pure), handleResolveIntentTool (reasoning-summary harness: stubbed AI, canned knowledge base) and
 * handleDispatchIntentTool (dispatch harness: fetch stubbed, both services set).
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { searchKnowledgeBase } from '../../../src/tools/manage-knowledge.js';
import { classifyOperation } from '../../../src/tools/operation-classifier.js';
import { aiResolved, installKb, nlpMsAnswering, resolve } from './helpers/reasoning-summary-harness.js';
import * as harness from './helpers/dispatch-intent-harness.js';

const { IC_MS_URL, dispatchResult: dispatch, sentRequests: sent } = harness;
const BASE = '/intentManagement/v5';

harness.useDispatchHarness(harness.TWO_SERVICE_ENV);

beforeEach(() => {
  installKb();
});

/** The classification of a delete that names something no operation deletes: nothing to dispatch, and why. */
function refusedDelete(noun: 'report' | 'specification') {
  return {
    service: 'ic-ms',
    operation: 'unknown',
    operationClass: 'unknown',
    inScope: false,
    confidence: 0,
    reason: 'unsupported',
    confidenceReason: expect.stringContaining(`Asked to delete a ${noun}`),
  };
}

// ── The classifier ────────────────────────────────────────────────────────────

describe('the texts of issue #343', () => {
  test('"delete report rep-2 of intent int-1" is not deleteIntent: nothing to dispatch, and the reason says a report was asked for', () => {
    // toEqual, not toMatchObject: the result carries no target, so no intent id reaches a later step.
    expect(classifyOperation('delete report rep-2 of intent int-1')).toEqual(refusedDelete('report'));
  });

  test('"remove report REP-9 for intent INT-ABC1" is not deleteIntent either', () => {
    expect(classifyOperation('remove report REP-9 for intent INT-ABC1')).toEqual(refusedDelete('report'));
  });

  test('"get intent INT-ABC123" reads intent INT-ABC123, the id as typed', () => {
    expect(classifyOperation('get intent INT-ABC123')).toEqual({
      service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined',
      target: { intentId: 'INT-ABC123' },
    });
  });

  test('"show report Rep-7 of intent Int-42" reads report Rep-7 of intent Int-42, both ids as typed', () => {
    expect(classifyOperation('show report Rep-7 of intent Int-42')).toEqual({
      service: 'ic-ms', operation: 'getIntentReport', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined',
      target: { intentId: 'Int-42', id: 'Rep-7' },
    });
  });

  test('"delete intent int-1" is still deleteIntent of int-1, confidence 1', () => {
    expect(classifyOperation('delete intent int-1')).toEqual({
      service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1, reason: 'defined',
      target: { intentId: 'int-1' },
    });
  });
});

describe('a delete that names a report or a specification is not deleteIntent', () => {
  test.each([
    'delete the reports of intent int-1',
    'delete intent report rep-2 for intent int-1',
    'purge all intent reports for intent int-1',
    // The intent is named first, the report after it: the report is still what the text names for deletion.
    'delete intent int-1 report rep-2',
    "remove intent int-1's report rep-2",
    'cancel intentReport rep-2',
    'remove the report',
    // A full stop after the noun ends the sentence; it does not make the noun part of an id.
    'delete the report.',
    'Delete Report REP-1 Of Intent INT-1',
    // Hyphenated and underscored compounds name the report too (review CR-001), with or without an emoji in front.
    'delete intent-report rep-2 of intent int-1',
    'delete intent_report rep-2 of intent int-1',
    '🗑️ delete intent-report rep-2 of intent int-1',
    'delete the weekly-report of intent int-1',
    'delete the q3-report of intent int-1',
    // Only the target id's own occurrence is taken out: the same text later in the sentence still names a report (CR-002).
    'delete intent intent-report and delete its intent-report rep-2',
    // Any punctuation joins a compound (CR-003), and a report id joined to the noun still names a report.
    'delete intent.report rep-2 of intent int-1',
    'delete weekly_report of intent int-1',
    'delete report-7 of intent int-1',
    'delete report.v1 of intent int-1',
    'delete report#7 of intent int-1',
  ])('"%s" names a report', (text) => {
    expect(classifyOperation(text)).toEqual(refusedDelete('report'));
  });

  test.each([
    'delete specification ispec-001',
    // Read as deleteIntent of `ispec-draft-1` before this change: a DELETE /intent/ispec-draft-1 at confidence 1.
    'remove the intent specification draft ispec-draft-1',
    'delete spec ispec-edge-001',
    'drop intentSpecification ispec-1',
    'delete the specs',
    'delete intent-specification ispec-1 of intent int-1',
    'delete intent-spec ispec-1 for intent int-1',
    'delete intent intent-specification and its intent-specification ispec-1',
    'remove draft draft-spec and the draft-spec',
    'delete intent.specification ispec-1 of intent int-1',
    'delete spec.v1 of intent int-1',
  ])('"%s" names a specification', (text) => {
    expect(classifyOperation(text)).toEqual(refusedDelete('specification'));
  });

  test('the reason says what was asked, that it cannot be dispatched, and how to ask for the intent instead', () => {
    const { confidenceReason } = classifyOperation('delete report rep-2 of intent int-1');

    expect(confidenceReason).toMatch(/^Asked to delete a report\b/);
    expect(confidenceReason).toContain('cannot be dispatched');
    expect(confidenceReason).toContain('"delete intent int-1234"');
    // Service text only: nothing the user typed is repeated.
    expect(confidenceReason).not.toContain('rep-2');
    expect(confidenceReason).not.toContain('int-1 ');
  });

  test.each([
    ['delete intent int-1', { intentId: 'int-1' }],
    ['remove draft int-9001', { intentId: 'int-9001' }],
    ['cancel intent int-123.', { intentId: 'int-123' }],
    ['delete intent INT-ABC1', { intentId: 'INT-ABC1' }],
    // The id the delete targets is an id, not the noun, wherever the noun stands in it.
    ['delete intent spec-001', { intentId: 'spec-001' }],
    ['delete intent report-7', { intentId: 'report-7' }],
    ['delete intent report.v1', { intentId: 'report.v1' }],
    ['delete intent ispec-1', { intentId: 'ispec-1' }],
    ['delete intent q3-report', { intentId: 'q3-report' }],
    ['delete intent int-7-spec', { intentId: 'int-7-spec' }],
    ['remove draft draft-2-reports', { intentId: 'draft-2-reports' }],
    ['delete intent intent-report', { intentId: 'intent-report' }],
    ['delete intent "intent-spec-9".', { intentId: 'intent-spec-9' }],
    ['delete intent #intent-report', { intentId: 'intent-report' }],
    // "reporting" is not the noun "report", "special" is not "spec", nor "respec" or "report2" (letters or digits run on).
    ['delete the reporting intent int-1', { intentId: 'int-1' }],
    ['remove the special intent int-7', { intentId: 'int-7' }],
    ['delete the respec intent int-8', { intentId: 'int-8' }],
    ['delete the report2go intent int-9', { intentId: 'int-9' }],
    ['delete intent ispec.report.v1', { intentId: 'ispec.report.v1' }],
    ['delete my draft', undefined],
    ['cancel the load balancer intent for RAN energy', undefined],
  ])('negative: "%s" names neither, and is deleteIntent as before (%j)', (text, target) => {
    const classified = classifyOperation(text);

    expect(classified).toMatchObject({ operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1, reason: 'defined' });
    expect(classified.target).toEqual(target);
  });

  test('negative: a create verb beside the delete verb is still the create-or-delete ambiguity, not a refused delete', () => {
    const classified = classifyOperation('create delete report rep-2 in sydney');

    expect(classified.operation).toBe('createIntent');
    expect(classified.candidates?.map((c) => c.operation).sort()).toEqual(['createIntent', 'deleteIntent']);
  });

  test('negative: a read that names a report is still a report read', () => {
    expect(classifyOperation('show report rep-2 of intent int-1')).toMatchObject({ operation: 'getIntentReport', target: { intentId: 'int-1', id: 'rep-2' } });
  });
});

describe('every id the classifier extracts keeps the case the user typed', () => {
  test.each([
    ['get intent INT-ABC123', 'getIntent', { intentId: 'INT-ABC123' }],
    ['what is the status of intent Int-2231', 'getIntent', { intentId: 'Int-2231' }],
    ['show reports for intent INT-1', 'listIntentReports', { intentId: 'INT-1' }],
    [
      'show report IR-3f2a9c1e-1111-2222-3333-444455556666-001 of intent 3F2A9C1E-1111-2222-3333-444455556666',
      'getIntentReport',
      { intentId: '3F2A9C1E-1111-2222-3333-444455556666', id: 'IR-3f2a9c1e-1111-2222-3333-444455556666-001' },
    ],
    ['SHOW REPORT REP-7 OF INTENT INT-42', 'getIntentReport', { intentId: 'INT-42', id: 'REP-7' }],
    ['get Intent Report Rep-2 for Intent Int-1', 'getIntentReport', { intentId: 'Int-1', id: 'Rep-2' }],
    ['delete intent INT-ABC1', 'deleteIntent', { intentId: 'INT-ABC1' }],
    ['remove draft Int-9001', 'deleteIntent', { intentId: 'Int-9001' }],
    ['Delete Intent ID INT-9', 'deleteIntent', { intentId: 'INT-9' }],
    ['🗑️ delete intent INT-5', 'deleteIntent', { intentId: 'INT-5' }],
    ['submit draft DRAFT_77', 'submitExistingDraft', { draftId: 'DRAFT_77' }],
    ['submit my draft Draft-77', 'submitExistingDraft', { draftId: 'Draft-77' }],
    ['activate specification draft ISPEC.V1.', 'authorSpecDraft', { draftId: 'ISPEC.V1' }],
  ])('"%s" -> %s %j', (text, operation, target) => {
    const classified = classifyOperation(text);

    expect(classified.operation).toBe(operation);
    expect(classified.target).toEqual(target);
  });

  test.each([
    ['show intent ABC', 'getIntent'],
    ['delete intent SURGICAL-SLICE', 'deleteIntent'],
    ['delete intent A1.', 'deleteIntent'],
  ])('negative: "%s" states no id: capitals do not make a token an id (%s, no target)', (text, operation) => {
    const classified = classifyOperation(text);

    expect(classified.operation).toBe(operation);
    expect(classified.target).toBeUndefined();
  });
});

// ── resolveIntent and dispatchIntent ──────────────────────────────────────────

describe('resolveIntent never makes a delete that names a report or a specification dispatch-ready', () => {
  const aiDeletesTheIntent = () => nlpMsAnswering(aiResolved({
    operation: { service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1, reason: 'defined', target: { intentId: 'int-1' } },
  }));

  test.each([
    ['delete report rep-2 of intent int-1', 'report'],
    ['remove report REP-9 for intent INT-ABC1', 'report'],
    ['remove the intent specification draft ispec-draft-1', 'specification'],
  ] as const)('"%s", the deterministic path alone: not ready, asked to rephrase with the reason, no knowledge-base search', async (text, noun) => {
    const body = await resolve(text, null);

    expect(body).toMatchObject({ resolved: false, refinementNeeded: true, dispatch: { ready: false }, operation: refusedDelete(noun) });
    expect(body.guidance).toBe(body.operation?.confidenceReason);
    expect(body.dispatch).not.toHaveProperty('confirmationToken');
    expect(body).not.toHaveProperty('requestBody');
    // Like a missing or too-short query, it never went through entity resolution, so there is no status summary of it.
    expect(body).not.toHaveProperty('reasoning');
    expect(vi.mocked(searchKnowledgeBase)).not.toHaveBeenCalled();
  });

  test('"delete report rep-2 of intent int-1" with an AI that would answer deleteIntent of int-1: the AI is not asked, same result', async () => {
    const ai = aiDeletesTheIntent();

    const body = await resolve('delete report rep-2 of intent int-1', ai);

    expect(body).toMatchObject({ resolved: false, refinementNeeded: true, dispatch: { ready: false }, operation: refusedDelete('report') });
    expect(body.operation?.operation).not.toBe('deleteIntent');
    expect(body.operation).not.toHaveProperty('target');
    // The same answer as without an AI provider: no status summary either.
    expect(body).not.toHaveProperty('reasoning');
    expect(vi.mocked((ai.ai as unknown as { toolLoop: () => unknown }).toolLoop)).not.toHaveBeenCalled();
  });

  test.each([
    ['plainly: DISPATCH_NOT_READY', {}, { status: 'error', error: { code: 'DISPATCH_NOT_READY' } }],
    [
      'with override:true: OVERRIDE_NOT_ALLOWED, with the reason',
      { override: true },
      { status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED', message: expect.stringContaining('Asked to delete a report') } },
    ],
  ])('the result cannot be dispatched %s, and nothing is sent', async (_label, extra, refusal) => {
    const body = await resolve('delete report rep-2 of intent int-1', null);

    const result = await dispatch(body, extra);

    expect(result).toMatchObject(refusal);
    expect(result).not.toHaveProperty('confirmationToken');
    expect(result).not.toHaveProperty('request');
    expect(sent()).toEqual([]);
  });

  test('negative: "delete intent int-1" is still deleteIntent of int-1, ready behind a confirmation token', async () => {
    const body = await resolve('delete intent int-1', null);

    expect(body).toMatchObject({
      resolved: true,
      operation: { operation: 'deleteIntent', target: { intentId: 'int-1' } },
      dispatch: { ready: true, confirmationToken: expect.any(String) },
    });
  });
});

describe('resolveIntent and dispatchIntent carry a mixed-case id as typed', () => {
  const intentId = '3F2A9C1E-1111-2222-3333-444455556666';
  const reportId = 'IR-3f2a9c1e-1111-2222-3333-444455556666-001';

  test('"show report <IR-…> of intent <ID>" (deterministic path alone): ready, and the GET names both ids as typed', async () => {
    const body = await resolve(`show report ${reportId} of intent ${intentId}`, null);

    expect(body.operation).toMatchObject({ operation: 'getIntentReport', target: { intentId, id: reportId } });
    expect(body.dispatch).toEqual({ ready: true, verdict: expect.any(String) });

    const result = await dispatch(body);

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([{ method: 'GET', url: `${IC_MS_URL}${BASE}/intent/${intentId}/intentReport/${reportId}` }]);
  });

  test('"get intent INT-ABC123" with an AI that copies the id verbatim: ready, and the GET names INT-ABC123', async () => {
    const ai = nlpMsAnswering(aiResolved({
      operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined', target: { intentId: 'INT-ABC123' } },
    }));

    const body = await resolve('get intent INT-ABC123', ai);

    expect(body.operation).toMatchObject({ operation: 'getIntent', target: { intentId: 'INT-ABC123' } });
    expect(body.dispatch).toEqual({ ready: true, verdict: expect.any(String) });

    const result = await dispatch(body);

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([{ method: 'GET', url: `${IC_MS_URL}${BASE}/intent/INT-ABC123` }]);
  });
});
