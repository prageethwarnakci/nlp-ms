/**
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length, design D4): resolveIntent refuses a
 * `sessionId` longer than 256 characters with the API's "rephrase" error, beside the intent-length check (#318), before
 * anything reads it. The over-long value is never echoed or logged; its length is.
 *
 * Every case runs through the real handler, so the check is proven to sit before the log line, the AI, the knowledge-base
 * searches and the audit row. The MCP tool and the REST route both call this handler; the HTTP-level cases are in
 * tests/unit/interfaces/request-input-limits-http.test.ts. Sibling of intent-resolution-intent-length.test.ts.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { z } from 'zod';
import { auditResolution } from '../../../src/db/audit-repository.js';
import { searchKnowledgeBase } from '../../../src/tools/manage-knowledge.js';
import { MAX_SESSION_ID_LENGTH } from '../../../src/interfaces/request-limits.js';
import {
  handleResolveIntentTool,
  RESOLVE_INTENT_TOOL_INPUT_SCHEMA,
  type IntentResolutionResult,
} from '../../../src/tools/intent-resolution.js';
import { aiResolved, installKb, nlpMsAnswering, silentLogger } from './helpers/reasoning-summary-harness.js';
import { CANDIDATE_INTENT, callsOf, expectSchemaValid } from './helpers/operation-candidates-harness.js';

/** Written out, not read from the module: a test that read the production limit could not catch a change to it. */
const LIMIT = 256;
const CANARY = 'SESSIONIDCANARY';
const REQUEST_ID = 'req-session-id-length';

/** A sessionId of exactly `length` characters that carries the canary. */
const sessionIdOfLength = (length: number): string => `${CANARY}-${'s'.repeat(length - CANARY.length - 1)}`;

const sessionIdTooLong = (length: number) => ({
  code: 'VALIDATION_FAILED',
  reason: 'SESSION_ID_TOO_LONG',
  message: `The sessionId is ${length} characters long; at most ${LIMIT} are accepted. Please use a shorter one.`,
  httpStatus: 422,
});

interface Run {
  result: IntentResolutionResult;
  structured: unknown;
  logged: string;
  nlpMs: ReturnType<typeof nlpMsAnswering>;
}

async function resolveWith(args: Record<string, unknown>): Promise<Run> {
  process.env.DISPATCH_TOKEN_SECRET = 'test-secret-123';
  const nlpMs = nlpMsAnswering(aiResolved());
  const response = await handleResolveIntentTool(args as never, nlpMs, silentLogger, REQUEST_ID);
  const wrapped = response as unknown as { content: Array<{ text: string }>; structuredContent: unknown };
  const logged = (['debug', 'info', 'warn', 'error', 'fatal'] as const)
    .flatMap((level) => callsOf(silentLogger[level]).map((call) => JSON.stringify(call)))
    .join('\n');
  return { result: JSON.parse(wrapped.content[0].text) as IntentResolutionResult, structured: wrapped.structuredContent, logged, nlpMs };
}

const reasonsOf = (result: IntentResolutionResult): string[] => (result.errors ?? []).map((error) => error.reason);

beforeEach(() => {
  vi.clearAllMocks();
  installKb();
});

describe('resolveIntent refuses a sessionId over 256 characters (#345)', () => {
  test('the limit is 256 characters', () => {
    expect(MAX_SESSION_ID_LENGTH).toBe(LIMIT);
  });

  test('a 257-character sessionId gets SESSION_ID_TOO_LONG, with the requestId and without the sessionId, and passes the output schema', async () => {
    const { result, structured } = await resolveWith({ intent: CANDIDATE_INTENT, sessionId: sessionIdOfLength(LIMIT + 1) });

    expect(result).toEqual({
      resolved: false,
      refinementNeeded: true,
      dispatch: { ready: false },
      errors: [sessionIdTooLong(LIMIT + 1)],
      requestId: REQUEST_ID,
    });
    expect(structured).toEqual(result);
    expectSchemaValid(result);
  });

  test('nothing reads the request: no AI call, no knowledge-base search, no audit row, and no log line carries the sessionId', async () => {
    const run = await resolveWith({ intent: CANDIDATE_INTENT, sessionId: sessionIdOfLength(LIMIT + 1) });

    expect(callsOf((run.nlpMs.ai as unknown as { toolLoop: unknown }).toolLoop)).toEqual([]);
    expect(callsOf(searchKnowledgeBase)).toEqual([]);
    expect(callsOf(auditResolution)).toEqual([]);
    expect(run.logged).not.toContain(CANARY);
    expect(JSON.stringify(run.result)).not.toContain(CANARY);
    expect(callsOf(silentLogger.warn)).toContainEqual([
      'Session id rejected: too long',
      { requestId: REQUEST_ID, sessionIdLength: LIMIT + 1, maxLength: LIMIT },
    ]);
  });

  test('the sessionId is measured as received: surrounding whitespace counts', async () => {
    const { result } = await resolveWith({ intent: CANDIDATE_INTENT, sessionId: ` ${'s'.repeat(LIMIT)}` });

    expect(result.errors).toEqual([sessionIdTooLong(LIMIT + 1)]);
  });

  test('a much longer sessionId gets the same result with its own length', async () => {
    const { result } = await resolveWith({ intent: CANDIDATE_INTENT, sessionId: sessionIdOfLength(1_000_000) });

    expect(result.errors).toEqual([sessionIdTooLong(1_000_000)]);
  });

  test('both the intent and the sessionId too long: both errors in one result, no sessionId, nothing runs', async () => {
    const intent = `${CANDIDATE_INTENT} ${'x'.repeat(2001 - CANDIDATE_INTENT.length - 1)}`;
    const run = await resolveWith({ intent, sessionId: sessionIdOfLength(LIMIT + 1) });

    expect(run.result).toEqual({
      resolved: false,
      refinementNeeded: true,
      dispatch: { ready: false },
      errors: [
        {
          code: 'VALIDATION_FAILED',
          reason: 'INTENT_TOO_LONG',
          message: 'The intent is 2001 characters long; at most 2000 are accepted. Please shorten it.',
          httpStatus: 422,
        },
        sessionIdTooLong(LIMIT + 1),
      ],
      requestId: REQUEST_ID,
    });
    expectSchemaValid(run.result);
    expect(callsOf(auditResolution)).toEqual([]);
    expect(run.logged).not.toContain(CANARY);
  });
});

describe('a sessionId within the limit is handled as before (#345)', () => {
  test('a sessionId of exactly 256 characters: the intent is resolved and audited, and the sessionId is echoed', async () => {
    const sessionId = sessionIdOfLength(LIMIT);
    const { result, structured } = await resolveWith({ intent: CANDIDATE_INTENT, sessionId });

    expect(reasonsOf(result)).not.toContain('SESSION_ID_TOO_LONG');
    expect(result.resolved).toBe(true);
    expect(result.sessionId).toBe(sessionId);
    expect(structured).toMatchObject({ sessionId });
    expect(callsOf(auditResolution)).toHaveLength(1);
    expect(callsOf(auditResolution)[0][0]).toMatchObject({ session_id: sessionId });
  });

  test('a sessionId of 256 characters with an over-long intent: INTENT_TOO_LONG alone, and the sessionId is echoed as before', async () => {
    const sessionId = sessionIdOfLength(LIMIT);
    const intent = `${CANDIDATE_INTENT} ${'x'.repeat(2001 - CANDIDATE_INTENT.length - 1)}`;
    const { result } = await resolveWith({ intent, sessionId });

    expect(reasonsOf(result)).toEqual(['INTENT_TOO_LONG']);
    expect(result.sessionId).toBe(sessionId);
  });

  test('RESOLVE_INTENT_TOOL_INPUT_SCHEMA is unchanged: it still accepts any string sessionId, so MCP clients see no new rule', () => {
    const schema = z.object(RESOLVE_INTENT_TOOL_INPUT_SCHEMA);

    expect(schema.safeParse({ intent: 'x', sessionId: 's'.repeat(LIMIT + 1) }).success).toBe(true);
  });
});

/**
 * Design D7 (audit M2): over REST the body is not parsed against the input schema, so a sessionId can be any JSON value.
 * One that is present and neither a string nor null skipped the length check above and reached the log line, the echo
 * and the audit session_id. It is now refused at the same point with reason SESSION_ID_INVALID. `null` and an absent
 * sessionId keep today's handling.
 */
describe('resolveIntent refuses a sessionId that is neither a string nor null (#345 D7)', () => {
  const sessionIdInvalid = {
    code: 'VALIDATION_FAILED',
    reason: 'SESSION_ID_INVALID',
    message: 'sessionId must be a string.',
    httpStatus: 422,
  };

  test.each([
    ['an array', [CANARY, 's'.repeat(LIMIT + 1)], 'array'],
    ['an object', { id: CANARY }, 'object'],
    ['a number', 12345, 'number'],
    ['true', true, 'boolean'],
    ['false', false, 'boolean'],
    ['0', 0, 'number'],
  ])('%s gets SESSION_ID_INVALID, with the requestId and without the sessionId, and passes the output schema', async (_name, sessionId, type) => {
    const { result, structured } = await resolveWith({ intent: CANDIDATE_INTENT, sessionId });

    expect(result).toEqual({
      resolved: false,
      refinementNeeded: true,
      dispatch: { ready: false },
      errors: [sessionIdInvalid],
      requestId: REQUEST_ID,
    });
    expect(structured).toEqual(result);
    expectSchemaValid(result);
    expect(callsOf(silentLogger.warn)).toContainEqual(['Session id rejected: not a string', { requestId: REQUEST_ID, sessionIdType: type }]);
  });

  test('nothing reads the request: no AI call, no knowledge-base search, no audit row, and no log line carries the value', async () => {
    const run = await resolveWith({ intent: CANDIDATE_INTENT, sessionId: { id: CANARY, more: [CANARY] } });

    expect(callsOf((run.nlpMs.ai as unknown as { toolLoop: unknown }).toolLoop)).toEqual([]);
    expect(callsOf(searchKnowledgeBase)).toEqual([]);
    expect(callsOf(auditResolution)).toEqual([]);
    expect(run.logged).not.toContain(CANARY);
    expect(JSON.stringify(run.result)).not.toContain(CANARY);
  });

  test('with an over-long intent too: both errors in one result, nothing runs', async () => {
    const intent = `${CANDIDATE_INTENT} ${'x'.repeat(2001 - CANDIDATE_INTENT.length - 1)}`;
    const run = await resolveWith({ intent, sessionId: [CANARY] });

    expect(reasonsOf(run.result)).toEqual(['INTENT_TOO_LONG', 'SESSION_ID_INVALID']);
    expect(run.result.sessionId).toBeUndefined();
    expectSchemaValid(run.result);
    expect(callsOf(auditResolution)).toEqual([]);
    expect(run.logged).not.toContain(CANARY);
  });

  test('a null sessionId is handled as today: resolved, audited with session_id null, and no sessionId in the result', async () => {
    const { result } = await resolveWith({ intent: CANDIDATE_INTENT, sessionId: null });

    expect(reasonsOf(result)).not.toContain('SESSION_ID_INVALID');
    expect(result.resolved).toBe(true);
    expect(result).not.toHaveProperty('sessionId');
    expect(callsOf(auditResolution)).toHaveLength(1);
    expect(callsOf(auditResolution)[0][0]).toMatchObject({ session_id: null });
  });

  test('an absent sessionId is handled as today: resolved and audited with session_id null', async () => {
    const { result } = await resolveWith({ intent: CANDIDATE_INTENT });

    expect(reasonsOf(result)).not.toContain('SESSION_ID_INVALID');
    expect(result.resolved).toBe(true);
    expect(callsOf(auditResolution)[0][0]).toMatchObject({ session_id: null });
  });

  test('an empty string is a string: not SESSION_ID_INVALID', async () => {
    const { result } = await resolveWith({ intent: CANDIDATE_INTENT, sessionId: '' });

    expect(reasonsOf(result)).not.toContain('SESSION_ID_INVALID');
    expect(result.resolved).toBe(true);
  });
});
