/**
 * GitHub issue #414: a stalled audit database no longer delays a resolveIntent or dispatchIntent response without bound.
 *
 * Both handlers await their audit write before they return. These tests drive the real handlers and the real, fail-open audit
 * wrappers (nothing in the audit path is mocked but the pool), against a pool whose statement never answers. Each response
 * must come back unchanged once the write's deadline has passed, the stalled write must be counted by the `audit-postgres`
 * circuit breaker, and after 3 stalled writes the breaker must be open, so the next response does not wait at all.
 *
 * The deadline is set to its smallest allowed value (100 ms) through AUDIT_WRITE_DEADLINE_MS so the tests are quick; the
 * default and the clock-exact bounds are pinned in tests/unit/db/audit-write-deadline.test.ts.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/** The fake pool: `connect()` hands out one fake client whose `query` is the mock. */
const { queryMock, connectMock } = vi.hoisted(() => ({ queryMock: vi.fn(), connectMock: vi.fn() }));

vi.mock('../../../src/db/pool', () => ({
  getAuditPool: vi.fn(() => ({ connect: connectMock })),
  resetAuditPoolForTests: vi.fn(),
}));
vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));

import { CircuitState } from '../../../src/core/circuit-breaker';
import { resetAuditCircuitBreakerForTests } from '../../../src/db/audit-repository';
import { breakerCounts, fakeClient, stalled } from '../db/helpers/audit-rows';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { aiResolved, installKb, nlpMsAnswering, resolve } from './helpers/reasoning-summary-harness';
import { CANDIDATE_INTENT } from './helpers/operation-candidates-harness';
import * as harness from './helpers/dispatch-intent-harness';

harness.useDispatchHarness(harness.TWO_SERVICE_ENV);

const DEADLINE_MS = 100;
/** Far above the deadline and far below "unbounded": a stalled write that was not bounded would never come back. */
const RESPONSE_CEILING_MS = 1_500;
/** What an answer that waits for nothing costs, with room for a slow runner. */
const NO_WAIT_CEILING_MS = 60;

const counts = breakerCounts();
const stats = counts.stats;

/** A resolve result without what is signed afresh on every call: `dispatch.confirmationToken` and `dispatch.verdict` (a new nonce each). */
function withoutSignatures(result: IntentResolutionResult): unknown {
  const dispatch: Record<string, unknown> = { ...(result.dispatch ?? {}) };
  delete dispatch.confirmationToken;
  delete dispatch.verdict;
  return { ...result, dispatch };
}

async function timed<T>(call: () => Promise<T>): Promise<{ value: T; elapsedMs: number }> {
  const started = performance.now();
  const value = await call();
  return { value, elapsedMs: performance.now() - started };
}

const dispatchOnce = () => harness.dispatchResult(harness.postedSignedResult('createIntent', undefined), { dryRun: true });
const resolveOnce = () => resolve(CANDIDATE_INTENT, nlpMsAnswering(aiResolved()));

beforeEach(() => {
  process.env.AUDIT_WRITE_DEADLINE_MS = String(DEADLINE_MS);
  queryMock.mockReset();
  queryMock.mockImplementation(stalled);
  connectMock.mockReset();
  connectMock.mockImplementation(async () => fakeClient(queryMock, vi.fn()));
  installKb();
  resetAuditCircuitBreakerForTests();
  counts.rebase();
});

afterEach(() => {
  delete process.env.AUDIT_WRITE_DEADLINE_MS;
  resetAuditCircuitBreakerForTests();
});

describe('dispatchIntent with a stalled audit database', () => {
  test('answers once the write has had its deadline, with the same result it gives when the write succeeds', async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 1 });
    const expected = await dispatchOnce();

    queryMock.mockImplementation(stalled);
    resetAuditCircuitBreakerForTests();
    counts.rebase();
    const { value, elapsedMs } = await timed(dispatchOnce);

    expect(value).toEqual(expected);
    expect(value.status).not.toBe('error');
    expect(elapsedMs).toBeGreaterThanOrEqual(DEADLINE_MS - 10);
    expect(elapsedMs).toBeLessThan(RESPONSE_CEILING_MS);
  });

  test('the stalled write is one failure of the audit-postgres breaker', async () => {
    await dispatchOnce();

    expect(stats()).toMatchObject({ state: CircuitState.CLOSED, consecutiveFailures: 1, totalFailures: 1, totalSuccesses: 0 });
  });

  test('after 3 stalled writes the breaker is open and the next response does not wait or touch the database', async () => {
    for (let i = 0; i < 3; i++) await dispatchOnce();

    expect(stats()).toMatchObject({ state: CircuitState.OPEN, consecutiveFailures: 3 });
    expect(queryMock).toHaveBeenCalledTimes(3);

    const { value, elapsedMs } = await timed(dispatchOnce);

    expect(value.status).not.toBe('error');
    expect(elapsedMs).toBeLessThan(NO_WAIT_CEILING_MS);
    expect(queryMock).toHaveBeenCalledTimes(3);
  });
});

describe('resolveIntent with a stalled audit database', () => {
  test('answers once the write has had its deadline, with the same result it gives when the write succeeds', async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 1 });
    const expected = await resolveOnce();

    queryMock.mockImplementation(stalled);
    resetAuditCircuitBreakerForTests();
    counts.rebase();
    const { value, elapsedMs } = await timed(resolveOnce);

    expect(value.resolved).toBe(true);
    expect(withoutSignatures(value)).toEqual(withoutSignatures(expected));
    expect(elapsedMs).toBeGreaterThanOrEqual(DEADLINE_MS - 10);
    expect(elapsedMs).toBeLessThan(RESPONSE_CEILING_MS);
  });

  test('the stalled write is one failure of the audit-postgres breaker', async () => {
    await resolveOnce();

    expect(stats()).toMatchObject({ state: CircuitState.CLOSED, consecutiveFailures: 1, totalFailures: 1, totalSuccesses: 0 });
  });

  test('after 3 stalled writes the breaker is open and the next response does not wait or touch the database', async () => {
    for (let i = 0; i < 3; i++) await resolveOnce();

    expect(stats()).toMatchObject({ state: CircuitState.OPEN, consecutiveFailures: 3 });
    expect(queryMock).toHaveBeenCalledTimes(3);

    const { value, elapsedMs } = await timed(resolveOnce);

    expect(value.resolved).toBe(true);
    expect(elapsedMs).toBeLessThan(NO_WAIT_CEILING_MS);
    expect(queryMock).toHaveBeenCalledTimes(3);
  });
});

describe('the two handlers share the one breaker', () => {
  test('a dispatch and two resolve writes that stall open it for both', async () => {
    await dispatchOnce();
    await resolveOnce();
    await resolveOnce();

    expect(stats().state).toBe(CircuitState.OPEN);

    const dispatched = await timed(dispatchOnce);
    const resolved = await timed(resolveOnce);

    expect(dispatched.elapsedMs).toBeLessThan(NO_WAIT_CEILING_MS);
    expect(resolved.elapsedMs).toBeLessThan(NO_WAIT_CEILING_MS);
    expect(queryMock).toHaveBeenCalledTimes(3);
  });
});
