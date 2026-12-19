/**
 * Dispatch Intent Tool — the request path is bounded where it is recorded (GitHub issue #295, item 1).
 *
 * OpenSpec change: bound-dispatch-path-and-ai-id-trailing-dot
 * Capability:      dispatch-confirmation-gate
 *
 * #284 cut the posted target id to 128 characters in the audit row's `target_id` and the override log entry. The built path
 * carries the same id, encoded, and reached two records whole: the audit row's `request_path` and the `Executing dispatch
 * request` log entry's `path`. Both now carry at most 1280 characters, cut through boundAiText's identifier mode (a prefix,
 * never rewritten, no marker).
 *
 * 1280 is ten times the id bound: it keeps whole every path whose id is at most 128 characters, whatever the id. The longest
 * catalogue path without its id is `/intentManagement/v5/intentSpecification/draft/` (47 characters), and one id character
 * encodes to at most 9 (a three-byte UTF-8 character, `€` → `%E2%82%AC`): 47 + 9 × 128 = 1199. Every id resolveIntent writes
 * needs no encoding (at most 64 characters), so its path is at most 111 characters.
 *
 * Only the records are cut. The request that is sent, and the `request` the caller gets back, keep the whole path.
 * The values are written out here, not read from the production code, so a change to the bound has to change this file too.
 */

import { describe, test, expect, vi } from 'vitest';
import { auditDispatch } from '../../../src/db/audit-repository';
import { getOperationCatalogue } from '../../../src/tools/operation-catalogue';
import * as harness from './helpers/dispatch-intent-harness';

// The dispatch audit write is fail-open; mocked so the row can be read and the test stays hermetic.
vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn(async () => undefined),
}));

const { IC_MS_URL: IC, fetchMock, mockLogger, postedResult: posted, dispatchResult: dispatch, withVerdict } = harness;
/** A not-ready result whose signed hold an override lifts (issue #237 Phase 2: an override needs a signed verdict). */
const overridable = (result: ReturnType<typeof posted>) => withVerdict(result, { withheld: ['OPERATION_INFERRED'] });
const BASE = '/intentManagement/v5';
const BOUND = 1280;

harness.useDispatchHarness(harness.TWO_SERVICE_ENV);

/** The audit row of the last call. */
function lastRow(): Record<string, unknown> {
  const calls = vi.mocked(auditDispatch).mock.calls;
  expect(calls.length).toBeGreaterThan(0);
  return calls[calls.length - 1][0] as unknown as Record<string, unknown>;
}

/** The `path` of every 'Executing dispatch request' entry of the call. */
function executingPaths(): unknown[] {
  return mockLogger.info.mock.calls.filter(([message]) => message === 'Executing dispatch request').map(([, fields]) => (fields as { path?: unknown }).path);
}

describe('a long id: the row and the log entry carry the first 1280 characters of the path, the request carries all of it', () => {
  const LONG_ID = 'v'.repeat(10_000);
  const FULL_PATH = `${BASE}/intent/${LONG_ID}`;

  test('a read that is sent: request_path and the log entry are the same prefix, the request is whole', async () => {
    const result = await dispatch(withVerdict(posted('getIntent', { intentId: LONG_ID })));

    expect(result.status).toBe('dispatched');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([`${IC}${FULL_PATH}`]);
    expect(result.request?.path).toBe(FULL_PATH);
    expect(lastRow().request_path).toBe(FULL_PATH.slice(0, BOUND));
    expect(executingPaths()).toEqual([FULL_PATH.slice(0, BOUND)]);
  });

  test('a write preview (no token): request_path is the prefix, the previewed request is whole', async () => {
    const result = await dispatch(overridable(posted('deleteIntent', { intentId: LONG_ID }, { ready: false })), { override: true });

    expect(result.status).toBe('needs_confirmation');
    expect(result.request?.path).toBe(FULL_PATH);
    expect(lastRow().request_path).toBe(FULL_PATH.slice(0, BOUND));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('the target_id bound of #284 is unchanged: the first 128 characters of the id', async () => {
    await dispatch(posted('getIntent', { intentId: LONG_ID }), { dryRun: true });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastRow()).toMatchObject({ target_id: LONG_ID.slice(0, 128), request_path: FULL_PATH.slice(0, BOUND) });
  });
});

describe('a posted confirmation body names the path: it is cut at 1280 characters, a prefix, never rewritten', () => {
  /** A result signed ready, with the caller's own confirmation body: the preview is built from that body's path. */
  const withPostedPath = (path: string) =>
    withVerdict(posted('deleteIntent', { intentId: 'int-1' }, { ready: true, confirmationBody: { method: 'DELETE', path, operation: 'deleteIntent', target: { intentId: 'int-1' } } }));

  test.each([
    ['10 000 characters are cut to 1280', `/${'p'.repeat(9_999)}`, `/${'p'.repeat(BOUND - 1)}`],
    ['1281 characters are cut to 1280', `/${'q'.repeat(BOUND - 1)}z`, `/${'q'.repeat(BOUND - 1)}`],
    ['exactly 1280 characters are kept whole', `/${'r'.repeat(BOUND - 1)}`, `/${'r'.repeat(BOUND - 1)}`],
    ['whitespace and a credential shape are kept as posted', '  /intent/x token=abc\t', '  /intent/x token=abc\t'],
  ])('%s', async (_label, path, expected) => {
    const result = await dispatch(withPostedPath(path));

    expect(result.status).toBe('needs_confirmation');
    expect(lastRow().request_path).toBe(expected);
  });

  test('a path that is not a string still reads null', async () => {
    await dispatch(withVerdict(posted('deleteIntent', { intentId: 'int-1' }, { ready: true, confirmationBody: { method: 'DELETE', path: { p: 1 } } })));

    expect(lastRow().request_path).toBeNull();
  });
});

describe('every catalogue path with an id of at most 128 characters is recorded whole', () => {
  // The worst encoding: each character is three UTF-8 bytes, nine characters once encoded.
  const WIDEST_ID = '€'.repeat(128);
  const ID_OPERATIONS = [...getOperationCatalogue().entries()]
    // The two report reads also take {intentId}, which no target fills: they are refused before a request is built (#284).
    .filter(([, meta]) => /\{(?:id|draftId)\}/.test(meta.path) && !/\{intentId\}/.test(meta.path))
    .map(([operation, meta]) => ({ operation: operation as string, meta }));

  test('the list covers the catalogue, including the longest path', () => {
    expect(ID_OPERATIONS.map(({ operation }) => operation)).toEqual(expect.arrayContaining(['getIntent', 'deleteIntent', 'deleteDraft', 'authorSpecDraft']));
  });

  test.each(ID_OPERATIONS)('$operation ($meta.path)', async ({ operation, meta }) => {
    const expected = `${BASE}${meta.path.replace(/\{(?:id|draftId)\}/, encodeURIComponent(WIDEST_ID))}`;

    const result = await dispatch(overridable(posted(operation, { id: WIDEST_ID }, { ready: false })), { override: true, dryRun: true });

    expect(result.request?.path).toBe(expected);
    expect(expected.length).toBeLessThanOrEqual(1199);
    expect(lastRow().request_path).toBe(expected);
  });
});
