/**
 * Integration Test: Intent Resolution NLP (one of a 10-file split, see
 * helpers/intent-resolution-shared.ts for why and endpoint details).
 * This file (10 of 10) covers "M3 Write Flows (Stub IC-MS)" > "ID-MS Spec Operations (Stub ID-MS)", second half (DELETE draft + DELETE spec).
 */

import { describe, test, expect, beforeAll, beforeEach } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { setupIntentResolutionKb } from './helpers/intent-resolution-shared.js';

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  describe('M3 Write Flows (Stub IC-MS)', () => {
    describe('ID-MS Spec Operations (Stub ID-MS)', () => {
      test('DELETE: delete unused draft spec with If-Match', async () => {
        // Step 1: Create a spec directly via proxy
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'surgical-slice-spec', description: 'Test spec for DELETE test' },
        );
        expect((createRes as any)?.success).toBe(true);
        const draftId = (createRes as any)?.data?.id;
        const etag = (createRes as any)?.headers?.etag || (createRes as any)?.data?.etag;
        expect(typeof draftId).toBe('string');

        // Step 2: GET draft to verify ETag
        const getRes = await integrationTest.httpClient.get(`/intentManagement/v5/intentSpecification/draft/${draftId}`);
        expect(getRes.success).toBe(true);

        // Step 3: DELETE with If-Match
        const deleteRes = await integrationTest.httpClient.delete(
          `/intentManagement/v5/intentSpecification/draft/${draftId}`,
          { 'If-Match': etag }
        );
        expect(deleteRes.success).toBe(true);
        // 204 No Content — should have no body

        // Step 4: Attempt GET after delete — should 404
        const getFinalRes = await integrationTest.httpClient.get(`/intentManagement/v5/intentSpecification/draft/${draftId}`);
        expect(getFinalRes.success).toBe(false);
      }, 300000);

      test('DELETE draft: reject without If-Match (428)', async () => {
        // Create a spec directly via proxy
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'lb-spec', description: 'Test spec for DELETE 428 test' },
        );
        expect((createRes as any)?.success).toBe(true);
        const draftId = (createRes as any)?.data?.id;

        // Attempt DELETE without If-Match header
        const deleteRes = await integrationTest.httpClient.delete(
          `/intentManagement/v5/intentSpecification/draft/${draftId}`,
          {}
        );
        expect(deleteRes.success).toBe(false);
      }, 300000);

      test('DELETE draft: reject with stale ETag (412)', async () => {
        // Create a spec directly via proxy
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'ran-spec', description: 'Test spec for DELETE 412 test' },
        );
        expect((createRes as any)?.success).toBe(true);
        const draftId = (createRes as any)?.data?.id;
        const eTag1 = (createRes as any)?.headers?.etag || (createRes as any)?.data?.etag;

        // GET to retrieve draft
        const getRes1 = await integrationTest.httpClient.get(`/intentManagement/v5/intentSpecification/draft/${draftId}`);
        const draft1 = (getRes1 as any)?.data;

        // PATCH to update (changes ETag)
        await integrationTest.httpClient.post(
          `/intentManagement/v5/intentSpecification/draft/${draftId}`,
          Object.assign({}, draft1, { version: '1.5' }),
          { 'If-Match': eTag1, 'X-HTTP-Method-Override': 'PATCH' }
        );

        // Attempt DELETE with stale eTag1
        const deleteRes = await integrationTest.httpClient.delete(
          `/intentManagement/v5/intentSpecification/draft/${draftId}`,
          { 'If-Match': eTag1 }
        );
        expect(deleteRes.success).toBe(false);
      }, 300000);

      test('DELETE: retire active spec with If-Match', async () => {
        // Step 1: Create a spec directly via proxy
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'surgical-slice-spec', description: 'Test spec for retirement', lifecycleStatus: 'ACTIVE' },
        );
        expect((createRes as any)?.success).toBe(true);
        const specId = (createRes as any)?.data?.id;
        expect(typeof specId).toBe('string');

        // Step 2: GET spec by id to get official version ETag
        const getRes = await integrationTest.httpClient.get(`/intentManagement/v5/intentSpecification/${specId}`);
        expect(getRes.success).toBe(true);
        const specETag = (getRes as any)?.headers?.etag;
        expect(typeof specETag).toBe('string');

        // Step 3: DELETE spec (retire) with If-Match
        const deleteRes = await integrationTest.httpClient.delete(
          `/intentManagement/v5/intentSpecification/${specId}`,
          { 'If-Match': specETag }
        );
        // 204 No Content for successful retirement
        expect(deleteRes.success).toBe(true);

        // Step 4: Attempt to retire again — expect 404 or 409 (already retired)
        const deleteAgainRes = await integrationTest.httpClient.delete(
          `/intentManagement/v5/intentSpecification/${specId}`,
          { 'If-Match': specETag }
        );
        // Should either be 404 (not found) or 409 (conflict/already retired)
        // The test just verifies it fails
        expect(deleteAgainRes.success).toBe(false);
      }, 300000);

      test('DELETE spec: reject without If-Match (428)', async () => {
        // Create a spec directly via proxy
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'lb-spec', description: 'Test spec for DELETE spec 428 test' },
        );
        expect((createRes as any)?.success).toBe(true);
        const specId = (createRes as any)?.data?.id;

        // Attempt DELETE without If-Match header
        const deleteRes = await integrationTest.httpClient.delete(
          `/intentManagement/v5/intentSpecification/${specId}`,
          {}
        );
        expect(deleteRes.success).toBe(false);
      }, 300000);

      test('DELETE spec: reject with stale ETag (412)', async () => {
        // Create a spec directly via proxy
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'ran-spec', description: 'Test spec for DELETE spec 412 test' },
        );
        expect((createRes as any)?.success).toBe(true);
        const specId = (createRes as any)?.data?.id;

        // GET spec to verify it exists
        const getRes = await integrationTest.httpClient.get(`/intentManagement/v5/intentSpecification/${specId}`);
        expect(getRes.success).toBe(true);

        // Attempt DELETE with a stale ETag (simulating concurrent update scenario)
        const deleteRes = await integrationTest.httpClient.delete(
          `/intentManagement/v5/intentSpecification/${specId}`,
          { 'If-Match': 'stale-etag-123' }
        );
        expect(deleteRes.success).toBe(false);
      }, 300000);
    });
  });
});
