/**
 * Unit tests: `tools/list` is answered from a cached result, not rebuilt from every tool's schema on each call (GitHub #435,
 * found while working on #406).
 *
 * The SDK converts each registered tool's input and output schema to JSON Schema inside its `tools/list` handler, on every
 * call, and the stateless fallback builds a new McpServer for every request, so a flood of follow-ups paid that conversion
 * each time. The SDK's own conversion cannot be spied on from a test (the package is not processed by vite), so the schema of
 * the `version` tool is replaced by one whose only field counts every read of its zod definition. A conversion reads them; a
 * cached answer does not. A plain SDK McpServer with the same tools is the control: it must move the counter on every call,
 * which proves the counter sees a conversion, and it is the oracle for what the cached answer must equal.
 */

import { describe, test, expect, beforeAll, afterEach, vi } from 'vitest';
import { createServer, type AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MCPServer as MCPServerType } from '../../../src/interfaces/mcp';
import { listToolsFromSdk, ToolsListCache } from '../../../src/interfaces/mcp-tools-list-cache';

const probe = vi.hoisted(() => ({ reads: 0 }));

vi.mock('../../../src/tools/version', async importOriginal => {
  const actual = await importOriginal<typeof import('../../../src/tools/version')>();
  const { z } = await import('zod');
  const counted = z.string().optional();
  const { def } = counted._zod;
  const type = def.type;
  Object.defineProperty(def, 'type', {
    get() {
      probe.reads += 1;
      return type;
    },
    configurable: true,
    enumerable: true,
  });
  return { ...actual, VERSION_TOOL_INPUT_SCHEMA: { counted } };
});

process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
process.env.NLP_MS_SESSION_DIR = process.env.NLP_MS_SESSION_DIR || mkdtempSync(join(tmpdir(), 'nlp-ms-sessions-'));
delete process.env.NLP_MS_AUTH_TOKEN;
process.env.NLP_MS_AUTH_DISABLED = 'true'; // a server with no token refuses every request (GitHub #806)
delete process.env.PORT;
delete process.env.MCP_STATELESS_FALLBACK;

const PROTOCOL_VERSION = '2025-06-18';

interface ToolDef {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  handler: (args: Record<string, unknown>) => Promise<unknown>;
  annotations?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
}

/** The private tool list, as a test can reach it: the same one a server registers. */
interface WithToolDefs {
  getToolDefs(): ToolDef[];
}

let MCPServerCtor: typeof import('../../../src/interfaces/mcp').MCPServer;
let NlpMsCtor: typeof import('../../../src/core').NlpMs;

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probeServer = createServer();
    probeServer.unref();
    probeServer.on('error', reject);
    probeServer.listen(0, () => {
      const { port } = probeServer.address() as AddressInfo;
      probeServer.close(() => resolve(port));
    });
  });
}

const started: MCPServerType[] = [];

async function startServer(statelessFallback = false): Promise<{ server: MCPServerType; url: string }> {
  const port = await getFreePort();
  const server = new MCPServerCtor(new NlpMsCtor(), {
    name: 'nlp-ms-tools-list-cache-test',
    version: '0.0.0-test',
    description: 'unit-test server',
    port,
    host: '127.0.0.1',
    statelessFallback,
  });
  await server.start();
  started.push(server);
  return { server, url: `http://127.0.0.1:${port}/` };
}

/** A session of its own: `initialize`, then one `tools/list`, over the SDK's client. The raw `tools` array as the wire carries it. */
async function listOnOwnSession(url: string, listCalls = 1): Promise<string[]> {
  const client = new Client({ name: 'tools-list-cache-test', version: '1.0.0' }, { capabilities: {} });
  const transport = new StreamableHTTPClientTransport(new URL(url));
  await client.connect(transport);
  try {
    const lists: string[] = [];
    for (let call = 0; call < listCalls; call += 1) lists.push(JSON.stringify((await client.listTools()).tools));
    return lists;
  } finally {
    await transport.close();
    await client.close();
  }
}

/** `tools/list` for a session id the server does not hold: the stateless fallback builds a server for this request alone. */
async function listOnFallback(url: string): Promise<string> {
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL_VERSION,
      'mcp-session-id': randomUUID(),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  expect(res.status, text).toBe(200);
  const data = text
    .split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trimStart())
    .join('\n');
  const message = JSON.parse(data || text) as { result?: { tools: unknown[] }; error?: unknown };
  expect(message.error, text).toBeUndefined();
  return JSON.stringify(message.result?.tools);
}

/** What the SDK alone answers for these tools, as the wire carries it: a plain McpServer, nothing cached, asked over an in-memory pair. */
async function listWithPlainSdkServer(server: MCPServerType): Promise<string> {
  const plain = new McpServer({ name: 'oracle', version: '0.0.0' }, { capabilities: { tools: {} } });
  for (const def of (server as unknown as WithToolDefs).getToolDefs()) {
    /* eslint-disable @typescript-eslint/no-explicit-any -- MCP SDK type compatibility, as in src/interfaces/mcp.ts */
    plain.registerTool(
      def.name,
      {
        description: def.description,
        inputSchema: def.schema as any,
        ...(def.annotations ? { annotations: def.annotations } : {}),
        ...(def.outputSchema ? { outputSchema: def.outputSchema as any } : {}),
      },
      (async () => ({ content: [] })) as any
    );
    /* eslint-enable @typescript-eslint/no-explicit-any */
  }
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await plain.connect(serverTransport);
  const answer = new Promise<unknown>(resolve => {
    clientTransport.onmessage = message => resolve((message as { result?: { tools?: unknown } }).result?.tools);
  });
  await clientTransport.start();
  await clientTransport.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  try {
    return JSON.stringify(await answer);
  } finally {
    await plain.close();
  }
}

beforeAll(async () => {
  ({ MCPServer: MCPServerCtor } = await import('../../../src/interfaces/mcp'));
  ({ NlpMs: NlpMsCtor } = await import('../../../src/core'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  while (started.length > 0) await started.pop()?.stop();
});

describe('MCP tools/list cache (#435)', () => {
  describe('the counter', () => {
    test('a plain SDK server converts the schemas on every tools/list, so the counter does see a conversion', async () => {
      const { server } = await startServer();
      probe.reads = 0;
      await listWithPlainSdkServer(server);
      const afterOne = probe.reads;
      expect(afterOne).toBeGreaterThan(0);
      await listWithPlainSdkServer(server);
      expect(probe.reads).toBeGreaterThan(afterOne);
    });
  });

  describe('Positive Cases', () => {
    test('a second and third tools/list on the same session do not convert a schema again', async () => {
      const { url } = await startServer();
      const client = new Client({ name: 'tools-list-cache-test', version: '1.0.0' }, { capabilities: {} });
      const transport = new StreamableHTTPClientTransport(new URL(url));
      await client.connect(transport);
      try {
        await client.listTools();
        const afterFirst = probe.reads;
        await client.listTools();
        await client.listTools();
        expect(probe.reads).toBe(afterFirst);
      } finally {
        await transport.close();
        await client.close();
      }
    });

    test('a new session on the same server does not convert again either', async () => {
      const { url } = await startServer();
      await listOnOwnSession(url);
      const afterFirst = probe.reads;
      await listOnOwnSession(url);
      await listOnOwnSession(url);
      expect(probe.reads).toBe(afterFirst);
    });

    test('the stateless fallback, which builds a server per request, does not convert on every request', async () => {
      const { url } = await startServer(true);
      await listOnFallback(url);
      const afterFirst = probe.reads;
      await listOnFallback(url);
      await listOnFallback(url);
      expect(probe.reads).toBe(afterFirst);
    });

    test('the cached answer is byte-identical to what a plain SDK server answers, on a session and on the fallback', async () => {
      const { server, url } = await startServer(true);
      const expected = await listWithPlainSdkServer(server);
      const [first, second] = await listOnOwnSession(url, 2);
      // The SDK's client re-parses the answer, which can reorder keys, so a session's answer is compared as data to the SDK's own
      // answer, and byte for byte to the next one; the fallback's answer is the raw wire text and is compared byte for byte.
      expect(JSON.parse(first)).toEqual(JSON.parse(expected));
      expect(second).toBe(first);
      expect(await listOnFallback(url)).toBe(expected);
      expect(await listOnFallback(url)).toBe(expected);
    });

    test('simultaneous first requests on a cold server share exactly one build', async () => {
      const { url } = await startServer(true);
      const pair = vi.spyOn(InMemoryTransport, 'createLinkedPair');
      // The build takes milliseconds; slowed down, the requests that arrive during it are certain to exist.
      const realStart = InMemoryTransport.prototype.start;
      vi.spyOn(InMemoryTransport.prototype, 'start').mockImplementation(async function (this: InMemoryTransport) {
        await new Promise(resolve => setTimeout(resolve, 150));
        return realStart.call(this);
      });
      const lists = await Promise.all(Array.from({ length: 10 }, () => listOnFallback(url)));
      expect(pair).toHaveBeenCalledTimes(1);
      expect(new Set(lists).size).toBe(1);
    });

    test('a tool set that changes is answered fresh: the next server lists the new set, and a set seen before is not served stale', async () => {
      const { server, url } = await startServer();
      const full = (server as unknown as WithToolDefs).getToolDefs();
      expect(full.length).toBeGreaterThan(2);
      expect(JSON.parse((await listOnOwnSession(url))[0]).length).toBe(full.length);

      const original = (server as unknown as WithToolDefs).getToolDefs.bind(server);
      const reduced = full.slice(0, 2);
      (server as unknown as WithToolDefs).getToolDefs = () => reduced;
      const afterReduce = JSON.parse((await listOnOwnSession(url))[0]) as Array<{ name: string }>;
      expect(afterReduce.map(tool => tool.name)).toEqual(reduced.map(def => def.name));

      (server as unknown as WithToolDefs).getToolDefs = original;
      expect(JSON.parse((await listOnOwnSession(url))[0]).length).toBe(full.length);
    });

    test('a changed description is answered fresh, not from the old cache', async () => {
      const { server, url } = await startServer();
      await listOnOwnSession(url);
      const original = (server as unknown as WithToolDefs).getToolDefs.bind(server);
      (server as unknown as WithToolDefs).getToolDefs = () =>
        original().map((def, index) => (index === 0 ? { ...def, description: 'a description that changed' } : def));
      const changed = JSON.parse((await listOnOwnSession(url))[0]) as Array<{ name: string; description: string }>;
      expect(changed[0].description).toBe('a description that changed');
    });
  });

  describe('Negative Cases', () => {
    test('two sessions of one server, built from different tool sets while both are open, each list their own set', async () => {
      const { server, url } = await startServer();
      const full = (server as unknown as WithToolDefs).getToolDefs();
      const subset = full.slice(0, 2);
      const connect = async (): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> => {
        const client = new Client({ name: 'tools-list-cache-test', version: '1.0.0' }, { capabilities: {} });
        const transport = new StreamableHTTPClientTransport(new URL(url));
        await client.connect(transport);
        return { client, transport };
      };
      const names = async (open: { client: Client }): Promise<string[]> => (await open.client.listTools()).tools.map(tool => tool.name);

      const original = (server as unknown as WithToolDefs).getToolDefs.bind(server);
      const sessionWithFullSet = await connect();
      (server as unknown as WithToolDefs).getToolDefs = () => subset;
      const sessionWithSubset = await connect();
      (server as unknown as WithToolDefs).getToolDefs = original;
      try {
        // A key that never changed would answer the second session's request from the first one's cached list, or the reverse.
        expect(await names(sessionWithFullSet)).toEqual(full.map(def => def.name));
        expect(await names(sessionWithSubset)).toEqual(subset.map(def => def.name));
        expect(await names(sessionWithFullSet)).toEqual(full.map(def => def.name));
      } finally {
        for (const open of [sessionWithFullSet, sessionWithSubset]) {
          await open.transport.close();
          await open.client.close();
        }
      }
    });

    test('two servers with different tool sets never share a cached list (the cache belongs to one server, not to the module)', async () => {
      const a = await startServer();
      const b = await startServer();
      const full = (a.server as unknown as WithToolDefs).getToolDefs();
      const subset = full.slice(0, 2);
      (b.server as unknown as WithToolDefs).getToolDefs = () => subset;

      const listA = JSON.parse((await listOnOwnSession(a.url))[0]) as Array<{ name: string }>;
      const listB = JSON.parse((await listOnOwnSession(b.url))[0]) as Array<{ name: string }>;
      const listAAgain = JSON.parse((await listOnOwnSession(a.url))[0]) as Array<{ name: string }>;

      expect(listA.map(tool => tool.name)).toEqual(full.map(def => def.name));
      expect(listB.map(tool => tool.name)).toEqual(subset.map(def => def.name));
      expect(listAAgain).toEqual(listA);
    });

    test('a failed first build is not cached: the request that hit it fails, the next one is answered and then cached', async () => {
      const { url } = await startServer();
      const pair = vi.spyOn(InMemoryTransport, 'createLinkedPair').mockImplementationOnce(() => {
        throw new Error('simulated failure building the tools list');
      });

      await expect(listOnOwnSession(url)).rejects.toThrow();
      expect(pair).toHaveBeenCalledTimes(1);

      const [first] = await listOnOwnSession(url);
      expect(JSON.parse(first).length).toBeGreaterThan(0);
      const afterRecovery = probe.reads;
      await listOnOwnSession(url);
      expect(probe.reads).toBe(afterRecovery);
    });
  });
});

/**
 * A stand-in for the reference McpServer: only the part `listToolsFromSdk` touches, the protocol server's connect and close. What
 * the stand-in does with the transport it is given is the test's script.
 */
function scriptedServer(onConnect: (answerer: InMemoryTransport) => void | Promise<void>): { server: McpServer; closes: () => number } {
  let closes = 0;
  const server = {
    server: {
      connect: async (answerer: InMemoryTransport) => onConnect(answerer),
      close: async () => {
        closes += 1;
      },
    },
  } as unknown as McpServer;
  return { server, closes: () => closes };
}

const TOOLS_REPLY = { tools: [{ name: 'only-tool', inputSchema: { type: 'object' } }] };

describe('building the answer from the SDK (code review CR-001)', () => {
  test('a reference server whose connect throws is still closed', async () => {
    const { server, closes } = scriptedServer(() => {
      throw new Error('connect exploded');
    });
    await expect(listToolsFromSdk(server)).rejects.toThrow('connect exploded');
    expect(closes()).toBe(1);
  });

  test('a message that is not the reply to the request is ignored, however many come first', async () => {
    const { server, closes } = scriptedServer(answerer => {
      answerer.onmessage = () => {
        void answerer.send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'hello' } });
        void answerer.send({ jsonrpc: '2.0', id: 99, result: { tools: [{ name: 'someone-elses' }] } });
        void answerer.send({ jsonrpc: '2.0', id: 1, result: TOOLS_REPLY });
      };
    });
    await expect(listToolsFromSdk(server)).resolves.toEqual(TOOLS_REPLY);
    expect(closes()).toBe(1);
  });

  test('an error that answers the request itself rejects, and the server is closed', async () => {
    const { server, closes } = scriptedServer(answerer => {
      answerer.onmessage = () => {
        void answerer.send({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'internal' } });
      };
    });
    await expect(listToolsFromSdk(server)).rejects.toThrow('internal');
    expect(closes()).toBe(1);
  });

  test('a reply that never comes rejects after the timeout, closes the server, and is not kept by the cache', async () => {
    const silent = scriptedServer(() => undefined);
    const cache = new ToolsListCache();
    const started = Date.now();
    await expect(cache.get('tool-set', () => listToolsFromSdk(silent.server, 50))).rejects.toThrow(/did not answer/);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(silent.closes()).toBe(1);

    // The next request builds again, instead of waiting on the entry that never settled.
    const answering = scriptedServer(answerer => {
      answerer.onmessage = () => {
        void answerer.send({ jsonrpc: '2.0', id: 1, result: TOOLS_REPLY });
      };
    });
    const build = vi.fn(() => listToolsFromSdk(answering.server, 50));
    await expect(cache.get('tool-set', build)).resolves.toEqual(TOOLS_REPLY);
    expect(build).toHaveBeenCalledTimes(1);
  });

  test('a timeout that fires while the request is still being sent raises no unhandled rejection, and the next call retries', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const realStart = InMemoryTransport.prototype.start;
      const slowStart = vi.spyOn(InMemoryTransport.prototype, 'start').mockImplementation(async function (this: InMemoryTransport) {
        await new Promise(resolve => setTimeout(resolve, 150));
        return realStart.call(this);
      });
      const slow = scriptedServer(answerer => {
        answerer.onmessage = () => {
          void answerer.send({ jsonrpc: '2.0', id: 1, result: TOOLS_REPLY });
        };
      });
      const cache = new ToolsListCache();
      const first = cache.get('tool-set', () => listToolsFromSdk(slow.server, 30));
      await expect(first).rejects.toThrow(/did not answer tools\/list within 30 ms/);
      expect(slow.closes()).toBe(1);

      // The slowed start finishes after the build gave up; give any rejection left behind time to surface.
      await new Promise(resolve => setTimeout(resolve, 400));
      expect(unhandled).toEqual([]);

      slowStart.mockRestore();
      const answering = scriptedServer(answerer => {
        answerer.onmessage = () => {
          void answerer.send({ jsonrpc: '2.0', id: 1, result: TOOLS_REPLY });
        };
      });
      const build = vi.fn(() => listToolsFromSdk(answering.server, 1000));
      await expect(cache.get('tool-set', build)).resolves.toEqual(TOOLS_REPLY);
      expect(build).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a connect that never settles is bounded by the timeout too, and the server is closed', async () => {
    const hung = scriptedServer(() => new Promise<void>(() => undefined));
    await expect(listToolsFromSdk(hung.server, 30)).rejects.toThrow(/did not answer tools\/list within 30 ms/);
    expect(hung.closes()).toBe(1);
  });

  test('a build that fails after the timeout already rejected it raises no unhandled rejection either', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const late = scriptedServer(
        () => new Promise<void>((_, reject) => setTimeout(() => reject(new Error('connect failed late')), 100))
      );
      await expect(listToolsFromSdk(late.server, 30)).rejects.toThrow(/did not answer tools\/list within 30 ms/);
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(unhandled).toEqual([]);
      expect(late.closes()).toBe(1);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
