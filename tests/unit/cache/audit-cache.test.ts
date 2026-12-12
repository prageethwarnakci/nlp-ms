/**
 * Unit tests for the audit-trail query cache (PRD #40, Task 4).
 * TDD red phase: src/cache/redis-client.ts and src/cache/audit-cache.ts do
 * not exist yet.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { RedisContainer, StartedRedisContainer } from '@testcontainers/redis';
import { getCachedResponse, setCachedResponse, buildCacheKey, resetCacheClientForTests } from '../../../src/cache/audit-cache';

describe('buildCacheKey', () => {
  it('is stable regardless of query-param insertion order', () => {
    const a = buildCacheKey('/api/v1/nlp/audit/resolutions', { sessionId: 's1', specId: 'ispec-1' });
    const b = buildCacheKey('/api/v1/nlp/audit/resolutions', { specId: 'ispec-1', sessionId: 's1' });
    expect(a).toBe(b);
  });

  it('differs for different paths or different params', () => {
    const base = buildCacheKey('/api/v1/nlp/audit/resolutions', { sessionId: 's1' });
    expect(buildCacheKey('/api/v1/nlp/audit/dispatches', { sessionId: 's1' })).not.toBe(base);
    expect(buildCacheKey('/api/v1/nlp/audit/resolutions', { sessionId: 's2' })).not.toBe(base);
  });
});

describe('getCachedResponse / setCachedResponse (real Redis via testcontainers)', () => {
  let container: StartedRedisContainer;

  beforeAll(async () => {
    container = await new RedisContainer('redis:7-alpine').start();
  }, 60_000);

  afterAll(async () => {
    await container?.stop();
  });

  beforeEach(() => {
    process.env.REDIS_URL = container.getConnectionUrl();
    resetCacheClientForTests();
  });

  afterEach(() => {
    delete process.env.REDIS_URL;
    resetCacheClientForTests();
  });

  it('returns null on a cache miss', async () => {
    const result = await getCachedResponse('nonexistent-key');
    expect(result).toBeNull();
  });

  it('returns the stored value on a cache hit', async () => {
    await setCachedResponse('key-1', { resolutions: [], total: 0 }, 20);
    const result = await getCachedResponse('key-1');
    expect(result).toEqual({ resolutions: [], total: 0 });
  });

  it('expires after the given TTL', async () => {
    await setCachedResponse('key-ttl', { total: 1 }, 1); // 1s TTL
    await new Promise((r) => setTimeout(r, 1300));
    const result = await getCachedResponse('key-ttl');
    expect(result).toBeNull();
  }, 10_000);

  it('different keys do not collide', async () => {
    await setCachedResponse('key-a', { total: 1 }, 20);
    await setCachedResponse('key-b', { total: 2 }, 20);
    expect(await getCachedResponse('key-a')).toEqual({ total: 1 });
    expect(await getCachedResponse('key-b')).toEqual({ total: 2 });
  });
});

describe('fail-open when Redis is not configured/unreachable', () => {
  beforeEach(() => {
    delete process.env.REDIS_URL;
    resetCacheClientForTests();
  });

  it('getCachedResponse resolves null without throwing when REDIS_URL is unset', async () => {
    await expect(getCachedResponse('any-key')).resolves.toBeNull();
  });

  it('setCachedResponse resolves without throwing when REDIS_URL is unset', async () => {
    await expect(setCachedResponse('any-key', { total: 0 }, 20)).resolves.toBeUndefined();
  });

  it('getCachedResponse resolves null without throwing when Redis is unreachable', async () => {
    process.env.REDIS_URL = 'redis://127.0.0.1:1'; // nothing listens here
    resetCacheClientForTests();
    await expect(getCachedResponse('any-key')).resolves.toBeNull();
    delete process.env.REDIS_URL;
  });
});
