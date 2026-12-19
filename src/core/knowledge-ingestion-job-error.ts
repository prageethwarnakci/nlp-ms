/**
 * The Job runner's own failures (GitHub issue #385)
 *
 * A tiny module with no dependencies, like knowledge-ingest-conflict.ts: the runner throws it and manageKnowledge's
 * Job-mode ingest tells it apart, and neither the caller nor a test that replaces the runner should need the runner's
 * plugin machinery to do so.
 */

/**
 * A failure the runner or the worker describes in its own words: a Job that reported the Failed condition or did not
 * finish in time (with the pod diagnostics), a Job whose succeeded pod or result cannot be found, the worker's own failed
 * result, or a configuration the runner cannot submit a Job with. Its text is the caller's to see.
 *
 * Every other error the runner throws carries a dependency's text, passed through unchanged: the plugin's message for a
 * failed call, kubectl's for a failed submit, status query or log read, or the parser's for an unparsable result line.
 * That text is for the server log, so the caller (manageKnowledge's Job-mode ingest) logs it and answers a fixed message
 * naming the requestId instead.
 */
export class KnowledgeIngestionJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeIngestionJobError';
  }
}

/**
 * The numbers of a refusal of a request's size, all whole numbers and nothing from the request itself (GitHub issue #617,
 * design D3). Each shape names the size of the one input that was too large next to the limit that input exceeded, so a
 * `maxBytes` never sits beside the size of a different input:
 *
 * - the content: `contentBytes` and `maxBytes` (the content's own limit);
 * - the metadata: `metadataBytes` and `maxBytes` (the metadata's own limit), and no `contentBytes`;
 * - the uri: `uriBytes` and `maxBytes` (the uri's own limit), and no `contentBytes`;
 * - the annotation of the Job: `contentBytes`, the bound `annotationBytes` and the limit `maxAnnotationBytes`.
 *
 * Every size in bytes is that of the value as the Job writes it, each `$` twice (GitHub issue #712). `contentLength`, the
 * content's length in characters, is in every refusal, as in every INVALID_CONTENT error.
 */
export type KnowledgeIngestionRequestTooLargeDetails =
  | { contentLength: number; contentBytes: number; maxBytes: number }
  | { contentLength: number; metadataBytes: number; maxBytes: number }
  | { contentLength: number; uriBytes: number; maxBytes: number }
  | { contentLength: number; contentBytes: number; annotationBytes: number; maxAnnotationBytes: number };

/**
 * The numbers of any refusal: a size, or the position (in characters, from 0) of the first U+0000 of the input that holds one
 * (GitHub issue #629).
 */
export type KnowledgeIngestionRequestRefusedDetails =
  | KnowledgeIngestionRequestTooLargeDetails
  | { contentLength: number; contentNulIndex: number }
  | { contentLength: number; uriNulIndex: number };

/**
 * The runner refused a request that a Job cannot carry, before submitting anything. It is the caller's own input, so it
 * carries `INVALID_CONTENT`, the code the ingest's content check answers with, and REST answers 400.
 *
 * The message and the details are the caller's to see: the message names the cause and the input, the details are numbers.
 * Neither holds any part of the request.
 */
export class KnowledgeIngestionRequestRefusedError extends KnowledgeIngestionJobError {
  readonly code = 'INVALID_CONTENT' as const;

  constructor(
    message: string,
    public readonly details: KnowledgeIngestionRequestRefusedDetails
  ) {
    super(message);
    this.name = 'KnowledgeIngestionRequestRefusedError';
  }
}

/**
 * The refusal for size: the uri, the content or the metadata is longer than one environment value of the Job's container
 * holds, or the Job's copy in its annotation would be over the cluster's limit (GitHub issue #617, OpenSpec change
 * ingest-job-content-byte-limit).
 */
export class KnowledgeIngestionRequestTooLargeError extends KnowledgeIngestionRequestRefusedError {
  constructor(message: string, details: KnowledgeIngestionRequestTooLargeDetails) {
    super(message, details);
    this.name = 'KnowledgeIngestionRequestTooLargeError';
  }
}

/**
 * The numbers of an ingest refused for the cap: whole numbers, and nothing from the request (GitHub issue #621, OpenSpec change
 * cap-concurrent-ingest-jobs, design D4).
 */
export interface KnowledgeIngestionBusyDetails {
  /** The most ingest Jobs this server process waits on at once (KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT, knowledge.ingestionJob.maxConcurrent). */
  maxConcurrent: number;
  /** The seconds the caller is told to wait before it retries: the `Retry-After` of the REST answer. */
  retryAfterSeconds: number;
}

/**
 * The server process is already waiting on the most ingest Jobs it is allowed, so the runner refused this ingest at once, before it created a
 * Job or made any plugin call: nothing was stored, and the caller can retry. It carries `INGEST_BUSY`, which `manageKnowledge` returns
 * in its error object and REST answers 503 with `Retry-After`.
 *
 * The message is fixed text (INGEST_BUSY_MESSAGE in knowledge-ingest-conflict.ts) and the details are two whole numbers. Neither holds
 * any part of the request. The code is written here and not imported, like the sibling's: this module has no dependencies, and a unit
 * test checks that it is the constant.
 */
export class KnowledgeIngestionBusyError extends KnowledgeIngestionJobError {
  readonly code = 'INGEST_BUSY' as const;

  constructor(
    message: string,
    public readonly details: KnowledgeIngestionBusyDetails
  ) {
    super(message);
    this.name = 'KnowledgeIngestionBusyError';
  }
}
