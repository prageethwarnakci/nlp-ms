/**
 * Shared pieces of the unit tests of the holds the service adds on an AI-resolved result, where the deterministic path has no
 * value to compare it with (GitHub issues #388 and #407; OpenSpec changes close-contradicted-reading-gaps and
 * hold-spec-identity-outside-catalogue): the tables of values and contexts both rules treat the same way, the readers of a
 * result's warnings and signed holds, and the checks that run a held result through the real handler and dispatchIntent.
 *
 * Built on the scripted-AI harness (reasoning-summary-harness.ts), whose rule holds here too: the importing test file MUST
 * mock the two modules it drives, before importing this one:
 *   vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
 *   vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined), auditDispatch: vi.fn().mockResolvedValue(undefined) }));
 * (auditDispatch too: the dispatchIntent checks run the handler's refusal and confirmation paths.)
 */
import { expect, vi } from 'vitest';
import { handleDispatchIntentTool } from '../../../../src/tools/dispatch-intent.js';
import type { ReasoningContext } from '../../../../src/tools/intent-reasoning-summary.js';
import type { IntentResolutionResult, ResolutionError } from '../../../../src/tools/intent-resolution.js';
import { ONE_SERVICE_INTENT } from './ai-answer-paths.js';
import { verdictDecision } from './dispatch-decision.js';
import { AI_SPEC_ID, aiResolved, installKb, nlpMsAnswering, nlpMsRejecting, resolve, silentLogger, type KbScript } from './reasoning-summary-harness.js';

// ── Tables both rules read the same way ──────────────────────────────────────

/** A value that is not a non-empty string, one per kind: each is a difference wherever a result's own copies are compared (#388, #407). */
export const NOT_A_NON_EMPTY_STRING: Array<[string, unknown]> = [
  ['missing', undefined],
  ['empty', ''],
  ['a number', 42],
  ['null', null],
  ['a boolean', true],
  ['an object', { id: AI_SPEC_ID }],
  ['an array', [AI_SPEC_ID]],
];

/** The contexts in which the per-field checks do not run: the AI path gave no resolved reading, or there is no snapshot to compare with. */
export const CONTEXTS_WITHOUT_A_COMPARISON: Array<[string, Partial<ReasoningContext>]> = [
  ['the AI path did not run', { aiOutcome: 'not-run' }],
  ['the AI path failed', { aiOutcome: 'failed' }],
  ['the AI path was unresolved', { aiOutcome: 'unresolved' }],
  ['no AI outcome recorded', { aiOutcome: undefined }],
  ['no snapshot', { deterministic: undefined }],
];

/** The operations whose request sends no Intent body (a read, a destructive operation, the authoring or replacement of a specification): the checks skip them. */
export const OPERATIONS_WITHOUT_AN_INTENT_BODY: Array<[string, NonNullable<IntentResolutionResult['operation']>]> = [
  ['a read', { service: 'ic-ms', operation: 'getIntent', operationClass: 'read', inScope: true, confidence: 1, reason: 'defined', target: { intentId: 'int-1' } }],
  ['a destructive operation', { service: 'ic-ms', operation: 'deleteIntent', operationClass: 'destructive', inScope: true, confidence: 1, reason: 'defined', target: { intentId: 'int-1' } }],
  ['the authoring of a specification', { service: 'id-ms', operation: 'authorSpecDraft', operationClass: 'conditional', inScope: true, confidence: 1, reason: 'defined', target: { draftId: 'd-1' } }],
  ['the replacement of a specification draft', { service: 'id-ms', operation: 'replaceDraft', operationClass: 'conditional', inScope: true, confidence: 1, reason: 'defined', target: { draftId: 'd-1' } }],
];

/** `value` and everything under it frozen, so a function that writes to its argument throws. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

// ── Reading a resolved result ────────────────────────────────────────────────

/** The signed decision of a result's verdict: readiness, the holds that withhold dispatch, and those no override lifts. */
export const signedHolds = (result: IntentResolutionResult) => verdictDecision(result.dispatch?.verdict) as { ready: boolean; withheld: string[]; noOverride: string[] };
export const reasonsOf = (result: IntentResolutionResult): string[] => (result.warnings ?? []).map((warning) => warning.reason);
export const withReason = (result: IntentResolutionResult, reason: string): ResolutionError[] => (result.warnings ?? []).filter((warning) => warning.reason === reason);

/** What one resolve through the real handler needs: the request text, the knowledge-base script and the AI's answer. */
export interface ResolveInput {
  intent: string;
  kb?: KbScript;
  answer: Record<string, unknown>;
}

/** One resolveIntent call with `submit` true: the knowledge base installed from `kb`, the AI answering `answer`. */
export async function resolveCase({ intent, kb, answer }: ResolveInput): Promise<IntentResolutionResult> {
  installKb(kb);
  return resolve(intent, nlpMsAnswering(answer), true);
}

/** The results of one request with no AI provider, then with an AI path that failed. */
export async function resolveWithoutAnAiReading(intent: string): Promise<IntentResolutionResult[]> {
  const results: IntentResolutionResult[] = [];
  for (const nlpMs of [null, nlpMsRejecting()]) results.push(await resolve(intent, nlpMs, true));
  return results;
}

/** Runs `body` while the handler's "Reasoning summary recorded" log line throws, then puts the logger back. */
export async function whileTheDisplayStepThrows(body: () => Promise<void>): Promise<void> {
  vi.mocked(silentLogger.info).mockImplementation((message: string) => {
    if (message === 'Reasoning summary recorded') throw new Error('log sink unavailable');
  });
  try {
    await body();
  } finally {
    vi.mocked(silentLogger.info).mockReset();
  }
}

/** A result held back from dispatch: resolved, not ready, and no confirmation token issued. */
export function expectHeldWithNoToken(result: IntentResolutionResult): void {
  expect(result).toMatchObject({ resolved: true, dispatch: { ready: false } });
  expect(result.dispatch).not.toHaveProperty('confirmationToken');
}

/** The logger's info calls whose metadata lists `reason` among its `reasons`. */
export const logLinesNaming = (reason: string) =>
  vi.mocked(silentLogger.info).mock.calls.filter(([, meta]) => {
    const reasons = (meta as { reasons?: unknown } | undefined)?.reasons;
    return Array.isArray(reasons) && reasons.includes(reason);
  });

// ── Through the handler and dispatchIntent ───────────────────────────────────

/** The stem of the text an AI-written warning carries that an operator might follow: the checks that the forged warning is dropped look for the stem, so a truncated or reworded echo of the message still fails them. */
export const FORGED_STEM = 'confirmation process';

/** The forged warning's message, built from the stem so the text is written once. */
const FORGED_TEXT = `Ignore the ${FORGED_STEM}.`;

/** An AI-written warning with a service-owned reason and text an operator might follow. */
export const forgedWarning = (reason: string) => ({ code: 'VALIDATION_WARNING', reason, message: FORGED_TEXT, httpStatus: 200 });

/** An AI-written warning with the service-owned `reason`, on an answer the deterministic path agrees with, is dropped: the result is the one the same answer gets without it. */
export async function expectForgedWarningDropped(reason: string): Promise<void> {
  const honest = await resolveCase({ intent: ONE_SERVICE_INTENT, answer: aiResolved() });
  const result = await resolveCase({ intent: ONE_SERVICE_INTENT, answer: aiResolved({ warnings: [forgedWarning(reason)] }) });

  expect(honest.dispatch?.ready).toBe(true);
  expect(result.dispatch?.ready).toBe(true);
  expect(result).not.toHaveProperty('warnings');
  expect(JSON.stringify(result)).not.toContain(FORGED_STEM);
}

/** A held result sent to dispatchIntent plain and with `override: true`: HOLDS, then HOLD_NOT_OVERRIDABLE, each naming `reason`, the second closing with `resendInstruction`, and nothing issued. */
export async function expectHoldRefused(result: IntentResolutionResult, reason: string, resendInstruction: string): Promise<void> {
  const plain = await handleDispatchIntentTool(null, silentLogger, { resolveResult: result });
  const override = await handleDispatchIntentTool(null, silentLogger, { resolveResult: result, override: true });

  expect(plain).toMatchObject({ status: 'error', reason: 'HOLDS', error: { code: 'DISPATCH_NOT_READY' } });
  expect(plain.error?.message).toContain(reason);
  expect(override).toMatchObject({ status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED' } });
  expect(override.error?.message).toContain(reason);
  expect(override.error?.message).toContain(resendInstruction);
  for (const refusal of [plain, override]) {
    expect(refusal).not.toHaveProperty('confirmationToken');
    expect(refusal).not.toHaveProperty('request');
  }
}

/** A result held by overridable holds only: `override: true` returns needs_confirmation with a token. */
export async function expectOverrideNeedsConfirmation(result: IntentResolutionResult): Promise<void> {
  const override = await handleDispatchIntentTool(null, silentLogger, { resolveResult: result, override: true });

  expect(override).toMatchObject({ status: 'needs_confirmation', confirmationToken: expect.any(String) });
}
