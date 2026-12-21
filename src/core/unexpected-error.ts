/**
 * Unexpected Error
 *
 * The controlled answer to an exception a tool or route handler did not expect (GitHub issue #375). The caller gets a
 * fixed message that names the requestId; the exception's text goes to the server log only.
 *
 * An exception's text is not the caller's to see: it can carry a file path on the server, an upstream's response body,
 * or a credential-shaped value (a URL with user info, a token). CLAUDE.md's Code Review Checklist: "Validation failures
 * return controlled errors, not raw exceptions". The log line takes the text through safeErrorText, which bounds it and
 * redacts the credential shapes it knows (best effort, see that file), and carries the stack the same way, so the failure
 * can still be found from the requestId the caller was given.
 */

import type { Logger } from './error-handling';
import { safeErrorText } from './safe-error-text';

/** The longest exception text a log line carries. */
export const MAX_LOGGED_ERROR_TEXT_LENGTH = 500;

/** The longest stack a log line carries (the stack starts with the text, so it is redacted the same way). */
export const MAX_LOGGED_STACK_LENGTH = 4000;

/** The most stack frames a log line carries when it logs the frames only (issue #534; V8 keeps 10 by default). */
export const MAX_LOGGED_STACK_FRAMES = 30;

/** The longest error name a log line carries: a name is writable, so it is bounded and redacted like the text (review CR-001). */
export const MAX_LOGGED_ERROR_NAME_LENGTH = 100;

/**
 * The message a caller gets for an exception the handler did not expect: what failed and the requestId, nothing of the
 * exception itself. `action` is a fixed phrase written by the caller of this function ("resolving the intent").
 */
export function unexpectedErrorMessage(action: string, requestId: string): string {
  return `An unexpected error occurred while ${action} (requestId ${requestId})`;
}

/**
 * Log an unexpected exception at error level: `message`, `data`, and the exception's name, text and stack, each bounded and
 * redacted. No error object is passed to the logger, so it does not serialize the raw message and stack itself. Never
 * throws, whatever was thrown and whatever the logger does (review CR-002): it runs inside a catch whose fixed answer must
 * still go out, and a logger that throws has nowhere else to report to.
 */
export function logUnexpectedError(logger: Logger, message: string, error: unknown, data: Record<string, unknown> = {}): void {
  try {
    logger.error(message, undefined, { ...data, ...describeError(error) });
  } catch {
    // The logger threw: nothing more can be done here, and the caller still answers.
  }
}

/**
 * The class name a warn line carries beside a fixed message, bounded and redacted like the name logUnexpectedError logs
 * (issue #473): `error.name` for an Error, `typeof error` for anything else. A name is writable, so it is cut to
 * MAX_LOGGED_ERROR_NAME_LENGTH, put on one line and redacted. Never throws, whatever was thrown: a revoked proxy (on which
 * `instanceof` throws) is named by its type, and an Error whose `name` getter or `toString` throws is named `Error`.
 */
export function boundedErrorClass(error: unknown): string {
  // `typeof` never throws, not even on a revoked proxy; `instanceof` on one does.
  let errorClass: string = typeof error;
  try {
    if (error instanceof Error) {
      errorClass = 'Error';
      errorClass = safeErrorText(String(error.name), MAX_LOGGED_ERROR_NAME_LENGTH);
    }
  } catch {
    // A revoked proxy, or a throwing `name` getter: what was read before it stays.
  }
  return errorClass;
}

function describeError(error: unknown): { errorName: string; errorText: string; stack?: string } {
  // `typeof` never throws, not even on a revoked proxy; `instanceof` on one does.
  let errorName: string = typeof error;
  let stack: string | undefined;
  try {
    if (error instanceof Error) {
      errorName = 'Error';
      errorName = safeErrorText(String(error.name), MAX_LOGGED_ERROR_NAME_LENGTH);
      if (typeof error.stack === 'string') {
        stack = safeErrorText(error.stack, MAX_LOGGED_STACK_LENGTH);
      }
    }
  } catch {
    // A revoked proxy, or a throwing `name` or `stack` getter: what was read before it stays.
  }
  // safeErrorText never throws (an unreadable value gives `[unprintable error]`).
  return { errorName, errorText: safeErrorText(error, MAX_LOGGED_ERROR_TEXT_LENGTH), ...(stack ? { stack } : {}) };
}
