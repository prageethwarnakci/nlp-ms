/**
 * A cap on the knowledge ingest Jobs one server process waits on at once (GitHub issue #621, OpenSpec change cap-concurrent-ingest-jobs).
 *
 * In Job mode every ingest request creates a Kubernetes Job and waits for it, and nothing used to limit how many ran together. Each Job
 * may use 1Gi of memory (knowledge.ingestionJob.resources), so a burst could overcommit a node and get other pods evicted or
 * OOM-killed. `runKnowledgeIngestionJob` takes a slot here after it has built the Job's manifest and before its first plugin call, and
 * gives it back when the ingest ends, however it ends. An ingest that finds no free slot is refused at once with
 * KnowledgeIngestionBusyError, before any Job is created; the caller's retry is the queue.
 *
 * The count is a variable of this module, so it belongs to the server process: with N replicas a release waits on up to N times the cap.
 * It is in memory, so a restarted pod starts at 0 while the Jobs of its predecessor run on until they end. It counts the ingests this
 * process is waiting on, not the Job objects of the cluster: a Job the runner has stopped waiting on (its deletion was only asked for,
 * or failed; the answer to its submit was lost; a restart) is not counted, and the Job has no deadline of its own, so it runs until it
 * ends by itself (design D1 and D2 of the OpenSpec change, review CR-001 and CR-002). The check and the increment are one synchronous
 * step with no `await` between them, and Node runs one thread, so two requests cannot both take the last slot and no lock is needed.
 *
 * The cap is read from KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT at each call, as the runner reads its timeout and its poll interval. The
 * chart sets it from `knowledge.ingestionJob.maxConcurrent` and refuses anything but a whole number of at least 1; a value set outside
 * the chart that is not a plain base-10 positive integer is ignored, the default is used, and one warning is logged per process.
 *
 * This module logs no refusal: one line is written for each, by the caller that answers it (`manageKnowledge`).
 */
import { parsePositiveIntEnv } from './env-parse';
import type { Logger } from './error-handling';
import { INGEST_BUSY_MESSAGE, INGEST_BUSY_RETRY_AFTER_SECONDS } from './knowledge-ingest-conflict';
import { KnowledgeIngestionBusyError } from './knowledge-ingestion-job-error';

/** The variable that holds the cap. The chart sets it from `knowledge.ingestionJob.maxConcurrent`. */
export const MAX_CONCURRENT_INGESTION_JOBS_ENV = 'KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT';

/**
 * The cap when the variable is unset, empty or not a plain positive integer, and the chart's default. The ingests one
 * server process waits on are at most 4Gi of memory limit (512Mi of requests) and 2 CPUs of limit with the chart's numbers (a Job it has
 * stopped waiting on comes on top), a size one node holds. A bound, not a measurement: no ingest's memory has been measured.
 */
export const DEFAULT_MAX_CONCURRENT_INGESTION_JOBS = 4;

/** The one warning for an unusable value. It names the variable and the default in use, and never the value itself. */
export const MAX_CONCURRENT_INVALID_LOG_MESSAGE = `${MAX_CONCURRENT_INGESTION_JOBS_ENV} is not a positive integer: using the default`;

/**
 * The cap from KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT. Only a plain base-10 positive integer is used (`parsePositiveIntEnv`, the
 * repository's parser for count settings, as for MCP_MAX_SESSIONS); anything else keeps the default. `rejected` is true when a
 * non-empty value was given and not used, so the caller can say so once.
 */
export function parseMaxConcurrentIngestionJobs(raw: string | undefined): { maxConcurrent: number; rejected: boolean } {
  const parsed = parsePositiveIntEnv(raw, -1);
  if (parsed > 0) return { maxConcurrent: parsed, rejected: false };
  return { maxConcurrent: DEFAULT_MAX_CONCURRENT_INGESTION_JOBS, rejected: raw !== undefined && raw !== '' };
}

/** A slot taken by an ingest. `release` gives it back, once: a second call does nothing. */
export interface IngestionSlot {
  release(): void;
}

/** The ingests of this process that hold a slot. */
let active = 0;

/** Whether the warning for an unusable value was written: once per process, whatever the value is next time. */
let warnedAboutUnusableValue = false;

/** The number of ingests of this process that hold a slot now. */
export function activeIngestionJobs(): number {
  return active;
}

/**
 * Take a slot for one ingest, or throw KnowledgeIngestionBusyError when the process is already waiting on as many ingests as the cap. The refusal takes nothing,
 * and makes no log line. Nothing here awaits: the check and the increment are one step.
 *
 * The caller must give the slot back on every way out of the ingest (a `finally` that calls `release()`), and must take it on the
 * line before the `try`, so that nothing between the two can throw.
 */
export function takeIngestionSlot(logger: Logger): IngestionSlot {
  const { maxConcurrent, rejected } = parseMaxConcurrentIngestionJobs(process.env[MAX_CONCURRENT_INGESTION_JOBS_ENV]);
  if (rejected && !warnedAboutUnusableValue) {
    warnedAboutUnusableValue = true;
    logger.warn(MAX_CONCURRENT_INVALID_LOG_MESSAGE, { maxConcurrent });
  }
  if (active >= maxConcurrent) {
    throw new KnowledgeIngestionBusyError(INGEST_BUSY_MESSAGE, { maxConcurrent, retryAfterSeconds: INGEST_BUSY_RETRY_AFTER_SECONDS });
  }
  active += 1;
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      active -= 1;
    },
  };
}
