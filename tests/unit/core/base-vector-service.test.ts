/**
 * Unit Tests: Base Vector Service
 *
 * CR-009 coverage gap: src/core/base-vector-service.ts had no unit test file.
 *
 * This is the shared base class behind CapabilityVectorService,
 * ResourceVectorService, PatternVectorService and PolicyVectorService — every
 * plugin call, embedding-availability guard and hybrid-ranking rule lives
 * here, so it is covered once in this file and the four subclass files only
 * assert what they themselves add or override.
 *
 * Boundaries faked, logic real:
 * - Qdrant is reached exclusively through `invokePluginTool` (plugin registry).
 *   The registry itself is real; only the PluginManager it wraps is a stub, so
 *   the tool names/args asserted here are the ones production actually sends.
 *   No running Qdrant, no network.
 * - EmbeddingService is a stub (no OPENAI_API_KEY needed).
 *
 * `BaseVectorService` is abstract, so a minimal concrete subclass is defined
 * below. Its four hook implementations are the trivial identity-style mappings
 * the abstract contract demands — none of the behaviour under test is
 * reimplemented here.
 */

import {
  describe,
  test,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';
import {
  BaseVectorService,
  resetHealthCheckWarnDedupe,
  type BaseSearchResult,
} from '../../../src/core/base-vector-service';
import { ConsoleLogger } from '../../../src/core/error-handling';
import type { InvokeResponse } from '../../../src/core/plugin-types';
import { MAX_LOGGED_ERROR_NAME_LENGTH } from '../../../src/core/unexpected-error';
import { isBoundedHostileName, longCredentialNamedError, throwingNameError } from './_helpers/hostile-error-name';
import {
  pluginOk,
  pluginFail,
  toolResult,
  usePluginHandler,
  useToolMap as registerToolMap,
  clearPluginStub,
  createEmbeddingStub,
} from './_helpers/vector-plugin-stub';

interface TestData {
  id: string;
  name: string;
  tags: string[];
}

class TestVectorService extends BaseVectorService<TestData> {
  protected createSearchText(data: TestData): string {
    return `${data.name} ${data.tags.join(' ')}`;
  }

  protected extractId(data: TestData): string {
    return data.id;
  }

  protected createPayload(data: TestData): Record<string, unknown> {
    return { name: data.name, tags: data.tags };
  }

  protected payloadToData(payload: Record<string, unknown>): TestData {
    return {
      id: '',
      name: payload.name as string,
      tags: (payload.tags as string[]) || [],
    };
  }
}

describe('BaseVectorService', () => {
  let invokeToolOnPlugin: Mock;

  /** Registers a stub PluginManager whose invoke handler is the given fn. */
  function usedPlugin(
    handler: (
      plugin: string,
      tool: string,
      args: Record<string, unknown>
    ) => Promise<InvokeResponse> | InvokeResponse
  ): void {
    invokeToolOnPlugin = usePluginHandler(handler);
  }

  /** Convenience: route each tool name to a canned response. */
  function useToolMap(map: Record<string, InvokeResponse>): void {
    invokeToolOnPlugin = registerToolMap(map);
  }

  beforeEach(() => {
    clearPluginStub();
    vi.clearAllMocks();
  });

  afterEach(() => {
    clearPluginStub();
    vi.restoreAllMocks();
  });

  describe('initialize', () => {
    test('sends the embedding service dimensions when embeddings are available', async () => {
      useToolMap({ collection_initialize: pluginOk(undefined) });
      const { embeddingService } = createEmbeddingStub({ dimensions: 768 });
      const service = new TestVectorService('things', embeddingService);

      await service.initialize();

      expect(invokeToolOnPlugin).toHaveBeenCalledWith(
        'agentic-tools',
        'collection_initialize',
        { collection: 'things', vectorSize: 768, createTextIndex: true }
      );
    });

    test('falls back to 1536 dimensions when the embedding service is unavailable', async () => {
      useToolMap({ collection_initialize: pluginOk(undefined) });
      const { embeddingService } = createEmbeddingStub({
        available: false,
        dimensions: 768,
      });
      const service = new TestVectorService('things', embeddingService);

      await service.initialize();

      expect(invokeToolOnPlugin.mock.calls[0][2]).toMatchObject({
        vectorSize: 1536,
      });
    });

    test('propagates a plugin failure instead of silently succeeding', async () => {
      useToolMap({ collection_initialize: pluginFail('qdrant unreachable') });
      const { embeddingService } = createEmbeddingStub();
      const service = new TestVectorService('things', embeddingService);

      await expect(service.initialize()).rejects.toThrow('qdrant unreachable');
    });
  });

  describe('collectionExists / healthCheck', () => {
    test('collectionExists reflects the stats.exists flag', async () => {
      useToolMap({
        collection_stats: pluginOk({ exists: true, pointsCount: 3 }),
      });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).collectionExists()
      ).resolves.toBe(true);
    });

    test('collectionExists returns false (rather than throwing) when the stats call fails', async () => {
      useToolMap({ collection_stats: pluginFail('collection missing') });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).collectionExists()
      ).resolves.toBe(false);
    });

    test('healthCheck returns false when the plugin registry was never initialized', async () => {
      clearPluginStub();
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).healthCheck()
      ).resolves.toBe(false);
    });

    test('healthCheck returns true when stats can be read', async () => {
      useToolMap({
        collection_stats: pluginOk({ exists: true, pointsCount: 0 }),
      });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).healthCheck()
      ).resolves.toBe(true);
    });

    test('healthCheck returns false when the stats call fails', async () => {
      useToolMap({ collection_stats: pluginFail('boom') });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).healthCheck()
      ).resolves.toBe(false);
    });
  });

  /**
   * OpenSpec change log-vector-health-check-failure (design D1, D2, D4).
   *
   * `healthCheck()` used to swallow every failure with a bare `catch`. It now
   * logs one WARN per distinct logged diagnostic per 60 s and still resolves
   * `false`. The WARN goes through a module-level ConsoleLogger, so the tests
   * spy on `ConsoleLogger.prototype.warn` and assert the call arguments.
   * The de-duplication state is module-level too: every case that can log
   * starts from `resetHealthCheckWarnDedupe()`.
   */
  describe('healthCheck failure logging', () => {
    const WARN_MESSAGE = 'Vector DB health check failed';
    const SECRET = 'fake-secret-value-123';
    let warn: ReturnType<typeof spyOnWarn>;

    function spyOnWarn() {
      return vi
        .spyOn(ConsoleLogger.prototype, 'warn')
        .mockImplementation(() => undefined);
    }

    /** A health probe on a fresh service instance, as the version tool does. */
    async function probe(collection = 'things'): Promise<boolean> {
      const { embeddingService } = createEmbeddingStub();
      return new TestVectorService(collection, embeddingService).healthCheck();
    }

    /** Makes every plugin call reject with exactly `rejection`. */
    function failWith(rejection: unknown): void {
      usedPlugin(() => Promise.reject(rejection));
    }

    /** The context object of the n-th WARN (0-based). */
    function loggedContext(call = 0): Record<string, unknown> {
      const context = warn.mock.calls[call]?.[1];
      if (!context) throw new Error(`WARN call ${call} carried no context`);
      return context;
    }

    function errorWithCode(message: string, code: unknown): Error {
      return Object.assign(new Error(message), { code });
    }

    beforeEach(() => {
      warn = spyOnWarn();
    });

    afterEach(() => {
      warn.mockRestore();
    });

    describe('controls: nothing to log', () => {
      // Without its own reset a control inherits the module-level de-dup table
      // from whatever ran before it. A WARN from the never-initialised branch
      // (which an earlier case does not spy on) would then be recorded there,
      // the control's probes would land inside the 60 s window, be suppressed
      // and `warn` would never be called: the control would pass vacuously.
      beforeEach(() => {
        resetHealthCheckWarnDedupe();
      });

      test('a successful probe resolves true and logs nothing', async () => {
        useToolMap({
          collection_stats: pluginOk({ exists: true, pointsCount: 0 }),
        });

        await expect(probe()).resolves.toBe(true);

        expect(warn).not.toHaveBeenCalled();
      });

      test('a never-initialised registry resolves false and logs nothing', async () => {
        clearPluginStub();

        await expect(probe()).resolves.toBe(false);
        await expect(probe()).resolves.toBe(false);

        expect(warn).not.toHaveBeenCalled();
      });

      test('a never-initialised registry logs nothing for repeated probes of two collections', async () => {
        clearPluginStub();

        await expect(probe('things')).resolves.toBe(false);
        await expect(probe('things')).resolves.toBe(false);
        await expect(probe('other-things')).resolves.toBe(false);
        await expect(probe('other-things')).resolves.toBe(false);

        expect(warn).not.toHaveBeenCalled();
      });
    });

    describe('when the probe fails', () => {
      beforeEach(() => {
        resetHealthCheckWarnDedupe();
      });

      test('a failing stats call resolves false and logs one WARN with the collection, errorName and message', async () => {
        useToolMap({ collection_stats: pluginFail('boom') });

        await expect(probe()).resolves.toBe(false);

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0][0]).toBe(WARN_MESSAGE);
        // toStrictEqual: errorCode and suppressed are OMITTED, not undefined.
        expect(loggedContext()).toStrictEqual({
          collection: 'things',
          errorName: 'Error',
          message: 'boom',
        });
      });

      test('the WARN names the collection of the service that was probed', async () => {
        useToolMap({ collection_stats: pluginFail('boom') });

        await probe('capabilities');

        expect(loggedContext().collection).toBe('capabilities');
      });

      test('a tool-level failure is logged with the plugin error text', async () => {
        useToolMap({
          collection_stats: toolResult({
            success: false,
            error: 'point id malformed',
          }),
        });

        await expect(probe()).resolves.toBe(false);

        expect(warn).toHaveBeenCalledTimes(1);
        expect(loggedContext()).toStrictEqual({
          collection: 'things',
          errorName: 'Error',
          message: 'point id malformed',
        });
      });

      test('the logged message is a sanitised excerpt: one line, redacted, at most 200 characters', async () => {
        failWith(
          new Error(`first line\nsecond line token=${SECRET}\n${'p'.repeat(500)}`)
        );

        await expect(probe()).resolves.toBe(false);

        expect(warn).toHaveBeenCalledTimes(1);
        const message = loggedContext().message as string;
        expect(message).toContain('first line second line token=***');
        expect(message).not.toContain(SECRET);
        expect(message).not.toMatch(/[\n\r\t]/);
        expect(message.length).toBeLessThanOrEqual(200);
        expect(message.endsWith('...(truncated)')).toBe(true);
      });

      test('the context carries nothing beyond the documented fields (no raw error, no stack)', async () => {
        failWith(errorWithCode('boom', 'ECONNRESET'));

        await probe();

        expect(Object.keys(loggedContext()).sort()).toEqual([
          'collection',
          'errorCode',
          'errorName',
          'message',
        ]);
      });

      test('a logger that throws does not make healthCheck reject, and a later failure still logs', async () => {
        warn.mockImplementationOnce(() => {
          throw new Error('logger exploded');
        });
        failWith(new Error('first failure'));

        await expect(probe()).resolves.toBe(false);
        expect(warn).toHaveBeenCalledTimes(1); // it tried to log, and threw

        failWith(new Error('second failure'));
        await expect(probe()).resolves.toBe(false);

        expect(warn).toHaveBeenCalledTimes(2);
        expect(loggedContext(1).message).toBe('second failure');
      });

      describe('errorName and errorCode', () => {
        test('errorName is the name of an Error subclass', async () => {
          failWith(new TypeError('fetch failed'));

          await probe();

          expect(loggedContext()).toStrictEqual({
            collection: 'things',
            errorName: 'TypeError',
            message: 'fetch failed',
          });
        });

        test('errorName is the name property of a custom Error', async () => {
          const custom = new Error('plugin said no');
          custom.name = 'PluginClientError';
          failWith(custom);

          await probe();

          expect(loggedContext().errorName).toBe('PluginClientError');
        });

        // GitHub issue #520: error.name is writable, so the line bounds it like the text.
        test('a long, multi-line, credential-shaped name is cut, on one line and redacted (#520)', async () => {
          failWith(longCredentialNamedError());

          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(1);
          expect(isBoundedHostileName(loggedContext().errorName)).toBe(true);
          expect(JSON.stringify(loggedContext())).not.toContain('CREDENTIAL-520');
        });

        test('an Error whose name getter throws is named Error and still logs one WARN (#520)', async () => {
          failWith(throwingNameError());

          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(1);
          expect(loggedContext()).toStrictEqual({ collection: 'things', errorName: 'Error', message: 'boom' });
        });

        // GitHub issue #534: errorCodeOf read `code` and `cause` without a guard, so these rejections threw out of
        // logHealthCheckFailure and no line was written at all.
        test('a revoked-proxy rejection still logs one bounded WARN, named by its type (#534)', async () => {
          const { proxy, revoke } = Proxy.revocable({}, {});
          revoke();
          failWith(proxy);

          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn.mock.calls[0][0]).toBe(WARN_MESSAGE);
          expect(loggedContext()).toStrictEqual({ collection: 'things', errorName: 'object', message: '[unprintable error]' });
        });

        test.each(['code', 'cause'])('an Error whose `%s` getter throws still logs one WARN without an errorCode (#534)', async (property) => {
          const error = new Error('boom');
          Object.defineProperty(error, property, {
            get: () => {
              throw new Error(`${property} getter`);
            },
          });
          failWith(error);

          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(1);
          expect(loggedContext()).toStrictEqual({ collection: 'things', errorName: 'Error', message: 'boom' });
        });

        test('a code found before a throwing cause getter is still logged (#534)', async () => {
          const error = errorWithCode('boom', 'ECONNRESET');
          Object.defineProperty(error, 'cause', {
            get: () => {
              throw new Error('cause getter');
            },
          });
          failWith(error);

          await probe();

          expect(loggedContext().errorCode).toBe('ECONNRESET');
        });

        // GitHub issue #534 (review CR-001): the code is the one other field a rejection controls, so it is bounded,
        // on one line and redacted like the name and the text, in the line and in the dedup key.
        test('a long, multi-line, credential-shaped code is cut, on one line and redacted (#534)', async () => {
          failWith(errorWithCode('boom', `E_FIRST\nsecond password=hunter2 https://user:CREDENTIAL-534@host.example/x ${'x'.repeat(100_000)}`));

          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(1);
          const { errorCode } = loggedContext();
          expect(typeof errorCode).toBe('string');
          expect((errorCode as string).length).toBeLessThanOrEqual(MAX_LOGGED_ERROR_NAME_LENGTH);
          expect(errorCode).not.toMatch(/[\r\n]/);
          expect(errorCode as string).toMatch(/^E_FIRST /);
          expect(JSON.stringify(loggedContext())).not.toContain('hunter2');
          expect(JSON.stringify(loggedContext())).not.toContain('CREDENTIAL-534');
        });

        test('a credential-shaped code on a cause is bounded and redacted too (#534)', async () => {
          const error = new Error('boom', { cause: { code: `E_CAUSE token=CREDENTIAL-534 ${'y'.repeat(5000)}` } });
          failWith(error);

          await probe();

          const { errorCode } = loggedContext();
          expect((errorCode as string).length).toBeLessThanOrEqual(MAX_LOGGED_ERROR_NAME_LENGTH);
          expect(JSON.stringify(loggedContext())).not.toContain('CREDENTIAL-534');
        });

        test('two long codes equal after the bound deduplicate to one WARN (#534)', async () => {
          failWith(errorWithCode('boom', `E_SAME ${'a'.repeat(1000)}1`));
          await probe();
          failWith(errorWithCode('boom', `E_SAME ${'a'.repeat(1000)}2`));
          await probe();

          expect(warn).toHaveBeenCalledTimes(1);
        });

        test('a hostile code with a throwing cause getter still logs one bounded WARN (#534)', async () => {
          const error = errorWithCode('boom', `E_HOSTILE\npassword=hunter2 ${'z'.repeat(5000)}`);
          Object.defineProperty(error, 'cause', {
            get: () => {
              throw new Error('cause getter');
            },
          });
          failWith(error);

          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(1);
          expect((loggedContext().errorCode as string).length).toBeLessThanOrEqual(MAX_LOGGED_ERROR_NAME_LENGTH);
          expect(JSON.stringify(loggedContext())).not.toContain('hunter2');
        });

        test('a name of the maximum length is logged whole (#520)', async () => {
          const named = new Error('boom');
          named.name = 'N'.repeat(MAX_LOGGED_ERROR_NAME_LENGTH);
          failWith(named);

          await probe();

          expect(loggedContext().errorName).toBe(named.name);
        });

        test('errorCode is error.code when it is a string', async () => {
          failWith(errorWithCode('read failed', 'ECONNRESET'));

          await probe();

          expect(loggedContext()).toStrictEqual({
            collection: 'things',
            errorName: 'Error',
            errorCode: 'ECONNRESET',
            message: 'read failed',
          });
        });

        test('errorCode falls back to error.cause.code when error.code is absent', async () => {
          failWith(
            new Error('fetch failed', {
              cause: errorWithCode('other side closed', 'UND_ERR_SOCKET'),
            })
          );

          await probe();

          expect(loggedContext().errorCode).toBe('UND_ERR_SOCKET');
        });

        test('error.code wins over error.cause.code', async () => {
          failWith(
            Object.assign(
              new Error('boom', {
                cause: errorWithCode('inner', 'UND_ERR_SOCKET'),
              }),
              { code: 'ECONNRESET' }
            )
          );

          await probe();

          expect(loggedContext().errorCode).toBe('ECONNRESET');
        });

        // The cause chain is walked to a bounded depth of 3 (error.code, else
        // error.cause.code, else error.cause.cause.code), strings only.
        test('errorCode is found two causes down, as for a PluginClientError wrapping an undici failure', async () => {
          failWith(
            new Error('Failed to communicate with plugin', {
              cause: Object.assign(new TypeError('fetch failed'), {
                cause: Object.assign(new Error('other side closed'), {
                  code: 'UND_ERR_SOCKET',
                }),
              }),
            })
          );

          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(1);
          expect(loggedContext()).toStrictEqual({
            collection: 'things',
            errorName: 'Error',
            errorCode: 'UND_ERR_SOCKET',
            message: 'Failed to communicate with plugin',
          });
        });

        test.each([4, 5])(
          'errorCode is NOT found when the only code is on level %i of the cause chain (the walk stops at 3)',
          async levels => {
            let error: Error = errorWithCode('innermost', 'TOO_DEEP');
            for (let level = levels - 1; level >= 1; level--) {
              error = new Error(`level ${level}`, { cause: error });
            }
            failWith(error);

            await expect(probe()).resolves.toBe(false);

            expect(warn).toHaveBeenCalledTimes(1);
            expect(loggedContext()).toStrictEqual({
              collection: 'things',
              errorName: 'Error',
              message: 'level 1',
            });
          }
        );

        test('a cyclic cause chain with no code anywhere neither hangs nor yields an errorCode', async () => {
          const a = new Error('a');
          const b = new Error('b');
          a.cause = b;
          b.cause = a;
          failWith(a);

          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(1);
          expect(loggedContext()).toStrictEqual({
            collection: 'things',
            errorName: 'Error',
            message: 'a',
          });
        });

        test.each([
          ['a numeric error.code', errorWithCode('boom', 42)],
          ['an object error.code', errorWithCode('boom', { nested: 'x' })],
          [
            'a numeric error.cause.code',
            new Error('boom', { cause: errorWithCode('inner', 42) }),
          ],
          ['no code anywhere', new Error('boom')],
        ])('errorCode is omitted (not undefined) for %s', async (_label, error) => {
          failWith(error);

          await expect(probe()).resolves.toBe(false);

          expect(loggedContext()).toStrictEqual({
            collection: 'things',
            errorName: 'Error',
            message: 'boom',
          });
        });
      });

      describe('a rejection that is not an Error', () => {
        test.each([
          ['a string', 'weird failure', 'string', 'weird failure'],
          ['undefined', undefined, 'undefined', 'undefined'],
          ['null', null, 'object', 'null'],
          ['a plain object', { reason: 'nope' }, 'object', '[object Object]'],
          ['a number', 503, 'number', '503'],
        ])(
          '%s still resolves false and logs one WARN, with typeof as the errorName',
          async (_label, rejection, errorName, message) => {
            failWith(rejection);

            await expect(probe()).resolves.toBe(false);

            expect(warn).toHaveBeenCalledTimes(1);
            expect(warn.mock.calls[0][0]).toBe(WARN_MESSAGE);
            expect(loggedContext()).toStrictEqual({
              collection: 'things',
              errorName,
              message,
            });
          }
        );

        test('a rejection that cannot be converted to a string (no prototype) still resolves false and logs one WARN with a placeholder', async () => {
          failWith(Object.create(null));

          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(1);
          expect(warn.mock.calls[0][0]).toBe(WARN_MESSAGE);
          expect(loggedContext()).toStrictEqual({
            collection: 'things',
            errorName: 'object',
            message: '[unprintable error]',
          });
        });
      });

      describe('de-duplication: one line per distinct logged diagnostic per 60 s', () => {
        const T0 = new Date('2026-01-01T00:00:00.000Z');

        beforeEach(() => {
          vi.useFakeTimers();
          vi.setSystemTime(T0);
        });

        afterEach(() => {
          vi.useRealTimers();
        });

        /** Fails the probe with the n-th distinct diagnostic. */
        async function logDiagnostic(n: number): Promise<void> {
          failWith(new Error(`diagnostic ${n}`));
          await expect(probe()).resolves.toBe(false);
        }

        test('identical failures within 60 s give one WARN, and every call still resolves false', async () => {
          failWith(new Error('boom'));

          const results = [await probe()]; // t0: logged
          // Probes at t0 + 1 ms, 1 s, 30 s and 59.999 s, all inside the window.
          for (const stepMs of [1, 999, 29_000, 29_999]) {
            vi.advanceTimersByTime(stepMs);
            results.push(await probe());
          }

          expect(results).toEqual([false, false, false, false, false]);
          expect(warn).toHaveBeenCalledTimes(1);
        });

        test('the state is shared by service instances, as the version tool builds a new one per request', async () => {
          failWith(new Error('boom'));

          await probe();
          await probe();
          await probe();

          expect(warn).toHaveBeenCalledTimes(1);
        });

        test('a different message logs at once', async () => {
          failWith(new Error('boom'));
          await probe();
          failWith(new Error('bang'));
          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(2);
          expect(loggedContext(0).message).toBe('boom');
          expect(loggedContext(1).message).toBe('bang');
        });

        test('equal hostile names deduplicate to one WARN each, keyed on the bounded name (#520)', async () => {
          failWith(longCredentialNamedError());
          await probe();
          failWith(longCredentialNamedError());
          await probe();
          failWith(throwingNameError());
          await probe();
          failWith(throwingNameError());
          await probe();

          // One line for the hostile name, one for the throwing getter (named Error); the repeats are suppressed.
          expect(warn).toHaveBeenCalledTimes(2);
          expect(isBoundedHostileName(loggedContext(0).errorName)).toBe(true);
          expect(loggedContext(1).errorName).toBe('Error');
        });

        test('a different errorName logs at once', async () => {
          failWith(new Error('boom'));
          await probe();
          failWith(new TypeError('boom'));
          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(2);
          expect(loggedContext(0).errorName).toBe('Error');
          expect(loggedContext(1).errorName).toBe('TypeError');
        });

        test('a different errorCode logs at once', async () => {
          failWith(errorWithCode('boom', 'ECONNRESET'));
          await probe();
          failWith(errorWithCode('boom', 'ECONNREFUSED'));
          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(2);
          expect(loggedContext(0).errorCode).toBe('ECONNRESET');
          expect(loggedContext(1).errorCode).toBe('ECONNREFUSED');
        });

        test('a failure with a code after the same failure without one logs at once', async () => {
          failWith(new Error('boom'));
          await probe();
          failWith(errorWithCode('boom', 'ECONNRESET'));
          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(2);
        });

        test('a different collection logs at once, and each collection is then de-duplicated on its own', async () => {
          failWith(new Error('boom'));

          await probe('things');
          await probe('capabilities');
          await probe('things');
          await probe('capabilities');

          expect(warn).toHaveBeenCalledTimes(2);
          expect(loggedContext(0).collection).toBe('things');
          expect(loggedContext(1).collection).toBe('capabilities');
        });

        test('errors with the same name, code and first 200 characters but different suffixes are coalesced', async () => {
          failWith(new Error(`${'x'.repeat(300)}A`));
          await probe();
          failWith(new Error(`${'x'.repeat(300)}B`));
          await expect(probe()).resolves.toBe(false);

          // The identity is the LOGGED diagnostic (the stated bound of the
          // promise): both raw failures log the same truncated excerpt.
          expect(warn).toHaveBeenCalledTimes(1);
          expect(loggedContext().message).toBe(`${'x'.repeat(186)}...(truncated)`);

          vi.advanceTimersByTime(60_000);
          failWith(new Error(`${'x'.repeat(300)}C`));
          await probe();

          expect(warn).toHaveBeenCalledTimes(2);
          expect(loggedContext(1).suppressed).toBe(1);
        });

        test('two secret values that redact to the same text are the same diagnostic', async () => {
          failWith(new Error('upstream rejected token=fake-secret-value-AAA'));
          await probe();
          failWith(new Error('upstream rejected token=fake-secret-value-BBB'));
          await probe();

          expect(warn).toHaveBeenCalledTimes(1);
          expect(loggedContext().message).toBe('upstream rejected token=***');
        });

        test('after 60 s the same diagnostic logs again with the number suppressed in between', async () => {
          failWith(new Error('boom'));

          await probe(); // t0: logged
          vi.advanceTimersByTime(1_000);
          await probe(); // suppressed
          vi.advanceTimersByTime(29_000);
          await probe(); // suppressed
          vi.advanceTimersByTime(29_999);
          await probe(); // t0 + 59.999 s: still inside the window, suppressed
          expect(warn).toHaveBeenCalledTimes(1);

          vi.advanceTimersByTime(1);
          await expect(probe()).resolves.toBe(false); // t0 + 60 s: logs again

          expect(warn).toHaveBeenCalledTimes(2);
          expect(loggedContext(1)).toStrictEqual({
            collection: 'things',
            errorName: 'Error',
            message: 'boom',
            suppressed: 3,
          });
        });

        test('suppressed is omitted when nothing was suppressed in between', async () => {
          failWith(new Error('boom'));

          await probe();
          vi.advanceTimersByTime(60_000);
          await probe();

          expect(warn).toHaveBeenCalledTimes(2);
          expect(loggedContext(1)).toStrictEqual({
            collection: 'things',
            errorName: 'Error',
            message: 'boom',
          });
        });

        test('the suppressed count restarts after each line', async () => {
          failWith(new Error('boom'));

          await probe(); // t0: logged
          await probe(); // suppressed
          await probe(); // suppressed
          vi.advanceTimersByTime(60_000);
          await probe(); // logged, suppressed: 2
          vi.advanceTimersByTime(10_000);
          await probe(); // suppressed
          vi.advanceTimersByTime(50_000);
          await probe(); // logged, suppressed: 1 (not 3)

          expect(warn).toHaveBeenCalledTimes(3);
          expect(loggedContext(1).suppressed).toBe(2);
          expect(loggedContext(2).suppressed).toBe(1);
        });

        test('the window runs from the last logged line, not from the last failure', async () => {
          failWith(new Error('boom'));

          await probe(); // t0: logged
          vi.advanceTimersByTime(59_000);
          await probe(); // suppressed, and does NOT extend the window
          vi.advanceTimersByTime(2_000);
          await probe(); // t0 + 61 s: logs

          expect(warn).toHaveBeenCalledTimes(2);
          expect(loggedContext(1).suppressed).toBe(1);
        });

        test('a re-log after the window carries the suppressed count, and the next line after that carries none', async () => {
          failWith(new Error('boom'));

          await probe(); // t0: logged
          await probe(); // suppressed
          await probe(); // suppressed
          vi.advanceTimersByTime(60_000);
          await probe(); // logs again, suppressed: 2
          vi.advanceTimersByTime(60_000);
          await probe(); // logs again, nothing suppressed since the last line

          expect(warn).toHaveBeenCalledTimes(3);
          expect(loggedContext(1).suppressed).toBe(2);
          expect(loggedContext(2)).toStrictEqual({
            collection: 'things',
            errorName: 'Error',
            message: 'boom',
          });
        });

        // CR-001. The clock is Date.now(), so an NTP or VM clock correction can
        // move it backwards. Behaviour: any negative elapsed time is treated as
        // outside the window, so the identical failure logs at once and the
        // window restarts from the new, stepped time. Otherwise the line would
        // stay suppressed until the clock caught up with the old timestamp, far
        // longer than the 60 s the design promises.
        describe('when the clock steps backwards', () => {
          /** Moves the fake clock to `offsetMs` relative to T0, without advancing timers. */
          function stepClockTo(offsetMs: number): void {
            vi.setSystemTime(new Date(T0.getTime() + offsetMs));
          }

          test('an identical failure after a 10 minute backwards step logs at once, and nothing was suppressed before it', async () => {
            failWith(new Error('boom'));

            await probe(); // T0: logged
            stepClockTo(-10 * 60_000);
            await expect(probe()).resolves.toBe(false);

            expect(warn).toHaveBeenCalledTimes(2);
            // toStrictEqual: nothing was suppressed before the step, so the
            // line must not carry `suppressed` (a negative elapsed time is not
            // counted as a suppressed hit).
            expect(loggedContext(1)).toStrictEqual({
              collection: 'things',
              errorName: 'Error',
              message: 'boom',
            });
          });

          test('after a 10 minute backwards step the window runs from the stepped time: 59,999 ms is suppressed, 60,000 ms logs', async () => {
            failWith(new Error('boom'));

            await probe(); // T0: logged
            stepClockTo(-10 * 60_000);
            await probe(); // stepped time: logs, the window restarts here
            expect(warn).toHaveBeenCalledTimes(2);

            vi.advanceTimersByTime(59_999);
            await probe(); // 59,999 ms after the stepped time: suppressed
            expect(warn).toHaveBeenCalledTimes(2);

            vi.advanceTimersByTime(1);
            await expect(probe()).resolves.toBe(false); // 60,000 ms: logs
            expect(warn).toHaveBeenCalledTimes(3);
            expect(loggedContext(2).suppressed).toBe(1);
          });

          test('a backwards step smaller than the window also logs at once and restarts the window from the new time', async () => {
            failWith(new Error('boom'));

            await probe(); // T0: logged
            stepClockTo(-5_000);
            await expect(probe()).resolves.toBe(false); // elapsed is -5 s: outside the window
            expect(warn).toHaveBeenCalledTimes(2);

            vi.advanceTimersByTime(59_999);
            await probe(); // 59,999 ms after the stepped time: suppressed
            expect(warn).toHaveBeenCalledTimes(2);

            vi.advanceTimersByTime(1);
            await probe(); // 60,000 ms after the stepped time: logs
            expect(warn).toHaveBeenCalledTimes(3);
          });

          test('hits suppressed before the step are reported on the line right after it, and the next line carries none', async () => {
            failWith(new Error('boom'));

            await probe(); // T0: logged
            await probe(); // suppressed
            vi.advanceTimersByTime(1_000);
            await probe(); // suppressed
            expect(warn).toHaveBeenCalledTimes(1);

            stepClockTo(-10 * 60_000);
            await expect(probe()).resolves.toBe(false); // logs, suppressed: 2
            expect(warn).toHaveBeenCalledTimes(2);
            expect(loggedContext(1)).toStrictEqual({
              collection: 'things',
              errorName: 'Error',
              message: 'boom',
              suppressed: 2,
            });

            vi.advanceTimersByTime(60_000);
            await probe(); // logs again, nothing suppressed since the last line
            expect(warn).toHaveBeenCalledTimes(3);
            expect(loggedContext(2)).toStrictEqual({
              collection: 'things',
              errorName: 'Error',
              message: 'boom',
            });
          });
        });

        test('when the table is full the oldest diagnostic by last-logged order is evicted, and a diagnostic logged again counts as the newest', async () => {
          await logDiagnostic(0); // t0
          vi.advanceTimersByTime(30_000);
          for (let n = 1; n <= 99; n++) {
            await logDiagnostic(n); // t0 + 30 s: the table is now full (100)
          }
          vi.advanceTimersByTime(30_000);
          await logDiagnostic(0); // t0 + 60 s: its window is over, it logs again and is now the newest
          await logDiagnostic(100); // a new diagnostic with the table full: evicts diagnostic 1
          expect(warn).toHaveBeenCalledTimes(102);

          // Still remembered and inside their window: suppressed, nothing logged.
          for (const n of [0, 2, 99, 100]) {
            await logDiagnostic(n);
          }
          expect(warn).toHaveBeenCalledTimes(102);

          // Diagnostic 1 was the oldest by last-logged order: it was evicted, so
          // it logs again at once, as a new diagnostic with no suppressed count.
          await logDiagnostic(1);
          expect(warn).toHaveBeenCalledTimes(103);
          expect(loggedContext(102)).toStrictEqual({
            collection: 'things',
            errorName: 'Error',
            message: 'diagnostic 1',
          });
        });

        test('a diagnostic logged again becomes the newest even while the table is not yet full', async () => {
          await logDiagnostic(0); // t0
          vi.advanceTimersByTime(30_000);
          for (let n = 1; n <= 98; n++) {
            await logDiagnostic(n); // t0 + 30 s: 99 entries, one short of full
          }
          vi.advanceTimersByTime(30_000);
          await logDiagnostic(0); // t0 + 60 s: logs again and is now the newest
          await logDiagnostic(99); // the table is now full (100)
          await logDiagnostic(100); // new with the table full: evicts the oldest, diagnostic 1
          expect(warn).toHaveBeenCalledTimes(102);

          // Remembered and inside their window: suppressed, nothing logged.
          for (const n of [0, 2, 98, 99, 100]) {
            await logDiagnostic(n);
          }
          expect(warn).toHaveBeenCalledTimes(102);

          // Evicted: logs again at once.
          await logDiagnostic(1);
          expect(warn).toHaveBeenCalledTimes(103);
        });

        test('logging an already-known diagnostic again never evicts another one: the table does not grow', async () => {
          await logDiagnostic(0); // t0
          await logDiagnostic(0); // suppressed once: diagnostic 0 now holds a count of 1
          for (let n = 1; n <= 99; n++) {
            await logDiagnostic(n); // 100 entries, the table is full
          }
          vi.advanceTimersByTime(60_000);

          await logDiagnostic(50); // known, window over: logs again, must not evict diagnostic 0
          expect(warn).toHaveBeenCalledTimes(101);

          await logDiagnostic(0); // window over: logs, and still carries its count of 1
          expect(warn).toHaveBeenCalledTimes(102);
          expect(loggedContext(101)).toStrictEqual({
            collection: 'things',
            errorName: 'Error',
            message: 'diagnostic 0',
            suppressed: 1,
          });
        });

        test('the table is bounded at 100 entries: the oldest diagnostic is dropped and logs again at once', async () => {
          for (let i = 0; i <= 100; i++) {
            failWith(new Error(`distinct failure ${i}`));
            await expect(probe()).resolves.toBe(false);
          }
          expect(warn).toHaveBeenCalledTimes(101);

          // The newest, a middle one and the 100th entry from the newest are
          // still remembered: suppressed, nothing logged.
          for (const i of [100, 50, 1]) {
            failWith(new Error(`distinct failure ${i}`));
            await expect(probe()).resolves.toBe(false);
          }
          expect(warn).toHaveBeenCalledTimes(101);

          // The oldest was dropped to stay within 100: it is a new diagnostic
          // again, logs at once and carries no suppressed count.
          failWith(new Error('distinct failure 0'));
          await expect(probe()).resolves.toBe(false);

          expect(warn).toHaveBeenCalledTimes(102);
          expect(loggedContext(101)).toStrictEqual({
            collection: 'things',
            errorName: 'Error',
            message: 'distinct failure 0',
          });
        });
      });
    });
  });

  describe('storeData', () => {
    test('stores the subclass payload plus searchText/hasEmbedding under the extracted id', async () => {
      useToolMap({ vector_store: pluginOk(undefined) });
      const { embeddingService, generateEmbedding } = createEmbeddingStub({
        embedding: [1, 2, 3],
      });
      const service = new TestVectorService('things', embeddingService);

      await service.storeData({ id: 'id-1', name: 'alpha', tags: ['x', 'y'] });

      expect(generateEmbedding).toHaveBeenCalledWith('alpha x y');
      expect(invokeToolOnPlugin).toHaveBeenCalledWith(
        'agentic-tools',
        'vector_store',
        {
          collection: 'things',
          id: 'id-1',
          embedding: [1, 2, 3],
          payload: {
            name: 'alpha',
            tags: ['x', 'y'],
            searchText: 'alpha x y',
            hasEmbedding: true,
          },
        }
      );
    });

    test('throws without calling the plugin when the embedding service is unavailable', async () => {
      usedPlugin(() => pluginOk(undefined));
      const { embeddingService } = createEmbeddingStub({ available: false });
      const service = new TestVectorService('things', embeddingService);

      await expect(
        service.storeData({ id: 'id-1', name: 'alpha', tags: [] })
      ).rejects.toThrow('Embedding service not available');
      expect(invokeToolOnPlugin).not.toHaveBeenCalled();
    });

    test('wraps an embedding-generation failure with a clear message and preserves the cause', async () => {
      usedPlugin(() => pluginOk(undefined));
      const cause = new Error('rate limited');
      const { embeddingService } = createEmbeddingStub({
        generateError: cause,
      });
      const service = new TestVectorService('things', embeddingService);

      await expect(
        service.storeData({ id: 'id-1', name: 'alpha', tags: [] })
      ).rejects.toThrow('Embedding generation failed: rate limited');
      expect(invokeToolOnPlugin).not.toHaveBeenCalled();
    });
  });

  describe('searchData', () => {
    const semanticHit = {
      id: 'a',
      score: 0.8,
      payload: { name: 'alpha', tags: [] },
    };
    const keywordHit = {
      id: 'b',
      score: 0.6,
      payload: { name: 'beta', tags: [] },
    };

    test('combines semantic and keyword hits, halves each score and stamps the match type', async () => {
      useToolMap({
        vector_search: pluginOk([semanticHit]),
        vector_search_keywords: pluginOk([keywordHit]),
      });
      const { embeddingService } = createEmbeddingStub();
      const service = new TestVectorService('things', embeddingService);

      const results = await service.searchData('alpha beta');

      expect(results).toHaveLength(2);
      expect(results[0]).toMatchObject({ score: 0.4, matchType: 'semantic' });
      expect(results[1]).toMatchObject({ score: 0.3, matchType: 'keyword' });
      expect(results[0].data.id).toBe('a');
      expect(results[1].data.id).toBe('b');
    });

    test('a document hit by both searches becomes a hybrid match with the summed score', async () => {
      useToolMap({
        vector_search: pluginOk([semanticHit]),
        vector_search_keywords: pluginOk([{ ...semanticHit, score: 0.4 }]),
      });
      const { embeddingService } = createEmbeddingStub();
      const service = new TestVectorService('things', embeddingService);

      const results = await service.searchData('alpha query');

      expect(results).toHaveLength(1);
      // 0.8 * 0.5 (semantic) + 0.4 * 0.5 (keyword) = 0.6
      expect(results[0].score).toBeCloseTo(0.6);
      expect(results[0].matchType).toBe('hybrid');
    });

    test('a hybrid score is capped at 1.0', async () => {
      useToolMap({
        vector_search: pluginOk([{ ...semanticHit, score: 1.9 }]),
        vector_search_keywords: pluginOk([{ ...semanticHit, score: 1.9 }]),
      });
      const { embeddingService } = createEmbeddingStub();
      const service = new TestVectorService('things', embeddingService);

      const results = await service.searchData('alpha query');

      expect(results[0].score).toBe(1.0);
    });

    test('results below the score threshold are dropped and the rest are limit-capped, best first', async () => {
      useToolMap({
        vector_search: pluginOk([
          { id: 'high', score: 0.9, payload: { name: 'high', tags: [] } },
          { id: 'mid', score: 0.5, payload: { name: 'mid', tags: [] } },
          { id: 'low', score: 0.02, payload: { name: 'low', tags: [] } },
        ]),
        vector_search_keywords: pluginOk([]),
      });
      const { embeddingService } = createEmbeddingStub();
      const service = new TestVectorService('things', embeddingService);

      const results = await service.searchData('alpha query', {
        limit: 2,
        scoreThreshold: 0.2,
      });

      expect(results.map((r: BaseSearchResult<TestData>) => r.data.id)).toEqual(
        ['high', 'mid']
      );
    });

    test('requests double the limit as candidates and forwards the caller filter to both searches', async () => {
      useToolMap({
        vector_search: pluginOk([]),
        vector_search_keywords: pluginOk([]),
      });
      const { embeddingService } = createEmbeddingStub();
      const service = new TestVectorService('things', embeddingService);
      const filter = { must: [{ key: 'kind', match: { value: 'Deployment' } }] };

      await service.searchData('alpha query', { limit: 5, filter });

      const [, , semanticArgs] = invokeToolOnPlugin.mock.calls[0];
      const [, , keywordArgs] = invokeToolOnPlugin.mock.calls[1];
      expect(semanticArgs).toMatchObject({ limit: 10, filter });
      expect(keywordArgs).toMatchObject({
        limit: 10,
        filter,
        keywords: ['alpha', 'query'],
      });
    });

    test('returns [] without touching the plugin when the query has no keyword longer than two characters', async () => {
      usedPlugin(() => pluginOk([]));
      const { embeddingService } = createEmbeddingStub();
      const service = new TestVectorService('things', embeddingService);

      await expect(service.searchData('a of')).resolves.toEqual([]);
      expect(invokeToolOnPlugin).not.toHaveBeenCalled();
    });

    test('throws when the embedding service is unavailable — there is no keyword-only fallback', async () => {
      usedPlugin(() => pluginOk([]));
      const { embeddingService } = createEmbeddingStub({ available: false });
      const service = new TestVectorService('things', embeddingService);

      await expect(service.searchData('alpha')).rejects.toThrow(
        'Embedding service not available - cannot perform semantic search'
      );
      expect(invokeToolOnPlugin).not.toHaveBeenCalled();
    });

    test('wraps a plugin search failure as "Semantic search failed" rather than degrading silently', async () => {
      useToolMap({ vector_search: pluginFail('index corrupt') });
      const { embeddingService } = createEmbeddingStub();
      const service = new TestVectorService('things', embeddingService);

      await expect(service.searchData('alpha')).rejects.toThrow(
        'Semantic search failed: index corrupt'
      );
    });

    test('throws when the query embedding comes back empty', async () => {
      useToolMap({
        vector_search: pluginOk([]),
        vector_search_keywords: pluginOk([]),
      });
      const { embeddingService } = createEmbeddingStub({ embedding: null });
      const service = new TestVectorService('things', embeddingService);

      await expect(service.searchData('alpha')).rejects.toThrow(
        'Failed to generate query embedding for semantic search'
      );
    });
  });

  describe('getData / queryWithFilter / getAllData', () => {
    test('getData maps the payload and overwrites the id with the document id', async () => {
      useToolMap({
        vector_get: pluginOk({
          id: 'doc-1',
          payload: { name: 'alpha', tags: ['x'] },
        }),
      });
      const { embeddingService } = createEmbeddingStub();

      const data = await new TestVectorService(
        'things',
        embeddingService
      ).getData('doc-1');

      expect(data).toEqual({ id: 'doc-1', name: 'alpha', tags: ['x'] });
    });

    test('getData returns null when the document does not exist', async () => {
      useToolMap({ vector_get: pluginOk(null) });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).getData('missing')
      ).resolves.toBeNull();
    });

    test('queryWithFilter forwards the filter and default limit and maps every document', async () => {
      useToolMap({
        vector_query: pluginOk([
          { id: 'd1', payload: { name: 'a', tags: [] } },
          { id: 'd2', payload: { name: 'b', tags: [] } },
        ]),
      });
      const { embeddingService } = createEmbeddingStub();
      const filter = { must: [{ key: 'kind', match: { value: 'Service' } }] };

      const results = await new TestVectorService(
        'things',
        embeddingService
      ).queryWithFilter(filter);

      expect(invokeToolOnPlugin).toHaveBeenCalledWith(
        'agentic-tools',
        'vector_query',
        { collection: 'things', filter, limit: 100 }
      );
      expect(results.map(r => r.id)).toEqual(['d1', 'd2']);
    });

    test('getAllData defaults to a 10000 limit and honours an explicit one', async () => {
      useToolMap({ vector_list: pluginOk([]) });
      const { embeddingService } = createEmbeddingStub();
      const service = new TestVectorService('things', embeddingService);

      await service.getAllData();
      await service.getAllData(5);

      expect(invokeToolOnPlugin.mock.calls[0][2]).toMatchObject({
        limit: 10000,
      });
      expect(invokeToolOnPlugin.mock.calls[1][2]).toMatchObject({ limit: 5 });
    });
  });

  describe('deleteData / deleteAllData', () => {
    test('deleteData targets the collection and id', async () => {
      useToolMap({ vector_delete: pluginOk(undefined) });
      const { embeddingService } = createEmbeddingStub();

      await new TestVectorService('things', embeddingService).deleteData('x');

      expect(invokeToolOnPlugin).toHaveBeenCalledWith(
        'agentic-tools',
        'vector_delete',
        { collection: 'things', id: 'x' }
      );
    });

    test('deleteAllData targets the collection only', async () => {
      useToolMap({ vector_delete_all: pluginOk(undefined) });
      const { embeddingService } = createEmbeddingStub();

      await new TestVectorService('things', embeddingService).deleteAllData();

      expect(invokeToolOnPlugin).toHaveBeenCalledWith(
        'agentic-tools',
        'vector_delete_all',
        { collection: 'things' }
      );
    });

    test('deleteData surfaces a plugin failure to the caller', async () => {
      useToolMap({ vector_delete: pluginFail('not found') });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).deleteData('x')
      ).rejects.toThrow('not found');
    });
  });

  describe('getDataCount', () => {
    test('uses collection_stats when available', async () => {
      useToolMap({ collection_stats: pluginOk({ pointsCount: 42 }) });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).getDataCount()
      ).resolves.toBe(42);
    });

    test('reports 0 when stats returns no pointsCount', async () => {
      useToolMap({ collection_stats: pluginOk({ exists: true }) });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).getDataCount()
      ).resolves.toBe(0);
    });

    test('falls back to counting getAllData when the stats call fails', async () => {
      useToolMap({
        collection_stats: pluginFail('stats unavailable'),
        vector_list: pluginOk([
          { id: 'd1', payload: { name: 'a', tags: [] } },
          { id: 'd2', payload: { name: 'b', tags: [] } },
        ]),
      });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).getDataCount()
      ).resolves.toBe(2);
    });
  });

  describe('getSearchMode', () => {
    test('reports semantic mode with the provider name when embeddings are available', () => {
      const { embeddingService } = createEmbeddingStub({
        status: {
          available: true,
          provider: 'openai',
          model: 'text-embedding-3-small',
          dimensions: 1536,
        },
      });

      expect(
        new TestVectorService('things', embeddingService).getSearchMode()
      ).toEqual({
        semantic: true,
        provider: 'openai',
        reason: 'Embedding service available',
      });
    });

    test('reports non-semantic mode and surfaces the status reason when embeddings are unavailable', () => {
      const { embeddingService } = createEmbeddingStub({
        status: {
          available: false,
          provider: null,
          reason: 'OPENAI_API_KEY not set',
        },
      });

      expect(
        new TestVectorService('things', embeddingService).getSearchMode()
      ).toEqual({
        semantic: false,
        provider: undefined,
        reason: 'OPENAI_API_KEY not set',
      });
    });
  });

  describe('plugin envelope error handling', () => {
    test('surfaces the message from a structured plugin error', async () => {
      useToolMap({ vector_get: pluginFail('connection refused') });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).getData('x')
      ).rejects.toThrow('connection refused');
    });

    test('rejects a missing/non-object tool result as invalid', async () => {
      useToolMap({ vector_get: toolResult(null) });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).getData('x')
      ).rejects.toThrow('Plugin tool vector_get returned invalid result');
    });

    test('surfaces a tool-level error string when the envelope succeeded but the tool did not', async () => {
      useToolMap({
        vector_get: toolResult({ success: false, error: 'point id malformed' }),
      });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).getData('x')
      ).rejects.toThrow('point id malformed');
    });

    test('falls back to the tool message when a failed tool result carries no error field', async () => {
      useToolMap({
        vector_get: toolResult({ success: false, message: 'nothing to do' }),
      });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).getData('x')
      ).rejects.toThrow('nothing to do');
    });

    test('falls back to a generic message when a failed tool result carries neither', async () => {
      useToolMap({ vector_get: toolResult({ success: false }) });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).getData('x')
      ).rejects.toThrow('Plugin tool vector_get failed');
    });

    test('a tool result without an explicit success flag is treated as successful', async () => {
      useToolMap({
        vector_get: toolResult({
          data: { id: 'doc-1', payload: { name: 'alpha', tags: [] } },
        }),
      });
      const { embeddingService } = createEmbeddingStub();

      await expect(
        new TestVectorService('things', embeddingService).getData('x')
      ).resolves.toMatchObject({ id: 'doc-1', name: 'alpha' });
    });
  });

  describe('constructor', () => {
    test('builds its own EmbeddingService when none is injected', () => {
      // No key configured in unit tests, so the real service constructs but
      // reports unavailable — enough to prove the default path is wired.
      const service = new TestVectorService('things');
      expect(service.getSearchMode()).toHaveProperty('semantic');
    });
  });
});
