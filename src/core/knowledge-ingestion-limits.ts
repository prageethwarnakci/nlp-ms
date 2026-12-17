/**
 * The size limits of a Job-mode knowledge ingest, and the one definition of "Job mode"
 *
 * GitHub issue #617, OpenSpec change ingest-job-content-byte-limit (design D1, D2, D3).
 * A tiny module with no dependencies on purpose, like knowledge-ingest-conflict.ts: the shared content check
 * (src/interfaces/request-limits.ts) and the Job runner need the same numbers, and the check must not import the runner's
 * plugin machinery to get them.
 *
 * A Job-mode ingest carries the request in environment values of the Job's one container. The kernel takes at most 131,072
 * bytes for one environment string (`NAME=value` and its terminating NUL, MAX_ARG_STRLEN on 4 KiB pages), so a pod whose
 * environment holds a longer value cannot start (`StartError`), and when the cluster took the Job it fails some seconds later
 * with no reason the caller can act on (a Job whose annotation in the apply is over 262,144 bytes is refused by the cluster at
 * once instead; see JOB_ANNOTATION_MAX_BYTES). Each limit here is derived from the variable's name, so renaming the variable
 * keeps it right.
 *
 * Two more things an environment value of a Job does to the caller's text are dealt with here. Kubernetes expands `$$` and
 * `$(NAME)` in it, so each `$` is written as `$$` (escapeEnvValue) and the limits count the value as written (GitHub issue
 * #712). And a container's environment cannot hold U+0000, so a value with one is refused (GitHub issue #629).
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

/**
 * The value to put in a Job's env `value` for a caller's text. Kubernetes reads that field as a template: `$$` becomes `$`,
 * `$(NAME)` becomes the value of an earlier variable or a service variable, and, before Kubernetes 1.36, a `$` before a
 * non-ASCII character breaks that character. With every `$` written as `$$` the process gets exactly `value`, on any
 * version. (A replacer function, because `$$` in a replacement string means one `$`.)
 */
export function escapeEnvValue(value: string): string {
  return value.replaceAll('$', () => '$$');
}

/**
 * The UTF-8 bytes of `value` as the Job writes it: its own bytes and one more for each `$` (escapeEnvValue). The byte limits
 * count this. Counted without building the escaped copy, since content can be megabytes long.
 */
export function envValueBytes(value: string): number {
  let bytes = Buffer.byteLength(value, 'utf8');
  for (let at = value.indexOf('$'); at !== -1; at = value.indexOf('$', at + 1)) bytes += 1;
  return bytes;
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

/** The most characters of a uri that a log line of an ingest, or a frontmatter refusal's message, holds. */
export const REFUSAL_LOG_URI_MAX_CHARS = 2_048;

/**
 * The uri as a log line writes it (GitHub issues #617 and #633): its first REFUSAL_LOG_URI_MAX_CHARS characters, never half of a
 * surrogate pair. A uri has no length of its own below the 64 MB body cap (the REST pattern allows any length), so a line that
 * carried the whole uri would let one request write tens of megabytes to the log. Only what is written is cut: the ingest
 * itself stores and compares the whole uri. A value that is not a string gives nothing: the generic tool route does not check
 * the arguments' types, and an array or an object holds as much text as a string does.
 */
export function boundedUri(uri: unknown): string | undefined {
  if (typeof uri !== 'string') return undefined;
  let end = Math.min(uri.length, REFUSAL_LOG_URI_MAX_CHARS);
  // The 2,048th unit is the first half of a surrogate pair whose second half is cut off: leave it out, so no lone surrogate is written.
  if (end < uri.length) {
    const last = uri.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return uri.slice(0, end);
}

/** `value` with its `uri` cut by `boundedUri`, when it is an object that holds one as a string; else `value` itself. */
function withBoundedUri<T>(value: T): T {
  if (typeof value !== 'object' || value === null) return value;
  const { uri } = value as { uri?: unknown };
  return typeof uri === 'string' ? { ...value, uri: boundedUri(uri) } : value;
}

/**
 * The ingest's result as the Job worker prints it (GitHub issue #633): that line stays in the pod's log, so the `uri` of the
 * result and of its error are cut. Every other field, and the order of the fields, is as it was. The Job runner gives the
 * caller the request's own uri back (src/core/knowledge-ingestion-job.ts).
 */
export function resultForJobLog(result: object): object {
  const cut = withBoundedUri(result) as { error?: unknown };
  return cut.error === undefined ? cut : { ...cut, error: withBoundedUri(cut.error) };
}

/**
 * The message of a frontmatter refusal, which the caller is answered with and the log line carries as its error. The uri in it
 * is cut as in a log line (GitHub issue #633): the answer holds the message twice, so a whole uri made it twice the request.
 * `validationErrors` are fixed texts of validateFrontmatter, which never repeat the document's values.
 */
export function invalidFrontmatterMessage(uri: unknown, validationErrors: string[] = []): string {
  const message = `Invalid frontmatter in document: ${boundedUri(uri) ?? '(uri is not a string)'}`;
  return validationErrors.length > 0 ? `${message} (${validationErrors.join('; ')})` : message;
}

/**
 * The fields of the warning logged for a refused ingest: the request id, the uri bounded by `boundedUri`, and the numbers that
 * decided the refusal (GitHub issue #617, design D6, audit AU-001). A refusal is cheap for a caller (one character of content
 * is refused by the minimum rule), and a refusal that carries `uriBytes` (the uri is the input that is too large) holds that
 * size and no uri at all. Nor is a uri that holds U+0000 written, which a Job-mode ingest refuses for that (GitHub issue #629,
 * review CR-002). A value that is not a string is not logged. `details` are the refusal's whole-number sizes; none of
 * the request's text is ever in them, and they are copied as they are.
 */
export function ingestRefusalLogFields(requestId: string, uri: unknown, details: object): Record<string, unknown> {
  const fields: Record<string, unknown> = { requestId };
  const holdsNul = typeof uri === 'string' && uri.includes('\u0000');
  const cut = 'uriBytes' in details || holdsNul ? undefined : boundedUri(uri);
  if (cut !== undefined) fields.uri = cut;
  return { ...fields, ...details };
}

/** The message of the warning for a refusal of the shared request check, REST and MCP alike. */
export function ingestRefusalLogMessage(details: object): string {
  if ('contentNulIndex' in details) return 'Knowledge ingest rejected: content holds U+0000';
  if ('uriNulIndex' in details) return 'Knowledge ingest rejected: uri holds U+0000';
  return 'Knowledge ingest rejected: content length out of bounds';
}

/** "131,043 bytes": a count of bytes as the messages write it, the same on every machine. */
const bytes = (count: number): string => `${count.toLocaleString('en-US')} bytes`;

/** What a caller is told when the content is over its byte limit. Counts bytes, says so, and holds nothing of the content. */
export function contentTooLargeMessage(maxBytes: number = JOB_CONTENT_MAX_BYTES): string {
  return `Content must not exceed ${bytes(maxBytes)} (UTF-8, counted in bytes, not characters; each $ counts as two) when knowledge ingestion runs as a Job`;
}

/** What a caller is told when the metadata's JSON text is over its byte limit. */
export function metadataTooLargeMessage(maxBytes: number): string {
  return `The metadata must not exceed ${bytes(maxBytes)} of JSON text (counted in bytes, not characters; each $ counts as two) when knowledge ingestion runs as a Job`;
}

/** What a caller is told when the uri is over its byte limit. */
export function uriTooLargeMessage(maxBytes: number): string {
  return `The uri must not exceed ${bytes(maxBytes)} (UTF-8, counted in bytes, not characters; each $ counts as two) when knowledge ingestion runs as a Job`;
}

/** What a caller is told when the Job that would carry the request is over the cluster's annotation limit. */
export function annotationTooLargeMessage(maxAnnotationBytes: number = JOB_ANNOTATION_MAX_BYTES): string {
  return (
    `The Job for this document would be larger than the ${bytes(maxAnnotationBytes)} the cluster takes for a Job's annotations: ` +
    'the document and its metadata are copied into the Job, and each <, > and & takes six bytes there and each $ two. Shorten the content or the metadata'
  );
}

/** Why a value with U+0000 in it is refused; the two messages below say which value. */
const NUL_REASON = 'when knowledge ingestion runs as a Job: the Job carries it in an environment value, which cannot hold one';

/** What a caller is told when the content holds U+0000 (GitHub issue #629). Holds nothing of the content. */
export function contentHoldsNulMessage(): string {
  return `Content must not contain the character U+0000 (NUL) ${NUL_REASON}`;
}

/** What a caller is told when the uri holds U+0000. */
export function uriHoldsNulMessage(): string {
  return `The uri must not contain the character U+0000 (NUL) ${NUL_REASON}`;
}
