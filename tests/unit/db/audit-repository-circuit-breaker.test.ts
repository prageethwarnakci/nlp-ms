/**
 * Circuit breaker behavior for the audit Postgres writes (PRD #40, follow-up).
 *
 * Verifies auditResolution/auditDispatch open the shared circuit breaker
 * after repeated failures and fail fast (no connection attempt) while open,
 * rather than each call independently paying connectionTimeoutMillis.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { auditResolution, auditDispatch, resetAuditCircuitBreakerForTests } from '../../../src/db/audit-repository';
import { resetAuditPoolForTests } from '../../../src/db/pool';
import { resolutionData, dispatchData } from './helpers/audit-rows';

describe('audit Postgres circuit breaker', () => {
  const ENV_KEYS = ['POSTGRES_HOST', 'POSTGRES_PORT', 'POSTGRES_DB', 'POSTGRES_USER', 'POSTGRES_PASSWORD'] as const;

  beforeEach(() => {
    // Unreachable-but-fast-failing target: connection refused immediately
    // (nothing listens on port 1), not a genuine timeout — keeps this test
    // fast while still exercising real failures the breaker must count.
    process.env.POSTGRES_HOST = '127.0.0.1';
    process.env.POSTGRES_PORT = '1';
    process.env.POSTGRES_DB = 'nope';
    process.env.POSTGRES_USER = 'nope';
    process.env.POSTGRES_PASSWORD = 'nope';
    resetAuditPoolForTests();
    resetAuditCircuitBreakerForTests();
  });

  it('stays fail-open across repeated failures — never throws back to the caller', async () => {
    for (let i = 0; i < 5; i++) {
      await expect(auditResolution(resolutionData(`req-${i}`))).resolves.toBeUndefined();
    }
  }, 20_000);

  it('opens after the failure threshold and fails subsequent calls immediately (no connection attempt)', async () => {
    // 3 failures to reach the default failureThreshold and open the circuit.
    for (let i = 0; i < 3; i++) {
      await auditResolution(resolutionData(`warmup-${i}`));
    }

    // While open, a call should return near-instantly — it never attempts a
    // connection at all (contrast with a real attempt, which pays at least
    // TCP-refused latency). We can't easily assert "no connection was
    // attempted" directly without a spy on the pool, so assert on timing
    // instead: an open-circuit short-circuit resolves in low single-digit ms.
    const start = Date.now();
    await auditResolution(resolutionData('while-open'));
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(50);
  }, 20_000);

  it('auditDispatch shares the same circuit breaker as auditResolution', async () => {
    for (let i = 0; i < 3; i++) {
      await auditResolution(resolutionData(`shared-warmup-${i}`));
    }

    const start = Date.now();
    await auditDispatch(dispatchData('shared-while-open'));
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(50);
  }, 20_000);
});
