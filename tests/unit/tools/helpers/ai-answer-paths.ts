/**
 * The merge paths an AI answer can take through resolveIntent, for the handler-level tests of what the AI writes: its
 * top-level domain `candidates` (OpenSpec change check-ai-domain-candidates-at-ingress, issue #303) and its confidence
 * numbers (check-ai-confidence-numbers-at-ingress, issue #313). Each call goes through the real handler from the AI's raw
 * text, so parseAIResponse, the ingress checks, the merge and the response all run as in production.
 *
 * Built on the shared scripted-AI harness (reasoning-summary-harness.ts), whose rule holds here too: the importing test file
 * MUST mock the two modules it drives, before importing this one:
 *   vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
 *   vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));
 */
import type { IntentResolutionResult } from '../../../../src/tools/intent-resolution.js';
import { callsOf } from './operation-candidates-harness.js';
import { decisionOf } from './dispatch-decision.js';
import { aiResolved, installKb, nlpMsAnsweringText, resolve, silentLogger, type KbScript } from './reasoning-summary-harness.js';

export const ONE_SERVICE_INTENT = 'create a surgical slice in Sydney';
/** Both services by exact alias of the harness's two-domain knowledge base: the deterministic path is domain-ambiguous. */
export const TWO_SERVICES_INTENT = 'surgical slice with load balancing in Sydney';

/** Written into the AI's JSON in place of this string: JSON.stringify cannot write Infinity, a model can (`1e999`). */
export const OVERFLOW = '__json-1e999__';

/** Fields of the AI's answer; a field given as `undefined` is left out of the JSON, so the answer has no such key. */
export type AnswerFields = Record<string, unknown>;

const aiAmbiguous = (fields: AnswerFields): AnswerFields => ({
  resolved: false, refinementNeeded: true, ambiguous: true, guidance: 'Please say which service you need.', ...fields,
});
const aiUnresolved = (fields: AnswerFields): AnswerFields => ({
  resolved: false, refinementNeeded: true, guidance: 'Please say more.', ...fields,
});

export interface AnswerPath {
  name: string;
  intent: string;
  kb: KbScript;
  answer: (fields: AnswerFields) => AnswerFields;
}

/** The three paths that are not ambiguity merges (#303's design F1-F3). */
export const OTHER_PATHS: AnswerPath[] = [
  { name: 'both paths agree', intent: ONE_SERVICE_INTENT, kb: {}, answer: aiResolved },
  { name: 'only the AI resolved', intent: ONE_SERVICE_INTENT, kb: { emptyPasses: 99 }, answer: aiResolved },
  { name: 'both paths failed', intent: ONE_SERVICE_INTENT, kb: { emptyPasses: 99 }, answer: aiUnresolved },
];

/** The two ambiguity merges (#303's design A1-A3): the hard block, and the divergence with the AI on either side. */
export const AMBIGUITY_MERGES: AnswerPath[] = [
  { name: 'the hard block', intent: TWO_SERVICES_INTENT, kb: { secondDomain: true }, answer: aiAmbiguous },
  { name: 'the divergence, the AI resolved', intent: TWO_SERVICES_INTENT, kb: { secondDomain: true }, answer: aiResolved },
  { name: 'the divergence, the AI flagged the ambiguity', intent: ONE_SERVICE_INTENT, kb: {}, answer: aiAmbiguous },
];

/** One handler call with the AI's answer as raw text, so OVERFLOW becomes the number `1e999`. */
export async function resolveAnswer(path: AnswerPath, fields: AnswerFields): Promise<IntentResolutionResult> {
  installKb(path.kb);
  const text = JSON.stringify(path.answer(fields)).replaceAll(JSON.stringify(OVERFLOW), '1e999');
  return resolve(path.intent, nlpMsAnsweringText(text), true);
}

/**
 * A response with what is signed per call taken out: the confirmation token is left out, and the dispatch verdict is reduced
 * to its signed decision without its issue time (decisionOf, issue #237 Phase 2), so the readiness, holds, operation, target
 * ids and body digest it signs must still agree.
 */
export const comparable = (result: IntentResolutionResult): unknown =>
  JSON.parse(JSON.stringify(decisionOf(result), (key, value: unknown) => (key === 'confirmationToken' ? undefined : value)));

/** The info lines logged with this message, each as its arguments. */
export const infoCalls = (message: string): unknown[][] => callsOf(silentLogger.info).filter(([logged]) => logged === message);
