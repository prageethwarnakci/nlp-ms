/**
 * Unit Tests: Centralized Model Configuration
 *
 * CR-009 coverage gap: src/core/model-config.ts had no unit test file.
 *
 * This module is the single source of truth for provider -> model-id mapping.
 * The behaviour worth pinning is that `getCurrentModel` is a pure lookup with
 * NO fallback/default — an unknown provider yields `undefined` rather than a
 * silently substituted model, so callers must not rely on a default.
 */

import { describe, test, expect } from 'vitest';
import { CURRENT_MODELS, getCurrentModel } from '../../../src/core/model-config';

describe('model-config', () => {
  describe('Positive Cases', () => {
    test('should return the configured model id for a known provider', () => {
      expect(getCurrentModel('anthropic')).toBe(CURRENT_MODELS.anthropic);
      expect(getCurrentModel('openai')).toBe(CURRENT_MODELS.openai);
      expect(getCurrentModel('deepseek')).toBe(CURRENT_MODELS.deepseek);
      expect(getCurrentModel('copilot')).toBe(CURRENT_MODELS.copilot);
    });

    test('should return a non-empty string for every configured provider', () => {
      const providers = Object.keys(CURRENT_MODELS) as Array<keyof typeof CURRENT_MODELS>;

      expect(providers.length).toBeGreaterThan(0);
      for (const provider of providers) {
        const model = getCurrentModel(provider);
        expect(typeof model).toBe('string');
        expect(model.length).toBeGreaterThan(0);
        expect(model).toBe(CURRENT_MODELS[provider]);
      }
    });

    test('should expose the provider keys the factory and tests depend on', () => {
      // Guards against a key being renamed/removed without updating callers.
      // Anthropic variants are the zero-config quick-start path; host/copilot/
      // deepseek are used by the dev cluster and CI matrices.
      expect(Object.keys(CURRENT_MODELS)).toEqual(
        expect.arrayContaining([
          'anthropic',
          'anthropic_opus',
          'anthropic_haiku',
          'openai',
          'google',
          'xai',
          'host',
          'amazon_bedrock',
          'deepseek',
          'copilot',
        ])
      );
    });

    test('host provider should map to the sampling sentinel, not a model id', () => {
      // HostProvider delegates generation to the MCP client, so its "model"
      // is the literal sentinel 'host' (see host-provider.test.ts).
      expect(getCurrentModel('host')).toBe('host');
    });
  });

  describe('Negative Cases', () => {
    test('should return undefined for an unknown provider (no silent fallback)', () => {
      const unknown = 'not-a-provider' as keyof typeof CURRENT_MODELS;

      expect(getCurrentModel(unknown)).toBeUndefined();
    });

    test('should not resolve inherited Object.prototype keys as providers', () => {
      const inherited = 'toString' as keyof typeof CURRENT_MODELS;

      // `CURRENT_MODELS[key]` would return Object.prototype.toString if the
      // lookup were unguarded by the type system at runtime — assert it is not
      // a usable model string.
      expect(typeof getCurrentModel(inherited)).not.toBe('string');
    });
  });
});
