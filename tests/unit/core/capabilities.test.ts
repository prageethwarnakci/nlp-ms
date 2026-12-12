/**
 * Unit Tests: Capability Inference Engine
 *
 * CR-009 coverage gap: src/core/capabilities.ts had no unit test file.
 *
 * The module's value is almost entirely in what it refuses to accept: the AI
 * returns free-form text, and parseCapabilitiesFromAI is the validation gate
 * between that text and a ResourceCapability that gets embedded and stored.
 * Every one of its rejection branches is covered here, plus the id derivation
 * used as the Qdrant point key.
 *
 * The AI provider and the logger are injected dependencies, so both are
 * stubbed directly — no API key, no network. `loadPrompt` reads the real
 * prompts/capability-inference.md, which is what production does.
 */

import { describe, test, expect, vi, beforeEach } from 'vitest';
import { CapabilityInferenceEngine } from '../../../src/core/capabilities';
import type { AIProvider, AIResponse } from '../../../src/core/ai-provider.interface';
import type { Logger } from '../../../src/core/error-handling';

function createLoggerStub() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  } satisfies Logger;
}

/** An AI provider that returns `content` verbatim, or rejects with `error`. */
function createAIProviderStub(content: string, error?: Error) {
  // Declared with AIProvider.sendMessage's real parameter list so `sendMessage.mock.calls[n]`
  // is typed as that tuple rather than `[]` — the tests below index it positionally.
  const sendMessage = vi.fn(
    async (
      _message: string,
      _operation?: string,
      _evaluationContext?: { user_intent?: string; interaction_id?: string }
    ): Promise<AIResponse> => {
      if (error) throw error;
      return { content, usage: { input_tokens: 1, output_tokens: 1 } };
    }
  );
  return {
    provider: { sendMessage } as unknown as AIProvider,
    sendMessage,
  };
}

const VALID_AI_JSON = JSON.stringify({
  capabilities: ['postgresql', 'database'],
  providers: ['aws', 'gcp'],
  abstractions: ['high-availability'],
  complexity: 'low',
  description: '  Managed SQL database  ',
  useCase: '  Simple database deployment  ',
  confidence: 0.85,
});

/** Builds an engine whose AI returns the given raw content. */
function engineReturning(content: string, error?: Error) {
  const logger = createLoggerStub();
  const ai = createAIProviderStub(content, error);
  return {
    engine: new CapabilityInferenceEngine(ai.provider, logger),
    logger,
    sendMessage: ai.sendMessage,
  };
}

describe('CapabilityInferenceEngine.generateCapabilityId', () => {
  test('produces a UUID-shaped id', () => {
    expect(CapabilityInferenceEngine.generateCapabilityId('sqls.devopstoolkit.live')).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
  });

  test('is deterministic for the same resource name', () => {
    expect(CapabilityInferenceEngine.generateCapabilityId('deployments')).toBe(
      CapabilityInferenceEngine.generateCapabilityId('deployments')
    );
  });

  test('is distinct for different resource names, including case variants', () => {
    const lower = CapabilityInferenceEngine.generateCapabilityId('deployments');

    expect(lower).not.toBe(CapabilityInferenceEngine.generateCapabilityId('services'));
    expect(lower).not.toBe(CapabilityInferenceEngine.generateCapabilityId('Deployments'));
  });

  test('handles an empty resource name without throwing', () => {
    expect(CapabilityInferenceEngine.generateCapabilityId('')).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('CapabilityInferenceEngine.inferCapabilities', () => {
  describe('Positive Cases', () => {
    test('builds a ResourceCapability from a valid AI response', async () => {
      const { engine } = engineReturning(VALID_AI_JSON);

      const result = await engine.inferCapabilities('sqls.devopstoolkit.live');

      expect(result).toMatchObject({
        resourceName: 'sqls.devopstoolkit.live',
        capabilities: ['postgresql', 'database'],
        providers: ['aws', 'gcp'],
        abstractions: ['high-availability'],
        complexity: 'low',
        confidence: 0.85,
      });
    });

    test('trims whitespace off description and useCase', async () => {
      const { engine } = engineReturning(VALID_AI_JSON);

      const result = await engine.inferCapabilities('sqls.devopstoolkit.live');

      expect(result.description).toBe('Managed SQL database');
      expect(result.useCase).toBe('Simple database deployment');
    });

    test('carries apiVersion/version/group through onto the result', async () => {
      const { engine } = engineReturning(VALID_AI_JSON);

      const result = await engine.inferCapabilities(
        'sqls.devopstoolkit.live',
        undefined,
        undefined,
        'devopstoolkit.live/v1beta1',
        'v1beta1',
        'devopstoolkit.live'
      );

      expect(result).toMatchObject({
        apiVersion: 'devopstoolkit.live/v1beta1',
        version: 'v1beta1',
        group: 'devopstoolkit.live',
      });
    });

    test('stamps an ISO analyzedAt timestamp', async () => {
      const { engine } = engineReturning(VALID_AI_JSON);

      const result = await engine.inferCapabilities('sqls.devopstoolkit.live');

      expect(result.analyzedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    });

    test('extracts the JSON object even when the model wraps it in prose', async () => {
      const { engine } = engineReturning(
        `Here is my analysis:\n\`\`\`json\n${VALID_AI_JSON}\n\`\`\`\nHope that helps!`
      );

      const result = await engine.inferCapabilities('sqls.devopstoolkit.live');

      expect(result.capabilities).toEqual(['postgresql', 'database']);
    });

    test('passes the resource definition and evaluation context to the AI provider', async () => {
      const { engine, sendMessage } = engineReturning(VALID_AI_JSON);

      await engine.inferCapabilities(
        'sqls.devopstoolkit.live',
        'FIELDS: spec <Object>',
        'interaction-42'
      );

      const [prompt, operation, evaluationContext] = sendMessage.mock.calls[0];
      expect(prompt).toContain('sqls.devopstoolkit.live');
      expect(prompt).toContain('FIELDS: spec <Object>');
      expect(operation).toBe('capability-inference');
      expect(evaluationContext).toMatchObject({ interaction_id: 'interaction-42' });
    });

    test('substitutes a placeholder when no resource definition is supplied', async () => {
      const { engine, sendMessage } = engineReturning(VALID_AI_JSON);

      await engine.inferCapabilities('sqls.devopstoolkit.live');

      expect(sendMessage.mock.calls[0][0]).toContain('No resource definition provided');
      expect(sendMessage.mock.calls[0][2]).toMatchObject({ interaction_id: 'inference' });
    });

    test('logs the start and completion of the inference', async () => {
      const { engine, logger } = engineReturning(VALID_AI_JSON);

      await engine.inferCapabilities('sqls.devopstoolkit.live');

      expect(logger.info).toHaveBeenCalledWith(
        'Starting capability inference',
        expect.objectContaining({ resource: 'sqls.devopstoolkit.live' })
      );
      expect(logger.info).toHaveBeenCalledWith(
        'Capability inference completed',
        expect.objectContaining({ capabilitiesFound: 2, providersFound: 2 })
      );
    });

    test('accepts the boundary confidence values 0 and 1', async () => {
      for (const confidence of [0, 1]) {
        const { engine } = engineReturning(
          JSON.stringify({ ...JSON.parse(VALID_AI_JSON), confidence })
        );

        await expect(
          engine.inferCapabilities('x')
        ).resolves.toMatchObject({ confidence });
      }
    });

    test('accepts empty capability/provider/abstraction arrays', async () => {
      const { engine } = engineReturning(
        JSON.stringify({
          ...JSON.parse(VALID_AI_JSON),
          capabilities: [],
          providers: [],
          abstractions: [],
        })
      );

      await expect(engine.inferCapabilities('x')).resolves.toMatchObject({
        capabilities: [],
        providers: [],
      });
    });
  });

  describe('Negative Cases — AI provider failure', () => {
    test('rethrows an AI provider error rather than returning a degraded capability', async () => {
      const { engine } = engineReturning('', new Error('provider unreachable'));

      await expect(engine.inferCapabilities('x')).rejects.toThrow('provider unreachable');
    });

    test('logs the AI failure with the resource name before rethrowing', async () => {
      const { engine, logger } = engineReturning('', new Error('provider unreachable'));

      await expect(engine.inferCapabilities('sqls.devopstoolkit.live')).rejects.toThrow();

      expect(logger.error).toHaveBeenCalledWith(
        'AI capability inference failed',
        expect.any(Error),
        expect.objectContaining({ resource: 'sqls.devopstoolkit.live' })
      );
    });
  });

  describe('Negative Cases — response parsing and validation', () => {
    test('rejects a response containing no JSON object at all', async () => {
      const { engine } = engineReturning('I am unable to analyze this resource.');

      await expect(engine.inferCapabilities('x')).rejects.toThrow('No JSON found in AI response');
    });

    test('rejects malformed JSON', async () => {
      const { engine } = engineReturning('{ "capabilities": [oops, }');

      await expect(engine.inferCapabilities('x')).rejects.toThrow('Invalid JSON in AI response');
    });

    test.each([
      ['capabilities', 'missing or invalid capabilities array'],
      ['providers', 'missing or invalid providers array'],
      ['abstractions', 'missing or invalid abstractions array'],
    ])('rejects a response whose %s field is not an array', async (field, expected) => {
      const payload = { ...JSON.parse(VALID_AI_JSON), [field]: 'not-an-array' };
      const { engine } = engineReturning(JSON.stringify(payload));

      await expect(engine.inferCapabilities('x')).rejects.toThrow(expected);
    });

    test.each([['capabilities'], ['providers'], ['abstractions']])(
      'rejects a response with %s omitted entirely',
      async field => {
        const payload = JSON.parse(VALID_AI_JSON);
        delete payload[field];
        const { engine } = engineReturning(JSON.stringify(payload));

        await expect(engine.inferCapabilities('x')).rejects.toThrow(/invalid .* array/);
      }
    );

    test.each([['very-high'], [''], [null], [3]])(
      'rejects the invalid complexity value %p',
      async complexity => {
        const { engine } = engineReturning(
          JSON.stringify({ ...JSON.parse(VALID_AI_JSON), complexity })
        );

        await expect(engine.inferCapabilities('x')).rejects.toThrow(
          'invalid complexity'
        );
      }
    );

    test('accepts each of the three valid complexity values', async () => {
      for (const complexity of ['low', 'medium', 'high']) {
        const { engine } = engineReturning(
          JSON.stringify({ ...JSON.parse(VALID_AI_JSON), complexity })
        );

        await expect(engine.inferCapabilities('x')).resolves.toMatchObject({ complexity });
      }
    });

    test('rejects a non-string description', async () => {
      const { engine } = engineReturning(
        JSON.stringify({ ...JSON.parse(VALID_AI_JSON), description: 42 })
      );

      await expect(engine.inferCapabilities('x')).rejects.toThrow(
        'missing or invalid description'
      );
    });

    test('rejects a whitespace-only description', async () => {
      const { engine } = engineReturning(
        JSON.stringify({ ...JSON.parse(VALID_AI_JSON), description: '   ' })
      );

      await expect(engine.inferCapabilities('x')).rejects.toThrow(
        'missing or invalid description'
      );
    });

    test('rejects a missing or whitespace-only useCase', async () => {
      const { engine: missing } = engineReturning(
        JSON.stringify({ ...JSON.parse(VALID_AI_JSON), useCase: undefined })
      );
      await expect(missing.inferCapabilities('x')).rejects.toThrow('missing or invalid useCase');

      const { engine: blank } = engineReturning(
        JSON.stringify({ ...JSON.parse(VALID_AI_JSON), useCase: '  ' })
      );
      await expect(blank.inferCapabilities('x')).rejects.toThrow('missing or invalid useCase');
    });

    test.each([['high'], [-0.1], [1.1], [null]])(
      'rejects the out-of-range or non-numeric confidence %p',
      async confidence => {
        const { engine } = engineReturning(
          JSON.stringify({ ...JSON.parse(VALID_AI_JSON), confidence })
        );

        await expect(engine.inferCapabilities('x')).rejects.toThrow(
          'invalid confidence score'
        );
      }
    );
  });
});

describe('CapabilityInferenceEngine — construction', () => {
  let logger: ReturnType<typeof createLoggerStub>;

  beforeEach(() => {
    logger = createLoggerStub();
  });

  test('does not touch the AI provider until inferCapabilities is called', () => {
    const ai = createAIProviderStub(VALID_AI_JSON);

    new CapabilityInferenceEngine(ai.provider, logger);

    expect(ai.sendMessage).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });
});
