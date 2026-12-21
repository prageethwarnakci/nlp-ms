/**
 * The one sanitiser for Postgres errors that reach a log line (OpenSpec change share-dispatch-spent-nonce-store, GitHub
 * issue #350, design D5 "What is logged", cross-agent review CR-004).
 *
 * A database error's `message`, `detail`, `hint`, `where` and `stack` can carry row data, such as an offending key, which
 * for the spent-nonce store is a nonce. So none of them is logged, and the error object is never handed to a logger. This
 * maps any thrown value to three allowlisted fields:
 *   - `operation`: what was being done (`spend`, `check`, `prune`, `pool` for the pool's own error event, or `migrate` for the
 *     migrate CLI's wait for the database, GitHub issue #662);
 *   - `reason`: one fixed value, from the error's class, its SQLSTATE or its socket error code;
 *   - `sqlstate`: the error's `code`, only when it is a five-character SQLSTATE (upper-case letters and digits) from the
 *     database, never a socket error code.
 * The error's text is read only to tell pg-pool's two fixed connection messages apart, and never copied.
 *
 * The spend and check refusal in dispatchIntent, the prune runs of the store and the pool 'error' listener all log through
 * it, so there is one place that decides what a store error may say.
 */

/** What was being done when the error happened. */
export type DbErrorOperation = 'spend' | 'check' | 'prune' | 'pool' | 'migrate';

/** The fixed reasons a logged store error can name. */
export type DbErrorReason =
  | 'deadline'
  | 'busy'
  | 'connect'
  | 'statement_timeout'
  | 'undefined_table'
  | 'deadlock'
  | 'serialization'
  | 'config'
  | 'connection_lost'
  | 'other';

/** The only fields a store or pool error contributes to a log line. */
export interface DbErrorFields {
  operation: DbErrorOperation;
  reason: DbErrorReason;
  sqlstate?: string;
}

/**
 * A missing or invalid POSTGRES_* variable (getPostgresConfigFromEnv in client.ts). Its message names the variable, never a
 * value other than a malformed port.
 */
export class PostgresConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PostgresConfigError';
  }
}

/**
 * A store operation that passed its end-to-end deadline (design D5). Its message is fixed: it names no nonce, no key and no
 * database text.
 */
export class SpentNonceStoreDeadlineError extends Error {
  constructor() {
    super('The spent-nonce store operation passed its deadline');
    this.name = 'SpentNonceStoreDeadlineError';
  }
}

/**
 * A store check refused for load (GitHub issue #422): too many checks were already running or queued. Its message is fixed.
 */
export class SpentNonceStoreBusyError extends Error {
  constructor() {
    super('The spent-nonce store has too many checks running');
    this.name = 'SpentNonceStoreBusyError';
  }
}

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** SQLSTATEs with a reason of their own. */
const REASON_BY_SQLSTATE: Record<string, DbErrorReason> = {
  '57014': 'statement_timeout',
  '42P01': 'undefined_table',
  '40P01': 'deadlock',
  '40001': 'serialization',
  // The server ended the session: shutdown, crash, or the idle-in-transaction timeout.
  '57P01': 'connection_lost',
  '57P02': 'connection_lost',
  '25P03': 'connection_lost',
  // The server refused a new session.
  '57P03': 'connect',
  '53300': 'connect',
};

/** Node socket error codes: none of them is a SQLSTATE, whatever its length. */
const CONNECT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'EAI_AGAIN']);
const CONNECTION_LOST_CODES = new Set(['ECONNRESET', 'EPIPE', 'ECONNABORTED']);

/** pg-pool's and pg's own fixed messages for a checkout that timed out and a connection that dropped. */
const CHECKOUT_TIMEOUT_MESSAGES = ['timeout exceeded when trying to connect', 'Connection terminated due to connection timeout'];
const CONNECTION_LOST_MESSAGES = ['Connection terminated', 'Client was closed and is not queryable', 'Query read timeout'];

function isNodeSystemError(error: Record<string, unknown>): boolean {
  return typeof error.syscall === 'string' || typeof error.errno === 'number';
}

/**
 * The allowlisted fields of `error` for `operation`. Total: any thrown value gives an answer, and only these keys.
 */
export function dbErrorFields(error: unknown, operation: DbErrorOperation): DbErrorFields {
  if (error instanceof SpentNonceStoreDeadlineError) return { operation, reason: 'deadline' };
  if (error instanceof SpentNonceStoreBusyError) return { operation, reason: 'busy' };
  if (error instanceof PostgresConfigError) return { operation, reason: 'config' };
  if (error === null || typeof error !== 'object') return { operation, reason: 'other' };

  const record = error as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : undefined;

  if (code !== undefined && (CONNECT_CODES.has(code) || CONNECTION_LOST_CODES.has(code) || isNodeSystemError(record))) {
    const reason: DbErrorReason = CONNECT_CODES.has(code) ? 'connect' : CONNECTION_LOST_CODES.has(code) ? 'connection_lost' : 'other';
    return { operation, reason };
  }

  if (code !== undefined && SQLSTATE.test(code)) {
    const reason = REASON_BY_SQLSTATE[code] ?? (code.startsWith('08') ? 'connection_lost' : 'other');
    return { operation, reason, sqlstate: code };
  }

  const message = typeof record.message === 'string' ? record.message : '';
  if (CHECKOUT_TIMEOUT_MESSAGES.some((fixed) => message.startsWith(fixed))) return { operation, reason: 'connect' };
  if (CONNECTION_LOST_MESSAGES.some((fixed) => message.startsWith(fixed))) return { operation, reason: 'connection_lost' };
  return { operation, reason: 'other' };
}
