/**
 * Request ids carry no per-process counter (GitHub issue #406, design D1).
 *
 * `mcp_`, `rest_` and `req_` ids each ended in a per-process counter. Two server replicas start their counters at 1, so in one
 * millisecond two pods minted the same id. `src/core/request-id.ts` now mints every id as `<prefix>_<ms>_<uuid>`; the three
 * call sites (`MCPServer`, `RestApiRouter`, `ErrorHandler`) mint through it.
 *
 * The helper is loaded with a dynamic import, from a path held in a variable and typed by a cast, as the integration test of
 * this change loads it: a missing module fails the tests that need it when they run, not the file when it loads, and the file
 * typechecks before the helper exists. Dynamic imports are also how a second server process is simulated: `vi.resetModules()`
 * gives the next import its own module instance, so no counter or other state is shared with the first.
 *
 * Positive cases: the shape, the length bound that keeps an id a legal Kubernetes label value, and the millisecond segment.
 * Negative cases: many ids in one frozen millisecond, and the same millisecond in several simulated processes, never repeat.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const HELPER_PATH = '../../../src/core/request-id.js';
type GenerateRequestId = (prefix: string) => string;

async function loadHelper(): Promise<{ generateRequestId: GenerateRequestId }> {
  return (await import(/* @vite-ignore */ HELPER_PATH)) as { generateRequestId: GenerateRequestId };
}

const FROZEN_MS = Date.parse('2031-01-02T03:04:05.678Z');
const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
/** A Kubernetes label value: at most 63 characters of `[A-Za-z0-9_.-]`, beginning and ending with an alphanumeric. */
const LABEL_VALUE = /^[A-Za-z0-9]([A-Za-z0-9_.-]{0,61}[A-Za-z0-9])?$/;
/** The longest id: `rest_` + 13 digits + `_` + 36 characters of UUID (design D1). */
const LONGEST_ID_LENGTH = 55;

function shapeOf(prefix: string, ms: number = FROZEN_MS): RegExp {
  return new RegExp(`^${prefix}_${ms}_${UUID_V4}$`);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: FROZEN_MS });
});

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock(HELPER_PATH);
  vi.resetModules();
});

describe('generateRequestId', () => {
  test.each(['mcp', 'rest', 'req', 'disp'])('mints %s ids as <prefix>_<milliseconds>_<uuid v4>', async (prefix) => {
    const { generateRequestId } = await loadHelper();

    expect(generateRequestId(prefix)).toMatch(shapeOf(prefix));
  });

  test('takes the millisecond segment from the clock at the moment of the call', async () => {
    const { generateRequestId } = await loadHelper();

    const first = generateRequestId('mcp');
    vi.setSystemTime(FROZEN_MS + 1);
    const second = generateRequestId('mcp');

    expect(first).toMatch(shapeOf('mcp', FROZEN_MS));
    expect(second).toMatch(shapeOf('mcp', FROZEN_MS + 1));
  });

  test.each(['mcp', 'rest', 'req', 'disp'])('keeps a %s id within the 55-character bound, a legal Kubernetes label value', async (prefix) => {
    const { generateRequestId } = await loadHelper();

    const id = generateRequestId(prefix);

    expect(id.length).toBeLessThanOrEqual(LONGEST_ID_LENGTH);
    expect(id.length).toBeLessThanOrEqual(63);
    expect(id).toMatch(LABEL_VALUE);
  });

  test.each(['rest', 'disp'])('the longest ids, a %s_ one among them, are exactly 55 characters', async (prefix) => {
    const { generateRequestId } = await loadHelper();

    expect(generateRequestId(prefix)).toHaveLength(LONGEST_ID_LENGTH);
  });

  test('a dispatch id with the prefix dispatch would be 59 characters, over the bound, which is why dispatchIntent mints disp ids (#433)', async () => {
    const { generateRequestId } = await loadHelper();

    expect(generateRequestId('dispatch')).toHaveLength(LONGEST_ID_LENGTH + 4);
  });

  test('mints no two equal ids in one frozen millisecond, 5000 of them in one process', async () => {
    const { generateRequestId } = await loadHelper();

    const ids = Array.from({ length: 5000 }, () => generateRequestId('mcp'));

    expect(new Set(ids).size).toBe(5000);
  });

  test('mints no two equal ids across several simulated processes at one clock reading, which counters starting at 1 would repeat', async () => {
    const minted: string[] = [];
    for (let replica = 0; replica < 5; replica++) {
      vi.resetModules();
      const { generateRequestId } = await loadHelper();
      // The first ids of a fresh process: a counter would give each of these the same last segment.
      minted.push(generateRequestId('mcp'), generateRequestId('mcp'));
    }

    expect(minted).toHaveLength(10);
    expect(new Set(minted).size).toBe(10);
    for (const id of minted) {
      expect(id).toMatch(shapeOf('mcp'));
    }
  });
});

describe('the three call sites', () => {
  /** A silent logger: the call sites under test log nothing the tests read. */
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() };

  async function restRequestId(): Promise<string> {
    const { RestApiRouter } = await import('../../../src/interfaces/rest-api');
    const { RestToolRegistry } = await import('../../../src/interfaces/rest-registry');
    const router = new RestApiRouter(new RestToolRegistry(logger), {} as never, logger);
    let text = '';
    const res = {
      setHeader: vi.fn(),
      writeHead: vi.fn(),
      end: (chunk?: string) => {
        text = chunk ?? '';
      },
    } as unknown as ServerResponse;
    // An unknown path is answered 404 with meta.requestId, the id the router minted for this request.
    await router.handleRequest({ method: 'GET', url: '/api/v1/no-such-route', headers: {} } as unknown as IncomingMessage, res, undefined);
    return (JSON.parse(text) as { meta: { requestId: string } }).meta.requestId;
  }

  async function mcpRequestId(): Promise<string> {
    process.env.ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || 'test-key-not-used';
    const { MCPServer } = await import('../../../src/interfaces/mcp');
    const { NlpMs } = await import('../../../src/core');
    const server = new MCPServer(new NlpMs(), { name: 'nlp-ms-test', version: '0.0.0-test', description: 'test', port: 0, host: '127.0.0.1' });
    // The method is private and is how every tool call of the server mints its requestId.
    return (server as unknown as { generateRequestId(): string }).generateRequestId();
  }

  async function errorHandlerRequestId(): Promise<string> {
    const { ErrorHandler } = await import('../../../src/core/error-handling');
    return ErrorHandler.generateRequestId();
  }

  const CALL_SITES: Array<[string, string, () => Promise<string>]> = [
    ['RestApiRouter', 'rest', restRequestId],
    ['MCPServer', 'mcp', mcpRequestId],
    ['ErrorHandler', 'req', errorHandlerRequestId],
  ];

  describe.each(CALL_SITES)('%s', (_site, prefix, mint) => {
    test(`mints ${prefix}_<milliseconds>_<uuid v4> ids`, async () => {
      expect(await mint()).toMatch(shapeOf(prefix));
    });

    test(`mints through generateRequestId('${prefix}'), and returns what the helper returned`, async () => {
      const helper = vi.fn((requestPrefix: string) => `${requestPrefix}_HELPER_ANSWER`);
      vi.doMock(HELPER_PATH, () => ({ generateRequestId: helper }));
      vi.resetModules();

      const id = await mint();

      expect(helper).toHaveBeenCalledWith(prefix);
      expect(id).toBe(`${prefix}_HELPER_ANSWER`);
    });

    test('two ids minted in one frozen millisecond differ', async () => {
      const first = await mint();
      const second = await mint();

      expect(first).not.toBe(second);
    });

    test('two simulated server processes, each with its own module instances, mint different first ids at one clock reading (a per-process counter minted `_1` in both)', async () => {
      const firstIds: string[] = [];
      for (let replica = 0; replica < 2; replica++) {
        vi.resetModules();
        firstIds.push(await mint());
      }

      expect(firstIds[0]).not.toBe(firstIds[1]);
    });
  });
});
