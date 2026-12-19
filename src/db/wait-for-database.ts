/**
 * The migrate CLI's wait for the database (GitHub issue #662, OpenSpec change migrate-cli-wait-for-database).
 *
 * The chart runs the CLI as a Helm post-install hook Job. Helm does not wait for the CNPG `Cluster` to be healthy, so on a cold node
 * (a Postgres image still being pulled) the Job starts while the database refuses connections, and a CLI that tries once and exits 1
 * burns the Job's retries (`backoffLimit: 3`, about 70 s) before the database is up.
 *
 * `waitForDatabase` runs `SELECT 1` and, while that fails with an error that means "not accepting connections yet" (design D2),
 * sleeps and checks again until it succeeds or the budget is used up. It runs before `runMigrations`, so a retry never reaches SQL
 * that changes the schema: a migration is never run twice by the CLI (design D1).
 *
 * A check is at most 6 s: up to 3 s to connect (the pool's connect timeout, which bounds connecting only) and up to 3 s to answer (the
 * query timeout the check's own query carries, `checkTimeoutMs`). Without the second bound a server that accepts the connection, logs the
 * client in and then says nothing would hold the check, and the command, for ever (cross-agent review CR-001). So the command ends no
 * later than the budget plus 6 s.
 *
 * The clock and the sleep are parameters, so the unit tests run the loop on a fake clock and nothing really sleeps.
 */

import { dbErrorFields } from './db-error-fields';

/** The environment variable that holds the budget, in whole seconds. */
export const DATABASE_WAIT_ENV = 'MIGRATE_DATABASE_WAIT_SECONDS';

/**
 * The budget when the variable is unset or empty. Under five minutes, Helm's default `--timeout`, which also bounds a hook Job
 * (design D4): Postgres needed 165 s on the node of #662 and the hook started 88 s into that.
 */
export const DEFAULT_DATABASE_WAIT_SECONDS = 240;

/** The highest budget: an hour. */
export const MAX_DATABASE_WAIT_SECONDS = 3600;

/** Design D3: 1 s, doubling, capped at 10 s. */
const FIRST_SLEEP_MS = 1_000;
const MAX_SLEEP_MS = 10_000;

/**
 * How long a connected check may wait for its answer, by default: as long as the pool's connect timeout (`DEFAULT_CONNECTION_TIMEOUT_MS`
 * in client.ts), so a check is at most 6 s.
 */
export const DEFAULT_CHECK_TIMEOUT_MS = 3_000;

/** The message `pg` gives a query that was cut off by its `query_timeout` (pg's Client.query). Matched exactly, and only on an Error. */
const QUERY_READ_TIMEOUT_MESSAGE = 'Query read timeout';

/** Whether `error` is pg's for a query that its own `query_timeout` cut off. */
export const wasCutOff = (error: unknown): error is Error => error instanceof Error && error.message === QUERY_READ_TIMEOUT_MESSAGE;

/** How deep to look inside an `AggregateError` for the errors it holds. */
const MAX_AGGREGATE_DEPTH = 3;

/** A Node socket error code: `ECONNREFUSED`, `ETIMEDOUT` and the like. Never a SQLSTATE, which has five characters from the database. */
const SOCKET_CODE = /^E[A-Z0-9]+$/;

/**
 * The budget in whole seconds from the text of MIGRATE_DATABASE_WAIT_SECONDS (design D4): 240 when it is unset or empty, else a
 * whole number from 0 to 3600 written in digits only. 0 turns the wait off. Anything else throws a message that names the variable
 * and the value, so the Job's log says what to fix (a stray unit, a sign, a decimal point and a space are all refused).
 */
export function parseDatabaseWaitSeconds(raw: string | undefined): number {
  if (raw === undefined || raw === '') return DEFAULT_DATABASE_WAIT_SECONDS;
  if (/^[0-9]{1,4}$/.test(raw)) {
    const seconds = Number(raw);
    if (seconds <= MAX_DATABASE_WAIT_SECONDS) return seconds;
  }
  throw new Error(`Invalid ${DATABASE_WAIT_ENV}: ${JSON.stringify(raw)} is not a whole number of seconds from 0 to ${MAX_DATABASE_WAIT_SECONDS}`);
}

/**
 * What `waitForDatabase` needs of a pool: a query that rejects when the database cannot be reached, and that `pg` cuts off after
 * `query_timeout` milliseconds (a per-query option of pg's Client.query, which `Pool.query` passes on; `@types/pg` does not list it on
 * `QueryConfig`, so it is declared here and a `Pool` still fits).
 */
export interface DatabaseProbe {
  query(config: { text: string; query_timeout: number }): Promise<unknown>;
}

/** Where each wait is written: the CLI's `ConsoleLogger`, whose `warn` goes to stderr. */
export interface WaitLogger {
  warn(message: string, data?: Record<string, unknown>): void;
}

export interface WaitForDatabaseOptions {
  /** The wait budget in seconds, measured from the first check. The CLI never passes 0: it skips the wait instead. */
  budgetSeconds: number;
  logger: WaitLogger;
  /** The clock, in milliseconds. Default `Date.now`. */
  now?: () => number;
  /** The sleep, in milliseconds. Default a timer. */
  sleep?: (ms: number) => Promise<void>;
  /** How long one check may wait for its answer once connected, in milliseconds. Default 3000 (`DEFAULT_CHECK_TIMEOUT_MS`). */
  checkTimeoutMs?: number;
}

const timerSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Seconds as text for a message: 3000 is `3 seconds`, 500 is `0.5 seconds`, 1000 is `1 second`. */
export function secondsText(ms: number): string {
  const seconds = Number((ms / 1000).toFixed(1));
  return `${seconds} ${seconds === 1 ? 'second' : 'seconds'}`;
}

/**
 * The error a check cut off by its query timeout becomes (design D3): the connection was accepted and the database did not answer.
 * It has the code `ETIMEDOUT`, which the sanitiser already counts as "not up yet", so it is waited through like a timed-out connection
 * and its wait line shows `reason: connect, code: ETIMEDOUT`; pg's own error is its `cause`.
 */
function cutOffCheckError(cause: Error, checkTimeoutMs: number): Error {
  return Object.assign(new Error(`The database accepted the connection but did not answer SELECT 1 within ${secondsText(checkTimeoutMs)}`, { cause }), {
    code: 'ETIMEDOUT',
  });
}

/** The errors an aggregate holds, when `error` is one that has no code of its own: Node's dual-stack connect gives one with no `.code`. */
function membersOf(error: unknown, depth: number): unknown[] | undefined {
  if (depth >= MAX_AGGREGATE_DEPTH || error === null || typeof error !== 'object') return undefined;
  const { code, errors } = error as { code?: unknown; errors?: unknown };
  if (typeof code === 'string' || !Array.isArray(errors) || errors.length === 0) return undefined;
  return errors;
}

/** The error that stands for `error` in a log line: the first member of an aggregate, else `error` itself. */
function representativeOf(error: unknown, depth = 0): unknown {
  const members = membersOf(error, depth);
  return members ? representativeOf(members[0], depth + 1) : error;
}

function socketCodeOf(error: unknown): string | undefined {
  const code = error !== null && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && SOCKET_CODE.test(code) ? code : undefined;
}

/**
 * Whether `error` means the database is not accepting connections yet (design D2): the sanitiser's reason `connect` (a refused,
 * timed-out or unreachable connection, an unresolved host name, the pool's connect timeout, Postgres `57P03` and `53300`) or a reset
 * connection. An aggregate with no code of its own counts only when every member does. Everything else, such as `28P01`, `3D000`,
 * a configuration error and any SQL error, is not.
 */
export function isNotAcceptingConnectionsYet(error: unknown, depth = 0): boolean {
  const members = membersOf(error, depth);
  if (members) return members.every((member) => isNotAcceptingConnectionsYet(member, depth + 1));
  if (socketCodeOf(error) === 'ECONNRESET') return true;
  return dbErrorFields(error, 'migrate').reason === 'connect';
}

/** The text of an error for the final message: its message, else the messages of the errors an aggregate holds, else its code. */
function errorText(error: unknown, depth = 0): string {
  if (error === null || typeof error !== 'object') return String(error);
  const { message, code } = error as { message?: unknown; code?: unknown };
  if (typeof message === 'string' && message !== '') return message;
  const members = membersOf(error, depth);
  if (members) return members.map((member) => errorText(member, depth + 1)).join('; ');
  return typeof code === 'string' ? code : 'unknown error';
}

/**
 * The fields of one wait line (design D5): the sanitiser's `operation`, `reason` and `sqlstate`, the socket `code` (which the
 * sanitiser leaves out, and which tells a refused connection from a timeout), the number of the check that failed, the seconds
 * waited so far and the budget. Never the error's text or any other field of the error.
 */
function waitFields(error: unknown, check: number, waitedMs: number, budgetSeconds: number): Record<string, unknown> {
  const subject = representativeOf(error);
  const { operation, reason, sqlstate } = dbErrorFields(subject, 'migrate');
  const code = sqlstate === undefined ? socketCodeOf(subject) : undefined;
  return {
    operation,
    reason,
    ...(sqlstate === undefined ? {} : { sqlstate }),
    ...(code === undefined ? {} : { code }),
    check,
    waitedSeconds: Math.round(waitedMs / 1000),
    budgetSeconds,
  };
}

/** One check of a retry loop that did not succeed, and is worth making again. */
export interface NotYet {
  /** Say what is being waited for, before the sleep: the check's number and the time waited so far. */
  report(check: number, waitedMs: number): void;
  /** The error to throw when the budget is used up. */
  giveUp(): Error;
}

/** The clock, the sleep and the budget of a retry loop. */
export interface RetryOptions {
  /** The wait budget in seconds, measured from the first check. */
  budgetSeconds: number;
  /** The clock, in milliseconds. Default `Date.now`. */
  now?: () => number;
  /** The sleep, in milliseconds. Default a timer. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The retry loop of the migrate CLI's waits, for the database and for the audit database roles (GitHub #423): run `check` until it
 * resolves with undefined, sleeping 1, 2, 4, 8, then 10 s each between checks, the last sleep cut to the time left, so the loop
 * ends no later than the budget plus one check. A budget of 0 is one check. `check` throws for a failure not worth waiting for.
 */
export async function retryWithinBudget(options: RetryOptions, check: () => Promise<NotYet | undefined>): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? timerSleep;
  const budgetMs = options.budgetSeconds * 1000;
  const started = now();
  let sleepMs = FIRST_SLEEP_MS;

  for (let attempt = 1; ; attempt++) {
    const notYet = await check();
    if (!notYet) return;
    const waitedMs = now() - started;
    const remainingMs = budgetMs - waitedMs;
    if (remainingMs <= 0) throw notYet.giveUp();
    notYet.report(attempt, waitedMs);
    await sleep(Math.min(sleepMs, remainingMs));
    sleepMs = Math.min(sleepMs * 2, MAX_SLEEP_MS);
  }
}

/**
 * Check that the database accepts connections, and wait for it while it does not (design D1 to D5).
 *
 * Each check is `SELECT 1`, at most 6 s long: up to 3 s to connect (the pool's connect timeout) and up to `checkTimeoutMs` (3 s) to
 * answer, which the check's own query enforces with `query_timeout`. `pg` then ends that query with `Error('Query read timeout')` and
 * `Pool.query` destroys the connection instead of returning it to the pool, so a cut-off check leaves no client behind. That error is
 * turned into one with the code `ETIMEDOUT` (`cutOffCheckError`). When a check fails with an error that means "not up yet", the
 * failure is logged as one wait line and the next check follows after a sleep of 1, 2, 4, 8, then 10 s each, the last one cut to the
 * time left, so the whole ends no later than the budget plus 6 s. When the budget is used up it throws one error that names the budget
 * and the last error's message, with that error as `cause`. Any other error is thrown as it is, at once.
 */
export async function waitForDatabase(pool: DatabaseProbe, options: WaitForDatabaseOptions): Promise<void> {
  const { budgetSeconds, logger } = options;
  const checkTimeoutMs = options.checkTimeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;

  await retryWithinBudget(options, async () => {
    try {
      await pool.query({ text: 'SELECT 1', query_timeout: checkTimeoutMs });
      return undefined;
    } catch (thrown) {
      const error = wasCutOff(thrown) ? cutOffCheckError(thrown, checkTimeoutMs) : thrown;
      if (!isNotAcceptingConnectionsYet(error)) throw error;
      return {
        report: (check, waitedMs) => logger.warn('The database is not accepting connections yet; waiting to check again', waitFields(error, check, waitedMs, budgetSeconds)),
        giveUp: () =>
          new Error(`The database did not accept connections within ${secondsText(budgetSeconds * 1000)} (${DATABASE_WAIT_ENV}); the last error was: ${errorText(error)}`, {
            cause: error,
          }),
      };
    }
  });
}
