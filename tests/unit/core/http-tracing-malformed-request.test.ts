/**
 * GitHub issue #365: opening the HTTP SERVER span never throws.
 *
 * createHttpServerSpan runs first in the server's request handler, before its error handling. It used to parse
 * `new URL(req.url, 'http://' + Host)`, which throws for a request-target such as `//` and for a Host such as
 * `x:99999`; the throw became an unhandled rejection and the process exited. Now:
 *
 * - the path is parsed the way the REST router parses it (against a fixed base), so the Host never affects it;
 * - a request-target that does not parse gets the placeholder `<unparseable>` as `url.path` and in the span name, and
 *   no `http.route`;
 * - a Host header that is not a valid authority adds no `server.address` or `server.port`.
 *
 * Spans go to an in-memory exporter behind a tracer provider registered globally for this file, and removed after it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { IncomingMessage } from 'node:http';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor, type ReadableSpan } from '@opentelemetry/sdk-trace-node';
import { createHttpServerSpan } from '../../../src/core/tracing/http-tracing';

const exporter = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });

beforeAll(() => {
  trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
  trace.disable();
  await provider.shutdown();
});

beforeEach(() => {
  exporter.reset();
});

/** The fields of an IncomingMessage that createHttpServerSpan reads. */
function request(url: string | undefined, headers: Record<string, string> = {}, method = 'GET'): IncomingMessage {
  return { method, url, headers, socket: { remoteAddress: '127.0.0.1' } } as unknown as IncomingMessage;
}

/** Open the span, end it with `statusCode`, and return the one span exported. */
async function finishedSpan(req: IncomingMessage, statusCode = 400): Promise<ReadableSpan> {
  const { endSpan } = createHttpServerSpan(req);
  endSpan(statusCode);
  await provider.forceFlush();
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(1);
  return spans[0];
}

describe('createHttpServerSpan never throws (#365)', () => {
  describe('a request-target that new URL cannot parse', () => {
    test.each(['//', '//:99999/x', '//[/api/v1/openapi', 'http://x:99999/healthz'])(
      '%s: the span opens with the placeholder path and no route',
      async (url) => {
        expect(() => createHttpServerSpan(request(url, { host: 'localhost:3456' }))).not.toThrow();
        exporter.reset();

        const span = await finishedSpan(request(url, { host: 'localhost:3456' }));

        expect(span.name).toBe('GET <unparseable>');
        expect(span.attributes).toMatchObject({
          'http.request.method': 'GET',
          'url.path': '<unparseable>',
          'url.scheme': 'http',
          'http.response.status_code': 400,
        });
        expect(span.attributes).not.toHaveProperty('http.route');
      }
    );

    test('the raw request-target, query included, is not recorded anywhere on the span', async () => {
      const span = await finishedSpan(request('//:99999/x?token=SECRETCANARY', { host: 'localhost:3456' }));

      expect(JSON.stringify({ name: span.name, attributes: span.attributes })).not.toContain('SECRETCANARY');
    });
  });

  describe('a Host header that is not a valid authority', () => {
    test.each(['x:99999', 'nlp-ms.127.0.0.1.nip.io:99999', '[', 'a:b:c', 'a b'])(
      'Host %s: the span opens with the path, and no server.address or server.port',
      async (host) => {
        expect(() => createHttpServerSpan(request('/api/v1/openapi', { host }))).not.toThrow();
        exporter.reset();

        const span = await finishedSpan(request('/api/v1/openapi?format=json', { host }));

        expect(span.name).toBe('GET /api/v1/openapi');
        expect(span.attributes).toMatchObject({
          'url.path': '/api/v1/openapi',
          'url.scheme': 'http',
          'http.route': '/api/v1/openapi',
        });
        expect(span.attributes).not.toHaveProperty('server.address');
        expect(span.attributes).not.toHaveProperty('server.port');
      }
    );
  });

  describe('a well-formed request is recorded as before', () => {
    test('the normalized path names the span; the Host gives server.address and server.port', async () => {
      const span = await finishedSpan(request('/api/v1/nlp/../openapi?format=json', { host: 'nlp-ms.127.0.0.1.nip.io:8180' }), 200);

      expect(span.name).toBe('GET /api/v1/openapi');
      expect(span.attributes).toMatchObject({
        'http.request.method': 'GET',
        'url.path': '/api/v1/openapi',
        'url.scheme': 'http',
        'http.route': '/api/v1/openapi',
        'server.address': 'nlp-ms.127.0.0.1.nip.io',
        'server.port': 8180,
        'client.address': '127.0.0.1',
        'http.response.status_code': 200,
      });
    });

    test('an absolute-form request-target keeps its own scheme and path', async () => {
      const span = await finishedSpan(request('https://nlp-ms.example/healthz', { host: 'nlp-ms.example' }), 200);

      expect(span.name).toBe('GET /healthz');
      expect(span.attributes).toMatchObject({ 'url.path': '/healthz', 'url.scheme': 'https', 'server.address': 'nlp-ms.example' });
    });

    test('no Host header and no URL: the root path, and no server.address', async () => {
      const span = await finishedSpan(request(undefined), 200);

      expect(span.name).toBe('GET /');
      expect(span.attributes).toMatchObject({ 'url.path': '/', 'http.route': '/' });
      expect(span.attributes).not.toHaveProperty('server.address');
    });
  });
});
