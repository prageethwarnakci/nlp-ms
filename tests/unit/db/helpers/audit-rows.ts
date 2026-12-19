/**
 * Shared pieces for the unit tests of the audit write path: a minimal audit row of each kind, a statement that never answers,
 * and the audit-postgres breaker's counts relative to the start of a test.
 */
import { EventEmitter } from 'node:events';
import { getAuditCircuitBreakerStatsForTests } from '../../../../src/db/audit-repository';
import type { DispatchAuditData, ResolutionAuditData } from '../../../../src/db/audit-types';

/** A resolution row with every optional column null. */
export function resolutionData(requestId: string): ResolutionAuditData {
  return {
    id: crypto.randomUUID(),
    request_id: requestId,
    session_id: null,
    human_expression: 'test',
    resolved: true,
    confidence: 1,
    entity_confidence: null,
    domain_key: null,
    spec_id: null,
    spec_key: null,
    location_id: null,
    constraints: null,
    targets: null,
    operation_service: null,
    operation_name: null,
    operation_class: null,
    resolution_path: null,
    dispatch_ready: null,
    request_body: null,
    warnings: null,
    errors: null,
    caller_id: null,
  };
}

/** A dispatch row with every optional column null. */
export function dispatchData(requestId: string): DispatchAuditData {
  return {
    id: crypto.randomUUID(),
    request_id: requestId,
    resolution_request_id: null,
    target_service: null,
    operation: null,
    http_status: null,
    outcome: null,
    downstream_id: null,
    downstream_response: null,
    error_detail: null,
    override_accepted: null,
    posted_dispatch_ready: null,
    target_id: null,
    request_path: null,
    operation_class_mismatch: null,
    caller_id: null,
  };
}

/**
 * A pool client as the audit insert uses it: `query` and `release` are the given mocks, and it is an EventEmitter, as pg's
 * Client is, so an 'error' event with no listener throws, as it does in production.
 */
export function fakeClient<Query, Release>(query: Query, release: Release): EventEmitter & { query: Query; release: Release } {
  return Object.assign(new EventEmitter(), { query, release });
}

/** A statement the server never answers. */
export const stalled = (): Promise<never> => new Promise<never>(() => undefined);

/**
 * The breaker's state and counts. Its reset() clears its state and consecutive failures but not its lifetime totals, so the
 * totals are reported relative to the last `rebase()`, which a test calls right after it resets the breaker.
 */
export function breakerCounts(): { rebase: () => void; stats: () => { state: string; consecutiveFailures: number; totalFailures: number; totalSuccesses: number } } {
  let baseline = getAuditCircuitBreakerStatsForTests();
  return {
    rebase: () => {
      baseline = getAuditCircuitBreakerStatsForTests();
    },
    stats: () => {
      const current = getAuditCircuitBreakerStatsForTests();
      return {
        state: current.state,
        consecutiveFailures: current.consecutiveFailures,
        totalFailures: current.totalFailures - baseline.totalFailures,
        totalSuccesses: current.totalSuccesses - baseline.totalSuccesses,
      };
    },
  };
}
