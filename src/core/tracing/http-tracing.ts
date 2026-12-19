/**
 * HTTP Server Tracing Module
 *
 * Provides manual SERVER span creation for incoming HTTP requests.
 * Follows OpenTelemetry HTTP semantic conventions.
 */

import {
  trace,
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  Span,
} from '@opentelemetry/api';
import { IncomingMessage, ServerResponse } from 'node:http';
import { isMalformedHostHeader, UNPARSEABLE_URL_PATH, withoutUserInfoPath } from '../request-target';

/** The `url.path` and the path in the span name of a request whose request-target does not parse as a URL (issue #365). */
export { UNPARSEABLE_URL_PATH };

/**
 * HTTP semantic convention attributes
 * Based on OpenTelemetry HTTP semantic conventions
 */
interface HttpServerSpanAttributes {
  'http.request.method': string;
  'url.path': string;
  'url.scheme': string;
  'http.route'?: string;
  'server.address'?: string;
  'server.port'?: number;
  'client.address'?: string;
  'user_agent.original'?: string;
  'http.response.status_code'?: number;
}

/**
 * Extract trace context from HTTP headers
 * Follows W3C Trace Context specification
 */
function extractTraceContext(req: IncomingMessage) {
  return propagation.extract(context.active(), req.headers);
}

/** The path and scheme the span records for a request: its request-target read the way the REST router reads it. */
interface RequestTarget {
  path: string;
  scheme: string;
}

/**
 * The request's path (dot segments resolved, query dropped; withoutUserInfoPath) and scheme, or `undefined` when the request-target does
 * not parse, e.g. a scheme-relative `//` with an empty or invalid host. Parsed against a fixed base, as the router's
 * parseRequestUrl does, so the Host header never affects it and a malformed Host cannot make it throw. Never throws:
 * the span is opened before the request handler's error handling (issue #365).
 */
function parseRequestTarget(req: IncomingMessage): RequestTarget | undefined {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    return { path: withoutUserInfoPath(url.pathname), scheme: url.protocol.replace(':', '') };
  } catch {
    return undefined;
  }
}

/**
 * Build span attributes from HTTP request
 */
function buildSpanAttributes(
  req: IncomingMessage,
  target: RequestTarget | undefined
): Partial<HttpServerSpanAttributes> {
  const attributes: Partial<HttpServerSpanAttributes> = {
    'http.request.method': req.method || 'UNKNOWN',
    'url.path': target?.path ?? UNPARSEABLE_URL_PATH,
    'url.scheme': target?.scheme ?? 'http',
  };
  // No route for a request-target that does not parse: nothing can route it.
  if (target) {
    attributes['http.route'] = target.path; // Can be enhanced with route templates
  }

  // Add optional attributes. A Host that is not a valid authority (issue #365) records neither.
  if (req.headers.host && !isMalformedHostHeader(req.headers.host)) {
    const [hostname, port] = req.headers.host.split(':');
    attributes['server.address'] = hostname;
    if (port) {
      attributes['server.port'] = parseInt(port, 10);
    }
  }

  // Client address (from headers or socket)
  const clientAddress =
    (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
    req.socket.remoteAddress;

  if (clientAddress) {
    attributes['client.address'] = clientAddress;
  }

  // User agent
  if (req.headers['user-agent']) {
    attributes['user_agent.original'] = req.headers['user-agent'];
  }

  return attributes;
}

/**
 * Create and manage HTTP SERVER span for incoming request
 *
 * Returns a function to end the span with response status code. Never throws, whatever the request's URL and Host
 * header hold: the server opens this span before its request handler's error handling, so a throw here used to become
 * an unhandled rejection that exited the process (issue #365).
 */
export function createHttpServerSpan(
  req: IncomingMessage
): { span: Span; endSpan: (statusCode: number) => void } {
  // Extract parent trace context from headers
  const parentContext = extractTraceContext(req);

  // Build span name: "{METHOD} {route}"
  const target = parseRequestTarget(req);
  const spanName = `${req.method} ${target?.path ?? UNPARSEABLE_URL_PATH}`;

  // Get tracer instance (returns no-op if tracing disabled)
  const tracer = trace.getTracer('nlp-ms-mcp');

  // Create SERVER span with parent context
  const span = tracer.startSpan(
    spanName,
    {
      kind: SpanKind.SERVER,
      attributes: buildSpanAttributes(req, target),
    },
    parentContext
  );

  // Return span and cleanup function
  return {
    span,
    endSpan: (statusCode: number) => {
      // Set response status code
      span.setAttribute('http.response.status_code', statusCode);

      // Set span status based on HTTP status code
      if (statusCode >= 500) {
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: `HTTP ${statusCode}`,
        });
      } else {
        span.setStatus({ code: SpanStatusCode.OK });
      }

      span.end();
    },
  };
}

/**
 * Wrap HTTP request handler with tracing
 *
 * This is a higher-order function that wraps an existing HTTP request handler
 * with automatic SERVER span creation and management.
 *
 * @param handler - Original HTTP request handler
 * @returns Wrapped handler with tracing
 */
export function withHttpServerTracing(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const { span, endSpan } = createHttpServerSpan(req);

    try {
      // Set span as active context
      await context.with(trace.setSpan(context.active(), span), async () => {
        await handler(req, res);
      });

      // End span with actual response status code
      endSpan(res.statusCode);
    } catch (error) {
      // Record exception and end span with error
      span.recordException(error as Error);
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: (error as Error).message,
      });
      span.end();

      throw error;
    }
  };
}
