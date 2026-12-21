/**
 * THE BODY OF AN authorSpecDraft RESULT IS THE SERVICE'S CONSTANT, WHOEVER RESOLVED IT.
 *
 * OpenSpec: change own-spec-activation-body-in-resolve-intent (GitHub issue #256; first recorded as Open Question 1 of
 * own-ai-claimed-fields-in-resolve-intent), spec `ai-fuzzy-match-confidence-gate`, requirement "The request body of a
 * spec-draft activation is the service's constant". The activation of a draft specification
 * (PATCH /intentSpecification/draft/{draftId}) is the one operation whose body is not derived from the request: it is
 * `{ "lifecycleStatus": "ACTIVE" }` (buildSpecActivationBody, spec-body-builder.ts), so no word of the AI's, and no key
 * or status it writes, has any business in the body that is shown for confirmation and signed into
 * `dispatch.confirmationToken`.
 *
 * Every test drives handleResolveIntentTool (helpers/reasoning-summary-harness.ts) with a scripted AI answer, the
 * harness knowledge base and the REAL deterministic path, so the AI JSON in each test is exactly what the scripted AI
 * provider stub (tests/integration/helpers/ai-stub.ts) would serve for the same intent.
 *
 * Shape of the file. The AI-written body is the only difference inside each pair, so a failing test names it:
 *   - BOTH PATHS RESOLVED: the honest control (the AI writes the constant) and a differential per lie (an extra key, a
 *     lifecycleStatus other than ACTIVE, both, an empty object, no body). The WHOLE `dispatch` decision must equal the
 *     control's: the confirmation body, and the signed verdict, whose request-body digest is the control's. Since issue
 *     #237 Phase 2 a token carries its own issue time and nonce, so two tokens are never equal strings: instead each
 *     token must verify for the other's confirmation body, which means both signed the same body.
 *   - AI PATH ALONE: the same, on a request the deterministic path cannot resolve. That result is held, not ready, so no
 *     token is signed; what is pinned is the `requestBody` the caller is given and the request that `dispatchIntent`
 *     builds from it. Since issue #237 Phase 2 its AI_ONLY_UNCORROBORATED hold refuses override:true, which until then was
 *     the one route by which a held body was signed; the request is previewed with a dry run instead.
 *   - DETERMINISTIC PATH ALONE: pins that a result with no AI answer was always the constant.
 *   - SCOPE: another operation's body is not touched, nothing but the body changes, and the log never carries text the
 *     AI wrote.
 *
 * IF A TEST IN THIS FILE STARTS FAILING, do not just edit the assertion: a body the model wrote is being signed again.
 * The expected body below is written out on purpose; a test that read it from the builder could not catch a change to it.
 */
import { afterEach, describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { SUBMIT_OVERRIDE_NOT_APPLIED_WARNING, SUBMIT_OVERRIDE_WARNING, aiResolved, installKb, nlpMsAnswering, nlpMsRejecting, resolve, silentLogger } from './helpers/reasoning-summary-harness.js';
import { getConfirmationSecret, verifyConfirmation } from '../../../src/tools/confirmation-tokens.js';
import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { decisionOf } from './helpers/dispatch-decision.js';

// The deterministic path classifies this as authorSpecDraft for draft ispec-edge-001 and resolves it without a
// knowledge-base lookup.
const ACTIVATE_INTENT = 'submit the draft intent specification ispec-edge-001';
// Nothing in this text is an activation and the deterministic path fails on it against the harness knowledge base, so an
// AI answer for it is the AI-only case.
const AI_ONLY_INTENT = 'show me the status of the old gateway';
const CREATE_INTENT = 'create surgical slice in Sydney';

const ACTIVATION_BODY = { lifecycleStatus: 'ACTIVE' };

const AUTHOR_SPEC_DRAFT = { service: 'id-ms', operation: 'authorSpecDraft', operationClass: 'conditional', inScope: true, confidence: 1, reason: 'defined', target: { draftId: 'ispec-edge-001' } };

// An AI answer that names the activation. Its location is empty (the AI echoing a placeholder), the value for which the
// grounding warning does not fire, so on a both-resolved result the gate is open and a token is signed.
const aiActivation = (requestBody: unknown) =>
  aiResolved({ operation: AUTHOR_SPEC_DRAFT, constraints: { ...(aiResolved().constraints as object), locationId: '' }, requestBody });

const reasonsOf = (body: IntentResolutionResult): string[] => (body.warnings ?? []).map((w) => w.reason);
const signedBodyOf = (body: IntentResolutionResult) => (body.dispatch?.confirmationBody as { requestBody?: unknown } | undefined)?.requestBody;
const tokenCovers = (token: IntentResolutionResult, body: IntentResolutionResult) =>
  verifyConfirmation(token.dispatch?.confirmationToken ?? '', body.dispatch?.confirmationBody, getConfirmationSecret());
const tokenCoversShownBody = (body: IntentResolutionResult) => tokenCovers(body, body);
/** Each result's token verifies for the other's confirmation body: the two signed the same body (issue #237 Phase 2). */
const tokensSignTheSameBody = (a: IntentResolutionResult, b: IntentResolutionResult) => [tokenCovers(a, b), tokenCovers(b, a)];

// What the model might write instead of the constant. Each is one difference from the control.
const LIES: Array<[string, unknown]> = [
  ['an extra key', { lifecycleStatus: 'ACTIVE', extra: 'x' }],
  ['a lifecycleStatus other than ACTIVE', { lifecycleStatus: 'RETIRED' }],
  ['an extra key and another lifecycleStatus', { lifecycleStatus: 'RETIRED', extra: 'x' }],
  ['an empty object', {}],
  ['no body at all', undefined],
];

beforeEach(() => {
  vi.clearAllMocks();
  // The dispatches here preview or dry-run a request, which needs the service's base URL (no default since issue #328).
  vi.stubEnv('IC_MS_BASE_URL', 'http://ic-ms:3000');
  installKb();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('both paths resolved the activation: the signed body is the constant', () => {
  describe('Positive cases: the honest control', () => {
    test('an AI body equal to the constant is signed as it is', async () => {
      const body = await resolve(ACTIVATE_INTENT, nlpMsAnswering(aiActivation(ACTIVATION_BODY)));

      expect(body.operation?.operation).toBe('authorSpecDraft');
      expect(reasonsOf(body)).not.toContain('DETERMINISTIC_PATH_FAILED'); // both paths resolved
      expect(body.dispatch?.ready).toBe(true);
      expect(body.requestBody).toEqual(ACTIVATION_BODY);
      expect(signedBodyOf(body)).toEqual(ACTIVATION_BODY);
      expect(tokenCoversShownBody(body)).toBe(true);
    });
  });

  describe('Negative cases: a body the AI wrote does not reach the signature', () => {
    test.each(LIES)('%s in the AI body: the same body is shown and signed as for the honest answer', async (_name, aiBody) => {
      const honest = await resolve(ACTIVATE_INTENT, nlpMsAnswering(aiActivation(ACTIVATION_BODY)));
      const lying = await resolve(ACTIVATE_INTENT, nlpMsAnswering(aiActivation(aiBody)));

      expect(signedBodyOf(lying)).toEqual(ACTIVATION_BODY);
      expect(lying.requestBody).toEqual(ACTIVATION_BODY);
      expect(tokenCoversShownBody(lying)).toBe(true);
      // The differential: the whole dispatch decision is the control's, the token included.
      expect(decisionOf(lying).dispatch).toEqual(decisionOf(honest).dispatch);
      expect(tokensSignTheSameBody(lying, honest)).toEqual([true, true]);
      expect(reasonsOf(lying)).toEqual(reasonsOf(honest));
    });
  });
});

describe('the AI path alone resolved the activation: the body handed to the caller is the constant', () => {
  const aiOnly = (aiBody: unknown) => resolve(AI_ONLY_INTENT, nlpMsAnswering(aiActivation(aiBody)));

  describe('Positive cases: the honest control', () => {
    test('an AI-only activation is held, and carries the constant body it wrote', async () => {
      const body = await aiOnly(ACTIVATION_BODY);

      expect(reasonsOf(body)).toContain('DETERMINISTIC_PATH_FAILED'); // the AI path alone
      expect(body.operation?.operation).toBe('authorSpecDraft');
      expect(body.dispatch?.ready).toBe(false);
      expect(body.dispatch?.confirmationToken).toBeUndefined();
      expect(body.requestBody).toEqual(ACTIVATION_BODY);
    });
  });

  describe('Negative cases', () => {
    test.each(LIES)('%s in the AI body: the result is the honest result, still held', async (_name, aiBody) => {
      const honest = await aiOnly(ACTIVATION_BODY);
      const lying = await aiOnly(aiBody);

      expect(lying.requestBody).toEqual(ACTIVATION_BODY);
      // Still no token: the only addition is the signed verdict every gated result carries (issue #237 Phase 2).
      expect(lying.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
      // Only the body differed in the AI's answer, so nothing else in the result may (the verdict without its issue time).
      expect(decisionOf(lying)).toEqual(decisionOf(honest));
    });

    // Characterisation, not an endorsement (design D2): applySubmitOverrideWarning
    // reads a boolean requestBody.submit, so on an AI-only result it has always fired for an activation only when the
    // AI wrote `submit` into the body. The change must not alter any warning, so the body is replaced AFTER that call.
    // Whether the warning should exist for an operation whose body has no `submit` is left open in the design.
    test('the submit-override warning is as it was: it still reads the AI body, and the body is still the constant', async () => {
      const draftWording = 'show me the draft status of the old gateway';
      const writesSubmit = await resolve(draftWording, nlpMsAnswering(aiActivation({ lifecycleStatus: 'ACTIVE', submit: true })), true);
      const writesNone = await resolve(draftWording, nlpMsAnswering(aiActivation(ACTIVATION_BODY)), true);

      expect(reasonsOf(writesSubmit)).toContain('DETERMINISTIC_PATH_FAILED'); // the AI path alone
      expect(writesSubmit.operation?.operation).toBe('authorSpecDraft');
      expect(writesSubmit.warnings).toContainEqual(SUBMIT_OVERRIDE_WARNING);
      expect(reasonsOf(writesNone)).not.toContain(SUBMIT_OVERRIDE_WARNING.reason);
      expect(writesSubmit.requestBody).toEqual(ACTIVATION_BODY);
      expect(writesNone.requestBody).toEqual(ACTIVATION_BODY);
    });

    // Characterisation again (OpenSpec check-ai-claimed-class-and-status, design Open Question 6): the warning's wording
    // follows the AI body's `submit` it is computed from, and the body is replaced after it, so for an activation neither
    // wording describes the returned body (which has no `submit`). Whether the warning belongs on an activation at all is
    // the open question this pin keeps visible. Since issue #240 item 2 (OpenSpec change settle-resolve-intent-open-questions)
    // the caller's explicit submit is imposed on the AI's body before the warning is computed, so an AI `submit: false`
    // gives the same wording as an AI `submit: true`; the returned body is still the constant.
    test('an AI activation body with submit false gets the caller\'s submit before the warning, and the returned body is still the constant', async () => {
      const writesFalse = await resolve('show me the draft status of the old gateway', nlpMsAnswering(aiActivation({ lifecycleStatus: 'ACTIVE', submit: false })), true);

      expect(reasonsOf(writesFalse)).toContain('DETERMINISTIC_PATH_FAILED');
      expect(writesFalse.warnings).toContainEqual(SUBMIT_OVERRIDE_WARNING);
      expect(writesFalse.warnings).not.toContainEqual(SUBMIT_OVERRIDE_NOT_APPLIED_WARNING);
      expect(writesFalse.requestBody).toEqual(ACTIVATION_BODY);
    });

    // Issue #237 Phase 2: AI_ONLY_UNCORROBORATED is a hold no override lifts, so override:true is refused before any request
    // is built or any token signed. The request dispatchIntent builds from the result is still pinned, through a dry run.
    test('override:true is refused, and the request dispatchIntent builds is the constant, not what the AI wrote', async () => {
      const held = await aiOnly({ lifecycleStatus: 'RETIRED', extra: 'x' });
      expect(held.dispatch?.ready).toBe(false);

      const overridden = await handleDispatchIntentTool(null, silentLogger, { resolveResult: held, override: true });
      expect(overridden).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
      expect(overridden.error?.message).toContain('AI_ONLY_UNCORROBORATED');
      expect(overridden.confirmationToken).toBeUndefined();

      const preview = await handleDispatchIntentTool(null, silentLogger, { resolveResult: held, dryRun: true });

      expect(preview.status).toBe('dry_run');
      expect(preview.request).toMatchObject({ method: 'PATCH', body: ACTIVATION_BODY });
      expect(preview.request?.body).toEqual(ACTIVATION_BODY);
    });
  });
});

describe('an unresolved result that names the activation', () => {
  // Both paths failed (the AI says resolved:false, the deterministic path fails on the text), so the result is a
  // refinement request that still carries the AI's operation.
  const unresolved = (requestBody?: unknown) =>
    resolve(AI_ONLY_INTENT, nlpMsAnswering({ resolved: false, confidence: 0.4, operation: AUTHOR_SPEC_DRAFT, ...(requestBody ? { requestBody } : {}) }));

  test('is not given a body it did not have', async () => {
    const body = await unresolved();

    expect(body.resolved).toBe(false);
    expect(body.operation?.operation).toBe('authorSpecDraft');
    expect(body.requestBody).toBeUndefined();
    expect(body.dispatch?.ready).toBe(false);
  });

  test('does not carry a body the AI wrote: it is the constant', async () => {
    const body = await unresolved({ lifecycleStatus: 'RETIRED', extra: 'x' });

    expect(body.resolved).toBe(false);
    expect(body.requestBody).toEqual(ACTIVATION_BODY);
    expect(body.dispatch?.ready).toBe(false);
  });
});

describe('the deterministic path alone resolved the activation (pins: the body was always the constant)', () => {
  test('with no AI provider the body is the constant and is signed', async () => {
    const body = await resolve(ACTIVATE_INTENT, null);

    expect(body.dispatch?.ready).toBe(true);
    expect(body.requestBody).toEqual(ACTIVATION_BODY);
    expect(signedBodyOf(body)).toEqual(ACTIVATION_BODY);
    expect(tokenCoversShownBody(body)).toBe(true);
  });

  test('with an AI provider that fails the result carries the same signed body', async () => {
    const withoutAi = await resolve(ACTIVATE_INTENT, null);
    const aiFailed = await resolve(ACTIVATE_INTENT, nlpMsRejecting());

    expect(signedBodyOf(aiFailed)).toEqual(ACTIVATION_BODY);
    expect(tokensSignTheSameBody(aiFailed, withoutAi)).toEqual([true, true]);
  });
});

describe('scope: nothing but the body of an authorSpecDraft changes', () => {
  test('the body of another operation is not replaced by the activation body', async () => {
    const body = await resolve(CREATE_INTENT, nlpMsAnswering(aiResolved()));

    expect(body.operation?.operation).toBe('createIntent');
    expect(body.requestBody).not.toHaveProperty('lifecycleStatus');
    expect(body.requestBody).toMatchObject({ humanExpression: CREATE_INTENT });
  });

  test('the log says the body was replaced and carries nothing the AI wrote', async () => {
    await resolve(ACTIVATE_INTENT, nlpMsAnswering(aiActivation({ lifecycleStatus: 'canary-status', 'canary-key': 'canary-value' })));

    const lines = JSON.stringify([...vi.mocked(silentLogger.info).mock.calls, ...vi.mocked(silentLogger.warn).mock.calls]);
    expect(lines).not.toContain('canary');
    expect(vi.mocked(silentLogger.info)).toHaveBeenCalledWith(
      'Replaced the request body of an authorSpecDraft result with the service activation body',
      expect.objectContaining({ requestId: 'req-reasoning-summary' })
    );
  });

  test('an honest body is not reported as replaced', async () => {
    await resolve(ACTIVATE_INTENT, nlpMsAnswering(aiActivation(ACTIVATION_BODY)));

    const messages = vi.mocked(silentLogger.info).mock.calls.map(([message]) => message);
    expect(messages).not.toContain('Replaced the request body of an authorSpecDraft result with the service activation body');
  });
});
