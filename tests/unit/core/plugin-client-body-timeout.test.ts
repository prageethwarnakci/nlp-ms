/**
 * Unit Tests: PluginClient's timeout covers the reply body (GitHub issue #647).
 *
 * fetch() resolves when the response headers arrive. These tests use a real HTTP server on loopback and
 * Node's own fetch, because what they pin is that the configured timeout still reaches the body reader
 * after that point, which a stubbed fetch cannot show.
 */

import { describe, test, expect, vi, afterEach } from 'vitest';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PluginClient, PluginClientError } from '../../../src/core/plugin-client';
import { PluginManager } from '../../../src/core/plugin-manager';
import { Logger } from '../../../src/core/error-handling';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

const TIMEOUT_MS = 500;
/** Well above TIMEOUT_MS and far below fetch's own 300 s body timeout, so a hang fails the test. */
const TEST_LIMIT_MS = 5000;

const describeResponse = { name: 'agentic-tools', version: '1.0.0', tools: [] };

const servers: Server[] = [];

/** Serve `handler` on loopback and return its URL. */
async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

/** Serve `handler` and return a client for it. */
async function clientFor(handler: RequestListener, timeout = TIMEOUT_MS): Promise<PluginClient> {
  return new PluginClient({ name: 'agentic-tools', url: await serve(handler), timeout }, mockLogger);
}

/**
 * A server that answers the headers and the first byte of a body it never ends. `released` settles when the
 * client gives the connection up.
 */
function stalledBody(status: number, trickleEveryMs?: number): { handler: RequestListener; released: Promise<void> } {
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const handler: RequestListener = (_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.write('{');
    const trickle = trickleEveryMs === undefined ? undefined : setInterval(() => res.write(' '), trickleEveryMs);
    res.on('close', () => {
      clearInterval(trickle);
      release();
    });
  };
  return { handler, released };
}

/** The call's rejection and how long it took. */
async function failureOf(call: Promise<unknown>): Promise<{ error: PluginClientError; elapsedMs: number }> {
  const start = performance.now();
  const error = await call.then(
    () => {
      throw new Error('the call resolved');
    },
    (reason: unknown) => reason as PluginClientError
  );
  return { error, elapsedMs: performance.now() - start };
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('PluginClient timeout while reading the reply body (#647)', () => {
  describe('Negative Cases', () => {
    test.each([
      ['describe', (client: PluginClient) => client.describe()],
      ['invoke', (client: PluginClient) => client.invoke('kubectl_get', { resource: 'pods' })],
    ])(
      '%s rejects with a timeout when the body stalls after the headers',
      async (_hook, call) => {
        const { handler, released } = stalledBody(200);
        const client = await clientFor(handler);

        const { error, elapsedMs } = await failureOf(call(client));

        expect(error).toBeInstanceOf(PluginClientError);
        expect(error.message).toBe(`Plugin request timed out after ${TIMEOUT_MS}ms`);
        expect(error.cause?.name).toBe('AbortError');
        // A timer may fire a millisecond or so early by this clock.
        expect(elapsedMs).toBeGreaterThanOrEqual(TIMEOUT_MS - 50);
        await released;
      },
      TEST_LIMIT_MS
    );

    // fetch's own body timeout restarts at every chunk, so only the client's timer bounds this one.
    test(
      'rejects with a timeout when the body keeps trickling and never ends',
      async () => {
        const { handler, released } = stalledBody(200, 50);
        const client = await clientFor(handler);

        const { error } = await failureOf(client.invoke('kubectl_get', {}));

        expect(error.message).toBe(`Plugin request timed out after ${TIMEOUT_MS}ms`);
        await released;
      },
      TEST_LIMIT_MS
    );

    test(
      'rejects with the HTTP status when the body of an error reply stalls',
      async () => {
        const { handler, released } = stalledBody(500);
        const client = await clientFor(handler);

        const { error } = await failureOf(client.describe());

        expect(error).toBeInstanceOf(PluginClientError);
        expect(error.message).toBe('Plugin returned HTTP 500: Unknown error');
        await released;
      },
      TEST_LIMIT_MS
    );
  });

  describe('Positive Cases', () => {
    test(
      'returns a body that arrives in parts before the timeout',
      async () => {
        const body = JSON.stringify(describeResponse);
        const client = await clientFor((_req, res) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.write(body.slice(0, 10));
          setTimeout(() => res.end(body.slice(10)), 100);
        }, 3000);

        await expect(client.describe()).resolves.toEqual(describeResponse);
      },
      TEST_LIMIT_MS
    );

    test.each([
      ['a reply that was read', async () => new Response(JSON.stringify(describeResponse))],
      ['an HTTP error reply', async () => new Response('boom', { status: 500 })],
      ['a reply that is not JSON', async () => new Response('<html>')],
      ['a request that got no reply', async () => Promise.reject(new TypeError('fetch failed'))],
    ])('leaves no timer armed after %s', async (_name, answer) => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn(answer));
      const client = new PluginClient({ name: 'agentic-tools', url: 'http://plugin.local:8080' }, mockLogger);

      await client.describe().catch(() => undefined);

      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

// The path the server and the workers take: the plugin entry's `timeout` from the configuration, discovery,
// then a tool call through PluginManager.
describe('a configured plugin timeout through PluginManager (#647)', () => {
  /** A plugin with a tool that answers and a tool whose reply stalls after its headers. */
  const plugin: RequestListener = (req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      const request = JSON.parse(raw);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (request.hook === 'describe') {
        const tools = ['answers', 'stalls'].map((name) => ({
          name,
          type: 'agentic',
          description: name,
          inputSchema: { type: 'object', properties: {} },
        }));
        res.end(JSON.stringify({ ...describeResponse, tools }));
      } else if (request.payload.tool === 'answers') {
        res.end(JSON.stringify({ sessionId: '', success: true, result: { success: true, data: 'ok' }, state: {} }));
      } else {
        res.write('{');
      }
    });
  };

  async function discoveredManager(): Promise<PluginManager> {
    const entry = { name: 'agentic-tools', url: await serve(plugin), timeout: TIMEOUT_MS };
    vi.stubEnv('NLP_MS_PLUGINS_CONFIG', JSON.stringify([entry]));
    const manager = new PluginManager(mockLogger);
    await manager.discoverPlugins(PluginManager.parsePluginConfig());
    return manager;
  }

  describe('Positive Cases', () => {
    test(
      'the tool loop gets the data of a completed reply',
      async () => {
        const manager = await discoveredManager();

        await expect(manager.createToolExecutor()('answers', {})).resolves.toBe('ok');
      },
      TEST_LIMIT_MS
    );
  });

  describe('Negative Cases', () => {
    test(
      'the tool loop gets the timeout as an error result when the reply stalls',
      async () => {
        const manager = await discoveredManager();

        await expect(manager.createToolExecutor()('stalls', {})).resolves.toBe(
          `Error: Plugin request timed out after ${TIMEOUT_MS}ms`
        );
      },
      TEST_LIMIT_MS
    );

    test(
      'a direct plugin call rejects with the timeout when the reply stalls',
      async () => {
        const manager = await discoveredManager();

        await expect(manager.invokeToolOnPlugin('agentic-tools', 'stalls', {})).rejects.toThrow(
          `Plugin request timed out after ${TIMEOUT_MS}ms`
        );
      },
      TEST_LIMIT_MS
    );
  });
});

// The same bound for a call that carries the plugin credential (#619): its errors are fixed text, so a body
// read that the timer aborted must not be reported as an answer that could not be parsed.
describe('PluginClient timeout while reading the reply body of a credentialed request (#647, #619)', () => {
  const TOKEN_VARIABLE = 'PLUGIN_AUTH_BODY_TIMEOUT_TEST';
  const TOKEN = '0123456789abcdef'.repeat(4);

  async function credentialedClientFor(handler: RequestListener): Promise<PluginClient> {
    vi.stubEnv(TOKEN_VARIABLE, TOKEN);
    return new PluginClient(
      { name: 'agentic-tools', url: await serve(handler), timeout: TIMEOUT_MS, tokenEnvVar: TOKEN_VARIABLE },
      mockLogger
    );
  }

  describe('Negative Cases', () => {
    test.each([
      ['describe', (client: PluginClient) => client.describe()],
      ['invoke', (client: PluginClient) => client.invoke('vector_query', {})],
    ])(
      '%s rejects with a timeout, not an unreadable answer, when the body stalls after the headers',
      async (_hook, call) => {
        const { handler, released } = stalledBody(200);
        const client = await credentialedClientFor(handler);

        const { error, elapsedMs } = await failureOf(call(client));

        expect(error).toBeInstanceOf(PluginClientError);
        expect(error.message).toBe(`Plugin request timed out after ${TIMEOUT_MS}ms`);
        // A credentialed failure carries no raw cause (design D5 route 4).
        expect(error.cause).toBeUndefined();
        expect(elapsedMs).toBeGreaterThanOrEqual(TIMEOUT_MS - 50);
        await released;
      },
      TEST_LIMIT_MS
    );

    test(
      'rejects with the status alone, without waiting, when the body of an error reply stalls',
      async () => {
        const { handler, released } = stalledBody(401);
        const client = await credentialedClientFor(handler);

        const { error } = await failureOf(client.describe());

        expect(error.message).toBe('Plugin returned HTTP 401');
        expect(error.status).toBe(401);
        await released;
      },
      TEST_LIMIT_MS
    );
  });

  describe('Positive Cases', () => {
    test.each([
      ['a reply that was read', TOKEN, async () => new Response(JSON.stringify(describeResponse))],
      ['an HTTP error reply', TOKEN, async () => new Response('boom', { status: 403 })],
      ['a reply that is not JSON', TOKEN, async () => new Response('<html>')],
      ['an unset credential variable', '', async () => new Response(JSON.stringify(describeResponse))],
    ])('leaves no timer armed after %s', async (_name, token, answer) => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn(answer));
      vi.stubEnv(TOKEN_VARIABLE, token);
      const client = new PluginClient(
        { name: 'agentic-tools', url: 'http://plugin.local:8080', tokenEnvVar: TOKEN_VARIABLE },
        mockLogger
      );

      await client.describe().catch(() => undefined);

      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
