/**
 * Unit Tests: MCP Client Manager
 *
 * CR-009 coverage gap: src/core/mcp-client-manager.ts (684 lines) had no unit
 * test file of its own. `tests/unit/core/mcp-client-auth.test.ts` already
 * covers the PRD #414 auth surface (StaticTokenAuthProvider,
 * resolveTransportAuth, and auth-block parsing), so this file deliberately
 * covers the rest: non-auth config validation, discovery success/failure,
 * attachTo filtering, tool namespacing, the ToolExecutor routing branches, and
 * connection teardown.
 *
 * The MCP SDK's Client/transport are mocked so discovery can be driven without
 * a live MCP server; every assertion still runs through the real McpClientManager.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { McpClientManager } from '../../../src/core/mcp-client-manager';
import { McpDiscoveryError } from '../../../src/core/mcp-client-types';
import type { McpServerConfig } from '../../../src/core/mcp-client-types';
import { Logger } from '../../../src/core/error-handling';

interface MockTool {
  name: string;
  description?: string;
  inputSchema: { type: string; properties?: Record<string, unknown>; required?: string[] };
}

interface ServerBehavior {
  connectError?: Error;
  connectNeverResolves?: boolean;
  listToolsError?: Error;
  tools?: MockTool[];
  serverVersion?: string;
  callTool?: (req: { name: string; arguments?: Record<string, unknown> }) => Promise<unknown>;
}

const h = vi.hoisted(() => ({
  /** Contents served for /etc/nlp-ms-mcp/mcp-servers.json, or null for "absent". */
  configFile: null as string | null,
  /** Per-endpoint (normalized URL) mock server behaviour. */
  behaviors: new Map<string, unknown>(),
  /** Every transport constructed, for close/option assertions. */
  transports: [] as Array<{ url: string; options: unknown; closed: boolean }>,
  /** Endpoints whose transport.close() should throw. */
  closeErrors: new Map<string, Error>(),
  /** Every callTool request seen, for routing assertions. */
  callToolRequests: [] as Array<{ endpoint: string; name: string; arguments?: unknown }>,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const CONFIG_PATH = '/etc/nlp-ms-mcp/mcp-servers.json';
  return {
    ...actual,
    existsSync: (p: string) => {
      if (p === CONFIG_PATH) return h.configFile !== null;
      return actual.existsSync(p);
    },
    readFileSync: (p: string | URL, encoding?: BufferEncoding) => {
      if (String(p) === CONFIG_PATH && h.configFile !== null) return h.configFile;
      return actual.readFileSync(p, encoding);
    },
  };
});

vi.mock('@modelcontextprotocol/sdk/client/streamableHttp.js', () => {
  class StreamableHTTPClientTransport {
    url: string;
    options: unknown;
    closed = false;

    constructor(url: URL, options: unknown) {
      this.url = String(url);
      this.options = options;
      h.transports.push(this);
    }

    async close(): Promise<void> {
      const err = h.closeErrors.get(this.url);
      if (err) throw err;
      this.closed = true;
    }
  }
  return { StreamableHTTPClientTransport };
});

vi.mock('@modelcontextprotocol/sdk/client/index.js', () => {
  class Client {
    private endpoint = '';

    constructor(_info: unknown, _options: unknown) {}

    async connect(transport: { url: string }): Promise<void> {
      this.endpoint = transport.url;
      const behavior = h.behaviors.get(this.endpoint) as ServerBehavior | undefined;
      if (behavior?.connectNeverResolves) {
        await new Promise(() => {
          /* simulates a server that accepts the socket but never completes the handshake */
        });
      }
      if (behavior?.connectError) throw behavior.connectError;
    }

    getServerVersion(): { name: string; version: string } | undefined {
      const version = (h.behaviors.get(this.endpoint) as ServerBehavior | undefined)?.serverVersion;
      return version ? { name: 'mock-server', version } : undefined;
    }

    async listTools(): Promise<{ tools: MockTool[] }> {
      const behavior = h.behaviors.get(this.endpoint) as ServerBehavior | undefined;
      if (behavior?.listToolsError) throw behavior.listToolsError;
      return { tools: behavior?.tools ?? [] };
    }

    async callTool(req: { name: string; arguments?: Record<string, unknown> }): Promise<unknown> {
      h.callToolRequests.push({ endpoint: this.endpoint, name: req.name, arguments: req.arguments });
      const behavior = h.behaviors.get(this.endpoint) as ServerBehavior | undefined;
      if (!behavior?.callTool) throw new Error('no callTool behaviour configured for this endpoint');
      return behavior.callTool(req);
    }
  }
  return { Client };
});

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

/** MCP endpoints are normalized through `new URL()` before reaching the transport. */
const key = (endpoint: string) => new URL(endpoint).toString();

function setBehavior(endpoint: string, behavior: ServerBehavior): void {
  h.behaviors.set(key(endpoint), behavior);
}

const PROM_ENDPOINT = 'http://prometheus-mcp.monitoring.svc:3000';
const JAEGER_ENDPOINT = 'http://jaeger-mcp.tracing.svc:3001';

const promConfig: McpServerConfig = {
  name: 'prometheus',
  endpoint: PROM_ENDPOINT,
  attachTo: ['remediate', 'query'],
};

const jaegerConfig: McpServerConfig = {
  name: 'jaeger',
  endpoint: JAEGER_ENDPOINT,
  attachTo: ['operate'],
};

const promTools: MockTool[] = [
  {
    name: 'query_range',
    description: 'Run a PromQL range query',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  },
  {
    // No description — exercises the convertToAITool fallback to the tool name.
    name: 'list_targets',
    inputSchema: { type: 'object' },
  },
];

const jaegerTools: MockTool[] = [
  {
    name: 'find_traces',
    description: 'Find traces by service',
    inputSchema: { type: 'object', properties: { service: { type: 'string' } } },
  },
];

describe('McpClientManager', () => {
  let manager: McpClientManager;

  beforeEach(() => {
    vi.clearAllMocks();
    h.configFile = null;
    h.behaviors.clear();
    h.transports = [];
    h.closeErrors.clear();
    h.callToolRequests = [];
    manager = new McpClientManager(mockLogger);
  });

  afterEach(async () => {
    await manager.close().catch(() => {
      /* teardown best-effort */
    });
  });

  describe('parseMcpServerConfig', () => {
    describe('Positive Cases', () => {
      test('should return an empty array when the config file is absent', () => {
        expect(McpClientManager.parseMcpServerConfig()).toEqual([]);
      });

      test('should return an empty array for an empty config array', () => {
        h.configFile = '[]';

        expect(McpClientManager.parseMcpServerConfig()).toEqual([]);
      });

      test('should parse a fully specified server entry', () => {
        h.configFile = JSON.stringify([
          {
            name: 'prometheus',
            endpoint: PROM_ENDPOINT,
            attachTo: ['remediate', 'query'],
            timeout: 5000,
          },
        ]);

        expect(McpClientManager.parseMcpServerConfig()).toEqual([
          {
            name: 'prometheus',
            endpoint: PROM_ENDPOINT,
            attachTo: ['remediate', 'query'],
            timeout: 5000,
            auth: undefined,
          },
        ]);
      });

      test('should derive a positional name when name is omitted', () => {
        h.configFile = JSON.stringify([
          { endpoint: PROM_ENDPOINT, attachTo: ['query'] },
          { endpoint: JAEGER_ENDPOINT, attachTo: ['operate'] },
        ]);

        const configs = McpClientManager.parseMcpServerConfig();

        expect(configs.map((c) => c.name)).toEqual(['mcp-server-0', 'mcp-server-1']);
      });

      test('should accept every valid attachTo operation', () => {
        h.configFile = JSON.stringify([
          { name: 'all', endpoint: PROM_ENDPOINT, attachTo: ['remediate', 'operate', 'query'] },
        ]);

        expect(McpClientManager.parseMcpServerConfig()[0].attachTo).toEqual([
          'remediate',
          'operate',
          'query',
        ]);
      });
    });

    describe('Negative Cases', () => {
      test('should throw on invalid JSON', () => {
        h.configFile = '{ not json';

        expect(() => McpClientManager.parseMcpServerConfig()).toThrow(
          /Invalid JSON in MCP server config/
        );
      });

      test('should throw when the config is not an array', () => {
        h.configFile = JSON.stringify({ name: 'prometheus' });

        expect(() => McpClientManager.parseMcpServerConfig()).toThrow(
          /must be an array, got object/
        );
      });

      test('should throw when an entry is not an object', () => {
        h.configFile = JSON.stringify(['prometheus']);

        expect(() => McpClientManager.parseMcpServerConfig()).toThrow(
          'MCP server at index 0 must be an object'
        );
      });

      test('should throw when an entry is null', () => {
        h.configFile = JSON.stringify([null]);

        expect(() => McpClientManager.parseMcpServerConfig()).toThrow(
          'MCP server at index 0 must be an object'
        );
      });

      test('should throw when endpoint is missing', () => {
        h.configFile = JSON.stringify([{ name: 'prometheus', attachTo: ['query'] }]);

        expect(() => McpClientManager.parseMcpServerConfig()).toThrow(
          "MCP server at index 0 (prometheus) is missing required 'endpoint' field"
        );
      });

      test('should throw when endpoint is not a string', () => {
        h.configFile = JSON.stringify([{ name: 'prometheus', endpoint: 3000, attachTo: ['query'] }]);

        expect(() => McpClientManager.parseMcpServerConfig()).toThrow(
          "is missing required 'endpoint' field"
        );
      });

      test('should throw when attachTo is missing', () => {
        h.configFile = JSON.stringify([{ name: 'prometheus', endpoint: PROM_ENDPOINT }]);

        expect(() => McpClientManager.parseMcpServerConfig()).toThrow(
          "must have a non-empty 'attachTo' array"
        );
      });

      test('should throw when attachTo is an empty array', () => {
        h.configFile = JSON.stringify([
          { name: 'prometheus', endpoint: PROM_ENDPOINT, attachTo: [] },
        ]);

        expect(() => McpClientManager.parseMcpServerConfig()).toThrow(
          "must have a non-empty 'attachTo' array"
        );
      });

      test('should throw on an unknown attachTo operation', () => {
        h.configFile = JSON.stringify([
          { name: 'prometheus', endpoint: PROM_ENDPOINT, attachTo: ['deploy'] },
        ]);

        expect(() => McpClientManager.parseMcpServerConfig()).toThrow(
          "has invalid attachTo value 'deploy'. Must be one of: remediate, operate, query"
        );
      });

      test('should report the offending index for a later entry', () => {
        h.configFile = JSON.stringify([
          { name: 'ok', endpoint: PROM_ENDPOINT, attachTo: ['query'] },
          { name: 'bad', endpoint: JAEGER_ENDPOINT, attachTo: ['nonsense'] },
        ]);

        expect(() => McpClientManager.parseMcpServerConfig()).toThrow(
          /MCP server at index 1 \(bad\)/
        );
      });
    });
  });

  describe('Initial state', () => {
    describe('Positive Cases', () => {
      test('should start with no servers, tools, or routes', () => {
        expect(manager.getStats()).toEqual({ serverCount: 0, toolCount: 0, servers: [] });
        expect(manager.getDiscoveredServers()).toEqual([]);
        expect(manager.getAllDiscoveredTools()).toEqual([]);
        expect(manager.getToolsForOperation('query')).toEqual([]);
        expect(manager.isMcpTool('prometheus__query_range')).toBe(false);
      });
    });
  });

  describe('discoverMcpServers', () => {
    describe('Positive Cases', () => {
      test('should short-circuit and log when no servers are configured', async () => {
        await manager.discoverMcpServers([]);

        expect(mockLogger.debug).toHaveBeenCalledWith('No MCP servers configured for discovery');
        expect(h.transports).toHaveLength(0);
        expect(manager.getStats().serverCount).toBe(0);
      });

      test('should discover tools from every configured server', async () => {
        setBehavior(PROM_ENDPOINT, { tools: promTools, serverVersion: '1.4.0' });
        setBehavior(JAEGER_ENDPOINT, { tools: jaegerTools });

        await manager.discoverMcpServers([promConfig, jaegerConfig]);

        expect(manager.getStats()).toEqual({
          serverCount: 2,
          toolCount: 3,
          servers: ['prometheus', 'jaeger'],
        });
      });

      test('should record server metadata including version and discovery time', async () => {
        setBehavior(PROM_ENDPOINT, { tools: promTools, serverVersion: '1.4.0' });

        await manager.discoverMcpServers([promConfig]);

        const [server] = manager.getDiscoveredServers();
        expect(server).toMatchObject({
          name: 'prometheus',
          endpoint: PROM_ENDPOINT,
          attachTo: ['remediate', 'query'],
          version: '1.4.0',
        });
        expect(server.tools.map((t) => t.name)).toEqual(['query_range', 'list_targets']);
        expect(server.discoveredAt).toBeInstanceOf(Date);
      });

      test('should leave version undefined when the server reports none', async () => {
        setBehavior(PROM_ENDPOINT, { tools: promTools });

        await manager.discoverMcpServers([promConfig]);

        expect(manager.getDiscoveredServers()[0].version).toBeUndefined();
      });

      test('should configure the transport with reconnection options', async () => {
        setBehavior(PROM_ENDPOINT, { tools: promTools });

        await manager.discoverMcpServers([promConfig]);

        expect(h.transports).toHaveLength(1);
        expect(h.transports[0].url).toBe(key(PROM_ENDPOINT));
        expect(h.transports[0].options).toMatchObject({
          reconnectionOptions: { maxRetries: 2 },
        });
      });

      test('should register namespaced routes for every discovered tool', async () => {
        setBehavior(PROM_ENDPOINT, { tools: promTools });

        await manager.discoverMcpServers([promConfig]);

        expect(manager.isMcpTool('prometheus__query_range')).toBe(true);
        expect(manager.isMcpTool('prometheus__list_targets')).toBe(true);
        // The un-namespaced name must not route — that is what prevents an MCP
        // tool from shadowing a built-in tool of the same name.
        expect(manager.isMcpTool('query_range')).toBe(false);
      });

      test('should discover a server that exposes no tools', async () => {
        setBehavior(PROM_ENDPOINT, { tools: [] });

        await manager.discoverMcpServers([promConfig]);

        expect(manager.getStats()).toEqual({
          serverCount: 1,
          toolCount: 0,
          servers: ['prometheus'],
        });
      });
    });

    describe('Negative Cases', () => {
      test('should throw McpDiscoveryError when a server fails to connect', async () => {
        setBehavior(PROM_ENDPOINT, { connectError: new Error('ECONNREFUSED') });

        const error = await manager.discoverMcpServers([promConfig]).catch((e) => e);

        expect(error).toBeInstanceOf(McpDiscoveryError);
        expect(error.failedServers).toEqual([
          { name: 'prometheus', error: expect.stringContaining('ECONNREFUSED') },
        ]);
        expect(error.message).toContain('MCP server discovery failed');
      });

      test('should close the transport when the connection fails', async () => {
        setBehavior(PROM_ENDPOINT, { connectError: new Error('ECONNREFUSED') });

        await expect(manager.discoverMcpServers([promConfig])).rejects.toThrow(McpDiscoveryError);

        expect(h.transports[0].closed).toBe(true);
      });

      test('should time out a connection that never completes the handshake', async () => {
        setBehavior(PROM_ENDPOINT, { connectNeverResolves: true });

        const error = await manager
          .discoverMcpServers([{ ...promConfig, timeout: 20 }])
          .catch((e) => e);

        expect(error).toBeInstanceOf(McpDiscoveryError);
        expect(error.failedServers[0].error).toContain('Connection timed out after 20ms');
      });

      test('should fail discovery when listTools rejects', async () => {
        setBehavior(PROM_ENDPOINT, { listToolsError: new Error('method not supported') });

        const error = await manager.discoverMcpServers([promConfig]).catch((e) => e);

        expect(error).toBeInstanceOf(McpDiscoveryError);
        expect(error.failedServers[0].error).toContain(
          "Failed to list tools from MCP server 'prometheus': method not supported"
        );
        expect(h.transports[0].closed).toBe(true);
      });

      test('should fail the whole discovery when only one of several servers is down', async () => {
        setBehavior(PROM_ENDPOINT, { tools: promTools });
        setBehavior(JAEGER_ENDPOINT, { connectError: new Error('no route to host') });

        const error = await manager
          .discoverMcpServers([promConfig, jaegerConfig])
          .catch((e) => e);

        expect(error).toBeInstanceOf(McpDiscoveryError);
        expect(error.failedServers.map((f: { name: string }) => f.name)).toEqual(['jaeger']);
      });

      test('should report every failing server, not just the first', async () => {
        setBehavior(PROM_ENDPOINT, { connectError: new Error('down A') });
        setBehavior(JAEGER_ENDPOINT, { connectError: new Error('down B') });

        const error = await manager
          .discoverMcpServers([promConfig, jaegerConfig])
          .catch((e) => e);

        expect(error.failedServers.map((f: { name: string }) => f.name)).toEqual([
          'prometheus',
          'jaeger',
        ]);
      });

      test('should reject an endpoint that is not a valid URL', async () => {
        const error = await manager
          .discoverMcpServers([{ ...promConfig, endpoint: 'not-a-url' }])
          .catch((e) => e);

        expect(error).toBeInstanceOf(McpDiscoveryError);
        expect(error.failedServers[0].name).toBe('prometheus');
      });
    });
  });

  describe('getToolsForOperation / getAllDiscoveredTools', () => {
    beforeEach(async () => {
      setBehavior(PROM_ENDPOINT, { tools: promTools });
      setBehavior(JAEGER_ENDPOINT, { tools: jaegerTools });
      await manager.discoverMcpServers([promConfig, jaegerConfig]);
    });

    describe('Positive Cases', () => {
      test('should return only the tools attached to the requested operation', () => {
        expect(manager.getToolsForOperation('query').map((t) => t.name)).toEqual([
          'prometheus__query_range',
          'prometheus__list_targets',
        ]);
        expect(manager.getToolsForOperation('operate').map((t) => t.name)).toEqual([
          'jaeger__find_traces',
        ]);
      });

      test('should include a server attached to multiple operations in each', () => {
        expect(manager.getToolsForOperation('remediate').map((t) => t.name)).toEqual([
          'prometheus__query_range',
          'prometheus__list_targets',
        ]);
      });

      test('should return every tool across servers from getAllDiscoveredTools', () => {
        expect(manager.getAllDiscoveredTools().map((t) => t.name)).toEqual([
          'prometheus__query_range',
          'prometheus__list_targets',
          'jaeger__find_traces',
        ]);
      });

      test('should prefix the description with the owning server name', () => {
        const [tool] = manager.getToolsForOperation('query');

        expect(tool.description).toBe('[prometheus] Run a PromQL range query');
      });

      test('should fall back to the tool name when the server sends no description', () => {
        const listTargets = manager
          .getAllDiscoveredTools()
          .find((t) => t.name === 'prometheus__list_targets');

        expect(listTargets!.description).toBe('[prometheus] list_targets');
      });

      test('should preserve the input schema and default missing properties to {}', () => {
        const tools = manager.getAllDiscoveredTools();
        const queryRange = tools.find((t) => t.name === 'prometheus__query_range')!;
        const listTargets = tools.find((t) => t.name === 'prometheus__list_targets')!;

        expect(queryRange.inputSchema).toEqual({
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        });
        expect(listTargets.inputSchema).toEqual({
          type: 'object',
          properties: {},
          required: undefined,
        });
      });
    });

    describe('Negative Cases', () => {
      test('should return an empty list for an operation no server attaches to', async () => {
        const soloManager = new McpClientManager(mockLogger);
        setBehavior(JAEGER_ENDPOINT, { tools: jaegerTools });
        await soloManager.discoverMcpServers([jaegerConfig]);

        expect(soloManager.getToolsForOperation('query')).toEqual([]);
        await soloManager.close();
      });
    });
  });

  describe('createToolExecutor', () => {
    beforeEach(async () => {
      setBehavior(PROM_ENDPOINT, {
        tools: promTools,
        callTool: async (req) => {
          if (req.name === 'query_range') {
            return { content: [{ type: 'text', text: 'up{job="api"} 1' }] };
          }
          if (req.name === 'list_targets') {
            return {
              isError: true,
              content: [
                { type: 'text', text: 'scrape config unavailable' },
                { type: 'text', text: 'retry later' },
              ],
            };
          }
          throw new Error('connection reset by peer');
        },
      });
      await manager.discoverMcpServers([promConfig]);
    });

    describe('Positive Cases', () => {
      test('should route a namespaced tool to its server with the bare tool name', async () => {
        const executor = manager.createToolExecutor();

        const result = await executor('prometheus__query_range', { query: 'up' });

        expect(result).toBe('up{job="api"} 1');
        expect(h.callToolRequests).toEqual([
          { endpoint: key(PROM_ENDPOINT), name: 'query_range', arguments: { query: 'up' } },
        ]);
      });

      test('should join multiple text blocks from a successful response', async () => {
        setBehavior(PROM_ENDPOINT, {
          tools: promTools,
          callTool: async () => ({
            content: [
              { type: 'text', text: 'line one' },
              { type: 'image', data: 'ignored' },
              { type: 'text', text: 'line two' },
            ],
          }),
        });
        const executor = manager.createToolExecutor();

        expect(await executor('prometheus__query_range', {})).toBe('line one\nline two');
      });

      test('should return an empty string when the response has no text content', async () => {
        setBehavior(PROM_ENDPOINT, {
          tools: promTools,
          callTool: async () => ({ content: [{ type: 'image', data: 'binary' }] }),
        });
        const executor = manager.createToolExecutor();

        expect(await executor('prometheus__query_range', {})).toBe('');
      });

      test('should delegate a non-MCP tool to the fallback executor', async () => {
        const fallback = vi.fn(async () => 'handled by built-in tool');
        const executor = manager.createToolExecutor(fallback);

        const result = await executor('kubectl_get', { resource: 'pods' });

        expect(result).toBe('handled by built-in tool');
        expect(fallback).toHaveBeenCalledWith('kubectl_get', { resource: 'pods' });
        expect(h.callToolRequests).toHaveLength(0);
      });
    });

    describe('Negative Cases', () => {
      test('should surface an MCP tool error response as an Error: string', async () => {
        const executor = manager.createToolExecutor();

        const result = await executor('prometheus__list_targets', {});

        expect(result).toBe('Error: scrape config unavailable\nretry later');
      });

      test('should use a generic message when an error response has no text', async () => {
        setBehavior(PROM_ENDPOINT, {
          tools: promTools,
          callTool: async () => ({ isError: true, content: [] }),
        });
        const executor = manager.createToolExecutor();

        expect(await executor('prometheus__query_range', {})).toBe('Error: Unknown MCP tool error');
      });

      test('should convert a thrown transport error into an Error: string and log it', async () => {
        setBehavior(PROM_ENDPOINT, {
          tools: promTools,
          callTool: async () => {
            throw new Error('connection reset by peer');
          },
        });
        const executor = manager.createToolExecutor();

        const result = await executor('prometheus__query_range', {});

        expect(result).toBe('Error: connection reset by peer');
        expect(mockLogger.error).toHaveBeenCalledWith(
          'MCP tool invocation failed',
          expect.any(Error),
          { tool: 'prometheus__query_range', server: 'prometheus' }
        );
      });

      test('should report a routed tool whose client is gone as not connected', async () => {
        // Reaches the defensive `clients.get(...)` miss branch: the route map
        // still points at a server whose Client has been dropped.
        (manager as unknown as { clients: Map<string, unknown> }).clients.delete('prometheus');
        const executor = manager.createToolExecutor();

        expect(await executor('prometheus__query_range', {})).toBe(
          "Error: MCP server 'prometheus' is not connected"
        );
      });

      test('should report an unknown tool when there is no fallback executor', async () => {
        const executor = manager.createToolExecutor();

        expect(await executor('kubectl_get', {})).toBe(
          "Error: Tool 'kubectl_get' not found in MCP servers or fallback executor"
        );
      });
    });
  });

  describe('close', () => {
    describe('Positive Cases', () => {
      test('should close every transport and clear all state', async () => {
        setBehavior(PROM_ENDPOINT, { tools: promTools });
        setBehavior(JAEGER_ENDPOINT, { tools: jaegerTools });
        await manager.discoverMcpServers([promConfig, jaegerConfig]);

        await manager.close();

        expect(h.transports.every((t) => t.closed)).toBe(true);
        expect(manager.getStats()).toEqual({ serverCount: 0, toolCount: 0, servers: [] });
        expect(manager.getDiscoveredServers()).toEqual([]);
        expect(manager.isMcpTool('prometheus__query_range')).toBe(false);
      });

      test('should be a no-op when nothing was ever discovered', async () => {
        await expect(manager.close()).resolves.toBeUndefined();
      });
    });

    describe('Negative Cases', () => {
      test('should warn and still clear state when a transport fails to close', async () => {
        setBehavior(PROM_ENDPOINT, { tools: promTools });
        await manager.discoverMcpServers([promConfig]);
        h.closeErrors.set(key(PROM_ENDPOINT), new Error('socket already destroyed'));

        await expect(manager.close()).resolves.toBeUndefined();

        expect(mockLogger.warn).toHaveBeenCalledWith('Error closing MCP server connection', {
          name: 'prometheus',
          error: 'socket already destroyed',
        });
        expect(manager.getStats().serverCount).toBe(0);
      });

      test('should route nothing after close', async () => {
        setBehavior(PROM_ENDPOINT, { tools: promTools });
        await manager.discoverMcpServers([promConfig]);
        const executor = manager.createToolExecutor();

        await manager.close();

        expect(await executor('prometheus__query_range', {})).toBe(
          "Error: Tool 'prometheus__query_range' not found in MCP servers or fallback executor"
        );
      });
    });
  });
});
