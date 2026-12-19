/**
 * Unit Test: the wait for the database ends at its budget even when the database accepts the connection and never answers
 * (GitHub #662, OpenSpec change migrate-cli-wait-for-database, cross-agent review CR-001)
 *
 * The pool's `connectionTimeoutMillis` (3 s) bounds connecting only, and the audit pool sets no `query_timeout`. Before the fix,
 * `waitForDatabase` awaited `SELECT 1` with no bound of its own, so a server that accepts the connection, logs the client in and then
 * says nothing held the check, and the command, for ever. Here a real `pg` pool (`createPostgresPool`, the audit pool's own settings)
 * talks over a real socket to a fake server that does exactly that (helpers/hung-postgres-server.ts), with the real clock and the real
 * sleep. The loop with a fake clock is in wait-for-database.test.ts.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Pool } from 'pg';
import { createPostgresPool } from '../../../src/db/client';
import { waitForDatabase } from '../../../src/db/wait-for-database';
import { waitForAuditRoles } from '../../../src/db/audit-roles';
import { startHungPostgresServer, type HungPostgresServer } from './helpers/hung-postgres-server';

describe('waitForDatabase against a server that accepts the connection and never answers (CR-001)', () => {
  let server: HungPostgresServer;
  let pool: Pool;

  beforeEach(async () => {
    server = await startHungPostgresServer();
    pool = createPostgresPool({ host: '127.0.0.1', port: server.port, database: 'nlp_audit_trail', user: 'nlp_audit', password: 'secret' });
  });

  afterEach(async () => {
    // The server goes first: a check that is still hung then fails, so the pool has nothing checked out and can end.
    await server.stop();
    await pool.end();
  });

  test(
    'each check is cut off, its connection is closed, and the command ends with the budget error a few seconds after the budget',
    { timeout: 10_000 },
    async () => {
      const logger = { warn: vi.fn() };
      const started = Date.now();

      const error = (await waitForDatabase(pool, { budgetSeconds: 1, checkTimeoutMs: 500, logger }).catch((caught: unknown) => caught)) as Error;
      const elapsedMs = Date.now() - started;

      // Ended by the loop, not by the test's own timeout: the budget is 1 s and a check is cut off after 0.5 s.
      expect(elapsedMs).toBeLessThan(5_000);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('within 1 second');
      expect(error.message).toContain('did not answer SELECT 1');

      // Each cut-off check is waited through and logged as a timeout, never with the text of pg's error.
      const lines = logger.warn.mock.calls.map((call) => call[1] as Record<string, unknown>);
      expect(lines.length).toBeGreaterThanOrEqual(1);
      for (const line of lines) expect(line).toMatchObject({ operation: 'migrate', reason: 'connect', code: 'ETIMEDOUT', budgetSeconds: 1 });
      expect(JSON.stringify(lines)).not.toContain('Query read timeout');

      // The cut-off checks left no client behind: a hung connection was not put back in the pool and reused (that would give one
      // connection for every check), and the server sees each connection close.
      expect(server.opened).toBeGreaterThanOrEqual(2);
      await vi.waitFor(() => expect(server.closed).toBe(server.opened), { timeout: 3_000 });
    }
  );

  // The wait for the audit database roles runs on the same pool after the database wait (GitHub #423, review CR-A-01).
  test('the check for the audit database roles is cut off too, and ends at the budget naming the roles', { timeout: 10_000 }, async () => {
    const started = Date.now();

    const error = (await waitForAuditRoles(pool, { server: 'nlp_ms_server' }, { budgetSeconds: 1, checkTimeoutMs: 500, logger: { warn: vi.fn() } }).catch(
      (caught: unknown) => caught
    )) as Error;

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(error.message).toContain('did not answer');
    expect(error.message).toContain('nlp_ms_server');
    expect(error.message).toContain('within 1 second');
    await vi.waitFor(() => expect(server.closed).toBe(server.opened), { timeout: 3_000 });
  });
});
