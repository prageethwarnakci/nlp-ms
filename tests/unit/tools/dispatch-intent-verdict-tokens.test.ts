/**
 * DISPATCH VERDICT AND SINGLE-USE TOKENS (GitHub issue #237 Phase 2).
 *
 * OpenSpec: change sign-dispatch-verdict-and-single-use-tokens, specs `dispatch-confirmation-gate` and
 * `dispatch-override-audit`.
 *
 * This file protects one invariant: dispatchIntent sends a request only for a result that resolveIntent itself
 * produced and signed (its `dispatch.verdict`), only for a hold that may be overridden, and only once per
 * confirmation token, within the token's lifetime.
 *
 * Section 1 reproduces the four gaps the issue reported, through the real resolveIntent and dispatchIntent handlers
 * (helpers/reasoning-summary-harness.ts for resolve, helpers/dispatch-intent-harness.ts for dispatch, `fetch` stubbed):
 * a forged `dispatch.ready: true`, edited warnings, a replayed token and a token that never expired. Each test asserts
 * the refusal; on `main` before this change every one of them sent the request.
 *
 * IF A TEST IN THIS FILE STARTS FAILING, do not just edit the assertion: a posted result that resolveIntent did not
 * sign, or a token that was already used or is too old, may be reaching IC-MS again.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { createHmac } from 'crypto';
import { z } from 'zod';
import { auditDispatch } from '../../../src/db/audit-repository.js';
import {
  OFFERS_OVERRIDE,
  RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA,
  dispatchHoldsOf,
  type IntentResolutionResult,
  type ResolutionError,
} from '../../../src/tools/intent-resolution.js';
import { DISPATCH_INTENT_TOOL_INPUT_SCHEMA } from '../../../src/tools/dispatch-intent.js';
import { buildConfirmationBody } from '../../../src/tools/operation-dispatcher.js';
import { signConfirmation } from '../../../src/tools/confirmation-tokens.js';
import { signDispatchVerdict } from '../../../src/tools/dispatch-verdict.js';
import { aiRequestBodyWith, aiResolved, BODY_COPY_PATHS, installKb, nlpMsAnswering, resolve } from './helpers/reasoning-summary-harness.js';
import {
  DISPATCH_SECRET,
  IC_MS_URL,
  TWO_SERVICE_ENV,
  dispatchResult,
  fetchMock,
  httpResponse,
  postedResult,
  sentRequests,
  useDispatchHarness,
  withVerdict,
} from './helpers/dispatch-intent-harness.js';

useDispatchHarness(TWO_SERVICE_ENV);

const VICTIM = 'victim-123';
const TYPED_ID = 'int-777';
const MADE_UP_ID = 'int-made-up-4242';
const INTENT_PATH = `${IC_MS_URL}/intentManagement/v5/intent`;
const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

// A read text the deterministic path classifies with no id and then fails on: an AI answer naming a delete of an id the
// user never typed is held with AI_ONLY_UNCORROBORATED (see intent-resolution-ai-only-hold-operation-match.test.ts).
const AI_ONLY_TEXT = 'show me the status of the old gateway';
const DELETE_MADE_UP = {
  service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1.0, reason: 'defined',
  target: { intentId: MADE_UP_ID },
};

/** The payload of a verdict, decoded (a test reads what resolveIntent signed; dispatchIntent never trusts it unverified). */
function verdictPayload(result: IntentResolutionResult): Record<string, unknown> {
  return JSON.parse(Buffer.from(result.dispatch!.verdict!.split('.')[1], 'base64url').toString('utf8'));
}

/** The audit row the last dispatchIntent call wrote. */
function lastAuditRow(): Record<string, unknown> {
  const calls = vi.mocked(auditDispatch).mock.calls;
  return calls[calls.length - 1][0] as unknown as Record<string, unknown>;
}

/** A copy of `result` with its operation target replaced: an edit after resolveIntent signed it. */
function retargeted(result: IntentResolutionResult, target: Record<string, unknown>): IntentResolutionResult {
  return { ...result, operation: { ...result.operation!, target } } as IntentResolutionResult;
}

/** An honest, dispatch-ready delete: both paths resolve `delete intent int-777`, so resolveIntent signs a token. */
async function honestDelete(): Promise<IntentResolutionResult> {
  const operation = { ...DELETE_MADE_UP, target: { intentId: TYPED_ID } };
  const body = await resolve(`delete intent ${TYPED_ID}`, nlpMsAnswering(aiResolved({ operation })));
  expect(body.dispatch).toMatchObject({ ready: true, confirmationToken: expect.any(String) });
  return body;
}

/** An honest read: both paths resolve `show intent int-777`, ready with no token. */
async function honestRead(): Promise<IntentResolutionResult> {
  const operation = { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined', target: { intentId: TYPED_ID } };
  const body = await resolve(`show intent ${TYPED_ID}`, nlpMsAnswering(aiResolved({ operation })));
  expect(body.dispatch).toMatchObject({ ready: true });
  expect(body.dispatch?.confirmationToken).toBeUndefined();
  return body;
}

/** An honest inferred create, with no AI provider: withheld only because the operation is inferred, which override lifts. */
async function inferredCreate(): Promise<IntentResolutionResult> {
  const body = await resolve('submit surgical slice in Sydney', null);
  expect(body.dispatch?.ready).toBe(false);
  expect(verdictPayload(body)).toMatchObject({ ready: false, withheld: ['OPERATION_INFERRED'], noOverride: [] });
  return body;
}

/**
 * An AI-only delete of an id the user never typed: held with AI_ONLY_UNCORROBORATED, and, since the deterministic classifier
 * reads a getIntent there, with the OPERATION_DIVERGENCE a contradicted operation adds (issue #378). No override lifts either.
 */
async function aiOnlyDelete(): Promise<IntentResolutionResult> {
  const held = await resolve(AI_ONLY_TEXT, nlpMsAnswering(aiResolved({ operation: DELETE_MADE_UP })));
  expect(verdictPayload(held)).toMatchObject({ ready: false, noOverride: ['AI_ONLY_UNCORROBORATED', 'OPERATION_DIVERGENCE'] });
  return held;
}

beforeEach(() => {
  installKb();
});

afterEach(() => {
  vi.useRealTimers();
});

// ═══════════════════════════════════════════════════════════════════════════
// 1. The four gaps of issue #237, reproduced
// ═══════════════════════════════════════════════════════════════════════════

describe('issue #237 Phase 2: the four reported gaps are refused', () => {
  test('a forged dispatch.ready:true with a token minted over its own body is not ready, and nothing is sent', async () => {
    const forged = postedResult('deleteIntent', { intentId: VICTIM });
    const confirmationBody = buildConfirmationBody(forged.operation!, forged.requestBody);
    const confirmationToken = signConfirmation(confirmationBody, DISPATCH_SECRET);
    forged.dispatch = { ready: true, confirmationBody, confirmationToken };

    const result = await dispatchResult(forged, { confirmationToken });

    expect(result).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('edited warnings: a held result with its warnings removed and dispatch.ready set to true is refused, with or without override', async () => {
    const held = await resolve(AI_ONLY_TEXT, nlpMsAnswering(aiResolved({ operation: DELETE_MADE_UP })));
    expect((held.warnings ?? []).map((w) => w.reason)).toContain('AI_ONLY_UNCORROBORATED');
    const edited = { ...held, warnings: [], dispatch: { ...held.dispatch, ready: true } } as IntentResolutionResult;

    const plain = await dispatchResult(edited);
    const overridden = await dispatchResult(edited, { override: true });
    // Whatever the first override call returned, its token must not open the second call.
    const confirmed = await dispatchResult(edited, { override: true, confirmationToken: overridden.confirmationToken ?? 'none' });

    expect(plain).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
    expect(overridden).toMatchObject({ status: 'rejected', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    expect(overridden.confirmationToken).toBeUndefined();
    expect(confirmed.status).not.toBe('dispatched');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a token replayed three times, with a different sessionId each time, is sent once', async () => {
    const body = await honestDelete();
    const confirmationToken = body.dispatch!.confirmationToken!;

    const results = [];
    for (const sessionId of ['session-A', 'session-B', 'session-C']) {
      results.push(await dispatchResult({ ...body, sessionId } as IntentResolutionResult, { confirmationToken }));
    }

    expect(results.map((r) => [r.status, r.error?.code])).toEqual([
      ['dispatched', undefined],
      ['rejected', 'TOKEN_ALREADY_USED'],
      ['rejected', 'TOKEN_ALREADY_USED'],
    ]);
    expect(sentRequests()).toEqual([
      { method: 'GET', url: `${INTENT_PATH}/${TYPED_ID}` },
      { method: 'DELETE', url: `${INTENT_PATH}/${TYPED_ID}` },
    ]);
  });

  test('a result and token older than the 15-minute lifetime are refused, and nothing is sent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-04T10:00:00.000Z'));
    const body = await honestDelete();

    vi.setSystemTime(new Date(Date.parse('2026-12-04T10:00:00.000Z') + FIFTEEN_MINUTES_MS));
    const result = await dispatchResult(body, { confirmationToken: body.dispatch!.confirmationToken });

    expect(result.status).not.toBe('dispatched');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a token older than its lifetime is refused even beside a fresh verdict for the same request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-12-04T10:00:00.000Z');
    vi.setSystemTime(new Date(start));
    const first = await honestDelete();

    // Fourteen minutes later the same text is resolved again: a fresh verdict over the same request.
    vi.setSystemTime(new Date(start + 14 * 60 * 1000));
    const second = await honestDelete();

    // Fifteen minutes after the first token: the second verdict is valid, the first token is not.
    vi.setSystemTime(new Date(start + FIFTEEN_MINUTES_MS));
    const result = await dispatchResult(second, { confirmationToken: first.dispatch!.confirmationToken });

    expect(result).toMatchObject({ status: 'rejected', error: { code: 'TOKEN_EXPIRED' } });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 2. Honest flows, end to end: each one still works, and its token works once
// ═══════════════════════════════════════════════════════════════════════════

describe('honest flows: resolve, confirm, dispatch, and the same token refused the second time', () => {
  test('a ready write: the preview without a token, the confirmed dispatch, then the token refused', async () => {
    const body = await honestDelete();
    const confirmationToken = body.dispatch!.confirmationToken!;

    const preview = await dispatchResult(body);
    expect(preview).toMatchObject({ status: 'needs_confirmation', operation: 'deleteIntent' });
    // Its token is the one resolveIntent issued: no second token is minted for a result that posts its confirmation body.
    expect(preview.confirmationToken).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();

    expect((await dispatchResult(body, { confirmationToken })).status).toBe('dispatched');
    expect(await dispatchResult(body, { confirmationToken })).toMatchObject({ status: 'rejected', error: { code: 'TOKEN_ALREADY_USED' } });
    expect(sentRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });

  test('an inferred create: override gives a bootstrap token, which dispatches once', async () => {
    const body = await inferredCreate();

    const preview = await dispatchResult(body, { override: true });
    expect(preview).toMatchObject({ status: 'needs_confirmation', operation: 'createIntent', confirmationToken: expect.stringMatching(/^v3\./) });
    expect(fetchMock).not.toHaveBeenCalled();

    const confirmationToken = preview.confirmationToken!;
    expect((await dispatchResult(body, { override: true, confirmationToken })).status).toBe('dispatched');
    expect(await dispatchResult(body, { override: true, confirmationToken })).toMatchObject({
      status: 'rejected',
      error: { code: 'TOKEN_ALREADY_USED' },
    });
    expect(sentRequests().filter((r) => r.method === 'POST')).toHaveLength(1);
    expect(lastAuditRow()).toMatchObject({ outcome: 'rejected', override_accepted: true });
  });

  test('a read dispatches without a token, as often as it is asked', async () => {
    const body = await honestRead();

    expect((await dispatchResult(body)).status).toBe('dispatched');
    expect((await dispatchResult(body)).status).toBe('dispatched');
    expect(sentRequests()).toEqual([
      { method: 'GET', url: `${INTENT_PATH}/${TYPED_ID}` },
      { method: 'GET', url: `${INTENT_PATH}/${TYPED_ID}` },
    ]);
  });

  test('a verified ready write posted without its confirmation body gets a bootstrap token, which dispatches once', async () => {
    const body = await honestDelete();
    const dispatch = { ...body.dispatch! };
    delete dispatch.confirmationBody;
    delete dispatch.confirmationToken;
    const posted = { ...body, dispatch } as IntentResolutionResult;

    const preview = await dispatchResult(posted);
    expect(preview).toMatchObject({ status: 'needs_confirmation', confirmationToken: expect.stringMatching(/^v3\./) });
    expect(preview.confirmationToken).not.toBe(body.dispatch!.confirmationToken);

    const confirmationToken = preview.confirmationToken!;
    expect((await dispatchResult(posted, { confirmationToken })).status).toBe('dispatched');
    expect((await dispatchResult(posted, { confirmationToken })).error?.code).toBe('TOKEN_ALREADY_USED');
    expect(sentRequests().filter((r) => r.method === 'DELETE')).toEqual([{ method: 'DELETE', url: `${INTENT_PATH}/${TYPED_ID}` }]);
  });

  test('the verdict survives the MCP schemas: resolveIntent\'s output and dispatchIntent\'s input both keep it', async () => {
    const body = await honestDelete();
    expect(z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA).parse(body).dispatch?.verdict).toBe(body.dispatch!.verdict);
    expect(z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA).parse({ resolveResult: body }).resolveResult.dispatch?.verdict).toBe(body.dispatch!.verdict);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 3. Each refusal: its controlled error, nothing sent, and its audit row
// ═══════════════════════════════════════════════════════════════════════════

describe('each refusal is a controlled error, sends nothing and leaves its audit row', () => {
  const NOT_READY = { status: 'error', code: 'DISPATCH_NOT_READY' } as const;
  const NO_OVERRIDE = { status: 'rejected', code: 'OVERRIDE_NOT_ALLOWED' } as const;

  type Case = {
    label: string;
    make: () => Promise<{ posted: IntentResolutionResult; extra?: { confirmationToken?: string; override?: boolean; dryRun?: boolean } }>;
    expected: { status: string; code: string; reason?: string; message?: RegExp };
  };

  const CASES: Case[] = [
    {
      label: 'a posted ready:true with no verdict',
      make: async () => ({ posted: postedResult('deleteIntent', { intentId: VICTIM }) }),
      expected: { ...NOT_READY, reason: 'VERDICT_MISSING' },
    },
    {
      label: 'a tampered verdict',
      make: async () => {
        const body = await honestDelete();
        const verdict = body.dispatch!.verdict!;
        const tampered = verdict.slice(0, -1) + (verdict.endsWith('0') ? '1' : '0');
        return { posted: { ...body, dispatch: { ...body.dispatch!, verdict: tampered } }, extra: { confirmationToken: body.dispatch!.confirmationToken } };
      },
      expected: { ...NOT_READY, reason: 'VERDICT_INVALID' },
    },
    {
      label: 'a verdict older than its lifetime',
      make: async () => {
        const body = await honestDelete();
        const old = signDispatchVerdict(body, { ready: true, withheld: [], noOverride: [] }, DISPATCH_SECRET, Date.now() - FIFTEEN_MINUTES_MS - 1);
        return { posted: { ...body, dispatch: { ...body.dispatch!, verdict: old } }, extra: { confirmationToken: body.dispatch!.confirmationToken } };
      },
      expected: { ...NOT_READY, reason: 'VERDICT_EXPIRED' },
    },
    {
      label: 'a verified verdict that withholds dispatch, without override',
      make: async () => ({ posted: await aiOnlyDelete() }),
      expected: { ...NOT_READY, reason: 'HOLDS', message: /AI_ONLY_UNCORROBORATED/ },
    },
    {
      label: 'a verified verdict for another target',
      make: async () => {
        const body = await honestDelete();
        return { posted: retargeted(body, { intentId: VICTIM }), extra: { confirmationToken: body.dispatch!.confirmationToken } };
      },
      expected: { status: 'rejected', code: 'CONFIRMATION_MISMATCH', message: /differs in: target/ },
    },
    {
      label: 'override with no verdict',
      make: async () => ({ posted: postedResult('deleteIntent', { intentId: VICTIM }, { ready: false }), extra: { override: true } }),
      expected: { ...NO_OVERRIDE, reason: 'VERDICT_MISSING' },
    },
    {
      label: 'override for a hold that refuses one',
      make: async () => ({ posted: await aiOnlyDelete(), extra: { override: true } }),
      expected: { ...NO_OVERRIDE, reason: 'HOLD_NOT_OVERRIDABLE', message: /AI_ONLY_UNCORROBORATED/ },
    },
    {
      label: 'override on a dry run, for a hold that refuses one',
      make: async () => ({ posted: await aiOnlyDelete(), extra: { override: true, dryRun: true } }),
      expected: { ...NO_OVERRIDE, reason: 'HOLD_NOT_OVERRIDABLE' },
    },
    {
      label: 'override for a verdict signed over another request body',
      make: async () => {
        const body = await inferredCreate();
        return { posted: { ...body, requestBody: { ...(body.requestBody as object), name: 'edited' } } as IntentResolutionResult, extra: { override: true } };
      },
      expected: { ...NO_OVERRIDE, reason: 'VERDICT_MISMATCH', message: /requestBody/ },
    },
    {
      label: 'a token in the format issued before this change',
      make: async () => {
        const body = await honestDelete();
        const oldToken = createHmac('sha256', DISPATCH_SECRET).update(JSON.stringify(body.dispatch!.confirmationBody)).digest('hex');
        return { posted: body, extra: { confirmationToken: oldToken } };
      },
      expected: { status: 'rejected', code: 'INVALID_TOKEN', message: /[Rr]esolve the intent again/ },
    },
  ];

  test.each(CASES)('$label', async ({ make, expected }) => {
    const { posted, extra } = await make();
    vi.mocked(auditDispatch).mockClear();

    const result = await dispatchResult(posted, extra);

    expect(result).toMatchObject({ status: expected.status, error: { code: expected.code } });
    if (expected.reason) expect(result.reason).toBe(expected.reason);
    if (expected.message) expect(result.error?.message).toMatch(expected.message);
    expect(result.confirmationToken).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(vi.mocked(auditDispatch)).toHaveBeenCalledTimes(1);
    expect(lastAuditRow()).toMatchObject({
      outcome: expected.status,
      error_detail: { code: expected.code },
      override_accepted: false,
      request_path: null,
    });
  });

  test('a token used once is refused, with its own audit row; the accepted override of the first call is not repeated', async () => {
    const body = await honestDelete();
    const confirmationToken = body.dispatch!.confirmationToken!;
    await dispatchResult(body, { confirmationToken });
    fetchMock.mockClear();

    const replay = await dispatchResult(body, { confirmationToken });

    expect(replay).toMatchObject({ status: 'rejected', error: { code: 'TOKEN_ALREADY_USED', message: expect.stringMatching(/already been used/) } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastAuditRow()).toMatchObject({ outcome: 'rejected', error_detail: { code: 'TOKEN_ALREADY_USED' }, override_accepted: false });
  });

  test('an expired token is refused with its own audit row', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.parse('2026-12-04T10:00:00.000Z');
    vi.setSystemTime(new Date(start));
    const first = await honestDelete();
    vi.setSystemTime(new Date(start + 14 * 60 * 1000));
    const second = await honestDelete();
    vi.setSystemTime(new Date(start + FIFTEEN_MINUTES_MS));

    await dispatchResult(second, { confirmationToken: first.dispatch!.confirmationToken });

    expect(lastAuditRow()).toMatchObject({ outcome: 'rejected', error_detail: { code: 'TOKEN_EXPIRED' }, override_accepted: false });
  });
});

/**
 * Issue #377: the HOLD_NOT_OVERRIDABLE message closes with the re-send instruction of each hold that refuses the override, the
 * same instruction that hold's warning closes with in the resolve result. VERIFICATION_CONTRADICTED and REQUEST_BODY_INCONSISTENT
 * (issue #388) ask for the specification and service type; every other hold keeps the operation-and-id instruction. When several holds refuse, each instruction is
 * named once, in the order of the signed holds. The literals are pinned here on purpose: importing them from src/ would let the
 * text drift without a failing test.
 */
describe('HOLD_NOT_OVERRIDABLE closes with the re-send instruction of each refusing hold (issue #377)', () => {
  const RESEND_OPERATION = 'Re-send the request with an explicit operation and, for an existing resource, its id.';
  const RESEND_SPECIFICATION = 'Re-send the request naming the specification and service type you want.';

  type Row = { label: string; withheld?: string[]; noOverride: string[]; instructions: string[] };
  const ROWS: Row[] = [
    { label: 'a contradicted specification or service type', noOverride: ['VERIFICATION_CONTRADICTED'], instructions: [RESEND_SPECIFICATION] },
    { label: 'a request body that does not carry its own result\'s identity (issue #388)', noOverride: ['REQUEST_BODY_INCONSISTENT'], instructions: [RESEND_SPECIFICATION] },
    {
      label: 'a contradicted operation beside an inconsistent request body (issues #378, #388): both instructions',
      noOverride: ['OPERATION_DIVERGENCE', 'REQUEST_BODY_INCONSISTENT'],
      instructions: [RESEND_OPERATION, RESEND_SPECIFICATION],
    },
    {
      label: 'an inconsistent request body beside a contradicted specification: the shared instruction once',
      noOverride: ['REQUEST_BODY_INCONSISTENT', 'VERIFICATION_CONTRADICTED'],
      instructions: [RESEND_SPECIFICATION],
    },
    { label: 'an AI-only result', noOverride: ['AI_ONLY_UNCORROBORATED'], instructions: [RESEND_OPERATION] },
    { label: 'an unmarked operation divergence', noOverride: ['OPERATION_DIVERGENCE'], instructions: [RESEND_OPERATION] },
    { label: 'a structural hold', noOverride: ['TARGET_ID_REQUIRED'], instructions: [RESEND_OPERATION] },
    {
      label: 'a contradicted specification beside an AI-only result: both instructions',
      noOverride: ['AI_ONLY_UNCORROBORATED', 'VERIFICATION_CONTRADICTED'],
      instructions: [RESEND_OPERATION, RESEND_SPECIFICATION],
    },
    {
      label: 'three holds that share the operation instruction: named once',
      noOverride: ['AI_ONLY_UNCORROBORATED', 'OPERATION_DIVERGENCE', 'TARGET_ID_REQUIRED'],
      instructions: [RESEND_OPERATION],
    },
    {
      label: 'two holds per instruction: each named once',
      noOverride: ['AI_ONLY_UNCORROBORATED', 'OPERATION_DIVERGENCE', 'VERIFICATION_CONTRADICTED'],
      instructions: [RESEND_OPERATION, RESEND_SPECIFICATION],
    },
    {
      label: 'an overridable hold beside a contradicted specification: only the refusing hold speaks',
      withheld: ['LOCATION_DIVERGENCE', 'VERIFICATION_CONTRADICTED'],
      noOverride: ['VERIFICATION_CONTRADICTED'],
      instructions: [RESEND_SPECIFICATION],
    },
  ];

  test.each(ROWS)('$label', async ({ withheld, noOverride, instructions }) => {
    const posted = withVerdict(postedResult('deleteIntent', { intentId: VICTIM }, { ready: false }), { withheld: withheld ?? noOverride, noOverride });
    vi.mocked(auditDispatch).mockClear();

    const result = await dispatchResult(posted, { override: true });

    expect(result).toMatchObject({
      status: 'rejected',
      reason: 'HOLD_NOT_OVERRIDABLE',
      error: {
        code: 'OVERRIDE_NOT_ALLOWED',
        message: `Cannot override: dispatch is withheld for ${noOverride.join(', ')}, which an override cannot lift. ${instructions.join(' ')}`,
      },
    });
    expect(result.confirmationToken).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastAuditRow()).toMatchObject({ outcome: 'rejected', error_detail: { code: 'OVERRIDE_NOT_ALLOWED' }, override_accepted: false });
  });

  test('through the real resolveIntent: an AI-only delete the classifier contradicts is refused for both holds, OPERATION_DIVERGENCE among them, with the operation instruction once (issue #378)', async () => {
    const result = await dispatchResult(await aiOnlyDelete(), { override: true });

    expect(result).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE' });
    expect(result.error?.message).toBe(
      `Cannot override: dispatch is withheld for AI_ONLY_UNCORROBORATED, OPERATION_DIVERGENCE, which an override cannot lift. ${RESEND_OPERATION}`
    );
  });

  test('through the real resolveIntent: an AI-only create with a location whose operation the classifier contradicts is refused for OPERATION_DIVERGENCE, and for SPEC_NOT_IN_CATALOGUE as the empty knowledge base parses no catalogue (issues #378, #407)', async () => {
    const draft = { service: 'ic-ms', operation: 'submitExistingDraft', operationClass: 'conditional', inScope: true, confidence: 1, reason: 'defined', target: { draftId: 'draft-378' } };
    installKb({ emptyPasses: 99 });
    const held = await resolve('create a surgical slice in Sydney', nlpMsAnswering(aiResolved({ operation: draft })));
    expect(verdictPayload(held)).toMatchObject({
      ready: false,
      withheld: ['LOCATION_NOT_GROUNDED', 'OPERATION_DIVERGENCE', 'SPEC_NOT_IN_CATALOGUE'],
      noOverride: ['OPERATION_DIVERGENCE', 'SPEC_NOT_IN_CATALOGUE'],
    });

    const result = await dispatchResult(held, { override: true });

    expect(result).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
    // Each refusing hold closes with its own instruction, once: the operation one, then the specification one.
    expect(result.error?.message).toBe(
      `Cannot override: dispatch is withheld for OPERATION_DIVERGENCE, SPEC_NOT_IN_CATALOGUE, which an override cannot lift. ${RESEND_OPERATION} ${RESEND_SPECIFICATION}`
    );
    expect(result.confirmationToken).toBeUndefined();
  });

  test('through the real resolveIntent: an AI-only create whose body names another specification is refused for REQUEST_BODY_INCONSISTENT with the specification instruction (issue #388)', async () => {
    installKb({ emptyPasses: 99 });
    const held = await resolve('create a surgical slice in Sydney', nlpMsAnswering(aiResolved({ requestBody: aiRequestBodyWith(BODY_COPY_PATHS.specId, 'ispec-lb-001') })));
    // The empty knowledge base parses no catalogue, so the AI's specification is no catalogue row either (issue #407): both holds
    // ask for the same instruction, which the refusal gives once.
    expect(verdictPayload(held)).toMatchObject({
      ready: false,
      withheld: ['LOCATION_NOT_GROUNDED', 'REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
      noOverride: ['REQUEST_BODY_INCONSISTENT', 'SPEC_NOT_IN_CATALOGUE'],
    });

    const result = await dispatchResult(held, { override: true });

    expect(result.error?.message).toBe(
      `Cannot override: dispatch is withheld for REQUEST_BODY_INCONSISTENT, SPEC_NOT_IN_CATALOGUE, which an override cannot lift. ${RESEND_SPECIFICATION}`
    );
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 4. When a token is spent, and when it is not
// ═══════════════════════════════════════════════════════════════════════════

describe('a token is spent only by a real dispatch it confirmed', () => {
  test('a dry run with the token spends nothing: the real call after it dispatches', async () => {
    const body = await honestDelete();
    const confirmationToken = body.dispatch!.confirmationToken!;

    expect((await dispatchResult(body, { confirmationToken, dryRun: true })).status).toBe('dry_run');
    expect((await dispatchResult(body, { confirmationToken })).status).toBe('dispatched');
    expect(sentRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });

  test('a dry run without override needs no verdict, as before', async () => {
    const result = await dispatchResult(postedResult('deleteIntent', { intentId: VICTIM }), { dryRun: true });
    expect(result.status).toBe('dry_run');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('a request refused as a mismatch spends nothing: the honest request with the same token dispatches', async () => {
    const body = await honestDelete();
    const confirmationToken = body.dispatch!.confirmationToken!;
    const edited = { ...body, requestBody: { forged: true } } as IntentResolutionResult;

    expect((await dispatchResult(edited, { confirmationToken })).error?.code).toBe('CONFIRMATION_MISMATCH');
    expect((await dispatchResult(body, { confirmationToken })).status).toBe('dispatched');
  });

  test('a downstream failure leaves the token spent: the retry needs a new resolve', async () => {
    fetchMock.mockImplementation(async (_url, init) => (init?.method === 'GET' ? httpResponse(200, 'W/"v1"') : httpResponse(500)));
    const body = await honestDelete();
    const confirmationToken = body.dispatch!.confirmationToken!;

    const first = await dispatchResult(body, { confirmationToken });
    const retry = await dispatchResult(body, { confirmationToken });

    expect(first.status).not.toBe('dispatched');
    expect(retry).toMatchObject({ status: 'rejected', error: { code: 'TOKEN_ALREADY_USED' } });
    expect(sentRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });

  // Cross-agent review CR-001: the token was single-use but the verdict was not, so a caller could strip the confirmation
  // body and token, get a fresh bootstrap token for the same verdict, and dispatch again until the verdict expired. A real
  // write now spends the verdict's nonce with the token's, and a bootstrap is refused for a spent verdict.
  test('CR-001: stripping the token after a dispatch gets no bootstrap token for the spent verdict, and nothing more is sent', async () => {
    const body = await honestDelete();
    expect((await dispatchResult(body, { confirmationToken: body.dispatch!.confirmationToken! })).status).toBe('dispatched');
    const dispatch = { ...body.dispatch! };
    delete dispatch.confirmationBody;
    delete dispatch.confirmationToken;
    const stripped = { ...body, dispatch } as IntentResolutionResult;

    const replay = await dispatchResult(stripped);

    expect(replay).toMatchObject({ status: 'rejected', error: { code: 'VERDICT_ALREADY_USED', message: expect.stringContaining('Resolve the intent again') } });
    expect(replay.confirmationToken).toBeUndefined();
    expect(sentRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
    expect(lastAuditRow()).toMatchObject({ outcome: 'rejected', request_path: null, error_detail: { code: 'VERDICT_ALREADY_USED' } });
  });

  test('CR-001: a second override of the same verdict after its dispatch gets no token, and nothing more is sent', async () => {
    const body = await inferredCreate();
    const preview = await dispatchResult(body, { override: true });
    expect((await dispatchResult(body, { override: true, confirmationToken: preview.confirmationToken! })).status).toBe('dispatched');

    const again = await dispatchResult(body, { override: true });

    expect(again).toMatchObject({ status: 'rejected', error: { code: 'VERDICT_ALREADY_USED' } });
    expect(again.confirmationToken).toBeUndefined();
    expect(sentRequests().filter((r) => r.method === 'POST')).toHaveLength(1);
  });

  test('CR-001: two tokens taken for one verdict before it is dispatched send it once; the other is refused, and so is the resolve\'s own token', async () => {
    const body = await honestDelete();
    const dispatch = { ...body.dispatch! };
    delete dispatch.confirmationBody;
    delete dispatch.confirmationToken;
    const stripped = { ...body, dispatch } as IntentResolutionResult;
    const first = (await dispatchResult(stripped)).confirmationToken!;
    const second = (await dispatchResult(stripped)).confirmationToken!;
    expect(first).not.toBe(second);

    expect((await dispatchResult(stripped, { confirmationToken: first })).status).toBe('dispatched');
    expect(await dispatchResult(stripped, { confirmationToken: second })).toMatchObject({ status: 'rejected', error: { code: 'VERDICT_ALREADY_USED' } });
    expect(await dispatchResult(body, { confirmationToken: body.dispatch!.confirmationToken! })).toMatchObject({
      status: 'rejected',
      error: { code: 'VERDICT_ALREADY_USED' },
    });
    expect(sentRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });

  test('a spent verdict refuses only what could send again: its preview without a bootstrap token and a dry run are still answered', async () => {
    const body = await honestDelete();
    expect((await dispatchResult(body, { confirmationToken: body.dispatch!.confirmationToken! })).status).toBe('dispatched');

    expect(await dispatchResult(body)).toMatchObject({ status: 'needs_confirmation' });
    expect((await dispatchResult(body)).confirmationToken).toBeUndefined();
    expect((await dispatchResult(body, { dryRun: true })).status).toBe('dry_run');
    expect(sentRequests().filter((r) => r.method === 'DELETE')).toHaveLength(1);
  });

  test('a result signed by the harness stands in for resolveIntent: ready, it dispatches once with a token over its body', async () => {
    const posted = withVerdict(postedResult('deleteIntent', { intentId: TYPED_ID }));
    const confirmationToken = signConfirmation(buildConfirmationBody(posted.operation!, posted.requestBody), DISPATCH_SECRET);

    expect((await dispatchResult(posted, { confirmationToken })).status).toBe('dispatched');
    expect((await dispatchResult(posted, { confirmationToken })).error?.code).toBe('TOKEN_ALREADY_USED');
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// 5. The holds resolveIntent signs
// ═══════════════════════════════════════════════════════════════════════════

describe('dispatchHoldsOf: the holds a verdict carries', () => {
  const op = (overrides: Record<string, unknown> = {}) => ({
    service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1, reason: 'defined',
    target: { intentId: TYPED_ID }, ...overrides,
  });
  const result = (overrides: Record<string, unknown> = {}) =>
    ({ resolved: true, operation: op(), dispatch: { ready: false }, ...overrides }) as unknown as IntentResolutionResult;
  const warning = (reason: string, marked = false): ResolutionError =>
    ({ code: 'VALIDATION_WARNING', reason, message: 'm', httpStatus: 200, ...(marked ? { [OFFERS_OVERRIDE]: true as const } : {}) });

  test('every result resolveIntent makes ready signs no hold', async () => {
    for (const body of [await honestDelete(), await honestRead()]) {
      expect(verdictPayload(body)).toMatchObject({ ready: true, withheld: [], noOverride: [] });
    }
    expect(dispatchHoldsOf(result({ dispatch: { ready: true }, resolved: false }))).toEqual([]);
  });

  test('every condition is listed, not only the first: an inferred and unresolved result is refused', () => {
    expect(dispatchHoldsOf(result({ resolved: false, operation: op({ reason: 'inferred' }) }))).toEqual([
      { reason: 'OPERATION_INFERRED', override: true },
      { reason: 'RESULT_UNRESOLVED', override: false },
    ]);
  });

  test.each([
    ['no operation', { operation: undefined }, 'OPERATION_MISSING'],
    ['candidate operations', { operation: op({ candidates: [{ operation: 'getIntent', confidence: 0.5 }] }) }, 'OPERATION_AMBIGUOUS'],
    ['the unknown operation', { operation: op({ operation: 'unknown' }) }, 'OPERATION_UNDETERMINED'],
    ['an operation the catalogue does not hold', { operation: op({ operation: 'launchRockets' }) }, 'OPERATION_NOT_CATALOGUED'],
    ['an out-of-scope label', { operation: op({ inScope: false }) }, 'OPERATION_OUT_OF_SCOPE'],
    ['a class label the catalogue does not confirm', { operation: op({ operationClass: 'read' }) }, 'OPERATION_CLASS_MISMATCH'],
    ['no target id', { operation: op({ target: {} }) }, 'TARGET_ID_REQUIRED'],
    ['a target id that cannot fill the path', { operation: op({ target: { intentId: '..' } }) }, 'INVALID_TARGET_ID'],
    ['an unresolved result', { resolved: false }, 'RESULT_UNRESOLVED'],
    ['a result that needs refinement', { refinementNeeded: true }, 'REFINEMENT_NEEDED'],
    ['an ambiguous result', { ambiguous: true }, 'RESULT_AMBIGUOUS'],
    ['an AI-only result', { warnings: [warning('AI_ONLY_UNCORROBORATED')] }, 'AI_ONLY_UNCORROBORATED'],
    ['an operation divergence without the marker', { warnings: [warning('OPERATION_DIVERGENCE')] }, 'OPERATION_DIVERGENCE'],
    // Issue #347 (OpenSpec hold-on-contradicted-verification, design D2): a specification or service type the deterministic
    // reading contradicts. Refused even when marked: only OPERATION_DIVERGENCE reads the marker.
    ['a contradicted specification or service type', { warnings: [warning('VERIFICATION_CONTRADICTED')] }, 'VERIFICATION_CONTRADICTED'],
    ['a contradicted specification or service type, marked', { warnings: [warning('VERIFICATION_CONTRADICTED', true)] }, 'VERIFICATION_CONTRADICTED'],
    // Issue #388: a request body that does not carry its own result's identity. Refused even when marked.
    ['a request body inconsistent with its own result', { warnings: [warning('REQUEST_BODY_INCONSISTENT')] }, 'REQUEST_BODY_INCONSISTENT'],
    ['a request body inconsistent with its own result, marked', { warnings: [warning('REQUEST_BODY_INCONSISTENT', true)] }, 'REQUEST_BODY_INCONSISTENT'],
    ['nothing at all (fail closed)', {}, 'DISPATCH_WITHHELD'],
  ])('%s is a hold that refuses override', (_label, overrides, reason) => {
    const holds = dispatchHoldsOf(result(overrides));
    expect(holds).toContainEqual({ reason, override: false });
  });

  test.each([
    ['an inferred operation', { operation: op({ reason: 'inferred' }) }, 'OPERATION_INFERRED'],
    ['a marked operation divergence', { warnings: [warning('OPERATION_DIVERGENCE', true)] }, 'OPERATION_DIVERGENCE'],
    ['a location divergence', { warnings: [warning('LOCATION_DIVERGENCE')] }, 'LOCATION_DIVERGENCE'],
    ['a domain-ambiguity divergence, with the ambiguous flag it sets', { ambiguous: true, warnings: [warning('DOMAIN_AMBIGUITY_DIVERGENCE')] }, 'DOMAIN_AMBIGUITY_DIVERGENCE'],
  ])('%s is the only hold, and allows override', (_label, overrides, reason) => {
    expect(dispatchHoldsOf(result(overrides))).toEqual([{ reason, override: true }]);
  });

  test('a warning that does not gate is not a hold', () => {
    expect(dispatchHoldsOf(result({ warnings: [warning('AI_VALUE_UNCORROBORATED')] }))).toEqual([{ reason: 'DISPATCH_WITHHELD', override: false }]);
  });

  test('the advisory for a contradicted location does not gate, so it is not a hold (issue #347, design D3)', () => {
    expect(dispatchHoldsOf(result({ warnings: [warning('VERIFICATION_CONTRADICTED_ADVISORY')] }))).toEqual([{ reason: 'DISPATCH_WITHHELD', override: false }]);
    expect(dispatchHoldsOf(result({ warnings: [warning('VERIFICATION_CONTRADICTED_ADVISORY'), warning('LOCATION_DIVERGENCE')] }))).toEqual([
      { reason: 'LOCATION_DIVERGENCE', override: true },
    ]);
  });

  test('a contradicted specification beside an overridable hold refuses the override for the result', () => {
    const holds = dispatchHoldsOf(result({ warnings: [warning('LOCATION_DIVERGENCE'), warning('VERIFICATION_CONTRADICTED')] }));

    expect(holds).toEqual([
      { reason: 'LOCATION_DIVERGENCE', override: true },
      { reason: 'VERIFICATION_CONTRADICTED', override: false },
    ]);
  });

  test('the same reason twice keeps the stricter permission', () => {
    const holds = dispatchHoldsOf(result({ warnings: [warning('OPERATION_DIVERGENCE', true), warning('OPERATION_DIVERGENCE')] }));
    expect(holds).toEqual([{ reason: 'OPERATION_DIVERGENCE', override: false }]);
  });
});

