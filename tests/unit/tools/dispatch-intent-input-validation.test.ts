/**
 * Dispatch Intent Tool — Input Type Validation
 *
 * The REST layer (handleToolExecution in rest-api.ts) only checks that the
 * body is a JSON object; it never runs the Zod schema against individual
 * fields (that schema is used solely for OpenAPI/discovery generation — see
 * RestToolRegistry.convertZodSchemaToJsonSchema). The MCP registration path
 * casts `args as unknown as DispatchIntentInput` with no runtime check
 * either. So handleDispatchIntentTool is the last line of defense against
 * wrong-typed fields reaching production, and this suite documents what
 * actually happens for each field when the caller sends the wrong type.
 */

import { describe, test, expect, beforeEach, vi } from 'vitest';

// Issue #345: the sessionId cases below read the dispatch audit row. Every other export is the real one.
vi.mock('../../../src/db/audit-repository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/db/audit-repository')>()),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
}));

import { z } from 'zod';
import { auditDispatch } from '../../../src/db/audit-repository';
import type { Logger } from '../../../src/core/error-handling';
import { DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA, handleDispatchIntentTool, type DispatchIntentInput } from '../../../src/tools/dispatch-intent';
import { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { signConfirmation } from '../../../src/tools/confirmation-tokens';
import { buildConfirmationBody } from '../../../src/tools/operation-dispatcher';
import { fetchMock, TWO_SERVICE_ENV, useDispatchHarness, withVerdict } from './helpers/dispatch-intent-harness';

const mockLogger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

function writeResolveResult(): { resolveResult: IntentResolutionResult; token: string; confirmationBody: unknown } {
  const confirmationBody = { operation: 'createIntent', requestBody: { name: 'Test' } };
  const token = signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!);
  const resolveResult: IntentResolutionResult = {
    resolved: true,
    operation: {
      service: 'ic-ms',
      operation: 'createIntent',
      operationClass: 'create',
      inScope: true,
      confidence: 0.95,
    },
    dispatch: { ready: true, confirmationBody, confirmationToken: token },
    requestBody: { name: 'Test' },
  };
  return { resolveResult, token, confirmationBody };
}

describe('Dispatch Intent Tool — Input Type Validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
    process.env.IC_MS_BASE_URL = 'http://ic-ms:3000';
    process.env.IC_MS_BEARER_TOKEN = 'test-bearer-token';
  });

  describe('resolveResult wrong type (not an object with .operation)', () => {
    test.each([
      ['array', [] as unknown],
      ['string', 'not-a-resolve-result' as unknown],
      ['number', 42 as unknown],
      ['null', null as unknown],
    ])('resolveResult as %s is rejected cleanly with NO_OPERATION, not a crash', async (_label, badValue) => {
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: badValue as any,
      });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('NO_OPERATION');
    });
  });

  describe('confirmationToken wrong type', () => {
    test('confirmationToken as a number is rejected, not treated as valid', async () => {
      const { resolveResult } = writeResolveResult();
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: 12345 as unknown as string,
      });
      expect(result.status).not.toBe('dispatched');
      expect(result.status).not.toBe('dry_run');
    });

    test('confirmationToken as an object is rejected, not treated as valid', async () => {
      const { resolveResult } = writeResolveResult();
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: { foo: 'bar' } as unknown as string,
      });
      expect(result.status).not.toBe('dispatched');
      expect(result.status).not.toBe('dry_run');
    });

    test('confirmationToken as an array is rejected, not treated as valid', async () => {
      const { resolveResult } = writeResolveResult();
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        confirmationToken: ['a', 'b'] as unknown as string,
      });
      expect(result.status).not.toBe('dispatched');
      expect(result.status).not.toBe('dry_run');
    });
  });

  // Issue #345 design D7 (audit M2): a sessionId that is present and neither a string nor null used to be forwarded
  // as-is and echoed in every result. It is now refused first; the #345 describe below has the full set of cases.
  describe('sessionId wrong type — rejected with INVALID_INPUT, never echoed', () => {
    test.each([
      ['number', 12345 as unknown],
      ['array', ['a', 'b'] as unknown],
    ])('sessionId as %s is rejected with INVALID_INPUT and not echoed', async (_label, badValue) => {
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
        sessionId: badValue as unknown as string,
        dryRun: true,
      });
      expect(result).toEqual({ status: 'error', error: { code: 'INVALID_INPUT', message: 'sessionId must be a string.' } });
    });
  });

  describe('dryRun / override wrong type — rejected with INVALID_INPUT', () => {
    // Previously: dryRun/override were checked with plain JS truthiness
    // (`if (dryRun)`), so any non-empty string — including the string
    // "false" — was truthy and got silently treated as true. A caller that
    // stringified booleans (e.g. `dryRun=false` from a querystring-style
    // client) was silently forced into dry-run mode instead of getting a
    // type error. Fixed in handleDispatchIntentTool: both fields are now
    // validated as actual booleans (or undefined) before anything else
    // runs, returning a clean INVALID_INPUT error otherwise.
    test('dryRun as the string "false" is rejected, not silently coerced to true', async () => {
      const { resolveResult } = writeResolveResult();
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        dryRun: 'false' as unknown as boolean,
      });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('INVALID_INPUT');
      expect(result.error?.message).toMatch(/dryRun must be a boolean/);
    });

    test('override as the string "false" is rejected, not silently coerced to true', async () => {
      const { resolveResult } = writeResolveResult();
      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult,
        dryRun: true,
        override: 'false' as unknown as boolean,
      });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('INVALID_INPUT');
      expect(result.error?.message).toMatch(/override must be a boolean/);
    });

    test('dryRun as numeric 0 is rejected, not silently coerced to false', async () => {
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
        dryRun: 0 as unknown as boolean,
      });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('INVALID_INPUT');
    });

    test('dryRun omitted entirely still defaults to false (not required)', async () => {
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
      const result = await handleDispatchIntentTool(null, mockLogger as any, { resolveResult });
      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('DISPATCH_NOT_READY');
    });
  });

  describe('missing DISPATCH_TOKEN_SECRET surfaces as a clean error, not a crash', () => {
    // Issue #237 Phase 2: readiness comes only from a dispatch verdict, and without the secret no verdict verifies, so a
    // signed ready result with a valid token stops at the readiness check (VERDICT_INVALID) before the token is read.
    test('dispatch without DISPATCH_TOKEN_SECRET set returns a clean DISPATCH_NOT_READY (no verdict can verify)', async () => {
      const { resolveResult, token } = writeResolveResult();
      const signed = withVerdict(resolveResult, {}, process.env.DISPATCH_TOKEN_SECRET);
      delete process.env.DISPATCH_TOKEN_SECRET;

      const result = await handleDispatchIntentTool(null, mockLogger as any, {
        resolveResult: signed,
        confirmationToken: token,
      });

      expect(result.status).toBe('error');
      expect(result.error?.code).toBe('DISPATCH_NOT_READY');
      expect(result.reason).toBe('VERDICT_INVALID');
    });
  });
});

/**
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length, design D4): a sessionId longer than 256
 * characters is refused with SESSION_ID_TOO_LONG as the first input check, before the dryRun/override type checks (every
 * one of which echoes the sessionId), the verdict and token checks, and anything sent. The result never carries it, and
 * no log line or audit row does. The limit is written out, not read from the module.
 */
describe('Dispatch Intent Tool — sessionId over 256 characters (#345)', () => {
  useDispatchHarness(TWO_SERVICE_ENV);

  const LIMIT = 256;
  const CANARY = 'DISPATCHSESSIONCANARY';
  const sessionIdOfLength = (length: number) => `${CANARY}-${'s'.repeat(length - CANARY.length - 1)}`;
  const tooLong = (length: number) => ({
    status: 'error',
    error: {
      code: 'SESSION_ID_TOO_LONG',
      message: `The sessionId is ${length} characters long; at most ${LIMIT} are accepted. Please use a shorter one.`,
    },
  });
  const logged = () =>
    (['debug', 'info', 'warn', 'error', 'fatal'] as const)
      .flatMap((level) => mockLogger[level].mock.calls.map((call) => JSON.stringify(call)))
      .join('\n');

  /** A ready, verdict-signed createIntent result and its confirmation token: without the sessionId check it is dispatched. */
  function readyToDispatch(): { resolveResult: IntentResolutionResult; confirmationToken: string } {
    const operation = { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.95 } as NonNullable<
      IntentResolutionResult['operation']
    >;
    const confirmationBody = buildConfirmationBody(operation, { name: 'Test' });
    const confirmationToken = signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!);
    const resolveResult = withVerdict({
      resolved: true,
      operation,
      dispatch: { ready: true, confirmationBody, confirmationToken },
      requestBody: { name: 'Test' },
    });
    return { resolveResult, confirmationToken };
  }

  const dispatch = (input: Record<string, unknown>) =>
    handleDispatchIntentTool(null, mockLogger as unknown as Logger, input as unknown as DispatchIntentInput);

  test('a 257-character sessionId gets SESSION_ID_TOO_LONG without the sessionId, and nothing is dispatched', async () => {
    const result = await dispatch({ ...readyToDispatch(), sessionId: sessionIdOfLength(LIMIT + 1) });

    expect(result).toEqual(tooLong(LIMIT + 1));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(z.object(DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA).safeParse(result).success).toBe(true);
  });

  test('the refusal is audited as every dispatch error is, and neither the audit row nor any log line carries the sessionId', async () => {
    await dispatch({ ...readyToDispatch(), sessionId: sessionIdOfLength(LIMIT + 1) });

    expect(auditDispatch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(auditDispatch).mock.calls[0][0]).toMatchObject({ outcome: 'error', error_detail: { code: 'SESSION_ID_TOO_LONG' } });
    expect(JSON.stringify(vi.mocked(auditDispatch).mock.calls)).not.toContain(CANARY);
    expect(logged()).not.toContain(CANARY);
    expect(mockLogger.warn).toHaveBeenCalledWith('Dispatch rejected: sessionId too long', {
      requestId: expect.any(String),
      sessionIdLength: LIMIT + 1,
      maxLength: LIMIT,
    });
  });

  test.each([
    ['a non-boolean dryRun', { dryRun: 'yes' }],
    ['a non-boolean override', { override: 'yes' }],
    ['a non-boolean dryRun and override', { dryRun: 'no', override: 1 }],
  ])('with %s it still gets SESSION_ID_TOO_LONG, not INVALID_INPUT with the sessionId echoed', async (_name, extra) => {
    const result = await dispatch({ ...readyToDispatch(), ...extra, sessionId: sessionIdOfLength(LIMIT + 1) });

    expect(result).toEqual(tooLong(LIMIT + 1));
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  test('with no operation in the resolve result it still gets SESSION_ID_TOO_LONG, not NO_OPERATION', async () => {
    const result = await dispatch({ resolveResult: {}, sessionId: sessionIdOfLength(LIMIT + 1) });

    expect(result).toEqual(tooLong(LIMIT + 1));
  });

  test('the sessionId is measured as received: surrounding whitespace counts', async () => {
    const result = await dispatch({ ...readyToDispatch(), sessionId: `${'s'.repeat(LIMIT)} ` });

    expect(result).toEqual(tooLong(LIMIT + 1));
  });

  test('a sessionId of exactly 256 characters is handled as before: dispatched, and echoed', async () => {
    const sessionId = sessionIdOfLength(LIMIT);

    const result = await dispatch({ ...readyToDispatch(), sessionId });

    expect(result.status).toBe('dispatched');
    expect(result.sessionId).toBe(sessionId);
    expect(fetchMock).toHaveBeenCalled();
  });

  test('a sessionId of 256 characters with a non-boolean dryRun keeps INVALID_INPUT, with the sessionId echoed as before', async () => {
    const sessionId = sessionIdOfLength(LIMIT);

    const result = await dispatch({ ...readyToDispatch(), dryRun: 'yes', sessionId });

    expect(result).toEqual({ status: 'error', error: { code: 'INVALID_INPUT', message: 'dryRun must be a boolean.' }, sessionId });
  });
});

/**
 * GitHub issue #345, design D7 (audit M2): over REST the body is not parsed against the input schema, so a sessionId can
 * be any JSON value. One that is present and neither a string nor null is refused with INVALID_INPUT "sessionId must be a
 * string.", in the same first position as SESSION_ID_TOO_LONG: before the dryRun/override checks (which echo the
 * sessionId), the verdict and token checks, and anything sent. The value is never echoed, logged or stored. `null` and an
 * absent sessionId are handled as before.
 */
describe('Dispatch Intent Tool — a sessionId that is neither a string nor null (#345 D7)', () => {
  useDispatchHarness(TWO_SERVICE_ENV);

  const CANARY = 'DISPATCHSESSIONTYPECANARY';
  const invalid = { status: 'error', error: { code: 'INVALID_INPUT', message: 'sessionId must be a string.' } };
  const logged = () =>
    (['debug', 'info', 'warn', 'error', 'fatal'] as const)
      .flatMap((level) => mockLogger[level].mock.calls.map((call) => JSON.stringify(call)))
      .join('\n');

  /** A ready, verdict-signed createIntent result and its confirmation token: without the sessionId check it is dispatched. */
  function readyToDispatch(): { resolveResult: IntentResolutionResult; confirmationToken: string } {
    const operation = { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.95 } as NonNullable<
      IntentResolutionResult['operation']
    >;
    const confirmationBody = buildConfirmationBody(operation, { name: 'Test' });
    const confirmationToken = signConfirmation(confirmationBody, process.env.DISPATCH_TOKEN_SECRET!);
    const resolveResult = withVerdict({
      resolved: true,
      operation,
      dispatch: { ready: true, confirmationBody, confirmationToken },
      requestBody: { name: 'Test' },
    });
    return { resolveResult, confirmationToken };
  }

  const dispatch = (input: Record<string, unknown>) =>
    handleDispatchIntentTool(null, mockLogger as unknown as Logger, input as unknown as DispatchIntentInput);

  test.each([
    ['an array', [CANARY, 's'.repeat(300)], 'array'],
    ['an object', { id: CANARY }, 'object'],
    ['a number', 12345, 'number'],
    ['true', true, 'boolean'],
    ['false', false, 'boolean'],
    ['0', 0, 'number'],
  ])('%s gets INVALID_INPUT without the sessionId, nothing is dispatched, and the result passes the output schema', async (_name, sessionId, type) => {
    const result = await dispatch({ ...readyToDispatch(), sessionId });

    expect(result).toEqual(invalid);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(z.object(DISPATCH_INTENT_TOOL_OUTPUT_SCHEMA).strict().safeParse(result).success).toBe(true);
    expect(mockLogger.warn).toHaveBeenCalledWith('Dispatch rejected: sessionId not a string', { requestId: expect.any(String), sessionIdType: type });
  });

  test('the refusal is audited as every dispatch error is, and neither the audit row nor any log line carries the value', async () => {
    await dispatch({ ...readyToDispatch(), sessionId: { id: CANARY, more: [CANARY] } });

    expect(auditDispatch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(auditDispatch).mock.calls[0][0]).toMatchObject({ outcome: 'error', error_detail: invalid.error });
    expect(JSON.stringify(vi.mocked(auditDispatch).mock.calls)).not.toContain(CANARY);
    expect(logged()).not.toContain(CANARY);
  });

  test.each([
    ['a non-boolean dryRun', { dryRun: 'yes' }],
    ['a non-boolean override', { override: 'yes' }],
    ['no operation in the resolve result', { resolveResult: {} }],
  ])('with %s it still gets the sessionId error, with nothing echoed', async (_name, extra) => {
    const result = await dispatch({ ...readyToDispatch(), ...extra, sessionId: [CANARY] });

    expect(result).toEqual(invalid);
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  test('a null sessionId is handled as before: dispatched', async () => {
    const result = await dispatch({ ...readyToDispatch(), sessionId: null });

    expect(result.status).toBe('dispatched');
    expect(fetchMock).toHaveBeenCalled();
  });

  test('a null sessionId with no operation keeps NO_OPERATION', async () => {
    const result = await dispatch({ resolveResult: {}, sessionId: null });

    expect(result).toMatchObject({ status: 'error', error: { code: 'NO_OPERATION' } });
  });

  test('an absent sessionId is handled as before: dispatched', async () => {
    const result = await dispatch({ ...readyToDispatch() });

    expect(result.status).toBe('dispatched');
  });
});
