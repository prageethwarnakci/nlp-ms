/**
 * GitHub issue #349 item 2: does the integration tests' HttpRestApiClient (tests/integration/helpers/http-client.ts)
 * lose an early 413 the way `sendRaw` did before #339 (PR #341)? A server that refuses a large body answers 413 and
 * closes while the client is still sending the body. The 10 MB body-cap test in
 * tests/integration/interfaces/knowledge-rest-api.test.ts posts through this client, over plain HTTP like every
 * integration test (the ingress at http://nlp-ms.127.0.0.1.nip.io:8180, or an http MCP_BASE_URL).
 *
 * Over plain HTTP it does not, and this file pins that. `sendRaw` wrote its body in chunks from JavaScript. A chunk
 * written after the server had answered and closed failed at once, and Node destroyed the socket before it read the
 * answer. This client calls `req.write(body)` and `req.end()` before the request has a socket, so Node hands the whole
 * request to the socket in one write once it has one: at connect, or on the next tick for a reused keep-alive socket.
 * The server cannot answer that request before the write, because it needs the request's headers. Every later write
 * is libuv sending the rest of that same write, and libuv does it in the socket's I/O callback after it has read what
 * arrived. Node runs the response's 'data' and 'end' in the tick queue after that read, before libuv tries the write.
 * TCP delivers every byte the server sent before its close ahead of the close, so the whole answer is read, and settles
 * the request, before the failed write is reported. The `https` branch (TLS) is not covered: the suite never uses it.
 *
 * The order is forced as in send-raw-early-answer.test.ts. The server runs in a worker thread and never reads the
 * body, so the client's 32 MB body stays stuck in its write queue. Once it is, this thread blocks until the server has
 * answered and closed. The client then finds the answer and the closed connection waiting together, and its next write
 * fails. Each test checks that the write did fail (the connection's error, with syscall `write`) as well as what the
 * client returned. Two more orders are forced: an answer the client reads in two turns, the second arriving with the
 * reset, and an answer on a keep-alive connection the client reuses from an earlier request.
 *
 * The forced order is one that Linux (the platform CI runs on) gives and macOS does not (#667). Linux's epoll hands libuv one
 * event for a socket that has an unread answer and a reset waiting, and libuv reads before it writes. macOS's kqueue hands
 * libuv the event of the failed write first: the write fails, Node destroys the socket, and the answer, which the kernel still
 * holds, is never read. That is the operating system, not the Node version: Node 24.23.0 and 26.15.0 behave the same on macOS.
 * So on macOS the two cases that need that answer read first on a fresh connection are skipped (`onMacOS`), and the other
 * cases expect the error name macOS gives for a reset, EPIPE where Linux gives ECONNRESET (`RESET_ERROR_CODE`). Linux keeps
 * all seven. With a free event loop, which is how the integration suite runs, the client returns an early 413 on macOS too
 * (20 of 20 runs, with the reset 0 to 20 ms after the answer): only the order forced here is lost.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { once } from 'node:events';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { Worker } from 'node:worker_threads';
import { HttpRestApiClient, type RestApiResponse } from '../../integration/helpers/http-client';

/** macOS (kqueue) differs from Linux (epoll) in what this file forces: see the header. */
const onMacOS = process.platform === 'darwin';
/**
 * The error name a reset surfaces as, on the connection and in the rejection. Linux reports the pending ECONNRESET (on the
 * write, or on the read when no answer came back). macOS reports a write after a reset as EPIPE.
 */
const RESET_ERROR_CODE = onMacOS ? 'EPIPE' : 'ECONNRESET';

/** Shared with the worker: [phase, mode]. */
const PHASE = 0;
const MODE = 1;
/** The client's body is stuck in its write queue and this thread is about to block: the server may act. */
const CLIENT_BLOCKED = 1;
/** The server has acted and its socket is closed. */
const SERVER_CLOSED = 2;
/** splitAnswerThenReset: the server has sent the first part of its answer and waits. */
const SERVER_SENT_PART = 3;
/** splitAnswerThenReset: the client has read that part and this thread is about to block again. */
const CLIENT_READ_PART = 4;

const MODES = {
  answerThenReset: 0,
  answerHalfCloseThenClose: 1,
  resetWithoutAnswer: 2,
  truncatedAnswerThenReset: 3,
  splitAnswerThenReset: 4,
  reusedConnectionAnswerThenReset: 5,
} as const;
type Mode = keyof typeof MODES;

/** The 413 the nginx ingress sends for a body over its limit: HTML, which the client reports as INVALID_JSON. */
const NGINX_413 = '<html><head><title>413 Request Entity Too Large</title></head><body>413 Request Entity Too Large</body></html>';
/** nlp-ms's own 413 (src/interfaces/mcp.ts). */
const NLP_MS_413 = '{"success":false,"error":{"code":"PAYLOAD_TOO_LARGE","message":"Request body too large"}}';
/** A complete 413 answer, headers and body, that closes the connection. */
const answer413 = (body: string): string =>
  `HTTP/1.1 413 Payload Too Large\r\nContent-Type: ${body.startsWith('<') ? 'text/html' : 'application/json'}\r\n` +
  `Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
const NGINX_ANSWER = answer413(NGINX_413);
const NLP_MS_ANSWER = answer413(NLP_MS_413);
/** How much of nlp-ms's answer splitAnswerThenReset holds back for its second part. */
const HELD_BACK = 30;

/**
 * A raw TCP server that never reads a byte of the 413'd request (`pauseOnConnect`), so its body stays unread and
 * closing the socket sends a reset. Each connection waits for CLIENT_BLOCKED, does what its mode says, then sets
 * SERVER_CLOSED:
 * - answerThenReset: write nginx's complete 413 with `Connection: close`, then reset (the client's next write:
 *   ECONNRESET);
 * - answerHalfCloseThenClose: write nlp-ms's 413 and half-close, then close with the body unread, as nlp-ms's server
 *   does after a 413 (the client's next write: EPIPE);
 * - resetWithoutAnswer: reset with no answer at all;
 * - truncatedAnswerThenReset: write the 413's headers and part of its body, then reset;
 * - splitAnswerThenReset: write all of nlp-ms's 413 but its last HELD_BACK bytes and set SERVER_SENT_PART; once the
 *   client has set CLIENT_READ_PART, write the rest, then reset;
 * - reusedConnectionAnswerThenReset: first read one request with no body and answer it 200 with keep-alive, then stop
 *   reading, and act as answerThenReset on the next request the connection carries.
 */
const SERVER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const net = require('node:net');
const shared = new Int32Array(workerData.shared);
const nginx = ${JSON.stringify(NGINX_ANSWER)};
const nlpMs = ${JSON.stringify(NLP_MS_ANSWER)};
const setPhase = (phase) => { Atomics.store(shared, ${PHASE}, phase); Atomics.notify(shared, ${PHASE}); };
const phaseLeaves = async (phase) => { const wait = Atomics.waitAsync(shared, ${PHASE}, phase); if (wait.async) await wait.value; };
const closed = () => setPhase(${SERVER_CLOSED});
const answerFirstRequest = (socket) => new Promise((resolve) => {
  let seen = '';
  const onData = (chunk) => {
    seen += chunk;
    if (!seen.includes('\\r\\n\\r\\n')) return;
    socket.pause();
    socket.off('data', onData);
    socket.write('HTTP/1.1 200 OK\\r\\nContent-Type: application/json\\r\\nContent-Length: 2\\r\\nConnection: keep-alive\\r\\n\\r\\n{}', resolve);
  };
  socket.on('data', onData);
  socket.resume();
});
const server = net.createServer({ pauseOnConnect: true }, async (socket) => {
  socket.on('error', () => {});
  const mode = Atomics.load(shared, ${MODE});
  if (mode === ${MODES.reusedConnectionAnswerThenReset}) await answerFirstRequest(socket);
  await phaseLeaves(0);
  if (mode === ${MODES.answerThenReset} || mode === ${MODES.reusedConnectionAnswerThenReset}) socket.write(nginx, () => { socket.resetAndDestroy(); closed(); });
  else if (mode === ${MODES.answerHalfCloseThenClose}) socket.end(nlpMs, () => { socket.destroy(); closed(); });
  else if (mode === ${MODES.truncatedAnswerThenReset}) socket.write(nlpMs.slice(0, -${HELD_BACK}), () => { socket.resetAndDestroy(); closed(); });
  else if (mode === ${MODES.splitAnswerThenReset}) {
    await new Promise((resolve) => socket.write(nlpMs.slice(0, -${HELD_BACK}), resolve));
    setPhase(${SERVER_SENT_PART});
    await phaseLeaves(${SERVER_SENT_PART});
    socket.write(nlpMs.slice(-${HELD_BACK}), () => { socket.resetAndDestroy(); closed(); });
  } else { socket.resetAndDestroy(); closed(); }
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
`;

/** Far more than loopback's socket buffers hold, so most of the body is still in the client's write queue. */
const BODY_BYTES = 32 * 1024 * 1024;

const shared = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));
const worker = new Worker(SERVER_SOURCE, { eval: true, workerData: { shared: shared.buffer } });
/** An HTTP server that reads the whole body, then answers 200 with its length. */
const bodyReader = http.createServer((req, res) => {
  let length = 0;
  req.on('data', (chunk: Buffer) => (length += chunk.length));
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, data: { received: length } }));
  });
});
/** The worker's port and the body reader's, once both listen. */
let port: number;
let bodyReaderPort: number;

beforeAll(async () => {
  const [[workerPort]] = await Promise.all([once(worker, 'message'), once(bodyReader.listen(0, '127.0.0.1'), 'listening')]);
  port = workerPort as number;
  bodyReaderPort = (bodyReader.address() as AddressInfo).port;
});

afterAll(async () => {
  bodyReader.closeAllConnections();
  await Promise.all([worker.terminate(), new Promise((resolve) => bodyReader.close(resolve))]);
});

/** The default agent's sockets to the worker, in use (`sockets`) or kept alive and idle (`freeSockets`). */
function agentSockets(pool: 'sockets' | 'freeSockets'): Socket[] {
  return Object.values(http.globalAgent[pool])
    .flat()
    .filter((socket): socket is Socket => socket !== undefined && socket.remotePort === port);
}

/** Poll every 5 ms until `found()` returns a value, for at most 5 s. */
async function poll<T>(what: string, found: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const value = found();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`${what} within 5 s`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Block this thread while PHASE is `phase`; fail if the server leaves it there for 5 s. */
function blockWhile(phase: number): void {
  if (Atomics.wait(shared, PHASE, phase, 5_000) === 'timed-out') throw new Error('the test server did not act within 5 s');
}

function setPhase(phase: number): void {
  Atomics.store(shared, PHASE, phase);
  Atomics.notify(shared, PHASE);
}

interface Sent {
  /** What the client returned, or the error it rejected with. */
  outcome: { response: RestApiResponse & { headers?: http.IncomingHttpHeaders } } | { error: Error };
  /** The error the client's connection closed with: here, the write of the rest of the body that the close made fail. */
  connectionError: Error | null;
  /** The connection the request went out on. */
  socket: Socket;
  /** splitAnswerThenReset: the bytes the client had read when the server sent the rest of its answer. */
  bytesReadBeforeRest?: number;
}

/**
 * POST a 32 MB body to the worker in `mode`. Once the body is stuck, block this thread until the server has acted and
 * closed, so the client meets the server's answer (if any) and the closed connection together. When the server sends
 * part of its answer first, let the client read it, then block again until the server has sent the rest and closed.
 */
async function postPastTheServersClose(mode: Mode, client = new HttpRestApiClient({ baseUrl: `http://127.0.0.1:${port}`, timeout: 10_000 })): Promise<Sent> {
  Atomics.store(shared, PHASE, 0);
  Atomics.store(shared, MODE, MODES[mode]);
  const earlier = new Set(agentSockets('sockets'));
  // Settled into a value at once, so a rejection while this thread waits is never unhandled.
  const outcome = client.post('/api/v1/knowledge', { uri: 'test:too-large.md', content: 'x'.repeat(BODY_BYTES) }).then(
    (response) => ({ response }),
    (error: Error) => ({ error })
  );
  const socket = await poll('the client body never got stuck in its write queue', () =>
    agentSockets('sockets').find((s) => !earlier.has(s) && !s.connecting && s.writableLength > 0)
  );
  const closedWith = new Promise<Error | null>((resolve) => socket.once('close', () => resolve(socket.errored)));
  setPhase(CLIENT_BLOCKED);
  blockWhile(CLIENT_BLOCKED);
  let bytesReadBeforeRest: number | undefined;
  if (Atomics.load(shared, PHASE) === SERVER_SENT_PART) {
    const readBefore = socket.bytesRead;
    bytesReadBeforeRest = await poll('the client never read the first part of the answer', () =>
      socket.bytesRead > readBefore ? socket.bytesRead : undefined
    );
    setPhase(CLIENT_READ_PART);
    blockWhile(CLIENT_READ_PART);
  }
  return { outcome: await outcome, connectionError: await closedWith, socket, bytesReadBeforeRest };
}

describe('HttpRestApiClient returns an answer the server sent before it closed, though the next write fails (#349)', () => {
  // Skipped on macOS, like the next case: its kqueue runs the failed write before it reads the answer, so the 413 is lost (header).
  test.skipIf(onMacOS)('the ingress answers 413 and resets while the body is still being sent: the 413 is returned, not ECONNRESET', async () => {
    const { outcome, connectionError } = await postPastTheServersClose('answerThenReset');

    expect(outcome).toMatchObject({
      response: {
        success: false,
        error: { code: 'INVALID_JSON', message: expect.stringContaining('413 Request Entity Too Large') },
        headers: { connection: 'close' },
      },
    });
    expect(connectionError).toMatchObject({ code: RESET_ERROR_CODE, syscall: 'write' });
  });

  test.skipIf(onMacOS)('nlp-ms answers 413, half-closes and closes with the body unread: the 413 is returned, not EPIPE', async () => {
    const { outcome, connectionError } = await postPastTheServersClose('answerHalfCloseThenClose');

    expect(outcome).toMatchObject({
      response: { success: false, error: { code: 'PAYLOAD_TOO_LARGE' }, headers: { connection: 'close' } },
    });
    expect(connectionError).toMatchObject({ code: 'EPIPE', syscall: 'write' });
  });

  test('the client reads the answer in two turns, its end arriving with the reset: the 413 is returned', async () => {
    const { outcome, connectionError, bytesReadBeforeRest } = await postPastTheServersClose('splitAnswerThenReset');

    expect(outcome).toMatchObject({
      response: { success: false, error: { code: 'PAYLOAD_TOO_LARGE' }, headers: { connection: 'close' } },
    });
    expect(connectionError).toMatchObject({ code: RESET_ERROR_CODE, syscall: 'write' });
    // The first turn read the headers and part of the body: all of the answer but what the server held back.
    expect(bytesReadBeforeRest).toBe(Buffer.byteLength(NLP_MS_ANSWER) - HELD_BACK);
  });

  test('the request reuses a keep-alive connection from an earlier request, then gets 413 and a reset: the 413 is returned', async () => {
    Atomics.store(shared, PHASE, 0);
    Atomics.store(shared, MODE, MODES.reusedConnectionAnswerThenReset);
    const client = new HttpRestApiClient({ baseUrl: `http://127.0.0.1:${port}`, timeout: 10_000 });
    expect(await client.get('/api/v1/version')).toMatchObject({ success: true, data: {} });
    const kept = await poll('the first request left no idle keep-alive connection', () => {
      const idle = agentSockets('freeSockets');
      return idle.length === 1 ? idle[0] : undefined;
    });

    const { outcome, connectionError, socket } = await postPastTheServersClose('reusedConnectionAnswerThenReset', client);

    expect(socket).toBe(kept);
    expect(outcome).toMatchObject({
      response: {
        success: false,
        error: { code: 'INVALID_JSON', message: expect.stringContaining('413 Request Entity Too Large') },
        headers: { connection: 'close' },
      },
    });
    expect(connectionError).toMatchObject({ code: RESET_ERROR_CODE, syscall: 'write' });
  });
});

describe('HttpRestApiClient still rejects when no complete answer arrives (#349)', () => {
  test('the server resets without answering: the request fails with the reset', async () => {
    const { outcome } = await postPastTheServersClose('resetWithoutAnswer');

    expect(outcome).toMatchObject({ error: { message: expect.stringContaining(RESET_ERROR_CODE) } });
  });

  test('the server sends part of an answer, then resets: the request fails, it neither hangs nor returns the part', async () => {
    const { outcome, connectionError } = await postPastTheServersClose('truncatedAnswerThenReset');

    expect(outcome).toMatchObject({ error: { message: expect.stringContaining(RESET_ERROR_CODE) } });
    expect(connectionError).toMatchObject({ code: RESET_ERROR_CODE, syscall: 'write' });
  });
});

describe('HttpRestApiClient is unchanged for a server that reads the body (#349)', () => {
  test('a server that reads the whole body and answers 200: the answer is returned', async () => {
    const client = new HttpRestApiClient({ baseUrl: `http://127.0.0.1:${bodyReaderPort}`, timeout: 10_000 });
    const body = { content: 'x'.repeat(1024) };

    const response = await client.post('/api/v1/knowledge', body);

    expect(response).toMatchObject({ success: true, data: { received: Buffer.byteLength(JSON.stringify(body)) } });
  });
});
