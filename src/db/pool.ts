/**
 * Lazy singleton Postgres pool for the audit trail (PRD #40).
 *
 * Deliberately lazy: reading POSTGRES_* env vars at import time would break
 * every existing test/tool path that doesn't configure Postgres. The pool
 * (and any config error) is only ever created on first actual use, inside
 * the fail-open audit wrappers in audit-repository.ts.
 */

import type { Pool } from 'pg';
import { createPostgresPool, getPostgresConfigFromEnv } from './client';

let pool: Pool | null = null;

export function getAuditPool(): Pool {
  if (!pool) {
    pool = createPostgresPool(getPostgresConfigFromEnv());
  }
  return pool;
}

/** Test-only: drop the cached pool so the next getAuditPool() re-reads env/config. */
export function resetAuditPoolForTests(): void {
  pool = null;
}
