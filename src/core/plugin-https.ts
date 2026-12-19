/**
 * The TLS transport of a plugin entry that names a CA bundle (GitHub #646, OpenSpec change add-plugin-tls, design D6).
 *
 * `postOverTls` behaves as `fetch` does for the one request `PluginClient` makes, so the client handles the answer in one
 * code path: it resolves with a `Response` at the headers, rejects with `TypeError('fetch failed', { cause })` or with the
 * signal's `AbortError`, and with `redirect: 'error'` rejects a redirect. Unlike `fetch` it never follows a redirect, and it
 * trusts the given bundle and nothing else (not the system store, not NODE_EXTRA_CA_CERTS).
 */

import { X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';

const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
/** The statuses a `Response` holds no body for. */
const BODILESS_STATUSES: readonly number[] = [204, 205, 304];
const PEM_BEGIN = '-----BEGIN CERTIFICATE-----';

export function isHttpsUrl(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The bundle's text, or undefined when it cannot be read or holds no certificate. An empty `ca` would make Node use the
 * system's root certificates, so a bundle that returns undefined here must send nothing.
 */
export async function readCaBundle(path: string): Promise<string | undefined> {
  try {
    const pem = await readFile(path, 'utf8');
    const holdsOne = pem
      .split(PEM_BEGIN)
      .slice(1)
      .some((block) => {
        try {
          return Boolean(new X509Certificate(`${PEM_BEGIN}${block}`));
        } catch {
          return false;
        }
      });
    return holdsOne ? pem : undefined;
  } catch {
    return undefined;
  }
}

export interface TlsPost {
  method: 'POST';
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
  redirect?: 'error';
  /** PEM of the CA certificates: the only ones trusted. */
  ca: string;
}

export function postOverTls(url: string, init: TlsPost): Promise<Response> {
  return new Promise((resolve, reject) => {
    const fail = (error: unknown) => reject(init.signal.aborted ? init.signal.reason : new TypeError('fetch failed', { cause: error }));
    try {
      const target = new URL(url);
      // fetch refuses a URL with user info; node:https would send it as Basic authentication.
      if (target.protocol !== 'https:' || target.username !== '' || target.password !== '') {
        throw new Error('the URL is not https or holds user info');
      }
      const outgoing = request(
        target,
        {
          method: init.method,
          headers: { ...init.headers, 'Content-Length': String(Buffer.byteLength(init.body)) },
          ca: init.ca,
          // Stated, so NODE_TLS_REJECT_UNAUTHORIZED=0 does not switch verification off.
          rejectUnauthorized: true,
          signal: init.signal,
        },
        (incoming) => {
          try {
            if (init.redirect === 'error' && REDIRECT_STATUSES.includes(incoming.statusCode ?? 0)) {
              throw new Error('unexpected redirect');
            }
            resolve(toResponse(incoming, init.signal));
          } catch (error) {
            incoming.destroy();
            fail(error);
          }
        }
      );
      outgoing.on('error', fail);
      // Without an answer (a 101 closes the connection this way); after one, the promise is already settled.
      outgoing.on('close', () => fail(new Error('the connection closed without an answer')));
      outgoing.end(init.body);
    } catch (error) {
      fail(error);
    }
  });
}

function toResponse(incoming: IncomingMessage, signal: AbortSignal): Response {
  const status = incoming.statusCode ?? 0;
  if (BODILESS_STATUSES.includes(status)) {
    incoming.resume();
    return new Response(null, { status });
  }
  return new Response(bodyOf(incoming, signal), { status });
}

/**
 * The answer's body as a web stream, read as it is consumed and released when cancelled. It errors with the signal's
 * AbortError when the request was aborted, and with TypeError('terminated') when the connection ended early, as fetch does.
 * (`Readable.toWeb` reports an early end as an AbortError, which would read as a timeout.)
 */
function bodyOf(incoming: IncomingMessage, signal: AbortSignal): ReadableStream<Uint8Array> {
  let done = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = (error?: unknown) => {
        if (done) return;
        done = true;
        if (error === undefined) controller.close();
        else controller.error(signal.aborted ? signal.reason : new TypeError('terminated', { cause: error }));
      };
      incoming.on('data', (chunk: Buffer) => {
        if (done) return;
        controller.enqueue(chunk);
        if ((controller.desiredSize ?? 0) <= 0) incoming.pause();
      });
      incoming.on('end', () => finish());
      incoming.on('error', finish);
      incoming.on('close', () => {
        // With the whole message received, 'end' follows once the buffered data is read.
        if (!incoming.complete) finish(new Error('other side closed'));
      });
    },
    pull() {
      incoming.resume();
    },
    cancel() {
      done = true;
      incoming.destroy();
    },
  });
}
