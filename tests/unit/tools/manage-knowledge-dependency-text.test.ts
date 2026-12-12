/**
 * The plugin's text and the Job runner's raw text stay in the server log, not in manageKnowledge's answer (GitHub issue #385).
 *
 * Path 1, plugin error results passed through as data: search answered the plugin's error text in `error.error`, and a
 * direct-mode ingest put it in `error.error` of "Document chunking failed", "Failed to initialize knowledge collection" and
 * "Failed to store chunk" (the REST routes forward that object as `details`). The plugin here does not throw: it answers
 * `success: false`, at the call level or inside the tool's result, as it does when Qdrant or the chunker fails.
 *
 * Path 2, Job-mode ingest: the Job branch answered the runner's thrown message as `message` and `error.error`, and that
 * message is raw plugin or kubectl text for a failed submit, status query or log read, or an unparsable result line. The
 * runner's and the worker's own messages (a Job that reported Failed, a timeout, the worker's result) keep their text:
 * tests/integration/tools/manage-knowledge-failed-ingest-job.test.ts pins the first.
 *
 * Each failure answers its own message, its operation and the same keys as before; `error.error` (and, in Job mode,
 * `message`) is a fixed text naming the requestId; the dependency's text reaches the server log only.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../../src/core/plugin-registry.js', () => ({
  isPluginInitialized: vi.fn(),
  invokePluginTool: vi.fn(),
}));

vi.mock('../../../src/core/embedding-service.js', () => ({
  EmbeddingService: vi.fn(),
}));

import type { Logger } from '../../../src/core/error-handling';
import { EmbeddingService } from '../../../src/core/embedding-service.js';
import { invokePluginTool, isPluginInitialized } from '../../../src/core/plugin-registry.js';
import { handleManageKnowledgeTool, type ManageKnowledgeInput } from '../../../src/tools/manage-knowledge.js';
import { CANARY_TEXT, CREDENTIAL, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';

type InvokeAnswer = Awaited<ReturnType<typeof invokePluginTool>>;

const URI = 'https://github.com/test-org/test-repo/blob/main/docs/issue-385.md';
const CONTENT = 'A document long enough to pass the fifty-character content minimum for an ingest.';
const REQUEST_ID = 'req-385';
const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };
const originalEnv = process.env;

const ok = (data: unknown): InvokeAnswer => ({ sessionId: 's', success: true, result: { success: true, data }, state: {} });
/** The plugin call itself fails: `success: false` with the plugin's message. */
const callFailure = (message: string): InvokeAnswer => ({ sessionId: 's', success: false, error: { code: 'FAKE', message }, state: {} });
/** The call succeeds, and the tool's own result says it failed (how the plugin reports a Qdrant or kubectl error). */
const toolFailure = (message: string): InvokeAnswer => ({
  sessionId: 's',
  success: true,
  result: { success: false, error: message, message },
  state: {},
});

const fixed = (action: string) => `An unexpected error occurred while ${action} (requestId ${REQUEST_ID})`;

async function manage(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await handleManageKnowledgeTool(args as unknown as ManageKnowledgeInput, null, logger, REQUEST_ID);
  return JSON.parse(response.content[0].text) as Record<string, unknown>;
}

/**
 * The plugin of an empty, working knowledge base (no stored chunks, two chunks for the document, every write stored),
 * except that `failing` answers the tool it names.
 */
function knowledgeBasePlugin(failing: (tool: string, args: Record<string, unknown>) => InvokeAnswer | undefined): void {
  vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string, args: Record<string, unknown>) => {
    const answer = failing(tool, args);
    if (answer) return answer;
    switch (tool) {
      case 'vector_query':
        return ok([]);
      case 'knowledge_chunk':
        return ok({
          chunks: ['One.', 'Two.'].map((content, chunkIndex) => ({
            id: `new-v${args.version}-${chunkIndex}`,
            content,
            chunkIndex,
            totalChunks: 2,
            checksum: `checksum-${chunkIndex}`,
          })),
          totalChunks: 2,
          uri: URI,
        });
      case 'vector_store':
        return ok(args.ifAbsent ? { created: true } : {});
      default:
        return ok({});
    }
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env = { ...originalEnv };
  delete process.env.KNOWLEDGE_INGESTION_MODE;
  vi.mocked(isPluginInitialized).mockReturnValue(true);
  vi.mocked(EmbeddingService).mockImplementation(function () {
    return {
      isAvailable: () => true,
      getStatus: () => ({ reason: undefined }),
      getDimensions: () => 3,
      generateEmbedding: vi.fn().mockResolvedValue([0.1, 0.2, 0.3]),
    } as never;
  });
});

afterEach(() => {
  process.env = originalEnv;
});

describe('search, when the plugin answers with an error', () => {
  describe.each([
    ['the plugin call fails', callFailure(CANARY_TEXT)],
    ["the tool's result says it failed", toolFailure(CANARY_TEXT)],
  ])('%s', (_label, answer) => {
    test('answers "Search failed" with a fixed error naming the requestId', async () => {
      knowledgeBasePlugin((tool) => (tool === 'vector_search' ? answer : undefined));

      expect(await manage({ operation: 'search', query: 'kubernetes' })).toEqual({
        success: false,
        error: { message: 'Search failed', operation: 'search', error: fixed('searching the knowledge base') },
      });
    });

    test("keeps the plugin's text out of the answer, and logs it", async () => {
      knowledgeBasePlugin((tool) => (tool === 'vector_search' ? answer : undefined));

      expectNoCanaryIn(await manage({ operation: 'search', query: 'kubernetes' }));
      expectCanaryLogged(logger, 'Knowledge base search failed', { requestId: REQUEST_ID }, 'string');
    });
  });

  test("still answers the service's own reason when the plugin system is not available", async () => {
    vi.mocked(isPluginInitialized).mockReturnValue(false);

    expect(await manage({ operation: 'search', query: 'kubernetes' })).toEqual({
      success: false,
      error: { message: 'Search failed', operation: 'search', error: 'Plugin system not available' },
    });
  });

  test('a collection that does not exist yet is still an empty result, not an error', async () => {
    knowledgeBasePlugin((tool) => (tool === 'vector_search' ? callFailure('Collection knowledge-base Not Found') : undefined));

    expect(await manage({ operation: 'search', query: 'kubernetes' })).toMatchObject({ success: true, chunks: [], totalMatches: 0 });
  });
});

describe('a direct-mode ingest, when the plugin answers with an error', () => {
  const ingest = () => manage({ operation: 'ingest', uri: URI, content: CONTENT });

  describe.each([
    [
      'chunking (the plugin call fails)',
      (tool: string) => (tool === 'knowledge_chunk' ? callFailure(CANARY_TEXT) : undefined),
      { message: 'Document chunking failed' },
      'chunking the document',
      'Plugin chunking failed',
    ],
    [
      "chunking (the tool's result says it failed)",
      (tool: string) => (tool === 'knowledge_chunk' ? toolFailure(CANARY_TEXT) : undefined),
      { message: 'Document chunking failed' },
      'chunking the document',
      'Plugin chunking failed',
    ],
    [
      'initializing the collection',
      (tool: string) => (tool === 'collection_initialize' ? callFailure(CANARY_TEXT) : undefined),
      { message: 'Failed to initialize knowledge collection' },
      'initializing the knowledge collection',
      'Collection initialization failed',
    ],
    [
      'storing the first chunk (the claim)',
      (tool: string, args: Record<string, unknown>) => (tool === 'vector_store' && args.ifAbsent ? toolFailure(CANARY_TEXT) : undefined),
      { message: 'Failed to store chunk', chunkId: 'new-v1-0' },
      "storing the document's chunks",
      'Failed to store chunk',
    ],
    [
      'storing a later chunk',
      (tool: string, args: Record<string, unknown>) => (tool === 'vector_store' && !args.ifAbsent ? callFailure(CANARY_TEXT) : undefined),
      { message: 'Failed to store chunk', chunkId: 'new-v1-1' },
      "storing the document's chunks",
      'Failed to store chunk',
    ],
  ])('%s', (_label, failing, fields, action, logMessage) => {
    test('answers its own message and keys, with a fixed error naming the requestId', async () => {
      knowledgeBasePlugin(failing);

      expect(await ingest()).toEqual({ success: false, error: { ...fields, operation: 'ingest', error: fixed(action) } });
    });

    test("keeps the plugin's text out of the answer, and logs it", async () => {
      knowledgeBasePlugin(failing);

      expectNoCanaryIn(await ingest());
      expectCanaryLogged(logger, logMessage, { requestId: REQUEST_ID }, 'string');
    });
  });
});

describe('a Job-mode ingest', () => {
  const ingest = () => manage({ operation: 'ingest', uri: URI, content: CONTENT });

  beforeEach(() => {
    process.env.KNOWLEDGE_INGESTION_MODE = 'job';
    process.env.KNOWLEDGE_INGESTION_JOB_IMAGE = 'nlp-ms:test';
    process.env.KNOWLEDGE_INGESTION_PLUGIN_URL = 'http://agentic-tools.nlp-ms.svc.cluster.local:8080';
    process.env.KNOWLEDGE_INGESTION_JOB_POLL_MS = '2';
    process.env.KNOWLEDGE_INGESTION_POD_LOOKUP_RETRY_MS = '1';
  });

  /**
   * The cluster as the Job runner sees it through the plugin: the Job applies, its status query answers `status`, its pods
   * are `pods`, the failed pod's log tail is `failedPodLog`, and the succeeded pod's last log line is `resultLine`. Any tool
   * `failing` answers wins.
   */
  function cluster(options: {
    status?: InvokeAnswer;
    pods?: string;
    failedPodLog?: string;
    resultLine?: string;
    failing?: (tool: string, args: Record<string, unknown>) => InvokeAnswer | undefined;
  }): void {
    vi.mocked(invokePluginTool).mockImplementation(async (_plugin: string, tool: string, args: Record<string, unknown>) => {
      const answer = options.failing?.(tool, args);
      if (answer) return answer;
      const kubectlArgs = (args.args as string[] | undefined) ?? [];
      if (tool === 'kubectl_apply') return ok('job.batch/kb-ingest created');
      if (tool === 'kubectl_exec_command' && kubectlArgs[0] === 'get' && kubectlArgs[1]?.startsWith('job/')) {
        return options.status ?? ok('Complete');
      }
      if (tool === 'kubectl_exec_command' && kubectlArgs.includes('--field-selector=status.phase=Succeeded')) {
        return ok('kb-ingest-pod-ok');
      }
      if (tool === 'kubectl_exec_command' && kubectlArgs[0] === 'get' && kubectlArgs[1] === 'pods') {
        return ok(options.pods ?? '');
      }
      if (tool === 'kubectl_exec_command' && kubectlArgs[0] === 'delete') return ok('job.batch deleted');
      if (tool === 'kubectl_logs' && args.resource === 'pod/kb-ingest-pod-ok') return ok(options.resultLine ?? '');
      if (tool === 'kubectl_logs') return ok(options.failedPodLog ?? '');
      return ok({});
    });
  }

  describe.each([
    ['the plugin call that submits the Job fails', { failing: (tool: string) => (tool === 'kubectl_apply' ? callFailure(CANARY_TEXT) : undefined) }],
    ['kubectl refuses the Job', { failing: (tool: string) => (tool === 'kubectl_apply' ? toolFailure(CANARY_TEXT) : undefined) }],
    ["the Job's status query fails at the plugin", { status: callFailure(CANARY_TEXT) }],
    ["kubectl cannot read the Job's status", { status: toolFailure(CANARY_TEXT), pods: 'kb-ingest-pod-1=Running' }],
    [
      "the plugin call that reads the Job's logs fails",
      { failing: (tool: string, args: Record<string, unknown>) => (tool === 'kubectl_logs' && args.resource === 'pod/kb-ingest-pod-ok' ? callFailure(CANARY_TEXT) : undefined) },
    ],
    ["the Job's last log line is not a result", { resultLine: JSON.stringify(CANARY_TEXT) }],
  ])('when %s', (_label, options) => {
    test('answers a fixed message naming the requestId, in the same two places and with the same keys', async () => {
      cluster(options);

      const message = fixed('ingesting the document');
      expect(await ingest()).toEqual({ success: false, error: { message, operation: 'ingest', error: message } });
    });

    test('keeps the plugin and kubectl text out of the answer, and logs it', async () => {
      cluster(options);

      expectNoCanaryIn(await ingest());
      expectCanaryLogged(logger, 'Knowledge ingestion job failed', { requestId: REQUEST_ID, uri: URI });
    });
  });

  describe("the runner's and the worker's own messages keep their text", () => {
    const failureResultLine = (message: string) =>
      JSON.stringify({ success: false, error: { message, operation: 'ingest', uri: URI } });

    // Review CR-001: the runner's message for a Failed or timed-out Job carries the worker's failure result (the caller sees
    // it, #400), so the server log line goes through logUnexpectedError too: bounded, and a credential redacted. The result
    // is redacted before it is in the message, and so is the tail the runner writes to the server log.
    test("a Failed Job's diagnostics: a credential in the worker's result does not reach the caller or the server log", async () => {
      cluster({ status: ok('Failed'), pods: 'kb-ingest-pod-1=Failed', failedPodLog: failureResultLine(CANARY_TEXT) });

      const answer = await ingest();

      expect(answer).toMatchObject({
        success: false,
        error: {
          message: expect.stringMatching(
            /^Knowledge ingestion job did not complete \(pods: kb-ingest-pod-1=Failed; kb-ingest-pod-1 result: .+\): the Job reported the Failed condition$/
          ),
          operation: 'ingest',
        },
      });
      expect(JSON.stringify(answer)).not.toContain(CREDENTIAL);
      expectCanaryLogged(logger, 'Knowledge ingestion job failed', { requestId: REQUEST_ID, uri: URI }, 'KnowledgeIngestionJobError');
      // The tail warning is the other place the failed pod's text is logged.
      expect(vi.mocked(logger.warn).mock.calls.filter(([message]) => message === 'Knowledge ingestion job failed pod log tail')).toHaveLength(1);
      expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain(CREDENTIAL);
    });

    test('a Job that reported the Failed condition: the message with its pod summary and the worker\'s result, and none of the worker\'s log lines', async () => {
      cluster({
        status: ok('Failed'),
        pods: 'kb-ingest-pod-1=Failed kb-ingest-pod-2=Failed',
        failedPodLog: [
          '[2026-12-06T12:10:58.975Z] INFO [KnowledgeIngestWorker] Starting plugin discovery {"plugins":1}',
          `[2026-12-06T12:10:59.100Z] INFO [KnowledgeIngestWorker] Starting document ingestion {"requestId":"mcp_1","uri":"${URI}","contentSize":228}`,
          failureResultLine('Document body is empty after stripping frontmatter — nothing to ingest'),
        ].join('\n'),
      });

      const message =
        'Knowledge ingestion job did not complete (pods: kb-ingest-pod-1=Failed kb-ingest-pod-2=Failed; kb-ingest-pod-1 result: ' +
        'Document body is empty after stripping frontmatter — nothing to ingest): the Job reported the Failed condition';
      expect(await ingest()).toEqual({ success: false, error: { message, operation: 'ingest', error: message } });
    });

    test('a Job whose worker crashed before it printed a result: the message with its pod summary only', async () => {
      cluster({
        status: ok('Failed'),
        pods: 'kb-ingest-pod-1=Failed kb-ingest-pod-2=Failed',
        failedPodLog: 'Error: KNOWLEDGE_INGESTION_CONTENT is required\n    at main (worker.js:12)',
      });

      const message =
        'Knowledge ingestion job did not complete (pods: kb-ingest-pod-1=Failed kb-ingest-pod-2=Failed): the Job reported the Failed condition';
      expect(await ingest()).toEqual({ success: false, error: { message, operation: 'ingest', error: message } });
    });

    test('a Job that did not finish in time: the message with the timeout', async () => {
      process.env.KNOWLEDGE_INGESTION_JOB_TIMEOUT_SECONDS = '0.02';
      cluster({ status: ok(''), pods: 'kb-ingest-pod-1=Running' });

      const message = 'Knowledge ingestion job did not complete (pods: kb-ingest-pod-1=Running): timed out after 0.02s';
      expect(await ingest()).toEqual({ success: false, error: { message, operation: 'ingest', error: message } });
    });

    test("the worker's own failed result: its message, in the runner's words for it", async () => {
      cluster({
        resultLine: JSON.stringify({
          success: false,
          error: { message: 'Document chunking failed', operation: 'ingest', error: 'An unexpected error occurred while chunking the document (requestId job-1)' },
        }),
      });

      // The runner reports a failed result this way (knowledge-ingestion-job.test.ts pins it; GitHub issue #401 changed its
      // prefix from the one for an output that does not parse).
      const message = 'Knowledge ingestion job failed: Document chunking failed';
      expect(await ingest()).toEqual({ success: false, error: { message, operation: 'ingest', error: message } });
    });

    test('a Job that emitted no result: the message', async () => {
      cluster({ resultLine: '' });

      const message = 'Knowledge ingestion job did not emit a result';
      expect(await ingest()).toEqual({ success: false, error: { message, operation: 'ingest', error: message } });
    });
  });
});
