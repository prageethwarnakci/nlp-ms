import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createServer, AddressInfo } from 'net';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { MCPServer as MCPServerType } from '../../../src/interfaces/mcp';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

// Mirrors mcp-streamable-http-client.test.ts's real client/server setup —
// annotations are a property of the wire-level tools/list response, so
// asserting on getToolDefs() output directly wouldn't prove the SDK
// actually threads `annotations` through registerTool() onto the wire.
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

describe('MCP tool annotations (readOnlyHint / destructiveHint)', () => {
  let server: MCPServerType;
  let tools: Tool[];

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

    const client = new Client({ name: 'annotations-test-client', version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/`));
    await client.connect(transport);
    tools = (await client.listTools()).tools;
    await transport.close();
    await client.close();
  });

  afterAll(async () => {
    await server?.stop();
  });

  function annotationsFor(name: string) {
    return tools.find((t) => t.name === name)?.annotations;
  }

  describe('Positive Cases', () => {
    test('every registered tool carries an annotations object over the wire', () => {
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool.annotations, `tool "${tool.name}" has no annotations`).toBeDefined();
      }
    });

    test('read-only tools (resolveIntent, askQueries, version) are marked readOnlyHint: true', () => {
      for (const name of ['resolveIntent', 'askQueries', 'version']) {
        expect(annotationsFor(name), name).toMatchObject({ readOnlyHint: true });
      }
    });

    test('dispatchIntent (executes writes against IC-MS/ID-MS) is marked destructiveHint: true, not readOnlyHint', () => {
      expect(annotationsFor('dispatchIntent')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    });

    test('manageKnowledge (supports delete/deleteAll operations) is marked destructiveHint: true, not readOnlyHint', () => {
      expect(annotationsFor('manageKnowledge')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    });
  });

  describe('Negative Cases', () => {
    test('no tool is simultaneously readOnlyHint and destructiveHint (contradictory)', () => {
      for (const tool of tools) {
        const a = tool.annotations;
        if (a?.readOnlyHint && a?.destructiveHint) {
          throw new Error(`tool "${tool.name}" is marked both readOnlyHint and destructiveHint`);
        }
      }
    });

    test('a genuinely unknown tool name has no annotations (sanity check the lookup itself, not a false positive)', () => {
      expect(annotationsFor('totallyNotARealTool')).toBeUndefined();
    });
  });
});
