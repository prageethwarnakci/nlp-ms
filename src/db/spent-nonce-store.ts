/**
 * The Postgres spent-nonce store for dispatch (OpenSpec change share-dispatch-spent-nonce-store, GitHub issue #350).
 *
 * Spent confirmation-token and dispatch-verdict nonces are rows of `spent_nonces` in the audit database (migration 004), so a
 * nonce spent by one server process stays spent for every process, across restarts and rollouts.
 *   - The spend (design D2) is one transaction on one checked-out client: insert the token key, then the verdict key, each
 *     `ON CONFLICT (nonce_key) DO NOTHING RETURNING`. No row back means already spent: ROLLBACK, so a refusal marks nothing.
 *     The primary key arbitrates concurrent spends (an insert of a key another transaction holds waits for it), so exactly
 *     one of any number of concurrent spends of one nonce commits. Every spend inserts its token key before its verdict key,
 *     and the two prefixes never collide, so no wait cycle can form.
 *   - Every operation has one end-to-end deadline (design D5, cross-agent review CR-005), measured from before the pool
 *     checkout and enforced by a client-side timer. The operation settles once. When the timer wins, it rejects with a
 *     SpentNonceStoreDeadlineError, a `timedOut` flag stops it before any further statement and at a late checkout, and the
 *     client is released with an error (destroyed, its socket closed), so a late COMMIT never reports `spent`.
 *   - The checked-out client has a no-op `error` listener from checkout to release (GitHub issue #429): pg-pool removes its own
 *     idle listener at checkout, and a connection lost mid-statement emits 'error' on the client after it rejects the
 *     statement, which with no listener is thrown and ends the process. The rejection fails the operation, closed; the
 *     listener is removed before `release()`, so none pile up on a reused client.
 *   - Expired rows are pruned (design D4, cross-agent review CR-002): after a successful spend at most once a minute, and from
 *     an unref'd 10-minute timer, never two runs at once in one process. A run calls `public.prune_spent_nonces` (migration 005)
 *     for batches of 1000 rows, each under the same deadline, and stops after 20 batches, after 5 s, or on the first error. A run
 *     that stops early warns that expired rows may remain. The function removes a row only once its expiry plus the retention
 *     bound (the longest lifetime plus the clock skew allowance) is past on the database's clock, the one clock every replica
 *     shares (security audit A1-05). The server's database role holds no DELETE on the table (GitHub #423), so the function is
 *     the only way it can remove a row, and the bound is inside it.
 *   - Once per process, after the first successful operation and off the request path, the store asks whether its own role can
 *     delete spent nonces after all (GitHub #423, design D8), and warns once when it can. It never delays or refuses anything.
 *   - Errors are logged only as the sanitised fields of dbErrorFields (cross-agent review CR-004).
 *
 * Any error rejects: the caller (dispatchIntent) fails closed on it. The pool is dedicated (design D3), so audit traffic on
 * the audit pool can never queue a spend.
 */

import type { Pool } from 'pg';
import { ConsoleLogger, type Logger } from '../core/error-handling';
import { createPostgresPool, type PostgresConfig } from './client';
import { dbErrorFields, SpentNonceStoreBusyError, SpentNonceStoreDeadlineError } from './db-error-fields';
import type { SpendOutcome, Spendable, SpentNonceStore } from '../tools/confirmation-tokens';

export { SpentNonceStoreBusyError, SpentNonceStoreDeadlineError };

/** The end-to-end deadline of one store operation (a spend, a check, or one prune batch), from before its checkout. */
export const SPENT_NONCE_STORE_DEADLINE_MS = 3_000;

/**
 * The dedicated store pool (design D3, D5): four connections, and server- and client-side backstops below the deadline. The
 * idle-in-transaction timeout ends a transaction the deadline abandoned when the server has not seen its socket close.
 */
export const SPENT_NONCE_POOL_SETTINGS = {
  max: 4,
  connectionTimeoutMillis: 2_000,
  statementTimeoutMillis: 2_000,
  idleInTransactionSessionTimeoutMillis: 5_000,
  queryTimeoutMillis: 2_500,
} as const;

/**
 * The limits on the bootstrap check `isVerdictSpent` (GitHub issue #422, OpenSpec change bound-spent-nonce-check-concurrency).
 * The check never spends its verdict, so a caller can repeat it without end and send every call to the store; it shares the
 * pool with the spend of a real write. At most `maxInFlight` checks hold a connection at once, which leaves the rest of the
 * pool to spends and to a prune batch (the pool minus two: a prune run is one batch at a time). A check counts from its slot
 * until its connection is given back or, when its request for a connection ends first, until that request has ended (the pool's
 * checkout timeout at the latest): a request abandoned at the check's deadline still waits in the pool's queue in front of the
 * spends behind it (cross-agent review CR-001 of PR #495). So the gate bounds the checks that run and those that wait for a
 * connection. The floor of 1 keeps a pool of 2 or fewer from refusing every check: the reserve for spends then shrinks to what
 * the pool leaves. `maxWaiting` more checks wait their turn, under the same end-to-end deadline; any further check is refused
 * at once with SpentNonceStoreBusyError. Spends are not limited here.
 */
export const SPENT_NONCE_CHECK_LIMITS = { maxInFlight: Math.max(1, SPENT_NONCE_POOL_SETTINGS.max - 2), maxWaiting: 8 } as const;

/** How long past the pool's checkout timeout a check keeps its slot for a pool that never settles a request (a backstop only). */
const CHECK_SLOT_BACKSTOP_MARGIN_MS = 500;

/** The bounds of pruning (design D4). */
export const SPENT_NONCE_PRUNE_LIMITS = {
  /** Rows one batch deletes at most. */
  batchRows: 1_000,
  /** Batches one run runs at most. */
  maxBatches: 20,
  /** A run starts no batch once this long has passed since it started. */
  runTimeLimitMs: 5_000,
  /** A successful spend starts a run only when none started this long ago or less. */
  minIntervalAfterSpendMs: 60_000,
  /** How often the timer starts a run, with or without traffic. */
  timerIntervalMs: 600_000,
} as const;

export type PruneLimits = { -readonly [K in keyof typeof SPENT_NONCE_PRUNE_LIMITS]: number };

/** What a query answers, as far as the store reads it. */
export interface StoreQueryResult {
  rows: unknown[];
  rowCount: number | null;
}

/**
 * A checked-out connection, as far as the store uses it. `release(err)` with an error destroys it. pg's PoolClient is an
 * EventEmitter: `on` and `removeListener` are how the store keeps an `error` listener on it while it holds it (issue #429).
 */
export interface StoreClient {
  query(text: string, values?: unknown[]): Promise<StoreQueryResult>;
  release(err?: Error | boolean): void;
  on(event: 'error', listener: (error: Error) => void): unknown;
  removeListener(event: 'error', listener: (error: Error) => void): unknown;
}

/** A pool, as far as the store uses it. */
export interface StorePool {
  connect(): Promise<StoreClient>;
  end?(): Promise<void>;
}

/** How a prune run ended. `already_running`: none started, because one was going. */
export interface PruneRunResult {
  started: boolean;
  batches: number;
  deleted: number;
  stoppedBy: 'done' | 'batch_cap' | 'time_cap' | 'error' | 'already_running';
}

export interface PostgresSpentNonceStore extends SpentNonceStore {
  readonly kind: 'postgres';
  /** Start a prune run unless one is going, and resolve with how it ended. Never rejects. */
  pruneNow(): Promise<PruneRunResult>;
  /** The latest prune run started (by a spend, the timer or pruneNow), if any. */
  currentPrune(): Promise<PruneRunResult> | undefined;
  /** Whether a prune run is going in this store. */
  isPruning(): boolean;
  /** The check of the role's own rights, once the first successful operation has started it; resolves at once before that. */
  roleCheck(): Promise<void>;
  /** Stop the prune timer and end the pool, if the store created it. */
  close(): Promise<void>;
}

export interface PostgresSpentNonceStoreOptions {
  /**
   * The pool, or a getter called on each operation until it returns one, which the store then keeps. A getter that throws
   * (a configuration error) rejects that operation, so the store fails closed instead of falling back to memory.
   */
  pool: StorePool | (() => StorePool);
  /**
   * How long after its expiry a spent nonce is kept: SPENT_NONCE_RETENTION_MS. Not sent to the database: the bound is inside
   * public.prune_spent_nonces (migration 005), and a test keeps the two equal.
   */
  retentionMs: number;
  logger?: Logger;
  /** Default SPENT_NONCE_STORE_DEADLINE_MS. */
  deadlineMs?: number;
  /**
   * The pod's clock, for the spend trigger's interval and a prune run's time limit. Default Date.now. The prune cutoff never
   * uses it: it is the database's `now()` (security audit A1-05).
   */
  now?: () => number;
  /** Overrides of SPENT_NONCE_PRUNE_LIMITS. */
  prune?: Partial<PruneLimits>;
  /** Start the unref'd prune timer. Default false. */
  pruneTimer?: boolean;
  /** Warn once when this database role can delete spent nonces (GitHub #423). Default false. */
  checkRolePrivileges?: boolean;
}

const INSERT_SPENT = 'INSERT INTO spent_nonces (nonce_key, expires_at) VALUES ($1, $2) ON CONFLICT (nonce_key) DO NOTHING RETURNING nonce_key';
const SELECT_SPENT = 'SELECT 1 FROM spent_nonces WHERE nonce_key = $1';
/** `$1`: the batch size. The retention bound and the database's clock are inside the function (migration 005). */
const PRUNE_BATCH = 'SELECT public.prune_spent_nonces($1) AS removed';
/**
 * Whether the role can delete spent nonces after all: DELETE or TRUNCATE on the table, its ownership, or membership of any role,
 * which SET ROLE can use even where the privilege checks do not count it.
 */
const ROLE_RIGHTS = `SELECT current_user AS role,
  has_table_privilege(current_user, c.oid, 'DELETE') AS can_delete,
  has_table_privilege(current_user, c.oid, 'TRUNCATE') AS can_truncate,
  c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user) AS owns,
  EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = current_user) AS member
  FROM pg_class c WHERE c.oid = to_regclass('public.spent_nonces')`;

/** A pool for the store, from the same Postgres configuration as the audit pool, with SPENT_NONCE_POOL_SETTINGS. */
export function createSpentNoncePool(config: PostgresConfig): Pool {
  return createPostgresPool({ ...config, ...SPENT_NONCE_POOL_SETTINGS });
}

/**
 * A counting gate for the bootstrap checks of one store: `maxInFlight` at once, `maxWaiting` waiting, the rest refused at once.
 * `enter` resolves with the function that gives the slot back (once; a second call does nothing). A waiter leaves the queue
 * when `waitMs` passes, rejecting with a SpentNonceStoreDeadlineError, so a slot is never handed to a check whose time is over.
 */
function createCheckGate(limits: { maxInFlight: number; maxWaiting: number }) {
  let inFlight = 0;
  const waiting: Array<{ grant: () => void; timer: NodeJS.Timeout }> = [];

  const giveBack = (): void => {
    const next = waiting.shift();
    if (next) {
      clearTimeout(next.timer);
      next.grant(); // the slot passes to the next check
    } else {
      inFlight -= 1;
    }
  };
  const slot = (): (() => void) => {
    let given = false;
    return () => {
      if (given) return;
      given = true;
      giveBack();
    };
  };

  return {
    enter(waitMs: number): Promise<() => void> {
      if (inFlight < limits.maxInFlight) {
        inFlight += 1;
        return Promise.resolve(slot());
      }
      if (waiting.length >= limits.maxWaiting) return Promise.reject(new SpentNonceStoreBusyError());
      return new Promise<() => void>((resolve, reject) => {
        const waiter = {
          grant: () => resolve(slot()),
          timer: setTimeout(() => {
            waiting.splice(waiting.indexOf(waiter), 1);
            reject(new SpentNonceStoreDeadlineError());
          }, Math.max(0, waitMs)),
        };
        waiting.push(waiter);
      });
    },
  };
}

/** Run a statement through `query`, which refuses once the deadline has passed. */
type GuardedQuery = (text: string, values?: unknown[]) => Promise<StoreQueryResult>;

/**
 * Run `body` on one client of `getPool()` under the deadline (design D5). Settles exactly once: with the body's result when
 * it finishes first, or with a SpentNonceStoreDeadlineError when the timer does. After the timer: no statement is issued, a
 * client checked out later is released with an error unused, and the client held is released with an error (destroyed).
 * Any failure releases the client with that error, so a broken connection never returns to the pool.
 *
 * The client has an `error` listener from its checkout to its release (GitHub issue #429, the fix the audit write got in
 * issue #414, cross-agent review CR-002). pg-pool removes its own idle listener when it hands a client out, and a connection
 * lost mid-statement (a network drop, a failover, a server that vanished) rejects the statement and then emits 'error' on the
 * client, which, with no listener, is thrown and ends the process. The rejection is what fails the operation (closed, as
 * before); the listener only keeps the event from being thrown. It is removed just before the client goes back, where the
 * pool puts its own listener on again, so listeners do not pile up on a reused client.
 *
 * The operation settles at its deadline, but its request for a connection may not have: pg-pool keeps it queued until it is
 * served or its own checkout timeout ends it. `hooks.onConnectionDone` is called once when the operation no longer holds or
 * waits for a connection: its client has been released, its checkout has failed, or a checkout served late has been given back.
 * `hooks.lateCheckoutUnused` says that such a late connection, on which no statement ran, goes back to the pool as it is, instead
 * of being destroyed.
 */
interface UnderDeadlineHooks {
  onConnectionDone?: () => void;
  lateCheckoutUnused?: boolean;
}

function underDeadline<T>(
  getPool: () => StorePool,
  deadlineMs: number,
  body: (query: GuardedQuery) => Promise<T>,
  hooks: UnderDeadlineHooks = {}
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let client: StoreClient | undefined;
    let released = false;
    const keepClientErrorsOffTheProcess = (): void => undefined;

    let connectionDone = false;
    const markConnectionDone = (): void => {
      if (connectionDone) return;
      connectionDone = true;
      hooks.onConnectionDone?.();
    };

    const releaseClient = (error?: Error): void => {
      if (!client || released) return;
      released = true;
      client.removeListener('error', keepClientErrorsOffTheProcess);
      client.release(error);
      markConnectionDone();
    };
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      const error = new SpentNonceStoreDeadlineError();
      releaseClient(error);
      settle(() => reject(error));
    }, deadlineMs);

    const run = async (): Promise<T> => {
      let checkedOut: StoreClient;
      try {
        checkedOut = await getPool().connect();
      } catch (error) {
        markConnectionDone(); // the request ended without a connection
        throw error;
      }
      if (timedOut) {
        // A checkout that resolved after the deadline: never used. It goes back at once.
        checkedOut.release(hooks.lateCheckoutUnused ? undefined : new SpentNonceStoreDeadlineError());
        markConnectionDone();
        throw new SpentNonceStoreDeadlineError();
      }
      // From here to its release the client is ours, and releaseClient takes the listener off. The first statement is only
      // issued below, so the listener is on before anything can fail.
      client = checkedOut;
      client.on('error', keepClientErrorsOffTheProcess);
      const query: GuardedQuery = (text, values) => {
        if (timedOut || !client) return Promise.reject(new SpentNonceStoreDeadlineError());
        return client.query(text, values);
      };
      const result = await body(query);
      if (timedOut) throw new SpentNonceStoreDeadlineError();
      return result;
    };

    run().then(
      (result) => {
        releaseClient();
        settle(() => resolve(result));
      },
      (error: unknown) => {
        releaseClient(error instanceof Error ? error : new Error('The spent-nonce store operation failed'));
        settle(() => reject(error));
      }
    );
  });
}

/** The Postgres spent-nonce store. See the module comment. */
export function createPostgresSpentNonceStore(options: PostgresSpentNonceStoreOptions): PostgresSpentNonceStore {
  const logger = options.logger ?? new ConsoleLogger('spent-nonce-store');
  const deadlineMs = options.deadlineMs ?? SPENT_NONCE_STORE_DEADLINE_MS;
  const now = options.now ?? Date.now;
  const limits: PruneLimits = { ...SPENT_NONCE_PRUNE_LIMITS, ...options.prune };

  const poolOption = options.pool;
  let ownedPool: StorePool | undefined;
  const getPool = (): StorePool => {
    if (typeof poolOption !== 'function') return poolOption;
    ownedPool ??= poolOption();
    return ownedPool;
  };

  let pruning: Promise<PruneRunResult> | undefined;
  let lastPrune: Promise<PruneRunResult> | undefined;
  let lastRunStartedAt: number | undefined;
  let timer: NodeJS.Timeout | undefined;
  let rightsCheck: Promise<void> | undefined;

  /** Start the one check of the role's own rights, off the caller's path. Every failure of it is only a debug line. */
  function checkRoleOnce(): void {
    if (!options.checkRolePrivileges || rightsCheck) return;
    rightsCheck = underDeadline(getPool, deadlineMs, async (query) => (await query(ROLE_RIGHTS)).rows[0])
      .then((row) => {
        const rights = row as { role?: string; can_delete?: boolean; can_truncate?: boolean; owns?: boolean; member?: boolean } | undefined;
        if (rights && (rights.can_delete || rights.can_truncate || rights.owns || rights.member)) {
          logger.warn("spent_nonces can be deleted by this server's database role: least-privilege roles are not in force", { role: rights.role });
        }
      })
      .catch((error: unknown) => logger.debug('The check of the database role could not run', { ...dbErrorFields(error, 'check') }));
  }

  async function pruneRun(): Promise<PruneRunResult> {
    const started = now();
    let batches = 0;
    let deleted = 0;
    let stoppedBy: PruneRunResult['stoppedBy'] = 'done';
    let failure: unknown;

    for (;;) {
      if (batches >= limits.maxBatches) {
        stoppedBy = 'batch_cap';
        break;
      }
      if (now() - started >= limits.runTimeLimitMs) {
        stoppedBy = 'time_cap';
        break;
      }
      let removed: number;
      try {
        removed = await underDeadline(getPool, deadlineMs, async (query) => {
          const result = await query(PRUNE_BATCH, [limits.batchRows]);
          return Number((result.rows[0] as { removed?: number } | undefined)?.removed ?? 0);
        });
      } catch (error) {
        stoppedBy = 'error';
        failure = error;
        break;
      }
      checkRoleOnce();
      batches += 1;
      deleted += removed;
      if (removed < limits.batchRows) break;
    }

    if (stoppedBy !== 'done') {
      logger.warn('Spent-nonce prune stopped before it finished: expired rows may remain', {
        ...(stoppedBy === 'error' ? dbErrorFields(failure, 'prune') : { operation: 'prune' }),
        stoppedBy,
        batches,
        deleted,
      });
    }
    return { started: true, batches, deleted, stoppedBy };
  }

  /** Start a run unless one is going. The flag is cleared in `finally`, whatever ends the run (CR-002). */
  function startPrune(): Promise<PruneRunResult> {
    if (pruning) return Promise.resolve({ started: false, batches: 0, deleted: 0, stoppedBy: 'already_running' });
    lastRunStartedAt = now();
    const run = (async () => {
      try {
        return await pruneRun();
      } catch (error) {
        // pruneRun catches every batch error; this is a backstop so a run can never reject.
        logger.warn('Spent-nonce prune stopped before it finished: expired rows may remain', {
          ...dbErrorFields(error, 'prune'),
          stoppedBy: 'error',
        });
        return { started: true, batches: 0, deleted: 0, stoppedBy: 'error' as const };
      } finally {
        pruning = undefined;
      }
    })();
    pruning = run;
    lastPrune = run;
    return run;
  }

  /** After a successful spend: a run when none started in the last minute. Never awaited by the spend. */
  function pruneAfterSpend(): void {
    if (lastRunStartedAt !== undefined && now() - lastRunStartedAt < limits.minIntervalAfterSpendMs) return;
    void startPrune();
  }

  async function spend(token: Spendable, verdict?: Spendable): Promise<SpendOutcome> {
    const outcome = await underDeadline(getPool, deadlineMs, async (query): Promise<SpendOutcome> => {
      await query('BEGIN');
      // The token key first, then the verdict key: always this order, so concurrent spends cannot deadlock.
      const tokenRow = await query(INSERT_SPENT, [`token:${token.nonce}`, new Date(token.expiresAt)]);
      if (tokenRow.rows.length === 0) {
        await query('ROLLBACK');
        return 'token-used';
      }
      if (verdict) {
        const verdictRow = await query(INSERT_SPENT, [`verdict:${verdict.nonce}`, new Date(verdict.expiresAt)]);
        if (verdictRow.rows.length === 0) {
          // Rolls the token row back with it: a refusal marks nothing.
          await query('ROLLBACK');
          return 'verdict-used';
        }
      }
      await query('COMMIT');
      return 'spent';
    });
    checkRoleOnce();
    if (outcome === 'spent') pruneAfterSpend();
    return outcome;
  }

  const checkGate = createCheckGate(SPENT_NONCE_CHECK_LIMITS);

  /**
   * The check waits for its slot under the same deadline as its statement: what the wait took is not given twice. It answers at
   * its deadline, but keeps its slot until its connection request has ended (see underDeadline), so the requests the checks
   * leave in the pool's queue are bounded by the gate too. A pool that never settles a request would keep the slot for good:
   * the backstop gives it back the pool's checkout timeout, and a margin, after the deadline.
   */
  async function isVerdictSpent(verdict: Pick<Spendable, 'nonce'>): Promise<boolean> {
    const started = now();
    const leave = await checkGate.enter(deadlineMs);
    const remainingMs = deadlineMs - (now() - started);
    if (remainingMs <= 0) {
      leave();
      throw new SpentNonceStoreDeadlineError();
    }
    const backstop = setTimeout(leave, remainingMs + SPENT_NONCE_POOL_SETTINGS.connectionTimeoutMillis + CHECK_SLOT_BACKSTOP_MARGIN_MS);
    backstop.unref();
    const giveSlotBack = (): void => {
      clearTimeout(backstop);
      leave();
    };
    // underDeadline calls giveSlotBack exactly once on every path: a getter or checkout that fails, a client released (at the
    // end, at an error or at the deadline), and a checkout served after the deadline.
    const spent = await underDeadline(
      getPool,
      remainingMs,
      async (query) => {
        const result = await query(SELECT_SPENT, [`verdict:${verdict.nonce}`]);
        return result.rows.length > 0;
      },
      { onConnectionDone: giveSlotBack, lateCheckoutUnused: true }
    );
    checkRoleOnce();
    return spent;
  }

  if (options.pruneTimer) {
    timer = setInterval(() => void startPrune(), limits.timerIntervalMs);
    timer.unref();
  }

  return {
    kind: 'postgres',
    spend,
    isVerdictSpent,
    pruneNow: startPrune,
    currentPrune: () => lastPrune,
    isPruning: () => pruning !== undefined,
    roleCheck: () => rightsCheck ?? Promise.resolve(),
    async close() {
      if (timer) clearInterval(timer);
      timer = undefined;
      const pool = ownedPool;
      ownedPool = undefined;
      await pool?.end?.().catch(() => undefined);
    },
  };
}
