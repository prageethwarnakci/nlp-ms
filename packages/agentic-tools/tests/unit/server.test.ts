/**
 * Tests for the agentic-tools HTTP server.
 *
 * These run the handler that ships (`createRequestHandler` in `src/server.ts`) on a real listening server.
 * Before GitHub #619 this file re-implemented the routing in its own copy and exercised only `handleDescribe`
 * and `handleInvoke`, so nothing tested the real handler. Authentication itself is covered by
 * `server-auth.test.ts` and `auth.test.ts`; here every request carries the server token, so these are the
 * pre-existing behaviours of the routes.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';

import { loadAuthConfig } from '../../src/auth';
import { createRequestHandler } from '../../src/server';

const SERVER_TOKEN = randomBytes(32).toString('hex');
const WORKER_TOKEN = randomBytes(32).toString('hex');

/**
 * Helper to make HTTP requests to the test server
 */
async function request(
  baseUrl: string,
  method: string,
  path: string,
  body?: unknown
): Promise<{ status: number; data: unknown }> {
  const headers: Record<string, string> = { Authorization: `Bearer ${SERVER_TOKEN}` };
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });

  const data = await response.json();
  return { status: response.status, data };
}

describe('agentic-tools server', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll(async () => {
    // The real request handler, the one src/index.ts starts, with authentication enforced.
    const handler = createRequestHandler(
      loadAuthConfig({
        AGENTIC_TOOLS_SERVER_TOKEN: SERVER_TOKEN,
        AGENTIC_TOOLS_WORKER_TOKEN: WORKER_TOKEN
      })
    );
    server = createServer((req, res) => {
      void handler(req, res);
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  describe('GET /health', () => {
    it('should return ok status', async () => {
      const { status, data } = await request(baseUrl, 'GET', '/health');
      expect(status).toBe(200);
      expect(data).toEqual({ status: 'ok' });
    });
  });

  describe('GET /ready', () => {
    it('should return ready status', async () => {
      const { status, data } = await request(baseUrl, 'GET', '/ready');
      expect(status).toBe(200);
      expect(data).toEqual({ status: 'ready' });
    });
  });

  describe('POST /execute - describe hook', () => {
    it('should return plugin metadata and tools', async () => {
      const { status, data } = await request(baseUrl, 'POST', '/execute', {
        hook: 'describe'
      });

      expect(status).toBe(200);
      expect(data).toMatchObject({
        name: 'agentic-tools',
        version: '1.0.0',
        tools: expect.any(Array)
      });
    });

    it('should return exactly the 17 retained tools, no more', async () => {
      const { data } = await request(baseUrl, 'POST', '/execute', {
        hook: 'describe'
      });

      // PRD #66: exact-set comparison (not a length lower bound + toContain)
      // so a removed high-privilege tool (e.g. kubectl_delete, shell_exec)
      // being accidentally re-registered fails this test, not just slips
      // through. vector_update_payload is the 17th, added by #282 (KB
      // lifecycle flips that never recreate a deleted chunk); nothing ran
      // this file in CI until #363, so the list was not updated then.
      const tools = (data as { tools: { name: string }[] }).tools;
      const toolNames = tools.map((t) => t.name).sort();

      expect(toolNames).toEqual([
        'collection_initialize',
        'collection_stats',
        'knowledge_chunk',
        'kubectl_apply',
        'kubectl_exec_command',
        'kubectl_get_resource_json',
        'kubectl_logs',
        'kubectl_version',
        'vector_delete',
        'vector_delete_all',
        'vector_get',
        'vector_list',
        'vector_query',
        'vector_search',
        'vector_search_keywords',
        'vector_store',
        'vector_update_payload',
      ]);
    });
  });

  describe('POST /execute - invoke hook', () => {
    it('should return error for unknown tool', async () => {
      const { status, data } = await request(baseUrl, 'POST', '/execute', {
        hook: 'invoke',
        sessionId: 'test-session',
        payload: {
          tool: 'unknown_tool',
          args: {},
          state: {}
        }
      });

      expect(status).toBe(200);
      expect(data).toMatchObject({
        sessionId: 'test-session',
        success: false,
        error: {
          code: 'UNKNOWN_TOOL',
          message: expect.stringContaining('unknown_tool')
        }
      });
    });

    it('should answer UNKNOWN_TOOL for a name that is a property of every object (own-property lookup)', async () => {
      for (const tool of ['constructor', 'toString', 'hasOwnProperty']) {
        const { status, data } = await request(baseUrl, 'POST', '/execute', {
          hook: 'invoke',
          sessionId: 'test-session',
          payload: { tool, args: {}, state: {} }
        });

        expect(status, tool).toBe(200);
        expect(data, tool).toMatchObject({
          success: false,
          error: { code: 'UNKNOWN_TOOL' }
        });
      }
    });

    it('should require payload.tool', async () => {
      const { status, data } = await request(baseUrl, 'POST', '/execute', {
        hook: 'invoke',
        payload: {}
      });

      expect(status).toBe(400);
      expect(data).toMatchObject({
        error: expect.stringContaining('payload.tool')
      });
    });
  });

  describe('POST /execute - validation', () => {
    it('should require hook field', async () => {
      const { status, data } = await request(baseUrl, 'POST', '/execute', {});

      expect(status).toBe(400);
      expect(data).toMatchObject({
        error: expect.stringContaining('hook')
      });
    });

    it('should reject unknown hooks', async () => {
      const { status, data } = await request(baseUrl, 'POST', '/execute', {
        hook: 'unknown'
      });

      expect(status).toBe(400);
      expect(data).toMatchObject({
        error: expect.stringContaining('Unknown hook')
      });
    });
  });

  describe('404 handling', () => {
    it('should return 404 for unknown paths', async () => {
      const { status, data } = await request(baseUrl, 'GET', '/unknown');
      expect(status).toBe(404);
      expect(data).toMatchObject({ error: 'Not found' });
    });
  });
});
