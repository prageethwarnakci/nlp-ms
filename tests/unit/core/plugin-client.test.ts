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
import { readFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { resolve } from 'node:path';
import * as ts from 'typescript';
import {
  CREDENTIALED_MESSAGES,
  PluginClient,
  PluginClientError,
  TRANSPORT_ERROR_CODES,
  TRANSPORT_ERROR_NAMES,
  TRANSPORT_UNKNOWN,
} from '../../../src/core/plugin-client';
import {
  expectNoCredential,
  longestVisibleAsciiRun,
  newPunctuatedToken,
  newToken,
  startSyntheticPlugin,
  tokenForms,
  type SyntheticPlugin,
  type SyntheticReply,
} from './_helpers/plugin-credential';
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

// =================================================================================================
// GitHub #619 (OpenSpec change authenticate-plugin-execute-calls, design D5): the client sends the
// credential named by `tokenEnvVar` and never lets it reach an error, a log line, stored metadata or a
// returned value.
//
// Every token here is made at run time (64 random hex characters, or the punctuated variant below where the
// four encoded forms must differ from each other). An assertion about a token goes through
// expectNoCredential or a boolean comparison, so a failure prints a label and never the value. A synthetic
// plugin is a local HTTP server on 127.0.0.1:0 that echoes the Authorization header it receives.
// =================================================================================================

const TOKEN_VAR = 'PLUGIN_AUTH_AGENTIC_TOOLS';

/** A distinctive 12-character marker for a controlled invalid value (design D5 route 3). */
const MARKER = 'Zq7Kx9Wv3Pm2';

/** Fails with `where` only: the invalid value and its marker are absent from the text. */
function expectNoInvalidValue(where: string, text: string, value: string): void {
  expect({ where, marker: text.includes(MARKER), whole: text.includes(value) }).toEqual({
    where,
    marker: false,
    whole: false,
  });
}

/** Name, message, stack and string or number properties of an error and of every `cause` in its chain. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 10 && current !== undefined && current !== null; depth++) {
    if (!(current instanceof Error)) {
      parts.push(String(current));
      break;
    }
    parts.push(current.name, current.message, current.stack ?? '');
    for (const key of Object.getOwnPropertyNames(current)) {
      const value = (current as unknown as Record<string, unknown>)[key];
      if (typeof value === 'string' || typeof value === 'number') parts.push(String(value));
    }
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join('\n');
}

/** Every argument of every call to the mocked logger, at every level. */
function loggedText(): string {
  return JSON.stringify(
    (['debug', 'info', 'warn', 'error', 'fatal'] as const).map((level) => vi.mocked(mockLogger[level]).mock.calls)
  );
}

type Hook = 'describe' | 'invoke';
const HOOKS: Hook[] = ['describe', 'invoke'];

function callHook(client: PluginClient, hook: Hook): Promise<unknown> {
  return hook === 'describe'
    ? client.describe()
    : client.invoke('vector_query', { collection: 'knowledge-base' }, {}, 'session-1');
}

/** A non-2xx Response-like object that records whether its body was cancelled or read. */
function unreadResponse(status: number, options: { cancel?: () => Promise<void> } = {}) {
  const cancel = vi.fn(options.cancel ?? (async () => undefined));
  const text = vi.fn(async () => 'never read');
  const json = vi.fn(async () => ({}));
  const response = { ok: false, status, body: { cancel }, text, json } as unknown as Response;
  return { response, cancel, text, json };
}

describe('PluginClient with a credential (#619, design D5)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let token: string;
  let savedVariable: string | undefined;
  const credentialed: PluginConfig = { ...config, tokenEnvVar: TOKEN_VAR };

  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    savedVariable = process.env[TOKEN_VAR];
    token = newToken();
    process.env[TOKEN_VAR] = token;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (savedVariable === undefined) delete process.env[TOKEN_VAR];
    else process.env[TOKEN_VAR] = savedVariable;
  });

  function sentHeaders(call = 0): Record<string, string> {
    return fetchMock.mock.calls[call][1].headers as Record<string, string>;
  }

  describe('the header', () => {
    test.each(HOOKS)('%s carries Authorization: Bearer <the variable> and Content-Type, and nothing else', async (hook) => {
      fetchMock.mockResolvedValue(jsonResponse(hook === 'describe' ? describeResponse : invokeResponse));

      await callHook(new PluginClient(credentialed, mockLogger), hook);

      const headers = sentHeaders();
      expect(Object.keys(headers).sort()).toEqual(['Authorization', 'Content-Type']);
      expect(headers['Content-Type']).toBe('application/json');
      expect(headers.Authorization === `Bearer ${token}`).toBe(true);
    });

    test('is read at each request, not cached in the client or its config', async () => {
      fetchMock.mockResolvedValue(jsonResponse(describeResponse));
      const client = new PluginClient(credentialed, mockLogger);
      await client.describe();

      const rotated = newToken();
      process.env[TOKEN_VAR] = rotated;
      await client.describe();

      expect(sentHeaders(0).Authorization === `Bearer ${token}`).toBe(true);
      expect(sentHeaders(1).Authorization === `Bearer ${rotated}`).toBe(true);
      expect(JSON.stringify(credentialed).includes(token)).toBe(false);
      expect(JSON.stringify(credentialed).includes(rotated)).toBe(false);
    });

    test('puts the token in the header only: never in the URL, the body or a log line', async () => {
      fetchMock.mockResolvedValue(jsonResponse(invokeResponse));

      await new PluginClient(credentialed, mockLogger).invoke('vector_query', { collection: 'knowledge-base' });

      expect(fetchMock.mock.calls[0][0]).toBe('http://plugin.local:8080/execute');
      expectNoCredential('body', String(fetchMock.mock.calls[0][1].body), token);
      expectNoCredential('logs', loggedText(), token);
    });

    test('trims surrounding whitespace, such as the newline of a Secret made from a file, and sends the trimmed token', async () => {
      fetchMock.mockResolvedValue(jsonResponse(describeResponse));
      process.env[TOKEN_VAR] = `  ${token}\n`;

      await new PluginClient(credentialed, mockLogger).describe();

      expect(sentHeaders().Authorization === `Bearer ${token}`).toBe(true);
    });

    test('accepts a token of exactly 32 visible ASCII characters', async () => {
      fetchMock.mockResolvedValue(jsonResponse(describeResponse));
      const boundary = 'k'.repeat(32);
      process.env[TOKEN_VAR] = boundary;

      await new PluginClient(credentialed, mockLogger).describe();

      expect(sentHeaders().Authorization === `Bearer ${boundary}`).toBe(true);
    });

    test('without tokenEnvVar, sends no Authorization header even when the variable is set', async () => {
      fetchMock.mockResolvedValue(jsonResponse(describeResponse));

      await new PluginClient(config, mockLogger).describe();

      expect(fetchMock.mock.calls[0][1].headers).toEqual({ 'Content-Type': 'application/json' });
    });
  });

  describe('an unusable variable fails before fetch', () => {
    test.each(HOOKS)('%s: an unset variable names the variable, from fixed text, and sends nothing', async (hook) => {
      delete process.env[TOKEN_VAR];

      const error = await callHook(new PluginClient(credentialed, mockLogger), hook).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe(CREDENTIALED_MESSAGES.credentialUnset(TOKEN_VAR));
      expect((error as Error).message).toContain(TOKEN_VAR);
      expect((error as PluginClientError).cause).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test.each([
      ['empty', ''],
      ['whitespace only', ' \t\r\n '],
    ])('%s: fails like an unset variable', async (_label, value) => {
      process.env[TOKEN_VAR] = value;

      const error = await new PluginClient(credentialed, mockLogger).invoke('vector_query', {}).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe(CREDENTIALED_MESSAGES.credentialUnset(TOKEN_VAR));
      expect(fetchMock).not.toHaveBeenCalled();
    });

    // The value is never copied or interpolated into a diagnostic. The test uses a controlled value with a
    // distinctive marker and asserts that the marker and the whole value are absent; it does not assert the
    // absence of every fragment, which cannot hold for a short value (design D5 route 3).
    const invalidValues: Array<[string, string]> = [
      ['an inner newline', `${MARKER}${'a'.repeat(20)}\n${'b'.repeat(20)}`],
      ['an inner carriage return', `${MARKER}${'a'.repeat(20)}\r${'b'.repeat(20)}`],
      // The process environment ends a value at a NUL (measured on node 26: `process.env.X = 'ab\0cd'` reads back as
      // 'ab'), so the client can only see the part before it. Here that part is 22 characters: too short. A longer
      // part would be a valid token on its own, for the client and for the plugin alike, which read the same way.
      ['an inner NUL, which ends the value in the environment', `${MARKER}${'a'.repeat(10)}\u0000${'b'.repeat(30)}`],
      ['an inner space', `${MARKER}${'a'.repeat(20)} ${'b'.repeat(20)}`],
      ['an inner tab', `${MARKER}${'a'.repeat(20)}\t${'b'.repeat(20)}`],
      ['a DEL character', `${MARKER}${'a'.repeat(20)}\u007f${'b'.repeat(20)}`],
      ['a non-ASCII character', `${MARKER}${'a'.repeat(20)}é${'b'.repeat(20)}`],
      ['31 characters', `${MARKER}${'a'.repeat(19)}`],
      ['31 characters and a trailing newline', `${MARKER}${'a'.repeat(19)}\n`],
    ];

    test.each(invalidValues)('%s: fails before fetch with fixed text that names the variable and holds neither the marker nor the value', async (_label, value) => {
      process.env[TOKEN_VAR] = value;
      const client = new PluginClient(credentialed, mockLogger);

      for (const hook of HOOKS) {
        const error = await callHook(client, hook).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(PluginClientError);
        // The same text for every invalid value: it cannot depend on the value.
        expect((error as Error).message).toBe(CREDENTIALED_MESSAGES.credentialInvalid(TOKEN_VAR));
        expect((error as Error).message).toContain(TOKEN_VAR);
        expect((error as PluginClientError).cause).toBeUndefined();
        expectNoInvalidValue('error', errorText(error), value);
      }
      expect(fetchMock).not.toHaveBeenCalled();
      expectNoInvalidValue('logs', loggedText(), value);
    });
  });

  describe('a non-2xx answer', () => {
    test.each([400, 401, 403, 404, 500, 503])(
      '%i gives the fixed "Plugin returned HTTP <status>", a structured status, no cause, and the body cancelled unread',
      async (status) => {
        const answer = unreadResponse(status);
        fetchMock.mockResolvedValue(answer.response);

        for (const hook of HOOKS) {
          const error = await callHook(new PluginClient(credentialed, mockLogger), hook).catch((e: unknown) => e);

          expect(error).toBeInstanceOf(PluginClientError);
          expect(error).toMatchObject({
            name: 'PluginClientError',
            message: `Plugin returned HTTP ${status}`,
            status,
            pluginName: 'agentic-tools',
            pluginUrl: 'http://plugin.local:8080',
          });
          expect((error as PluginClientError).cause).toBeUndefined();
          expectNoCredential('error', errorText(error), token);
        }
        expect(answer.cancel).toHaveBeenCalledTimes(2);
        expect(answer.text).not.toHaveBeenCalled();
        expect(answer.json).not.toHaveBeenCalled();
        expectNoCredential('logs', loggedText(), token);
      }
    );

    test('still gives the fixed error when the body cannot be cancelled (a rejection, or a throw)', async () => {
      for (const cancel of [
        async () => {
          throw new Error(token);
        },
        () => {
          throw new Error(token);
        },
      ]) {
        const answer = unreadResponse(403, { cancel: cancel as () => Promise<void> });
        fetchMock.mockResolvedValue(answer.response);

        const error = await new PluginClient(credentialed, mockLogger).describe().catch((e: unknown) => e);

        expect(error).toMatchObject({ message: 'Plugin returned HTTP 403', status: 403 });
        expect((error as PluginClientError).cause).toBeUndefined();
        expectNoCredential('error', errorText(error), token);
      }
    });

    test('still gives the fixed error when the response has no body to cancel', async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 401, text: async () => token } as unknown as Response);

      const error = await new PluginClient(credentialed, mockLogger).describe().catch((e: unknown) => e);

      expect(error).toMatchObject({ message: 'Plugin returned HTTP 401', status: 401 });
      expectNoCredential('error', errorText(error), token);
    });

    test('a request without tokenEnvVar keeps its text, the body included, and gains the structured status', async () => {
      fetchMock.mockResolvedValue(errorResponse(500, 'internal boom'));

      const error = await new PluginClient(config, mockLogger).describe().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect(error).toMatchObject({ message: 'Plugin returned HTTP 500: internal boom', status: 500 });
    });

    test('a request without tokenEnvVar carries the status of a 401 too, so discovery can say why it was refused', async () => {
      fetchMock.mockResolvedValue(errorResponse(401, '{"error":"Unauthorized"}'));

      const error = await new PluginClient(config, mockLogger).invoke('vector_query', {}).catch((e: unknown) => e);

      expect(error).toMatchObject({ message: 'Plugin returned HTTP 401: {"error":"Unauthorized"}', status: 401 });
    });
  });

  describe('a 2xx answer that is not JSON', () => {
    test.each(HOOKS)('%s: gives the fixed "Plugin returned an unreadable response" with no cause, whatever the parser said', async (hook) => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError(`Unexpected token 'x', "x${token}"... is not valid JSON`, { cause: new Error(token) });
        },
        text: async () => token,
      } as unknown as Response);

      const error = await callHook(new PluginClient(credentialed, mockLogger), hook).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe('Plugin returned an unreadable response');
      expect((error as PluginClientError).cause).toBeUndefined();
      expectNoCredential('error', errorText(error), token);
      expectNoCredential('logs', loggedText(), token);
    });

    test('a request without tokenEnvVar keeps its text', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('Unexpected token < in JSON');
        },
      } as unknown as Response);

      await expect(new PluginClient(config, mockLogger).describe()).rejects.toThrow(
        'Failed to communicate with plugin: Unexpected token < in JSON'
      );
    });
  });

  // Design D5 route 4: the name and the code of a rejected fetch are arbitrary strings, so nothing is filtered by
  // shape. Each is looked up in a finite table and the table's own literal is written, `UNKNOWN` for anything not
  // in it, with no raw cause.
  describe('a transport or timeout failure', () => {
    function socketClosed(): TypeError {
      const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
      return new TypeError('fetch failed', { cause });
    }

    test('names a known error and a known code from the tables, with no message text and no raw cause', async () => {
      fetchMock.mockRejectedValue(socketClosed());

      const error = await new PluginClient(credentialed, mockLogger)
        .invoke('collection_stats', { collection: 'knowledge-base' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe('Failed to communicate with plugin (TypeError: UND_ERR_SOCKET)');
      expect((error as PluginClientError).cause).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith('Plugin request failed at the transport level', {
        plugin: 'agentic-tools',
        hook: 'invoke',
        tool: 'collection_stats',
        errorName: 'TypeError',
        causeCode: 'UND_ERR_SOCKET',
      });
    });

    test('every name and every code of the tables is written as its own literal, in the error and in the log line', async () => {
      for (const name of TRANSPORT_ERROR_NAMES) {
        if (name === 'AbortError') continue; // a timeout, covered below
        for (const code of TRANSPORT_ERROR_CODES) {
          vi.clearAllMocks();
          const failure = Object.assign(new Error('fetch failed', { cause: Object.assign(new Error('low level'), { code }) }), { name });
          fetchMock.mockRejectedValue(failure);

          const error = await new PluginClient(credentialed, mockLogger).describe().catch((e: unknown) => e);

          expect((error as Error).message).toBe(`Failed to communicate with plugin (${name}: ${code})`);
          expect(mockLogger.warn).toHaveBeenCalledWith('Plugin request failed at the transport level', {
            plugin: 'agentic-tools',
            hook: 'describe',
            tool: undefined,
            errorName: name,
            causeCode: code,
          });
        }
      }
    });

    test('an error whose name, code, message and cause message are all the token gives UNKNOWN for both, and nothing else', async () => {
      const cause = Object.assign(new Error(token), { name: token, code: token });
      const failure = Object.assign(new TypeError(token, { cause }), { name: token, code: token });
      fetchMock.mockRejectedValue(failure);

      const error = await new PluginClient(credentialed, mockLogger).describe().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe(`Failed to communicate with plugin (${TRANSPORT_UNKNOWN}: ${TRANSPORT_UNKNOWN})`);
      expect((error as PluginClientError).cause).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith('Plugin request failed at the transport level', {
        plugin: 'agentic-tools',
        hook: 'describe',
        tool: undefined,
        errorName: TRANSPORT_UNKNOWN,
        causeCode: TRANSPORT_UNKNOWN,
      });
      expectNoCredential('error', errorText(error), token);
      expectNoCredential('logs', loggedText(), token);
    });

    test('a token-shaped name or code in any of its forms is not written, and a name in the table does not let a code through', async () => {
      const forms = Object.values(tokenForms(token));
      for (const form of forms) {
        vi.clearAllMocks();
        const failure = Object.assign(new Error(form, { cause: Object.assign(new Error(form), { code: form }) }), { name: 'TypeError' });
        fetchMock.mockRejectedValue(failure);

        const error = await new PluginClient(credentialed, mockLogger).describe().catch((e: unknown) => e);

        expect((error as Error).message).toBe(`Failed to communicate with plugin (TypeError: ${TRANSPORT_UNKNOWN})`);
        expectNoCredential('error', errorText(error), token);
        expectNoCredential('logs', loggedText(), token);
      }
    });

    test('a rejection that is not an Error, or whose name getter throws, gives UNKNOWN and still a PluginClientError', async () => {
      const hostile = new Error('x');
      Object.defineProperty(hostile, 'name', {
        get() {
          throw new Error(token);
        },
      });
      for (const rejection of [token, 42, null, undefined, { name: token, code: token }, hostile]) {
        vi.clearAllMocks();
        fetchMock.mockRejectedValue(rejection);

        const error = await new PluginClient(credentialed, mockLogger).describe().catch((e: unknown) => e);

        expect(error).toBeInstanceOf(PluginClientError);
        expect((error as Error).message).toBe(`Failed to communicate with plugin (${TRANSPORT_UNKNOWN}: ${TRANSPORT_UNKNOWN})`);
        expect((error as PluginClientError).cause).toBeUndefined();
        expectNoCredential('error', errorText(error), token);
        expectNoCredential('logs', loggedText(), token);
      }
    });

    test('a timeout carries the fixed text and no raw cause, and writes no transport log line', async () => {
      fetchMock.mockRejectedValue(Object.assign(new Error(token), { name: 'AbortError' }));

      const error = await new PluginClient({ ...credentialed, timeout: 50 }, mockLogger).describe().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe('Plugin request timed out after 50ms');
      expect((error as PluginClientError).cause).toBeUndefined();
      expect(mockLogger.warn).not.toHaveBeenCalled();
      expectNoCredential('error', errorText(error), token);
    });

    test('a request body that cannot be serialized fails before fetch with the table text, not the serializer message', async () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      circular[token] = token;

      const error = await new PluginClient(credentialed, mockLogger).invoke('vector_query', circular).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe(`Failed to communicate with plugin (TypeError: ${TRANSPORT_UNKNOWN})`);
      expect((error as PluginClientError).cause).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
      expectNoCredential('error', errorText(error), token);
    });

    test('a request without tokenEnvVar keeps its transport text, its cause and its causeMessage field', async () => {
      const transportError = socketClosed();
      fetchMock.mockRejectedValue(transportError);

      const error = await new PluginClient(config, mockLogger).describe().catch((e: unknown) => e);

      expect((error as Error).message).toBe('Failed to communicate with plugin: fetch failed (UND_ERR_SOCKET: other side closed)');
      expect((error as PluginClientError).cause).toBe(transportError);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        'Plugin request failed at the transport level',
        expect.objectContaining({ error: 'fetch failed', causeCode: 'UND_ERR_SOCKET', causeMessage: 'other side closed' })
      );
    });
  });

  // Design D5 route 5: detect and refuse, never rewrite.
  describe('a valid 2xx answer that holds the credential', () => {
    let punctuated: string;

    beforeEach(() => {
      punctuated = newPunctuatedToken();
      process.env[TOKEN_VAR] = punctuated;
    });

    test('the punctuated test token has four different forms (the test is not vacuous)', () => {
      expect(new Set(Object.values(tokenForms(punctuated))).size).toBe(4);
    });

    const formNames = ['raw', 'percent', 'base64', 'base64url'] as const;

    const describePlacements: Array<[string, (text: string) => unknown]> = [
      ['the version', (text) => ({ ...describeResponse, version: `v-${text}` })],
      ['a tool name', (text) => ({ ...describeResponse, tools: [{ ...describeResponse.tools[0], name: `tool-${text}` }] })],
      [
        'an inputSchema property name',
        (text) => ({
          ...describeResponse,
          tools: [{ ...describeResponse.tools[0], inputSchema: { type: 'object', properties: { [text]: { type: 'string' } } } }],
        }),
      ],
      [
        'a nested schema description',
        (text) => ({
          ...describeResponse,
          tools: [
            {
              ...describeResponse.tools[0],
              inputSchema: {
                type: 'object',
                properties: { outer: { type: 'object', properties: { inner: { type: 'string', description: `see ${text} here` } } } },
              },
            },
          ],
        }),
      ],
    ];

    const invokePlacements: Array<[string, (text: string) => unknown]> = [
      ['error.message', (text) => ({ sessionId: 's', success: false, error: { code: 'TOOL_FAILED', message: `failed: ${text}` }, state: {} })],
      [
        'error.details',
        (text) => ({ sessionId: 's', success: false, error: { code: 'TOOL_FAILED', message: 'failed', details: { hint: [`try ${text}`] } }, state: {} }),
      ],
      ['a nested result', (text) => ({ sessionId: 's', success: true, result: { data: [{ nested: { deep: [text] } }] }, state: {} })],
      ['a key of a nested result', (text) => ({ sessionId: 's', success: true, result: { data: { [text]: 1 } }, state: {} })],
    ];

    async function expectRefusedAnswer(call: Promise<unknown>): Promise<void> {
      const error = await call.catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe('Plugin returned a response that contains the credential');
      expect((error as PluginClientError).cause).toBeUndefined();
      expectNoCredential('error', errorText(error), punctuated);
      expectNoCredential('logs', loggedText(), punctuated);
      // One warning, naming the plugin and nothing from the answer.
      expect(vi.mocked(mockLogger.warn).mock.calls).toEqual([[expect.any(String), { plugin: 'agentic-tools' }]]);
      // Nothing of the answer was logged as an ordinary response (describe logs its version, invoke its tool).
      expect(mockLogger.debug).not.toHaveBeenCalledWith('Plugin describe response', expect.anything());
      expect(mockLogger.debug).not.toHaveBeenCalledWith('Plugin invoke response', expect.anything());
    }

    describe.each(describePlacements)('describe with the token in %s', (_placement, build) => {
      test.each(formNames)('as %s', async (form) => {
        fetchMock.mockResolvedValue(jsonResponse(build(tokenForms(punctuated)[form])));

        await expectRefusedAnswer(new PluginClient(credentialed, mockLogger).describe());
      });
    });

    describe.each(invokePlacements)('invoke with the token in %s', (_placement, build) => {
      test.each(formNames)('as %s', async (form) => {
        fetchMock.mockResolvedValue(jsonResponse(build(tokenForms(punctuated)[form])));

        await expectRefusedAnswer(new PluginClient(credentialed, mockLogger).invoke('vector_query', {}));
      });
    });

    test('a token that is a substring of a longer value is found', async () => {
      fetchMock.mockResolvedValue(jsonResponse({ success: true, result: [`prefix-${punctuated}-suffix`] }));

      await expectRefusedAnswer(new PluginClient(credentialed, mockLogger).invoke('vector_query', {}));
    });

    test('an ordinary answer is returned exactly as parsed: the same object, every key and value as sent', async () => {
      const answer = {
        name: 'agentic-tools',
        version: '2.1.0',
        tools: [
          {
            name: 'vector_query',
            type: 'agentic',
            description: 'Query',
            inputSchema: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' }, a: 1, b: 1 } },
          },
        ],
      };
      fetchMock.mockResolvedValue(jsonResponse(answer));
      const before = JSON.stringify(answer);

      const result = await new PluginClient(credentialed, mockLogger).describe();

      expect(result).toBe(answer);
      expect(JSON.stringify(result)).toBe(before);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });

    test.each([
      ['an array', []],
      ['an empty object', {}],
      ['a number', 42],
      ['a string', 'text'],
      ['a boolean', true],
      ['an array of mixed values', [1, 'a', null, { a: [] }]],
    ])('an answer of an unexpected shape (%s) is walked without an unsafe access and returned as parsed', async (_label, shape) => {
      fetchMock.mockResolvedValue(jsonResponse(shape));

      const result = await new PluginClient(credentialed, mockLogger).invoke('vector_query', {});

      expect(result).toBe(shape);
    });

    function nested(levels: number): unknown {
      let value: unknown = 'leaf';
      for (let level = 0; level < levels; level++) value = [value];
      return value;
    }

    test('an answer nested 64 levels deep is returned, one nested 65 levels deep is the fixed unreadable-response error', async () => {
      const at64 = nested(64);
      fetchMock.mockResolvedValueOnce(jsonResponse(at64));
      await expect(new PluginClient(credentialed, mockLogger).invoke('vector_query', {})).resolves.toBe(at64);

      fetchMock.mockResolvedValueOnce(jsonResponse(nested(65)));
      const error = await new PluginClient(credentialed, mockLogger).invoke('vector_query', {}).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe('Plugin returned an unreadable response');
      expect((error as PluginClientError).cause).toBeUndefined();
    });

    test('a parsed answer nested 20000 levels deep gives the same error and does not overflow the stack', async () => {
      const text = `${'['.repeat(20000)}${']'.repeat(20000)}`;
      fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => JSON.parse(text) } as unknown as Response);

      const error = await new PluginClient(credentialed, mockLogger).describe().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as Error).message).toBe('Plugin returned an unreadable response');
    });

    test('a request without tokenEnvVar is not walked: a deep answer, or one that holds the token, is returned as parsed', async () => {
      const deep = nested(100);
      fetchMock.mockResolvedValueOnce(jsonResponse(deep));
      await expect(new PluginClient(config, mockLogger).invoke('vector_query', {})).resolves.toBe(deep);

      const echo = { success: true, result: punctuated };
      fetchMock.mockResolvedValueOnce(jsonResponse(echo));
      await expect(new PluginClient(config, mockLogger).invoke('vector_query', {})).resolves.toBe(echo);
    });
  });

  // Design D5, the fixed-text invariant: no fixed literal and no fixed message that the client writes for a
  // credentialed request may contain a run of 32 or more consecutive visible ASCII characters, so no fixed
  // text can contain a valid token.
  describe('the fixed text', () => {
    const MAXIMUM_RUN = 31;
    const clientSource = readFileSync(resolve(__dirname, '../../../src/core/plugin-client.ts'), 'utf8');

    function stringLiteralsOf(source: string): string[] {
      const literals: string[] = [];
      const visit = (node: ts.Node): void => {
        if (
          ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateHead(node) ||
          ts.isTemplateMiddle(node) ||
          ts.isTemplateTail(node)
        ) {
          literals.push(node.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(ts.createSourceFile('plugin-client.ts', source, ts.ScriptTarget.Latest, true));
      return literals;
    }

    test('the measure itself: a run of 32 visible characters is found, a space ends a run, and so does a non-ASCII character', () => {
      expect(longestVisibleAsciiRun('a'.repeat(32))).toBe(32);
      expect(longestVisibleAsciiRun(`${'a'.repeat(31)} ${'b'.repeat(31)}`)).toBe(31);
      expect(longestVisibleAsciiRun(`${'a'.repeat(20)}é${'b'.repeat(20)}`)).toBe(20);
      expect(longestVisibleAsciiRun(`${'a'.repeat(20)}\u007f${'b'.repeat(20)}`)).toBe(20);
      expect(longestVisibleAsciiRun('')).toBe(0);
    });

    test('every string and template literal in plugin-client.ts is shorter than 32 consecutive visible characters', () => {
      const literals = stringLiteralsOf(clientSource);

      // Not vacuous: the scan sees the literals the client writes.
      expect(literals).toContain('Plugin returned an unreadable response');
      expect(literals.length).toBeGreaterThan(15);
      const tooLong = literals.filter((literal) => longestVisibleAsciiRun(literal) > MAXIMUM_RUN).map((literal) => literal.length);
      expect({ lengthsOfLiteralsThatAreTooLong: tooLong }).toEqual({ lengthsOfLiteralsThatAreTooLong: [] });
    });

    test('every table literal, and the UNKNOWN fallback, is shorter than 32 consecutive visible characters', () => {
      expect(TRANSPORT_ERROR_NAMES.length).toBeGreaterThanOrEqual(4);
      expect(TRANSPORT_ERROR_CODES.length).toBeGreaterThanOrEqual(15);
      for (const literal of [...TRANSPORT_ERROR_NAMES, ...TRANSPORT_ERROR_CODES, TRANSPORT_UNKNOWN]) {
        expect(longestVisibleAsciiRun(literal)).toBeLessThanOrEqual(MAXIMUM_RUN);
      }
      expect(Math.max(...TRANSPORT_ERROR_CODES.map((code) => code.length))).toBeLessThan(32);
    });

    test('the tables hold the names and codes of design D5 route 4 and nothing a caller chose', () => {
      expect([...TRANSPORT_ERROR_NAMES].sort()).toEqual(['AbortError', 'Error', 'TimeoutError', 'TypeError']);
      expect([...TRANSPORT_ERROR_CODES].sort()).toEqual(
        [
          'ECONNREFUSED',
          'ECONNRESET',
          'ECONNABORTED',
          'ETIMEDOUT',
          'ENOTFOUND',
          'EAI_AGAIN',
          'EHOSTUNREACH',
          'ENETUNREACH',
          'EPIPE',
          'UND_ERR_SOCKET',
          'UND_ERR_CLOSED',
          'UND_ERR_ABORTED',
          'UND_ERR_CONNECT_TIMEOUT',
          'UND_ERR_HEADERS_TIMEOUT',
          'UND_ERR_BODY_TIMEOUT',
          'SELF_SIGNED_CERT_IN_CHAIN',
          'DEPTH_ZERO_SELF_SIGNED_CERT',
          'CERT_SIGNATURE_FAILURE',
          'CERT_HAS_EXPIRED',
          'CERT_NOT_YET_VALID',
          'ERR_TLS_CERT_ALTNAME_INVALID',
          'EPROTO',
          'TLS_LEAF_UNVERIFIED',
          'TLS_ISSUER_UNKNOWN',
        ].sort()
      );
      expect(TRANSPORT_UNKNOWN).toBe('UNKNOWN');
    });

    test('every message builder, at its worst-case inputs, builds text shorter than 32 consecutive visible characters', () => {
      // A new builder fails this list until the test names it (and so measures it).
      expect(Object.keys(CREDENTIALED_MESSAGES).sort()).toEqual(
        ['caBundleNeedsHttps', 'caBundleUnusable', 'credentialInResponse', 'credentialInvalid', 'credentialUnset', 'httpStatus', 'timeout', 'transportFailure', 'unreadable'].sort()
      );

      const longest = (values: readonly string[]) => [...values].sort((a, b) => b.length - a.length)[0];
      const assembled = [
        CREDENTIALED_MESSAGES.httpStatus(599),
        CREDENTIALED_MESSAGES.unreadable,
        CREDENTIALED_MESSAGES.credentialInResponse,
        // The variable's name is the operator's text (design D5, "Text the client did not receive is trusted"): the
        // builders are measured around a short one.
        CREDENTIALED_MESSAGES.credentialUnset('V'),
        CREDENTIALED_MESSAGES.credentialInvalid('V'),
        CREDENTIALED_MESSAGES.transportFailure(longest(TRANSPORT_ERROR_NAMES), longest(TRANSPORT_ERROR_CODES)),
        CREDENTIALED_MESSAGES.transportFailure(TRANSPORT_UNKNOWN, TRANSPORT_UNKNOWN),
        CREDENTIALED_MESSAGES.timeout(Number.MAX_SAFE_INTEGER),
        CREDENTIALED_MESSAGES.caBundleUnusable,
        CREDENTIALED_MESSAGES.caBundleNeedsHttps,
      ];

      expect(assembled.every((message) => typeof message === 'string' && message.length > 0)).toBe(true);
      const runs = assembled.map((message) => longestVisibleAsciiRun(message));
      expect({ longestRuns: runs.filter((run) => run > MAXIMUM_RUN) }).toEqual({ longestRuns: [] });
    });

    test('the fixed messages are the texts of the spec', () => {
      expect(CREDENTIALED_MESSAGES.httpStatus(403)).toBe('Plugin returned HTTP 403');
      expect(CREDENTIALED_MESSAGES.unreadable).toBe('Plugin returned an unreadable response');
      expect(CREDENTIALED_MESSAGES.credentialInResponse).toBe('Plugin returned a response that contains the credential');
    });
  });

  // The error and the logs against a synthetic plugin that is not agentic-tools: it echoes the Authorization
  // header it receives in the body of its answer (design D5 route 1 and 2, "The answering side echoes...").
  describe('against a synthetic plugin that echoes the Authorization header', () => {
    let plugin: SyntheticPlugin | undefined;

    beforeEach(() => {
      vi.unstubAllGlobals(); // the real fetch
    });

    afterEach(async () => {
      await plugin?.close();
      plugin = undefined;
    });

    const echoes: Array<[string, SyntheticReply['status'], string, (authorization: string) => string, string]> = [
      ['401', 401, 'text/plain', (authorization) => `Unauthorized: you sent ${authorization}`, 'Plugin returned HTTP 401'],
      ['403', 403, 'application/json', (authorization) => JSON.stringify({ error: 'Forbidden', presented: authorization }), 'Plugin returned HTTP 403'],
      ['500', 500, 'text/plain', (authorization) => `internal error while handling ${authorization}`, 'Plugin returned HTTP 500'],
      [
        '200 that is not JSON',
        200,
        'text/plain',
        (authorization) => `x${authorization.replace(/^Bearer /, '')} and then ${authorization}`,
        'Plugin returned an unreadable response',
      ],
    ];

    describe.each(HOOKS)('%s', (hook) => {
      test.each(echoes)('answered with %s: the error, its cause chain and every log line hold no form of the token', async (_label, status, contentType, body, expectedMessage) => {
        plugin = await startSyntheticPlugin((authorization) => ({ status, contentType, body: body(authorization ?? 'no authorization header') }));
        const client = new PluginClient({ name: 'agentic-tools', url: plugin.url, tokenEnvVar: TOKEN_VAR, timeout: 5000 }, mockLogger);

        const error = await callHook(client, hook).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(PluginClientError);
        expect((error as Error).message).toBe(expectedMessage);
        expect((error as PluginClientError).cause).toBeUndefined();
        expectNoCredential('error', errorText(error), token);
        expectNoCredential('logs', loggedText(), token);
        // The plugin really did receive the credential, so the echo above was a real echo of it.
        expect(plugin.received.length).toBe(1);
        expect(plugin.received.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
      });

      test('answered with valid JSON that repeats the header: refused with the fixed error, nothing of it in the error or the logs', async () => {
        plugin = await startSyntheticPlugin((authorization) => ({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(
            hook === 'describe'
              ? { ...describeResponse, version: `echo ${authorization}` }
              : { sessionId: 's', success: false, error: { code: 'X', message: `refused ${authorization}` }, state: {} }
          ),
        }));
        const client = new PluginClient({ name: 'agentic-tools', url: plugin.url, tokenEnvVar: TOKEN_VAR, timeout: 5000 }, mockLogger);

        const error = await callHook(client, hook).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(PluginClientError);
        expect((error as Error).message).toBe('Plugin returned a response that contains the credential');
        expectNoCredential('error', errorText(error), token);
        expectNoCredential('logs', loggedText(), token);
        expect(plugin.received.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
      });
    });

    test('an ordinary answer through a real connection is returned with every key, value and key order as sent', async () => {
      const sent = JSON.stringify({ ...describeResponse, extra: { name: 1, type: 2, a: 3, b: 4 } });
      plugin = await startSyntheticPlugin(() => ({ status: 200, contentType: 'application/json', body: sent }));
      const client = new PluginClient({ name: 'agentic-tools', url: plugin.url, tokenEnvVar: TOKEN_VAR, timeout: 5000 }, mockLogger);

      const result = await client.describe();

      expect(JSON.stringify(result)).toBe(sent);
      expect(plugin.received.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
    });
  });

  // =================================================================================================
  // R-001 (the second review of GitHub #619): a credentialed request does not follow a redirect.
  //
  // `fetch` follows redirects by default and, for a redirect to the same origin, forwards the Authorization
  // header to the new path (a cross-origin redirect drops it). The plugin itself never redirects, so a redirect
  // is a misconfigured proxy or ingress, or something answering in the plugin's place: the credential must not
  // follow it anywhere. A request with `redirect: 'error'` rejects, and the transport-failure path (route 4)
  // reports that with fixed text and nothing from the cause, the URL or the Location header. A request with no
  // `tokenEnvVar` is unchanged. The servers here are real, on 127.0.0.1, so what the platform really does with
  // the redirect is what is asserted.
  // =================================================================================================
  describe('a redirect from the plugin (R-001)', () => {
    const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

    /** A distinctive path segment, so a Location value in an error or a log line is detectable. */
    const REDIRECT_MARKER = 'Rd4Tq8Nw';
    const REDIRECT_PATH = `/elsewhere-${REDIRECT_MARKER}`;

    /** An answer that both hooks accept: a describe response and an invoke response in one object. */
    const ANSWER = JSON.stringify({ ...describeResponse, ...invokeResponse });

    interface RecordedRequest {
      method: string | undefined;
      path: string | undefined;
      authorization: string | undefined;
    }

    interface RecordingServer {
      url: string;
      port: number;
      received: RecordedRequest[];
      close: () => Promise<void>;
    }

    const servers: RecordingServer[] = [];

    /** A local HTTP server on 127.0.0.1:0 that records every request and answers it with `handle`. */
    async function startRecordingServer(handle: (request: RecordedRequest, response: ServerResponse) => void): Promise<RecordingServer> {
      const received: RecordedRequest[] = [];
      const server = createServer((request, response) => {
        request.resume();
        request.on('end', () => {
          const seen: RecordedRequest = { method: request.method, path: request.url, authorization: request.headers.authorization };
          received.push(seen);
          handle(seen, response);
        });
      });
      await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
      const { port } = server.address() as AddressInfo;
      const started: RecordingServer = {
        url: `http://127.0.0.1:${port}`,
        port,
        received,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      };
      servers.push(started);
      return started;
    }

    function answerOk(response: ServerResponse): void {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(ANSWER);
    }

    /** POST /execute is redirected to `location`; any other path answers 200. */
    function redirecting(status: number, location: string): (request: RecordedRequest, response: ServerResponse) => void {
      return (request, response) => {
        if (request.path === '/execute') {
          response.writeHead(status, { Location: location });
          response.end();
          return;
        }
        answerOk(response);
      };
    }

    function clientFor(plugin: RecordingServer, credential: boolean): PluginClient {
      return new PluginClient(
        { name: 'agentic-tools', url: plugin.url, timeout: 5000, ...(credential && { tokenEnvVar: TOKEN_VAR }) },
        mockLogger
      );
    }

    /** The fixed transport failure, with nothing of the redirect: not in the error, its cause chain or any log line. */
    function expectRedirectRefused(error: unknown, hook: Hook, notInText: string[]): void {
      expect(error).toBeInstanceOf(PluginClientError);
      expect((error as PluginClientError).message).toBe(CREDENTIALED_MESSAGES.transportFailure('TypeError', TRANSPORT_UNKNOWN));
      expect((error as PluginClientError).cause).toBeUndefined();
      expect((error as PluginClientError).status).toBeUndefined();
      expectNoCredential('error', errorText(error), token);
      expectNoCredential('logs', loggedText(), token);
      const text = `${errorText(error)}\n${loggedText()}`;
      expect({ leaked: notInText.filter((fragment) => text.includes(fragment)) }).toEqual({ leaked: [] });
      expect(mockLogger.warn).toHaveBeenCalledTimes(1);
      expect(mockLogger.warn).toHaveBeenCalledWith('Plugin request failed at the transport level', {
        plugin: 'agentic-tools',
        hook,
        tool: hook === 'invoke' ? 'vector_query' : undefined,
        errorName: 'TypeError',
        causeCode: TRANSPORT_UNKNOWN,
      });
    }

    beforeEach(() => {
      vi.unstubAllGlobals(); // the real fetch
    });

    afterEach(async () => {
      await Promise.all(servers.splice(0).map((server) => server.close()));
    });

    describe.each(HOOKS)('%s', (hook) => {
      test.each(REDIRECT_STATUSES)('a %i to another path on the same origin is not followed: the fixed transport error, and the second path is never requested', async (status) => {
        const plugin = await startRecordingServer(redirecting(status, REDIRECT_PATH));

        const error = await callHook(clientFor(plugin, true), hook).catch((e: unknown) => e);

        expectRedirectRefused(error, hook, [REDIRECT_MARKER, 'elsewhere', 'unexpected redirect']);
        // One request, the one that carried the credential to the plugin's own endpoint, and nothing after it.
        expect(plugin.received.map((request) => `${request.method} ${request.path}`)).toEqual(['POST /execute']);
        expect(plugin.received[0].authorization === `Bearer ${token}`).toBe(true);
      });

      test.each(REDIRECT_STATUSES)('a %i to another origin is not followed: the fixed transport error, and the other server receives no request', async (status) => {
        const elsewhere = await startRecordingServer((_request, response) => answerOk(response));
        const plugin = await startRecordingServer(redirecting(status, `${elsewhere.url}${REDIRECT_PATH}`));

        const error = await callHook(clientFor(plugin, true), hook).catch((e: unknown) => e);

        expectRedirectRefused(error, hook, [REDIRECT_MARKER, 'elsewhere', 'unexpected redirect', `:${elsewhere.port}`]);
        expect(plugin.received.map((request) => `${request.method} ${request.path}`)).toEqual(['POST /execute']);
        expect(elsewhere.received).toEqual([]);
      });

      test.each(REDIRECT_STATUSES)('negative control: with no tokenEnvVar a %i is followed as it always was, and nothing carries a credential', async (status) => {
        const plugin = await startRecordingServer(redirecting(status, REDIRECT_PATH));

        const result = await callHook(clientFor(plugin, false), hook);

        expect(result).toEqual(JSON.parse(ANSWER));
        expect(plugin.received.map((request) => request.path)).toEqual(['/execute', REDIRECT_PATH]);
        // 307 and 308 repeat the POST, the others turn it into a GET: the client does not decide which.
        expect(plugin.received.every((request) => request.authorization === undefined)).toBe(true);
        expect(mockLogger.warn).not.toHaveBeenCalled();
      });

      test('negative control: with no tokenEnvVar a redirect to another origin is followed as it always was', async () => {
        const elsewhere = await startRecordingServer((_request, response) => answerOk(response));
        const plugin = await startRecordingServer(redirecting(307, `${elsewhere.url}${REDIRECT_PATH}`));

        const result = await callHook(clientFor(plugin, false), hook);

        expect(result).toEqual(JSON.parse(ANSWER));
        expect(elsewhere.received.map((request) => request.path)).toEqual([REDIRECT_PATH]);
        expect(elsewhere.received[0].authorization).toBeUndefined();
      });

      test('positive control: an ordinary 200 with a token is returned as sent and carried the header', async () => {
        const plugin = await startRecordingServer((_request, response) => answerOk(response));

        const result = await callHook(clientFor(plugin, true), hook);

        expect(result).toEqual(JSON.parse(ANSWER));
        expect(plugin.received.map((request) => `${request.method} ${request.path}`)).toEqual(['POST /execute']);
        expect(plugin.received[0].authorization === `Bearer ${token}`).toBe(true);
        expect(mockLogger.warn).not.toHaveBeenCalled();
      });
    });
  });

  // The option itself, through the stubbed fetch: the credentialed request asks for 'error' (so the platform's
  // answer to a redirect is a rejection, not a 3xx answer that the non-2xx path would report instead), and the
  // request with no tokenEnvVar is sent with exactly the options it always had.
  describe('the redirect option of the request (R-001)', () => {
    test.each(HOOKS)("%s: a credentialed request is sent with redirect: 'error'", async (hook) => {
      fetchMock.mockResolvedValue(jsonResponse(hook === 'describe' ? describeResponse : invokeResponse));

      await callHook(new PluginClient(credentialed, mockLogger), hook);

      expect(fetchMock.mock.calls[0][1].redirect).toBe('error');
    });

    test.each(HOOKS)('%s: a request with no tokenEnvVar is sent with no redirect option at all', async (hook) => {
      fetchMock.mockResolvedValue(jsonResponse(hook === 'describe' ? describeResponse : invokeResponse));

      await callHook(new PluginClient(config, mockLogger), hook);

      expect(Object.keys(fetchMock.mock.calls[0][1]).sort()).toEqual(['body', 'headers', 'method', 'signal']);
    });
  });

  // =================================================================================================
  // A-010 (the fourth audit of GitHub #619): a fetch that rejects must release its connection.
  //
  // With `redirect: 'error'` undici rejects a credentialed request that meets a 3xx at once. On Node 24 (the
  // runtime the client ships on) it leaves that connection open with the 3xx body unread when the body is large or
  // never ends, so every such call held one socket and its buffers until the peer closed. Aborting the request's
  // own controller in the catch of the fetch releases it (verified standalone on Node 24.23.0, 24.24.0 and 26.14.0:
  // no open socket, no request to the Location). Node 26, the host's runtime, releases the socket either way, so
  // the leak itself cannot be seen here: the first two describes pin the mechanism (the signal the fetch was given
  // is aborted once the fetch has rejected, and only then), the last one counts sockets on a real server as a
  // regression guard.
  // =================================================================================================
  describe('a rejected fetch releases its connection (A-010)', () => {
    interface Seen {
      signal: AbortSignal | undefined;
      /** Whether the signal was already aborted at the moment the stubbed fetch settled. */
      abortedWhenSettled: boolean | undefined;
    }

    /** A fetch that rejects the way undici does for `redirect: 'error'`, and records the signal it was given. */
    function rejectLikeARedirect(): Seen {
      const seen: Seen = { signal: undefined, abortedWhenSettled: undefined };
      fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
        seen.signal = init.signal ?? undefined;
        seen.abortedWhenSettled = init.signal?.aborted;
        throw new TypeError('fetch failed', { cause: new Error('unexpected redirect') });
      });
      return seen;
    }

    describe.each(HOOKS)('%s', (hook) => {
      test('a credentialed request: the signal is aborted once the fetch has rejected (not before), and the error and the log line are the fixed ones', async () => {
        const seen = rejectLikeARedirect();

        const error = await callHook(new PluginClient(credentialed, mockLogger), hook).catch((e: unknown) => e);

        expect(seen.signal).toBeDefined();
        expect(seen.abortedWhenSettled).toBe(false);
        expect(seen.signal?.aborted).toBe(true);
        expect(error).toBeInstanceOf(PluginClientError);
        expect((error as PluginClientError).message).toBe(CREDENTIALED_MESSAGES.transportFailure('TypeError', TRANSPORT_UNKNOWN));
        expect((error as PluginClientError).cause).toBeUndefined();
        expect((error as PluginClientError).status).toBeUndefined();
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith('Plugin request failed at the transport level', {
          plugin: 'agentic-tools',
          hook,
          tool: hook === 'invoke' ? 'vector_query' : undefined,
          errorName: 'TypeError',
          causeCode: TRANSPORT_UNKNOWN,
        });
        expect(errorText(error)).not.toContain('unexpected redirect');
        expectNoCredential('error', errorText(error), token);
        expectNoCredential('logs', loggedText(), token);
      });

      test('a credentialed request: the signal is aborted even when the logger throws while the failure is written', async () => {
        const seen = rejectLikeARedirect();
        vi.mocked(mockLogger.warn).mockImplementationOnce(() => {
          throw new Error('logger down');
        });

        const error = await callHook(new PluginClient(credentialed, mockLogger), hook).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(PluginClientError);
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(seen.signal?.aborted).toBe(true);
        expect(errorText(error)).not.toContain('logger down');
      });

      test('a request with no tokenEnvVar: the signal is aborted too, and its error, cause and log line are what they always were', async () => {
        const seen = rejectLikeARedirect();

        const error = await callHook(new PluginClient(config, mockLogger), hook).catch((e: unknown) => e);

        expect(seen.abortedWhenSettled).toBe(false);
        expect(seen.signal?.aborted).toBe(true);
        expect(error).toBeInstanceOf(PluginClientError);
        expect((error as PluginClientError).message).toBe('Failed to communicate with plugin: fetch failed (unexpected redirect)');
        expect((error as PluginClientError).cause).toBeInstanceOf(TypeError);
        expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        expect(mockLogger.warn).toHaveBeenCalledWith('Plugin request failed at the transport level', {
          plugin: 'agentic-tools',
          hook,
          tool: hook === 'invoke' ? 'vector_query' : undefined,
          error: 'fetch failed',
          causeMessage: 'unexpected redirect',
        });
      });

      test('a real timeout still reports the fixed timeout text and writes no transport log line', async () => {
        const seen: Seen = { signal: undefined, abortedWhenSettled: undefined };
        fetchMock.mockImplementation(
          (_url: string, init: RequestInit) =>
            new Promise((_resolve, reject) => {
              seen.signal = init.signal ?? undefined;
              // What fetch does: reject with the signal's reason once the timer aborts it.
              init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
            })
        );

        const error = await callHook(new PluginClient({ ...credentialed, timeout: 20 }, mockLogger), hook).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(PluginClientError);
        expect((error as PluginClientError).message).toBe(CREDENTIALED_MESSAGES.timeout(20));
        expect((error as PluginClientError).cause).toBeUndefined();
        expect(seen.signal?.aborted).toBe(true);
        expect(mockLogger.warn).not.toHaveBeenCalled();
      });

      test('an answer that arrives is read with a signal that is not aborted, and the call resolves with it', async () => {
        const answer = hook === 'describe' ? describeResponse : invokeResponse;
        let signal: AbortSignal | undefined;
        let abortedWhenRead: boolean | undefined;
        fetchMock.mockImplementation(async (_url: string, init: RequestInit) => {
          signal = init.signal ?? undefined;
          return {
            ok: true,
            status: 200,
            json: async () => {
              abortedWhenRead = signal?.aborted;
              return answer;
            },
            text: async () => JSON.stringify(answer),
          } as unknown as Response;
        });

        const result = await callHook(new PluginClient(credentialed, mockLogger), hook);

        expect(result).toEqual(answer);
        expect(abortedWhenRead).toBe(false);
        expect(signal?.aborted).toBe(false);
        expect(mockLogger.warn).not.toHaveBeenCalled();
      });
    });
  });

  // A regression guard, not the RED test: on Node 26 (the host) this passes with or without the abort, because
  // undici there closes the connection of a rejected redirect by itself. On Node 24 without the abort it fails:
  // each call leaves its connection open and its never-ending 3xx body streaming on the server side.
  //
  // What it counts (fifth audit round, part 17, O-001): on the server of THIS test only, the connections that carried a request and have not closed ("carrying"), and the
  // answers whose 3xx body is still being written ("streaming"). A leaked connection is one that carried the POST /execute and is still open. On Node 24 the client
  // opens one more connection at the moment of the abort() and not without it (seen on 24.23.0 and on 24.22.3); it is idle, carries no request and no body, so it is
  // not the leak this guard is about, and it is closed about 3 s after it opened: counting it made the guard race its own 3 s deadline, so the guard does not
  // count it. Each test has its own server, its own counters and its own sockets,
  // and afterEach destroys the sockets and waits for their close, so a close handler of an earlier test cannot move the counters of the next one: it showed -4, and
  // it could hide a leak (-5 left over plus 5 leaked reads 0).
  describe('a credentialed redirect whose body never ends leaves no connection open (A-010, regression guard)', () => {
    const CALLS = 5;

    interface Rig {
      server: Server;
      port: number;
      sockets: Set<Socket>;
      /** One promise per connection, settled when that socket's `close` has been emitted. */
      closed: Array<Promise<void>>;
      timers: Set<NodeJS.Timeout>;
      carrying: number;
      streaming: number;
      requests: string[];
    }

    const startRig = async (): Promise<Rig> => {
      const carried = new Set<Socket>();
      const rig: Rig = { server: createServer(), port: 0, sockets: new Set(), closed: [], timers: new Set(), carrying: 0, streaming: 0, requests: [] };
      rig.server.on('request', (request, response) => {
        if (!carried.has(request.socket)) {
          carried.add(request.socket);
          rig.carrying += 1;
        }
        request.resume();
        request.on('end', () => {
          rig.requests.push(`${request.method} ${request.url}`);
          rig.streaming += 1;
          response.on('error', () => undefined);
          response.writeHead(307, { Location: '/elsewhere' });
          const timer = setInterval(() => response.write('y'.repeat(1024)), 20);
          rig.timers.add(timer);
          response.on('close', () => {
            clearInterval(timer);
            rig.timers.delete(timer);
            rig.streaming -= 1;
          });
        });
      });
      rig.server.on('connection', (socket) => {
        rig.sockets.add(socket);
        rig.closed.push(new Promise<void>((done) => socket.once('close', () => done())));
        socket.once('close', () => {
          rig.sockets.delete(socket);
          if (carried.delete(socket)) {
            rig.carrying -= 1;
          }
        });
      });
      await new Promise<void>((done) => rig.server.listen(0, '127.0.0.1', done));
      rig.port = (rig.server.address() as AddressInfo).port;
      return rig;
    };

    let current: Rig | undefined;

    beforeEach(async () => {
      vi.unstubAllGlobals(); // the real fetch
      current = await startRig();
    });

    afterEach(async () => {
      const finished = current;
      current = undefined;
      if (finished === undefined) {
        return;
      }
      finished.timers.forEach((timer) => clearInterval(timer));
      finished.sockets.forEach((socket) => socket.destroy());
      await Promise.all(finished.closed);
      await new Promise<void>((done) => finished.server.close(() => done()));
    });

    test.each(HOOKS)('%s: every call fails with the fixed error, and the server holds no connection that carried a request and no streaming answer afterwards', async (hook) => {
      const rig = current as Rig;
      const client = new PluginClient({ name: 'agentic-tools', url: `http://127.0.0.1:${rig.port}`, timeout: 5000, tokenEnvVar: TOKEN_VAR }, mockLogger);

      const errors = await Promise.all(Array.from({ length: CALLS }, () => callHook(client, hook).catch((e: unknown) => e)));

      for (const error of errors) {
        expect(error).toBeInstanceOf(PluginClientError);
        expect((error as PluginClientError).message).toBe(CREDENTIALED_MESSAGES.transportFailure('TypeError', TRANSPORT_UNKNOWN));
      }
      // Give the platform time to close what it is going to close, then count what the server still holds. A connection that carried a request is closed within
      // milliseconds of the refusal when the client has released it; one that is leaked stays open for as long as its 3xx answer streams, so 3 s is far more than needed.
      const deadline = Date.now() + 3000;
      while ((rig.carrying > 0 || rig.streaming > 0) && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 25));
      }
      expect({ carrying: rig.carrying, streaming: rig.streaming }).toEqual({ carrying: 0, streaming: 0 });
      // Each call reached the plugin's own endpoint once; the Location was never requested.
      expect(rig.requests).toEqual(Array.from({ length: CALLS }, () => 'POST /execute'));
    }, 15_000);
  });
});
