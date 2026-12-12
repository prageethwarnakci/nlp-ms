/**
 * Operation Dispatcher Tests — safety-class routing, dry-run, confirmation gating
 */

import { describe, test, expect, beforeAll } from 'vitest';
import { dispatchOperation, DispatchOptions, buildConfirmationBody } from '../../../src/tools/operation-dispatcher';
import { OperationClassification } from '../../../src/tools/operation-classifier';

describe('Operation Dispatcher — Safety-Class Routing', () => {
  const createClassification: OperationClassification = {
    service: 'ic-ms',
    operation: 'createIntent',
    operationClass: 'create',
    inScope: true,
    confidence: 0.95,
  };

  const conditionalClassification: OperationClassification = {
    service: 'ic-ms',
    operation: 'submitExistingDraft',
    operationClass: 'conditional',
    inScope: true,
    confidence: 0.9,
  };

  const readClassification: OperationClassification = {
    service: 'ic-ms',
    operation: 'getIntent',
    operationClass: 'read',
    inScope: false,
    confidence: 0.8,
  };

  const destructiveClassification: OperationClassification = {
    service: 'ic-ms',
    operation: 'deleteIntent',
    operationClass: 'destructive',
    inScope: false,
    confidence: 0.85,
  };

  describe('Create (POST)', () => {
    test('dry-run: build POST request without confirmation', async () => {
      const result = await dispatchOperation(createClassification, { body: { name: 'Test Intent' } }, { dryRun: true });
      expect(result.status).toBe('dry_run');
      expect(result.request?.method).toBe('POST');
      expect(result.request?.path).toContain('/intentManagement/v5/intent');
      expect(result.request?.body).toEqual({ name: 'Test Intent' });
    });

    test('without confirmation: return needs_confirmation', async () => {
      const result = await dispatchOperation(createClassification, { body: { name: 'Test Intent' } });
      expect(result.status).toBe('needs_confirmation');
      expect(result.confirmationRequired).toBe(true);
      expect(result.request?.method).toBe('POST');
    });

    test('with confirmation: return dispatched (ready for execution)', async () => {
      const result = await dispatchOperation(
        createClassification,
        { body: { name: 'Test Intent' }, confirmationToken: 'valid-token-123' },
        { dryRun: false }
      );
      expect(result.status).toBe('dispatched');
      expect(result.reason).toContain('READY_FOR_EXECUTION');
    });

    test('includes bearer token in headers', async () => {
      const result = await dispatchOperation(createClassification, { body: {} }, { dryRun: true, bearerToken: 'abc123' });
      expect(result.request?.headers.Authorization).toBe('Bearer abc123');
    });
  });

  describe('Conditional (PATCH)', () => {
    test('dry-run: build PATCH request without ETag', async () => {
      const result = await dispatchOperation(
        conditionalClassification,
        { body: { submit: true }, target: { draftId: 'int-001' } },
        { dryRun: true }
      );
      expect(result.status).toBe('dry_run');
      expect(result.request?.method).toBe('PATCH');
      expect(result.request?.path).toContain('/intentManagement/v5/intent/int-001');
      // Note: no If-Match header in dry-run (ETag not fetched yet)
      expect(result.request?.headers['If-Match']).toBeUndefined();
    });

    test('missing target ID: return needs_renegotiation', async () => {
      const result = await dispatchOperation(
        conditionalClassification,
        { body: { submit: true }, target: {} }
      );
      expect(result.status).toBe('needs_renegotiation');
      expect(result.error?.code).toBe('MISSING_TARGET_ID');
    });

    test('without confirmation: return needs_confirmation', async () => {
      const result = await dispatchOperation(
        conditionalClassification,
        { body: { submit: true }, target: { draftId: 'int-001' } }
      );
      expect(result.status).toBe('needs_confirmation');
      expect(result.confirmationRequired).toBe(true);
    });

    test('with confirmation: return dispatched (caller will do ETag read-then-PATCH)', async () => {
      const result = await dispatchOperation(
        conditionalClassification,
        { body: { submit: true }, target: { draftId: 'int-001' }, confirmationToken: 'token-456' },
        { dryRun: false }
      );
      expect(result.status).toBe('dispatched');
      expect(result.reason).toContain('READY_FOR_EXECUTION');
    });
  });

  describe('Read (GET)', () => {
    test('no confirmation needed for reads', async () => {
      const result = await dispatchOperation(readClassification, { target: { intentId: 'int-001' } });
      expect(result.status).toBe('dispatched');
      expect(result.confirmationRequired).toBeFalsy();
      expect(result.request?.method).toBe('GET');
    });

    test('read without target: list operation uses listIntents', async () => {
      const listClassification: OperationClassification = {
        service: 'ic-ms',
        operation: 'listIntents',
        operationClass: 'read',
        inScope: false,
        confidence: 0.8,
      };
      const result = await dispatchOperation(listClassification, {});
      expect(result.status).toBe('dispatched');
      expect(result.request?.path).toBe('/intentManagement/v5/intent');
    });

    test('read with target: get specific resource', async () => {
      const result = await dispatchOperation(readClassification, { target: { intentId: 'int-123' } });
      expect(result.status).toBe('dispatched');
      expect(result.request?.path).toContain('int-123');
    });

    // OpenSpec change summary-uses-catalogue-class-and-dry-run-status (issue #285): dispatchRead used to ignore `dryRun` and
    // answer `dispatched` for a request that nothing sends; the other three handlers answer `dry_run`.
    test('dry-run: reports dry_run with the GET that would be sent, no response and no confirmation', async () => {
      const result = await dispatchOperation(readClassification, { target: { intentId: 'int-001' } }, { dryRun: true, bearerToken: 'abc123' });

      expect(result).toMatchObject({
        status: 'dry_run',
        operation: 'getIntent',
        operationClass: 'read',
        reason: 'READ_DRY_RUN',
        request: { method: 'GET', path: '/intentManagement/v5/intent/int-001', headers: { Authorization: 'Bearer abc123' } },
      });
      expect(result.response).toBeUndefined();
      expect(result.confirmationRequired).toBeFalsy();
    });

    // Every dispatchable catalogue read, by its own name (the list is written out here; the status is the point, not the path).
    // The two report reads are not dispatchable (issue #284): they are pinned as refused in both modes below.
    test.each(['listIntents', 'getIntent', 'listSpecifications', 'getSpecification', 'getDraft'] as const)(
      'dry-run of %s: dry_run, and the request is the one the real read builds',
      async (operation) => {
        const classification: OperationClassification = { service: 'ic-ms', operation, operationClass: 'read', inScope: true, confidence: 1 };
        const params = { target: { id: 'x-1' } };

        const dry = await dispatchOperation(classification, params, { dryRun: true });
        const real = await dispatchOperation(classification, params, {});

        expect(dry).toMatchObject({ status: 'dry_run', reason: 'READ_DRY_RUN', operationClass: 'read' });
        expect(real).toMatchObject({ status: 'dispatched', reason: 'READ_NO_CONFIRMATION_NEEDED', operationClass: 'read' });
        expect(dry.request).toEqual(real.request);
      }
    );

    // Issue #328 makes the report reads dispatchable when the target names their ids (OpenSpec change
    // dispatch-fail-closed-and-report-reads): a dry run builds the request the real read builds, and both are refused without the ids.
    test.each([
      ['listIntentReports', { intentId: 'int-1' }, '/intentManagement/v5/intent/int-1/intentReport'],
      ['getIntentReport', { intentId: 'int-1', id: 'rep-1' }, '/intentManagement/v5/intent/int-1/intentReport/rep-1'],
    ] as const)(
      'dry-run of %s %j: dry_run with the same GET as the real read',
      async (operation, target, path) => {
        const classification: OperationClassification = { service: 'ic-ms', operation, operationClass: 'read', inScope: true, confidence: 1 };

        const dry = await dispatchOperation(classification, { target }, { dryRun: true });
        const real = await dispatchOperation(classification, { target }, {});

        expect(dry).toMatchObject({ status: 'dry_run', reason: 'READ_DRY_RUN', request: { method: 'GET', path } });
        expect(real).toMatchObject({ status: 'dispatched', request: { method: 'GET', path } });
        expect(dry.request).toEqual(real.request);
      }
    );

    test.each(['listIntentReports', 'getIntentReport'] as const)(
      'negative: %s without its intent id is MISSING_TARGET_ID as a dry run and as a read, with no request built',
      async (operation) => {
        const classification: OperationClassification = { service: 'ic-ms', operation, operationClass: 'read', inScope: true, confidence: 1 };
        const params = { target: { id: 'x-1' } };

        for (const options of [{ dryRun: true }, {}]) {
          const result = await dispatchOperation(classification, params, options);
          expect(result).toMatchObject({ status: 'needs_renegotiation', reason: 'MISSING_TARGET_ID', operationClass: 'read' });
          expect(result.request).toBeUndefined();
        }
      }
    );

    test('a dry-run read still refuses a target id that cannot fill the path', async () => {
      const result = await dispatchOperation(readClassification, { target: { id: '..' } }, { dryRun: true });

      expect(result).toMatchObject({ status: 'needs_renegotiation', reason: 'INVALID_TARGET_ID' });
      expect(result.request).toBeUndefined();
    });

    test('regression: a read whose catalogue path uses {draftId} (getDraft) resolves it, not a literal "{draftId}"', async () => {
      const getDraftClassification: OperationClassification = {
        service: 'id-ms',
        operation: 'getDraft',
        operationClass: 'read',
        inScope: true,
        confidence: 1.0,
      };
      const result = await dispatchOperation(getDraftClassification, { target: { draftId: 'draft-abc' } });
      expect(result.status).toBe('dispatched');
      expect(result.request?.path).toBe('/intentManagement/v5/intentSpecification/draft/draft-abc');
      expect(result.request?.path).not.toContain('{draftId}');
    });
  });

  describe('Destructive (DELETE)', () => {
    test('always requires confirmation', async () => {
      const result = await dispatchOperation(destructiveClassification, { target: { id: 'int-001' } });
      expect(result.status).toBe('needs_confirmation');
      expect(result.confirmationRequired).toBe(true);
    });

    test('dry-run: show what would be deleted', async () => {
      const result = await dispatchOperation(
        destructiveClassification,
        { target: { id: 'int-001' } },
        { dryRun: true }
      );
      expect(result.status).toBe('dry_run');
      expect(result.request?.method).toBe('DELETE');
      expect(result.request?.path).toContain('int-001');
    });

    test('missing target ID: return needs_renegotiation', async () => {
      const result = await dispatchOperation(destructiveClassification, { target: {} });
      expect(result.status).toBe('needs_renegotiation');
      expect(result.error?.code).toBe('MISSING_TARGET_ID');
    });

    test('with confirmation: return dispatched', async () => {
      const result = await dispatchOperation(
        destructiveClassification,
        { target: { id: 'int-001' }, confirmationToken: 'token-789' },
        { dryRun: false }
      );
      expect(result.status).toBe('dispatched');
      expect(result.reason).toContain('READY_FOR_EXECUTION');
    });

    test('regression: a destructive op whose catalogue path uses {draftId} (deleteDraft) resolves it, not a literal "{draftId}"', async () => {
      const deleteDraftClassification: OperationClassification = {
        service: 'id-ms',
        operation: 'deleteDraft',
        operationClass: 'destructive',
        inScope: true,
        confidence: 1.0,
      };
      const result = await dispatchOperation(
        deleteDraftClassification,
        { target: { draftId: 'draft-abc' }, confirmationToken: 'token-789' },
        { dryRun: false }
      );
      expect(result.status).toBe('dispatched');
      expect(result.request?.path).toBe('/intentManagement/v5/intentSpecification/draft/draft-abc');
      expect(result.request?.path).not.toContain('{draftId}');
    });
  });

  describe('Error Handling', () => {
    test('unknown operation: return error', async () => {
      const unknown: OperationClassification = {
        service: 'ic-ms',
        operation: 'unknownOp' as any,
        operationClass: 'unknown',
        inScope: false,
        confidence: 0,
      };
      const result = await dispatchOperation(unknown, {});
      expect(result.status).toBe('error');
      expect(result.reason).toBe('UNKNOWN_OPERATION');
    });
  });

  describe('Dry-Run Mode', () => {
    test('dry-run never requires confirmation', async () => {
      const result = await dispatchOperation(createClassification, { body: {} }, { dryRun: true });
      expect(result.status).toBe('dry_run');
      expect(result.confirmationRequired).toBeFalsy();
    });

    test('dry-run returns request but no execution', async () => {
      const result = await dispatchOperation(
        conditionalClassification,
        { body: {}, target: { draftId: 'id-1' } },
        { dryRun: true }
      );
      expect(result.status).toBe('dry_run');
      expect(result.request).toBeDefined();
      expect(result.response).toBeUndefined(); // No actual HTTP response
    });
  });

  describe('Custom Base URL', () => {
    test('respects custom baseUrl in request path', async () => {
      const result = await dispatchOperation(
        readClassification,
        { target: { intentId: 'int-001' } },
        { baseUrl: '/custom/v2' }
      );
      expect(result.request?.path).toContain('/custom/v2/intent');
    });
  });

  // Regression test for spec-draft-activation PRD (2026-07-10): buildRequest
  // unconditionally sent Content-Type: application/json for every method,
  // but ID MS requires application/merge-patch+json for PATCH
  // (id_ms_specification.md §3.3/§9.1/§11.1). Affects both authorSpecDraft
  // and the existing submitExistingDraft PATCH path — both use PATCH per
  // the catalogue (catalogue/intent-operations.openapi.yaml).
  describe('Content-Type per HTTP method', () => {
    test('PATCH (conditional) requests use application/merge-patch+json', async () => {
      const result = await dispatchOperation(
        conditionalClassification,
        { body: { lifecycleStatus: 'ACTIVE' }, target: { draftId: 'draft-1' } },
        { dryRun: true }
      );
      expect(result.request?.method).toBe('PATCH');
      expect(result.request?.headers['Content-Type']).toBe('application/merge-patch+json');
    });

    test('POST (create) requests use application/json, not merge-patch', async () => {
      const result = await dispatchOperation(createClassification, { body: { name: 'x' } }, { dryRun: true });
      expect(result.request?.method).toBe('POST');
      expect(result.request?.headers['Content-Type']).toBe('application/json');
    });

    test('GET (read) requests use application/json', async () => {
      const result = await dispatchOperation(readClassification, { target: { intentId: 'int-001' } });
      expect(result.request?.method).toBe('GET');
      expect(result.request?.headers['Content-Type']).toBe('application/json');
    });

    test('DELETE (destructive) requests use application/json', async () => {
      const result = await dispatchOperation(destructiveClassification, { target: { id: 'int-001' } }, { dryRun: true });
      expect(result.request?.method).toBe('DELETE');
      expect(result.request?.headers['Content-Type']).toBe('application/json');
    });

    test('Authorization header is still set alongside the correct Content-Type', async () => {
      const result = await dispatchOperation(
        conditionalClassification,
        { body: { lifecycleStatus: 'ACTIVE' }, target: { draftId: 'draft-1' } },
        { dryRun: true, bearerToken: 'test-token' }
      );
      expect(result.request?.headers['Content-Type']).toBe('application/merge-patch+json');
      expect(result.request?.headers['Authorization']).toBe('Bearer test-token');
    });
  });

  describe('buildConfirmationBody — {id} substitution (cross-agent review CR-006)', () => {
    test('submitExistingDraft (path /intent/{id}) resolves {id} from target.draftId, not just target.intentId', () => {
      const body = buildConfirmationBody(
        { ...conditionalClassification, target: { draftId: 'draft-42' } },
        { submit: true }
      );
      expect(body.path).toBe('/intentManagement/v5/intent/draft-42');
    });

    test('a createIntent-style target.intentId still resolves {id} as before (regression guard)', () => {
      const body = buildConfirmationBody(
        { ...readClassification, operation: 'getIntent', target: { intentId: 'int-99' } },
        undefined
      );
      expect(body.path).toBe('/intentManagement/v5/intent/int-99');
    });
  });
});
