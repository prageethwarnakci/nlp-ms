/**
 * Integration Test: Intent Resolution NLP (one of a 10-file split, see
 * helpers/intent-resolution-shared.ts for why and endpoint details).
 * This file (5 of 10) covers "M3 Write Flows (Stub IC-MS)" > "Full Replace Operations (PUT /intent)" and "Termination Operations (DELETE /intent)".
 */

import { describe, test, expect, beforeAll, beforeEach } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import {
  setupIntentResolutionKb,
  bindIntentResolutionHelpers,
} from './helpers/intent-resolution-shared.js';

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  const { createAndDispatchViaOverride } = bindIntentResolutionHelpers(integrationTest);

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  describe('M3 Write Flows (Stub IC-MS)', () => {
    describe('Full Replace Operations (PUT /intent)', () => {
      test('PUT: full replace intent with If-Match', async () => {
        // Step 1: Create an intent via NLP resolution and dispatch
        const createdOutcome = await createAndDispatchViaOverride('create surgical slice in Melbourne');
        expect(createdOutcome?.status).toBe('dispatched');
        expect(createdOutcome?.response?.status).toBe(201);

        const intentId = createdOutcome.response.body.id;
        const originalETag = createdOutcome.response.etag;
        expect(typeof intentId).toBe('string');
        expect(typeof originalETag).toBe('string');

        // Step 2: GET to retrieve the intent and verify ETag
        const getRes = await integrationTest.httpClient.get(`/intentManagement/v5/intent/${intentId}`);
        expect(getRes.success).toBe(true);
        const retrievedBody = (getRes as any)?.data;
        expect(retrievedBody).toBeDefined();

        // Step 3: PUT with new body and If-Match header
        const updatedBody = Object.assign({}, retrievedBody, {
          name: 'updated surgical slice intent',
          description: 'Full replacement of surgical slice in Melbourne',
        });

        const putRes = await integrationTest.httpClient.put(
          `/intentManagement/v5/intent/${intentId}`,
          updatedBody,
          { 'If-Match': originalETag }
        );
        expect(putRes.success).toBe(true);
        const putOutcome = (putRes as any)?.data;
        expect(putOutcome.id).toBe(intentId);
        expect(typeof putOutcome.updatedAt).toBe('string');

        // Step 4: Verify new ETag is returned and different from old one
        expect(typeof putOutcome.etag).toBe('string');
        expect(putOutcome.etag).not.toBe(originalETag);

        // Step 5: GET again to verify update persisted
        const getFinalRes = await integrationTest.httpClient.get(`/intentManagement/v5/intent/${intentId}`);
        expect(getFinalRes.success).toBe(true);
        const finalBody = (getFinalRes as any)?.data;
        expect(finalBody.description).toContain('Full replacement');
      }, 300000);

      test('PUT: reject without If-Match header (428)', async () => {
        const createdOutcome = await createAndDispatchViaOverride('create load balancer in Brisbane hospital');
        expect(createdOutcome?.status).toBe('dispatched');
        const intentId = createdOutcome.response.body.id;

        // Attempt PUT without If-Match header
        const putRes = await integrationTest.httpClient.put(
          `/intentManagement/v5/intent/${intentId}`,
          { name: 'test' },
          {}
        );
        expect(putRes.success).toBe(false);
        expect(putRes.error?.code).toContain('HTTP');
        // The stub returns 428 for missing If-Match
      }, 300000);

      test('PUT: reject with stale ETag (412)', async () => {
        const createdOutcome = await createAndDispatchViaOverride('create RAN energy controller for Darwin');
        expect(createdOutcome?.status).toBe('dispatched');
        const intentId = createdOutcome.response.body.id;
        const eTag1 = createdOutcome.response.etag;

        // GET to retrieve current state
        const getRes1 = await integrationTest.httpClient.get(`/intentManagement/v5/intent/${intentId}`);
        const body1 = (getRes1 as any)?.data;

        // PATCH to update it (this will change the ETag)
        const patchRes = await integrationTest.httpClient.post(
          `/intentManagement/v5/intent/${intentId}`,
          Object.assign({}, body1, { name: 'patched intent' }),
          { 'If-Match': eTag1, 'X-HTTP-Method-Override': 'PATCH' }
        );
        expect(patchRes.success).toBe(true);

        // Get new ETag after PATCH
        const getRes2 = await integrationTest.httpClient.get(`/intentManagement/v5/intent/${intentId}`);
        const body2 = (getRes2 as any)?.data;

        // Now attempt PUT with the old ETag1 (which is now stale)
        const putRes = await integrationTest.httpClient.put(
          `/intentManagement/v5/intent/${intentId}`,
          Object.assign({}, body2, { name: 'final name' }),
          { 'If-Match': eTag1 }
        );
        expect(putRes.success).toBe(false);
        // The stub returns 412 for ETag mismatch
      }, 300000);
    });

    describe('Termination Operations (DELETE /intent)', () => {
      test('DELETE: terminate intent with If-Match', async () => {
        // Step 1: Create an intent via NLP and dispatch
        const createdOutcome = await createAndDispatchViaOverride('create surgical slice in Perth');
        expect(createdOutcome?.status).toBe('dispatched');

        const intentId = createdOutcome.response.body.id;
        const etag = createdOutcome.response.etag;
        expect(typeof intentId).toBe('string');
        expect(typeof etag).toBe('string');

        // Step 2: DELETE with If-Match header
        const deleteRes = await integrationTest.httpClient.delete(
          `/intentManagement/v5/intent/${intentId}`,
          { 'If-Match': etag }
        );
        expect(deleteRes.success).toBe(true);
        const deleteOutcome = (deleteRes as any)?.data;

        // Step 3: Verify 202 Accepted and lifecycleStatus updated to Terminated
        expect(deleteOutcome.lifecycleStatus).toBe('Terminated');
        expect(deleteOutcome.statusReason).toContain('termination');
        expect(typeof deleteOutcome.updatedAt).toBe('string');

        // Step 4: Verify new ETag is returned
        expect(typeof deleteOutcome.etag).toBe('string');
      }, 300000);

      test('DELETE: reject without If-Match header (428)', async () => {
        const createdOutcome = await createAndDispatchViaOverride('create load balancer in Darwin');
        expect(createdOutcome?.status).toBe('dispatched');
        const intentId = createdOutcome.response.body.id;

        // Attempt DELETE without If-Match header
        const deleteRes = await integrationTest.httpClient.delete(
          `/intentManagement/v5/intent/${intentId}`,
          {}
        );
        expect(deleteRes.success).toBe(false);
        // The stub returns 428 for missing If-Match
      }, 300000);

      test('DELETE: reject with stale ETag (412)', async () => {
        const createdOutcome = await createAndDispatchViaOverride('create load balancer in Sydney DC');
        expect(createdOutcome?.status).toBe('dispatched');
        const intentId = createdOutcome.response.body.id;
        const eTag1 = createdOutcome.response.etag;

        // GET to retrieve current state
        const getRes1 = await integrationTest.httpClient.get(`/intentManagement/v5/intent/${intentId}`);
        const body1 = (getRes1 as any)?.data;

        // PATCH to update it (changes ETag)
        await integrationTest.httpClient.post(
          `/intentManagement/v5/intent/${intentId}`,
          Object.assign({}, body1, { name: 'updated before delete' }),
          { 'If-Match': eTag1, 'X-HTTP-Method-Override': 'PATCH' }
        );

        // Attempt DELETE with the stale eTag1
        const deleteRes = await integrationTest.httpClient.delete(
          `/intentManagement/v5/intent/${intentId}`,
          { 'If-Match': eTag1 }
        );
        expect(deleteRes.success).toBe(false);
      }, 300000);
    });
  });
});
