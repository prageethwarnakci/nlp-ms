/**
 * Unit Tests: MCP HTTP transport reconnection
 *
 * Regression test for the "Server already initialized" bug: the MCP server
 * used a single global McpServer instance, so once one client completed the
 * initialize handshake, a reconnecting client (e.g. Claude Code after a
 * restart) sending a fresh `initialize` was rejected with JSON-RPC error
 * -32600 "Server already initialized" and could never connect.
 *
 * The fix rebuilds a fresh McpServer on transport reset (see
 * MCPServer.buildMcpServer / resetTransport in src/interfaces/mcp.ts), which
 * clears the SDK-level `initialized` flag so the reconnect handshake succeeds.
 */

import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { createServer, AddressInfo } from 'net';
import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { MCPServer as MCPServerType } from '../../../src/interfaces/mcp';

// These must be set before importing src modules, several of which read them at
// import time. The initialize handshake never calls the AI or touches sessions.
process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));
// Ensure auth is disabled for the test server (auth only enforced when set).
delete process.env.NLP_MS_AUTH_TOKEN;
process.env.NLP_MS_AUTH_DISABLED = 'true'; // a server with no token refuses every request (GitHub #806)
// Clear PORT so the server uses the config port (getFreePort), not an env override.
delete process.env.PORT;

/** Find a free TCP port so the test never collides with a running server. */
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

const INITIALIZE_BODY = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'reconnect-test', version: '1.0.0' },
  },
};

/** Send an MCP `initialize` request the way an MCP HTTP client does. */
async function sendInitialize(baseUrl: string): Promise<{ status: number; body: string }> {
  const res = await fetch(baseUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(INITIALIZE_BODY),
  });

  // A successful handshake returns a 200 SSE stream that stays open; reading it
  // fully would hang, so capture the status and only drain the body on errors.
  if (res.status !== 200) {
    return { status: res.status, body: await res.text() };
  }
  await res.body?.cancel();
  return { status: res.status, body: '' };
}

describe('MCP HTTP transport reconnection', () => {
  let server: MCPServerType;
  let baseUrl: string;

  beforeAll(async () => {
    // Dynamic import so the env vars above are set before src modules load.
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

  test('accepts a reconnecting client without "Server already initialized"', async () => {
    // First client connects and holds the session.
    const first = await sendInitialize(baseUrl);
    expect(first.status).toBe(200);

    // A reconnecting client sends a fresh initialize with no session id.
    // Before the fix this returned 400 / -32600 "Server already initialized".
    const second = await sendInitialize(baseUrl);
    expect(second.body).not.toContain('already initialized');
    expect(second.status).toBe(200);

    // And a third reconnect must keep working (transport reset is repeatable).
    const third = await sendInitialize(baseUrl);
    expect(third.status).toBe(200);
  });
});
