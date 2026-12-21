/**
 * Reading an HTTP request's Host header without trusting it (GitHub issue #365).
 */

/**
 * What a trace span (issue #365) and a log line (issue #368) record in place of a request-target that does not parse as
 * a URL. Not a path (no leading `/`), so it cannot be mistaken for one, and it records nothing the client sent.
 */
export const UNPARSEABLE_URL_PATH = '<unparseable>';

/**
 * A request's path, or its URL as it is about to be logged, unless it holds a literal `@`: then UNPARSEABLE_URL_PATH,
 * whatever its prefix (GitHub #608). An ingress may forward `//user:secret@host/path` as `/user:secret@host/path`, and
 * once the slashes are collapsed nothing tells it from a real path; a user name alone may be the credential. So every
 * log line and trace span that records a request's path goes through here. An encoded `%40` is not user info.
 */
export function withoutUserInfoPath(recorded: string): string {
  return recorded.includes('@') ? UNPARSEABLE_URL_PATH : recorded;
}

/** A character that ends an authority or adds user info to it (`/ \ ? # @`), or whitespace. */
const NOT_IN_AUTHORITY = /[\s/\\?#@]/;

/**
 * Whether a Host header value is malformed: not a host with an optional port that `new URL('http://' + host)` reads
 * whole. That is a value the URL parser refuses (a port above 65535, an unclosed IPv6 bracket, a second colon) or one
 * holding a character the parser would stop the host at or read as user info, so only part of the value would be the
 * host. RFC 9112 section 3.2 has a server answer 400 to a Host with an invalid value.
 *
 * Absent or empty is not malformed: HTTP/1.1 allows an empty Host, and Node refuses a request with no Host itself.
 * Never throws.
 */
export function isMalformedHostHeader(host: string | undefined): boolean {
  if (!host) return false;
  if (NOT_IN_AUTHORITY.test(host)) return true;
  try {
    new URL(`http://${host}`);
    return false;
  } catch {
    return true;
  }
}
