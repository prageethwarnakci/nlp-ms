/**
 * Unit tests for `VercelProvider` using the Vercel AI SDK's mock model.
 *
 * Issue #464: Use MockLanguageModelV1 for unit testing AI interactions.
 * Note: `ai ^6.x` exports the spec as `MockLanguageModelV3`. See the
 * `_helpers/mock-language-model.ts` header for context.
 *
 * Strategy: stub the per-provider SDK factories (`@ai-sdk/anthropic`, etc.)
 * so they hand back a function returning a `MockLanguageModelV3`. The real
 * `generateText` from the `ai` package then runs end-to-end against the
 * mock, exercising the provider's response-mapping logic without any
 * network calls or API keys.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MockLanguageModelV3 } from 'ai/test';
import {
  createMockLanguageModel,
  buildTextGenerateResult,
} from './_helpers/mock-language-model';

// Hoisted mocks — vi.mock factories run before module imports, so the
// referenced functions must be created via vi.hoisted. Mirrors the
// pattern in custom-headers-base-url.test.ts.
const { mockCreateAnthropic } = vi.hoisted(() => ({
  mockCreateAnthropic: vi.fn(),
}));

vi.mock('@ai-sdk/anthropic', () => ({
  createAnthropic: mockCreateAnthropic,
}));

// Tracing wrapper short-circuits to the inner function so we observe the
// real generate path without OTel setup.
vi.mock('../../../../src/core/tracing/ai-tracing', () => ({
  withAITracing: vi.fn((_config, fn) => fn()),
}));

// Debug helpers are only invoked when debugMode is true; we keep debugMode
// off in these tests, so this mock is a defensive no-op.
vi.mock('../../../../src/core/providers/provider-debug-utils', () => ({
  generateDebugId: vi.fn(() => 'debug-id'),
  debugLogInteraction: vi.fn(),
  debugLogPromptOnly: vi.fn(),
  createAndLogAgenticResult: vi.fn(),
  logEvaluationDataset: vi.fn(),
}));

import { VercelProvider } from '../../../../src/core/providers/vercel-provider';

describe('VercelProvider.sendMessage (with MockLanguageModelV3)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    // Ensure debug logging stays off regardless of the host shell.
    delete process.env.DEBUG_NLP_MS;
    vi.clearAllMocks();
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it('returns the mocked response and maps usage tokens', async () => {
    const mockModel = createMockLanguageModel({
      text: 'hello from mock',
      inputTokens: 42,
      outputTokens: 7,
    });

    // The SDK factory (createAnthropic) returns a callable that, given a
    // model id, yields the LanguageModelV3 instance. Our mock returns the
    // same instance regardless of model id.
    mockCreateAnthropic.mockReturnValue(() => mockModel);

    const provider = new VercelProvider({
      provider: 'anthropic',
      apiKey: 'test-key',
      debugMode: false,
    });

    const response = await provider.sendMessage('Hello, world');

    expect(response.content).toBe('hello from mock');
    expect(response.usage.input_tokens).toBe(42);
    expect(response.usage.output_tokens).toBe(7);

    // The SDK called into our mock model exactly once.
    expect(mockModel.doGenerateCalls).toHaveLength(1);
  });

  it('forwards the user prompt to the language model', async () => {
    const mockModel = createMockLanguageModel({ text: 'ack' });
    mockCreateAnthropic.mockReturnValue(() => mockModel);

    const provider = new VercelProvider({
      provider: 'anthropic',
      apiKey: 'test-key',
      debugMode: false,
    });

    await provider.sendMessage('please summarise');

    const call = mockModel.doGenerateCalls[0];
    expect(call).toBeDefined();

    // The prompt is delivered as a structured message array; flatten any
    // text parts and assert the user input is present.
    const userText = call.prompt
      .filter((m) => m.role === 'user')
      .flatMap((m) =>
        Array.isArray(m.content)
          ? m.content
              .filter((p): p is { type: 'text'; text: string } =>
                p.type === 'text'
              )
              .map((p) => p.text)
          : []
      )
      .join('');

    expect(userText).toContain('please summarise');
  });

  it('builds a text generate result with a sensible default usage shape', () => {
    const result = buildTextGenerateResult({ text: 'sample' });

    expect(result.content).toEqual([{ type: 'text', text: 'sample' }]);
    expect(result.finishReason).toBe('stop');
    expect(result.usage.inputTokens.total).toBe(10);
    expect(result.usage.outputTokens.total).toBe(5);
  });

  // GitHub issue #242 item 3; OpenSpec change cancel-kb-work-when-caller-moves-on
  // (design D4): `sendMessage(message, operation?, evaluationContext?, options?)`
  // takes `options.abortSignal` and passes it to `generateText({ abortSignal })`,
  // so a caller that has moved on (the rerank timeout) can stop the call.
  describe('abortSignal option (issue #242, design D4)', () => {
    const newProvider = () =>
      new VercelProvider({
        provider: 'anthropic',
        apiKey: 'test-key',
        debugMode: false,
      });

    it("hands the caller's AbortSignal to the language model call (generateText abortSignal)", async () => {
      const mockModel = createMockLanguageModel({ text: 'ack' });
      mockCreateAnthropic.mockReturnValue(() => mockModel);
      const controller = new AbortController();

      await newProvider().sendMessage('prompt', 'knowledge-rerank', undefined, {
        abortSignal: controller.signal,
      });

      // The SDK may hand the model the signal itself or one derived from it;
      // either way, aborting the caller's signal must abort the model's.
      const call = mockModel.doGenerateCalls[0];
      expect(call.abortSignal).toBeDefined();
      expect(call.abortSignal!.aborted).toBe(false);
      controller.abort();
      expect(call.abortSignal!.aborted).toBe(true);
    });

    it('ends an in-flight call when the signal aborts', async () => {
      const abortableModel = new MockLanguageModelV3({
        provider: 'mock-provider',
        modelId: 'mock-model',
        doGenerate: ({ abortSignal }) =>
          new Promise<never>((_resolve, reject) => {
            abortSignal?.addEventListener('abort', () =>
              reject(abortSignal.reason ?? new Error('aborted'))
            );
          }),
      });
      mockCreateAnthropic.mockReturnValue(() => abortableModel);
      const controller = new AbortController();

      const outcome = newProvider()
        .sendMessage('prompt', 'knowledge-rerank', undefined, {
          abortSignal: controller.signal,
        })
        .then(
          () => 'resolved',
          () => 'rejected'
        );
      // Let the call reach the model, then abort it.
      await new Promise((resolve) => setTimeout(resolve, 20));
      controller.abort();

      const settled = await Promise.race([
        outcome,
        new Promise<string>((resolve) => setTimeout(() => resolve('still pending'), 500)),
      ]);
      expect(settled).toBe('rejected');
    });

    it.each([
      { shape: 'no options at all', call: (p: VercelProvider) => p.sendMessage('prompt') },
      {
        shape: 'an options record without a signal',
        call: (p: VercelProvider) => p.sendMessage('prompt', 'generic', undefined, {}),
      },
    ])('still works with $shape, and the model call is not aborted', async ({ call }) => {
      const mockModel = createMockLanguageModel({ text: 'hello without a signal' });
      mockCreateAnthropic.mockReturnValue(() => mockModel);

      const response = await call(newProvider());

      expect(response.content).toBe('hello without a signal');
      expect(mockModel.doGenerateCalls).toHaveLength(1);
      expect(mockModel.doGenerateCalls[0].abortSignal?.aborted ?? false).toBe(false);
    });
  });
});
