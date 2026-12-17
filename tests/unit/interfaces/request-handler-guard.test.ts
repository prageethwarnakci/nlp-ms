/**
 * GitHub issue #365: the HTTP server's request handler can never reject.
 *
 * The handler is async. A throw outside its own error handling (the tracing span used to be opened there) rejected its
 * promise, nothing caught that, and src/mcp/server.ts exits the process on any unhandled rejection: one request took
 * the service down. guardRequestHandler wraps the handler as a last resort: a rejection is logged and answered with a
 * 500 if nothing was written yet, or ends the connection if a response had started. The wrapped handler's promise
 * always resolves.
 */
import { describe, expect, test, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from '../../../src/core/error-handling';
import { guardRequestHandler } from '../../../src/interfaces/request-handler-guard';

function fakeLogger() {
  return { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() } satisfies Logger;
}

function fakeResponse(state: { headersSent?: boolean; writableEnded?: boolean } = {}) {
  const writeHead = vi.fn();
  const end = vi.fn();
  const destroy = vi.fn();
  const res = { headersSent: false, writableEnded: false, ...state, writeHead, end, destroy } as unknown as ServerResponse;
  return { res, writeHead, end, destroy };
}

const req = { method: 'GET', url: '//' } as IncomingMessage;

describe('guardRequestHandler (#365)', () => {
  test('a handler that rejects before writing: the error is logged and answered with 500 INTERNAL_ERROR', async () => {
    const logger = fakeLogger();
    const { res, writeHead, end, destroy } = fakeResponse();
    const failure = new TypeError('Invalid URL');

    await expect(guardRequestHandler(logger, async () => Promise.reject(failure))(req, res)).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith('Unhandled error in HTTP request handler', failure);
    expect(writeHead).toHaveBeenCalledWith(500, { 'Content-Type': 'application/json' });
    expect(JSON.parse(end.mock.calls[0][0] as string)).toEqual({
      success: false,
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
    expect(destroy).not.toHaveBeenCalled();
  });

  test('a handler that throws synchronously is caught the same way', async () => {
    const logger = fakeLogger();
    const { res, writeHead } = fakeResponse();

    const handler = (() => {
      throw new TypeError('Invalid URL');
    }) as unknown as (req: IncomingMessage, res: ServerResponse) => Promise<void>;

    await expect(guardRequestHandler(logger, handler)(req, res)).resolves.toBeUndefined();

    expect(writeHead).toHaveBeenCalledWith(500, { 'Content-Type': 'application/json' });
  });

  test('a handler that rejects after its response started: the connection is ended, nothing more is written', async () => {
    const logger = fakeLogger();
    const { res, writeHead, end, destroy } = fakeResponse({ headersSent: true });

    await expect(guardRequestHandler(logger, async () => Promise.reject(new Error('late')))(req, res)).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(writeHead).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  test('when even the 500 cannot be written, the connection is ended and the promise still resolves', async () => {
    const logger = fakeLogger();
    const { res, writeHead, destroy } = fakeResponse();
    writeHead.mockImplementation(() => {
      throw new Error('socket gone');
    });

    await expect(guardRequestHandler(logger, async () => Promise.reject(new Error('first')))(req, res)).resolves.toBeUndefined();

    expect(destroy).toHaveBeenCalledTimes(1);
  });

  test('a handler that resolves is left alone', async () => {
    const logger = fakeLogger();
    const { res, writeHead, destroy } = fakeResponse();
    const handler = vi.fn(async () => undefined);

    await expect(guardRequestHandler(logger, handler)(req, res)).resolves.toBeUndefined();

    expect(handler).toHaveBeenCalledWith(req, res);
    expect(logger.error).not.toHaveBeenCalled();
    expect(writeHead).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
  });
});
