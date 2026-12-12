/**
 * Unit Tests: Plugin Client
 *
 * CR-009 coverage gap: src/core/plugin-client.ts had no unit test file.
 *
 * Covers the describe/invoke/healthCheck surface and every branch of the
 * private execute() error funnel (HTTP non-2xx, unreadable error body, abort
 * timeout, transport failure, non-Error throw) via the real exported class with
 * a stubbed global fetch.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { PluginClient, PluginClientError } from '../../../src/core/plugin-client';
import type {
  PluginConfig,
  DescribeResponse,
  InvokeResponse,
} from '../../../src/core/plugin-types';
import { Logger } from '../../../src/core/error-handling';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

const config: PluginConfig = {
  name: 'agentic-tools',
  url: 'http://plugin.local:8080',
};

const describeResponse: DescribeResponse = {
  name: 'agentic-tools',
  version: '2.1.0',
  tools: [
    {
      name: 'kubectl_get',
      type: 'agentic',
      description: 'Get a resource',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'vector_search',
      type: 'agentic',
      description: 'Search vectors',
      inputSchema: { type: 'object', properties: {} },
    },
  ],
};

const invokeResponse: InvokeResponse = {
  sessionId: 'session-1',
  success: true,
  result: { stdout: 'ok' },
  state: { cursor: 1 },
};

/** Build a minimal Response-like object for the stubbed fetch. */
function jsonResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function errorResponse(status: number, text: string | (() => Promise<string>)): Response {
  return {
    ok: false,
    status,
    json: async () => ({}),
    text: typeof text === 'string' ? async () => text : text,
  } as unknown as Response;
}

describe('PluginClient', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('Positive Cases', () => {
    test('should expose the configured name and url', () => {
      const client = new PluginClient(config, mockLogger);

      expect(client.name).toBe('agentic-tools');
      expect(client.url).toBe('http://plugin.local:8080');
    });

    test('describe should POST the describe hook to /execute and return the body', async () => {
      fetchMock.mockResolvedValue(jsonResponse(describeResponse));
      const client = new PluginClient(config, mockLogger);

      const result = await client.describe();

      expect(result).toEqual(describeResponse);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('http://plugin.local:8080/execute');
      expect(init.method).toBe('POST');
      expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
      expect(JSON.parse(init.body)).toEqual({ hook: 'describe' });
      expect(init.signal).toBeDefined();
    });

    test('describe should log the discovered tool count', async () => {
      fetchMock.mockResolvedValue(jsonResponse(describeResponse));
      const client = new PluginClient(config, mockLogger);

      await client.describe();

      expect(mockLogger.debug).toHaveBeenCalledWith('Plugin describe response', {
        plugin: 'agentic-tools',
        version: '2.1.0',
        toolCount: 2,
      });
    });

    test('invoke should send the tool, args, state and sessionId', async () => {
      fetchMock.mockResolvedValue(jsonResponse(invokeResponse));
      const client = new PluginClient(config, mockLogger);

      const result = await client.invoke(
        'kubectl_get',
        { resource: 'pods' },
        { cursor: 0 },
        'session-1'
      );

      expect(result).toEqual(invokeResponse);
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        hook: 'invoke',
        sessionId: 'session-1',
        payload: {
          tool: 'kubectl_get',
          args: { resource: 'pods' },
          state: { cursor: 0 },
        },
      });
    });

    test('invoke should default state to an empty object and omit sessionId', async () => {
      fetchMock.mockResolvedValue(jsonResponse(invokeResponse));
      const client = new PluginClient(config, mockLogger);

      await client.invoke('vector_search', { query: 'load balancer' });

      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(body.payload.state).toEqual({});
      expect(body.sessionId).toBeUndefined();
    });

    test('healthCheck should return true when describe succeeds', async () => {
      fetchMock.mockResolvedValue(jsonResponse(describeResponse));
      const client = new PluginClient(config, mockLogger);

      await expect(client.healthCheck()).resolves.toBe(true);
    });

    test('should honour a configured timeout over the 5m default', async () => {
      const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
      fetchMock.mockRejectedValue(abortError);
      const client = new PluginClient({ ...config, timeout: 1234 }, mockLogger);

      await expect(client.describe()).rejects.toThrow(
        'Plugin request timed out after 1234ms'
      );
    });

    test('should default the timeout to 5 minutes when unset (PRD #343)', async () => {
      const abortError = Object.assign(new Error('aborted'), { name: 'AbortError' });
      fetchMock.mockRejectedValue(abortError);
      const client = new PluginClient(config, mockLogger);

      await expect(client.describe()).rejects.toThrow(
        'Plugin request timed out after 300000ms'
      );
    });
  });

  describe('Negative Cases', () => {
    test('should throw PluginClientError carrying plugin name and url on HTTP error', async () => {
      fetchMock.mockResolvedValue(errorResponse(500, 'internal boom'));
      const client = new PluginClient(config, mockLogger);

      await expect(client.describe()).rejects.toThrow(PluginClientError);
      await expect(client.describe()).rejects.toMatchObject({
        name: 'PluginClientError',
        message: 'Plugin returned HTTP 500: internal boom',
        pluginName: 'agentic-tools',
        pluginUrl: 'http://plugin.local:8080',
      });
    });

    test('should fall back to "Unknown error" when the error body cannot be read', async () => {
      fetchMock.mockResolvedValue(
        errorResponse(502, async () => {
          throw new Error('stream closed');
        })
      );
      const client = new PluginClient(config, mockLogger);

      await expect(client.describe()).rejects.toThrow(
        'Plugin returned HTTP 502: Unknown error'
      );
    });

    test('should not re-wrap an already-typed PluginClientError', async () => {
      fetchMock.mockResolvedValue(errorResponse(404, 'not found'));
      const client = new PluginClient(config, mockLogger);

      const error = await client.invoke('missing_tool', {}).catch((e) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect(error.message).toBe('Plugin returned HTTP 404: not found');
      // A re-wrapped error would read "Failed to communicate with plugin: ..."
      expect(error.cause).toBeUndefined();
    });

    test('should wrap a transport failure with the underlying cause', async () => {
      const transportError = new Error('ECONNREFUSED');
      fetchMock.mockRejectedValue(transportError);
      const client = new PluginClient(config, mockLogger);

      const error = await client.describe().catch((e) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect(error.message).toBe('Failed to communicate with plugin: ECONNREFUSED');
      expect(error.cause).toBe(transportError);
    });

    test('should wrap an abort as a timeout error with the cause attached', async () => {
      const abortError = Object.assign(new Error('The operation was aborted'), {
        name: 'AbortError',
      });
      fetchMock.mockRejectedValue(abortError);
      const client = new PluginClient({ ...config, timeout: 50 }, mockLogger);

      const error = await client.describe().catch((e) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect(error.message).toBe('Plugin request timed out after 50ms');
      expect(error.cause).toBe(abortError);
    });

    test('should stringify a non-Error rejection', async () => {
      fetchMock.mockRejectedValue('socket hang up');
      const client = new PluginClient(config, mockLogger);

      await expect(client.describe()).rejects.toThrow(
        'Failed to communicate with plugin: socket hang up'
      );
    });

    test('should surface a JSON parse failure as a communication error', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('Unexpected token < in JSON');
        },
        text: async () => '<html>',
      } as unknown as Response);
      const client = new PluginClient(config, mockLogger);

      await expect(client.describe()).rejects.toThrow(
        'Failed to communicate with plugin: Unexpected token < in JSON'
      );
    });

    test('healthCheck should return false instead of throwing when describe fails', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
      const client = new PluginClient(config, mockLogger);

      await expect(client.healthCheck()).resolves.toBe(false);
    });
  });

  // GitHub issue #371: a KB delete-all failed with a bare "fetch failed". The server's log kept
  // no cause, so the low-level reason could not be named. PluginClient now logs and reports the
  // fetch error's cause. It does not retry: the failure in #371 came from the plugin's own call
  // to Qdrant (the plugin retries those reads, packages/agentic-tools/src/qdrant/transport-retry.ts),
  // and which plugin tools are safe to repeat is the plugin's knowledge, not the server's.
  describe('Transport failures (#371)', () => {
    function socketClosed(): TypeError {
      const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
      return new TypeError('fetch failed', { cause });
    }

    test("names the fetch error's cause code and message in the thrown error", async () => {
      const transportError = socketClosed();
      fetchMock.mockRejectedValue(transportError);
      const client = new PluginClient(config, mockLogger);

      const error = await client
        .invoke('collection_stats', { collection: 'knowledge-base' })
        .catch((e) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect(error.message).toBe(
        'Failed to communicate with plugin: fetch failed (UND_ERR_SOCKET: other side closed)'
      );
      expect(error.cause).toBe(transportError);
    });

    test("logs the plugin, hook, tool and the fetch error's cause", async () => {
      fetchMock.mockRejectedValue(socketClosed());
      const client = new PluginClient(config, mockLogger);

      await client.invoke('collection_stats', { collection: 'knowledge-base' }).catch(() => undefined);

      expect(mockLogger.warn).toHaveBeenCalledWith('Plugin request failed at the transport level', {
        plugin: 'agentic-tools',
        hook: 'invoke',
        tool: 'collection_stats',
        error: 'fetch failed',
        causeCode: 'UND_ERR_SOCKET',
        causeMessage: 'other side closed',
      });
    });

    test('logs a transport failure that has no cause, without cause fields', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
      const client = new PluginClient(config, mockLogger);

      await client.describe().catch(() => undefined);

      expect(mockLogger.warn).toHaveBeenCalledWith('Plugin request failed at the transport level', {
        plugin: 'agentic-tools',
        hook: 'describe',
        tool: undefined,
        error: 'ECONNREFUSED',
      });
    });

    // Node's fetch rejects a URL that carries user info with a TypeError whose message is the whole
    // URL, password included. The log line takes the texts through safeErrorText (bounded, redacted),
    // like every other logged exception text since #386.
    test('redacts credentials from the logged error text', async () => {
      fetchMock.mockRejectedValue(
        new TypeError(
          'Request cannot be constructed from a URL that includes credentials: http://admin:s3cr3t@plugin.test:8080/execute'
        )
      );
      const client = new PluginClient(config, mockLogger);

      await client.describe().catch(() => undefined);

      const data = vi.mocked(mockLogger.warn).mock.calls[0][1] as Record<string, string>;
      // safeErrorText's own redaction decides how much goes (here its `credentials: <value>` rule takes the URL).
      expect(data.error).toMatch(/^Request cannot be constructed from a URL that includes credentials: .*\*\*\*/);
      expect(JSON.stringify(vi.mocked(mockLogger.warn).mock.calls)).not.toContain('s3cr3t');
    });

    test('redacts and bounds the logged cause message', async () => {
      const cause = Object.assign(
        new Error(`proxy http://user:hunter2@proxy.test refused: ${'x'.repeat(2000)}`),
        { code: 'ECONNREFUSED' }
      );
      fetchMock.mockRejectedValue(new TypeError('fetch failed', { cause }));
      const client = new PluginClient(config, mockLogger);

      await client.describe().catch(() => undefined);

      const data = vi.mocked(mockLogger.warn).mock.calls[0][1] as Record<string, string>;
      expect(data.causeCode).toBe('ECONNREFUSED');
      expect(data.causeMessage).toMatch(/^proxy http:\/\/\*\*\*@proxy\.test refused: x+\.\.\.\(truncated\)$/);
      expect(data.causeMessage.length).toBeLessThanOrEqual(500);
      expect(JSON.stringify(vi.mocked(mockLogger.warn).mock.calls)).not.toContain('hunter2');
    });

    // Review CR-001: the thrown message is logged too (plugin discovery logs it at debug level), so the
    // transport description it carries goes through safeErrorText like the warning's fields.
    test("redacts a credential in the fetch error's cause from the thrown error's message", async () => {
      const cause = Object.assign(new Error('proxy http://user:hunter2@proxy.test refused'), { code: 'ECONNREFUSED' });
      fetchMock.mockRejectedValue(new TypeError('fetch failed', { cause }));
      const client = new PluginClient(config, mockLogger);

      const error = await client.describe().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe(
        'Failed to communicate with plugin: fetch failed (ECONNREFUSED: proxy http://***@proxy.test refused)'
      );
    });

    test("redacts a credential in the fetch error's own message from the thrown error's message", async () => {
      fetchMock.mockRejectedValue(
        new TypeError(
          'Request cannot be constructed from a URL that includes credentials: http://admin:s3cr3t@plugin.test:8080/execute'
        )
      );
      const client = new PluginClient(config, mockLogger);

      const error = await client.describe().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toMatch(/^Failed to communicate with plugin: Request cannot be constructed/);
      expect((error as Error).message).not.toContain('s3cr3t');
    });

    test('does not retry an idempotent read such as collection_stats', async () => {
      fetchMock.mockRejectedValueOnce(socketClosed()).mockResolvedValueOnce(jsonResponse(invokeResponse));
      const client = new PluginClient(config, mockLogger);

      await expect(
        client.invoke('collection_stats', { collection: 'knowledge-base' })
      ).rejects.toBeInstanceOf(PluginClientError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('never retries a non-idempotent tool such as vector_delete_all', async () => {
      fetchMock.mockRejectedValueOnce(socketClosed()).mockResolvedValueOnce(jsonResponse(invokeResponse));
      const client = new PluginClient(config, mockLogger);

      await expect(
        client.invoke('vector_delete_all', { collection: 'knowledge-base' })
      ).rejects.toBeInstanceOf(PluginClientError);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    test('does not log a transport failure for an HTTP error or a timeout', async () => {
      fetchMock.mockResolvedValueOnce(errorResponse(500, 'boom'));
      const client = new PluginClient({ ...config, timeout: 50 }, mockLogger);
      await client.describe().catch(() => undefined);

      fetchMock.mockRejectedValueOnce(
        Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
      );
      await client.describe().catch(() => undefined);

      expect(mockLogger.warn).not.toHaveBeenCalled();
    });
  });
});
