/**
 * Qdrant transport-failure retry (GitHub issue #371)
 *
 * Qdrant (v1.15.5, as run by the integration tests and the chart) closes an idle HTTP connection
 * after about 5 s and sends no Keep-Alive hint. @qdrant/js-client-rest keeps idle connections in
 * its undici pool for 10 s (`keepAliveTimeout: 10000` in its dispatcher), and its options offer no
 * way to change that. A request sent on a pooled connection at the moment Qdrant closes it gets no
 * response: fetch rejects with `TypeError: fetch failed`, cause `UND_ERR_SOCKET: other side closed`.
 * The pool drops the closed connection, so the same request sent again goes out on a new one.
 *
 * withQdrantTransportRetry wraps the client:
 * - A read (QDRANT_READ_METHODS) that fails at the transport level is sent again once. Reads change
 *   nothing in Qdrant, so sending one twice is safe.
 * - Any other call (upsert, delete, payload and collection changes) is never retried: a write may
 *   have reached Qdrant before the connection failed.
 * - Every transport failure that reaches the caller names its cause, so the plugin's error result
 *   (and the server log that carries it) says why the connection failed.
 */

/**
 * The QdrantClient methods that only read. Only these are retried. A method missing from this
 * list is never retried, so a new read the plugin starts to use is safe until it is added here.
 * `query` is the vector search: client 1.19 removed `search` and the plugin calls the Query API
 * (GitHub issue #379). The unit tests check every name here against the installed client, and
 * every client call in operations.ts against this list and the known writes.
 */
export const QDRANT_READ_METHODS: ReadonlySet<string> = new Set([
  'getCollections',
  'getCollection',
  'collectionExists',
  'query',
  'scroll',
  'retrieve',
  'count',
]);

/** True for the error fetch throws when no HTTP response arrived (a refused, reset or closed connection). */
export function isTransportFailure(error: unknown): error is TypeError {
  return error instanceof TypeError && error.message === 'fetch failed';
}

/**
 * The error's message with its cause's code and message, e.g.
 * `fetch failed (UND_ERR_SOCKET: other side closed)`. fetch's own message is only `fetch failed`.
 */
export function describeTransportFailure(error: Error): string {
  const cause = (error as { cause?: unknown }).cause;
  if (!cause || typeof cause !== 'object') {
    return error.message;
  }
  const { code, message } = cause as { code?: unknown; message?: unknown };
  const parts = [code, message].filter(
    (part): part is string => typeof part === 'string' && part.length > 0
  );
  return parts.length > 0 ? `${error.message} (${parts.join(': ')})` : error.message;
}

/** A transport failure re-thrown with its cause in the message; other errors unchanged. */
function withCauseInMessage(error: unknown): unknown {
  if (!isTransportFailure(error)) {
    return error;
  }
  const described = describeTransportFailure(error);
  if (described === error.message) {
    return error;
  }
  return new TypeError(described, { cause: error.cause });
}

type AnyMethod = (...args: unknown[]) => unknown;

async function callWithRetry(
  target: object,
  method: AnyMethod,
  name: string,
  args: unknown[]
): Promise<unknown> {
  try {
    return await method.apply(target, args);
  } catch (error) {
    if (!isTransportFailure(error)) {
      throw error;
    }
    console.warn(
      `[agentic-tools] Qdrant ${name} failed at the transport level (${describeTransportFailure(error)}); retrying once on a new connection`
    );
  }
  try {
    return await method.apply(target, args);
  } catch (error) {
    throw withCauseInMessage(error);
  }
}

function callNamingCause(target: object, method: AnyMethod, args: unknown[]): unknown {
  const result = method.apply(target, args);
  if (result instanceof Promise) {
    return result.catch(error => {
      throw withCauseInMessage(error);
    });
  }
  return result;
}

/**
 * Wrap a Qdrant client so a read that fails at the transport level is retried once, and every
 * transport failure names its cause. Methods run with the client itself as `this`.
 */
export function withQdrantTransportRetry<T extends object>(client: T): T {
  const wrapped = new Map<PropertyKey, AnyMethod>();
  return new Proxy(client, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') {
        return value;
      }
      const cached = wrapped.get(property);
      if (cached) {
        return cached;
      }
      const method = value as AnyMethod;
      const name = String(property);
      const wrapper: AnyMethod = QDRANT_READ_METHODS.has(name)
        ? (...args) => callWithRetry(target, method, name, args)
        : (...args) => callNamingCause(target, method, args);
      wrapped.set(property, wrapper);
      return wrapper;
    },
  });
}
