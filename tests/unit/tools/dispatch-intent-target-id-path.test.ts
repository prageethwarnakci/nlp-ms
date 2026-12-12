/**
 * Dispatch Intent Tool — a target id names one resource in the request that is sent (GitHub issue #276).
 *
 * OpenSpec change: encode-target-ids-in-dispatch-path
 * Capability:      dispatch-confirmation-gate
 *
 * The caller's own posted `operation.target` is the one source that can still carry any id (the MCP schema only says
 * "string", the REST route applies no schema). Before this change a read posted `dispatch.ready: true` with
 * `target.intentId: '../../admin/x?y=1'` sent `GET /intentManagement/admin/x?y=1` to IC-MS with the service bearer token and
 * no confirmation token, and the override bootstrap signed and previewed such a path. These tests drive everything through
 * handleDispatchIntentTool with `fetch` stubbed and read what `fetch` received.
 *
 * "encoded" and "refused" rows fail on the pre-change code; the honest, ordering and old-honest-token rows pass before and
 * after it.
 */

import { describe, test, expect, vi } from 'vitest';
import type { DispatchIntentResult } from '../../../src/tools/dispatch-intent';
import { INVALID_TARGET_ID_MESSAGE } from '../../../src/tools/operation-dispatcher';
import { signConfirmation, verifyConfirmation } from '../../../src/tools/confirmation-tokens';
import { getOperationMeta } from '../../../src/tools/operation-catalogue';
import { auditDispatch } from '../../../src/db/audit-repository';
import { DISPATCH_SECRET, IC_MS_URL, ID_MS_URL, TWO_SERVICE_ENV, dispatchResult as dispatch, fetchMock, mockLogger, postedResult as posted, sentRequests as sent, useDispatchHarness, withVerdict } from './helpers/dispatch-intent-harness';

// The dispatch audit write is fail-open; mocked so the row can be read and the test stays hermetic.
vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn(async () => undefined),
}));

// ── Harness ──────────────────────────────────────────────────────────────────

const auditMock = vi.mocked(auditDispatch);

const SECRET = DISPATCH_SECRET;
const IC = IC_MS_URL;
const ID = ID_MS_URL;
const BASE = '/intentManagement/v5';

useDispatchHarness(TWO_SERVICE_ENV);

/**
 * Issue #237 Phase 2: readiness and override come only from a signed dispatch verdict. `ready` signs one with no hold;
 * `overridable` signs a not-ready one whose hold an override lifts (an inferred operation). For an id that cannot fill the path
 * resolveIntent itself signs INVALID_TARGET_ID, which refuses both (see "the override and readiness checks still come first");
 * the other tests sign a verdict that passes so that the dispatcher's own target-id check, behind the verdict, is what is tested.
 */
const ready = withVerdict;
const overridable = (result: ReturnType<typeof posted>) => withVerdict(result, { withheld: ['OPERATION_INFERRED'] });

/**
 * The confirmation body exactly as the pre-change builder wrote it: its own `replace` calls, so the id went in as written and a
 * `$` pattern in it was expanded.
 */
function issuedBeforeTheChange(operation: string, id: string, requestBody: unknown = {}): Record<string, unknown> {
  const meta = getOperationMeta(operation as never)!;
  return {
    method: meta.method.toUpperCase(),
    path: `${BASE}${meta.path}`.replace('{id}', id).replace('{draftId}', id),
    operation,
    requestBody,
    target: { intentId: id },
  };
}

/**
 * Every logger call's arguments, as text, for the "no id in a log line" checks. The 'Dispatch override accepted' line is left
 * out: it records the posted target id on purpose (issue #237, `postedTargetId`), before this change's check runs, and is
 * unchanged by it.
 */
function loggedText(): string {
  return JSON.stringify(
    (['debug', 'info', 'warn', 'error', 'fatal'] as const).flatMap((level) =>
      mockLogger[level].mock.calls
        .filter(([message]) => message !== 'Dispatch override accepted')
        .map((args) => args.map((arg) => (arg instanceof Error ? arg.message : arg)))
    )
  );
}

// ── The ids ──────────────────────────────────────────────────────────────────

/** [label, id, the one segment it must fill]. */
const ENCODED: Array<[string, string, string]> = [
  ['the traversal from #273', '../../admin/x?y=1', '..%2F..%2Fadmin%2Fx%3Fy%3D1'],
  ['a slash', 'a/b', 'a%2Fb'],
  ['a query', 'a?y=1', 'a%3Fy%3D1'],
  ['a fragment', 'a#b', 'a%23b'],
  ['a percent sequence', 'a%2Fb', 'a%252Fb'],
  ['a space', 'a b', 'a%20b'],
  ['non-ASCII', 'ü-1', '%C3%BC-1'],
  ['a trailing newline', 'int-1\n', 'int-1%0A'],
  ['a tab', 'int\t-1', 'int%09-1'],
  ['a $` replacement pattern', '$`', '%24%60'],
  ['the other placeholder', 'x{draftId}', 'x%7BdraftId%7D'],
];

/** [label, id, the problem class the log line names]. The canary must reach neither the message nor a log line. */
const REFUSED: Array<[string, unknown, string]> = [
  ['..', '..', 'dot_segment'],
  ['.', '.', 'dot_segment'],
  ['a number (REST only)', 1234, 'not_a_string'],
  ['an object (REST only)', { canary: 'zz-canary-object' }, 'not_a_string'],
  ['a lone surrogate', 'zz-canary-\ud800', 'unpaired_surrogate'],
];

// ── A read sends one encoded segment ─────────────────────────────────────────

describe('a read is sent to the one resource the id names (no token, a verdict signed ready)', () => {
  test.each(ENCODED)('%s: getIntent', async (_label, id, segment) => {
    const result = await dispatch(ready(posted('getIntent', { intentId: id })));

    expect(result.status).toBe('dispatched');
    expect(result.request?.path).toBe(`${BASE}/intent/${segment}`);
    expect(sent()).toEqual([{ method: 'GET', url: `${IC}${BASE}/intent/${segment}` }]);
    // What fetch's URL parser makes of it: the same path, no query, no fragment.
    const url = new URL(sent()[0].url);
    expect(`${url.pathname}${url.search}${url.hash}`).toBe(`${BASE}/intent/${segment}`);
  });

  test.each([
    ['getSpecification', { specId: 'a/../b' }, `${ID}${BASE}/intentSpecification/a%2F..%2Fb`],
    ['getDraft', { draftId: '../x?y' }, `${ID}${BASE}/intentSpecification/draft/..%2Fx%3Fy`],
  ])('%s on ID-MS', async (operation, target, url) => {
    const result = await dispatch(ready(posted(operation, target)));

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([{ method: 'GET', url }]);
  });

  test('the target posted under `id` (REST) is encoded too', async () => {
    await dispatch(ready(posted('getIntent', { id: '../../admin' })));

    expect(sent()).toEqual([{ method: 'GET', url: `${IC}${BASE}/intent/..%2F..%2Fadmin` }]);
  });

  test('honest: an id the resolver writes is sent as before', async () => {
    for (const id of ['int-1234', 'ispec.v1', 'draft_77', '0b1e6f3c-1234-4abc-9def-0123456789ab']) {
      fetchMock.mockClear();
      await dispatch(ready(posted('getIntent', { intentId: id })));
      expect(sent()).toEqual([{ method: 'GET', url: `${IC}${BASE}/intent/${id}` }]);
    }
  });
});

// ── A dry run and a preview show the encoded path ────────────────────────────

describe('a dry run and the override preview show the path that would be sent', () => {
  test.each(ENCODED)('%s: deleteIntent dry run, replaceIntent dry run, getDraft dry run', async (_label, id, segment) => {
    const del = await dispatch(posted('deleteIntent', { intentId: id }), { dryRun: true });
    const put = await dispatch(posted('replaceIntent', { intentId: id }, { ready: true }, { name: 'x' }), { dryRun: true });
    const draft = await dispatch(posted('getDraft', { draftId: id }), { dryRun: true });

    expect(del.request?.path).toBe(`${BASE}/intent/${segment}`);
    expect(put.request?.path).toBe(`${BASE}/intent/${segment}`);
    expect(draft.request?.path).toBe(`${BASE}/intentSpecification/draft/${segment}`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(ENCODED)('%s: the override bootstrap signs and previews the encoded path, and nothing goes elsewhere', async (_label, id, segment) => {
    const notReady = overridable(posted('deleteIntent', { intentId: id }, { ready: false }));
    const preview = await dispatch(notReady, { override: true });

    expect(preview.status).toBe('needs_confirmation');
    expect(preview.request?.path).toBe(`${BASE}/intent/${segment}`);
    // A token carries its own issue time and nonce (issue #237 Phase 2): it verifies over the encoded path's body.
    expect(
      verifyConfirmation(preview.confirmationToken!, { method: 'DELETE', path: `${BASE}/intent/${segment}`, operation: 'deleteIntent', requestBody: {}, target: { intentId: id } }, SECRET)
    ).toBe(true);

    await dispatch(notReady, { override: true, confirmationToken: preview.confirmationToken });
    // The client's own id check (executeConditionalRequest) still refuses a `%` before the ETag read; whatever it does,
    // no request may go to any path other than the encoded one.
    for (const request of sent()) expect(request.url).toBe(`${IC}${BASE}/intent/${segment}`);
  });
});

// ── An id that cannot be one segment is refused before anything is built ─────

function expectRefused(result: DispatchIntentResult, operation: string): void {
  expect(result).toMatchObject({
    status: 'needs_renegotiation',
    operation,
    operationClass: getOperationMeta(operation as never)!.safetyClass,
    reason: 'INVALID_TARGET_ID',
    error: { code: 'INVALID_TARGET_ID', message: INVALID_TARGET_ID_MESSAGE },
  });
  expect(result.request).toBeUndefined();
  expect(result.confirmationToken).toBeUndefined();
  expect(fetchMock).not.toHaveBeenCalled();
}

/** Each way a result reaches the path builder: [label, operation, how it is posted and dispatched]. */
const ROUTES: Array<[string, string, (target: unknown) => Promise<DispatchIntentResult>]> = [
  ['a real read', 'getIntent', (target) => dispatch(ready(posted('getIntent', target)))],
  ['a dry-run read', 'getDraft', (target) => dispatch(posted('getDraft', target), { dryRun: true })],
  ['a dry-run delete', 'deleteIntent', (target) => dispatch(posted('deleteIntent', target), { dryRun: true })],
  ['an override bootstrap (no token)', 'deleteIntent', (target) => dispatch(overridable(posted('deleteIntent', target, { ready: false })), { override: true })],
  [
    'an override with a token',
    'replaceIntent',
    (target) => dispatch(overridable(posted('replaceIntent', target, { ready: false }, { name: 'x' })), { override: true, confirmationToken: 'a'.repeat(64) }),
  ],
  [
    'a ready write with a body signed for that id',
    'deleteIntent',
    (target) => {
      const id = (target as { intentId: unknown }).intentId;
      const body = { method: 'DELETE', path: `${BASE}/intent/${String(id)}`, operation: 'deleteIntent', requestBody: {}, target };
      const token = signConfirmation(body, SECRET);
      return dispatch(ready(posted('deleteIntent', target, { ready: true, confirmationToken: token, confirmationBody: body })), { confirmationToken: token });
    },
  ],
];

describe('an id no encoding makes one segment is refused with INVALID_TARGET_ID, and nothing is signed or sent', () => {
  describe.each(ROUTES)('%s', (_route, operation, run) => {
    test.each(REFUSED)('%s', async (_label, id, problem) => {
      const result = await run({ intentId: id });

      expectRefused(result, operation);
      expect(mockLogger.warn).toHaveBeenCalledWith('Dispatch refused: the target id cannot fill the request path', {
        requestId: expect.any(String),
        operation,
        problem,
      });
      expect(loggedText()).not.toContain('zz-canary');
      expect(result.error?.message).not.toContain('zz-canary');
    });
  });

  test('the audit row records the refusal and no request path', async () => {
    await dispatch(ready(posted('getIntent', { intentId: '..' })));

    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditMock.mock.calls[0][0]).toMatchObject({
      outcome: 'needs_renegotiation',
      operation: 'getIntent',
      request_path: null,
      error_detail: { code: 'INVALID_TARGET_ID' },
    });
  });

  test('the override and readiness checks still come first (their refusals are unchanged)', async () => {
    // The verdict resolveIntent signs for such an id (issue #237 Phase 2): not ready, and an override cannot lift it.
    const invalidId = { withheld: ['INVALID_TARGET_ID'], noOverride: ['INVALID_TARGET_ID'] };
    const notReady = await dispatch(withVerdict(posted('deleteIntent', { intentId: '..' }, { ready: false }), invalidId));
    expect(notReady.error?.code).toBe('DISPATCH_NOT_READY');
    expect((await dispatch(withVerdict(posted('deleteIntent', { intentId: '..' }, { ready: false }), invalidId), { override: true })).error?.code).toBe(
      'OVERRIDE_NOT_ALLOWED'
    );

    const unresolvable = posted('deleteIntent', { intentId: '..' }, { ready: false });
    (unresolvable.operation as { confidence: number }).confidence = 0;
    expect((await dispatch(unresolvable, { override: true })).error?.code).toBe('OVERRIDE_NOT_ALLOWED');
  });

  test('a create whose target the path does not use is not refused', async () => {
    const result = await dispatch(posted('createIntent', { intentId: '..' }, { ready: false }, { name: 'x' }), { dryRun: true });

    expect(result.status).toBe('dry_run');
    expect(result.request?.path).toBe(`${BASE}/intent`);
  });

  test('an empty id is still MISSING_TARGET_ID', async () => {
    const result = await dispatch(posted('deleteIntent', { intentId: '' }), { dryRun: true });

    expect(result).toMatchObject({ status: 'needs_renegotiation', error: { code: 'MISSING_TARGET_ID' } });
  });
});

// ── Tokens signed before the deploy ──────────────────────────────────────────

describe('a token signed before this change (spec: never sent to another path)', () => {
  test.each(ENCODED)('%s, posted ready with its old body: CONFIRMATION_MISMATCH on path, nothing sent', async (_label, id) => {
    const body = issuedBeforeTheChange('deleteIntent', id);
    const token = signConfirmation(body, SECRET);

    const result = await dispatch(ready(posted('deleteIntent', { intentId: id }, { ready: true, confirmationToken: token, confirmationBody: body })), {
      confirmationToken: token,
    });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'CONFIRMATION_MISMATCH' } });
    expect(result.error?.message).toContain('differs in: path)');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(ENCODED)('%s, posted not ready with override: INVALID_TOKEN, nothing sent', async (_label, id) => {
    const token = signConfirmation(issuedBeforeTheChange('deleteIntent', id), SECRET);

    const result = await dispatch(overridable(posted('deleteIntent', { intentId: id }, { ready: false })), { override: true, confirmationToken: token });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([
    ['replaceIntent', 'int-1234', { name: 'earlier' }],
    ['deleteIntent', '0b1e6f3c-1234-4abc-9def-0123456789ab', {}],
    ['deleteIntent', `int-${'a'.repeat(66)}`, {}],
  ])('honest: %s on %s dispatches the request its old body describes', async (operation, id, requestBody) => {
    const body = issuedBeforeTheChange(operation, id, requestBody);
    const token = signConfirmation(body, SECRET);

    const result = await dispatch(ready(posted(operation, { intentId: id }, { ready: true, confirmationToken: token, confirmationBody: body }, requestBody)), {
      confirmationToken: token,
    });

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([
      { method: 'GET', url: `${IC}${body.path as string}` },
      { method: body.method, url: `${IC}${body.path as string}` },
    ]);
  });
});
