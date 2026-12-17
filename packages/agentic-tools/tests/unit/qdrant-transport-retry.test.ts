/**
 * Unit tests for the Qdrant transport-failure retry (GitHub issue #371).
 *
 * Qdrant closes an idle HTTP connection after about 5 s and sends no Keep-Alive hint, while
 * @qdrant/js-client-rest keeps idle connections for 10 s. A request sent on a connection at the
 * moment Qdrant closes it fails with `TypeError: fetch failed` (cause `UND_ERR_SOCKET: other
 * side closed`) and gets no response. A read-only call is retried once on a new connection; a
 * write is never retried. Every transport failure names its cause in its message.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach, type MockInstance } from 'vitest';
import {
  QDRANT_READ_METHODS,
  describeTransportFailure,
  isTransportFailure,
  withQdrantTransportRetry,
} from '../../src/qdrant/transport-retry';
import { getQdrantClient, resetQdrantClient } from '../../src/qdrant/client';
import * as operations from '../../src/qdrant/operations';
import { QdrantClient } from '@qdrant/js-client-rest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The QdrantClient calls in operations.ts that change Qdrant, and so are never retried. */
const KNOWN_WRITE_METHODS: ReadonlySet<string> = new Set([
  'upsert',
  'delete',
  'overwritePayload',
  'createCollection',
  'deleteCollection',
  'createPayloadIndex',
]);

/** The error a promise rejects with; fails the test if it resolves. */
async function rejectionOf(promise: Promise<unknown>): Promise<Error & { cause?: unknown }> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return error as Error & { cause?: unknown };
  }
  throw new Error('expected the promise to reject');
}

/** The error undici's fetch throws when the server closes the connection under a request. */
function socketClosed(): TypeError {
  const cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  return new TypeError('fetch failed', { cause });
}

function fakeClient() {
  return {
    getCollections: vi.fn().mockResolvedValue({ collections: [{ name: 'knowledge-base' }] }),
    getCollection: vi.fn().mockResolvedValue({ points_count: 3 }),
    query: vi.fn().mockResolvedValue({ points: [] }),
    scroll: vi.fn().mockResolvedValue({ points: [] }),
    retrieve: vi.fn().mockResolvedValue([]),
    upsert: vi.fn().mockResolvedValue({ status: 'completed' }),
    delete: vi.fn().mockResolvedValue({ status: 'completed' }),
    overwritePayload: vi.fn().mockResolvedValue({ status: 'completed' }),
    createCollection: vi.fn().mockResolvedValue(true),
    deleteCollection: vi.fn().mockResolvedValue(true),
    createPayloadIndex: vi.fn().mockResolvedValue({ status: 'completed' }),
  };
}

describe('Qdrant transport-failure retry', () => {
  let warn: MockInstance<typeof console.warn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('isTransportFailure', () => {
    it('recognises the error fetch throws when no response arrived', () => {
      expect(isTransportFailure(socketClosed())).toBe(true);
      expect(isTransportFailure(new TypeError('fetch failed'))).toBe(true);
    });

    it('does not treat an HTTP error, a timeout or any other error as a transport failure', () => {
      expect(isTransportFailure(new Error('Bad Request'))).toBe(false);
      expect(isTransportFailure(new TypeError('Cannot read properties of undefined'))).toBe(false);
      expect(
        isTransportFailure(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
      ).toBe(false);
      expect(isTransportFailure('fetch failed')).toBe(false);
      expect(isTransportFailure(undefined)).toBe(false);
    });
  });

  describe('describeTransportFailure', () => {
    it("names the cause's code and message", () => {
      expect(describeTransportFailure(socketClosed())).toBe(
        'fetch failed (UND_ERR_SOCKET: other side closed)'
      );
    });

    it('keeps the bare message when the cause has no code or message', () => {
      expect(describeTransportFailure(new TypeError('fetch failed'))).toBe('fetch failed');
      expect(describeTransportFailure(new TypeError('fetch failed', { cause: {} }))).toBe('fetch failed');
    });

    it('names a cause that has only a code, or only a message', () => {
      const codeOnly = new TypeError('fetch failed', {
        cause: Object.assign(new Error(''), { code: 'ECONNREFUSED' }),
      });
      expect(describeTransportFailure(codeOnly)).toBe('fetch failed (ECONNREFUSED)');

      const messageOnly = new TypeError('fetch failed', { cause: new Error('connect timeout') });
      expect(describeTransportFailure(messageOnly)).toBe('fetch failed (connect timeout)');
    });
  });

  describe('Positive cases', () => {
    it('retries a read once after a transport failure and returns the second answer', async () => {
      const client = fakeClient();
      client.getCollections.mockRejectedValueOnce(socketClosed());
      const wrapped = withQdrantTransportRetry(client);

      await expect(wrapped.getCollections()).resolves.toEqual({
        collections: [{ name: 'knowledge-base' }],
      });
      expect(client.getCollections).toHaveBeenCalledTimes(2);
    });

    it('logs the cause of the failure it retries', async () => {
      const client = fakeClient();
      client.scroll.mockRejectedValueOnce(socketClosed());

      await withQdrantTransportRetry(client).scroll('knowledge-base', { limit: 1 });

      expect(warn).toHaveBeenCalledTimes(1);
      const line = String(warn.mock.calls[0][0]);
      expect(line).toContain('scroll');
      expect(line).toContain('UND_ERR_SOCKET: other side closed');
      expect(line).toContain('retrying once');
    });

    it('passes the same arguments to the retry', async () => {
      const client = fakeClient();
      client.query.mockRejectedValueOnce(socketClosed());
      const params = { query: [0.1, 0.2], limit: 5 };

      await withQdrantTransportRetry(client).query('knowledge-base', params);

      expect(client.query).toHaveBeenNthCalledWith(1, 'knowledge-base', params);
      expect(client.query).toHaveBeenNthCalledWith(2, 'knowledge-base', params);
    });

    it('makes one call, and logs nothing, when the read succeeds', async () => {
      const client = fakeClient();

      await withQdrantTransportRetry(client).getCollection('knowledge-base');

      expect(client.getCollection).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it('covers every read the plugin makes, and classifies every Qdrant call in operations.ts', () => {
      // Every Qdrant call the plugin makes is in src/qdrant/operations.ts. A call that is neither a
      // listed read nor a known write fails this test, so a new call (or a client rename, such as
      // 1.19 dropping `search` for `query`) has to be classified before it ships.
      const source = readFileSync(join(__dirname, '../../src/qdrant/operations.ts'), 'utf8');
      const called = new Set([...source.matchAll(/\bclient\.([A-Za-z]+)\(/g)].map(m => m[1]));

      expect(called.size).toBeGreaterThan(0);
      for (const method of called) {
        expect(
          QDRANT_READ_METHODS.has(method) || KNOWN_WRITE_METHODS.has(method),
          `client.${method} in operations.ts is neither a listed read nor a known write`
        ).toBe(true);
      }
      for (const method of ['getCollections', 'getCollection', 'query', 'scroll', 'retrieve']) {
        expect(called.has(method), `operations.ts calls client.${method}`).toBe(true);
        expect(QDRANT_READ_METHODS.has(method), `${method} is a listed read`).toBe(true);
      }
    });

    it('lists only methods the installed Qdrant client has', () => {
      // A name the client no longer has (client 1.19 removed `search`) would retry nothing.
      const prototype = QdrantClient.prototype as unknown as Record<string, unknown>;
      for (const method of QDRANT_READ_METHODS) {
        expect(typeof prototype[method], `QdrantClient.prototype.${method}`).toBe('function');
      }
    });

    it('calls the method on the client itself, so a class instance keeps its own state', async () => {
      class StatefulClient {
        private readonly calls: string[] = [];
        async getCollections() {
          this.calls.push('getCollections');
          return { collections: [], calls: this.calls.length };
        }
      }

      await expect(withQdrantTransportRetry(new StatefulClient()).getCollections()).resolves.toEqual({
        collections: [],
        calls: 1,
      });
    });
  });

  describe('Negative cases', () => {
    it('retries a read only once: a second transport failure rejects, naming its cause', async () => {
      const client = fakeClient();
      client.getCollections.mockRejectedValueOnce(socketClosed()).mockRejectedValueOnce(socketClosed());

      const error = await rejectionOf(withQdrantTransportRetry(client).getCollections());

      expect(client.getCollections).toHaveBeenCalledTimes(2);
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe('fetch failed (UND_ERR_SOCKET: other side closed)');
      expect(error.cause).toMatchObject({ code: 'UND_ERR_SOCKET' });
    });

    it('does not retry a read that failed with an answer from Qdrant', async () => {
      const client = fakeClient();
      const notFound = Object.assign(new Error('Not Found'), { status: 404 });
      client.getCollection.mockRejectedValueOnce(notFound);

      const error = await rejectionOf(withQdrantTransportRetry(client).getCollection('missing'));

      expect(error).toBe(notFound);
      expect(client.getCollection).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it.each([
      ['upsert', ['knowledge-base', { wait: true, points: [] }]],
      ['delete', ['knowledge-base', { wait: true, filter: { must: [] } }]],
      ['overwritePayload', ['knowledge-base', { points: ['p1'], payload: {} }]],
      ['createCollection', ['knowledge-base', { vectors: { size: 3, distance: 'Cosine' } }]],
      ['deleteCollection', ['knowledge-base']],
      ['createPayloadIndex', ['knowledge-base', { field_name: 'uri', field_schema: 'keyword' }]],
    ] as const)('never retries the write %s, and names the cause of its transport failure', async (method, args) => {
      const client = fakeClient();
      client[method].mockRejectedValueOnce(socketClosed());
      const wrapped = withQdrantTransportRetry(client) as unknown as Record<
        string,
        (...a: unknown[]) => Promise<unknown>
      >;

      const error = await rejectionOf(wrapped[method](...args));

      expect(QDRANT_READ_METHODS.has(method)).toBe(false);
      expect(client[method]).toHaveBeenCalledTimes(1);
      expect(error).toBeInstanceOf(TypeError);
      expect(error.message).toBe('fetch failed (UND_ERR_SOCKET: other side closed)');
      expect(warn).not.toHaveBeenCalled();
    });

    it('leaves a write error that is not a transport failure unchanged', async () => {
      const client = fakeClient();
      const conflict = new Error('Conflict');
      client.upsert.mockRejectedValueOnce(conflict);

      const error = await rejectionOf(withQdrantTransportRetry(client).upsert('c', {}));

      expect(error).toBe(conflict);
    });
  });

  describe('the plugin Qdrant client (getQdrantClient)', () => {
    const originalUrl = process.env.QDRANT_URL;

    function qdrantAnswer(result: unknown): Response {
      return new Response(JSON.stringify({ result, status: 'ok', time: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    beforeEach(() => {
      process.env.QDRANT_URL = 'http://qdrant.test:6333';
      resetQdrantClient();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      resetQdrantClient();
      if (originalUrl === undefined) delete process.env.QDRANT_URL;
      else process.env.QDRANT_URL = originalUrl;
    });

    /** A stubbed fetch: GET /collections fails at the transport level `failures` times, then answers. */
    function stubFetch(failures: number) {
      let collectionCalls = 0;
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.endsWith('/collections')) {
          collectionCalls += 1;
          if (collectionCalls <= failures) throw socketClosed();
          return qdrantAnswer({ collections: [{ name: 'knowledge-base' }] });
        }
        // The client's version check at construction.
        return qdrantAnswer({ title: 'qdrant', version: '1.15.5' });
      });
      vi.stubGlobal('fetch', fetchMock);
      return { collectionCalls: () => collectionCalls };
    }

    it('retries collection reads once through the real Qdrant client', async () => {
      const calls = stubFetch(1);

      const result = await getQdrantClient().getCollections();

      expect(result.collections.map(c => c.name)).toEqual(['knowledge-base']);
      expect(calls.collectionCalls()).toBe(2);
    });

    it('fails a collection read that fails twice, naming the cause', async () => {
      const calls = stubFetch(2);

      await expect(getQdrantClient().getCollections()).rejects.toThrow(
        'fetch failed (UND_ERR_SOCKET: other side closed)'
      );
      expect(calls.collectionCalls()).toBe(2);
    });
  });

  describe('the plugin operations over a real connection that closes under the request', () => {
    // A local HTTP server answers like Qdrant, except that it destroys the socket of chosen
    // requests without answering: what the client sees when Qdrant closes an idle pooled
    // connection as a request goes out. This runs the real client, its undici pool and the
    // running Node's fetch, so the error shape the retry relies on is the one they produce.
    let server: Server;
    let closeNext: (method: string, path: string) => boolean = () => false;
    const seen: string[] = [];
    const originalUrl = process.env.QDRANT_URL;

    function answer(res: ServerResponse, result: unknown): void {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result, status: 'ok', time: 0.001 }));
    }

    beforeAll(async () => {
      server = createServer((req: IncomingMessage, res: ServerResponse) => {
        req.resume();
        req.on('end', () => {
          const method = req.method ?? '';
          const path = new URL(req.url ?? '/', 'http://stub').pathname;
          seen.push(`${method} ${path}`);
          if (closeNext(method, path)) {
            req.socket.destroy();
          } else if (method === 'GET' && path === '/') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ title: 'qdrant - vector search engine', version: '1.15.5' }));
          } else if (method === 'POST' && path === '/collections/intents/points/query') {
            answer(res, { points: [{ id: 'doc-1', version: 1, score: 0.93, payload: { text: 'hello' } }] });
          } else if (method === 'PUT' && path === '/collections/intents/points') {
            answer(res, { operation_id: 1, status: 'completed' });
          } else {
            res.writeHead(404, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ status: { error: 'not found' }, time: 0 }));
          }
        });
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    });

    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    beforeEach(() => {
      seen.length = 0;
      closeNext = () => false;
      process.env.QDRANT_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resetQdrantClient();
    });

    afterEach(() => {
      resetQdrantClient();
      if (originalUrl === undefined) delete process.env.QDRANT_URL;
      else process.env.QDRANT_URL = originalUrl;
    });

    /** Close the connection under the first `times` requests that match. */
    function closeFirst(times: number, method: string, path: string): void {
      let closed = 0;
      closeNext = (m, p) => m === method && p === path && closed++ < times;
    }

    const QUERY = 'POST /collections/intents/points/query';

    /** The retry's own warnings; the client also warns that its version is newer than the server's. */
    function retryWarnings(): string[] {
      return warn.mock.calls.map(call => String(call[0])).filter(line => line.includes('at the transport level'));
    }

    it('retries a vector search (client.query) once and returns its results', async () => {
      closeFirst(1, 'POST', '/collections/intents/points/query');

      const results = await operations.search('intents', [0.1, 0.2], { scoreThreshold: 0 });

      expect(results).toEqual([{ id: 'doc-1', score: 0.93, payload: { text: 'hello' } }]);
      expect(seen.filter(request => request === QUERY)).toHaveLength(2);
      expect(retryWarnings()).toEqual([expect.stringContaining('Qdrant query failed at the transport level')]);
    });

    it('fails a vector search whose retry also gets no answer, naming the cause', async () => {
      closeFirst(2, 'POST', '/collections/intents/points/query');

      const error = await rejectionOf(operations.search('intents', [0.1, 0.2]));

      expect(seen.filter(request => request === QUERY)).toHaveLength(2);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(/^fetch failed \(.+\)$/);
    });

    it('never sends a write twice when its connection closes under it', async () => {
      closeFirst(1, 'PUT', '/collections/intents/points');

      const error = await rejectionOf(operations.store('intents', 'doc-1', [0.1, 0.2], { text: 'hello' }));

      expect(seen.filter(request => request === 'PUT /collections/intents/points')).toHaveLength(1);
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toMatch(/^fetch failed \(.+\)$/);
      expect(retryWarnings()).toEqual([]);
    });
  });
});
