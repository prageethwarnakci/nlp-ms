/**
 * Unit Tests: Plugin Manager
 *
 * Tests state management and configuration parsing.
 * Background retry timing is tested via integration tests.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { PluginManager } from '../../../src/core/plugin-manager.js';
import { Logger } from '../../../src/core/error-handling.js';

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
