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
