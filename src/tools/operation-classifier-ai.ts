/**
 * AI operation classifier (single-shot, KB-free).
 *
 * Asks the model to name the IC-MS / ID-MS operation for an NLP request — and
 * nothing else (no entity/spec/location resolution). Kept deliberately small
 * and KB-free so it is cheap to call and independently scoreable per-model
 * (the M6 reliability bar). Pure normalisation + the conservative reconcile with
 * the deterministic classifier live in operation-classifier.ts; this module only
 * does the impure AI round-trip.
 */

import { AIProvider } from '../core/ai-provider.interface';
import { Logger } from '../core/error-handling';
import { loadPrompt } from '../core/shared-prompt-loader';
import { OperationClassification, normalizeAIOperation } from './operation-classifier';

// PRD #57: prefer the LAST fenced ```json code block when one or more
// exist, matching intent-resolution.ts's parseAIResponse fix — a model's
// chain-of-thought reasoning can include an earlier JSON-like snippet
// mid-explanation before the real, complete answer in a final fenced
// block, and the naive first-`{`-to-last-`}` regex below would span both
// plus the prose between them, producing invalid JSON.
export function extractJson(text: string): unknown | null {
  const fencedBlocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)];
  if (fencedBlocks.length > 0) {
    try { return JSON.parse(fencedBlocks[fencedBlocks.length - 1][1].trim()); } catch { /* fall through */ }
  }
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try { return JSON.parse(match[0]); } catch { return null; }
}

/**
 * Classify the operation via the AI provider. Returns null on any failure
 * (provider down, unparseable output, operation outside the closed set) so the
 * caller falls back to the deterministic classifier — the resolver never blocks
 * on this call.
 */
export async function classifyOperationAI(
  intent: string,
  ai: AIProvider | null | undefined,
  logger: Logger,
  requestId: string
): Promise<OperationClassification | null> {
  if (!ai?.isInitialized?.()) return null;
  try {
    const prompt = loadPrompt('operation-classification', { intent });
    const response = await ai.sendMessage(prompt, 'operation-classification');
    const parsed = extractJson(response.content);
    const normalized = normalizeAIOperation(parsed);
    if (!normalized) {
      logger.warn('AI operation classification unparseable or out-of-set', { requestId });
      return null;
    }
    logger.debug('AI operation classified', { requestId, operation: normalized.operation, confidence: normalized.confidence });
    return normalized;
  } catch (error) {
    logger.warn('AI operation classification failed, falling back to deterministic', {
      requestId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
