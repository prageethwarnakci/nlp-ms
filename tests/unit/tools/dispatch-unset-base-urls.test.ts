/**
 * Dispatch with IC_MS_BASE_URL and/or ID_MS_BASE_URL unset fails closed (GitHub issue #328, decision 1; it flips what
 * GitHub issue #319 pinned here).
 *
 * OpenSpec change: dispatch-fail-closed-and-report-reads (capability dispatch-confirmation-gate)
 *
 * Before: a confirmed dispatch with the URL unset was sent to `http://localhost:3000` (two defaults, dispatchIntent's and the HTTP
 * client's), with the service's bearer token if one was set. Now:
 *
 *  - resolveIntent still reads neither variable. A resolution is dispatch-ready, with a token, exactly as with both set.
 *  - dispatchIntent refuses with `status: "error"`, `BASE_URL_NOT_CONFIGURED` and a message that names the variable, after the
 *    checks of the posted input and before anything is built: no request, no preview, no token, nothing sent, in every mode. The
 *    audit row records the refusal.
 *  - An ID-MS operation still falls back to IC_MS_BASE_URL; an IC-MS operation never uses ID_MS_BASE_URL.
 *
 * The /intentManagement/v5/* proxy routes, which already answered 503, are pinned in
 * tests/unit/interfaces/rest-api-proxy-unset-base-urls.test.ts.
 *
 * Layers: handler level, through the shared reasoning-summary harness (handleResolveIntentTool, stubbed AI, canned knowledge
 * base) and the shared dispatch harness (handleDispatchIntentTool, fetch stubbed).
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import type { DispatchIntentResult } from '../../../src/tools/dispatch-intent.js';
import { auditDispatch } from '../../../src/db/audit-repository.js';
import { buildConfirmationBody } from '../../../src/tools/operation-dispatcher.js';
import { signConfirmation } from '../../../src/tools/confirmation-tokens.js';
import { aiResolved, installKb, nlpMsAnswering, resolve } from './helpers/reasoning-summary-harness.js';
import * as harness from './helpers/dispatch-intent-harness.js';

// postedSignedResult: a hand-built result with the verdict resolveIntent would sign, so each call reaches the base-URL check.
const { DISPATCH_SECRET, IC_MS_URL: IC, ID_MS_URL: ID, fetchMock, dispatchResult: dispatch, postedSignedResult: posted, sentRequests: sent, withVerdict } = harness;
const BASE = '/intentManagement/v5';
const ID_TO_DELETE = 'int-777';
const auditMock = vi.mocked(auditDispatch);

harness.useDispatchHarness(harness.NO_BASE_URL_ENV);

beforeEach(() => {
  installKb();
});

/** The two resolutions this file posts: a create on the AI path and a delete on the deterministic path. */
const RESOLUTIONS: Array<[string, () => Promise<IntentResolutionResult>]> = [
  ['a create (AI path)', () => resolve('create surgical slice in Sydney', nlpMsAnswering(aiResolved()))],
  ['a delete (deterministic path)', () => resolve(`delete intent ${ID_TO_DELETE}`, null)],
];

/** A confirmed ID-MS create, signed (verdict and token) the way the gate signs it. */
function confirmedCreateSpecification(): { resolveResult: IntentResolutionResult; confirmationToken: string } {
  const operation = { service: 'id-ms', operation: 'createSpecification', operationClass: 'create', inScope: true, confidence: 0.9 } as const;
  const requestBody = { name: 'Test Spec' };
  const confirmationBody = buildConfirmationBody(operation, requestBody);
  const confirmationToken = signConfirmation(confirmationBody, DISPATCH_SECRET);
  return {
    resolveResult: withVerdict({ resolved: true, operation, dispatch: { ready: true, confirmationBody, confirmationToken }, requestBody } as IntentResolutionResult),
    confirmationToken,
  };
}

/** The refusal, with nothing built and nothing sent. `variables` are the names the message must carry. */
function expectRefused(result: DispatchIntentResult, variables: string[]): void {
  expect(result).toMatchObject({ status: 'error', error: { code: 'BASE_URL_NOT_CONFIGURED' } });
  for (const variable of variables) expect(result.error?.message).toContain(variable);
  expect(result.request).toBeUndefined();
  expect(result.response).toBeUndefined();
  expect(result.confirmationToken).toBeUndefined();
  expect(fetchMock).not.toHaveBeenCalled();
}

describe('resolveIntent does not read the base URLs', () => {
  test.each(RESOLUTIONS)('%s: dispatch-ready with a token, and the same signed request as with both URLs set', async (_label, resolveOnce) => {
    const unset = await resolveOnce();
    process.env.IC_MS_BASE_URL = IC;
    process.env.ID_MS_BASE_URL = ID;
    const set = await resolveOnce();

    expect(unset.dispatch?.ready).toBe(true);
    expect(typeof unset.dispatch?.confirmationToken).toBe('string');
    expect(unset.renegotiationNeeded).toBeFalsy();
    expect(set.dispatch?.ready).toBe(true);
    expect(unset.dispatch?.confirmationBody).toEqual(set.dispatch?.confirmationBody);
  });
});

describe('a confirmed dispatch with the service\'s base URL unset is refused, and nothing is sent', () => {
  test.each(RESOLUTIONS)('%s: BASE_URL_NOT_CONFIGURED naming IC_MS_BASE_URL, no request, and the audit row records it', async (_label, resolveOnce) => {
    const body = await resolveOnce();

    const result = await dispatch(body, { confirmationToken: body.dispatch!.confirmationToken });

    expectRefused(result, ['IC_MS_BASE_URL']);
    expect(result.error?.message).not.toContain('localhost');
    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0][0]).toMatchObject({
      outcome: 'error',
      target_service: 'ic-ms',
      http_status: null,
      request_path: null,
      error_detail: { code: 'BASE_URL_NOT_CONFIGURED' },
    });
  });

  test('an ID-MS create with neither URL: the message names ID_MS_BASE_URL and its fallback IC_MS_BASE_URL', async () => {
    const { resolveResult, confirmationToken } = confirmedCreateSpecification();

    const result = await dispatch(resolveResult, { confirmationToken });

    expectRefused(result, ['ID_MS_BASE_URL', 'IC_MS_BASE_URL']);
    expect(auditMock.mock.calls[0][0]).toMatchObject({ outcome: 'error', target_service: 'id-ms' });
  });

  test('an empty base URL counts as unset', async () => {
    process.env.IC_MS_BASE_URL = '';
    const body = await RESOLUTIONS[1][1]();

    expectRefused(await dispatch(body, { confirmationToken: body.dispatch!.confirmationToken }), ['IC_MS_BASE_URL']);
  });

  test('the refusal is logged with the service and the variable, never a posted value', async () => {
    const body = await RESOLUTIONS[1][1]();
    await dispatch(body, { confirmationToken: body.dispatch!.confirmationToken });

    const entry = harness.mockLogger.warn.mock.calls.find(([message]) => typeof message === 'string' && message.includes('base URL'));
    expect(entry?.[1]).toMatchObject({ service: 'ic-ms', variable: 'IC_MS_BASE_URL' });
    expect(JSON.stringify(entry?.[1])).not.toContain(ID_TO_DELETE);
  });
});

describe('no preview, token, dry run or read is built without a base URL', () => {
  const MODES: Array<[string, () => Promise<DispatchIntentResult>]> = [
    ['a read', () => dispatch(posted('getIntent', { intentId: 'int-1' }))],
    ['a list', () => dispatch(posted('listIntents', undefined))],
    ['a dry run of a create', () => dispatch(posted('createIntent', undefined, { ready: true }, { name: 'x' }), { dryRun: true })],
    ['a dry run of a read', () => dispatch(posted('getIntent', { intentId: 'int-1' }), { dryRun: true })],
    ['a ready write with no token (the preview)', () => dispatch(posted('deleteIntent', { intentId: 'int-1' }))],
    ['an override of a not-ready write (the bootstrap)', () => dispatch(posted('deleteIntent', { intentId: 'int-1' }, { ready: false }), { override: true })],
  ];

  test.each(MODES)('%s: refused with BASE_URL_NOT_CONFIGURED', async (_label, call) => {
    expectRefused(await call(), ['IC_MS_BASE_URL']);
  });
});

describe('a refusal of the posted input keeps its answer when the base URL is unset too', () => {
  const INPUT_REFUSALS: Array<[string, string, () => Promise<DispatchIntentResult>]> = [
    ['not ready, no override', 'DISPATCH_NOT_READY', () => dispatch(posted('deleteIntent', { intentId: 'int-1' }, { ready: false }))],
    ['an override of confidence 0', 'OVERRIDE_NOT_ALLOWED', () => dispatch({ ...posted('deleteIntent', { intentId: 'int-1' }, { ready: false }), operation: { ...posted('deleteIntent', { intentId: 'int-1' }).operation!, confidence: 0 } }, { override: true })],
    ['an id that cannot be a segment', 'INVALID_TARGET_ID', () => dispatch(posted('getIntent', { intentId: '..' }))],
    ['no id', 'MISSING_TARGET_ID', () => dispatch(posted('getIntent', {}))],
  ];

  test.each(INPUT_REFUSALS)('%s: %s, as before', async (_label, code, call) => {
    const result = await call();

    expect(result.error?.code).toBe(code);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('where each service\'s requests go, by which URL is set', () => {
  // [label, the URLs that are set, where an IC-MS read goes (null: refused), where an ID-MS read goes (null: refused)]
  const TABLE: Array<[string, Record<string, string>, string | null, string | null]> = [
    ['both unset', {}, null, null],
    ['only ID_MS_BASE_URL unset: ID-MS falls back to IC-MS', { IC_MS_BASE_URL: IC }, IC, IC],
    ['only IC_MS_BASE_URL unset: IC-MS is refused, ID-MS is sent', { ID_MS_BASE_URL: ID }, null, ID],
  ];

  test.each(TABLE)('%s', async (_label, setUrls, icTo, idTo) => {
    Object.assign(process.env, setUrls);

    const ic = await dispatch(posted('getIntent', { intentId: 'int-1' }));
    const id = await dispatch(posted('getSpecification', { specId: 'ispec-1' }));

    expect(ic.status).toBe(icTo ? 'dispatched' : 'error');
    expect(id.status).toBe(idTo ? 'dispatched' : 'error');
    expect(sent()).toEqual([
      ...(icTo ? [{ method: 'GET', url: `${icTo}${BASE}/intent/int-1` }] : []),
      ...(idTo ? [{ method: 'GET', url: `${idTo}${BASE}/intentSpecification/ispec-1` }] : []),
    ]);
  });
});
