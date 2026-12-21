/**
 * No log line of a knowledge ingest holds the whole of a long uri, and the frontmatter refusal does not answer with it
 * (GitHub issue #633).
 *
 * A uri has no length of its own below the 64 MB request body cap (the REST pattern allows any length, the MCP tool only checks
 * that it is a string). Every line an ingest writes holds at most its first 2,048 characters, the cut of #617's refusal lines.
 *
 * The ingest runs for real: the REST router, the manageKnowledge handler, the direct-mode core and the Job runner, with only the
 * agentic-tools plugin and the embedding service faked. The logger records what it is given, and a line's size is that of the line
 * the server's ConsoleLogger writes for that call, at DEBUG level so that the debug lines are measured too.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/core/plugin-registry', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/embedding-service', () => ({
  EmbeddingService: vi.fn(),
}));

import { EmbeddingService } from '../../../src/core/embedding-service';
import { ConsoleLogger, LogLevel } from '../../../src/core/error-handling';
import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry';
import { RestToolRegistry } from '../../../src/interfaces/rest-registry';
import { handleManageKnowledgeTool } from '../../../src/tools/manage-knowledge';
import { routerAnswer, routerLogger } from './helpers/rest-router-harness';

const MEGABYTE = 1024 * 1024;
/** The uri of the issue's measurement: 60 MB, inside the body cap and inside the REST uri pattern. */
const HUGE_URI = `github:${'u'.repeat(60 * MEGABYTE - 'github:'.length)}`;
/** A long uri the Job runner accepts (under 131,047 bytes), so the Job-mode lines after its size check are reached. */
const LONG_URI = `github:${'v'.repeat(100_000 - 'github:'.length)}`;
const SHORT_URI = 'github:test-org/test-repo/docs/issue-633.md';
/**
 * "A few KB": an error line holds the cut uri (2 KB) and also the error's message (cut by the logger to 500 characters), its stack
 * frames and the validation errors. Unfixed, the lines of these tests are 100 KB to 188 MB.
 */
const BOUNDED_LINE_BYTES = 8192;

const BODY = 'A document long enough to pass the fifty-character content minimum for an ingest.';
const BAD_YAML = ['---', 'title: [', '---', BODY].join('\n');
const BAD_FIELDS = ['---', 'lifecycle-state: nonsense', '---', BODY].join('\n');

const LEVELS = ['debug', 'info', 'warn', 'error', 'fatal'] as const;

interface Line {
  level: string;
  message: string;
  bytes: number;
}

const lines = (): Line[] =>
  LEVELS.flatMap((level) =>
    vi.mocked(routerLogger[level]).mock.calls.map((call) => {
      let bytes = 0;
      const real = new ConsoleLogger('test', LogLevel.DEBUG, (line) => {
        bytes += Buffer.byteLength(line);
      });
      (real[level] as (...args: unknown[]) => void)(...call);
      return { level, message: String(call[0]), bytes };
    })
  );

/** Every line is a few KB at most. Named by message, so a failure says which line is too long (never printing it). */
const expectAllBounded = () => {
  const tooLong = lines()
    .filter((line) => line.bytes === 0 || line.bytes >= BOUNDED_LINE_BYTES)
    .map((line) => `${line.level} "${line.message}": ${line.bytes} bytes`);
  expect(tooLong).toEqual([]);
};

const messages = () => lines().map((line) => line.message);

/** The fields of the one line with this message: the data argument (the third one for error and fatal). */
const fieldsOf = (level: (typeof LEVELS)[number], message: string): Record<string, unknown> => {
  const calls = vi.mocked(routerLogger[level]).mock.calls.filter((call) => call[0] === message);
  expect(calls).toHaveLength(1);
  return (level === 'error' || level === 'fatal' ? calls[0][2] : calls[0][1]) as Record<string, unknown>;
};

/** A cut uri is compared as a boolean, so a failure never prints megabytes. */
const expectCutUri = (fields: Record<string, unknown>, uri: string) => {
  expect((fields.uri as string).length).toBe(2048);
  expect(fields.uri === uri.slice(0, 2048)).toBe(true);
};

async function put(body: Record<string, unknown>) {
  const registry = new RestToolRegistry(routerLogger);
  registry.registerTool({
    name: 'manageKnowledge',
    description: 'manageKnowledge',
    inputSchema: {},
    handler: async (...args: unknown[]) => handleManageKnowledgeTool(args[0] as never, null, routerLogger, args[3] as string),
  });
  return routerAnswer('PUT', '/api/v1/knowledge', body, {}, registry);
}

async function mcpIngest(uri: string, content: string): Promise<{ success: boolean; error?: Record<string, unknown> }> {
  const response = await handleManageKnowledgeTool({ operation: 'ingest', uri, content } as never, null, routerLogger, 'req-633');
  return JSON.parse(response.content[0].text);
}

const reply = (data: unknown) => ({ success: true, result: { success: true, data } }) as never;

/** An agentic-tools plugin with an empty collection that takes every write. */
function workingPlugin() {
  vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string, args: unknown) => {
    const { id, ifAbsent } = (args ?? {}) as { id?: string; ifAbsent?: boolean };
    switch (tool) {
      case 'vector_query':
        return reply([]);
      case 'knowledge_chunk':
        return reply({ chunks: [{ id: 'chunk-1', content: BODY, chunkIndex: 0, totalChunks: 1, checksum: 'abc' }], totalChunks: 1 });
      case 'vector_store':
        return reply(ifAbsent ? { id, created: true } : { id });
      default:
        return reply({});
    }
  });
}

/** A Job the plugin applies, that completes, and whose worker prints `result` as its last log line. */
function completingJob(result: unknown) {
  vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string, args: unknown) => {
    const command = ((args ?? {}) as { args?: string[] }).args ?? [];
    if (tool === 'kubectl_logs') return reply(JSON.stringify(result));
    if (tool === 'kubectl_exec_command' && command.includes('pods')) return reply('ingest-pod-1');
    if (tool === 'kubectl_exec_command') return reply('Complete');
    return reply('applied');
  });
}

const originalEnv = process.env;

beforeEach(() => {
  vi.resetAllMocks();
  process.env = { ...originalEnv };
  delete process.env.KNOWLEDGE_INGESTION_MODE;
  delete process.env.KNOWLEDGE_CONTENT_MAX_LENGTH;
  delete process.env.KNOWLEDGE_CONTENT_MIN_LENGTH;
  delete process.env.KNOWLEDGE_INGESTION_NAMESPACE;
  delete process.env.KNOWLEDGE_URI_PATTERN;
  delete process.env.KNOWLEDGE_DEDUPLICATION_ENABLED;
  process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'dot-ai:test';
  process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.dot-ai.svc.cluster.local:8080';
  process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '2';
  vi.mocked(isPluginInitialized).mockReturnValue(true);
  vi.mocked(EmbeddingService).mockImplementation(function () {
    return {
      isAvailable: () => true,
      getStatus: () => ({ reason: undefined }),
      getDimensions: () => 3,
      generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
    } as never;
  });
  workingPlugin();
});

afterEach(() => {
  process.env = originalEnv;
});

describe('a direct-mode ingest with valid content and a 60 MB uri', () => {
  test('over REST: every line is a few KB at most, and the request lines hold the first 2,048 characters of the uri', async () => {
    const { status } = await put({ uri: HUGE_URI, content: BODY });

    expect(status).toBe(200);
    expectCutUri(fieldsOf('info', 'Processing knowledge ingest request'), HUGE_URI);
    expectCutUri(fieldsOf('info', 'Knowledge ingest request completed'), HUGE_URI);
    expectCutUri(fieldsOf('info', 'Starting document ingestion'), HUGE_URI);
    expectCutUri(fieldsOf('info', 'Document ingestion completed'), HUGE_URI);
    expectAllBounded();
  });

  test('the uri the plugin stores is still the whole one: only the log lines are cut', async () => {
    await mcpIngest(HUGE_URI, BODY);

    const chunkCall = vi.mocked(invokePluginTool).mock.calls.find((call) => call[1] === 'knowledge_chunk');
    const storeCall = vi.mocked(invokePluginTool).mock.calls.find((call) => call[1] === 'vector_store');
    expect((chunkCall?.[2] as { uri: string }).uri === HUGE_URI).toBe(true);
    expect((storeCall?.[2] as { payload: { uri: string } }).payload.uri === HUGE_URI).toBe(true);
  });

  test('a failed similarity search: its warning holds the cut uri', async () => {
    const registry = new RestToolRegistry(routerLogger);
    registry.registerTool({
      name: 'manageKnowledge',
      description: 'manageKnowledge',
      inputSchema: {},
      handler: async (...args: unknown[]) => {
        if ((args[0] as { operation: string }).operation === 'search') throw new Error('search is down');
        return handleManageKnowledgeTool(args[0] as never, null, routerLogger, args[3] as string);
      },
    });

    await routerAnswer('PUT', '/api/v1/knowledge', { uri: HUGE_URI, content: BODY }, {}, registry);

    expectCutUri(fieldsOf('warn', 'Similarity detection failed'), HUGE_URI);
    expectAllBounded();
  });

  test('a plugin that fails to chunk: every line is bounded', async () => {
    vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string) =>
      tool === 'vector_query' ? reply([]) : ({ success: false, error: { message: 'chunker is down' } } as never)
    );

    const result = await mcpIngest(HUGE_URI, BODY);

    expect(result.success).toBe(false);
    expectCutUri(fieldsOf('error', 'Plugin chunking failed'), HUGE_URI);
    expectAllBounded();
  });

  test('a plugin that cannot be reached: every line is bounded', async () => {
    vi.mocked(invokePluginTool).mockRejectedValue(new Error('connection refused'));

    const result = await mcpIngest(HUGE_URI, BODY);

    expect(result.success).toBe(false);
    expectCutUri(fieldsOf('error', 'Document ingestion failed'), HUGE_URI);
    expectAllBounded();
  });

  test('a store that fails after the version was claimed: the rollback and failure lines are bounded', async () => {
    vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string, args: unknown) => {
      const { id, ifAbsent } = (args ?? {}) as { id?: string; ifAbsent?: boolean };
      if (tool === 'vector_query') return reply([]);
      if (tool === 'knowledge_chunk') {
        const chunk = (chunkIndex: number) => ({ id: `chunk-${chunkIndex}`, content: BODY, chunkIndex, totalChunks: 2, checksum: 'abc' });
        return reply({ chunks: [chunk(0), chunk(1)], totalChunks: 2 });
      }
      if (tool === 'vector_store') {
        return ifAbsent ? reply({ id, created: true }) : ({ success: false, error: { message: 'disk full' } } as never);
      }
      return reply({});
    });

    await mcpIngest(HUGE_URI, BODY);

    expectCutUri(fieldsOf('info', 'Rolling back partially-written new version after store failure'), HUGE_URI);
    expectAllBounded();
  });
});

describe.each([
  ['direct', undefined],
  ['Job', 'job'],
])('the frontmatter refusal in %s mode with a 60 MB uri', (_name, mode) => {
  beforeEach(() => {
    if (mode) process.env.KNOWLEDGE_INGESTION_MODE = mode;
  });

  test.each([
    ['unreadable frontmatter', BAD_YAML, 'Invalid frontmatter in document'],
    ['frontmatter that fails the schema', BAD_FIELDS, 'Frontmatter failed OKF schema validation'],
  ])('%s: the line and the answer hold the first 2,048 characters of the uri', async (_case, content, logMessage) => {
    const result = await mcpIngest(HUGE_URI, content);

    expect(result.success).toBe(false);
    const message = result.error?.message as string;
    expect(message.startsWith(`Invalid frontmatter in document: ${HUGE_URI.slice(0, 2048)}`)).toBe(true);
    expect(message.includes(HUGE_URI.slice(0, 2049))).toBe(false);
    expect(JSON.stringify(result).length).toBeLessThan(10_000);
    expectCutUri(fieldsOf('error', logMessage), HUGE_URI);
    expectAllBounded();
  });

  test('over REST: the response and every line are a few KB at most', async () => {
    const { status, body } = await put({ uri: HUGE_URI, content: BAD_FIELDS });

    expect(status).toBe(500);
    expect(body.error?.code).toBe('INGEST_ERROR');
    expect(JSON.stringify(body).length).toBeLessThan(10_000);
    expectAllBounded();
  });

  test('a short uri is answered and logged whole, as before, with the validation errors', async () => {
    const result = await mcpIngest(SHORT_URI, BAD_FIELDS);

    const errors = result.error?.validationErrors as string[];
    expect(errors.length).toBeGreaterThan(0);
    expect(result.error?.message).toBe(`Invalid frontmatter in document: ${SHORT_URI} (${errors.join('; ')})`);
    expect(fieldsOf('error', 'Frontmatter failed OKF schema validation')).toMatchObject({ uri: SHORT_URI, validationErrors: errors });
  });
});

describe('a Job-mode ingest', () => {
  beforeEach(() => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';
  });

  test('a 60 MB uri over REST: refused by the runner, and every line on the way is a few KB at most', async () => {
    const { status } = await put({ uri: HUGE_URI, content: BODY });

    expect(status).toBe(400);
    expectCutUri(fieldsOf('info', 'Submitting knowledge ingestion as Kubernetes Job'), HUGE_URI);
    expectAllBounded();
  });

  test('a long uri the runner accepts: the submit and completion lines hold the cut uri', async () => {
    completingJob({ success: true, operation: 'ingest', chunksCreated: 1, chunkIds: ['c1'], uri: 'x', message: 'Ingested' });

    const { status } = await put({ uri: LONG_URI, content: BODY });

    expect(status).toBe(200);
    expectCutUri(fieldsOf('info', 'Submitting knowledge ingestion as Kubernetes Job'), LONG_URI);
    expectCutUri(fieldsOf('info', 'Knowledge ingestion job completed'), LONG_URI);
    expectAllBounded();
  });

  // The worker prints the uri cut (GitHub issue #633): the answer to the caller keeps the whole one, as before.
  test('a long uri: the answer holds the whole uri although the worker printed it cut', async () => {
    completingJob({ success: true, operation: 'ingest', chunksCreated: 1, chunkIds: ['c1'], uri: LONG_URI.slice(0, 2048), message: 'Ingested' });

    const result = (await mcpIngest(LONG_URI, BODY)) as { success: boolean; uri?: string };

    expect(result.success).toBe(true);
    expect(result.uri === LONG_URI).toBe(true);
  });

  test("a short uri: the answer holds what the worker printed", async () => {
    completingJob({ success: true, operation: 'ingest', chunksCreated: 1, chunkIds: ['c1'], uri: 'github:as/printed', message: 'Ingested' });

    const result = (await mcpIngest(SHORT_URI, BODY)) as { success: boolean; uri?: string };

    expect(result.uri).toBe('github:as/printed');
  });

  test('a failed submit: its error line holds the cut uri', async () => {
    vi.mocked(invokePluginTool).mockResolvedValue({ success: false, error: { message: 'forbidden' } } as never);

    await mcpIngest(LONG_URI, BODY);

    expectCutUri(fieldsOf('error', 'Knowledge ingestion job failed'), LONG_URI);
    expectAllBounded();
  });

  test('a failure before the runner measures the uri (no job image): the line holds the cut uri of 60 MB', async () => {
    delete process.env.KNOWLEDGE_INGESTION_JOB_IMAGE;

    await mcpIngest(HUGE_URI, BODY);

    expectCutUri(fieldsOf('error', 'Knowledge ingestion job failed'), HUGE_URI);
    expectAllBounded();
  });

  test('a conflict the worker reports: its error line holds the cut uri', async () => {
    completingJob({ success: false, error: { code: 'INGEST_VERSION_CONFLICT', message: 'lost', attempts: 5 } });

    await mcpIngest(LONG_URI, BODY);

    expectCutUri(fieldsOf('error', 'Knowledge ingestion job failed'), LONG_URI);
    expectAllBounded();
  });
});

describe.each([
  ['direct', undefined],
  ['Job', 'job'],
])('a uri that is not a string, in %s mode (the generic tool route does not check types)', (_name, mode) => {
  beforeEach(() => {
    if (mode) process.env.KNOWLEDGE_INGESTION_MODE = mode;
  });

  test.each([
    ['valid content', BODY],
    ['unreadable frontmatter', BAD_YAML],
    ['frontmatter that fails the schema', BAD_FIELDS],
  ])('%s: no line holds its text', async (_case, content) => {
    await mcpIngest([HUGE_URI] as unknown as string, content).catch(() => undefined);

    expectAllBounded();
  });
});

describe('short uris are logged as before', () => {
  test('a direct-mode ingest over REST writes the whole uri on each of its lines', async () => {
    await put({ uri: SHORT_URI, content: BODY });

    expect(messages()).toContain('Document ingestion completed');
    for (const message of [
      'Processing knowledge ingest request',
      'Knowledge ingest request completed',
      'Starting document ingestion',
      'Document ingestion completed',
    ]) {
      expect(fieldsOf('info', message).uri).toBe(SHORT_URI);
    }
  });
});
