/**
 * Memoized live resolution for integration files that read the same resolution from several
 * concurrent tests (OpenSpec change harden-location-gate-message-test, design D1, introduced in
 * PR #181; shared by state-dispatch-withheld-in-gating-warnings, PR #186).
 *
 * Both intent-resolution-location-gate-messages.test.ts and
 * intent-resolution-gating-warning-messages.test.ts carried the same Map, `resolve()` and
 * `warningsWithReason()` block, which SonarCloud counted as duplicated new code (the repository's
 * new-code duplication gate is 3%). They now share this module.
 *
 * createMemoizedResolver returns `resolve(intent)`:
 *   - one live POST per distinct intent string, whatever the number of callers;
 *   - concurrent callers get the same in-flight promise, so the tests on one input cannot
 *     disagree with each other and the file makes one call per input;
 *   - it resolves to the response's `data.result`, the public resolution, and that object is
 *     shared: treat it as read-only (filter and read it, never mutate it);
 *   - a request that rejects is memoized as the rejected promise, so every test on that input
 *     reports the same failure instead of issuing a second live call.
 * The memo lives in the closure, so it is per describe block (call it inside the describe, after
 * `new IntegrationTest()`), and the intent is the memo key, verbatim: pass the same frozen
 * constant from every test.
 *
 * This module does not classify or retry failures; AI-path failures are reported by
 * expectAiPathRan (helpers/ai-path-guard.ts), which the caller runs on the resolved result.
 *
 * Dependency-free: `integrationTest` is typed structurally (only `httpClient.post` is used) so
 * the real IntegrationTest, whose base URL, Host header and auth header stay exactly as the
 * files used before, is passed straight in.
 */

/** The public resolution (`data.result`): untyped JSON that the tests probe field by field. */
export type ResolutionResult = any;

/** One entry of a resolution's `warnings` array. */
export interface ResolutionWarning {
  reason?: string;
  [key: string]: unknown;
}

export interface ResolutionHttpClient {
  httpClient: { post(path: string, body?: unknown): Promise<unknown> };
}

export function createMemoizedResolver(
  integrationTest: ResolutionHttpClient,
  url: string
): (intent: string) => Promise<ResolutionResult> {
  const resolutions = new Map<string, Promise<ResolutionResult>>();

  return function resolve(intent: string): Promise<ResolutionResult> {
    let pending = resolutions.get(intent);
    if (!pending) {
      pending = integrationTest.httpClient
        .post(url, { intent, submit: true })
        .then((response) => (response as { data?: { result?: ResolutionResult } } | undefined)?.data?.result);
      resolutions.set(intent, pending);
    }
    return pending;
  };
}

/** The warnings of a resolution result whose `reason` is `reason` (empty when there are none). */
export function warningsWithReason(result: ResolutionResult, reason: string): ResolutionWarning[] {
  return (result?.warnings ?? []).filter((w: ResolutionWarning) => w.reason === reason);
}
