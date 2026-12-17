/**
 * Request handling for the agentic-tools plugin.
 *
 * `createRequestHandler` holds what `handleRequest` in index.ts did before GitHub #619, plus authentication
 * (design D1, D2, D4): it does not listen and installs no signal handler, so a test can run the code that
 * ships on a server of its own.
 *
 * - `GET /health` and `GET /ready` stay open: the kubelet sends no credential.
 * - `POST /execute` is authenticated from its headers alone, BEFORE the body is read. A refused request gets
 *   401, `WWW-Authenticate: Bearer`, `Connection: close` and the fixed body {"error":"Unauthorized"}; its body
 *   is never read, so an unauthenticated caller cannot make the plugin buffer one.
 * - The header is read from `req.headersDistinct`, not `req.headers`: Node's parser keeps only the first of two
 *   `Authorization` lines in `req.headers`, so a caller (or an intermediary that picks the last line) could
 *   disagree with the plugin about which one counts. Two or more lines are `malformed` (audit finding A-001).
 * - `createCheckContinueHandler` answers `Expect: 100-continue` with the same check before the client is invited
 *   to send a body: without a `checkContinue` listener Node sends `100 Continue` itself, before any handler runs
 *   (audit finding A-002).
 * - The body of `POST /execute` is read up to a limit (GitHub #643): a longer one gets 413, `Connection: close` and a
 *   body that names the limit, from the declared `Content-Length` before any of it is read, else as soon as the bytes
 *   read cross the limit. Nothing of it is kept. The 401 comes first, and `Expect: 100-continue` with a declared
 *   length over the limit gets the 413 and no `100 Continue`.
 * - A valid worker token asking for a tool outside its list gets 403 and a fixed body, decided after the body
 *   is parsed (the tool name is in it) and before the tool lookup, so no tool code runs.
 * - So does a worker token naming a collection other than the knowledge base (GitHub #644), decided on the same
 *   `args` object the tool would receive. The collection name is the caller's text and is not logged.
 * - `describe` is answered for either valid token.
 *
 * Log lines are one JSON object per decision and never carry a header, a body, an argument or a token. A
 * denial names the tool only when it is one of the plugin's registered tool names, and says `unregistered`
 * for anything else, because the caller chooses that string and may have put a credential in it.
 */

import { IncomingMessage, ServerResponse } from 'node:http';
import { handleDescribe } from './hooks/describe';
import { handleInvoke } from './hooks/invoke';
import { ExecuteRequest } from './types';
import { AuthConfig, AuthResult, CallerClass, authenticate, isCollectionPermitted, isToolPermitted } from './auth';
import { isRegisteredTool } from './tools';

/** The category logged for a tool name that is not one of the plugin's registered tools. */
const UNREGISTERED_TOOL = 'unregistered';

/** The fixed bodies of the two refusals. They repeat nothing from the request. */
const UNAUTHORIZED_BODY = { error: 'Unauthorized' };
const FORBIDDEN_BODY = { error: 'Forbidden' };

/** The one route that runs a tool, and so the one that is authenticated and reads a body. */
const EXECUTE_PATH = '/execute';

/** The variable that sets the largest body of POST /execute the plugin reads, in bytes. The chart sets it. */
export const MAX_BODY_BYTES_ENV = 'AGENTIC_TOOLS_MAX_BODY_BYTES';

/**
 * The limit when the variable is unset: 65,011,712 bytes, which every call of an nlp-ms server with its default
 * limits fits under (GitHub #643). The largest one is `knowledge_chunk`, which carries a whole document: at most
 * 10,485,760 characters (the server's KNOWLEDGE_CONTENT_MAX_LENGTH), at most 6 bytes each as JSON, with 1 MiB of
 * uri and metadata beside them (the server's own body cap, src/interfaces/request-limits.ts). The second MiB is for
 * what a call adds to what the server was sent, chiefly the embedding of a `vector_store`.
 */
export const DEFAULT_MAX_BODY_BYTES = 6 * 10_485_760 + 2 * 1_048_576;

export type LogLevel = 'info' | 'warn' | 'error';

type RefusalReason = Extract<AuthResult, { ok: false }>['reason'];

/**
 * Write one structured log line: a JSON object with `level`, `event` and the given fields. Callers pass
 * fixed text, enumerated values and registered tool names only.
 */
export function logEvent(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ level, event, ...fields });
  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Read the body limit from the environment. Unset or empty gives the default; so does anything that is not a whole
 * number above 0, with a warning that names the variable and never its value.
 */
export function loadMaxBodyBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[MAX_BODY_BYTES_ENV];
  if (raw === undefined || raw === '') {
    return DEFAULT_MAX_BODY_BYTES;
  }
  const value = /^\d+$/.test(raw) ? Number(raw) : 0;
  if (Number.isSafeInteger(value) && value > 0) {
    return value;
  }
  logEvent('warn', 'plugin_body_limit_invalid', { variable: MAX_BODY_BYTES_ENV, limitBytes: DEFAULT_MAX_BODY_BYTES });
  return DEFAULT_MAX_BODY_BYTES;
}

/** The request body crossed the limit while it was read. */
class BodyTooLargeError extends Error {}

/**
 * Whether the request says its body is over the limit: decided from the header, so none of it is read. A chunked
 * request declares no length, and `parseBody` counts instead.
 */
function declaresTooLargeBody(req: IncomingMessage, maxBytes: number): boolean {
  return Number(req.headers['content-length'] ?? 0) > maxBytes;
}

/**
 * Parse JSON body from request, reading at most `maxBytes` of it. As soon as more has arrived, what was read is
 * dropped, the request is paused and the promise rejects with BodyTooLargeError. The socket stays open, so that the
 * 413 can be written on it; `Connection: close` ends it after that.
 */
async function parseBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let received = 0;
    const onData = (chunk: Buffer): void => {
      received += chunk.length;
      if (received > maxBytes) {
        chunks.length = 0;
        req.off('data', onData);
        req.pause();
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => {
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * Send JSON response
 */
function sendJson(
  res: ServerResponse,
  status: number,
  data: unknown,
  headers: Record<string, string> = {}
): void {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload).toString(),
    ...headers
  });
  res.end(payload);
}

/**
 * Send error response
 */
function sendError(res: ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

/**
 * 401: the caller has no valid credential. `Connection: close` so that a client which keeps sending a body
 * does not hold the socket; the request body is not read.
 */
function sendUnauthorized(res: ServerResponse): void {
  sendJson(res, 401, UNAUTHORIZED_BODY, {
    'WWW-Authenticate': 'Bearer',
    Connection: 'close'
  });
}

/**
 * 413: the body is over the limit. Logged with the caller class and the limit, nothing the caller sent. `Connection:
 * close` so that the rest of the body is not read.
 */
function refuseTooLarge(res: ServerResponse, callerClass: CallerClass, maxBytes: number): void {
  logEvent('warn', 'plugin_body_too_large', { callerClass, limitBytes: maxBytes });
  sendJson(res, 413, { error: `Request body exceeds the limit of ${maxBytes} bytes` }, { Connection: 'close' });
}

/**
 * Decide a request's caller class from its headers alone. The Authorization header is read from `headersDistinct`
 * (every line, as an array) and not from `headers`, which keeps only the first of two lines: `authenticate`
 * refuses an array of two or more as malformed (audit finding A-001).
 */
function authenticateRequest(req: IncomingMessage, authConfig: AuthConfig): AuthResult {
  return authenticate(authConfig, req.headersDistinct.authorization);
}

/** Log a refused request (the reason only, nothing the caller sent) and answer 401. */
function refuseRequest(res: ServerResponse, reason: RefusalReason): void {
  logEvent('warn', 'plugin_auth_refused', { reason });
  sendUnauthorized(res);
}

/**
 * The JSON body of an authenticated request, read within the limit. A body that cannot be used is answered here
 * (413 over the limit, 400 not JSON) and gives undefined; the wrapper keeps a body of `null` apart from that.
 */
async function readExecuteBody(
  req: IncomingMessage,
  res: ServerResponse,
  callerClass: CallerClass,
  maxBodyBytes: number
): Promise<{ body: unknown } | undefined> {
  if (declaresTooLargeBody(req, maxBodyBytes)) {
    refuseTooLarge(res, callerClass, maxBodyBytes);
    return undefined;
  }

  try {
    return { body: await parseBody(req, maxBodyBytes) };
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      refuseTooLarge(res, callerClass, maxBodyBytes);
    } else {
      sendError(res, 400, 'Invalid JSON body');
    }
    return undefined;
  }
}

/**
 * Handle POST /execute requests
 */
async function handleExecute(
  req: IncomingMessage,
  res: ServerResponse,
  authConfig: AuthConfig,
  maxBodyBytes: number
): Promise<void> {
  // Authentication first, from the headers alone: nothing of the body is read for a refused caller.
  const auth = authenticateRequest(req, authConfig);
  if (!auth.ok) {
    refuseRequest(res, auth.reason);
    return;
  }

  const read = await readExecuteBody(req, res, auth.callerClass, maxBodyBytes);
  if (!read) return;
  const body = read.body as ExecuteRequest;

  if (!body || typeof body !== 'object' || !body.hook) {
    sendError(res, 400, 'Missing required field: hook');
    return;
  }

  switch (body.hook) {
    case 'describe': {
      // Public metadata, and every worker calls it first: either valid token may.
      const response = handleDescribe();
      sendJson(res, 200, response);
      break;
    }

    case 'invoke': {
      if (!body.payload) {
        sendError(res, 400, 'Missing required field: payload');
        return;
      }
      if (!body.payload.tool) {
        sendError(res, 400, 'Missing required field: payload.tool');
        return;
      }

      // The credential decides which tools: decided before the tool lookup, so a refused tool never reaches
      // a handler. The refusal and its log line carry no part of the request.
      const tool: unknown = body.payload.tool;
      if (!isToolPermitted(auth.callerClass, tool)) {
        logEvent('warn', 'plugin_tool_denied', {
          callerClass: auth.callerClass,
          tool: isRegisteredTool(tool) ? tool : UNREGISTERED_TOOL
        });
        sendJson(res, 403, FORBIDDEN_BODY);
        return;
      }

      // The worker's tools act on the collection their arguments name, so that is checked too, on the very object
      // the handler gets. The log line has the tool, which is one of the worker's, and not the collection.
      const args = body.payload.args || {};
      if (!isCollectionPermitted(auth.callerClass, tool, args)) {
        logEvent('warn', 'plugin_collection_denied', { callerClass: auth.callerClass, tool });
        sendJson(res, 403, FORBIDDEN_BODY);
        return;
      }

      const sessionId = body.sessionId || 'anonymous';
      const response = await handleInvoke(sessionId, {
        tool: body.payload.tool,
        args,
        state: body.payload.state || {}
      });
      sendJson(res, 200, response);
      break;
    }

    default:
      sendError(res, 400, `Unknown hook: ${body.hook}`);
  }
}

/**
 * Main request handler
 */
async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  authConfig: AuthConfig,
  maxBodyBytes: number
): Promise<void> {
  const { method, url } = req;

  // Health check endpoint
  if (method === 'GET' && url === '/health') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }

  // Readiness check endpoint
  if (method === 'GET' && url === '/ready') {
    sendJson(res, 200, { status: 'ready' });
    return;
  }

  // Main execute endpoint
  if (method === 'POST' && url === EXECUTE_PATH) {
    await handleExecute(req, res, authConfig, maxBodyBytes);
    return;
  }

  // 404 for everything else
  sendError(res, 404, 'Not found');
}

/** The name of an error for a log line, when it is a plain identifier; never its message. */
function errorName(error: unknown): string {
  if (error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error.name)) {
    return error.name;
  }
  return 'Error';
}

/** An unexpected failure: logged by name only and answered with 500, or the connection is dropped when the head is already out. */
function answerUnexpectedFailure(res: ServerResponse, error: unknown): void {
  logEvent('error', 'plugin_unhandled_error', { errorName: errorName(error) });
  if (res.headersSent) {
    res.destroy();
    return;
  }
  sendError(res, 500, 'Internal server error');
}

/**
 * Create the request handler of the plugin for a given authentication configuration and body limit. The returned
 * function never rejects: an unexpected failure is logged by name only and answered with 500.
 */
export function createRequestHandler(
  authConfig: AuthConfig,
  maxBodyBytes: number = DEFAULT_MAX_BODY_BYTES
): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    handleRequest(req, res, authConfig, maxBodyBytes).catch((error: unknown) => answerUnexpectedFailure(res, error));
  };
}

/**
 * Create the `checkContinue` listener of the plugin (audit finding A-002), for `server.on('checkContinue', ...)`.
 *
 * A request with `Expect: 100-continue` is announced to this listener instead of to the request handler, and when
 * the server has no listener Node sends `100 Continue` itself, before any handler runs: a client with no valid
 * token would be invited to send a body that the 401 never reads. So for `POST /execute` this listener runs the
 * same authentication first. A refused caller gets exactly the 401 of the normal handler (same logged reason,
 * headers, `Connection: close` and fixed body) and no `100 Continue`. A caller that passes but declares a body over
 * the limit gets the 413 and no `100 Continue` either (GitHub #643). Any other gets `100 Continue` and then the
 * normal handler, which decides as it would have without the header.
 *
 * Every other route is answered as it was before this listener existed: `100 Continue`, then the normal handler
 * (the probes stay open, anything else is 404). The returned function never throws.
 */
export function createCheckContinueHandler(
  authConfig: AuthConfig,
  maxBodyBytes: number = DEFAULT_MAX_BODY_BYTES
): (req: IncomingMessage, res: ServerResponse) => void {
  const handle = createRequestHandler(authConfig, maxBodyBytes);
  return (req, res) => {
    try {
      if (req.method === 'POST' && req.url === EXECUTE_PATH) {
        const auth = authenticateRequest(req, authConfig);
        if (!auth.ok) {
          refuseRequest(res, auth.reason);
          return;
        }
        if (declaresTooLargeBody(req, maxBodyBytes)) {
          refuseTooLarge(res, auth.callerClass, maxBodyBytes);
          return;
        }
      }
      res.writeContinue();
    } catch (error) {
      answerUnexpectedFailure(res, error);
      return;
    }
    handle(req, res);
  };
}
