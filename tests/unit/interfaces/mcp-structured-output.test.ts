import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createServer, AddressInfo } from 'net';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { MCPServer as MCPServerType } from '../../../src/interfaces/mcp';

/**
 * Proves the SDK's mandatory-structuredContent-once-outputSchema-is-set
 * behavior actually works for REAL tool calls (not just tools/list
 * metadata — see mcp-output-schema-registration.test.ts for that half).
 *
 * Per the SDK source (validateToolOutput,
 * node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js): once a
 * tool has outputSchema, the SDK throws McpError if the handler's result
 * has no structuredContent, and validates structuredContent against
 * outputSchema regardless of whether the result represents success or a
 * handled error (isError is a separate field, not a validation bypass).
 * These inputs are chosen to hit each tool's earliest, fully deterministic
 * validation-error branch — no live cluster/AI/KB required, matching this
 * test environment's constraints (mirrors mcp-tool-annotations.test.ts's
 * setup).
 */
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
process.env.NLP_MS_SESSION_DIR =
  process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));
delete process.env.NLP_MS_AUTH_TOKEN;
process.env.NLP_MS_AUTH_DISABLED = 'true'; // a server with no token refuses every request (GitHub #806)
delete process.env.PORT;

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

describe('MCP structured output — real tool calls', () => {
  let server: MCPServerType;
  let client: Client;

  beforeAll(async () => {
    const { MCPServer } = await import('../../../src/interfaces/mcp');
    const { NlpMs } = await import('../../../src/core');
    const port = await getFreePort();
    server = new MCPServer(new NlpMs(), {
      name: 'nlp-ms-test',
      version: '0.0.0-test',
      port,
      host: '127.0.0.1',
    });
    await server.start();

    client = new Client({ name: 'structured-output-test', version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/`));
    await client.connect(transport);
  });

  afterAll(async () => {
    await client?.close();
    await server?.stop();
  });

  describe('Positive Cases', () => {
    test('askQueries: missing-query error result includes valid structuredContent, does not throw McpError', async () => {
      const result = await client.callTool({ name: 'askQueries', arguments: { query: '' } });
      expect(result.content).toBeDefined();
      expect(result.structuredContent).toBeDefined();
      expect(result.structuredContent).toMatchObject({ success: false, error: { code: 'BAD_REQUEST' } });
    });

    test('dispatchIntent: missing-operation error result includes valid structuredContent, does not throw McpError', async () => {
      const result = await client.callTool({ name: 'dispatchIntent', arguments: { resolveResult: {} } });
      expect(result.content).toBeDefined();
      expect(result.structuredContent).toBeDefined();
      expect(result.structuredContent).toMatchObject({ status: 'error', error: { code: 'NO_OPERATION' } });
    });

    // Regression test for a real bug this PRD's runtime validation caught
    // (2026-07-10): doIntentResolution's too-short-intent early return built
    // an incomplete OperationClassification ({confidence, reason} only,
    // missing the required service/operation/operationClass/inScope
    // fields) via an `as OperationClassification` cast that silently lied
    // to the type system. Nothing validated it at runtime until
    // outputSchema was added — a real MCP call with intent: 'hi' used to
    // return "MCP error -32602: Output validation error" instead of the
    // intended refinement guidance. Fixed in doIntentResolution to build a
    // genuinely complete object (mirrors classifyOperation's own 'unknown'
    // sentinel shape).
    test('resolveIntent: too-short-intent refinement result includes valid structuredContent, does not throw McpError', async () => {
      const result = await client.callTool({ name: 'resolveIntent', arguments: { intent: 'hi' } });
      expect(result.isError).not.toBe(true);
      expect(result.content).toBeDefined();
      expect(result.structuredContent).toBeDefined();
      expect(result.structuredContent).toMatchObject({
        resolved: false,
        refinementNeeded: true,
        operation: { service: 'ic-ms', operation: 'unknown', operationClass: 'unknown', inScope: false },
      });
    });

    test('legacy content text block is still present and JSON-parses to the same shape as structuredContent', async () => {
      const result = await client.callTool({ name: 'askQueries', arguments: { query: '' } });
      const content = result.content as Array<{ type: string; text: string }>;
      expect(content[0]?.type).toBe('text');
      expect(JSON.parse(content[0].text)).toMatchObject({ success: false, error: { code: 'BAD_REQUEST' } });
    });
  });

  describe('Negative Cases', () => {
    test('dispatchIntent: an operation present but not dispatch-ready (out-of-scope/read) still validates, does not throw McpError', async () => {
      const result = await client.callTool({
        name: 'dispatchIntent',
        arguments: { resolveResult: { operation: { operation: 'getIntent', operationClass: 'read', service: 'ic-ms', inScope: false, confidence: 1.0 } } },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ status: 'error', error: { code: 'DISPATCH_NOT_READY' } });
    });

    test('resolveIntent: whitespace-only-after-trim intent (still >=1 char, passes input schema) reaches the handler and validates', async () => {
      const result = await client.callTool({ name: 'resolveIntent', arguments: { intent: '  ' } });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ resolved: false, refinementNeeded: true });
    });
  });
});
