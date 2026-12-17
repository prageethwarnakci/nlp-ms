/**
 * Unit tests: the plugin's real Qdrant client completes HTTP calls on the running Node (GitHub issue #379)
 *
 * Every other Qdrant test in this package mocks `src/qdrant/client`, so none of them ever sends a request
 * through `@qdrant/js-client-rest`. That hid #379: on Node 26, client 1.18.0 passed an `Agent` from its own
 * `undici` 6 as the `dispatcher` of Node's built-in `fetch`, and Node 26's fetch (undici 8) rejected it, so every
 * call failed with `TypeError: fetch failed`, cause `UND_ERR_INVALID_ARG: invalid onError method`, before any
 * byte was sent.
 *
 * These tests start a local HTTP server that answers like Qdrant's REST API, point `QDRANT_URL` at it, and run
 * the plugin's own operations through the real singleton from `getQdrantClient()` (with its `maxConnections`
 * pool, so the client builds its undici `Agent`). They run on whatever Node runs the suite: a client whose
 * dispatcher the running Node's fetch rejects fails them.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resetQdrantClient } from '../../src/qdrant/client';
import * as operations from '../../src/qdrant/operations';

interface SeenRequest {
  method: string;
  path: string;
  apiKey: string | undefined;
  body: string;
}

type Responder = (request: SeenRequest, res: ServerResponse) => void;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Qdrant's REST answers wrap the result as `{ result, status: 'ok', time }`. */
function ok(res: ServerResponse, result: unknown): void {
  sendJson(res, 200, { result, status: 'ok', time: 0.001 });
}

/** Answers like a Qdrant server for the calls these tests make; anything else is a 404. */
const qdrantLike: Responder = (request, res) => {
  if (request.method === 'GET' && request.path === '/') {
    // The client's own version check (checkCompatibility) asks for this when it is constructed.
    sendJson(res, 200, { title: 'qdrant - vector search engine', version: '1.16.0' });
  } else if (request.method === 'GET' && request.path === '/collections') {
    ok(res, { collections: [{ name: 'intents' }, { name: 'capabilities' }] });
  } else if (request.method === 'POST' && request.path === '/collections/intents/points') {
    ok(res, [{ id: 'doc-1', payload: { text: 'hello' }, vector: [0.1, 0.2] }]);
  } else if (request.method === 'POST' && request.path === '/collections/intents/points/query') {
    ok(res, { points: [{ id: 'doc-1', version: 1, score: 0.93, payload: { text: 'hello' } }] });
  } else {
    sendJson(res, 404, { status: { error: `Not found: ${request.method} ${request.path}` }, time: 0 });
  }
};

describe('the plugin Qdrant client against a local Qdrant-like HTTP server (#379)', () => {
  let server: Server;
  let baseUrl: string;
  let respond: Responder = qdrantLike;
  const seen: SeenRequest[] = [];
  const savedEnv = { url: process.env.QDRANT_URL, apiKey: process.env.QDRANT_API_KEY };

  beforeAll(async () => {
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const header = req.headers['api-key'];
        const request: SeenRequest = {
          method: req.method ?? '',
          path: new URL(req.url ?? '/', 'http://stub').pathname,
          apiKey: Array.isArray(header) ? header[0] : header,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        seen.push(request);
        respond(request, res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    seen.length = 0;
    respond = qdrantLike;
    process.env.QDRANT_URL = baseUrl;
    delete process.env.QDRANT_API_KEY;
    resetQdrantClient();
  });

  afterEach(() => {
    resetQdrantClient();
    if (savedEnv.url === undefined) delete process.env.QDRANT_URL;
    else process.env.QDRANT_URL = savedEnv.url;
    if (savedEnv.apiKey === undefined) delete process.env.QDRANT_API_KEY;
    else process.env.QDRANT_API_KEY = savedEnv.apiKey;
  });

  describe('Positive Cases', () => {
    it('listCollections sends GET /collections and returns the collection names', async () => {
      await expect(operations.listCollections()).resolves.toEqual(['intents', 'capabilities']);
      expect(seen).toEqual(expect.arrayContaining([expect.objectContaining({ method: 'GET', path: '/collections' })]));
    });

    it('get sends a POST with a JSON body and returns the stored document', async () => {
      await expect(operations.get('intents', 'doc-1')).resolves.toEqual({
        id: 'doc-1',
        payload: { text: 'hello' },
        vector: [0.1, 0.2],
      });
      const retrieve = seen.find((request) => request.method === 'POST' && request.path === '/collections/intents/points');
      expect(retrieve, 'a POST /collections/intents/points request').toBeDefined();
      expect(JSON.parse(retrieve?.body ?? '{}')).toMatchObject({ ids: ['doc-1'], with_payload: true });
    });

    it('search sends the embedding to the Query API endpoint and returns the scored points', async () => {
      await expect(operations.search('intents', [0.1, 0.2], { limit: 3, scoreThreshold: 0.6 })).resolves.toEqual([
        { id: 'doc-1', score: 0.93, payload: { text: 'hello' } },
      ]);
      const query = seen.find((request) => request.method === 'POST' && request.path === '/collections/intents/points/query');
      expect(query, 'a POST /collections/intents/points/query request').toBeDefined();
      expect(JSON.parse(query?.body ?? '{}')).toEqual({
        query: [0.1, 0.2],
        limit: 3,
        score_threshold: 0.6,
        with_payload: true,
      });
    });

    it('healthCheck reports a reachable server as healthy', async () => {
      await expect(operations.healthCheck()).resolves.toBe(true);
    });

    it('sends QDRANT_API_KEY as the api-key header', async () => {
      process.env.QDRANT_API_KEY = 'unit-test-key';
      await operations.listCollections();
      const list = seen.find((request) => request.path === '/collections');
      expect(list?.apiKey).toBe('unit-test-key');
    });
  });

  describe('Negative Cases', () => {
    it('a Qdrant error status rejects with the HTTP error, not a transport failure', async () => {
      respond = (request, res) => {
        if (request.path === '/collections') {
          sendJson(res, 500, { status: { error: 'Service internal error: boom' }, time: 0 });
        } else {
          qdrantLike(request, res);
        }
      };
      const error = await operations.listCollections().then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ status: 500 });
      expect(String((error as Error).message)).not.toMatch(/fetch failed/);
    });

    it('healthCheck reports an erroring server as unhealthy', async () => {
      respond = (_request, res) => sendJson(res, 503, { status: { error: 'unavailable' }, time: 0 });
      await expect(operations.healthCheck()).resolves.toBe(false);
    });

    it('a server that is not listening fails with a refused connection, not a rejected dispatcher', async () => {
      const closed = createServer();
      await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
      const { port } = closed.address() as AddressInfo;
      await new Promise<void>((resolve) => closed.close(() => resolve()));
      process.env.QDRANT_URL = `http://127.0.0.1:${port}`;
      resetQdrantClient();

      const error = await operations.listCollections().then(
        () => undefined,
        (rejection: unknown) => rejection,
      );
      expect(error).toBeInstanceOf(Error);
      // The cause is the socket's ECONNREFUSED. On #379's Node 26 + undici 6 pairing it was
      // UND_ERR_INVALID_ARG ("invalid onError method"), raised before any connection was tried.
      expect((error as Error & { cause?: { code?: string } }).cause).toMatchObject({ code: 'ECONNREFUSED' });
    });
  });
});
