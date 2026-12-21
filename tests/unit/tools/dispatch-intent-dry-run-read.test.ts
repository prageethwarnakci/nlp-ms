/**
 * Dispatch Intent Tool: a dry run of a read says it was a dry run (GitHub issue #285).
 *
 * OpenSpec change: summary-uses-catalogue-class-and-dry-run-status
 * Capability:      dispatch-confirmation-gate
 *
 * dispatchRead ignored `dryRun` and answered `status: "dispatched"` for a request that nothing sends; dispatchIntent handed that
 * back unchanged and wrote `outcome: 'dispatched'` to the audit row. These tests drive the real handler with `fetch` stubbed and
 * `auditDispatch` mocked, and read the tool result, the stub and the row. The real-read rows pass before and after the change.
 */

import { describe, test, expect, vi } from 'vitest';
import { handleDispatchIntentTool } from '../../../src/tools/dispatch-intent';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';
import { getOperationMeta } from '../../../src/tools/operation-catalogue';
import { auditDispatch } from '../../../src/db/audit-repository';
import { fetchMock, mockLogger, useDispatchHarness, withVerdict } from './helpers/dispatch-intent-harness';

// The dispatch audit write is mocked: the row it receives is what these tests read, and no Postgres is reached.
vi.mock('../../../src/db/audit-repository', () => ({ auditDispatch: vi.fn(async () => undefined) }));

const BASE = '/intentManagement/v5';

useDispatchHarness({
  DISPATCH_TOKEN_SECRET: 'test-secret-123',
  IC_MS_BASE_URL: 'http://ic-ms:3000',
  IC_MS_BEARER_TOKEN: 'test-bearer-token',
  ID_MS_BASE_URL: 'http://id-ms:4000',
  ID_MS_BEARER_TOKEN: 'id-ms-token',
});

/** [operation, the target a caller posts, the path its request has]: one read of each shape (list, by id, by draft id). */
const READS = [
  ['listIntents', undefined, `${BASE}/intent`],
  ['getIntent', { intentId: 'int-4821' }, `${BASE}/intent/int-4821`],
  ['listSpecifications', undefined, `${BASE}/intentSpecification`],
  ['getSpecification', { specId: 'ispec-1' }, `${BASE}/intentSpecification/ispec-1`],
  ['getDraft', { draftId: 'draft-9' }, `${BASE}/intentSpecification/draft/draft-9`],
] as const;

/** A resolve result for a catalogue read, as a caller posts it back to dispatchIntent. */
function postedRead(operation: string, target: unknown, ready: boolean): IntentResolutionResult {
  const meta = getOperationMeta(operation as never)!;
  return {
    resolved: true,
    operation: { service: meta.service, operation, operationClass: meta.safetyClass, inScope: true, confidence: 0.9, reason: 'defined', ...(target ? { target } : {}) },
    dispatch: { ready },
    requestBody: {},
  } as unknown as IntentResolutionResult;
}

const lastRow = () => vi.mocked(auditDispatch).mock.calls.at(-1)![0];

describe('a dry run of a read reports dry_run (issue #285)', () => {
  test.each(READS)('%s: dry_run, the GET that would be sent, no response, nothing fetched, and the audit row says dry_run', async (operation, target, path) => {
    const result = await handleDispatchIntentTool(null, mockLogger, { resolveResult: postedRead(operation, target, true), dryRun: true });

    expect(result).toMatchObject({ status: 'dry_run', operation, operationClass: 'read', reason: 'READ_DRY_RUN', request: { method: 'GET', path } });
    expect(result.request?.headers.Authorization).toBeUndefined();
    expect(result.response).toBeUndefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastRow()).toMatchObject({ operation, outcome: 'dry_run', http_status: null, downstream_response: null, request_path: path });
  });

  test.each(READS)('%s under an override on a result that is not ready: dry_run as well, and the override is still recorded', async (operation, target, path) => {
    // Since issue #237 Phase 2 an override is accepted only on a signed verdict whose holds it can lift: an inferred operation.
    const notReady = withVerdict(postedRead(operation, target, false), { withheld: ['OPERATION_INFERRED'] });
    const result = await handleDispatchIntentTool(null, mockLogger, { resolveResult: notReady, dryRun: true, override: true });

    expect(result).toMatchObject({ status: 'dry_run', request: { method: 'GET', path } });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(lastRow()).toMatchObject({ outcome: 'dry_run', override_accepted: true, posted_dispatch_ready: false, request_path: path });
  });

  test.each(READS)('%s, not a dry run: dispatched, fetched once with a GET, and the audit row says dispatched (unchanged)', async (operation, target, path) => {
    // Readiness comes only from a signed verdict (issue #237 Phase 2).
    const result = await handleDispatchIntentTool(null, mockLogger, { resolveResult: withVerdict(postedRead(operation, target, true)) });

    expect(result.status).toBe('dispatched');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toMatch(new RegExp(`${path.replace(/[/]/g, '\\/')}$`));
    expect(fetchMock.mock.calls[0][1]?.method).toBe('GET');
    expect(lastRow()).toMatchObject({ operation, outcome: 'dispatched', http_status: 200, request_path: path });
  });

  test('a dry run of a write is still dry_run (unchanged)', async () => {
    const write = { resolved: true, operation: { service: 'ic-ms', operation: 'createIntent', operationClass: 'create', inScope: true, confidence: 0.9, reason: 'defined' }, dispatch: { ready: false }, requestBody: { name: 'x' } };
    const result = await handleDispatchIntentTool(null, mockLogger, { resolveResult: write as unknown as IntentResolutionResult, dryRun: true });

    expect(result.status).toBe('dry_run');
    expect(lastRow()).toMatchObject({ outcome: 'dry_run' });
  });
});
