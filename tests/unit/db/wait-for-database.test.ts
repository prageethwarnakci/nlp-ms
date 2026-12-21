/**
 * Unit Test: the migrate CLI waits for the database before it applies migrations (GitHub #662, OpenSpec change
 * migrate-cli-wait-for-database, capability audit-migration-database-wait; design D1 to D5)
 *
 * `waitForDatabase` runs `SELECT 1` and, while that fails with an error that means "not accepting connections yet", sleeps and
 * checks again until the budget is used up. Everything here runs against a fake pool, a fake clock and a fake sleep: nothing
 * connects to a database and nothing really sleeps. The CLI end to end (a child process, the real clock) is in migrate-cli.test.ts.
 *
 * `parseDatabaseWaitSeconds` is the strict reader of MIGRATE_DATABASE_WAIT_SECONDS (design D4).
 */

import { describe, test, expect, vi, type Mock } from 'vitest';
import { PostgresConfigError } from '../../../src/db/db-error-fields';
import {
  DEFAULT_DATABASE_WAIT_SECONDS,
  MAX_DATABASE_WAIT_SECONDS,
  parseDatabaseWaitSeconds,
  waitForDatabase,
  type WaitForDatabaseOptions,
} from '../../../src/db/wait-for-database';

/** A Node socket error, as pg surfaces it: the message names the address, and the code is on the error. */
function socketError(code: string): Error {
  return Object.assign(new Error(`connect ${code} 10.96.193.88:5432`), { code, errno: -111, syscall: 'connect', address: '10.96.193.88', port: 5432 });
}

/** A Postgres error, as pg surfaces it: a five-character SQLSTATE in `code`, and row-bearing fields next to it. */
function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code, severity: 'FATAL', detail: 'secret-detail', where: 'secret-where' });
}

/** What Node's dual-stack connect throws when every address fails: an `AggregateError`, whose message is empty and whose `.code` may be absent. */
function aggregateOf(...errors: Error[]): AggregateError {
  return new AggregateError(errors, '');
}

const refused = () => socketError('ECONNREFUSED');

const WAITED_THROUGH: [string, () => unknown][] = [
  ['ECONNREFUSED', () => socketError('ECONNREFUSED')],
  ['ECONNRESET', () => socketError('ECONNRESET')],
  ['ETIMEDOUT', () => socketError('ETIMEDOUT')],
  ['EHOSTUNREACH', () => socketError('EHOSTUNREACH')],
  ['ENETUNREACH', () => socketError('ENETUNREACH')],
  ['ENOTFOUND', () => socketError('ENOTFOUND')],
  ['EAI_AGAIN', () => socketError('EAI_AGAIN')],
  ['Postgres 57P03, the database system is starting up', () => pgError('57P03', 'the database system is starting up')],
  ['Postgres 53300, too many connections', () => pgError('53300', 'sorry, too many clients already')],
  ["pg-pool's connect timeout", () => new Error('timeout exceeded when trying to connect')],
  ["pg's connection timeout", () => new Error('Connection terminated due to connection timeout')],
  ['a check cut off because the connected database did not answer it (Query read timeout)', () => new Error('Query read timeout')],
  ['an AggregateError of ECONNREFUSED without a code (dual-stack connect)', () => aggregateOf(socketError('ECONNREFUSED'), socketError('ECONNREFUSED'))],
  ['an AggregateError whose members are different waited-for errors', () => aggregateOf(socketError('ECONNREFUSED'), socketError('ETIMEDOUT'))],
  ['an AggregateError that carries the code itself', () => Object.assign(aggregateOf(socketError('ECONNREFUSED')), { code: 'ECONNREFUSED' })],
];

const FAILED_AT_ONCE: [string, () => unknown][] = [
  ['an authentication error, 28P01', () => pgError('28P01', 'password authentication failed for user "nlp_audit"')],
  ['a missing database, 3D000', () => pgError('3D000', 'database "nlp_audit_trail" does not exist')],
  ['a missing table, 42P01', () => pgError('42P01', 'relation "x" does not exist')],
  ['a SQLSTATE that is not in the table', () => pgError('23505', 'duplicate key value')],
  ['a plain Error', () => new Error('boom')],
  ['a configuration error', () => new PostgresConfigError('Missing required environment variable: POSTGRES_HOST')],
  ['a connection that dropped mid-session (no code)', () => new Error('Connection terminated unexpectedly')],
  ['a message that only starts with the text of the query timeout', () => new Error('Query read timeout while reading a row')],
  ['the text of the query timeout on something that is not an Error', () => ({ message: 'Query read timeout' })],
  ['a refused connection with one member that is not waited for', () => aggregateOf(socketError('ECONNREFUSED'), pgError('28P01', 'password authentication failed'))],
  ['an AggregateError with no members', () => aggregateOf()],
  ['a value that is not an Error', () => 'ECONNREFUSED'],
  ['null', () => null],
];

interface Harness {
  pool: { query: Mock<(config: { text: string; query_timeout: number }) => Promise<unknown>> };
  logger: { warn: Mock<(message: string, data?: Record<string, unknown>) => void> };
  /** Milliseconds each sleep was asked for, in order. */
  sleeps: number[];
  clock: { now: number };
  options: (budgetSeconds: number, extra?: Partial<WaitForDatabaseOptions>) => WaitForDatabaseOptions;
}

/**
 * A pool whose `query` rejects with each of `failures` in turn and then resolves (or rejects with the last one for ever when
 * `forever`), a fake clock that only a sleep moves forward (plus `checkMs` for each check, what the pool's connect timeout and the
 * query timeout can take together), and a logger that records.
 */
function harness(failures: unknown[], { forever = false, checkMs = 0 }: { forever?: boolean; checkMs?: number } = {}): Harness {
  const clock = { now: 1_000_000 };
  const sleeps: number[] = [];
  let calls = 0;
  const query = vi.fn<(config: { text: string; query_timeout: number }) => Promise<unknown>>(async () => {
    const index = calls++;
    clock.now += checkMs;
    const failure = failures[forever ? Math.min(index, failures.length - 1) : index];
    if (index < failures.length || forever) throw failure;
    return { rows: [{ '?column?': 1 }] };
  });
  const logger = { warn: vi.fn<(message: string, data?: Record<string, unknown>) => void>() };
  return {
    pool: { query },
    logger,
    sleeps,
    clock,
    options: (budgetSeconds, extra = {}) => ({
      budgetSeconds,
      logger,
      now: () => clock.now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock.now += ms;
      },
      ...extra,
    }),
  };
}

const run = (h: Harness, budgetSeconds = 240, extra: Partial<WaitForDatabaseOptions> = {}) => waitForDatabase(h.pool, h.options(budgetSeconds, extra));

/** The data object of the n-th wait line (0-based). */
const waitLine = (h: Harness, n: number) => h.logger.warn.mock.calls[n]?.[1] as Record<string, unknown>;

describe('waitForDatabase: a database that is already up', () => {
  test('runs SELECT 1, returns, sleeps for nothing and writes no wait line', async () => {
    const h = harness([]);

    await expect(run(h)).resolves.toBeUndefined();

    expect(h.pool.query).toHaveBeenCalledTimes(1);
    expect(h.pool.query).toHaveBeenCalledWith({ text: 'SELECT 1', query_timeout: 3_000 });
    expect(h.sleeps).toEqual([]);
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  // CR-001: the pool's connect timeout bounds connecting only, so the check's own query carries a timeout too, and checkTimeoutMs sets it.
  test('the check carries a query timeout of 3 s by default, and checkTimeoutMs sets it', async () => {
    const h = harness([refused()]);

    await run(h, 240, { checkTimeoutMs: 500 });

    expect(h.pool.query).toHaveBeenCalledTimes(2);
    for (const call of h.pool.query.mock.calls) expect(call).toEqual([{ text: 'SELECT 1', query_timeout: 500 }]);
  });
});

describe('waitForDatabase: errors that mean the database is not accepting connections yet', () => {
  test.each(WAITED_THROUGH)('waits through %s and checks again', async (_label, make) => {
    const h = harness([make()]);

    await expect(run(h)).resolves.toBeUndefined();

    expect(h.pool.query).toHaveBeenCalledTimes(2);
    expect(h.sleeps).toEqual([1_000]);
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
  });

  test('a database that is starting up (57P03 three times) is waited through, and the migrations may start after the third wait', async () => {
    const startingUp = () => pgError('57P03', 'the database system is starting up');
    const h = harness([startingUp(), startingUp(), startingUp()]);

    await run(h);

    expect(h.pool.query).toHaveBeenCalledTimes(4);
    expect(h.sleeps).toEqual([1_000, 2_000, 4_000]);
    expect(h.logger.warn).toHaveBeenCalledTimes(3);
  });
});

describe('waitForDatabase: every other error fails at once', () => {
  test.each(FAILED_AT_ONCE)('throws %s as it is, without sleeping or logging a wait', async (_label, make) => {
    const error = make();
    const h = harness([error]);

    await expect(run(h)).rejects.toBe(error);

    expect(h.pool.query).toHaveBeenCalledTimes(1);
    expect(h.sleeps).toEqual([]);
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  test('an error that is not waited for ends the wait even after a refused connection: it is thrown, not retried', async () => {
    const authFailure = pgError('28P01', 'password authentication failed for user "nlp_audit"');
    const h = harness([refused(), authFailure, refused()]);

    await expect(run(h)).rejects.toBe(authFailure);

    expect(h.pool.query).toHaveBeenCalledTimes(2);
    expect(h.sleeps).toEqual([1_000]);
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
  });
});

describe('waitForDatabase: cadence and budget (design D3)', () => {
  test('sleeps 1, 2, 4, 8, 10, 10 s, and the last sleep is cut to the time left', async () => {
    const h = harness([refused()], { forever: true });

    await expect(run(h, 30)).rejects.toThrow();

    expect(h.sleeps).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 5_000]);
    expect(h.pool.query).toHaveBeenCalledTimes(7);
  });

  test('the default budget of 240 s: every sleep is at most 10 s and they add up to exactly the budget', async () => {
    const h = harness([refused()], { forever: true });

    await expect(run(h, 240)).rejects.toThrow();

    expect(h.sleeps.slice(0, 6)).toEqual([1_000, 2_000, 4_000, 8_000, 10_000, 10_000]);
    expect(Math.max(...h.sleeps)).toBe(10_000);
    expect(h.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(240_000);
    expect(h.pool.query).toHaveBeenCalledTimes(h.sleeps.length + 1);
  });

  test('a check that takes time (3 s to connect and 3 s to answer) counts against the budget: the command ends within the budget plus 6 s', async () => {
    const h = harness([new Error('Query read timeout')], { forever: true, checkMs: 6_000 });
    const started = h.clock.now;

    await expect(run(h, 10)).rejects.toThrow();

    expect(h.sleeps).toEqual([1_000]);
    expect(h.clock.now - started).toBeLessThanOrEqual(10_000 + 6_000);
  });

  test('a database that comes up after 90 s is waited for: checks at 0, 1, 3, 7, 15, 25, ... 85 s fail, the one at 95 s succeeds, nothing is thrown', async () => {
    const h = harness([]);
    const upAt = h.clock.now + 90_000;
    h.pool.query.mockImplementation(async () => {
      if (h.clock.now < upAt) throw refused();
      return { rows: [] };
    });

    await expect(run(h)).resolves.toBeUndefined();

    expect(h.pool.query).toHaveBeenCalledTimes(13);
    expect(h.sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(95_000);
    expect(h.logger.warn).toHaveBeenCalledTimes(12);
  });
});

describe('waitForDatabase: when the budget is used up', () => {
  test('throws one error with the budget and the last error in its message, and the last error as its cause', async () => {
    const last = socketError('ECONNREFUSED');
    const h = harness([last], { forever: true });

    const error = (await run(h, 30).catch((caught: unknown) => caught)) as Error;

    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/within 30 seconds/);
    expect(error.message).toContain('ECONNREFUSED');
    expect(error.message).toContain('MIGRATE_DATABASE_WAIT_SECONDS');
    expect(error.cause).toBe(last);
  });

  test('an AggregateError has an empty message of its own, so the message carries the messages of its members', async () => {
    const last = aggregateOf(socketError('ECONNREFUSED'), socketError('ECONNREFUSED'));
    const h = harness([last], { forever: true });

    const error = (await run(h, 5).catch((caught: unknown) => caught)) as Error;

    expect(error.message).toContain('ECONNREFUSED');
    expect(error.message).toContain('10.96.193.88:5432');
    expect(error.cause).toBe(last);
  });

  test('a check that was cut off ends with the budget and says the database accepted the connection and did not answer', async () => {
    const h = harness([new Error('Query read timeout')], { forever: true });

    const error = (await run(h, 5).catch((caught: unknown) => caught)) as Error & { cause: Error & { code?: string; cause?: Error } };

    expect(error.message).toMatch(/within 5 seconds/);
    expect(error.message).toContain('accepted the connection but did not answer SELECT 1 within 3 seconds');
    expect(error.cause.code).toBe('ETIMEDOUT');
    expect(error.cause.cause?.message).toBe('Query read timeout');
  });

  test.each([
    [3_000, '3 seconds'],
    [500, '0.5 seconds'],
    [1_000, '1 second'],
  ])('the message of a cut-off check names the query timeout, %s ms as %s', async (checkTimeoutMs, expected) => {
    const h = harness([new Error('Query read timeout')], { forever: true });

    const error = (await run(h, 5, { checkTimeoutMs }).catch((caught: unknown) => caught)) as Error;

    expect(error.message).toContain(`did not answer SELECT 1 within ${expected}`);
  });

  test('a pg-pool connect timeout is named by its message when it has no code', async () => {
    const h = harness([new Error('timeout exceeded when trying to connect')], { forever: true });

    const error = (await run(h, 5).catch((caught: unknown) => caught)) as Error;

    expect(error.message).toContain('timeout exceeded when trying to connect');
  });
});

describe('waitForDatabase: what each wait writes (design D5)', () => {
  test('a refused connection: operation, reason, the socket code, the check number, the seconds waited and the budget', async () => {
    const h = harness([refused(), refused(), refused()]);

    await run(h);

    expect(h.logger.warn).toHaveBeenCalledTimes(3);
    expect(h.logger.warn.mock.calls[0]?.[0]).toMatch(/database/i);
    expect([0, 1, 2].map((n) => waitLine(h, n))).toEqual([
      { operation: 'migrate', reason: 'connect', code: 'ECONNREFUSED', check: 1, waitedSeconds: 0, budgetSeconds: 240 },
      { operation: 'migrate', reason: 'connect', code: 'ECONNREFUSED', check: 2, waitedSeconds: 1, budgetSeconds: 240 },
      { operation: 'migrate', reason: 'connect', code: 'ECONNREFUSED', check: 3, waitedSeconds: 3, budgetSeconds: 240 },
    ]);
  });

  test('a Postgres error: the SQLSTATE and no socket code', async () => {
    const h = harness([pgError('57P03', 'the database system is starting up')]);

    await run(h);

    expect(waitLine(h, 0)).toEqual({ operation: 'migrate', reason: 'connect', sqlstate: '57P03', check: 1, waitedSeconds: 0, budgetSeconds: 240 });
  });

  test('a reset connection keeps the reason the sanitiser gives it, and its code', async () => {
    const h = harness([socketError('ECONNRESET')]);

    await run(h);

    expect(waitLine(h, 0)).toEqual({ operation: 'migrate', reason: 'connection_lost', code: 'ECONNRESET', check: 1, waitedSeconds: 0, budgetSeconds: 240 });
  });

  test('the pool connect timeout has a reason and no code', async () => {
    const h = harness([new Error('timeout exceeded when trying to connect')]);

    await run(h);

    expect(waitLine(h, 0)).toEqual({ operation: 'migrate', reason: 'connect', check: 1, waitedSeconds: 0, budgetSeconds: 240 });
  });

  test('an AggregateError without a code is described by its members: reason connect, code ECONNREFUSED', async () => {
    const h = harness([aggregateOf(socketError('ECONNREFUSED'), socketError('ECONNREFUSED'))]);

    await run(h);

    expect(waitLine(h, 0)).toMatchObject({ operation: 'migrate', reason: 'connect', code: 'ECONNREFUSED' });
  });

  test('a cut-off check has the reason connect and the code ETIMEDOUT, and its line never holds the text of pg\'s error', async () => {
    const h = harness([new Error('Query read timeout')]);

    await run(h);

    expect(waitLine(h, 0)).toEqual({ operation: 'migrate', reason: 'connect', code: 'ETIMEDOUT', check: 1, waitedSeconds: 0, budgetSeconds: 240 });
    expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain('Query read timeout');
    expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain('did not answer');
  });

  test('a check that took 3 s is waited for 3 s so far', async () => {
    const h = harness([new Error('timeout exceeded when trying to connect')], { checkMs: 3_000 });

    await run(h);

    expect(waitLine(h, 0)).toMatchObject({ check: 1, waitedSeconds: 3 });
  });

  test('a wait line holds neither the error text nor any field of the error: only the allowlisted keys', async () => {
    const leaky = Object.assign(new Error('connect ECONNREFUSED 10.96.193.88:5432 password=hunter2'), {
      code: 'ECONNREFUSED',
      detail: 'hunter2-detail',
      hint: 'hunter2-hint',
      where: 'hunter2-where',
      password: 'hunter2',
    });
    const pgLeaky = pgError('57P03', 'the database system is starting up hunter2');
    const h = harness([leaky, pgLeaky]);

    await run(h);

    const written = JSON.stringify(h.logger.warn.mock.calls);
    expect(written).not.toContain('hunter2');
    expect(written).not.toContain('10.96.193.88');
    expect(written).not.toContain('secret-detail');
    for (const call of h.logger.warn.mock.calls) {
      expect(Object.keys(call[1] as object).every((key) => ['operation', 'reason', 'sqlstate', 'code', 'check', 'waitedSeconds', 'budgetSeconds'].includes(key))).toBe(true);
    }
  });

  test('a code that does not look like a socket code is not written as `code`', async () => {
    const odd = Object.assign(new Error('timeout exceeded when trying to connect'), { code: 'not a socket code; hunter2' });
    const h = harness([odd]);

    await run(h);

    expect(JSON.stringify(h.logger.warn.mock.calls)).not.toContain('hunter2');
    expect(waitLine(h, 0)).toEqual({ operation: 'migrate', reason: 'connect', check: 1, waitedSeconds: 0, budgetSeconds: 240 });
  });
});

describe('parseDatabaseWaitSeconds: MIGRATE_DATABASE_WAIT_SECONDS (design D4)', () => {
  test('the default is 240 s, inside Helm\'s default --timeout of five minutes', () => {
    expect(DEFAULT_DATABASE_WAIT_SECONDS).toBe(240);
    expect(DEFAULT_DATABASE_WAIT_SECONDS).toBeLessThan(300);
    expect(MAX_DATABASE_WAIT_SECONDS).toBe(3_600);
  });

  test.each([
    ['unset', undefined, 240],
    ['empty', '', 240],
    ['0, which turns the wait off', '0', 0],
    ['1', '1', 1],
    ['2', '2', 2],
    ['600', '600', 600],
    ['3600, the highest', '3600', 3_600],
    ['007, read as decimal', '007', 7],
  ])('%s gives %s seconds', (_label, raw, expected) => {
    expect(parseDatabaseWaitSeconds(raw)).toBe(expected);
  });

  test.each(['abc', '-1', '2.5', '3601', '12345', '1e3', '0x10', '+5', ' 5', '5 ', '5s', ' ', '٣'])(
    'refuses %j, and the message names MIGRATE_DATABASE_WAIT_SECONDS and the value',
    (raw) => {
      let message = '';
      try {
        parseDatabaseWaitSeconds(raw);
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toContain('MIGRATE_DATABASE_WAIT_SECONDS');
      expect(message).toContain(JSON.stringify(raw));
      expect(message).toMatch(/whole number/);
    }
  );
});
