/**
 * Unit Tests: Knowledge ingestion job worker (CR-009 group 6.3)
 *
 * This worker exports nothing — its `main()` runs on import (there is no
 * `require.main === module` guard here, unlike audit-retention-worker.ts and
 * migrate-cli.ts). Rather than change production code to make it importable,
 * each test re-imports the module with `vi.resetModules()`, which re-runs
 * `main()` against the env and mocks that test set up.
 *
 * Plugin discovery and ingestion are faked at their module boundary; the
 * worker's own logic — env validation, ordering, metadata parsing, the
 * stdout contract and the exit code — is the real code under test.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Logger } from '../../../src/core/error-handling';

const mocks = vi.hoisted(() => ({
  discoverPlugins: vi.fn(),
  parsePluginConfig: vi.fn(),
  initializePluginRegistry: vi.fn(),
  ingestKnowledgeDocument: vi.fn(),
  constructed: [] as unknown[],
}));

vi.mock('../../../src/core/plugin-manager', () => {
  class PluginManager {
    static parsePluginConfig = mocks.parsePluginConfig;
    discoverPlugins = mocks.discoverPlugins;
    constructor(..._args: unknown[]) {
      mocks.constructed.push(this);
    }
  }
  return { PluginManager };
});

vi.mock('../../../src/core/plugin-registry', () => ({
  initializePluginRegistry: mocks.initializePluginRegistry,
}));

vi.mock('../../../src/core/knowledge-ingestion', () => ({
  ingestKnowledgeDocument: mocks.ingestKnowledgeDocument,
}));

const ENV_KEYS = [
  'KNOWLEDGE_INGESTION_CONTENT',
  'KNOWLEDGE_INGESTION_URI',
  'KNOWLEDGE_INGESTION_METADATA',
  'KNOWLEDGE_INGESTION_REQUEST_ID',
];

const savedEnv: Record<string, string | undefined> = {};

/** Silence a stream and capture what the worker wrote to it. */
function captureWrite(stream: NodeJS.WriteStream) {
  return vi.spyOn(stream, 'write').mockImplementation(() => true);
}

/** Stub process.exit so a failing run does not kill the test runner. */
function captureExit() {
  return vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
}

type SignalListener = (...args: unknown[]) => void;

/** Every `process.on('SIGTERM', ...)` listener the worker registered, in order. */
let sigtermListeners: SignalListener[];
/** SIGTERM listeners the test process already had, so cleanup can tell them apart. */
let baselineSigtermListeners: NodeJS.SignalsListener[];

/**
 * Record `process.on('SIGTERM', ...)` registrations instead of installing them.
 * Each test re-imports the worker, so installing for real would stack one more
 * live SIGTERM listener on the test runner per import and leak into other test
 * files; every other event passes straight through to the real `process.on`.
 */
function captureProcessOn() {
  const realOn = process.on.bind(process);
  return vi.spyOn(process, 'on').mockImplementation(((
    event: string | symbol,
    listener: SignalListener
  ) => {
    if (event === 'SIGTERM') {
      sigtermListeners.push(listener);
      return process;
    }
    return realOn(event, listener);
  }) as never);
}

let stdout: ReturnType<typeof captureWrite>;
let stderr: ReturnType<typeof captureWrite>;
let exit: ReturnType<typeof captureExit>;
let processOn: ReturnType<typeof captureProcessOn>;

const PLUGIN_CONFIG = [{ name: 'agentic-tools', endpoint: 'http://localhost:9000' }];

const OK_RESULT = {
  success: true,
  operation: 'ingest',
  chunksCreated: 3,
  chunkIds: ['a', 'b', 'c'],
  uri: 'https://example.com/doc.md',
  message: 'ok',
};

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }

  mocks.constructed.length = 0;
  vi.clearAllMocks();
  mocks.parsePluginConfig.mockReturnValue(PLUGIN_CONFIG);
  mocks.discoverPlugins.mockResolvedValue(undefined);
  mocks.ingestKnowledgeDocument.mockResolvedValue(OK_RESULT);

  sigtermListeners = [];
  baselineSigtermListeners = process.listeners('SIGTERM');

  stdout = captureWrite(process.stdout);
  stderr = captureWrite(process.stderr);
  exit = captureExit();
  processOn = captureProcessOn();
});

afterEach(() => {
  vi.restoreAllMocks();
  // Belt and braces: whatever way a SIGTERM listener got installed for real
  // (process.once, addListener), take it off again so it cannot leak.
  for (const listener of process.listeners('SIGTERM')) {
    if (!baselineSigtermListeners.includes(listener)) {
      process.removeListener('SIGTERM', listener);
    }
  }
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** Re-run the worker's top-level main() and wait for it to settle. */
async function runWorker(): Promise<void> {
  vi.resetModules();
  await import('../../../src/jobs/knowledge-ingest-worker');
  await vi.waitFor(() => {
    expect(stdout.mock.calls.length + stderr.mock.calls.length).toBeGreaterThan(0);
  });
}

/**
 * Re-run the worker's top-level main() but do NOT wait for it to settle — for
 * cases where a signal arrives while start-up or the ingest is still pending.
 */
async function startWorker(): Promise<void> {
  vi.resetModules();
  await import('../../../src/jobs/knowledge-ingest-worker');
}

/** A promise that never settles: a plugin call or an ingest that is still in flight. */
function neverSettles<T>(): Promise<T> {
  return new Promise<T>(() => undefined);
}

/** Everything written to stdout, joined. */
function stdoutText(): string {
  return stdout.mock.calls.map((c) => String(c[0])).join('');
}

function stderrText(): string {
  return stderr.mock.calls.map((c) => String(c[0])).join('');
}

describe('knowledge-ingest-worker — required env validation', () => {
  test('fails when KNOWLEDGE_INGESTION_CONTENT is missing', async () => {
    process.env.KNOWLEDGE_INGESTION_URI = 'https://example.com/doc.md';

    await runWorker();

    expect(stderrText()).toContain(
      'KNOWLEDGE_INGESTION_CONTENT and KNOWLEDGE_INGESTION_URI are required'
    );
    expect(exit).toHaveBeenCalledWith(1);
    expect(mocks.ingestKnowledgeDocument).not.toHaveBeenCalled();
  });

  test('fails when KNOWLEDGE_INGESTION_URI is missing', async () => {
    process.env.KNOWLEDGE_INGESTION_CONTENT = '# Doc';

    await runWorker();

    expect(stderrText()).toContain(
      'KNOWLEDGE_INGESTION_CONTENT and KNOWLEDGE_INGESTION_URI are required'
    );
    expect(exit).toHaveBeenCalledWith(1);
  });

  test('fails when both are missing, before any plugin discovery is attempted', async () => {
    await runWorker();

    expect(exit).toHaveBeenCalledWith(1);
    expect(mocks.parsePluginConfig).not.toHaveBeenCalled();
    expect(mocks.discoverPlugins).not.toHaveBeenCalled();
  });

  test('treats an empty-string content as missing (falsy, not "ingest nothing")', async () => {
    process.env.KNOWLEDGE_INGESTION_CONTENT = '';
    process.env.KNOWLEDGE_INGESTION_URI = 'https://example.com/doc.md';

    await runWorker();

    expect(stderrText()).toContain('are required');
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('knowledge-ingest-worker — plugin setup', () => {
  beforeEach(() => {
    process.env.KNOWLEDGE_INGESTION_CONTENT = '# Doc';
    process.env.KNOWLEDGE_INGESTION_URI = 'https://example.com/doc.md';
  });

  test('fails when no plugins are configured — ingestion cannot work without them', async () => {
    mocks.parsePluginConfig.mockReturnValue([]);

    await runWorker();

    expect(stderrText()).toContain('No plugins configured for ingestion worker');
    expect(exit).toHaveBeenCalledWith(1);
    expect(mocks.discoverPlugins).not.toHaveBeenCalled();
    expect(mocks.initializePluginRegistry).not.toHaveBeenCalled();
  });

  test('discovers plugins and registers the manager before ingesting', async () => {
    await runWorker();

    expect(mocks.discoverPlugins).toHaveBeenCalledWith(PLUGIN_CONFIG);
    expect(mocks.initializePluginRegistry).toHaveBeenCalledTimes(1);
    // The registry gets the same manager instance that ran discovery.
    expect(mocks.initializePluginRegistry).toHaveBeenCalledWith(mocks.constructed[0]);
    expect(mocks.discoverPlugins.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.ingestKnowledgeDocument.mock.invocationCallOrder[0]
    );
  });

  test('propagates a discovery failure as a non-zero exit, without ingesting', async () => {
    mocks.discoverPlugins.mockRejectedValue(new Error('plugin endpoint unreachable'));

    await runWorker();

    expect(stderrText()).toContain('plugin endpoint unreachable');
    expect(exit).toHaveBeenCalledWith(1);
    expect(mocks.ingestKnowledgeDocument).not.toHaveBeenCalled();
  });
});

describe('knowledge-ingest-worker — ingestion', () => {
  beforeEach(() => {
    process.env.KNOWLEDGE_INGESTION_CONTENT = '# Doc';
    process.env.KNOWLEDGE_INGESTION_URI = 'https://example.com/doc.md';
  });

  test('ingests content/uri with no metadata when none is supplied', async () => {
    await runWorker();

    expect(mocks.ingestKnowledgeDocument).toHaveBeenCalledTimes(1);
    const [document] = mocks.ingestKnowledgeDocument.mock.calls[0];
    expect(document).toEqual({
      content: '# Doc',
      uri: 'https://example.com/doc.md',
      metadata: undefined,
    });
  });

  test('parses KNOWLEDGE_INGESTION_METADATA and passes it through', async () => {
    process.env.KNOWLEDGE_INGESTION_METADATA = JSON.stringify({
      sourceIdentifier: 'company-standards',
      domain: 'load-balancer',
    });

    await runWorker();

    const [document] = mocks.ingestKnowledgeDocument.mock.calls[0];
    expect(document.metadata).toEqual({
      sourceIdentifier: 'company-standards',
      domain: 'load-balancer',
    });
  });

  test('exits non-zero on invalid metadata JSON, after plugin discovery has run', async () => {
    process.env.KNOWLEDGE_INGESTION_METADATA = '{not valid json';

    await runWorker();

    expect(exit).toHaveBeenCalledWith(1);
    expect(mocks.ingestKnowledgeDocument).not.toHaveBeenCalled();
    // Metadata is parsed after discovery, so discovery still happened.
    expect(mocks.discoverPlugins).toHaveBeenCalled();
  });

  test('uses an explicit KNOWLEDGE_INGESTION_REQUEST_ID for correlation', async () => {
    process.env.KNOWLEDGE_INGESTION_REQUEST_ID = 'req-from-controller-123';

    await runWorker();

    expect(mocks.ingestKnowledgeDocument.mock.calls[0][2]).toBe('req-from-controller-123');
  });

  test('generates a job_<timestamp> request id when none is supplied', async () => {
    await runWorker();

    expect(mocks.ingestKnowledgeDocument.mock.calls[0][2]).toMatch(/^job_\d+$/);
  });

  test('passes a logger through to the ingestion call', async () => {
    await runWorker();

    const logger = mocks.ingestKnowledgeDocument.mock.calls[0][1];
    expect(typeof logger.error).toBe('function');
    expect(typeof logger.info).toBe('function');
  });

  // GitHub issue #283: the ingest's cutover decisions (a refused write, a read that does not count, standing down,
  // giving up) are info and warn lines; they reach the Job's pod log, which CI keeps when a KB test fails. The runner
  // takes the pod log's last line as the result (knowledge-ingestion-job.ts), and the container runtime reads stdout
  // and stderr apart, so a line on stderr could land after the result: every line goes to stdout, in order, before it.
  test('writes its info, warn and error lines to stdout before the result line, nothing to stderr, and no debug lines', async () => {
    process.env.KNOWLEDGE_INGESTION_CONTENT = '# Doc';
    process.env.KNOWLEDGE_INGESTION_URI = 'https://example.com/doc.md';
    mocks.ingestKnowledgeDocument.mockImplementation(async (_input: unknown, logger: Logger) => {
      logger.info('a cutover write was refused', { attempt: 1 });
      logger.debug('storing chunk');
      logger.warn('the ingest stood down');
      logger.error('could not retire', new Error('boom'), { uri: 'u' });
      return OK_RESULT;
    });

    await runWorker();

    const lines = stdoutText().split('\n');
    expect(lines.pop()).toBe('');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^\[\S+\] INFO \[KnowledgeIngestWorker\] a cutover write was refused \{"attempt":1\}$/);
    expect(lines[1]).toMatch(/^\[\S+\] WARN \[KnowledgeIngestWorker\] the ingest stood down$/);
    expect(lines[2]).toMatch(/^\[\S+\] ERROR \[KnowledgeIngestWorker\] could not retire \{"error":\{.*"message":"boom".*\},"uri":"u"\}$/);
    expect(lines[3]).toBe(JSON.stringify(OK_RESULT));
    expect(stderrText()).toBe('');
  });

  test('writes nothing more once the result line is out, so it stays the last line of the pod log', async () => {
    process.env.KNOWLEDGE_INGESTION_CONTENT = '# Doc';
    process.env.KNOWLEDGE_INGESTION_URI = 'https://example.com/doc.md';
    await runWorker();
    const logger = mocks.ingestKnowledgeDocument.mock.calls[0][1] as Logger;

    logger.info('a late line');
    logger.warn('a late warning');
    logger.error('a late error');

    expect(stdoutText()).toBe(`${JSON.stringify(OK_RESULT)}\n`);
    expect(stderrText()).toBe('');
  });
});

describe('knowledge-ingest-worker — result reporting', () => {
  beforeEach(() => {
    process.env.KNOWLEDGE_INGESTION_CONTENT = '# Doc';
    process.env.KNOWLEDGE_INGESTION_URI = 'https://example.com/doc.md';
  });

  test('writes the result as a single JSON line to stdout and does not exit on success', async () => {
    await runWorker();

    expect(stdoutText()).toBe(`${JSON.stringify(OK_RESULT)}\n`);
    expect(JSON.parse(stdoutText())).toEqual(OK_RESULT);
    expect(exit).not.toHaveBeenCalled();
  });

  test('still writes the result to stdout, then exits 1, when ingestion reports failure', async () => {
    const failure = { success: false, error: { message: 'embedding service unavailable' } };
    mocks.ingestKnowledgeDocument.mockResolvedValue(failure);

    await runWorker();

    // The Job's log stays machine-readable even on failure — the caller gets
    // the structured reason, not just a non-zero status.
    expect(JSON.parse(stdoutText())).toEqual(failure);
    expect(exit).toHaveBeenCalledWith(1);
  });

  /**
   * GitHub issue #246, design D4. A controlled conflict is a final outcome, not a crash: exit 1 would
   * make the Job controller run the ingest a second time (`backoffLimit: 1`) and the runner would
   * report only that the Job "reported the Failed condition", with no code. Ending normally (exit 0)
   * completes the Job, so the runner reads the result line and the caller gets the code.
   */
  describe.each(['INGEST_SUPERSEDED', 'INGEST_VERSION_CONFLICT'])('a controlled conflict result (%s)', (code) => {
    const conflict = {
      success: false,
      error: { message: 'Another ingest of this uri won.', operation: 'ingest', code, uri: 'https://example.com/doc.md' },
    };

    test('is printed as the one result line and the worker does NOT exit 1, so the Job completes and is not retried', async () => {
      mocks.ingestKnowledgeDocument.mockResolvedValue(conflict);

      await runWorker();

      expect(JSON.parse(stdoutText())).toEqual(conflict);
      expect(stdoutText().trimEnd().split('\n')).toHaveLength(1);
      expect(exit).not.toHaveBeenCalled();
    });
  });

  test.each([
    ['an error without a code', { message: 'embedding service unavailable' }],
    ['an error with the generic code INGEST_ERROR', { message: 'boom', code: 'INGEST_ERROR' }],
    ['an error with an unrelated code', { message: 'boom', code: 'SOMETHING_ELSE' }],
    ['an error whose code only looks like a conflict code', { message: 'boom', code: 'ingest_superseded' }],
  ])('a failed result with %s still exits 1', async (_label, error) => {
    mocks.ingestKnowledgeDocument.mockResolvedValue({ success: false, error });

    await runWorker();

    expect(JSON.parse(stdoutText())).toEqual({ success: false, error });
    expect(exit).toHaveBeenCalledWith(1);
  });

  test('exits 1 with the error on stderr when ingestion throws', async () => {
    mocks.ingestKnowledgeDocument.mockRejectedValue(new Error('qdrant write failed'));

    await runWorker();

    expect(stderrText()).toContain('qdrant write failed');
    expect(exit).toHaveBeenCalledWith(1);
    expect(stdoutText()).toBe('');
  });

  test('reports a non-Error rejection without crashing the handler', async () => {
    mocks.ingestKnowledgeDocument.mockRejectedValue('a bare string rejection');

    await runWorker();

    expect(stderrText()).toContain('a bare string rejection');
    expect(exit).toHaveBeenCalledWith(1);
  });
});

/**
 * GitHub issue #633, review CR-001. The result line stays in the Job pod's log, and a uri has no length of its own, so the line
 * holds the first 2,048 characters of it. The runner gives the caller the request's own uri back.
 */
describe('knowledge-ingest-worker — the result line holds at most 2,048 characters of the uri', () => {
  const longUri = `github:${'w'.repeat(100_000)}`;

  beforeEach(() => {
    process.env.KNOWLEDGE_INGESTION_CONTENT = '# Doc';
    process.env.KNOWLEDGE_INGESTION_URI = longUri;
  });

  test('a success result: the uri is cut, every other field is as it was', async () => {
    mocks.ingestKnowledgeDocument.mockResolvedValue({ ...OK_RESULT, uri: longUri });

    await runWorker();

    expect(stdoutText().length).toBeLessThan(4096);
    expect(stdoutText()).toBe(`${JSON.stringify({ ...OK_RESULT, uri: longUri.slice(0, 2048) })}\n`);
    expect(mocks.ingestKnowledgeDocument.mock.calls[0][0].uri === longUri).toBe(true);
  });

  test('a failed result that holds the uri in its error: it is cut, and the worker still exits 1', async () => {
    const error = { message: 'Document body is empty', operation: 'ingest', uri: longUri };
    mocks.ingestKnowledgeDocument.mockResolvedValue({ success: false, error });

    await runWorker();

    expect(stdoutText().length).toBeLessThan(4096);
    expect(JSON.parse(stdoutText())).toEqual({ success: false, error: { ...error, uri: longUri.slice(0, 2048) } });
    expect(exit).toHaveBeenCalledWith(1);
  });
});

/**
 * Issue #242 / design D6. The worker is the container's PID 1 (`node …` with no
 * init). The kernel does not apply SIGTERM's default action to PID 1, so without
 * a handler a deleted Job's pod stays Terminating — and the worker keeps writing
 * — until SIGKILL at the 30 s grace period. A handler that exits at once is what
 * makes the Job delete actually stop the worker.
 */
describe('knowledge-ingest-worker — SIGTERM', () => {
  beforeEach(() => {
    process.env.KNOWLEDGE_INGESTION_CONTENT = '# Doc';
    process.env.KNOWLEDGE_INGESTION_URI = 'https://example.com/doc.md';
  });

  /** Invoke the one registered SIGTERM listener the way Node does. */
  function deliverSigterm(): void {
    expect(sigtermListeners).toHaveLength(1);
    sigtermListeners[0]('SIGTERM', 15);
  }

  test('registers exactly one SIGTERM listener per start', async () => {
    await runWorker();

    const sigtermRegistrations = processOn.mock.calls.filter(([event]) => event === 'SIGTERM');
    expect(sigtermRegistrations).toHaveLength(1);
    expect(typeof sigtermRegistrations[0][1]).toBe('function');
    expect(sigtermListeners).toHaveLength(1);
  });

  test('registers the listener before plugin setup begins, so a signal during start-up also exits', async () => {
    await runWorker();

    const sigtermCall = processOn.mock.calls.findIndex(([event]) => event === 'SIGTERM');
    expect(sigtermCall).toBeGreaterThanOrEqual(0);
    const registeredAt = processOn.mock.invocationCallOrder[sigtermCall];

    expect(registeredAt).toBeLessThan(mocks.parsePluginConfig.mock.invocationCallOrder[0]);
    expect(registeredAt).toBeLessThan(mocks.discoverPlugins.mock.invocationCallOrder[0]);
  });

  test('exits with 143 at once when the signal arrives while plugin discovery is still pending', async () => {
    mocks.discoverPlugins.mockReturnValue(neverSettles<void>());

    await startWorker();
    await vi.waitFor(() => expect(mocks.discoverPlugins).toHaveBeenCalledTimes(1));

    deliverSigterm();

    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(143);
    expect(mocks.ingestKnowledgeDocument).not.toHaveBeenCalled();
  });

  test('exits with 143 at once, doing nothing else, when the signal arrives mid-ingest', async () => {
    mocks.ingestKnowledgeDocument.mockReturnValue(neverSettles());

    await startWorker();
    await vi.waitFor(() => expect(mocks.ingestKnowledgeDocument).toHaveBeenCalledTimes(1));

    const before = {
      parse: mocks.parsePluginConfig.mock.calls.length,
      discover: mocks.discoverPlugins.mock.calls.length,
      registry: mocks.initializePluginRegistry.mock.calls.length,
      ingest: mocks.ingestKnowledgeDocument.mock.calls.length,
    };

    deliverSigterm();

    // The handler is synchronous: the exit has already been requested.
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(143);

    // It runs nothing else — no plugin call, no store, no second ingest.
    expect(mocks.parsePluginConfig.mock.calls).toHaveLength(before.parse);
    expect(mocks.discoverPlugins.mock.calls).toHaveLength(before.discover);
    expect(mocks.initializePluginRegistry.mock.calls).toHaveLength(before.registry);
    expect(mocks.ingestKnowledgeDocument.mock.calls).toHaveLength(before.ingest);

    // No result line: the signalled worker reports nothing on stdout.
    expect(stdoutText()).toBe('');
  });

  test('says on stderr, in one short line, why it exited', async () => {
    mocks.ingestKnowledgeDocument.mockReturnValue(neverSettles());

    await startWorker();
    await vi.waitFor(() => expect(mocks.ingestKnowledgeDocument).toHaveBeenCalledTimes(1));

    deliverSigterm();

    const text = stderrText();
    expect(text).toContain('SIGTERM');
    expect(text.endsWith('\n')).toBe(true);
    expect(text.trimEnd().split('\n')).toHaveLength(1);
  });
});

describe('knowledge-ingest-worker — an unsignalled run is unaffected by the SIGTERM handler', () => {
  beforeEach(() => {
    process.env.KNOWLEDGE_INGESTION_CONTENT = '# Doc';
    process.env.KNOWLEDGE_INGESTION_URI = 'https://example.com/doc.md';
  });

  test('success: prints the result line, never calls process.exit, and never exits 143', async () => {
    await runWorker();

    expect(stdoutText()).toBe(`${JSON.stringify(OK_RESULT)}\n`);
    expect(exit.mock.calls).toEqual([]);
  });

  test('reported failure: prints the result line, then exits 1 once and only 1', async () => {
    const failure = { success: false, error: { message: 'embedding service unavailable' } };
    mocks.ingestKnowledgeDocument.mockResolvedValue(failure);

    await runWorker();

    expect(JSON.parse(stdoutText())).toEqual(failure);
    expect(exit.mock.calls).toEqual([[1]]);
  });

  test('thrown error: reports it on stderr, then exits 1 once and only 1', async () => {
    mocks.ingestKnowledgeDocument.mockRejectedValue(new Error('qdrant write failed'));

    await runWorker();

    expect(stderrText()).toContain('qdrant write failed');
    expect(exit.mock.calls).toEqual([[1]]);
  });
});
