/**
 * The exception the unexpected-error tests throw (GitHub issue #375), and the checks they make on what a handler answered
 * and what it logged.
 *
 * Its text carries two markers: INTERNAL_DETAIL, a plain internal detail that the server log keeps and the caller must
 * not see, and CREDENTIAL, the password in a URL's user info, which neither the caller nor the log may see (the log goes
 * through safeErrorText, which redacts URL user info). The text is written out here, not read from the production code.
 */
import { expect } from 'vitest';
import type { Logger } from '../../../../src/core/error-handling';

export const INTERNAL_DETAIL = 'INTERNAL-DETAIL-375';
export const CREDENTIAL = 'CREDENTIAL-375';

export const CANARY_TEXT = `connect ECONNREFUSED http://kb-admin:${CREDENTIAL}@qdrant.internal:6333 (${INTERNAL_DETAIL}: /srv/nlp-ms/catalogue)`;

export function canaryError(): Error {
  return new Error(CANARY_TEXT);
}

/** Neither marker is anywhere in `answer` (a response, its JSON text, or anything JSON.stringify accepts). */
export function expectNoCanaryIn(answer: unknown): void {
  const text = typeof answer === 'string' ? answer : JSON.stringify(answer);
  expect(text).not.toContain(INTERNAL_DETAIL);
  expect(text).not.toContain(CREDENTIAL);
}

/**
 * `logger.error` was called with `message`, no error object (so the logger does not serialize the raw message and stack),
 * and fields that hold the internal detail, the error's name, `fields`, and never the credential. `errorName` is `Error`
 * for a thrown Error, and `string` for a dependency's text that arrived as data, not as an exception (GitHub issue #385).
 */
export function expectCanaryLogged(
  logger: Logger,
  message: string,
  fields: Record<string, unknown> = {},
  errorName = 'Error'
): void {
  const calls = (logger.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((call) => call[0] === message);
  expect(calls).toHaveLength(1);
  const [, error, data] = calls[0];
  expect(error).toBeUndefined();
  expect(data).toMatchObject({ ...fields, errorName, errorText: expect.stringContaining(INTERNAL_DETAIL) });
  expect(JSON.stringify(calls)).not.toContain(CREDENTIAL);
}
