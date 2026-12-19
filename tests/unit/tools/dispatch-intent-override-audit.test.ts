/**
 * Dispatch Intent Tool: an accepted override is recorded (audit row and one warn entry).
 *
 * OpenSpec changes: audit-accepted-dispatch-overrides (issue #237, Phase 1) and
 *                   sign-dispatch-verdict-and-single-use-tokens (issue #237, Phase 2)
 * Capability:      dispatch-override-audit
 *
 * `dispatchIntent` refuses `override:true` for a posted result whose operation confidence is 0 (or missing) or
 * whose `operation.candidates` is non-empty, and, since Phase 2, for one whose dispatch verdict is missing,
 * invalid, expired, issued for another request, or names a hold no override lifts. An accepted override used to
 * leave no trace: the audit row had ten columns and none said that an override was set, what readiness the
 * caller posted, which target and path the request named, or that the supplied `operationClass` disagreed
 * with the catalogue. These tests drive everything through handleDispatchIntentTool with `fetch` stubbed,
 * `auditDispatch` mocked (the row it is handed is the observation) and a mock logger.
 *
 * Most tests here post a result signed as resolveIntent would sign it (`posted`), so that the subject is what is
 * recorded once an override passes the verdict check; which overrides pass is pinned in
 * dispatch-intent-verdict-tokens.test.ts. The block at the end pins, at the level of the audit row, the refusals
 * of the two Phase 1 "known gaps": a forged ready result and a replayed token.
 *
 * The row's field names are the column names (snake_case), because DispatchAuditData mirrors the table.
 */

import { describe, test, expect, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling';
import { handleDispatchIntentTool, type DispatchIntentResult } from '../../../src/tools/dispatch-intent';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { buildConfirmationBody } from '../../../src/tools/operation-dispatcher';
import { signConfirmation } from '../../../src/tools/confirmation-tokens';
import { auditDispatch } from '../../../src/db/audit-repository';
import { fetchMock, mockLogger, useDispatchHarness, withVerdict } from './helpers/dispatch-intent-harness';

// The dispatch audit write is mocked: the row it receives is what these tests read, and no Postgres is reached.
vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn(async () => undefined),
}));

// The real, fail-open auditDispatch needs a pool; for the "audit store is down" case it finds none and says so.
vi.mock('../../../src/db/pool', () => ({
  getAuditPool: vi.fn(() => {
    throw new Error('audit store unavailable');
  }),
}));

// ── Harness ──────────────────────────────────────────────────────────────────

const auditMock = vi.mocked(auditDispatch);

const SECRET = 'test-secret-123';
const SERVICE_BEARER = 'bearer-canary-8e1c4a';
const BODY_CANARY = 'canary-body-fragment-7f3a';
const CONFIRMATION_CANARY = 'canary-confirmation-fragment-2d9b';
const TOKEN_CANARY = 'canary-token-fragment-90c1e5';
const LABEL_CANARY = 'canary-free-text-class-label-6b2f';
const BASE_URL = 'http://ic-ms:3000/intentManagement/v5';

const VICTIM = 'victim-123';
const RESOLVE_REQUEST_ID = 'resolve-req-237';
const VICTIM_PATH = `/intentManagement/v5/intent/${VICTIM}`;
const ACCEPTED_MESSAGE = 'Dispatch override accepted';
const ACCEPTED_KEYS = ['bypassedReadinessGate', 'callerId', 'dryRun', 'operation', 'postedReady', 'requestId', 'resolutionRequestId', 'targetId'];
const MISMATCH_MESSAGE = 'Supplied operationClass differs from catalogue safety class; catalogue class governs';

useDispatchHarness({
  DISPATCH_TOKEN_SECRET: SECRET,
  IC_MS_BASE_URL: 'http://ic-ms:3000',
  IC_MS_BEARER_TOKEN: SERVICE_BEARER,
  ID_MS_BASE_URL: undefined,
  ID_MS_BEARER_TOKEN: undefined,
});

// ── Builders and observations ────────────────────────────────────────────────

/** A posted resolve result, loose on purpose: a caller can post any shape (the REST route does not apply the MCP schema). */
interface Posted {
  resolved: boolean;
  requestId?: unknown;
  operation: {
    service: string;
    operation: string;
    operationClass?: unknown;
    inScope: boolean;
    confidence?: number;
    reason: string;
    target?: unknown;
    candidates?: unknown[];
  };
  dispatch?: unknown;
  requestBody?: unknown;
}

/**
 * The hand-built result of the reported attack: a deleteIntent for `victim-123` that is withheld (dispatch.ready false).
 * Unsigned: since issue #237 Phase 2 it carries no dispatch verdict, so it is never ready and its override is refused.
 */
function forged(edit?: (result: Posted) => void): IntentResolutionResult {
  const result: Posted = {
    resolved: true,
    requestId: RESOLVE_REQUEST_ID,
    operation: {
      service: 'ic-ms',
      operation: 'deleteIntent',
      operationClass: 'destructive',
      inScope: true,
      confidence: 1.0,
      reason: 'defined',
      target: { intentId: VICTIM },
    },
    dispatch: { ready: false },
    requestBody: {},
  };
  edit?.(result);
  return result as unknown as IntentResolutionResult;
}

/** The hold a signed `posted` result is withheld for: one an override may lift (issue #237 Phase 2, design D3). */
const OVERRIDABLE_HOLD = { withheld: ['TARGETS_DIVERGENCE'] };

/**
 * `forged(edit)` with the dispatch verdict resolveIntent would sign (issue #237 Phase 2), over the result as `edit` left it:
 * ready when it posts `dispatch.ready: true`, otherwise withheld for a hold an override may lift. A stand-in whatever
 * resolveIntent would hold that shape for, so that these tests reach what is recorded once an override is accepted.
 */
function posted(edit?: (result: Posted) => void): IntentResolutionResult {
  const result = forged(edit);
  const postedReady = (result.dispatch as { ready?: unknown } | undefined)?.ready === true;
  return withVerdict(result, postedReady ? {} : OVERRIDABLE_HOLD, SECRET);
}

/** The same shape for another operation (a read or a create). */
function postedFor(operation: string, operationClass: string, target?: unknown, requestBody: unknown = {}): IntentResolutionResult {
  return posted((r) => {
    r.operation.operation = operation;
    r.operation.operationClass = operationClass;
    if (target === undefined) delete r.operation.target;
    else r.operation.target = target;
    r.requestBody = requestBody;
  });
}

function dispatch(
  resolveResult: IntentResolutionResult | undefined,
  extra: { confirmationToken?: string; override?: unknown; dryRun?: unknown; sessionId?: string } = {}
): Promise<DispatchIntentResult> {
  return handleDispatchIntentTool(null, mockLogger as unknown as Logger, { resolveResult, ...extra } as never);
}

/** The confirmation body and a token signed for it, the way resolveIntent issues them. */
function issuedFor(result: IntentResolutionResult) {
  const confirmationBody = buildConfirmationBody(result.operation!, (result as unknown as Posted).requestBody);
  return { confirmationBody, token: signConfirmation(confirmationBody, SECRET) };
}

/** A dispatch-ready result with the token resolveIntent would have handed over. */
function readyWithToken(edit?: (result: Posted) => void): { resolveResult: IntentResolutionResult; token: string } {
  const { confirmationBody, token } = issuedFor(posted(edit));
  return {
    resolveResult: posted((r) => {
      edit?.(r);
      r.dispatch = { ready: true, confirmationBody, confirmationToken: token };
    }),
    token,
  };
}

type Row = Record<string, unknown>;
const rows = (): Row[] => auditMock.mock.calls.map(([row]) => row as unknown as Row);
const lastRow = (): Row => rows().at(-1)!;

type Entry = [message: string, fields: Record<string, unknown>];
const acceptedEntries = (): Entry[] => mockLogger.warn.mock.calls.filter(([message]) => message === ACCEPTED_MESSAGE) as Entry[];
const mismatchEntries = (): Entry[] => mockLogger.warn.mock.calls.filter(([message]) => message === MISMATCH_MESSAGE) as Entry[];

/** "METHOD url" for every request the stubbed IC-MS received, in order. */
function sentRequests(): string[] {
  return fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${url}`);
}

/** Every argument of every logger call, serialised. */
function everythingLogged(): string {
  return JSON.stringify([mockLogger.debug, mockLogger.info, mockLogger.warn, mockLogger.error, mockLogger.fatal].map((fn) => fn.mock.calls));
}

/** Neither the audit rows nor any log entry carry any of `forbidden`. */
function expectNoneRecorded(forbidden: string[]): void {
  const recorded = JSON.stringify(rows()) + everythingLogged();
  for (const value of forbidden) expect(recorded).not.toContain(value);
}

// ═══════════════════════════════════════════════════════════════════════════
// An accepted override is recorded
// ═══════════════════════════════════════════════════════════════════════════

describe('an accepted override is recorded in the audit row and as one warn entry', () => {
  test('bootstrap: an override on a withheld deleteIntent (dispatch.ready:false, no token) is needs_confirmation, and the row and the log say so', async () => {
    const result = await dispatch(posted(), { override: true });

    // The unchanged behaviour: a confirmation preview and a bootstrap token, nothing sent.
    expect(result).toMatchObject({ status: 'needs_confirmation', operation: 'deleteIntent' });
    expect(result.confirmationToken).toEqual(expect.any(String));
    expect(sentRequests()).toEqual([]);

    expect(rows()).toHaveLength(1);
    expect(lastRow()).toMatchObject({
      resolution_request_id: RESOLVE_REQUEST_ID,
      operation: 'deleteIntent',
      outcome: 'needs_confirmation',
      override_accepted: true,
      posted_dispatch_ready: false,
      target_id: VICTIM,
      request_path: VICTIM_PATH,
      operation_class_mismatch: null,
    });

    // Exactly one warn entry in the whole call, and it is the acceptance.
    expect(mockLogger.warn).toHaveBeenCalledTimes(1);
    expect(acceptedEntries()).toHaveLength(1);
    const [[message, fields]] = acceptedEntries();
    expect(message).toBe(ACCEPTED_MESSAGE);
    expect(Object.keys(fields).sort()).toEqual(ACCEPTED_KEYS);
    expect(fields).toEqual({
      requestId: lastRow().request_id,
      resolutionRequestId: RESOLVE_REQUEST_ID,
      operation: 'deleteIntent',
      targetId: VICTIM,
      postedReady: false,
      bypassedReadinessGate: true,
      dryRun: false,
      callerId: 'anonymous',
    });
  });

  test('the confirmed second call (same result, override, the returned token) is dispatched; two calls leave two rows and two warn entries', async () => {
    const resolveResult = posted();
    const preview = await dispatch(resolveResult, { override: true });
    const final = await dispatch(resolveResult, { override: true, confirmationToken: preview.confirmationToken });

    expect(final).toMatchObject({ status: 'dispatched', operation: 'deleteIntent' });
    expect(sentRequests()).toEqual([`GET ${BASE_URL}/intent/${VICTIM}`, `DELETE ${BASE_URL}/intent/${VICTIM}`]);

    expect(rows()).toHaveLength(2);
    expect(rows()[0]).toMatchObject({ outcome: 'needs_confirmation', override_accepted: true, request_path: VICTIM_PATH });
    expect(rows()[1]).toMatchObject({
      resolution_request_id: RESOLVE_REQUEST_ID,
      operation: 'deleteIntent',
      outcome: 'dispatched',
      http_status: 200,
      override_accepted: true,
      posted_dispatch_ready: false,
      target_id: VICTIM,
      request_path: VICTIM_PATH,
      operation_class_mismatch: null,
    });
    expect(rows()[0].request_id).not.toBe(rows()[1].request_id);

    const entries = acceptedEntries();
    expect(entries).toHaveLength(2);
    expect(entries.map(([, fields]) => fields.requestId)).toEqual([rows()[0].request_id, rows()[1].request_id]);
    for (const [, fields] of entries) expect(fields).toMatchObject({ bypassedReadinessGate: true, postedReady: false, dryRun: false });
  });

  test('an override on a result that was already dispatch-ready (its own token) is accepted: posted_dispatch_ready true, bypassedReadinessGate false', async () => {
    const { resolveResult, token } = readyWithToken();

    const result = await dispatch(resolveResult, { override: true, confirmationToken: token });

    expect(result).toMatchObject({ status: 'dispatched', operation: 'deleteIntent' });
    expect(lastRow()).toMatchObject({ outcome: 'dispatched', override_accepted: true, posted_dispatch_ready: true, target_id: VICTIM, request_path: VICTIM_PATH });
    expect(acceptedEntries()).toHaveLength(1);
    const [[, fields]] = acceptedEntries();
    expect(fields).toMatchObject({ postedReady: true, bypassedReadinessGate: false, dryRun: false });
  });

  // Issue #237 Phase 2: the gate reads the verdict's readiness, so bypassedReadinessGate follows the verdict, while
  // postedReady and posted_dispatch_ready still record what the caller posted.
  test.each([
    ['posts dispatch.ready:true while its verdict withholds dispatch', true, OVERRIDABLE_HOLD, true],
    ['posts dispatch.ready:false while its verdict is ready', false, {}, false],
  ])('bypassedReadinessGate follows the verdict, postedReady the posted readiness: a result that %s', async (_what, postedReady, holds, bypassed) => {
    const resolveResult = withVerdict(forged((r) => { r.dispatch = { ready: postedReady }; }), holds, SECRET);

    const result = await dispatch(resolveResult, { override: true });

    expect(result.status).toBe('needs_confirmation');
    expect(lastRow()).toMatchObject({ override_accepted: true, posted_dispatch_ready: postedReady });
    expect(acceptedEntries()).toHaveLength(1);
    expect(acceptedEntries()[0][1]).toMatchObject({ postedReady, bypassedReadinessGate: bypassed, dryRun: false });
  });

  test('a dry run with an override on a write is accepted and recorded as dry_run; a dry run never bypasses the readiness gate', async () => {
    const result = await dispatch(posted(), { override: true, dryRun: true });

    expect(result).toMatchObject({ status: 'dry_run', operation: 'deleteIntent' });
    expect(sentRequests()).toEqual([]);
    expect(lastRow()).toMatchObject({
      outcome: 'dry_run',
      override_accepted: true,
      posted_dispatch_ready: false,
      target_id: VICTIM,
      request_path: VICTIM_PATH,
    });
    expect(acceptedEntries()).toHaveLength(1);
    const [[, fields]] = acceptedEntries();
    expect(fields).toMatchObject({ dryRun: true, postedReady: false, bypassedReadinessGate: false });
  });

  test.each([
    ['getIntent', postedFor('getIntent', 'read', { intentId: VICTIM }), VICTIM, VICTIM_PATH],
    ['listIntents', postedFor('listIntents', 'read'), null, '/intentManagement/v5/intent'],
  ] as Array<[string, IntentResolutionResult, string | null, string]>)(
    'a dry run with an override on a read (%s) is accepted and recorded as dry_run (nothing is sent; issue #285), and nothing is fetched',
    async (operation, resolveResult, targetId, path) => {
      const result = await dispatch(resolveResult, { override: true, dryRun: true });

      expect(result.status).toBe('dry_run');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(lastRow()).toMatchObject({ operation, outcome: 'dry_run', override_accepted: true, posted_dispatch_ready: false, target_id: targetId, request_path: path });
      expect(acceptedEntries()).toHaveLength(1);
      expect(acceptedEntries()[0][1]).toMatchObject({ operation, targetId, dryRun: true, bypassedReadinessGate: false });
    }
  );

  test('the log always carries all seven keys: resolutionRequestId and targetId are null when the result has none (and a non-string requestId is not logged)', async () => {
    const noRequestId = postedFor('listIntents', 'read');
    delete (noRequestId as unknown as Posted).requestId;
    await dispatch(noRequestId, { override: true, dryRun: true });
    await dispatch(posted((r) => { r.requestId = 4242; }), { override: true });

    expect(acceptedEntries()).toHaveLength(2);
    const [[, withNone], [, withNumber]] = acceptedEntries();
    expect(Object.keys(withNone).sort()).toEqual(ACCEPTED_KEYS);
    expect(withNone).toMatchObject({ operation: 'listIntents', resolutionRequestId: null, targetId: null });
    expect(Object.keys(withNumber).sort()).toEqual(ACCEPTED_KEYS);
    expect(withNumber).toMatchObject({ operation: 'deleteIntent', resolutionRequestId: null, targetId: VICTIM });
  });

  test('an override accepted on a call that then fails the token check is still recorded as accepted (INVALID_TOKEN, no request built)', async () => {
    const result = await dispatch(posted(), { override: true, confirmationToken: 'a-token-nobody-signed' });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
    expect(sentRequests()).toEqual([]);
    expect(lastRow()).toMatchObject({ outcome: 'rejected', override_accepted: true, posted_dispatch_ready: false, target_id: VICTIM, request_path: null });
    expect(acceptedEntries()).toHaveLength(1);
  });

  test('request_path is the request that was built, not the posted target: a posted confirmation body names another path than the posted target', async () => {
    const otherPath = '/intentManagement/v5/intent/other-555';
    const resolveResult = posted((r) => {
      r.dispatch = {
        ready: true,
        confirmationBody: { method: 'DELETE', path: otherPath, operation: 'deleteIntent', requestBody: {}, target: { intentId: 'other-555' } },
      };
    });

    const result = await dispatch(resolveResult, { override: true });

    expect(result.status).toBe('needs_confirmation');
    // target_id describes the posted operation target; request_path is what the dispatcher built from the posted body.
    expect(lastRow()).toMatchObject({ override_accepted: true, posted_dispatch_ready: true, target_id: VICTIM, request_path: otherPath });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// The class mismatch that was only logged is stored
// ═══════════════════════════════════════════════════════════════════════════

describe('a supplied operationClass that differs from the catalogue is stored in the row (never the raw label)', () => {
  const withLabel = (label: unknown) => posted((r) => { r.operation.operationClass = label; });

  test('a recognised wrong class: deleteIntent labelled "read" stores {supplied:"read", catalogue:"destructive"}; the existing warn is unchanged', async () => {
    const result = await dispatch(withLabel('read'), { override: true });

    // The catalogue's class decides everything: still a confirmation preview for a destructive operation.
    expect(result).toMatchObject({ status: 'needs_confirmation', operationClass: 'destructive' });
    expect(lastRow()).toMatchObject({ override_accepted: true, operation_class_mismatch: { supplied: 'read', catalogue: 'destructive' } });

    // The existing mismatch warning, field for field as before this change.
    const mismatches = mismatchEntries();
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0][1]).toEqual({ requestId: lastRow().request_id, operation: 'deleteIntent', suppliedClass: 'read', catalogueClass: 'destructive' });
    expect(acceptedEntries()).toHaveLength(1);
  });

  test('the mismatch is stored whether or not an override was sent (a ready result with its token and a wrong label)', async () => {
    const { resolveResult, token } = readyWithToken((r) => { r.operation.operationClass = 'read'; });

    const result = await dispatch(resolveResult, { confirmationToken: token });

    expect(result).toMatchObject({ status: 'dispatched' });
    expect(lastRow()).toMatchObject({ override_accepted: false, operation_class_mismatch: { supplied: 'read', catalogue: 'destructive' } });
    expect(acceptedEntries()).toEqual([]);
  });

  test('a free-text label is stored as "invalid" and no character of it appears in the row or any log entry', async () => {
    const label = `${LABEL_CANARY}${'z'.repeat(5000)}`;

    await dispatch(withLabel(label), { override: true });

    expect(lastRow()).toMatchObject({ override_accepted: true, operation_class_mismatch: { supplied: 'invalid', catalogue: 'destructive' } });
    expectNoneRecorded([LABEL_CANARY, 'zzzzzzzzzz']);
  });

  test.each([
    ['a number', 4242424242],
    ['an object', { secret: TOKEN_CANARY }],
    ['a recognised class in another letter case', 'READ'],
  ])('a non-string or unrecognised label (%s) is stored as "invalid"', async (_what, label) => {
    await dispatch(withLabel(label), { override: true });

    expect(lastRow()).toMatchObject({ operation_class_mismatch: { supplied: 'invalid', catalogue: 'destructive' } });
    expectNoneRecorded([TOKEN_CANARY, '4242424242']);
  });

  test('no label at all is stored as "absent"', async () => {
    const resolveResult = posted();
    delete (resolveResult as unknown as Posted).operation.operationClass;

    await dispatch(resolveResult, { override: true });

    expect(lastRow()).toMatchObject({ override_accepted: true, operation_class_mismatch: { supplied: 'absent', catalogue: 'destructive' } });
  });

  test('agreement stores null', async () => {
    await dispatch(withLabel('destructive'), { override: true });

    expect(lastRow()).toMatchObject({ override_accepted: true, operation_class_mismatch: null });
    expect(mismatchEntries()).toEqual([]);
  });

  test('an operation that is not in the catalogue stores null (there is no catalogue class to disagree with)', async () => {
    const result = await dispatch(postedFor('bogusOperation', 'read', { intentId: VICTIM }, { name: 'one' }), { override: true });

    expect(result.status).toBe('needs_confirmation');
    expect(lastRow()).toMatchObject({ operation: 'bogusOperation', outcome: 'needs_confirmation', override_accepted: true, operation_class_mismatch: null });
    expect(mismatchEntries()).toEqual([]);
  });
});

// Review pass 1, F1: the mismatch describes the POSTED result, like posted_dispatch_ready and target_id, so it is
// derived from the input and every row carries it. It used to be set only inside the class check, which a call refused
// earlier never reaches, so a forged "read" label on a refused delete read as NULL, which means "the classes agree".
describe('the class mismatch describes the posted result: a call refused before the class check records it too', () => {
  const MISMATCH = { supplied: 'read', catalogue: 'destructive' };
  const forgedRead = (r: Posted): void => { r.operation.operationClass = 'read'; };

  const REFUSED: Array<[string, (r: Posted) => void, { override?: unknown; dryRun?: unknown }, string, string]> = [
    ['DISPATCH_NOT_READY (dispatch.ready false, no override)', forgedRead, {}, 'DISPATCH_NOT_READY', 'error'],
    ['OVERRIDE_NOT_ALLOWED (confidence 0)', (r) => { forgedRead(r); r.operation.confidence = 0; }, { override: true }, 'OVERRIDE_NOT_ALLOWED', 'rejected'],
    ['OVERRIDE_NOT_ALLOWED (no confidence)', (r) => { forgedRead(r); delete r.operation.confidence; }, { override: true }, 'OVERRIDE_NOT_ALLOWED', 'rejected'],
    ['OVERRIDE_NOT_ALLOWED (candidates)', (r) => { forgedRead(r); r.operation.candidates = [{ operation: 'deleteIntent' }, { operation: 'getIntent' }]; }, { override: true }, 'OVERRIDE_NOT_ALLOWED', 'rejected'],
    ['INVALID_INPUT (a non-boolean override)', forgedRead, { override: 'true' }, 'INVALID_INPUT', 'error'],
    ['INVALID_INPUT (a non-boolean dryRun)', forgedRead, { override: true, dryRun: 'yes' }, 'INVALID_INPUT', 'error'],
  ];

  test.each(REFUSED)('%s: the row stores the disagreement, override_accepted is false and the class-check log line does not fire', async (_why, edit, extra, code, outcome) => {
    const result = await dispatch(posted(edit), extra);

    expect(result).toMatchObject({ status: outcome, error: { code } });
    expect(sentRequests()).toEqual([]);
    expect(lastRow()).toMatchObject({ outcome, override_accepted: false, request_path: null, operation_class_mismatch: MISMATCH });
    // The existing warn at the class check stays where it is and fires only when a call reaches it.
    expect(mismatchEntries()).toEqual([]);
    expect(acceptedEntries()).toEqual([]);
  });

  test('a read operation labelled as destructive is stored the other way round on a refused call', async () => {
    const result = await dispatch(postedFor('getIntent', 'destructive', { intentId: VICTIM }));

    expect(result).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
    expect(lastRow()).toMatchObject({ override_accepted: false, operation_class_mismatch: { supplied: 'destructive', catalogue: 'read' } });
    expect(mismatchEntries()).toEqual([]);
  });

  test('a call that does reach the class check still logs it once, with its four keys, and stores the same disagreement', async () => {
    const result = await dispatch(posted(forgedRead), { override: true, confirmationToken: 'a-token-nobody-signed' });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
    expect(lastRow()).toMatchObject({ operation_class_mismatch: MISMATCH });
    expect(mismatchEntries()).toHaveLength(1);
    expect(Object.keys(mismatchEntries()[0][1]).sort()).toEqual(['catalogueClass', 'operation', 'requestId', 'suppliedClass']);
    expect(mismatchEntries()[0][1]).toEqual({ requestId: lastRow().request_id, operation: 'deleteIntent', suppliedClass: 'read', catalogueClass: 'destructive' });
  });

  describe('the supplied label keeps the safe vocabulary on a refused call', () => {
    const LABELS: Array<[string, unknown, string]> = [
      ['a long free-text label', `${LABEL_CANARY}${'z'.repeat(5000)}`, 'invalid'],
      ['a number', 4242424242, 'invalid'],
      ['an object', { secret: TOKEN_CANARY }, 'invalid'],
      ['a recognised class in another letter case', 'READ', 'invalid'],
      ['no label at all', undefined, 'absent'],
      ['a null label', null, 'absent'],
    ];

    test.each(LABELS)('%s: stored in the safe vocabulary, never as the raw value', async (_what, label, supplied) => {
      const resolveResult = posted((r) => {
        if (label === undefined) delete r.operation.operationClass;
        else r.operation.operationClass = label;
      });

      const result = await dispatch(resolveResult);

      expect(result).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
      expect(lastRow()).toMatchObject({ override_accepted: false, operation_class_mismatch: { supplied, catalogue: 'destructive' } });
      expectNoneRecorded([LABEL_CANARY, 'zzzzzzzzzz', TOKEN_CANARY, '4242424242']);
    });

    test('an override rejected for confidence 0 with a free-text label stores "invalid" and none of its text', async () => {
      const result = await dispatch(posted((r) => { r.operation.operationClass = LABEL_CANARY; r.operation.confidence = 0; }), { override: true });

      expect(result).toMatchObject({ status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
      expect(lastRow()).toMatchObject({ override_accepted: false, operation_class_mismatch: { supplied: 'invalid', catalogue: 'destructive' } });
      expectNoneRecorded([LABEL_CANARY]);
    });
  });

  describe('NULL when there is no disagreement to record, on a refused call too', () => {
    const setOperation = (value: unknown) => (r: Posted): void => { (r.operation as { operation: unknown }).operation = value; };

    const NO_DISAGREEMENT: Array<[string, IntentResolutionResult | undefined]> = [
      ['the classes agree', posted((r) => { r.operation.operationClass = 'destructive'; })],
      ['a read labelled read', postedFor('getIntent', 'read', { intentId: VICTIM })],
      ['an operation the catalogue does not know', postedFor('bogusOperation', 'read', { intentId: VICTIM })],
      ['an operation named like an Object.prototype member', posted(setOperation('constructor'))],
      ['an operation named __proto__', posted(setOperation('__proto__'))],
      ['a non-string operation (a number)', posted(setOperation(4242))],
      ['a non-string operation (an object)', posted(setOperation({ nested: 'deleteIntent' }))],
      ['a non-string operation (an array)', posted(setOperation(['deleteIntent']))],
      ['no operation name at all', posted((r) => { delete (r.operation as { operation?: unknown }).operation; })],
      ['no resolveResult', undefined],
      ['a resolveResult with no operation', { resolved: true, requestId: RESOLVE_REQUEST_ID, dispatch: { ready: false } } as unknown as IntentResolutionResult],
    ];

    test.each(NO_DISAGREEMENT)('%s: operation_class_mismatch is null', async (_what, resolveResult) => {
      const result = await dispatch(resolveResult);

      expect(result.status).toBe('error');
      expect(rows()).toHaveLength(1);
      expect(lastRow()).toMatchObject({ override_accepted: false, operation_class_mismatch: null });
      expect(mismatchEntries()).toEqual([]);
    });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Negatives: what is NOT recorded as accepted
// ═══════════════════════════════════════════════════════════════════════════

describe('an override that was not accepted is not recorded as accepted', () => {
  test('no override: a dispatch-ready result with its own token has override_accepted false and no acceptance entry', async () => {
    const { resolveResult, token } = readyWithToken();

    const result = await dispatch(resolveResult, { confirmationToken: token });

    expect(result.status).toBe('dispatched');
    expect(lastRow()).toMatchObject({ outcome: 'dispatched', override_accepted: false, posted_dispatch_ready: true, target_id: VICTIM, request_path: VICTIM_PATH, operation_class_mismatch: null });
    expect(acceptedEntries()).toEqual([]);
    expect(mockLogger.warn).not.toHaveBeenCalled();
  });

  test('override:false is the same as no override', async () => {
    const { resolveResult, token } = readyWithToken();

    await dispatch(resolveResult, { override: false, confirmationToken: token });

    expect(lastRow()).toMatchObject({ outcome: 'dispatched', override_accepted: false });
    expect(acceptedEntries()).toEqual([]);
  });

  test('a dry run with no override on a withheld result is dry_run with override_accepted false', async () => {
    const result = await dispatch(posted(), { dryRun: true });

    expect(result.status).toBe('dry_run');
    expect(lastRow()).toMatchObject({ outcome: 'dry_run', override_accepted: false, posted_dispatch_ready: false, target_id: VICTIM, request_path: VICTIM_PATH });
    expect(acceptedEntries()).toEqual([]);
  });

  test('a withheld result with no override is DISPATCH_NOT_READY: override_accepted false, no request built', async () => {
    const result = await dispatch(posted());

    expect(result).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
    expect(lastRow()).toMatchObject({ outcome: 'error', override_accepted: false, posted_dispatch_ready: false, target_id: VICTIM, request_path: null });
    expect(acceptedEntries()).toEqual([]);
  });

  describe('OVERRIDE_NOT_ALLOWED', () => {
    const REJECTIONS: Array<[string, (r: Posted) => void, string]> = [
      ['confidence 0', (r) => { r.operation.confidence = 0; }, 'Override rejected: unresolvable operation'],
      ['no confidence at all', (r) => { delete r.operation.confidence; }, 'Override rejected: unresolvable operation'],
      ['a non-empty operation.candidates', (r) => { r.operation.candidates = [{ operation: 'deleteIntent' }, { operation: 'getIntent' }]; }, 'Override rejected: ambiguous operation'],
    ];

    test.each(REJECTIONS)('%s: rejected, override_accepted false, the existing rejection entry only, the posted facts still recorded, no request path', async (_why, edit, rejectionMessage) => {
      const result = await dispatch(posted(edit), { override: true });

      expect(result).toMatchObject({ status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
      expect(sentRequests()).toEqual([]);
      // posted_dispatch_ready and target_id describe the posted input, so a rejected call has them; no request was built.
      expect(lastRow()).toMatchObject({
        outcome: 'rejected',
        operation: 'deleteIntent',
        override_accepted: false,
        posted_dispatch_ready: false,
        target_id: VICTIM,
        request_path: null,
      });
      expect(acceptedEntries()).toEqual([]);
      // The unchanged rejection entry, and no other warning.
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith(rejectionMessage, { requestId: lastRow().request_id });
    });
  });

  test('INVALID_INPUT (a non-boolean override) is override_accepted false, and the posted facts are still recorded', async () => {
    const result = await dispatch(posted(), { override: 'true' });

    expect(result).toMatchObject({ status: 'error', error: { code: 'INVALID_INPUT' } });
    expect(lastRow()).toMatchObject({ outcome: 'error', override_accepted: false, posted_dispatch_ready: false, target_id: VICTIM, request_path: null });
    expect(acceptedEntries()).toEqual([]);
  });

  test('INVALID_INPUT (a non-boolean dryRun) is override_accepted false even with override:true', async () => {
    const result = await dispatch(posted(), { override: true, dryRun: 'yes' });

    expect(result).toMatchObject({ status: 'error', error: { code: 'INVALID_INPUT' } });
    expect(lastRow()).toMatchObject({ outcome: 'error', override_accepted: false });
    expect(acceptedEntries()).toEqual([]);
  });

  test('NO_OPERATION is override_accepted false, with the readiness that was posted and no target', async () => {
    const resolveResult = { resolved: true, requestId: RESOLVE_REQUEST_ID, dispatch: { ready: true } } as unknown as IntentResolutionResult;

    const result = await dispatch(resolveResult, { override: true });

    expect(result).toMatchObject({ status: 'error', error: { code: 'NO_OPERATION' } });
    expect(lastRow()).toMatchObject({ outcome: 'error', override_accepted: false, posted_dispatch_ready: true, target_id: null, request_path: null });
    expect(acceptedEntries()).toEqual([]);
  });

  test('a call with no resolveResult at all reads posted_dispatch_ready null and target_id null', async () => {
    const result = await dispatch(undefined, { override: true });

    expect(result).toMatchObject({ status: 'error', error: { code: 'NO_OPERATION' } });
    expect(lastRow()).toMatchObject({ outcome: 'error', operation: null, override_accepted: false, posted_dispatch_ready: null, target_id: null, request_path: null, operation_class_mismatch: null });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// posted_dispatch_ready records the truthiness of the posted dispatch.ready (the gate reads only the verdict)
// ═══════════════════════════════════════════════════════════════════════════

describe('posted_dispatch_ready follows the truthiness of the posted dispatch.ready, and is null when none was posted', () => {
  // The verdict binds the operation, target and body, not dispatch.ready, so it is carried beside whatever readiness the
  // caller writes (issue #237 Phase 2). The gate no longer reads that readiness; the row and the log still record it.
  const POSTED_READY: Array<[string, Record<string, unknown>, boolean | null]> = [
    ['a dispatch object with no ready', {}, null],
    ['ready null', { ready: null }, null],
    ['ready false', { ready: false }, false],
    ['ready 0', { ready: 0 }, false],
    ['ready an empty string', { ready: '' }, false],
    ['ready true', { ready: true }, true],
    ['ready the string "true" (recorded by truthiness)', { ready: 'true' }, true],
    ['ready the string "false" (truthy, so it is recorded as ready)', { ready: 'false' }, true],
  ];

  test.each(POSTED_READY)('%s: the row and the log agree on what was posted', async (_what, dispatchMember, expected) => {
    const { verdict } = posted().dispatch!;
    const resolveResult = forged((r) => {
      r.dispatch = { ...dispatchMember, verdict };
    });

    // A dry run keeps every shape on the same, non-throwing path: the readiness check is skipped and nothing is sent.
    await dispatch(resolveResult, { override: true, dryRun: true });

    expect(lastRow().posted_dispatch_ready).toBe(expected);
    expect(lastRow().override_accepted).toBe(true);
    expect(acceptedEntries()).toHaveLength(1);
    expect(acceptedEntries()[0][1].postedReady).toBe(expected);
  });

  // Issue #237 Phase 2: a dispatch member that is not an object cannot carry a verdict, so the override is refused
  // (VERDICT_MISSING) and no acceptance entry is written; the row still records that no readiness was posted.
  test.each([
    ['no dispatch object', undefined],
    ['dispatch null', null],
    ['dispatch a string (not an object)', 'ready'],
    ['dispatch a number', 42],
  ])('%s: the row records null, and the override is refused for want of a verdict', async (_what, dispatchMember) => {
    const resolveResult = forged((r) => {
      if (dispatchMember === undefined) delete r.dispatch;
      else r.dispatch = dispatchMember;
    });

    const result = await dispatch(resolveResult, { override: true, dryRun: true });

    expect(result).toMatchObject({ status: 'rejected', reason: 'VERDICT_MISSING', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(lastRow()).toMatchObject({ posted_dispatch_ready: null, override_accepted: false, request_path: null });
    expect(acceptedEntries()).toEqual([]);
  });
});

describe('target_id is the id the posted target names, and null when it names none; a hostile shape never throws', () => {
  const TARGETS: Array<[string, unknown, string | null]> = [
    ['id', { id: 'id-1' }, 'id-1'],
    ['draftId', { draftId: 'draft-1' }, 'draft-1'],
    ['intentId', { intentId: 'intent-1' }, 'intent-1'],
    ['specId', { specId: 'spec-1' }, 'spec-1'],
    ['several ids: the first of id, draftId, intentId, specId', { specId: 'spec-1', intentId: 'intent-1', draftId: 'draft-1', id: 'id-1' }, 'id-1'],
    ['no target', undefined, null],
    ['target null', null, null],
    ['an empty target', {}, null],
    ['an empty-string id', { id: '' }, null],
    ['a numeric id (the column is text and the log must not carry a number)', { id: 123 }, null],
    ['an object id', { id: { nested: 'x' } }, null],
    ['an array target', ['victim-123'], null],
    ['a string target', 'victim-123', null],
    ['a numeric target', 42, null],
  ];

  test.each(TARGETS)('%s: the row and the log agree on the target id', async (_what, target, expected) => {
    const resolveResult = posted((r) => {
      if (target === undefined) delete r.operation.target;
      else r.operation.target = target;
    });

    const result = await dispatch(resolveResult, { override: true, dryRun: true });

    // Whatever the dispatcher makes of the shape, the call returns a result and the wrapper writes one row.
    expect(result.status).toEqual(expect.any(String));
    expect(rows()).toHaveLength(1);
    expect(lastRow().target_id).toBe(expected);
    expect(acceptedEntries()).toHaveLength(1);
    expect(acceptedEntries()[0][1].targetId).toBe(expected);
  });

  test('a hostile operation or dispatch value does not throw and records nulls', async () => {
    for (const hostile of [
      { resolved: true, operation: 'deleteIntent', dispatch: 'ready' },
      { resolved: true, operation: 7, dispatch: [true] },
      { resolved: true, operation: { operation: 'deleteIntent', target: 'victim-123', confidence: 1 }, dispatch: { ready: { nested: true } } },
    ]) {
      auditMock.mockClear();
      await expect(dispatch(hostile as unknown as IntentResolutionResult, { override: true, dryRun: true })).resolves.toBeDefined();
      expect(rows()).toHaveLength(1);
      expect(lastRow().target_id).toBeNull();
    }
  });
});

// OpenSpec change close-dispatch-target-id-gaps (issue #284 item 4): the posted id is caller-controlled text of any length. It is
// cut to 128 characters in the row and in the log entry, through boundAiText's identifier mode, which only cuts: an id is never
// trimmed, collapsed or redacted, so what is recorded is always a prefix of what was posted.
describe('the posted target id is bounded in the row and the log entry: cut, never rewritten', () => {
  const withId = (id: string): IntentResolutionResult => posted((r) => { r.operation.target = { intentId: id }; });

  test.each([
    ['a 10 000-character id is cut to its first 128 characters', 'v'.repeat(10_000), 'v'.repeat(128)],
    ['129 characters are cut to 128', `${'w'.repeat(128)}z`, 'w'.repeat(128)],
    ['exactly 128 characters are kept whole', 'x'.repeat(128), 'x'.repeat(128)],
    ['a UUID is kept whole', '0b1e6f3c-1234-4abc-9def-0123456789ab', '0b1e6f3c-1234-4abc-9def-0123456789ab'],
    ['whitespace and a credential shape are kept as posted', '  token=abc\t', '  token=abc\t'],
  ])('%s', async (_label, id, expected) => {
    await dispatch(withId(id), { override: true, dryRun: true });

    expect(lastRow().target_id).toBe(expected);
    expect(acceptedEntries()).toHaveLength(1);
    expect(acceptedEntries()[0][1].targetId).toBe(expected);
  });

  test('a row without an override is bounded too', async () => {
    await dispatch(withId('y'.repeat(5_000)), { dryRun: true });

    expect(lastRow()).toMatchObject({ override_accepted: false, target_id: 'y'.repeat(128) });
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Review pass 1 (L1, L2, F4): a NUL, a non-string path and a raw operation in the new log entry
// ═══════════════════════════════════════════════════════════════════════════

describe('a NUL in the posted target id: the wrapper hands the id as posted, the entry is written and the result is unchanged', () => {
  // The replacement with U+FFFD is the repository's job (insertDispatch, see audit-repository.test.ts), because
  // that is where Postgres would reject the byte. The wrapper must not alter what it records, and must not fail.
  const NUL_ID = 'victim\u0000-123';
  // The built path carries the id encoded, as one segment (OpenSpec change encode-target-ids-in-dispatch-path, issue #276);
  // the row's target_id and the log entry still carry the id as posted.
  const NUL_PATH = '/intentManagement/v5/intent/victim%00-123';
  const withNulTarget = (): IntentResolutionResult => posted((r) => { r.operation.target = { intentId: NUL_ID }; });

  test('an accepted override: the row carries the id as posted and the built path, one warn entry is written', async () => {
    const result = await dispatch(withNulTarget(), { override: true });

    expect(result).toMatchObject({ status: 'needs_confirmation', operation: 'deleteIntent' });
    expect(result.confirmationToken).toEqual(expect.any(String));
    expect(sentRequests()).toEqual([]);
    expect(rows()).toHaveLength(1);
    expect(lastRow()).toMatchObject({ override_accepted: true, outcome: 'needs_confirmation', target_id: NUL_ID, request_path: NUL_PATH });
    expect(acceptedEntries()).toHaveLength(1);
    expect(acceptedEntries()[0][1]).toMatchObject({ targetId: NUL_ID, bypassedReadinessGate: true });
    // The console logger writes JSON, which escapes NUL, so the line cannot be split or forged by it.
    expect(JSON.stringify(acceptedEntries()[0][1])).toContain('victim\\u0000-123');
  });

  test('the call result has the same shape as the one for a plain id (only the posted id differs)', async () => {
    const withNul = await dispatch(withNulTarget(), { override: true });
    const plain = await dispatch(posted(), { override: true });

    expect(Object.keys(withNul).sort()).toEqual(Object.keys(plain).sort());
    expect(withNul.status).toBe(plain.status);
    expect(withNul.operation).toBe(plain.operation);
    expect(withNul.operationClass).toBe(plain.operationClass);
  });
});

describe('request_path is the path of the built request, and null when that path is not a string', () => {
  const OTHER_PATH = '/intentManagement/v5/intent/other-555';
  /** The result a caller posts with dispatch.ready:true and its own confirmation body: the preview is built from that body, unverified. */
  const withPostedBody = (path: unknown): IntentResolutionResult =>
    posted((r) => {
      r.dispatch = { ready: true, confirmationBody: { method: 'DELETE', path, operation: 'deleteIntent', target: { id: 'x' } } };
    });

  test.each([
    ['an object', { p: 1 }],
    ['a number', 42],
    ['an array', ['/intentManagement/v5/intent/x']],
    ['true', true],
    ['false', false],
  ])('a posted confirmation body whose path is %s (no token): needs_confirmation, request_path null', async (_what, path) => {
    const result = await dispatch(withPostedBody(path));

    expect(result.status).toBe('needs_confirmation');
    expect(result.confirmationToken).toBeUndefined();
    expect(sentRequests()).toEqual([]);
    expect(lastRow()).toMatchObject({ outcome: 'needs_confirmation', override_accepted: false, posted_dispatch_ready: true, request_path: null });
    // A posted object is never stored as its JSON text, and a posted array is never stored as a joined string.
    expect(lastRow().request_path).toBeNull();
  });

  test('the same with an override: still null, and the override is recorded as accepted', async () => {
    const result = await dispatch(withPostedBody({ p: 1 }), { override: true });

    expect(result.status).toBe('needs_confirmation');
    expect(lastRow()).toMatchObject({ override_accepted: true, posted_dispatch_ready: true, request_path: null });
    expect(acceptedEntries()).toHaveLength(1);
  });

  test.each([
    ['without an override', {}],
    ['with an override', { override: true }],
  ])('a posted confirmation body whose path is a string (%s): request_path is what the caller posted', async (_what, extra) => {
    const result = await dispatch(withPostedBody(OTHER_PATH), extra);

    expect(result.status).toBe('needs_confirmation');
    // Caller-asserted: nothing has verified this body, so the row holds the posted path, not one the service chose.
    expect(lastRow()).toMatchObject({ posted_dispatch_ready: true, target_id: VICTIM, request_path: OTHER_PATH });
  });

  test('a confirmed write records the path of the request that was sent (built from the signed body)', async () => {
    const { resolveResult, token } = readyWithToken();

    const result = await dispatch(resolveResult, { confirmationToken: token });

    expect(result.status).toBe('dispatched');
    expect(sentRequests()).toEqual([`GET ${BASE_URL}/intent/${VICTIM}`, `DELETE ${BASE_URL}/intent/${VICTIM}`]);
    expect(lastRow()).toMatchObject({ outcome: 'dispatched', request_path: VICTIM_PATH });
    expect(typeof lastRow().request_path).toBe('string');
  });

  test('a call that built no request still has a null request_path', async () => {
    const result = await dispatch(posted());

    expect(result).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
    expect(lastRow().request_path).toBeNull();
  });
});

describe('the operation of the acceptance entry is a string of at most 128 characters, and "invalid" when it is not a string', () => {
  const withOperation = (operation: unknown): IntentResolutionResult =>
    posted((r) => { (r.operation as { operation: unknown }).operation = operation; });
  const acceptedOperation = (): unknown => {
    expect(acceptedEntries()).toHaveLength(1);
    return acceptedEntries()[0][1].operation;
  };

  test('a catalogue operation is logged by its plain name', async () => {
    await dispatch(posted(), { override: true });

    expect(acceptedOperation()).toBe('deleteIntent');
  });

  test('a short name the catalogue does not know is logged as posted', async () => {
    await dispatch(withOperation('bogusOperation'), { override: true });

    expect(acceptedOperation()).toBe('bogusOperation');
  });

  test.each([
    ['exactly 128 characters stays whole', 'x'.repeat(128), 'x'.repeat(128)],
    ['129 characters is cut to 128', 'x'.repeat(129), 'x'.repeat(128)],
    ['5000 characters is cut to 128', 'y'.repeat(5000), 'y'.repeat(128)],
    ['a long name keeps its first 128 characters, not its last', `${LABEL_CANARY}${'q'.repeat(300)}`, `${LABEL_CANARY}${'q'.repeat(300)}`.slice(0, 128)],
  ])('%s', async (_what, operation, expected) => {
    await dispatch(withOperation(operation), { override: true });

    const logged = acceptedOperation();
    expect(logged).toBe(expected);
    expect((logged as string).length).toBeLessThanOrEqual(128);
    // Nothing beyond the 128th character is in the entry.
    if (operation.length > 128) expect(JSON.stringify(acceptedEntries()[0][1])).not.toContain(operation.slice(0, 129));
  });

  test.each([
    ['a number', 4242],
    ['an object', { nested: 'deleteIntent' }],
    ['an array', ['deleteIntent']],
    ['a boolean', true],
    ['null', null],
    ['no operation name at all', undefined],
  ])('a non-string operation (%s) is logged as "invalid", never as the posted value', async (_what, operation) => {
    // A dry run keeps every shape on the same non-throwing path; the entry is written at the point of acceptance either way.
    await expect(dispatch(withOperation(operation), { override: true, dryRun: true })).resolves.toBeDefined();

    expect(acceptedOperation()).toBe('invalid');
    expect(Object.keys(acceptedEntries()[0][1]).sort()).toEqual(ACCEPTED_KEYS);
  });

  test('the key set of the entry is unchanged by the guard', async () => {
    await dispatch(withOperation('x'.repeat(300)), { override: true });

    expect(Object.keys(acceptedEntries()[0][1]).sort()).toEqual(ACCEPTED_KEYS);
  });

  test('the two older lines that log the operation raw are untouched', async () => {
    const long = 'z'.repeat(300);

    // 'Dispatch gate not ready' (a withheld result, no override). Its reason is the verdict's since issue #237 Phase 2:
    // HOLDS for a verdict that verifies and withholds dispatch.
    await dispatch(withOperation(long));
    expect(mockLogger.warn).toHaveBeenCalledWith('Dispatch gate not ready', {
      requestId: rows()[0].request_id,
      operation: long,
      reason: 'HOLDS',
    });

    // 'Confirmation token missing' (a ready result for a write, no token, no override).
    await dispatch(posted((r) => { (r.operation as { operation: unknown }).operation = long; r.dispatch = { ready: true }; }));
    expect(mockLogger.info).toHaveBeenCalledWith('Confirmation token missing', { requestId: rows()[1].request_id, operation: long });
    expect(acceptedEntries()).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Nothing secret is recorded
// ═══════════════════════════════════════════════════════════════════════════

describe('no secret and no request content reach the audit row or the log of an accepted override', () => {
  const FORBIDDEN = [SECRET, SERVICE_BEARER, BODY_CANARY, CONFIRMATION_CANARY, TOKEN_CANARY];

  const createWithCanaries = (): IntentResolutionResult =>
    posted((r) => {
      r.operation.operation = 'createIntent';
      r.operation.operationClass = 'create';
      delete r.operation.target;
      r.requestBody = { name: 'canary-probe', description: BODY_CANARY };
      r.dispatch = {
        ready: false,
        confirmationBody: { method: 'POST', path: '/intentManagement/v5/intent', operation: 'createIntent', requestBody: { description: CONFIRMATION_CANARY }, target: {} },
        confirmationToken: TOKEN_CANARY,
      };
    });

  test('the bootstrap: markers in the requestBody, the posted confirmation body, the posted token and the bearer', async () => {
    const result = await dispatch(createWithCanaries(), { override: true });

    expect(result.status).toBe('needs_confirmation');
    expect(lastRow()).toMatchObject({ override_accepted: true, operation: 'createIntent', request_path: '/intentManagement/v5/intent' });
    expect(acceptedEntries()).toHaveLength(1);
    expect(result.confirmationToken).toEqual(expect.any(String));
    expectNoneRecorded([...FORBIDDEN, result.confirmationToken as string]);
  });

  test('a posted token nobody signed (INVALID_TOKEN) is not recorded', async () => {
    const result = await dispatch(createWithCanaries(), { override: true, confirmationToken: TOKEN_CANARY });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
    expect(lastRow()).toMatchObject({ override_accepted: true, outcome: 'rejected' });
    expect(acceptedEntries()).toHaveLength(1);
    expectNoneRecorded(FORBIDDEN);
  });

  test('the confirmed call: the token that was issued and the request that was sent are in neither the row nor the log', async () => {
    const resolveResult = createWithCanaries();
    const preview = await dispatch(resolveResult, { override: true });
    const token = preview.confirmationToken as string;

    const final = await dispatch(resolveResult, { override: true, confirmationToken: token });

    expect(final.status).toBe('dispatched');
    expect(sentRequests()).toEqual([`POST ${BASE_URL}/intent`]);
    expect(rows()).toHaveLength(2);
    expect(lastRow()).toMatchObject({ override_accepted: true, outcome: 'dispatched', request_path: '/intentManagement/v5/intent' });
    expect(acceptedEntries()).toHaveLength(2);
    expectNoneRecorded([...FORBIDDEN, token]);
  });

  test('the acceptance entry names only ids, names and booleans', async () => {
    await dispatch(createWithCanaries(), { override: true });

    expect(acceptedEntries()).toHaveLength(1);
    const [[, fields]] = acceptedEntries();
    expect(Object.keys(fields).sort()).toEqual(ACCEPTED_KEYS);
    for (const [key, value] of Object.entries(fields)) {
      expect(value === null || typeof value === 'string' || typeof value === 'boolean', key).toBe(true);
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// The log does not depend on the audit write
// ═══════════════════════════════════════════════════════════════════════════

describe('the warn entry survives an audit outage, and the dispatch result is unchanged', () => {
  test('the entry is written at the point of acceptance, before the audit write is attempted, and stays when that write fails', async () => {
    let acceptedWhenAuditWasCalled = -1;
    auditMock.mockImplementationOnce(async () => {
      acceptedWhenAuditWasCalled = acceptedEntries().length;
      throw new Error('audit store down');
    });

    // The mock is not fail-open (the real auditDispatch is: see the next test), so the call may reject.
    // Only the log is under test here: it is already written when the audit write runs, and it stays.
    await dispatch(posted(), { override: true }).catch(() => undefined);

    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(acceptedWhenAuditWasCalled).toBe(1);
    expect(acceptedEntries()).toHaveLength(1);
    expect(acceptedEntries()[0][1]).toMatchObject({ operation: 'deleteIntent', targetId: VICTIM, bypassedReadinessGate: true });
  });

  test('with the real fail-open auditDispatch and no audit store, the result is the one a working audit gives and the entry is written', async () => {
    const baseline = await dispatch(posted(), { override: true });
    mockLogger.warn.mockClear();

    const real = await vi.importActual<typeof import('../../../src/db/audit-repository')>('../../../src/db/audit-repository');
    real.resetAuditCircuitBreakerForTests();
    // The real auditDispatch says "audit trail unavailable" on the console; keep the run quiet.
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    auditMock.mockImplementationOnce(real.auditDispatch);

    try {
      const withoutStore = await dispatch(posted(), { override: true });

      // Each bootstrap token has its own nonce (issue #237 Phase 2): everything else is the same.
      expect(withoutStore).toEqual({ ...baseline, confirmationToken: expect.stringMatching(/^v3\./) });
      expect(withoutStore.status).toBe('needs_confirmation');
      expect(consoleWarn).toHaveBeenCalled(); // the real, fail-open write really ran and failed
      expect(acceptedEntries()).toHaveLength(1);
      expect(acceptedEntries()[0][1]).toMatchObject({ operation: 'deleteIntent', targetId: VICTIM, bypassedReadinessGate: true });
    } finally {
      consoleWarn.mockRestore();
      real.resetAuditCircuitBreakerForTests();
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// Issue #237 Phase 2: the two Phase 1 known gaps are refused, and each refusal leaves its row
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Phase 1 pinned two behaviours here as KNOWN GAPs: a hand-built ready result with a token minted over its own body
 * dispatched, and one token dispatched again on every replay. Phase 2 (OpenSpec change
 * sign-dispatch-verdict-and-single-use-tokens, spec dispatch-override-audit, "Each refusal of a verdict, a hold or a
 * token leaves its own audit row") refuses both. These tests keep the Phase 1 setups and pin the refusals at the level
 * of the audit row: the code and message, override_accepted false, the posted facts, and no request path. The refusal of
 * an AI_ONLY_UNCORROBORATED override needs the resolve harness and is pinned in dispatch-intent-verdict-tokens.test.ts.
 */
describe('issue #237 Phase 2: a forged ready result and a replayed token are refused, each with its audit row', () => {
  /** The token the service signs over a body, minted by a caller over a body it wrote. */
  function mintedToken(resolveResult: IntentResolutionResult): string {
    return issuedFor(resolveResult).token;
  }

  test('(a) a hand-built result with dispatch.ready:true and a token minted over its own body is DISPATCH_NOT_READY, with or without override, and nothing is sent', async () => {
    // Nothing signed this result: it carries no dispatch verdict, so its posted readiness decides nothing.
    const forgedReady = forged();
    const token = mintedToken(forgedReady);
    (forgedReady as unknown as Posted).dispatch = { ready: true, confirmationBody: issuedFor(forgedReady).confirmationBody, confirmationToken: token };

    const plain = await dispatch(forgedReady, { confirmationToken: token });
    const overridden = await dispatch(forgedReady, { override: true, confirmationToken: token });

    expect(plain).toMatchObject({ status: 'error', reason: 'VERDICT_MISSING', error: { code: 'DISPATCH_NOT_READY' } });
    expect(overridden).toMatchObject({ status: 'rejected', reason: 'VERDICT_MISSING', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(sentRequests()).toEqual([]);
    const postedFacts = { operation: 'deleteIntent', posted_dispatch_ready: true, target_id: VICTIM, override_accepted: false, request_path: null };
    expect(rows()).toEqual([
      expect.objectContaining({ ...postedFacts, outcome: 'error', error_detail: { code: 'DISPATCH_NOT_READY', message: plain.error?.message } }),
      expect.objectContaining({ ...postedFacts, outcome: 'rejected', error_detail: { code: 'OVERRIDE_NOT_ALLOWED', message: overridden.error?.message } }),
    ]);
    expect(plain.error?.message).toMatch(/no dispatch verdict/);
    expect(acceptedEntries()).toEqual([]);
    // A refusal row and its log lines name the verdict state, never the token or the body.
    expectNoneRecorded([token]);
  });

  test('(a) the override bootstrap no longer issues a token for a body the caller wrote', async () => {
    const result = await dispatch(forged(), { override: true });

    expect(result).toMatchObject({ status: 'rejected', reason: 'VERDICT_MISSING', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(result.confirmationToken).toBeUndefined();
    expect(lastRow()).toMatchObject({ outcome: 'rejected', override_accepted: false, posted_dispatch_ready: false, target_id: VICTIM, request_path: null });
    expect(acceptedEntries()).toEqual([]);
  });

  test('(b) the same token replayed three times, with different sessionIds and no override, is sent once: the replays are TOKEN_ALREADY_USED', async () => {
    // Since Phase 2 only a signed result is ready, so the replay is of a token for one resolveIntent would have signed.
    const { resolveResult, token } = readyWithToken();

    const results = [];
    for (const sessionId of ['session-A', 'session-B', 'session-C']) {
      results.push(await dispatch(resolveResult, { confirmationToken: token, sessionId }));
    }

    expect(results.map((r) => [r.status, r.error?.code, r.sessionId])).toEqual([
      ['dispatched', undefined, 'session-A'],
      ['rejected', 'TOKEN_ALREADY_USED', 'session-B'],
      ['rejected', 'TOKEN_ALREADY_USED', 'session-C'],
    ]);
    expect(sentRequests()).toEqual([`GET ${BASE_URL}/intent/${VICTIM}`, `DELETE ${BASE_URL}/intent/${VICTIM}`]);
    expect(rows().map((row) => row.outcome)).toEqual(['dispatched', 'rejected', 'rejected']);
    expect(rows()[0]).toMatchObject({ override_accepted: false, request_path: VICTIM_PATH, error_detail: null });
    for (const replay of rows().slice(1)) {
      expect(replay).toMatchObject({
        override_accepted: false,
        posted_dispatch_ready: true,
        target_id: VICTIM,
        request_path: null,
        error_detail: { code: 'TOKEN_ALREADY_USED', message: expect.stringMatching(/already been used/) },
      });
    }
    expectNoneRecorded([token]);
  });
});
