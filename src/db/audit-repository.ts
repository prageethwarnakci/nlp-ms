/**
 * Audit trail persistence (PRD #40).
 *
 * Four layers, deliberately separated:
 *  - insertResolution/insertDispatch: raw query execution, DI'd (take a
 *    Pool), THROW on failure — what the circuit breaker below observes.
 *  - writeResolution/writeDispatch: catch insertResolution/insertDispatch's
 *    errors and never throw — the unit-testable, fail-open core used
 *    directly by tests that write against a real (testcontainers) Postgres.
 *  - auditPostgresCircuitBreaker: shared across both call-site wrappers
 *    below, same pattern as embedding-service.ts's embeddingCircuitBreaker.
 *    Opens after repeated Postgres failures so a sustained outage fails
 *    every subsequent call immediately (no connection attempt, no
 *    connectionTimeoutMillis wait) instead of paying that timeout on every
 *    single resolveIntent/dispatchIntent call until Postgres recovers.
 *  - auditResolution/auditDispatch: the fail-open call-site wrappers
 *    actually used by intent-resolution.ts/dispatch-intent.ts — run the
 *    insert through the circuit breaker, under one end-to-end deadline
 *    (below), catch everything (including CircuitOpenError, the deadline
 *    error and pool-acquisition/config errors getAuditPool() can throw),
 *    never propagate.
 *
 * The audit trail is a debugging aid, not a correctness dependency: nothing
 * here is ever allowed to throw or meaningfully delay resolveIntent/dispatchIntent.
 *
 * The deadline (GitHub issue #414). The handlers await their audit write, and the
 * pool bounds a new connection (connectionTimeoutMillis) but not a statement, so
 * a statement that never answers (a held lock, or a server that accepted the
 * connection and went silent) never failed: the breaker never opened and every
 * response waited. Each write now has AUDIT_WRITE_DEADLINE_MS from before its
 * pool checkout, enforced by a client-side timer inside the breaker's operation:
 *   - when the timer wins, the operation rejects with an AuditWriteDeadlineError,
 *     so the breaker counts one failure and 3 stalled writes in a row open it
 *     (later writes are then skipped, with no wait, for the 30 s cooldown);
 *   - the wrapper still resolves, so the response is unchanged (fail-open);
 *   - the abandoned insert is not cancelled, and its late outcome is handled and
 *     ignored (no unhandled rejection, no second count). It may still land.
 * A write that is still waiting for a pool connection when its deadline passes is
 * not left queued to run later: the insert checks out its own client, and when
 * the deadline has passed by the time the checkout is served it releases the
 * client unused and sends nothing (cross-agent review CR-001). pool.query would
 * keep its checkout queued, and run the INSERT on whatever connection freed up
 * next, after the breaker had opened.
 * The insert also carries the same value as pg's per-query `query_timeout`, so a
 * statement the deadline abandoned cannot keep its pool connection checked out
 * for ever: pg rejects it, and the pool destroys that connection. Without this a
 * black-holed statement would, probe by probe, fill the pool with dead
 * connections, and a database that came back would never be written to again.
 * The timeout is per query, not a pool setting, because getAuditPool() is shared
 * with the migration CLI, the retention worker and the REST audit reads, whose
 * statements legitimately run longer than any write's deadline.
 */

import type { Pool, QueryConfig } from 'pg';
import { ConsoleLogger, type Logger } from '../core/error-handling';
import { CircuitBreaker, type CircuitBreakerStats } from '../core/circuit-breaker';
import { parsePositiveIntEnv } from '../core/env-parse';
import { getAuditPool } from './pool';
import type { ResolutionAuditData, DispatchAuditData } from './audit-types';

const logger: Logger = new ConsoleLogger('audit-repository');

// Same thresholds as embedding-service.ts's embeddingCircuitBreaker, for
// consistency with this codebase's one existing circuit-breaker usage.
const auditPostgresCircuitBreaker = new CircuitBreaker('audit-postgres', {
  failureThreshold: 3,
  cooldownPeriodMs: 30_000,
  halfOpenMaxAttempts: 1,
});

/**
 * The default end-to-end deadline of one audit write (GitHub issue #414): from before its pool checkout to its answer.
 * Below the pool's 3 s connect timeout, so the deadline is what a response waits for. With the breaker's 3 failures it
 * bounds the delay before the breaker opens to 3 x 2 s, spread over those 3 responses; while it is open nothing waits, and
 * the one probe per 30 s cooldown costs at most one deadline. Override with AUDIT_WRITE_DEADLINE_MS (milliseconds).
 */
export const AUDIT_WRITE_DEADLINE_MS = 2_000;

/** The accepted range of AUDIT_WRITE_DEADLINE_MS: under 100 ms a loaded database would trip the breaker, over 30 s is no bound. */
const AUDIT_WRITE_DEADLINE_MIN_MS = 100;
const AUDIT_WRITE_DEADLINE_MAX_MS = 30_000;

/**
 * The audit write deadline in effect: AUDIT_WRITE_DEADLINE_MS when it is a whole number of milliseconds from 100 to 30000,
 * otherwise AUDIT_WRITE_DEADLINE_MS's default. An unset, empty, malformed or out-of-range value keeps the default (the
 * rule of core/env-parse.ts), so a typo can neither disable the bound nor set it to nothing.
 */
export function getAuditWriteDeadlineMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = parsePositiveIntEnv(env.AUDIT_WRITE_DEADLINE_MS, AUDIT_WRITE_DEADLINE_MS);
  return configured >= AUDIT_WRITE_DEADLINE_MIN_MS && configured <= AUDIT_WRITE_DEADLINE_MAX_MS ? configured : AUDIT_WRITE_DEADLINE_MS;
}

/** A write that passed its deadline. Its message is fixed: it names the bound and nothing from the row. */
export class AuditWriteDeadlineError extends Error {
  constructor(deadlineMs: number) {
    super(`The audit write passed its deadline of ${deadlineMs} ms`);
    this.name = 'AuditWriteDeadlineError';
  }
}

/**
 * Settle with `start()`'s outcome, or reject with an AuditWriteDeadlineError once `deadlineMs` has passed, whichever is first.
 * Settles once, and clears its timer when the write settles first. The write is not cancelled when the timer wins; both of
 * its outcomes are handled here, so a late rejection is never unhandled and a late result is dropped. `start` is handed
 * `expired`, true from the moment the timer wins, so work that has not begun by then can decline to begin. A synchronous
 * throw from `start` (the pool getter's configuration error) rejects like any other failure.
 */
function withDeadline<T>(deadlineMs: number, start: (expired: () => boolean) => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      settle(() => reject(new AuditWriteDeadlineError(deadlineMs)));
    }, deadlineMs);

    // The executor runs `start` at once, and turns a synchronous throw from it into a rejection.
    const write = new Promise<T>((began) => began(start(() => timedOut)));
    void write.then(
      (value) => settle(() => resolve(value)),
      (error: unknown) => settle(() => reject(error))
    );
  });
}

/** What a call-site insert is told: the per-query timeout it sends, and whether its deadline has already passed. */
interface WriteGuard {
  queryTimeoutMs: number;
  expired: () => boolean;
}

/** One call-site write: through the breaker, under the deadline in effect, which the insert also carries as its query_timeout. */
function guardedAuditWrite(write: (guard: WriteGuard) => Promise<void>): Promise<void> {
  const deadlineMs = getAuditWriteDeadlineMs();
  return auditPostgresCircuitBreaker.execute(() =>
    withDeadline(deadlineMs, (expired) => write({ queryTimeoutMs: deadlineMs, expired }))
  );
}

/**
 * Run one INSERT. Without a guard (writeResolution/writeDispatch, the direct, DI'd path) it is `pool.query`.
 * With one, it checks out its own client, so that:
 *   - a checkout served after the deadline sends nothing and returns the client untouched (CR-001);
 *   - the statement carries pg's client-side `query_timeout`: pg rejects it that long after it is sent, and the client is
 *     then released with the error, which destroys its connection. @types/pg's QueryConfig omits the field, which pg reads;
 *   - the client has an `error` listener while the statement runs (CR-002). pg-pool removes its own idle listener at
 *     checkout, and a connection lost mid-statement (a network drop, a server that vanished) rejects the statement and then
 *     emits 'error' on the client, which, with no listener, is thrown and ends the process. `pool.query` installs the same
 *     kind of listener. The rejection is what fails the write; the listener only keeps the event from being thrown, and is
 *     removed before the client goes back, so listeners do not pile up on a reused client.
 * The client is released exactly once, in `finally`: with the error after any failure (as `pool.query` does), so a broken
 * connection never returns to the pool.
 */
async function runInsert(pool: Pool, text: string, values: unknown[], guard?: WriteGuard): Promise<void> {
  if (!guard) {
    await pool.query(text, values);
    return;
  }
  const client = await pool.connect();
  if (guard.expired()) {
    client.release();
    return;
  }
  const keepClientErrorsOffTheProcess = (): void => undefined;
  client.on('error', keepClientErrorsOffTheProcess);
  let failure: Error | true | undefined;
  try {
    await client.query({ text, values, query_timeout: guard.queryTimeoutMs } as QueryConfig);
  } catch (error) {
    failure = error instanceof Error ? error : true;
    throw error;
  } finally {
    client.removeListener('error', keepClientErrorsOffTheProcess);
    client.release(failure);
  }
}

const NUL = '\u0000';
const NUL_REPLACEMENT = '\uFFFD';

/** A string with each NUL replaced by U+FFFD; the same string back when it holds none. */
function withoutNul(text: string): string {
  return text.includes(NUL) ? text.replaceAll(NUL, NUL_REPLACEMENT) : text;
}

/**
 * A lone UTF-16 surrogate: a high surrogate (D800-DBFF) not followed by a low one, or a low surrogate (DC00-DFFF) not preceded
 * by a high one. A valid pair (an emoji) matches neither alternative. No `u` flag, so the pattern reads code units.
 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * A string with each lone surrogate replaced by U+FFFD; the same string back when it holds none. Only for a JSON string:
 * JSON.stringify writes a lone surrogate as the escape \udXXX, which JSONB rejects ('invalid input syntax for type json'),
 * whereas a TEXT parameter is encoded by the driver, which already stores the same value as U+FFFD.
 */
function withoutLoneSurrogates(text: string): string {
  return text.replace(LONE_SURROGATE, NUL_REPLACEMENT);
}

/** A JSON string value or object key as the JSONB parameter can hold it: no NUL, no lone surrogate. */
function jsonSafe(text: string): string {
  return withoutLoneSurrogates(withoutNul(text));
}

/**
 * A JSON value of an audit row as the JSONB parameter, with each NUL and each lone UTF-16 surrogate in a string value or an
 * object key replaced by U+FFFD. JSON.stringify writes a NUL as the escape \u0000 and a lone surrogate as \udXXX; Postgres
 * rejects both in JSONB ('\u0000 cannot be converted to text', 'invalid input syntax for type json'), so one of either anywhere
 * in the value loses the row (#509, #528; the dispatches columns, #529). The clean is applied to the values, not to the stringified text, because a text
 * replace could not tell the escape of a NUL from the escaped backslash that spells out the same characters. A valid surrogate
 * pair is kept. A value without a NUL or a lone surrogate serialises exactly as JSON.stringify would write it. null and
 * undefined stay NULL.
 */
function toJsonbParam(value: unknown | null): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return JSON.stringify(value, (_key, inner: unknown) => {
    if (typeof inner === 'string') {
      return jsonSafe(inner);
    }
    if (inner !== null && typeof inner === 'object' && !Array.isArray(inner) && Object.keys(inner).some(key => jsonSafe(key) !== key)) {
      return Object.fromEntries(Object.entries(inner).map(([key, entry]) => [jsonSafe(key), entry]));
    }
    return inner;
  });
}

/**
 * A text value of an audit row with each NUL replaced by U+FFFD; null stays null. Postgres rejects a NUL in a TEXT parameter
 * ('invalid byte sequence for encoding "UTF8": 0x00'), and the audit write is fail-open, so a NUL would silently drop the whole
 * row, and three such rows in a row open the circuit breaker the audit rows share. The replacement keeps it visible in the stored
 * value that something odd was posted, which stripping would hide. A lone surrogate needs no clean here: the driver already
 * stores it in a TEXT column as U+FFFD.
 */
function toTextParam(value: string | null): string | null {
  return typeof value === 'string' ? withoutNul(value) : value;
}

/**
 * Every value of a resolutions row bound as a parameter is cleaned of NUL here, the one place where the row is written
 * (issue #509). Postgres rejects a NUL in TEXT and in JSONB, the value is AI-written (or the caller's own text, as
 * human_expression and request_id are), and the write is fail-open, so a NUL anywhere lost the whole row, and three in a row
 * open the circuit breaker the audit writes share. The mapper stays pure and the result the caller gets is untouched; only
 * the stored copy changes, and only for a value that holds a NUL (never a catalogue value). U+FFFD, not removal, as
 * toTextParam does for the dispatch columns: the stored value shows that something odd was posted.
 */
async function insertResolution(pool: Pool, data: ResolutionAuditData, guard?: WriteGuard): Promise<void> {
  await runInsert(
    pool,
    `INSERT INTO resolutions (
       id, request_id, session_id, human_expression, resolved, confidence,
       entity_confidence, domain_key, spec_id, spec_key, location_id,
       constraints, targets, operation_service, operation_name,
       operation_class, resolution_path, dispatch_ready, request_body,
       warnings, errors
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)`,
    [
      data.id,
      toTextParam(data.request_id),
      toTextParam(data.session_id),
      toTextParam(data.human_expression),
      data.resolved,
      data.confidence,
      toJsonbParam(data.entity_confidence),
      toTextParam(data.domain_key),
      toTextParam(data.spec_id),
      toTextParam(data.spec_key),
      toTextParam(data.location_id),
      toJsonbParam(data.constraints),
      toJsonbParam(data.targets),
      toTextParam(data.operation_service),
      toTextParam(data.operation_name),
      toTextParam(data.operation_class),
      toTextParam(data.resolution_path),
      data.dispatch_ready,
      toJsonbParam(data.request_body),
      toJsonbParam(data.warnings),
      toJsonbParam(data.errors),
    ],
    guard
  );
}

/**
 * Every text and JSON value of a dispatches row bound as a parameter is cleaned here, the one place the row is written (issue
 * #529): each NUL, and in a JSON string or key each lone surrogate, becomes U+FFFD, exactly as for the resolutions row. The
 * values are the caller's (the posted requestId, operation and target) or a downstream service's (its response body and `id`),
 * so none can be trusted to be storable, and the write is fail-open: one NUL anywhere lost the whole row. A value without a NUL
 * or a lone surrogate is stored as written. Length is bounded by the mapper (buildDispatchAuditData), not here, and the JSON
 * columns are not cut at all.
 */
async function insertDispatch(pool: Pool, data: DispatchAuditData, guard?: WriteGuard): Promise<void> {
  await runInsert(
    pool,
    `INSERT INTO dispatches (
       id, request_id, resolution_request_id, target_service, operation,
       http_status, outcome, downstream_id, downstream_response, error_detail,
       override_accepted, posted_dispatch_ready, target_id, request_path, operation_class_mismatch
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      data.id,
      toTextParam(data.request_id),
      toTextParam(data.resolution_request_id),
      toTextParam(data.target_service),
      toTextParam(data.operation),
      data.http_status,
      toTextParam(data.outcome),
      toTextParam(data.downstream_id),
      toJsonbParam(data.downstream_response),
      toJsonbParam(data.error_detail),
      data.override_accepted,
      data.posted_dispatch_ready,
      toTextParam(data.target_id),
      toTextParam(data.request_path),
      toJsonbParam(data.operation_class_mismatch),
    ],
    guard
  );
}

export async function writeResolution(pool: Pool, data: ResolutionAuditData): Promise<void> {
  try {
    await insertResolution(pool, data);
  } catch (error) {
    logger.warn('Audit write failed for resolution (fail-open)', {
      requestId: data.request_id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function writeDispatch(pool: Pool, data: DispatchAuditData): Promise<void> {
  try {
    await insertDispatch(pool, data);
  } catch (error) {
    logger.warn('Audit write failed for dispatch (fail-open)', {
      requestId: data.request_id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Call-site entry point for resolveIntent. Never throws — swallows config
 *  errors (Postgres not set up), circuit-open (sustained outage), a write
 *  that passed its deadline (a stalled database, issue #414), and individual
 *  query errors alike. Returns within the write's deadline. */
export async function auditResolution(data: ResolutionAuditData): Promise<void> {
  try {
    await guardedAuditWrite((guard) => insertResolution(getAuditPool(), data, guard));
  } catch (error) {
    logger.warn('Audit trail unavailable, resolution not recorded (fail-open)', {
      requestId: data.request_id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Call-site entry point for dispatchIntent. Same fail-open guarantee as auditResolution. */
export async function auditDispatch(data: DispatchAuditData): Promise<void> {
  try {
    await guardedAuditWrite((guard) => insertDispatch(getAuditPool(), data, guard));
  } catch (error) {
    logger.warn('Audit trail unavailable, dispatch not recorded (fail-open)', {
      requestId: data.request_id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Test-only: reset the shared circuit breaker between test cases. */
export function resetAuditCircuitBreakerForTests(): void {
  auditPostgresCircuitBreaker.reset();
}

/** Test-only: the shared circuit breaker's state and counts, to show that a stalled write was counted as a failure. */
export function getAuditCircuitBreakerStatsForTests(): CircuitBreakerStats {
  return auditPostgresCircuitBreaker.getStats();
}
