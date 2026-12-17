/**
 * Unit Tests: a plugin `timeout` above fetch's 300 s limit is stated and reported (GitHub issue #702).
 *
 * Node's global fetch ends a request after 300 s without response headers or body data, whatever
 * `PluginConfig.timeout` says. The owner's decision: state the limit and warn at startup, do not honour a larger
 * value, and leave the runtime behaviour as it is (the value is still accepted and still arms the client's timer).
 */

import { readFileSync } from 'node:fs';
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { PluginManager } from '../../../src/core/plugin-manager';
import { PluginClient } from '../../../src/core/plugin-client';
import { Logger } from '../../../src/core/error-handling';
import { PLUGIN_FETCH_TIMEOUT_LIMIT_MS, type PluginConfig } from '../../../src/core/plugin-types';

const mockLogger: Logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
};

const URL_WITH_CREDENTIALS = 'http://operator:s3cret-pass@plugin.example:8080';

/** The warn lines about a timeout, found by what they carry: the configured value. */
function timeoutWarnings(): Array<{ message: string; data: Record<string, unknown> }> {
  return vi
    .mocked(mockLogger.warn)
    .mock.calls.filter(([, data]) => !!data && typeof data === 'object' && 'timeoutMs' in data)
    .map(([message, data]) => ({ message, data: data as Record<string, unknown> }));
}

describe('a plugin timeout above the fetch limit (#702)', () => {
  let describeSpy: ReturnType<typeof vi.spyOn>;
  let pluginManager: PluginManager;

  beforeEach(() => {
    vi.clearAllMocks();
    describeSpy = vi.spyOn(PluginClient.prototype, 'describe').mockResolvedValue({ name: 'p', version: '1.0.0', tools: [] });
    pluginManager = new PluginManager(mockLogger);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('the limit is 300000 ms, the 300 s of fetch\'s headers and body timeouts', () => {
    expect(PLUGIN_FETCH_TIMEOUT_LIMIT_MS).toBe(300000);
  });

  test('a timeout above the limit logs one warning that names the plugin, the value, the limit and the outcome', async () => {
    await pluginManager.discoverPlugins([{ name: 'slow-plugin', url: 'http://plugin.example:8080', timeout: 600000 }]);

    const warnings = timeoutWarnings();
    expect(warnings).toHaveLength(1);
    expect(warnings[0].data).toEqual({ plugin: 'slow-plugin', timeoutMs: 600000, limitMs: PLUGIN_FETCH_TIMEOUT_LIMIT_MS });
    expect(warnings[0].message).toContain(String(PLUGIN_FETCH_TIMEOUT_LIMIT_MS));
    // Two waits of 300 s each, not one total limit: the headers, and the gap between body chunks.
    expect(warnings[0].message).toMatch(/without response headers.*UND_ERR_HEADERS_TIMEOUT/);
    expect(warnings[0].message).toMatch(/between body chunks.*UND_ERR_BODY_TIMEOUT/);
    expect(warnings[0].message).not.toMatch(/request ends at/i);
  });

  test('one warning per plugin over the limit, none for the plugin under it', async () => {
    await pluginManager.discoverPlugins([
      { name: 'first', url: 'http://first.example', timeout: 300001 },
      { name: 'second', url: 'http://second.example', timeout: 900000 },
      { name: 'fast', url: 'http://fast.example', timeout: 30000 },
    ]);

    expect(timeoutWarnings().map((w) => w.data)).toEqual([
      { plugin: 'first', timeoutMs: 300001, limitMs: PLUGIN_FETCH_TIMEOUT_LIMIT_MS },
      { plugin: 'second', timeoutMs: 900000, limitMs: PLUGIN_FETCH_TIMEOUT_LIMIT_MS },
    ]);
  });

  test.each([
    ['unset', undefined],
    ['below the limit', 30000],
    ['exactly at the limit', PLUGIN_FETCH_TIMEOUT_LIMIT_MS],
  ])('a timeout that is %s logs no timeout warning', async (_label, timeout) => {
    await pluginManager.discoverPlugins([{ name: 'p', url: 'http://plugin.example', timeout }]);

    expect(timeoutWarnings()).toHaveLength(0);
    expect(describeSpy).toHaveBeenCalledTimes(1);
  });

  test('the warning holds neither the plugin URL nor the name of its credential variable', async () => {
    await pluginManager.discoverPlugins([
      { name: 'p', url: URL_WITH_CREDENTIALS, timeout: 600000, tokenEnvVar: 'PLUGIN_AUTH_P' },
    ]);

    const logged = JSON.stringify(vi.mocked(mockLogger.warn).mock.calls);
    expect(timeoutWarnings()).toHaveLength(1);
    expect(logged).not.toContain('s3cret-pass');
    expect(logged).not.toContain('operator');
    expect(logged).not.toContain('PLUGIN_AUTH_P');
  });

  test('the configuration is unchanged by the report: the value is kept and the plugin still discovers', async () => {
    const configs: PluginConfig[] = [{ name: 'slow-plugin', url: 'http://plugin.example:8080', timeout: 600000, required: true }];
    const before = structuredClone(configs);

    await pluginManager.discoverPlugins(configs);

    expect(configs).toEqual(before);
    expect(pluginManager.getDiscoveredPluginNames()).toEqual(['slow-plugin']);
  });

  describe('parsePluginConfig still accepts and returns the value', () => {
    let saved: string | undefined;

    beforeEach(() => {
      saved = process.env.NLP_MS_PLUGINS_CONFIG;
    });

    afterEach(() => {
      if (saved === undefined) delete process.env.NLP_MS_PLUGINS_CONFIG;
      else process.env.NLP_MS_PLUGINS_CONFIG = saved;
    });

    test.each([600000, 300000, 1000])('timeout %i loads as given, and the loader logs nothing', (timeout) => {
      process.env.NLP_MS_PLUGINS_CONFIG = JSON.stringify([{ name: 'p', url: 'http://plugin.example', timeout }]);

      expect(PluginManager.parsePluginConfig()).toEqual([{ name: 'p', url: 'http://plugin.example', timeout, required: undefined }]);
      expect(mockLogger.warn).not.toHaveBeenCalled();
    });
  });
});

describe('the client still arms its own timer with the configured value (#702: nothing is clamped)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  /** A fetch that never answers and rejects only when the client's own timer aborts it. */
  function stubSilentFetch(): void {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
      }))
    );
  }

  /**
   * A fetch whose headers arrive at once and whose body keeps coming, one chunk every 100 s of fake time and the
   * last at 400 s. Like fetch, it errors the body with an AbortError when the request's signal aborts. Fetch's own
   * 300 s body timeout is a gap between chunks, so this body never trips it; only the client's timer can end it.
   */
  function stubProgressingBody(): void {
    const chunks = ['{"name":"p",', '"version":', '"1.0.0",', '"tools":[]}'];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const encoder = new TextEncoder();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            chunks.forEach((chunk, index) => {
              setTimeout(() => {
                if (init.signal?.aborted) return;
                controller.enqueue(encoder.encode(chunk));
                if (index === chunks.length - 1) controller.close();
              }, (index + 1) * 100000);
            });
            init.signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')));
          },
        });
        return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
      })
    );
  }

  function settle(promise: Promise<unknown>): { settled: () => boolean; outcome: Promise<string> } {
    let done = false;
    const outcome = promise.then(
      () => 'resolved',
      (error: Error) => error.message
    );
    void outcome.then(() => {
      done = true;
    });
    return { settled: () => done, outcome };
  }

  test('a request with timeout 600000 is not aborted at 300 s and is aborted at 600 s', async () => {
    stubSilentFetch();
    const client = new PluginClient({ name: 'slow-plugin', url: 'http://plugin.example:8080', timeout: 600000 }, mockLogger);
    const { settled, outcome } = settle(client.describe());

    // Literals, not the constant: this pins today's runtime behaviour, whatever the stated limit is.
    await vi.advanceTimersByTimeAsync(301000);
    expect(settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(299000);
    expect(await outcome).toContain('timed out after 600000ms');
  });

  test('a body that keeps progressing is read past 300 s when the timeout is 600000', async () => {
    stubProgressingBody();
    const client = new PluginClient({ name: 'slow-plugin', url: 'http://plugin.example:8080', timeout: 600000 }, mockLogger);
    const { settled, outcome } = settle(client.describe());

    await vi.advanceTimersByTimeAsync(399000);
    expect(settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toBe('resolved');
  });

  test('the same body is ended by the client\'s own timer at a timeout of 350000: the configured value is the total deadline', async () => {
    stubProgressingBody();
    const client = new PluginClient({ name: 'slow-plugin', url: 'http://plugin.example:8080', timeout: 350000 }, mockLogger);
    const { settled, outcome } = settle(client.describe());

    await vi.advanceTimersByTimeAsync(349000);
    expect(settled()).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(await outcome).toContain('timed out after 350000ms');
  });
});

describe('the stated limit cannot drift from the constant (#702)', () => {
  test('the doc comment of PluginConfig.timeout names the constant and states its value', () => {
    const source = readFileSync(new URL('../../../src/core/plugin-types.ts', import.meta.url), 'utf-8');
    const comment = source.slice(0, source.indexOf('timeout?: number;'));
    const timeoutDoc = comment.slice(comment.lastIndexOf('/**'));

    expect(timeoutDoc).toContain('PLUGIN_FETCH_TIMEOUT_LIMIT_MS');
    expect(timeoutDoc).toContain(String(PLUGIN_FETCH_TIMEOUT_LIMIT_MS));
  });
});
