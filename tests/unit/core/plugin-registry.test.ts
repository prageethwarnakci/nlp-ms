/**
 * Unit Tests: Plugin Registry
 *
 * CR-009 coverage gap: src/core/plugin-registry.ts had no unit test file.
 *
 * The registry is process-global module state (PRD #359), so the behaviour that
 * matters is the lifecycle: uninitialised -> initialised -> reset, and the
 * fail-fast throw when a tool is invoked before initializePluginRegistry() has
 * run at startup.
 */

import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  initializePluginRegistry,
  getPluginManager,
  isPluginInitialized,
  invokePluginTool,
  resetPluginRegistry,
} from '../../../src/core/plugin-registry';
import type { PluginManager } from '../../../src/core/plugin-manager';
import type { InvokeResponse } from '../../../src/core/plugin-types';

const successResponse: InvokeResponse = {
  sessionId: 'session-1',
  success: true,
  result: { items: [] },
  state: {},
};

function createMockPluginManager(
  invokeImpl: (
    plugin: string,
    tool: string,
    args: Record<string, unknown>
  ) => Promise<InvokeResponse> = async () => successResponse
) {
  const invokeToolOnPlugin = vi.fn(invokeImpl);
  return {
    manager: { invokeToolOnPlugin } as unknown as PluginManager,
    invokeToolOnPlugin,
  };
}

describe('plugin-registry', () => {
  beforeEach(() => {
    resetPluginRegistry();
    vi.clearAllMocks();
  });

  afterEach(() => {
    // Leave no global state behind for other test files in the same worker.
    resetPluginRegistry();
  });

  describe('Positive Cases', () => {
    test('should report not-initialized before initializePluginRegistry is called', () => {
      expect(isPluginInitialized()).toBe(false);
      expect(getPluginManager()).toBeNull();
    });

    test('should expose the manager after initialization', () => {
      const { manager } = createMockPluginManager();

      initializePluginRegistry(manager);

      expect(isPluginInitialized()).toBe(true);
      expect(getPluginManager()).toBe(manager);
    });

    test('should route invokePluginTool to the registered manager', async () => {
      const { manager, invokeToolOnPlugin } = createMockPluginManager();
      initializePluginRegistry(manager);

      const response = await invokePluginTool('agentic-tools', 'vector_search', {
        collection: 'capabilities',
        limit: 10,
      });

      expect(invokeToolOnPlugin).toHaveBeenCalledTimes(1);
      expect(invokeToolOnPlugin).toHaveBeenCalledWith('agentic-tools', 'vector_search', {
        collection: 'capabilities',
        limit: 10,
      });
      expect(response).toBe(successResponse);
    });

    test('should return the plugin error response without throwing', async () => {
      const errorResponse: InvokeResponse = {
        sessionId: 'session-2',
        success: false,
        error: { code: 'TOOL_FAILED', message: 'kubectl exited non-zero' },
        state: {},
      };
      const { manager } = createMockPluginManager(async () => errorResponse);
      initializePluginRegistry(manager);

      // A failed *tool* is a normal response, not an exception — only a missing
      // registry throws.
      await expect(
        invokePluginTool('agentic-tools', 'kubectl_get_resource_json', {})
      ).resolves.toBe(errorResponse);
    });

    test('should let a later initialize call replace the registered manager', () => {
      const first = createMockPluginManager();
      const second = createMockPluginManager();

      initializePluginRegistry(first.manager);
      initializePluginRegistry(second.manager);

      expect(getPluginManager()).toBe(second.manager);
    });

    test('resetPluginRegistry should return the registry to its uninitialized state', () => {
      const { manager } = createMockPluginManager();
      initializePluginRegistry(manager);

      resetPluginRegistry();

      expect(isPluginInitialized()).toBe(false);
      expect(getPluginManager()).toBeNull();
    });
  });

  describe('Negative Cases', () => {
    test('invokePluginTool should reject when the registry is not initialized', async () => {
      await expect(invokePluginTool('agentic-tools', 'vector_search', {})).rejects.toThrow(
        'Plugin registry not initialized. Call initializePluginRegistry() at startup.'
      );
    });

    test('invokePluginTool should reject again after the registry is reset', async () => {
      const { manager, invokeToolOnPlugin } = createMockPluginManager();
      initializePluginRegistry(manager);
      await invokePluginTool('agentic-tools', 'vector_search', {});

      resetPluginRegistry();

      await expect(invokePluginTool('agentic-tools', 'vector_search', {})).rejects.toThrow(
        'Plugin registry not initialized'
      );
      expect(invokeToolOnPlugin).toHaveBeenCalledTimes(1);
    });

    test('should propagate a rejection thrown by the underlying manager', async () => {
      const { manager } = createMockPluginManager(async () => {
        throw new Error('plugin unreachable');
      });
      initializePluginRegistry(manager);

      await expect(
        invokePluginTool('agentic-tools', 'vector_search', {})
      ).rejects.toThrow('plugin unreachable');
    });

    test('resetPluginRegistry should be safe to call when never initialized', () => {
      expect(() => resetPluginRegistry()).not.toThrow();
      expect(isPluginInitialized()).toBe(false);
    });
  });
});
