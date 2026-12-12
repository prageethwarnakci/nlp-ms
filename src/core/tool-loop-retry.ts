/**
 * Shared retry wrapper for `nlpMs.ai.toolLoop()` calls, used by any caller
 * that makes its own tool-loop AI call (resolveIntent's AI corroboration
 * path in intent-resolution.ts, askQueries's answer-synthesis path in
 * knowledge-ask.ts). Extracted 2026-09-14 from intent-resolution.ts's
 * original (module-private) implementation once the same transient-403
 * symptom was confirmed live on a second, independent call site
 * (askQueries -- CI run 34761349296, base-group-1, "ai answer synthesis
 * failed (error during investigation: forbidden)").
 */

import type { AgenticResult, ToolLoopConfig } from './ai-provider.interface';
import type { Logger } from './error-handling';
import type { NlpMs } from './index';
import { boundAiText, MAX_AI_TEXT_LENGTH } from './safe-error-text';

/**
 * HTTP status codes worth retrying the AI tool-loop call for: 401/403
 * (Copilot's own gateway already retries these internally, see
 * vercel-provider.ts's copilotFetch COPILOT_RETRYABLE_STATUSES, but a
 * request can still exhaust that inner retry and surface here), 408/429
 * (timeout/rate-limit), and 5xx (server error) -- all conditions that can
 * plausibly succeed on a later attempt. Deliberately excludes other 4xx
 * codes (400/404/422/etc.): those indicate a deterministic request/config
 * problem (bad model name, malformed tool schema, invalid credentials
 * rejected outright) that retrying cannot fix and would only add latency
 * while hammering an already-misconfigured call (2026-09-13, codex review
 * CR-001 on PR #131).
 */
export const RETRYABLE_AI_STATUS_CODES = new Set([401, 403, 408, 429, 500, 502, 503, 504]);

/**
 * Retries `nlpMs.ai.toolLoop(toolLoopConfig)` up to `maxAttempts` times on a
 * transient failure -- a rejected promise, or a resolved `AgenticResult`
 * with `status: 'failed'` and an `errorStatusCode` in
 * `RETRYABLE_AI_STATUS_CODES` (vercel-provider.ts's toolLoop catches its
 * own internal errors, e.g. a live 403/429 from the provider's API, rather
 * than rejecting). A `status: 'failed'` result with no `errorStatusCode`,
 * or one outside that set, is NOT retried -- it's returned immediately,
 * exactly as an unretried call would -- since it's more likely a
 * deterministic problem retrying can't help. A rejected promise (bypassing
 * vercel-provider.ts's own catch entirely -- rare, but has no status code
 * to classify by) is always retried.
 *
 * Confirmed live 2026-09-13 (PR #129/#131 review discussion): the
 * identical request to Copilot's gateway failed with "Forbidden" (403) on
 * 2 of 3 consecutive attempts and succeeded on the 3rd -- a genuinely
 * transient upstream condition (matches the pattern already documented in
 * docs/CHANGELOG.md's 2026-07-22 entry for the same "403 Forbidden from
 * api.githubcopilot.com" symptom), not a dead credential or a code bug.
 * Confirmed again the same day on a second, independent call site
 * (knowledge-ask.ts's answer-synthesis toolLoop call, CI run 34761349296).
 * Returns the first attempt that doesn't fail (or isn't worth retrying);
 * if every attempt fails, returns (or throws, matching a plain unretried
 * call's contract) the *last* attempt's outcome, so callers downstream of
 * this function see exactly the same rejected/status:'failed' shape they
 * always have.
 */
export async function toolLoopWithRetry(
  nlpMs: NlpMs,
  toolLoopConfig: ToolLoopConfig,
  logger: Logger,
  requestId: string,
  maxAttempts = 3
): Promise<AgenticResult> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await nlpMs.ai!.toolLoop(toolLoopConfig);
      const isRetryableFailure =
        result.status === 'failed' &&
        result.errorStatusCode !== undefined &&
        RETRYABLE_AI_STATUS_CODES.has(result.errorStatusCode);
      if (!isRetryableFailure || attempt === maxAttempts) {
        return result;
      }
      // The provider's text is bounded before it is logged (OpenSpec change bound-ai-text-in-resolve-intent, D4d);
      // only the log line is bounded, what is returned or thrown is the attempt's own outcome.
      logger.warn('AI tool-loop returned a retryable failure result, retrying', {
        requestId, attempt, maxAttempts, errorStatusCode: result.errorStatusCode,
        finalMessage: boundAiText(result.finalMessage, MAX_AI_TEXT_LENGTH),
      });
    } catch (error) {
      if (attempt === maxAttempts) {
        throw error;
      }
      logger.warn('AI tool-loop rejected, retrying', {
        requestId, attempt, maxAttempts,
        error: boundAiText(error, MAX_AI_TEXT_LENGTH),
      });
    }
  }
  // Unreachable (the loop always returns or throws on its last iteration),
  // but keeps the function's return type honest for the type checker.
  throw new Error('toolLoopWithRetry: exhausted attempts without returning or throwing');
}
