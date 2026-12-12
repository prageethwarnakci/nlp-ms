/**
 * dispatchIntent mints the id of its audit row with the shared request-id helper, so no two dispatches share one
 * (GitHub issue #433).
 *
 * `handleDispatchIntentTool` used to mint `dispatches.request_id` with `Math.random().toString(36).substring(7)`: a short
 * base-36 string with no time part. `dispatches.request_id` has a unique index (migrations/002_create_dispatches_table.sql)
 * and the audit write fails open, so two dispatches that drew the same string left one of them without an audit row, and
 * only a warning said so. The id is now `disp_<milliseconds>_<uuid v4>` from `generateRequestId('disp')`
 * (src/core/request-id.ts): 55 characters, the longest the helper's other ids are. The prefix is `disp`, not `dispatch`,
 * because `dispatch_` + 13 digits + `_` + a 36-character UUID is 59 characters.
 *
 * Nothing reads `dispatches.request_id` by value: the audit endpoints filter on `resolution_request_id`, which is the id of
 * the resolve call that came with the posted result, and that value is not touched. The column is TEXT with no length limit.
 *
 * Positive cases: the shape, the 55-character bound, the call to the helper, the logged and the audited id being one id, the
 * link to the resolve call kept. Negative cases: many ids minted in one frozen millisecond are distinct, and so are ids minted
 * while `Math.random` always answers the same number (which made every old id equal); an id is never the old base-36 shape,
 * and a call refused before anything is sent still gets its own well-formed id.
 *
 * `auditDispatch` is mocked: the row it is handed is the observation, and no Postgres is reached.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/db/audit-repository', () => ({
  auditDispatch: vi.fn(async () => undefined),
  auditResolution: vi.fn(async () => undefined),
}));

// The helper stays real; the mock only records how the handler calls it.
vi.mock('../../../src/core/request-id', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/core/request-id')>();
  return { ...actual, generateRequestId: vi.fn(actual.generateRequestId) };
});

import type { Logger } from '../../../src/core/error-handling';
import { generateRequestId } from '../../../src/core/request-id';
import { auditDispatch } from '../../../src/db/audit-repository';
import { handleDispatchIntentTool, type DispatchIntentInput } from '../../../src/tools/dispatch-intent';
import * as harness from './helpers/dispatch-intent-harness';

harness.useDispatchHarness(harness.TWO_SERVICE_ENV);

const FROZEN_MS = Date.parse('2031-01-02T03:04:05.678Z');
const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const DISPATCH_ID = new RegExp(`^disp_${FROZEN_MS}_${UUID_V4}$`);
/** A Kubernetes label value: at most 63 characters of `[A-Za-z0-9_.-]`, beginning and ending with an alphanumeric. */
const LABEL_VALUE = /^[A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/;
/** The bound the issue sets, and the length of the longest id the helper mints (`rest_` or `disp_`, 13 digits, a UUID). */
const MAX_ID_LENGTH = 55;
/** What `Math.random().toString(36).substring(7)` gave: a few base-36 characters, nothing else. */
const OLD_BASE36_ID = /^[0-9a-z]{1,12}$/;
const RESOLVE_REQUEST_ID = 'resolve-req-433';

const auditMock = vi.mocked(auditDispatch);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: FROZEN_MS });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** One dry-run dispatch of a signed result: it reaches the audit write and sends nothing. */
async function dryRunDispatch(resolveRequestId?: string): Promise<void> {
  const signed = harness.postedSignedResult('createIntent', undefined);
  await harness.dispatchResult(resolveRequestId ? ({ ...signed, requestId: resolveRequestId } as typeof signed) : signed, { dryRun: true });
}

function auditedRequestIds(): string[] {
  return auditMock.mock.calls.map(([row]) => row.request_id);
}

describe('the id of a dispatch audit row', () => {
  test('is disp_<milliseconds>_<uuid v4>', async () => {
    await dryRunDispatch();

    expect(auditMock).toHaveBeenCalledTimes(1);
    expect(auditedRequestIds()[0]).toMatch(DISPATCH_ID);
  });

  test('is at most 55 characters and a legal Kubernetes label value, as every other request id is', async () => {
    await dryRunDispatch();

    const id = auditedRequestIds()[0];
    expect(id.length).toBeLessThanOrEqual(MAX_ID_LENGTH);
    expect(id).toMatch(LABEL_VALUE);
  });

  test("is minted by generateRequestId('disp'), once per call, and is what the audit row carries", async () => {
    const helper = vi.mocked(generateRequestId);
    helper.mockImplementationOnce((prefix: string) => `${prefix}_HELPER_ANSWER`);

    await dryRunDispatch();

    expect(helper).toHaveBeenCalledTimes(1);
    expect(helper).toHaveBeenCalledWith('disp');
    expect(auditedRequestIds()).toEqual(['disp_HELPER_ANSWER']);
  });

  test('is the id the log lines of the call carry', async () => {
    // A call with no resolve result is refused with a warn line naming the call's requestId, before anything is sent.
    await handleDispatchIntentTool(null, harness.mockLogger as unknown as Logger, {} as DispatchIntentInput);

    expect(harness.mockLogger.warn).toHaveBeenCalledWith('Dispatch called without operation', { requestId: auditedRequestIds()[0] });
  });

  test('is not the id of the resolve call it is correlated with, and that correlation is kept', async () => {
    await dryRunDispatch(RESOLVE_REQUEST_ID);

    const [row] = auditMock.mock.calls[0];
    expect(row.resolution_request_id).toBe(RESOLVE_REQUEST_ID);
    expect(row.request_id).toMatch(DISPATCH_ID);
    expect(row.request_id).not.toBe(RESOLVE_REQUEST_ID);
  });
});

describe('ids of dispatches that run close together', () => {
  test('are all different when 500 dispatches run in one frozen millisecond', async () => {
    for (let call = 0; call < 500; call++) await dryRunDispatch();

    const ids = auditedRequestIds();
    expect(ids).toHaveLength(500);
    expect(new Set(ids).size).toBe(500);
    for (const id of ids) expect(id).toMatch(DISPATCH_ID);
  });

  test('are all different when Math.random answers one number every time (the old id was then the same for every dispatch)', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.123456789);

    for (let call = 0; call < 50; call++) await dryRunDispatch();

    const ids = auditedRequestIds();
    expect(ids).toHaveLength(50);
    expect(new Set(ids).size).toBe(50);
  });

  test('are all different when dispatches overlap, 100 started together', async () => {
    await Promise.all(Array.from({ length: 100 }, () => dryRunDispatch()));

    const ids = auditedRequestIds();
    expect(ids).toHaveLength(100);
    expect(new Set(ids).size).toBe(100);
  });
});

describe('ids of calls that are refused', () => {
  test('are never the old base-36 shape, whether the call is dispatched in dry-run or refused before anything is sent', async () => {
    await dryRunDispatch();
    await handleDispatchIntentTool(null, harness.mockLogger as unknown as Logger, {} as DispatchIntentInput);
    await handleDispatchIntentTool(null, harness.mockLogger as unknown as Logger, { resolveResult: undefined, dryRun: 'yes' } as unknown as DispatchIntentInput);

    const ids = auditedRequestIds();
    expect(ids).toHaveLength(3);
    for (const id of ids) {
      expect(id).not.toMatch(OLD_BASE36_ID);
      expect(id).toMatch(DISPATCH_ID);
    }
    expect(new Set(ids).size).toBe(3);
    expect(harness.fetchMock).not.toHaveBeenCalled();
  });
});
