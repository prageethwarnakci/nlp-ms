/**
 * GitHub Copilot retry rule (GitHub issue #329, OpenSpec change retry-copilot-embedding-403).
 *
 * api.githubcopilot.com returns a generic 403 "unauthorized: not authorized to use this Copilot feature" intermittently
 * across every model tested (30-70% single-request success rate observed, not tied to any model or routing path). It is
 * transient backend flakiness, not a real authorization failure, and the AI SDK marks it isRetryable: false (it retries
 * only 408, 409, 429 and 5xx), so the SDK's own maxRetries never retries it. Sending the raw request again, below the
 * SDK's error classification, is the only thing that recovers it. 401 is retried too: on the chat path the credential
 * is re-resolved for each attempt and may have been refreshed externally.
 *
 * One rule, used by both Copilot paths so they cannot drift:
 *  - the chat path: the `copilot` AI provider's copilotFetch (vercel-provider.ts), which adds the token, the Copilot
 *    headers and a timeout to each attempt;
 *  - the embedding path: the `openai` embedding provider when its base URL is a Copilot endpoint (embedding-service.ts),
 *    where a recovered 403 must not count toward the embedding circuit breaker.
 */

/** The statuses sent again. Any other status, a success included, is returned at once. */
export const COPILOT_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([401, 403]);

/** Attempts in all: 1 initial + 2 retries. */
export const COPILOT_MAX_ATTEMPTS = 3;

/**
 * Call `send` (one attempt of the request) until it answers a status other than 401 or 403, or COPILOT_MAX_ATTEMPTS
 * attempts have been made, and return the last response. The body of every response it discards is drained first, so
 * the connection can be reused. An error `send` throws (a network failure, an abort) is not retried.
 */
export async function retryCopilotAuthStatuses(send: () => Promise<Response>): Promise<Response> {
  let response = await send();
  for (let attempt = 2; attempt <= COPILOT_MAX_ATTEMPTS && COPILOT_RETRYABLE_STATUSES.has(response.status); attempt++) {
    await response.text().catch(() => {});
    response = await send();
  }
  return response;
}

/**
 * Whether `baseURL` is a GitHub Copilot endpoint: it parses as a URL whose host is githubcopilot.com or a subdomain of
 * it (api.githubcopilot.com, api.business.githubcopilot.com, ...). Anything else, an unparsable or missing URL included,
 * is not.
 */
export function isCopilotEndpoint(baseURL: string | undefined): boolean {
  if (!baseURL) return false;
  let hostname: string;
  try {
    hostname = new URL(baseURL).hostname;
  } catch {
    return false;
  }
  return hostname === 'githubcopilot.com' || hostname.endsWith('.githubcopilot.com');
}
