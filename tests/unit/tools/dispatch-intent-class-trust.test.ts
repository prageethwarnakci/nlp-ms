/**
 * Dispatch Intent Tool — the confirmation requirement comes from the operation
 * catalogue, never from the class label the caller sends back.
 *
 * OpenSpec change: harden-dispatch-confirmation-class-trust
 * Capability:      dispatch-confirmation-gate
 *
 * handleDispatchIntentTool decides whether a real write needs a verified
 * confirmation token. That decision used to read `resolveResult.operation
 * .operationClass`, a field of the object the caller posts back, while
 * dispatchOperation routes on the catalogue's safety class for the operation
 * name. A write labelled 'read' therefore skipped token verification and, given
 * any non-empty token string, reached real HTTP execution. These tests drive
 * everything through handleDispatchIntentTool with `fetch` stubbed and
 * `checkConfirmation` wrapped (so a skipped verification is observable).
 *
 * Since issue #237 Phase 2 readiness and override come only from a signed dispatch verdict, so every hand-built result here
 * carries one (withVerdict stands in for resolveIntent). The verdict binds the operation name and the catalogue's class for
 * it, never the posted label, so a label edited after signing still verifies: these cases are that edit.
 *
 * The cases that exercise the change fail on the pre-change code; the cases
 * marked "control" pass before and after it. The mismatch warning records the
 * supplied class only when it is a recognised class (code review CR-001): the
 * cases for that fail on the code that logged the label as sent.
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as path from 'path';
import type { Logger } from '../../../src/core/error-handling';
import { handleDispatchIntentTool, type DispatchIntentResult } from '../../../src/tools/dispatch-intent';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { buildConfirmationBody } from '../../../src/tools/operation-dispatcher';
import { checkConfirmation, signConfirmation, verifyConfirmation } from '../../../src/tools/confirmation-tokens';
import { getOperationMeta, resetOperationCatalogue } from '../../../src/tools/operation-catalogue';
import { fetchMock, mockLogger, useDispatchHarness, withVerdict } from './helpers/dispatch-intent-harness';

// Wrap the real checkConfirmation, which dispatchIntent verifies a token with, so the tests can count how often it runs.
vi.mock('../../../src/tools/confirmation-tokens', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/tools/confirmation-tokens')>();
  return { ...actual, checkConfirmation: vi.fn(actual.checkConfirmation) };
});

// The dispatch audit write is fail-open and irrelevant here; keep the unit test
// hermetic (no attempt to reach a Postgres that may or may not be running).
vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn(async () => undefined),
}));

// ── Harness ──────────────────────────────────────────────────────────────────

const verifyMock = vi.mocked(checkConfirmation);

const SECRET = 'test-secret-123';
const UNSIGNED_TOKEN = 'made-up-token-not-signed-by-anyone';
const BODY_CANARY = 'canary-body-fragment-7f3a';
const CONFIRMATION_CANARY = 'canary-confirmation-fragment-2d9b';
const TARGET = 'int-victim-001';
const OTHER_TARGET = 'int-OTHER-002';
const BASE_URL = 'http://ic-ms:3000/intentManagement/v5';
// Values that must never appear in the mismatch warning.
const NEVER_LOGGED = [SECRET, 'test-bearer-token', BODY_CANARY, 'class-trust-probe'];

useDispatchHarness({
  DISPATCH_TOKEN_SECRET: SECRET,
  IC_MS_BASE_URL: 'http://ic-ms:3000',
  IC_MS_BEARER_TOKEN: 'test-bearer-token',
  ID_MS_BASE_URL: undefined,
  ID_MS_BEARER_TOKEN: undefined,
  // Every test starts on the real catalogue; the fixture-catalogue cases opt in.
  INTENT_OPERATION_CATALOGUE: undefined,
});

beforeEach(() => {
  resetOperationCatalogue();
});

afterEach(() => {
  // Restore the real catalogue for whatever runs next in this process.
  resetOperationCatalogue();
});

/** Point the catalogue at the fixture whose only operation has no x-safety-class (parses as 'unknown'). */
function useUnsupportedClassCatalogue(): void {
  beforeEach(() => {
    process.env.INTENT_OPERATION_CATALOGUE = path.join(__dirname, 'fixtures', 'unsupported-class-catalogue.openapi.yaml');
    resetOperationCatalogue();
  });
}

// ── Cases (operation names and classes verified against catalogue/intent-operations.openapi.yaml) ──

interface OperationCase {
  operation: string;
  catalogueClass: 'create' | 'conditional' | 'read' | 'destructive';
  target?: { intentId: string };
  body: Record<string, unknown>;
  /** Method and path of the request the confirmation preview reports. */
  method: string;
  path: string;
  /** Requests the stub IC-MS sees when the operation really executes. */
  executed: string[];
}

/** What a hand-built resolve result needs to name an operation. */
type Probe = Pick<OperationCase, 'operation' | 'target' | 'body'>;

const CREATE_CASE: OperationCase = {
  operation: 'createIntent',
  catalogueClass: 'create',
  body: { name: 'class-trust-probe', description: BODY_CANARY },
  method: 'POST',
  path: '/intentManagement/v5/intent',
  executed: [`POST ${BASE_URL}/intent`],
};
const CONDITIONAL_CASE: OperationCase = {
  operation: 'replaceIntent',
  catalogueClass: 'conditional',
  target: { intentId: TARGET },
  body: { name: 'class-trust-probe', description: BODY_CANARY },
  method: 'PUT',
  path: `/intentManagement/v5/intent/${TARGET}`,
  executed: [`GET ${BASE_URL}/intent/${TARGET}`, `PUT ${BASE_URL}/intent/${TARGET}`],
};
const DESTRUCTIVE_CASE: OperationCase = {
  operation: 'deleteIntent',
  catalogueClass: 'destructive',
  target: { intentId: TARGET },
  body: {},
  method: 'DELETE',
  path: `/intentManagement/v5/intent/${TARGET}`,
  executed: [`GET ${BASE_URL}/intent/${TARGET}`, `DELETE ${BASE_URL}/intent/${TARGET}`],
};
const GET_INTENT_CASE: OperationCase = {
  operation: 'getIntent',
  catalogueClass: 'read',
  target: { intentId: TARGET },
  body: {},
  method: 'GET',
  path: `/intentManagement/v5/intent/${TARGET}`,
  executed: [`GET ${BASE_URL}/intent/${TARGET}`],
};
const LIST_INTENTS_CASE: OperationCase = {
  operation: 'listIntents',
  catalogueClass: 'read',
  body: {},
  method: 'GET',
  path: '/intentManagement/v5/intent',
  executed: [`GET ${BASE_URL}/intent`],
};

const WRITE_CASES = [CREATE_CASE, CONDITIONAL_CASE, DESTRUCTIVE_CASE];
const TARGETED_WRITE_CASES = [CONDITIONAL_CASE, DESTRUCTIVE_CASE];
const READ_CASES = [GET_INTENT_CASE, LIST_INTENTS_CASE];

// An operation name the catalogue does not contain.
const UNCATALOGUED_CASE = {
  operation: 'bogusOperation',
  body: { name: 'class-trust-probe' },
} as const;

// The two ways a result gets past the readiness check into the confirmation step (each with its signed verdict).
const ENTRY_PATHS = [
  { entry: 'override:true on a not-ready result', ready: false, override: true },
  { entry: 'a result signed ready and no override', ready: true, override: false },
] as const;
type EntryPath = (typeof ENTRY_PATHS)[number];

function overrideArgs(entry: EntryPath): { override?: true } {
  return entry.override ? { override: true } : {};
}

// test.each rows are [title, ...args] and the test name starts with "%s": vitest's "$prop"
// placeholders quote and truncate string values, which makes the names unreadable.
function named(cases: readonly OperationCase[]): [string, OperationCase][] {
  return cases.map((c) => [`${c.catalogueClass} ${c.operation}`, c]);
}

function entries(): [string, EntryPath][] {
  return ENTRY_PATHS.map((p) => [p.entry, p]);
}

/** Per case and entry path: the same input labelled "read" (the attack) and with its catalogue class (the control). */
function readAndHonestLabelRows(cases: readonly OperationCase[]): [string, OperationCase, string, EntryPath][] {
  return cases.flatMap((c) =>
    ENTRY_PATHS.flatMap((p): [string, OperationCase, string, EntryPath][] => [
      [`${c.catalogueClass} ${c.operation} labelled "read", ${p.entry}`, c, 'read', p],
      [`control, honest class: ${c.catalogueClass} ${c.operation}, ${p.entry}`, c, c.catalogueClass, p],
    ])
  );
}

// ── Builders and observations ────────────────────────────────────────────────

interface ResultOptions {
  /** The class label the caller posts back. `undefined` leaves the property out of the result. */
  label: unknown;
  ready?: boolean;
  confidence?: number;
  candidates?: unknown[];
  confirmationBody?: unknown;
  confirmationToken?: string;
}

/**
 * A hand-built resolve result: the shape a caller posts back to dispatchIntent, with the dispatch verdict resolveIntent signs
 * for it (issue #237 Phase 2): ready when `ready`, otherwise not ready for a hold an override lifts (an inferred operation).
 */
function resolveResultFor(c: Probe, options: ResultOptions): IntentResolutionResult {
  const { label, ready = false, confidence = 1.0, candidates, confirmationBody, confirmationToken } = options;
  const result = {
    resolved: true,
    operation: {
      service: 'ic-ms',
      operation: c.operation,
      ...(label !== undefined ? { operationClass: label } : {}),
      inScope: true,
      confidence,
      reason: 'defined',
      ...(c.target ? { target: c.target } : {}),
      ...(candidates ? { candidates } : {}),
    },
    dispatch: {
      ready,
      ...(confirmationBody !== undefined ? { confirmationBody } : {}),
      ...(confirmationToken ? { confirmationToken } : {}),
    },
    requestBody: c.body,
  } as unknown as IntentResolutionResult;
  return withVerdict(result, ready ? {} : { withheld: ['OPERATION_INFERRED'] }, SECRET);
}

function dispatch(
  resolveResult: IntentResolutionResult,
  extra: { confirmationToken?: string; override?: boolean; dryRun?: boolean } = {}
): Promise<DispatchIntentResult> {
  return handleDispatchIntentTool(null, mockLogger as unknown as Logger, { resolveResult, ...extra });
}

/** An unsigned token over one entry path. */
function dispatchUnsigned(c: Probe, label: unknown, p: EntryPath): Promise<DispatchIntentResult> {
  return dispatch(resolveResultFor(c, { label, ready: p.ready }), { confirmationToken: UNSIGNED_TOKEN, ...overrideArgs(p) });
}

/** A real dispatch of `c` carrying `label`: a write via override with an unsigned token, a read as resolveIntent hands it over. */
function dispatchWithLabel(c: OperationCase, label: unknown): Promise<DispatchIntentResult> {
  return c.catalogueClass === 'read'
    ? dispatch(resolveResultFor(c, { label, ready: true }))
    : dispatch(resolveResultFor(c, { label }), { override: true, confirmationToken: UNSIGNED_TOKEN });
}

/** The confirmation body and a token signed for it, the way resolveIntent issues them for `c`. */
function issuedFor(c: Probe) {
  const confirmationBody = buildConfirmationBody(resolveResultFor(c, { label: undefined }).operation!, c.body);
  return { confirmationBody, token: signConfirmation(confirmationBody, SECRET) };
}

/** "METHOD url" for every request the stubbed IC-MS received, in order. */
function sentRequests(): string[] {
  return fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${url}`);
}

function sentRequestDetails() {
  return fetchMock.mock.calls.map(([url, init]) => ({
    method: init?.method,
    url,
    headers: init?.headers,
    body: init?.body,
  }));
}

/** The request id the handler stamped on its own (non-warning) log lines. */
function requestIdsLogged(): string[] {
  const ids = new Set<string>();
  for (const logFn of [mockLogger.debug, mockLogger.info, mockLogger.error]) {
    for (const call of logFn.mock.calls) {
      for (const arg of call) {
        const id = (arg as { requestId?: unknown } | null)?.requestId;
        if (arg && typeof arg === 'object' && typeof id === 'string') ids.add(id);
      }
    }
  }
  return [...ids];
}

/** Every argument of every logger call, serialised. */
function everythingLogged(): string {
  return JSON.stringify([mockLogger.debug, mockLogger.info, mockLogger.warn, mockLogger.error, mockLogger.fatal].map((fn) => fn.mock.calls));
}

/** Honest-or-mislabelled handshake: override, not ready, no token, then the returned token. */
async function runHandshake(c: Probe, label: string) {
  fetchMock.mockClear();
  const resolveResult = resolveResultFor(c, { label, ready: false });
  const preview = await dispatch(resolveResult, { override: true });
  const sentAfterPreview = sentRequestDetails();
  const final = await dispatch(resolveResult, { override: true, confirmationToken: preview.confirmationToken });
  return { preview, sentAfterPreview, final, sentAfterFinal: sentRequestDetails() };
}

/** A write refused for a token the server did not sign: INVALID_TOKEN after one verification of that token, nothing sent. */
function expectRejectedUnverified(result: DispatchIntentResult, token: string = UNSIGNED_TOKEN): void {
  expect(result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
  expect(verifyMock).toHaveBeenCalledTimes(1);
  expect(verifyMock.mock.calls[0][0]).toBe(token);
  expect(sentRequests()).toEqual([]);
}

const UNSIGNED_REJECTED = '%s, unsigned token -> rejected / INVALID_TOKEN, token verified once, nothing sent';

/** A test.each row runner: the row's case and label sent with the unsigned token over the row's entry path. */
async function expectUnsignedTokenRejected(_title: string, c: OperationCase, label: string, p: EntryPath): Promise<void> {
  expectRejectedUnverified(await dispatchUnsigned(c, label, p));
}

/** Nothing was verified and nothing reached IC-MS or ID-MS. */
function expectNothingVerifiedOrSent(): void {
  expect(verifyMock).not.toHaveBeenCalled();
  expect(sentRequests()).toEqual([]);
}

/** A catalogue read: dispatched as the GET, no token demanded, nothing verified. */
function expectDispatchedAsGet(c: OperationCase, result: DispatchIntentResult): void {
  expect(result).toMatchObject({ status: 'dispatched', operation: c.operation, operationClass: 'read' });
  expect(sentRequests()).toEqual(c.executed);
  expect(verifyMock).not.toHaveBeenCalled();
}

/** What dispatchWithLabel yields for `c` whatever its label, because the catalogue class decides. */
function expectCatalogueOutcome(c: OperationCase, result: DispatchIntentResult): void {
  if (c.catalogueClass === 'read') expectDispatchedAsGet(c, result);
  else expectRejectedUnverified(result);
}

/** A real dispatch with override, not ready and no token: needs_confirmation echoing `echoed`, nothing sent. */
async function expectNeedsConfirmationEcho(c: Probe, label: unknown, echoed: string): Promise<DispatchIntentResult> {
  const result = await dispatch(resolveResultFor(c, { label }), { override: true });

  expect(result).toMatchObject({ status: 'needs_confirmation', operation: c.operation, operationClass: echoed });
  expect(sentRequests()).toEqual([]);
  return result;
}

/** Handshake for an operation the dispatcher itself refuses: the bootstrap token verifies, then the dispatcher's own error echoes the supplied class. */
async function expectHandshakeRefusedByDispatcher(c: Probe, label: string, code: string): Promise<void> {
  const { preview, final } = await runHandshake(c, label);

  expect(preview.status).toBe('needs_confirmation');
  expect(preview.confirmationToken).toEqual(expect.any(String));
  expect(final).toMatchObject({ status: 'error', operationClass: label, error: { code } });
  expect(verifyMock).toHaveBeenCalledTimes(1);
  expect(sentRequests()).toEqual([]);
}

/** A dry-run is the path on which the dispatcher's own refusals are reachable, because dry-run skips the gate. */
async function expectDryRunRefusedByDispatcher(c: Probe, code: string): Promise<void> {
  const result = await dispatch(resolveResultFor(c, { label: 'not-a-class' }), { dryRun: true });

  expect(result).toMatchObject({ status: 'error', operationClass: 'not-a-class', error: { code } });
  expect(sentRequests()).toEqual([]);
}

// An accepted override also logs one 'Dispatch override accepted' entry (issue #237 Phase 1, pinned in
// dispatch-intent-override-audit.test.ts). The cases here are about the class-mismatch warning, so they look at the
// warnings that are not that entry: without it, a write sent with override:true would count one warning too many.
const OVERRIDE_ACCEPTED_MESSAGE = 'Dispatch override accepted';
function mismatchWarnings(): unknown[][] {
  return mockLogger.warn.mock.calls.filter(([message]) => message !== OVERRIDE_ACCEPTED_MESSAGE);
}

/** Exactly one structured warning that names the operation, the catalogue class, the request id and `suppliedClass`, and nothing else. */
function expectOnlyWarning(c: Pick<OperationCase, 'operation' | 'catalogueClass'>, suppliedClass: unknown): Record<string, unknown> {
  expect(mismatchWarnings()).toHaveLength(1);
  const [message, fields] = mismatchWarnings()[0];
  expect(typeof message).toBe('string');
  // A structured warning: the second argument is a fields object, not just text.
  expect(fields).toMatchObject({ operation: c.operation, catalogueClass: c.catalogueClass, requestId: expect.any(String) });
  expect(Object.keys(fields as object).sort()).toEqual(['catalogueClass', 'operation', 'requestId', 'suppliedClass']);
  expect((fields as { suppliedClass?: unknown }).suppliedClass).toBe(suppliedClass);
  return fields as Record<string, unknown>;
}

function expectWarningFreeOf(forbidden: string[]): void {
  const serialised = JSON.stringify(mismatchWarnings()[0]);
  for (const value of forbidden) expect(serialised).not.toContain(value);
}

// ── Spec: "The confirmation requirement is derived from the operation catalogue" ──

describe('dispatchIntent: the confirmation requirement is derived from the catalogue, not the class label', () => {
  describe('a write labelled as a read is verified (scenarios: create, conditional, destructive)', () => {
    // Pre-change: the "read" rows dispatched, verifyConfirmation never called, the write reaches the stub.
    // The "control, honest class" rows (the same input with the catalogue class) pass before and after.
    test.each(readAndHonestLabelRows(WRITE_CASES))(UNSIGNED_REJECTED, expectUnsignedTokenRejected);

    // Negative companion: a token that IS validly signed, but for another target, must not
    // authorise this one. Pre-change the label skipped the binding check altogether.
    test.each(named(TARGETED_WRITE_CASES))(
      'a validly signed token for ANOTHER target does not authorise a "read"-labelled %s',
      async (_title, c) => {
        const { token } = issuedFor({ ...c, target: { intentId: OTHER_TARGET } });

        const result = await dispatch(resolveResultFor(c, { label: 'read' }), { override: true, confirmationToken: token });

        expectRejectedUnverified(result, token);
      }
    );
  });

  describe('a mislabelled write enters the confirmation step (scenarios: no token, valid token)', () => {
    // Pre-change: the dispatcher's own needs_confirmation came back with no bootstrap token,
    // because the gate that signs one was skipped.
    test.each(named(WRITE_CASES))(
      '%s labelled "read", override:true, not ready, no token -> needs_confirmation with a bootstrap token and the request preview, nothing sent',
      async (_title, c) => {
        const result = await dispatch(resolveResultFor(c, { label: 'read' }), { override: true });

        expect(result.status).toBe('needs_confirmation');
        expect(result.confirmationToken).toEqual(expect.any(String));
        expect(result.confirmationToken?.length).toBeGreaterThan(0);
        expect(result.request).toMatchObject({ method: c.method, path: c.path });
        expect(sentRequests()).toEqual([]);
      }
    );

    // Pre-change: no bootstrap token to hand back, so the round trip cannot start.
    test.each(named(WRITE_CASES))(
      '%s labelled "read": the returned token dispatches, sending exactly what the honest class sends',
      async (_title, c) => {
        const honest = await runHandshake(c, c.catalogueClass);
        expect(honest.preview.status).toBe('needs_confirmation');
        expect(honest.sentAfterPreview).toEqual([]);
        expect(honest.final.status).toBe('dispatched');
        expect(honest.sentAfterFinal.map((r) => `${r.method} ${r.url}`)).toEqual(c.executed);

        const mislabelled = await runHandshake(c, 'read');
        expect(mislabelled.preview.status).toBe('needs_confirmation');
        expect(mislabelled.preview.confirmationToken).toEqual(expect.any(String));
        // Each token has its own issue time and nonce (issue #237 Phase 2): the same preview, and a token over the same body.
        expect(mislabelled.preview).toEqual({ ...honest.preview, confirmationToken: expect.stringMatching(/^v3\./) });
        expect(verifyConfirmation(mislabelled.preview.confirmationToken!, issuedFor(c).confirmationBody, SECRET)).toBe(true);
        expect(mislabelled.sentAfterPreview).toEqual([]);
        expect(mislabelled.final.status).toBe('dispatched');
        expect(mislabelled.sentAfterFinal).toEqual(honest.sentAfterFinal);
      }
    );

    // Control: a token issued the way resolveIntent issues it (ready:true, a signed
    // confirmation body) still dispatches a mislabelled write exactly like the honest one.
    test.each(named(WRITE_CASES))(
      'control: a resolve-issued token (ready:true, signed confirmation body) dispatches a "read"-labelled %s like the honest class',
      async (_title, c) => {
        // A token is used once (issue #237 Phase 2): each dispatch gets its own, issued the same way.
        const issue = () => {
          const { confirmationBody, token } = issuedFor(c);
          return { ready: true, confirmationBody, confirmationToken: token };
        };
        const honestIssued = issue();
        const mislabelledIssued = issue();

        const honest = await dispatch(resolveResultFor(c, { label: c.catalogueClass, ...honestIssued }), { confirmationToken: honestIssued.confirmationToken });
        const honestSent = sentRequestDetails();
        fetchMock.mockClear();
        const mislabelled = await dispatch(resolveResultFor(c, { label: 'read', ...mislabelledIssued }), {
          confirmationToken: mislabelledIssued.confirmationToken,
        });

        expect(honest.status).toBe('dispatched');
        expect(mislabelled.status).toBe('dispatched');
        expect(sentRequestDetails()).toEqual(honestSent);
        expect(sentRequests()).toEqual(c.executed);
      }
    );
  });

  describe('a catalogue read operation needs no token, whatever write class it is labelled with (scenarios: honest read, write-labelled read)', () => {
    const writeLabelledReads: [OperationCase, string][] = [
      [GET_INTENT_CASE, 'destructive'],
      [LIST_INTENTS_CASE, 'create'],
    ];
    const readRows = [
      ...writeLabelledReads.flatMap(([c, label]) =>
        ENTRY_PATHS.map((p): [string, OperationCase, string, EntryPath] => [`${c.operation} labelled "${label}", ${p.entry}`, c, label, p])
      ),
      // Control (passes before and after the change): an honest read.
      ...READ_CASES.map((c): [string, OperationCase, string, EntryPath] => [
        `control, honest read: ${c.operation} labelled "read", ${ENTRY_PATHS[1].entry}`,
        c,
        'read',
        ENTRY_PATHS[1],
      ]),
    ];

    // Pre-change: the write-class label demanded a token, so no token meant needs_confirmation.
    test.each(readRows)('%s, no token -> dispatched as a GET, nothing verified', async (_title, c, label, p) => {
      expectDispatchedAsGet(c, await dispatch(resolveResultFor(c, { label, ready: p.ready }), overrideArgs(p)));
    });
  });

  describe('an operation the catalogue does not contain is never exempt (scenario: uncatalogued)', () => {
    // Control (passes before and after): never dispatched, never any request. Pre-change the
    // dispatcher refuses it (UNKNOWN_OPERATION); after, the confirmation step does first.
    test.each(entries())('labelled "read", unsigned token, %s -> not dispatched, nothing sent', async (_title, p) => {
      const result = await dispatchUnsigned(UNCATALOGUED_CASE, 'read', p);

      expect(result.status).not.toBe('dispatched');
      expect(sentRequests()).toEqual([]);
    });

    // Pre-change: label "read" -> error / UNKNOWN_OPERATION, label "create" -> rejected / INVALID_TOKEN.
    test.each(entries())(
      'labelled "read", unsigned token, %s -> the same outcome as the same operation labelled "create"',
      async (_title, p) => {
        const asCreate = await dispatchUnsigned(UNCATALOGUED_CASE, 'create', p);
        expect(asCreate).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });

        const asRead = await dispatchUnsigned(UNCATALOGUED_CASE, 'read', p);

        expect(asRead).toEqual(asCreate);
        expect(sentRequests()).toEqual([]);
      }
    );

    // Following the handshake through: the bootstrap token verifies, and the dispatcher still
    // refuses the operation, echoing the supplied class (its own UNKNOWN_OPERATION outcome, which
    // the change does not touch). Pre-change: "create" did exactly this; "read" never got a token.
    test.each(['read', 'create'])(
      'labelled "%s": the bootstrap token verifies and the dispatcher still refuses it (UNKNOWN_OPERATION echoing the supplied class), nothing sent',
      (label) => expectHandshakeRefusedByDispatcher(UNCATALOGUED_CASE, label, 'UNKNOWN_OPERATION')
    );
  });

  describe('an operation whose catalogue class is not a standard class is never exempt (scenario: fixture catalogue, no x-safety-class)', () => {
    useUnsupportedClassCatalogue();

    test('fixture precondition: createIntent is catalogued with the class "unknown"', () => {
      expect(getOperationMeta('createIntent')).toMatchObject({ operationId: 'createIntent', safetyClass: 'unknown' });
    });

    // Pre-change: the "read" rows were error / UNSUPPORTED_CLASS from the dispatcher, verifyConfirmation
    // never called. The "control" rows (labelled "create") already took this path.
    test.each(readAndHonestLabelRows([CREATE_CASE]))(UNSIGNED_REJECTED, expectUnsignedTokenRejected);

    // Following the handshake through: the bootstrap token verifies (verification runs before
    // routing), then the dispatcher still has no handler for the class and refuses with its own
    // UNSUPPORTED_CLASS outcome, echoing the supplied class. Pre-change: no bootstrap token.
    test('labelled "read": the bootstrap token verifies and the dispatcher still refuses it (UNSUPPORTED_CLASS echoing the supplied class), nothing sent', () =>
      expectHandshakeRefusedByDispatcher(CREATE_CASE, 'read', 'UNSUPPORTED_CLASS'));
  });
});

// ── Spec: "A class that disagrees with the catalogue is observable and never trusted" ──

describe('dispatchIntent: a class that disagrees with the catalogue is observable and never trusted', () => {
  describe('the mismatch warning (scenarios: a mismatch is logged, a consistent class is not logged)', () => {
    // Pre-change: no warning at all.
    test('create labelled "read": exactly one structured warning naming operation, supplied class, catalogue class and request id, with no token, body or confirmation body', async () => {
      const body = { ...CREATE_CASE.body, confirmationOnly: CONFIRMATION_CANARY };
      const { confirmationBody } = issuedFor({ ...CREATE_CASE, body });

      await dispatch(resolveResultFor({ ...CREATE_CASE, body }, { label: 'read', ready: true, confirmationBody }), {
        confirmationToken: UNSIGNED_TOKEN,
      });

      const fields = expectOnlyWarning(CREATE_CASE, 'read');
      const [requestId] = requestIdsLogged();
      expect(requestId).toEqual(expect.any(String));
      expect(fields.requestId).toBe(requestId);
      expectWarningFreeOf([UNSIGNED_TOKEN, CONFIRMATION_CANARY, ...NEVER_LOGGED]);
    });

    test('create labelled "read" with no token: one warning, and it does not contain the bootstrap token that is issued', async () => {
      const result = await dispatch(resolveResultFor(CREATE_CASE, { label: 'read' }), { override: true });

      expectOnlyWarning(CREATE_CASE, 'read');
      expect(result.confirmationToken).toEqual(expect.any(String));
      expectWarningFreeOf([result.confirmationToken as string, ...NEVER_LOGGED]);
    });

    // A mismatch in the other direction (a catalogue read carrying a write label) is also a mismatch.
    const mismatches: [string, OperationCase, string][] = [
      ...named(WRITE_CASES).map(([title, c]): [string, OperationCase, string] => [`${title} labelled "read"`, c, 'read']),
      ['catalogue read getIntent labelled "create"', GET_INTENT_CASE, 'create'],
    ];

    test.each(mismatches)('%s -> exactly one warning naming the operation, the supplied class and the catalogue class', async (_title, c, label) => {
      await dispatchWithLabel(c, label);

      expectOnlyWarning(c, label);
    });

    // Controls (pass before and after the change): a consistent class logs no mismatch warning.
    test.each(named([...WRITE_CASES, ...READ_CASES]))('control: consistent class, %s -> no mismatch warning', async (_title, c) => {
      expectCatalogueOutcome(c, await dispatchWithLabel(c, c.catalogueClass));

      expect(mismatchWarnings()).toEqual([]);
    });
  });

  // CR-001 and CR-002: the supplied class is caller-controlled free text (the REST route forwards the
  // posted resolve result without the MCP schema). The warning records it only when it is one of the
  // recognised classes; any other value becomes "invalid", a missing one "absent", and the raw value
  // is logged nowhere. Whatever the label, the outcome is the one the catalogue class gives.
  describe('what the warning records for the supplied class (scenarios: a recognised class, an unrecognised class, no class)', () => {
    const TOKEN_CANARY = 'sk-live-canary-9c41e7ab52d0';
    const LONG_CANARY = 'canary-in-the-middle-of-5000-z-5b7e';
    const LINE_CANARY = 'canary-on-the-middle-line-c3d8';

    type LabelRow = [title: string, c: OperationCase, label: unknown, logged: string, forbidden: string[]];

    // Controls (pass before and after the sanitising change): a recognised class is logged as it is.
    const recognised = (
      [
        [CREATE_CASE, 'read'],
        [CONDITIONAL_CASE, 'create'],
        [CREATE_CASE, 'conditional'],
        [GET_INTENT_CASE, 'destructive'],
        [DESTRUCTIVE_CASE, 'unknown'],
      ] as [OperationCase, string][]
    ).map(([c, label]): LabelRow => [`${c.catalogueClass} ${c.operation} labelled "${label}"`, c, label, label, []]);

    // Pre-change: the raw value was logged as suppliedClass.
    const unrecognised: [what: string, value: unknown, forbidden: string[]][] = [
      ['a nonsense word', 'not-a-class', []],
      ['an empty string', '', []],
      ['a recognised class in another case', 'READ', []],
      ['an inherited property name', 'constructor', []],
      ['a token-looking string', `Bearer ${TOKEN_CANARY}`, [TOKEN_CANARY]],
      ['a 10,000-character string', `${'z'.repeat(5000)}${LONG_CANARY}${'z'.repeat(5000)}`, [LONG_CANARY, 'zzzzzzzzzz']],
      ['a multi-line string', `first line\n${LINE_CANARY}\r\nlast line`, [LINE_CANARY]],
      ['a number', 4242424242, ['4242424242']],
      ['an object', { secret: TOKEN_CANARY }, [TOKEN_CANARY]],
      ['an array', [TOKEN_CANARY, 'read'], [TOKEN_CANARY]],
    ];
    const invalid = unrecognised.flatMap(([what, value, forbidden]) =>
      [CREATE_CASE, GET_INTENT_CASE].map((c): LabelRow => [`${c.catalogueClass} ${c.operation} labelled with ${what}`, c, value, 'invalid', forbidden])
    );

    // Pre-change: the missing value was logged as undefined or null.
    const absentLabels: [string, null | undefined][] = [
      ['operationClass omitted', undefined],
      ['operationClass null', null],
    ];
    const absent = absentLabels.flatMap(([what, label]) =>
      [...WRITE_CASES, ...READ_CASES].map((c): LabelRow => [`${c.catalogueClass} ${c.operation}, ${what}`, c, label, 'absent', []])
    );

    test.each([...recognised, ...invalid, ...absent])(
      '%s -> one warning with the supplied class logged as the fixed value, the raw value logged nowhere, the outcome unchanged',
      async (_title, c, label, logged, forbidden) => {
        const result = await dispatchWithLabel(c, label);

        expectCatalogueOutcome(c, result);
        expectOnlyWarning(c, logged);
        for (const fragment of forbidden) expect(everythingLogged()).not.toContain(fragment);
      }
    );

    // CR-002: with no class at all the confirmation requirement still comes from the catalogue.
    test.each(absent.filter(([, c]) => c.catalogueClass !== 'read'))(
      '%s, override:true, no token -> needs_confirmation with a bootstrap token echoing the catalogue class, one warning "absent"',
      async (_title, c, label) => {
        const result = await expectNeedsConfirmationEcho(c, label, c.catalogueClass);

        expect(result.confirmationToken).toEqual(expect.any(String));
        expectOnlyWarning(c, 'absent');
      }
    );
  });

  describe('the echoed class (scenarios: catalogued echoes the catalogue class, uncatalogued echoes the supplied class)', () => {
    const OTHER_WRITE_LABEL: Record<string, string> = {
      create: 'destructive',
      conditional: 'create',
      destructive: 'conditional',
    };
    const echoCases = WRITE_CASES.flatMap((c) =>
      ['read', OTHER_WRITE_LABEL[c.catalogueClass], 'not-a-class'].map((label): [string, OperationCase, string] => [
        `${c.catalogueClass} ${c.operation} labelled "${label}"`,
        c,
        label,
      ])
    );

    // Pre-change: a write-class or nonsense label was echoed back verbatim (the "read" label
    // happened to come back as the catalogue class only because the dispatcher builds that
    // response itself; the other labels went through the gate's own echo).
    test.each(echoCases)('%s, override:true, no token -> needs_confirmation echoing the catalogue class', async (_title, c, label) => {
      await expectNeedsConfirmationEcho(c, label, c.catalogueClass);
    });

    // Pre-change: label "read" skipped the gate, so the dispatcher refused with UNKNOWN_OPERATION.
    // The "create" and "destructive" rows are controls: they already echoed the supplied class.
    test.each(['read', 'create', 'destructive'])(
      'uncatalogued operation labelled "%s", override:true, not ready, no token -> needs_confirmation echoing the supplied class, nothing sent',
      async (label) => {
        await expectNeedsConfirmationEcho(UNCATALOGUED_CASE, label, label);
      }
    );

    // Controls (pass before and after): the dispatcher's own outcomes keep echoing the supplied class.
    test('control: dry-run of an uncatalogued operation -> error / UNKNOWN_OPERATION echoing the supplied class', () =>
      expectDryRunRefusedByDispatcher(UNCATALOGUED_CASE, 'UNKNOWN_OPERATION'));

    describe('with a catalogue whose class is not standard (fixture)', () => {
      useUnsupportedClassCatalogue();

      // Pre-change: label "read" skipped the gate and the dispatcher returned error / UNSUPPORTED_CLASS.
      test('createIntent labelled "read", override:true, no token -> needs_confirmation echoing the catalogue class "unknown", nothing sent', async () => {
        await expectNeedsConfirmationEcho(CREATE_CASE, 'read', 'unknown');
      });

      test('control: dry-run -> error / UNSUPPORTED_CLASS echoing the supplied class', () =>
        expectDryRunRefusedByDispatcher(CREATE_CASE, 'UNSUPPORTED_CLASS'));
    });
  });
});

// ── Spec: "Dry-run, override and readiness behaviour are unchanged" (all controls) ──

describe('dispatchIntent: dry-run, override and readiness behave as before for a "read"-labelled write (controls)', () => {
  const tokenVariants = WRITE_CASES.flatMap((c) =>
    [undefined, UNSIGNED_TOKEN].map((token): [string, OperationCase, string | undefined] => [
      `${c.catalogueClass} ${c.operation}, ${token ? 'unsigned token supplied' : 'no token'}`,
      c,
      token,
    ])
  );

  test.each(tokenVariants)('dryRun:true, %s -> dry_run preview, no verification, nothing sent', async (_title, c, token) => {
    const result = await dispatch(resolveResultFor(c, { label: 'read' }), {
      dryRun: true,
      ...(token ? { confirmationToken: token } : {}),
    });

    expect(result).toMatchObject({
      status: 'dry_run',
      operation: c.operation,
      request: { method: c.method, path: c.path },
    });
    expectNothingVerifiedOrSent();
  });

  const overrideCases = WRITE_CASES.flatMap((c) =>
    [
      { why: 'confidence 0.0', options: { confidence: 0.0 }, message: /unresolvable/ },
      {
        why: 'non-empty candidates',
        options: { candidates: [{ operation: 'createIntent' }, { operation: 'createDraft' }] },
        message: /ambiguous/,
      },
    ].map(({ why, options, message }): [string, OperationCase, Partial<ResultOptions>, RegExp] => [
      `${c.catalogueClass} ${c.operation} with ${why}`,
      c,
      options,
      message,
    ])
  );

  test.each(overrideCases)('override:true, %s -> rejected / OVERRIDE_NOT_ALLOWED, no verification, nothing sent', async (_title, c, options, message) => {
    const result = await dispatch(resolveResultFor(c, { label: 'read', ...options }), {
      override: true,
      confirmationToken: UNSIGNED_TOKEN,
    });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(result.error?.message).toMatch(message);
    expectNothingVerifiedOrSent();
  });

  test.each(tokenVariants)('not ready, no override, %s -> error / DISPATCH_NOT_READY, no verification, nothing sent', async (_title, c, token) => {
    const result = await dispatch(resolveResultFor(c, { label: 'read', ready: false }), {
      ...(token ? { confirmationToken: token } : {}),
    });

    expect(result).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
    expectNothingVerifiedOrSent();
  });

  // Issue #237 Phase 2 (design D6) closes the dead end the design used to keep: a result whose verdict is ready and that
  // posts no confirmation body and no token now gets a bootstrap token over the body its verdict bound.
  test.each(named(WRITE_CASES))('ready:true, no token, %s -> needs_confirmation with a bootstrap token, nothing sent', async (_title, c) => {
    const result = await dispatch(resolveResultFor(c, { label: 'read', ready: true }));

    expect(result.status).toBe('needs_confirmation');
    expect(verifyConfirmation(result.confirmationToken!, issuedFor(c).confirmationBody, SECRET)).toBe(true);
    expect(sentRequests()).toEqual([]);
  });
});
