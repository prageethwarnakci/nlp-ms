/**
 * Unit tests for the size limit of the body of POST /execute (GitHub #643, OpenSpec change
 * limit-plugin-execute-body).
 *
 * The plugin buffered the whole body however large it was, so one caller with a valid credential could
 * exhaust the pod's memory. A body over the limit is now answered 413 with `Connection: close` as soon as
 * the limit is crossed: from the declared `Content-Length` before any of it is read, else by counting.
 *
 * Everything goes through the real handlers on a real listening server. Tool handlers are spies, so no
 * kubectl or Qdrant call is made.
 */

import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { createServer, Server } from 'node:http';
import { connect } from 'node:net';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { AddressInfo } from 'node:net';

import { loadAuthConfig } from '../../src/auth';
import { startServer } from '../../src/index';
import {
  DEFAULT_MAX_BODY_BYTES,
  MAX_BODY_BYTES_ENV,
  createCheckContinueHandler,
  createRequestHandler,
  loadMaxBodyBytes,
} from '../../src/server';
import { TOOL_HANDLERS } from '../../src/tools';
import { headersOf, rawExchange } from './_helpers/raw-http';

const newToken = (): string => randomBytes(32).toString('hex');
const SERVER_TOKEN = newToken();
const WORKER_TOKEN = newToken();
const AUTH_ENV = { AGENTIC_TOOLS_SERVER_TOKEN: SERVER_TOKEN, AGENTIC_TOOLS_WORKER_TOKEN: WORKER_TOKEN };

/** A small limit, so that a test can cross it without megabytes. */
const LIMIT = 4096;
const TOO_LARGE_BODY = JSON.stringify({ error: `Request body exceeds the limit of ${LIMIT} bytes` });

const CREDENTIALS: Array<[string, string]> = [
  ['server', SERVER_TOKEN],
  ['worker', WORKER_TOKEN],
];

let consoleLines: string[];
let invoked: Array<Record<string, unknown>>;
const servers: Server[] = [];
let port: number;
let baseUrl: string;

/** A plugin as src/index.ts wires it: the request handler and the `Expect: 100-continue` listener. */
async function startPlugin(limit: number): Promise<number> {
  const config = loadAuthConfig(AUTH_ENV);
  const server = createServer(createRequestHandler(config, limit));
  server.on('checkContinue', createCheckContinueHandler(config, limit));
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

/** A `knowledge_chunk` call whose JSON text is exactly `bytes` bytes long (both tokens may make it). */
function bodyOfBytes(bytes: number): string {
  const build = (content: string): string =>
    JSON.stringify({ hook: 'invoke', sessionId: 's', payload: { tool: 'knowledge_chunk', args: { content }, state: {} } });
  const body = build('a'.repeat(bytes - Buffer.byteLength(build(''))));
  expect(Buffer.byteLength(body)).toBe(bytes);
  return body;
}

const head = (token: string, extra: string[]): string[] => [
  'POST /execute HTTP/1.1',
  'Host: 127.0.0.1',
  `Authorization: Bearer ${token}`,
  'Content-Type: application/json',
  ...extra,
];

const chunk = (data: string): string => `${Buffer.byteLength(data).toString(16)}\r\n${data}\r\n`;

const events = (name: string): Array<Record<string, unknown>> =>
  consoleLines.flatMap((line) => {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      return parsed.event === name ? [parsed] : [];
    } catch {
      return [];
    }
  });

beforeAll(async () => {
  port = await startPlugin(LIMIT);
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

beforeEach(() => {
  consoleLines = [];
  invoked = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map((a) => String(a)).join(' '));
    });
  }
  for (const name of Object.keys(TOOL_HANDLERS)) {
    vi.spyOn(TOOL_HANDLERS, name).mockImplementation(async (...args: unknown[]) => {
      invoked.push(args[0] as Record<string, unknown>);
      return { spied: name };
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(CREDENTIALS)('a body over the limit, %s token', (callerClass, token) => {
  it('is refused from its declared Content-Length, before a byte of it is sent', async () => {
    // Nothing of the body is written: only an answer decided from the header can arrive.
    const exchange = await rawExchange(port, head(token, [`Content-Length: ${LIMIT + 1}`]));

    expect(exchange.statuses).toEqual([413]);
    expect(headersOf(exchange.head).get('connection')).toBe('close');
    expect(exchange.body).toBe(TOO_LARGE_BODY);
    expect(invoked).toEqual([]);
    expect(events('plugin_body_too_large')).toEqual([
      { level: 'warn', event: 'plugin_body_too_large', callerClass, limitBytes: LIMIT },
    ]);
  });

  it('is refused as soon as a chunked body crosses the limit, while the client has not ended it', async () => {
    // One byte over, in two chunks, and no last-chunk: an answer that waits for the end never comes.
    const exchange = await rawExchange(port, head(token, ['Transfer-Encoding: chunked']), {
      body: chunk('a'.repeat(LIMIT)) + chunk('b'),
    });

    expect(exchange.statuses).toEqual([413]);
    expect(headersOf(exchange.head).get('connection')).toBe('close');
    expect(exchange.body).toBe(TOO_LARGE_BODY);
    expect(invoked).toEqual([]);
    expect(events('plugin_body_too_large')).toHaveLength(1);
  });

  it('is refused when it is otherwise a valid call, one byte over', async () => {
    const response = await fetch(`${baseUrl}/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: bodyOfBytes(LIMIT + 1),
    });

    expect(response.status).toBe(413);
    expect(response.headers.get('connection')).toBe('close');
    expect(await response.text()).toBe(TOO_LARGE_BODY);
    expect(invoked).toEqual([]);
  });

  it('gets no 100 Continue when it asks for one', async () => {
    const exchange = await rawExchange(port, head(token, [`Content-Length: ${LIMIT + 1}`, 'Expect: 100-continue']), {
      body: 'a'.repeat(LIMIT + 1),
      afterContinue: true,
    });

    expect(exchange.statuses).toEqual([413]);
    expect(headersOf(exchange.head).get('connection')).toBe('close');
    expect(exchange.body).toBe(TOO_LARGE_BODY);
    expect(invoked).toEqual([]);
  });

  it('keeps the plugin serving the next request', async () => {
    await rawExchange(port, head(token, [`Content-Length: ${LIMIT + 1}`]));

    expect((await fetch(`${baseUrl}/health`)).status).toBe(200);
  });
});

describe.each(CREDENTIALS)('a body at the limit, %s token', (_callerClass, token) => {
  it('runs the tool when Content-Length says exactly the limit', async () => {
    const response = await fetch(`${baseUrl}/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: bodyOfBytes(LIMIT),
    });

    expect(response.status).toBe(200);
    expect(invoked).toHaveLength(1);
    expect(events('plugin_body_too_large')).toEqual([]);
  });

  it('runs the tool when a chunked body ends at exactly the limit', async () => {
    const body = bodyOfBytes(LIMIT);
    const exchange = await rawExchange(port, head(token, ['Transfer-Encoding: chunked', 'Connection: close']), {
      body: `${chunk(body.slice(0, 100))}${chunk(body.slice(100))}0\r\n\r\n`,
    });

    expect(exchange.statuses).toEqual([200]);
    expect(invoked).toHaveLength(1);
  });

  it('is invited with 100 Continue and runs the tool', async () => {
    const exchange = await rawExchange(
      port,
      head(token, [`Content-Length: ${LIMIT}`, 'Expect: 100-continue', 'Connection: close']),
      { body: bodyOfBytes(LIMIT), afterContinue: true }
    );

    expect(exchange.statuses).toEqual([100, 200]);
    expect(invoked).toHaveLength(1);
  });
});

describe('the order of the checks', () => {
  it('answers 401, not 413, to an over-limit request with no valid token', async () => {
    const exchange = await rawExchange(port, head(newToken(), [`Content-Length: ${LIMIT + 1}`]));

    expect(exchange.statuses).toEqual([401]);
    expect(events('plugin_body_too_large')).toEqual([]);
  });

  it('counts bytes and not characters', async () => {
    // LIMIT/3 + 1 three-byte characters: under the limit as a string, over it on the wire.
    const content = '€'.repeat(Math.ceil(LIMIT / 3) + 1);
    const body = JSON.stringify({ hook: 'invoke', payload: { tool: 'knowledge_chunk', args: { content } } });
    expect(body.length).toBeLessThan(LIMIT);
    expect(Buffer.byteLength(body)).toBeGreaterThan(LIMIT);

    const exchange = await rawExchange(port, head(SERVER_TOKEN, ['Transfer-Encoding: chunked']), { body: chunk(body) });

    expect(exchange.statuses).toEqual([413]);
  });

  it('does not buffer an endless body: the answer comes and the connection closes', async () => {
    const socket = connect(port, '127.0.0.1');
    await once(socket, 'connect');
    const received: Buffer[] = [];
    socket.on('data', (data: Buffer) => received.push(data));
    socket.on('error', () => undefined);
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    socket.write(`${head(SERVER_TOKEN, ['Transfer-Encoding: chunked']).join('\r\n')}\r\n\r\n`);
    const piece = chunk('a'.repeat(1024));
    const feeder = setInterval(() => {
      if (socket.writable) socket.write(piece);
    }, 1);

    try {
      await closed;
    } finally {
      clearInterval(feeder);
      socket.destroy();
    }

    expect(Buffer.concat(received).toString('utf8')).toContain('HTTP/1.1 413 ');
  });
});

describe('the limit', () => {
  it('is 65,011,712 bytes by default: six bytes for each of 10,485,760 characters, and 2 MiB', () => {
    expect(DEFAULT_MAX_BODY_BYTES).toBe(65_011_712);
    expect(DEFAULT_MAX_BODY_BYTES).toBe(6 * 10_485_760 + 2 * 1_048_576);
  });

  it('is read from AGENTIC_TOOLS_MAX_BODY_BYTES', () => {
    expect(MAX_BODY_BYTES_ENV).toBe('AGENTIC_TOOLS_MAX_BODY_BYTES');
    expect(loadMaxBodyBytes({ [MAX_BODY_BYTES_ENV]: '123456789' })).toBe(123_456_789);
  });

  it('is the default, with no warning, when the variable is unset or empty', () => {
    expect(loadMaxBodyBytes({})).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(loadMaxBodyBytes({ [MAX_BODY_BYTES_ENV]: '' })).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(consoleLines).toEqual([]);
  });

  it.each(['0', '-1', '10MiB', '1e7', '1.5', ' 100 ', 'unlimited', '9007199254740993'])(
    'is the default, with one warning that does not repeat the value, for %j',
    (value) => {
      expect(loadMaxBodyBytes({ [MAX_BODY_BYTES_ENV]: value })).toBe(DEFAULT_MAX_BODY_BYTES);
      expect(events('plugin_body_limit_invalid')).toEqual([
        { level: 'warn', event: 'plugin_body_limit_invalid', variable: MAX_BODY_BYTES_ENV, limitBytes: DEFAULT_MAX_BODY_BYTES },
      ]);
    }
  );

  it('is what startServer applies, to the request handler and to Expect: 100-continue alike', async () => {
    const server = startServer({ ...AUTH_ENV, PORT: '0', HOST: '127.0.0.1', [MAX_BODY_BYTES_ENV]: String(LIMIT) }, vi.fn());
    if (!server) throw new Error('the plugin did not start a server');
    servers.push(server);
    if (!server.listening) await once(server, 'listening');
    const started = (server.address() as AddressInfo).port;

    const plain = await rawExchange(started, head(SERVER_TOKEN, [`Content-Length: ${LIMIT + 1}`]));
    const expecting = await rawExchange(started, head(SERVER_TOKEN, [`Content-Length: ${LIMIT + 1}`, 'Expect: 100-continue']));

    expect(plain.statuses).toEqual([413]);
    expect(expecting.statuses).toEqual([413]);
  });
});

/**
 * The largest calls the server makes, under the default limit, written as the server writes them
 * (JSON.stringify, src/core/plugin-client.ts). A knowledge ingest holds at most 10,485,760 characters of
 * content (KNOWLEDGE_CONTENT_MAX_LENGTH), and the server takes at most 1 MiB of uri and metadata beside it.
 */
describe('the largest legitimate calls fit under the default limit', () => {
  const MAX_CONTENT_CHARACTERS = 10_485_760;
  let defaultUrl: string;

  beforeAll(async () => {
    defaultUrl = `http://127.0.0.1:${await startPlugin(DEFAULT_MAX_BODY_BYTES)}`;
  });

  const call = async (tool: string, args: Record<string, unknown>): Promise<{ status: number; bytes: number }> => {
    const body = JSON.stringify({ hook: 'invoke', sessionId: 'unit-session', payload: { tool, args, state: {} } });
    const response = await fetch(`${defaultUrl}/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${WORKER_TOKEN}`, 'Content-Type': 'application/json' },
      body,
    });
    await response.arrayBuffer();
    return { status: response.status, bytes: Buffer.byteLength(body) };
  };

  it('knowledge_chunk of a document at the content limit whose every character takes six bytes', async () => {
    const content = '\u0001'.repeat(MAX_CONTENT_CHARACTERS);
    const uri = `https://example.com/${'u'.repeat(1_048_000)}`;

    const reply = await call('knowledge_chunk', { content, uri, version: 1 });

    expect(reply.bytes).toBeGreaterThan(6 * MAX_CONTENT_CHARACTERS);
    expect(reply.status).toBe(200);
    expect(invoked[0].content as string).toHaveLength(MAX_CONTENT_CHARACTERS);
  });

  it('vector_store of a chunk with 1 MiB of metadata and a 4,096-dimension embedding', async () => {
    const reply = await call('vector_store', {
      collection: 'knowledge-base',
      id: '00000000-0000-0000-0000-000000000000',
      embedding: Array.from({ length: 4096 }, (_, index) => Math.sin(index + 1)),
      payload: { content: '\u0001'.repeat(1000), uri: 'https://example.com/a', metadata: { note: 'm'.repeat(1_048_576) } },
    });

    expect(reply.status).toBe(200);
    expect(invoked).toHaveLength(1);
  });
});
