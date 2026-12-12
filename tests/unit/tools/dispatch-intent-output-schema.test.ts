import { describe, test, expect, vi } from 'vitest';
import { z } from 'zod';
import { DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA, handleDispatchIntentTool } from '../../../src/tools/dispatch-intent.js';
import type { DispatchIntentResult } from '../../../src/tools/dispatch-intent.js';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { signConfirmation } from '../../../src/tools/confirmation-tokens.js';
import { withVerdict } from './helpers/dispatch-intent-harness.js';

const schema = z.object(DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA);

const mockLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

describe('DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA', () => {
  describe('Positive Cases', () => {
    test('validates a dispatched result with request + response bodies', async () => {
      const result: DispatchIntentResult = {
        status: 'dispatched',
        operation: 'createIntent',
        operationClass: 'create',
        reason: 'READY_FOR_EXECUTION',
        request: { method: 'POST', path: '/intentManagement/v5/intent', headers: { Authorization: 'Bearer x' }, body: { name: 'x' } },
        response: { status: 201, body: { id: 'intent-1', state: 'admitted' }, etag: 'W/"abc"' },
        sessionId: 'sess-1',
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates a needs_confirmation result (no response yet)', async () => {
      const result: DispatchIntentResult = {
        status: 'needs_confirmation',
        operation: 'createIntent',
        operationClass: 'create',
        request: { method: 'POST', path: '/intentManagement/v5/intent', headers: {}, body: { name: 'x' } },
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates an error result', async () => {
      const result: DispatchIntentResult = { status: 'error', error: { code: 'NO_OPERATION', message: 'Resolve result has no operation field.' } };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('validates a minimal result (only status)', async () => {
      const parsed = await schema.safeParseAsync({ status: 'rejected' });
      expect(parsed.success).toBe(true);
    });

    test('accepts an arbitrarily nested/dynamic response.body — proves permissive z.unknown() on proxied IC-MS/ID-MS payloads', async () => {
      const result = {
        status: 'dispatched',
        response: { status: 201, body: { id: 'x', deeplyNested: { a: [1, { b: 'c' }] }, weirdField: null } },
      };
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });

    test('regression: handleDispatchIntentTool needs_confirmation output (no token supplied, live/non-dry-run) passes this schema', async () => {
      // Previously, the needs_confirmation branch in dispatch-intent.ts returned
      // the raw ConfirmationBody (method/path/operation/requestBody/target) cast
      // `as DispatchRequest`, which has no `headers` field. That satisfied
      // TypeScript at compile time but failed this schema's `headers: z.record(...)`
      // requirement at runtime — only surfacing when the MCP SDK validated the
      // real (live, non-dry-run) tool output. Exercise the actual handler, not a
      // hand-built fixture, so this can't regress the same way again.
      process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
      process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
      // A dispatch with no base URL is refused before any preview is built (issue #328), so the service needs one.
      process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
      const confirmationBody = {
        method: 'POST',
        path: '/intentManagement/v5/intent',
        operation: 'createIntent',
        requestBody: { name: 'Test' },
      };
      // Signed as resolveIntent would sign a ready result (issue #237 Phase 2): dispatchIntent reads readiness only from a verdict.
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
        // confirmationToken deliberately omitted — this is what triggers needs_confirmation
      });

      expect(result.status).toBe('needs_confirmation');
      const parsed = await schema.safeParseAsync(result);
      expect(parsed.success).toBe(true);
    });
  });

  describe('Negative Cases', () => {
    test('rejects a result missing the required "status" field', async () => {
      const parsed = await schema.safeParseAsync({ operation: 'createIntent' });
      expect(parsed.success).toBe(false);
    });

    test('rejects an invalid status enum value', async () => {
      const parsed = await schema.safeParseAsync({ status: 'not_a_real_status' });
      expect(parsed.success).toBe(false);
    });

    test('rejects a request object missing required "method"/"path"/"headers"', async () => {
      const parsed = await schema.safeParseAsync({ status: 'dispatched', request: { body: {} } });
      expect(parsed.success).toBe(false);
    });

    test('rejects a response with a non-numeric status', async () => {
      const parsed = await schema.safeParseAsync({ status: 'dispatched', response: { status: '201' } });
      expect(parsed.success).toBe(false);
    });

    test('rejects an error object missing the required "code" field', async () => {
      const parsed = await schema.safeParseAsync({ status: 'error', error: { message: 'x' } });
      expect(parsed.success).toBe(false);
    });
  });
});
