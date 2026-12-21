/**
 * Unit tests for the audit query service (PRD #40, Task 3).
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PostgreSqlContainer, StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Pool } from 'pg';
import { createHash } from 'crypto';
import * as path from 'path';
import { createPostgresPool } from '../../../src/db/client';
import { runMigrations } from '../../../src/db/migrate';
import { writeResolution, writeDispatch } from '../../../src/db/audit-repository';
import { queryResolutions, queryDispatches, getResolutionWithDispatches } from '../../../src/db/audit-query-service';
import type { ResolutionAuditData, DispatchAuditData } from '../../../src/db/audit-types';

const MIGRATIONS_DIR = path.join(__dirname, '../../../migrations');

function resolution(overrides: Partial<ResolutionAuditData>): ResolutionAuditData {
  return {
    id: crypto.randomUUID(),
    request_id: crypto.randomUUID(),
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
    ...overrides,
  };
}

function dispatch(overrides: Partial<DispatchAuditData>): DispatchAuditData {
  return {
    id: crypto.randomUUID(),
    request_id: crypto.randomUUID(),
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
    ...overrides,
  };
}

describe('audit-query-service', () => {
  let container: StartedPostgreSqlContainer;
  let pool: Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    pool = createPostgresPool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      database: container.getDatabase(),
      user: container.getUsername(),
      password: container.getPassword(),
    });
    await runMigrations(pool, MIGRATIONS_DIR);
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE resolutions, dispatches');
  });

  describe('queryResolutions', () => {
    it('returns all resolutions with total count when no filters given', async () => {
      await writeResolution(pool, resolution({ request_id: 'r1' }));
      await writeResolution(pool, resolution({ request_id: 'r2' }));

      const page = await queryResolutions(pool, {});
      expect(page.total).toBe(2);
      expect(page.rows).toHaveLength(2);
    });

    it('filters by sessionId', async () => {
      await writeResolution(pool, resolution({ request_id: 'r1', session_id: 'sess-a' }));
      await writeResolution(pool, resolution({ request_id: 'r2', session_id: 'sess-b' }));

      const page = await queryResolutions(pool, { sessionId: 'sess-a' });
      expect(page.total).toBe(1);
      expect(page.rows[0].request_id).toBe('r1');
    });

    it('filters by specId, domainKey, operationName, and resolved together', async () => {
      await writeResolution(pool, resolution({
        request_id: 'r1', spec_id: 'ispec-lb-001', domain_key: 'load-balancing', operation_name: 'createIntent', resolved: true,
      }));
      await writeResolution(pool, resolution({
        request_id: 'r2', spec_id: 'ispec-lb-001', domain_key: 'load-balancing', operation_name: 'createIntent', resolved: false,
      }));

      const page = await queryResolutions(pool, {
        specId: 'ispec-lb-001', domainKey: 'load-balancing', operationName: 'createIntent', resolved: true,
      });
      expect(page.total).toBe(1);
      expect(page.rows[0].request_id).toBe('r1');
    });

    it('paginates with limit/offset, ordered newest first', async () => {
      for (let n = 0; n < 5; n++) {
        await writeResolution(pool, resolution({ request_id: `r${n}` }));
        await new Promise((r) => setTimeout(r, 2)); // ensure distinct created_at ordering
      }

      const page1 = await queryResolutions(pool, { limit: 2, offset: 0 });
      const page2 = await queryResolutions(pool, { limit: 2, offset: 2 });
      expect(page1.total).toBe(5);
      expect(page1.rows).toHaveLength(2);
      expect(page2.rows).toHaveLength(2);
      expect(page1.rows[0].request_id).not.toBe(page2.rows[0].request_id);
    });

    it('clamps limit to the maximum of 100', async () => {
      await writeResolution(pool, resolution({ request_id: 'r1' }));
      const page = await queryResolutions(pool, { limit: 5000 });
      expect(page.rows.length).toBeLessThanOrEqual(100);
    });

    it('returns an empty page (not an error) when nothing matches', async () => {
      const page = await queryResolutions(pool, { sessionId: 'does-not-exist' });
      expect(page.total).toBe(0);
      expect(page.rows).toEqual([]);
    });
  });

  describe('queryDispatches', () => {
    it('filters by resolutionRequestId, downstreamId, targetService, and outcome', async () => {
      await writeDispatch(pool, dispatch({
        request_id: 'd1', resolution_request_id: 'r1', downstream_id: 'int-1', target_service: 'ic-ms', outcome: 'dispatched',
      }));
      await writeDispatch(pool, dispatch({
        request_id: 'd2', resolution_request_id: 'r2', downstream_id: 'int-2', target_service: 'id-ms', outcome: 'rejected',
      }));

      const page = await queryDispatches(pool, { resolutionRequestId: 'r1', downstreamId: 'int-1', targetService: 'ic-ms', outcome: 'dispatched' });
      expect(page.total).toBe(1);
      expect(page.rows[0].request_id).toBe('d1');
    });

    // Issue #237 Phase 1: the query reads SELECT *, so the override audit columns reach the caller with no schema edit.
    it('returns the override audit fields of a row, and NULL for the fields a legacy row never had', async () => {
      await writeDispatch(pool, dispatch({
        request_id: 'd-override',
        resolution_request_id: 'r-override',
        operation: 'deleteIntent',
        outcome: 'needs_confirmation',
        override_accepted: true,
        posted_dispatch_ready: false,
        target_id: 'victim-123',
        request_path: '/intentManagement/v5/intent/victim-123',
        operation_class_mismatch: { supplied: 'read', catalogue: 'destructive' },
      }));
      await writeDispatch(pool, dispatch({ request_id: 'd-plain', resolution_request_id: 'r-plain', operation: 'createIntent', outcome: 'dispatched', override_accepted: false }));
      await pool.query(`INSERT INTO dispatches (id, request_id, resolution_request_id) VALUES (gen_random_uuid(), 'd-legacy', 'r-legacy')`);

      const overridden = await queryDispatches(pool, { resolutionRequestId: 'r-override' });
      expect(overridden.rows).toHaveLength(1);
      expect(overridden.rows[0]).toMatchObject({
        override_accepted: true,
        posted_dispatch_ready: false,
        operation: 'deleteIntent',
        target_id: 'victim-123',
        request_path: '/intentManagement/v5/intent/victim-123',
        outcome: 'needs_confirmation',
        operation_class_mismatch: { supplied: 'read', catalogue: 'destructive' },
      });

      const plain = await queryDispatches(pool, { resolutionRequestId: 'r-plain' });
      expect(plain.rows[0]).toMatchObject({ override_accepted: false, operation_class_mismatch: null });

      const legacy = await queryDispatches(pool, { resolutionRequestId: 'r-legacy' });
      expect(legacy.rows[0]).toMatchObject({
        override_accepted: null,
        posted_dispatch_ready: null,
        target_id: null,
        request_path: null,
        operation_class_mismatch: null,
      });
    });
  });

  describe('getResolutionWithDispatches', () => {
    it('returns the resolution joined with its correlated dispatches, ordered oldest first', async () => {
      await writeResolution(pool, resolution({ request_id: 'r1' }));
      await writeDispatch(pool, dispatch({ request_id: 'd1', resolution_request_id: 'r1', outcome: 'needs_confirmation' }));
      await new Promise((r) => setTimeout(r, 2));
      await writeDispatch(pool, dispatch({ request_id: 'd2', resolution_request_id: 'r1', outcome: 'dispatched' }));

      const result = await getResolutionWithDispatches(pool, 'r1');
      expect(result).not.toBeNull();
      expect(result!.resolution.request_id).toBe('r1');
      expect(result!.dispatches).toHaveLength(2);
      expect(result!.dispatches[0].request_id).toBe('d1');
      expect(result!.dispatches[1].request_id).toBe('d2');
    });

    it('returns the override audit fields on each correlated dispatch', async () => {
      await writeResolution(pool, resolution({ request_id: 'r-fields' }));
      await writeDispatch(pool, dispatch({
        request_id: 'd-fields', resolution_request_id: 'r-fields', operation: 'deleteIntent', outcome: 'needs_confirmation',
        override_accepted: true, posted_dispatch_ready: false, target_id: 'victim-123', request_path: '/intentManagement/v5/intent/victim-123',
      }));

      const result = await getResolutionWithDispatches(pool, 'r-fields');
      expect(result!.dispatches).toHaveLength(1);
      expect(result!.dispatches[0]).toMatchObject({
        override_accepted: true, posted_dispatch_ready: false, target_id: 'victim-123', request_path: '/intentManagement/v5/intent/victim-123',
      });
    });

    it('returns a resolution with an empty dispatches array when never dispatched', async () => {
      await writeResolution(pool, resolution({ request_id: 'r-never-dispatched' }));
      const result = await getResolutionWithDispatches(pool, 'r-never-dispatched');
      expect(result!.dispatches).toEqual([]);
    });

    it('returns null for an unknown requestId', async () => {
      const result = await getResolutionWithDispatches(pool, 'does-not-exist');
      expect(result).toBeNull();
    });
  });

  // Issue #554: a JSON column over 64 KiB is stored as a marker. Both queries read SELECT * and read inside no JSON column, so they
  // return the marker as stored, a filter still finds the row, and every other field is as written. Nothing in the service changed.
  describe('a JSON column over the size bound (#554)', () => {
    const body = { id: 'int-554', filler: 'x'.repeat(100_000) };
    const text = JSON.stringify(body);
    const marker = { _truncated: true, original_bytes: Buffer.byteLength(text, 'utf8'), sha256: createHash('sha256').update(text, 'utf8').digest('hex') };
    const written = { request_id: 'd-554', resolution_request_id: 'r-554', downstream_id: 'int-554', http_status: 200, outcome: 'dispatched' };

    it('queryDispatches returns the marker as stored, found by the same filters as before', async () => {
      await writeDispatch(pool, dispatch({ ...written, downstream_response: body }));

      const page = await queryDispatches(pool, { resolutionRequestId: 'r-554', downstreamId: 'int-554', outcome: 'dispatched' });

      expect(page.total).toBe(1);
      expect(page.rows[0]).toMatchObject({ ...written, downstream_response: marker });
    });

    it('getResolutionWithDispatches returns the marker on the correlated dispatch', async () => {
      await writeResolution(pool, resolution({ request_id: 'r-554' }));
      await writeDispatch(pool, dispatch({ ...written, downstream_response: body }));

      const result = await getResolutionWithDispatches(pool, 'r-554');

      expect(result!.dispatches).toHaveLength(1);
      expect(result!.dispatches[0]).toMatchObject({ ...written, downstream_response: marker });
    });
  });
});
