/**
 * A real nlp-ms HTTP server on a free loopback port, for unit tests of the HTTP layer, and a raw HTTP client that can
 * stream a body in chunks and still read a response the server sends before the body is finished.
 *
 * The server module is imported when `startTestServer` runs, not when this file is imported, so the importing test can
 * set the environment the server reads at import time first.
 */
import { request, type IncomingHttpHeaders } from 'node:http';
import { createServer, Socket, type AddressInfo } from 'node:net';
import type { MCPServer, MCPServerConfig } from '../../../../src/interfaces/mcp';

/** A free TCP port, so the test never collides with a running server. */
export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

export interface TestServer {
  server: MCPServer;
  port: number;
  baseUrl: string;
}

/**
 * The authentication variables a test server starts with. A server with no token refuses every request unless
 * authentication is switched off (GitHub issue #806), so the default switches it off.
 */
export interface TestServerAuth {
  token?: string;
  disabled?: string;
}

/**
 * An MCPServer listening on 127.0.0.1, with auth off unless `auth` says otherwise. `config` overrides the server's own
 * config, such as `maxSessions`.
 */
export async function startTestServer(config: Partial<MCPServerConfig> = {}, auth: TestServerAuth = { disabled: 'true' }): Promise<TestServer> {
  delete process.env.NLP_MS_AUTH_TOKEN;
  delete process.env.NLP_MS_AUTH_DISABLED;
  if (auth.token !== undefined) process.env.NLP_MS_AUTH_TOKEN = auth.token;
  if (auth.disabled !== undefined) process.env.NLP_MS_AUTH_DISABLED = auth.disabled;
  delete process.env.PORT;
  const { MCPServer } = await import('../../../../src/interfaces/mcp');
  const { NlpMs } = await import('../../../../src/core');
  const port = await getFreePort();
  const server = new MCPServer(new NlpMs(), { name: 'nlp-ms-test', version: '0.0.0-test', description: 'unit-test server', port, host: '127.0.0.1', ...config });
  await server.start();
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

export interface RawResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  /** Body bytes the connection had accepted when the response headers arrived. A write that failed is not counted. */
  bytesWrittenAtResponse: number;
  /** The failed write (EPIPE or ECONNRESET) that stopped the body because the server had closed the connection, if any. */
  writeError?: Error;
}

export interface RawRequest {
  method?: string;
  path: string;
  headers?: Record<string, string | number>;
  /** The body: one buffer, or the chunks of a streamed body (sent without Content-Length unless a header gives one). */
  body: Buffer | Buffer[] | (() => Iterable<Buffer>);
  /** How long to wait for the response headers before rejecting. Default 10 s, under the unit tests' 30 s timeout. */
  responseTimeoutMs?: number;
}

/** A write that fails because the server closed the connection. The server may have answered first. */
function isClosedByServer(error: Error): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === 'EPIPE' || code === 'ECONNRESET';
}

/**
 * A client socket on which a write that fails because the server closed the connection is reported to `onWriteError`
 * instead of destroying the socket. Node destroys a socket whose write fails, and with it any response that has
 * arrived but is not read yet (issue #339). Left open, the socket goes on to read that response and the connection's
 * end.
 */
class WriteFailureTolerantSocket extends Socket {
  constructor(private readonly onWriteError: (error: Error) => void) {
    super();
  }

  override _write(chunk: unknown, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    super._write(chunk, encoding, this.tolerate(callback));
  }

  override _writev(chunks: Array<{ chunk: unknown; encoding: BufferEncoding }>, callback: (error?: Error | null) => void): void {
    // net.Socket implements _writev; node:http's corked writes of a chunked body go through it.
    super._writev!(chunks, this.tolerate(callback));
  }

  private tolerate(callback: (error?: Error | null) => void): (error?: Error | null) => void {
    return (error) => {
      if (error && isClosedByServer(error)) {
        this.onWriteError(error);
        callback();
        return;
      }
      callback(error);
    };
  }
}

/**
 * Send a request with `node:http` on a new connection and resolve with the first complete response. Writing stops as
 * soon as the response starts. A server that refuses a body early answers, then closes the connection while the client
 * is still writing, so a write can fail before the answer is read (issue #339). Such a write error stops the writing
 * but does not reject: the answer is read and resolved. The call rejects only when no response arrives: the connection
 * ends without one (with the failed write's error, if a write failed), or `responseTimeoutMs` passes first.
 */
export function sendRaw(port: number, spec: RawRequest): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    // Everything that can throw synchronously runs before the timer is armed: a throw then rejects with nothing left behind.
    const chunks: Iterable<Buffer> = Buffer.isBuffer(spec.body) ? [spec.body] : Array.isArray(spec.body) ? spec.body : spec.body();
    const iterator = chunks[Symbol.iterator]();
    let settled = false;
    let written = 0;
    let responded = false;
    let writeError: Error | undefined;
    const responseTimeoutMs = spec.responseTimeoutMs ?? 10_000;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(responseTimer);
      fn();
    };
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: spec.method ?? 'POST',
        path: spec.path,
        // Keep-alive, as node:http's default agent asks: a `Connection: close` in the answer is then the server's own
        // choice, which the 413 tests assert. Without an agent, node:http would ask for close itself.
        headers: { 'Content-Type': 'application/json', Connection: 'keep-alive', ...spec.headers },
        createConnection: () =>
          new WriteFailureTolerantSocket((error) => {
            writeError ??= error;
          }).connect(port, '127.0.0.1'),
      },
      (res) => {
        responded = true;
        clearTimeout(responseTimer);
        const bytesWrittenAtResponse = written;
        const answer = (body: string): RawResponse => ({ status: res.statusCode ?? 0, headers: res.headers, body, bytesWrittenAtResponse, writeError });
        // An MCP event stream stays open: its status and headers are the answer.
        if (String(res.headers['content-type'] ?? '').includes('text/event-stream')) {
          settle(() => resolve(answer('')));
          req.destroy();
          return;
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (piece: string) => (body += piece));
        res.on('end', () => settle(() => resolve(answer(body))));
        res.on('error', (error) => settle(() => reject(error)));
      }
    );
    // Once the response has started, its own 'end' or 'error' settles the call, even if the socket fails after it.
    req.on('error', (error) => {
      if (!responded) settle(() => reject(writeError ?? error));
    });
    const fail = (error: unknown): void => {
      settle(() => reject(error));
      req.destroy();
    };
    // Armed only once the request exists. `settle` and the response callback read it from events, which run after this.
    const responseTimer = setTimeout(() => fail(new Error(`no response within ${responseTimeoutMs} ms`, { cause: writeError })), responseTimeoutMs);

    const pump = (): void => {
      for (;;) {
        if (responded || settled || writeError) return;
        let next: IteratorResult<Buffer>;
        try {
          next = iterator.next();
        } catch (error) {
          // Most pulls run from a 'drain' event, where a throw would escape the promise.
          fail(error);
          return;
        }
        if (next.done) {
          req.end();
          return;
        }
        const { length } = next.value;
        // Counted once the connection has taken the chunk; a write the server's close made fail is not counted.
        const accepted = (error?: Error | null): void => {
          if (!error && !writeError) written += length;
        };
        if (!req.write(next.value, accepted)) {
          req.once('drain', pump);
          return;
        }
      }
    };
    pump();
  });
}

/** `total` bytes as chunks of at most `size` bytes, generated lazily. */
export function* chunksOf(total: number, size = 64 * 1024, fill = 0x20): Iterable<Buffer> {
  for (let sent = 0; sent < total; sent += size) yield Buffer.alloc(Math.min(size, total - sent), fill);
}

/** `buffer` cut into chunks of at most `size` bytes, so it is sent as a streamed body. */
export function split(buffer: Buffer, size = 64 * 1024): Buffer[] {
  const chunks: Buffer[] = [];
  for (let at = 0; at < buffer.length; at += size) chunks.push(buffer.subarray(at, at + size));
  return chunks;
}

/** A JSON body of exactly `bytes` bytes: `json` followed by spaces (JSON allows trailing whitespace). */
export function padJson(json: unknown, bytes: number): Buffer {
  const text = Buffer.from(JSON.stringify(json));
  if (text.length > bytes) throw new Error(`the JSON is already ${text.length} bytes, over ${bytes}`);
  return Buffer.concat([text, Buffer.alloc(bytes - text.length, 0x20)]);
}
