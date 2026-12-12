/**
 * Integration Test: Intent Resolution NLP (one of a 10-file split, see
 * helpers/intent-resolution-shared.ts for why and endpoint details).
 * This file (9 of 10) covers "M3 Write Flows (Stub IC-MS)" > "ID-MS Spec Operations (Stub ID-MS)", first half (authorSpecDraft + Full Replace Draft PUT).
 */

import { describe, test, expect, beforeAll, beforeEach } from 'vitest';
import { IntegrationTest } from '../helpers/test-base.js';
import { NLP_URL, DISPATCH_URL, setupIntentResolutionKb } from './helpers/intent-resolution-shared.js';

describe('IntentResolution Integration', () => {
  const integrationTest = new IntegrationTest();

  beforeAll(async () => {
    await setupIntentResolutionKb(integrationTest);
  }, 300000);

  describe('M3 Write Flows (Stub IC-MS)', () => {
    describe('ID-MS Spec Operations (Stub ID-MS)', () => {
      test('authorSpecDraft: create spec directly, then PATCH via proxy', async () => {
        // Create a spec directly via the proxy POST endpoint (no NLP dispatch needed)
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'surgical-slice-spec', description: 'Test spec for authorSpecDraft', submit: false },
        );
        expect((createRes as any)?.success).toBe(true);
        const createdSpec = (createRes as any)?.data;
        const draftId = createdSpec?.id;
        const originalETag = (createRes as any)?.headers?.etag || createdSpec?.etag;
        expect(typeof draftId).toBe('string');

        // PATCH to update the draft via proxy (X-HTTP-Method-Override for PATCH)
        const patchRes = await integrationTest.httpClient.post(
          `/intentManagement/v5/intentSpecification/draft/${draftId}`,
          { name: 'surgical-slice-spec', description: 'Updated constraints', version: '1.1' },
          { 'If-Match': originalETag, 'X-HTTP-Method-Override': 'PATCH' },
        );
        expect((patchRes as any)?.success).toBe(true);
        const patchOutcome = (patchRes as any)?.data;
        expect(patchOutcome?.id).toBe(draftId);
      }, 300000);

      // spec-draft-activation PRD (2026-07-10): the NLP resolve -> dispatch
      // path for authorSpecDraft, distinct from the direct-proxy PATCH test
      // above. Exercises the real end-to-end flow: classify -> activation
      // body -> confirmation token -> PATCH with application/merge-patch+json
      // against the stub, which now recognizes lifecycleStatus (not submit).
      test('authorSpecDraft via NLP: resolve activation intent, dispatch, verify stub transitioned to active', async () => {
        // Step 1: Create a draft spec directly via proxy (no NLP needed for creation here)
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'activation-test-spec', description: 'Draft for NLP activation test', submit: false },
        );
        expect((createRes as any)?.success).toBe(true);
        const draftId = (createRes as any)?.data?.id;
        expect(typeof draftId).toBe('string');

        // Step 2: Resolve the NLP activation intent
        const resolveRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: `submit the intent specification draft ${draftId}`,
        });
        const resolved = (resolveRes as any)?.data?.result;

        expect(resolved).toMatchObject({
          resolved: true,
          operation: { operation: 'authorSpecDraft', service: 'id-ms', reason: 'defined' },
          requestBody: { lifecycleStatus: 'ACTIVE' },
          dispatch: { ready: true },
        });
        expect(typeof resolved.dispatch.confirmationToken).toBe('string');

        // Step 3: Dispatch
        const dispatchRes = await integrationTest.httpClient.post(DISPATCH_URL, {
          resolveResult: resolved,
          confirmationToken: resolved.dispatch.confirmationToken,
        });
        const outcome = (dispatchRes as any)?.data?.result;

        expect(outcome).toMatchObject({ status: 'dispatched', operation: 'authorSpecDraft' });
        expect(outcome.response?.status).toBe(200);
        expect(outcome.response?.body?.id).toBe(draftId);
        expect(outcome.response?.body?.state).toBe('active');

        // Step 4: GET to confirm the state actually persisted server-side (stub), not just echoed in the PATCH response
        const getRes = await integrationTest.httpClient.get(`/intentManagement/v5/intentSpecification/draft/${draftId}`);
        expect((getRes as any)?.data?.lifecycleStatus).toBe('ACTIVE');
      }, 300000);

      test('authorSpecDraft via NLP: no draft id -> renegotiation, never a broken dispatch attempt', async () => {
        const resolveRes = await integrationTest.httpClient.post(NLP_URL, {
          intent: 'submit my intent specification draft',
        });
        const resolved = (resolveRes as any)?.data?.result;

        expect(resolved).toMatchObject({
          operation: { operation: 'authorSpecDraft' },
          renegotiationNeeded: true,
          renegotiationReason: 'TARGET_DRAFT_REQUIRED',
        });
        expect(resolved.dispatch?.ready).toBe(false);
        expect(resolved.dispatch?.confirmationToken).toBeUndefined();
      }, 300000);

      test('Full Replace Draft (PUT /intentSpecification/draft): full replace with If-Match', async () => {
        // Step 1: Create a spec directly via proxy
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'surgical-slice-spec', description: 'Test spec for PUT replace' },
        );
        expect((createRes as any)?.success).toBe(true);
        const createdSpec = (createRes as any)?.data;
        const draftId = createdSpec?.id;
        const originalETag = (createRes as any)?.headers?.etag || createdSpec?.etag;
        expect(typeof draftId).toBe('string');
        expect(typeof originalETag).toBe('string');

        // Step 2: GET draft to verify state and ETag
        const getRes = await integrationTest.httpClient.get(`/intentManagement/v5/intentSpecification/draft/${draftId}`);
        expect(getRes.success).toBe(true);
        const draftBody = (getRes as any)?.data;

        // Step 3: PUT with new body and If-Match
        const updatedDraft = Object.assign({}, draftBody, {
          version: '2.0',
          description: 'Updated spec draft with new constraints',
        });

        const putRes = await integrationTest.httpClient.put(
          `/intentManagement/v5/intentSpecification/draft/${draftId}`,
          updatedDraft,
          { 'If-Match': originalETag }
        );
        expect(putRes.success).toBe(true);
        const putOutcome = (putRes as any)?.data;
        expect(putOutcome.id).toBe(draftId);
        expect(['draft', 'admitted']).toContain(putOutcome.state);

        // Step 4: Verify new ETag is returned
        expect(typeof putOutcome.updatedAt).toBe('string');

        // Step 5: GET again to verify update persisted
        const getFinalRes = await integrationTest.httpClient.get(`/intentManagement/v5/intentSpecification/draft/${draftId}`);
        expect(getFinalRes.success).toBe(true);
        const finalDraft = (getFinalRes as any)?.data;
        expect(finalDraft.version).toBe('2.0');
        expect(finalDraft.description).toContain('new constraints');
      }, 300000);

      test('PUT: reject without If-Match (428)', async () => {
        // Create a spec directly via proxy
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'lb-spec', description: 'Test spec for PUT 428 test' },
        );
        expect((createRes as any)?.success).toBe(true);
        const draftId = (createRes as any)?.data?.id;

        // Attempt PUT without If-Match header
        const putRes = await integrationTest.httpClient.put(
          `/intentManagement/v5/intentSpecification/draft/${draftId}`,
          { version: '2.0' },
          {}
        );
        expect(putRes.success).toBe(false);
      }, 300000);

      test('PUT: reject with stale ETag (412)', async () => {
        // Create a spec directly via proxy
        const createRes = await integrationTest.httpClient.post(
          '/intentManagement/v5/intentSpecification',
          { name: 'ran-spec', description: 'Test spec for PUT 412 test' },
        );
        expect((createRes as any)?.success).toBe(true);
        const draftId = (createRes as any)?.data?.id;
        const eTag1 = (createRes as any)?.headers?.etag || (createRes as any)?.data?.etag;

        // GET to retrieve current draft
        const getRes1 = await integrationTest.httpClient.get(`/intentManagement/v5/intentSpecification/draft/${draftId}`);
        const draft1 = (getRes1 as any)?.data;

        // PATCH to update it (changes ETag)
        const patchRes = await integrationTest.httpClient.post(
          `/intentManagement/v5/intentSpecification/draft/${draftId}`,
          Object.assign({}, draft1, { version: '1.5' }),
          { 'If-Match': eTag1, 'X-HTTP-Method-Override': 'PATCH' }
        );
        expect(patchRes.success).toBe(true);

        // Attempt PUT with stale eTag1
        const getRes2 = await integrationTest.httpClient.get(`/intentManagement/v5/intentSpecification/draft/${draftId}`);
        const draft2 = (getRes2 as any)?.data;

        const putRes = await integrationTest.httpClient.put(
          `/intentManagement/v5/intentSpecification/draft/${draftId}`,
          Object.assign({}, draft2, { version: '2.0' }),
          { 'If-Match': eTag1 }
        );
        expect(putRes.success).toBe(false);
      }, 300000);
    });
  });
});
