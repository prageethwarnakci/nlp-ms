/**
 * The two controlled outcomes of a concurrent ingest of one uri
 *
 * GitHub issue #246, OpenSpec change guard-concurrent-kb-ingest-versions (design D3, D4).
 * A tiny module with no dependencies on purpose: the ingest core, the Job runner, the worker,
 * `manageKnowledge` and the REST layer all need the same codes, and the worker and runner
 * must not pull the embedding and plugin machinery of the ingest core in for them. (It imports the messages of
 * knowledge-ingestion-limits.ts, a module of constants and string builders that depends on nothing either.)
 */
import {
  annotationTooLargeMessage,
  contentHoldsNulMessage,
  contentTooLargeMessage,
  metadataTooLargeMessage,
  uriHoldsNulMessage,
  uriTooLargeMessage,
} from './knowledge-ingestion-limits';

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

/**
 * The code of an ingest whose own input is refused (too large, too short, or holding a U+0000): the content check's refusal
 * and, in Job mode, the runner's refusal of a request a Job cannot carry (GitHub issues #617, #629). A failed result that
 * carries it is answered 400.
 */
export const INGEST_INVALID_CONTENT = 'INVALID_CONTENT';

/**
 * The code of an ingest the server refuses because it is already waiting on the most ingest Jobs it allows at once (GitHub issue #621, OpenSpec
 * change cap-concurrent-ingest-jobs). The runner refuses it before any Job is created, so nothing was stored and the caller can retry.
 * A failed result that carries it is answered 503 with a `Retry-After` header.
 */
export const INGEST_BUSY = 'INGEST_BUSY';

/**
 * What `Retry-After` tells a caller refused for the cap, in seconds. A hint, not a measurement: a slot frees when any ingest of the
 * server process ends, and an ingest takes seconds to minutes (a 5 s poll, a pod to start).
 */
export const INGEST_BUSY_RETRY_AFTER_SECONDS = 30;

/**
 * The message of every INGEST_BUSY answer: fixed text that names the chart value, says that nothing was stored and no Job was created,
 * and says to retry. It holds no number and no part of the request, and the result's own text is never used in its place.
 */
export const INGEST_BUSY_MESSAGE =
  'The server is already running the most knowledge ingests it allows at once (knowledge.ingestionJob.maxConcurrent). ' +
  'Nothing was stored and no Job was created; retry the ingest after a short wait.';

/**
 * The only fields of an INGEST_BUSY result that a caller is given beside its fixed message: the two whole numbers of the refusal. The
 * one list of the names: the REST schema of this error (`KnowledgeIngestBusyErrorSchema` in src/interfaces/schemas/knowledge.ts)
 * describes these, and a unit test compares the two so they cannot drift.
 */
export const INGEST_BUSY_DETAIL_KEYS = ['maxConcurrent', 'retryAfterSeconds'] as const;

/**
 * The only fields of an INVALID_CONTENT result that a caller is given beside its message: whole numbers (sizes, and the position
 * of a U+0000), never text of the request (GitHub issue #617, design D3). The one list of the names: the REST schema of this error
 * (`KnowledgeIngestInvalidContentErrorSchema` in src/interfaces/schemas/knowledge.ts) describes these and the two character
 * limits of the content check, and a unit test compares the two so they cannot drift. `metadataBytes` and `uriBytes` are the sizes
 * of the metadata and the uri when one of them is the input that was too large, each beside its own `maxBytes`.
 * `contentNulIndex` and `uriNulIndex` are where the first U+0000 of the content or the uri is (GitHub issue #629).
 */
export const INVALID_CONTENT_DETAIL_KEYS = [
  'contentLength',
  'contentBytes',
  'metadataBytes',
  'uriBytes',
  'maxBytes',
  'annotationBytes',
  'maxAnnotationBytes',
  'contentNulIndex',
  'uriNulIndex',
] as const;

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
const isPositiveCount = (value: unknown): value is number => isCount(value) && value > 0;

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
  /**
   * The HTTP status the REST API answers: 409 for a conflict, 400 for a refused request size (INVALID_CONTENT), 503 for an ingest
   * refused because the server is already waiting on the most ingest Jobs it allows (INGEST_BUSY), else 500.
   */
  status: 400 | 409 | 500 | 503;
  /** The REST error code: the conflict code, `INVALID_CONTENT`, `INGEST_BUSY`, or `INGEST_ERROR` for every other failure. */
  code: string;
  message: string;
  details: unknown;
  /**
   * The seconds of the `Retry-After` header the REST API sets, for INGEST_BUSY only (no other classification has the field): the
   * result's own number when it is a positive whole number, else INGEST_BUSY_RETRY_AFTER_SECONDS.
   */
  retryAfterSeconds?: number;
}

/** What a failed ingest's message is when the result gives none (and, for INVALID_CONTENT, when its numbers name no size). */
const INGEST_FAILED_MESSAGE = 'Ingest failed';

/**
 * The message of an INVALID_CONTENT answer, built from the allow-listed numbers with the message functions the refusals use, so
 * a REST caller reads the same words as an MCP caller (GitHub issue #617, audit AU-002). A position of a U+0000 names the
 * input that holds one. Otherwise keyed by which size detail is present, with the limit it was measured against: `metadataBytes` and `maxBytes`, `uriBytes` and `maxBytes`, `annotationBytes` and
 * `maxAnnotationBytes`, then `contentBytes` and `maxBytes` (the annotation refusal carries `contentBytes` too, so it comes first).
 * A size without its limit, or no size at all, is the fixed text. Nothing of the result's own text is used: only server-written
 * results carry this code today, but one that forwarded a dependency's error object would otherwise put its text in a 400, which
 * the conflict branch never does (GitHub issue #480).
 */
function invalidContentMessage(details: Record<string, number>): string {
  if (details.contentNulIndex !== undefined) return contentHoldsNulMessage();
  if (details.uriNulIndex !== undefined) return uriHoldsNulMessage();
  if (details.metadataBytes !== undefined && details.maxBytes !== undefined) return metadataTooLargeMessage(details.maxBytes);
  if (details.uriBytes !== undefined && details.maxBytes !== undefined) return uriTooLargeMessage(details.maxBytes);
  if (details.annotationBytes !== undefined && details.maxAnnotationBytes !== undefined) {
    return annotationTooLargeMessage(details.maxAnnotationBytes);
  }
  if (details.contentBytes !== undefined && details.maxBytes !== undefined) return contentTooLargeMessage(details.maxBytes);
  return INGEST_FAILED_MESSAGE;
}

/**
 * Decide how the REST API reports a failed ingest. Pure, so the decision is unit-testable
 * without the REST handler. Only the two conflict codes (409), `INVALID_CONTENT` (400) and `INGEST_BUSY` (503) are echoed
 * into the response code; any other `error.code` is not (it stays `INGEST_ERROR`, HTTP 500, as before).
 * An INVALID_CONTENT result passes on the whole-number sizes in INVALID_CONTENT_DETAIL_KEYS and a message built from them
 * (invalidContentMessage), never its own text (GitHub issue #617, audit AU-002): nothing else of the result is echoed, as for a
 * conflict (GitHub issue #480). An INGEST_BUSY result is answered with the fixed message and the two positive whole numbers of
 * INGEST_BUSY_DETAIL_KEYS, and the seconds for `Retry-After` (GitHub issue #621).
 */
export function classifyIngestFailure(result: { success?: boolean; error?: unknown }): IngestFailureClassification {
  const error = result.error as { message?: string; code?: unknown } | string | undefined;
  const code = typeof error === 'object' && error !== null ? error.code : undefined;
  const message =
    (typeof error === 'object' && error !== null ? error.message : undefined) ||
    (typeof error === 'string' ? error : undefined) ||
    INGEST_FAILED_MESSAGE;

  if (isIngestConflictCode(code)) {
    // The result's own message and fields are not echoed (GitHub issue #480): the payload is the narrowed one.
    const payload = narrowIngestConflict(code, error);
    return { conflict: true, status: 409, code, message: payload.message, details: payload.details };
  }
  if (code === INGEST_INVALID_CONTENT) {
    const raw = error as Record<string, unknown>;
    const details: Record<string, number> = {};
    for (const key of INVALID_CONTENT_DETAIL_KEYS) {
      const value = raw[key];
      if (isCount(value)) details[key] = value;
    }
    return {
      conflict: false,
      status: 400,
      code,
      message: invalidContentMessage(details),
      details: Object.keys(details).length > 0 ? details : undefined,
    };
  }
  if (code === INGEST_BUSY) {
    // The result's own message and fields are not echoed: the message is the fixed one, and the numbers are those of the allow-list
    // that are positive whole numbers (a cap and a wait are never 0, and a number that is not one is not worth echoing).
    const raw = error as Record<string, unknown>;
    const details: Record<string, number> = {};
    for (const key of INGEST_BUSY_DETAIL_KEYS) {
      const value = raw[key];
      if (isPositiveCount(value)) details[key] = value;
    }
    return {
      conflict: false,
      status: 503,
      code,
      message: INGEST_BUSY_MESSAGE,
      details: Object.keys(details).length > 0 ? details : undefined,
      retryAfterSeconds: details.retryAfterSeconds ?? INGEST_BUSY_RETRY_AFTER_SECONDS,
    };
  }
  return { conflict: false, status: 500, code: 'INGEST_ERROR', message, details: error };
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
