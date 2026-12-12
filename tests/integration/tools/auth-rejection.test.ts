/**
 * Integration Test: Bearer Token Auth Rejection
 *
 * Legacy token acceptance is already covered by all other integration tests
 * (IntegrationTest base class auto-injects NLP_MS_AUTH_TOKEN).
 */

import { describe, test, expect } from 'vitest';
import { HttpRestApiClient } from '../helpers/http-client.js';

describe.concurrent('Authentication Rejection', () => {
  const unauthenticatedClient = new HttpRestApiClient();
  const badTokenClient = new HttpRestApiClient({
    headers: { Authorization: 'Bearer wrong-token-value' },
  });

  describe('Rejection', () => {
    test('should reject request without Authorization header', async () => {
      const response = await unauthenticatedClient.post(
        '/api/v1/nlp/resolutions',
        { interaction_id: `auth_no_token_${Date.now()}` }
      );

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: expect.stringContaining('Authentication required'),
        },
      });
    });

    test('should reject request with invalid token', async () => {
      const response = await badTokenClient.post('/api/v1/nlp/resolutions', {
        interaction_id: `auth_bad_token_${Date.now()}`,
      });

      expect(response).toMatchObject({
        success: false,
        error: {
          code: 'UNAUTHORIZED',
          message: expect.stringContaining('Invalid authentication token'),
        },
      });
    });

    // PRD #40: audit trail endpoints go through the same central auth check
    // as every other route (checked in mcp.ts before routing reaches
    // rest-api.ts) — no per-route auth wiring, so one representative check
    // here is sufficient rather than duplicating this across every audit
    // endpoint in audit-trail-e2e.test.ts.
    test('should reject audit trail request without Authorization header', async () => {
      const response = await unauthenticatedClient.get('/api/v1/nlp/audit/resolutions');

      expect(response).toMatchObject({
        success: false,
        error: { code: 'UNAUTHORIZED' },
      });
    });
  });

  describe('Public Endpoints', () => {
    test('should allow unauthenticated access to healthz', async () => {
      const response = await unauthenticatedClient.get('/healthz');

      expect(response).toMatchObject({
        success: true,
        data: { status: 'ok' },
      });
    });
  });
});
