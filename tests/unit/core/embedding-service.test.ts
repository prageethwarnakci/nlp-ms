import { afterEach, describe, expect, test, vi } from 'vitest';
import { EmbeddingService } from '../../../src/core/embedding-service.js';

describe('EmbeddingService', () => {
  const originalEnv = process.env;

  afterEach(() => {
    process.env = originalEnv;
  });

  test('isAvailable returns false when no API key is set', () => {
    process.env = { ...originalEnv };
    delete process.env.OPENAI_API_KEY;
    delete process.env.EMBEDDINGS_API_KEY;
    delete process.env.CUSTOM_EMBEDDINGS_API_KEY;

    const service = new EmbeddingService();

    expect(service.isAvailable()).toBe(false);
  });

  test('isAvailable returns true when OPENAI_API_KEY is set', () => {
    process.env = {
      ...originalEnv,
      OPENAI_API_KEY: 'test-openai-key',
    };
    delete process.env.EMBEDDINGS_API_KEY;

    const service = new EmbeddingService();

    expect(service.isAvailable()).toBe(true);
  });

  test('isAvailable returns true when EMBEDDINGS_API_KEY is set (no OPENAI_API_KEY)', () => {
    process.env = {
      ...originalEnv,
      EMBEDDINGS_API_KEY: 'test-embedding-key',
    };
    delete process.env.OPENAI_API_KEY;

    const service = new EmbeddingService();

    expect(service.isAvailable()).toBe(true);
  });

  test('OPENAI_API_KEY takes priority over EMBEDDINGS_API_KEY', () => {
    process.env = {
      ...originalEnv,
      OPENAI_API_KEY: 'openai-key',
      EMBEDDINGS_API_KEY: 'embedding-key',
    };

    const service = new EmbeddingService();

    // Both keys set — OPENAI_API_KEY wins, service is available
    expect(service.isAvailable()).toBe(true);
  });

  test('OPENAI_API_KEY ignores EMBEDDINGS_BASE_URL — uses native OpenAI endpoint', () => {
    process.env = {
      ...originalEnv,
      OPENAI_API_KEY: 'openai-key',
      EMBEDDINGS_BASE_URL: 'https://custom.embeddings.com/v1',
    };
    delete process.env.EMBEDDINGS_API_KEY;

    const service = new EmbeddingService();

    // Should work with native OpenAI endpoint, ignoring EMBEDDINGS_BASE_URL
    expect(service.isAvailable()).toBe(true);
  });

  test('isAvailable returns false when only AI_PROVIDER_KEY is set — embeddings are separate', () => {
    process.env = {
      ...originalEnv,
      AI_PROVIDER_KEY: 'test-ai-key',
    };
    delete process.env.OPENAI_API_KEY;
    delete process.env.EMBEDDINGS_API_KEY;
    delete process.env.CUSTOM_EMBEDDINGS_API_KEY;

    const service = new EmbeddingService();

    expect(service.isAvailable()).toBe(false);
  });

  test('falls back to CUSTOM_EMBEDDINGS_API_KEY (legacy) when EMBEDDINGS_API_KEY is unset', () => {
    process.env = {
      ...originalEnv,
      CUSTOM_EMBEDDINGS_API_KEY: 'legacy-key',
    };
    delete process.env.OPENAI_API_KEY;
    delete process.env.EMBEDDINGS_API_KEY;

    const service = new EmbeddingService();

    expect(service.isAvailable()).toBe(true);
  });

  test('generateEmbedding throws when not available', async () => {
    process.env = { ...originalEnv };
    delete process.env.OPENAI_API_KEY;
    delete process.env.EMBEDDINGS_API_KEY;
    delete process.env.CUSTOM_EMBEDDINGS_API_KEY;

    const service = new EmbeddingService();

    await expect(service.generateEmbedding('test text')).rejects.toThrow(
      'Embedding service not available'
    );
  });

  test('getStatus reports unavailable with reason when no key configured', () => {
    process.env = { ...originalEnv };
    delete process.env.OPENAI_API_KEY;
    delete process.env.EMBEDDINGS_API_KEY;
    delete process.env.CUSTOM_EMBEDDINGS_API_KEY;

    const service = new EmbeddingService();
    const status = service.getStatus();

    expect(status.available).toBe(false);
    expect(status.provider).toBeNull();
    expect(status.reason).toBeDefined();
  });

  // GitHub issue #329 item 2: the google provider reads GOOGLE_GENERATIVE_AI_API_KEY first, then GOOGLE_API_KEY.
  test('getStatus for google without a key names both keys the provider reads', () => {
    process.env = { ...originalEnv, EMBEDDINGS_PROVIDER: 'google' };
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
    delete process.env.GOOGLE_API_KEY;

    const status = new EmbeddingService().getStatus();

    expect(status).toEqual({
      available: false,
      provider: null,
      reason:
        'GOOGLE_GENERATIVE_AI_API_KEY or GOOGLE_API_KEY not set - vector operations will fail (embedding provider: google; AI provider is configured separately)',
    });
  });

  // GitHub issue #329 item 3: generateEmbeddings returns [] on failure; nothing falls back to a keyword search (#319).
  test('a failed batch call returns no embeddings, and its log line says that and claims no keyword fallback', async () => {
    process.env = { ...originalEnv, OPENAI_API_KEY: 'sk-fake329openaikey' };
    vi.stubGlobal('fetch', async () => new Response('{"error":{"message":"bad request"}}', { status: 400 }));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await expect(new EmbeddingService().generateEmbeddings(['first', 'second'])).resolves.toEqual([]);

      // The circuit breaker logs its own "recorded failure" line too; this is the service's line.
      const batchLines = warn.mock.calls.filter(([message]) => String(message).startsWith('Batch embedding'));
      expect(batchLines).toHaveLength(1);
      expect(batchLines[0][0]).toBe('Batch embedding generation failed, returning no embeddings:');
      expect(String(batchLines[0][1])).toContain('openai batch embedding failed');
      expect(warn.mock.calls.flat().join(' ')).not.toMatch(/keyword/i);
    } finally {
      warn.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
