/**
 * Dispatch Intent Tool — the executed request is the request the confirmation token signed.
 *
 * OpenSpec change: dispatch-bind-request-to-signed-body
 * Capability:      dispatch-confirmation-gate
 *
 * handleDispatchIntentTool verifies the confirmation token against the confirmation body that the result
 * carries, and a real write used to be sent from the result's own `operation.target`, `requestBody` and
 * `operation.service` instead. These tests drive everything through handleDispatchIntentTool with `fetch`
 * stubbed. They sign what resolveIntent signs (buildConfirmationBody + signConfirmation) and then post
 * something else, or post the same thing in the ways a client really does (as it came, after the JSON round trip
 * resolveIntent's response takes, and after the MCP input schema has parsed it).
 *
 * "tamper" and "unsigned part" cases fail on the pre-change code; "honest" and "control" cases pass before and
 * after it, which is what pins that an honest dispatch sends exactly the request it sent before.
 *
 * Since issue #237 Phase 2 a result also carries the dispatch verdict resolveIntent signs over its operation, target ids and
 * request body (withVerdict stands in for it). A result edited after signing is refused by that verdict first, with the same
 * CONFIRMATION_MISMATCH; a result signed after its edit (as a fresh resolve of the edited request would be) reaches the
 * token, whose body comparison is the second check.
 */

import { describe, test, expect, vi } from 'vitest';
import { z } from 'zod';
import type { Logger } from '../../../src/core/error-handling';
import { handleDispatchIntentTool, DISPATCH_INTENT_TOOL_INPUT_SCHEMA, type DispatchIntentResult } from '../../../src/tools/dispatch-intent';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import * as dispatcher from '../../../src/tools/operation-dispatcher';
import { buildConfirmationBody } from '../../../src/tools/operation-dispatcher';
import { signConfirmation } from '../../../src/tools/confirmation-tokens';
import { getOperationMeta } from '../../../src/tools/operation-catalogue';
import { auditDispatch } from '../../../src/db/audit-repository';
import { fetchMock, mockLogger, useDispatchHarness, withVerdict } from './helpers/dispatch-intent-harness';

// Wrap the real dispatchOperation so one test can make it disagree with the body it was given.
vi.mock('../../../src/tools/operation-dispatcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/tools/operation-dispatcher')>();
  return { ...actual, dispatchOperation: vi.fn(actual.dispatchOperation) };
});

// The dispatch audit write is fail-open and irrelevant here; keep the unit test hermetic.
vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn(async () => undefined),
}));

// ── Harness ──────────────────────────────────────────────────────────────────

const dispatchOperationMock = vi.mocked(dispatcher.dispatchOperation);
const auditMock = vi.mocked(auditDispatch);

/** The real dispatchOperation, for a test that lets it run and then changes what it returned. */
async function realDispatchOperation(...args: Parameters<typeof dispatcher.dispatchOperation>) {
  const actual = await vi.importActual<typeof import('../../../src/tools/operation-dispatcher')>('../../../src/tools/operation-dispatcher');
  return actual.dispatchOperation(...args);
}

const SECRET = 'test-secret-123';
/** The verdict of a not-ready result whose hold an override lifts (an inferred operation). */
const OVERRIDABLE = { withheld: ['OPERATION_INFERRED'] };
/** `result` with the dispatch verdict resolveIntent would sign for it: ready, or (with `holds`) not ready. */
const signed = (result: IntentResolutionResult, holds = {}) => withVerdict(result, holds, SECRET);
const IC = 'http://ic-ms:3000/intentManagement/v5';
const ID = 'http://id-ms:4000/intentManagement/v5';
// What the stub IC-MS/ID-MS must receive: the service bearer token is sent.
const IC_HEADERS = { 'Content-Type': 'application/json', Authorization: 'Bearer test-bearer-token' };
const IC_PATCH_HEADERS = { 'Content-Type': 'application/merge-patch+json', Authorization: 'Bearer test-bearer-token' };
const ID_HEADERS = { 'Content-Type': 'application/json', Authorization: 'Bearer id-ms-token' };
const ID_PATCH_HEADERS = { 'Content-Type': 'application/merge-patch+json', Authorization: 'Bearer id-ms-token' };
// What the caller is given back on `result.request`: the same headers without the service bearer token (issue #238).
const IC_RETURNED_HEADERS = { 'Content-Type': 'application/json' };
const IC_PATCH_RETURNED_HEADERS = { 'Content-Type': 'application/merge-patch+json' };
const ID_RETURNED_HEADERS = { 'Content-Type': 'application/json' };
const ID_PATCH_RETURNED_HEADERS = { 'Content-Type': 'application/merge-patch+json' };
// Text that must never reach a log line or an error message.
const BODY_CANARY = 'canary-body-fragment-7f3a';
const TARGET_CANARY = 'canary-target-fragment-2d9b';

useDispatchHarness({
  DISPATCH_TOKEN_SECRET: SECRET,
  IC_MS_BASE_URL: 'http://ic-ms:3000',
  IC_MS_BEARER_TOKEN: 'test-bearer-token',
  ID_MS_BASE_URL: 'http://id-ms:4000',
  ID_MS_BEARER_TOKEN: 'id-ms-token',
});

interface Sent {
  method?: string;
  url: string;
  headers?: Record<string, string>;
  body?: unknown;
}

/** Every request the stubbed IC-MS/ID-MS received, in order, with the body parsed. */
function sent(): Sent[] {
  return fetchMock.mock.calls.map(([url, init]) => ({
    method: init?.method,
    url,
    headers: init?.headers,
    ...(init?.body !== undefined ? { body: JSON.parse(init.body) } : {}),
  }));
}

// ── What a caller is given, and the ways it posts it back ────────────────────

interface Probe {
  operation: string;
  target?: Record<string, string>;
  body: Record<string, unknown>;
}

/**
 * The result resolveIntent hands over for `c`: the gate signs buildConfirmationBody over the operation and body, and the ready
 * dispatch verdict over the result.
 */
function issued(c: Probe) {
  const meta = getOperationMeta(c.operation as never)!;
  const operation = {
    service: meta.service,
    operation: c.operation,
    operationClass: meta.safetyClass,
    inScope: true,
    confidence: 1,
    reason: 'defined',
    ...(c.target ? { target: c.target } : {}),
  };
  const confirmationBody = buildConfirmationBody(operation as never, c.body);
  const confirmationToken = signConfirmation(confirmationBody, SECRET);
  const resolveResult = signed({
    resolved: true,
    operation,
    dispatch: { ready: true, confirmationToken, confirmationBody },
    requestBody: c.body,
  } as unknown as IntentResolutionResult);
  return { resolveResult, confirmationToken, confirmationBody };
}

/** resolveIntent's response is serialised with null members left out (wrapMcpResponse), then the caller echoes it. */
const dropNull = (_key: string, value: unknown) => (value === null ? undefined : value);
function overTheWire<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, dropNull)) as T;
}

const MCP_INPUT = z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA);
/** The result after the MCP server has validated and rebuilt it against the tool's input schema. */
function throughMcpSchema(resolveResult: IntentResolutionResult, confirmationToken: string): IntentResolutionResult {
  return MCP_INPUT.parse({ resolveResult: overTheWire(resolveResult), confirmationToken }).resolveResult as IntentResolutionResult;
}

const POSTINGS: Array<[string, (r: IntentResolutionResult, token: string) => IntentResolutionResult]> = [
  ['as issued, in process', (r) => r],
  ['after the JSON round trip of the response', (r) => overTheWire(r)],
  ['after the MCP input schema parsed it', (r, token) => throughMcpSchema(r, token)],
];

function dispatch(
  resolveResult: IntentResolutionResult,
  extra: { confirmationToken?: string; override?: boolean; dryRun?: boolean } = {}
): Promise<DispatchIntentResult> {
  return handleDispatchIntentTool(null, mockLogger as unknown as Logger, { resolveResult, ...extra });
}

/** The parts of a posted result a caller can edit. */
interface Draft {
  operation: Record<string, unknown>;
  requestBody: unknown;
  dispatch: Record<string, unknown>;
}

/** The confirmation body a draft carries, for the tests that edit it. */
const confirmationBodyOf = (draft: Draft) => draft.dispatch.confirmationBody as Record<string, unknown>;

/** Edit a copy of the result the way a caller who changed the posted request would. */
function edited(resolveResult: IntentResolutionResult, edit: (copy: Draft) => void): IntentResolutionResult {
  const copy = structuredClone(resolveResult) as unknown as Draft;
  edit(copy);
  return copy as unknown as IntentResolutionResult;
}

// ── Honest flows: what the dispatcher sent before this change, written out ───

interface Honest extends Probe {
  title: string;
  /** What the stub IC-MS/ID-MS must receive. */
  executed: Sent[];
  /** The request echoed on the dispatched result. */
  request: { method: string; path: string; headers: Record<string, string>; body?: unknown };
}

const ETAG_GET = (url: string, headers: Record<string, string>): Sent => ({ method: 'GET', url, headers });

const HONEST: Honest[] = [
  {
    title: 'create createIntent',
    operation: 'createIntent',
    body: { name: 'bind-probe-create', description: 'create probe' },
    executed: [{ method: 'POST', url: `${IC}/intent`, headers: IC_HEADERS, body: { name: 'bind-probe-create', description: 'create probe' } }],
    request: { method: 'POST', path: '/intentManagement/v5/intent', headers: IC_RETURNED_HEADERS, body: { name: 'bind-probe-create', description: 'create probe' } },
  },
  {
    title: 'create createSpecification (ID-MS)',
    operation: 'createSpecification',
    body: { name: 'bind-probe-spec' },
    executed: [{ method: 'POST', url: `${ID}/intentSpecification`, headers: ID_HEADERS, body: { name: 'bind-probe-spec' } }],
    request: { method: 'POST', path: '/intentManagement/v5/intentSpecification', headers: ID_RETURNED_HEADERS, body: { name: 'bind-probe-spec' } },
  },
  {
    title: 'conditional submitExistingDraft',
    operation: 'submitExistingDraft',
    target: { draftId: 'int-draft-001' },
    body: { submit: true },
    executed: [
      ETAG_GET(`${IC}/intent/int-draft-001`, IC_PATCH_HEADERS),
      { method: 'PATCH', url: `${IC}/intent/int-draft-001`, headers: { ...IC_PATCH_HEADERS, 'If-Match': 'W/"v1"' }, body: { submit: true } },
    ],
    request: { method: 'PATCH', path: '/intentManagement/v5/intent/int-draft-001', headers: IC_PATCH_RETURNED_HEADERS, body: { submit: true } },
  },
  {
    title: 'conditional replaceIntent',
    operation: 'replaceIntent',
    target: { intentId: 'int-001' },
    body: { name: 'bind-probe-replace', description: 'replace probe' },
    executed: [
      ETAG_GET(`${IC}/intent/int-001`, IC_HEADERS),
      { method: 'PUT', url: `${IC}/intent/int-001`, headers: { ...IC_HEADERS, 'If-Match': 'W/"v1"' }, body: { name: 'bind-probe-replace', description: 'replace probe' } },
    ],
    request: { method: 'PUT', path: '/intentManagement/v5/intent/int-001', headers: IC_RETURNED_HEADERS, body: { name: 'bind-probe-replace', description: 'replace probe' } },
  },
  {
    title: 'conditional replaceDraft (ID-MS)',
    operation: 'replaceDraft',
    target: { draftId: 'draft-001' },
    body: { name: 'bind-probe-draft' },
    executed: [
      ETAG_GET(`${ID}/intentSpecification/draft/draft-001`, ID_HEADERS),
      { method: 'PUT', url: `${ID}/intentSpecification/draft/draft-001`, headers: { ...ID_HEADERS, 'If-Match': 'W/"v1"' }, body: { name: 'bind-probe-draft' } },
    ],
    request: { method: 'PUT', path: '/intentManagement/v5/intentSpecification/draft/draft-001', headers: ID_RETURNED_HEADERS, body: { name: 'bind-probe-draft' } },
  },
  {
    title: 'conditional authorSpecDraft (ID-MS)',
    operation: 'authorSpecDraft',
    target: { draftId: 'draft-002' },
    body: { description: 'author probe', lifecycleStatus: 'ACTIVE' },
    executed: [
      ETAG_GET(`${ID}/intentSpecification/draft/draft-002`, ID_PATCH_HEADERS),
      { method: 'PATCH', url: `${ID}/intentSpecification/draft/draft-002`, headers: { ...ID_PATCH_HEADERS, 'If-Match': 'W/"v1"' }, body: { description: 'author probe', lifecycleStatus: 'ACTIVE' } },
    ],
    request: { method: 'PATCH', path: '/intentManagement/v5/intentSpecification/draft/draft-002', headers: ID_PATCH_RETURNED_HEADERS, body: { description: 'author probe', lifecycleStatus: 'ACTIVE' } },
  },
  {
    title: 'destructive deleteIntent',
    operation: 'deleteIntent',
    target: { intentId: 'int-002' },
    body: {},
    executed: [
      ETAG_GET(`${IC}/intent/int-002`, IC_HEADERS),
      { method: 'DELETE', url: `${IC}/intent/int-002`, headers: { ...IC_HEADERS, 'If-Match': 'W/"v1"' } },
    ],
    request: { method: 'DELETE', path: '/intentManagement/v5/intent/int-002', headers: IC_RETURNED_HEADERS },
  },
  {
    title: 'destructive retireSpecification (ID-MS)',
    operation: 'retireSpecification',
    target: { specId: 'spec-001' },
    body: {},
    executed: [
      ETAG_GET(`${ID}/intentSpecification/spec-001`, ID_HEADERS),
      { method: 'DELETE', url: `${ID}/intentSpecification/spec-001`, headers: { ...ID_HEADERS, 'If-Match': 'W/"v1"' } },
    ],
    request: { method: 'DELETE', path: '/intentManagement/v5/intentSpecification/spec-001', headers: ID_RETURNED_HEADERS },
  },
  {
    title: 'destructive deleteDraft (ID-MS)',
    operation: 'deleteDraft',
    target: { draftId: 'draft-003' },
    body: {},
    executed: [
      ETAG_GET(`${ID}/intentSpecification/draft/draft-003`, ID_HEADERS),
      { method: 'DELETE', url: `${ID}/intentSpecification/draft/draft-003`, headers: { ...ID_HEADERS, 'If-Match': 'W/"v1"' } },
    ],
    request: { method: 'DELETE', path: '/intentManagement/v5/intentSpecification/draft/draft-003', headers: ID_RETURNED_HEADERS },
  },
  // A target that carries more than one id, or an id under a label the operation's path does not use, is
  // what the AI can return. The dispatcher has always filled the path from the first id of id, draftId,
  // intentId, specId; the request sent is unchanged, and the signed path now says the same.
  {
    title: 'destructive deleteIntent whose target carries two different ids',
    operation: 'deleteIntent',
    target: { intentId: 'int-A', draftId: 'int-B' },
    body: {},
    executed: [
      ETAG_GET(`${IC}/intent/int-B`, IC_HEADERS),
      { method: 'DELETE', url: `${IC}/intent/int-B`, headers: { ...IC_HEADERS, 'If-Match': 'W/"v1"' } },
    ],
    request: { method: 'DELETE', path: '/intentManagement/v5/intent/int-B', headers: IC_RETURNED_HEADERS },
  },
  {
    title: 'destructive deleteDraft whose target names the draft as intentId',
    operation: 'deleteDraft',
    target: { intentId: 'draft-via-intent-id' },
    body: {},
    executed: [
      ETAG_GET(`${ID}/intentSpecification/draft/draft-via-intent-id`, ID_HEADERS),
      { method: 'DELETE', url: `${ID}/intentSpecification/draft/draft-via-intent-id`, headers: { ...ID_HEADERS, 'If-Match': 'W/"v1"' } },
    ],
    request: { method: 'DELETE', path: '/intentManagement/v5/intentSpecification/draft/draft-via-intent-id', headers: ID_RETURNED_HEADERS },
  },
];

const HONEST_ROWS = HONEST.flatMap((h) => POSTINGS.map(([how, post]): [string, Honest, (r: IntentResolutionResult, t: string) => IntentResolutionResult] => [`${h.title}, posted ${how}`, h, post]));

describe('honest flows send exactly the request they sent before the change', () => {
  test.each(HONEST_ROWS)('%s', async (_title, h, post) => {
    const { resolveResult, confirmationToken } = issued(h);

    const result = await dispatch(post(resolveResult, confirmationToken), { confirmationToken });

    expect(result.status).toBe('dispatched');
    expect(result.request).toEqual(h.request);
    expect(sent()).toEqual(h.executed);
  });

  test.each(HONEST.map((h): [string, Honest] => [h.title, h]))('%s: the executed method and path are the signed ones', async (_title, h) => {
    const { resolveResult, confirmationToken, confirmationBody } = issued(h);

    const result = await dispatch(resolveResult, { confirmationToken });

    expect(result.request?.method).toBe(confirmationBody.method);
    expect(result.request?.path).toBe(confirmationBody.path);
    const write = sent().at(-1)!;
    expect(write.method).toBe(confirmationBody.method);
    expect(write.url.endsWith(confirmationBody.path.replace('/intentManagement/v5', ''))).toBe(true);
  });

  test.each(HONEST.map((h): [string, Honest] => [h.title, h]))('%s: through the override handshake it sends the same requests', async (_title, h) => {
    const { resolveResult } = issued(h);
    const notReady = signed(
      edited(resolveResult, (r) => {
        r.dispatch = { ready: false };
      }),
      OVERRIDABLE
    );

    const preview = await dispatch(notReady, { override: true });
    expect(preview.status).toBe('needs_confirmation');
    expect(sent()).toEqual([]);
    const result = await dispatch(notReady, { override: true, confirmationToken: preview.confirmationToken });

    expect(result.status).toBe('dispatched');
    expect(result.request).toEqual(h.request);
    expect(sent()).toEqual(h.executed);
  });

  test.each(HONEST.map((h): [string, Honest] => [h.title, h]))('%s: a ready result that carries no confirmation body is verified against the one rebuilt from it', async (_title, h) => {
    const { resolveResult } = issued(h);
    const bootstrapSource = signed(
      edited(resolveResult, (r) => {
        r.dispatch = { ready: false };
      }),
      OVERRIDABLE
    );
    const preview = await dispatch(bootstrapSource, { override: true });
    const withoutBody = signed(
      edited(resolveResult, (r) => {
        r.dispatch = { ready: true, confirmationToken: preview.confirmationToken };
      })
    );

    const result = await dispatch(withoutBody, { confirmationToken: preview.confirmationToken });

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual(h.executed);
  });
});

describe('tokens issued before the change still dispatch the same requests', () => {
  // Written out by hand in the shape and key order buildConfirmationBody has always produced, so these do
  // not depend on the builder under test.
  const ISSUED_EARLIER: Array<[string, Record<string, unknown>, Probe]> = [
    [
      'createIntent',
      { method: 'POST', path: '/intentManagement/v5/intent', operation: 'createIntent', requestBody: { name: 'earlier' } },
      { operation: 'createIntent', body: { name: 'earlier' } },
    ],
    [
      'replaceIntent',
      { method: 'PUT', path: '/intentManagement/v5/intent/int-9', operation: 'replaceIntent', requestBody: { name: 'earlier' }, target: { intentId: 'int-9' } },
      { operation: 'replaceIntent', target: { intentId: 'int-9' }, body: { name: 'earlier' } },
    ],
    [
      'deleteIntent',
      { method: 'DELETE', path: '/intentManagement/v5/intent/int-9', operation: 'deleteIntent', requestBody: {}, target: { intentId: 'int-9' } },
      { operation: 'deleteIntent', target: { intentId: 'int-9' }, body: {} },
    ],
  ];

  test.each(ISSUED_EARLIER)('%s', async (operation, confirmationBody, probe) => {
    const token = signConfirmation(confirmationBody, SECRET);
    const resolveResult = signed({ ...issued(probe).resolveResult, dispatch: { ready: true, confirmationToken: token, confirmationBody } } as unknown as IntentResolutionResult);

    const result = await dispatch(overTheWire(resolveResult), { confirmationToken: token });

    expect(result.status).toBe('dispatched');
    expect(result.operation).toBe(operation);
    const write = sent().at(-1)!;
    expect(write.method).toBe(confirmationBody.method);
    expect(write.url).toBe(`http://ic-ms:3000${confirmationBody.path}`);
  });
});

// ── A request that is not the signed one is refused, and nothing is sent ─────

function expectRefusedAsNotConfirmed(result: DispatchIntentResult, parts: string[]): void {
  expect(result).toMatchObject({ status: 'rejected', error: { code: 'CONFIRMATION_MISMATCH' } });
  for (const part of parts) expect(result.error?.message).toContain(part);
  expect(fetchMock).not.toHaveBeenCalled();
}

describe('a request that differs from the signed body is refused (spec: the executed request equals the signed body)', () => {
  const POSTED_AS: Array<[string, (r: IntentResolutionResult) => IntentResolutionResult]> = [
    ['in process', (r) => r],
    ['over the wire', (r) => overTheWire(r)],
  ];

  describe('the target is aimed at another resource', () => {
    const rows: Array<[string, Probe, Record<string, string>]> = [
      ['conditional replaceIntent', { operation: 'replaceIntent', target: { intentId: 'int-A' }, body: { name: 'one' } }, { intentId: 'int-B' }],
      ['destructive deleteIntent', { operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} }, { intentId: 'int-B' }],
      ['destructive deleteDraft', { operation: 'deleteDraft', target: { draftId: 'draft-A' }, body: {} }, { draftId: 'draft-B' }],
      ['conditional authorSpecDraft', { operation: 'authorSpecDraft', target: { draftId: 'draft-A' }, body: { description: 'x' } }, { draftId: 'draft-B' }],
      ['destructive deleteIntent, id under another label', { operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} }, { draftId: 'int-B' }],
    ];

    test.each(rows.flatMap(([title, probe, aimedAt]) => POSTED_AS.map(([how, post]): [string, Probe, Record<string, string>, typeof post] => [`${title}, ${how}`, probe, aimedAt, post])))(
      '%s: signed for target A, posted aimed at B -> refused, nothing sent',
      async (_title, probe, aimedAt, post) => {
        const { resolveResult, confirmationToken } = issued(probe);
        const aimed = edited(post(resolveResult), (r) => {
          r.operation.target = aimedAt;
        });

        const result = await dispatch(aimed, { confirmationToken });

        expectRefusedAsNotConfirmed(result, ['target']);
      }
    );

    test('the report: signed for A, posted for B, nothing is read or deleted at B', async () => {
      const { resolveResult, confirmationToken } = issued({ operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} });
      const aimed = edited(resolveResult, (r) => {
        r.operation.target = { intentId: 'int-B' };
      });

      await dispatch(aimed, { confirmationToken });

      expect(sent().filter((request) => request.url.includes('int-B'))).toEqual([]);
    });
  });

  describe('the request body is changed', () => {
    const rows: Array<[string, Probe, Record<string, unknown>]> = [
      ['create createIntent', { operation: 'createIntent', body: { name: 'one' } }, { name: 'two' }],
      ['conditional replaceIntent', { operation: 'replaceIntent', target: { intentId: 'int-A' }, body: { name: 'one' } }, { name: 'one', description: 'added' }],
      ['conditional authorSpecDraft', { operation: 'authorSpecDraft', target: { draftId: 'draft-A' }, body: { description: 'one' } }, { description: 'two' }],
      ['destructive deleteIntent', { operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} }, { sneaked: true }],
    ];

    test.each(rows.flatMap(([title, probe, body]) => POSTED_AS.map(([how, post]): [string, Probe, Record<string, unknown>, typeof post] => [`${title}, ${how}`, probe, body, post])))(
      '%s: signed body A, posted requestBody B -> refused, nothing sent',
      async (_title, probe, body, post) => {
        const { resolveResult, confirmationToken } = issued(probe);
        const changed = edited(post(resolveResult), (r) => {
          r.requestBody = body;
        });

        const result = await dispatch(changed, { confirmationToken });

        expectRefusedAsNotConfirmed(result, ['requestBody']);
      }
    );
  });

  describe('the operation is changed', () => {
    const rows: Array<[string, Probe, string, string]> = [
      ['replaceIntent posted as deleteIntent (the reported GET and DELETE)', { operation: 'replaceIntent', target: { intentId: 'int-A' }, body: { name: 'one' } }, 'deleteIntent', 'destructive'],
      ['createIntent posted as deleteIntent', { operation: 'createIntent', body: { name: 'one' } }, 'deleteIntent', 'destructive'],
      ['deleteIntent posted as replaceIntent', { operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} }, 'replaceIntent', 'conditional'],
      ['createIntent posted as createSpecification', { operation: 'createIntent', body: { name: 'one' } }, 'createSpecification', 'create'],
    ];

    test.each(rows.flatMap(([title, probe, named, cls]) => POSTED_AS.map(([how, post]): [string, Probe, string, string, typeof post] => [`${title}, ${how}`, probe, named, cls, post])))(
      '%s -> refused, nothing sent',
      async (_title, probe, named, cls, post) => {
        const { resolveResult, confirmationToken } = issued(probe);
        const renamed = edited(post(resolveResult), (r) => {
          r.operation.operation = named;
          r.operation.operationClass = cls;
          r.operation.service = getOperationMeta(named as never)!.service;
          // Aim it somewhere: the new operation brings the target it needs.
          r.operation.target = r.operation.target ?? { intentId: 'int-B' };
        });

        const result = await dispatch(renamed, { confirmationToken });

        expectRefusedAsNotConfirmed(result, ['operation']);
      }
    );
  });

  describe('the posted result and the signed body disagree in several parts', () => {
    // Issue #237 Phase 2: edited after signing, the verdict refuses it, naming the parts it binds (not the path); signed after
    // the edit (a fresh resolve of it) beside the old token, the token's body comparison refuses it, naming the path too.
    test.each([
      ['edited after its verdict was signed', (r: IntentResolutionResult) => r, 'differs in: requestBody, target'],
      ['with a verdict signed for the edited request', (r: IntentResolutionResult) => signed(r), 'differs in: path, requestBody, target'],
    ])('the refusal names every part that differs, and only the parts, never a value (%s)', async (_how, sign, differs) => {
      const { resolveResult, confirmationToken } = issued({
        operation: 'replaceIntent',
        target: { intentId: 'int-A' },
        body: { name: 'one' },
      });
      const changed = sign(
        edited(resolveResult, (r) => {
          r.operation.target = { intentId: TARGET_CANARY };
          r.requestBody = { name: BODY_CANARY };
        })
      );

      const result = await dispatch(changed, { confirmationToken });

      // The target is part of the path, so the path differs with it.
      expect(result).toMatchObject({ status: 'rejected', error: { code: 'CONFIRMATION_MISMATCH' } });
      expect(result.error?.message).toContain(differs);
      expect(result.error?.message).not.toContain('operation');
      expect(result.error?.message).not.toContain('method');
      const everything = JSON.stringify([result, ...Object.values(mockLogger).map((fn) => fn.mock.calls)]);
      for (const secret of [BODY_CANARY, TARGET_CANARY, 'int-A', confirmationToken, SECRET]) {
        expect(everything).not.toContain(secret);
      }
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('the request that is about to be sent is checked against the signed body once more', () => {
    test('a dispatcher result with another path is not sent', async () => {
      const { resolveResult, confirmationToken } = issued({ operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} });
      dispatchOperationMock.mockImplementationOnce(async (...args) => {
        const outcome = await realDispatchOperation(...args);
        return { ...outcome, request: { ...outcome.request!, path: '/intentManagement/v5/intent/int-B' } };
      });

      const result = await dispatch(resolveResult, { confirmationToken });

      expect(result).toMatchObject({ status: 'rejected', error: { code: 'CONFIRMATION_MISMATCH' } });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('a dispatcher result with a body the signed body does not carry is not sent', async () => {
      const { resolveResult, confirmationToken } = issued({ operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} });
      dispatchOperationMock.mockImplementationOnce(async (...args) => {
        const outcome = await realDispatchOperation(...args);
        return { ...outcome, request: { ...outcome.request!, body: { sneaked: true } } };
      });

      const result = await dispatch(resolveResult, { confirmationToken });

      expect(result).toMatchObject({ status: 'rejected', error: { code: 'CONFIRMATION_MISMATCH' } });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('the dispatcher is given the signed operation, target and body, not the posted ones', async () => {
      const { resolveResult, confirmationToken } = issued({ operation: 'authorSpecDraft', target: { draftId: 'draft-A' }, body: { description: 'kept' } });
      // Posted in the ways the signature does not see: a null member and a differently ordered target.
      const posted = edited(resolveResult, (r) => {
        r.requestBody = { description: 'kept', name: null };
        r.operation.target = { draftId: 'draft-A' };
      });

      await dispatch(posted, { confirmationToken });

      expect(dispatchOperationMock).toHaveBeenCalledTimes(1);
      const [classification, params] = dispatchOperationMock.mock.calls[0];
      expect(classification.operation).toBe('authorSpecDraft');
      expect(params.target).toStrictEqual({ draftId: 'draft-A' });
      expect(params.body).toStrictEqual({ description: 'kept' });
    });
  });
});

// ── Parts the signature does not see, and what is sent for them ──────────────

describe('what the signature does not see is not taken from the posted result', () => {
  test('a null member in the posted requestBody (JSON merge patch: delete this field) is not sent', async () => {
    const { resolveResult, confirmationToken } = issued({ operation: 'authorSpecDraft', target: { draftId: 'draft-A' }, body: { description: 'kept' } });
    const withNull = edited(resolveResult, (r) => {
      r.requestBody = { description: 'kept', name: null };
    });

    const result = await dispatch(withNull, { confirmationToken });

    expect(result.status).toBe('dispatched');
    const write = sent().at(-1)!;
    expect(write.method).toBe('PATCH');
    expect(write.body).toEqual({ description: 'kept' });
    expect(result.request?.body).toEqual({ description: 'kept' });
  });

  test('a null member in the posted confirmation body is not sent either (the signature drops it too)', async () => {
    const { resolveResult, confirmationToken } = issued({ operation: 'authorSpecDraft', target: { draftId: 'draft-A' }, body: { description: 'kept' } });
    const withNull = edited(resolveResult, (r) => {
      confirmationBodyOf(r).requestBody = { description: 'kept', name: null };
      r.requestBody = { description: 'kept' };
    });

    const result = await dispatch(withNull, { confirmationToken });

    expect(result.status).toBe('dispatched');
    expect(sent().at(-1)!.body).toEqual({ description: 'kept' });
  });

  test('a body signed with a null member (the in-process object the gate signed) is sent without it', async () => {
    const operation = { service: 'id-ms', operation: 'authorSpecDraft', operationClass: 'conditional', inScope: true, confidence: 1, target: { draftId: 'draft-A' } };
    const signedWithNull = buildConfirmationBody(operation as never, { description: 'kept', name: null });
    const token = signConfirmation(signedWithNull, SECRET);
    const resolveResult = signed(
      overTheWire({
        resolved: true,
        operation,
        dispatch: { ready: true, confirmationToken: token, confirmationBody: signedWithNull },
        requestBody: { description: 'kept', name: null },
      }) as unknown as IntentResolutionResult
    );

    const result = await dispatch(resolveResult, { confirmationToken: token });

    expect(result.status).toBe('dispatched');
    expect(sent().at(-1)!.body).toEqual({ description: 'kept' });
  });

  test('the same target and requestBody posted in another key order are accepted and the signed ones are sent', async () => {
    const { resolveResult, confirmationToken } = issued({
      operation: 'replaceIntent',
      target: { intentId: 'int-A' },
      body: { name: 'one', description: 'two', nested: { a: 1, b: 2 } },
    });
    const reordered = edited(resolveResult, (r) => {
      r.requestBody = { nested: { b: 2, a: 1 }, description: 'two', name: 'one' };
    });

    const result = await dispatch(reordered, { confirmationToken });

    expect(result.status).toBe('dispatched');
    expect(sent().at(-1)!.body).toEqual({ name: 'one', description: 'two', nested: { a: 1, b: 2 } });
    // The text that goes out is the signed text, in the signed order.
    expect(fetchMock.mock.calls.at(-1)![1]!.body).toBe(JSON.stringify({ name: 'one', description: 'two', nested: { a: 1, b: 2 } }));
  });

  test('which service receives the request comes from the catalogue entry of the signed operation, not the posted service', async () => {
    const created = issued({ operation: 'createIntent', body: { name: 'one' } });
    const flipped = edited(created.resolveResult, (r) => {
      r.operation.service = 'id-ms';
    });

    const result = await dispatch(flipped, { confirmationToken: created.confirmationToken });

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([{ method: 'POST', url: `${IC}/intent`, headers: IC_HEADERS, body: { name: 'one' } }]);
  });

  test('an ID-MS operation posted as an IC-MS one is still sent to ID-MS with the ID-MS token', async () => {
    const created = issued({ operation: 'createSpecification', body: { name: 'one' } });
    const flipped = edited(created.resolveResult, (r) => {
      r.operation.service = 'ic-ms';
    });

    const result = await dispatch(flipped, { confirmationToken: created.confirmationToken });

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([{ method: 'POST', url: `${ID}/intentSpecification`, headers: ID_HEADERS, body: { name: 'one' } }]);
  });

  test('the posted service does not choose the service for a read or a dry-run either', async () => {
    const read = signed({
      resolved: true,
      operation: { service: 'id-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 1, target: { intentId: 'int-A' } },
      dispatch: { ready: true },
    } as unknown as IntentResolutionResult);

    const result = await dispatch(read);
    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([{ method: 'GET', url: `${IC}/intent/int-A`, headers: IC_HEADERS }]);

    const dry = await dispatch(read, { dryRun: true });
    expect(dry.request?.headers.Authorization).toBeUndefined();
  });
});

// ── The audit row names the service that was contacted ───────────────────────

describe('the dispatch audit row records the catalogue service, not the posted one', () => {
  const auditedRow = () => auditMock.mock.calls.at(-1)![0];

  test.each([
    ['an IC-MS operation posted as an ID-MS one', { operation: 'createIntent', body: { name: 'one' } }, 'id-ms', 'ic-ms'],
    ['an ID-MS operation posted as an IC-MS one', { operation: 'createSpecification', body: { name: 'one' } }, 'ic-ms', 'id-ms'],
  ] as Array<[string, Probe, string, string]>)('%s: dispatched, target_service is the catalogue service', async (_title, probe, posted, catalogue) => {
    const { resolveResult, confirmationToken } = issued(probe);
    const flipped = edited(resolveResult, (r) => {
      r.operation.service = posted;
    });

    const result = await dispatch(flipped, { confirmationToken });

    expect(result.status).toBe('dispatched');
    expect(auditedRow()).toMatchObject({ target_service: catalogue, outcome: 'dispatched', operation: probe.operation });
  });

  test('a refused dispatch records the catalogue service of the posted operation and only the content-free error', async () => {
    const { resolveResult, confirmationToken } = issued({ operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} });
    const aimed = edited(resolveResult, (r) => {
      r.operation.service = 'id-ms';
      r.operation.target = { intentId: TARGET_CANARY };
    });

    await dispatch(aimed, { confirmationToken });

    const row = auditedRow();
    expect(row).toMatchObject({ target_service: 'ic-ms', outcome: 'rejected', operation: 'deleteIntent', error_detail: { code: 'CONFIRMATION_MISMATCH' } });
    // Issue #237 Phase 1: every row now names the target the caller POSTED (target_id), a refused call included, and a
    // refused call builds no request (request_path null). That column is the one place the posted id may appear: the
    // rest of the row, the error text included, stays free of it, and no token reaches the row.
    expect(row).toMatchObject({ target_id: TARGET_CANARY, request_path: null, override_accepted: false });
    const restOfRow: Record<string, unknown> = { ...(row as unknown as Record<string, unknown>) };
    delete restOfRow.target_id;
    expect(JSON.stringify(restOfRow)).not.toContain(TARGET_CANARY);
    expect(JSON.stringify(row)).not.toContain(confirmationToken);
  });

  test.each(HONEST.map((h): [string, Honest] => [h.title, h]))('%s: the audited service is the catalogue service', async (_title, h) => {
    const { resolveResult, confirmationToken } = issued(h);

    await dispatch(resolveResult, { confirmationToken });

    expect(auditedRow().target_service).toBe(getOperationMeta(h.operation as never)!.service);
  });

  test('a result with no operation records no service', async () => {
    await dispatch({ resolved: false } as unknown as IntentResolutionResult);

    expect(auditedRow()).toMatchObject({ target_service: null, outcome: 'error' });
  });
});

// ── Unchanged: the signature check, dry-run, override and reads ──────────────

describe('controls: behaviour that must not change', () => {
  const probe: Probe = { operation: 'replaceIntent', target: { intentId: 'int-A' }, body: { name: 'one' } };

  test('a token that was not issued for the confirmation body is INVALID_TOKEN', async () => {
    const { resolveResult } = issued(probe);

    const result = await dispatch(resolveResult, { confirmationToken: 'a-token-nobody-signed' });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test.each([
    ['path', (b: Record<string, unknown>) => { b.path = '/intentManagement/v5/intent/int-B'; }],
    ['requestBody', (b: Record<string, unknown>) => { b.requestBody = { name: 'two' }; }],
    ['target', (b: Record<string, unknown>) => { b.target = { intentId: 'int-B' }; }],
    ['method', (b: Record<string, unknown>) => { b.method = 'DELETE'; }],
  ])('a confirmation body whose %s was changed after signing is INVALID_TOKEN', async (_part, change) => {
    const { resolveResult, confirmationToken } = issued(probe);
    const tampered = edited(resolveResult, (r) => change(confirmationBodyOf(r)));

    const result = await dispatch(tampered, { confirmationToken });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a confirmation body posted with its keys in another order is still INVALID_TOKEN (the signed text is unchanged)', async () => {
    const { resolveResult, confirmationToken, confirmationBody } = issued(probe);
    const reversed = edited(resolveResult, (r) => {
      r.dispatch.confirmationBody = Object.fromEntries(Object.entries(confirmationBody).reverse());
    });

    const result = await dispatch(reversed, { confirmationToken });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('the whole request moved to B with the token left for A is INVALID_TOKEN', async () => {
    const { resolveResult, confirmationToken } = issued({ operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} });
    // With B's own verdict (a resolve of B), so the token is what refuses it (issue #237 Phase 2: edited after signing, the
    // verdict would refuse it first).
    const moved = signed(
      edited(resolveResult, (r) => {
        r.operation.target = { intentId: 'int-B' };
        r.dispatch.confirmationBody = buildConfirmationBody(r.operation as never, r.requestBody);
      })
    );

    const result = await dispatch(moved, { confirmationToken });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a token bootstrapped for target A does not dispatch target B', async () => {
    const { resolveResult } = issued({ operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} });
    const notReady = signed(
      edited(resolveResult, (r) => {
        r.dispatch = { ready: false };
      }),
      OVERRIDABLE
    );
    const preview = await dispatch(notReady, { override: true });
    // With B's own overridable verdict, so the token is what refuses it (issue #237 Phase 2: edited after signing, the
    // verdict would refuse the override first).
    const aimed = signed(
      edited(notReady, (r) => {
        r.operation.target = { intentId: 'int-B' };
      }),
      OVERRIDABLE
    );

    const result = await dispatch(aimed, { override: true, confirmationToken: preview.confirmationToken });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'INVALID_TOKEN' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('dry-run previews the posted request, verifies no token and sends nothing', async () => {
    const { resolveResult } = issued({ operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} });
    const aimed = edited(resolveResult, (r) => {
      r.operation.target = { intentId: 'int-B' };
    });

    const result = await dispatch(aimed, { dryRun: true, confirmationToken: 'not-checked-in-a-dry-run' });

    expect(result).toMatchObject({ status: 'dry_run', request: { method: 'DELETE', path: '/intentManagement/v5/intent/int-B' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a read is the GET of the posted operation: no confirmation body is signed, nothing to bind', async () => {
    const read = signed({
      resolved: true,
      operation: { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 1, target: { intentId: 'int-A' } },
      dispatch: { ready: true },
    } as unknown as IntentResolutionResult);

    const result = await dispatch(read);

    expect(result).toMatchObject({ status: 'dispatched', operation: 'getIntent', operationClass: 'read' });
    expect(sent()).toEqual([{ method: 'GET', url: `${IC}/intent/int-A`, headers: IC_HEADERS }]);
  });

  test('a read that also carries a confirmation body and an unchecked token is still only the GET', async () => {
    const created = issued({ operation: 'deleteIntent', target: { intentId: 'int-A' }, body: {} });
    // Signed as the read it now is (issue #237 Phase 2): the subject is the leftover body and token, not an edit.
    const read = signed(
      edited(created.resolveResult, (r) => {
        r.operation = { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 1, target: { intentId: 'int-C' } };
      })
    );

    const result = await dispatch(read, { confirmationToken: 'ignored-for-a-read' });

    expect(result.status).toBe('dispatched');
    expect(sent()).toEqual([{ method: 'GET', url: `${IC}/intent/int-C`, headers: IC_HEADERS }]);
  });

  test('without a token a write is still needs_confirmation and sends nothing', async () => {
    const { resolveResult } = issued(probe);

    const result = await dispatch(resolveResult);

    expect(result.status).toBe('needs_confirmation');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
