/**
 * GitHub issue #409: resolveIntent's 'AI resolution succeeded' info line logged the AI-written `specId` as received.
 *
 * OpenSpec capability: bounded-ai-text (every place AI-written text reaches a log is bounded).
 *
 * The id is only logged there, never compared, so it is cut to the identifier bound AND flattened to one line (the helper's
 * default normalisation), the same treatment the domain-ambiguity warning gives a service type. The numbers (64) are written
 * out on purpose: a test that read the production constant could not catch a change to it. The result must not change: the
 * log line is the only thing that is cut.
 */
import { describe, test, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../src/tools/manage-knowledge.js', () => ({ searchKnowledgeBase: vi.fn() }));
vi.mock('../../../src/db/audit-repository.js', () => ({ auditResolution: vi.fn().mockResolvedValue(undefined) }));

import { AI_SPEC_ID, aiResolved, installKb, nlpMsAnswering, resolve, silentLogger } from './helpers/reasoning-summary-harness.js';

const IDENTIFIER_BOUND = 64;
const SYDNEY = 'create surgical slice in Sydney';
const SUCCESS = 'AI resolution succeeded';

const LOGGER_METHODS = ['debug', 'info', 'warn', 'error', 'fatal'] as const;

/** The metadata of every 'AI resolution succeeded' entry. */
const successMeta = (): Array<Record<string, unknown>> =>
  vi.mocked(silentLogger.info).mock.calls.filter(([message]) => message === SUCCESS).map(([, meta]) => meta as Record<string, unknown>);

/** One AI answer, through the real handler; returns the result and the specId the success line carried. */
async function resolveAnswer(answer: Record<string, unknown>) {
  const result = await resolve(SYDNEY, nlpMsAnswering(answer));
  const [meta, ...rest] = successMeta();
  expect(rest, 'exactly one success line').toEqual([]);
  expect(meta, 'a success line').toBeDefined();
  return { result, logged: meta.specId, meta };
}

/** The same answer with `specId` as the AI wrote it. */
function resolveWith(specId: string) {
  const answer = aiResolved();
  answer.specification = { ...(answer.specification as object), specId };
  return resolveAnswer(answer);
}

beforeEach(() => {
  for (const method of LOGGER_METHODS) vi.mocked(silentLogger[method]).mockClear();
  installKb();
});

describe('the AI-written specId in the success line is bounded', () => {
  test('control: a normal specId is logged as written, with the other fields', async () => {
    const { logged } = await resolveWith(AI_SPEC_ID);

    expect(logged).toBe('ispec-hss-001');
    expect(successMeta()[0]).toMatchObject({ requestId: 'req-reasoning-summary', iterations: 1, confidence: expect.any(Number) });
  });

  test('a specId over the bound is logged cut to at most 64 characters', async () => {
    const { logged } = await resolveWith(`ispec-${'x'.repeat(5000)}`);

    expect(typeof logged).toBe('string');
    expect((logged as string).length).toBeLessThanOrEqual(IDENTIFIER_BOUND);
    expect(logged as string).toMatch(/^ispec-x+/);
  });

  test('a specId with a newline is logged on one line', async () => {
    const { logged } = await resolveWith('ispec-hss-001\nforged log line\r\nsecond');

    expect(logged).not.toMatch(/[\r\n]/);
    expect(logged as string).toContain('ispec-hss-001');
  });

  test('a long multi-line specId is logged on one line and at most 64 characters', async () => {
    const { logged } = await resolveWith('line of AI text\n'.repeat(300));

    expect(logged).not.toMatch(/[\r\n]/);
    expect((logged as string).length).toBeLessThanOrEqual(IDENTIFIER_BOUND);
  });

  test.each(LOGGER_METHODS)('no %s entry anywhere in the request holds the tail of an over-long specId', async (method) => {
    await resolveWith(`ispec-${'x'.repeat(200)}BEYOND-THE-BOUND-409`);

    expect(JSON.stringify(vi.mocked(silentLogger[method]).mock.calls)).not.toContain('BEYOND-THE-BOUND-409');
  });

  // listIntents is a read the specId presence check exempts (intent-resolution.ts, isExemptReadOrDestructive), so the line fires without one.
  test.each([
    ['absent', undefined],
    ['null', null],
  ])('a %s specId stays absent from the line, not logged as text', async (_name, specId) => {
    const answer = aiResolved({
      operation: { service: 'ic-ms', operation: 'listIntents', operationClass: 'read', inScope: true, confidence: 1, reason: 'list' },
      specification: { specKey: 'k', expressionIri: 'iri', ...(specId === null ? { specId } : {}) },
    });
    const { meta } = await resolveAnswer(answer);

    expect(meta.specId).toBeUndefined();
  });

  test('the result is the same whether or not the line is cut: the specId in the result is not touched by the log bound', async () => {
    const hostile = `ispec-${'x'.repeat(5000)}`;
    const { result } = await resolveWith(hostile);

    // The bound is on the log line only; whatever the result says about the id, it is not the cut log text.
    expect(JSON.stringify(result)).not.toContain('(truncated)');
    expect(result.specification?.specId).toBe(hostile);
  });
});
