/**
 * The size limits of a Job-mode knowledge ingest, and the one definition of "Job mode"
 *
 * GitHub issue #617, OpenSpec change ingest-job-content-byte-limit (design D1, D2, D3).
 * A tiny module with no dependencies on purpose, like knowledge-ingest-conflict.ts: the shared content check
 * (src/interfaces/request-limits.ts) and the Job runner need the same numbers, and the check must not import the runner's
 * plugin machinery to get them.
 *
 * A Job-mode ingest carries the request in environment values of the Job's one container. The kernel takes at most 131,072
 * bytes for one environment string (`NAME=value` and its terminating NUL, MAX_ARG_STRLEN on 4 KiB pages), so a value that is
 * longer makes a pod that cannot start (`StartError`), and the Job fails some seconds later with no reason the caller can act
 * on. Each limit here is derived from the variable's name, so renaming the variable keeps it right.
 */

/** The most bytes one environment string takes in all: the name, the "=", the value and the NUL (MAX_ARG_STRLEN). */
export const ENV_STRING_MAX_BYTES = 131_072;

/** The environment variables the Job's container carries the request in (the worker reads them: src/jobs/knowledge-ingest-worker.ts). */
export const KNOWLEDGE_INGESTION_URI_ENV = 'KNOWLEDGE_INGESTION_URI';
export const KNOWLEDGE_INGESTION_CONTENT_ENV = 'KNOWLEDGE_INGESTION_CONTENT';
export const KNOWLEDGE_INGESTION_METADATA_ENV = 'KNOWLEDGE_INGESTION_METADATA';

/** The most bytes the value of the environment variable `name` takes: the string's cap less the name, the "=" and the NUL. */
export function envValueMaxBytes(name: string): number {
  return ENV_STRING_MAX_BYTES - Buffer.byteLength(name) - 2;
}

/** The most UTF-8 bytes of content a Job-mode ingest accepts (131,043 for KNOWLEDGE_INGESTION_CONTENT). */
export const JOB_CONTENT_MAX_BYTES = envValueMaxBytes(KNOWLEDGE_INGESTION_CONTENT_ENV);

/** The most bytes all annotations of one Kubernetes object may total (the API server's `TotalAnnotationSizeLimitB`). */
export const JOB_ANNOTATION_MAX_BYTES = 262_144;

/**
 * Whether knowledge ingestion runs as a Kubernetes Job (`KNOWLEDGE_INGESTION_MODE` equal to `job`; unset or empty is
 * `direct`). The one definition: the ingest handler, the shared content check and the REST route all ask it.
 */
export function isJobIngestionMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.KNOWLEDGE_INGESTION_MODE || 'direct') === 'job';
}

/** The most characters of a uri that a refusal's log line holds. */
export const REFUSAL_LOG_URI_MAX_CHARS = 2_048;

/**
 * The fields of the warning logged for a refused ingest: the request id, the uri bounded as below, and the numbers that decided
 * the refusal (GitHub issue #617, design D6, audit AU-001). A uri has no length of its own below the 64 MB body cap (the REST
 * pattern allows any length) and a refusal is cheap for a caller (one character of content is refused by the minimum rule), so
 * a line that carried the whole uri would let one request write tens of megabytes to the log. The line holds at most the first
 * REFUSAL_LOG_URI_MAX_CHARS characters of the uri (never half of a surrogate pair), and a refusal that carries `uriBytes` (the
 * uri is the input that is too large) holds that size and no uri at all. A value that is not a string is not logged. `details`
 * are the refusal's whole-number sizes; none of the request's text is ever in them, and they are copied as they are.
 */
export function ingestRefusalLogFields(requestId: string, uri: unknown, details: object): Record<string, unknown> {
  const fields: Record<string, unknown> = { requestId };
  if (typeof uri === 'string' && !('uriBytes' in details)) {
    let end = Math.min(uri.length, REFUSAL_LOG_URI_MAX_CHARS);
    // The 2,048th unit is the first half of a surrogate pair whose second half is cut off: leave it out, so no lone surrogate is written.
    if (end < uri.length) {
      const last = uri.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    }
    fields.uri = uri.slice(0, end);
  }
  return { ...fields, ...details };
}

/** "131,043 bytes": a count of bytes as the messages write it, the same on every machine. */
const bytes = (count: number): string => `${count.toLocaleString('en-US')} bytes`;

/** What a caller is told when the content is over its byte limit. Counts bytes, says so, and holds nothing of the content. */
export function contentTooLargeMessage(maxBytes: number = JOB_CONTENT_MAX_BYTES): string {
  return `Content must not exceed ${bytes(maxBytes)} (UTF-8, counted in bytes, not characters) when knowledge ingestion runs as a Job`;
}

/** What a caller is told when the metadata's JSON text is over its byte limit. */
export function metadataTooLargeMessage(maxBytes: number): string {
  return `The metadata must not exceed ${bytes(maxBytes)} of JSON text (counted in bytes, not characters) when knowledge ingestion runs as a Job`;
}

/** What a caller is told when the uri is over its byte limit. */
export function uriTooLargeMessage(maxBytes: number): string {
  return `The uri must not exceed ${bytes(maxBytes)} (UTF-8, counted in bytes, not characters) when knowledge ingestion runs as a Job`;
}

/** What a caller is told when the Job that would carry the request is over the cluster's annotation limit. */
export function annotationTooLargeMessage(maxAnnotationBytes: number = JOB_ANNOTATION_MAX_BYTES): string {
  return (
    `The Job for this document would be larger than the ${bytes(maxAnnotationBytes)} the cluster takes for a Job's annotations: ` +
    'the document and its metadata are copied into the Job, and each <, > and & takes six bytes there. Shorten the content or the metadata'
  );
}
