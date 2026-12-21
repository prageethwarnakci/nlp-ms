/**
 * Last-resort error handling for the HTTP server's request handler (GitHub issue #365).
 *
 * The handler is async and node:http ignores the promise it returns, so a throw outside the handler's own error
 * handling rejects a promise nobody awaits. src/mcp/server.ts exits the process on any unhandled rejection: one bad
 * request would take the service down. The handler catches its own errors; this wrapper is the backstop for anything
 * that escapes them.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Logger } from '../core/error-handling';
import { sendErrorResponse } from './error-response';

type RequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/**
 * Wrap `handler` so that its promise always resolves. A throw or rejection is logged, then answered with a 500
 * INTERNAL_ERROR when nothing has been written yet, or ends the connection when a response has started (a second
 * status cannot be sent). If even that fails, the connection is ended.
 */
export function guardRequestHandler(logger: Logger, handler: RequestHandler): RequestHandler {
  return async (req, res) => {
    try {
      await handler(req, res);
    } catch (error) {
      try {
        logger.error('Unhandled error in HTTP request handler', error as Error);
        if (!res.headersSent) {
          sendErrorResponse(res, 500, 'INTERNAL_ERROR', 'Internal server error');
        } else {
          res.destroy();
        }
      } catch {
        res.destroy();
      }
    }
  };
}
