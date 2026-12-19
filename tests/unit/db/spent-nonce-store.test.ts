/**
 * The Postgres spent-nonce store (OpenSpec change share-dispatch-spent-nonce-store, GitHub issue #350; design D2, D4, D5
 * and D9).
 *
 * Against a real Postgres (testcontainers, the real migrations applied):
 *   - the spend is one transaction on one client: the token key, then the verdict key, each an insert that does nothing on
 *     a conflict; a refusal rolls back, so it marks nothing (D2);
 *   - of N concurrent spends of one nonce, each on its own connection, exactly one is `spent`;
 *   - a new pool (a restarted server) sees every earlier spend;
 *   - pruning deletes only rows past the retention bound, in bounded batches and runs that never overlap, and a run that
 *     stops before the end warns that expired rows may remain (D4);
 *   - every failure rejects (fails closed), and each operation ends by its deadline, measured before the checkout (D5).
 *
 * With a fake pool and client (no database), the deadline's single settlement: a checkout that resolves after the deadline
 * is released with an error and never used, a COMMIT confirmed after the deadline never reports `spent`, a silent
 * connection rejects at the deadline, and nothing runs after the deadline (cross-agent review CR-005). Prune batches run
 * under the same deadline, and the run flag is cleared whatever ends the run (CR-002). Logged store errors carry only the
 * allowlisted fields (CR-004).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool } from 'pg';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { createPostgresPool, PostgresConfigError, type PostgresConfig } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';
import {
  createPostgresSpentNonceStore,
  createSpentNoncePool,
  SpentNonceStoreDeadlineError,
  SPENT_NONCE_STORE_DEADLINE_MS,
  SPENT_NONCE_POOL_SETTINGS,
  SPENT_NONCE_CHECK_LIMITS,
  SPENT_NONCE_PRUNE_LIMITS,
  type PostgresSpentNonceStoreOptions,
  type StoreClient,
  type StorePool,
  type StoreQueryResult,
} from '../../../src/db/spent-nonce-store';
import { dbErrorFields } from '../../../src/db/db-error-fields';
import { SPENT_NONCE_RETENTION_MS } from '../../../src/tools/confirmation-tokens';

const REAL_MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');
/** How far past a deadline an operation may still settle in these tests: timers and the event loop, not the database. */
const DEADLINE_MARGIN_MS = 1_000;

const nonce = () => randomBytes(16).toString('hex');
const spendable = (expiresAt = Date.now() + 900_000) => ({ nonce: nonce(), expiresAt });

function silentLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
}

/**
 * The rest of what the store asks of a client: it keeps an `error` listener on it while it holds it (issue #429). These fakes
 * never emit, so the two methods do nothing; the listener's own behaviour is in spent-nonce-store-client-error.test.ts.
 */
const noClientErrorEvents = { on: () => undefined, removeListener: () => undefined };

/** Every argument of every call of `logger`, as one text. */
function logged(logger: ReturnType<typeof silentLogger>): string {
  return JSON.stringify(Object.values(logger).flatMap((fn) => fn.mock.calls));
}

describe('dbErrorFields: the one sanitiser for store and pool errors (cross-agent review CR-004)', () => {
  const NONCE = '0123456789abcdef0123456789abcdef';

  it.each([
    ['statement_timeout', '57014', 'statement_timeout'],
    ['undefined_table', '42P01', 'undefined_table'],
    ['deadlock', '40P01', 'deadlock'],
    ['serialization', '40001', 'serialization'],
    ['admin_shutdown', '57P01', 'connection_lost'],
    ['unique_violation', '23505', 'other'],
  ])('a database error with SQLSTATE %s maps to its code and a fixed reason', (_label, code, reason) => {
    const error = Object.assign(new Error(`text with ${NONCE}`), { code, detail: `Key (nonce_key)=(token:${NONCE})` });
    expect(dbErrorFields(error, 'spend')).toEqual({ operation: 'spend', reason, sqlstate: code });
  });

  it.each([
    ['ECONNREFUSED', 'connect'],
    ['ENOTFOUND', 'connect'],
    ['ETIMEDOUT', 'connect'],
    ['ECONNRESET', 'connection_lost'],
    ['EPIPE', 'connection_lost'],
  ])('a socket error %s maps to %s, with no sqlstate', (code, reason) => {
    const error = Object.assign(new Error(`connect ${code} 127.0.0.1:1 ${NONCE}`), { code, errno: -1, syscall: 'connect' });
    expect(dbErrorFields(error, 'check')).toEqual({ operation: 'check', reason });
  });

  it('the deadline maps to reason deadline', () => {
    expect(dbErrorFields(new SpentNonceStoreDeadlineError(), 'prune')).toEqual({ operation: 'prune', reason: 'deadline' });
  });

  // GitHub #662: the migrate CLI's wait for the database logs through this sanitiser, as operation `migrate`.
  it.each([
    ['a refused connection', Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:1'), { code: 'ECONNREFUSED', errno: -111, syscall: 'connect' })],
    ['a reset connection', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET', errno: -104, syscall: 'read' })],
    ['a database starting up (57P03)', Object.assign(new Error(`the database system is starting up ${NONCE}`), { code: '57P03' })],
    ['too many connections (53300)', Object.assign(new Error('sorry, too many clients already'), { code: '53300' })],
    ['an authentication error (28P01)', Object.assign(new Error(`password authentication failed ${NONCE}`), { code: '28P01' })],
    ['pg-pool connect timeout', new Error('timeout exceeded when trying to connect')],
    ['a value that is not an Error', `plain ${NONCE}`],
  ])('the operation migrate gives %s the reason and sqlstate it gets under pool, and nothing else', (_label, error) => {
    const migrate = dbErrorFields(error, 'migrate');
    const pool = dbErrorFields(error, 'pool');

    expect(migrate).toEqual({ ...pool, operation: 'migrate' });
    expect(migrate.operation).toBe('migrate');
    expect(Object.keys(migrate).every((key) => ['operation', 'reason', 'sqlstate'].includes(key))).toBe(true);
    expect(JSON.stringify(migrate)).not.toContain(NONCE);
  });

  it('a pg-pool checkout timeout maps to connect, and a dropped connection to connection_lost', () => {
    expect(dbErrorFields(new Error('timeout exceeded when trying to connect'), 'spend')).toEqual({ operation: 'spend', reason: 'connect' });
    expect(dbErrorFields(new Error('Connection terminated unexpectedly'), 'spend')).toEqual({ operation: 'spend', reason: 'connection_lost' });
  });

  it('a code that is not five upper-case letters or digits is never reported', () => {
    expect(dbErrorFields(Object.assign(new Error('x'), { code: `token:${NONCE}` }), 'spend')).toEqual({ operation: 'spend', reason: 'other' });
    expect(dbErrorFields(Object.assign(new Error('x'), { code: '23505; DROP' }), 'spend')).toEqual({ operation: 'spend', reason: 'other' });
    expect(dbErrorFields(Object.assign(new Error('x'), { code: 'abcde' }), 'spend')).toEqual({ operation: 'spend', reason: 'other' });
  });

  it('anything thrown, an Error or not, yields only the three allowlisted keys and none of its text', () => {
    for (const thrown of [`plain ${NONCE}`, { message: NONCE, detail: NONCE }, null, undefined, 42, new TypeError(NONCE)]) {
      const fields = dbErrorFields(thrown, 'pool');
      expect(Object.keys(fields).every((key) => ['operation', 'reason', 'sqlstate'].includes(key))).toBe(true);
      expect(JSON.stringify(fields)).not.toContain(NONCE);
    }
  });
});

describe('the store pool settings (design D3, D5)', () => {
  it('a dedicated pool of 4 with the connect, statement, idle-in-transaction and query timeouts', () => {
    expect(SPENT_NONCE_STORE_DEADLINE_MS).toBe(3_000);
    expect(SPENT_NONCE_POOL_SETTINGS).toEqual({
      max: 4,
      connectionTimeoutMillis: 2_000,
      statementTimeoutMillis: 2_000,
      idleInTransactionSessionTimeoutMillis: 5_000,
      queryTimeoutMillis: 2_500,
    });
    const pool = createSpentNoncePool({ host: '127.0.0.1', port: 1, database: 'x', user: 'x', password: 'x' });
    expect(pool.options).toMatchObject({
      max: 4,
      connectionTimeoutMillis: 2_000,
      statement_timeout: 2_000,
      idle_in_transaction_session_timeout: 5_000,
      query_timeout: 2_500,
    });
    return pool.end();
  });

  it('the prune limits are the design\'s', () => {
    expect(SPENT_NONCE_PRUNE_LIMITS).toEqual({
      batchRows: 1_000,
      maxBatches: 20,
      runTimeLimitMs: 5_000,
      minIntervalAfterSpendMs: 60_000,
      timerIntervalMs: 600_000,
    });
  });
});

describe('the Postgres store against a real database', () => {
  let container: StartedPostgreSqlContainer;
  let config: PostgresConfig;
  let admin: Pool;
  const pools: Pool[] = [];

  /** A pool with the store's settings, closed after the file. */
  function storePool(): Pool {
    const pool = createSpentNoncePool(config);
    pools.push(pool);
    return pool;
  }

  /** A pool with no server-side statement timeout: the client-side deadline is the only bound. */
  function plainPool(): Pool {
    const pool = createPostgresPool(config);
    pools.push(pool);
    return pool;
  }

  const stores: Array<ReturnType<typeof createPostgresSpentNonceStore>> = [];

  /** A store on `pool`. Kept, so the pruning tests can wait for the runs that earlier spends started in the background. */
  function newStore(pool: PostgresSpentNonceStoreOptions['pool'] = storePool(), extra: Partial<PostgresSpentNonceStoreOptions> = {}) {
    const store = createPostgresSpentNonceStore({ pool, retentionMs: SPENT_NONCE_RETENTION_MS, logger: silentLogger(), ...extra });
    stores.push(store);
    return store;
  }

  async function rowKeys(...keys: string[]): Promise<string[]> {
    const result = await admin.query('SELECT nonce_key FROM spent_nonces WHERE nonce_key = ANY($1) ORDER BY nonce_key', [keys]);
    return result.rows.map((r) => r.nonce_key as string);
  }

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
    await runMigrations(admin, REAL_MIGRATIONS_DIR);
  }, 60_000);

  afterAll(async () => {
    await Promise.all(pools.map((pool) => pool.end().catch(() => undefined)));
    await admin?.end();
    await container?.stop();
  });

  describe('the atomic spend (design D2)', () => {
    it('a spend records both keys; a replay of the token is token-used', async () => {
      const store = newStore();
      const token = spendable();
      const verdict = spendable();

      expect(await store.isVerdictSpent(verdict)).toBe(false);
      expect(await store.spend(token, verdict)).toBe('spent');
      expect(await rowKeys(`token:${token.nonce}`, `verdict:${verdict.nonce}`)).toHaveLength(2);
      expect(await store.isVerdictSpent(verdict)).toBe(true);
      expect(await store.spend(token, verdict)).toBe('token-used');
    });

    it('stores the expiry it was given, and when it was spent', async () => {
      const store = newStore();
      const token = spendable(Date.UTC(2030, 0, 1, 12, 0, 0, 123));
      expect(await store.spend(token)).toBe('spent');
      const result = await admin.query('SELECT expires_at, spent_at FROM spent_nonces WHERE nonce_key = $1', [`token:${token.nonce}`]);
      expect((result.rows[0].expires_at as Date).getTime()).toBe(token.expiresAt);
      expect(Math.abs((result.rows[0].spent_at as Date).getTime() - Date.now())).toBeLessThan(60_000);
    });

    it('a second token for a spent verdict is verdict-used, and its token row is not recorded', async () => {
      const store = newStore();
      const verdict = spendable();
      expect(await store.spend(spendable(), verdict)).toBe('spent');

      const second = spendable();
      expect(await store.spend(second, verdict)).toBe('verdict-used');
      expect(await rowKeys(`token:${second.nonce}`)).toEqual([]);
      // Refused, so it marked nothing: the same token still spends with another verdict.
      expect(await store.spend(second, spendable())).toBe('spent');
    });

    it('when the token and the verdict are both spent, token-used wins', async () => {
      const store = newStore();
      const token = spendable();
      const verdict = spendable();
      expect(await store.spend(token, verdict)).toBe('spent');
      expect(await store.spend(token, verdict)).toBe('token-used');
    });

    it('a token-only spend records only the token key', async () => {
      const store = newStore();
      const token = spendable();
      expect(await store.spend(token)).toBe('spent');
      expect(await store.spend(token)).toBe('token-used');
      const result = await admin.query("SELECT nonce_key FROM spent_nonces WHERE nonce_key LIKE '%' || $1", [token.nonce]);
      expect(result.rows.map((r) => r.nonce_key)).toEqual([`token:${token.nonce}`]);
    });

    it('a token nonce and a verdict nonce with the same text do not collide', async () => {
      const store = newStore();
      const token = spendable();
      expect(await store.spend(token, { nonce: token.nonce, expiresAt: token.expiresAt })).toBe('spent');
    });

    it('N concurrent spends of one token nonce, each on its own connection: exactly one is spent', async () => {
      const token = spendable();
      const stores = Array.from({ length: 8 }, () => newStore(createSpentNoncePool({ ...config, max: 1 })));
      const outcomes = await Promise.all(stores.map((store) => store.spend(token, spendable())));
      expect(outcomes.filter((o) => o === 'spent')).toHaveLength(1);
      expect(outcomes.filter((o) => o === 'token-used')).toHaveLength(7);
      await Promise.all(stores.map((store) => store.close()));
    });

    it('N concurrent spends of one verdict nonce with different tokens: exactly one is spent, and no loser\'s token is recorded', async () => {
      const verdict = spendable();
      const tokens = Array.from({ length: 8 }, () => spendable());
      const stores = tokens.map(() => newStore(createSpentNoncePool({ ...config, max: 1 })));
      const outcomes = await Promise.all(stores.map((store, i) => store.spend(tokens[i], verdict)));
      expect(outcomes.filter((o) => o === 'spent')).toHaveLength(1);
      expect(outcomes.filter((o) => o === 'verdict-used')).toHaveLength(7);
      expect(await rowKeys(...tokens.map((t) => `token:${t.nonce}`))).toHaveLength(1);
      await Promise.all(stores.map((store) => store.close()));
    });

    it('a new pool (a restarted server) sees the earlier spends', async () => {
      const token = spendable();
      const verdict = spendable();
      const before = newStore(createSpentNoncePool(config));
      expect(await before.spend(token, verdict)).toBe('spent');
      await before.close();

      const after = newStore(createSpentNoncePool(config));
      expect(await after.spend(token, verdict)).toBe('token-used');
      expect(await after.isVerdictSpent(verdict)).toBe(true);
      expect(await after.spend(spendable(), verdict)).toBe('verdict-used');
      await after.close();
    });
  });

  describe('a flood of bootstrap checks (GitHub issue #422)', () => {
    it('on a real pool of 4, 20 spends made during a flood of 200 callers checking one spent verdict are all spent', async () => {
      const store = newStore();
      const verdict = spendable();
      expect(await store.spend(spendable(), verdict)).toBe('spent');

      let flooding = true;
      const flood = Array.from({ length: 200 }, async () => {
        while (flooding) {
          await store.isVerdictSpent(verdict).catch(() => undefined); // answered true, or refused for load
          await new Promise((resolve) => setImmediate(resolve));
        }
      });

      const outcomes: string[] = [];
      for (let i = 0; i < 20; i += 1) {
        outcomes.push(await store.spend(spendable(), spendable()).catch((error: unknown) => `refused:${dbErrorFields(error, 'spend').reason}`));
      }
      flooding = false;
      await Promise.all(flood);

      expect(outcomes).toEqual(Array(20).fill('spent'));
      // The flood did not leave the store unusable: a check after it is answered.
      expect(await store.isVerdictSpent(verdict)).toBe(true);
    }, 30_000);
  });

  describe('checks that wait for a connection while the pool is held (cross-agent review CR-001 of PR #495)', () => {
    it('on a real pool of 4 held by long statements, pool.waitingCount stays at or below the checks the gate lets in, through a flood', async () => {
      const pool = storePool();
      // A check's deadline (1.5 s) is shorter than the pool's checkout timeout (2 s): its abandoned request would stay queued.
      const store = newStore(pool, { deadlineMs: 1_500 });
      const held = await Promise.all(Array.from({ length: SPENT_NONCE_POOL_SETTINGS.max }, () => pool.connect()));
      held.forEach((client) => void client.query('SELECT pg_sleep(30)').catch(() => undefined));

      let peakWaiting = 0;
      try {
        const sample = setInterval(() => {
          peakWaiting = Math.max(peakWaiting, pool.waitingCount);
        }, 5);
        let flooding = true;
        const flood = Array.from({ length: 30 }, async (_unused, i) => {
          await new Promise((resolve) => setTimeout(resolve, i)); // jitter
          while (flooding) {
            await store.isVerdictSpent(spendable()).catch(() => undefined);
            await new Promise((resolve) => setTimeout(resolve, 1));
          }
        });
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        flooding = false;
        await Promise.all(flood);
        clearInterval(sample);
      } finally {
        // Give the connections back, destroyed (they run pg_sleep): the pool serves a spend again.
        held.forEach((client) => client.release(new Error('test: statement abandoned')));
      }

      expect(peakWaiting).toBeGreaterThan(0);
      expect(peakWaiting).toBeLessThanOrEqual(SPENT_NONCE_CHECK_LIMITS.maxInFlight);
      expect(await store.spend(spendable(), spendable())).toBe('spent');
    }, 30_000);
  });

  describe('failures reject (design D5)', () => {
    it('a missing table rejects the spend and the check, with reason undefined_table', async () => {
      await admin.query('CREATE DATABASE no_migrations');
      const store = newStore(createSpentNoncePool({ ...config, database: 'no_migrations' }));

      const spend = await store.spend(spendable()).then(() => undefined, (error: unknown) => error);
      expect(dbErrorFields(spend, 'spend')).toEqual({ operation: 'spend', reason: 'undefined_table', sqlstate: '42P01' });
      const check = await store.isVerdictSpent(spendable()).then(() => undefined, (error: unknown) => error);
      expect(dbErrorFields(check, 'check')).toEqual({ operation: 'check', reason: 'undefined_table', sqlstate: '42P01' });
      await store.close();
    });

    it('an unreachable store (127.0.0.1:1) rejects within the deadline', async () => {
      const store = newStore(createSpentNoncePool({ host: '127.0.0.1', port: 1, database: 'x', user: 'x', password: 'x' }));
      const started = Date.now();
      const error = await store.spend(spendable()).then(() => undefined, (e: unknown) => e);
      expect(error).toBeDefined();
      expect(Date.now() - started).toBeLessThan(SPENT_NONCE_STORE_DEADLINE_MS + DEADLINE_MARGIN_MS);
      expect(['connect', 'deadline']).toContain(dbErrorFields(error, 'spend').reason);
      await store.close();
    });

    it('a config error from the pool getter rejects every operation, with reason config', async () => {
      const store = newStore(() => {
        throw new PostgresConfigError('Missing required environment variable: POSTGRES_PORT');
      });
      const error = await store.spend(spendable()).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(PostgresConfigError);
      expect(dbErrorFields(error, 'spend')).toEqual({ operation: 'spend', reason: 'config' });
      await expect(store.isVerdictSpent(spendable())).rejects.toBeInstanceOf(PostgresConfigError);
    });

    it('a spend blocked on a key another open transaction holds rejects at the deadline; its client is destroyed; the key is recorded once', async () => {
      const token = spendable();
      const blocker = await admin.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ($1, $2)', [`token:${token.nonce}`, new Date(token.expiresAt)]);

        // No server-side statement timeout on this pool: the client-side deadline alone ends the wait.
        const pool = plainPool();
        const store = newStore(pool);
        const started = Date.now();
        const error = await store.spend(token).then(() => undefined, (e: unknown) => e);
        const elapsed = Date.now() - started;

        expect(error).toBeInstanceOf(SpentNonceStoreDeadlineError);
        expect(dbErrorFields(error, 'spend')).toEqual({ operation: 'spend', reason: 'deadline' });
        expect(elapsed).toBeGreaterThanOrEqual(SPENT_NONCE_STORE_DEADLINE_MS - 50);
        expect(elapsed).toBeLessThan(SPENT_NONCE_STORE_DEADLINE_MS + DEADLINE_MARGIN_MS);
        // Released with an error: removed from the pool, not returned to it.
        await vi.waitFor(() => expect(pool.totalCount).toBe(0));

        await blocker.query('COMMIT');
      } finally {
        blocker.release();
      }
      const count = await admin.query('SELECT count(*)::int AS n FROM spent_nonces WHERE nonce_key = $1', [`token:${token.nonce}`]);
      expect(count.rows[0].n).toBe(1);
      expect(await newStore().spend(token)).toBe('token-used');
    });

    it('with the store pool, the server-side statement timeout ends a blocked spend before the deadline', async () => {
      const token = spendable();
      const blocker = await admin.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ($1, $2)', [`token:${token.nonce}`, new Date(token.expiresAt)]);

        const store = newStore();
        const started = Date.now();
        const error = await store.spend(token).then(() => undefined, (e: unknown) => e);
        expect(dbErrorFields(error, 'spend')).toEqual({ operation: 'spend', reason: 'statement_timeout', sqlstate: '57014' });
        expect(Date.now() - started).toBeLessThan(SPENT_NONCE_STORE_DEADLINE_MS);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      // The blocker rolled back and the timed-out spend recorded nothing: the token is still spendable.
      expect(await newStore().spend(token)).toBe('spent');
    });
  });

  describe('pruning (design D4)', () => {
    /**
     * The store's injected clock, for the spend trigger's interval and a run's time limit. A constant clock never reaches
     * the 5 s time limit, so the batch counts below do not depend on how fast the database is.
     */
    const NOW = Date.now();
    const DAY_MS = 86_400_000;
    /**
     * Row expiries are offsets from the database's `now()` at insert time, because the cutoff is the database's clock
     * (security audit A1-05). A row expiring at PAST is past the retention bound by 1 s, and only gets further past it.
     * A row expiring at WITHIN is 30 s inside the bound: it would be pruned if the bound left out the 60 s skew
     * allowance, and the 30 s absorb the time between the insert and the prune.
     */
    const PAST = -SPENT_NONCE_RETENTION_MS - 1_000;
    const WITHIN = -SPENT_NONCE_RETENTION_MS + 30_000;

    beforeEach(async () => {
      // A successful spend starts a prune run it does not wait for: let every such run of the tests above finish first.
      await Promise.all(stores.map((store) => store.currentPrune()));
      await admin.query('TRUNCATE spent_nonces');
    });

    /** Insert `count` rows keyed with `prefix`, expiring `offsetMs` after the database's `now()`. */
    async function insertRows(count: number, offsetMs: number, prefix: string): Promise<void> {
      await admin.query(
        `INSERT INTO spent_nonces (nonce_key, expires_at)
         SELECT $1 || ':' || md5(random()::text || g::text), now() + make_interval(secs => $2)
         FROM generate_series(1, $3) AS g`,
        [prefix, offsetMs / 1000, count]
      );
    }

    async function countRows(prefix: string): Promise<number> {
      const result = await admin.query("SELECT count(*)::int AS n FROM spent_nonces WHERE nonce_key LIKE $1 || ':%'", [prefix]);
      return result.rows[0].n as number;
    }

    it('deletes only the rows past the bound: expiry plus 86400 s plus the clock skew allowance', async () => {
      await insertRows(3, PAST, 'past');
      await insertRows(2, WITHIN, 'within');
      await insertRows(2, -900_000, 'recent');
      await insertRows(2, 900_000, 'live');

      const store = newStore(storePool(), { now: () => NOW });
      const run = await store.pruneNow();

      expect(run).toMatchObject({ started: true, deleted: 3, stoppedBy: 'done' });
      expect(await countRows('past')).toBe(0);
      expect(await countRows('within')).toBe(2);
      expect(await countRows('recent')).toBe(2);
      expect(await countRows('live')).toBe(2);
    });

    it('the cutoff is the database\'s clock, not the pod\'s: a pod clock 3 days off neither prunes rows still needed nor skips rows past the bound (security audit A1-05)', async () => {
      await insertRows(3, PAST, 'past');
      await insertRows(2, WITHIN, 'within');
      await insertRows(2, -900_000, 'recent');
      await insertRows(2, 900_000, 'live');

      // A replica whose clock runs 3 days ahead deletes only what is past the bound on the database's clock.
      const ahead = newStore(storePool(), { now: () => Date.now() + 3 * DAY_MS });
      expect(await ahead.pruneNow()).toMatchObject({ started: true, deleted: 3, stoppedBy: 'done' });
      expect(await countRows('past')).toBe(0);
      expect(await countRows('within')).toBe(2);
      expect(await countRows('recent')).toBe(2);
      expect(await countRows('live')).toBe(2);

      // A replica whose clock runs 3 days behind still deletes what is past the bound.
      await insertRows(2, PAST, 'late');
      const behind = newStore(storePool(), { now: () => Date.now() - 3 * DAY_MS });
      expect(await behind.pruneNow()).toMatchObject({ started: true, deleted: 2, stoppedBy: 'done' });
      expect(await countRows('late')).toBe(0);
      expect(await countRows('within')).toBe(2);
    });

    it('with the design\'s limits, one run deletes at most 20 batches of 1000 rows, warns, and the next run deletes the rest', async () => {
      await insertRows(20_500, PAST, 'past');
      await insertRows(5, WITHIN, 'within');
      const logger = silentLogger();
      const store = newStore(storePool(), { now: () => NOW, logger });

      expect(await store.pruneNow()).toMatchObject({ started: true, batches: 20, deleted: 20_000, stoppedBy: 'batch_cap' });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][0]).toMatch(/expired rows may remain/);
      expect(logger.warn.mock.calls[0][1]).toMatchObject({ operation: 'prune', stoppedBy: 'batch_cap', batches: 20, deleted: 20_000 });
      expect(await countRows('past')).toBe(500);

      expect(await store.pruneNow()).toMatchObject({ started: true, batches: 1, deleted: 500, stoppedBy: 'done' });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(await countRows('past')).toBe(0);
      expect(await countRows('within')).toBe(5);
    });

    it('a batch that deletes a full batch is followed by another, and a run that finishes exactly at the end does not warn', async () => {
      await insertRows(30, PAST, 'past');
      const logger = silentLogger();
      const store = newStore(storePool(), { now: () => NOW, logger, prune: { batchRows: 10, maxBatches: 5 } });

      expect(await store.pruneNow()).toMatchObject({ batches: 4, deleted: 30, stoppedBy: 'done' });
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('two runs in one process never overlap: a second start while one is going starts nothing', async () => {
      await insertRows(50, PAST, 'past');
      const store = newStore(storePool(), { now: () => NOW, prune: { batchRows: 10 } });

      const first = store.pruneNow();
      expect(store.isPruning()).toBe(true);
      expect(await store.pruneNow()).toMatchObject({ started: false, stoppedBy: 'already_running' });
      expect(await first).toMatchObject({ started: true, deleted: 50 });
      expect(store.isPruning()).toBe(false);
      expect(await store.pruneNow()).toMatchObject({ started: true, deleted: 0, stoppedBy: 'done' });
    });

    it('a batch blocked by a lock ends at its deadline, and the run ends with the backlog warning; the next run deletes', async () => {
      await insertRows(5, PAST, 'past');
      const logger = silentLogger();
      // No server-side statement timeout: the batch's client-side deadline ends the wait.
      const store = newStore(plainPool(), { now: () => NOW, logger });
      const blocker = await admin.connect();
      try {
        await blocker.query('BEGIN');
        await blocker.query('LOCK TABLE spent_nonces IN EXCLUSIVE MODE');

        const started = Date.now();
        const run = await store.pruneNow();
        expect(Date.now() - started).toBeLessThan(SPENT_NONCE_STORE_DEADLINE_MS + DEADLINE_MARGIN_MS);
        expect(run).toMatchObject({ started: true, deleted: 0, stoppedBy: 'error' });
        expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/expired rows may remain/), {
          operation: 'prune', reason: 'deadline', stoppedBy: 'error', batches: 0, deleted: 0,
        });
        expect(store.isPruning()).toBe(false);
      } finally {
        await blocker.query('ROLLBACK');
        blocker.release();
      }
      // The run flag was cleared: the next run starts. The abandoned batch's DELETE may itself finish once the lock is
      // released, because this pool sets no statement timeout (the store pool's 2 s statement_timeout ends it). Either way
      // every expired row goes, and only those.
      expect(await store.pruneNow()).toMatchObject({ started: true, stoppedBy: 'done' });
      await vi.waitFor(async () => expect(await countRows('past')).toBe(0));
    });

    it('a successful spend starts a run, at most one per 60 s of the store clock, and never waits for it', async () => {
      let clock = NOW;
      const store = newStore(storePool(), { now: () => clock });

      await insertRows(3, PAST, 'past');
      expect(await store.spend(spendable())).toBe('spent');
      expect(await store.currentPrune()).toMatchObject({ started: true, deleted: 3 });

      // Within 60 s of that run's start: no new run.
      await insertRows(2, PAST, 'later');
      clock = NOW + 59_000;
      const runBefore = store.currentPrune();
      expect(await store.spend(spendable())).toBe('spent');
      expect(store.currentPrune()).toBe(runBefore);
      expect(await countRows('later')).toBe(2);

      // More than 60 s after that run's start: the next successful spend starts one.
      clock = NOW + 61_000;
      const used = spendable();
      expect(await store.spend(used)).toBe('spent');
      const afterSpent = store.currentPrune();
      expect(afterSpent).not.toBe(runBefore);
      expect(await afterSpent).toMatchObject({ started: true, deleted: 2 });

      // A refused spend starts none, even 60 s later.
      clock = NOW + 200_000;
      expect(await store.spend(used)).toBe('token-used');
      expect(store.currentPrune()).toBe(afterSpent);
    });

    it('the timer starts a run with no spend', async () => {
      await insertRows(4, PAST, 'past');
      const store = newStore(storePool(), { now: () => NOW, pruneTimer: true, prune: { timerIntervalMs: 50 } });
      try {
        await vi.waitFor(async () => expect(await countRows('past')).toBe(0), { timeout: 5_000, interval: 50 });
      } finally {
        await store.close();
      }
    });

    it('a prune error is logged as allowlisted fields only, and the next run starts', async () => {
      const hostile = Object.assign(new Error('boom token:0123456789abcdef0123456789abcdef'), { code: '40P01', detail: '0123456789abcdef0123456789abcdef' });
      const logger = silentLogger();
      let fail = true;
      const pool: StorePool = {
        connect: async () => ({
          query: async () => {
            if (fail) throw hostile;
            return { rows: [], rowCount: 0 };
          },
          release: () => undefined,
          ...noClientErrorEvents,
        }),
      };
      const store = newStore(pool, { logger });

      expect(await store.pruneNow()).toMatchObject({ started: true, stoppedBy: 'error' });
      expect(logged(logger)).not.toContain('0123456789abcdef0123456789abcdef');
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/expired rows may remain/), {
        operation: 'prune', reason: 'deadlock', sqlstate: '40P01', stoppedBy: 'error', batches: 0, deleted: 0,
      });
      fail = false;
      expect(await store.pruneNow()).toMatchObject({ started: true, stoppedBy: 'done' });
    });
  });
});

// ── The deadline's single settlement, with a fake pool and client (cross-agent review CR-005) ─────────────────────────

describe('the deadline, with a fake pool and client (no database)', () => {
  const DEADLINE = 100;
  const never = <T>() => new Promise<T>(() => undefined);
  const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));
  const inserted: StoreQueryResult = { rows: [{ nonce_key: 'x' }], rowCount: 1 };
  const empty: StoreQueryResult = { rows: [], rowCount: null };
  /** What one call of the pruning function answers: the count it removed. */
  const pruned = (removed: number): StoreQueryResult => ({ rows: [{ removed }], rowCount: 1 });

  /** A client answering each statement through `answer`, recording what it ran and how it was released. */
  function fakeClient(answer: (text: string) => Promise<StoreQueryResult>) {
    const statements: string[] = [];
    const releases: unknown[] = [];
    const client: StoreClient = {
      query: async (text: string) => {
        statements.push(text.trim().split(/\s+/)[0]);
        return answer(text);
      },
      release: (err?: Error | boolean) => {
        releases.push(err);
      },
      ...noClientErrorEvents,
    };
    return { client, statements, releases };
  }

  function fakeStore(pool: StorePool, logger = silentLogger()) {
    return createPostgresSpentNonceStore({ pool, retentionMs: SPENT_NONCE_RETENTION_MS, logger, deadlineMs: DEADLINE });
  }

  it('a checkout that resolves after the deadline: the operation rejected at the deadline, the client released with an error, no statement', async () => {
    const fake = fakeClient(async () => inserted);
    const store = fakeStore({ connect: () => after(DEADLINE + 100, fake.client) });

    const started = Date.now();
    const error = await store.spend(spendable()).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(SpentNonceStoreDeadlineError);
    expect(Date.now() - started).toBeLessThan(DEADLINE + 80);

    await vi.waitFor(() => expect(fake.releases).toHaveLength(1));
    expect(fake.releases[0]).toBeInstanceOf(Error);
    expect(fake.statements).toEqual([]);
  });

  it('a COMMIT confirmed after the deadline: the spend stays rejected, never spent, and its client is destroyed at the deadline', async () => {
    let commitConfirmed = false;
    const fake = fakeClient(async (text) => {
      if (text.startsWith('COMMIT')) {
        await after(DEADLINE + 100, undefined);
        commitConfirmed = true;
        return empty;
      }
      return text.startsWith('INSERT') ? inserted : empty;
    });
    const store = fakeStore({ connect: async () => fake.client });

    const outcome = store.spend(spendable(), spendable()).then((value) => ({ value }), (error: unknown) => ({ error }));
    const settled = await outcome;
    expect(settled).toEqual({ error: expect.any(SpentNonceStoreDeadlineError) });
    expect(fake.releases).toHaveLength(1);
    expect(fake.releases[0]).toBeInstanceOf(Error);

    // The COMMIT is confirmed later: nothing changes, and nothing runs after it.
    await vi.waitFor(() => expect(commitConfirmed).toBe(true));
    await after(20, undefined);
    expect(await outcome).toEqual({ error: expect.any(SpentNonceStoreDeadlineError) });
    expect(fake.statements).toEqual(['BEGIN', 'INSERT', 'INSERT', 'COMMIT']);
    expect(fake.releases).toHaveLength(1);
  });

  it('a connection that never answers rejects at the deadline, and its client is released with an error', async () => {
    const fake = fakeClient(() => never());
    const store = fakeStore({ connect: async () => fake.client });

    const started = Date.now();
    await expect(store.spend(spendable())).rejects.toBeInstanceOf(SpentNonceStoreDeadlineError);
    expect(Date.now() - started).toBeLessThan(DEADLINE + 80);
    await expect(store.isVerdictSpent(spendable())).rejects.toBeInstanceOf(SpentNonceStoreDeadlineError);
    expect(fake.releases.every((r) => r instanceof Error)).toBe(true);
    expect(fake.releases).toHaveLength(2);
  });

  it('after the deadline no further statement is issued: an INSERT answered late is not followed by a COMMIT', async () => {
    const fake = fakeClient(async (text) => (text.startsWith('INSERT') ? after(DEADLINE + 50, inserted) : empty));
    const store = fakeStore({ connect: async () => fake.client });

    await expect(store.spend(spendable(), spendable())).rejects.toBeInstanceOf(SpentNonceStoreDeadlineError);
    await after(DEADLINE + 100, undefined);
    expect(fake.statements).toEqual(['BEGIN', 'INSERT']);
  });

  it('the deadline is measured before the checkout: a slow checkout and a slow statement together pass it', async () => {
    const fake = fakeClient(async () => after(60, inserted));
    const store = fakeStore({ connect: () => after(60, fake.client) });

    await expect(store.spend(spendable())).rejects.toBeInstanceOf(SpentNonceStoreDeadlineError);
  });

  it('a spend that settles before the deadline returns its client to the pool, without an error, then starts a prune run', async () => {
    const fake = fakeClient(async (text) => (text.startsWith('INSERT') ? inserted : text.startsWith('SELECT') ? pruned(0) : empty));
    const store = fakeStore({ connect: async () => fake.client });

    expect(await store.spend(spendable(), spendable())).toBe('spent');
    expect(fake.statements.slice(0, 4)).toEqual(['BEGIN', 'INSERT', 'INSERT', 'COMMIT']);
    expect(fake.releases[0]).toBeUndefined();

    // The first successful spend of the process starts a prune run, which the spend did not wait for.
    expect(await store.currentPrune()).toMatchObject({ started: true, stoppedBy: 'done' });
    expect(fake.statements).toEqual(['BEGIN', 'INSERT', 'INSERT', 'COMMIT', 'SELECT']);
    expect(fake.releases).toEqual([undefined, undefined]);
  });

  it('a refusal rolls back and returns the client; a failed statement releases it with the error and issues nothing more', async () => {
    const conflict = fakeClient(async (text) => (text.startsWith('INSERT') ? { rows: [], rowCount: 0 } : empty));
    expect(await fakeStore({ connect: async () => conflict.client }).spend(spendable(), spendable())).toBe('token-used');
    expect(conflict.statements).toEqual(['BEGIN', 'INSERT', 'ROLLBACK']);
    expect(conflict.releases).toEqual([undefined]);

    const failure = Object.assign(new Error('relation "spent_nonces" does not exist'), { code: '42P01' });
    const broken = fakeClient(async (text) => {
      if (text.startsWith('INSERT')) throw failure;
      return empty;
    });
    await expect(fakeStore({ connect: async () => broken.client }).spend(spendable())).rejects.toBe(failure);
    expect(broken.statements).toEqual(['BEGIN', 'INSERT']);
    expect(broken.releases).toEqual([failure]);
  });

  // The server's one-time look at its own rights (GitHub #423, design D8). What it answers against a real database is in
  // audit-roles-postgres.test.ts; here it may not delay or refuse an operation.
  describe('the check of the server role\'s own rights', () => {
    const rights = (flags: Partial<Record<'can_delete' | 'can_truncate' | 'owns' | 'member', boolean>>): StoreQueryResult => ({
      rows: [{ role: 'nlp_ms_server', can_delete: false, can_truncate: false, owns: false, member: false, ...flags }],
      rowCount: 1,
    });
    function checking(answer: (text: string) => Promise<StoreQueryResult>) {
      const logger = silentLogger();
      const fake = fakeClient(answer);
      const store = createPostgresSpentNonceStore({ pool: { connect: async () => fake.client }, retentionMs: SPENT_NONCE_RETENTION_MS, logger, deadlineMs: DEADLINE, checkRolePrivileges: true });
      return { store, logger, fake };
    }
    const answerWith = (check: () => Promise<StoreQueryResult>) => async (text: string) =>
      text.includes('has_table_privilege') ? check() : text.startsWith('INSERT') ? inserted : text.includes('prune_spent_nonces') ? pruned(0) : empty;

    it.each(['can_delete', 'can_truncate', 'owns', 'member'])('warns once when %s', async (flag) => {
      const { store, logger } = checking(answerWith(async () => rights({ [flag]: true })));
      await store.spend(spendable());
      await store.roleCheck();
      await store.spend(spendable());
      await store.roleCheck();

      expect(logger.warn.mock.calls).toEqual([[expect.stringMatching(/not in force/), { role: 'nlp_ms_server' }]]);
    });

    it('says nothing when the role has none of them, and looks once', async () => {
      const { store, logger, fake } = checking(answerWith(async () => rights({})));
      await store.spend(spendable());
      await store.roleCheck();
      await store.spend(spendable());
      await store.roleCheck();

      expect(logger.warn).not.toHaveBeenCalled();
      expect(fake.statements.filter((statement) => statement === 'SELECT')).toHaveLength(2); // one check, one prune
    });

    it.each([
      ['fails', async (): Promise<StoreQueryResult> => Promise.reject(Object.assign(new Error('refused'), { code: '42501' }))],
      ['never answers', () => new Promise<StoreQueryResult>(() => undefined)],
    ])('a look that %s neither delays nor refuses a spend, and is not repeated', async (_label, check) => {
      const { store, logger } = checking(answerWith(check));
      const started = Date.now();
      expect(await store.spend(spendable())).toBe('spent');
      expect(Date.now() - started).toBeLessThan(DEADLINE);
      await store.roleCheck();

      expect(await store.spend(spendable())).toBe('spent');
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('a failed operation does not start the look', async () => {
      const { store, fake } = checking(async () => Promise.reject(Object.assign(new Error('no table'), { code: '42P01' })));
      await expect(store.spend(spendable())).rejects.toThrow('no table');
      await store.roleCheck();
      expect(fake.statements).toEqual(['BEGIN']);
    });
  });

  describe('prune batches run under the same deadline (cross-agent review CR-002)', () => {
    it('a silent connection ends the batch at its deadline, the run warns, and the run flag is cleared so the next run starts', async () => {
      const logger = silentLogger();
      const fake = fakeClient(() => never());
      const store = fakeStore({ connect: async () => fake.client }, logger);

      const started = Date.now();
      expect(await store.pruneNow()).toMatchObject({ started: true, stoppedBy: 'error', batches: 0 });
      expect(Date.now() - started).toBeLessThan(DEADLINE + 80);
      expect(store.isPruning()).toBe(false);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/expired rows may remain/), expect.objectContaining({ operation: 'prune', reason: 'deadline' }));
      expect(fake.releases[0]).toBeInstanceOf(Error);

      expect(await store.pruneNow()).toMatchObject({ started: true });
    });

    it('a late checkout ends the batch at its deadline, its client is released unused, and the run flag is cleared', async () => {
      const fake = fakeClient(async () => ({ rows: [], rowCount: 0 }));
      const store = fakeStore({ connect: () => after(DEADLINE + 100, fake.client) });

      expect(await store.pruneNow()).toMatchObject({ started: true, stoppedBy: 'error' });
      expect(store.isPruning()).toBe(false);
      await vi.waitFor(() => expect(fake.releases).toHaveLength(1));
      expect(fake.releases[0]).toBeInstanceOf(Error);
      expect(fake.statements).toEqual([]);
    });

    it('a run stops when its time limit has passed at the start of a batch, and warns', async () => {
      let clock = 0;
      const logger = silentLogger();
      const fake = fakeClient(async () => {
        clock += 3_000;
        return pruned(1_000);
      });
      const store = createPostgresSpentNonceStore({
        pool: { connect: async () => fake.client },
        retentionMs: SPENT_NONCE_RETENTION_MS,
        logger,
        deadlineMs: DEADLINE,
        now: () => clock,
      });

      expect(await store.pruneNow()).toMatchObject({ started: true, batches: 2, deleted: 2_000, stoppedBy: 'time_cap' });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/expired rows may remain/), {
        operation: 'prune', stoppedBy: 'time_cap', batches: 2, deleted: 2_000,
      });
    });

    it('each batch is one call of the pruning function with the batch size; neither the retention nor the pod clock is a parameter (#423, security audit A1-05)', async () => {
      const texts: Array<{ text: string; values?: unknown[] }> = [];
      const store = createPostgresSpentNonceStore({
        pool: {
          connect: async () => ({
            query: async (text: string, values?: unknown[]) => {
              texts.push({ text, values });
              return pruned(texts.length === 1 ? 1_000 : 7);
            },
            release: () => undefined,
            ...noClientErrorEvents,
          }),
        },
        retentionMs: SPENT_NONCE_RETENTION_MS,
        logger: silentLogger(),
        now: () => 1_800_000_000_000,
      });

      // The count is the function's answer, not the statement's rowCount (which is 1 for a SELECT).
      expect(await store.pruneNow()).toMatchObject({ batches: 2, deleted: 1_007, stoppedBy: 'done' });
      expect(texts).toEqual(Array(2).fill({ text: 'SELECT public.prune_spent_nonces($1) AS removed', values: [1_000] }));
    });
  });
});
