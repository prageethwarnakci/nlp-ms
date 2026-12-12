/**
 * resolveIntent's dispatch gate: the log entry for a failure to build or sign the confirmation body (GitHub issue #284).
 *
 * OpenSpec change: close-dispatch-target-id-gaps
 * Capability:      dispatch-confirmation-gate
 *
 * The gate's catch logged every throw as 'Dispatch gate failed (DISPATCH_TOKEN_SECRET missing?)'. Since #281 a target id the path
 * builder refuses (TargetIdPathError) lands in the same catch, so the entry pointed an operator at the secret for a problem that
 * has nothing to do with it. The entry now claims no cause, and carries the error's class and message, which do.
 *
 * Harness: the canned knowledge base and the silent logger come from helpers/reasoning-summary-harness.ts. The handler is called
 * directly because the harness's `resolve` always sets the secret, and this file needs it unset.
 */
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));
// The real builder, wrapped so that one test can make it throw the error a refused target id raises.
vi.mock('../../../src/tools/operation-dispatcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/tools/operation-dispatcher.js')>();
  return { ...actual, buildConfirmationBody: vi.fn(actual.buildConfirmationBody) };
});

import { handleResolveIntentTool, type IntentResolutionResult } from '../../../src/tools/intent-resolution.js';
import { buildConfirmationBody, TargetIdPathError } from '../../../src/tools/operation-dispatcher.js';
import { installKb, silentLogger } from './helpers/reasoning-summary-harness.js';
import { MAX_LOGGED_ERROR_NAME_LENGTH, MAX_LOGGED_ERROR_TEXT_LENGTH } from '../../../src/core/unexpected-error.js';

const GATE_FAILED = 'Dispatch gate failed: the confirmation body could not be built or signed';

let savedSecret: string | undefined;

beforeEach(() => {
  savedSecret = process.env.DISPATCH_TOKEN_SECRET;
  process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  vi.mocked(silentLogger.warn).mockClear();
  installKb();
});

afterEach(() => {
  if (savedSecret === undefined) delete process.env.DISPATCH_TOKEN_SECRET;
  else process.env.DISPATCH_TOKEN_SECRET = savedSecret;
});

/** A delete the deterministic path resolves on its own (no AI), so it reaches the gate that signs a confirmation body. */
async function resolveDelete(): Promise<IntentResolutionResult> {
  const response = await handleResolveIntentTool({ intent: 'delete intent int-123' }, null, silentLogger, 'req-gate-log');
  return JSON.parse((response as unknown as { content: Array<{ text: string }> }).content[0].text) as IntentResolutionResult;
}

/** The gate's failure entries, whatever their wording before or after this change. */
function gateFailures(): unknown[][] {
  return vi.mocked(silentLogger.warn).mock.calls.filter(([message]) => String(message).startsWith('Dispatch gate failed'));
}

describe('the dispatch gate names the error it caught, not the secret', () => {
  test('control: with the secret the delete is ready with a token, and nothing is logged as a gate failure', async () => {
    const result = await resolveDelete();

    expect(result.dispatch).toMatchObject({ ready: true, confirmationToken: expect.any(String) });
    expect(gateFailures()).toEqual([]);
  });

  test('without DISPATCH_TOKEN_SECRET: not ready, and the entry carries the real error', async () => {
    delete process.env.DISPATCH_TOKEN_SECRET;

    const result = await resolveDelete();

    expect(result.dispatch).toEqual({ ready: false });
    expect(gateFailures()).toEqual([
      [GATE_FAILED, { errorClass: 'Error', error: expect.stringContaining('DISPATCH_TOKEN_SECRET'), requestId: 'req-gate-log' }],
    ]);
  });

  test('a target id the path builder refuses: not ready, and the entry names TargetIdPathError and its problem class', async () => {
    vi.mocked(buildConfirmationBody).mockImplementationOnce(() => {
      throw new TargetIdPathError('dot_segment');
    });

    const result = await resolveDelete();

    // Not ready and no token. The secret is set, so the not-ready result still carries its signed verdict (issue #237 Phase 2).
    expect(result.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
    expect(gateFailures()).toEqual([
      [GATE_FAILED, { errorClass: 'TargetIdPathError', error: expect.stringContaining('dot_segment'), requestId: 'req-gate-log' }],
    ]);
    expect(JSON.stringify(gateFailures())).not.toContain('DISPATCH_TOKEN_SECRET');
  });
});

// Issue #465: the entry is bounded and redacted like dispatchIntent's matching warning (issue #424). A target id the AI wrote or the
// caller posted can be quoted by the error's text, and its class name is writable, so neither may reach the log verbatim.
describe('the dispatch gate failure entry is bounded, redacted and on one line (issue #465)', () => {
  const HOSTILE_TEXT = `target id https://user:pass@host.example/x Bearer sk-abc123SECRETvalue\nforged log line ${'a'.repeat(5000)}`;

  /** Make the builder throw `thrown` once, resolve the delete, and return the one gate-failure entry's fields. */
  async function failureFieldsFor(thrown: unknown): Promise<Record<string, unknown>> {
    vi.mocked(buildConfirmationBody).mockImplementationOnce(() => {
      throw thrown;
    });
    const result = await resolveDelete();
    // The resolve result is the same as for any refused body: not ready, no token, the signed verdict still attached.
    expect(result.dispatch).toEqual({ ready: false, verdict: expect.any(String) });
    expect(gateFailures()).toHaveLength(1);
    return gateFailures()[0][1] as Record<string, unknown>;
  }

  test('a hostile message is cut, redacted and one line', async () => {
    const fields = await failureFieldsFor(new Error(HOSTILE_TEXT));

    const text = String(fields.error);
    expect(text.length).toBeLessThanOrEqual(MAX_LOGGED_ERROR_TEXT_LENGTH);
    expect(text).toMatch(/\.\.\.\(truncated\)$/);
    expect(text).not.toMatch(/[\r\n]/);
    expect(text).not.toContain('user:pass');
    expect(text).not.toContain('sk-abc123SECRETvalue');
    // Still enough to diagnose: the start of the message survives.
    expect(text).toContain('target id https://***@host.example/x Bearer ***');
    expect(fields).toMatchObject({ errorClass: 'Error', requestId: 'req-gate-log' });
  });

  test('a hostile error name is cut, redacted and one line', async () => {
    const error = new Error('the id cannot be used');
    error.name = `Evil https://user:pass@host.example/x\n${'n'.repeat(1000)}`;

    const fields = await failureFieldsFor(error);

    const name = String(fields.errorClass);
    expect(name.length).toBeLessThanOrEqual(MAX_LOGGED_ERROR_NAME_LENGTH);
    expect(name).not.toMatch(/[\r\n]/);
    expect(name).not.toContain('user:pass');
    expect(fields.error).toBe('the id cannot be used');
  });

  test('a thrown string is bounded and redacted too, and named by its type', async () => {
    const fields = await failureFieldsFor(HOSTILE_TEXT);

    expect(fields.errorClass).toBe('string');
    const text = String(fields.error);
    expect(text.length).toBeLessThanOrEqual(MAX_LOGGED_ERROR_TEXT_LENGTH);
    expect(text).not.toMatch(/[\r\n]/);
    expect(text).not.toContain('user:pass');
    // The text itself is logged (not `undefined`, which is what a `.message` read of a string gives).
    expect(text).toContain('target id https://***@host.example/x');
  });

  test('a normal short message is logged whole, with the same field names', async () => {
    const fields = await failureFieldsFor(new TargetIdPathError('dot_segment'));

    expect(fields).toEqual({
      errorClass: 'TargetIdPathError',
      error: 'The target id cannot fill the request path (dot_segment).',
      requestId: 'req-gate-log',
    });
  });
});
