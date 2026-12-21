/**
 * Unit tests for the audit retention purge logic (PRD #40, Task 5).
 * TDD red phase: src/jobs/audit-retention-worker.ts does not exist yet.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool } from 'pg';
import { execFile } from 'node:child_process';
import * as path from 'path';
import { createPostgresPool } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';
import { runAuditRetention } from '../../../src/jobs/audit-retention-worker';
import { reconcileAuditRoles } from '../../../src/db/audit-roles';

const MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');

const WORKER = path.join('src', 'jobs', 'audit-retention-worker.ts');
// Allowlist, not a copy of process.env: the runner's environment holds real credentials (tests/unit/setup/load-local-env.ts
// sources .env) and none of them belong in a spawned child. Same rule as migrate-cli.test.ts.
const CHILD_ENV_ALLOWLIST = ['PATH', 'HOME', 'TMPDIR'];

/** Runs the real worker entry point with `postgresEnv` and the allowlisted variables; resolves with its exit code and output. */
function runWorker(postgresEnv: Record<string, string>): Promise<{ code: number; stdout: string; stderr: string }> {
  const env: Record<string, string> = { ...postgresEnv };
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ['-r', 'ts-node/register/transpile-only', WORKER],
      { cwd: path.join(__dirname, '../../..'), env, timeout: 40_000 },
      (error, stdout, stderr) => resolve({ code: error ? 1 : 0, stdout, stderr })
    );
  });
}

async function insertResolutionAt(pool: Pool, requestId: string, createdAt: Date): Promise<void> {
  await pool.query(
    `INSERT INTO resolutions (id, request_id, created_at, human_expression, resolved)
     VALUES (gen_random_uuid(), $1, $2, 'test', true)`,
    [requestId, createdAt]
  );
}

async function insertDispatchAt(pool: Pool, requestId: string, resolutionRequestId: string, createdAt: Date): Promise<void> {
  await pool.query(
    `INSERT INTO dispatches (id, request_id, resolution_request_id, created_at)
     VALUES (gen_random_uuid(), $1, $2, $3)`,
    [requestId, resolutionRequestId, createdAt]
  );
}

function daysAgo(n: number): Date {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000);
}

describe('runAuditRetention', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    pool = createPostgresPool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: container.getDatabase(),
      user: container.getUsername(),
      password: container.getPassword(),
    });
    await runMigrations(pool, MIGRATIONS_DIR);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE resolutions, dispatches');
  });

  it('deletes resolutions older than the retention window, keeps recent ones', async () => {
    await insertResolutionAt(pool, 'old-1', daysAgo(100));
    await insertResolutionAt(pool, 'old-2', daysAgo(91));
    await insertResolutionAt(pool, 'recent-1', daysAgo(10));

    const result = await runAuditRetention(pool, 90);

    expect(result.resolutionsDeleted).toBe(2);
    const remaining = await pool.query('SELECT request_id FROM resolutions ORDER BY request_id');
    expect(remaining.rows.map((r) => r.request_id)).toEqual(['recent-1']);
  });

  it('deletes dispatches older than the retention window, keeps recent ones', async () => {
    await insertResolutionAt(pool, 'r1', daysAgo(10));
    await insertDispatchAt(pool, 'old-dispatch', 'r1', daysAgo(100));
    await insertDispatchAt(pool, 'recent-dispatch', 'r1', daysAgo(5));

    const result = await runAuditRetention(pool, 90);

    expect(result.dispatchesDeleted).toBe(1);
    const remaining = await pool.query('SELECT request_id FROM dispatches ORDER BY request_id');
    expect(remaining.rows.map((r) => r.request_id)).toEqual(['recent-dispatch']);
  });

  it('does not delete a row exactly at the retention boundary (not yet expired)', async () => {
    await insertResolutionAt(pool, 'boundary', daysAgo(89));
    const result = await runAuditRetention(pool, 90);
    expect(result.resolutionsDeleted).toBe(0);
  });

  it('is a no-op (zero deletions) when nothing is old enough', async () => {
    await insertResolutionAt(pool, 'recent', daysAgo(1));
    const result = await runAuditRetention(pool, 90);
    expect(result.resolutionsDeleted).toBe(0);
    expect(result.dispatchesDeleted).toBe(0);
  });

  it('respects a custom retention window (not hardcoded to 90)', async () => {
    await insertResolutionAt(pool, 'r30', daysAgo(35));
    const result = await runAuditRetention(pool, 30);
    expect(result.resolutionsDeleted).toBe(1);
  });

  // -------------------------------------------------------------------------
  // CR-010: getRetentionDaysFromEnv is private (not exported) and is the only
  // thing standing between a bad AUDIT_RETENTION_DAYS value and a purge that
  // deletes live data. Rather than export it — a production change this task
  // is not allowed to make — run the real entry point in a child process and
  // read the clamped value back off its own log line, the same
  // observable-contract technique tests/unit/db/migrate-cli.test.ts uses for
  // that CLI's private main(). Deleting `raw > 0 ? raw : 90` from
  // src/jobs/audit-retention-worker.ts fails the -1/0 rows below.
  // -------------------------------------------------------------------------
  describe('getRetentionDaysFromEnv — via the worker entry point', () => {
    /** Runs the worker for real and returns the retentionDays it actually used. */
    async function retentionDaysUsed(auditRetentionDays?: string): Promise<number> {
      const { code, stdout, stderr } = await runWorker({
        POSTGRES_HOST: container.getHost(),
        POSTGRES_PORT: String(container.getMappedPort(5432)),
        POSTGRES_DB: container.getDatabase(),
        POSTGRES_USER: container.getUsername(),
        POSTGRES_PASSWORD: container.getPassword(),
        ...(auditRetentionDays === undefined ? {} : { AUDIT_RETENTION_DAYS: auditRetentionDays }),
      });
      expect(code, stderr).toBe(0);

      const match = /"retentionDays":(-?[\d.]+)/.exec(stdout);
      if (!match) throw new Error(`no retentionDays in worker output:\n${stdout}\n${stderr}`);
      return Number(match[1]);
    }

    it('clamps a negative AUDIT_RETENTION_DAYS to the 90-day default', async () => {
      // Unclamped this is the CR-010 hazard: a future cutoff purging live rows.
      expect(await retentionDaysUsed('-30')).toBe(90);
    }, 60_000);

    it('clamps zero to the 90-day default', async () => {
      // Zero is not "keep nothing", it is a misconfiguration — cutoff == now.
      expect(await retentionDaysUsed('0')).toBe(90);
    }, 60_000);

    it('falls back to 90 on a non-numeric AUDIT_RETENTION_DAYS', async () => {
      expect(await retentionDaysUsed('not-a-number')).toBe(90);
    }, 60_000);

    it('falls back to 90 when AUDIT_RETENTION_DAYS is unset', async () => {
      expect(await retentionDaysUsed()).toBe(90);
    }, 60_000);

    it('uses a valid positive AUDIT_RETENTION_DAYS as given', async () => {
      // Proves the fallback is a clamp, not an unconditional 90.
      expect(await retentionDaysUsed('30')).toBe(30);
    }, 60_000);
  });

  // GitHub #423 (design D7): the CronJob runs as the retention role, which cannot create anything, so the worker applies no
  // migration. It only runs its two deletes.
  describe('the worker as the retention role', () => {
    const PASSWORD = 'fixture-only';
    const asRetention = (database = container.getDatabase()) => ({
      POSTGRES_HOST: container.getHost(),
      POSTGRES_PORT: String(container.getMappedPort(5432)),
      POSTGRES_DB: database,
      POSTGRES_USER: 'retention_role',
      POSTGRES_PASSWORD: PASSWORD,
    });

    beforeAll(async () => {
      for (const role of ['server_role', 'retention_role']) await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}'`);
      await reconcileAuditRoles(pool, { roles: { server: 'server_role', retention: 'retention_role' }, logger: { warn: () => undefined, info: () => undefined } });
    });

    it('purges old rows with no right to create a table', async () => {
      await insertResolutionAt(pool, 'old', daysAgo(100));
      await insertDispatchAt(pool, 'old-dispatch', 'old', daysAgo(100));

      const { code, stdout, stderr } = await runWorker(asRetention());

      expect(code, stderr).toBe(0);
      expect(stdout).toContain('{"resolutionsDeleted":1,"dispatchesDeleted":1}');
    }, 60_000);

    it('creates no schema: on an empty database it fails at its first delete, and no table appears', async () => {
      await pool.query('CREATE DATABASE empty_audit');

      const { code, stderr } = await runWorker({ ...asRetention('empty_audit'), POSTGRES_USER: container.getUsername(), POSTGRES_PASSWORD: container.getPassword() });

      expect(code).toBe(1);
      expect(stderr).toContain('relation "resolutions" does not exist');
      const empty = createPostgresPool({ host: container.getHost(), port: container.getMappedPort(5432), database: 'empty_audit', user: container.getUsername(), password: container.getPassword() });
      try {
        expect((await empty.query("SELECT to_regclass('public._migrations') AS found")).rows[0].found).toBeNull();
      } finally {
        await empty.end();
      }
    }, 60_000);
  });
});

// ---------------------------------------------------------------------------
// CR-009 group 7.3: the suite above is all happy-path and needs a container.
// These cover the failure and boundary paths against a fake pool — a database
// that errors mid-purge or returns a null rowCount is not something the
// container tests can produce on demand.
// ---------------------------------------------------------------------------

/** Minimal pg.Pool stand-in: only `query` is ever touched by runAuditRetention. */
function fakePool(query: ReturnType<typeof vi.fn>): Pool {
  return { query } as unknown as Pool;
}

describe('runAuditRetention — failure paths (no database)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('propagates a failure on the resolutions delete and never touches dispatches', async () => {
    const query = vi.fn().mockRejectedValueOnce(new Error('deadlock detected'));

    await expect(runAuditRetention(fakePool(query), 90)).rejects.toThrow('deadlock detected');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('propagates a failure on the dispatches delete after resolutions succeeded', async () => {
    // Deliberately not transactional: the resolutions purge has already
    // committed when this throws. The CronJob's next run re-purges by cutoff,
    // so a partial purge is self-healing rather than corrupting.
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rowCount: 5 })
      .mockRejectedValueOnce(new Error('connection terminated'));

    await expect(runAuditRetention(fakePool(query), 90)).rejects.toThrow('connection terminated');
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('purges resolutions before dispatches (sequential, not concurrent)', async () => {
    const order: string[] = [];
    const query = vi.fn().mockImplementation(async (sql: string) => {
      order.push(sql.includes('resolutions') ? 'resolutions' : 'dispatches');
      return { rowCount: 0 };
    });

    await runAuditRetention(fakePool(query), 90);

    expect(order).toEqual(['resolutions', 'dispatches']);
  });

  it('treats a null rowCount as zero rather than emitting null in the result', async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: null });

    await expect(runAuditRetention(fakePool(query), 90)).resolves.toEqual({
      resolutionsDeleted: 0,
      dispatchesDeleted: 0,
    });
  });

  it('treats an undefined rowCount as zero', async () => {
    const query = vi.fn().mockResolvedValue({});

    await expect(runAuditRetention(fakePool(query), 90)).resolves.toEqual({
      resolutionsDeleted: 0,
      dispatchesDeleted: 0,
    });
  });
});

describe('runAuditRetention — cutoff construction (no database)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('binds the cutoff as a parameter, never interpolated into the SQL', async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 0 });

    await runAuditRetention(fakePool(query), 90);

    for (const [sql, params] of query.mock.calls) {
      expect(sql).toContain('created_at < $1');
      expect(sql).not.toMatch(/\d{4}-\d{2}-\d{2}/); // no date literal in the statement
      expect(params).toHaveLength(1);
      expect(params[0]).toBeInstanceOf(Date);
    }
  });

  it('computes the cutoff as exactly retentionDays before now', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-05T00:00:00.000Z'));
    const query = vi.fn().mockResolvedValue({ rowCount: 0 });

    await runAuditRetention(fakePool(query), 90);

    expect((query.mock.calls[0][1][0] as Date).toISOString()).toBe('2026-05-07T00:00:00.000Z');
  });

  it('uses the same cutoff for both statements', async () => {
    const query = vi.fn().mockResolvedValue({ rowCount: 0 });

    await runAuditRetention(fakePool(query), 90);

    expect((query.mock.calls[0][1][0] as Date).getTime()).toBe(
      (query.mock.calls[1][1][0] as Date).getTime()
    );
  });

  it('a retention window of 0 makes the cutoff "now" — everything already written expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-05T00:00:00.000Z'));
    const query = vi.fn().mockResolvedValue({ rowCount: 0 });

    await runAuditRetention(fakePool(query), 0);

    expect((query.mock.calls[0][1][0] as Date).toISOString()).toBe('2026-08-05T00:00:00.000Z');
  });

  it('a negative retention window puts the cutoff in the FUTURE — callers must not pass one', async () => {
    // What this pins: runAuditRetention performs no validation of its own, so a
    // negative window silently yields a cutoff in the future — i.e. it would
    // purge everything, including rows written seconds ago. That is why the
    // caller must clamp. It does NOT exercise the clamp itself: this calls
    // runAuditRetention directly and never reaches getRetentionDaysFromEnv.
    // The clamp has its own coverage in the 'getRetentionDaysFromEnv' suite.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-05T00:00:00.000Z'));
    const query = vi.fn().mockResolvedValue({ rowCount: 0 });

    await runAuditRetention(fakePool(query), -30);

    expect((query.mock.calls[0][1][0] as Date).toISOString()).toBe('2026-09-04T00:00:00.000Z');
  });

  it('reports the two counts independently, not a combined total', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rowCount: 7 })
      .mockResolvedValueOnce({ rowCount: 3 });

    await expect(runAuditRetention(fakePool(query), 90)).resolves.toEqual({
      resolutionsDeleted: 7,
      dispatchesDeleted: 3,
    });
  });
});
