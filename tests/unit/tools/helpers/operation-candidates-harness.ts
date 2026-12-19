/**
 * Shared pieces for the handler-level tests of an AI-written `operation` object: OpenSpec changes
 * bound-ai-candidate-reasons-in-resolve-intent (issue #257, the `reason` text of `operation.candidates[]`),
 * validate-ai-operation-candidates-in-resolve-intent (issue #265, each candidate's shape) and
 * check-ai-operation-object-in-resolve-intent (issue #271, the object's other fields). Built on the shared scripted-AI
 * harness (reasoning-summary-harness.ts), whose rule holds here too: the importing test file MUST mock the two modules
 * it drives, before importing this one:
 *   vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
 *   vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));
 */
import { expect } from 'vitest';
import { z } from 'zod';
import type { NlpMs } from '../../../../src/core/index.js';
import { auditResolution } from '../../../../src/db/audit-repository.js';
import { RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA, type IntentResolutionResult } from '../../../../src/tools/intent-resolution.js';
import { aiResolved, installKb, resolve, silentLogger, type KbScript } from './reasoning-summary-harness.js';

/** The deterministic path names createIntent for this intent, and the canned knowledge base resolves it. */
export const CANDIDATE_INTENT = 'create a surgical slice in Sydney';

/** The AI's `operation` object, with the candidates as given (any shape). */
export const aiOperation = (operation: string, candidates: unknown): Record<string, unknown> => ({
  service: 'ic-ms',
  operation,
  operationClass: operation === 'createIntent' ? 'create' : 'conditional',
  inScope: true,
  confidence: 0.5,
  reason: 'inferred',
  candidates,
});

/**
 * The paths on which the AI's `operation` is the one the result carries and the M4 block runs. The deterministic path
 * names createIntent for CANDIDATE_INTENT, so an AI answer of submitExistingDraft diverges from it; with an empty
 * knowledge base the AI is the only path that resolved; and an unresolved AI answer is returned as the failure when both
 * fail.
 */
export const M4_PATHS = [
  { name: 'both resolved, different operations', kb: {}, answer: (candidates: unknown) => aiResolved({ operation: aiOperation('submitExistingDraft', candidates) }) },
  { name: 'only the AI resolved', kb: { emptyPasses: 99 }, answer: (candidates: unknown) => aiResolved({ operation: aiOperation('createIntent', candidates) }) },
  { name: 'neither resolved', kb: { emptyPasses: 99 }, answer: (candidates: unknown) => ({ resolved: false, operation: aiOperation('createIntent', candidates) }) },
] as const;

/** One handler call and every sink it can write to: the response, every logger call (all five levels), every audit write. */
export interface CandidateRun {
  response: IntentResolutionResult;
  logged: string;
  audited: string;
  nlpMs: NlpMs;
}

export function callsOf(mock: unknown): unknown[][] {
  return (mock as { mock: { calls: unknown[][] } }).mock.calls;
}

export async function runCapturing(intent: string, nlpMs: NlpMs, kb: KbScript = {}): Promise<CandidateRun> {
  installKb(kb);
  const response = await resolve(intent, nlpMs);
  const logged = (['debug', 'info', 'warn', 'error', 'fatal'] as const)
    .flatMap((level) => callsOf(silentLogger[level]).map((call) => JSON.stringify(call)))
    .join('\n');
  return { response, logged, audited: JSON.stringify(callsOf(auditResolution)), nlpMs };
}

/** The AI answer was used: the scripted tool loop ran and the AI path did not fail. */
export function expectAiPathRan({ response, nlpMs }: CandidateRun): void {
  expect(callsOf((nlpMs.ai as unknown as { toolLoop: unknown }).toolLoop).length, 'the scripted AI must have been asked').toBeGreaterThan(0);
  expect((response.warnings ?? []).map((warning) => warning.reason), 'the AI path must not have failed').not.toContain('AI_PATH_FAILED');
}

const outputSchema = z.object(RESOLVE_INTENT_TOOL_OUTPUT_SCHEMA);

/** The response satisfies the tool's output schema, checked the way the MCP SDK checks it; a failure lists every issue. */
export function expectSchemaValid(response: IntentResolutionResult): void {
  const parsed = outputSchema.safeParse(response);
  expect(parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)).toEqual([]);
}

/** None of the texts is in any sink of the run: the response, any logger call, any audit write. */
export function expectInNoSink(run: CandidateRun, texts: readonly string[]): void {
  for (const sink of [JSON.stringify(run.response), run.logged, run.audited]) {
    for (const text of texts) expect(sink).not.toContain(text);
  }
}
