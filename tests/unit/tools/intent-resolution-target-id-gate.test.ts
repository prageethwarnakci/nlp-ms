/**
 * resolveIntent's "id required" renegotiation (M4, TARGET_ID_REQUIRED) and a target id under `id` (GitHub issue #295, item 3).
 *
 * OpenSpec change: bound-dispatch-path-and-ai-id-trailing-dot
 *
 * The dispatcher fills a path from the first of `id`, `draftId`, `intentId` and `specId` (targetIdOf). The M4 branch asked
 * only for the last three, so a result whose target names its id under `id` was told it named none. This file pins:
 *
 *  - REACHABILITY: an AI answer can put `target: { id }` on a resolveIntent result. The prompt does not ask for it, but the
 *    AI shape check keeps `id` (#273, it is a key targetIdOf reads) and the merge keeps the AI's operation object whenever the
 *    deterministic path failed or disagrees. When both paths resolve the same operation, the deterministic object replaces it,
 *    and `id` is gone.
 *  - THE GATE: such a result is no longer sent to TARGET_ID_REQUIRED. It is treated exactly as the same id under `intentId`:
 *    in every branch that keeps the AI's object, another gate withholds it (the AI-only hold, the divergence), so it is never
 *    dispatch-ready and no token is issued.
 *  - A result with no id under any key still gets TARGET_ID_REQUIRED.
 *  - THE MCP ROUND TRIP (GitHub issue #328, decision 2, OpenSpec change dispatch-fail-closed-and-report-reads): the operation
 *    `target` of resolveIntent's output schema, which dispatchIntent's MCP input reuses, declares `id`, so an MCP caller that
 *    posts such a result back keeps the id, and the path the id fills is the one built. Until #328 the parse removed `id` and
 *    the override ended at MISSING_TARGET_ID. Since issue #237 Phase 2 the override of this AI-only result is refused for its
 *    AI_ONLY_UNCORROBORATED hold, so a dry run shows the path, and the verdict, which binds the target ids, still matches.
 *
 * Layers: handler level (handleResolveIntentTool, stubbed AI, mock knowledge base, real deterministic path, through the shared
 * reasoning-summary harness) and dispatch level (handleDispatchIntentTool, fetch stubbed, through the dispatch harness).
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({
  auditResolution: vi.fn().mockResolvedValue(undefined),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { DISPATCH_INTENT_TOOL_INPUT_SCHEMA } from '../../../src/tools/dispatch-intent.js';
import { aiResolved, installKb, nlpMsAnswering, resolve } from './helpers/reasoning-summary-harness.js';
import * as dispatchHarness from './helpers/dispatch-intent-harness.js';

const ID = 'int-777';
const operationWith = (operation: string, operationClass: string, target?: Record<string, unknown>) => ({
  service: 'ic-ms', operation, operationClass, inScope: true, confidence: 1, reason: 'defined', ...(target ? { target } : {}),
});

// A text the deterministic classifier reads as a read with no id, and on which the deterministic path fails (the AI-only branch).
const AI_ONLY_TEXT = 'show me the status of the old gateway';
// A text the deterministic path resolves as a createIntent: an AI read is a divergence.
const DIVERGING_TEXT = 'create a surgical slice in Sydney';

const reasonsOf = (result: IntentResolutionResult): string[] => (result.warnings ?? []).map((w) => w.reason);
const targetOf = (result: IntentResolutionResult): Record<string, unknown> | undefined => result.operation?.target as Record<string, unknown> | undefined;

/** What the caller is told to do, and whether anything was signed: the parts of the result the gate decides. */
function decision(result: IntentResolutionResult) {
  return {
    renegotiationReason: result.renegotiationReason,
    renegotiationNeeded: result.renegotiationNeeded,
    ready: result.dispatch?.ready,
    token: result.dispatch?.confirmationToken,
    body: result.dispatch?.confirmationBody,
    warnings: reasonsOf(result),
  };
}

dispatchHarness.useDispatchHarness(dispatchHarness.TWO_SERVICE_ENV);

beforeEach(() => {
  installKb();
});

describe('an AI target id under `id` reaches the result, and the id-required gate counts it as it counts intentId', () => {
  const CASES: Array<[string, string, string, string, string]> = [
    ['AI-only, a read', AI_ONLY_TEXT, 'getIntent', 'read', 'AI_ONLY_UNCORROBORATED'],
    ['AI-only, a delete', AI_ONLY_TEXT, 'deleteIntent', 'destructive', 'AI_ONLY_UNCORROBORATED'],
    ['a divergence, a read', DIVERGING_TEXT, 'getIntent', 'read', 'OPERATION_DIVERGENCE'],
    ['a divergence, a delete', DIVERGING_TEXT, 'deleteIntent', 'destructive', 'OPERATION_DIVERGENCE'],
  ];

  test.each(CASES)('%s: the id is kept, another gate withholds the result, it is not sent to TARGET_ID_REQUIRED, and nothing is signed', async (_label, text, operation, operationClass, withheldBy) => {
    const body = await resolve(text, nlpMsAnswering(aiResolved({ operation: operationWith(operation, operationClass, { id: ID }) })));

    // Reachability: the AI's object survived the shape check and the merge with its `id`.
    expect(body.operation?.operation).toBe(operation);
    expect(targetOf(body)).toEqual({ id: ID });

    expect(body.renegotiationReason).not.toBe('TARGET_ID_REQUIRED');
    expect(reasonsOf(body)).toContain(withheldBy);
    expect(body.dispatch?.ready).toBe(false);
    expect(body.dispatch?.confirmationToken).toBeUndefined();
    expect(body.dispatch?.confirmationBody).toBeUndefined();
  });

  test.each(CASES)('%s: the same decision as for the same id under intentId', async (_label, text, operation, operationClass) => {
    const underId = await resolve(text, nlpMsAnswering(aiResolved({ operation: operationWith(operation, operationClass, { id: ID }) })));
    const underIntentId = await resolve(text, nlpMsAnswering(aiResolved({ operation: operationWith(operation, operationClass, { intentId: ID }) })));

    expect(decision(underId)).toEqual(decision(underIntentId));
  });

  test.each([
    ['no target', undefined],
    ['an empty target', {}],
  ])('negative: an AI-only read with %s is still asked for the id (TARGET_ID_REQUIRED)', async (_label, target) => {
    const body = await resolve(AI_ONLY_TEXT, nlpMsAnswering(aiResolved({ operation: operationWith('getIntent', 'read', target) })));

    expect(body.renegotiationReason).toBe('TARGET_ID_REQUIRED');
    // Still no token or body: the only addition is the signed verdict every gated result carries (issue #237 Phase 2).
    expect(body.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
  });

  test('both paths resolve the same read: the deterministic object replaces the AI\'s, so `id` does not reach the result', async () => {
    const body = await resolve(`show intent ${ID}`, nlpMsAnswering(aiResolved({ operation: operationWith('getIntent', 'read', { id: 'int-other-1' }) })));

    expect(targetOf(body)).toEqual({ intentId: ID });
    expect(body.dispatch).toEqual({ ready: true, verdict: expect.any(String) });
  });
});

describe('an MCP caller can post `target.id` back to dispatchIntent (issue #328, decision 2)', () => {
  const mcpInput = z.object(DISPATCH_INTENT_TOOL_INPUT_SCHEMA);

  test('the MCP input schema keeps `id` in operation.target, beside the other ids', () => {
    const posted = { resolveResult: { resolved: true, operation: operationWith('getIntent', 'read', { id: ID, intentId: 'int-1' }) } };

    const parsed = mcpInput.parse(posted) as unknown as { resolveResult: IntentResolutionResult };

    expect(targetOf(parsed.resolveResult)).toEqual({ id: ID, intentId: 'int-1' });
  });

  test('negative: a key the dispatcher does not read is still removed', () => {
    const posted = { resolveResult: { resolved: true, operation: operationWith('getIntent', 'read', { id: ID, reportId: 'rep-1' }) } };

    const parsed = mcpInput.parse(posted) as unknown as { resolveResult: IntentResolutionResult };

    expect(targetOf(parsed.resolveResult)).toEqual({ id: ID });
  });

  // Since issue #237 Phase 2 this AI-only delete's override is refused: the verdict resolveIntent signs names
  // AI_ONLY_UNCORROBORATED, a hold no override lifts. What #328 decided still shows: the id survives the MCP parse, so the
  // verdict, which binds the target ids, still matches (no VERDICT_MISMATCH), and a dry run builds the path the id fills.
  test('a result held with `target.id`, posted over MCP: the verdict still matches, the override is refused for its hold, and a dry run builds the id\'s path', async () => {
    const body = await resolve(AI_ONLY_TEXT, nlpMsAnswering(aiResolved({ operation: operationWith('deleteIntent', 'destructive', { id: ID }) })));
    expect(targetOf(body)).toEqual({ id: ID });

    const { resolveResult } = mcpInput.parse({ resolveResult: body }) as unknown as { resolveResult: IntentResolutionResult };
    const override = await dispatchHarness.dispatchResult(resolveResult, { override: true });
    const dryRun = await dispatchHarness.dispatchResult(resolveResult, { dryRun: true });

    expect({ override, dryRun }).toMatchObject({
      override: { status: 'rejected', reason: 'HOLD_NOT_OVERRIDABLE', error: { code: 'OVERRIDE_NOT_ALLOWED', message: expect.stringContaining('AI_ONLY_UNCORROBORATED') } },
      dryRun: { status: 'dry_run', request: { method: 'DELETE', path: `/intentManagement/v5/intent/${ID}` } },
    });
    expect(override.confirmationToken).toBeUndefined();
    expect(dispatchHarness.fetchMock).not.toHaveBeenCalled();
  });
});
