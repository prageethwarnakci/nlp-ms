/**
 * Unit tests: GitHub Copilot's transient 403 on the embedding path (GitHub issue #329 item 1, OpenSpec change
 * retry-copilot-embedding-403).
 *
 * With OPENAI_API_KEY unset, the `openai` embedding provider sends EMBEDDINGS_API_KEY to EMBEDDINGS_BASE_URL, which can be
 * Copilot (docs/troubleshooting.md). Copilot answers valid requests with a 403 at times; the chat path retries it, and the
 * AI SDK never does (it retries only 408, 409, 429 and 5xx). Without a retry, a false 403 fails the call and counts toward
 * the module-level `embedding-api` circuit breaker.
 *
 * These tests run the real `ai` and `@ai-sdk/openai` / `@ai-sdk/google` code against a stubbed globalThis.fetch, and
 * re-import embedding-service for every test so each starts with a fresh breaker. They pin:
 *  - on a Copilot base URL, a 403 (or 401) is sent again by the chat path's rule (3 attempts in all), and a call a retry
 *    recovers is a breaker success, never a failure; a call that fails every attempt is one failure;
 *  - every other endpoint (native OpenAI even with a Copilot base URL configured, another base URL, a look-alike host,
 *    Google) is sent once and fails on its first 403, as before.
 * Every key here is a made-up fixture.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { CircuitBreakerStats } from '../../../src/core/circuit-breaker';

const COPILOT_URL = 'https://api.githubcopilot.com';
const FORBIDDEN_BODY = 'unauthorized: not authorized to use this Copilot feature\n';

/** Every variable that picks the embedding provider, its key or its endpoint, or the SDK's retry count. */
const EMBEDDING_ENV_KEYS = [
  'OPENAI_API_KEY',
  'EMBEDDINGS_API_KEY',
  'CUSTOM_EMBEDDINGS_API_KEY',
  'EMBEDDINGS_BASE_URL',
  'CUSTOM_EMBEDDINGS_BASE_URL',
  'EMBEDDINGS_PROVIDER',
  'EMBEDDINGS_MODEL',
  'EMBEDDINGS_DIMENSIONS',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'GOOGLE_API_KEY',
  'NLP_MS_AI_MAX_RETRIES',
  'NLP_MS_AI_MAX_RETRIES_EMBEDDINGS',
];

const originalEnv = process.env;
/** The URL of every request the stub received, in order. */
let requests: string[];

/** Stub globalThis.fetch: it answers `statuses` in order (the last one again once they run out). */
function stubEndpoint(statuses: number[]): void {
  requests = [];
  vi.stubGlobal('fetch', async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push(String(url));
    const status = statuses[Math.min(requests.length - 1, statuses.length - 1)];
    if (status !== 200) return new Response(FORBIDDEN_BODY, { status });
    const values: string[] = JSON.parse(String(init?.body)).input;
    return Response.json({
      object: 'list',
      data: values.map((_value, index) => ({ object: 'embedding', index, embedding: [0.25, 0.5, index] })),
      model: 'text-embedding-3-small',
      usage: { prompt_tokens: values.length, total_tokens: values.length },
    });
  });
}

/** A fresh embedding-service module (so a fresh breaker), configured by `env` on top of a clean environment. */
async function freshService(env: Record<string, string>) {
  for (const key of EMBEDDING_ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  vi.resetModules();
  const { EmbeddingService } = await import('../../../src/core/embedding-service');
  return new EmbeddingService();
}

/** The breaker's counts, the part these tests are about. */
function counts(stats: CircuitBreakerStats | null) {
  return { totalSuccesses: stats?.totalSuccesses, totalFailures: stats?.totalFailures, consecutiveFailures: stats?.consecutiveFailures };
}

const copilot = (baseUrl = COPILOT_URL) => ({ EMBEDDINGS_API_KEY: 'gho_fake329embeddingskey', EMBEDDINGS_BASE_URL: baseUrl });

beforeEach(() => {
  process.env = { ...originalEnv };
});

afterEach(() => {
  vi.unstubAllGlobals();
  process.env = originalEnv;
});

describe('a Copilot embedding endpoint: the 403 is retried by the chat path\'s rule', () => {
  test('one false 403, then success: the embedding is returned, the endpoint is called twice, and the breaker records a success and no failure', async () => {
    const service = await freshService(copilot());
    stubEndpoint([403, 200]);

    await expect(service.generateEmbedding('restart the payments service')).resolves.toEqual([0.25, 0.5, 0]);

    expect(requests).toEqual([`${COPILOT_URL}/embeddings`, `${COPILOT_URL}/embeddings`]);
    expect(counts(service.getCircuitBreakerStats())).toEqual({ totalSuccesses: 1, totalFailures: 0, consecutiveFailures: 0 });
  });

  test('two false 403s, then success: still recovered on the third and last attempt', async () => {
    const service = await freshService(copilot());
    stubEndpoint([403, 403, 200]);

    await expect(service.generateEmbedding('scale the cache')).resolves.toEqual([0.25, 0.5, 0]);

    expect(requests).toHaveLength(3);
    expect(counts(service.getCircuitBreakerStats())).toEqual({ totalSuccesses: 1, totalFailures: 0, consecutiveFailures: 0 });
  });

  test('a batch call with one false 403 returns every embedding, and the breaker records no failure', async () => {
    const service = await freshService(copilot());
    stubEndpoint([403, 200]);

    await expect(service.generateEmbeddings(['first', 'second'])).resolves.toEqual([
      [0.25, 0.5, 0],
      [0.25, 0.5, 1],
    ]);

    expect(requests).toHaveLength(2);
    expect(counts(service.getCircuitBreakerStats())).toEqual({ totalSuccesses: 1, totalFailures: 0, consecutiveFailures: 0 });
  });

  test('a 401 is retried too: it is part of the same rule', async () => {
    const service = await freshService(copilot());
    stubEndpoint([401, 200]);

    await expect(service.generateEmbedding('list the regions')).resolves.toEqual([0.25, 0.5, 0]);

    expect(requests).toHaveLength(2);
    expect(counts(service.getCircuitBreakerStats())).toEqual({ totalSuccesses: 1, totalFailures: 0, consecutiveFailures: 0 });
  });

  test('a Copilot subdomain gets the same retry', async () => {
    const service = await freshService(copilot('https://api.business.githubcopilot.com'));
    stubEndpoint([403, 200]);

    await expect(service.generateEmbedding('rotate the certificate')).resolves.toEqual([0.25, 0.5, 0]);

    expect(requests).toEqual([
      'https://api.business.githubcopilot.com/embeddings',
      'https://api.business.githubcopilot.com/embeddings',
    ]);
  });

  test('403 on every attempt: the call fails after exactly 3 requests, and the breaker records exactly one failure', async () => {
    const service = await freshService(copilot());
    stubEndpoint([403]);

    await expect(service.generateEmbedding('delete the old backups')).rejects.toThrow(/openai embedding failed/);

    expect(requests).toHaveLength(3);
    expect(counts(service.getCircuitBreakerStats())).toEqual({ totalSuccesses: 0, totalFailures: 1, consecutiveFailures: 1 });
  });

  test('a success on the first attempt is sent once', async () => {
    const service = await freshService(copilot());
    stubEndpoint([200]);

    await expect(service.generateEmbedding('show the quotas')).resolves.toEqual([0.25, 0.5, 0]);

    expect(requests).toHaveLength(1);
  });
});

describe('every other embedding endpoint: a 403 is not retried', () => {
  test('native OpenAI, even with a Copilot base URL configured: one request to api.openai.com, and the call fails', async () => {
    const service = await freshService({ OPENAI_API_KEY: 'sk-fake329openaikey', EMBEDDINGS_BASE_URL: COPILOT_URL });
    stubEndpoint([403, 200]);

    await expect(service.generateEmbedding('restart the payments service')).rejects.toThrow(/openai embedding failed/);

    expect(requests).toEqual(['https://api.openai.com/v1/embeddings']);
    expect(counts(service.getCircuitBreakerStats())).toEqual({ totalSuccesses: 0, totalFailures: 1, consecutiveFailures: 1 });
  });

  test.each([
    ['another OpenAI-compatible endpoint', 'https://llm.example.test/v1'],
    ['a look-alike host', 'https://githubcopilot.com.example.test/v1'],
  ])('%s: one request, and the call fails', async (_name, baseUrl) => {
    const service = await freshService(copilot(baseUrl));
    stubEndpoint([403, 200]);

    await expect(service.generateEmbedding('restart the payments service')).rejects.toThrow(/openai embedding failed/);

    expect(requests).toEqual([`${baseUrl}/embeddings`]);
    expect(counts(service.getCircuitBreakerStats())).toEqual({ totalSuccesses: 0, totalFailures: 1, consecutiveFailures: 1 });
  });

  test('Google: one request, and the call fails', async () => {
    const service = await freshService({ EMBEDDINGS_PROVIDER: 'google', GOOGLE_GENERATIVE_AI_API_KEY: 'fake329googlekey' });
    stubEndpoint([403, 200]);

    await expect(service.generateEmbedding('restart the payments service')).rejects.toThrow(/google embedding failed/);

    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]).hostname).toBe('generativelanguage.googleapis.com');
    expect(counts(service.getCircuitBreakerStats())).toEqual({ totalSuccesses: 0, totalFailures: 1, consecutiveFailures: 1 });
  });
});
