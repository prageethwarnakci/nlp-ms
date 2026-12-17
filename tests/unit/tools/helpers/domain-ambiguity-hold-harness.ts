/**
 * Shared pieces of the unit tests of the AI-only holds on a domain-ambiguity result (GitHub issues #408 and #471; OpenSpec changes
 * hold-ai-destructive-on-domain-ambiguity and hold-ai-invented-id-on-domain-ambiguity): the shapes the two paths return for a
 * verbless two-service query, so a merge-level case is one line, and the one resolve through the real handler.
 *
 * Built on the scripted-AI harness (reasoning-summary-harness.ts), whose rule holds here too: the importing test file MUST mock the
 * two modules it drives, before importing this one:
 *   vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
 *   vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined), auditDispatch: vi.fn().mockResolvedValue(undefined) }));
 */
import { vi } from 'vitest';
import type { IntentResolutionResult } from '../../../../src/tools/intent-resolution';
import { aiResolved, installKb, nlpMsAnswering, resolve, silentLogger } from './reasoning-summary-harness';

export const HOLD = 'AI_ONLY_UNCORROBORATED';
export const DIVERGENCE = 'DOMAIN_AMBIGUITY_DIVERGENCE';
export const HOLD_LOG_MESSAGE = 'AI-only write gated by provenance backstop';
/** The query names two services and no verb: the classifier reads `unknown`, and with the second domain installed it is domain-ambiguous. */
export const VERBLESS_TWO_SERVICES = 'surgical slice with load balancing in Sydney';
/** The two services the canned knowledge base contests, as the deterministic ambiguity names them. */
export const COMPETING_SERVICES = ['surgical-connectivity', 'load-balancing'];

export const baseOperation = { service: 'ic-ms', inScope: true, confidence: 1.0, reason: 'defined' };

/** What the classifier returns: an operation with its catalogue class and the ids it read (none by default). */
export const deterministicOperation = (operation: string, operationClass: string, target: Record<string, unknown> = {}) => ({
  ...baseOperation,
  operation,
  operationClass,
  target,
});

/** One complete domain candidate (the merge drops an incomplete one), for a contested service. */
export const candidateOf = (serviceType: string) => ({ domainKey: serviceType, serviceType, matchedAlias: serviceType, confidence: 1 });

/** What the deterministic path returns for a domain ambiguity: unresolved, flagged, the classifier's operation, no `errors`. */
export const ambiguousDeterministic = (operation: Record<string, unknown>, extra: Partial<IntentResolutionResult> = {}): IntentResolutionResult => ({
  resolved: false,
  refinementNeeded: true,
  ambiguous: true,
  guidance: 'Your intent matches multiple services (surgical-connectivity, load-balancing). Please specify which one you need.',
  candidates: COMPETING_SERVICES.map(candidateOf) as unknown as IntentResolutionResult['candidates'],
  operation: operation as unknown as IntentResolutionResult['operation'],
  ...extra,
});

/** The AI's confident answer to the same request, with the operation under test. */
export const aiAnswer = (operation: Record<string, unknown>, extra: Partial<IntentResolutionResult> = {}): IntentResolutionResult =>
  ({ ...aiResolved({ operation }), ...extra }) as unknown as IntentResolutionResult;

/** The hold decision's log calls: one per held result. */
export const holdLogCalls = () => vi.mocked(silentLogger.info).mock.calls.filter(([message]) => message === HOLD_LOG_MESSAGE);

/** One resolve of `query` with the second domain installed (so a verbless query is domain-ambiguous), answered by the AI with `operation`. */
export async function resolveAnswered(
  query: string,
  operation: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): Promise<IntentResolutionResult> {
  installKb({ secondDomain: true });
  return resolve(query, nlpMsAnswering(aiResolved({ operation, ...extra })));
}
