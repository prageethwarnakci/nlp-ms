/**
 * dispatchIntent's TOKEN_ERROR answer is a fixed message, never the exception's text (GitHub issue #424).
 *
 * An exception while a confirmation token was verified was answered `Token verification failed: <the exception>` with the
 * TOKEN_ERROR code, sending its class and text (a missing secret names itself) to the API client. The code stays TOKEN_ERROR;
 * the message is fixed and names the call's requestId (as #375 did for INTERNAL_ERROR); the text reaches the server log only,
 * through logUnexpectedError (bounded, credential shapes redacted). The bootstrap-token failure line goes through the same
 * redaction (it was `error.message`, unbounded and unredacted).
 */
import { describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn().mockResolvedValue(undefined),
  auditResolution: vi.fn().mockResolvedValue(undefined),
}));

// Wrap the real functions dispatchIntent verifies and signs a token with, so a test can make one throw.
vi.mock('../../../src/tools/confirmation-tokens', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/tools/confirmation-tokens')>();
  return { ...actual, checkConfirmation: vi.fn(actual.checkConfirmation), signConfirmation: vi.fn(actual.signConfirmation) };
});

import type { Logger } from '../../../src/core/error-handling';
import { auditDispatch } from '../../../src/db/audit-repository';
import { checkConfirmation, signConfirmation } from '../../../src/tools/confirmation-tokens';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { MAX_LOGGED_ERROR_NAME_LENGTH } from '../../../src/core/unexpected-error';
import { buildConfirmationBody } from '../../../src/tools/operation-dispatcher';
import { CREDENTIAL, INTERNAL_DETAIL, canaryError, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';
import * as harness from './helpers/dispatch-intent-harness';

harness.useDispatchHarness(harness.TWO_SERVICE_ENV);

/** A ready, verdict-signed createIntent result, with or without its confirmation body and token. */
function readyCreate(withToken: boolean): { resolveResult: IntentResolutionResult; confirmationToken: string } {
  const operation = { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.95 } as NonNullable<
    IntentResolutionResult['operation']
  >;
  const confirmationBody = buildConfirmationBody(operation, { name: 'Test' });
  const confirmationToken = signConfirmation(confirmationBody, harness.DISPATCH_SECRET);
  const dispatch = withToken ? { ready: true, confirmationBody, confirmationToken } : { ready: true };
  const resolveResult = harness.withVerdict({ resolved: true, operation, dispatch, requestBody: { name: 'Test' } });
  return { resolveResult, confirmationToken };
}

const requestIdOfAudit = () => vi.mocked(auditDispatch).mock.calls[0][0].request_id;

describe('an exception while the confirmation token is verified (#424)', () => {
  function throwOnVerify(error: Error = canaryError()): void {
    vi.mocked(checkConfirmation).mockImplementationOnce(() => {
      throw error;
    });
  }

  test('answers TOKEN_ERROR with a fixed message naming the requestId, and sends nothing', async () => {
    const { resolveResult, confirmationToken } = readyCreate(true);
    throwOnVerify();

    const result = await harness.dispatchResult(resolveResult, { confirmationToken });

    expect(result).toEqual({
      status: 'error',
      error: { code: 'TOKEN_ERROR', message: `Token verification failed (requestId ${requestIdOfAudit()})` },
    });
    expect(harness.fetchMock).not.toHaveBeenCalled();
  });

  test('keeps the exception text out of the response and the audit row, and logs it with the requestId', async () => {
    const { resolveResult, confirmationToken } = readyCreate(true);
    throwOnVerify();

    const result = await harness.dispatchResult(resolveResult, { confirmationToken });

    expectNoCanaryIn(result);
    expectNoCanaryIn(vi.mocked(auditDispatch).mock.calls);
    expectCanaryLogged(harness.mockLogger as unknown as Logger, 'Token verification error', { requestId: requestIdOfAudit() });
  });

  test('a missing-secret style exception gives the same fixed message: no class, no text', async () => {
    const { resolveResult, confirmationToken } = readyCreate(true);
    throwOnVerify(new TypeError('DISPATCH_TOKEN_SECRET is not set'));

    const result = await harness.dispatchResult(resolveResult, { confirmationToken });

    expect(result.error?.code).toBe('TOKEN_ERROR');
    expect(JSON.stringify(result)).not.toMatch(/DISPATCH_TOKEN_SECRET|TypeError/);
  });
});

describe('a verification that does not throw is unchanged (#424)', () => {
  test('a valid token still dispatches', async () => {
    const { resolveResult, confirmationToken } = readyCreate(true);

    const result = await harness.dispatchResult(resolveResult, { confirmationToken });

    expect(result.status).toBe('dispatched');
    expect(harness.fetchMock).toHaveBeenCalledTimes(1);
  });

  test('a token that does not verify is still INVALID_TOKEN, not TOKEN_ERROR', async () => {
    const { resolveResult } = readyCreate(true);

    const result = await harness.dispatchResult(resolveResult, { confirmationToken: 'made-up-token' });

    expect(result.status).toBe('rejected');
    expect(result.error?.code).toBe('INVALID_TOKEN');
    expect(harness.fetchMock).not.toHaveBeenCalled();
  });
});

describe('an exception while a bootstrap confirmation token is signed (#424)', () => {
  test('still answers needs_confirmation without a token, and the log line carries the class and the redacted text only', async () => {
    const { resolveResult } = readyCreate(false);
    vi.mocked(signConfirmation).mockImplementationOnce(() => {
      throw canaryError();
    });

    const result = await harness.dispatchResult(resolveResult);

    expect(result.status).toBe('needs_confirmation');
    expect(result.confirmationToken).toBeUndefined();
    expectNoCanaryIn(result);
    const warn = harness.mockLogger.warn.mock.calls.find((call) => call[0] === 'Could not bootstrap confirmation token');
    expect(warn?.[1]).toMatchObject({ errorClass: 'Error', error: expect.stringContaining(INTERNAL_DETAIL) });
    expect(JSON.stringify(warn)).not.toContain(CREDENTIAL);
  });

  /** The errorClass the warning logged when the signing threw `error`. */
  async function loggedErrorClass(error: Error): Promise<unknown> {
    const { resolveResult } = readyCreate(false);
    vi.mocked(signConfirmation).mockImplementationOnce(() => {
      throw error;
    });
    await harness.dispatchResult(resolveResult);
    const warn = harness.mockLogger.warn.mock.calls.find((call) => call[0] === 'Could not bootstrap confirmation token');
    return warn?.[1].errorClass;
  }

  test('an error name that is long and carries a credential is bounded and redacted in errorClass', async () => {
    const hostile = new Error('boom');
    hostile.name = `https://u:${CREDENTIAL}@host.internal/${'n'.repeat(5000)}`;

    const errorClass = String(await loggedErrorClass(hostile));

    expect(errorClass.length).toBeLessThanOrEqual(MAX_LOGGED_ERROR_NAME_LENGTH);
    expect(errorClass).not.toContain(CREDENTIAL);
  });

  test('an ordinary error name is logged unchanged', async () => {
    expect(await loggedErrorClass(new TypeError('boom'))).toBe('TypeError');
  });
});
