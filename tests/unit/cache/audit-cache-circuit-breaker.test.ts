/**
 * Circuit breaker behavior for the audit-trail Redis cache (PRD #40, follow-up).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  getCachedResponse,
  setCachedResponse,
  resetCacheClientForTests,
  resetAuditCacheCircuitBreakerForTests,
} from '../../../src/cache/audit-cache';

describe('audit Redis circuit breaker', () => {
  beforeEach(() => {
    process.env.REDIS_URL = 'redis://127.0.0.1:1'; // nothing listens here — fast ECONNREFUSED
    resetCacheClientForTests();
    resetAuditCacheCircuitBreakerForTests();
  });

  it('stays fail-open across repeated failures on both get and set', async () => {
    for (let i = 0; i < 5; i++) {
      await expect(getCachedResponse(`key-${i}`)).resolves.toBeNull();
      await expect(setCachedResponse(`key-${i}`, { total: i }, 20)).resolves.toBeUndefined();
    }
  }, 20_000);

  it('opens after the failure threshold and fails subsequent calls immediately', async () => {
    for (let i = 0; i < 3; i++) {
      await getCachedResponse(`warmup-${i}`);
    }

    const start = Date.now();
    await getCachedResponse('while-open');
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(50);
  }, 20_000);
});
