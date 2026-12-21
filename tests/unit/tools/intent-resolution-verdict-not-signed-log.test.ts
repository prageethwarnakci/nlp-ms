/**
 * resolveIntent: the 'Dispatch verdict not signed' warning bounds the error class it logs (GitHub issue #473).
 *
 * The warning, written when DISPATCH_TOKEN_SECRET cannot be read, logged `error.name` verbatim. A name is writable, so it is cut
 * to MAX_LOGGED_ERROR_NAME_LENGTH, redacted and put on one line, like the sibling warnings of issues #424 and #465. The only thrower
 * today is service-authored, so these cases make the secret reader throw a hostile error to pin the guard.
 *
 * Harness: the canned knowledge base and the silent logger come from helpers/reasoning-summary-harness.ts.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));
// The real reader, wrapped so that a test can make it throw what it likes.
vi.mock('../../../src/tools/confirmation-tokens.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/tools/confirmation-tokens.js')>();
  return { ...actual, getConfirmationSecret: vi.fn(actual.getConfirmationSecret) };
});

import { handleResolveIntentTool, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { getConfirmationSecret } from '../../../src/tools/confirmation-tokens.js';
import { installKb, silentLogger } from './helpers/reasoning-summary-harness.js';
import { MAX_LOGGED_ERROR_NAME_LENGTH } from '../../../src/core/unexpected-error.js';

const NOT_SIGNED = 'Dispatch verdict not signed: no result can be dispatched without the token secret';

beforeEach(() => {
  vi.mocked(silentLogger.warn).mockClear();
  vi.mocked(getConfirmationSecret).mockReset();
  installKb();
});

/** Make the secret reader throw `thrown` on every call, resolve a delete, and return the entries of the not-signed warning. */
async function notSignedEntries(thrown: unknown): Promise<{ result: IntentResolutionResult; entries: unknown[][] }> {
  vi.mocked(getConfirmationSecret).mockImplementation(() => {
    throw thrown;
  });
  const response = await handleResolveIntentTool({ intent: 'delete intent int-123' }, null, silentLogger, 'req-verdict-log');
  const result = JSON.parse((response as unknown as { content: Array<{ text: string }> }).content[0].text) as IntentResolutionResult;
  return { result, entries: vi.mocked(silentLogger.warn).mock.calls.filter(([message]) => message === NOT_SIGNED) };
}

describe('the not-signed warning bounds the error class (issue #473)', () => {
  test('a normal error: the class is logged whole, the field names are unchanged, and nothing is signed', async () => {
    const { result, entries } = await notSignedEntries(new Error('DISPATCH_TOKEN_SECRET environment variable not set'));

    expect(result.dispatch).toEqual({ ready: false });
    expect(entries).toEqual([[NOT_SIGNED, { requestId: 'req-verdict-log', errorClass: 'Error' }]]);
  });

  test('a hostile name is cut, redacted and one line', async () => {
    const error = new Error('no secret');
    error.name = `Evil https://user:pass@host.example/x Bearer sk-abc123SECRETvalue\nforged log line ${'n'.repeat(1000)}`;

    const { result, entries } = await notSignedEntries(error);

    expect(result.dispatch).toEqual({ ready: false });
    expect(entries).toHaveLength(1);
    const name = String((entries[0][1] as Record<string, unknown>).errorClass);
    expect(name.length).toBeLessThanOrEqual(MAX_LOGGED_ERROR_NAME_LENGTH);
    expect(name).not.toMatch(/[\r\n]/);
    expect(name).not.toContain('user:pass');
    expect(name).not.toContain('sk-abc123SECRETvalue');
    expect(name).toContain('Evil');
  });

  test('an error whose name getter throws is still logged, as Error, and the result is the same', async () => {
    const error = new Error('no secret');
    Object.defineProperty(error, 'name', { get: () => { throw new Error('name getter'); } });

    const { result, entries } = await notSignedEntries(error);

    expect(result.dispatch).toEqual({ ready: false });
    expect(entries).toEqual([[NOT_SIGNED, { requestId: 'req-verdict-log', errorClass: 'Error' }]]);
  });

  test('a thrown non-Error is named by its type, never quoted', async () => {
    const { entries } = await notSignedEntries('Bearer sk-abc123SECRETvalue\nforged');

    expect(entries).toEqual([[NOT_SIGNED, { requestId: 'req-verdict-log', errorClass: 'string' }]]);
  });
});
