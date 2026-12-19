/**
 * Unit Tests: what a caller gets for an ingest the server refuses because it is already waiting on the most ingest Jobs it allows (GitHub
 * issue #621, OpenSpec change cap-concurrent-ingest-jobs, design D4; capability knowledge-ingestion-job-wait, requirement "An ingest
 * refused for the cap is a controlled, retryable error").
 *
 * The code is INGEST_BUSY, the fixed message names `knowledge.ingestionJob.maxConcurrent` and holds no part of the request, and the
 * numbers are `maxConcurrent` and `retryAfterSeconds`, whole numbers only. In every layer:
 *   - `classifyIngestFailure` maps it to 503 and passes on the two numbers and nothing else of the result;
 *   - `manageKnowledge` returns `{ success: false, error: { message, code, operation: 'ingest', maxConcurrent, retryAfterSeconds } }`
 *     and writes one warning with the request id and the two numbers;
 *   - `POST` and `PUT /api/v1/knowledge` answer 503 with `Retry-After`, and the OpenAPI document of both lists the code beside
 *     PLUGIN_UNAVAILABLE.
 * The last describe runs the real runner and counter behind the real REST router, with a cap of 1.
 *
 * The code, the status, the header and the message are written out, not read from the modules, so a change fails here.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/knowledge-ingestion-job.js', () => ({
  runKnowledgeIngestionJob: vi.fn(),
}));

import {
  classifyIngestFailure,
  INGEST_BUSY,
  INGEST_BUSY_DETAIL_KEYS,
  INGEST_BUSY_MESSAGE,
  INGEST_BUSY_RETRY_AFTER_SECONDS,
} from '../../../src/core/knowledge-ingest-conflict.js';
import { KnowledgeIngestionBusyError, KnowledgeIngestionJobError } from '../../../src/core/knowledge-ingestion-job-error.js';
import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry.js';
import { runKnowledgeIngestionJob } from '../../../src/core/knowledge-ingestion-job.js';
import { OpenApiGenerator } from '../../../src/interfaces/openapi-generator.js';
import { RestRouteRegistry } from '../../../src/interfaces/rest-route-registry.js';
import { RestToolRegistry } from '../../../src/interfaces/rest-registry.js';
import { registerAllRoutes } from '../../../src/interfaces/routes/index.js';
import { KnowledgeIngestBusyErrorSchema } from '../../../src/interfaces/schemas/index.js';
import { handleManageKnowledgeTool } from '../../../src/tools/manage-knowledge.js';
import { routerAnswer, routerLogger, type RouterAnswer } from '../interfaces/helpers/rest-router-harness.js';

const FIXED_MESSAGE =
  'The server is already running the most knowledge ingests it allows at once (knowledge.ingestionJob.maxConcurrent). ' +
  'Nothing was stored and no Job was created; retry the ingest after a short wait.';
const URI_CANARY = 'BUSYURICANARY';
const CONTENT_CANARY = 'BUSYCONTENTCANARY';
const URI = `https://github.com/test-org/test-repo/blob/main/docs/${URI_CANARY}-${'u'.repeat(500)}.md`;
const CONTENT = `${CONTENT_CANARY} A document long enough to pass the fifty-character content minimum for an ingest.`;
const BUSY_DETAILS = { maxConcurrent: 4, retryAfterSeconds: 30 };

// ---------------------------------------------------------------------------------------------------------------------------
// The code, the error and classifyIngestFailure
// ---------------------------------------------------------------------------------------------------------------------------

describe('the code, the fixed message and the error class', () => {
  test('are the public contract: these exact strings and numbers', () => {
    expect(INGEST_BUSY).toBe('INGEST_BUSY');
    expect(INGEST_BUSY_RETRY_AFTER_SECONDS).toBe(30);
    expect(INGEST_BUSY_MESSAGE).toBe(FIXED_MESSAGE);
    expect([...INGEST_BUSY_DETAIL_KEYS]).toEqual(['maxConcurrent', 'retryAfterSeconds']);
  });

  test('the fixed message names the value, says nothing was stored and no Job was created, says to retry, and holds no digit', () => {
    expect(FIXED_MESSAGE).toContain('knowledge.ingestionJob.maxConcurrent');
    expect(FIXED_MESSAGE).toContain('Nothing was stored and no Job was created');
    expect(FIXED_MESSAGE).toContain('retry the ingest');
    expect(FIXED_MESSAGE).not.toMatch(/\d/);
  });

  test('KnowledgeIngestionBusyError is a job error whose code, hardcoded in the class, is the constant', () => {
    const error = new KnowledgeIngestionBusyError(FIXED_MESSAGE, BUSY_DETAILS);

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(KnowledgeIngestionJobError);
    expect(error.name).toBe('KnowledgeIngestionBusyError');
    expect(error.code).toBe(INGEST_BUSY);
    expect(error.message).toBe(FIXED_MESSAGE);
    expect(error.details).toEqual(BUSY_DETAILS);
  });
});

describe('classifyIngestFailure: INGEST_BUSY (#621)', () => {
  const busy = (error: Record<string, unknown> = {}) => ({
    success: false,
    error: { message: 'the result\'s own text', code: 'INGEST_BUSY', operation: 'ingest', ...BUSY_DETAILS, ...error },
  });

  test('is a 503 INGEST_BUSY with the fixed message and the two numbers, not a conflict, and the number of the header', () => {
    expect(classifyIngestFailure(busy())).toEqual({
      conflict: false,
      status: 503,
      code: 'INGEST_BUSY',
      message: FIXED_MESSAGE,
      details: { maxConcurrent: 4, retryAfterSeconds: 30 },
      retryAfterSeconds: 30,
    });
  });

  test('passes on the numbers the result carries, and the header takes the result\'s retryAfterSeconds', () => {
    expect(classifyIngestFailure(busy({ maxConcurrent: 12, retryAfterSeconds: 45 }))).toMatchObject({
      details: { maxConcurrent: 12, retryAfterSeconds: 45 },
      retryAfterSeconds: 45,
    });
  });

  test('echoes nothing else: not the result\'s message, its operation, its uri, a hint or any field it carries', () => {
    const failure = classifyIngestFailure(
      busy({
        message: `HOSTILE ${CONTENT_CANARY}\nsecret=hunter2`,
        uri: URI,
        content: CONTENT,
        hint: 'HOSTILEHINT',
        error: 'HOSTILEERROR',
        extra: { nested: 'HOSTILENESTED' },
      })
    );

    expect(failure.message).toBe(FIXED_MESSAGE);
    expect(failure.details).toEqual(BUSY_DETAILS);
    expect(JSON.stringify(failure)).not.toMatch(/HOSTILE|hunter2|CANARY/);
  });

  test.each<[string, unknown]>([
    ['a decimal', 2.5],
    ['a negative number', -1],
    ['zero', 0],
    ['a number as text', '4'],
    ['not a number', Number.NaN],
    ['infinite', Number.POSITIVE_INFINITY],
    ['past the safe integers', 2 ** 53],
    ['null', null],
  ])('a number that is %s is not passed on, and the header falls back to 30', (_label, value) => {
    const failure = classifyIngestFailure(busy({ maxConcurrent: value, retryAfterSeconds: value }));

    expect(failure).toMatchObject({ status: 503, code: 'INGEST_BUSY', message: FIXED_MESSAGE, retryAfterSeconds: 30 });
    expect(failure.details).toBeUndefined();
  });

  test('one good number is passed on and the bad one is dropped', () => {
    expect(classifyIngestFailure(busy({ maxConcurrent: 'many' })).details).toEqual({ retryAfterSeconds: 30 });
    expect(classifyIngestFailure(busy({ retryAfterSeconds: -5 }))).toMatchObject({ details: { maxConcurrent: 4 }, retryAfterSeconds: 30 });
  });

  test('a result with no numbers at all has no details and the header 30', () => {
    expect(classifyIngestFailure({ success: false, error: { code: 'INGEST_BUSY' } })).toEqual({
      conflict: false,
      status: 503,
      code: 'INGEST_BUSY',
      message: FIXED_MESSAGE,
      details: undefined,
      retryAfterSeconds: 30,
    });
  });

  test.each(['ingest_busy', 'INGEST_BUSY ', ' INGEST_BUSY', 'INGEST_BUSYX', 'BUSY', 5, null])('the code %j is not the code: 500 INGEST_ERROR', (code) => {
    expect(classifyIngestFailure({ success: false, error: { message: 'm', code, ...BUSY_DETAILS } })).toMatchObject({
      conflict: false,
      status: 500,
      code: 'INGEST_ERROR',
    });
  });

  describe('every other failure answers as it did', () => {
    test.each([
      ['a conflict is still 409', { code: 'INGEST_SUPERSEDED', message: 'm' }, { conflict: true, status: 409, code: 'INGEST_SUPERSEDED' }],
      ['INVALID_CONTENT is still 400', { code: 'INVALID_CONTENT', message: 'm', contentLength: 3 }, { conflict: false, status: 400, code: 'INVALID_CONTENT' }],
      ['any other code is still 500 INGEST_ERROR', { code: 'SOMETHING_ELSE', message: 'm' }, { conflict: false, status: 500, code: 'INGEST_ERROR' }],
      ['no code is still 500 INGEST_ERROR', { message: 'm' }, { conflict: false, status: 500, code: 'INGEST_ERROR' }],
    ])('%s, and has no retryAfterSeconds', (_label, error, expected) => {
      const failure = classifyIngestFailure({ success: false, error });

      expect(failure).toMatchObject(expected);
      expect(failure).not.toHaveProperty('retryAfterSeconds');
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// manageKnowledge and REST, with the runner refusing
// ---------------------------------------------------------------------------------------------------------------------------

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const refusal = () => new KnowledgeIngestionBusyError(FIXED_MESSAGE, BUSY_DETAILS);

async function mcpIngest(): Promise<Record<string, unknown>> {
  const response = await handleManageKnowledgeTool({ operation: 'ingest', uri: URI, content: CONTENT } as never, null, logger as never, 'req-busy');
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

async function restIngest(method: 'POST' | 'PUT', body: Record<string, unknown> = { uri: URI, content: CONTENT }): Promise<RouterAnswer> {
  const registry = new RestToolRegistry(routerLogger);
  registry.registerTool({
    name: 'manageKnowledge',
    description: 'manageKnowledge',
    inputSchema: {},
    handler: async (...args: unknown[]) => handleManageKnowledgeTool(args[0] as never, null, routerLogger, args[3] as string),
  });
  return routerAnswer(method, '/api/v1/knowledge', body, {}, registry);
}

/** What the logger of one layer was given, by level, as text. */
const textOf = (calls: unknown[][]) => JSON.stringify(calls);

const originalEnv = process.env;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(runKnowledgeIngestionJob).mockReset();
  vi.mocked(invokePluginTool).mockReset();
  process.env = { ...originalEnv };
  process.env.KNOWLEDGE_INGESTION_MODE = 'job';
  process.env.KNOWLEDGE_DEDUPLICATION_ENABLED = 'false';
  process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
  process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
  process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '2';
  delete process.env.KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT;
  vi.mocked(isPluginInitialized).mockReturnValue(true);
});

afterEach(() => {
  process.env = originalEnv;
});

describe('manageKnowledge returns the refusal as the error object of the ingest (#621)', () => {
  test('{ success: false, error: { message, code, operation, maxConcurrent, retryAfterSeconds } }, flat inside error', async () => {
    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(refusal());

    expect(await mcpIngest()).toEqual({
      success: false,
      error: { message: FIXED_MESSAGE, code: 'INGEST_BUSY', operation: 'ingest', maxConcurrent: 4, retryAfterSeconds: 30 },
    });
  });

  test('it is not answered as the generic job error: no `error` copy of the message, and no requestId text', async () => {
    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(refusal());

    const answer = (await mcpIngest()) as { error: Record<string, unknown> };

    expect(Object.keys(answer.error).sort()).toEqual(['code', 'maxConcurrent', 'message', 'operation', 'retryAfterSeconds']);
  });

  test('one warning with the request id and the two numbers, no error log, and nothing of the request in the line or the answer', async () => {
    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(refusal());

    const answer = await mcpIngest();

    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith('Knowledge ingest rejected: ingest Job limit reached', {
      requestId: 'req-busy',
      maxConcurrent: 4,
      retryAfterSeconds: 30,
    });
    expect(logger.error).not.toHaveBeenCalled();
    expect(textOf(logger.warn.mock.calls)).not.toMatch(/CANARY/);
    expect(JSON.stringify(answer)).not.toMatch(/CANARY/);
    expect(JSON.stringify(answer)).not.toContain(URI.slice(0, 80));
  });

  test('a job error that is not the refusal is still the generic answer, with no code and no numbers', async () => {
    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(new KnowledgeIngestionJobError('The Job failed.'));

    expect(await mcpIngest()).toEqual({ success: false, error: { message: 'The Job failed.', operation: 'ingest', error: 'The Job failed.' } });
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe('POST and PUT /api/v1/knowledge answer the refusal 503 with Retry-After (#621)', () => {
  test.each(['POST', 'PUT'] as const)('%s: status 503, error.code INGEST_BUSY, error.details the two numbers, Retry-After 30', async (method) => {
    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(refusal());

    const { status, body, headers } = await restIngest(method);

    expect(status).toBe(503);
    expect(body).toMatchObject({
      success: false,
      error: { code: 'INGEST_BUSY', message: FIXED_MESSAGE, details: { maxConcurrent: 4, retryAfterSeconds: 30 } },
    });
    expect(Object.keys((body.error as { details: object }).details).sort()).toEqual(['maxConcurrent', 'retryAfterSeconds']);
    expect(headers['retry-after']).toBe('30');
    expect(headers['content-type']).toBe('application/json');
  });

  test('the answer and the refusal\'s log line hold nothing of the uri or the content', async () => {
    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(refusal());

    const { body } = await restIngest('POST');

    expect(JSON.stringify(body)).not.toMatch(/CANARY/);
    expect(textOf(vi.mocked(routerLogger.warn).mock.calls)).not.toMatch(/CANARY/);
  });

  test.each([
    ['a Job that did not complete: 500', new KnowledgeIngestionJobError('The Job failed.'), 500],
    ['an exception: 500', new Error('plugin said something private'), 500],
  ])('%s, and no Retry-After', async (_label, failure, expected) => {
    vi.mocked(runKnowledgeIngestionJob).mockRejectedValue(failure);

    const { status, headers } = await restIngest('PUT');

    expect(status).toBe(expected);
    expect(headers).not.toHaveProperty('retry-after');
  });

  test('a request that fails its own checks is 400 and has no Retry-After', async () => {
    const { status, headers } = await restIngest('PUT', { uri: URI, content: 'too short' });

    expect(status).toBe(400);
    expect(headers).not.toHaveProperty('retry-after');
    expect(runKnowledgeIngestionJob).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// The OpenAPI document
// ---------------------------------------------------------------------------------------------------------------------------

describe('the OpenAPI document of POST and PUT /api/v1/knowledge lists INGEST_BUSY beside PLUGIN_UNAVAILABLE (#621)', () => {
  interface Operation {
    responses: Record<string, { content?: Record<string, { schema: { $ref?: string } }> }>;
  }
  interface Spec {
    paths: Record<string, Record<string, Operation>>;
    components: { schemas: Record<string, unknown> };
  }
  const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined } as never;

  function generate(): Spec {
    const routes = new RestRouteRegistry(silent);
    registerAllRoutes(routes);
    return new OpenApiGenerator(new RestToolRegistry(silent), silent, {}, routes).generateSpec() as unknown as Spec;
  }

  /** Every `properties.code.const` in the schema, wherever the union put it. */
  function codesIn(schema: unknown): string[] {
    if (Array.isArray(schema)) return schema.flatMap(codesIn);
    if (typeof schema !== 'object' || schema === null) return [];
    const record = schema as Record<string, unknown>;
    const own = (record.properties as { code?: { const?: unknown } } | undefined)?.code?.const;
    return [...(typeof own === 'string' ? [own] : []), ...Object.values(record).flatMap(codesIn)];
  }

  const spec = generate();

  test.each([
    ['post', 'KnowledgePostError503'],
    ['put', 'KnowledgePutError503'],
  ])('%s: the 503 is one schema that holds both codes', (method, schemaName) => {
    const reference = spec.paths['/api/v1/knowledge'][method].responses['503'].content?.['application/json'].schema.$ref;

    expect(reference).toBe(`#/components/schemas/${schemaName}`);
    expect(codesIn(spec.components.schemas[schemaName]).sort()).toEqual(['INGEST_BUSY', 'PLUGIN_UNAVAILABLE']);
    expect(JSON.stringify(spec.components.schemas[schemaName])).toMatch(/maxConcurrent[\s\S]*retryAfterSeconds/);
  });

  test('the other statuses of both routes are as they were: 400, 409 and 500 are listed', () => {
    for (const method of ['post', 'put']) {
      expect(Object.keys(spec.paths['/api/v1/knowledge'][method].responses).sort()).toEqual(['200', '400', '409', '500', '503']);
    }
  });

  const answer = (details?: Record<string, unknown>) => ({
    success: false,
    error: { code: 'INGEST_BUSY', message: FIXED_MESSAGE, ...(details ? { details } : {}) },
    meta: { timestamp: '2026-12-18T00:00:00.000Z', requestId: 'req-1', version: 'v1' },
  });

  test.each([
    ['with its two numbers', BUSY_DETAILS],
    ['with no details at all', undefined],
  ])('KnowledgeIngestBusyErrorSchema accepts the answer %s', (_label, details) => {
    expect(KnowledgeIngestBusyErrorSchema.safeParse(answer(details)).success).toBe(true);
  });

  test('the schema and the REST allow-list do not drift: its details are exactly the allow-listed numbers', () => {
    const schemaDetailKeys = Object.keys(KnowledgeIngestBusyErrorSchema.shape.error.shape.details.unwrap().shape);

    expect(schemaDetailKeys.sort()).toEqual([...INGEST_BUSY_DETAIL_KEYS].sort());
  });

  test.each([
    ['another code', { ...answer(BUSY_DETAILS), error: { ...answer(BUSY_DETAILS).error, code: 'INGEST_ERROR' } }],
    ['a number given as text', answer({ maxConcurrent: '4', retryAfterSeconds: 30 })],
    ['a missing retryAfterSeconds', answer({ maxConcurrent: 4 })],
  ])('KnowledgeIngestBusyErrorSchema refuses %s', (_label, value) => {
    expect(KnowledgeIngestBusyErrorSchema.safeParse(value).success).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// The whole chain: the real REST router, manageKnowledge, runner and counter, with a cap of 1
// ---------------------------------------------------------------------------------------------------------------------------

describe('end to end, with the real runner and counter and a cap of 1 (#621)', () => {
  test.each(['POST', 'PUT'] as const)('%s while one ingest holds the slot: 503 INGEST_BUSY with Retry-After, no plugin call for it; the slot frees when the first ends', async (method) => {
    const actual = await vi.importActual<typeof import('../../../src/core/knowledge-ingestion-job.js')>('../../../src/core/knowledge-ingestion-job.js');
    const { activeIngestionJobs } = await import('../../../src/core/knowledge-ingestion-concurrency.js');
    vi.mocked(runKnowledgeIngestionJob).mockImplementation(actual.runKnowledgeIngestionJob);
    process.env.KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT = '1';
    let endFirstApply: (reply: unknown) => void = () => undefined;
    vi.mocked(invokePluginTool).mockImplementationOnce(() => new Promise((resolve) => (endFirstApply = resolve)) as never);

    const first = restIngest('PUT', { uri: `${URI}-first`, content: CONTENT });
    await vi.waitFor(() => expect(invokePluginTool).toHaveBeenCalledTimes(1));
    expect(activeIngestionJobs()).toBe(1);

    const refused = await restIngest(method, { uri: `${URI}-second`, content: CONTENT });

    expect(refused.status).toBe(503);
    expect(refused.body.error).toMatchObject({ code: 'INGEST_BUSY', message: FIXED_MESSAGE, details: { maxConcurrent: 1, retryAfterSeconds: 30 } });
    expect(refused.headers['retry-after']).toBe('30');
    expect(invokePluginTool).toHaveBeenCalledTimes(1);
    expect(activeIngestionJobs()).toBe(1);

    endFirstApply({ success: false, error: { message: 'stopped by the test' } });
    expect((await first).status).toBe(500);
    expect(activeIngestionJobs()).toBe(0);
  });
});
