/**
 * Dispatch Intent Tool Tests — confirmation gating, execution, error handling
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';
import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent';
import { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { signConfirmation } from '../../../src/tools/confirmation-tokens';
// The confirmation-gate tests post a ready result signed as resolveIntent would sign it (issue #237 Phase 2).
import { withVerdict } from './helpers/dispatch-intent-harness';

const mockLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

describe('Dispatch Intent Tool', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
    process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
  });

  describe('Confirmation Gating', () => {
    test('returns error if resolve result has no operation', async () => {
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: { resolved: false } as any,
      });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('NO_OPERATION');
    });

    test('returns NO_OPERATION (not a crash) when resolveResult itself is missing', async () => {
      // Regression test: {} as the request body (resolveResult entirely absent,
      // not just missing .operation) used to crash with "Cannot read properties
      // of undefined (reading 'operation')" inside the `!resolveResult.operation`
      // check, surfacing as a generic INTERNAL_ERROR instead of NO_OPERATION.
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: undefined as any,
      });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('NO_OPERATION');
    });

    test('returns error if dispatch not ready and not dry-run', async () => {
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'getIntent',
          operationClass: 'read',
          inScope: false,
          confidence: 0.9,
        },
        dispatch: { ready: false },
      };
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
      });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('DISPATCH_NOT_READY');
    });

    test('returns needs_confirmation if confirmation token missing for write', async () => {
      // confirmationBody mirrors buildConfirmationBody()'s real shape (method +
      // path + operation + requestBody + target) — that's what resolveIntent
      // always hands dispatch.confirmationBody in production.
      const confirmationBody = {
        method: 'POST',
        path: '/intentManagement/v5/intent',
        operation: 'createIntent',
        requestBody: { name: 'Test' },
      };
      const resolveResult: IntentResolutionResult = withVerdict({
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence: 0.95,
        },
        dispatch: {
          ready: true,
          confirmationBody,
          confirmationToken: signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!),
        },
        requestBody: { name: 'Test' },
      });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        // confirmationToken deliberately omitted
      });
      expect(result.status).toBe('needs_confirmation');
      // Regression: request must be a real DispatchRequest (method/path/headers/body),
      // not the raw ConfirmationBody (method/path/operation/requestBody/target) —
      // the two shapes differ and the latter fails DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA
      // (headers required) at the MCP layer.
      expect(result.request).toEqual({
        method: 'POST',
        path: '/intentManagement/v5/intent',
        headers: { 'Content-Type': 'application/json' },
        body: { name: 'Test' },
      });
    });

    test('returns rejected if confirmation token is invalid', async () => {
      const confirmationBody = {
        operation: 'createIntent',
        requestBody: { name: 'Test' },
      };
      const resolveResult: IntentResolutionResult = withVerdict({
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence: 0.95,
        },
        dispatch: {
          ready: true,
          confirmationBody,
          confirmationToken: signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!),
        },
        requestBody: { name: 'Test' },
      });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: 'invalid-token-12345',
      });
      expect(result.status).toBe('rejected');
      expect(result.error?.code).toBe('INVALID_TOKEN');
    });

    test('treats an empty-string confirmation token the same as a missing one', async () => {
      // '' is falsy in JS, so the `if (!confirmationToken)` guard in
      // handleDispatchIntentTool routes it to needs_confirmation rather than
      // attempting (and failing) real HMAC verification against it.
      const confirmationBody = {
        operation: 'createIntent',
        requestBody: { name: 'Test' },
      };
      const resolveResult: IntentResolutionResult = withVerdict({
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence: 0.95,
        },
        dispatch: {
          ready: true,
          confirmationBody,
          confirmationToken: signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!),
        },
        requestBody: { name: 'Test' },
      });
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: '',
      });
      expect(result.status).toBe('needs_confirmation');
    });

    test('accepts valid confirmation token', async () => {
      const confirmationBody = {
        operation: 'createIntent',
        requestBody: { name: 'Test' },
      };
      const secret = process.env.DISPATCH_TOKEN_SECRET!;
      const token = signConfirmation(confirmationBody, secret);

      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence: 0.95,
        },
        dispatch: {
          ready: true,
          confirmationBody,
          confirmationToken: token,
        },
        requestBody: { name: 'Test' },
      };

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: token,
        dryRun: true, // dry-run to avoid actual HTTP call
      });

      // Should pass confirmation gate and get to dry-run output
      expect(result.status).toBe('dry_run');
      expect(result.operation).toBe('createIntent');
    });
  });

  describe('Dry-Run Mode', () => {
    test('dry-run returns request without execution', async () => {
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence: 0.95,
        },
        dispatch: { ready: false }, // dryRun bypasses dispatch-ready check
      };
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        dryRun: true,
      });

      expect(result.status).toBe('dry_run');
      expect(result.request).toBeDefined();
      expect(result.response).toBeUndefined(); // no HTTP call
    });

    test('dry-run skips confirmation gate for writes', async () => {
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence: 0.95,
        },
        dispatch: { ready: true },
        requestBody: { name: 'Test' },
      };

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        // no confirmationToken, but dry-run = true
        dryRun: true,
      });

      expect(result.status).toBe('dry_run');
      expect(result.request).toBeDefined();
    });
  });

  describe('Operation Routing', () => {
    test('create operation is routed to POST', async () => {
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence: 0.95,
        },
        dispatch: { ready: false },
        requestBody: { name: 'Test Intent' },
      };

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        dryRun: true,
      });

      expect(result.request?.method).toBe('POST');
    });

    test('conditional operation is routed to PATCH', async () => {
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'submitExistingDraft',
          operationClass: 'conditional',
          inScope: true,
          confidence: 0.9,
          target: { id: 'int-001' },
        },
        dispatch: { ready: false },
        requestBody: { submit: true },
      };

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        dryRun: true,
      });

      expect(result.request?.method).toBe('PATCH');
    });

    test('read operation is routed to GET', async () => {
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'getIntent',
          operationClass: 'read',
          inScope: false,
          confidence: 0.85,
          // getIntent's path takes an id; posted with none it is refused with MISSING_TARGET_ID (issue #284).
          target: { intentId: 'int-1' },
        },
        dispatch: { ready: false },
      };

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        dryRun: true,
      });

      expect(result.request?.method).toBe('GET');
    });

    test('destructive operation is routed to DELETE', async () => {
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'deleteIntent',
          operationClass: 'destructive',
          inScope: false,
          confidence: 0.8,
          target: { id: 'int-001' },
        },
        dispatch: { ready: false },
      };

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        dryRun: true,
      });

      expect(result.request?.method).toBe('DELETE');
    });
  });

  describe('Request Building', () => {
    test('bearer token is NOT included in the headers returned to the caller', async () => {
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'listIntents',
          operationClass: 'read',
          inScope: true,
          confidence: 0.9,
        },
        dispatch: { ready: false },
      };

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        dryRun: true,
      });

      expect(result.request?.headers.Authorization).toBeUndefined();
    });

    test('request body is included for creates', async () => {
      const requestBody = { name: 'Test Intent', submit: true };
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'createIntent',
          operationClass: 'create',
          inScope: true,
          confidence: 0.95,
        },
        dispatch: { ready: false },
        requestBody,
      };

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        dryRun: true,
      });

      expect(result.request?.body).toEqual(requestBody);
    });
  });

  describe('Session ID', () => {
    test('session ID is echoed back in response', async () => {
      const sessionId = 'session-12345';
      const resolveResult: IntentResolutionResult = {
        resolved: true,
        operation: {
          service: 'ic-ms',
          operation: 'listIntents',
          operationClass: 'read',
          inScope: true,
          confidence: 0.9,
        },
        dispatch: { ready: false },
      };

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        sessionId,
        dryRun: true,
      });

      expect(result.sessionId).toBe(sessionId);
    });
  });
});
