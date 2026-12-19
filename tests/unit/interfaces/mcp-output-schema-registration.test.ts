import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createServer, AddressInfo } from 'net';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { MCPServer as MCPServerType } from '../../../src/interfaces/mcp';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';

// tools/list doesn't invoke a handler, so this proves outputSchema reaches
// the wire independently of task 5's structuredContent handler changes —
// mirrors mcp-tool-annotations.test.ts's setup pattern.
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

describe('MCP outputSchema registration (tools/list)', () => {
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

    const client = new Client({ name: 'output-schema-registration-test', version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/`));
    await client.connect(transport);
    tools = (await client.listTools()).tools;
    await transport.close();
    await client.close();
  });

  afterAll(async () => {
    await server?.stop();
  });

  describe('Positive Cases', () => {
    test('askQueries, dispatchIntent, resolveIntent each declare an outputSchema over the wire', () => {
      for (const name of ['askQueries', 'dispatchIntent', 'resolveIntent']) {
        const tool = tools.find((t) => t.name === name);
        expect(tool?.outputSchema, name).toBeDefined();
        expect(tool?.outputSchema?.type).toBe('object');
      }
    });

    test('resolveIntent outputSchema requires "resolved" as a top-level property', () => {
      const tool = tools.find((t) => t.name === 'resolveIntent');
      expect(tool?.outputSchema?.required).toContain('resolved');
      expect(tool?.outputSchema?.properties).toHaveProperty('resolved');
    });

    test('askQueries outputSchema requires "success" as a top-level property', () => {
      const tool = tools.find((t) => t.name === 'askQueries');
      expect(tool?.outputSchema?.required).toContain('success');
    });

    test('dispatchIntent outputSchema requires "status" as a top-level property', () => {
      const tool = tools.find((t) => t.name === 'dispatchIntent');
      expect(tool?.outputSchema?.required).toContain('status');
    });
  });

  describe('Negative Cases', () => {
    test('tools not in this PRD scope (e.g. version) have no outputSchema yet', () => {
      const tool = tools.find((t) => t.name === 'version');
      expect(tool?.outputSchema).toBeUndefined();
    });
  });
});
