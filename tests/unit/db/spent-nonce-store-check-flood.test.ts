/**
 * GitHub issue #422 (OpenSpec change bound-spent-nonce-check-concurrency): a flood of bootstrap checks cannot take every
 * connection of the spent-nonce pool.
 *
 * `isVerdictSpent` runs before a bootstrap token is issued and never spends the verdict, so a caller who posts one ready verdict
 * over and over, without a token, sends every call to the store. The store pool has 4 connections and serves the spend of a real
 * write as well, so enough checks queue every spend behind them until the 2 s checkout or the 3 s deadline refuses it. The
 * store now lets at most SPENT_NONCE_CHECK_LIMITS.maxInFlight checks hold a connection at once, queues at most
 * SPENT_NONCE_CHECK_LIMITS.maxWaiting more (each under the same end-to-end deadline), and refuses the rest at once with
 * SpentNonceStoreBusyError, which the dispatcher turns into its existing SPENT_NONCE_STORE_UNAVAILABLE refusal.
 *
 * A check holds its gate slot until its request for a connection has settled (it is served, it fails, or the pool's checkout
 * timeout ends it), not only until the check's own deadline: a request the check abandoned at its deadline still sits in the
 * pool's queue, in front of the spends behind it (cross-agent review CR-001 of PR #495). So the gate bounds the checks that run
 * AND the checks that wait for a connection.
 *
 * With a fake pool that behaves as pg-pool does for this purpose (a fixed number of connections, a first-come queue, a checkout
 * timeout) and a client whose check takes 150 ms, as a loaded database's would. No database; the real pool is in
 * spent-nonce-store.test.ts.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'crypto';
import {
  createPostgresSpentNonceStore,
  SPENT_NONCE_CHECK_LIMITS,
  SPENT_NONCE_POOL_SETTINGS,
  SpentNonceStoreBusyError,
  SpentNonceStoreDeadlineError,
  type StoreClient,
  type StorePool,
} from '../../../src/db/spent-nonce-store';
import { dbErrorFields } from '../../../src/db/db-error-fields';
import { SPENT_NONCE_RETENTION_MS } from '../../../src/tools/confirmation-tokens';

const DEADLINE_MS = 1_500;
const CHECKOUT_TIMEOUT_MS = 400;
const CHECK_LATENCY_MS = 150;
const STATEMENT_LATENCY_MS = 5;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const hex = () => randomBytes(16).toString('hex');
const spendable = () => ({ nonce: hex(), expiresAt: Date.now() + 900_000 });

/**
 * A pool of `max` connections. A checkout waits its turn and fails after CHECKOUT_TIMEOUT_MS, as pg-pool's does. A client that
 * runs a SELECT is counted as holding a connection for a check from that statement to its release; `peakChecks` is the most
 * checks at once, and `peakQueued` the most requests waiting for a connection at once (what the pg pool reports as waitingCount),
 * whoever they are for. A SELECT takes CHECK_LATENCY_MS and answers "not spent"; any other statement answers at once, an INSERT with a
 * row.
 */
function modelPool(max: number, options: { hangChecks?: () => boolean } = {}) {
  let free = max;
  let holdingChecks = 0;
  const stats = { peakChecks: 0, peakQueued: 0, checkoutTimeouts: 0, checks: 0, destroyed: 0, returned: 0 };
  const waiting: Array<{ grant: () => void; timer: NodeJS.Timeout }> = [];

  const handOver = (): void => {
    const next = waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      next.grant();
    } else {
      free += 1;
    }
  };

  const makeClient = (): StoreClient => {
    let isCheck = false;
    return {
      async query(text) {
        // A check is the SELECT of one key; a prune batch is a SELECT too (the call of public.prune_spent_nonces), and is not a check.
        if (text.includes('WHERE nonce_key = $1')) {
          if (!isCheck) {
            isCheck = true;
            holdingChecks += 1;
            stats.checks += 1;
            stats.peakChecks = Math.max(stats.peakChecks, holdingChecks);
          }
          if (options.hangChecks?.()) return new Promise(() => undefined);
          await sleep(CHECK_LATENCY_MS);
          return { rows: [], rowCount: 0 };
        }
        await sleep(STATEMENT_LATENCY_MS);
        return text.trimStart().startsWith('INSERT') ? { rows: [{ nonce_key: 'k' }], rowCount: 1 } : { rows: [], rowCount: null };
      },
      release(err) {
        if (isCheck) holdingChecks -= 1;
        isCheck = false;
        if (err) stats.destroyed += 1;
        else stats.returned += 1;
        handOver();
      },
      on: () => undefined,
      removeListener: () => undefined,
    };
  };

  const pool: StorePool = {
    connect: () =>
      new Promise<StoreClient>((resolve, reject) => {
        if (free > 0) {
          free -= 1;
          resolve(makeClient());
          return;
        }
        const waiter = {
          grant: () => resolve(makeClient()),
          timer: setTimeout(() => {
            waiting.splice(waiting.indexOf(waiter), 1);
            stats.checkoutTimeouts += 1;
            reject(new Error('timeout exceeded when trying to connect'));
          }, CHECKOUT_TIMEOUT_MS),
        };
        waiting.push(waiter);
        stats.peakQueued = Math.max(stats.peakQueued, waiting.length);
      }),
  };
  /** Check out `count` connections and keep them, as long spends would; the returned function gives them all back. */
  const hold = async (count: number): Promise<() => void> => {
    const held = await Promise.all(Array.from({ length: count }, () => pool.connect()));
    return () => held.forEach((client) => client.release());
  };
  return { pool, stats, hold };
}

function newStore(pool: StorePool, deadlineMs = DEADLINE_MS) {
  return createPostgresSpentNonceStore({ pool, retentionMs: SPENT_NONCE_RETENTION_MS, deadlineMs });
}

describe('the check limits (GitHub issue #422)', () => {
  it('leave the pool connections for spends and a prune batch: the checks never hold more than the pool minus two', () => {
    expect(SPENT_NONCE_CHECK_LIMITS.maxInFlight).toBe(Math.max(1, SPENT_NONCE_POOL_SETTINGS.max - 2));
    expect(SPENT_NONCE_CHECK_LIMITS.maxWaiting).toBeGreaterThan(0);
  });

  it('allow at least one check in flight, so a small pool never refuses every bootstrap check (cross-agent review CR-002)', () => {
    expect(SPENT_NONCE_CHECK_LIMITS.maxInFlight).toBeGreaterThanOrEqual(1);
  });

  it('a refusal for load is its own error, logged as reason busy and carrying no text of the caller', () => {
    expect(new SpentNonceStoreBusyError()).toBeInstanceOf(Error);
    expect(dbErrorFields(new SpentNonceStoreBusyError(), 'check')).toEqual({ operation: 'check', reason: 'busy' });
  });
});

describe('a flood of bootstrap checks and the spend of a real write (GitHub issue #422)', () => {
  it('real spends all succeed, and fast, while 40 callers check one verdict again and again', async () => {
    const { pool, stats } = modelPool(SPENT_NONCE_POOL_SETTINGS.max);
    const store = newStore(pool);
    const verdict = { nonce: hex() };

    let flooding = true;
    const refusals: unknown[] = [];
    const flooder = async () => {
      while (flooding) {
        await store.isVerdictSpent(verdict).catch((error: unknown) => refusals.push(error));
        await sleep(1);
      }
    };
    const flood = Array.from({ length: 40 }, flooder);

    await sleep(200); // the pool and its queue are saturated
    const outcomes: Array<{ outcome: string; ms: number }> = [];
    for (let i = 0; i < 5; i += 1) {
      const started = Date.now();
      const outcome = await store.spend(spendable(), spendable()).catch((error: unknown) => `refused:${(error as Error).message}`);
      outcomes.push({ outcome, ms: Date.now() - started });
      await sleep(50);
    }
    flooding = false;
    await Promise.all(flood);

    expect(outcomes.map((o) => o.outcome)).toEqual(Array(5).fill('spent'));
    // A spend is one transaction of four statements; it waits for no check.
    expect(Math.max(...outcomes.map((o) => o.ms))).toBeLessThan(CHECKOUT_TIMEOUT_MS / 2);
    // The checks were held to their share of the pool, and the surplus was refused rather than queued without bound.
    expect(stats.peakChecks).toBeLessThanOrEqual(SPENT_NONCE_CHECK_LIMITS.maxInFlight);
    expect(refusals.some((e) => e instanceof SpentNonceStoreBusyError)).toBe(true);
  }, 15_000);

  it('the surplus is refused at once, not after the checkout timeout', async () => {
    const { pool } = modelPool(SPENT_NONCE_POOL_SETTINGS.max);
    const store = newStore(pool);
    const total = SPENT_NONCE_CHECK_LIMITS.maxInFlight + SPENT_NONCE_CHECK_LIMITS.maxWaiting + 10;

    const settled = await Promise.all(
      Array.from({ length: total }, async () => {
        const started = Date.now();
        const result = await store.isVerdictSpent({ nonce: hex() }).then(
          (spent) => ({ spent }),
          (error: unknown) => ({ error })
        );
        return { ...result, ms: Date.now() - started };
      })
    );

    const refused = settled.filter((r) => 'error' in r);
    expect(refused).toHaveLength(10);
    for (const r of refused) {
      expect((r as { error: unknown }).error).toBeInstanceOf(SpentNonceStoreBusyError);
      expect(r.ms).toBeLessThan(CHECK_LATENCY_MS);
    }
    // Every other check, in flight or queued, was answered.
    expect(settled.filter((r) => 'spent' in r && r.spent === false)).toHaveLength(total - 10);
  });

  it('checks within the limit are answered as before, with no refusal', async () => {
    const { pool } = modelPool(SPENT_NONCE_POOL_SETTINGS.max);
    const store = newStore(pool);
    const answers = await Promise.all(
      Array.from({ length: SPENT_NONCE_CHECK_LIMITS.maxInFlight + SPENT_NONCE_CHECK_LIMITS.maxWaiting }, () => store.isVerdictSpent({ nonce: hex() }))
    );
    expect(answers.every((spent) => spent === false)).toBe(true);
  });

  it('spends are not limited by the check limit: more spends than checks may run at once', async () => {
    const { pool } = modelPool(SPENT_NONCE_POOL_SETTINGS.max);
    const store = newStore(pool);
    const outcomes = await Promise.all(Array.from({ length: SPENT_NONCE_POOL_SETTINGS.max }, () => store.spend(spendable())));
    expect(outcomes).toEqual(Array(SPENT_NONCE_POOL_SETTINGS.max).fill('spent'));
  });
});

describe('a check that waits for a connection while spends hold the pool (cross-agent review CR-001 of PR #495)', () => {
  it('the pool queue never holds more check requests than maxInFlight, though checks reach their deadline before the pool gives up', async () => {
    const { pool, stats, hold } = modelPool(SPENT_NONCE_POOL_SETTINGS.max);
    // A check's deadline (200 ms) is shorter than the pool's checkout timeout (400 ms), as a late-granted check's is in production.
    const store = newStore(pool, 200);
    const give = await hold(SPENT_NONCE_POOL_SETTINGS.max);

    let flooding = true;
    const flood = Array.from({ length: 30 }, async (_unused, i) => {
      await sleep(i); // jitter, so the callers do not arrive as one wave
      while (flooding) {
        await store.isVerdictSpent({ nonce: hex() }).catch(() => undefined);
        await sleep(1);
      }
    });
    await sleep(CHECKOUT_TIMEOUT_MS * 3);
    flooding = false;
    await Promise.all(flood);
    give();

    expect(stats.peakQueued).toBeGreaterThan(0);
    expect(stats.peakQueued).toBeLessThanOrEqual(SPENT_NONCE_CHECK_LIMITS.maxInFlight);
  }, 15_000);

  it('a connection that reaches a check after its deadline goes back to the pool at once, unused and not destroyed', async () => {
    const { pool, stats, hold } = modelPool(SPENT_NONCE_POOL_SETTINGS.max);
    const store = newStore(pool, 100);
    const give = await hold(SPENT_NONCE_POOL_SETTINGS.max);

    const refused = await store.isVerdictSpent({ nonce: hex() }).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(SpentNonceStoreDeadlineError);

    give(); // the abandoned request is served now
    await sleep(20);
    expect(stats.checks).toBe(0); // no statement ran on it
    expect(stats.destroyed).toBe(0);
    // And its connection is free for a spend.
    expect(await store.spend(spendable())).toBe('spent');
  });
});

describe('a check that waits for its turn (GitHub issue #422)', () => {
  afterEach(() => vi.useRealTimers());

  /** A pool whose checkouts each take `connectMs`, or never settle when `connectMs` is undefined; its clients answer "not spent". */
  function slowPool(connectMs: () => number | undefined): StorePool {
    const client: StoreClient = {
      query: async () => ({ rows: [], rowCount: 0 }),
      release: () => undefined,
      on: () => undefined,
      removeListener: () => undefined,
    };
    return {
      connect: () => {
        const ms = connectMs();
        return ms === undefined ? new Promise<StoreClient>(() => undefined) : sleep(ms).then(() => client);
      },
    };
  }

  it('a check that waits for its slot past its deadline rejects with the deadline error and leaves the queue', async () => {
    vi.useFakeTimers();
    // The first two checkouts take 1000 ms, so the checks in flight keep their slots well past the queued check's deadline.
    let checkouts = 0;
    const store = createPostgresSpentNonceStore({
      pool: slowPool(() => (checkouts++ < SPENT_NONCE_CHECK_LIMITS.maxInFlight ? 1_000 : 0)),
      retentionMs: SPENT_NONCE_RETENTION_MS,
      deadlineMs: 300,
    });

    const inFlight = Array.from({ length: SPENT_NONCE_CHECK_LIMITS.maxInFlight }, () => store.isVerdictSpent({ nonce: hex() }).catch((e: unknown) => e));
    await vi.advanceTimersByTimeAsync(100);
    const queued = store.isVerdictSpent({ nonce: hex() }).catch((e: unknown) => e);
    // The in-flight checks' deadline (300) comes first and does not free their slots (their checkouts are still pending); the
    // queued check's own wait ends at 400, the one timer that can end it.
    await vi.advanceTimersByTimeAsync(301);
    expect(await Promise.all(inFlight)).toEqual(Array(SPENT_NONCE_CHECK_LIMITS.maxInFlight).fill(expect.any(SpentNonceStoreDeadlineError)));
    expect(await queued).toBeInstanceOf(SpentNonceStoreDeadlineError);

    // The queue holds nobody now: once the checkouts settle (1000 ms), the slots go to new checks, not to the one that gave up.
    await vi.advanceTimersByTimeAsync(700);
    const after = Array.from({ length: SPENT_NONCE_CHECK_LIMITS.maxInFlight }, () => store.isVerdictSpent({ nonce: hex() }));
    await vi.advanceTimersByTimeAsync(10);
    expect(await Promise.all(after)).toEqual(Array(SPENT_NONCE_CHECK_LIMITS.maxInFlight).fill(false));
  });

  it('a pool that never settles a checkout keeps the slots only until the backstop: the pool\'s checkout timeout and a margin past the deadline', async () => {
    vi.useFakeTimers();
    let connectMs: number | undefined = undefined;
    const store = createPostgresSpentNonceStore({ pool: slowPool(() => connectMs), retentionMs: SPENT_NONCE_RETENTION_MS, deadlineMs: 100 });

    const stuck = Array.from({ length: SPENT_NONCE_CHECK_LIMITS.maxInFlight }, () => store.isVerdictSpent({ nonce: hex() }).catch((e: unknown) => e));
    await vi.advanceTimersByTimeAsync(101);
    expect(await Promise.all(stuck)).toEqual(Array(SPENT_NONCE_CHECK_LIMITS.maxInFlight).fill(expect.any(SpentNonceStoreDeadlineError)));

    // Their checkouts never settle: the slots are still taken, and a check that arrives waits for one until its deadline.
    connectMs = 0;
    const waits = store.isVerdictSpent({ nonce: hex() }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(101);
    expect(await waits).toBeInstanceOf(SpentNonceStoreDeadlineError);

    // The backstop frees the slots.
    await vi.advanceTimersByTimeAsync(SPENT_NONCE_POOL_SETTINGS.connectionTimeoutMillis + 1_000);
    const answered = store.isVerdictSpent({ nonce: hex() });
    await vi.advanceTimersByTimeAsync(10);
    expect(await answered).toBe(false);
  });
});
