/**
 * LLM-based knowledge base candidate reranking.
 *
 * PRD #108 Milestone 5: rerank `searchKnowledgeBase()`'s vector-similarity
 * candidate set against the original query using the already-configured
 * `AIProvider`, failing open (returning `null`) on any timeout, provider
 * error, or malformed response — see
 * openspec/changes/archive/2026-09-15-okf-hybrid-retrieval-reranking/design.md Decisions 2/3.
 */

import type { AIProvider } from '../core/ai-provider.interface';
import { extractJsonArrayFromAIResponse } from '../core/platform-utils';
import { loadPrompt } from '../core/shared-prompt-loader';
import { ConsoleLogger } from '../core/error-handling';

const logger = new ConsoleLogger('knowledge-rerank');

/**
 * Bounded latency budget for a single rerank call (design.md Decision 2).
 * Not an environment variable — this is an internal latency budget, not a
 * deployment-time tunable.
 *
 * Raised 5000 -> 15000 (2026-09-13): confirmed live against a real deployed
 * pod, this call reliably completes in ~2s when invoked directly against
 * the configured AI provider outside the cluster, but consistently missed
 * the original 5000ms budget from inside CI's resource-constrained nlp-ms
 * pod (reproduced twice in a row, not a one-off flake — see
 * openspec/changes/archive/2026-09-15-okf-hybrid-retrieval-reranking/design.md's Risks
 * section).
 *
 * Raised again 15000 -> 30000 (2026-09-13, same day): still missed the
 * 15000ms budget in CI run 34749049915's base-group-1 job — the sibling
 * rerank test one line above in the same file completed its own rerank
 * call successfully in that same run (test total 18753ms, within budget),
 * while this test's total rose to 23824ms and missed rerankScore, a
 * marginal overrun consistent with the same CPU-contended-node cause
 * (this test file's `describe.concurrent` runs 9+ sibling describe blocks,
 * several with real embedding/AI calls, against a 2-vCPU CI node also
 * hosting Qdrant/CNPG/ingress/nlp-ms — see the resource-preflight log line
 * `run-integration-tests.sh` prints: "2000m CPU ... allocatable"), not a
 * new or different failure mode. 30000ms keeps this well short of this
 * test's own 90000ms Vitest timeout while giving materially more headroom
 * than the previous bump provided.
 */
export const RERANK_TIMEOUT_MS = 30000;

/**
 * Maximum candidate-set size (driven by the caller's `limit`) that reranking
 * will run against (design.md Decision 5). When a caller's `limit` exceeds
 * this cap, `searchKnowledgeBase()` skips reranking entirely for that
 * call -- no AI provider call is made at all -- rather than either
 * truncating the caller's requested result count or mixing reranked and
 * un-reranked chunks in one response.
 */
export const RERANK_CANDIDATE_CAP = 20;

/**
 * A candidate chunk to be reranked against a query.
 */
export interface RerankCandidate {
  id: string;
  content: string;
}

/**
 * A candidate as the rerank prompt shows it: under a short per-request key
 * instead of its chunk id (GitHub issue #348). `id` stays here, never in the
 * prompt, so the AI's answer can be mapped back.
 */
interface KeyedCandidate {
  key: string;
  id: string;
  content: string;
}

/**
 * Gives each candidate the short key the AI sees and answers with: `c1` for
 * the first candidate, `c2` for the second, and so on (GitHub issue #348).
 * The prompt used to show each chunk's full UUID and ask the AI to copy it
 * back; copying ten UUIDs exactly is where the model slipped, and one wrong
 * character failed the whole rerank under Decision 3. Keys are numbered per
 * call, so they mean nothing outside the call that made them.
 */
function keyCandidates(candidates: RerankCandidate[]): KeyedCandidate[] {
  return candidates.map((candidate, index) => ({
    key: `c${index + 1}`,
    id: candidate.id,
    content: candidate.content,
  }));
}

/**
 * Rerank `candidates` against `query` using `aiProvider`.
 *
 * The prompt lists the candidates under short per-request keys (`c1`..`cN`,
 * in `candidates` order) rather than their ids, and the AI answers with those
 * keys (GitHub issue #348); see {@link keyCandidates}.
 *
 * Returns a `Map` of candidate id -> relevance score (`[0, 1]`) on success,
 * or `null` on ANY failure — timeout, provider error/rejection, or a
 * response that fails exact validation against the set of keys the prompt
 * gave (design.md Decision 3, applied to the keys: no missing/duplicate/
 * unknown key, every score a finite number in `[0, 1]`). A chunk id echoed
 * back in place of its key is an unknown key. There is deliberately no
 * partial-credit path; any validation failure is treated identically to a
 * hard failure.
 *
 * Short-circuits to `null` without calling the AI provider at all when
 * there are 0 or 1 candidates — nothing to reorder (design.md Risk 1).
 *
 * When {@link RERANK_TIMEOUT_MS} elapses the in-flight provider call is
 * aborted through the `abortSignal` option of `AIProvider.sendMessage`
 * (GitHub issue #242, item 3). A provider that ignores the signal still runs
 * on; the timeout ends the wait and returns `null` either way.
 */
export async function rerankCandidates(
  query: string,
  candidates: RerankCandidate[],
  aiProvider: AIProvider
): Promise<Map<string, number> | null> {
  if (candidates.length <= 1) {
    return null;
  }

  const keyed = keyCandidates(candidates);

  let responseContent: string;
  try {
    // loadPrompt() is inside this try (not called before it) so a missing,
    // unreadable, or Handlebars-compile-failing prompt also fails open
    // instead of throwing out of rerankCandidates and turning a previously
    // successful KB query into an error (CR-001, codex review, PR #129).
    // Only the key and the content reach the prompt: with no chunk id in
    // front of it, the AI has no id to copy back (GitHub issue #348).
    const prompt = loadPrompt('knowledge-rerank', {
      query,
      candidates: keyed.map(({ key, content }) => ({ key, content })),
    });
    // One controller per call (GitHub issue #242, item 3): the timeout aborts
    // it so a provider that honors the signal stops the in-flight call instead
    // of running on (and costing money) after the search has moved on. It is
    // aborted by the timeout only -- a call that settles first is never aborted.
    const controller = new AbortController();
    responseContent = await raceWithTimeout(
      aiProvider
        .sendMessage(prompt, 'knowledge-rerank', undefined, { abortSignal: controller.signal })
        .then((response) => response.content),
      RERANK_TIMEOUT_MS,
      () => controller.abort()
    );
  } catch (error) {
    // Covers prompt load/compile failure, a timeout (the timeout sentinel
    // rejects the race), and any AI provider error/rejection — all are
    // treated identically per design.md Decision 3: fail open, never throw.
    logger.warn('Knowledge reranking failed - falling back to vector-similarity order', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return null;
  }

  let parsed: unknown[];
  try {
    parsed = extractJsonArrayFromAIResponse(responseContent);
  } catch (error) {
    logger.warn('Knowledge reranking failed - unparseable AI response, falling back to vector-similarity order', {
      reason: error instanceof Error ? error.message : String(error),
    });
    return null;
  }

  const { scores, failureReason } = validateAndBuildScoreMap(parsed, keyed);
  if (!scores) {
    // spec.md: "A reranking failure SHALL be logged but SHALL NOT be
    // surfaced as a query error to the caller" (CR-002, codex review, PR
    // #129) -- every fail-open path here previously returned null silently.
    // `failureReason` and a bounded response preview were added after this
    // exact class of failure (semantically-invalid-but-valid-JSON response)
    // occurred live in CI 4 times in one session with zero diagnostic
    // detail beyond "validation failed" -- every other fail-open path
    // (provider error, timeout, unparseable JSON) already logged a real
    // `error.message`; this was the one path that didn't.
    logger.warn('Knowledge reranking failed - AI response failed validation, falling back to vector-similarity order', {
      reason: failureReason,
      candidateCount: candidates.length,
      responsePreview: responseContent.slice(0, 500),
    });
  }
  return scores;
}

/**
 * Races `promise` against a timeout of `timeoutMs`. If the timeout wins, the
 * returned promise rejects with the "timed out" error FIRST, and only then is
 * `onTimeout` called (the caller aborts the provider call there). The order
 * matters: a provider that honors the abort signal rejects its own promise
 * with an abort error, and that late rejection must not be the reason the
 * caller logs -- the race has already settled with the timeout error.
 *
 * The race stays as the backstop for a provider that ignores the abort signal
 * (design.md Decision 2; GitHub issue #242, item 3): the wait still ends at the
 * timeout and the caller still fails open, but such a provider's call keeps
 * running -- aborting is a request, not a guarantee. The timer is cleared as
 * soon as `promise` settles, so a call that finishes in time never fires
 * `onTimeout` and no timer is left armed.
 */
function raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Reranking timed out after ${timeoutMs}ms`));
      onTimeout?.();
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * Result of {@link validateAndBuildScoreMap}: either a valid score `Map`, or
 * `scores: null` with a human-readable `failureReason` describing exactly
 * which validation rule the response violated (for the caller's diagnostic
 * log — see the CR-002/session-2026-09-16 comment at that call site).
 */
interface ScoreValidationResult {
  scores: Map<string, number> | null;
  failureReason?: string;
}

/**
 * Maximum length of any single response-derived value embedded in a
 * `failureReason` string (CR-001, codex review, PR #139). `parsed` is
 * untrusted AI-response content -- `JSON.stringify(entry)`/`id`/`score`
 * here are attacker/model-controlled and were previously interpolated into
 * `failureReason` with no bound, defeating the `responsePreview` bound
 * already applied at the `rerankCandidates()` call site and risking log
 * flooding or persisting arbitrary candidate/model content.
 */
const MAX_LOGGED_VALUE_LENGTH = 200;

/**
 * Renders `value` for inclusion in a `failureReason` string, truncated to
 * {@link MAX_LOGGED_VALUE_LENGTH}. Strings are used as-is (not re-quoted);
 * everything else is JSON-serialized first, falling back to `String(value)`
 * for `undefined` (a missing object property, e.g. an entry with no
 * `score` key at all) and other values `JSON.stringify` itself renders as
 * `undefined` (functions, symbols) -- `JSON.stringify` returns the
 * `undefined` *value*, not a string, for these, which previously made this
 * function throw instead of failing open (CR-003, codex review, PR #139).
 */
function boundedPreview(value: unknown): string {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value) ?? String(value);
  return serialized.length > MAX_LOGGED_VALUE_LENGTH
    ? `${serialized.slice(0, MAX_LOGGED_VALUE_LENGTH)}...(truncated)`
    : serialized;
}

/**
 * Validates a parsed rerank response is an exact match against the set of
 * keys the prompt gave (design.md Decision 3, applied to the short keys of
 * GitHub issue #348) and, if so, maps each key back to its chunk id and
 * builds the id -> score `Map`. Returns `scores: null` on any violation, with
 * a `failureReason` identifying which rule failed.
 *
 * Each entry's `id` must be exactly one of the keys (`c1`..`cN`): a chunk id,
 * a different case, padding or any other spelling is an unknown key. No key
 * may appear twice and none may be missing.
 */
function validateAndBuildScoreMap(
  parsed: unknown[],
  keyed: KeyedCandidate[]
): ScoreValidationResult {
  if (!Array.isArray(parsed)) {
    return { scores: null, failureReason: `response is not a JSON array: ${boundedPreview(parsed)}` };
  }

  const idByKey = new Map(keyed.map((candidate) => [candidate.key, candidate.id]));
  const scoreByKey = new Map<string, number>();

  for (const entry of parsed) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      Array.isArray(entry)
    ) {
      return { scores: null, failureReason: `entry is not a plain {id, score} object: ${boundedPreview(entry)}` };
    }

    const { id: key, score } = entry as { id?: unknown; score?: unknown };

    if (typeof key !== 'string') {
      return { scores: null, failureReason: `entry has a missing or non-string "id": ${boundedPreview(entry)}` };
    }

    if (!idByKey.has(key)) {
      return {
        scores: null,
        failureReason: `entry has key "${boundedPreview(key)}", not one of the keys c1..c${keyed.length}`,
      };
    }

    if (scoreByKey.has(key)) {
      return { scores: null, failureReason: `duplicate entry for candidate key "${key}"` };
    }

    if (typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > 1) {
      return {
        scores: null,
        failureReason: `candidate key "${key}" has an invalid score (expected a finite number in [0, 1]): ${boundedPreview(score)}`,
      };
    }

    scoreByKey.set(key, score);
  }

  if (scoreByKey.size !== idByKey.size) {
    // Name each missing key with the chunk it stands for: a key alone means
    // nothing outside this call.
    const missing = keyed
      .filter((candidate) => !scoreByKey.has(candidate.key))
      .map((candidate) => `${candidate.key} (chunk ${candidate.id})`);
    return { scores: null, failureReason: `response is missing score(s) for candidate key(s): ${missing.join(', ')}` };
  }

  const scores = new Map<string, number>();
  for (const candidate of keyed) {
    scores.set(candidate.id, scoreByKey.get(candidate.key) as number);
  }
  return { scores };
}
