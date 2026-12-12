/**
 * GitHub issue #339: `sendRaw` returns the response a server sent before it closed the connection, even when the
 * client's next write fails because of that close (EPIPE or ECONNRESET). It rejects only when no response arrives.
 *
 * request-input-limits-http.test.ts was flaky because that order is a race there: now and then the client wrote again
 * after the server had answered and closed, but before it had read the answer. Node then destroyed the socket and the
 * 413 waiting on it was never read. Here the order is forced every time. The server runs in a worker thread, so the
 * client can wait inside its body iterator, synchronously, until the server has answered and closed. The client's next
 * write then fails before the client has read anything.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Worker } from 'node:worker_threads';
import { chunksOf, sendRaw } from './_helpers/http-test-server';

/** Shared with the worker: [phase, mode]. */
const PHASE = 0;
const MODE = 1;
/** The client's first chunk is written: the server may act. */
const CLIENT_WROTE = 1;
/** The server has acted and its socket is closed. */
const SERVER_CLOSED = 2;

const MODES = { answerThenReset: 0, answerHalfCloseThenClose: 1, resetWithoutAnswer: 2, neverAnswer: 3 } as const;
type Mode = keyof typeof MODES;

/**
 * A raw TCP server that never reads a byte of the request (`pauseOnConnect`), so whatever the client sends stays
 * unread and closing the socket sends a reset. For every mode but `neverAnswer`, each connection waits for the
 * client's CLIENT_WROTE, then does what its mode says and sets SERVER_CLOSED:
 * - answerThenReset: write a complete 413 with `Connection: close`, then reset (the client's next write: ECONNRESET);
 * - answerHalfCloseThenClose: write the 413 and half-close, then close with the body unread, as nlp-ms's server does
 *   after a 413 (the client's next write: EPIPE);
 * - resetWithoutAnswer: reset with no answer at all;
 * - neverAnswer: hold the connection open and never answer.
 */
const SERVER_SOURCE = `
const { parentPort, workerData } = require('node:worker_threads');
const net = require('node:net');
const shared = new Int32Array(workerData.shared);
const body = '{"refused":true}';
const answer = 'HTTP/1.1 413 Payload Too Large\\r\\nContent-Type: application/json\\r\\nContent-Length: ' + body.length +
  '\\r\\nConnection: close\\r\\n\\r\\n' + body;
const held = [];
const closed = () => { Atomics.store(shared, ${PHASE}, ${SERVER_CLOSED}); Atomics.notify(shared, ${PHASE}); };
const server = net.createServer({ pauseOnConnect: true }, async (socket) => {
  socket.on('error', () => {});
  const mode = Atomics.load(shared, ${MODE});
  if (mode === ${MODES.neverAnswer}) { held.push(socket); return; }
  const wait = Atomics.waitAsync(shared, ${PHASE}, 0);
  if (wait.async) await wait.value;
  if (mode === ${MODES.answerThenReset}) socket.write(answer, () => { socket.resetAndDestroy(); closed(); });
  else if (mode === ${MODES.answerHalfCloseThenClose}) socket.end(answer, () => { socket.destroy(); closed(); });
  else { socket.resetAndDestroy(); closed(); }
});
server.listen(0, '127.0.0.1', () => parentPort.postMessage(server.address().port));
`;

const CHUNK = 64 * 1024;
/** More than any stream high-water mark, so the client waits for the socket to drain: the bytes are on the wire. */
const FIRST = 2 * CHUNK;

let worker: Worker;
let port: number;
/** An HTTP server that reads the whole body, then answers with the request's Connection header. */
const reader = createServer((req, res) => req.resume().on('end', () => res.end(String(req.headers.connection))));
let readerPort: number;
const shared = new Int32Array(new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT));

beforeAll(async () => {
  worker = new Worker(SERVER_SOURCE, { eval: true, workerData: { shared: shared.buffer } });
  port = await new Promise<number>((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  await new Promise<void>((resolve) => reader.listen(0, '127.0.0.1', resolve));
  readerPort = (reader.address() as AddressInfo).port;
});

afterAll(async () => {
  await worker?.terminate();
  reader.closeAllConnections();
  await new Promise((resolve) => reader.close(resolve));
});

/**
 * A body whose first FIRST bytes go out normally. Then it lets the server act and waits, blocking this thread, until
 * the server has closed, so every later chunk is written to a connection the server has already closed.
 */
function* bodyWrittenPastTheServersClose(): Iterable<Buffer> {
  yield Buffer.alloc(FIRST, 0x20);
  Atomics.store(shared, PHASE, CLIENT_WROTE);
  Atomics.notify(shared, PHASE);
  if (Atomics.wait(shared, PHASE, CLIENT_WROTE, 5_000) === 'timed-out') throw new Error('the test server did not act within 5 s');
  yield* chunksOf(8 * CHUNK);
}

function sendTo(mode: Mode, responseTimeoutMs?: number) {
  Atomics.store(shared, PHASE, 0);
  Atomics.store(shared, MODE, MODES[mode]);
  return sendRaw(port, { path: '/', body: bodyWrittenPastTheServersClose, ...(responseTimeoutMs === undefined ? {} : { responseTimeoutMs }) });
}

describe('sendRaw returns an answer the server sent before it closed, whatever the next write does (#339)', () => {
  test('the server answers and resets; the next write fails with ECONNRESET before the answer is read', async () => {
    const response = await sendTo('answerThenReset');

    expect(response).toMatchObject({ status: 413, headers: { connection: 'close' }, body: '{"refused":true}' });
    expect(response.writeError).toMatchObject({ code: 'ECONNRESET', syscall: 'write' });
  });

  test('the server answers, half-closes and closes with the body unread (nlp-ms after a 413); the next write fails with EPIPE', async () => {
    const response = await sendTo('answerHalfCloseThenClose');

    expect(response).toMatchObject({ status: 413, headers: { connection: 'close' }, body: '{"refused":true}' });
    expect(response.writeError).toMatchObject({ code: 'EPIPE', syscall: 'write' });
  });

  test('bytesWrittenAtResponse counts the bytes the connection accepted, not the writes that failed after the close', async () => {
    const response = await sendTo('answerHalfCloseThenClose');

    expect(response.bytesWrittenAtResponse).toBe(FIRST);
  });
});

describe('sendRaw asks for keep-alive (#339)', () => {
  // It opens its own connection, without node:http's default agent, which asked for keep-alive. Asked for close, every
  // server answers close, and the 413 tests' `Connection: close` would no longer show the server's own choice.
  test('the request asks for keep-alive, so a server that keeps the connection answers keep-alive', async () => {
    const response = await sendRaw(readerPort, { path: '/', body: Buffer.from('{}') });

    expect(response).toMatchObject({ status: 200, body: 'keep-alive', headers: { connection: 'keep-alive' } });
    expect(response.writeError).toBeUndefined();
  });
});

describe('sendRaw rejects when no answer arrives (#339)', () => {
  test('the server resets without answering: it rejects with the failed write, once the connection has ended', async () => {
    await expect(sendTo('resetWithoutAnswer')).rejects.toMatchObject({ code: 'ECONNRESET', syscall: 'write' });
  });

  test('the server never answers: it rejects once responseTimeoutMs has passed', { timeout: 5_000 }, async () => {
    Atomics.store(shared, MODE, MODES.neverAnswer);
    const started = Date.now();

    await expect(sendRaw(port, { path: '/', body: Buffer.from('{}'), responseTimeoutMs: 300 })).rejects.toThrow('no response within 300 ms');
    expect(Date.now() - started).toBeGreaterThanOrEqual(290);
  });
});

describe('sendRaw rejects when it cannot send the request (#339 review)', () => {
  test('a request node:http refuses to send rejects with that error and leaves no timer armed (CR-001)', async () => {
    const sending = sendRaw(readerPort, { path: '/', headers: { 'X-Bad': 'a\nb' }, body: Buffer.from('{}'), responseTimeoutMs: 50 });

    await expect(sending).rejects.toMatchObject({ code: 'ERR_INVALID_CHAR' });
    // A timer left armed would fire now, after the rejection, as an uncaught error that fails the run.
    await new Promise((resolve) => setTimeout(resolve, 150));
  });

  test('a body iterator that throws between writes rejects with its error, not the response timeout (CR-002)', async () => {
    function* failingBody(): Iterable<Buffer> {
      // Over the high-water mark: the next pull runs from the request's 'drain' event.
      yield Buffer.alloc(FIRST, 0x20);
      throw new Error('the body failed');
    }

    await expect(sendRaw(readerPort, { path: '/', body: failingBody, responseTimeoutMs: 2_000 })).rejects.toThrow('the body failed');
  });
});
