/**
 * GitHub issue #429, against a real Postgres (testcontainers): a connection lost while a spent-nonce store operation runs
 * fails that operation closed and does not end the process.
 *
 * The fake-client tests (spent-nonce-store-client-error.test.ts) pin the listener's lifetime. This file pins what a fake cannot:
 * with a real statement stuck on a real lock and the real client's socket cut, pg rejects the statement and then emits `error`
 * on the client. pg-pool has removed its own listener from a checked-out client, so without the store's listener that event is
 * thrown, and the server's `uncaughtException` handler exits the process. Here that shows as a call of the test's own
 * `uncaughtException` handler.
 *
 * The drop is an abrupt socket loss (a network drop, a failover, a server that vanished). A server-side `pg_terminate_backend`
 * would not show it: the server then sends an ErrorResponse first, and the failing statement releases (and ends) the client
 * before the `end` event.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool, PoolClient } from 'pg';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { createPostgresPool, type PostgresConfig } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';
import {
  createPostgresSpentNonceStore,
  createSpentNoncePool,
  SpentNonceStoreDeadlineError,
  type PostgresSpentNonceStore,
} from '../../../src/db/spent-nonce-store';
import { SPENT_NONCE_RETENTION_MS } from '../../../src/tools/confirmation-tokens';

const MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');
/** How long after the pool hands out its client the test cuts the client's socket. Well inside every deadline of the store. */
const DROP_AFTER_MS = 100;

const nonce = () => randomBytes(16).toString('hex');
const spendable = (value = nonce()) => ({ nonce: value, expiresAt: Date.now() + 900_000 });
const silentLogger = () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() });

/** The socket of a pg client, which the test cuts. */
type SocketOwner = { connection: { stream: { destroy: () => void } } };

describe('a connection lost while a spent-nonce store operation runs (real Postgres, issue #429)', () => {
  let container: StartedPostgreSqlContainer;
  let admin: Pool;
  let config: PostgresConfig;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    config = {
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: container.getDatabase(),
      user: container.getUsername(),
      password: container.getPassword(),
    };
    admin = createPostgresPool(config);
    await runMigrations(admin, MIGRATIONS_DIR);
  }, 90_000);

  afterAll(async () => {
    await admin?.end();
    await container?.stop();
  });

  /** Another connection holds `spent_nonces` ACCESS EXCLUSIVE, so a spend, a check or a prune batch blocks. */
  async function holdLock(): Promise<{ release: () => Promise<void> }> {
    const holder: PoolClient = await admin.connect();
    await holder.query('BEGIN');
    await holder.query('LOCK TABLE spent_nonces IN ACCESS EXCLUSIVE MODE');
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        await holder.query('ROLLBACK');
        holder.release();
      },
    };
  }

  /** A fresh store pool (so its connection count starts at 0) and a store over it. The pool is the store's real one. */
  function freshStore(): { pool: Pool; store: PostgresSpentNonceStore } {
    const pool = createSpentNoncePool(config);
    const store = createPostgresSpentNonceStore({ pool, retentionMs: SPENT_NONCE_RETENTION_MS, logger: silentLogger() });
    return { pool, store };
  }

  /** Cut the socket of the next client the pool hands out, as a network drop would. */
  function cutNextClientSocket(pool: Pool): void {
    pool.once('acquire', (client) => {
      setTimeout(() => (client as unknown as SocketOwner).connection.stream.destroy(), DROP_AFTER_MS);
    });
  }

  /** Run `scenario` with a lock held and an `uncaughtException` listener, which is what the server's handler would exit on. */
  async function withLockedTableAndWatchedProcess(
    scenario: (ctx: { lock: { release: () => Promise<void> }; uncaught: ReturnType<typeof vi.fn> }) => Promise<void>
  ): Promise<void> {
    const uncaught = vi.fn();
    process.on('uncaughtException', uncaught);
    const lock = await holdLock();
    try {
      await scenario({ lock, uncaught });
    } finally {
      process.off('uncaughtException', uncaught);
      await lock.release();
    }
  }

  /** Let the event loop run past the socket's `end`, where pg emits `error` on the client. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  it('a spend fails closed, the process survives, the client is destroyed, and nothing was spent', async () => {
    const { pool, store } = freshStore();
    const dropped = spendable();
    try {
      await withLockedTableAndWatchedProcess(async ({ lock, uncaught }) => {
        cutNextClientSocket(pool);

        const started = performance.now();
        const error = await store.spend(dropped).then(() => undefined, (e: unknown) => e);
        const elapsedMs = performance.now() - started;
        await settle();

        // The existing fail-closed answer: the statement's own rejection, not the deadline's.
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/Connection terminated unexpectedly/);
        expect(error).not.toBeInstanceOf(SpentNonceStoreDeadlineError);
        expect(elapsedMs).toBeLessThan(2_000);

        expect(uncaught).not.toHaveBeenCalled();
        await expect.poll(() => pool.totalCount, { timeout: 3_000, interval: 50 }).toBe(0);

        // Nothing was marked spent, and the store still works once the lock is gone.
        await lock.release();
        const rows = await admin.query('SELECT 1 FROM spent_nonces WHERE nonce_key = $1', [`token:${dropped.nonce}`]);
        expect(rows.rows).toHaveLength(0);
        await expect(store.spend(spendable())).resolves.toBe('spent');
      });
    } finally {
      await pool.end();
    }
  }, 30_000);

  it('a check fails closed and the process survives', async () => {
    const { pool, store } = freshStore();
    try {
      await withLockedTableAndWatchedProcess(async ({ uncaught }) => {
        cutNextClientSocket(pool);

        const error = await store.isVerdictSpent({ nonce: nonce() }).then(() => undefined, (e: unknown) => e);
        await settle();

        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/Connection terminated unexpectedly/);
        expect(error).not.toBeInstanceOf(SpentNonceStoreDeadlineError);
        expect(uncaught).not.toHaveBeenCalled();
        await expect.poll(() => pool.totalCount, { timeout: 3_000, interval: 50 }).toBe(0);
      });
    } finally {
      await pool.end();
    }
  }, 30_000);

  it('a prune batch ends its run with stoppedBy error and the process survives', async () => {
    const { pool, store } = freshStore();
    try {
      await withLockedTableAndWatchedProcess(async ({ uncaught }) => {
        cutNextClientSocket(pool);

        await expect(store.pruneNow()).resolves.toMatchObject({ started: true, stoppedBy: 'error' });
        await settle();

        expect(uncaught).not.toHaveBeenCalled();
        expect(store.isPruning()).toBe(false);
        await expect.poll(() => pool.totalCount, { timeout: 3_000, interval: 50 }).toBe(0);
      });
    } finally {
      await pool.end();
    }
  }, 30_000);

  it('a loss that arrives after the deadline released the client is the pool’s to handle: it reaches the pool’s error event and not the process', async () => {
    // The deadline wins while the statement is blocked: the store takes its listener off and releases the client with the
    // deadline error, and pg-pool puts its own listener on the client at that release. A loss on the client after that must go
    // to the pool, which has a listener (createPostgresPool's logs it); it must not be thrown.
    const pool = createSpentNoncePool(config);
    const store = createPostgresSpentNonceStore({ pool, retentionMs: SPENT_NONCE_RETENTION_MS, logger: silentLogger(), deadlineMs: 300 });
    const poolErrors = vi.fn();
    pool.on('error', poolErrors);
    let acquired: PoolClient | undefined;
    pool.once('acquire', (client) => {
      acquired = client;
    });
    try {
      await withLockedTableAndWatchedProcess(async ({ uncaught }) => {
        const error = await store.spend(spendable()).then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(SpentNonceStoreDeadlineError);
        expect(acquired).toBeDefined();

        const late = new Error('Connection terminated unexpectedly');
        expect(() => acquired!.emit('error', late)).not.toThrow();
        await settle();

        expect(poolErrors).toHaveBeenCalledWith(late, acquired);
        expect(uncaught).not.toHaveBeenCalled();
        await expect.poll(() => pool.totalCount, { timeout: 3_000, interval: 50 }).toBe(0);
      });
    } finally {
      await pool.end();
    }
  }, 30_000);

  it('a client reused by successful operations carries only the pool’s own error listener between them', async () => {
    const { pool, store } = freshStore();
    const seen = new Set<PoolClient>();
    pool.on('acquire', (client) => seen.add(client));
    try {
      for (let i = 0; i < 3; i++) {
        await expect(store.spend(spendable())).resolves.toBe('spent');
        // The first successful spend starts a prune run, which takes a client of its own while it runs. Let it finish, so the
        // next operation finds the same client idle.
        await store.currentPrune();
      }
      await expect(store.isVerdictSpent({ nonce: nonce() })).resolves.toBe(false);

      // One idle client served every operation, and what is on it now is the pool's idle listener alone.
      expect(seen.size).toBe(1);
      const [client] = [...seen];
      expect(client.listenerCount('error')).toBe(1);
    } finally {
      await pool.end();
    }
  }, 30_000);
});
