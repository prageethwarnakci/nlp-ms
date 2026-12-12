/**
 * Unit Tests: No-Op AI Provider
 *
 * CR-009 coverage gap: src/core/providers/noop-provider.ts had no unit test file.
 *
 * The NoOp provider exists so the MCP server can start with no AI credentials
 * configured. Its contract is narrow but load-bearing: it must report itself as
 * uninitialised (so callers skip AI paths) and must REJECT — never silently
 * return an empty/garbled result — when an AI call is attempted anyway.
 */

import { describe, test, expect } from 'vitest';
import { NoOpAIProvider } from '../../../../src/core/providers/noop-provider';
import type {
  AIProvider,
  ToolLoopConfig,
} from '../../../../src/core/ai-provider.interface';
import { AI_SERVICE_ERROR_TEMPLATES } from '../../../../src/core/constants';

describe('NoOpAIProvider', () => {
  describe('Positive Cases', () => {
    test('should construct without any API key or configuration', () => {
      expect(() => new NoOpAIProvider()).not.toThrow();
    });

    test('should satisfy the AIProvider interface', () => {
      // Assignment is the assertion: a missing/renamed method fails typecheck,
      // and the runtime check guards against the methods being absent.
      const provider: AIProvider = new NoOpAIProvider();

      expect(typeof provider.isInitialized).toBe('function');
      expect(typeof provider.getDefaultModel).toBe('function');
      expect(typeof provider.getProviderType).toBe('function');
      expect(typeof provider.getModelName).toBe('function');
      expect(typeof provider.sendMessage).toBe('function');
      expect(typeof provider.toolLoop).toBe('function');
    });

    test('should always report itself as not initialized', () => {
      const provider = new NoOpAIProvider();

      expect(provider.isInitialized()).toBe(false);
    });

    test('should report the noop provider type and placeholder model', () => {
      const provider = new NoOpAIProvider();

      expect(provider.getProviderType()).toBe('noop');
      expect(provider.getDefaultModel()).toBe('none');
      expect(provider.getModelName()).toBe('none');
    });
  });

  describe('Negative Cases', () => {
    test('sendMessage should reject with the provider-not-available message', async () => {
      const provider = new NoOpAIProvider();

      await expect(provider.sendMessage('any prompt')).rejects.toThrow(
        AI_SERVICE_ERROR_TEMPLATES.PROVIDER_NOT_AVAILABLE
      );
    });

    test('sendMessage should reject regardless of operation/evaluation context', async () => {
      const provider = new NoOpAIProvider();

      await expect(
        provider.sendMessage('prompt', 'intent-resolution', {
          user_intent: 'create a load balancer',
          interaction_id: 'interaction1',
        })
      ).rejects.toThrow(AI_SERVICE_ERROR_TEMPLATES.PROVIDER_NOT_AVAILABLE);
    });

    // GitHub issue #242 item 3 (design D4): the optional `options.abortSignal`
    // is accepted and ignored. The provider still always rejects with its usual
    // message and never touches the caller's signal.
    test('sendMessage should still reject with the provider-not-available message when an abort signal is passed, and leave the signal alone', async () => {
      const provider = new NoOpAIProvider();
      const controller = new AbortController();

      await expect(
        provider.sendMessage('prompt', 'knowledge-rerank', undefined, {
          abortSignal: controller.signal,
        })
      ).rejects.toThrow(AI_SERVICE_ERROR_TEMPLATES.PROVIDER_NOT_AVAILABLE);
      expect(controller.signal.aborted).toBe(false);
    });

    test('sendMessage should still reject with the provider-not-available message when an empty options record is passed', async () => {
      const provider = new NoOpAIProvider();

      await expect(provider.sendMessage('prompt', 'generic', undefined, {})).rejects.toThrow(
        AI_SERVICE_ERROR_TEMPLATES.PROVIDER_NOT_AVAILABLE
      );
    });

    test('toolLoop should reject with the provider-not-available message', async () => {
      const provider = new NoOpAIProvider();
      const config = {
        systemPrompt: 'system',
        userMessage: 'user',
        tools: [],
        maxIterations: 3,
        operation: 'test',
      } as unknown as ToolLoopConfig;

      await expect(provider.toolLoop(config)).rejects.toThrow(
        AI_SERVICE_ERROR_TEMPLATES.PROVIDER_NOT_AVAILABLE
      );
    });

    test('rejection should name the env vars an operator needs to set', async () => {
      const provider = new NoOpAIProvider();

      // The message is the only diagnostic an operator gets when the server
      // starts unconfigured — assert it stays actionable.
      await expect(provider.sendMessage('prompt')).rejects.toThrow(
        /ANTHROPIC_API_KEY/
      );
      await expect(provider.sendMessage('prompt')).rejects.toThrow(
        /OPENAI_API_KEY/
      );
    });
  });
});
