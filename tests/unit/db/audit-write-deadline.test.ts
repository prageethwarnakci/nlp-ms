/**
 * GitHub issue #414: a stalled audit database no longer delays resolveIntent and dispatchIntent without bound.
 *
 * Both handlers await their audit write (auditResolution / auditDispatch). The audit pool bounds a new connection
 * (connectionTimeoutMillis: 3 s) but not a statement, and the `audit-postgres` circuit breaker opens only on failures, so a
 * statement that never answers (a held lock, or a server that accepted the connection and went silent) never failed, never
 * opened the breaker, and held every response.
 *
 * The write now has one end-to-end deadline, enforced by a client-side timer inside the breaker's operation. When the timer
 * wins, the write is abandoned, the breaker counts a failure, and the wrapper still resolves (the write stays fail-open).
 *
 * The pool is a fake whose `query` never answers (or answers when the test says so), and the clock is fake, so every bound
 * is exact and no test waits. The handlers' own responses are in audit-write-deadline-handlers.test.ts; a real held lock is in
 * audit-write-deadline-postgres.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The fake pool: `connect()` hands out one fake client whose `query` and `release` are the two mocks. */
const { queryMock, releaseMock, connectMock } = vi.hoisted(() => ({ queryMock: vi.fn(), releaseMock: vi.fn(), connectMock: vi.fn() }));

vi.mock('../../../src/db/pool', () => ({
  getAuditPool: vi.fn(() => ({ connect: connectMock })),
  resetAuditPoolForTests: vi.fn(),
}));

import { CircuitState } from '../../../src/core/circuit-breaker';
import {
  AUDIT_WRITE_DEADLINE_MS,
  AuditWriteDeadlineError,
  auditDispatch,
  auditResolution,
  getAuditWriteDeadlineMs,
  resetAuditCircuitBreakerForTests,
} from '../../../src/db/audit-repository';
import { getAuditPool } from '../../../src/db/pool';
import { breakerCounts, dispatchData, fakeClient, resolutionData, stalled } from './helpers/audit-rows';

/** Captured before any test fakes the clock: a macrotask boundary, where Node reports an unhandled rejection. */
const realSetImmediate = globalThis.setImmediate;

// Written out, not read from the module: a test that read the production default could not catch a change to it.
const DEFAULT_DEADLINE_MS = 2_000;
const BREAKER_FAILURE_THRESHOLD = 3;
const BREAKER_COOLDOWN_MS = 30_000;
const CONNECT_TIMEOUT_MS = 3_000;

/** Track whether `call` has settled, without awaiting it. */
function track(call: Promise<unknown>): { settled: () => boolean } {
  let done = false;
  void call.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    }
  );
  return { settled: () => done };
}

const counts = breakerCounts();
const stats = counts.stats;

beforeEach(() => {
  vi.useFakeTimers();
  delete process.env.AUDIT_WRITE_DEADLINE_MS;
  queryMock.mockReset();
  queryMock.mockImplementation(stalled);
  releaseMock.mockReset();
  connectMock.mockReset();
  connectMock.mockImplementation(async () => fakeClient(queryMock, releaseMock));
  vi.mocked(getAuditPool).mockClear();
  resetAuditCircuitBreakerForTests();
  counts.rebase();
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.AUDIT_WRITE_DEADLINE_MS;
});

describe('the documented default (#414)', () => {
  it('is 2,000 ms: under the pool connect timeout, so the deadline is what a caller waits for', () => {
    expect(AUDIT_WRITE_DEADLINE_MS).toBe(DEFAULT_DEADLINE_MS);
    expect(AUDIT_WRITE_DEADLINE_MS).toBeLessThan(CONNECT_TIMEOUT_MS);
    expect(getAuditWriteDeadlineMs({})).toBe(DEFAULT_DEADLINE_MS);
  });

  it('bounds the delay before the breaker opens to threshold x deadline, then costs nothing for the cooldown', () => {
    // 3 stalled writes in a row: 3 x 2 s = 6 s of response delay at most, then the breaker skips the write for 30 s.
    expect(BREAKER_FAILURE_THRESHOLD * AUDIT_WRITE_DEADLINE_MS).toBeLessThanOrEqual(BREAKER_COOLDOWN_MS / 4);
  });
});

describe('getAuditWriteDeadlineMs: AUDIT_WRITE_DEADLINE_MS', () => {
  it.each([['500', 500], ['100', 100], ['30000', 30_000], ['1500', 1_500]])('accepts %s ms', (raw, expected) => {
    expect(getAuditWriteDeadlineMs({ AUDIT_WRITE_DEADLINE_MS: raw })).toBe(expected);
  });

  it.each([[undefined], [''], ['abc'], ['10s'], ['1.5'], ['-5'], ['0'], ['99'], ['30001'], ['86400000']])(
    'keeps the default for %s (never disables the bound, never lets a typo set it to nothing)',
    (raw) => {
      expect(getAuditWriteDeadlineMs({ AUDIT_WRITE_DEADLINE_MS: raw })).toBe(DEFAULT_DEADLINE_MS);
    }
  );

  it('reads process.env when no environment is passed', () => {
    process.env.AUDIT_WRITE_DEADLINE_MS = '750';
    expect(getAuditWriteDeadlineMs()).toBe(750);
  });
});

describe('a stalled audit statement returns the wrapper at the deadline, fail-open', () => {
  it('auditResolution resolves (never rejects) exactly when the deadline passes', async () => {
    const call = auditResolution(resolutionData('stalled-resolution'));
    const state = track(call);

    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS - 1);
    expect(state.settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(state.settled()).toBe(true);
    await expect(call).resolves.toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('auditDispatch resolves (never rejects) exactly when the deadline passes', async () => {
    const call = auditDispatch(dispatchData('stalled-dispatch'));
    const state = track(call);

    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS - 1);
    expect(state.settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(state.settled()).toBe(true);
    await expect(call).resolves.toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(1);
  });

  it('honours AUDIT_WRITE_DEADLINE_MS', async () => {
    process.env.AUDIT_WRITE_DEADLINE_MS = '500';
    const state = track(auditResolution(resolutionData('configured')));

    await vi.advanceTimersByTimeAsync(499);
    expect(state.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.settled()).toBe(true);
  });

  it('counts the timed-out write as one failure of the audit-postgres breaker', async () => {
    const call = auditResolution(resolutionData('counted'));
    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
    await call;

    expect(stats()).toMatchObject({ state: CircuitState.CLOSED, consecutiveFailures: 1, totalFailures: 1, totalSuccesses: 0 });
  });

  it('a pool that cannot be built (no Postgres configured) is still fail-open and still a failure', async () => {
    vi.mocked(getAuditPool).mockImplementationOnce(() => {
      throw new Error('Missing required environment variable: POSTGRES_HOST');
    });

    await expect(auditResolution(resolutionData('no-pool'))).resolves.toBeUndefined();
    expect(stats()).toMatchObject({ consecutiveFailures: 1, totalFailures: 1 });
    expect(queryMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('the breaker opens after 3 stalled writes and later responses skip the write', () => {
  it('opens at the threshold; the next call returns with no wait and no query', async () => {
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD; i++) {
      const call = auditResolution(resolutionData(`stalled-${i}`));
      await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
      await call;
    }

    expect(stats()).toMatchObject({ state: CircuitState.OPEN, consecutiveFailures: 3, totalFailures: 3 });
    expect(queryMock).toHaveBeenCalledTimes(3);

    // No timer is advanced: an open breaker answers on its own, without a statement and without a deadline timer.
    await expect(auditResolution(resolutionData('while-open'))).resolves.toBeUndefined();
    await expect(auditDispatch(dispatchData('while-open'))).resolves.toBeUndefined();
    expect(queryMock).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts resolution and dispatch writes on the one breaker', async () => {
    for (const call of [
      () => auditResolution(resolutionData('mixed-1')),
      () => auditDispatch(dispatchData('mixed-2')),
      () => auditResolution(resolutionData('mixed-3')),
    ]) {
      const pending = call();
      await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
      await pending;
    }

    expect(stats().state).toBe(CircuitState.OPEN);
    await auditDispatch(dispatchData('skipped'));
    expect(queryMock).toHaveBeenCalledTimes(3);
  });

  it('concurrent stalled writes each wait one deadline, not one after another', async () => {
    const calls = [1, 2, 3, 4, 5].map((n) => auditResolution(resolutionData(`concurrent-${n}`)));
    const states = calls.map(track);

    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS - 1);
    expect(states.every((state) => !state.settled())).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(states.every((state) => state.settled())).toBe(true);
    await Promise.all(calls);
    expect(stats().state).toBe(CircuitState.OPEN);
  });

  it('a half-open probe that stalls again reopens the breaker for another cooldown', async () => {
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD; i++) {
      const call = auditResolution(resolutionData(`open-${i}`));
      await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
      await call;
    }
    expect(stats().state).toBe(CircuitState.OPEN);

    await vi.advanceTimersByTimeAsync(BREAKER_COOLDOWN_MS);
    const probe = auditResolution(resolutionData('probe'));
    const state = track(probe);
    await vi.advanceTimersByTimeAsync(0);
    expect(queryMock).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS - 1);
    expect(state.settled()).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await probe;

    expect(stats().state).toBe(CircuitState.OPEN);
    await auditResolution(resolutionData('after-probe'));
    expect(queryMock).toHaveBeenCalledTimes(4);
  });

  it('a write that finishes in time after the cooldown closes the breaker again', async () => {
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD; i++) {
      const call = auditResolution(resolutionData(`open-${i}`));
      await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
      await call;
    }
    await vi.advanceTimersByTimeAsync(BREAKER_COOLDOWN_MS);

    queryMock.mockResolvedValueOnce({ rowCount: 1 });
    await auditResolution(resolutionData('recovered'));

    expect(stats()).toMatchObject({ state: CircuitState.CLOSED, consecutiveFailures: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a write that answers or fails in time is unchanged', () => {
  it('a write that answers in time is a success and leaves no timer behind', async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 1 });

    await expect(auditResolution(resolutionData('fast'))).resolves.toBeUndefined();

    expect(stats()).toMatchObject({ state: CircuitState.CLOSED, consecutiveFailures: 0, totalFailures: 0, totalSuccesses: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a write that fails in time is one failure of the breaker and leaves no timer behind', async () => {
    queryMock.mockRejectedValueOnce(new Error('connection refused'));

    await expect(auditDispatch(dispatchData('refused'))).resolves.toBeUndefined();

    expect(stats()).toMatchObject({ consecutiveFailures: 1, totalFailures: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('writes the same row: the SQL text and the values are what they were', async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 1 });
    const data = dispatchData('same-row');
    data.target_id = 'abc\u0000def';

    await auditDispatch(data);

    const config = queryMock.mock.calls[0][0] as { text: string; values: unknown[] };
    expect(config.text).toContain('INSERT INTO dispatches');
    expect(config.values[0]).toBe(data.id);
    expect(config.values[12]).toBe('abc�def');
  });
});

describe('the abandoned write', () => {
  it('carries a client-side query_timeout equal to the deadline, so the pool destroys its connection instead of keeping it', async () => {
    const call = auditResolution(resolutionData('backstop'));
    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
    await call;

    const config = queryMock.mock.calls[0][0] as { text: string; query_timeout?: number };
    expect(config.text).toContain('INSERT INTO resolutions');
    expect(config.query_timeout).toBe(DEFAULT_DEADLINE_MS);
  });

  it('the backstop follows AUDIT_WRITE_DEADLINE_MS', async () => {
    process.env.AUDIT_WRITE_DEADLINE_MS = '800';
    const call = auditDispatch(dispatchData('backstop-configured'));
    await vi.advanceTimersByTimeAsync(800);
    await call;

    expect((queryMock.mock.calls[0][0] as { query_timeout?: number }).query_timeout).toBe(800);
  });

  it('a checkout served after the deadline sends nothing and returns the client unused (CR-001)', async () => {
    let serveCheckout: (client: unknown) => void = () => undefined;
    connectMock.mockImplementationOnce(() => new Promise((resolve) => (serveCheckout = resolve)));

    const call = auditResolution(resolutionData('queued-for-checkout'));
    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
    await call;
    expect(stats()).toMatchObject({ consecutiveFailures: 1 });

    serveCheckout(fakeClient(queryMock, releaseMock));
    await vi.advanceTimersByTimeAsync(10);

    expect(queryMock).not.toHaveBeenCalled();
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith();
    expect(stats()).toMatchObject({ consecutiveFailures: 1, totalFailures: 1, totalSuccesses: 0 });
  });

  it('a checkout that fails after the deadline is handled: no unhandled rejection, no second count', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      let failCheckout: (error: Error) => void = () => undefined;
      connectMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (failCheckout = reject)));

      const call = auditDispatch(dispatchData('checkout-fails-late'));
      await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
      await call;

      failCheckout(new Error('timeout exceeded when trying to connect'));
      await vi.advanceTimersByTimeAsync(10);
      await new Promise<void>((resolve) => realSetImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
      expect(releaseMock).not.toHaveBeenCalled();
      expect(stats()).toMatchObject({ consecutiveFailures: 1, totalFailures: 1 });
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('releases the client it used: without an error after an answer, with the error after a failure (the pool destroys it)', async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 1 });
    await auditResolution(resolutionData('answered'));
    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock.mock.lastCall?.[0]).toBeUndefined();

    const failure = new Error('Query read timeout');
    queryMock.mockRejectedValueOnce(failure);
    await auditResolution(resolutionData('failed'));
    expect(releaseMock).toHaveBeenCalledTimes(2);
    expect(releaseMock).toHaveBeenLastCalledWith(failure);
  });

  it('an abandoned statement keeps its client until pg rejects it, and then destroys it', async () => {
    let rejectStatement: (error: Error) => void = () => undefined;
    queryMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectStatement = reject)));

    const call = auditDispatch(dispatchData('abandoned-statement'));
    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
    await call;
    expect(releaseMock).not.toHaveBeenCalled();

    const timeout = new Error('Query read timeout');
    rejectStatement(timeout);
    await vi.advanceTimersByTimeAsync(10);

    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith(timeout);
  });

  it('a checkout that fails in time is one failure and has no client to release', async () => {
    connectMock.mockRejectedValueOnce(new Error('connect ECONNREFUSED'));

    await expect(auditResolution(resolutionData('no-connection'))).resolves.toBeUndefined();

    expect(stats()).toMatchObject({ consecutiveFailures: 1, totalFailures: 1 });
    expect(releaseMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('may settle late without anything noticing: no unhandled rejection, no second count', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      let rejectLate: (error: Error) => void = () => undefined;
      queryMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectLate = reject)));

      const call = auditResolution(resolutionData('late-reject'));
      await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
      await call;
      expect(stats()).toMatchObject({ consecutiveFailures: 1, totalFailures: 1 });

      rejectLate(new Error('Query read timeout'));
      await vi.advanceTimersByTimeAsync(10);
      await new Promise<void>((resolve) => realSetImmediate(resolve));

      expect(unhandled).not.toHaveBeenCalled();
      expect(stats()).toMatchObject({ consecutiveFailures: 1, totalFailures: 1, totalSuccesses: 0 });
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('may finish late: a late success is not counted as a success of the breaker', async () => {
    let resolveLate: (value: unknown) => void = () => undefined;
    queryMock.mockImplementationOnce(() => new Promise((resolve) => (resolveLate = resolve)));

    const call = auditDispatch(dispatchData('late-resolve'));
    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
    await call;

    resolveLate({ rowCount: 1 });
    await vi.advanceTimersByTimeAsync(10);

    expect(stats()).toMatchObject({ consecutiveFailures: 1, totalFailures: 1, totalSuccesses: 0 });
  });
});

describe('a connection lost while the statement runs (CR-002)', () => {
  /** What pg does when the connection drops mid-statement: reject the statement, then emit 'error' on the client. */
  function loseConnectionMidStatement() {
    const client = fakeClient(queryMock, releaseMock);
    let rejectStatement: (error: Error) => void = () => undefined;
    connectMock.mockImplementationOnce(async () => client);
    queryMock.mockImplementationOnce(() => new Promise((_resolve, reject) => (rejectStatement = reject)));
    const lost = new Error('Connection terminated unexpectedly');
    return {
      client,
      lost,
      drop: () => {
        rejectStatement(lost);
        client.emit('error', lost);
      },
    };
  }

  it('the checked-out client has an error listener, so the event is not thrown: the write fails open and the client is destroyed', async () => {
    const { client, lost, drop } = loseConnectionMidStatement();

    const call = auditResolution(resolutionData('connection-lost'));
    await vi.advanceTimersByTimeAsync(0);
    expect(client.listenerCount('error')).toBeGreaterThan(0);

    expect(drop).not.toThrow();
    await expect(call).resolves.toBeUndefined();

    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith(lost);
    expect(stats()).toMatchObject({ consecutiveFailures: 1, totalFailures: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the same loss after the deadline is just as harmless', async () => {
    const { lost, drop } = loseConnectionMidStatement();

    const call = auditDispatch(dispatchData('connection-lost-late'));
    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
    await call;

    expect(drop).not.toThrow();
    await vi.advanceTimersByTimeAsync(10);

    expect(releaseMock).toHaveBeenCalledTimes(1);
    expect(releaseMock).toHaveBeenCalledWith(lost);
    expect(stats()).toMatchObject({ consecutiveFailures: 1, totalFailures: 1, totalSuccesses: 0 });
  });

  it.each([
    ['an answered write', () => queryMock.mockResolvedValueOnce({ rowCount: 1 })],
    ['a failed write', () => queryMock.mockRejectedValueOnce(new Error('syntax error'))],
  ])('leaves no listener on the client it returns to the pool after %s', async (_name, script) => {
    const client = fakeClient(queryMock, releaseMock);
    connectMock.mockImplementationOnce(async () => client);
    script();

    await auditResolution(resolutionData('listener-hygiene'));

    expect(client.listenerCount('error')).toBe(0);
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });

  it('leaves no listener on a client served after the deadline', async () => {
    const client = fakeClient(queryMock, releaseMock);
    let serveCheckout: (served: unknown) => void = () => undefined;
    connectMock.mockImplementationOnce(() => new Promise((resolve) => (serveCheckout = resolve)));

    const call = auditResolution(resolutionData('expired-listener'));
    await vi.advanceTimersByTimeAsync(DEFAULT_DEADLINE_MS);
    await call;
    serveCheckout(client);
    await vi.advanceTimersByTimeAsync(10);

    expect(client.listenerCount('error')).toBe(0);
    expect(releaseMock).toHaveBeenCalledTimes(1);
  });
});

describe('AuditWriteDeadlineError', () => {
  it('has a fixed message that names the bound and nothing from the row', () => {
    const error = new AuditWriteDeadlineError(2000);

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('AuditWriteDeadlineError');
    expect(error.message).toBe('The audit write passed its deadline of 2000 ms');
  });
});
