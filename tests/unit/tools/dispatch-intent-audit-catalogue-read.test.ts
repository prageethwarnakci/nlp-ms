/**
 * dispatchIntent writes its audit row, and returns the inner result, when the operation catalogue cannot be read at audit
 * time (GitHub issue #399).
 *
 * handleDispatchIntentTool writes the `dispatches` row after handleDispatchIntentToolInner returns, and building that row
 * reads the catalogue twice, outside the inner function's catch: getOperationMeta for `target_service`, and
 * postedClassMismatch (which calls getOperationMeta) for `operation_class_mismatch`. The catalogue is loaded lazily and
 * cached, and getOperationCatalogue throws when the file is missing or invalid, so either read can throw. It used to leave
 * no row ("one dispatches row per call, regardless of outcome"), lose the inner function's controlled result, and hand the
 * caller the generic backstop answer. Now each read fails open on its own, like auditDispatch itself: the exception is
 * logged through logUnexpectedError, the field it feeds is recorded as null, the row is written, and the inner result
 * is returned as usual.
 *
 * The catalogue is made to fail only after the inner function is done: a call that dry-runs reads it for the last time before
 * the 'Dispatch outcome (no execution)' line, so the logger arms the failure on that line. The two audit-time reads are
 * told apart by their order (target_service first, then the class mismatch).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn().mockResolvedValue(undefined),
  auditResolution: vi.fn().mockResolvedValue(undefined),
}));

// getOperationMeta is the real one unless a test makes it throw.
vi.mock('../../../src/tools/operation-catalogue', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/tools/operation-catalogue')>();
  return { ...actual, getOperationMeta: vi.fn(actual.getOperationMeta) };
});

import type { Logger } from '../../../src/core/error-handling';
import { auditDispatch } from '../../../src/db/audit-repository';
import * as catalogue from '../../../src/tools/operation-catalogue';
import { canaryError, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';
import * as harness from './helpers/dispatch-intent-harness';

harness.useDispatchHarness(harness.TWO_SERVICE_ENV);

const getOperationMeta = vi.mocked(catalogue.getOperationMeta);
const realGetOperationMeta = (await vi.importActual<typeof import('../../../src/tools/operation-catalogue')>('../../../src/tools/operation-catalogue'))
  .getOperationMeta;

const NO_EXECUTION_LINE = 'Dispatch outcome (no execution)';
const CATALOGUE_READ_LINE = 'Dispatch audit could not read the operation catalogue';

/** Which of the two audit-time reads (1 = target_service, 2 = the class mismatch) throw; none until the inner function is done. */
let failingAuditReads: Set<number>;
let innerDone: boolean;
let auditReads: number;

beforeEach(() => {
  failingAuditReads = new Set();
  innerDone = false;
  auditReads = 0;
  harness.mockLogger.info.mockImplementation((message: string) => {
    if (message === NO_EXECUTION_LINE) innerDone = true;
  });
  getOperationMeta.mockImplementation((operation) => {
    if (innerDone) {
      auditReads += 1;
      if (failingAuditReads.has(auditReads)) throw canaryError();
    }
    return realGetOperationMeta(operation);
  });
});

afterEach(() => {
  harness.mockLogger.info.mockReset();
  getOperationMeta.mockImplementation(realGetOperationMeta);
});

/**
 * A dry-run of createIntent whose posted `operationClass` is a forged `read`, so the row has a class mismatch to record:
 * with the catalogue healthy `operation_class_mismatch` is an object, so a null there is the fail-open value and not the
 * "classes agree" null. The verdict is signed over the forged result, as resolveIntent would have signed what it posted.
 */
function forgedClassResult() {
  const posted = harness.postedResult('createIntent', undefined);
  (posted.operation as { operationClass: string }).operationClass = 'read';
  return harness.withVerdict(posted);
}

/** Forget the call made so far (its audit row, its logs and how far it got), to compare a second call with it. */
function startNextCall(): void {
  vi.mocked(auditDispatch).mockClear();
  harness.mockLogger.error.mockClear();
  innerDone = false;
  auditReads = 0;
}

function auditRow() {
  expect(auditDispatch).toHaveBeenCalledTimes(1);
  return vi.mocked(auditDispatch).mock.calls[0][0];
}

function catalogueReadLogs() {
  return (harness.mockLogger.error as unknown as { mock: { calls: unknown[][] } }).mock.calls.filter((call) => call[0] === CATALOGUE_READ_LINE);
}

describe('the audit row of a call whose catalogue is healthy (the baseline the failures are read against)', () => {
  test('carries the catalogue service and the class mismatch, and logs no catalogue-read failure', async () => {
    const result = await harness.dispatchResult(forgedClassResult(), { dryRun: true });

    expect(result).toMatchObject({ status: 'dry_run', operation: 'createIntent' });
    expect(auditRow()).toMatchObject({
      outcome: 'dry_run',
      operation: 'createIntent',
      target_service: 'ic-ms',
      operation_class_mismatch: { supplied: 'read', catalogue: expect.any(String) },
    });
    expect(catalogueReadLogs()).toHaveLength(0);
    expect(auditReads).toBe(2);
  });
});

describe('the catalogue cannot be read at audit time', () => {
  test('both reads throw: the row is written with null for both fields and the inner result is returned', async () => {
    const healthy = await harness.dispatchResult(forgedClassResult(), { dryRun: true });
    startNextCall();
    failingAuditReads = new Set([1, 2]);

    const result = await harness.dispatchResult(forgedClassResult(), { dryRun: true });

    expect(result).toEqual(healthy);
    expect(result.status).toBe('dry_run');
    expect(auditRow()).toMatchObject({
      outcome: 'dry_run',
      operation: 'createIntent',
      target_service: null,
      operation_class_mismatch: null,
    });
  });

  test('both reads throw: each failure is logged on its own, with the requestId of the row and the field it feeds', async () => {
    failingAuditReads = new Set([1, 2]);

    await harness.dispatchResult(forgedClassResult(), { dryRun: true });

    const requestId = auditRow().request_id;
    const logs = catalogueReadLogs();
    expect(logs).toHaveLength(2);
    expect(logs.map((call) => (call[2] as { auditField: string }).auditField).sort()).toEqual(['operation_class_mismatch', 'target_service']);
    for (const [, error, data] of logs) {
      expect(error).toBeUndefined();
      expect(data).toMatchObject({ requestId, errorName: 'Error' });
    }
  });

  test('only the target_service read throws: the class mismatch is still recorded', async () => {
    failingAuditReads = new Set([1]);

    const result = await harness.dispatchResult(forgedClassResult(), { dryRun: true });

    expect(result.status).toBe('dry_run');
    expect(auditRow()).toMatchObject({
      target_service: null,
      operation_class_mismatch: { supplied: 'read', catalogue: expect.any(String) },
    });
    expectCanaryLogged(harness.mockLogger as unknown as Logger, CATALOGUE_READ_LINE, { requestId: auditRow().request_id, auditField: 'target_service' });
  });

  test('only the class-mismatch read throws: the target_service is still recorded', async () => {
    failingAuditReads = new Set([2]);

    const result = await harness.dispatchResult(forgedClassResult(), { dryRun: true });

    expect(result.status).toBe('dry_run');
    expect(auditRow()).toMatchObject({ target_service: 'ic-ms', operation_class_mismatch: null });
    expectCanaryLogged(harness.mockLogger as unknown as Logger, CATALOGUE_READ_LINE, {
      requestId: auditRow().request_id,
      auditField: 'operation_class_mismatch',
    });
  });

  test('keeps the exception text out of the result and the audit row', async () => {
    failingAuditReads = new Set([1, 2]);

    const result = await harness.dispatchResult(forgedClassResult(), { dryRun: true });

    expectNoCanaryIn(result);
    expectNoCanaryIn(vi.mocked(auditDispatch).mock.calls);
  });
});

describe('a throw inside the inner function behaves as before', () => {
  test('answers INTERNAL_ERROR with the fixed message, writes the row with the real service, and logs no catalogue-read failure', async () => {
    harness.mockLogger.info.mockImplementation((message: string) => {
      if (message === NO_EXECUTION_LINE) throw canaryError();
    });

    const result = await harness.dispatchResult(harness.postedSignedResult('createIntent', undefined), { dryRun: true });

    const row = auditRow();
    expect(result).toEqual({
      status: 'error',
      error: { code: 'INTERNAL_ERROR', message: `An unexpected error occurred while dispatching the intent (requestId ${row.request_id})` },
    });
    expect(row).toMatchObject({ outcome: 'error', operation: 'createIntent', target_service: 'ic-ms' });
    expect(catalogueReadLogs()).toHaveLength(0);
    expectCanaryLogged(harness.mockLogger as unknown as Logger, 'Dispatch execution failed', { requestId: row.request_id });
  });

  test('a catalogue that cannot be read at all: the inner function answers INTERNAL_ERROR, and the row is still written with that answer', async () => {
    // Built first: the harness reads the catalogue to build a posted result.
    const posted = harness.postedSignedResult('createIntent', undefined);
    getOperationMeta.mockImplementation(() => {
      throw canaryError();
    });

    const result = await harness.dispatchResult(posted, { dryRun: true });

    const row = auditRow();
    expect(result).toEqual({
      status: 'error',
      error: { code: 'INTERNAL_ERROR', message: `An unexpected error occurred while dispatching the intent (requestId ${row.request_id})` },
    });
    expect(row).toMatchObject({ outcome: 'error', target_service: null, operation_class_mismatch: null });
    expectNoCanaryIn(result);
    expectNoCanaryIn(vi.mocked(auditDispatch).mock.calls);
    expect(harness.fetchMock).not.toHaveBeenCalled();
  });
});
