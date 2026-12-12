/**
 * Shared stubs for the vector-service unit tests (CR-009 groups 3.1-3.5).
 *
 * The vector services reach Qdrant exclusively through the plugin registry
 * (`invokePluginTool`) and generate embeddings through EmbeddingService. Both
 * are external boundaries: no unit test may require a running Qdrant, a
 * network call, or an embedding API key.
 *
 * These helpers fake exactly those two boundaries and nothing else — the
 * plugin registry itself, and all of the service logic under test, stay real.
 */

import { vi, type Mock } from 'vitest';
import {
  initializePluginRegistry,
  resetPluginRegistry,
} from '../../../../src/core/plugin-registry';
import type { PluginManager } from '../../../../src/core/plugin-manager';
import type { InvokeResponse } from '../../../../src/core/plugin-types';
import type { EmbeddingService } from '../../../../src/core/embedding-service';

/** A successful plugin envelope wrapping a ToolResult carrying `data`. */
export function pluginOk(data: unknown): InvokeResponse {
  return {
    sessionId: 's1',
    success: true,
    result: { success: true, data },
    state: {},
  };
}

/** A plugin-level (transport) failure envelope. */
export function pluginFail(message: string): InvokeResponse {
  return {
    sessionId: 's1',
    success: false,
    error: { code: 'PLUGIN_ERROR', message },
    state: {},
  };
}

/** A successful envelope carrying an arbitrary (possibly failed) tool result. */
export function toolResult(result: unknown): InvokeResponse {
  return { sessionId: 's1', success: true, result, state: {} };
}

/**
 * Register a stub PluginManager driven by the given handler.
 * Returns the spy so callers can assert on tool names and arguments.
 */
export function usePluginHandler(
  handler: (
    plugin: string,
    tool: string,
    args: Record<string, unknown>
  ) => InvokeResponse | Promise<InvokeResponse>
): Mock {
  const invokeToolOnPlugin = vi.fn(
    (plugin: string, tool: string, args: Record<string, unknown>) =>
      Promise.resolve(handler(plugin, tool, args))
  );
  initializePluginRegistry({
    invokeToolOnPlugin,
  } as unknown as PluginManager);
  return invokeToolOnPlugin;
}

/**
 * Register a stub PluginManager that answers each tool name from `map`.
 * An unmapped tool name throws, so an unexpected plugin call fails loudly
 * rather than silently returning undefined.
 */
export function useToolMap(map: Record<string, InvokeResponse>): Mock {
  return usePluginHandler((_plugin, tool) => {
    const response = map[tool];
    if (!response) throw new Error(`unexpected plugin tool call: ${tool}`);
    return response;
  });
}

/** Tear down the registry so no global state leaks between test files. */
export function clearPluginStub(): void {
  resetPluginRegistry();
}

export interface EmbeddingStubOptions {
  /** Whether isAvailable() reports the service as usable. Default true. */
  available?: boolean;
  /** What getDimensions() reports. Default 1536. */
  dimensions?: number;
  /** Vector returned by generateEmbedding; `null` simulates an empty result. */
  embedding?: number[] | null;
  /** When set, generateEmbedding rejects with this instead of resolving. */
  generateError?: Error;
  /** Override the getStatus() payload used by getSearchMode(). */
  status?: ReturnType<EmbeddingService['getStatus']>;
}

/**
 * A stand-in for EmbeddingService with no provider, no key and no network.
 * Returns the stub plus its generateEmbedding spy for search-text assertions.
 */
export function createEmbeddingStub(options: EmbeddingStubOptions = {}): {
  embeddingService: EmbeddingService;
  generateEmbedding: Mock;
} {
  const available = options.available ?? true;
  const generateEmbedding = vi.fn(async () => {
    if (options.generateError) throw options.generateError;
    return options.embedding === null
      ? (null as unknown as number[])
      : (options.embedding ?? [0.1, 0.2, 0.3]);
  });

  const stub = {
    isAvailable: () => available,
    getDimensions: () => options.dimensions ?? 1536,
    generateEmbedding,
    getStatus: () =>
      options.status ??
      (available
        ? { available: true, provider: 'openai', model: 'm', dimensions: 1536 }
        : { available: false, provider: null, reason: 'KEY not set' }),
  };

  return {
    embeddingService: stub as unknown as EmbeddingService,
    generateEmbedding,
  };
}
