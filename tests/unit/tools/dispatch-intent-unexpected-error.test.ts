/**
 * dispatchIntent's unexpected-error path returns a fixed message, never the exception's text (GitHub issue #375).
 *
 * The catch of handleDispatchIntentToolInner answered `Dispatch failed: <the exception's text>` with INTERNAL_ERROR. The
 * exception is forced by a logger that throws on the dry-run outcome line, inside the handler's try and after every input
 * check, so nothing else in the handler can answer first. The code stays INTERNAL_ERROR; the message is fixed and names the
 * handler's requestId (the one the audit row and the log line carry); the text reaches the server log only, and neither the
 * response nor the audit row (readable at GET /api/v1/nlp/audit/dispatches).
 */
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn().mockResolvedValue(undefined),
  auditResolution: vi.fn().mockResolvedValue(undefined),
}));

import type { Logger } from '../../../src/core/error-handling';
import { auditDispatch } from '../../../src/db/audit-repository';
import { canaryError, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';
import * as harness from './helpers/dispatch-intent-harness';

harness.useDispatchHarness(harness.TWO_SERVICE_ENV);

afterEach(() => {
  harness.mockLogger.info.mockReset();
});

function throwOnDryRunOutcome(): void {
  harness.mockLogger.info.mockImplementation((message: string) => {
    if (message === 'Dispatch outcome (no execution)') throw canaryError();
  });
}

describe('an exception inside the dispatch handler', () => {
  test('answers INTERNAL_ERROR with a fixed message naming the requestId, and sends nothing', async () => {
    throwOnDryRunOutcome();

    const result = await harness.dispatchResult(harness.postedSignedResult('createIntent', undefined), { dryRun: true });

    const requestId = vi.mocked(auditDispatch).mock.calls[0][0].request_id;
    expect(result).toEqual({
      status: 'error',
      error: { code: 'INTERNAL_ERROR', message: `An unexpected error occurred while dispatching the intent (requestId ${requestId})` },
    });
    expect(harness.fetchMock).not.toHaveBeenCalled();
  });

  test('keeps the exception text out of the response and the audit row, and logs it', async () => {
    throwOnDryRunOutcome();

    const result = await harness.dispatchResult(harness.postedSignedResult('createIntent', undefined), { dryRun: true });

    const requestId = vi.mocked(auditDispatch).mock.calls[0][0].request_id;
    expectNoCanaryIn(result);
    expectNoCanaryIn(vi.mocked(auditDispatch).mock.calls);
    expectCanaryLogged(harness.mockLogger as unknown as Logger, 'Dispatch execution failed', { requestId });
  });
});
