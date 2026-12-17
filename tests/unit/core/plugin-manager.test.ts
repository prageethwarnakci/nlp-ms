/**
 * Unit Tests: Plugin Manager
 *
 * Tests state management and configuration parsing.
 * Background retry timing is tested via integration tests.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { PluginManager } from '../../../src/core/plugin-manager.js';
import { Logger, ConsoleLogger } from '../../../src/core/error-handling.js';
import { PluginClient, PluginClientError } from '../../../src/core/plugin-client.js';
import { BaseVectorService } from '../../../src/core/base-vector-service.js';
import { initializePluginRegistry, resetPluginRegistry } from '../../../src/core/plugin-registry.js';
import type { PluginConfig } from '../../../src/core/plugin-types.js';
import { createEmbeddingStub } from './_helpers/vector-plugin-stub';
import {
  expectNoCredential,
  longestVisibleAsciiRun,
  newPunctuatedToken,
  newToken,
  startSyntheticPlugin,
  type SyntheticPlugin,
} from './_helpers/plugin-credential';

// Mock logger
const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
};

describe('PluginManager', () => {
  let pluginManager: PluginManager;

  beforeEach(() => {
    vi.clearAllMocks();
    pluginManager = new PluginManager(mockLogger);
  });

  describe('Initial State', () => {
    test('should start with no discovered plugins', () => {
      expect(pluginManager.getDiscoveredPluginNames()).toHaveLength(0);
      expect(pluginManager.getPendingPlugins()).toHaveLength(0);
      expect(pluginManager.isBackgroundDiscoveryActive()).toBe(false);
    });

    test('should return empty stats initially', () => {
      const stats = pluginManager.getStats();

      expect(stats).toEqual({
        pluginCount: 0,
        toolCount: 0,
        plugins: [],
        pendingDiscovery: [],
        backgroundDiscoveryActive: false,
      });
    });
  });

  describe('discoverPlugins with empty config', () => {
    test('should return quickly when no plugins configured', async () => {
      await pluginManager.discoverPlugins([]);

      expect(mockLogger.debug).toHaveBeenCalledWith('No plugins configured for discovery');
      expect(pluginManager.getPendingPlugins()).toHaveLength(0);
    });
  });

  describe('parsePluginConfig', () => {
    test('should parse plugin config from NLP_MS_PLUGINS_CONFIG when file is absent', () => {
      const originalConfig = process.env.NLP_MS_PLUGINS_CONFIG;
      process.env.NLP_MS_PLUGINS_CONFIG = JSON.stringify([
        {
          name: 'agentic-tools',
          url: 'http://localhost:8080',
          required: true,
        },
      ]);

      try {
        const configs = PluginManager.parsePluginConfig();

        expect(configs).toEqual([
          {
            name: 'agentic-tools',
            url: 'http://localhost:8080',
            timeout: undefined,
            required: true,
          },
        ]);
      } finally {
        if (originalConfig === undefined) {
          delete process.env.NLP_MS_PLUGINS_CONFIG;
        } else {
          process.env.NLP_MS_PLUGINS_CONFIG = originalConfig;
        }
      }
    });

    test('should return empty config when file and env are both absent', () => {
      const originalConfig = process.env.NLP_MS_PLUGINS_CONFIG;
      delete process.env.NLP_MS_PLUGINS_CONFIG;

      try {
        expect(PluginManager.parsePluginConfig()).toEqual([]);
      } finally {
        if (originalConfig === undefined) {
          delete process.env.NLP_MS_PLUGINS_CONFIG;
        } else {
          process.env.NLP_MS_PLUGINS_CONFIG = originalConfig;
        }
      }
    });
  });

  describe('Background Discovery Control', () => {
    test('should not start if no pending plugins', () => {
      pluginManager.startBackgroundDiscovery();

      expect(pluginManager.isBackgroundDiscoveryActive()).toBe(false);
      expect(mockLogger.debug).toHaveBeenCalledWith(
        'No pending plugins for background discovery'
      );
    });

    test('should allow setting callback', () => {
      const callback = vi.fn();

      // Should not throw
      pluginManager.setOnPluginDiscovered(callback);
    });

    test('should stop cleanly even when not started', () => {
      // Should not throw
      pluginManager.stopBackgroundDiscovery();

      expect(pluginManager.isBackgroundDiscoveryActive()).toBe(false);
    });
  });

  describe('Tool Routing', () => {
    test('should return false for unknown tools', () => {
      expect(pluginManager.isPluginTool('unknown_tool')).toBe(false);
    });

    test('should return undefined for unknown tool plugin', () => {
      expect(pluginManager.getToolPlugin('unknown_tool')).toBeUndefined();
    });

    test('should return empty array for unknown plugin tools', () => {
      expect(pluginManager.getPluginTools('unknown_plugin')).toHaveLength(0);
    });
  });

  // Review CR-001 on PR #380 (#371): PluginClient's error message names the fetch error's cause, and
  // discovery logs that message (debug, on each failed attempt). A credential in the cause must not
  // reach any log record.
  describe('discovery logs of a transport failure', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    test('carry the cause of a failed attempt with any credential in it redacted', async () => {
      const cause = Object.assign(new Error('proxy http://user:hunter2@proxy.test refused'), { code: 'ECONNREFUSED' });
      vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed', { cause })));
      vi.useFakeTimers();

      const discovery = pluginManager.discoverPlugins([
        { name: 'agentic-tools', url: 'http://plugin.test:8080', required: false },
      ]);
      await vi.runAllTimersAsync();
      await discovery;

      expect(mockLogger.debug).toHaveBeenCalledWith('Plugin discovery attempt failed, retrying', {
        plugin: 'agentic-tools',
        attempt: 1,
        error: 'Failed to communicate with plugin: fetch failed (ECONNREFUSED: proxy http://***@proxy.test refused)',
      });
      const everyRecord = JSON.stringify(
        (['debug', 'info', 'warn', 'error'] as const).map((level) => vi.mocked(mockLogger[level]).mock.calls)
      );
      expect(everyRecord).not.toContain('hunter2');
    });
  });

  describe('invokeToolOnPlugin error handling', () => {
    test('should return error for unknown plugin', async () => {
      const result = await pluginManager.invokeToolOnPlugin('unknown_plugin', 'some_tool', {});

      expect(result.success).toBe(false);
      expect(result.error?.code).toBe('PLUGIN_NOT_AVAILABLE');
      expect(result.error?.message).toContain('unknown_plugin');
    });
  });
});

// =================================================================================================
// GitHub #619 (OpenSpec change authenticate-plugin-execute-calls, design D5): `tokenEnvVar` in the plugin
// configuration, and a refused discovery that is readable in the caller's log.
//
// Every token is made at run time and asserted about through expectNoCredential, which prints a label and
// never the value.
// =================================================================================================

const TOKEN_VAR = 'PLUGIN_AUTH_AGENTIC_TOOLS';
const PLUGIN_URL = 'http://plugin.test:8080';

const credentialedConfig: PluginConfig = { name: 'agentic-tools', url: PLUGIN_URL, required: false, tokenEnvVar: TOKEN_VAR };

/** Every argument of every call to the mocked logger, at every level. */
function loggedText(): string {
  return JSON.stringify(
    (['debug', 'info', 'warn', 'error'] as const).map((level) => vi.mocked(mockLogger[level]).mock.calls)
  );
}

function responseWith(status: number, body: string): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    body: { cancel: async () => undefined },
    json: async () => JSON.parse(body),
    text: async () => body,
  } as unknown as Response;
}

describe('PluginManager.parsePluginConfig and tokenEnvVar (#619)', () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.NLP_MS_PLUGINS_CONFIG;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.NLP_MS_PLUGINS_CONFIG;
    else process.env.NLP_MS_PLUGINS_CONFIG = saved;
  });

  function parse(entry: Record<string, unknown>): PluginConfig[] {
    process.env.NLP_MS_PLUGINS_CONFIG = JSON.stringify([entry]);
    return PluginManager.parsePluginConfig();
  }

  test('keeps tokenEnvVar, the name of an environment variable, on the entry', () => {
    const [entry] = parse({ name: 'agentic-tools', url: 'http://localhost:8080', required: true, tokenEnvVar: TOKEN_VAR });

    expect(entry).toMatchObject({ name: 'agentic-tools', url: 'http://localhost:8080', required: true, tokenEnvVar: TOKEN_VAR });
  });

  test('an entry without tokenEnvVar has none, as before', () => {
    const [entry] = parse({ name: 'agentic-tools', url: 'http://localhost:8080' });

    expect('tokenEnvVar' in entry).toBe(false);
  });

  test.each([
    ['a number', 42],
    ['a boolean', true],
    ['null', null],
    ['an object', { name: 'X' }],
    ['an array', ['X']],
    ['an empty string', ''],
  ])('throws a controlled error for tokenEnvVar given as %s, so it never becomes "no authentication" by being dropped', (_label, value) => {
    expect(() => parse({ name: 'agentic-tools', url: 'http://localhost:8080', tokenEnvVar: value })).toThrow(
      /Plugin at index 0 \(agentic-tools\).*'tokenEnvVar'/
    );
  });

  test('does not copy the rejected value into the error', () => {
    const marker = 'Zq7Kx9Wv3Pm2';
    let message = '';
    try {
      parse({ name: 'agentic-tools', url: 'http://localhost:8080', tokenEnvVar: { value: marker } });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('tokenEnvVar');
    expect(message.includes(marker)).toBe(false);
  });
});

describe('a refused discovery is readable in the caller log (#619, design D5)', () => {
  let pluginManager: PluginManager;
  let fetchMock: ReturnType<typeof vi.fn>;
  let token: string;
  let saved: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    pluginManager = new PluginManager(mockLogger);
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers();
    saved = process.env[TOKEN_VAR];
    token = newToken();
    process.env[TOKEN_VAR] = token;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    if (saved === undefined) delete process.env[TOKEN_VAR];
    else process.env[TOKEN_VAR] = saved;
  });

  async function discover(config: PluginConfig = credentialedConfig): Promise<void> {
    const discovery = pluginManager.discoverPlugins([config]);
    await vi.runAllTimersAsync();
    await discovery;
  }

  /** The warn lines that say why a discovery was refused: they carry a status or the name of the variable. */
  function refusalWarnings(): Array<{ message: string; data: Record<string, unknown> }> {
    return vi
      .mocked(mockLogger.warn)
      .mock.calls.filter(([, data]) => !!data && typeof data === 'object' && ('status' in data || 'tokenEnvVar' in data))
      .map(([message, data]) => ({ message, data: data as Record<string, unknown> }));
  }

  test.each([401, 403])('a %i is a warn line with the plugin name and the status, once per failed attempt, and no token', async (status) => {
    fetchMock.mockResolvedValue(responseWith(status, `refused ${token}`));

    await discover();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const warnings = refusalWarnings();
    expect(warnings).toHaveLength(2);
    for (const warning of warnings) {
      // Exactly the plugin and the structured status, so the one line holds `agentic-tools` and the status.
      expect(warning.data).toEqual({ plugin: 'agentic-tools', status });
      expect(longestVisibleAsciiRun(warning.message)).toBeLessThan(32);
    }
    expectNoCredential('logs', loggedText(), token);
  });

  test('a refusal of a request that carries no tokenEnvVar is readable too: the client has no credential and the plugin wants one', async () => {
    fetchMock.mockResolvedValue(responseWith(401, '{"error":"Unauthorized"}'));

    await discover({ name: 'agentic-tools', url: PLUGIN_URL, required: false });

    expect(refusalWarnings().map((warning) => warning.data)).toEqual([
      { plugin: 'agentic-tools', status: 401 },
      { plugin: 'agentic-tools', status: 401 },
    ]);
  });

  test('the status is read from the error\'s structured field, never parsed from its message', async () => {
    const describeSpy = vi.spyOn(PluginClient.prototype, 'describe');
    // The message says 401, the field says 500: not a refusal.
    describeSpy.mockRejectedValue(new PluginClientError('Plugin returned HTTP 401: Unauthorized', 'agentic-tools', PLUGIN_URL, undefined, 500));

    await discover();

    expect(refusalWarnings()).toEqual([]);

    // The message says 418 and 401, the field says 403: a refusal with status 403.
    describeSpy.mockRejectedValue(new PluginClientError('Plugin returned HTTP 418: not 401', 'agentic-tools', PLUGIN_URL, undefined, 403));
    vi.mocked(mockLogger.warn).mockClear();

    await discover();

    expect(refusalWarnings().map((warning) => warning.data)).toEqual([
      { plugin: 'agentic-tools', status: 403 },
      { plugin: 'agentic-tools', status: 403 },
    ]);
  });

  test('an unset variable is a warn line with the plugin name and the name of the variable, and nothing is sent', async () => {
    delete process.env[TOKEN_VAR];

    await discover();

    expect(fetchMock).not.toHaveBeenCalled();
    const warnings = refusalWarnings();
    expect(warnings).toHaveLength(2);
    for (const warning of warnings) {
      expect(warning.data).toEqual({ plugin: 'agentic-tools', tokenEnvVar: TOKEN_VAR });
      expect(longestVisibleAsciiRun(warning.message)).toBeLessThan(32);
    }
  });

  test('an empty variable is the same warn line', async () => {
    process.env[TOKEN_VAR] = '';

    await discover();

    expect(refusalWarnings().map((warning) => warning.data)).toEqual([
      { plugin: 'agentic-tools', tokenEnvVar: TOKEN_VAR },
      { plugin: 'agentic-tools', tokenEnvVar: TOKEN_VAR },
    ]);
  });

  // The spec scenario "The variable is empty or invalid": a value that is too short or holds a character a token cannot hold
  // is refused by the client before any request (`problem: 'invalid'`), and the operator reads the same warn line as for an
  // unset variable: the plugin and the variable's name, and nothing of the value. The marker is distinctive, so a copy of any
  // part of the value into the line is found by a plain substring test that never prints it.
  const INVALID_MARKER = 'Qm4Zr8Tn2Wx6';
  test.each([
    ['too short (31 characters)', `${INVALID_MARKER}${'a'.repeat(19)}`],
    ['an inner space', `${INVALID_MARKER}${'a'.repeat(20)} ${'b'.repeat(20)}`],
    ['an inner newline', `${INVALID_MARKER}${'a'.repeat(20)}\n${'b'.repeat(20)}`],
    ['a non-ASCII character', `${INVALID_MARKER}${'a'.repeat(20)}é${'b'.repeat(20)}`],
  ])('an invalid variable (%s) is the same warn line with the plugin name and the name of the variable, and nothing is sent', async (_label, value) => {
    process.env[TOKEN_VAR] = value;

    await discover();

    expect(fetchMock).not.toHaveBeenCalled();
    const warnings = refusalWarnings();
    expect(warnings).toHaveLength(2);
    for (const warning of warnings) {
      // Exactly the plugin and the variable's name: no value, no part of it, no other field.
      expect(warning.data).toEqual({ plugin: 'agentic-tools', tokenEnvVar: TOKEN_VAR });
      expect(longestVisibleAsciiRun(warning.message)).toBeLessThan(32);
    }
    // Every logged line, every level: neither the marker nor the whole value is in any of them.
    const logged = loggedText();
    expect(logged.includes(INVALID_MARKER)).toBe(false);
    // The log text is JSON, so the value is searched in its escaped form too (a newline is `\n` there).
    expect(logged.includes(value) || logged.includes(JSON.stringify(value).slice(1, -1))).toBe(false);
  });

  test('a refused connection is still logged at debug, as before, with no refusal warning', async () => {
    const cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    fetchMock.mockRejectedValue(new TypeError('fetch failed', { cause }));

    await discover();

    expect(refusalWarnings()).toEqual([]);
    expect(mockLogger.debug).toHaveBeenCalledWith('Plugin discovery attempt failed, retrying', expect.objectContaining({ plugin: 'agentic-tools', attempt: 1 }));
    expect(mockLogger.debug).toHaveBeenCalledWith('Plugin discovery failed, will retry in background', expect.objectContaining({ plugin: 'agentic-tools', attempts: 2 }));
    expectNoCredential('logs', loggedText(), token);
  });

  test('a server error (500) is still logged at debug, not as a refusal', async () => {
    fetchMock.mockResolvedValue(responseWith(500, 'boom'));

    await discover();

    expect(refusalWarnings()).toEqual([]);
    expect(mockLogger.debug).toHaveBeenCalledWith('Plugin discovery failed, will retry in background', expect.anything());
  });

  test('a describe answer that holds the token is refused: nothing is stored, nothing of it is logged', async () => {
    const punctuated = newPunctuatedToken();
    process.env[TOKEN_VAR] = punctuated;
    fetchMock.mockResolvedValue(
      responseWith(
        200,
        JSON.stringify({
          name: 'agentic-tools',
          version: `v ${punctuated}`,
          tools: [{ name: `tool-${punctuated}`, type: 'agentic', description: 'd', inputSchema: { type: 'object', properties: { [punctuated]: {} } } }],
        })
      )
    );

    await discover();

    // The stored metadata and the routing table hold nothing of the answer.
    expect(pluginManager.getDiscoveredPluginNames()).toEqual([]);
    expect(pluginManager.getPluginTools('agentic-tools')).toEqual([]);
    expect(pluginManager.getStats().toolCount).toBe(0);
    expect(pluginManager.isPluginTool(`tool-${punctuated}`)).toBe(false);
    expect(pluginManager.getPendingPlugins()).toEqual(['agentic-tools']);
    expect(mockLogger.info).not.toHaveBeenCalledWith('Plugin discovered', expect.anything());
    expectNoCredential('logs', loggedText(), punctuated);
    // The client wrote one warning that names the plugin and nothing from the answer.
    expect(vi.mocked(mockLogger.warn).mock.calls.filter(([, data]) => JSON.stringify(data) === JSON.stringify({ plugin: 'agentic-tools' }))).toHaveLength(2);
  });

  test('a clean describe answer is stored and logged as before', async () => {
    fetchMock.mockResolvedValue(
      responseWith(200, JSON.stringify({ name: 'agentic-tools', version: '2.1.0', tools: [{ name: 'vector_query', type: 'agentic', description: 'd', inputSchema: {} }] }))
    );

    await discover();

    expect(pluginManager.getDiscoveredPluginNames()).toEqual(['agentic-tools']);
    expect(pluginManager.isPluginTool('vector_query')).toBe(true);
    expect(mockLogger.info).toHaveBeenCalledWith('Plugin discovered', expect.objectContaining({ name: 'agentic-tools', version: '2.1.0' }));
    expect(refusalWarnings()).toEqual([]);
    expect(fetchMock.mock.calls[0][1].headers.Authorization === `Bearer ${token}`).toBe(true);
  });
});

// A credentialed invoke whose answer repeats the Authorization header reaches the ingest and the vector tools
// through the registry and BaseVectorService.invokePlugin, which turn an unsuccessful envelope into a thrown
// Error whose message they log. The client refuses such an answer, so the envelope never exists.
describe('an invoke answer that repeats the credential never reaches BaseVectorService (#619)', () => {
  class HealthProbe extends BaseVectorService<Record<string, never>> {
    protected createSearchText(): string {
      return '';
    }
    protected extractId(): string {
      return '';
    }
    protected createPayload(): Record<string, unknown> {
      return {};
    }
    protected payloadToData(): Record<string, never> {
      return {};
    }
  }

  let plugin: SyntheticPlugin | undefined;
  let token: string;
  let saved: string | undefined;
  let captured: string[];

  beforeEach(() => {
    vi.clearAllMocks();
    saved = process.env[TOKEN_VAR];
    token = newToken();
    process.env[TOKEN_VAR] = token;
    captured = [];
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      vi.spyOn(ConsoleLogger.prototype, level).mockImplementation(((...args: unknown[]) => {
        captured.push(JSON.stringify(args, (_key, value) => (value instanceof Error ? `${value.name}: ${value.message}\n${value.stack}` : value)));
      }) as never);
    }
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetPluginRegistry();
    await plugin?.close();
    plugin = undefined;
    if (saved === undefined) delete process.env[TOKEN_VAR];
    else process.env[TOKEN_VAR] = saved;
  });

  async function startEchoingPlugin(): Promise<PluginManager> {
    plugin = await startSyntheticPlugin((authorization, hook) => ({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(
        hook === 'describe'
          ? { name: 'agentic-tools', version: '1.0.0', tools: [{ name: 'collection_stats', type: 'agentic', description: 'd', inputSchema: {} }] }
          : { sessionId: 's', success: false, error: { code: 'TOOL_FAILED', message: `collection unavailable, caller said ${authorization}` }, state: {} }
      ),
    }));
    const manager = new PluginManager(new ConsoleLogger('PluginManagerTest'));
    await manager.discoverPlugins([{ name: 'agentic-tools', url: plugin.url, required: true, tokenEnvVar: TOKEN_VAR, timeout: 5000 }]);
    initializePluginRegistry(manager);
    return manager;
  }

  test('invokeToolOnPlugin rejects with the fixed error, and the plugin did receive the credential', async () => {
    const manager = await startEchoingPlugin();

    const error = await manager.invokeToolOnPlugin('agentic-tools', 'collection_stats', {}).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(PluginClientError);
    expect((error as Error).message).toBe('Plugin returned a response that contains the credential');
    expectNoCredential('error', `${(error as Error).message}\n${(error as Error).stack}`, token);
    expect(plugin?.received.length).toBe(2);
    expect(plugin?.received.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
  });

  test('BaseVectorService.invokePlugin throws the fixed error, and the health check logs none of the token', async () => {
    await startEchoingPlugin();
    const probe = new HealthProbe('things', createEmbeddingStub().embeddingService);

    await expect(probe.healthCheck()).resolves.toBe(false);

    expect(captured.length).toBeGreaterThan(0);
    expectNoCredential('logs', captured.join('\n'), token);
    expect(plugin?.received.every((request) => request.authorization === `Bearer ${token}`)).toBe(true);
    expect(plugin?.received.map((request) => request.hook)).toEqual(['describe', 'invoke']);
  });
});
