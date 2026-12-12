/**
 * The two controlled outcomes of a concurrent ingest of one uri
 *
 * GitHub issue #246, OpenSpec change guard-concurrent-kb-ingest-versions (design D3, D4).
 * A tiny module with no dependencies on purpose: the ingest core, the Job runner, the worker,
 * `manageKnowledge` and the REST layer all need the same codes, and the worker and runner
 * must not pull the embedding and plugin machinery of the ingest core in for them.
 */

/**
 * The ingest lost its claim of a version on every attempt (a concurrent ingest of the same uri
 * kept claiming the version it derived). Nothing was stored. The caller can retry.
 */
export const INGEST_VERSION_CONFLICT = 'INGEST_VERSION_CONFLICT';

/**
 * The ingest stored its whole document, then found that a concurrent ingest of the same uri
 * that claimed a later version had already completed and is the current version. The document
 * is kept as a retired version (a rollback can restore it). The caller can submit it again.
 */
export const INGEST_SUPERSEDED = 'INGEST_SUPERSEDED';

export type IngestConflictCode = typeof INGEST_VERSION_CONFLICT | typeof INGEST_SUPERSEDED;

export function isIngestConflictCode(value: unknown): value is IngestConflictCode {
  return value === INGEST_VERSION_CONFLICT || value === INGEST_SUPERSEDED;
}

/**
 * The text a caller gets as the `message` of each conflict, instead of the failed result's own (GitHub issue #480). The
 * result's message is text from below the server (in job mode, whatever the worker printed), so it is never copied; the
 * version numbers it used to carry are in the details.
 */
export const INGEST_CONFLICT_MESSAGES: Record<IngestConflictCode, string> = {
  [INGEST_VERSION_CONFLICT]:
    'Could not claim a version for this document: other ingests of the same uri claimed the version it derived on every attempt. ' +
    'Nothing was stored; retry the ingest.',
  [INGEST_SUPERSEDED]:
    'This document was stored, but a concurrent ingest or a rollback of the same uri made another version current. ' +
    'Submit the document again if it should replace the current version; the details give its version and the current one.',
};

/** What a caller gets for a conflict: the fixed message, and the details that go in the error payload. */
export interface IngestConflictPayload {
  message: string;
  details: Record<string, unknown>;
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * Build the payload a caller gets for a conflict from the failed result's code and an allow-list of its fields
 * (GitHub issue #480, OpenSpec change bound-kb-ingest-conflict-409-payload). `message` is the fixed text of the code, and
 * `details` has `message`, `operation` and `code`, plus `version`, `currentVersion` and `attempts` (non-negative safe
 * integers), `retired` (a boolean) and `error` (a copy of `message`, job mode's own key) only when the result's value has
 * that type. Nothing else of the result is copied: not its message, not its `uri`, not any field a worker adds. Idempotent,
 * so a payload narrowed again is the same, and it never throws, whatever `error` is.
 */
export function narrowIngestConflict(code: IngestConflictCode, error: unknown): IngestConflictPayload {
  const raw = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};
  const message = INGEST_CONFLICT_MESSAGES[code];
  const details: Record<string, unknown> = { message, operation: 'ingest', code };
  for (const key of ['version', 'currentVersion', 'attempts']) {
    if (isCount(raw[key])) details[key] = raw[key];
  }
  if (typeof raw.retired === 'boolean') details.retired = raw.retired;
  if (typeof raw.error === 'string') details.error = message;
  return { message, details };
}

/**
 * A failed ingest result that carries one of the two codes, rethrown by the Job runner so the
 * code and the details survive the trip from the worker pod to the caller. `details` is the
 * narrowed payload of `narrowIngestConflict` (`message`, `operation`, `code`, and the typed
 * `version`, `currentVersion`, `retired`, `attempts`), never the worker's whole error object.
 */
export class KnowledgeIngestionConflictError extends Error {
  constructor(
    message: string,
    public readonly code: IngestConflictCode,
    public readonly details: Record<string, unknown>
  ) {
    super(message);
    this.name = 'KnowledgeIngestionConflictError';
  }
}

export interface IngestFailureClassification {
  /** The failure is one of the two controlled conflicts: the REST API answers 409. */
  conflict: boolean;
  /** The REST error code: the conflict code, or `INGEST_ERROR` for every other failure. */
  code: string;
  message: string;
  details: unknown;
}

/**
 * Decide how the REST API reports a failed ingest. Pure, so the decision is unit-testable
 * without the REST handler. Only the two conflict codes are echoed into the response code;
 * any other `error.code` is not (it stays `INGEST_ERROR`, HTTP 500, as before).
 */
export function classifyIngestFailure(result: { success?: boolean; error?: unknown }): IngestFailureClassification {
  const error = result.error as { message?: string; code?: unknown } | string | undefined;
  const code = typeof error === 'object' && error !== null ? error.code : undefined;
  const message =
    (typeof error === 'object' && error !== null ? error.message : undefined) ||
    (typeof error === 'string' ? error : undefined) ||
    'Ingest failed';

  if (isIngestConflictCode(code)) {
    // The result's own message and fields are not echoed (GitHub issue #480): the payload is the narrowed one.
    const payload = narrowIngestConflict(code, error);
    return { conflict: true, code, message: payload.message, details: payload.details };
  }
  return { conflict: false, code: 'INGEST_ERROR', message, details: error };
}

/**
 * A failed ingest result as it may leave `manageKnowledge`: a conflict becomes a failure whose error is the narrowed payload
 * (direct mode, where the core's result is returned; job mode's conflict error already holds it), any other result is
 * returned as it is, the same object.
 */
export function narrowIngestConflictResult<T extends { success?: boolean; error?: unknown }>(
  result: T
): T | { success: false; error: Record<string, unknown> } {
  const failure = classifyIngestFailure(result);
  return failure.conflict ? { success: false, error: failure.details as Record<string, unknown> } : result;
}
