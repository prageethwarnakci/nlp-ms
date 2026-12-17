/**
 * Unit tests for the audit trail REST schemas (PRD #40).
 * GET /api/v1/nlp/audit/resolutions, /resolutions/:requestId, /dispatches.
 *
 * Schema-level validation only, matching this repo's existing pattern
 * (tests/unit/interfaces/knowledge-rest-api.test.ts) — the DB-backed query
 * correctness is covered separately in tests/unit/db/audit-query-service.test.ts;
 * full HTTP round-trip is an integration-test concern (needs a live server + DB).
 */

import { describe, it, expect } from 'vitest';
import {
  AuditResolutionsQuerySchema,
  AuditDispatchesQuerySchema,
  AuditRequestIdParamsSchema,
  AuditResolutionsResponseSchema,
  AuditDispatchesResponseSchema,
  AuditResolutionWithDispatchesResponseSchema,
} from '../../../src/interfaces/schemas';

describe('Audit Trail REST Schemas (PRD #40)', () => {
  describe('AuditResolutionsQuerySchema', () => {
    it('accepts an empty query (all filters optional)', () => {
      expect(AuditResolutionsQuerySchema.safeParse({}).success).toBe(true);
    });

    it('accepts every documented filter', () => {
      const result = AuditResolutionsQuerySchema.safeParse({
        sessionId: 'sess-1', specId: 'ispec-lb-001', domainKey: 'load-balancing',
        operationName: 'createIntent', resolved: 'true', from: '2026-01-01', to: '2026-01-02',
        limit: '10', offset: '5',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.resolved).toBe(true); // coerced from string
        expect(result.data.limit).toBe(10); // coerced from string
      }
    });

    it('rejects a limit above the 100 max', () => {
      const result = AuditResolutionsQuerySchema.safeParse({ limit: '500' });
      expect(result.success).toBe(false);
    });

    it('rejects a negative offset', () => {
      const result = AuditResolutionsQuerySchema.safeParse({ offset: '-1' });
      expect(result.success).toBe(false);
    });
  });

  describe('AuditDispatchesQuerySchema', () => {
    it('accepts an empty query', () => {
      expect(AuditDispatchesQuerySchema.safeParse({}).success).toBe(true);
    });

    it('accepts every documented filter', () => {
      const result = AuditDispatchesQuerySchema.safeParse({
        resolutionRequestId: 'req-1', downstreamId: 'int-1234', targetService: 'ic-ms', outcome: 'dispatched',
      });
      expect(result.success).toBe(true);
    });

    it('rejects an invalid targetService value', () => {
      const result = AuditDispatchesQuerySchema.safeParse({ targetService: 'not-a-service' });
      expect(result.success).toBe(false);
    });
  });

  describe('AuditRequestIdParamsSchema', () => {
    it('requires requestId', () => {
      expect(AuditRequestIdParamsSchema.safeParse({}).success).toBe(false);
      expect(AuditRequestIdParamsSchema.safeParse({ requestId: 'req-1' }).success).toBe(true);
    });
  });

  describe('Response schemas', () => {
    it('validates a resolutions list response', () => {
      const response = {
        success: true,
        data: { resolutions: [{ request_id: 'r1', resolved: true }], total: 1 },
        meta: { timestamp: new Date().toISOString(), requestId: 'req-1', version: '1.0.0' },
      };
      expect(AuditResolutionsResponseSchema.safeParse(response).success).toBe(true);
    });

    it('validates a dispatches list response', () => {
      const response = {
        success: true,
        data: { dispatches: [{ request_id: 'd1', outcome: 'dispatched' }], total: 1 },
      };
      expect(AuditDispatchesResponseSchema.safeParse(response).success).toBe(true);
    });

    it('validates a resolution-with-dispatches response, including zero dispatches', () => {
      const response = {
        success: true,
        data: { resolution: { request_id: 'r1' }, dispatches: [] },
      };
      expect(AuditResolutionWithDispatchesResponseSchema.safeParse(response).success).toBe(true);
    });

    it('rejects a response missing the required total field', () => {
      const response = { success: true, data: { resolutions: [] } };
      expect(AuditResolutionsResponseSchema.safeParse(response).success).toBe(false);
    });
  });
});
