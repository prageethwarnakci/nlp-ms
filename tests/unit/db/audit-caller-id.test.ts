/**
 * Unit tests: audit rows name the caller (OpenSpec change add-per-caller-authentication, capability caller-authentication,
 * "Audit rows name the caller"; design D6).
 *
 * The rows carry `caller_id`. The chart applies migrations in a post-upgrade hook, so a new pod can write before the column
 * exists: such an insert (SQLSTATE 42703) is retried once without it, inside the same guarded write. The retry itself is
 * tested against a fake pool, and against a real Postgres that has not had migration 006.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Pool } from 'pg';

const { queryMock, releaseMock, connectMock } = vi.hoisted(() => ({ queryMock: vi.fn(), releaseMock: vi.fn(), connectMock: vi.fn() }));

vi.mock('../../../src/db/pool', () => ({
  getAuditPool: vi.fn(() => ({ connect: connectMock })),
  resetAuditPoolForTests: vi.fn(),
}));

import {
  auditDispatch,
  auditResolution,
  resetAuditCallerColumnWarningForTests,
  resetAuditCircuitBreakerForTests,
  writeDispatch,
  writeResolution,
} from '../../../src/db/audit-repository';
import { createPostgresPool } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';
import { ConsoleLogger } from '../../../src/core/error-handling';
import { requestContext } from '../../../src/interfaces/request-context';
import { buildResolutionAuditData } from '../../../src/tools/intent-resolution';
import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent';
import { breakerCounts, dispatchData, fakeClient, resolutionData } from './helpers/audit-rows';

const MIGRATIONS_DIR = join(__dirname, '../../../migrations');
const NOT_APPLIED = 'migration 006';

const undefinedColumn = (): Error => Object.assign(new Error('column "caller_id" of relation "x" does not exist'), { code: '42703' });

const counts = breakerCounts();
const warn = vi.spyOn(ConsoleLogger.prototype, 'warn');
const migrationWarnings = (): number => warn.mock.calls.filter(([message]) => String(message).includes(NOT_APPLIED)).length;

interface Sent {
  text: string;
  values: unknown[];
}
const sent = (): Sent[] => queryMock.mock.calls.map(([query]) => query as Sent);

const as = <T>(userId: string, call: () => T): T => requestContext.run({ identity: { userId, groups: [], source: 'token', roles: [] } }, call);

beforeEach(() => {
  queryMock.mockReset().mockResolvedValue({ rows: [] });
  releaseMock.mockReset();
  connectMock.mockReset().mockImplementation(async () => fakeClient(queryMock, releaseMock));
  warn.mockClear();
  resetAuditCircuitBreakerForTests();
  resetAuditCallerColumnWarningForTests();
  counts.rebase();
});

describe('the insert names the caller', () => {
  it.each([
    { table: 'resolutions', write: () => auditResolution({ ...resolutionData('r-1'), caller_id: 'alice' }) },
    { table: 'dispatches', write: () => auditDispatch({ ...dispatchData('d-1'), caller_id: 'alice' }) },
  ])('$table has caller_id, with a placeholder for it', async ({ table, write }) => {
    await write();

    expect(sent()).toHaveLength(1);
    const { text, values } = sent()[0];
    expect(text).toContain(`INSERT INTO ${table}`);
    expect(text).toContain('caller_id');
    expect(values.at(-1)).toBe('alice');
    expect(text).toContain(`$${values.length})`);
  });

  it('a dispatch carries the caller of its request, and an unauthenticated one is anonymous', async () => {
    await as('alice', () => handleDispatchIntentTool(null, new ConsoleLogger('test'), {} as never));
    await handleDispatchIntentTool(null, new ConsoleLogger('test'), {} as never);

    expect(sent().map(({ values }) => values.at(-1))).toEqual(['alice', 'anonymous']);
  });

  it('a resolution carries the caller of its request, and an unauthenticated one is anonymous', () => {
    expect(as('bob', () => buildResolutionAuditData('r', 'x', undefined, { resolved: false }).caller_id)).toBe('bob');
    expect(buildResolutionAuditData('r', 'x', undefined, { resolved: false }).caller_id).toBe('anonymous');
  });
});

describe('a write before migration 006 has run', () => {
  it.each([
    { table: 'resolutions', write: () => auditResolution({ ...resolutionData('r-2'), caller_id: 'alice' }) },
    { table: 'dispatches', write: () => auditDispatch({ ...dispatchData('d-2'), caller_id: 'alice' }) },
  ])('$table: is sent once more without caller_id on the same client, and the breaker records one success', async ({ table, write }) => {
    queryMock.mockRejectedValueOnce(undefinedColumn());

    await expect(write()).resolves.toBeUndefined();

    const [first, second] = sent();
    expect(sent()).toHaveLength(2);
    expect(second.text).toContain(`INSERT INTO ${table}`);
    expect(second.text).not.toContain('caller_id');
    expect(second.values).toEqual(first.values.slice(0, -1));
    expect(second.text).toContain(`$${second.values.length})`);
    expect(second.text).not.toContain(`$${first.values.length}`);
    expect(connectMock).toHaveBeenCalledTimes(1);
    expect(releaseMock.mock.calls).toEqual([[undefined]]);
    expect(counts.stats()).toMatchObject({ totalSuccesses: 1, totalFailures: 0 });
    expect(migrationWarnings()).toBe(1);
  });

  it('warns the first time only', async () => {
    queryMock.mockRejectedValueOnce(undefinedColumn()).mockResolvedValueOnce({}).mockRejectedValueOnce(undefinedColumn());

    await auditDispatch(dispatchData('d-3'));
    await auditDispatch(dispatchData('d-4'));

    expect(sent()).toHaveLength(4);
    expect(migrationWarnings()).toBe(1);
  });

  it('is retried once only: a second failure counts once for the breaker and drops the client', async () => {
    queryMock.mockRejectedValue(undefinedColumn());

    await expect(auditDispatch(dispatchData('d-5'))).resolves.toBeUndefined();

    expect(sent()).toHaveLength(2);
    expect(counts.stats()).toMatchObject({ totalSuccesses: 0, totalFailures: 1 });
    expect(releaseMock.mock.calls[0][0]).toBeInstanceOf(Error);
  });

  it('does not retry any other failure', async () => {
    queryMock.mockRejectedValueOnce(Object.assign(new Error('duplicate key'), { code: '23505' }));

    await auditDispatch(dispatchData('d-6'));

    expect(sent()).toHaveLength(1);
    expect(counts.stats()).toMatchObject({ totalFailures: 1 });
    expect(migrationWarnings()).toBe(0);
  });

  it('sends no retry once the write has passed its deadline', async () => {
    vi.useFakeTimers();
    try {
      let fail: (error: Error) => void = () => undefined;
      queryMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = reject)));
      const write = auditDispatch(dispatchData('d-7'));
      await vi.advanceTimersByTimeAsync(2_000);
      await write;

      fail(undefinedColumn());
      await vi.advanceTimersByTimeAsync(0);

      expect(sent()).toHaveLength(1);
      expect(counts.stats()).toMatchObject({ totalFailures: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('against Postgres (testcontainers)', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;
  let before006: string;

  beforeAll(async () => {
    mkdirSync('./tmp', { recursive: true });
    before006 = mkdtempSync('./tmp/migrations-before-006-');
    for (const file of readdirSync(MIGRATIONS_DIR).filter((name) => /^00[1-5]_/.test(name))) {
      copyFileSync(join(MIGRATIONS_DIR, file), join(before006, file));
    }
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    pool = createPostgresPool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: container.getDatabase(),
      user: container.getUsername(),
      password: container.getPassword(),
    });
    await runMigrations(pool, before006);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
    rmSync(before006, { recursive: true, force: true });
  });

  const rows = async (table: string, requestId: string) => (await pool.query(`SELECT * FROM ${table} WHERE request_id = $1`, [requestId])).rows;

  it('writes both rows before the column exists, and names the caller once migration 006 has run', async () => {
    await writeResolution(pool, { ...resolutionData('req-early'), caller_id: 'alice' });
    await writeDispatch(pool, { ...dispatchData('disp-early'), caller_id: 'alice' });
    expect(await rows('resolutions', 'req-early')).toHaveLength(1);
    expect(await rows('dispatches', 'disp-early')).toHaveLength(1);
    expect(migrationWarnings()).toBe(1);

    expect((await runMigrations(pool, MIGRATIONS_DIR)).applied).toEqual([6]);
    await writeResolution(pool, { ...resolutionData('req-late'), caller_id: 'alice' });
    await writeDispatch(pool, { ...dispatchData('disp-late'), caller_id: 'bob' });

    expect((await rows('resolutions', 'req-late'))[0].caller_id).toBe('alice');
    expect((await rows('dispatches', 'disp-late'))[0].caller_id).toBe('bob');
    // A row written before the column existed reads NULL.
    expect((await rows('dispatches', 'disp-early'))[0].caller_id).toBeNull();
  });
});
