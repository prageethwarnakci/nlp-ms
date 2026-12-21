/**
 * GitHub issue #345 (OpenSpec change bound-mcp-ingest-session-and-query-length, design D8, review finding CR-001):
 * `toolInputForTrace(toolName, args)`, the input a tool span records in place of the arguments.
 *
 * A value the tool will refuse under the #318/#345 limits is replaced by a marker carrying only its length or JSON type,
 * `[refused: 257 characters]` or `[refused: array]`, so no part of it reaches a trace. Values within the limits, other
 * fields and other tools are recorded unchanged, and the arguments themselves are never changed.
 *
 * Each rule is tested at its limit (unchanged) and one above (marker). Every limit is written out.
 */
import { describe, expect, test } from 'vitest';
import { MAX_INTENT_LENGTH, toolInputForTrace } from '../../../src/interfaces/request-limits';
import { MAX_INTENT_LENGTH as INTENT_RESOLUTION_MAX_INTENT_LENGTH, RESOLVE_INTENT_TOOL_NAME } from '../../../src/tools/intent-resolution';
import { DISPATCH_INTENT_TOOL_NAME } from '../../../src/tools/dispatch-intent';
import { KNOWLEDGE_ASK_TOOL_NAME } from '../../../src/tools/knowledge-ask';
import { MANAGE_KNOWLEDGE_TOOL_NAME } from '../../../src/tools/manage-knowledge';
import { VERSION_TOOL_NAME } from '../../../src/tools/version';

const CANARY = 'TRACECANARY';
/** A string of `length` characters that starts with a distinctive substring, so a test can tell whether any of it is kept. */
const valueOf = (length: number): string => `${CANARY}${'v'.repeat(length - CANARY.length)}`;

/** `toolInputForTrace` of `args`, checking that the arguments are left exactly as they were. */
function traced(toolName: string, args: Record<string, unknown>): unknown {
  const before = structuredClone(args);
  const result = toolInputForTrace(toolName, args);
  expect(args).toEqual(before);
  return result;
}

describe('toolInputForTrace is keyed by the registered tool names (#345 D8)', () => {
  test('the names are the ones the tools register under', () => {
    expect([RESOLVE_INTENT_TOOL_NAME, DISPATCH_INTENT_TOOL_NAME, KNOWLEDGE_ASK_TOOL_NAME, MANAGE_KNOWLEDGE_TOOL_NAME]).toEqual([
      'resolveIntent',
      'dispatchIntent',
      'askQueries',
      'manageKnowledge',
    ]);
  });

  test("the intent limit it applies is resolveIntent's, 2,000 characters", () => {
    expect(MAX_INTENT_LENGTH).toBe(2000);
    expect(INTENT_RESOLUTION_MAX_INTENT_LENGTH).toBe(MAX_INTENT_LENGTH);
  });
});

describe.each([RESOLVE_INTENT_TOOL_NAME, DISPATCH_INTENT_TOOL_NAME])('%s: sessionId', (toolName) => {
  test('256 characters: recorded unchanged', () => {
    const args = { sessionId: valueOf(256), intent: 'deploy' };

    expect(traced(toolName, args)).toEqual(args);
  });

  test('257 characters: a marker with its length, and no part of the value', () => {
    const result = traced(toolName, { sessionId: valueOf(257), intent: 'deploy' });

    expect(result).toEqual({ sessionId: '[refused: 257 characters]', intent: 'deploy' });
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  test.each([
    ['an array', [CANARY, 'x'.repeat(300)], '[refused: array]'],
    ['an object', { id: CANARY }, '[refused: object]'],
    ['a number', 42, '[refused: number]'],
    ['a boolean', true, '[refused: boolean]'],
  ])('%s: a marker with its JSON type', (_name, sessionId, marker) => {
    const result = traced(toolName, { sessionId, intent: 'deploy' });

    expect(result).toEqual({ sessionId: marker, intent: 'deploy' });
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  test('null: recorded unchanged', () => {
    expect(traced(toolName, { sessionId: null, intent: 'deploy' })).toEqual({ sessionId: null, intent: 'deploy' });
  });

  test('absent: recorded unchanged, and no sessionId is added', () => {
    const result = traced(toolName, { intent: 'deploy' });

    expect(result).toEqual({ intent: 'deploy' });
    expect(Object.keys(result as object)).toEqual(['intent']);
  });

  test('the other fields are kept, in their places', () => {
    const resolveResult = { verdict: { decision: 'ALLOW' }, nested: [1, 2, 3] };
    const result = traced(toolName, { resolveResult, sessionId: valueOf(300), dryRun: true });

    expect(result).toEqual({ resolveResult, sessionId: '[refused: 300 characters]', dryRun: true });
    expect(Object.keys(result as object)).toEqual(['resolveResult', 'sessionId', 'dryRun']);
  });
});

describe('resolveIntent: intent', () => {
  test('2,000 characters: recorded unchanged', () => {
    const args = { intent: valueOf(2000) };

    expect(traced(RESOLVE_INTENT_TOOL_NAME, args)).toEqual(args);
  });

  test('2,001 characters: a marker with its length, and no part of the text', () => {
    const result = traced(RESOLVE_INTENT_TOOL_NAME, { intent: valueOf(2001), submit: false });

    expect(result).toEqual({ intent: '[refused: 2001 characters]', submit: false });
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  test('an over-long intent and an over-long sessionId: both replaced', () => {
    expect(traced(RESOLVE_INTENT_TOOL_NAME, { intent: valueOf(2001), sessionId: valueOf(257) })).toEqual({
      intent: '[refused: 2001 characters]',
      sessionId: '[refused: 257 characters]',
    });
  });

  test("dispatchIntent's intent-like fields are not subject to the intent limit", () => {
    const args = { intent: valueOf(2001), sessionId: 'abc' };

    expect(traced(DISPATCH_INTENT_TOOL_NAME, args)).toEqual(args);
  });
});

describe.each([KNOWLEDGE_ASK_TOOL_NAME, MANAGE_KNOWLEDGE_TOOL_NAME])('%s: query', (toolName) => {
  test('2,000 characters: recorded unchanged', () => {
    const args = { operation: 'search', query: valueOf(2000), limit: 5 };

    expect(traced(toolName, args)).toEqual(args);
  });

  test('2,001 characters: a marker with its length, and no part of the text', () => {
    const result = traced(toolName, { operation: 'search', query: valueOf(2001), limit: 5 });

    expect(result).toEqual({ operation: 'search', query: '[refused: 2001 characters]', limit: 5 });
    expect(JSON.stringify(result)).not.toContain(CANARY);
  });

  test('a sessionId is not one of its fields: recorded unchanged', () => {
    const args = { query: 'what is a slice', sessionId: valueOf(300) };

    expect(traced(toolName, args)).toEqual(args);
  });
});

describe('anything else is recorded unchanged', () => {
  test.each([VERSION_TOOL_NAME, 'someOtherTool'])('%s: an over-long sessionId, intent or query is not touched', (toolName) => {
    const args = { sessionId: valueOf(300), intent: valueOf(2001), query: valueOf(2001) };

    expect(traced(toolName, args)).toEqual(args);
  });

  test("manageKnowledge's ingest content is not one of these limits: unchanged here (the span's 65,536-character cap bounds it)", () => {
    const args = { operation: 'ingest', uri: 'test:doc.md', content: valueOf(100_000) };

    expect(traced(MANAGE_KNOWLEDGE_TOOL_NAME, args)).toEqual(args);
  });

  test.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'a string'],
    ['a number', 7],
    ['an array', [valueOf(300)]],
  ])('non-object arguments (%s) are returned as they are', (_name, args) => {
    expect(toolInputForTrace(RESOLVE_INTENT_TOOL_NAME, args)).toBe(args);
  });

  test('the result is a copy: changing it leaves the arguments alone', () => {
    const args = { sessionId: valueOf(257), intent: 'deploy' };
    const result = toolInputForTrace(RESOLVE_INTENT_TOOL_NAME, args) as Record<string, unknown>;

    expect(result).not.toBe(args);
    result.intent = 'changed';
    expect(args.intent).toBe('deploy');
    expect(args.sessionId).toBe(valueOf(257));
  });
});
