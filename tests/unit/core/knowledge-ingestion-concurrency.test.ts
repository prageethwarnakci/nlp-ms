/**
 * Unit Tests: a cap on the knowledge ingest Jobs one server process waits on at once (GitHub issue #621, OpenSpec change
 * cap-concurrent-ingest-jobs; capability knowledge-ingestion-job-wait: "A server process waits on at most a configured number of
 * ingest Jobs at once" and "The slot is released on every way out of the ingest").
 *
 * Three layers, all against the real code and no cluster: the parser of KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT, the counter
 * (`takeIngestionSlot`), and `runKnowledgeIngestionJob` over a scripted plugin, a faked cluster that holds the Jobs a test names until
 * the test lets them finish. Every test loads its own copy of the modules (`vi.resetModules()`), so each has its own count and its
 * own once-only warning, as each server process has.
 *
 * The message, the code and the numbers of the refusal are written out, not read from the modules, so a change fails here.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

import type { Logger } from '../../../src/core/error-handling.js';

const CAP_ENV = 'KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT';
const TIMEOUT_ENV = 'KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS';
const FIXED_MESSAGE =
  'The server is already running the most knowledge ingests it allows at once (knowledge.ingestionJob.maxConcurrent). ' +
  'Nothing was stored and no Job was created; retry the ingest after a short wait.';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const loggerArg = logger as unknown as Logger;

/** One generation of the modules under test: a fresh registry each call, so the count and the once-only warning are its own. */
async function load() {
  vi.resetModules();
  const registry = await import('../../../src/core/plugin-registry.js');
  const runner = await import('../../../src/core/knowledge-ingestion-job.js');
  const counter = await import('../../../src/core/knowledge-ingestion-concurrency.js');
  const errors = await import('../../../src/core/knowledge-ingestion-job-error.js');
  return { registry, runner, counter, errors };
}
type Modules = Awaited<ReturnType<typeof load>>;

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw, and it did not');
}

// ---------------------------------------------------------------------------------------------------------------------------
// The scripted plugin: a cluster whose Jobs complete at once unless the test holds them
// ---------------------------------------------------------------------------------------------------------------------------

type Kind = 'apply' | 'status-query' | 'succeeded-pod-lookup' | 'pod-diagnostics' | 'result-log-read' | 'failed-pod-log-tail' | 'job-delete';
type PluginParams = { args?: string[]; manifest?: string } | undefined;

const ok = (data: string) => ({ success: true, result: { success: true, data } });
const RESULT_LINE = JSON.stringify({ success: true, operation: 'ingest', chunksCreated: 1, chunkIds: ['chunk-1'], message: 'Ingested' });

/** What one plugin call is, by its tool and arguments. */
function kindOf(tool: string, params: PluginParams): Kind | string {
  const args = params?.args ?? [];
  if (tool === 'kubectl_apply') return 'apply';
  if (tool === 'kubectl_logs') return args.includes('--tail=200') ? 'result-log-read' : 'failed-pod-log-tail';
  if (tool !== 'kubectl_exec_command') return `other:${tool}`;
  if (args[0] === 'delete') return 'job-delete';
  if (args[0] === 'get' && /^job\//.test(args[1] ?? '')) return 'status-query';
  if (args.includes('--field-selector=status.phase=Succeeded')) return 'succeeded-pod-lookup';
  if (args[0] === 'get' && args[1] === 'pods') return 'pod-diagnostics';
  return `other:${args.join(' ')}`;
}

interface Cluster {
  /** The Job of this name does not complete until `finish`. */
  hold(jobName: string): void;
  finish(jobName: string): void;
  finishAll(): void;
  /** The answer of one kind of call, in place of the healthy cluster's: it may throw, which is a rejected plugin call. */
  override(kind: Kind, answer: (params: PluginParams) => unknown): void;
  clearOverrides(): void;
  handle(plugin: string, tool: string, params: PluginParams): Promise<unknown>;
}

function createCluster(): Cluster {
  const held = new Set<string>();
  const overrides = new Map<string, (params: PluginParams) => unknown>();
  return {
    hold: (jobName) => void held.add(jobName),
    finish: (jobName) => void held.delete(jobName),
    finishAll: () => held.clear(),
    override: (kind, answer) => void overrides.set(kind, answer),
    clearOverrides: () => overrides.clear(),
    async handle(_plugin, tool, params) {
      const kind = kindOf(tool, params);
      const override = overrides.get(kind);
      if (override) return override(params);
      switch (kind) {
        case 'apply':
          return ok('applied');
        case 'status-query':
          return ok(held.has((params?.args?.[1] ?? '').replace(/^job\//, '')) ? '' : 'Complete');
        case 'succeeded-pod-lookup':
          return ok('kb-ingest-pod-1');
        case 'pod-diagnostics':
          return ok('kb-ingest-pod-1=Running');
        case 'failed-pod-log-tail':
          return ok('Error: worker crashed');
        case 'result-log-read':
          return ok(RESULT_LINE);
        case 'job-delete':
          return ok('job.batch deleted');
        default:
          throw new Error(`unexpected plugin call: ${kind}`);
      }
    },
  };
}

function installCluster(m: Modules, cluster: Cluster): void {
  vi.mocked(m.registry.isPluginInitialized).mockReset().mockReturnValue(true);
  vi.mocked(m.registry.invokePluginTool).mockReset().mockImplementation(cluster.handle as never);
}

interface Ingest {
  content: string;
  uri: string;
  requestId: string;
}

/** The nth document: its own uri and request id, so its Job has a name of its own. */
const ingestNumber = (n: number): Ingest => ({
  content: `The document number ${n}, ingested while the cap is tested.`,
  uri: `https://github.com/test-org/test-repo/blob/main/docs/cap-621-${n}.md`,
  requestId: `req-${String(n).padStart(16, '0')}`,
});

const jobNameOf = (m: Modules, input: Ingest) => m.runner.buildKnowledgeIngestionJobManifest(input).jobName;

const started: Promise<unknown>[] = [];

/** Start an ingest and keep hold of it, so a test that ends first leaves nothing running into the next one. */
function start(m: Modules, input: Ingest): Promise<unknown> {
  const run = m.runner.runKnowledgeIngestionJob(input, loggerArg);
  started.push(run.then(() => undefined, () => undefined));
  return run;
}

/** Every plugin call that names this Job. */
const callsNaming = (m: Modules, jobName: string) =>
  vi.mocked(m.registry.invokePluginTool).mock.calls.filter((call) => JSON.stringify(call).includes(jobName));

const loggedText = () =>
  (['debug', 'info', 'warn', 'error', 'fatal'] as const).flatMap((level) => logger[level].mock.calls.map((call) => JSON.stringify(call))).join('\n');

const originalEnv = process.env;
let cluster: Cluster;

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...originalEnv };
  process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
  process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
  process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '2';
  process.env.KNOWLEDGE_INGESTION_POD_LOOKUP_RETRY_MS = '1';
  for (const name of [CAP_ENV, TIMEOUT_ENV, 'KNOWLEDGE_INGESTION_PLUGIN_TOKEN_KEY_NAME', 'KNOWLEDGE_INGESTION_NAMESPACE']) {
    delete process.env[name];
  }
  cluster = createCluster();
});

afterEach(async () => {
  cluster.finishAll();
  await Promise.allSettled(started.splice(0));
  process.env = originalEnv;
});

// ---------------------------------------------------------------------------------------------------------------------------
// The parser
// ---------------------------------------------------------------------------------------------------------------------------

describe('parseMaxConcurrentIngestionJobs: only a plain base-10 positive integer is used', () => {
  test('the variable and the default are these', async () => {
    const { counter } = await load();

    expect(counter.MAX_CONCURRENT_INGESTION_JOBS_ENV).toBe('KNOWLEDGE_INGESTION_JOB_MAX_CONCURRENT');
    expect(counter.DEFAULT_MAX_CONCURRENT_INGESTION_JOBS).toBe(4);
  });

  test.each<[string | undefined, number, boolean]>([
    [undefined, 4, false],
    ['', 4, false],
    ['0', 4, true],
    ['00', 4, true],
    ['-1', 4, true],
    ['2.5', 4, true],
    ['4k', 4, true],
    [' 4', 4, true],
    ['1', 1, false],
    ['4', 4, false],
    ['250', 250, false],
    ['010', 10, false],
  ])('%j gives %j, and it is rejected: %j (only a non-empty value that was not used is)', async (raw, maxConcurrent, rejected) => {
    const { counter } = await load();

    expect(counter.parseMaxConcurrentIngestionJobs(raw)).toEqual({ maxConcurrent, rejected });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// The counter
// ---------------------------------------------------------------------------------------------------------------------------

describe('takeIngestionSlot: the counter', () => {
  const takeMany = (m: Modules, times: number) => Array.from({ length: times }, () => m.counter.takeIngestionSlot(loggerArg));

  test('N takes succeed and the N+1th is refused with INGEST_BUSY, the two numbers and the fixed message', async () => {
    process.env[CAP_ENV] = '3';
    const m = await load();
    takeMany(m, 3);

    const refusal = thrownBy(() => m.counter.takeIngestionSlot(loggerArg));

    expect(refusal).toBeInstanceOf(m.errors.KnowledgeIngestionBusyError);
    expect(refusal).toBeInstanceOf(m.errors.KnowledgeIngestionJobError);
    expect(refusal).toMatchObject({
      name: 'KnowledgeIngestionBusyError',
      code: 'INGEST_BUSY',
      message: FIXED_MESSAGE,
      details: { maxConcurrent: 3, retryAfterSeconds: 30 },
    });
    expect(Object.keys((refusal as { details: object }).details).sort()).toEqual(['maxConcurrent', 'retryAfterSeconds']);
    expect(m.counter.activeIngestionJobs()).toBe(3);
  });

  test('unset, the cap is 4', async () => {
    const m = await load();

    takeMany(m, 4);

    expect(thrownBy(() => m.counter.takeIngestionSlot(loggerArg))).toMatchObject({ code: 'INGEST_BUSY', details: { maxConcurrent: 4 } });
  });

  test('release() frees one slot, and only one', async () => {
    process.env[CAP_ENV] = '3';
    const m = await load();
    const [first] = takeMany(m, 3);

    first.release();

    expect(m.counter.activeIngestionJobs()).toBe(2);
    expect(() => m.counter.takeIngestionSlot(loggerArg)).not.toThrow();
    expect(() => m.counter.takeIngestionSlot(loggerArg)).toThrow(m.errors.KnowledgeIngestionBusyError);
  });

  test('a second release() of the same slot frees nothing, so the cap still holds', async () => {
    process.env[CAP_ENV] = '3';
    const m = await load();
    const [first] = takeMany(m, 3);

    first.release();
    first.release();
    first.release();

    expect(m.counter.activeIngestionJobs()).toBe(2);
    expect(() => m.counter.takeIngestionSlot(loggerArg)).not.toThrow();
    expect(() => m.counter.takeIngestionSlot(loggerArg)).toThrow(m.errors.KnowledgeIngestionBusyError);
  });

  test('the count never goes below 0, however often a slot is released', async () => {
    process.env[CAP_ENV] = '1';
    const m = await load();
    const [only] = takeMany(m, 1);

    only.release();
    only.release();

    expect(m.counter.activeIngestionJobs()).toBe(0);
    takeMany(m, 1);
    expect(() => m.counter.takeIngestionSlot(loggerArg)).toThrow(m.errors.KnowledgeIngestionBusyError);
  });

  test('a refusal takes no slot and the counter module writes no log line for it (the one line is the caller\'s)', async () => {
    process.env[CAP_ENV] = '1';
    const m = await load();
    takeMany(m, 1);

    expect(() => m.counter.takeIngestionSlot(loggerArg)).toThrow(m.errors.KnowledgeIngestionBusyError);

    expect(m.counter.activeIngestionJobs()).toBe(1);
    for (const level of ['debug', 'info', 'warn', 'error', 'fatal'] as const) expect(logger[level]).not.toHaveBeenCalled();
  });

  test('the cap is read at each call: raised, a take that was refused succeeds', async () => {
    process.env[CAP_ENV] = '1';
    const m = await load();
    takeMany(m, 1);
    expect(() => m.counter.takeIngestionSlot(loggerArg)).toThrow(m.errors.KnowledgeIngestionBusyError);

    process.env[CAP_ENV] = '2';

    expect(() => m.counter.takeIngestionSlot(loggerArg)).not.toThrow();
  });

  describe('a value that is not a plain positive integer', () => {
    test.each(['4k', '0', '-1', '2.5', ' 4'])('%j: the cap is 4, and one warning names the variable and the default', async (raw) => {
      process.env[CAP_ENV] = raw;
      const m = await load();

      takeMany(m, 4);

      expect(thrownBy(() => m.counter.takeIngestionSlot(loggerArg))).toMatchObject({ details: { maxConcurrent: 4 } });
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(String(logger.warn.mock.calls[0][0])).toContain(CAP_ENV);
      expect(logger.warn.mock.calls[0][1]).toMatchObject({ maxConcurrent: 4 });
    });

    test('the warning is once per process, whichever bad value comes next, and it never holds the value', async () => {
      process.env[CAP_ENV] = '4kHOSTILECANARY';
      const m = await load();

      takeMany(m, 1);
      process.env[CAP_ENV] = '-1';
      takeMany(m, 1);
      process.env[CAP_ENV] = 'another HOSTILECANARY';
      takeMany(m, 1);

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(loggedText()).not.toContain('HOSTILECANARY');
      expect(loggedText()).not.toContain('4k');
    });

    test('a second process warns for itself: the flag belongs to the module instance', async () => {
      process.env[CAP_ENV] = '4k';
      takeMany(await load(), 1);
      takeMany(await load(), 1);

      expect(logger.warn).toHaveBeenCalledTimes(2);
    });

    test.each<[string, string | undefined]>([
      ['unset', undefined],
      ['empty', ''],
      ['1', '1'],
      ['4', '4'],
      ['250', '250'],
    ])('%s: no warning', async (_label, raw) => {
      if (raw === undefined) delete process.env[CAP_ENV];
      else process.env[CAP_ENV] = raw;
      const m = await load();

      takeMany(m, 1);

      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------------------------------------------------------

describe('runKnowledgeIngestionJob under the cap', () => {
  test('the third concurrent ingest is refused at once, makes no plugin call, and the first two are unaffected; then a fourth is served', async () => {
    process.env[CAP_ENV] = '2';
    const m = await load();
    installCluster(m, cluster);
    const [a, b, c, d] = [1, 2, 3, 4].map(ingestNumber);
    cluster.hold(jobNameOf(m, a));
    cluster.hold(jobNameOf(m, b));
    const first = start(m, a);
    const second = start(m, b);
    expect(m.counter.activeIngestionJobs()).toBe(2);

    const callsBefore = vi.mocked(m.registry.invokePluginTool).mock.calls.length;
    const third = start(m, c);

    // Nothing ran between the call and this line, not even a microtask: a plugin call here would be the refused ingest's own.
    expect(vi.mocked(m.registry.invokePluginTool).mock.calls.length).toBe(callsBefore);
    await expect(third).rejects.toBeInstanceOf(m.errors.KnowledgeIngestionBusyError);
    await expect(third).rejects.toMatchObject({ code: 'INGEST_BUSY', details: { maxConcurrent: 2, retryAfterSeconds: 30 } });
    expect(callsNaming(m, jobNameOf(m, c))).toEqual([]);
    expect(loggedText()).not.toContain(c.requestId);
    expect(m.counter.activeIngestionJobs()).toBe(2);

    cluster.finish(jobNameOf(m, a));
    cluster.finish(jobNameOf(m, b));
    await expect(first).resolves.toMatchObject({ success: true, chunksCreated: 1 });
    await expect(second).resolves.toMatchObject({ success: true, chunksCreated: 1 });
    expect(m.counter.activeIngestionJobs()).toBe(0);
    await expect(start(m, d)).resolves.toMatchObject({ success: true });
    expect(m.counter.activeIngestionJobs()).toBe(0);
  });

  test('a slot frees as soon as one ingest ends: the next is served while the other still waits', async () => {
    process.env[CAP_ENV] = '2';
    const m = await load();
    installCluster(m, cluster);
    const [a, b, c, d] = [1, 2, 3, 4].map(ingestNumber);
    for (const held of [a, b, d]) cluster.hold(jobNameOf(m, held));
    const first = start(m, a);
    const second = start(m, b);
    await expect(start(m, c)).rejects.toBeInstanceOf(m.errors.KnowledgeIngestionBusyError);

    cluster.finish(jobNameOf(m, a));
    await first;
    const fourth = start(m, d);

    expect(m.counter.activeIngestionJobs()).toBe(2);
    cluster.finishAll();
    await Promise.all([second, fourth]);
    expect(m.counter.activeIngestionJobs()).toBe(0);
  });

  test('two ingests that arrive in the same tick cannot both take the last slot', async () => {
    process.env[CAP_ENV] = '1';
    const m = await load();
    installCluster(m, cluster);

    const outcomes = await Promise.allSettled([start(m, ingestNumber(1)), start(m, ingestNumber(2))]);

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect((outcomes.find((outcome) => outcome.status === 'rejected') as PromiseRejectedResult).reason).toBeInstanceOf(
      m.errors.KnowledgeIngestionBusyError
    );
    expect(m.counter.activeIngestionJobs()).toBe(0);
  });

  test('every ingest refused on a full server leaves the count as it was, and the ingest that holds the slot is unaffected', async () => {
    process.env[CAP_ENV] = '1';
    const m = await load();
    installCluster(m, cluster);
    cluster.hold(jobNameOf(m, ingestNumber(1)));
    const held = start(m, ingestNumber(1));

    for (const n of [2, 3, 4]) await expect(start(m, ingestNumber(n))).rejects.toBeInstanceOf(m.errors.KnowledgeIngestionBusyError);

    expect(m.counter.activeIngestionJobs()).toBe(1);
    cluster.finishAll();
    await held;
    await expect(start(m, ingestNumber(5))).resolves.toMatchObject({ success: true });
  });

  describe('the slot is free again after every way out of the ingest, and the next ingest is served', () => {
    const failWith = (message: string) => () => {
      throw new Error(message);
    };
    const resultLine = (result: unknown) => () => ok(typeof result === 'string' ? result : JSON.stringify(result));
    const WAYS_OUT: Array<[string, (c: Cluster) => void, RegExp | null]> = [
      ['a result is returned', () => undefined, null],
      [
        'the Job reports the Failed condition',
        (c) => {
          c.override('status-query', () => ok('Failed'));
          c.override('pod-diagnostics', () => ok('kb-ingest-pod-1=Failed'));
        },
        /the Job reported the Failed condition/,
      ],
      [
        'the Job does not finish before the timeout',
        (c) => {
          process.env[TIMEOUT_ENV] = '0.05';
          c.override('status-query', () => ok(''));
        },
        /timed out after 0.05s/,
      ],
      ['kubectl_apply is rejected', (c) => c.override('apply', failWith('apply rejected by the test')), /apply rejected by the test/],
      ['kubectl_apply answers a failure', (c) => c.override('apply', () => ({ success: false, error: { message: 'apply failed by the test' } })), /apply failed by the test/],
      ['the status query is rejected', (c) => c.override('status-query', failWith('status rejected by the test')), /status rejected by the test/],
      ['the pod lookup throws', (c) => c.override('succeeded-pod-lookup', failWith('pod lookup stopped by the test')), /pod lookup stopped by the test/],
      ['the log read throws', (c) => c.override('result-log-read', failWith('log read stopped by the test')), /log read stopped by the test/],
      ['the result line cannot be parsed', (c) => c.override('result-log-read', resultLine('not-json')), /Failed to parse knowledge ingestion job output/],
      [
        'the worker result reports a failure',
        (c) => c.override('result-log-read', resultLine({ success: false, error: { message: 'embedding failed' } })),
        /Knowledge ingestion job failed: embedding failed/,
      ],
    ];

    test.each(WAYS_OUT)('%s', async (_label, script, expected) => {
      process.env[CAP_ENV] = '1';
      const m = await load();
      installCluster(m, cluster);
      script(cluster);

      const outcome = start(m, ingestNumber(1));

      if (expected) await expect(outcome).rejects.toThrow(expected);
      else await expect(outcome).resolves.toMatchObject({ success: true });
      expect(m.counter.activeIngestionJobs()).toBe(0);
      cluster.clearOverrides();
      delete process.env[TIMEOUT_ENV];
      await expect(start(m, ingestNumber(2))).resolves.toMatchObject({ success: true });
      expect(m.counter.activeIngestionJobs()).toBe(0);
    });

    test('a timeout keeps the slot through the diagnostics and the Job\'s deletion, and frees it after', async () => {
      process.env[CAP_ENV] = '1';
      process.env[TIMEOUT_ENV] = '0.05';
      const m = await load();
      installCluster(m, cluster);
      const activeAt: Record<string, number> = {};
      cluster.override('status-query', () => ok(''));
      cluster.override('pod-diagnostics', () => {
        activeAt.diagnostics = m.counter.activeIngestionJobs();
        return ok('kb-ingest-pod-1=Running');
      });
      cluster.override('job-delete', () => {
        activeAt.deletion = m.counter.activeIngestionJobs();
        return ok('job.batch deleted');
      });

      await expect(start(m, ingestNumber(1))).rejects.toThrow(/timed out after 0.05s/);

      expect(activeAt).toEqual({ diagnostics: 1, deletion: 1 });
      expect(m.counter.activeIngestionJobs()).toBe(0);
    });

    // After these the Job may still be running: its deletion is best-effort and a failure of it is only logged. The slot is free
    // all the same, the caller still gets the original error, and the cap no longer counts that Job (design D1 and D2, review CR-001).
    describe('a Job whose deletion fails is no longer counted', () => {
      const failWithMessage = (message: string) => () => {
        throw new Error(message);
      };
      const FAILED_DELETIONS: Array<[string, (c: Cluster) => void, RegExp]> = [
        [
          'the timeout ends the wait and the deletion is rejected',
          (c) => {
            process.env[TIMEOUT_ENV] = '0.05';
            c.override('status-query', () => ok(''));
            c.override('job-delete', failWithMessage('deletion rejected by the test'));
          },
          /timed out after 0.05s/,
        ],
        [
          'the status query answers a failure and the deletion answers one too',
          (c) => {
            c.override('status-query', () => ({ success: false, error: { message: 'status failed by the test' } }));
            c.override('job-delete', () => ({ success: false, error: { message: 'deletion failed by the test' } }));
          },
          /status failed by the test/,
        ],
      ];

      test.each(FAILED_DELETIONS)('%s: the original error, the deletion tried once and its failure logged, the slot free', async (_label, script, expected) => {
        process.env[CAP_ENV] = '1';
        const m = await load();
        installCluster(m, cluster);
        script(cluster);
        const jobName = jobNameOf(m, ingestNumber(1));

        await expect(start(m, ingestNumber(1))).rejects.toThrow(expected);

        const deletions = callsNaming(m, jobName).filter((call) => (call[2] as PluginParams)?.args?.[0] === 'delete');
        expect(deletions).toHaveLength(1);
        expect(loggedText()).toContain('Failed to delete the knowledge ingestion job after its wait ended without a result');
        expect(m.counter.activeIngestionJobs()).toBe(0);
        cluster.clearOverrides();
        delete process.env[TIMEOUT_ENV];
        await expect(start(m, ingestNumber(2))).resolves.toMatchObject({ success: true });
      });
    });
  });

  describe('a request that is wrong in itself is refused for its content, on a full server or an empty one, and takes no slot', () => {
    const REFUSED: Array<[string, () => Ingest]> = [
      ['content over the Job-mode byte limit', () => ({ ...ingestNumber(9), content: 'a'.repeat(131_044) })],
      ['content of 43,682 x U+20AC, bytes over the limit', () => ({ ...ingestNumber(9), content: '€'.repeat(43_682) })],
      ['content with a U+0000', () => ({ ...ingestNumber(9), content: `A document with a NUL${'\u0000'}in it.` })],
      ['a uri with a U+0000', () => ({ ...ingestNumber(9), uri: 'docs:a\u0000b' })],
    ];

    test.each(REFUSED)('%s, on a full server: INVALID_CONTENT, never INGEST_BUSY, the count is unchanged and nothing is called', async (_label, request) => {
      process.env[CAP_ENV] = '1';
      const m = await load();
      installCluster(m, cluster);
      cluster.hold(jobNameOf(m, ingestNumber(1)));
      const held = start(m, ingestNumber(1));
      const callsBefore = vi.mocked(m.registry.invokePluginTool).mock.calls.length;

      const refused = start(m, request());

      expect(vi.mocked(m.registry.invokePluginTool).mock.calls.length).toBe(callsBefore);
      await expect(refused).rejects.toBeInstanceOf(m.errors.KnowledgeIngestionRequestRefusedError);
      await expect(refused).rejects.toMatchObject({ code: 'INVALID_CONTENT' });
      expect(m.counter.activeIngestionJobs()).toBe(1);
      cluster.finishAll();
      await held;
    });

    test('the byte limit gives the size error itself on a full server', async () => {
      process.env[CAP_ENV] = '1';
      const m = await load();
      installCluster(m, cluster);
      cluster.hold(jobNameOf(m, ingestNumber(1)));
      const held = start(m, ingestNumber(1));

      await expect(start(m, REFUSED[0][1]())).rejects.toBeInstanceOf(m.errors.KnowledgeIngestionRequestTooLargeError);

      cluster.finishAll();
      await held;
    });

    test.each(REFUSED)('%s, on an empty server: refused, no slot is left taken, and the next ingest is served', async (_label, request) => {
      process.env[CAP_ENV] = '1';
      const m = await load();
      installCluster(m, cluster);

      await expect(start(m, request())).rejects.toMatchObject({ code: 'INVALID_CONTENT' });

      expect(m.counter.activeIngestionJobs()).toBe(0);
      expect(vi.mocked(m.registry.invokePluginTool)).not.toHaveBeenCalled();
      await expect(start(m, ingestNumber(1))).resolves.toMatchObject({ success: true });
    });
  });

  test('a plugin system that is not initialized is refused for that, before any slot is taken', async () => {
    process.env[CAP_ENV] = '1';
    const m = await load();
    installCluster(m, cluster);
    vi.mocked(m.registry.isPluginInitialized).mockReturnValue(false);

    await expect(start(m, ingestNumber(1))).rejects.toThrow('Plugin system not initialized');

    expect(m.counter.activeIngestionJobs()).toBe(0);
  });

  test('two module instances do not share a count: one full, the other still serves', async () => {
    process.env[CAP_ENV] = '1';
    const firstProcess = await load();
    installCluster(firstProcess, cluster);
    const secondProcess = await load();
    installCluster(secondProcess, cluster);
    cluster.hold(jobNameOf(firstProcess, ingestNumber(1)));
    const held = start(firstProcess, ingestNumber(1));

    expect(firstProcess.counter.activeIngestionJobs()).toBe(1);
    expect(secondProcess.counter.activeIngestionJobs()).toBe(0);
    await expect(start(firstProcess, ingestNumber(2))).rejects.toBeInstanceOf(firstProcess.errors.KnowledgeIngestionBusyError);
    await expect(start(secondProcess, ingestNumber(3))).resolves.toMatchObject({ success: true });
    expect(firstProcess.counter.activeIngestionJobs()).toBe(1);

    cluster.finishAll();
    await held;
    expect(firstProcess.counter.activeIngestionJobs()).toBe(0);
  });
});
