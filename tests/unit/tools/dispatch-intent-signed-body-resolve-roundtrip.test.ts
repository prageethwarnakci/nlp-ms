/**
 * Dispatch Intent Tool — a result straight from the real resolveIntent handler dispatches the request it signed.
 *
 * OpenSpec change: dispatch-bind-request-to-signed-body
 * Capability:      dispatch-confirmation-gate
 *
 * dispatch-intent-signed-body.test.ts signs with buildConfirmationBody the way the gate does. This file does not
 * sign anything itself: it runs the real handleResolveIntentTool (stubbed AI, canned knowledge base, the harness of
 * the fail-closed dispatch gate tests) and posts what it returned to the real handleDispatchIntentTool with fetch
 * stubbed. It is the evidence that an honest round trip, including the body the gate really builds, is not refused
 * by the comparison between the posted result and the signed body, and that the request sent is the signed one.
 *
 * The honest cases pass before and after the change; the edited-result cases fail before it.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { z } from 'zod';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { handleDispatchIntentTool, DISPATCH_INTENT_TOOL_INPUT_SCHEMA } from '../../../src/tools/dispatch-intent.js';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { aiResolved, installKb, nlpMsAnswering, resolve, silentLogger } from './helpers/reasoning-summary-harness.js';
import { withVerdict } from './helpers/dispatch-intent-harness.js';
import { useInMemorySpentNonceStore } from './helpers/spent-nonce-store.js';

// Spends go to a fresh in-memory store per test, never to a database the shell's POSTGRES_HOST names (#350, CR-003).
useInMemorySpentNonceStore();

const TYPED_ID = 'int-777';
const OTHER_ID = 'int-888';
const MCP_INPUT = z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA);

const fetchMock = vi.fn<(url: string, init?: { method?: string; body?: string }) => Promise<unknown>>();

function httpResponse(method?: string) {
  return {
    status: method === 'GET' ? 200 : 201,
    headers: { get: (name: string) => (name.toLowerCase() === 'etag' ? 'W/"v1"' : name.toLowerCase() === 'content-type' ? 'application/json' : null) },
    json: async () => ({ ok: true }),
    text: async () => '{"ok":true}',
  };
}

const sentRequests = () => fetchMock.mock.calls.map(([url, init]) => `${init?.method} ${url}`);

/** The parts of a posted result a caller can edit. */
interface Draft {
  operation: Record<string, unknown>;
  requestBody: Record<string, unknown>;
  dispatch: Record<string, unknown>;
}

const edited = (result: IntentResolutionResult, edit: (copy: Draft) => void): IntentResolutionResult => {
  const copy = structuredClone(result) as unknown as Draft;
  edit(copy);
  return copy as unknown as IntentResolutionResult;
};

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (_url, init) => httpResponse(init?.method));
  vi.stubGlobal('fetch', fetchMock);
  process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
  process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const throughMcpSchema = (result: IntentResolutionResult, confirmationToken: string): IntentResolutionResult =>
  MCP_INPUT.parse({ resolveResult: result, confirmationToken }).resolveResult as IntentResolutionResult;

describe('a create resolved by the real handler (the AI path, a full requestBody)', () => {
  async function resolvedCreate(): Promise<IntentResolutionResult> {
    const body = await resolve('create surgical slice in Sydney', nlpMsAnswering(aiResolved()));
    // Precondition: this is the shape under test, a ready create with a token and a signed body.
    expect(body.dispatch?.ready).toBe(true);
    expect(body.operation?.operation).toBe('createIntent');
    expect(typeof body.dispatch?.confirmationToken).toBe('string');
    expect(body.dispatch?.confirmationBody).toBeDefined();
    return body;
  }

  test.each([
    ['as returned', (r: IntentResolutionResult) => r],
    ['after the MCP input schema', (r: IntentResolutionResult) => throughMcpSchema(r, r.dispatch!.confirmationToken!)],
  ])('posted %s: dispatched, and the request is the signed one', async (_how, post) => {
    const body = await resolvedCreate();

    const outcome = await handleDispatchIntentTool(null, silentLogger, {
      resolveResult: post(body),
      confirmationToken: body.dispatch!.confirmationToken,
    });

    expect(outcome.status).toBe('dispatched');
    expect(outcome.request?.method).toBe((body.dispatch!.confirmationBody as { method: string }).method);
    expect(outcome.request?.path).toBe((body.dispatch!.confirmationBody as { path: string }).path);
    expect(outcome.request?.body).toEqual((body.dispatch!.confirmationBody as { requestBody: unknown }).requestBody);
    expect(sentRequests()).toEqual(['POST http://ic-ms:3000/intentManagement/v5/intent']);
    expect(JSON.parse(fetchMock.mock.calls[0][1]!.body!)).toEqual(body.requestBody);
  });

  test('the same result with its requestBody edited is refused and nothing is sent', async () => {
    const body = await resolvedCreate();
    const changed = edited(body, (r) => {
      r.requestBody = { ...r.requestBody, name: 'edited after confirmation' };
    });

    const outcome = await handleDispatchIntentTool(null, silentLogger, { resolveResult: changed, confirmationToken: body.dispatch!.confirmationToken });

    expect(outcome).toMatchObject({ status: 'rejected', error: { code: 'CONFIRMATION_MISMATCH' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('a delete resolved by the real handler (the deterministic path)', () => {
  async function resolvedDelete(id: string): Promise<IntentResolutionResult> {
    const body = await resolve(`delete intent ${id}`, null);
    expect(body.dispatch?.ready).toBe(true);
    expect(body.operation?.operation).toBe('deleteIntent');
    expect(body.operation?.target).toEqual({ intentId: id });
    return body;
  }

  test.each([
    ['as returned', (r: IntentResolutionResult) => r],
    ['after the MCP input schema', (r: IntentResolutionResult) => throughMcpSchema(r, r.dispatch!.confirmationToken!)],
  ])('posted %s: dispatched as the GET for the ETag and the DELETE of the typed id', async (_how, post) => {
    const body = await resolvedDelete(TYPED_ID);

    const outcome = await handleDispatchIntentTool(null, silentLogger, {
      resolveResult: post(body),
      confirmationToken: body.dispatch!.confirmationToken,
    });

    expect(outcome.status).toBe('dispatched');
    expect(sentRequests()).toEqual([
      `GET http://ic-ms:3000/intentManagement/v5/intent/${TYPED_ID}`,
      `DELETE http://ic-ms:3000/intentManagement/v5/intent/${TYPED_ID}`,
    ]);
  });

  test('the same result aimed at another id is refused, and nothing is read or deleted there', async () => {
    const body = await resolvedDelete(TYPED_ID);
    const aimed = edited(body, (r) => {
      r.operation.target = { intentId: OTHER_ID };
    });

    const outcome = await handleDispatchIntentTool(null, silentLogger, { resolveResult: aimed, confirmationToken: body.dispatch!.confirmationToken });

    expect(outcome).toMatchObject({ status: 'rejected', error: { code: 'CONFIRMATION_MISMATCH' } });
    expect(sentRequests()).toEqual([]);
  });

  test('through the override handshake on a not-ready copy, the same request is sent', async () => {
    const body = await resolvedDelete(TYPED_ID);
    // Since issue #237 Phase 2 an override is accepted only on a signed verdict whose holds it can lift: the copy carries the
    // not-ready verdict resolveIntent signs for an inferred operation (withVerdict stands in for it, with this file's secret).
    const notReady = withVerdict(
      edited(body, (r) => {
        r.dispatch = { ready: false };
      }),
      { withheld: ['OPERATION_INFERRED'] }
    );

    const preview = await handleDispatchIntentTool(null, silentLogger, { resolveResult: notReady, override: true });
    expect(preview.status).toBe('needs_confirmation');
    const outcome = await handleDispatchIntentTool(null, silentLogger, {
      resolveResult: notReady,
      override: true,
      confirmationToken: preview.confirmationToken,
    });

    expect(outcome.status).toBe('dispatched');
    expect(sentRequests()).toEqual([
      `GET http://ic-ms:3000/intentManagement/v5/intent/${TYPED_ID}`,
      `DELETE http://ic-ms:3000/intentManagement/v5/intent/${TYPED_ID}`,
    ]);
  });
});
