/**
 * Query cache for the audit-trail read endpoints (PRD #40).
 *
 * A short-TTL cache for a debugging surface, not a correctness-critical
 * cache — every failure mode here (Redis unset, unreachable, erroring) fails
 * open: the caller falls through to a live DB query instead. Nothing in this
 * module is ever allowed to throw.
 *
 * Lazy singleton client, matching src/db/pool.ts's pattern: nothing connects
 * until first actual use. Wrapped in the same CircuitBreaker pattern as
 * embedding-service.ts and audit-repository.ts: once Redis is confirmed down
 * (3 consecutive failures), subsequent calls fail immediately for 30s rather
 * than each paying a fresh connectTimeout. The client itself uses
 * retryStrategy: null (no ioredis-internal reconnect loop — that timing is
 * the circuit breaker's job now) and is dropped on any failure, so the
 * breaker's half-open probe always gets a genuinely fresh connection attempt
 * rather than retrying a permanently-dead socket.
 */

import Redis from 'ioredis';
import { ConsoleLogger, type Logger } from '../core/error-handling';
import { CircuitBreaker } from '../core/circuit-breaker';

const logger: Logger = new ConsoleLogger('audit-cache');
const KEY_PREFIX = 'nlp-audit:';

const auditRedisCircuitBreaker = new CircuitBreaker('audit-redis', {
  failureThreshold: 3,
  cooldownPeriodMs: 30_000,
  halfOpenMaxAttempts: 1,
});

let client: Redis | null = null;
let clientUrl: string | undefined;

function dropClient(): void {
  if (client) client.disconnect();
  client = null;
  clientUrl = undefined;
}

function getClient(): Redis | null {
  const url = process.env.REDIS_URL;
  if (!url) return null;
  if (client && clientUrl === url) return client;

  dropClient();
  clientUrl = url;
  client = new Redis(url, {
    maxRetriesPerRequest: 1,
    retryStrategy: () => null, // no ioredis-internal retry loop — the circuit breaker owns retry/recovery timing
    connectTimeout: 1000,
  });
  // ioredis emits 'error' as a plain EventEmitter event — leaving it
  // unhandled crashes the process on any connection error. Since every
  // caller in this module already treats a cache miss/failure as
  // acceptable, just log and move on.
  client.on('error', (error) => {
    logger.warn('Redis client error (fail-open)', { error: error.message });
  });

  return client;
}

/** Test-only: drop the cached client so the next call re-reads REDIS_URL. */
export function resetCacheClientForTests(): void {
  dropClient();
}

/** Test-only: reset the shared circuit breaker between test cases. */
export function resetAuditCacheCircuitBreakerForTests(): void {
  auditRedisCircuitBreaker.reset();
}

/** Stable cache key: path + query params, independent of param insertion order. */
export function buildCacheKey(path: string, params: Record<string, unknown>): string {
  const sortedEntries = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .sort(([a], [b]) => a.localeCompare(b));
  return `${KEY_PREFIX}${path}:${JSON.stringify(sortedEntries)}`;
}

export async function getCachedResponse<T = unknown>(key: string): Promise<T | null> {
  try {
    return await auditRedisCircuitBreaker.execute(async () => {
      const redis = getClient();
      if (!redis) return null;
      const raw = await redis.get(key);
      return raw !== null ? (JSON.parse(raw) as T) : null;
    });
  } catch (error) {
    dropClient();
    logger.warn('Cache read failed (fail-open)', { key, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

export async function setCachedResponse(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  try {
    await auditRedisCircuitBreaker.execute(async () => {
      const redis = getClient();
      if (!redis) return;
      await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
    });
  } catch (error) {
    dropClient();
    logger.warn('Cache write failed (fail-open)', { key, error: error instanceof Error ? error.message : String(error) });
  }
}
