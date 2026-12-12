/**
 * Postgres client for the audit trail (PRD #40), and for the shared spent-nonce store of dispatch (GitHub issue #350,
 * OpenSpec change share-dispatch-spent-nonce-store), which has its own pool from the same environment.
 *
 * Thin wrapper over `pg`: a direct client with no ORM in between. Qdrant is
 * not reached this way: the server calls the agentic-tools plugin's `vector_*`
 * and `collection_*` tools (`invokePluginTool` in
 * `src/core/base-vector-service.ts`), and only the plugin
 * (`packages/agentic-tools/`) holds a Qdrant client.
 */

import { Pool, type PoolConfig } from 'pg';
import { ConsoleLogger } from '../core/error-handling';
import { dbErrorFields, PostgresConfigError } from './db-error-fields';

export { PostgresConfigError };

export interface PostgresConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  max?: number;
  idleTimeoutMillis?: number;
  connectionTimeoutMillis?: number;
  /** Server-side `statement_timeout` for every connection of the pool. Unset: the server's default (none). */
  statementTimeoutMillis?: number;
  /** Server-side `idle_in_transaction_session_timeout` for every connection of the pool. Unset: the server's default. */
  idleInTransactionSessionTimeoutMillis?: number;
  /** pg's client-side `query_timeout`: a query with no answer by then rejects. Unset: none. */
  queryTimeoutMillis?: number;
}

const DEFAULT_MAX_CONNECTIONS = 10;
const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
// pg.Pool defaults this to 0 (no timeout — a new connection attempt can hang
// indefinitely). The audit trail must never be why resolveIntent/dispatchIntent
// is slow, so this is bounded explicitly rather than inheriting pg's default.
const DEFAULT_CONNECTION_TIMEOUT_MS = 3_000;

const poolLogger = new ConsoleLogger('postgres-pool');

/**
 * Create a connection pool from an explicit config. Pure — no env access, no singleton.
 *
 * The pool gets an 'error' listener (GitHub issue #350, design D5). pg-pool re-emits an idle client's connection error on the
 * pool, and an 'error' event with no listener is thrown, which the server's uncaughtException handler turns into an exit:
 * a Postgres restart or a CNPG switchover with idle pooled connections would otherwise kill nlp-ms. The listener logs only
 * the sanitised fields (dbErrorFields, `operation: pool`), never the error's text, and never rethrows. The pool has already
 * dropped the failed client, and the next checkout opens a new connection.
 */
export function createPostgresPool(config: PostgresConfig): Pool {
  const options: PoolConfig = {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    max: config.max ?? DEFAULT_MAX_CONNECTIONS,
    idleTimeoutMillis: config.idleTimeoutMillis ?? DEFAULT_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: config.connectionTimeoutMillis ?? DEFAULT_CONNECTION_TIMEOUT_MS,
  };
  if (config.statementTimeoutMillis !== undefined) options.statement_timeout = config.statementTimeoutMillis;
  if (config.idleInTransactionSessionTimeoutMillis !== undefined) {
    options.idle_in_transaction_session_timeout = config.idleInTransactionSessionTimeoutMillis;
  }
  if (config.queryTimeoutMillis !== undefined) options.query_timeout = config.queryTimeoutMillis;

  const pool = new Pool(options);
  pool.on('error', (error: unknown) => {
    poolLogger.warn('Postgres pool: an idle connection failed and was dropped', { ...dbErrorFields(error, 'pool') });
  });
  return pool;
}

/** The variables getPostgresConfigFromEnv requires. A server with any of them set means to use Postgres. */
export const POSTGRES_ENV_KEYS = ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'] as const;
const REQUIRED_ENV_KEYS = POSTGRES_ENV_KEYS;

/** Whether a POSTGRES_* value counts as set: not undefined, not empty and not whitespace-only (issue #421, CR-001). */
export function isPostgresEnvValueSet(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

/**
 * Build a PostgresConfig from POSTGRES_* env vars. Throws a PostgresConfigError on any missing/invalid value — fail loud,
 * never silently degrade.
 */
export function getPostgresConfigFromEnv(): PostgresConfig {
  for (const key of REQUIRED_ENV_KEYS) {
    if (!isPostgresEnvValueSet(process.env[key])) {
      throw new PostgresConfigError(`Missing required environment variable: ${key}`);
    }
  }

  const port = Number(process.env.POSTGRES_PORT);
  if (!Number.isInteger(port) || port <= 0) {
    throw new PostgresConfigError(`Invalid POSTGRES_PORT: "${process.env.POSTGRES_PORT}" is not a valid port number`);
  }

  return {
    host: process.env.POSTGRES_HOST as string,
    port,
    database: process.env.POSTGRES_DB as string,
    user: process.env.POSTGRES_USER as string,
    password: process.env.POSTGRES_PASSWORD as string,
  };
}
