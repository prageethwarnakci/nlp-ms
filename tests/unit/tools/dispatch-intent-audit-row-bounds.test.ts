/**
 * Dispatch Intent Tool: the identifier columns of the dispatches audit row are bounded (issue #529).
 *
 * OpenSpec change: clean-dispatches-audit-row-values
 * Capability:      bounded-ai-text
 *
 * `request_id` is minted by the service and `target_service` and `outcome` come from the catalogue and the tool's own status, so
 * the three columns a caller or a downstream service can write are `resolution_request_id` (the requestId the caller posts),
 * `operation` (the operation the caller posts) and `downstream_id` (the `id` of the downstream response body). All three are
 * btree-indexed, so an incompressible value over about 2.7 KB fails the insert, and the audit write is fail-open, so the row is lost.
 * buildDispatchAuditData is the mapper that makes the row: pure, so these tests call it directly.
 */

import { describe, test, expect, vi } from 'vitest';
import type { Logger } from '../../../src/core/error-handling';
import { buildDispatchAuditData, type DispatchIntentInput, type DispatchIntentResult } from '../../../src/tools/dispatch-intent';
import type { IntentResolutionResult } from '../../../src/tools/intent-resolution';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() } as unknown as Logger;
const TRAIL = { overrideAccepted: false };
const LONG = 'x'.repeat(5000);
const MESSY = ' a\nb  c ';

type Column = 'resolution_request_id' | 'operation' | 'downstream_id';

/** The row for a call that posted `posted` as its result and got `result` back. */
function rowFor(posted: Record<string, unknown>, result: Partial<DispatchIntentResult> = { status: 'rejected' }) {
  const input = { resolveResult: posted as unknown as IntentResolutionResult } as DispatchIntentInput;
  return buildDispatchAuditData('disp_1_a', input, result as DispatchIntentResult, TRAIL, logger);
}

/** One call per column that carries `value` in that column and nowhere else. */
const CARRIERS: [Column, (value: string) => ReturnType<typeof rowFor>][] = [
  ['resolution_request_id', (value) => rowFor({ requestId: value })],
  ['operation', (value) => rowFor({ operation: { operation: value } })],
  ['downstream_id', (value) => rowFor({}, { status: 'dispatched', response: { status: 201, body: { id: value } } })],
];

describe('buildDispatchAuditData bounds the three caller- or downstream-written identifier columns (#529)', () => {
  test('a real requestId, operation and downstream id are stored as written', () => {
    const row = rowFor(
      { requestId: 'mcp_1784205119638_6f2a6342-a4a5-4e77-b388-4a31dd9cb402', operation: { operation: 'createIntent' } },
      { status: 'dispatched', operation: 'createIntent', response: { status: 201, body: { id: '6f2a6342-a4a5-4e77-b388-4a31dd9cb402' } } }
    );
    expect(row).toMatchObject({
      request_id: 'disp_1_a',
      resolution_request_id: 'mcp_1784205119638_6f2a6342-a4a5-4e77-b388-4a31dd9cb402',
      operation: 'createIntent',
      downstream_id: '6f2a6342-a4a5-4e77-b388-4a31dd9cb402',
      target_service: 'ic-ms',
      outcome: 'dispatched',
    });
  });

  test.each(CARRIERS)('%s is cut to its first 128 characters', (column, carry) => {
    expect(carry(LONG)[column]).toBe(LONG.slice(0, 128));
    expect(carry('y'.repeat(128))[column]).toBe('y'.repeat(128));
  });

  test.each(CARRIERS)('%s is a prefix of what was posted: no trimming, flattening or redaction', (column, carry) => {
    expect(carry(MESSY)[column]).toBe(MESSY);
  });

  test('the mapper hands the downstream response body on whole: it is not an identifier, and the size bound of the JSON columns is the repository\'s (#554)', () => {
    const body = { id: 'int-1', blob: LONG, nested: { list: [LONG] } };
    expect(rowFor({}, { status: 'dispatched', response: { status: 200, body } }).downstream_response).toBe(body);
  });

  test('an absent value stays null, and a value that is not a string is stored as text, not as an object', () => {
    expect(rowFor({})).toMatchObject({ resolution_request_id: null, operation: null, downstream_id: null });
    const row = rowFor({ requestId: 7, operation: { operation: { a: 1 } } });
    expect(typeof row.resolution_request_id).toBe('string');
    expect(typeof row.operation).toBe('string');
  });
});
