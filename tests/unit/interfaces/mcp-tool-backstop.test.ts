/**
 * An exception that escapes an MCP tool handler is answered with a fixed message, not its text (GitHub issue #385, path 5).
 *
 * The MCP SDK answers an exception a tool handler throws with the exception's message as `isError` content
 * (`@modelcontextprotocol/sdk` server/mcp.js, `createToolError(error.message)`). manageKnowledge's Job-mode frontmatter check
 * rethrows an error that is not a FrontmatterParseError, outside its handler's own catch. dispatchIntent's audit row used
 * to be a second such place: it read the operation catalogue after the handler's catch had answered, so a catalogue that
 * could not be loaded reached the backstop (GitHub issue #399 made those reads fail open, so it no longer does; the
 * dispatchIntent test here pins that). registerMcpTool wraps every tool handler: the answer keeps the SDK's shape (`isError` with one
 * text item) and is a fixed text naming a requestId; the exception's text reaches the server log only, under that
 * requestId and the tool's name.
 *
 * A real MCPServer is started and called through a real MCP client, as mcp-structured-output.test.ts does. The place is
 * made to throw by a module it calls (the frontmatter parser), not by the handler itself.
 *
 * Positive cases: a tool that answers normally is answered as before, and so does dispatchIntent when the catalogue
 * cannot be read at audit time.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { AddressInfo, createServer } from 'net';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { MCPServer as MCPServerType } from '../../../src/interfaces/mcp';
import { ConsoleLogger, type Logger } from '../../../src/core/error-handling';
import { auditDispatch } from '../../../src/db/audit-repository';
import { canaryError, expectCanaryLogged, expectNoCanaryIn } from '../core/_helpers/unexpected-error-canary';

vi.mock('../../../src/tools/operation-catalogue', async (importActual) => ({
  ...(await importActual<object>()),
  getOperationMeta: () => {
    throw canaryError();
  },
}));

vi.mock('../../../src/core/frontmatter', async (importActual) => ({
  ...(await importActual<object>()),
  splitFrontmatter: () => {
    throw canaryError();
  },
}));

vi.mock('../../../src/core/plugin-registry', async (importActual) => ({
  ...(await importActual<object>()),
  isPluginInitialized: () => true,
}));

vi.mock('../../../src/db/audit-repository', async (importActual) => ({
  ...(await importActual<object>()),
  auditDispatch: vi.fn().mockResolvedValue(undefined),
  auditResolution: vi.fn().mockResolvedValue(undefined),
}));

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));
process.env.KNOWLEDGE_INGESTION_MODE = 'job';
delete process.env.NLP_MS_AUTH_TOKEN;
process.env.NLP_MS_AUTH_DISABLED = 'true'; // a server with no token refuses every request (GitHub #806)
delete process.env.PORT;

/** The request id a tool call is minted: `mcp_<milliseconds>_<uuid v4>` (GitHub issue #406, design D1). */
const MCP_REQUEST_ID = 'mcp_\\d{13}_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';

const loggerError = vi.spyOn(ConsoleLogger.prototype, 'error');
const logger = { error: loggerError } as unknown as Logger;

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

describe('an exception that escapes an MCP tool handler', () => {
  let server: MCPServerType;
  let client: Client;

  beforeAll(async () => {
    const { MCPServer } = await import('../../../src/interfaces/mcp');
    const { NlpMs } = await import('../../../src/core');
    const port = await getFreePort();
    server = new MCPServer(new NlpMs(), { name: 'nlp-ms-test', version: '0.0.0-test', description: 'test', port, host: '127.0.0.1' });
    await server.start();
    client = new Client({ name: 'backstop-test', version: '1.0.0' }, { capabilities: {} });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/`)));
  });

  afterAll(async () => {
    await client?.close();
    await server?.stop();
  });

  beforeEach(() => {
    loggerError.mockClear();
    vi.mocked(auditDispatch).mockClear();
  });

  describe.each([
    [
      "manageKnowledge's Job-mode frontmatter check, when the parser fails unexpectedly",
      'manageKnowledge',
      { operation: 'ingest', uri: 'https://github.com/test-org/test-repo/blob/main/docs/issue-385.md', content: 'A document long enough to pass the fifty-character content minimum.' },
    ],
  ])('%s', (_label, name, args) => {
    test('is answered isError with a fixed text naming a requestId, in the shape the SDK answers it', async () => {
      const result = await client.callTool({ name, arguments: args });

      expect(result).toEqual({
        isError: true,
        content: [{ type: 'text', text: expect.stringMatching(new RegExp(`^An unexpected error occurred while running the ${name} tool \\(requestId ${MCP_REQUEST_ID}\\)$`)) }],
      });
    });

    test('keeps the exception text out of the answer, and logs it under that requestId and the tool name', async () => {
      const result = await client.callTool({ name, arguments: args });

      expectNoCanaryIn(result);
      const requestId = new RegExp(`\\(requestId (${MCP_REQUEST_ID})\\)`).exec((result.content as Array<{ text: string }>)[0].text)?.[1];
      expect(requestId).toEqual(expect.any(String));
      expectCanaryLogged(logger, 'MCP tool handler failed', { requestId, toolName: name });
    });
  });

  test("dispatchIntent's audit row, when the operation catalogue cannot be read, is written and the call keeps its own answer (issue #399)", async () => {
    const args = { resolveResult: { operation: { operation: 'createIntent', operationClass: 'create', service: 'ic-ms', inScope: true, confidence: 1 } } };

    const result = await client.callTool({ name: 'dispatchIntent', arguments: args });

    // Its own controlled answer (no verdict was posted), not the backstop's fixed text.
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
    expectNoCanaryIn(result);
    expect(loggerError.mock.calls.filter((call) => call[0] === 'MCP tool handler failed')).toHaveLength(0);
    // The row is written, with null for the two columns that read the catalogue, and each failed read is logged on its own.
    expect(auditDispatch).toHaveBeenCalledTimes(1);
    expect(vi.mocked(auditDispatch).mock.calls[0][0]).toMatchObject({ outcome: 'error', operation: 'createIntent', target_service: null, operation_class_mismatch: null });
    const readFailures = loggerError.mock.calls.filter((call) => call[0] === 'Dispatch audit could not read the operation catalogue');
    expect(readFailures.map((call) => (call[2] as { auditField: string }).auditField).sort()).toEqual(['operation_class_mismatch', 'target_service']);
  });

  test('a tool that answers normally is answered as before', async () => {
    const result = await client.callTool({ name: 'askQueries', arguments: { query: '' } });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ success: false, error: { code: 'BAD_REQUEST' } });
    expect(loggerError.mock.calls.filter((call) => call[0] === 'MCP tool handler failed')).toHaveLength(0);
  });
});
