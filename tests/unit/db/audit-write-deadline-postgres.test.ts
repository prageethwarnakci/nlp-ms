/**
 * GitHub issue #414, against a real Postgres (testcontainers): a held lock stalls the audit INSERT.
 *
 * The fake-pool tests (audit-write-deadline.test.ts) pin the deadline, the breaker and the fail-open contract. This file pins
 * what a fake cannot: that with a real statement stuck on a real lock, the wrapper returns at the deadline, the breaker counts
 * the failure, and the abandoned write does not keep its pool connection checked out (it carries pg's per-query query_timeout,
 * so the pool destroys the connection). Without that backstop a black-holed statement would hold its connection forever, and a
 * database that came back would find the audit pool full of dead connections.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool, PoolClient } from 'pg';
import * as path from 'path';
import { CircuitState } from '../../../src/core/circuit-breaker';
import { createPostgresPool } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';
import { getAuditPool, resetAuditPoolForTests } from '../../../src/db/pool';
import { auditResolution, getAuditCircuitBreakerStatsForTests, resetAuditCircuitBreakerForTests } from '../../../src/db/audit-repository';
import { resolutionData } from './helpers/audit-rows';

const MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');
const DEADLINE_MS = 300;
/** The audit pool's size (DEFAULT_MAX_CONNECTIONS in src/db/client.ts), written out. */
const AUDIT_POOL_MAX = 10;
const POSTGRES_ENV_KEYS = ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'] as const;

describe('a held lock on the audit table (real Postgres)', () => {
  let container: StartedPostgreSqlContainer;
  let admin: Pool;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    admin = createPostgresPool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: container.getDatabase(),
      user: container.getUsername(),
      password: container.getPassword(),
    });
    await runMigrations(admin, MIGRATIONS_DIR);

    for (const key of POSTGRES_ENV_KEYS) saved[key] = process.env[key];
    saved.AUDIT_WRITE_DEADLINE_MS = process.env.AUDIT_WRITE_DEADLINE_MS;
    process.env.POSTGRES_HOST = container.getHost();
    process.env.POSTGRES_PORT = String(container.getMappedPort(5432));
    process.env.POSTGRES_DB = container.getDatabase();
    process.env.POSTGRES_USER = container.getUsername();
    process.env.POSTGRES_PASSWORD = container.getPassword();
    process.env.AUDIT_WRITE_DEADLINE_MS = String(DEADLINE_MS);
  }, 90_000);

  afterAll(async () => {
    await getAuditPool().end();
    resetAuditPoolForTests();
    await admin?.end();
    await container?.stop();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  beforeEach(() => {
    resetAuditCircuitBreakerForTests();
  });

  async function holdLock(): Promise<{ release: () => Promise<void> }> {
    const holder: PoolClient = await admin.connect();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE resolutions IN ACCESS EXCLUSIVE MODE');
    return {
      release: async () => {
        await holder.query('ROLLBACK');
        holder.release();
      },
    };
  }

  it('returns at the deadline, counts the failure, and frees the abandoned write’s connection; a later write lands', async () => {
    const lock = await holdLock();
    try {
      const started = performance.now();
      await expect(auditResolution(resolutionData('held-lock-1'))).resolves.toBeUndefined();
      const elapsedMs = performance.now() - started;

      expect(elapsedMs).toBeGreaterThanOrEqual(DEADLINE_MS - 20);
      expect(elapsedMs).toBeLessThan(DEADLINE_MS + 1_500);
      expect(getAuditCircuitBreakerStatsForTests()).toMatchObject({ state: CircuitState.CLOSED, consecutiveFailures: 1, totalFailures: 1 });

      // The abandoned INSERT is still waiting on the lock. Its query_timeout destroys the pool's connection for it.
      await expect
        .poll(() => getAuditPool().totalCount, { timeout: 3_000, interval: 50 })
        .toBe(0);
    } finally {
      await lock.release();
    }

    resetAuditCircuitBreakerForTests();
    const recovered = resolutionData('after-lock');
    await expect(auditResolution(recovered)).resolves.toBeUndefined();

    const rows = await admin.query('SELECT 1 FROM resolutions WHERE request_id = $1', [recovered.request_id]);
    expect(rows.rows).toHaveLength(1);
    expect(getAuditCircuitBreakerStatsForTests()).toMatchObject({ state: CircuitState.CLOSED, consecutiveFailures: 0, totalSuccesses: 1 });
  }, 30_000);

  it('opens the breaker after 3 stalled writes; the 4th returns at once and takes no connection', async () => {
    const lock = await holdLock();
    try {
      for (let i = 0; i < 3; i++) await auditResolution(resolutionData(`held-lock-open-${i}`));
      expect(getAuditCircuitBreakerStatsForTests().state).toBe(CircuitState.OPEN);

      const started = performance.now();
      await auditResolution(resolutionData('held-lock-skipped'));
      expect(performance.now() - started).toBeLessThan(100);

      await expect
        .poll(() => getAuditPool().totalCount, { timeout: 3_000, interval: 50 })
        .toBe(0);
    } finally {
      await lock.release();
    }
  }, 30_000);

  it('a write whose deadline passes while it waits for a connection never runs its INSERT (CR-001)', async () => {
    const pool = getAuditPool();
    // The audit pool's default size: every connection held, so the write queues for a checkout.
    const held = await Promise.all(Array.from({ length: AUDIT_POOL_MAX }, () => pool.connect()));
    const abandoned = resolutionData('saturated-pool-abandoned');
    try {
      const started = performance.now();
      await expect(auditResolution(abandoned)).resolves.toBeUndefined();
      expect(performance.now() - started).toBeLessThan(DEADLINE_MS + 1_500);
      expect(getAuditCircuitBreakerStatsForTests()).toMatchObject({ consecutiveFailures: 1 });
      expect(pool.waitingCount).toBe(1);
    } finally {
      for (const client of held) client.release();
    }

    // The abandoned checkout is served now, well inside the pool's own 3 s connect timeout. It must not write.
    await expect.poll(() => pool.waitingCount, { timeout: 3_000, interval: 25 }).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const rows = await admin.query('SELECT 1 FROM resolutions WHERE request_id = $1', [abandoned.request_id]);
    expect(rows.rows).toHaveLength(0);

    // The pool is free for everyone else, at once.
    const started = performance.now();
    await expect(pool.query('SELECT 1 AS ok')).resolves.toMatchObject({ rows: [{ ok: 1 }] });
    expect(performance.now() - started).toBeLessThan(500);
  }, 30_000);

  it('a connection dropped while the INSERT runs fails open and does not take the process down (CR-002)', async () => {
    // A fresh pool, so its connection count starts at 0.
    await getAuditPool().end();
    resetAuditPoolForTests();
    const pool = getAuditPool();

    const previousDeadline = process.env.AUDIT_WRITE_DEADLINE_MS;
    process.env.AUDIT_WRITE_DEADLINE_MS = '10000';
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    const lock = await holdLock();
    try {
      // The INSERT blocks on the lock. 100 ms after the pool hands out its client, cut the client's socket, as a network
      // drop or a server that vanished would: pg then emits 'error' on the client, and a client with no listener throws it.
      pool.once('acquire', (client) => {
        setTimeout(() => (client as unknown as { connection: { stream: { destroy: () => void } } }).connection.stream.destroy(), 100);
      });

      const started = performance.now();
      await expect(auditResolution(resolutionData('connection-dropped'))).resolves.toBeUndefined();
      expect(performance.now() - started).toBeLessThan(5_000);
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(uncaught).not.toHaveBeenCalled();
      expect(getAuditCircuitBreakerStatsForTests()).toMatchObject({ state: CircuitState.CLOSED, consecutiveFailures: 1 });
      await expect.poll(() => pool.totalCount, { timeout: 3_000, interval: 50 }).toBe(0);
    } finally {
      process.off('uncaughtException', uncaught);
      if (previousDeadline === undefined) delete process.env.AUDIT_WRITE_DEADLINE_MS;
      else process.env.AUDIT_WRITE_DEADLINE_MS = previousDeadline;
      await lock.release();
    }
  }, 30_000);
});
