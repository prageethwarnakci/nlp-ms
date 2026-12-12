/**
 * Dispatch Intent Tool — the gaps #281 left in how a target id is handled (GitHub issue #284).
 *
 * OpenSpec change: close-dispatch-target-id-gaps
 * Capability:      dispatch-confirmation-gate
 *
 * Everything runs through handleDispatchIntentTool with `fetch` stubbed, and reads what `fetch` received:
 *
 *  - item 1: an honest id (`draft_77`, `ispec.v1`) and an encoded id are sent after the confirmation token, not refused
 *    by the client's own id guard once the token was issued;
 *  - item 2: a report read is never sent with a literal `{intentId}`. Issue #328 made the report reads dispatchable when the target
 *    names their ids (OpenSpec change dispatch-fail-closed-and-report-reads); a report read without them is refused with
 *    MISSING_TARGET_ID. Both are pinned in dispatch-report-reads.test.ts;
 *  - item 3: a read posted with no id is refused, never sent as `GET .../{id}`;
 *  - item 6: the bootstrap's log line does not blame DISPATCH_TOKEN_SECRET for every failure (since issue #237 Phase 2 a
 *    missing secret refuses the override before the bootstrap is reached).
 *
 * (Item 4, the bound on the posted id in the audit row and the override log line, is in dispatch-intent-override-audit.test.ts,
 * which has the helpers for both. Item 5, the trailing `.`, is in operation-classifier.test.ts. The resolve-side log line is in
 * intent-resolution-dispatch-gate-log.test.ts.)
 */

import { describe, test, expect, vi } from 'vitest';
import { buildConfirmationBody } from '../../../src/tools/operation-dispatcher';
import { signConfirmation } from '../../../src/tools/confirmation-tokens';
import { getOperationCatalogue } from '../../../src/tools/operation-catalogue';
import * as harness from './helpers/dispatch-intent-harness';

// The dispatch audit write is fail-open; mocked so the test stays hermetic.
vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn(async () => undefined),
}));

const { DISPATCH_SECRET: SECRET, IC_MS_URL: IC, ID_MS_URL: ID, fetchMock, mockLogger, postedResult: posted, dispatchResult: dispatch, sentRequests: sent, withVerdict } = harness;
/** Holds an override lifts (issue #237 Phase 2: an override needs a signed verdict that allows it). */
const INFERRED = { withheld: ['OPERATION_INFERRED'] };
/** The holds resolveIntent signs for a write whose path takes an id and whose target names none: refused to an override. */
const ID_REQUIRED = { withheld: ['TARGET_ID_REQUIRED'], noOverride: ['TARGET_ID_REQUIRED'] };
const BASE = '/intentManagement/v5';

harness.useDispatchHarness(harness.TWO_SERVICE_ENV);

// ── Item 1: an id the client's guard used to refuse after the token was issued ──

/** Every catalogue operation that is sent through executeConditionalRequest: the ETag read, then the write. */
const IF_MATCH_OPERATIONS = [...getOperationCatalogue().entries()]
  .filter(([, meta]) => meta.ifMatch)
  .map(([operation, meta]) => ({ operation: operation as string, meta }));

/** Ids resolveIntent writes that the old guard refused (`_`, `.`), and ids that need encoding (every one of those the guard refused). */
const IDS = ['int-1234', 'draft_77', 'ispec.v1', 'a/b', 'ü-1', 'a%2Fb', 'int-1\n', 'a?y=1'];

function pathFor(template: string, id: string): string {
  return `${BASE}${template}`.replace('{id}', () => encodeURIComponent(id)).replace('{draftId}', () => encodeURIComponent(id));
}

describe('an id the service writes, or encodes, is sent after the confirmation token (it is not refused once the token was issued)', () => {
  test('every catalogue operation that sends If-Match is covered', () => {
    expect(IF_MATCH_OPERATIONS.map(({ operation }) => operation).sort()).toEqual(
      ['authorSpecDraft', 'deleteDraft', 'deleteIntent', 'replaceDraft', 'replaceIntent', 'retireSpecification', 'submitExistingDraft']
    );
  });

  describe.each(IF_MATCH_OPERATIONS)('$operation ($meta.path)', ({ operation, meta }) => {
    test.each(IDS)('%j: the signed request goes out, ETag read first', async (id) => {
      const resolved = posted(operation, { intentId: id }, { ready: true }, { name: 'x' });
      const confirmationBody = buildConfirmationBody(resolved.operation!, resolved.requestBody);
      const confirmationToken = signConfirmation(confirmationBody, SECRET);
      resolved.dispatch = { ready: true, confirmationToken, confirmationBody };

      const result = await dispatch(withVerdict(resolved), { confirmationToken });

      const url = `${meta.service === 'id-ms' ? ID : IC}${pathFor(meta.path, id)}`;
      expect(result.status).toBe('dispatched');
      expect(sent()).toEqual([
        { method: 'GET', url },
        { method: meta.method.toUpperCase(), url },
      ]);
    });
  });

  test.each(['draft_77', 'a/b'])('%j: the override bootstrap, then the confirmed delete', async (id) => {
    const notReady = withVerdict(posted('deleteIntent', { intentId: id }, { ready: false }), INFERRED);
    const preview = await dispatch(notReady, { override: true });
    expect(preview.status).toBe('needs_confirmation');
    expect(sent()).toEqual([]);

    const result = await dispatch(notReady, { override: true, confirmationToken: preview.confirmationToken });

    const url = `${IC}${BASE}/intent/${encodeURIComponent(id)}`;
    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([
      { method: 'GET', url },
      { method: 'DELETE', url },
    ]);
  });
});

// ── Item 3: a read posted with no id ─────────────────────────────────────────

describe('a read posted with no id is refused with MISSING_TARGET_ID, as a write is: no request, no literal {id}', () => {
  const ID_LESS: Array<[string, unknown]> = [
    ['getIntent', undefined],
    ['getIntent', {}],
    ['getIntent', { intentId: '' }],
    ['getSpecification', { specId: '' }],
    ['getDraft', {}],
  ];

  test.each(ID_LESS)('%s %j', async (operation, target) => {
    // resolveIntent signs TARGET_ID_REQUIRED for such a result (issue #237 Phase 2); this verdict is signed ready so that the
    // dispatcher's own target-id check, behind the verdict, is what is tested.
    const real = await dispatch(withVerdict(posted(operation, target)));
    const dry = await dispatch(posted(operation, target), { dryRun: true });

    for (const result of [real, dry]) {
      expect(result).toMatchObject({ status: 'needs_renegotiation', operation, reason: 'MISSING_TARGET_ID', error: { code: 'MISSING_TARGET_ID' } });
      expect(result.request).toBeUndefined();
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a list takes no id and is still sent', async () => {
    const result = await dispatch(withVerdict(posted('listIntents', undefined)));

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([{ method: 'GET', url: `${IC}${BASE}/intent` }]);
  });

  test('a read with an id is still sent to that id', async () => {
    await dispatch(withVerdict(posted('getDraft', { draftId: 'draft_77' })));

    expect(sent()).toEqual([{ method: 'GET', url: `${ID}${BASE}/intentSpecification/draft/draft_77` }]);
  });
});

// ── A write posted with no id: refused before a token is issued (cross-agent review CR-001) ──

describe('a write posted with no id is refused with MISSING_TARGET_ID before any token is issued or request sent', () => {
  // Before: the override bootstrap signed a token over the empty id segment (`.../intent/`), and the confirmed call was then
  // refused with MISSING_TARGET_ID, the same "refused after the token" pattern as item 1.
  const ID_LESS_WRITES: Array<[string, unknown]> = [
    ['deleteIntent', undefined],
    ['submitExistingDraft', {}],
    ['replaceIntent', { intentId: '' }],
    ['deleteDraft', { draftId: '' }],
    ['retireSpecification', { specId: '' }],
  ];

  test.each(ID_LESS_WRITES)('%s %j: the override bootstrap issues no token', async (operation, target) => {
    // Issue #237 Phase 2: the verdict resolveIntent signs for it (TARGET_ID_REQUIRED) refuses the override first ...
    const honest = await dispatch(withVerdict(posted(operation, target, { ready: false }, { name: 'x' }), ID_REQUIRED), { override: true });
    expect(honest).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(honest.confirmationToken).toBeUndefined();
    // ... and a verdict an override lifts still meets the dispatcher's own target-id check before the bootstrap.
    const result = await dispatch(withVerdict(posted(operation, target, { ready: false }, { name: 'x' }), INFERRED), { override: true });

    expect(result).toMatchObject({ status: 'needs_renegotiation', operation, reason: 'MISSING_TARGET_ID', error: { code: 'MISSING_TARGET_ID' } });
    expect(result.confirmationToken).toBeUndefined();
    expect(result.request).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each(ID_LESS_WRITES)('%s %j: a result posted ready with no token gets no preview', async (operation, target) => {
    // Signed ready (issue #237 Phase 2), so the call would otherwise get a bootstrap token: the target-id check comes first.
    const result = await dispatch(withVerdict(posted(operation, target, { ready: true }, { name: 'x' })));

    expect(result).toMatchObject({ status: 'needs_renegotiation', error: { code: 'MISSING_TARGET_ID' } });
    expect(result.request).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a write with an id still bootstraps its token', async () => {
    const result = await dispatch(withVerdict(posted('deleteIntent', { intentId: 'int-1' }, { ready: false }), INFERRED), { override: true });

    expect(result.status).toBe('needs_confirmation');
    expect(result.confirmationToken).toEqual(expect.any(String));
  });

  test('the readiness check still comes first: a not-ready id-less write without override is DISPATCH_NOT_READY', async () => {
    const result = await dispatch(withVerdict(posted('deleteIntent', undefined, { ready: false }), ID_REQUIRED));

    expect(result.error?.code).toBe('DISPATCH_NOT_READY');
    expect(result.reason).toBe('HOLDS');
  });
});

// ── Item 6: the bootstrap's log line ─────────────────────────────────────────

describe('without DISPATCH_TOKEN_SECRET the override bootstrap is not reached', () => {
  // Issue #237 Phase 2 (design D1): without DISPATCH_TOKEN_SECRET no dispatch verdict verifies, so the override is refused
  // before the bootstrap, which is never reached without the secret.
  test('without DISPATCH_TOKEN_SECRET the override is refused (VERDICT_INVALID): no token, nothing sent, no bootstrap entry', async () => {
    const notReady = withVerdict(posted('deleteIntent', { intentId: 'int-1' }, { ready: false }), INFERRED);
    delete process.env.DISPATCH_TOKEN_SECRET;

    const result = await dispatch(notReady, { override: true });

    expect(result).toMatchObject({ status: 'rejected', reason: 'VERDICT_INVALID', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(result.confirmationToken).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mockLogger.warn.mock.calls.find(([message]) => /bootstrap confirmation token/.test(String(message)))).toBeUndefined();
  });
});
