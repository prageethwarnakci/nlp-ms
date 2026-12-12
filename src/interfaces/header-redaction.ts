/**
 * Redaction of credential-bearing request headers before they are logged.
 *
 * The front HTTP layer (mcp.ts) logs incoming requests at debug level. Logging
 * `req.headers` verbatim would leak credentials — `Authorization`,
 * `X-Nlp-Ms-Authorization`, and (PRD #621) the per-request `X-Nlp-Ms-Git-Token`
 * — bypassing the loader-level scrubbing. PRD #621 requires the forwarded token
 * NEVER appear in logs, so these header values are replaced with a fixed
 * placeholder before logging.
 *
 * Kept in its own module so the redaction is unit-testable without importing
 * the heavy mcp.ts server module.
 */

import { GIT_TOKEN_HEADER_LC } from './cors-headers';
import { isMalformedHostHeader } from '../core/request-target';

/** Fixed placeholder substituted for a redacted header value. */
export const REDACTED_PLACEHOLDER = '***REDACTED***';

/**
 * Lowercased names of headers whose values are credential-bearing and must be
 * redacted before logging. Node lowercases all incoming header names, so the
 * comparison is done in lowercase.
 *
 * `mcp-session-id` is in the set for a different reason (GitHub issue #406,
 * code review CR-001): it is not a credential, but it is caller-supplied, and
 * with MCP_STATELESS_FALLBACK a server serves a request that names a session it
 * does not hold, so the value is whatever the caller sent, of any length, and
 * this line is logged before any routing. The ids a server itself issues are
 * logged by their own info lines when a session starts and ends.
 */
export const SENSITIVE_HEADER_NAMES: ReadonlySet<string> = new Set([
  'authorization',
  'x-nlp-ms-authorization',
  GIT_TOKEN_HEADER_LC,
  'cookie',
  'proxy-authorization',
  'mcp-session-id',
]);

/**
 * Return a shallow copy of `headers` with the value of every credential-bearing
 * header replaced by REDACTED_PLACEHOLDER. Non-sensitive headers are preserved
 * verbatim. The input object is never mutated.
 *
 * A malformed Host value (isMalformedHostHeader) is redacted too: it can carry
 * user info before the host, which the URL parser could not separate from
 * the rest of it (GitHub issue #368). The server refuses such a request with
 * 400, but only after the debug line that logs the headers. A valid Host is
 * preserved.
 */
export function redactSensitiveHeaders(
  headers: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!headers) return {};
  const redacted: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    const lowerName = name.toLowerCase();
    redacted[name] =
      SENSITIVE_HEADER_NAMES.has(lowerName) || (lowerName === 'host' && isMalformedHost(value))
        ? REDACTED_PLACEHOLDER
        : value;
  }
  return redacted;
}

/** A Host value that is not a string (never from node:http) is treated as malformed. */
function isMalformedHost(value: unknown): boolean {
  return typeof value !== 'string' || isMalformedHostHeader(value);
}
