/**
 * The report reads are dispatchable when the target names their ids (GitHub issue #328, decision 3), and the missing-id message
 * names every key the dispatcher reads (decision 2).
 *
 * OpenSpec change: dispatch-fail-closed-and-report-reads (capability dispatch-confirmation-gate)
 *
 * `listIntentReports` (`/intent/{intentId}/intentReport`) and `getIntentReport` (`/intent/{intentId}/intentReport/{id}`) were refused
 * with UNSUPPORTED_OPERATION since #284, because the path builder filled only `{id}` and `{draftId}`, and no classifier named them.
 * This file pins:
 *
 *  - CLASSIFIER: a read that names reports is a report read; the intent id comes after "intent" (not "intent report"), the report id
 *    after "report" and is carried under `target.id`. Requests that do not name reports are classified as before.
 *  - RESOLVE: such a read with its ids is dispatch-ready with no token; without them it is asked for them (TARGET_ID_REQUIRED).
 *  - DISPATCH: `{intentId}` is filled from `target.intentId` and `{id}` from `target.id`, both encoded by the one rule; a missing
 *    id is MISSING_TARGET_ID and an id that cannot be a segment INVALID_TARGET_ID, in every mode, with nothing sent; a dry run builds
 *    the request the real read sends; the audit row's path stays within #295's bound.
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

import { auditDispatch } from '../../../src/db/audit-repository.js';
import { classifyOperation } from '../../../src/tools/operation-classifier.js';
import { MISSING_TARGET_ID_MESSAGE, dispatchOperation } from '../../../src/tools/operation-dispatcher.js';
import type { DispatchIntentResult } from '../../../src/tools/dispatch-intent.js';
import { aiResolved, installKb, nlpMsAnswering, resolve } from './helpers/reasoning-summary-harness.js';
import * as harness from './helpers/dispatch-intent-harness.js';

// postedSignedResult: a hand-built result with the verdict resolveIntent would sign (issue #237 Phase 2), so each call reaches
// the path and target-id checks this file is about.
const { IC_MS_URL, fetchMock, dispatchResult: dispatch, postedSignedResult: posted, sentRequests: sent } = harness;
const BASE = '/intentManagement/v5';
const auditMock = vi.mocked(auditDispatch);

harness.useDispatchHarness(harness.TWO_SERVICE_ENV);

beforeEach(() => {
  installKb();
});

// ── The classifier ────────────────────────────────────────────────────────────

describe('a read that names reports is a report read, with the ids the text states', () => {
  test.each([
    ['show reports for intent int-1', 'listIntentReports', { intentId: 'int-1' }],
    ['list the intent reports of intent int-1', 'listIntentReports', { intentId: 'int-1' }],
    ['what is the status report for intent int-1', 'listIntentReports', { intentId: 'int-1' }],
    ['show the reports for intent 3f2a9c1e-1111-2222-3333-444455556666', 'listIntentReports', { intentId: '3f2a9c1e-1111-2222-3333-444455556666' }],
    ['show reports for intent int-1.', 'listIntentReports', { intentId: 'int-1' }],
    ['show report rep-2 of intent int-1', 'getIntentReport', { intentId: 'int-1', id: 'rep-2' }],
    ['get intent report rep-2 for intent int-1', 'getIntentReport', { intentId: 'int-1', id: 'rep-2' }],
    ['for intent int-1, fetch report rep-2', 'getIntentReport', { intentId: 'int-1', id: 'rep-2' }],
    ['view report #rep_7 of intent ispec.v1', 'getIntentReport', { intentId: 'ispec.v1', id: 'rep_7' }],
  ])('"%s" -> %s %j', (text, operation, target) => {
    const classified = classifyOperation(text);

    expect(classified).toMatchObject({ operation, operationClass: 'read', inScope: true, confidence: 1, reason: 'defined' });
    expect(classified.target).toEqual(target);
  });

  test.each([
    ['show reports for intent', 'listIntentReports', undefined],
    ['show me the reports', 'listIntentReports', undefined],
    ['show report rep-2', 'getIntentReport', { id: 'rep-2' }],
    ['show the report for intent int-1', 'listIntentReports', { intentId: 'int-1' }],
  ])('negative: "%s" names %s with only the ids it states (%j)', (text, operation, target) => {
    const classified = classifyOperation(text);

    expect(classified.operation).toBe(operation);
    expect(classified.target).toEqual(target);
  });

  test.each([
    ['show intent int-1', 'getIntent', { intentId: 'int-1' }],
    ['list all intents', 'listIntents', undefined],
    ['show the reporting dashboard for intent int-1', 'getIntent', { intentId: 'int-1' }],
    ['create a surgical slice with weekly reports in Sydney', 'createIntent', undefined],
  ])('negative: "%s" does not name reports as a read, and is classified as before (%s)', (text, operation, target) => {
    const classified = classifyOperation(text);

    expect(classified.operation).toBe(operation);
    expect(classified.target).toEqual(target);
  });
});

// ── resolveIntent ─────────────────────────────────────────────────────────────

describe('resolveIntent makes a report read with its ids dispatch-ready, and asks for missing ids', () => {
  const readWith = (operation: string, target?: Record<string, unknown>) => ({
    service: 'ic-ms', operation, operationClass: 'read', inScope: true, confidence: 1, reason: 'defined', ...(target ? { target } : {}),
  });

  test.each([
    ['the deterministic path alone', null],
    ['an AI that reads it as getIntent of the same intent', nlpMsAnswering(aiResolved({ operation: readWith('getIntent', { intentId: 'int-1' }) }))],
  ])('"show reports for intent int-1", %s: listIntentReports, ready, no token, and the dispatch reaches the reports', async (_label, ai) => {
    const body = await resolve('show reports for intent int-1', ai);

    expect(body.operation).toMatchObject({ operation: 'listIntentReports', target: { intentId: 'int-1' } });
    expect(body.dispatch).toEqual({ ready: true, verdict: expect.any(String) });

    const result = await dispatch(body);

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([{ method: 'GET', url: `${IC_MS_URL}${BASE}/intent/int-1/intentReport` }]);
  });

  test('"show report rep-2 of intent int-1": getIntentReport, ready, and the dispatch reaches the report', async () => {
    const body = await resolve('show report rep-2 of intent int-1', null);

    expect(body.operation).toMatchObject({ operation: 'getIntentReport', target: { intentId: 'int-1', id: 'rep-2' } });
    expect(body.dispatch).toEqual({ ready: true, verdict: expect.any(String) });

    await dispatch(body);

    expect(sent()).toEqual([{ method: 'GET', url: `${IC_MS_URL}${BASE}/intent/int-1/intentReport/rep-2` }]);
  });

  test.each([
    ['show reports for intent'],
    ['show report rep-2'],
  ])('negative: "%s" is asked for the missing id (TARGET_ID_REQUIRED), not ready', async (text) => {
    const body = await resolve(text, null);

    expect(body.renegotiationReason).toBe('TARGET_ID_REQUIRED');
    expect(body.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
  });

  test('a read that names only its report id is a read with an id: resolved, asked only for the intent id, no knowledge-base error', async () => {
    // The read early return counts every key the dispatcher reads (targetIdOf), `id` included, as it counts an intent id. Counting
    // only intentId/draftId/specId sent this read through the knowledge-base pipeline, which answered "not resolved" with
    // LOCATION_NOT_PROVIDED, an error about a field a read does not have.
    const body = await resolve('show report rep-2', null);

    expect(body.resolved).toBe(true);
    expect(body.errors ?? []).toEqual([]);
    expect(body.refinementNeeded).toBeFalsy();
    expect(body.operation?.target).toEqual({ id: 'rep-2' });
  });

  test.each([
    ['getIntentReport with only the intent id', 'getIntentReport', { intentId: 'int-1' }],
    ['getIntentReport with only the report id', 'getIntentReport', { id: 'rep-2' }],
    ['listIntentReports with the id under `id`', 'listIntentReports', { id: 'int-1' }],
  ])('negative: an AI-only %s is asked for the missing id (TARGET_ID_REQUIRED), with no token', async (_label, operation, target) => {
    const body = await resolve('show me the status of the old gateway', nlpMsAnswering(aiResolved({ operation: readWith(operation, target) })));

    expect(body.operation?.operation).toBe(operation);
    expect(body.renegotiationReason).toBe('TARGET_ID_REQUIRED');
    expect(body.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
  });
});

// ── dispatchIntent ────────────────────────────────────────────────────────────

describe('dispatchIntent fills both placeholders of a report read with the one encoding rule', () => {
  test.each([
    ['listIntentReports', { intentId: 'int-1' }, '/intent/int-1/intentReport'],
    ['getIntentReport', { intentId: 'int-1', id: 'rep-2' }, '/intent/int-1/intentReport/rep-2'],
    ['getIntentReport', { intentId: 'a/b', id: 'r?1' }, '/intent/a%2Fb/intentReport/r%3F1'],
    ['getIntentReport', { intentId: 'int-1', id: 'rep-2', draftId: 'draft-9', specId: 'ispec-9' }, '/intent/int-1/intentReport/rep-2'],
    ['listIntentReports', { intentId: 'ü-1', id: 'ignored-1' }, '/intent/%C3%BC-1/intentReport'],
  ])('%s %j is sent once, as a read, to %s', async (operation, target, path) => {
    const result = await dispatch(posted(operation, target));

    expect(result).toMatchObject({ status: 'dispatched', operation, operationClass: 'read', request: { method: 'GET', path: `${BASE}${path}` } });
    expect(result.confirmationToken).toBeUndefined();
    expect(sent()).toEqual([{ method: 'GET', url: `${IC_MS_URL}${BASE}${path}` }]);
  });

  const MODES: Array<[string, (operation: string, target: unknown) => Promise<DispatchIntentResult>]> = [
    ['ready', (operation, target) => dispatch(posted(operation, target))],
    ['a dry run', (operation, target) => dispatch(posted(operation, target), { dryRun: true })],
    ['an override', (operation, target) => dispatch(posted(operation, target, { ready: false }), { override: true })],
  ];

  describe.each(MODES)('%s', (_mode, call) => {
    test.each([
      ['listIntentReports', undefined],
      ['listIntentReports', {}],
      ['listIntentReports', { id: 'int-1' }],
      ['listIntentReports', { intentId: '' }],
      ['getIntentReport', { intentId: 'int-1' }],
      ['getIntentReport', { id: 'rep-2' }],
      ['getIntentReport', { intentId: 'int-1', id: '' }],
      ['getIntentReport', { intentId: 'int-1', draftId: 'rep-2' }],
    ])('negative: %s %j is MISSING_TARGET_ID, nothing built or sent', async (operation, target) => {
      const result = await call(operation, target);

      expect(result).toMatchObject({ status: 'needs_renegotiation', operation, reason: 'MISSING_TARGET_ID', error: { code: 'MISSING_TARGET_ID', message: MISSING_TARGET_ID_MESSAGE } });
      expect(result.request).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test.each([
      ['getIntentReport', { intentId: '..', id: 'rep-2' }],
      ['getIntentReport', { intentId: 'int-1', id: '.' }],
      ['getIntentReport', { intentId: 'int-1', id: 7 }],
      ['listIntentReports', { intentId: '\uD800' }],
    ])('negative: %s %j is INVALID_TARGET_ID, nothing built or sent', async (operation, target) => {
      const result = await call(operation, target);

      expect(result).toMatchObject({ status: 'needs_renegotiation', reason: 'INVALID_TARGET_ID', error: { code: 'INVALID_TARGET_ID' } });
      expect(result.request).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  test.each([
    ['listIntentReports', { intentId: 'int-1' }],
    ['getIntentReport', { intentId: 'a/b', id: 'rep-2' }],
  ])('a dry run of %s %j builds the request the real read sends, and sends nothing', async (operation, target) => {
    const dry = await dispatch(posted(operation, target), { dryRun: true });
    expect(fetchMock).not.toHaveBeenCalled();
    const real = await dispatch(posted(operation, target));

    expect(dry.status).toBe('dry_run');
    expect(dry.response).toBeUndefined();
    expect(dry.request).toEqual(real.request);
    expect(sent()).toHaveLength(1);
    expect(auditMock.mock.calls.map(([row]) => [row.outcome, row.request_path])).toEqual([
      ['dry_run', real.request?.path],
      ['dispatched', real.request?.path],
    ]);
  });
});

describe('the audit row records a report read\'s path within #295\'s bound', () => {
  const unreserved = (prefix: string) => `${prefix}${'a'.repeat(128 - prefix.length)}`;

  test('two unreserved 128-character ids: the whole path, and target_id is the report id', async () => {
    const target = { intentId: unreserved('int-'), id: unreserved('rep-') };

    const result = await dispatch(posted('getIntentReport', target));

    expect(result.request?.path).toBe(`${BASE}/intent/${target.intentId}/intentReport/${target.id}`);
    expect(auditMock.mock.calls[0][0]).toMatchObject({ request_path: result.request?.path, target_id: target.id });
  });

  test('two 128-character ids that encode to 1152 characters each: the row keeps the first 1280, the request is whole', async () => {
    const target = { intentId: '€'.repeat(128), id: '€'.repeat(128) };

    const result = await dispatch(posted('getIntentReport', target));
    const built = `${BASE}/intent/${encodeURIComponent(target.intentId)}/intentReport/${encodeURIComponent(target.id)}`;

    expect(result.request?.path).toBe(built);
    expect(sent()).toEqual([{ method: 'GET', url: `${IC_MS_URL}${built}` }]);
    expect(auditMock.mock.calls[0][0].request_path).toBe(built.slice(0, 1280));
  });
});

// ── The missing-id message (decision 2) ──────────────────────────────────────

describe('every MISSING_TARGET_ID names every key the dispatcher reads a target id from', () => {
  test('the message names target.id, target.draftId, target.intentId and target.specId', () => {
    for (const key of ['target.id', 'target.draftId', 'target.intentId', 'target.specId']) expect(MISSING_TARGET_ID_MESSAGE).toContain(key);
  });

  test.each([
    ['a read', 'getIntent', 'read'],
    ['a conditional write', 'replaceIntent', 'conditional'],
    ['a destructive operation', 'deleteIntent', 'destructive'],
    ['an ID-MS conditional write', 'replaceDraft', 'conditional'],
  ])('%s (%s) with no id: dispatchOperation returns that message', async (_label, operation, operationClass) => {
    for (const dryRun of [true, false]) {
      const outcome = await dispatchOperation(
        posted(operation, undefined).operation!,
        { target: {}, confirmationToken: 'token', body: { name: 'x' } },
        { dryRun }
      );

      expect(outcome).toMatchObject({ status: 'needs_renegotiation', operationClass, reason: 'MISSING_TARGET_ID', error: { code: 'MISSING_TARGET_ID', message: MISSING_TARGET_ID_MESSAGE } });
      expect(outcome.request).toBeUndefined();
    }
  });
});
