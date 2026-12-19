import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createServer, AddressInfo } from 'net';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { MCPServer as MCPServerType } from '../../../src/interfaces/mcp';

process.env.ANTHROPIC_API_KEY =
  process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
process.env.NLP_MS_SESSION_DIR =
  process.env.NLP_MS_SESSION_DIR ||
  mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));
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

describe('MCP Streamable HTTP client compatibility', () => {
  let server: MCPServerType;
  let baseUrl: string;

  beforeAll(async () => {
    const { MCPServer } = await import('../../../src/interfaces/mcp');
    const { NlpMs } = await import('../../../src/core');
    const port = await getFreePort();
    baseUrl = `http://127.0.0.1:${port}/`;
    server = new MCPServer(new NlpMs(), {
      name: 'nlp-ms-test',
      version: '0.0.0-test',
      description: 'test',
      port,
      host: '127.0.0.1',
    });
    await server.start();
  });

  afterAll(async () => {
    await server?.stop();
  });

  test('accepts SDK StreamableHTTPClientTransport startup fallback', async () => {
    const client = new Client(
      { name: 'sdk-client-test', version: '1.0.0' },
      { capabilities: {} }
    );
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl));

    await expect(client.connect(transport)).resolves.toBeUndefined();

    const tools = await client.listTools();
    expect(tools.tools.length).toBeGreaterThan(0);

    await transport.close();
    await client.close();
  });

  test('does not 405 a GET carrying a valid session id for an established session', async () => {
    const client = new Client(
      { name: 'sdk-client-test-2', version: '1.0.0' },
      { capabilities: {} }
    );
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl));
    await client.connect(transport);

    const sessionId = transport.sessionId;
    expect(sessionId).toBeTruthy();

    // A GET with a known session id should be routed to the session's
    // transport (which may accept or reject it on its own terms), not
    // short-circuited to a blanket 405 the way the pre-session probe is.
    const res = await fetch(baseUrl, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        'mcp-session-id': sessionId as string,
      },
    });
    await res.body?.cancel();
    expect(res.status).not.toBe(405);

    await transport.close();
    await client.close();
  });

  test('returns 405 (not 404) for a GET with no session id', async () => {
    const res = await fetch(baseUrl, {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
    });
    await res.body?.cancel();
    expect(res.status).toBe(405);
  });

  test('returns 404 for a POST with an unknown session id', async () => {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'mcp-session-id': 'nonexistent-session-id',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {},
      }),
    });
    await res.body?.cancel();
    expect(res.status).toBe(404);
  });
});
