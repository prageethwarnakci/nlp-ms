/**
 * Unit Tests: Lazy audit Postgres pool singleton (CR-009 group 6.5)
 *
 * The entire point of this module is *when* the pool is built, not what it can
 * query — so `./client` is faked at the boundary and no test opens a real
 * connection or needs a running database. The laziness is load-bearing: reading
 * POSTGRES_* at import time would break every tool path that never touches
 * Postgres (see the module's own header).
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/db/client', () => ({
  createPostgresPool: vi.fn(),
  getPostgresConfigFromEnv: vi.fn(),
}));

import { createPostgresPool, getPostgresConfigFromEnv } from '../../../src/db/client';
import { getAuditPool, resetAuditPoolForTests } from '../../../src/db/pool';

const CONFIG = {
  host: 'db.example.internal',
  port: 5432,
  database: 'nlp_audit_trail',
  user: 'nlp_audit',
  password: 'secret',
};

/** A stand-in for pg.Pool — nothing here ever connects. */
function fakePool(label: string) {
  return { label } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetAuditPoolForTests();
  vi.mocked(getPostgresConfigFromEnv).mockReturnValue(CONFIG);
  vi.mocked(createPostgresPool).mockReturnValue(fakePool('pool-1'));
});

describe('getAuditPool — lazy construction', () => {
  test('importing the module does not read config or build a pool', async () => {
    vi.resetModules();
    vi.clearAllMocks();

    await import('../../../src/db/pool');

    expect(getPostgresConfigFromEnv).not.toHaveBeenCalled();
    expect(createPostgresPool).not.toHaveBeenCalled();
  });

  test('builds the pool from env config on first call', () => {
    const pool = getAuditPool();

    expect(getPostgresConfigFromEnv).toHaveBeenCalledTimes(1);
    expect(createPostgresPool).toHaveBeenCalledTimes(1);
    expect(createPostgresPool).toHaveBeenCalledWith(CONFIG);
    expect(pool).toBe(vi.mocked(createPostgresPool).mock.results[0].value);
  });
});

describe('getAuditPool — singleton caching', () => {
  test('returns the same instance on repeated calls', () => {
    const first = getAuditPool();
    const second = getAuditPool();
    const third = getAuditPool();

    expect(second).toBe(first);
    expect(third).toBe(first);
  });

  test('does not re-read env config or rebuild the pool once cached', () => {
    getAuditPool();
    getAuditPool();
    getAuditPool();

    expect(getPostgresConfigFromEnv).toHaveBeenCalledTimes(1);
    expect(createPostgresPool).toHaveBeenCalledTimes(1);
  });

  test('a later env change is ignored while the pool is cached', () => {
    const first = getAuditPool();

    vi.mocked(getPostgresConfigFromEnv).mockReturnValue({ ...CONFIG, host: 'moved.example' });

    expect(getAuditPool()).toBe(first);
    expect(createPostgresPool).toHaveBeenCalledTimes(1);
  });
});

describe('resetAuditPoolForTests', () => {
  test('drops the cache so the next call re-reads config and rebuilds', () => {
    const first = getAuditPool();

    vi.mocked(createPostgresPool).mockReturnValue(fakePool('pool-2'));
    resetAuditPoolForTests();
    const second = getAuditPool();

    expect(second).not.toBe(first);
    expect(getPostgresConfigFromEnv).toHaveBeenCalledTimes(2);
    expect(createPostgresPool).toHaveBeenCalledTimes(2);
  });

  test('picks up a changed env config after a reset', () => {
    getAuditPool();

    const moved = { ...CONFIG, host: 'moved.example', port: 6543 };
    vi.mocked(getPostgresConfigFromEnv).mockReturnValue(moved);
    resetAuditPoolForTests();
    getAuditPool();

    expect(createPostgresPool).toHaveBeenLastCalledWith(moved);
  });

  test('is safe to call when no pool was ever created', () => {
    expect(() => resetAuditPoolForTests()).not.toThrow();
    expect(createPostgresPool).not.toHaveBeenCalled();
  });

  test('is idempotent across repeated calls', () => {
    getAuditPool();
    resetAuditPoolForTests();
    resetAuditPoolForTests();

    expect(() => getAuditPool()).not.toThrow();
    expect(createPostgresPool).toHaveBeenCalledTimes(2);
  });
});

describe('getAuditPool — failure paths', () => {
  test('propagates a missing-env-var config error instead of returning a broken pool', () => {
    vi.mocked(getPostgresConfigFromEnv).mockImplementation(() => {
      throw new Error('Missing required environment variable: POSTGRES_HOST');
    });

    expect(() => getAuditPool()).toThrow('Missing required environment variable: POSTGRES_HOST');
    expect(createPostgresPool).not.toHaveBeenCalled();
  });

  test('does not cache a failed construction — a later call retries and can succeed', () => {
    vi.mocked(getPostgresConfigFromEnv).mockImplementationOnce(() => {
      throw new Error('Missing required environment variable: POSTGRES_PASSWORD');
    });

    expect(() => getAuditPool()).toThrow(/POSTGRES_PASSWORD/);

    // Config now valid (e.g. the secret was mounted late) — no reset needed.
    const pool = getAuditPool();
    expect(pool).toBeDefined();
    expect(createPostgresPool).toHaveBeenCalledTimes(1);
  });

  test('propagates a pool-construction failure and leaves nothing cached', () => {
    vi.mocked(createPostgresPool).mockImplementationOnce(() => {
      throw new Error('pool construction failed');
    });

    expect(() => getAuditPool()).toThrow('pool construction failed');

    const pool = getAuditPool();
    expect(pool).toBeDefined();
    expect(createPostgresPool).toHaveBeenCalledTimes(2);
  });
});
