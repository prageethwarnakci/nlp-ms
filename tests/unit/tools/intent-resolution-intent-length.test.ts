/**
 * GitHub issue #318 (OpenSpec change cap-request-body-and-intent-length, design D3-D5): resolveIntent refuses an intent
 * longer than 2,000 characters with the API's "rephrase" error, before anything reads it.
 *
 * Every case runs through the real handler, so the check is proven to sit before the log line, the AI, the knowledge-base
 * searches and the audit row. The MCP tool and the REST route both call this handler; the HTTP-level cases are in
 * tests/unit/interfaces/request-input-limits-http.test.ts.
 *
 * The importing rules of the harness hold: the two modules it drives are mocked before it is imported.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { z } from 'zod';
import { auditResolution } from '../../../src/db/audit-repository.js';
import { searchKnowledgeBase } from '../../../src/tools/manage-knowledge.js';
import {
  handleResolveIntentTool,
  MAX_INTENT_LENGTH,
  RESOLVE_INTENT_TOOL_INPUT_SCHEMA,
  type IntentResolutionResult,
} from '../../../src/tools/intent-resolution.js';
import { aiResolved, installKb, nlpMsAnswering, silentLogger } from './helpers/reasoning-summary-harness.js';
import { CANDIDATE_INTENT, callsOf, expectInNoSink, expectSchemaValid, runCapturing } from './helpers/operation-candidates-harness.js';

/** Written out, not read from the module: a test that read the production limit could not catch a change to it. */
const LIMIT = 2000;
const CANARY = 'INTENTLENGTHCANARY';

/** A real request padded with one repeated word to exactly `length` characters; it carries the canary. */
function intentOfLength(length: number, pad = 'x'): string {
  const head = `${CANDIDATE_INTENT} ${CANARY} `;
  return `${head}${pad.repeat(length - head.length)}`;
}

const tooLongResult = (length: number) => ({
  resolved: false,
  refinementNeeded: true,
  dispatch: { ready: false },
  errors: [
    {
      code: 'VALIDATION_FAILED',
      reason: 'INTENT_TOO_LONG',
      message: `The intent is ${length} characters long; at most ${LIMIT} are accepted. Please shorten it.`,
      httpStatus: 422,
    },
  ],
});

const reasonsOf = (result: IntentResolutionResult): string[] => (result.errors ?? []).map((error) => error.reason);

async function callHandler(args: Record<string, unknown>): Promise<{ result: IntentResolutionResult; structured: unknown }> {
  process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  const response = await handleResolveIntentTool(args as never, nlpMsAnswering(aiResolved()), silentLogger, 'req-intent-length');
  const wrapped = response as unknown as { content: Array<{ text: string }>; structuredContent: unknown };
  return { result: JSON.parse(wrapped.content[0].text) as IntentResolutionResult, structured: wrapped.structuredContent };
}

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

describe('resolveIntent refuses an intent over 2,000 characters (#318)', () => {
  test('the limit is 2,000 characters', () => {
    expect(MAX_INTENT_LENGTH).toBe(LIMIT);
  });

  test('a 2,001-character intent gets the INTENT_TOO_LONG result, which passes the output schema', async () => {
    const run = await runCapturing(intentOfLength(LIMIT + 1), nlpMsAnswering(aiResolved()));

    expect(run.response).toEqual({ ...tooLongResult(LIMIT + 1), requestId: 'req-reasoning-summary' });
    expectSchemaValid(run.response);
  });

  test('nothing reads the refused intent: no AI call, no knowledge-base search, no audit row, no log of its text', async () => {
    const run = await runCapturing(intentOfLength(LIMIT + 1), nlpMsAnswering(aiResolved()));

    expect(callsOf((run.nlpMs.ai as unknown as { toolLoop: unknown }).toolLoop)).toEqual([]);
    expect(callsOf(searchKnowledgeBase)).toEqual([]);
    expect(callsOf(auditResolution)).toEqual([]);
    expectInNoSink(run, [CANARY]);
    expect(callsOf(silentLogger.warn)).toContainEqual([
      'Intent rejected: too long',
      { requestId: 'req-reasoning-summary', intentLength: LIMIT + 1, maxLength: LIMIT },
    ]);
  });

  test('the caller\'s sessionId and the requestId are echoed, in the text and in structuredContent alike', async () => {
    const { result, structured } = await callHandler({ intent: intentOfLength(LIMIT + 1), sessionId: 'session-318' });

    expect(result).toEqual({ ...tooLongResult(LIMIT + 1), requestId: 'req-intent-length', sessionId: 'session-318' });
    expect(structured).toEqual(result);
  });

  test('surrounding whitespace counts: the intent is measured as received, not trimmed', async () => {
    const padded = `${CANDIDATE_INTENT}${' '.repeat(LIMIT + 1 - CANDIDATE_INTENT.length)}`;
    const { result } = await callHandler({ intent: padded });

    expect(result).toMatchObject(tooLongResult(LIMIT + 1));
  });

  test('a much longer intent gets the same result with its own length', async () => {
    const { result } = await callHandler({ intent: intentOfLength(1_000_000) });

    expect(result).toMatchObject(tooLongResult(1_000_000));
  });
});

describe('every intent within the limit is resolved as before (#318)', () => {
  test('an intent of exactly 2,000 characters is resolved by the AI and the deterministic path, and audited', async () => {
    const run = await runCapturing(intentOfLength(LIMIT), nlpMsAnswering(aiResolved()));

    expect(reasonsOf(run.response)).not.toContain('INTENT_TOO_LONG');
    expect(run.response.resolved).toBe(true);
    expect(callsOf((run.nlpMs.ai as unknown as { toolLoop: unknown }).toolLoop)).toHaveLength(1);
    expect(callsOf(searchKnowledgeBase).length).toBeGreaterThan(0);
    expect(callsOf(auditResolution)).toHaveLength(1);
  });

  test.each([
    ['no intent', {}],
    ['an intent that is not a string, of 2,001 entries', { intent: Array.from({ length: LIMIT + 1 }, () => 'a') }],
  ])('%s keeps the existing missing-intent guidance, not INTENT_TOO_LONG', async (_name, args) => {
    const { result } = await callHandler(args);

    expect(reasonsOf(result)).not.toContain('INTENT_TOO_LONG');
    expect(result).toMatchObject({
      resolved: false,
      refinementNeeded: true,
      guidance: 'The `intent` field is required and must be a non-empty string.',
    });
  });

  test('RESOLVE_INTENT_TOOL_INPUT_SCHEMA is unchanged: it still accepts any non-empty intent, so MCP clients see no new rule', () => {
    const schema = z.object(RESOLVE_INTENT_TOOL_INPUT_SCHEMA);

    expect(schema.safeParse({ intent: 'x'.repeat(LIMIT + 1) }).success).toBe(true);
    expect(schema.safeParse({ intent: '' }).success).toBe(false);
  });
});
