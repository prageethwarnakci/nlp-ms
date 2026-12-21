/**
 * A raw HTTP/1.1 exchange over a socket, for what `fetch` and a header object cannot say (GitHub #619, audit findings A-001 and A-002):
 * two header lines of one name, and `Expect: 100-continue` with a `Content-Length` and no body yet.
 *
 * The caller gives the request head as lines (no blank line at the end) and, optionally, a body. The exchange ends when the server closes
 * the connection (every request in these tests says `Connection: close`, and the plugin's 401 says it too), or fails after `timeoutMs`.
 * The client socket is always destroyed, whatever the outcome, so an open socket cannot hold the test run.
 */

import { connect } from 'node:net';
import { connect as connectTls } from 'node:tls';
import { once } from 'node:events';

export interface RawOptions {
  /** Written after the head. With `afterContinue`, written only once the server has sent `100 Continue`; never written if it does not. */
  body?: string;
  afterContinue?: boolean;
  timeoutMs?: number;
  /** Speak TLS, trusting this CA, to a certificate for `localhost` (GitHub #646). */
  ca?: string;
}

export interface RawExchange {
  /** Everything the server sent. */
  raw: string;
  /** The status codes in the order sent: [100, 200] for `100 Continue` and then the answer, [401] for a refusal with no invitation. */
  statuses: number[];
  /** The head (status line and header lines) of the last response. */
  head: string;
  /** The body of the last response. */
  body: string;
}

export async function rawExchange(port: number, headLines: string[], options: RawOptions = {}): Promise<RawExchange> {
  const socket = options.ca === undefined ? connect(port, '127.0.0.1') : connectTls({ port, host: '127.0.0.1', ca: options.ca, servername: 'localhost' });
  await once(socket, options.ca === undefined ? 'connect' : 'secureConnect');

  const chunks: Buffer[] = [];
  let bodySent = false;
  const sendBody = (): void => {
    if (bodySent || options.body === undefined) return;
    bodySent = true;
    socket.write(options.body);
  };

  socket.on('data', (chunk: Buffer) => {
    chunks.push(chunk);
    if (options.afterContinue && Buffer.concat(chunks).toString('utf8').includes('100 Continue')) sendBody();
  });
  // A reset that arrives before the answer is not what these tests are about: the answer, or its absence, is.
  socket.on('error', () => undefined);
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the server did not close the connection in time')), options.timeoutMs ?? 3000);
  });

  try {
    socket.write(`${headLines.join('\r\n')}\r\n\r\n`);
    if (!options.afterContinue) sendBody();
    await Promise.race([closed, timeout]);
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }

  const raw = Buffer.concat(chunks).toString('utf8');
  const starts = [...raw.matchAll(/^HTTP\/1\.1 (\d{3}) /gm)];
  const statuses = starts.map((match) => Number(match[1]));
  const last = starts.length > 0 ? raw.slice(starts[starts.length - 1].index) : '';
  const split = last.indexOf('\r\n\r\n');
  return {
    raw,
    statuses,
    head: split === -1 ? last : last.slice(0, split),
    body: split === -1 ? '' : last.slice(split + 4),
  };
}

/** The header lines of a response head as a Headers object, so a test can reuse what it checks for a `fetch` reply. */
export function headersOf(head: string): Headers {
  const headers = new Headers();
  for (const line of head.split('\r\n').slice(1)) {
    const colon = line.indexOf(':');
    if (colon > 0) headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  return headers;
}
